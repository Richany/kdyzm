import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AdminConfiguration } from '../src/store/config.mjs';
import { Store } from '../src/store/db.mjs';
import { createNotifier } from '../src/app/notifier.mjs';
import { createScheduler } from '../src/app/scheduler.mjs';
import { createWsScreencastManager } from '../src/auth/ws-screencast.mjs';
import { createServer } from '../src/api/server.mjs';
import { createTaobaoQrAuth } from '../src/auth/taobao-qr.mjs';

test('Taobao QR native auth accumulates Set-Cookie and follows confirm hops', async () => {
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('qrCode/generate.do')) {
      return new Response(JSON.stringify({ content: { data: { ck: 'ck123', t: '170000', codeContent: 'https://qr.taobao.com/xyz' } } }), {
        status: 200,
        headers: { 'set-cookie': 't=init_t; Path=/' },
      });
    }
    if (u.includes('qrCode/query.do')) {
      return new Response(
        JSON.stringify({
          content: {
            data: {
              qrCodeStatus: 'CONFIRMED',
              asyncUrls: ['https://login.taobao.com/async_hop'],
            },
          },
        }),
        { status: 200, headers: { 'set-cookie': 'cookie2=qr_c2; Path=/' } },
      );
    }
    if (u.includes('async_hop')) {
      return new Response('ok', { status: 200, headers: { 'set-cookie': 'unb=778899; _m_h5_tk=qrh5_1; Path=/' } });
    }
    if (u.includes('package.count.query')) {
      return new Response(JSON.stringify({ ret: ['SUCCESS::ok'], data: {} }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const qr = createTaobaoQrAuth({ fetchImpl: mockFetch, now: () => 1700000000000 });
  const created = await qr.createSession({ platform: 'cainiao', label: '我的菜鸟' });
  assert.ok(created.qrDataUrl.startsWith('data:image/png;base64,'));
  const polled = await qr.pollSession(created.sessionId);
  assert.equal(polled.status, 'CONFIRMED');
  assert.ok(polled.cookie.includes('cookie2=qr_c2'));
  assert.ok(polled.cookie.includes('unb=778899'));
});

test('HTTP API setup, readonly/auth cookies, bookmarklet, SMS add, and password invalidation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kdyzm-api-'));
  let setupCode = '';
  const dbFile = join(dir, 'pickcode.db');
  const config = new AdminConfiguration({
    filename: dbFile,
    authMode: 'readonly',
    log: (line) => {
      const m = line.match(/KDYZM_SETUP_CODE=([\w-]+)/);
      if (m) setupCode = m[1];
    },
  });
  const store = new Store({ filename: dbFile, key: config.key });
  const notifier = createNotifier({ store, config });
  const scheduler = createScheduler({ store, config, browserPool: null, notifier });
  const wsScreencast = createWsScreencastManager({ store, browserPool: null });
  const server = createServer({
    config,
    store,
    scheduler,
    notifier,
    wsScreencast,
    publicDir: join(process.cwd(), 'public'),
    version: '4.0.0',
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.ok(setupCode);

    // Setup
    const setupRes = await fetch(`${base}/v1/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ setupCode, username: 'owner', password: 'StrongPassword123' }),
    });
    assert.equal(setupRes.status, 200);
    const cookie = setupRes.headers.get('set-cookie').split(';')[0];
    assert.match(cookie, /^kdyzm_session=/);

    // Readonly anonymous GET /v1/parcels succeeds; POST requires auth
    assert.equal((await fetch(`${base}/v1/parcels`)).status, 200);
    assert.equal((await fetch(`${base}/v1/accounts`)).status, 401);

    // Authenticated SMS import + cainiao-from-taobao reuse + bookmarklet
    const smsRes = await fetch(`${base}/v1/parcels/manual`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        platform: 'sms',
        pickupCode: '22-1-808',
        station: '东门菜鸟',
        waybillNo: 'YT8877665544332',
        lookupTrace: false,
      }),
    });
    assert.equal(smsRes.status, 201);
    const { parcel } = await smsRes.json();
    assert.equal(parcel.pickupCode, '22-1-808');

    const accRes = await fetch(`${base}/v1/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ platform: 'taobao', label: '淘宝', cookie: 'cookie2=tb; unb=100; _m_h5_tk=tk_1', fixture: true }),
    });
    assert.equal(accRes.status, 201);

    const reuseRes = await fetch(`${base}/v1/accounts/cainiao-from-taobao`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({}),
    });
    assert.equal(reuseRes.status, 201);

    const bmTokenRes = await fetch(`${base}/v1/auth/bookmarklet/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ platform: 'jd', label: '书签京东' }),
    });
    const bm = await bmTokenRes.json();
    const ingestRes = await fetch(`${base}/v1/auth/bookmarklet/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: bm.token, host: 'order.jd.com', cookie: 'thor=jd_thor_123' }),
    });
    assert.equal(ingestRes.status, 200);

    // Change password invalidates old session cookie
    const chgRes = await fetch(`${base}/v1/admin/password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ currentPassword: 'StrongPassword123', password: 'NextPassword123' }),
    });
    assert.equal(chgRes.status, 200);
    assert.equal((await fetch(`${base}/v1/admin/status`, { headers: { cookie } })).status, 401);
  } finally {
    server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
