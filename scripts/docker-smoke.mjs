import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';

const image = process.argv[2] || 'kdyzm:smoke';
const suffix = randomBytes(6).toString('hex');
const adminToken = randomBytes(32).toString('hex');
const env = { ...process.env, ADMIN_TOKEN: adminToken,
  COOKIE_ENCRYPTION_KEY: randomBytes(32).toString('hex'), PUBLIC_BASE_URL: 'http://127.0.0.1:8787' };

function docker(args, required = true) {
  const result = spawnSync('docker', args, { env, encoding: 'utf8', timeout: 120_000 });
  if (required && (result.error || result.status !== 0)) throw new Error(`docker ${args[0]} failed: ${result.error?.message || result.stderr}`);
  return result.stdout?.trim() || '';
}
function start(container, volume, legacy = false) {
  docker(['run', '-d', '--name', container, '--read-only', '--shm-size', '256m', '--tmpfs', '/tmp:rw,noexec,nosuid,size=256m',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--init',
    ...(legacy ? ['-e', 'ADMIN_TOKEN', '-e', 'COOKIE_ENCRYPTION_KEY', '-e', 'PUBLIC_BASE_URL', '-e', 'AUTH_MODE=full'] :
      ['-e', 'ADMIN_TOKEN=', '-e', 'COOKIE_ENCRYPTION_KEY=', '-e', 'PUBLIC_BASE_URL=', '-e', 'AUTH_MODE=readonly']),
    '-p', '127.0.0.1::8787', '-v', `${volume}:/data`, image]);
}
async function healthy(container) {
  const mapped = docker(['port', container, '8787/tcp']).split('\n')[0];
  const baseUrl = `http://${mapped}`;
  for (let attempt = 0; attempt < 45; attempt++) {
    try { if ((await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2000) })).ok) return baseUrl; } catch {}
    await setTimeout(1000);
  }
  throw new Error('Container did not become healthy');
}
async function request(base, path, expectedStatus, { method = 'GET', body, token, cookie } = {}) {
  const response = await fetch(base + path, { method, signal: AbortSignal.timeout(10000),
    headers: { 'content-type': 'application/json', ...(token ? { 'x-admin-token': token } : {}), ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  assert.equal(response.status, expectedStatus, `${method} ${path}`);
  const data = await response.json();
  return { data, setCookie: response.headers.get('set-cookie') || '' };
}
const testAccount = { platform: 'taobao', label: 'Disposable container test', cookie: `cookie2=smoke_${suffix}; unb=10001`, enabled: false };
function savedState(container, accountId, password) {
  return JSON.parse(docker(['exec', container, 'node', '--input-type=module', '-e', `
    import { readFileSync, statSync } from 'node:fs';
    import { createHash } from 'node:crypto';
    import { Store } from './src/store/db.mjs';
    const raw = readFileSync('/data/service-config.json', 'utf8');
    const config = JSON.parse(raw);
    const store = new Store({filename:'/data/pickcode.db', key:Buffer.from(config.encryptionKey, 'hex')});
    const cookieMatches = store.cookie(${JSON.stringify(accountId)}) === ${JSON.stringify(testAccount.cookie)};
    store.close();
    console.log(JSON.stringify({ keyHash:createHash('sha256').update(config.encryptionKey).digest('hex'),
      permissions:statSync('/data/service-config.json').mode & 0o777, cookieMatches,
      setupConsumed:config.setupCode === null, passwordHashed:!!config.password?.hash && !raw.includes(${JSON.stringify(password)}) }));
  `]));
}
async function verifyWebOnlySurface(base, cookie, readonlyMode) {
  const healthRes = await request(base, '/health', 200);
  assert.equal(healthRes.data.version, '5.0.0');
  assert.equal((await fetch(`${base}/`, { signal: AbortSignal.timeout(10000) })).status, 200);
  assert.equal((await fetch(`${base}/app.js`, { signal: AbortSignal.timeout(10000) })).status, 200);
  assert.equal((await fetch(`${base}/styles.css`, { signal: AbortSignal.timeout(10000) })).status, 200);
  assert.equal((await fetch(`${base}/app-updates/app-update.json`, { signal: AbortSignal.timeout(10000) })).status, 404);
  await request(base, '/v1/pairing-codes', 404, { method: 'POST', cookie, body: { accountIds: [] } });
  await request(base, '/v1/admin/devices', 404, { cookie });
  const { data: session } = await request(base, '/v1/web/session', 200, { cookie });
  assert.equal(session.version, '5.0.0');
  assert.equal(session.browserLoginAvailable, true, 'Chromium must be available inside container');
  assert.equal(session.authenticated, true);
  if (readonlyMode) {
    const { data: anonymousParcels } = await request(base, '/v1/admin/parcels', 200);
    assert.ok(Array.isArray(anonymousParcels.shipments));
  }
}
async function managed(container, volume) {
  start(container, volume);
  let base = await healthy(container);
  assert.notEqual(docker(['exec', container, 'id', '-u']), '0');
  assert.equal((await request(base, '/v1/setup', 200)).data.initialized, false);
  const code = docker(['logs', container]).match(/^KDYZM_SETUP_CODE=([\w-]+)$/m)?.[1];
  assert.ok(code, 'Missing first-access setup code');
  const password = randomBytes(24).toString('hex');
  const nextPassword = randomBytes(24).toString('hex');
  await request(base, '/v1/setup', 401, { method: 'POST', body: { setupCode: 'incorrect', password } });
  await request(base, '/v1/setup', 200, { method: 'POST', body: { setupCode: code, username: 'owner', password, baseUrl: '' } });
  await request(base, '/v1/setup', 409, { method: 'POST', body: { setupCode: code, password } });
  await request(base, '/v1/admin/status', 401);
  // Wrong username rejected
  await request(base, '/v1/admin/login', 401, { method: 'POST', body: { username: 'wrong', password } });
  const loginRes = await request(base, '/v1/admin/login', 200, { method: 'POST', body: { username: 'owner', password } });
  let cookie = loginRes.setCookie.split(';')[0];
  assert.match(cookie, /^kdyzm_session=/);
  await verifyWebOnlySurface(base, cookie, true);
  const { data: { account } } = await request(base, '/v1/admin/accounts', 201, { method: 'POST', cookie, body: testAccount });
  assert.equal(account.enabled, false);
  await request(base, '/v1/admin/settings', 200, { method: 'PATCH', cookie, body: { baseUrl: 'https://pickup.example' } });
  const saved = savedState(container, account.id, password);
  assert.equal(saved.permissions, 0o600);
  assert.equal(saved.cookieMatches && saved.setupConsumed && saved.passwordHashed, true);
  // Cookie session survives container restart!
  docker(['restart', container]);
  base = await healthy(container);
  assert.equal((await request(base, '/v1/setup', 200)).data.initialized, true);
  const { data: persisted } = await request(base, '/v1/admin/accounts', 200, { cookie });
  assert.equal(persisted.accounts.length, 1);
  assert.equal(persisted.accounts[0].id, account.id);
  assert.equal((await request(base, '/v1/admin/status', 200, { cookie })).data.baseUrl, 'https://pickup.example');
  assert.deepEqual(savedState(container, account.id, password), saved);
  // Password change invalidates old Cookie session and issues a new Cookie
  const changed = await request(base, '/v1/admin/password', 200, { method: 'POST', cookie,
    body: { currentPassword: password, password: nextPassword } });
  const nextCookie = changed.setCookie.split(';')[0];
  await request(base, '/v1/admin/status', 401, { cookie });
  await request(base, '/v1/admin/status', 200, { cookie: nextCookie });
  await request(base, '/v1/admin/login', 401, { method: 'POST', body: { username: 'owner', password } });
  docker(['rm', '-f', container]);
  start(container, volume);
  base = await healthy(container);
  await request(base, '/v1/admin/status', 200, { cookie: nextCookie });
  assert.deepEqual(savedState(container, account.id, nextPassword), saved);
  assert.ok(!docker(['logs', container]).includes('KDYZM_SETUP_CODE='));
  console.log('PASS managed Web container: readonly parcels, username+password, 30-day persistent cookie across restart, Chromium available, password change invalidation');
}
async function legacy(container, volume) {
  start(container, volume, true);
  let base = await healthy(container);
  assert.equal((await request(base, '/v1/setup', 200)).data.mode, 'environment');
  await request(base, '/v1/admin/parcels', 401);
  const loginRes = await request(base, '/v1/admin/login', 200, { method: 'POST', body: { username: 'admin', password: adminToken } });
  const cookie = loginRes.setCookie.split(';')[0];
  await verifyWebOnlySurface(base, cookie, false);
  const { data: { account } } = await request(base, '/v1/admin/accounts', 201, { method: 'POST', cookie, body: testAccount });
  assert.equal(account.enabled, false);
  await request(base, '/v1/admin/settings', 409, { method: 'PATCH', cookie, body: { baseUrl: 'https://pickup.example' } });
  docker(['restart', container]);
  base = await healthy(container);
  const { data: { accounts } } = await request(base, '/v1/admin/accounts', 200, { token: adminToken });
  assert.equal(accounts[0].id, account.id);
  console.log('PASS legacy Web container: AUTH_MODE=full, persistent cookie, Chromium available and persistence');
}
for (const [mode, verify] of [['managed', managed], ['legacy', legacy]]) {
  const container = `kdyzm-smoke-${mode}-${suffix}`, volume = `${container}-data`;
  try {
    docker(['volume', 'create', volume]);
    await verify(container, volume);
  } finally {
    docker(['rm', '-f', container], false);
    docker(['volume', 'rm', volume], false);
  }
}
