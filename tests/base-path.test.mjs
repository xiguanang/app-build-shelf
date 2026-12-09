import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig, parseBasePath, publicBaseUrl, stripBasePath, withBasePath } from '../dist/src/config.js';
import { Store } from '../dist/src/db.js';
import { Storage } from '../dist/src/storage.js';
import { createApp } from '../dist/src/server.js';

const parent = new URL('../.tmp/base-path/', import.meta.url).pathname;

async function tempDir(t) {
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, 'case-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function bootService(t, envOverrides = {}) {
  const path = await tempDir(t);
  const config = loadConfig({
    NODE_ENV: 'production',
    DATA_DIR: path,
    TRUSTED_PROXY_CIDRS: '127.0.0.1/32',
    ...envOverrides,
  });
  const store = new Store(path, config.legacySeed);
  const storage = new Storage(config, store);
  const server = createApp({ config, store, storage }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  async function req(urlPath, { cookie, origin = 'https://staging.deepthinkhealth.com', method = 'GET', body, headers = {}, redirect = 'manual' } = {}) {
    const reqHeaders = { ...headers };
    if (cookie) reqHeaders.Cookie = cookie;
    if (origin !== null) reqHeaders.Origin = origin;
    if (body && !(body instanceof FormData) && typeof body !== 'string') {
      reqHeaders['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    return fetch(base + urlPath, { method, headers: reqHeaders, body, redirect });
  }
  return { path, config, store, storage, base, req };
}

function makeUpload(bytes, filename, fields = {}) {
  const data = new FormData();
  data.append('package', new Blob([bytes]), filename);
  for (const [k, v] of Object.entries(fields)) data.append(k, v);
  return data;
}

function cookieFromHeader(setCookie, name) {
  const found = setCookie.find(entry => entry.startsWith(`${name}=`));
  assert.ok(found, `Expected cookie ${name} in ${setCookie.join('; ')}`);
  return found.split(';')[0];
}

test('parseBasePath, stripBasePath, withBasePath, and publicBaseUrl handle valid and invalid inputs', () => {
  assert.equal(parseBasePath(undefined), '');
  assert.equal(parseBasePath(null), '');
  assert.equal(parseBasePath(''), '');
  assert.equal(parseBasePath('   '), '');
  assert.equal(parseBasePath('/'), '');
  assert.equal(parseBasePath('/apps'), '/apps');
  assert.equal(parseBasePath('/apps/'), '/apps');
  assert.equal(parseBasePath(' /mobile/apps/ '), '/mobile/apps');

  for (const invalid of ['apps', '//apps', '/apps/../x', '/apps/./x', '/apps?a=1', '/apps#x', 'https://example.com/apps', 123]) {
    assert.throws(() => parseBasePath(invalid), /BASE_PATH is invalid/);
  }

  assert.equal(withBasePath('/apps', ''), '/apps');
  assert.equal(withBasePath('/apps', '/apps'), '/apps/apps');
  assert.equal(stripBasePath('/apps', '/apps'), '/');
  assert.equal(stripBasePath('/apps/settings', '/apps'), '/settings');
  assert.equal(stripBasePath('/settings', '/apps'), '/settings');
  assert.equal(stripBasePath('/apps/api/setup', '/apps'), '/api/setup');

  const config = loadConfig({ NODE_ENV: 'production', BASE_PATH: '/apps', TRUSTED_PROXY_CIDRS: '127.0.0.1/32' });
  assert.equal(config.basePath, '/apps');
  assert.equal(publicBaseUrl({ protocol: 'https', headers: { host: 'staging.deepthinkhealth.com' } }, config), 'https://staging.deepthinkhealth.com/apps');
  assert.throws(() => publicBaseUrl({ protocol: 'http', headers: { host: 'staging.deepthinkhealth.com' } }, config), /HTTPS/);
});

test('BASE_PATH=/apps supports both prefix-preserving and prefix-stripping proxies end-to-end', async t => {
  const s = await bootService(t, { BASE_PATH: '/apps' });

  // 1. /healthz stays at root
  const health = await s.req('/healthz');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ready: true, initialized: false });

  // 2. Uninitialized redirects and static assets work under both prefixed and root paths
  for (const uninitPath of ['/apps', '/apps/', '/']) {
    const r = await s.req(uninitPath);
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/apps/setup');
  }
  assert.equal((await s.req('/apps/assets/app.js')).status, 200);
  assert.equal((await s.req('/assets/app.js')).status, 200);

  const setupPage = await s.req('/apps/setup');
  assert.equal(setupPage.status, 200);
  const setupHtml = await setupPage.text();
  assert.match(setupHtml, /action="\/apps\/api\/setup"/);
  assert.match(setupHtml, /data-base-path="\/apps"/);
  assert.match(setupHtml, /\/apps/);

  // Also check auto-derived HTTPS via trusted X-Forwarded-Proto before setting public_base_url
  assert.equal(
    publicBaseUrl({ protocol: 'https', headers: { host: '127.0.0.1:3000' } }, s.config, s.store),
    'https://127.0.0.1:3000/apps',
  );

  // 3. Initialize via /apps/api/setup
  const setupRes = await s.req('/apps/api/setup', {
    method: 'POST',
    headers: { 'X-Forwarded-Proto': 'https' },
    body: {
      username: 'admin',
      password: 'admin-secret-123',
      confirmPassword: 'admin-secret-123',
      public_base_url: 'https://staging.deepthinkhealth.com',
      allowed_origins: 'https://staging.deepthinkhealth.com',
    },
  });
  assert.equal(setupRes.status, 201);
  const setupJson = await setupRes.json();
  assert.equal(setupJson.returnTo, '/apps/apps');
  const setCookies = setupRes.headers.getSetCookie();
  const sessionEntry = setCookies.find(c => c.startsWith('app_build_shelf_session='));
  assert.ok(sessionEntry && sessionEntry.includes('Path=/apps'));
  const sessionCookie = cookieFromHeader(setCookies, 'app_build_shelf_session');

  // 4. Prefix-preserving proxy flows
  assert.equal((await s.req('/apps/healthz', { cookie: sessionCookie })).status, 404);
  assert.deepEqual(await (await s.req('/healthz')).json(), { ready: true, initialized: true });
  for (const appsPath of ['/apps', '/apps/', '/apps/apps']) {
    const res = await s.req(appsPath, { cookie: sessionCookie });
    assert.equal(res.status, 200, `Expected 200 for ${appsPath}`);
    const html = await res.text();
    assert.match(html, /href="\/apps\/assets\/app\.css"/);
    assert.match(html, /src="\/apps\/assets\/app\.js" defer data-base-path="\/apps"/);
  }
  const settingsRes = await s.req('/apps/settings', { cookie: sessionCookie });
  assert.equal(settingsRes.status, 200);
  assert.match(await settingsRes.text(), /当前部署子路径前缀为 \/apps/);

  const unauthRes = await s.req('/apps/apps');
  assert.equal(unauthRes.status, 302);
  assert.equal(unauthRes.headers.get('location'), '/apps/login?returnTo=%2Fapps');

  // 5. Prefix-stripping proxy flows on the same instance
  const strippedRoot = await s.req('/', { cookie: sessionCookie });
  assert.equal(strippedRoot.status, 302);
  assert.equal(strippedRoot.headers.get('location'), '/apps/apps');

  const strippedApps = await s.req('/apps', { cookie: sessionCookie });
  assert.equal(strippedApps.status, 200);

  const strippedSettings = await s.req('/settings', { cookie: sessionCookie });
  assert.equal(strippedSettings.status, 200);

  // 6. Create password-gated app, upload APK and IPA, verify links and manifest
  const createAppRes = await s.req('/apps/api/apps', {
    method: 'POST',
    cookie: sessionCookie,
    body: {
      name: 'Stage App',
      ios_bundle_id: 'com.deepthink.stage',
      install_auth_type: 'password',
      install_password: 'install-pass-1',
    },
  });
  assert.equal(createAppRes.status, 201);
  const { app: application } = await createAppRes.json();

  const strippedAppPage = await s.req(`/apps/${application.id}`, { cookie: sessionCookie });
  assert.equal(strippedAppPage.status, 200);
  assert.match(await strippedAppPage.text(), new RegExp(`action="/apps/api/apps/${application.id}/releases"`));

  const strippedAppSettings = await s.req(`/apps/${application.id}/settings`, { cookie: sessionCookie });
  assert.equal(strippedAppSettings.status, 200);

  const apkBytes = 'apk-binary-payload-v1';
  const apkUploadRes = await s.req(`/apps/api/apps/${application.id}/releases`, {
    method: 'POST',
    cookie: sessionCookie,
    body: makeUpload(apkBytes, 'stage-release.apk', { display_version: '1.0.0', build_version: '10' }),
  });
  assert.equal(apkUploadRes.status, 201);
  const apkUpload = await apkUploadRes.json();
  assert.equal(apkUpload.detailUrl, `https://staging.deepthinkhealth.com/apps/releases/${apkUpload.release.id}`);
  assert.equal(apkUpload.shareUrl, `https://staging.deepthinkhealth.com/apps/s/${apkUpload.release.id}`);

  const ipaBytes = 'ipa-binary-payload-v1';
  const ipaUploadRes = await s.req(`/apps/api/apps/${application.id}/releases`, {
    method: 'POST',
    cookie: sessionCookie,
    body: makeUpload(ipaBytes, 'stage-release.ipa', { display_version: '1.0.0', build_version: '10' }),
  });
  assert.equal(ipaUploadRes.status, 201);
  const ipaUpload = await ipaUploadRes.json();
  assert.equal(ipaUpload.detailUrl, `https://staging.deepthinkhealth.com/apps/releases/${ipaUpload.release.id}`);
  assert.equal(ipaUpload.shareUrl, `https://staging.deepthinkhealth.com/apps/s/${ipaUpload.release.id}`);

  const releasePage = await s.req(`/apps/releases/${ipaUpload.release.id}`, { cookie: sessionCookie });
  assert.equal(releasePage.status, 200);
  const releaseHtml = await releasePage.text();
  assert.match(releaseHtml, new RegExp(`src="/apps/releases/${ipaUpload.release.id}/qr"`));
  const itmsMatch = releaseHtml.match(/href="(itms-services:\/\/\?action=download-manifest&amp;url=[^"]+)"/);
  assert.ok(itmsMatch, 'Expected itms-services link on release detail page');
  const decodedManifestUrl = decodeURIComponent(itmsMatch[1].replace(/&amp;/g, '&').split('url=')[1]);
  assert.ok(decodedManifestUrl.startsWith(`https://staging.deepthinkhealth.com/apps/install/${ipaUpload.release.id}/manifest.plist?token=`));
  const manifestQuery = decodedManifestUrl.slice(decodedManifestUrl.indexOf('?'));

  // Verify manifest & IPA download under both prefixed and stripped paths
  for (const manifestPath of [`/apps/install/${ipaUpload.release.id}/manifest.plist${manifestQuery}`, `/install/${ipaUpload.release.id}/manifest.plist${manifestQuery}`]) {
    const manifestRes = await s.req(manifestPath, { origin: null });
    assert.equal(manifestRes.status, 200);
    const xml = await manifestRes.text();
    assert.ok(xml.includes(`https://staging.deepthinkhealth.com/apps/install/${ipaUpload.release.id}/package.ipa${manifestQuery}`));
  }

  for (const ipaPath of [`/apps/install/${ipaUpload.release.id}/package.ipa${manifestQuery}`, `/install/${ipaUpload.release.id}/package.ipa${manifestQuery}`]) {
    const ipaDownload = await s.req(ipaPath, { origin: null });
    assert.equal(ipaDownload.status, 200);
    assert.equal(await ipaDownload.text(), ipaBytes);
  }

  // Verify APK direct download link from release page
  const apkPage = await (await s.req(`/apps/releases/${apkUpload.release.id}`, { cookie: sessionCookie })).text();
  const apkMatch = apkPage.match(/href="https:\/\/staging\.deepthinkhealth\.com(\/apps\/releases\/[^"]+\/download\/package\.apk\?token=[^"]+)"/);
  assert.ok(apkMatch, 'Expected APK download link with /apps prefix');
  const apkDownload = await s.req(apkMatch[1].replace(/&amp;/g, '&'), { origin: null });
  assert.equal(apkDownload.status, 200);
  assert.equal(await apkDownload.text(), apkBytes);

  // 7. Password-gated install page under both prefixed and stripped paths
  const gatePage = await s.req(`/apps/s/${ipaUpload.release.id}`);
  assert.equal(gatePage.status, 200);
  assert.match(await gatePage.text(), new RegExp(`action="/apps/api/s/${ipaUpload.release.id}/verify"`));

  const verifyPrefixed = await s.req(`/apps/api/s/${ipaUpload.release.id}/verify`, {
    method: 'POST',
    body: { credential: 'install-pass-1' },
  });
  assert.equal(verifyPrefixed.status, 200);
  assert.equal((await verifyPrefixed.json()).returnTo, `/apps/s/${ipaUpload.release.id}`);
  const unlockEntry = verifyPrefixed.headers.getSetCookie().find(c => c.startsWith('app_build_shelf_unlock='));
  assert.ok(unlockEntry && unlockEntry.includes('Path=/apps'));
  const unlockCookie = cookieFromHeader(verifyPrefixed.headers.getSetCookie(), 'app_build_shelf_unlock');

  const verifyStripped = await s.req(`/api/s/${ipaUpload.release.id}/verify`, {
    method: 'POST',
    body: { credential: 'install-pass-1' },
  });
  assert.equal(verifyStripped.status, 200);
  assert.equal((await verifyStripped.json()).returnTo, `/apps/s/${ipaUpload.release.id}`);

  for (const unlockedPath of [`/apps/s/${ipaUpload.release.id}`, `/s/${ipaUpload.release.id}`]) {
    const unlockedRes = await s.req(unlockedPath, { cookie: unlockCookie });
    assert.equal(unlockedRes.status, 200);
    const unlockedHtml = await unlockedRes.text();
    assert.match(unlockedHtml, new RegExp(`src="/apps/s/${ipaUpload.release.id}/qr"`));
    assert.match(unlockedHtml, /itms-services:\/\//);
  }

  // 8. API 404 under /apps/api/... returns JSON rather than HTML
  const api404 = await s.req('/apps/api/nonexistent', { cookie: sessionCookie });
  assert.equal(api404.status, 404);
  assert.match(api404.headers.get('content-type') || '', /application\/json/);
  assert.equal((await api404.json()).error.code, 'NOT_FOUND');
});
