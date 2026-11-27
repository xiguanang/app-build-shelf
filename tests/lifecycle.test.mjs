import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));

function extractDownloadPath(html) {
  const match = html.match(/href="[^"]*(\/releases\/[^"]+\/download\/package\.apk\?token=[^"]+)"/);
  assert.ok(match, 'signed download URL must exist on install page');
  return match[1].replaceAll('&amp;', '&');
}

async function fixture(t) {
  const parent = join(root, '.tmp/phase-01-apk-distribution');
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, 'lifecycle-'));
  const children = new Set();
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
    }
    await rm(directory, { recursive: true, force: true });
  });
  const environment = {
    ...process.env,
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '0',
    ALLOWED_ORIGINS: 'http://localhost:3000',
    PUBLIC_BASE_URL: 'http://localhost:3000',
    DATA_DIR: directory,
    SHUTDOWN_TIMEOUT_SECONDS: '1',
    PASSWORD_RESET_ENABLED: 'false',
    SESSION_SECRET: '',
  };
  async function start(overrides = {}) {
    const child = spawn(process.execPath, [join(root, 'dist/src/main.js')], { env: { ...environment, ...overrides }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    const exited = once(child, 'exit');
    let port;
    for (let i = 0; i < 300; i++) {
      const match = stdout.match(/Listening on port (\d+)/);
      if (match) { port = Number(match[1]); break; }
      if (child.exitCode !== null || child.signalCode !== null) break;
      await delay(10);
    }
    return { child, exited, port, base: `http://127.0.0.1:${port}`, output: () => stdout + stderr };
  }
  async function setup(service, username = 'admin', password = 'isolated-admin-pass') {
    const response = await fetch(service.base + '/api/setup', {
      method: 'POST',
      headers: { Origin: environment.PUBLIC_BASE_URL, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, confirmPassword: password }),
    });
    assert.equal(response.status, 201, await response.text());
    return response.headers.get('set-cookie').split(';')[0];
  }
  async function signedPath(service, releaseId) {
    const page = await fetch(service.base + `/s/${releaseId}`);
    assert.equal(page.status, 200);
    return extractDownloadPath(await page.text());
  }
  return { directory, environment, start, setup, signedPath };
}

test('real service process restart preserves auto-generated secret, session, records and bytes', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  let service = await f.start(); assert.ok(service.port, service.output());
  const cookie = await f.setup(service);
  const headers = { Origin: f.environment.PUBLIC_BASE_URL, Cookie: cookie, 'Content-Type': 'application/json' };
  let response = await fetch(service.base + '/api/apps', { method: 'POST', headers, body: JSON.stringify({ name: 'Persistent app' }) });
  const application = (await response.json()).app;
  const form = new FormData(); form.append('package', new Blob(['persisted bytes']), 'same.apk');
  response = await fetch(service.base + `/api/apps/${application.id}/releases`, { method: 'POST', headers: { Origin: f.environment.PUBLIC_BASE_URL, Cookie: cookie }, body: form });
  assert.equal(response.status, 201); const publish = await response.json();
  const originalPort = service.port;
  service.child.kill('SIGTERM'); assert.deepEqual(await service.exited, [0, null]);
  service = await f.start({ PORT: String(originalPort) }); assert.equal(service.port, originalPort, service.output());
  response = await fetch(service.base + `/releases/${publish.release.id}`, { headers: { Cookie: cookie } });
  assert.equal(response.status, 200); assert.ok((await response.text()).includes(publish.shareUrl));
  const downloadPath = await f.signedPath(service, publish.release.id);
  response = await fetch(service.base + downloadPath);
  assert.equal(await response.text(), 'persisted bytes');
  service.child.kill('SIGTERM'); assert.deepEqual(await service.exited, [0, null]);
});

test('SIGTERM lets an in-flight upload finish and a subsequent process can read it', { timeout: 15000 }, async t => {
  const f = await fixture(t); const service = await f.start({ SHUTDOWN_TIMEOUT_SECONDS: '3' });
  assert.ok(service.port, service.output());
  const cookie = await f.setup(service);
  const created = await fetch(service.base + '/api/apps', { method: 'POST', headers: { Origin: f.environment.PUBLIC_BASE_URL, Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Graceful app' }) });
  const application = (await created.json()).app;
  let request;
  const done = new Promise((resolve, reject) => {
    request = http.request(service.base + `/api/apps/${application.id}/releases`, { method: 'POST', headers: { Origin: f.environment.PUBLIC_BASE_URL, Cookie: cookie, 'Content-Type': 'multipart/form-data; boundary=upload' } }, response => {
      let body = ''; response.on('data', data => { body += data; }); response.on('end', () => resolve({ status: response.statusCode, body }));
    });
    request.on('error', reject);
    request.write('--upload\r\nContent-Disposition: form-data; name="package"; filename="a.apk"\r\n\r\nfirst-');
  });
  t.after(() => request.destroy());
  let receiving = false;
  for (let i = 0; i < 100; i++) {
    if ((await readdir(join(f.directory, 'uploads')).catch(() => [])).length) { receiving = true; break; }
    await delay(10);
  }
  assert.ok(receiving);
  service.child.kill('SIGTERM');
  await delay(50);
  request.end('second\r\n--upload--\r\n');
  const result = await done; assert.equal(result.status, 201, result.body);
  assert.deepEqual(await service.exited, [0, null]);
  const restarted = await f.start();
  const releaseId = JSON.parse(result.body).release.id;
  const downloadPath = await f.signedPath(restarted, releaseId);
  const response = await fetch(restarted.base + downloadPath);
  assert.equal(await response.text(), 'first-second');
  restarted.child.kill('SIGTERM'); assert.deepEqual(await restarted.exited, [0, null]);
});

test('SIGTERM waits for an active download to finish with all original bytes', { timeout: 15000 }, async t => {
  const f = await fixture(t); const service = await f.start({ SHUTDOWN_TIMEOUT_SECONDS: '5' });
  assert.ok(service.port, service.output());
  const cookie = await f.setup(service);
  const created = await fetch(service.base + '/api/apps', { method: 'POST', headers: { Origin: f.environment.PUBLIC_BASE_URL, Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Download shutdown' }) });
  const application = (await created.json()).app;
  const bytes = Buffer.alloc(16 * 1024 * 1024, 0x6b);
  const form = new FormData(); form.append('package', new Blob([bytes]), 'download.apk');
  const published = await fetch(service.base + `/api/apps/${application.id}/releases`, { method: 'POST', headers: { Origin: f.environment.PUBLIC_BASE_URL, Cookie: cookie }, body: form });
  assert.equal(published.status, 201);
  const { release } = await published.json();
  const downloadPath = await f.signedPath(service, release.id);
  let request;
  const response = await new Promise((resolve, reject) => {
    request = http.get(service.base + downloadPath, resolve);
    request.on('error', reject);
  });
  t.after(() => request.destroy());
  assert.equal(response.statusCode, 200);
  assert.equal(Number(response.headers['content-length']), bytes.length);
  const digest = createHash('sha256');
  let received = 0;
  const firstChunk = new Promise(resolve => response.once('data', () => { response.pause(); resolve(); }));
  const finished = new Promise((resolve, reject) => {
    response.on('data', chunk => { received += chunk.length; digest.update(chunk); });
    response.once('end', resolve); response.once('error', reject);
  });
  await firstChunk;
  assert.ok(received > 0 && received < bytes.length);
  service.child.kill('SIGTERM');
  await delay(100);
  assert.equal(service.child.exitCode, null);
  response.resume();
  await finished;
  assert.equal(received, bytes.length);
  assert.equal(digest.digest('hex'), createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(await service.exited, [0, null]);
});

test('shutdown deadline interrupts stalled uploads, cleans this request and releases the port', { timeout: 15000 }, async t => {
  const f = await fixture(t); const service = await f.start(); const cookie = await f.setup(service);
  const created = await fetch(service.base + '/api/apps', { method: 'POST', headers: { Origin: f.environment.PUBLIC_BASE_URL, Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Interrupted app' }) });
  const application = (await created.json()).app;
  const request = http.request(service.base + `/api/apps/${application.id}/releases`, { method: 'POST', headers: { Origin: f.environment.PUBLIC_BASE_URL, Cookie: cookie, 'Content-Type': 'multipart/form-data; boundary=x' } });
  request.on('error', () => {}); t.after(() => request.destroy());
  request.write('--x\r\nContent-Disposition: form-data; name="package"; filename="a.apk"\r\n\r\npartial');
  let receiving = false;
  for (let i = 0; i < 100; i++) {
    if ((await readdir(join(f.directory, 'uploads')).catch(() => [])).length) { receiving = true; break; }
    await delay(10);
  }
  assert.ok(receiving);
  const start = Date.now(); service.child.kill('SIGTERM');
  assert.deepEqual(await service.exited, [0, null]);
  assert.ok(Date.now() - start < 5000);
  assert.deepEqual(await readdir(join(f.directory, 'uploads')), []);
  const restarted = await f.start({ PORT: String(service.port) }); assert.equal(restarted.port, service.port);
  const response = await fetch(restarted.base + `/api/apps/${application.id}/releases`, { headers: { Cookie: cookie } });
  assert.deepEqual((await response.json()).releases, []);
  restarted.child.kill('SIGTERM'); assert.deepEqual(await restarted.exited, [0, null]);
});

test('env-controlled password reset invalidates old sessions while retaining apps and closes when disabled', { timeout: 15000 }, async t => {
  const f = await fixture(t); const service = await f.start();
  const cookie = await f.setup(service, 'owner', 'initial-password-1');
  const created = await fetch(service.base + '/api/apps', { method: 'POST', headers: { Origin: f.environment.PUBLIC_BASE_URL, Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Keep after reset' }) });
  const application = (await created.json()).app;
  assert.equal((await fetch(service.base + '/reset-password')).status, 404);
  service.child.kill('SIGTERM'); assert.deepEqual(await service.exited, [0, null]);

  const resetSecret = 'emergency-reset-secret-9988';
  const resettable = await f.start({ PASSWORD_RESET_ENABLED: 'true', PASSWORD_RESET_SECRET: resetSecret });
  const verify = await fetch(resettable.base + '/api/auth/reset-verify', {
    method: 'POST',
    headers: { Origin: f.environment.PUBLIC_BASE_URL, 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret: resetSecret }),
  });
  assert.equal(verify.status, 200);
  const resetCookie = verify.headers.get('set-cookie').split(';')[0];
  const reset = await fetch(resettable.base + '/api/auth/reset-password', {
    method: 'POST',
    headers: { Origin: f.environment.PUBLIC_BASE_URL, Cookie: resetCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'new-password-2026', confirmPassword: 'new-password-2026' }),
  });
  assert.equal(reset.status, 200);
  assert.equal((await fetch(resettable.base + '/api/apps', { headers: { Cookie: cookie } })).status, 401);
  assert.equal((await fetch(resettable.base + '/api/auth/login', {
    method: 'POST',
    headers: { Origin: f.environment.PUBLIC_BASE_URL, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: 'initial-password-1' }),
  })).status, 401);
  const login = await fetch(resettable.base + '/api/auth/login', {
    method: 'POST',
    headers: { Origin: f.environment.PUBLIC_BASE_URL, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: 'new-password-2026' }),
  });
  assert.equal(login.status, 200);
  const nextCookie = login.headers.get('set-cookie').split(';')[0];
  const apps = await (await fetch(resettable.base + '/api/apps', { headers: { Cookie: nextCookie } })).json();
  assert.ok(apps.apps.some(row => row.id === application.id));
  resettable.child.kill('SIGTERM'); assert.deepEqual(await resettable.exited, [0, null]);
});
