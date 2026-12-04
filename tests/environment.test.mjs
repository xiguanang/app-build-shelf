import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { access, cp, mkdir, mkdtemp, symlink, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

test('source and compiled startup share project data by default regardless of working directory', async t => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const parent = join(root, '.tmp/phase-01-apk-distribution');
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, 'default-data-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, 'project');
  const workingDirectory = join(directory, 'unrelated');
  await mkdir(workingDirectory);
  await mkdir(join(project, 'dist/src'), { recursive: true });
  await cp(join(root, 'package.json'), join(project, 'package.json'));
  await cp(join(root, 'src'), join(project, 'src'), { recursive: true });
  await cp(join(root, 'dist/src'), join(project, 'dist/src'), { recursive: true });
  await symlink(join(root, 'node_modules'), join(project, 'node_modules'), 'dir');
  for (const [mode, configPath, dbPath] of [
    ['source', 'src/config.ts', 'src/db.ts'],
    ['compiled', 'dist/src/config.js', 'dist/src/db.js'],
  ]) await t.test(mode, () => {
    const code = `
      import assert from 'node:assert/strict';
      const { loadConfig } = await import(${JSON.stringify(pathToFileURL(join(project, configPath)).href)});
      const { Store } = await import(${JSON.stringify(pathToFileURL(join(project, dbPath)).href)});
      const env = {};
      const expected = ${JSON.stringify(join(project, 'data'))};
      for (const NODE_ENV of ['development', 'production']) {
        for (const DATA_DIR of [undefined, '', '   ']) {
          assert.equal(loadConfig({ ...env, NODE_ENV, DATA_DIR }).dataDir, expected);
        }
      }
      assert.equal(loadConfig({ ...env, DATA_DIR: ${JSON.stringify(join(directory, 'custom'))} }).dataDir,
        ${JSON.stringify(join(directory, 'custom'))});
      assert.throws(() => loadConfig({ ...env, DATA_DIR: './relative' }), /DATA_DIR must be absolute/);
      const store = new Store(loadConfig(env).dataDir);
      try {
        if (${JSON.stringify(mode)} === 'source') {
          assert.equal(store.initialized, false);
          store.initialize('admin', 'scrypt$salt$hash', { allowed_origins: ['https://apps.example.com'] });
          store.createApp('preserved application', null);
        }
        assert.equal(store.initialized, true);
        assert.equal(store.apps()[0].name, 'preserved application');
        assert.equal(store.db.pragma('user_version', { simple: true }), 5);
      } finally { store.close(); }
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', code], {
      cwd: workingDirectory, encoding: 'utf8', timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  });
  await access(join(project, 'data/app.sqlite'));
  await assert.rejects(access(join(workingDirectory, 'data')), { code: 'ENOENT' });
});

test('Node loads optional local env, process environment takes precedence and optional SESSION_SECRET works', async t => {
  const parent = new URL('../.tmp/phase-01-apk-distribution/', import.meta.url).pathname;
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, 'environment-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fileSecret = randomBytes(32).toString('base64');
  const processSecret = randomBytes(32).toString('base64');
  const entries = {
    NODE_ENV: 'development',
    ALLOWED_ORIGINS: 'https://apps.example.com',
    SESSION_SECRET: fileSecret,
    PASSWORD_RESET_ENABLED: 'false',
    PUBLIC_BASE_URL: '',
    DATA_DIR: directory,
  };
  await writeFile(join(directory, '.env'), Object.entries(entries).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join('\n'), { mode: 0o600 });
  const environment = { ...process.env };
  for (const key of Object.keys(entries)) delete environment[key];
  environment.SESSION_SECRET = processSecret;
  const configUrl = new URL('../dist/src/config.js', import.meta.url).href;
  const dbUrl = new URL('../dist/src/db.js', import.meta.url).href;
  const code = `
    import assert from 'node:assert/strict';
    const {loadConfig} = await import(${JSON.stringify(configUrl)});
    const {Store} = await import(${JSON.stringify(dbUrl)});
    const config = loadConfig();
    assert.equal(config.secret.toString('base64'), ${JSON.stringify(processSecret)});
    assert.equal(config.passwordResetEnabled, false);
    assert.deepEqual(config.envAllowedOrigins, ['https://apps.example.com']);
    const store = new Store(config.dataDir);
    assert.equal(store.initialized, false);
    store.initialize('admin', 'scrypt$salt$hash');
    const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    assert.deepEqual(tables.map(row=>row.name), ['apps', 'releases', 'system_settings']);
    store.close();
    console.log('PASS');
  `;
  const result = spawnSync(process.execPath, ['--env-file-if-exists=.env', '--input-type=module', '--eval', code], { cwd: directory, env: environment, encoding: 'utf8', timeout: 5000 });
  assert.ifError(result.error); assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout.trim(), 'PASS');
});
