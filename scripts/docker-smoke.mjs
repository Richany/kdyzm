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
  docker(['run', '-d', '--name', container, '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--init',
    ...(legacy ? ['-e', 'ADMIN_TOKEN', '-e', 'COOKIE_ENCRYPTION_KEY', '-e', 'PUBLIC_BASE_URL'] :
      ['-e', 'ADMIN_TOKEN=', '-e', 'COOKIE_ENCRYPTION_KEY=', '-e', 'PUBLIC_BASE_URL=']),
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
async function request(base, path, expectedStatus, { method = 'GET', body, token } = {}) {
  const response = await fetch(base + path, { method, signal: AbortSignal.timeout(10000),
    headers: { 'content-type': 'application/json', ...(token ? { 'x-admin-token': token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  assert.equal(response.status, expectedStatus, `${method} ${path}`);
  return response.json();
}
const testAccount = { platform: 'taobao', label: 'Disposable container test', cookie: `test=${suffix}`, enabled: false };
function savedState(container, accountId, password) {
  return JSON.parse(docker(['exec', container, 'node', '--input-type=module', '-e', `
    import { readFileSync, statSync } from 'node:fs';
    import { createHash } from 'node:crypto';
    import { Store } from './src/store.mjs';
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
async function verifyWebOnlySurface(base, token) {
  assert.equal((await fetch(`${base}/`, { signal: AbortSignal.timeout(10000) })).status, 200);
  assert.equal((await fetch(`${base}/parcels-web.js`, { signal: AbortSignal.timeout(10000) })).status, 200);
  assert.equal((await fetch(`${base}/parcels-web.css`, { signal: AbortSignal.timeout(10000) })).status, 200);
  assert.equal((await fetch(`${base}/app-updates/app-update.json`, { signal: AbortSignal.timeout(10000) })).status, 404);
  await request(base, '/v1/pairing-codes', 404, { method: 'POST', token, body: { accountIds: [] } });
  await request(base, '/v1/admin/devices', 404, { token });
  const parcels = await request(base, '/v1/admin/parcels', 200, { token });
  assert.ok(Array.isArray(parcels.accounts) && Array.isArray(parcels.shipments));
}
async function managed(container, volume) {
  start(container, volume);
  let base = await healthy(container);
  assert.notEqual(docker(['exec', container, 'id', '-u']), '0');
  assert.equal((await request(base, '/v1/setup', 200)).initialized, false);
  const code = docker(['logs', container]).match(/^KDYZM_SETUP_CODE=([\w-]+)$/m)?.[1];
  assert.ok(code, 'Missing first-access setup code');
  const password = randomBytes(24).toString('hex');
  const nextPassword = randomBytes(24).toString('hex');
  await request(base, '/v1/setup', 401, { method: 'POST', body: { setupCode: 'incorrect', password } });
  await request(base, '/v1/setup', 200, { method: 'POST', body: { setupCode: code, password, baseUrl: '' } });
  await request(base, '/v1/setup', 409, { method: 'POST', body: { setupCode: code, password } });
  await request(base, '/v1/admin/status', 401);
  let { token } = await request(base, '/v1/admin/login', 200, { method: 'POST', body: { password } });
  await verifyWebOnlySurface(base, token);
  const { account } = await request(base, '/v1/admin/accounts', 201, { method: 'POST', token, body: testAccount });
  assert.equal(account.enabled, false);
  await request(base, '/v1/admin/settings', 200, { method: 'PATCH', token, body: { baseUrl: 'https://pickup.example' } });
  const saved = savedState(container, account.id, password);
  assert.equal(saved.permissions, 0o600);
  assert.equal(saved.cookieMatches && saved.setupConsumed && saved.passwordHashed, true);
  docker(['restart', container]);
  base = await healthy(container);
  assert.equal((await request(base, '/v1/setup', 200)).initialized, true);
  await request(base, '/v1/admin/status', 401, { token });
  ({ token } = await request(base, '/v1/admin/login', 200, { method: 'POST', body: { password } }));
  const persisted = await request(base, '/v1/admin/accounts', 200, { token });
  assert.equal(persisted.accounts.length, 1);
  assert.equal(persisted.accounts[0].id, account.id);
  assert.equal((await request(base, '/v1/admin/status', 200, { token })).baseUrl, 'https://pickup.example');
  assert.deepEqual(savedState(container, account.id, password), saved);
  const changed = await request(base, '/v1/admin/password', 200, { method: 'POST', token,
    body: { currentPassword: password, password: nextPassword } });
  await request(base, '/v1/admin/status', 401, { token });
  await request(base, '/v1/admin/status', 200, { token: changed.token });
  await request(base, '/v1/admin/login', 401, { method: 'POST', body: { password } });
  docker(['rm', '-f', container]);
  start(container, volume);
  base = await healthy(container);
  await request(base, '/v1/admin/status', 401, { token: changed.token });
  await request(base, '/v1/admin/login', 200, { method: 'POST', body: { password: nextPassword } });
  assert.deepEqual(savedState(container, account.id, nextPassword), saved);
  assert.ok(!docker(['logs', container]).includes('KDYZM_SETUP_CODE='));
  console.log('PASS managed Web container: setup, login, Web parcel surface, Android API disabled, settings, password change, restart persistence');
}
async function legacy(container, volume) {
  start(container, volume, true);
  let base = await healthy(container);
  assert.equal((await request(base, '/v1/setup', 200)).mode, 'environment');
  const { token } = await request(base, '/v1/admin/login', 200, { method: 'POST', body: { password: adminToken } });
  await verifyWebOnlySurface(base, token);
  const { account } = await request(base, '/v1/admin/accounts', 201, { method: 'POST', token, body: testAccount });
  assert.equal(account.enabled, false);
  await request(base, '/v1/admin/settings', 409, { method: 'PATCH', token, body: { baseUrl: 'https://pickup.example' } });
  docker(['restart', container]);
  base = await healthy(container);
  const { accounts } = await request(base, '/v1/admin/accounts', 200, { token: adminToken });
  assert.equal(accounts[0].id, account.id);
  console.log('PASS legacy Web container: environment values, Web parcel surface, read-only settings and persistence');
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
