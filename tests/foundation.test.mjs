import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createApp, resourcePaths } from '../dist/src/server.js';

const root = fileURLToPath(new URL('../', import.meta.url));

async function workspace(t) {
  const parent = join(root, '.tmp/phase-00-foundation');
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, 'test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('compiled ESM entry configures a real Express/EJS app', () => {
  const app = createApp();
  assert.equal(typeof app, 'function');
  assert.equal(app.get('view engine'), 'ejs');
  assert.equal(app.get('views'), resourcePaths.views);
  assert.equal(app.enabled('x-powered-by'), false);
  assert.notEqual(app, createApp());
});

test('import without business configuration exits without listening or writing data', async (t) => {
  const directory = await workspace(t);
  const entry = pathToFileURL(join(root, 'dist/src/server.js')).href;
  const environment = { ...process.env };
  for (const key of ['ADMIN_PASSWORD', 'VIEWER_PASSWORD', 'SESSION_SECRET', 'PUBLIC_BASE_URL', 'DATA_DIR']) {
    delete environment[key];
  }
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval',
    `const { createApp } = await import(${JSON.stringify(entry)}); createApp(); console.log('loaded');`,
  ], { cwd: directory, env: environment, encoding: 'utf8', timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), 'loaded');
  assert.deepEqual(await readdir(directory), []);
});

test('built resources resolve from another working directory and EJS escapes text', async (t) => {
  const directory = await workspace(t);
  const project = join(directory, 'project');
  const workingDirectory = join(directory, 'unrelated');
  await mkdir(project);
  await mkdir(workingDirectory);
  for (const path of ['package.json', 'tsconfig.json', 'scripts', 'src', 'views', 'public']) {
    await cp(join(root, path), join(project, path), { recursive: true });
  }
  await symlink(join(root, 'node_modules'), join(project, 'node_modules'), 'dir');
  // 样例只存在于隔离测试副本，不创建产品字段、正式页面或公开业务资源。
  await writeFile(join(project, 'views/probe.ejs'), '<%= value %>');
  await writeFile(join(project, 'public/probe.css'), 'body { color: black; }\n');

  const build = spawnSync(process.execPath, [join(project, 'scripts/build.mjs')], {
    cwd: workingDirectory, encoding: 'utf8', timeout: 30000,
  });
  assert.ifError(build.error);
  assert.equal(build.status, 0, build.stdout + build.stderr);
  assert.equal(await readFile(join(project, 'dist/public/probe.css'), 'utf8'), 'body { color: black; }\n');
  // 删除副本的源资源，确保渲染读取的是构建结果。
  await rm(join(project, 'views'), { recursive: true });
  await rm(join(project, 'public'), { recursive: true });

  const cases = [
    ['plain Chinese text', '你好，工程基础', '你好，工程基础'],
    ['HTML input', '<script>alert(1)</script>', '&lt;script&gt;alert(1)&lt;/script&gt;'],
    ['quotes and ampersands', `"'&`, '&#34;&#39;&amp;'],
    ['empty text', '', ''],
  ];
  for (const [name, value, expected] of cases) {
    await t.test(name, () => {
      const entry = pathToFileURL(join(project, 'dist/src/server.js')).href;
      const script = `
        import { readFile } from 'node:fs/promises';
        import { join } from 'node:path';
        const { createApp, resourcePaths } = await import(${JSON.stringify(entry)});
        const app = createApp();
        const html = await new Promise((resolve, reject) => app.render('probe',
          { value: ${JSON.stringify(value)} }, (error, result) => error ? reject(error) : resolve(result)));
        const css = await readFile(join(resourcePaths.public, 'probe.css'), 'utf8');
        console.log(JSON.stringify({ html, css, views: app.get('views') }));
      `;
      const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
        cwd: workingDirectory, encoding: 'utf8', timeout: 5000,
      });
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr);
      const result = JSON.parse(child.stdout);
      assert.equal(result.html, expected);
      assert.equal(result.css, 'body { color: black; }\n');
      assert.equal(result.views, join(project, 'dist/views/'));
    });
  }
});

test('missing templates report an error instead of successful content', async () => {
  const app = createApp();
  await assert.rejects(new Promise((resolve, reject) => {
    app.render('missing-template', {}, (error, html) => error ? reject(error) : resolve(html));
  }), /Failed to lookup view/);
});
