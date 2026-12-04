import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig } from '../dist/src/config.js';
import { Store } from '../dist/src/db.js';
import { getSystemTimeZone, resolveTimeZone } from '../dist/src/i18n.js';
import { createApp } from '../dist/src/server.js';

const parent = new URL('../.tmp/i18n-tests/', import.meta.url).pathname;
const secret = randomBytes(32).toString('base64');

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

function extractCookies(response, existing = '') {
  const map = new Map();
  if (existing) {
    for (const part of existing.split(';')) {
      const [key, ...rest] = part.trim().split('=');
      if (key) map.set(key, rest.join('='));
    }
  }
  for (const header of response.headers.getSetCookie()) {
    const [pair] = header.split(';');
    const [key, ...rest] = pair.trim().split('=');
    if (!key) continue;
    const value = rest.join('=');
    if (value) map.set(key, value);
    else map.delete(key);
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function makeUploadForm(content, filename, fields = {}) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  form.set('package', new Blob([content]), filename);
  return form;
}

function decodeHtmlAttr(encoded) {
  return encoded
    .replaceAll('&#34;', '"')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

test('loadConfig parses APP_LOCALE and TIME_ZONE', async t => {
  const dir = await tempDir(t, 'config-');

  const defaults = makeConfig(dir);
  assert.equal(defaults.locale, 'zh-CN');
  assert.equal(defaults.timeZone, null);
  assert.equal(makeConfig(dir, { TIME_ZONE: '   ' }).timeZone, null);
  assert.equal(resolveTimeZone(defaults.timeZone), getSystemTimeZone());

  for (const raw of ['', '   ', 'zh', 'ZH-cn', 'zh_CN', 'zh-Hans']) {
    assert.equal(makeConfig(dir, { APP_LOCALE: raw }).locale, 'zh-CN');
  }

  for (const raw of ['en', 'EN', 'en-US', 'en_gb']) {
    const cfg = makeConfig(dir, { APP_LOCALE: raw });
    assert.equal(cfg.locale, 'en');
  }

  const custom = makeConfig(dir, {
    APP_LOCALE: 'en',
    TIME_ZONE: 'America/New_York',
  });
  assert.equal(custom.timeZone, 'America/New_York');

  assert.throws(() => makeConfig(dir, { APP_LOCALE: 'fr-FR' }), /APP_LOCALE must be zh-CN or en/);
  assert.throws(() => makeConfig(dir, { TIME_ZONE: 'Mars/Phobos' }), /TIME_ZONE must be a valid IANA time zone/);
});

test('APP_LOCALE=en renders English pages, client i18n payload, UTC timestamps, and API error messages', async t => {
  const dir = await tempDir(t, 'en-flow-');
  const config = makeConfig(dir, {
    APP_LOCALE: 'en',
    TIME_ZONE: 'UTC',
    PASSWORD_RESET_ENABLED: 'true',
    PASSWORD_RESET_SECRET: 'reset-secret-123456',
  });
  const store = new Store(dir);
  const server = createApp({ config, store }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  });

  const req = (path, { method = 'GET', cookie = '', origin = 'http://localhost:3000', body } = {}) => {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (method !== 'GET' && method !== 'HEAD') headers.Origin = origin;
    let payload = body;
    if (body && !(body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    return fetch(`${base}${path}`, { method, headers, body: payload, redirect: 'manual' });
  };

  // 1. Setup page & validation error in English
  const setupHtml = await (await req('/setup')).text();
  assert.match(setupHtml, /<html lang="en"/);
  assert.match(setupHtml, /First-Run Setup Wizard/);
  assert.doesNotMatch(setupHtml, /[\u4e00-\u9fff]/);
  const i18nAttr = setupHtml.match(/<script src="\/assets\/app\.js" defer data-i18n="([^"]+)"><\/script>/);
  assert.ok(i18nAttr, 'app.js script tag should carry data-i18n payload');
  const clientDict = JSON.parse(decodeHtmlAttr(i18nAttr[1]));
  assert.equal(clientDict.submitting, 'Submitting…');
  assert.equal(clientDict.show, 'Show');
  assert.equal(clientDict.hide, 'Hide');
  assert.equal(clientDict.uploadSuccess, 'Published');

  const mismatchRes = await req('/api/setup', {
    method: 'POST',
    body: { username: 'admin', password: 'Password123!', confirmPassword: 'Different123!' },
  });
  assert.equal(mismatchRes.status, 400);
  const mismatchJson = await mismatchRes.json();
  assert.equal(mismatchJson.error.code, 'PASSWORD_MISMATCH');
  assert.equal(mismatchJson.error.message, 'Passwords do not match.');

  const setupRes = await req('/api/setup', {
    method: 'POST',
    body: { username: 'admin', password: 'Password123!', confirmPassword: 'Password123!' },
  });
  assert.equal(setupRes.status, 201);
  const adminCookie = extractCookies(setupRes);

  // 2. Login page & invalid login error in English
  const loginHtml = await (await req('/login')).text();
  assert.match(loginHtml, /<html lang="en"/);
  assert.match(loginHtml, /Admin Sign In/);
  assert.match(loginHtml, /Reset password with secret/);
  assert.doesNotMatch(loginHtml, /[\u4e00-\u9fff]/);

  const badLogin = await req('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'wrong-password' },
  });
  assert.equal(badLogin.status, 401);
  const badLoginJson = await badLogin.json();
  assert.equal(badLoginJson.error.code, 'INVALID_CREDENTIALS');
  assert.equal(badLoginJson.error.message, 'Invalid username or password.');

  // 3. Reset-password step 1 & step 2 in English
  const reset1Html = await (await req('/reset-password')).text();
  assert.match(reset1Html, /Step 1: Verify Reset Secret/);
  assert.doesNotMatch(reset1Html, /[\u4e00-\u9fff]/);

  const badSecret = await req('/api/auth/reset-verify', { method: 'POST', body: { secret: 'wrong-secret' } });
  assert.equal(badSecret.status, 403);
  assert.equal((await badSecret.json()).error.message, 'Invalid reset secret.');

  const verifyReset = await req('/api/auth/reset-verify', { method: 'POST', body: { secret: 'reset-secret-123456' } });
  assert.equal(verifyReset.status, 200);
  const resetCookie = extractCookies(verifyReset);
  const reset2Html = await (await req('/reset-password', { cookie: resetCookie })).text();
  assert.match(reset2Html, /Step 2: Set New Admin Password/);
  assert.doesNotMatch(reset2Html, /[\u4e00-\u9fff]/);

  // 4. Apps, App detail, Settings, Release detail, and Public install gate in English
  const createAppRes = await req('/api/apps', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      name: 'Demo Mobile',
      description: 'Internal QA build',
      install_auth_type: 'password',
      install_password: 'qa-pass-42',
      show_history: true,
    },
  });
  assert.equal(createAppRes.status, 201);
  const { app: createdApp } = await createAppRes.json();

  const appsHtml = await (await req('/apps', { cookie: adminCookie })).text();
  assert.match(appsHtml, /Security Notice:/);
  assert.match(appsHtml, /1 app<\/span>/);
  assert.match(appsHtml, /No releases yet/);
  assert.match(appsHtml, /App Distribution/);
  assert.match(appsHtml, /System Settings/);
  assert.doesNotMatch(appsHtml, /[\u4e00-\u9fff]/);

  const systemSettingsHtml = await (await req('/settings', { cookie: adminCookie })).text();
  assert.match(systemSettingsHtml, /Site Branding/);
  assert.match(systemSettingsHtml, /name="time_zone"/);
  assert.match(systemSettingsHtml, /Release Environments &amp; Build Tags/);
  assert.match(systemSettingsHtml, /Administrator Account &amp; Password/);
  assert.doesNotMatch(systemSettingsHtml, /[\u4e00-\u9fff]/);

  const uploadRes = await req(`/api/apps/${createdApp.id}/releases`, {
    method: 'POST',
    cookie: adminCookie,
    body: makeUploadForm(Buffer.from('fake-apk-bytes'), 'demo.apk', {
      environment: 'qa',
      build_tag: 'preview',
      display_version: '1.0.0',
      build_version: '101',
      release_notes: 'First English build',
    }),
  });
  assert.equal(uploadRes.status, 201);
  const { release } = await uploadRes.json();

  const appHtml = await (await req(`/apps/${createdApp.id}`, { cookie: adminCookie })).text();
  assert.match(appHtml, /1 release<\/span>/);
  assert.match(appHtml, /Upload Package/);
  assert.doesNotMatch(appHtml, /[\u4e00-\u9fff]/);

  const appSettingsHtml = await (await req(`/apps/${createdApp.id}/settings`, { cookie: adminCookie })).text();
  assert.match(appSettingsHtml, /General &amp; Install Access/);
  assert.match(appSettingsHtml, /Delete App &amp; All Packages/);
  assert.doesNotMatch(appSettingsHtml, /[\u4e00-\u9fff]/);

  const releaseHtml = await (await req(`/releases/${release.id}`, { cookie: adminCookie })).text();
  assert.match(releaseHtml, /Release Details/);
  assert.match(releaseHtml, /Copy Link \+ Password/);
  assert.doesNotMatch(releaseHtml, /[\u4e00-\u9fff]/);

  const releaseSettingsHtml = await (await req(`/releases/${release.id}/settings`, { cookie: adminCookie })).text();
  assert.match(releaseSettingsHtml, /Release Metadata/);
  assert.match(releaseSettingsHtml, /Delete Release &amp; Package/);
  assert.doesNotMatch(releaseSettingsHtml, /[\u4e00-\u9fff]/);

  // Public install page (locked -> wrong password -> unlock -> unlocked)
  const lockedHtml = await (await req(`/s/${release.id}`)).text();
  assert.match(lockedHtml, /Install Verification/);
  assert.match(lockedHtml, /Verify &amp; Open Install Page/);
  assert.doesNotMatch(lockedHtml, /[\u4e00-\u9fff]/);

  const wrongGate = await req(`/api/s/${release.id}/verify`, { method: 'POST', body: { credential: 'nope' } });
  assert.equal(wrongGate.status, 401);
  assert.equal((await wrongGate.json()).error.message, 'Incorrect install password. Please try again.');

  const unlockRes = await req(`/api/s/${release.id}/verify`, { method: 'POST', body: { credential: 'qa-pass-42' } });
  assert.equal(unlockRes.status, 200);
  const unlockCookie = extractCookies(unlockRes);

  const unlockedHtml = await (await req(`/s/${release.id}`, { cookie: unlockCookie })).text();
  assert.match(unlockedHtml, /Download &amp; Install APK/);
  assert.match(unlockedHtml, /Release History/);
  assert.match(unlockedHtml, /1 release<\/span>/);
  assert.doesNotMatch(unlockedHtml, /[\u4e00-\u9fff]/);

  // Bare download error in English
  const bareRes = await req(`/releases/${release.id}/download/package.apk`);
  assert.equal(bareRes.status, 403);
  assert.equal((await bareRes.json()).error.message, 'Please start the download from the install page.');

  // HTML 404 page in English
  const notFoundRes = await req('/no-such-page', { cookie: adminCookie });
  assert.equal(notFoundRes.status, 404);
  const notFoundHtml = await notFoundRes.text();
  assert.match(notFoundHtml, /Unable to Complete Request/);
  assert.match(notFoundHtml, /Page or endpoint not found\./);
  assert.doesNotMatch(notFoundHtml, /[\u4e00-\u9fff]/);
});
