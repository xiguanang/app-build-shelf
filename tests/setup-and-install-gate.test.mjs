import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import QRCode from 'qrcode';
import { loadConfig } from '../dist/src/config.js';
import { Store } from '../dist/src/db.js';
import { Storage } from '../dist/src/storage.js';
import { createApp } from '../dist/src/server.js';
import { hashPassword, signSession } from '../dist/src/auth.js';
import { formatDateTime, getSystemTimeZone } from '../dist/src/i18n.js';

const parent = new URL('../.tmp/phase-05-setup-gate/', import.meta.url).pathname;

async function tempDir(t) {
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, 'case-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function bootService(t, { dataDir, envOverrides = {}, initialized = false, initOptions = {} } = {}) {
  const path = dataDir ?? await tempDir(t);
  const config = loadConfig({
    NODE_ENV: 'test',
    DATA_DIR: path,
    ...envOverrides,
  });
  const store = new Store(path, config.legacySeed);
  if (initialized && !store.initialized) {
    store.initialize('admin', await hashPassword('admin-secret-123'), {
      public_base_url: 'https://apps.example.com',
      allowed_origins: ['http://localhost:3000'],
      ...initOptions,
    });
  }
  const storage = new Storage(config, store);
  const server = createApp({ config, store, storage }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  async function req(urlPath, { admin = false, cookie, origin = 'http://localhost:3000', method = 'GET', body, headers = {}, redirect = 'manual' } = {}) {
    if (admin) cookie = `app_build_shelf_session=${await signSession(config, store)}`;
    if (cookie) headers = { ...headers, Cookie: cookie };
    if (origin !== null) headers.Origin = origin;
    if (body && !(body instanceof FormData) && typeof body !== 'string') {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    return fetch(base + urlPath, { method, headers, body, redirect });
  }
  return { path, config, store, storage, base, req };
}

function makeUpload(bytes = 'apk-data', filename = 'demo.apk', fields = {}) {
  const data = new FormData();
  data.append('package', new Blob([bytes]), filename);
  for (const [k, v] of Object.entries(fields)) data.append(k, v);
  return data;
}

test('zero-secret fresh startup stays uninitialized until /setup completes and permanently locks /setup afterwards', async t => {
  const s = await bootService(t, { initialized: false });
  // 未初始化前不在磁盘提前创建 app.sqlite
  await assert.rejects(access(join(s.path, 'app.sqlite')), { code: 'ENOENT' });

  const health = await (await s.req('/healthz')).json();
  assert.deepEqual(health, { ready: true, initialized: false });

  for (const page of ['/', '/login', '/apps']) {
    const res = await s.req(page);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/setup');
  }
  assert.equal((await s.req('/api/apps')).status, 503);

  const setupPage = await s.req('/setup');
  assert.equal(setupPage.status, 200);
  assert.match(await setupPage.text(), /首次安装向导/);

  // 弱密码、两次密码不一致、或白名单不包含当前请求 Origin 均被拒绝
  assert.equal((await s.req('/api/setup', { method: 'POST', body: { username: 'boss', password: '123', confirmPassword: '123' } })).status, 400);
  assert.equal((await s.req('/api/setup', { method: 'POST', body: { username: 'boss', password: 'password-123', confirmPassword: 'password-456' } })).status, 400);
  const lockoutSetup = await s.req('/api/setup', {
    method: 'POST',
    body: {
      username: 'boss',
      password: 'password-123',
      confirmPassword: 'password-123',
      allowed_origins: 'https://other.example.com',
    },
  });
  assert.equal(lockoutSetup.status, 400);
  assert.equal((await lockoutSetup.json()).error.code, 'CURRENT_ORIGIN_REQUIRED');

  const init = await s.req('/api/setup', {
    method: 'POST',
    body: {
      username: 'boss',
      password: 'password-123',
      confirmPassword: 'password-123',
      site_name: '大王分发站',
      site_footer: '内部测试专用 · 禁止外传',
      public_base_url: 'https://apps.example.com',
      allowed_origins: 'http://localhost:3000, https://apps.example.com',
    },
  });
  assert.equal(init.status, 201);
  assert.equal(s.store.initialized, true);
  assert.equal(s.store.db.pragma('user_version', { simple: true }), 5);
  assert.equal(s.store.system().site_name, '大王分发站');
  assert.equal(s.store.system().site_footer, '内部测试专用 · 禁止外传');
  assert.equal(s.store.system().public_base_url, 'https://apps.example.com');
  assert.deepEqual(s.store.system().allowed_origins, ['http://localhost:3000', 'https://apps.example.com']);
  await access(join(s.path, 'app.sqlite'));

  // 初始化后自动签发管理员登录态，站点名称与页脚立即生效，且 /setup 永久关闭
  const sessionCookie = init.headers.get('set-cookie').split(';')[0];
  assert.equal((await s.req('/api/apps', { cookie: sessionCookie })).status, 200);
  const appsPageHtml = await (await s.req('/apps', { cookie: sessionCookie })).text();
  assert.match(appsPageHtml, /大王分发站/);
  assert.match(appsPageHtml, /内部测试专用 · 禁止外传/);
  assert.match(appsPageHtml, /href="\/settings"/);
  assert.equal((await s.req('/setup')).status, 404);
  assert.equal((await s.req('/api/setup', { method: 'POST', body: { username: 'evil', password: 'password-123', confirmPassword: 'password-123' } })).status, 404);

  // 管理员用户名+密码登录校验
  assert.equal((await s.req('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'password-123' } })).status, 401);
  assert.equal((await s.req('/api/auth/login', { method: 'POST', body: { username: 'boss', password: 'wrong-password' } })).status, 401);
  assert.equal((await s.req('/api/auth/login', { method: 'POST', body: { username: 'boss', password: 'password-123' } })).status, 200);
});

test('existing schema v2 database prompts /setup and upgrades cleanly to v3 preserving apps and releases', async t => {
  const dir = await tempDir(t);
  const db = new Database(join(dir, 'app.sqlite'));
  db.exec(`
    CREATE TABLE apps (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT, created_at TEXT NOT NULL, ios_bundle_id TEXT);
    CREATE TABLE releases (
      id TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES apps(id),
      platform TEXT NOT NULL, environment TEXT, build_tag TEXT,
      display_version TEXT, build_version TEXT, bundle_id TEXT, release_notes TEXT,
      original_filename TEXT NOT NULL, size_bytes INTEGER NOT NULL, published_at TEXT NOT NULL
    );
    CREATE INDEX releases_app_time ON releases(app_id, published_at DESC, id DESC);
    PRAGMA user_version = 2;
  `);
  const now = new Date().toISOString();
  db.prepare('INSERT INTO apps (id,name,description,created_at,ios_bundle_id) VALUES (?,?,?,?,?)').run('app-v2', '老版本应用', '保留描述', now, 'com.old.app');
  db.prepare('INSERT INTO releases VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('rel-v2', 'app-v2', 'android', 'qa', 'preview', '1.0.0', '10', null, '老说明', 'old.apk', 100, now);
  db.close();

  const s = await bootService(t, { dataDir: dir, initialized: false });
  assert.equal(s.store.initialized, false);
  assert.equal(s.store.hasExistingData, true);
  const setupHtml = await (await s.req('/setup')).text();
  assert.match(setupHtml, /检测到已有应用与发版数据/);

  const init = await s.req('/api/setup', { method: 'POST', body: { username: 'migrator', password: 'strong-password-1', confirmPassword: 'strong-password-1' } });
  assert.equal(init.status, 201);
  assert.equal(s.store.db.pragma('user_version', { simple: true }), 5);
  const migratedApp = s.store.appAdmin('app-v2');
  assert.equal(migratedApp.name, '老版本应用');
  assert.equal(migratedApp.install_auth_type, 'public');
  assert.equal(migratedApp.show_history, false);
  assert.equal(s.store.release('rel-v2').original_filename, 'old.apk');
});

test('password reset stays 404 by default, enforces env secret when enabled, invalidates sessions and shows security banner', async t => {
  const closed = await bootService(t, { initialized: true });
  assert.equal((await closed.req('/reset-password')).status, 404);
  assert.equal((await closed.req('/api/auth/reset-verify', { method: 'POST', body: { secret: 'any' } })).status, 404);
  assert.equal((await closed.req('/api/auth/reset-password', { method: 'POST', body: { password: 'password-999' } })).status, 404);
  assert.doesNotMatch(await (await closed.req('/apps', { admin: true })).text(), /security-banner/);

  assert.throws(() => loadConfig({
    NODE_ENV: 'test',
    ALLOWED_ORIGINS: 'http://localhost:3000',
    PASSWORD_RESET_ENABLED: 'true',
    PASSWORD_RESET_SECRET: 'too-short',
  }), /PASSWORD_RESET_SECRET/);

  const resetSecret = 'super-strong-reset-key-2026';
  const open = await bootService(t, {
    initialized: true,
    envOverrides: { PASSWORD_RESET_ENABLED: 'true', PASSWORD_RESET_SECRET: resetSecret },
  });
  const oldSession = `app_build_shelf_session=${await signSession(open.config, open.store)}`;
  const appsHtml = await (await open.req('/apps', { cookie: oldSession })).text();
  assert.match(appsHtml, /security-banner/);
  assert.match(appsHtml, /PASSWORD_RESET_ENABLED/);

  // 未验证密钥直接提交新密码被拒绝
  assert.equal((await open.req('/api/auth/reset-password', { method: 'POST', body: { password: 'new-password-1', confirmPassword: 'new-password-1' } })).status, 403);
  // 错误密钥被拒绝
  assert.equal((await open.req('/api/auth/reset-verify', { method: 'POST', body: { secret: 'wrong-secret' } })).status, 403);

  const verify = await open.req('/api/auth/reset-verify', { method: 'POST', body: { secret: resetSecret } });
  assert.equal(verify.status, 200);
  const resetCookie = verify.headers.get('set-cookie').split(';')[0];
  const step2Html = await (await open.req('/reset-password', { cookie: resetCookie })).text();
  assert.match(step2Html, /第二步：设置新管理员密码/);

  const done = await open.req('/api/auth/reset-password', {
    method: 'POST',
    cookie: resetCookie,
    body: { password: 'brand-new-password', confirmPassword: 'brand-new-password' },
  });
  assert.equal(done.status, 200);
  // 旧会话立即可验证失效
  assert.equal((await open.req('/api/apps', { cookie: oldSession })).status, 401);
  assert.equal((await open.req('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'brand-new-password' } })).status, 200);
});

test('public mode, password gate, case-sensitive question gate, encrypted admin display, history toggle and signed token downloads', async t => {
  const s = await bootService(t, { initialized: true });

  // 1. 公开安装应用：裸下载被拒 403，必须通过 /s/:releaseId 获取短时签名 Token
  const pubApp = (await (await s.req('/api/apps', { admin: true, method: 'POST', body: { name: 'Public App', ios_bundle_id: 'com.pub.ios' } })).json()).app;
  assert.equal(pubApp.install_auth_type, 'public');
  assert.equal(pubApp.show_history, false);
  const pubApk = (await (await s.req(`/api/apps/${pubApp.id}/releases`, { admin: true, method: 'POST', body: makeUpload('public-apk', 'pub.apk', { display_version: '1.0' }) })).json()).release;
  const pubIpa = (await (await s.req(`/api/apps/${pubApp.id}/releases`, { admin: true, method: 'POST', body: makeUpload('public-ipa', 'pub.ipa', { display_version: '1.1', build_version: '11' }) })).json()).release;

  // 裸链全部 403
  assert.equal((await s.req(`/releases/${pubApk.id}/download/package.apk`)).status, 403);
  assert.equal((await s.req(`/releases/${pubApk.id}/download`)).status, 403);
  assert.equal((await s.req(`/install/${pubIpa.id}/manifest.plist`)).status, 403);
  assert.equal((await s.req(`/install/${pubIpa.id}/package.ipa`)).status, 403);

  // 后台二维码指向对外安装页
  const adminQr = await (await s.req(`/releases/${pubApk.id}/qr`, { admin: true })).text();
  assert.equal(adminQr, await QRCode.toString(`https://apps.example.com/s/${pubApk.id}`, { type: 'svg', margin: 2, width: 256 }));

  // 公开安装页默认不显示历史版本
  const pubPageHtml = await (await s.req(`/s/${pubApk.id}`)).text();
  assert.match(pubPageHtml, /Public App/);
  assert.doesNotMatch(pubPageHtml, /历史版本/);
  const apkMatch = pubPageHtml.match(/href="https:\/\/apps\.example\.com(\/releases\/[^"]+\/download\/package\.apk\?token=[^"]+)"/);
  assert.ok(apkMatch);
  const apkSignedPath = apkMatch[1].replaceAll('&amp;', '&');
  assert.equal(await (await s.req(apkSignedPath)).text(), 'public-apk');
  // 跨 release 复用同一个 Token 必须返回 403
  const stolenToken = new URL('https://apps.example.com' + apkSignedPath).searchParams.get('token');
  assert.equal((await s.req(`/install/${pubIpa.id}/manifest.plist?token=${encodeURIComponent(stolenToken)}`)).status, 403);

  // iOS 安装页签发的 itms-services manifest 内嵌同一签名 Token 供系统无 Cookie 拉取 IPA
  const iosPageHtml = await (await s.req(`/s/${pubIpa.id}`)).text();
  const itmsMatch = iosPageHtml.match(/href="itms-services:\/\/\?action=download-manifest&amp;url=([^"]+)"/);
  assert.ok(itmsMatch);
  const manifestUrl = new URL(decodeURIComponent(itmsMatch[1]));
  const manifestRes = await s.req(manifestUrl.pathname + manifestUrl.search);
  assert.equal(manifestRes.status, 200);
  const manifestXml = await manifestRes.text();
  const ipaUrlMatch = manifestXml.match(/<string>(https:\/\/apps\.example\.com\/install\/[^<]+)<\/string>/);
  assert.ok(ipaUrlMatch);
  const ipaUrl = new URL(ipaUrlMatch[1].replaceAll('&amp;', '&'));
  assert.equal(await (await s.req(ipaUrl.pathname + ipaUrl.search)).text(), 'public-ipa');

  // 2. 开启 show_history 后，安装页底部展示历史版本列表
  const toggleRes = await s.req(`/api/apps/${pubApp.id}`, { admin: true, method: 'PATCH', body: { show_history: true } });
  assert.equal(toggleRes.status, 200);
  assert.equal((await toggleRes.json()).app.show_history, true);
  const withHistoryHtml = await (await s.req(`/s/${pubApk.id}`)).text();
  assert.match(withHistoryHtml, /历史版本/);
  assert.ok(withHistoryHtml.includes(`/s/${pubIpa.id}`));
  assert.match(withHistoryHtml, /当前版本/);

  // 3. 密码安装：加密落库、后台可见回显、门禁拦截、2 小时解锁记忆、改密即刻失效
  const pwdApp = (await (await s.req('/api/apps', {
    admin: true,
    method: 'POST',
    body: { name: 'Secret App', install_auth_type: 'password', install_password: 'MyPass#2026', show_history: true },
  })).json()).app;
  assert.equal(pwdApp.install_password, 'MyPass#2026');
  // 确认 SQLite 内部密文存储，不包含明文密码
  const rawRow = s.store.db.prepare('SELECT install_password_enc FROM apps WHERE id=?').get(pwdApp.id);
  assert.ok(rawRow.install_password_enc.startsWith('v1:'));
  assert.ok(!rawRow.install_password_enc.includes('MyPass#2026'));

  const pwdRel1 = (await (await s.req(`/api/apps/${pwdApp.id}/releases`, { admin: true, method: 'POST', body: makeUpload('secret-1', 's1.apk', { release_notes: '机密更新说明' }) })).json()).release;
  const pwdRel2 = (await (await s.req(`/api/apps/${pwdApp.id}/releases`, { admin: true, method: 'POST', body: makeUpload('secret-2', 's2.apk', { display_version: '2.0' }) })).json()).release;

  // 后台详情页回显密码供管理员一键复制
  const detailHtml = await (await s.req(`/releases/${pwdRel1.id}`, { admin: true })).text();
  assert.ok(detailHtml.includes('MyPass#2026'));
  assert.match(detailHtml, /一键复制链接 \+ 密码/);

  // 未解锁访问安装页不得泄露更新说明、历史版本或二维码
  const lockedHtml = await (await s.req(`/s/${pwdRel1.id}`)).text();
  assert.match(lockedHtml, /安装密码/);
  assert.doesNotMatch(lockedHtml, /机密更新说明/);
  assert.doesNotMatch(lockedHtml, /历史版本/);
  assert.equal((await s.req(`/s/${pwdRel1.id}/qr`)).status, 403);

  // 公网 Origin 允许提交验证，恶意 Origin 拒绝 403
  assert.equal((await s.req(`/api/s/${pwdRel1.id}/verify`, { method: 'POST', origin: 'https://evil.example', body: { credential: 'MyPass#2026' } })).status, 403);
  assert.equal((await s.req(`/api/s/${pwdRel1.id}/verify`, { method: 'POST', origin: 'https://apps.example.com', body: { credential: 'wrong' } })).status, 401);

  const unlockedRes = await s.req(`/api/s/${pwdRel1.id}/verify`, { method: 'POST', origin: 'https://apps.example.com', body: { credential: 'MyPass#2026' } });
  assert.equal(unlockedRes.status, 200);
  const unlockCookie = unlockedRes.headers.get('set-cookie').split(';')[0];
  assert.match(unlockedRes.headers.get('set-cookie'), /Max-Age=7200/);

  // 解锁后 2 小时内访问同应用任意版本免重复验证
  const unlockedHtml = await (await s.req(`/s/${pwdRel1.id}`, { cookie: unlockCookie })).text();
  assert.match(unlockedHtml, /机密更新说明/);
  assert.match(unlockedHtml, /历史版本/);
  assert.equal((await s.req(`/s/${pwdRel1.id}/qr`, { cookie: unlockCookie })).status, 200);
  const unlockedRel2Html = await (await s.req(`/s/${pwdRel2.id}`, { cookie: unlockCookie })).text();
  assert.match(unlockedRel2Html, /点击下载安装 APK/);

  const oldDownloadPath = unlockedHtml.match(/href="https:\/\/apps\.example\.com(\/releases\/[^"]+\/download\/package\.apk\?token=[^"]+)"/)[1].replaceAll('&amp;', '&');
  assert.equal(await (await s.req(oldDownloadPath)).text(), 'secret-1');

  // 管理员修改密码后，旧解锁 Cookie 与旧下载 Token 立即全部失效
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal((await s.req(`/api/apps/${pwdApp.id}`, { admin: true, method: 'PATCH', body: { install_password: 'Rotated#999' } })).status, 200);
  const relockedHtml = await (await s.req(`/s/${pwdRel1.id}`, { cookie: unlockCookie })).text();
  assert.match(relockedHtml, /安装密码/);
  assert.doesNotMatch(relockedHtml, /机密更新说明/);
  assert.equal((await s.req(oldDownloadPath)).status, 403);

  // 4. 回答问题安装：答案严格区分大小写
  const qaApp = (await (await s.req('/api/apps', {
    admin: true,
    method: 'POST',
    body: { name: 'QA App', install_auth_type: 'question', install_question: '项目代号？', install_answer: 'DeepThink-X' },
  })).json()).app;
  assert.equal(qaApp.install_question, '项目代号？');
  assert.equal(qaApp.install_answer, 'DeepThink-X');
  const qaRel = (await (await s.req(`/api/apps/${qaApp.id}/releases`, { admin: true, method: 'POST', body: makeUpload('qa-bytes', 'qa.apk') })).json()).release;

  const qaGateHtml = await (await s.req(`/s/${qaRel.id}`)).text();
  assert.match(qaGateHtml, /项目代号？/);
  assert.doesNotMatch(qaGateHtml, /DeepThink-X/);
  // 大小写不同必须拒绝
  assert.equal((await s.req(`/api/s/${qaRel.id}/verify`, { method: 'POST', origin: 'https://apps.example.com', body: { credential: 'deepthink-x' } })).status, 401);
  // 精确大小写（允许去除首尾空格）通过
  const qaOk = await s.req(`/api/s/${qaRel.id}/verify`, { method: 'POST', origin: 'https://apps.example.com', body: { credential: ' DeepThink-X ' } });
  assert.equal(qaOk.status, 200);
  const qaCookie = qaOk.headers.get('set-cookie').split(';')[0];
  assert.match(await (await s.req(`/s/${qaRel.id}`, { cookie: qaCookie })).text(), /点击下载安装 APK/);
});

test('existing schema v3 database auto-migrates cleanly to v4 with legacy env backfill and preserves data', async t => {
  const dir = await tempDir(t);
  const db = new Database(join(dir, 'app.sqlite'));
  const now = new Date().toISOString();
  const pwdHash = await hashPassword('v3-admin-pass-1');
  db.exec(`
    CREATE TABLE system_settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      admin_username TEXT NOT NULL,
      admin_password_hash TEXT NOT NULL,
      secret TEXT NOT NULL,
      session_version INTEGER NOT NULL DEFAULT 1,
      initialized_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE apps (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      created_at TEXT NOT NULL,
      ios_bundle_id TEXT,
      install_auth_type TEXT NOT NULL DEFAULT 'public',
      install_password_enc TEXT,
      install_question TEXT,
      install_answer_enc TEXT,
      show_history INTEGER NOT NULL DEFAULT 0,
      install_auth_updated_at TEXT NOT NULL
    );
    CREATE TABLE releases (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL REFERENCES apps(id),
      platform TEXT NOT NULL,
      environment TEXT,
      build_tag TEXT,
      display_version TEXT,
      build_version TEXT,
      bundle_id TEXT,
      release_notes TEXT,
      original_filename TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      published_at TEXT NOT NULL
    );
    PRAGMA user_version = 3;
  `);
  db.prepare('INSERT INTO system_settings VALUES (1,?,?,?,?,?,?)').run('legacy-admin', pwdHash, 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 2, now, now);
  db.prepare('INSERT INTO apps (id,name,description,created_at,ios_bundle_id,install_auth_type,show_history,install_auth_updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('app-v3', '存量应用', '保留数据', now, 'com.v3.app', 'public', 1, now);
  db.close();

  const s = await bootService(t, {
    dataDir: dir,
    initialized: false,
    envOverrides: {
      SITE_NAME: '旧环境站点',
      SITE_FOOTER: '旧环境页脚',
      SITE_LOGO_SHOW_NAME: 'true',
      PUBLIC_BASE_URL: 'https://legacy.example.com',
      ALLOWED_ORIGINS: 'https://legacy.example.com,http://localhost:3000',
      MAX_PACKAGE_BYTES: '104857600',
      SESSION_TTL_SECONDS: '259200',
    },
  });
  assert.equal(s.store.initialized, true);
  assert.equal(s.store.db.pragma('user_version', { simple: true }), 5);
  const sys = s.store.system();
  assert.equal(sys.admin_username, 'legacy-admin');
  assert.equal(sys.session_version, 2);
  assert.equal(sys.site_name, '旧环境站点');
  assert.equal(sys.site_footer, '旧环境页脚');
  assert.equal(sys.site_logo_show_name, true);
  assert.equal(sys.public_base_url, 'https://legacy.example.com');
  assert.deepEqual(sys.allowed_origins, ['https://legacy.example.com', 'http://localhost:3000']);
  assert.equal(sys.max_package_bytes, 104857600);
  assert.equal(sys.session_ttl_seconds, 259200);
  assert.equal(s.store.appAdmin('app-v3').name, '存量应用');

  const loginRes = await s.req('/api/auth/login', {
    method: 'POST',
    origin: 'https://legacy.example.com',
    body: { username: 'legacy-admin', password: 'v3-admin-pass-1' },
  });
  assert.equal(loginRes.status, 200);
});

test('admin system settings page updates branding, runtime limits, origin anti-lockout and admin credentials with forced relogin', async t => {
  const s = await bootService(t, {
    initialized: true,
    envOverrides: { ALLOWED_ORIGINS: 'https://rescue.example.com' },
  });

  // 未登录访问 /settings 重定向至登录页并保留 returnTo
  const anon = await s.req('/settings');
  assert.equal(anon.status, 302);
  assert.equal(anon.headers.get('location'), '/login?returnTo=%2Fsettings');
  assert.equal((await s.req('/api/settings')).status, 401);

  const loginRes = await s.req('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'admin-secret-123', returnTo: '/settings' },
  });
  assert.equal(loginRes.status, 200);
  assert.equal((await loginRes.json()).returnTo, '/settings');
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];

  const pageHtml = await (await s.req('/settings', { cookie })).text();
  assert.match(pageHtml, /系统设置/);
  assert.match(pageHtml, /action="\/api\/settings"/);
  assert.match(pageHtml, /action="\/api\/settings\/credentials"/);
  assert.match(pageHtml, /https:\/\/rescue\.example\.com/);

  // GET /api/settings 不得泄露 secret 或 admin_password_hash
  const apiGet = await (await s.req('/api/settings', { cookie })).json();
  assert.equal(apiGet.settings.admin_username, 'admin');
  assert.equal('secret' in apiGet.settings, false);
  assert.equal('admin_password_hash' in apiGet.settings, false);

  // 防自锁：移除当前请求 Origin 必须被 400 拦截
  const lockout = await s.req('/api/settings', {
    method: 'PATCH',
    cookie,
    origin: 'http://localhost:3000',
    body: { allowed_origins: 'https://only-other.example.com' },
  });
  assert.equal(lockout.status, 400);
  assert.equal((await lockout.json()).error.code, 'CURRENT_ORIGIN_REQUIRED');

  // 动态更新站点外观、对外地址、白名单、单包上限与会话有效期
  const updated = await s.req('/api/settings', {
    method: 'PATCH',
    cookie,
    origin: 'http://localhost:3000',
    body: {
      site_name: '西瓜测试分发台',
      site_footer: '热更新页脚文案',
      site_logo_show_name: 'false',
      public_base_url: 'https://dist.example.com',
      allowed_origins: 'http://localhost:3000\nhttps://dist.example.com',
      max_package_mb: '120',
      session_ttl_days: '3',
    },
  });
  assert.equal(updated.status, 200);
  const updatedJson = await updated.json();
  assert.equal(updatedJson.settings.site_name, '西瓜测试分发台');
  assert.equal(updatedJson.settings.site_footer, '热更新页脚文案');
  assert.equal(updatedJson.settings.site_logo_show_name, false);
  assert.equal(updatedJson.settings.public_base_url, 'https://dist.example.com');
  assert.deepEqual(updatedJson.settings.allowed_origins, ['http://localhost:3000', 'https://dist.example.com']);
  assert.equal(updatedJson.settings.max_package_bytes, 120 * 1048576);
  assert.equal(updatedJson.settings.session_ttl_seconds, 3 * 86400);

  // 页面渲染即时生效，且新加入的白名单域名与环境变量兜底域名均可写操作
  const appsHtml = await (await s.req('/apps', { cookie })).text();
  assert.match(appsHtml, /西瓜测试分发台/);
  assert.match(appsHtml, /热更新页脚文案/);
  assert.doesNotMatch(appsHtml, /class="brand-name"/);

  const createdAppRes = await s.req('/api/apps', {
    method: 'POST',
    cookie,
    origin: 'https://dist.example.com',
    body: { name: 'Dynamic URL App' },
  });
  assert.equal(createdAppRes.status, 201);
  const createdApp = (await createdAppRes.json()).app;

  // 环境变量兜底白名单生效
  const rescuePatch = await s.req(`/api/apps/${createdApp.id}`, {
    method: 'PATCH',
    cookie,
    origin: 'https://rescue.example.com',
    body: { description: 'via env fallback' },
  });
  assert.equal(rescuePatch.status, 200);

  // 验证对外地址热更新与单包大小限制实时生效
  assert.equal((await s.req('/api/settings', { method: 'PATCH', cookie, body: { max_package_bytes: 8 } })).status, 200);
  assert.equal((await s.req(`/api/apps/${createdApp.id}/releases`, { method: 'POST', cookie, body: makeUpload('0123456789', 'big.apk') })).status, 413);
  const okUpload = await s.req(`/api/apps/${createdApp.id}/releases`, { method: 'POST', cookie, body: makeUpload('1234', 'ok.apk') });
  assert.equal(okUpload.status, 201);
  assert.ok((await okUpload.json()).shareUrl.startsWith('https://dist.example.com/s/'));

  // 验证会话有效期变更在下一次登录生效（3 天 = 259200 秒）
  const relogin = await s.req('/api/auth/login', {
    method: 'POST',
    origin: 'https://dist.example.com',
    body: { username: 'admin', password: 'admin-secret-123' },
  });
  assert.equal(relogin.status, 200);
  assert.match(relogin.headers.get('set-cookie'), /Max-Age=259200/);

  // 修改管理员账号与密码：当前密码错误被拒、无变更被拒、确认密码不一致被拒
  assert.equal((await s.req('/api/settings/credentials', {
    method: 'POST',
    cookie,
    body: { username: 'new-admin', currentPassword: 'wrong-password' },
  })).status, 401);

  assert.equal((await s.req('/api/settings/credentials', {
    method: 'POST',
    cookie,
    body: { username: 'admin', currentPassword: 'admin-secret-123' },
  })).status, 400);

  assert.equal((await s.req('/api/settings/credentials', {
    method: 'POST',
    cookie,
    body: { username: 'admin', currentPassword: 'admin-secret-123', newPassword: 'new-password-1', confirmPassword: 'new-password-2' },
  })).status, 400);

  // 仅修改用户名（不改密码）：递增 session_version 踢出旧会话并跳回 /login?updated=1
  const renameRes = await s.req('/api/settings/credentials', {
    method: 'POST',
    cookie,
    body: { username: 'chief-admin', currentPassword: 'admin-secret-123' },
  });
  assert.equal(renameRes.status, 200);
  assert.equal((await renameRes.json()).returnTo, '/login?updated=1');
  assert.match(renameRes.headers.get('set-cookie'), /Expires=Thu, 01 Jan 1970/);
  assert.equal((await s.req('/api/apps', { cookie })).status, 401);

  const loginUpdatedHtml = await (await s.req('/login?updated=1')).text();
  assert.match(loginUpdatedHtml, /管理员账号或密码已更新/);

  // 旧用户名不可登录，新用户名 + 原密码登录成功
  assert.equal((await s.req('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin-secret-123' } })).status, 401);
  const newUserLogin = await s.req('/api/auth/login', { method: 'POST', body: { username: 'chief-admin', password: 'admin-secret-123' } });
  assert.equal(newUserLogin.status, 200);
  const cookie2 = newUserLogin.headers.get('set-cookie').split(';')[0];

  // 同时修改用户名与密码 -> 再次踢出旧会话并要求用新密码重登
  const changePwdRes = await s.req('/api/settings/credentials', {
    method: 'POST',
    cookie: cookie2,
    body: {
      username: 'root-admin',
      currentPassword: 'admin-secret-123',
      newPassword: 'brand-new-pass-2026',
      confirmPassword: 'brand-new-pass-2026',
    },
  });
  assert.equal(changePwdRes.status, 200);
  assert.equal((await changePwdRes.json()).returnTo, '/login?updated=1');
  assert.equal((await s.req('/api/apps', { cookie: cookie2 })).status, 401);
  assert.equal((await s.req('/api/auth/login', { method: 'POST', body: { username: 'root-admin', password: 'admin-secret-123' } })).status, 401);
  assert.equal((await s.req('/api/auth/login', { method: 'POST', body: { username: 'root-admin', password: 'brand-new-pass-2026' } })).status, 200);
});

test('custom release environments and build tags work across /setup, /settings, upload, badge rendering and legacy release edits', async t => {
  const s = await bootService(t, { initialized: false });

  // 1. /setup 默认预填推荐值
  const setupHtml = await (await s.req('/setup')).text();
  assert.match(setupHtml, /name="environments" value="qa, stage"/);
  assert.match(setupHtml, /name="build_tags" value="preview, development, adhoc"/);

  // 2. /api/setup 校验：禁止留空、中文逗号/非英文字符、数字或符号开头、超长或超过 20 项
  const baseSetup = {
    username: 'admin',
    password: 'password-123',
    confirmPassword: 'password-123',
    allowed_origins: 'http://localhost:3000',
  };
  for (const [badEnv, expectedCode] of [
    ['', 'ENVIRONMENTS_REQUIRED'],
    [' , \n ', 'ENVIRONMENTS_REQUIRED'],
    ['qa，stage', 'INVALID_ENVIRONMENTS'],
    ['测试, stage', 'INVALID_ENVIRONMENTS'],
    ['qa env', 'INVALID_ENVIRONMENTS'],
    ['1qa', 'INVALID_ENVIRONMENTS'],
    ['-leading-dash', 'INVALID_ENVIRONMENTS'],
    ['a'.repeat(33), 'INVALID_ENVIRONMENTS'],
    [Array.from({ length: 21 }, (_, i) => `env${i}`).join(','), 'INVALID_ENVIRONMENTS'],
  ]) {
    const res = await s.req('/api/setup', { method: 'POST', body: { ...baseSetup, environments: badEnv } });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error.code, expectedCode);
    if (expectedCode === 'INVALID_ENVIRONMENTS') {
      assert.match(body.error.message, /请使用英文逗号分隔/);
      assert.match(body.error.message, /英文字母开头/);
    }
  }
  for (const [badTag, expectedCode] of [
    ['', 'BUILD_TAGS_REQUIRED'],
    ['preview，adhoc', 'INVALID_BUILD_TAGS'],
    ['灰度', 'INVALID_BUILD_TAGS'],
    ['9beta', 'INVALID_BUILD_TAGS'],
    ['.dotstart', 'INVALID_BUILD_TAGS'],
  ]) {
    const res = await s.req('/api/setup', { method: 'POST', body: { ...baseSetup, build_tags: badTag } });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error.code, expectedCode);
    if (expectedCode === 'INVALID_BUILD_TAGS') {
      assert.match(body.error.message, /请使用英文逗号分隔/);
      assert.match(body.error.message, /英文字母开头/);
    }
  }

  // 3. 使用自定义英文环境与构建标签完成初始化（自动去重并保留填写顺序）
  const initRes = await s.req('/api/setup', {
    method: 'POST',
    body: {
      ...baseSetup,
      public_base_url: 'https://apps.example.com',
      environments: 'dev, uat-1, prod_2, dev',
      build_tags: 'nightly, rc.1',
    },
  });
  assert.equal(initRes.status, 201);
  const cookie = initRes.headers.get('set-cookie').split(';')[0];
  assert.deepEqual(s.store.system().environments, ['dev', 'uat-1', 'prod_2']);
  assert.deepEqual(s.store.system().build_tags, ['nightly', 'rc.1']);

  const appRes = await s.req('/api/apps', {
    method: 'POST',
    cookie,
    body: { name: 'Custom Tag App', show_history: true },
  });
  const createdApp = (await appRes.json()).app;

  // 应用详情上传表单下拉框动态渲染自定义选项，不再包含已替换的默认项
  const appPageHtml = await (await s.req(`/apps/${createdApp.id}`, { cookie })).text();
  assert.match(appPageHtml, /<option value="uat-1">uat-1<\/option>/);
  assert.match(appPageHtml, /<option value="rc\.1">rc\.1<\/option>/);
  assert.doesNotMatch(appPageHtml, /<option value="adhoc">/);

  // 上传不在当前配置中的旧默认项被拒绝
  const rejectedDefaultUpload = await s.req(`/api/apps/${createdApp.id}/releases`, {
    method: 'POST',
    cookie,
    body: makeUpload('apk-bytes', 'bad.apk', { environment: 'qa', build_tag: 'adhoc' }),
  });
  assert.equal(rejectedDefaultUpload.status, 400);
  assert.equal((await rejectedDefaultUpload.json()).error.code, 'INVALID_TAG');

  // 上传自定义英文标签成功入库（验证 SQLite 无硬编码枚举拦截）并渲染自定义安全徽章类
  const okUpload = await s.req(`/api/apps/${createdApp.id}/releases`, {
    method: 'POST',
    cookie,
    body: makeUpload('apk-bytes', 'custom.apk', {
      environment: 'uat-1',
      build_tag: 'rc.1',
      display_version: '2.1.0',
      release_notes: '初始说明',
    }),
  });
  assert.equal(okUpload.status, 201);
  const { release } = await okUpload.json();
  assert.equal(release.environment, 'uat-1');
  assert.equal(release.build_tag, 'rc.1');

  for (const pageUrl of [`/apps/${createdApp.id}`, `/releases/${release.id}`, `/s/${release.id}`]) {
    const html = await (await s.req(pageUrl, { cookie })).text();
    assert.match(html, /release-badge--env-custom">uat-1<\/span>/);
  }
  const installHtml = await (await s.req(`/s/${release.id}`)).text();
  assert.match(installHtml, /release-badge--tag-custom">rc\.1<\/span>/);

  // 4. 系统设置页动态修改选项（拒绝清空与中文，支持换行分隔）
  assert.equal((await s.req('/api/settings', { method: 'PATCH', cookie, body: { environments: '' } })).status, 400);
  assert.equal((await s.req('/api/settings', { method: 'PATCH', cookie, body: { build_tags: '内测' } })).status, 400);

  const patchRes = await s.req('/api/settings', {
    method: 'PATCH',
    cookie,
    body: {
      environments: 'staging\nprod',
      build_tags: 'release',
    },
  });
  assert.equal(patchRes.status, 200);
  const patchedSettings = (await patchRes.json()).settings;
  assert.deepEqual(patchedSettings.environments, ['staging', 'prod']);
  assert.deepEqual(patchedSettings.build_tags, ['release']);

  // 5. 修改配置后：新上传不可再选已移除的旧标签 uat-1 / rc.1，仅允许新配置项或留空
  const oldTagNewUpload = await s.req(`/api/apps/${createdApp.id}/releases`, {
    method: 'POST',
    cookie,
    body: makeUpload('apk-2', 'old.apk', { environment: 'uat-1', build_tag: 'release' }),
  });
  assert.equal(oldTagNewUpload.status, 400);

  const newTagUpload = await s.req(`/api/apps/${createdApp.id}/releases`, {
    method: 'POST',
    cookie,
    body: makeUpload('apk-3', 'new.apk', { environment: 'staging', build_tag: 'release' }),
  });
  assert.equal(newTagUpload.status, 201);

  // 6. 历史旧值兼容：已发布的 uat-1 / rc.1 原样展示，发版设置回显「历史标签」且允许保留原值编辑其他字段
  const legacyEditHtml = await (await s.req(`/releases/${release.id}/settings`, { cookie })).text();
  assert.match(legacyEditHtml, /<option value="uat-1" selected>uat-1（历史标签）<\/option>/);
  assert.match(legacyEditHtml, /<option value="rc\.1" selected>rc\.1（历史标签）<\/option>/);

  const keepLegacyEdit = await s.req(`/api/releases/${release.id}`, {
    method: 'PATCH',
    cookie,
    body: {
      environment: 'uat-1',
      build_tag: 'rc.1',
      release_notes: '保留历史标签仅改说明',
    },
  });
  assert.equal(keepLegacyEdit.status, 200);
  const keptRelease = (await keepLegacyEdit.json()).release;
  assert.equal(keptRelease.environment, 'uat-1');
  assert.equal(keptRelease.build_tag, 'rc.1');
  assert.equal(keptRelease.release_notes, '保留历史标签仅改说明');

  // 试图改为既非当前配置也非该条记录原值的未知标签仍被拒绝
  const unknownLegacyEdit = await s.req(`/api/releases/${release.id}`, {
    method: 'PATCH',
    cookie,
    body: { environment: 'unknown-env' },
  });
  assert.equal(unknownLegacyEdit.status, 400);
  assert.equal((await unknownLegacyEdit.json()).error.code, 'INVALID_TAG');

  // 允许将历史记录切换为新配置项或清空为未指定
  const migrateLegacyEdit = await s.req(`/api/releases/${release.id}`, {
    method: 'PATCH',
    cookie,
    body: { environment: 'prod', build_tag: '' },
  });
  assert.equal(migrateLegacyEdit.status, 200);
  const migrated = (await migrateLegacyEdit.json()).release;
  assert.equal(migrated.environment, 'prod');
  assert.equal(migrated.build_tag, null);
});

test('existing schema v4 database auto-migrates cleanly to v5 with optional TIME_ZONE seed', async t => {
  const createV4Db = async (dir) => {
    const db = new Database(join(dir, 'app.sqlite'));
    const now = new Date().toISOString();
    const pwdHash = await hashPassword('v4-admin-pass-1');
    db.exec(`
      CREATE TABLE system_settings (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        admin_username TEXT NOT NULL,
        admin_password_hash TEXT NOT NULL,
        secret TEXT NOT NULL,
        session_version INTEGER NOT NULL DEFAULT 1,
        site_name TEXT,
        site_footer TEXT,
        site_logo_show_name INTEGER,
        public_base_url TEXT,
        allowed_origins TEXT NOT NULL DEFAULT '',
        environments TEXT NOT NULL DEFAULT 'qa,stage',
        build_tags TEXT NOT NULL DEFAULT 'preview,development,adhoc',
        max_package_bytes INTEGER NOT NULL DEFAULT 262144000,
        session_ttl_seconds INTEGER NOT NULL DEFAULT 604800,
        initialized_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE apps (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        created_at TEXT NOT NULL,
        ios_bundle_id TEXT,
        icon_mime TEXT,
        icon_updated_at TEXT,
        install_auth_type TEXT NOT NULL DEFAULT 'public',
        install_password_enc TEXT,
        install_question TEXT,
        install_answer_enc TEXT,
        show_history INTEGER NOT NULL DEFAULT 0,
        install_auth_updated_at TEXT NOT NULL
      );
      CREATE TABLE releases (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL REFERENCES apps(id),
        platform TEXT NOT NULL,
        environment TEXT,
        build_tag TEXT,
        display_version TEXT,
        build_version TEXT,
        bundle_id TEXT,
        release_notes TEXT,
        original_filename TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        published_at TEXT NOT NULL
      );
      PRAGMA user_version = 4;
    `);
    db.prepare('INSERT INTO system_settings VALUES (1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      'v4-admin',
      pwdHash,
      'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      1,
      'V4 站点',
      null,
      null,
      'https://v4.example.com',
      'http://localhost:3000',
      'qa,stage',
      'preview,development,adhoc',
      262144000,
      604800,
      now,
      now,
    );
    db.prepare('INSERT INTO apps (id,name,description,created_at,ios_bundle_id,install_auth_type,show_history,install_auth_updated_at) VALUES (?,?,?,?,?,?,?,?)')
      .run('app-v4', 'V4 应用', '保留数据', now, null, 'public', 0, now);
    db.close();
  };

  const dirWithSeed = await tempDir(t);
  await createV4Db(dirWithSeed);
  const seeded = await bootService(t, {
    dataDir: dirWithSeed,
    initialized: false,
    envOverrides: { TIME_ZONE: 'America/New_York' },
  });
  assert.equal(seeded.store.db.pragma('user_version', { simple: true }), 5);
  assert.equal(seeded.store.system().time_zone, 'America/New_York');
  assert.equal(seeded.store.system().site_name, 'V4 站点');
  assert.equal(seeded.store.appAdmin('app-v4').name, 'V4 应用');

  const dirAuto = await tempDir(t);
  await createV4Db(dirAuto);
  const auto = await bootService(t, {
    dataDir: dirAuto,
    initialized: false,
  });
  assert.equal(auto.store.db.pragma('user_version', { simple: true }), 5);
  assert.equal(auto.store.system().time_zone, null);
});

test('system settings time_zone defaults to server time zone, validates IANA zones, updates rendered timestamps and resets to auto', async t => {
  const s = await bootService(t, {
    initialized: true,
    envOverrides: { TIME_ZONE: 'UTC' },
    initOptions: { time_zone: 'UTC' },
  });

  const loginRes = await s.req('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'admin-secret-123' },
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];

  const appRes = await s.req('/api/apps', {
    method: 'POST',
    cookie,
    body: { name: 'Timezone App' },
  });
  assert.equal(appRes.status, 201);
  const { app } = await appRes.json();

  const uploadRes = await s.req(`/api/apps/${app.id}/releases`, {
    method: 'POST',
    cookie,
    body: makeUpload('apk-tz', 'tz.apk', { display_version: '1.0.0', build_version: '1' }),
  });
  assert.equal(uploadRes.status, 201);
  const { release } = await uploadRes.json();

  // 初始设置来自 initOptions: UTC
  const initialGet = await (await s.req('/api/settings', { cookie })).json();
  assert.equal(initialGet.settings.time_zone, 'UTC');

  // 非法值被 400 INVALID_TIME_ZONE 拒绝
  for (const invalidZone of ['Mars/Phobos', 123, { zone: 'UTC' }]) {
    const badRes = await s.req('/api/settings', {
      method: 'PATCH',
      cookie,
      body: { time_zone: invalidZone },
    });
    assert.equal(badRes.status, 400);
    assert.equal((await badRes.json()).error.code, 'INVALID_TIME_ZONE');
  }

  // 切换为 Asia/Shanghai 并校验页面展示时间即时变更
  const shanghaiRes = await s.req('/api/settings', {
    method: 'PATCH',
    cookie,
    body: { time_zone: 'Asia/Shanghai' },
  });
  assert.equal(shanghaiRes.status, 200);
  assert.equal((await shanghaiRes.json()).settings.time_zone, 'Asia/Shanghai');

  const shanghaiFormatted = formatDateTime(release.published_at, 'zh-CN', 'Asia/Shanghai');
  const utcFormatted = formatDateTime(release.published_at, 'zh-CN', 'UTC');
  const releaseShanghaiHtml = await (await s.req(`/releases/${release.id}`, { cookie })).text();
  assert.ok(releaseShanghaiHtml.includes(shanghaiFormatted));

  // 切换回 UTC 对比渲染结果
  const utcRes = await s.req('/api/settings', {
    method: 'PATCH',
    cookie,
    body: { time_zone: 'UTC' },
  });
  assert.equal(utcRes.status, 200);
  const releaseUtcHtml = await (await s.req(`/releases/${release.id}`, { cookie })).text();
  assert.ok(releaseUtcHtml.includes(utcFormatted));
  if (shanghaiFormatted !== utcFormatted) {
    assert.ok(!releaseUtcHtml.includes(shanghaiFormatted));
  }

  // 清空为空字符串或 auto 恢复为跟随服务器时区（即使启动时配置了 TIME_ZONE=UTC 也不再回退环境变量）
  const resetEmptyRes = await s.req('/api/settings', {
    method: 'PATCH',
    cookie,
    body: { time_zone: '' },
  });
  assert.equal(resetEmptyRes.status, 200);
  assert.equal((await resetEmptyRes.json()).settings.time_zone, null);

  const serverTimeZone = getSystemTimeZone();
  const serverFormatted = formatDateTime(release.published_at, 'zh-CN', serverTimeZone);
  const releaseServerHtml = await (await s.req(`/releases/${release.id}`, { cookie })).text();
  assert.ok(releaseServerHtml.includes(serverFormatted));

  const settingsHtml = await (await s.req('/settings', { cookie })).text();
  assert.ok(settingsHtml.includes(`跟随服务器时区（当前：${serverTimeZone}）`));

  // 同时验证 'auto' 也会归一为 null
  assert.equal((await s.req('/api/settings', { method: 'PATCH', cookie, body: { time_zone: 'UTC' } })).status, 200);
  const resetAutoRes = await s.req('/api/settings', {
    method: 'PATCH',
    cookie,
    body: { time_zone: 'auto' },
  });
  assert.equal(resetAutoRes.status, 200);
  assert.equal((await resetAutoRes.json()).settings.time_zone, null);
});
