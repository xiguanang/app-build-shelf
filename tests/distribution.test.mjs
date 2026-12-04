import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import http from 'node:http';
import { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { SignJWT } from 'jose';
import Database from 'better-sqlite3';
import QRCode from 'qrcode';
import { loadConfig, parseAllowedOrigins, parsePublicBaseUrl, publicOrigin } from '../dist/src/config.js';
import { Store } from '../dist/src/db.js';
import { Storage } from '../dist/src/storage.js';
import { createApp } from '../dist/src/server.js';
import { hashPassword, safeReturnTo, sessionKey, signDownloadToken, signSession } from '../dist/src/auth.js';

const parent = new URL('../.tmp/phase-01-apk-distribution/', import.meta.url).pathname;
const secret = randomBytes(32).toString('base64');
const adminUsername = 'admin';
const adminPassword = 'test-only-admin-123';

function env(dataDir, overrides = {}) {
  return {
    NODE_ENV: 'test',
    SESSION_SECRET: secret,
    ALLOWED_ORIGINS: 'http://localhost:3000,https://apps.example.com',
    PUBLIC_BASE_URL: 'http://localhost:3000',
    DATA_DIR: dataDir,
    ...overrides,
  };
}

async function directory(t) {
  await mkdir(parent, { recursive: true });
  const path = await mkdtemp(join(parent, 'integration-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function initializedStore(path, initOptions = {}) {
  const store = new Store(path);
  store.initialize(adminUsername, await hashPassword(adminPassword), {
    public_base_url: 'http://localhost:3000',
    allowed_origins: ['http://localhost:3000', 'https://apps.example.com'],
    ...initOptions,
  });
  return store;
}

async function service(t, overrides = {}, hook) {
  const path = await directory(t);
  const { PUBLIC_BASE_URL, ALLOWED_ORIGINS, MAX_PACKAGE_BYTES, SESSION_TTL_SECONDS, ...envOverrides } = overrides;
  const config = loadConfig({
    NODE_ENV: 'test',
    SESSION_SECRET: secret,
    DATA_DIR: path,
    ...envOverrides,
  });
  const initOptions = {
    public_base_url: PUBLIC_BASE_URL !== undefined ? (PUBLIC_BASE_URL || null) : (config.production ? 'https://apps.example.com' : 'http://localhost:3000'),
    allowed_origins: ALLOWED_ORIGINS !== undefined
      ? ALLOWED_ORIGINS.split(',').map(v => v.trim()).filter(Boolean)
      : ['http://localhost:3000', 'https://apps.example.com'],
    ...(MAX_PACKAGE_BYTES !== undefined ? { max_package_bytes: Number(MAX_PACKAGE_BYTES) } : {}),
    ...(SESSION_TTL_SECONDS !== undefined ? { session_ttl_seconds: Number(SESSION_TTL_SECONDS) } : {}),
  };
  const store = await initializedStore(path, initOptions);
  const storage = new Storage(config, store, hook);
  const server = createApp({ config, store, storage }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  async function request(path, { admin, cookie, origin = store.system().public_base_url, body, method = 'GET', headers = {}, redirect = 'manual' } = {}) {
    if (admin) cookie = `app_build_shelf_session=${await signSession(config, store)}`;
    if (cookie) headers = { ...headers, Cookie: cookie };
    if (origin !== null) headers.Origin = origin;
    if (body && !(body instanceof FormData) && typeof body !== 'string') {
      headers['Content-Type'] = 'application/json'; body = JSON.stringify(body);
    }
    return fetch(base + path, { method, headers, body, redirect });
  }
  async function tokenFor(release) {
    return signDownloadToken(release, store.app(release.app_id), config, store);
  }
  return { path, config, store, storage, server, base, request, tokenFor };
}

function form(bytes = Buffer.from('apk bytes'), filename = 'same.apk', fields = {}) {
  const value = new FormData();
  value.append('package', new Blob([bytes]), filename);
  for (const [key, item] of Object.entries(fields)) value.append(key, item);
  return value;
}

async function upload(s, application, data = form()) {
  return s.request(`/api/apps/${application.id}/releases`, { admin: true, method: 'POST', body: data });
}

async function noArtifacts(s, application) {
  assert.equal(s.store.releases(application.id).length, 0);
  assert.deepEqual(await readdir(join(s.path, 'uploads')), []);
  assert.deepEqual(await readdir(join(s.path, 'packages', application.id)).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error)), []);
}

test('configuration rejects unsafe startup values and public URL parser permits only explicit local development HTTP', async t => {
  const path = await directory(t);
  for (const [name, overrides] of Object.entries({
    shortKey: { SESSION_SECRET: Buffer.from('short').toString('base64') },
    invalidKey: { SESSION_SECRET: secret + '?' },
    badResetFlag: { PASSWORD_RESET_ENABLED: 'yes' },
    missingResetSecret: { PASSWORD_RESET_ENABLED: 'true', PASSWORD_RESET_SECRET: '' },
    shortResetSecret: { PASSWORD_RESET_ENABLED: 'true', PASSWORD_RESET_SECRET: 'short-key' },
    relativeData: { DATA_DIR: './data' },
    badPort: { PORT: 'NaN' },
    infiniteTrust: { TRUSTED_PROXY_CIDRS: '0.0.0.0/0' },
    badTrust: { TRUSTED_PROXY_CIDRS: 'loopback' },
  })) await t.test(name, () => assert.throws(() => loadConfig(env(path, overrides))));
  for (const [name, raw, prod] of [
    ['productionHttp', 'http://localhost:3000', true],
    ['externalHttp', 'http://example.com', false],
    ['urlPath', 'https://example.com/path', false],
    ['urlCredentials', 'https://user:password@example.com', false],
    ['urlQuery', 'https://example.com?x=1', false],
    ['urlFragment', 'https://example.com#x', false],
    ['invalidUrl', 'invalid URL containing private input', false],
  ]) await t.test(name, () => assert.throws(() => parsePublicBaseUrl(raw, prod)));
  assert.equal(parsePublicBaseUrl('http://localhost:3000', false), 'http://localhost:3000');
  assert.equal(parsePublicBaseUrl('https://apps.example.com', true), 'https://apps.example.com');
  assert.equal(loadConfig(env(path, { SESSION_SECRET: '' })).secret, null);
  assert.equal(loadConfig(env(path)).production, false);
  assert.equal(loadConfig(env(path, { NODE_ENV: 'production' })).production, true);
});

test('SQLite enforces real schema and refuses damaged or unrelated databases', async t => {
  const path = await directory(t);
  const store = await initializedStore(path);
  try {
    assert.equal(store.db.pragma('foreign_keys', { simple: true }), 1);
    assert.equal(store.db.pragma('journal_mode', { simple: true }), 'wal');
    assert.equal(store.db.pragma('synchronous', { simple: true }), 2);
    assert.ok(store.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='releases_app_time'").get());
    assert.throws(() => store.createApp('  ', ''));
    const app = store.createApp(' duplicate ', '  ');
    store.createApp('duplicate', null);
    assert.equal(app.name, 'duplicate'); assert.equal(app.description, null);
    assert.equal(store.apps()[0].latest_published_at, null);
    assert.throws(() => store.db.prepare('INSERT INTO apps (id,name,description,created_at,install_auth_updated_at) VALUES (?,?,?,?,?)').run('id', '', null, new Date().toISOString(), new Date().toISOString()));
  } finally { store.close(); }
  const broken = join(path, 'broken'); await mkdir(broken); await writeFile(join(broken, 'app.sqlite'), 'not sqlite');
  assert.throws(() => new Store(broken));
  assert.equal(await readFile(join(broken, 'app.sqlite'), 'utf8'), 'not sqlite');
  const unknown = join(path, 'unknown'); await mkdir(unknown);
  const db = new Database(join(unknown, 'app.sqlite')); db.exec('CREATE TABLE unrelated (id TEXT)'); db.close();
  assert.throws(() => new Store(unknown), /Unsupported/);
  const file = join(path, 'not-directory'); await writeFile(file, 'x');
  assert.throws(() => new Store(file));
  const denied = join(path, 'denied'); await mkdir(denied); await chmod(denied, 0o500);
  try { assert.throws(() => new Store(denied)); } finally { await chmod(denied, 0o700); }
});

test('real HTTP loop: admin logs in, publishes, gets share page QR and signed download', async t => {
  const s = await service(t);
  let response = await s.request('/api/auth/login', { method: 'POST', body: { username: adminUsername, password: adminPassword } });
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie').split(';')[0];
  assert.match(response.headers.get('set-cookie'), /HttpOnly/); assert.match(response.headers.get('set-cookie'), /SameSite=Lax/);
  assert.doesNotMatch(response.headers.get('set-cookie'), /Domain=/);
  response = await s.request('/api/apps', { method: 'POST', cookie, body: { name: ' 测试应用 ', description: '第一份测试包' } });
  assert.equal(response.status, 201); const application = (await response.json()).app;
  response = await s.request(`/apps/${application.id}`, { admin: true }); assert.match(await response.text(), /暂无发布记录/);
  response = await s.request(`/api/apps/${application.id}/releases`, { cookie, method: 'POST', body: form(Buffer.from('known apk bytes'), 'same.APK', { environment: 'qa', build_tag: 'adhoc', release_notes: '第一行\n第二行' }) });
  assert.equal(response.status, 201); const { release, detailUrl, shareUrl } = await response.json();
  assert.equal(detailUrl, `${s.store.system().public_base_url}/releases/${release.id}`);
  assert.equal(shareUrl, `${s.store.system().public_base_url}/s/${release.id}`);
  assert.equal(release.environment, 'qa'); assert.equal(release.size_bytes, 15);

  response = await s.request(`/releases/${release.id}`); assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/login?returnTo=${encodeURIComponent(`/releases/${release.id}`)}`);
  response = await s.request('/api/auth/login', { method: 'POST', body: { username: adminUsername, password: adminPassword, returnTo: `/releases/${release.id}` } });
  assert.equal((await response.json()).returnTo, `/releases/${release.id}`);

  response = await s.request(`/releases/${release.id}`, { cookie, headers: { Host: 'evil.example.com' } });
  const html = await response.text(); assert.match(html, /第一行\r?\n第二行/); assert.ok(html.includes(shareUrl)); assert.doesNotMatch(html, /evil\.example\.com/);
  response = await s.request(`/releases/${release.id}/qr`, { cookie });
  assert.equal(await response.text(), await QRCode.toString(shareUrl, { type: 'svg', margin: 2, width: 256 }));

  // 裸链拒绝 403；通过对外安装页签发的短时 Token 正常下载
  assert.equal((await s.request(`/releases/${release.id}/download`)).status, 403);
  const installHtml = await (await s.request(`/s/${release.id}`)).text();
  const token = new URL(installHtml.match(/href="([^"]+\/download\/package\.apk\?token=[^"]+)"/)[1].replaceAll('&amp;', '&')).searchParams.get('token');
  response = await s.request(`/releases/${release.id}/download?token=${encodeURIComponent(token)}`);
  assert.equal(await response.text(), 'known apk bytes');
  response = await s.request('/api/auth/logout', { method: 'POST', cookie, body: {} });
  assert.match(response.headers.get('set-cookie'), /Expires=Thu, 01 Jan 1970/);
});

test('server permissions, origin checks and safe redirect cannot be bypassed', async t => {
  const s = await service(t); const application = s.store.createApp('app', null);
  for (const path of ['/api/apps', `/api/apps/${application.id}/releases`, '/api/releases/missing', '/releases/missing/qr']) {
    const response = await s.request(path); assert.equal(response.status, 401, path); assert.match(response.headers.get('cache-control'), /no-store/);
  }
  for (const origin of [null, 'https://evil.example', s.store.system().public_base_url + '/']) {
    for (const path of ['/api/auth/login', '/api/auth/logout', '/api/apps', `/api/apps/${application.id}/releases`]) {
      assert.equal((await s.request(path, { origin, admin: true, method: 'POST', body: {} })).status, 403);
    }
  }
  assert.equal((await s.request('/api/apps/no-such-app/releases', { method: 'POST', admin: true, body: form() })).status, 404);
  assert.deepEqual(await readdir(s.path), ['app.sqlite', 'app.sqlite-shm', 'app.sqlite-wal']);
  for (const bad of ['https://evil.example', '//evil.example', '/apps/../login', '/apps?evil=1', '/releases/abc', ['x']]) assert.equal(safeReturnTo(bad), '/apps');
});

test('session verification rejects tampering, expiry, wrong issuer/audience/purpose/sub/sv/algorithm and rotated key', async t => {
  const s = await service(t, { NODE_ENV: 'production', PUBLIC_BASE_URL: 'https://apps.example.com' });
  let response = await s.request('/api/auth/login', { method: 'POST', body: { username: adminUsername, password: adminPassword } });
  assert.match(response.headers.get('set-cookie'), /; Secure/);
  for (const changes of [{ exp: 1 }, { iss: 'other' }, { aud: 'app-build-shelf:install' }, { purpose: 'install' }, { sub: 'other' }, { sv: 99 }, { exp: undefined }]) {
    const token = await new SignJWT({
      iss: 'app-build-shelf', aud: 'app-build-shelf:session', purpose: 'session', sub: adminUsername, sv: 1,
      iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 60, ...changes,
    }).setProtectedHeader({ alg: 'HS256' }).sign(sessionKey(s.config, s.store));
    assert.equal((await s.request('/api/apps', { cookie: `app_build_shelf_session=${token}` })).status, 401);
  }
  const wrongAlgorithm = await new SignJWT({ purpose: 'session', sub: adminUsername, sv: 1 })
    .setIssuer('app-build-shelf').setAudience('app-build-shelf:session').setIssuedAt().setExpirationTime('1h')
    .setProtectedHeader({ alg: 'HS384' }).sign(sessionKey(s.config, s.store));
  assert.equal((await s.request('/api/apps', { cookie: `app_build_shelf_session=${wrongAlgorithm}` })).status, 401);
  const token = await signSession(s.config, s.store);
  for (const invalid of [token.slice(0, -5) + 'wrong', await signSession({ ...s.config, secret: randomBytes(32) }, s.store)]) {
    assert.equal((await s.request('/api/apps', { cookie: `app_build_shelf_session=${invalid}` })).status, 401);
  }
});

test('login limit counts only failed passwords and untrusted forwarding cannot choose the client IP', async t => {
  const s = await service(t);
  for (let i = 0; i < 12; i++) assert.equal((await s.request('/api/auth/login', { method: 'POST', body: { username: adminUsername, password: adminPassword } })).status, 200);
  for (let i = 0; i < 10; i++) assert.equal((await s.request('/api/auth/login', { method: 'POST', body: { username: adminUsername, password: 'bad' } })).status, 401);
  const response = await s.request('/api/auth/login', { method: 'POST', body: { username: adminUsername, password: 'bad' }, headers: { 'X-Forwarded-For': '203.0.113.50' } });
  assert.equal(response.status, 429); assert.ok(Number(response.headers.get('retry-after')) > 0);
  assert.equal((await s.request('/api/apps', { admin: true })).status, 200);
});

test('upload rejects invalid multipart and boundaries without visible records or foreign cleanup', async t => {
  const s = await service(t, { MAX_PACKAGE_BYTES: '16' }); const application = s.store.createApp('app', null);
  const orphan = join(s.path, 'uploads', 'preexisting-unknown'); await mkdir(orphan, { recursive: true }); await writeFile(join(orphan, 'keep'), 'keep');
  const cases = [
    ['empty', form(Buffer.alloc(0)), 400], ['extension', form(Buffer.from('x'), 'fake.zip'), 400],
    ['aab', form(Buffer.from('x'), 'fake.aab'), 400], ['over-size', form(Buffer.alloc(17)), 413],
    ['environment', form(Buffer.from('x'), 'a.apk', { environment: 'production' }), 400],
    ['tag', form(Buffer.from('x'), 'a.apk', { build_tag: 'release' }), 400],
    ['field-size', form(Buffer.from('x'), 'a.apk', { release_notes: 'x'.repeat(65537) }), 400],
    ['unknown-field', form(Buffer.from('x'), 'a.apk', { bundle_id: 'fake' }), 400],
  ];
  const twoFiles = form(); twoFiles.append('other', new Blob(['x']), 'other.apk'); cases.push(['two-files', twoFiles, 400]);
  const noFile = new FormData(); noFile.append('environment', 'qa'); cases.push(['missing-file', noFile, 400]);
  const duplicate = form(); duplicate.append('environment', 'qa'); duplicate.append('environment', 'stage'); cases.push(['duplicate-field', duplicate, 400]);
  for (const [name, data, expected] of cases) await t.test(name, async () => {
    const response = await upload(s, application, data); assert.equal(response.status, expected, await response.text());
    assert.equal(s.store.releases(application.id).length, 0);
    assert.deepEqual(await readdir(join(s.path, 'uploads')), ['preexisting-unknown']);
  });
  const bad = await s.request(`/api/apps/${application.id}/releases`, { method: 'POST', admin: true, body: '--broken', headers: { 'Content-Type': 'multipart/form-data; boundary=x' } });
  assert.equal(bad.status, 400);
  const truncated = await s.request(`/api/apps/${application.id}/releases`, { method: 'POST', admin: true, body: '--x\r\nContent-Disposition: form-data; name="package"; filename="a.apk"\r\nContent-Type: application/octet-stream\r\n\r\nx', headers: { 'Content-Type': 'multipart/form-data; boundary=x' } });
  assert.equal(truncated.status, 400);
  const missingBoundary = await s.request(`/api/apps/${application.id}/releases`, { method: 'POST', admin: true, body: 'broken', headers: { 'Content-Type': 'multipart/form-data' } }); assert.equal(missingBoundary.status, 400);
  assert.equal(await readFile(join(orphan, 'keep'), 'utf8'), 'keep');
  const exact = await upload(s, application, form(Buffer.alloc(16), '../路径.APK', { display_version: '  ' }));
  assert.equal(exact.status, 201); const release = (await exact.json()).release;
  assert.equal(release.display_version, null); assert.equal(release.original_filename, '路径.APK');
});

test('upload accepts fields before or after file and treats filenames/notes as untrusted text', async t => {
  const s = await service(t); const application = s.store.createApp('<script>app</script>', '<img src=x onerror=alert(1)>');
  const data = new FormData(); data.append('environment', 'stage'); data.append('package', new Blob(['x']), '<script>.apk'); data.append('release_notes', '<script>alert(1)</script>\nnext');
  const response = await upload(s, application, data); assert.equal(response.status, 201); const release = (await response.json()).release;
  assert.equal(release.environment, 'stage');
  const html = await (await s.request(`/releases/${release.id}`, { admin: true })).text();
  assert.match(html, /&lt;script&gt;/); assert.doesNotMatch(html, /<script>alert|<script>app/);
  const shareHtml = await (await s.request(`/s/${release.id}`)).text();
  assert.match(shareHtml, /&lt;script&gt;/); assert.doesNotMatch(shareHtml, /<script>alert|<script>app/);
  assert.equal(s.storage.path(release), join(s.path, 'packages', application.id, release.id, 'package.apk'));
  assert.equal((await s.request('/assets/app.sqlite')).status, 404);
});

test('write, disk-full, move and database commit failures clean only this unpublished request', async t => {
  for (const stage of ['write', 'move', 'commit', 'ENOSPC']) await t.test(stage, async sub => {
    const s = await service(sub, {}, current => {
      if (current === stage || (stage === 'ENOSPC' && current === 'write')) throw Object.assign(new Error('injected failure'), { code: stage });
    });
    const application = s.store.createApp('app', null);
    if (stage === 'commit') {
      s.storage.hook = undefined;
      s.store.db.exec("CREATE TRIGGER fail_publish BEFORE INSERT ON releases BEGIN SELECT RAISE(ABORT, 'injected'); END");
    }
    assert.equal((await upload(s, application)).status, 500);
    await noArtifacts(s, application);
  });
});

test('committed publish survives lost response and manually retrying creates an independent release', async t => {
  let failOnce = true;
  const s = await service(t, {}, stage => { if (stage === 'committed' && failOnce) { failOnce = false; throw new Error('response lost'); } });
  const application = s.store.createApp('app', null);
  assert.equal((await upload(s, application)).status, 500);
  const first = s.store.releases(application.id)[0]; assert.equal(await s.storage.available(first), true);
  assert.equal((await upload(s, application)).status, 201);
  assert.equal(s.store.releases(application.id).length, 2);
  assert.equal(await readFile(s.storage.path(first), 'utf8'), 'apk bytes');
});

test('two apps and repeated filenames/versions preserve all original bytes', async t => {
  const s = await service(t); const a = s.store.createApp('A', null); const b = s.store.createApp('B', null);
  const rows = [];
  for (const [application, bytes] of [[a, 'first'], [a, 'second'], [b, 'third']]) {
    const response = await upload(s, application, form(Buffer.from(bytes), 'same.apk', { display_version: '1.0' }));
    assert.equal(response.status, 201); rows.push([(await response.json()).release, bytes]);
  }
  assert.equal(s.store.releases(a.id).length, 2); assert.equal(s.store.releases(b.id).length, 1);
  assert.equal(new Set(rows.map(([row]) => row.id)).size, 3);
  for (const [row, bytes] of rows) {
    const token = await s.tokenFor(row);
    assert.equal(await (await s.request(`/releases/${row.id}/download?token=${encodeURIComponent(token)}`)).text(), bytes);
  }
});

test('signed GET HEAD and Range provide exact bytes and no cache while bare URLs return 403', async t => {
  const s = await service(t); const application = s.store.createApp('app', null);
  const row = (await (await upload(s, application, form(Buffer.from('0123456789'), '测试.apk'))).json()).release;
  assert.equal((await s.request(`/releases/${row.id}/download`)).status, 403);
  const token = await s.tokenFor(row);
  const path = `/releases/${row.id}/download?token=${encodeURIComponent(token)}`;
  for (const method of ['GET', 'HEAD']) {
    for (const headers of [{}, { Range: 'bytes=2-5' }, { 'If-None-Match': '*' }]) {
      const response = await s.request(path, { method, headers });
      assert.equal(response.status, headers.Range ? 206 : 200);
      assert.match(response.headers.get('cache-control'), /no-store/);
      assert.equal(await response.text(), method === 'HEAD' ? '' : headers.Range ? '2345' : '0123456789');
    }
  }
  let response = await s.request(path);
  assert.equal(response.status, 200); assert.equal(response.headers.get('content-length'), '10'); assert.equal(await response.text(), '0123456789');
  assert.match(response.headers.get('content-disposition'), /filename\*=/); assert.equal(response.headers.get('etag'), null); assert.equal(response.headers.get('last-modified'), null);
  response = await s.request(path, { method: 'HEAD' });
  assert.equal(response.status, 200); assert.equal(response.headers.get('content-length'), '10'); assert.equal(await response.text(), '');
  response = await s.request(path, { method: 'HEAD', headers: { Range: 'bytes=2-5' } });
  assert.equal(response.status, 206); assert.equal(response.headers.get('content-length'), '4'); assert.equal(await response.text(), '');
  for (const [range, expected, contentRange] of [['bytes=2-5', '2345', 'bytes 2-5/10'], ['bytes=-3', '789', 'bytes 7-9/10'], ['bytes=8-', '89', 'bytes 8-9/10']]) {
    response = await s.request(path, { headers: { Range: range } });
    assert.equal(response.status, 206); assert.equal(await response.text(), expected); assert.equal(response.headers.get('content-range'), contentRange); assert.equal(Number(response.headers.get('content-length')), expected.length);
  }
  response = await s.request(path, { headers: { Range: 'bytes=20-30' } });
  assert.equal(response.status, 416); assert.equal(response.headers.get('content-range'), 'bytes */10'); assert.match(response.headers.get('cache-control'), /no-store/);
  response = await s.request(path, { headers: { 'If-None-Match': '*', 'If-Modified-Since': new Date().toUTCString() } });
  assert.equal(response.status, 200); assert.equal(await response.text(), '0123456789');
});

test('missing or changed package remains in history and cannot download', async t => {
  const s = await service(t); const application = s.store.createApp('app', null);
  const row = (await (await upload(s, application)).json()).release;
  const token = await s.tokenFor(row);
  for (const missing of [false, true]) {
    if (missing) await rm(s.storage.path(row)); else await writeFile(s.storage.path(row), 'changed');
    assert.equal((await s.request(`/releases/${row.id}/download?token=${encodeURIComponent(token)}`)).status, 404);
    assert.match(await (await s.request(`/releases/${row.id}`, { admin: true })).text(), /文件不可用/);
    assert.match(await (await s.request(`/s/${row.id}`)).text(), /安装包文件不可用/);
    assert.equal(s.store.releases(application.id).length, 1);
  }
});

test('interrupted and timed-out real HTTP uploads leave no visible partial publish', async t => {
  for (const timeout of [false, true]) await t.test(timeout ? 'timeout' : 'disconnect', async sub => {
    const s = await service(sub, { UPLOAD_TIMEOUT_SECONDS: '1' }); const application = s.store.createApp('app', null);
    const cookie = `app_build_shelf_session=${await signSession(s.config, s.store)}`;
    const result = new Promise((resolve, reject) => {
      const request = http.request(s.base + `/api/apps/${application.id}/releases`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: s.store.system().public_base_url, 'Content-Type': 'multipart/form-data; boundary=x' },
      }, response => { response.resume(); response.once('end', () => resolve(response.statusCode)); });
      request.on('error', error => error.code === 'ECONNRESET' && !timeout ? resolve('aborted') : reject(error));
      request.write('--x\r\nContent-Disposition: form-data; name="package"; filename="a.apk"\r\nContent-Type: application/octet-stream\r\n\r\npartial');
      if (!timeout) setTimeout(() => request.destroy(), 100);
      sub.after(() => request.destroy());
    });
    assert.equal(await result, timeout ? 408 : 'aborted');
    for (let i = 0; i < 50; i++) {
      if (!(await readdir(join(s.path, 'uploads')).catch(() => [])).length) break;
      await delay(20);
    }
    await noArtifacts(s, application);
  });
});

test('uploads aborted before parser initialization release the application without waiting for timeout', async t => {
  for (const beforeUpload of [true, false]) await t.test(beforeUpload ? 'already aborted' : 'aborted during mkdir', async sub => {
    const path = await directory(sub);
    const config = loadConfig(env(path, { UPLOAD_TIMEOUT_SECONDS: '1' }));
    const store = await initializedStore(path);
    sub.after(() => store.close());
    const storage = new Storage(config, store);
    const application = store.createApp('app', null);
    const req = new http.IncomingMessage(new Socket());
    req.headers = { 'content-type': 'multipart/form-data; boundary=x' };
    sub.after(() => req.destroy());
    const keepAlive = setTimeout(() => {}, 2000);
    sub.after(() => clearTimeout(keepAlive));
    if (beforeUpload) req.destroy();
    const uploading = storage.upload(req, application.id);
    const rejected = assert.rejects(uploading, { code: 'UPLOAD_ABORTED' });
    if (!beforeUpload) {
      assert.equal(req.listenerCount('aborted'), 0);
      req.destroy();
    }
    assert.equal(req.aborted, true);
    await rejected;
    await noArtifacts({ path, store }, application);
    assert.equal(req.listenerCount('aborted'), 0);
    await storage.remove(application.id);
    assert.deepEqual(store.apps(), []);
  });
});

test('database reopen retains records and ignores orphan directories', async t => {
  const s = await service(t); const application = s.store.createApp('app', null);
  const row = (await (await upload(s, application)).json()).release;
  const orphan = join(s.path, 'packages', application.id, 'unknown-orphan'); await mkdir(orphan); await writeFile(join(orphan, 'package.apk'), 'orphan');
  const reopened = new Store(s.path);
  try { assert.equal(reopened.release(row.id).app_id, application.id); assert.equal(reopened.releases(application.id).length, 1); }
  finally { reopened.close(); }
  assert.equal(await readFile(join(orphan, 'package.apk'), 'utf8'), 'orphan');
});

test('configured proxy sources identify clients without trusting arbitrary forwarding hops', async t => {
  const s = await service(t, { TRUSTED_PROXY_CIDRS: '127.0.0.1/32' });
  for (let i = 0; i < 10; i++) {
    const response = await s.request('/api/auth/login', { method: 'POST', body: { username: adminUsername, password: 'bad' }, headers: { 'X-Forwarded-For': '203.0.113.1' } });
    assert.equal(response.status, 401);
  }
  assert.equal((await s.request('/api/auth/login', { method: 'POST', body: { username: adminUsername, password: 'bad' }, headers: { 'X-Forwarded-For': '192.0.2.1, 203.0.113.1' } })).status, 429);
  assert.equal((await s.request('/api/auth/login', { method: 'POST', body: { username: adminUsername, password: 'bad' }, headers: { 'X-Forwarded-For': '203.0.113.2' } })).status, 401);
});

test('disconnect after a complete request but before database commit is still unpublished', async t => {
  let arrived, resume;
  const atCommit = new Promise(resolve => { arrived = resolve; });
  const continueCommit = new Promise(resolve => { resume = resolve; });
  const s = await service(t, {}, async stage => { if (stage === 'commit') { arrived(); await continueCommit; } });
  const application = s.store.createApp('app', null);
  const cookie = `app_build_shelf_session=${await signSession(s.config, s.store)}`;
  const request = http.request(s.base + `/api/apps/${application.id}/releases`, { method: 'POST', headers: { Cookie: cookie, Origin: s.store.system().public_base_url, 'Content-Type': 'multipart/form-data; boundary=x' } });
  request.on('error', () => {}); t.after(() => { resume(); request.destroy(); });
  request.end('--x\r\nContent-Disposition: form-data; name="package"; filename="a.apk"\r\n\r\nbytes\r\n--x--\r\n');
  await atCommit;
  const closed = new Promise(resolve => request.once('close', resolve)); request.destroy(); await closed;
  await delay(30); resume();
  for (let i = 0; i < 50; i++) {
    if (!(await readdir(join(s.path, 'uploads'))).length) break;
    await delay(10);
  }
  await noArtifacts(s, application);
});

test('IPA uses the application Bundle ID, validates per-release build and shares the upload pipeline', async t => {
  const s = await service(t);
  const response = await s.request('/api/apps', { method: 'POST', admin: true, body: { name: 'iOS & Android', ios_bundle_id: ' com.example.fixed ' } });
  assert.equal(response.status, 201); const application = (await response.json()).app;
  assert.equal(application.ios_bundle_id, 'com.example.fixed');
  for (const tag of ['qa', 'stage']) {
    const saved = await upload(s, application, form(Buffer.from('ipa-' + tag), 'same.IPA', { build_version: ' 42 ', environment: tag }));
    assert.equal(saved.status, 201); const row = (await saved.json()).release;
    assert.equal(row.platform, 'ios'); assert.equal(row.bundle_id, 'com.example.fixed'); assert.equal(row.build_version, '42');
    assert.equal(await readFile(s.storage.path(row), 'utf8'), 'ipa-' + tag); assert.match(s.storage.path(row), /package\.ipa$/);
    const token = await s.tokenFor(row);
    assert.equal((await s.request(`/releases/${row.id}/download?token=${encodeURIComponent(token)}`)).status, 400);
    const html = await (await s.request(`/releases/${row.id}`, { admin: true })).text();
    assert.match(html, /com\.example\.fixed/); assert.match(html, /iOS 安装需要手机可访问的 HTTPS/);
  }
  const android = await upload(s, application, form(Buffer.from('apk'), 'same.apk'));
  assert.equal(android.status, 201); assert.equal((await android.json()).release.bundle_id, null);
  const listing = await (await s.request(`/apps/${application.id}`, { admin: true })).text();
  for (const [platform, label] of [['ios', 'iOS'], ['android', 'Android']]) {
    const badge = listing.match(new RegExp(`<span class="release-platform release-platform--${platform}">((?:(?!</span>)[\\s\\S])*)</span>`))?.[1];
    assert.ok(badge, `${label} platform badge must exist`);
    assert.match(badge, new RegExp(`</svg>\\s*${label}\\s*$`));
  }
  assert.match(listing, /accept="\.apk,\.ipa"/);
  assert.equal((await upload(s, application, form(Buffer.from('x'), 'invalid.ipa'))).status, 400);
  assert.equal((await upload(s, application, form(Buffer.from('x'), 'invalid.ipa', { build_version: ' ' }))).status, 400);
  const tamper = await upload(s, application, form(Buffer.from('x'), 'tamper.ipa', { build_version: '1', bundle_id: 'com.other' }));
  assert.equal(tamper.status, 400); assert.equal(s.store.app(application.id).ios_bundle_id, 'com.example.fixed');
  const androidOnly = s.store.createApp('Android only', null);
  assert.equal((await upload(s, androidOnly, form(Buffer.from('x'), 'invalid.ipa', { build_version: '1' }))).status, 400);
  assert.equal(s.store.releases(androidOnly.id).length, 0);
});

test('known v1 schema upgrade preserves old app/release identifiers and refuses conflicting iOS IDs', async t => {
  for (const conflicting of [false, true]) await t.test(conflicting ? 'conflicting' : 'consistent', async sub => {
    const path = await directory(sub);
    const db = new Database(join(path, 'app.sqlite'));
    db.exec(`
      CREATE TABLE apps (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT, created_at TEXT NOT NULL);
      CREATE TABLE releases (
        id TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES apps(id),
        platform TEXT NOT NULL, environment TEXT, build_tag TEXT,
        display_version TEXT, build_version TEXT, bundle_id TEXT, release_notes TEXT,
        original_filename TEXT NOT NULL, size_bytes INTEGER NOT NULL, published_at TEXT NOT NULL
      );
      PRAGMA user_version = 1;
    `);
    const now = new Date().toISOString();
    db.prepare('INSERT INTO apps VALUES (?,?,?,?)').run('app-1', 'old app', 'keep description', now);
    db.prepare('INSERT INTO releases VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('old-release', 'app-1', 'ios', null, null, '1.0', '1', 'com.example.old', null, 'old.ipa', 10, now);
    if (conflicting) {
      db.prepare('INSERT INTO releases VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('other-release', 'app-1', 'ios', null, null, '1.0', '2', 'com.other', null, 'old2.ipa', 10, now);
    }
    db.close();
    if (conflicting) {
      assert.throws(() => new Store(path), /conflict/);
      const check = new Database(join(path, 'app.sqlite'));
      try { assert.equal(check.pragma('user_version', { simple: true }), 1); assert.equal(check.prepare('SELECT COUNT(*) n FROM releases').get().n, 2); }
      finally { check.close(); }
    } else {
      const updated = new Store(path);
      try {
        assert.equal(updated.initialized, false);
        assert.equal(updated.hasExistingData, true);
        updated.initialize('admin', await hashPassword(adminPassword));
        assert.equal(updated.db.pragma('user_version', { simple: true }), 4);
        assert.equal(updated.app('app-1').ios_bundle_id, 'com.example.old');
        assert.equal(updated.app('app-1').description, 'keep description');
        assert.equal(updated.release('old-release').original_filename, 'old.ipa');
      } finally { updated.close(); }
    }
  });
});

test('missing public URL infers links independently of the explicit origin allowlist', async t => {
  const s = await service(t, { PUBLIC_BASE_URL: '' });
  assert.equal(s.store.system().public_base_url, null);
  s.store.updateSystemSettings({ allowed_origins: [s.base] });
  const created = await s.request('/api/apps', { method: 'POST', admin: true, origin: s.base, body: { name: 'inferred origin' } });
  assert.equal(created.status, 201); const application = (await created.json()).app;
  const saved = await s.request(`/api/apps/${application.id}/releases`, { method: 'POST', admin: true, origin: s.base, body: form() });
  assert.equal(saved.status, 201); const result = await saved.json();
  assert.equal(result.detailUrl, `${s.base}/releases/${result.release.id}`);
  assert.equal(result.shareUrl, `${s.base}/s/${result.release.id}`);
  const qr = await s.request(`/releases/${result.release.id}/qr`, { admin: true, headers: { 'X-Forwarded-Host': 'evil.example' } });
  assert.equal(await qr.text(), await QRCode.toString(result.shareUrl, { type: 'svg', margin: 2, width: 256 }));
  assert.equal((await s.request('/api/apps', { method: 'POST', admin: true, origin: 'https://evil.example', body: { name: 'bad' } })).status, 403);
  for (const host of ['user:password@example.com', 'example.com/path', 'example.com?x=1', 'example.com\\path']) {
    assert.throws(() => publicOrigin({ protocol: 'https', headers: { host } }, s.config));
  }
});

test('public URL inference still requires trusted HTTPS but login uses only the allowlist', async t => {
  const s = await service(t, { NODE_ENV: 'production', PUBLIC_BASE_URL: '', TRUSTED_PROXY_CIDRS: '127.0.0.1/32' });
  const origin = 'https://apps.example.com';
  for (const headers of [{}, { 'X-Forwarded-Proto': 'https' }]) {
    const response = await s.request('/api/auth/login', { method: 'POST', origin, headers, body: { username: adminUsername, password: adminPassword } });
    assert.equal(response.status, 200); assert.match(response.headers.get('set-cookie'), /Secure/);
  }
  assert.throws(() => publicOrigin({ protocol: 'http', headers: { host: 'apps.example.com' } }, s.config), /HTTPS/);
  assert.equal(publicOrigin({ protocol: 'https', headers: { host: 'apps.example.com' } }, s.config), origin);
});

test('invalid public upload origins are rejected before storing records or packages', async t => {
  for (const trustedProxy of [false, true]) await t.test(trustedProxy ? 'trusted proxy without HTTPS' : 'untrusted HTTPS header', async sub => {
    const s = await service(sub, { NODE_ENV: 'production', PUBLIC_BASE_URL: '', TRUSTED_PROXY_CIDRS: trustedProxy ? '127.0.0.1/32' : '' });
    const application = s.store.createApp('app', null);
    const path = `/api/apps/${application.id}/releases`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await s.request(path, {
        method: 'POST', admin: true, origin: 'https://apps.example.com',
        headers: trustedProxy ? {} : { 'X-Forwarded-Proto': 'https' }, body: form(),
      });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.code, 'HTTPS_REQUIRED');
      assert.equal(s.store.releases(application.id).length, 0);
      for (const folder of ['uploads', 'packages']) {
        assert.deepEqual(await readdir(join(s.path, folder)).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error)), []);
      }
    }
    if (trustedProxy) {
      const response = await s.request(path, {
        method: 'POST', admin: true, origin: 'https://apps.example.com',
        headers: { 'X-Forwarded-Proto': 'https' }, body: form(),
      });
      assert.equal(response.status, 201);
      const { release, detailUrl } = await response.json();
      assert.equal(detailUrl, `${s.base.replace('http:', 'https:')}/releases/${release.id}`);
      assert.equal(s.store.releases(application.id).length, 1);
      assert.equal(await s.storage.available(release), true);
    }
  });
});

test('Tunnel and localhost origins both work without trusting proxy headers', async t => {
  const s = await service(t, { PUBLIC_BASE_URL: 'https://apps.example.com' });
  for (const origin of ['https://apps.example.com', 'http://localhost:3000']) {
    assert.equal((await s.request('/api/auth/login', { method: 'POST', origin, body: { username: adminUsername, password: adminPassword } })).status, 200);
    const created = await s.request('/api/apps', { method: 'POST', admin: true, origin, body: { name: 'dual entry' } });
    assert.equal(created.status, 201);
    const application = (await created.json()).app;
    const saved = await s.request(`/api/apps/${application.id}/releases`, { method: 'POST', admin: true, origin, body: form() });
    assert.equal(saved.status, 201);
    assert.ok((await saved.json()).detailUrl.startsWith('https://apps.example.com/'));
  }
  for (const origin of [null, 'null', 'http://localhost:3100', 'https://localhost:3000', 'https://apps.example.com.evil.test']) {
    assert.equal((await s.request('/api/auth/login', { method: 'POST', origin, headers: { 'X-Forwarded-Proto': 'https' }, body: { username: adminUsername, password: adminPassword } })).status, 403);
  }
  s.store.updateSystemSettings({ allowed_origins: ['http://localhost:3000'] });
  assert.equal((await s.request('/api/auth/login', { method: 'POST', origin: s.store.system().public_base_url, body: { username: adminUsername, password: adminPassword } })).status, 403);
});

test('admin edits metadata without changing package identity; anonymous and cross-origin writes fail', async t => {
  const s = await service(t); const app = s.store.createApp('Original', null);
  let response = await s.request(`/api/apps/${app.id}`, { admin: true, method: 'PATCH', body: { name: ' Renamed ', description: '<script>safe</script>', ios_bundle_id: 'com.fixed' } });
  assert.equal(response.status, 200); assert.equal((await response.json()).app.name, 'Renamed');
  const row = (await (await upload(s, app, form(Buffer.from('original'), 'a.ipa', { build_version: '1' }))).json()).release;
  for (const [path, body] of [[`/api/apps/${app.id}`, { name: 'x' }], [`/api/releases/${row.id}`, { display_version: '2' }]]) {
    for (const method of ['PATCH', 'DELETE']) {
      assert.equal((await s.request(path, { method, body })).status, 401);
      for (const origin of [null, 'https://evil.example']) assert.equal((await s.request(path, { method, body, admin: true, origin })).status, 403);
    }
  }
  for (const body of [{ name: ' ' }, { ios_bundle_id: 'com.other' }, { ios_bundle_id: '' }, { id: 'changed' }, { name: [] }]) assert.equal((await s.request(`/api/apps/${app.id}`, { admin: true, method: 'PATCH', body })).status, 400);
  response = await s.request(`/api/releases/${row.id}`, { admin: true, method: 'PATCH', body: { environment: 'stage', build_tag: 'adhoc', display_version: '2.0', build_version: '2', release_notes: ' first\nsecond ' } });
  assert.equal(response.status, 200); const edited = (await response.json()).release;
  for (const field of ['id', 'app_id', 'platform', 'bundle_id', 'original_filename', 'size_bytes', 'published_at']) assert.equal(edited[field], row[field]);
  assert.equal(edited.environment, 'stage'); assert.equal(edited.build_version, '2'); assert.equal(edited.release_notes, 'first\nsecond');
  assert.equal((await readFile(s.storage.path(row))).toString(), 'original');
  for (const body of [{ build_version: ' ' }, { environment: 'production' }, { build_tag: 'other' }, { bundle_id: 'com.other' }, { app_id: 'other' }, { platform: 'android' }]) assert.equal((await s.request(`/api/releases/${row.id}`, { admin: true, method: 'PATCH', body })).status, 400);
  assert.equal((await s.request('/api/releases/missing', { admin: true, method: 'PATCH', body: {} })).status, 404);
  const adminHtml = await (await s.request(`/apps/${app.id}`, { admin: true })).text();
  assert.match(adminHtml, /应用设置/); assert.match(adminHtml, /&lt;script&gt;safe&lt;\/script&gt;/);
});

test('signed iOS manifest, package, QR and Android URL work without session cookies; deleted releases stop working', async t => {
  const s = await service(t, { PUBLIC_BASE_URL: 'https://apps.example.com' });
  const app = s.store.createApp('A <B> & "C"', null, 'com.example.ios');
  const row = (await (await upload(s, app, form(Buffer.from('0123456789'), 'a.ipa', { build_version: '42' }))).json()).release;
  const shareUrl = `${s.store.system().public_base_url}/s/${row.id}`;
  const qr = await s.request(`/releases/${row.id}/qr`, { admin: true });
  assert.equal(await qr.text(), await QRCode.toString(shareUrl, { type: 'svg', margin: 2, width: 256 }));
  assert.equal((await s.request(`/releases/${row.id}/qr`)).status, 401);

  const token = await s.tokenFor(row);
  const manifestPath = `/install/${row.id}/manifest.plist?token=${encodeURIComponent(token)}`;
  const manifest = await s.request(manifestPath); assert.equal(manifest.status, 200);
  assert.match(manifest.headers.get('content-type'), /application\/xml/); assert.match(manifest.headers.get('cache-control'), /no-store/);
  const xml = await manifest.text();
  assert.ok(xml.includes(`${s.store.system().public_base_url}/install/${row.id}/package.ipa?token=${encodeURIComponent(token)}`));
  assert.match(xml, /<key>bundle-identifier<\/key><string>com.example.ios<\/string>/);
  assert.match(xml, /<key>bundle-version<\/key><string>42<\/string>/);
  assert.match(xml, /A &lt;B&gt; &amp; &quot;C&quot;/);
  for (const method of ['GET', 'HEAD']) for (const range of [null, 'bytes=2-5']) {
    const response = await s.request(`/install/${row.id}/package.ipa?token=${encodeURIComponent(token)}`, { method, headers: range ? { Range: range } : {} });
    assert.equal(response.status, range ? 206 : 200); assert.equal(response.headers.get('content-length'), range ? '4' : '10');
    assert.equal(await response.text(), method === 'HEAD' ? '' : range ? '2345' : '0123456789');
  }
  assert.equal((await s.request(`/install/${row.id}/package.ipa?token=${encodeURIComponent(token)}`, { headers: { Range: 'bytes=99-' } })).status, 416);

  const apk = (await (await upload(s, app)).json()).release;
  const apkToken = await s.tokenFor(apk);
  assert.equal((await s.request(`/releases/${apk.id}/download/package.apk?token=${encodeURIComponent(apkToken)}`)).status, 200);
  assert.equal((await s.request(`/install/${apk.id}/manifest.plist?token=${encodeURIComponent(apkToken)}`)).status, 400);
  assert.equal((await s.request(`/install/${apk.id}/package.ipa?token=${encodeURIComponent(apkToken)}`)).status, 400);
  assert.equal((await s.request(`/releases/${row.id}/download/package.apk?token=${encodeURIComponent(token)}`)).status, 400);

  assert.equal((await s.request(`/api/releases/${row.id}`, { method: 'DELETE', admin: true, body: {} })).status, 200);
  for (const path of [manifestPath, `/install/${row.id}/package.ipa?token=${encodeURIComponent(token)}`, `/s/${row.id}`, `/api/releases/${row.id}`]) {
    assert.equal((await s.request(path, { admin: true })).status, 404);
  }
  assert.equal(s.store.releases(app.id).length, 1); await assert.rejects(readFile(s.storage.path(row)), { code: 'ENOENT' });
});

test('application deletion cascades rows and files while another app and its same-named packages survive', async t => {
  const s = await service(t); const app = s.store.createApp('Remove', null); const keep = s.store.createApp('Keep', null);
  const rows = [];
  for (let i = 0; i < 2; i++) rows.push((await (await upload(s, app)).json()).release);
  const kept = (await (await upload(s, keep, form(Buffer.from('keep')))).json()).release;
  const removedTokens = await Promise.all(rows.map(row => s.tokenFor(row)));
  const keptToken = await s.tokenFor(kept);
  assert.equal((await s.request(`/api/apps/${app.id}`, { admin: true, method: 'DELETE', body: {} })).status, 200);
  assert.throws(() => s.store.app(app.id)); assert.equal(s.store.db.prepare('SELECT COUNT(*) n FROM releases WHERE app_id=?').get(app.id).n, 0);
  await assert.rejects(readdir(join(s.path, 'packages', app.id)), { code: 'ENOENT' });
  assert.deepEqual(await readdir(join(s.path, 'trash')), []);
  for (let i = 0; i < rows.length; i++) {
    assert.equal((await s.request(`/releases/${rows[i].id}/download/package.apk?token=${encodeURIComponent(removedTokens[i])}`)).status, 404);
  }
  assert.equal(await (await s.request(`/releases/${kept.id}/download/package.apk?token=${encodeURIComponent(keptToken)}`)).text(), 'keep');
  const empty = s.store.createApp('Empty', null);
  assert.equal((await s.request(`/api/apps/${empty.id}`, { admin: true, method: 'DELETE', body: {} })).status, 200);
  assert.equal((await s.request(`/api/apps/${empty.id}`, { admin: true, method: 'DELETE', body: {} })).status, 404);
});

test('deletion failure preserves rows/files before commit and reports cleanup failure after commit', async t => {
  for (const stage of ['delete-move', 'database', 'delete-cleanup']) await t.test(stage, async sub => {
    const s = await service(sub, {}, value => { if (value === stage) throw new Error('injected deletion failure'); });
    const app = s.store.createApp('Delete failures', null);
    const row = (await (await upload(s, app)).json()).release;
    const token = await s.tokenFor(row);
    if (stage === 'database') s.store.db.exec("CREATE TRIGGER prevent_delete BEFORE DELETE ON apps BEGIN SELECT RAISE(ABORT,'test failure'); END;");
    const response = await s.request(`/api/apps/${app.id}`, { admin: true, method: 'DELETE', body: {} });
    assert.equal(response.status, 500);
    if (stage === 'delete-cleanup') {
      assert.equal((await response.json()).error.code, 'DELETE_CLEANUP_FAILED');
      assert.throws(() => s.store.app(app.id)); assert.equal((await s.request(`/releases/${row.id}/download/package.apk?token=${encodeURIComponent(token)}`)).status, 404);
      assert.equal((await readdir(join(s.path, 'trash'))).length, 1);
    } else {
      assert.equal(s.store.app(app.id).name, app.name); assert.equal(s.store.release(row.id).id, row.id);
      assert.equal((await readFile(s.storage.path(row))).toString(), 'apk bytes');
      assert.deepEqual(await readdir(join(s.path, 'trash')), []);
    }
  });
});

test('same-app upload and delete are mutually exclusive while unrelated apps remain usable', async t => {
  let unblock, entered;
  const gate = new Promise(resolve => { unblock = resolve; });
  const waiting = new Promise(resolve => { entered = resolve; });
  const s = await service(t, {}, async stage => { if (stage === 'commit') { entered(); await gate; } });
  t.after(() => unblock());
  const app = s.store.createApp('Busy', null);
  const publishing = upload(s, app); await waiting;
  assert.equal((await s.request(`/api/apps/${app.id}`, { admin: true, method: 'DELETE', body: {} })).status, 409);
  assert.equal(s.store.app(app.id).id, app.id);
  const other = s.store.createApp('Other', null);
  assert.equal((await s.request(`/api/apps/${other.id}`, { admin: true, method: 'DELETE', body: {} })).status, 200);
  unblock(); assert.equal((await publishing).status, 201);
  assert.equal((await s.request(`/api/apps/${app.id}`, { admin: true, method: 'DELETE', body: {} })).status, 200);
});

test('deleting app rejects concurrent upload, edit and delete; missing files can still be removed', async t => {
  let unblock, entered;
  const gate = new Promise(resolve => { unblock = resolve; });
  const waiting = new Promise(resolve => { entered = resolve; });
  let blocked = true;
  const s = await service(t, {}, async stage => { if (stage === 'delete-commit' && blocked) { entered(); await gate; } });
  t.after(() => unblock());
  const app = s.store.createApp('Deleting', null);
  const row = (await (await upload(s, app)).json()).release;
  const deletion = s.request(`/api/apps/${app.id}`, { admin: true, method: 'DELETE', body: {} }); await waiting;
  assert.equal((await upload(s, app)).status, 409);
  assert.equal((await s.request(`/api/apps/${app.id}`, { admin: true, method: 'PATCH', body: { name: 'renamed' } })).status, 409);
  assert.equal((await s.request(`/api/releases/${row.id}`, { admin: true, method: 'DELETE', body: {} })).status, 409);
  blocked = false; unblock(); assert.equal((await deletion).status, 200);
  assert.deepEqual(await readdir(join(s.path, 'uploads')), []);
  const next = s.store.createApp('Missing file', null);
  const missing = (await (await upload(s, next)).json()).release;
  await rm(s.storage.path(missing));
  assert.equal((await s.request(`/api/releases/${missing.id}`, { admin: true, method: 'DELETE', body: {} })).status, 200);
  assert.deepEqual(s.store.releases(next.id), []);
});

test('settings pages are admin-only, preserve login destinations and keep forms off browsing pages', async t => {
  const s = await service(t); const app = s.store.createApp('Settings app', null);
  const row = (await (await upload(s, app)).json()).release;
  for (const [path, editAction] of [[`/apps/${app.id}/settings`, `/api/apps/${app.id}`], [`/releases/${row.id}/settings`, `/api/releases/${row.id}`]]) {
    const anonymous = await s.request(path); assert.equal(anonymous.status, 302);
    assert.equal(anonymous.headers.get('location'), `/login?returnTo=${encodeURIComponent(path)}`);
    const login = await s.request('/api/auth/login', { method: 'POST', body: { username: adminUsername, password: adminPassword, returnTo: path } });
    assert.equal((await login.json()).returnTo, path);
    const response = await s.request(path, { admin: true }); assert.equal(response.status, 200);
    const html = await response.text(); assert.ok(html.includes(`action="${editAction}"`));
    assert.match(html, /data-delete/); assert.match(html, /设置导航/);
    const browsing = await (await s.request(path.replace('/settings', ''), { admin: true })).text();
    assert.ok(browsing.includes(`href="${path}"`)); assert.doesNotMatch(browsing, /data-edit|data-delete/);
  }
  assert.equal(safeReturnTo('/settings'), '/settings');
  for (const path of [`https://evil.example/apps/${app.id}/settings`, `/apps/${app.id}/settings/extra`, '/apps/settings']) assert.equal(safeReturnTo(path), '/apps');
  assert.equal((await s.request('/apps/missing/settings', { admin: true })).status, 404);
  assert.equal((await s.request('/releases/missing/settings', { admin: true })).status, 404);
});

test('origin allowlist is optional in env and rejects malformed entries without exposing values', async t => {
  const path = await directory(t);
  for (const empty of [undefined, '', '  ']) {
    assert.deepEqual(loadConfig(env(path, { ALLOWED_ORIGINS: empty })).envAllowedOrigins, []);
    assert.throws(() => parseAllowedOrigins(empty));
  }
  for (const value of ['*', 'https://*.example.com', 'https://example.com/', 'https://example.com/path', 'https://example.com?x=1', 'https://example.com#x', 'https://user:private@example.com', 'ftp://example.com', 'null', 'https://example.com,', ',https://example.com']) {
    assert.throws(() => loadConfig(env(path, { ALLOWED_ORIGINS: value })), error => /ALLOWED_ORIGINS/.test(error.message) && !error.message.includes('private'));
    assert.throws(() => parseAllowedOrigins(value));
  }
  assert.deepEqual(loadConfig(env(path, { ALLOWED_ORIGINS: ' https://apps.example.com, http://localhost:3100 ' })).envAllowedOrigins, ['https://apps.example.com', 'http://localhost:3100']);
  assert.deepEqual(parseAllowedOrigins(' https://apps.example.com\nhttp://localhost:3100, https://apps.example.com '), ['https://apps.example.com', 'http://localhost:3100']);
});
