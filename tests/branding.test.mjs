import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig, parseSiteLogoShowName } from '../dist/src/config.js';
import { detectBrandLogo } from '../dist/src/logo.js';
import { Store } from '../dist/src/db.js';
import { createApp } from '../dist/src/server.js';
import { hashPassword, signSession } from '../dist/src/auth.js';

const parent = new URL('../.tmp/ui-redesign-tests/', import.meta.url).pathname;
const secret = randomBytes(32).toString('base64');

function fakePngHeader(width, height) {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

async function tempDir(t, prefix) {
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeConfig(dataDir, overrides = {}) {
  return loadConfig({
    NODE_ENV: 'test',
    SESSION_SECRET: secret,
    ALLOWED_ORIGINS: 'http://localhost:3000',
    PUBLIC_BASE_URL: 'http://localhost:3000',
    DATA_DIR: dataDir,
    ...overrides,
  });
}

test('detectBrandLogo handles square svg, wide svg/png, optional logo-light and explicit overrides', async t => {
  const dir = await tempDir(t, 'logo-detect-');
  await writeFile(join(dir, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"></svg>');
  assert.deepEqual(detectBrandLogo(dir), {
    src: '/assets/logo.svg',
    loginSrc: '/assets/logo.svg',
    isWide: false,
    showSiteName: true,
    loginPlate: false,
  });

  await writeFile(join(dir, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 212 40"></svg>');
  assert.deepEqual(detectBrandLogo(dir), {
    src: '/assets/logo.svg',
    loginSrc: '/assets/logo.svg',
    isWide: true,
    showSiteName: false,
    loginPlate: true,
  });
  assert.equal(detectBrandLogo(dir, true).showSiteName, true);
  assert.equal(detectBrandLogo(dir, false).showSiteName, false);

  await writeFile(join(dir, 'logo.png'), fakePngHeader(240, 48));
  assert.deepEqual(detectBrandLogo(dir), {
    src: '/assets/logo.png',
    loginSrc: '/assets/logo.png',
    isWide: true,
    showSiteName: false,
    loginPlate: true,
  });

  await writeFile(join(dir, 'logo-light.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 212 40"></svg>');
  assert.deepEqual(detectBrandLogo(dir), {
    src: '/assets/logo.png',
    loginSrc: '/assets/logo-light.svg',
    isWide: true,
    showSiteName: false,
    loginPlate: false,
  });
});

test('parseSiteLogoShowName parses auto/boolean values and rejects invalid values', async () => {
  assert.equal(parseSiteLogoShowName(undefined), null);
  assert.equal(parseSiteLogoShowName(null), null);
  assert.equal(parseSiteLogoShowName('  '), null);
  assert.equal(parseSiteLogoShowName('auto'), null);
  assert.equal(parseSiteLogoShowName('true'), true);
  assert.equal(parseSiteLogoShowName('show'), true);
  assert.equal(parseSiteLogoShowName('FALSE'), false);
  assert.equal(parseSiteLogoShowName('hide'), false);
  assert.throws(() => parseSiteLogoShowName('invalid-mode'), error => error?.code === 'INVALID_LOGO_SHOW_NAME');
});

test('redesigned login and apps pages apply teal-tech theme and dynamic database logo/site branding', async t => {
  const dataDir = await tempDir(t, 'ui-data-');
  const publicDir = await tempDir(t, 'ui-public-');
  await writeFile(join(publicDir, 'logo.png'), fakePngHeader(240, 48));

  const config = makeConfig(dataDir);
  const store = new Store(dataDir);
  store.initialize('admin', await hashPassword('admin-password-123'), {
    site_name: '企业分发中心',
    allowed_origins: ['http://localhost:3000'],
  });
  const server = createApp({ config, store, publicDir }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  });

  const loginHtml = await (await fetch(`${base}/login`)).text();
  assert.match(loginHtml, /data-theme="teal-tech"/);
  assert.match(loginHtml, /\/assets\/theme-base\.css/);
  assert.match(loginHtml, /\/assets\/theme-teal-tech\.css/);
  assert.match(loginHtml, /class="auth-card"/);
  assert.match(loginHtml, /auth-brand-logo-wrap--plate/);
  assert.match(loginHtml, /src="\/assets\/logo\.png"/);
  assert.doesNotMatch(loginHtml, /class="topbar"/);
  assert.doesNotMatch(loginHtml, /class="auth-brand-sitename"/);

  const cookie = `app_build_shelf_session=${await signSession(config, store)}`;
  const appsHtml = await (await fetch(`${base}/apps`, { headers: { Cookie: cookie } })).text();
  assert.match(appsHtml, /class="topbar"/);
  assert.match(appsHtml, /class="brand-logo brand-logo--wide" src="\/assets\/logo\.png" alt="企业分发中心"/);
  assert.doesNotMatch(appsHtml, /class="brand-name"/);

  // 通过后台系统设置动态切换站点名与 Logo 文字显示策略，无需重启立即生效。
  const patchRes = await fetch(`${base}/api/settings`, {
    method: 'PATCH',
    headers: { Cookie: cookie, Origin: 'http://localhost:3000', 'Content-Type': 'application/json' },
    body: JSON.stringify({ site_name: '移动研发平台', site_footer: '内部测试专用', site_logo_show_name: 'true' }),
  });
  assert.equal(patchRes.status, 200);
  const updatedHtml = await (await fetch(`${base}/apps`, { headers: { Cookie: cookie } })).text();
  assert.match(updatedHtml, /<span class="brand-name">移动研发平台<\/span>/);
  assert.match(updatedHtml, /<span>内部测试专用<\/span>/);
});
