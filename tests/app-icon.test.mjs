import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig } from '../dist/src/config.js';
import { detectRasterIcon } from '../dist/src/logo.js';
import { Store } from '../dist/src/db.js';
import { MAX_APP_ICON_BYTES } from '../dist/src/storage.js';
import { createApp } from '../dist/src/server.js';
import { hashPassword, signSession } from '../dist/src/auth.js';

const parent = new URL('../.tmp/app-icon-tests/', import.meta.url).pathname;
const secret = randomBytes(32).toString('base64');

function fakePng(width = 128, height = 128, extraBytes = 0) {
  const buf = Buffer.alloc(32 + extraBytes, 0x2a);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function fakeWebp(width = 128, height = 128) {
  const buf = Buffer.alloc(32);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(24, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8X', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  buf.writeUIntLE(width - 1, 24, 3);
  buf.writeUIntLE(height - 1, 27, 3);
  return buf;
}

function fakeJpeg(width = 128, height = 128) {
  // SOI + APP0(4 bytes) + SOF0(11 bytes) + EOI
  const buf = Buffer.alloc(24);
  buf[0] = 0xff; buf[1] = 0xd8;
  buf[2] = 0xff; buf[3] = 0xe0; buf.writeUInt16BE(4, 4);
  buf[8] = 0xff; buf[9] = 0xc0; buf.writeUInt16BE(11, 10);
  buf[12] = 8;
  buf.writeUInt16BE(height, 13);
  buf.writeUInt16BE(width, 15);
  buf[21] = 0xff; buf[22] = 0xd9;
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

test('detectRasterIcon validates PNG, WebP, JPEG magic headers and rejects SVG or fake files', () => {
  assert.deepEqual(detectRasterIcon(fakePng(256, 256)), { mime: 'image/png', ext: 'png', width: 256, height: 256 });
  assert.deepEqual(detectRasterIcon(fakeWebp(192, 192)), { mime: 'image/webp', ext: 'webp', width: 192, height: 192 });
  assert.deepEqual(detectRasterIcon(fakeJpeg(320, 240)), { mime: 'image/jpeg', ext: 'jpg', width: 320, height: 240 });
  assert.equal(detectRasterIcon(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"></svg>')), null);
  assert.equal(detectRasterIcon(Buffer.from('not an image')), null);
  assert.equal(detectRasterIcon(fakePng(0, 128)), null);
});

test('app icon upload, 2 MiB limit, format switch, access control, removal, cascade delete and English i18n', async t => {
  const dataDir = await tempDir(t, 'icon-e2e-');
  const config = makeConfig(dataDir);
  const store = new Store(dataDir);
  store.initialize('admin', await hashPassword('admin-password-123'), {
    allowed_origins: ['http://localhost:3000'],
  });
  const server = createApp({ config, store }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  });

  const cookie = `app_build_shelf_session=${await signSession(config, store)}`;
  const adminHeaders = { Cookie: cookie, Origin: 'http://localhost:3000' };

  const createRes = await fetch(`${base}/api/apps`, {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: '图标测试应用',
      install_auth_type: 'password',
      install_password: 'secret-pass',
    }),
  });
  assert.equal(createRes.status, 201);
  const { app } = await createRes.json();
  assert.equal(app.icon_mime, null);

  // 上传一个 APK 以便验证对外门禁页 /s/:releaseId/icon
  const pkgForm = new FormData();
  pkgForm.append('package', new Blob(['fake-apk-bytes']), 'demo.apk');
  pkgForm.append('display_version', '1.0.0');
  const relRes = await fetch(`${base}/api/apps/${app.id}/releases`, {
    method: 'POST',
    headers: adminHeaders,
    body: pkgForm,
  });
  assert.equal(relRes.status, 201);
  const { release } = await relRes.json();

  // 未上传图标前：读写均返回 404，页面回退首字母色块
  assert.equal((await fetch(`${base}/apps/${app.id}/icon`, { headers: { Cookie: cookie } })).status, 404);
  assert.equal((await fetch(`${base}/s/${release.id}/icon`)).status, 404);
  const gateBeforeHtml = await (await fetch(`${base}/s/${release.id}`)).text();
  assert.match(gateBeforeHtml, /install-avatar avatar-tone-/);
  assert.doesNotMatch(gateBeforeHtml, /\/s\/[^"]+\/icon/);

  // 鉴权与同源校验
  assert.equal((await fetch(`${base}/apps/${app.id}/icon`)).status, 401);
  const unauthPut = new FormData();
  unauthPut.append('icon', new Blob([fakePng()], { type: 'image/png' }), 'icon.png');
  assert.equal((await fetch(`${base}/api/apps/${app.id}/icon`, { method: 'PUT', headers: { Origin: 'http://localhost:3000' }, body: unauthPut })).status, 401);
  const evilOriginPut = new FormData();
  evilOriginPut.append('icon', new Blob([fakePng()], { type: 'image/png' }), 'icon.png');
  assert.equal((await fetch(`${base}/api/apps/${app.id}/icon`, { method: 'PUT', headers: { Cookie: cookie, Origin: 'https://evil.example' }, body: evilOriginPut })).status, 403);

  // 拒绝 SVG 伪装与伪造二进制文件
  const svgForm = new FormData();
  svgForm.append('icon', new Blob(['<svg xmlns="http://www.w3.org/2000/svg"></svg>'], { type: 'image/png' }), 'icon.png');
  const svgRes = await fetch(`${base}/api/apps/${app.id}/icon`, { method: 'PUT', headers: adminHeaders, body: svgForm });
  assert.equal(svgRes.status, 400);
  assert.equal((await svgRes.json()).error.code, 'INVALID_ICON_FILE');

  // 拒绝超过 2 MiB 的文件（413）
  const tooLargePng = fakePng(512, 512, MAX_APP_ICON_BYTES);
  assert.ok(tooLargePng.length > MAX_APP_ICON_BYTES);
  const largeForm = new FormData();
  largeForm.append('icon', new Blob([tooLargePng], { type: 'image/png' }), 'big.png');
  const largeRes = await fetch(`${base}/api/apps/${app.id}/icon`, { method: 'PUT', headers: adminHeaders, body: largeForm });
  assert.equal(largeRes.status, 413);
  assert.equal((await largeRes.json()).error.code, 'ICON_TOO_LARGE');

  // 允许 1.5 MiB 合规 PNG（验证 2 MiB 上限放行大于 1 MiB 的图片）
  const validPng = fakePng(512, 512, 1_500_000);
  const pngForm = new FormData();
  pngForm.append('icon', new Blob([validPng], { type: 'image/png' }), 'app-icon.png');
  const pngRes = await fetch(`${base}/api/apps/${app.id}/icon`, { method: 'PUT', headers: adminHeaders, body: pngForm });
  assert.equal(pngRes.status, 200);
  const pngBody = await pngRes.json();
  assert.equal(pngBody.app.icon_mime, 'image/png');
  assert.ok(pngBody.app.icon_updated_at);
  assert.equal(existsSync(join(dataDir, 'packages', app.id, 'icon.png')), true);

  // 读取管理端图标与对外门禁页图标（未解锁门禁态也应可见）
  const adminIconRes = await fetch(`${base}/apps/${app.id}/icon`, { headers: { Cookie: cookie } });
  assert.equal(adminIconRes.status, 200);
  assert.equal(adminIconRes.headers.get('content-type'), 'image/png');
  assert.equal(adminIconRes.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await adminIconRes.arrayBuffer()), validPng);

  const shareIconRes = await fetch(`${base}/s/${release.id}/icon`);
  assert.equal(shareIconRes.status, 200);
  assert.equal(shareIconRes.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await shareIconRes.arrayBuffer()), validPng);

  // 各页面均正确渲染图标 img 与 blob: CSP
  const appsRes = await fetch(`${base}/apps`, { headers: { Cookie: cookie } });
  assert.match(appsRes.headers.get('content-security-policy') || '', /img-src 'self' blob:/);
  const appsHtml = await appsRes.text();
  assert.match(appsHtml, new RegExp(`/apps/${app.id}/icon\\?v=`));
  const appHtml = await (await fetch(`${base}/apps/${app.id}`, { headers: { Cookie: cookie } })).text();
  assert.match(appHtml, new RegExp(`/apps/${app.id}/icon\\?v=`));
  const releaseHtml = await (await fetch(`${base}/releases/${release.id}`, { headers: { Cookie: cookie } })).text();
  assert.match(releaseHtml, new RegExp(`/apps/${app.id}/icon\\?v=`));
  const gateAfterHtml = await (await fetch(`${base}/s/${release.id}`)).text();
  assert.match(gateAfterHtml, new RegExp(`/s/${release.id}/icon\\?v=`));

  // 替换为 WebP 时应清理旧 icon.png，替换为 JPEG 时清理旧 icon.webp
  const webpBytes = fakeWebp(256, 256);
  const webpForm = new FormData();
  webpForm.append('icon', new Blob([webpBytes], { type: 'image/webp' }), 'icon.webp');
  const webpRes = await fetch(`${base}/api/apps/${app.id}/icon`, { method: 'PUT', headers: adminHeaders, body: webpForm });
  assert.equal(webpRes.status, 200);
  assert.equal((await webpRes.json()).app.icon_mime, 'image/webp');
  assert.equal(existsSync(join(dataDir, 'packages', app.id, 'icon.webp')), true);
  assert.equal(existsSync(join(dataDir, 'packages', app.id, 'icon.png')), false);

  const jpegBytes = fakeJpeg(256, 256);
  const jpegForm = new FormData();
  jpegForm.append('icon', new Blob([jpegBytes], { type: 'image/jpeg' }), 'icon.jpg');
  const jpegRes = await fetch(`${base}/api/apps/${app.id}/icon`, { method: 'PUT', headers: adminHeaders, body: jpegForm });
  assert.equal(jpegRes.status, 200);
  assert.equal((await jpegRes.json()).app.icon_mime, 'image/jpeg');
  assert.equal(existsSync(join(dataDir, 'packages', app.id, 'icon.jpg')), true);
  assert.equal(existsSync(join(dataDir, 'packages', app.id, 'icon.webp')), false);

  // 移除图标并恢复默认首字母头像
  const delIconRes = await fetch(`${base}/api/apps/${app.id}/icon`, { method: 'DELETE', headers: adminHeaders });
  assert.equal(delIconRes.status, 200);
  assert.equal((await delIconRes.json()).app.icon_mime, null);
  assert.equal(existsSync(join(dataDir, 'packages', app.id, 'icon.jpg')), false);
  assert.equal((await fetch(`${base}/apps/${app.id}/icon`, { headers: { Cookie: cookie } })).status, 404);

  // 重新上传图标后删除整个应用，确认目录与图标一并清理
  const reuploadForm = new FormData();
  reuploadForm.append('icon', new Blob([fakePng()], { type: 'image/png' }), 'icon.png');
  assert.equal((await fetch(`${base}/api/apps/${app.id}/icon`, { method: 'PUT', headers: adminHeaders, body: reuploadForm })).status, 200);
  assert.equal(existsSync(join(dataDir, 'packages', app.id, 'icon.png')), true);
  assert.equal((await fetch(`${base}/api/apps/${app.id}`, { method: 'DELETE', headers: adminHeaders })).status, 200);
  assert.equal(existsSync(join(dataDir, 'packages', app.id)), false);

  // 英文语言界面渲染校验
  const enConfig = makeConfig(dataDir, { APP_LOCALE: 'en' });
  const enServer = createApp({ config: enConfig, store }).listen(0, '127.0.0.1');
  await once(enServer, 'listening');
  const enBase = `http://127.0.0.1:${enServer.address().port}`;
  t.after(async () => {
    enServer.closeAllConnections();
    await new Promise(resolve => enServer.close(resolve));
  });
  const enAppsHtml = await (await fetch(`${enBase}/apps`, { headers: { Cookie: cookie } })).text();
  assert.match(enAppsHtml, /App Icon/);
  assert.match(enAppsHtml, /PNG, WebP, or JPEG up to 2 MiB/);
});
