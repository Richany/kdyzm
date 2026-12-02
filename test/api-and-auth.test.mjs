import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AdminConfiguration } from '../src/store/config.mjs';
import { Store } from '../src/store/db.mjs';
import { createNotifier } from '../src/app/notifier.mjs';
import { createScheduler } from '../src/app/scheduler.mjs';
import {
  BROWSER_LOGIN_PLATFORMS,
  createWsScreencastManager,
  isPrivateOrLocalHost,
  shouldAllowBrowserRequest,
  shouldDeferJdCapture,
} from '../src/auth/ws-screencast.mjs';
import { createBrowserPool } from '../src/providers/browser-pool.mjs';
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
  const notifier = createNotifier({
    store,
    config,
    fetchImpl: async () => new Response('{"code":200}', { status: 200 }),
  });
  const scheduler = createScheduler({ store, config, browserPool: null, notifier });
  const wsScreencast = createWsScreencastManager({ store, browserPool: null });
  const server = createServer({
    config,
    store,
    scheduler,
    notifier,
    wsScreencast,
    publicDir: join(process.cwd(), 'public'),
    version: '5.0.2',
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

    // Bookmarklet preserves token on invalid cookie, then updates existing accountId on valid retry
    const existAccRes = await fetch(`${base}/v1/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ platform: 'jd', label: '旧京东', cookie: 'thor=old_thor' }),
    });
    const { account: jdExisting } = await existAccRes.json();
    const bmReauthRes = await fetch(`${base}/v1/auth/bookmarklet/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ platform: 'jd', label: '重登京东', accountId: jdExisting.id }),
    });
    const bmReauth = await bmReauthRes.json();
    const badIngest = await fetch(`${base}/v1/auth/bookmarklet/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: bmReauth.token, host: 'order.jd.com', cookie: 'foo=bar_missing_thor' }),
    });
    assert.equal(badIngest.status, 400);
    const goodIngest = await fetch(`${base}/v1/auth/bookmarklet/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: bmReauth.token, host: 'order.jd.com', cookie: 'thor=new_thor_456' }),
    });
    assert.equal(goodIngest.status, 200);
    const goodJson = await goodIngest.json();
    assert.equal(goodJson.account.id, jdExisting.id);
    assert.equal(store.cookie(jdExisting.id), 'thor=new_thor_456');

    // Account disable & re-enable preserves credentials and exposes `enabled` in /v1/parcels
    const toggleOff = await fetch(`${base}/v1/accounts/${encodeURIComponent(jdExisting.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(toggleOff.status, 200);
    assert.equal((await toggleOff.json()).account.enabled, false);
    assert.equal(store.cookie(jdExisting.id), 'thor=new_thor_456');
    const parcelsListRes = await (await fetch(`${base}/v1/parcels`)).json();
    const jdInParcels = parcelsListRes.accounts.find((a) => a.id === jdExisting.id);
    assert.equal(jdInParcels?.enabled, false);
    const toggleOn = await fetch(`${base}/v1/accounts/${encodeURIComponent(jdExisting.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(toggleOn.status, 200);
    assert.equal((await toggleOn.json()).account.enabled, true);

    // Notification channel URL validation & summary masking
    const badNotify = await fetch(`${base}/v1/notifications`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'bark', name: 'Bad', config: { baseUrl: 'http://169.254.169.254/latest' } }),
    });
    assert.equal(badNotify.status, 400);
    const okNotify = await fetch(`${base}/v1/notifications`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'bark', name: 'MyBark', config: { baseUrl: 'https://api.day.app/SuperSecretKey9999' } }),
    });
    assert.equal(okNotify.status, 201);
    const listNotify = await fetch(`${base}/v1/notifications`, { headers: { cookie } });
    const listNotifyJson = await listNotify.json();
    assert.ok(!JSON.stringify(listNotifyJson).includes('SuperSecretKey9999'));
    assert.ok(listNotifyJson.channels[0].summary.includes('****'));

    // Version & Bearer token logout invalidation
    const healthJson = await (await fetch(`${base}/health`)).json();
    assert.equal(healthJson.version, '5.0.2');
    const loginBearer = await (
      await fetch(`${base}/v1/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'owner', password: 'StrongPassword123' }),
      })
    ).json();
    assert.equal((await fetch(`${base}/v1/admin/status`, { headers: { authorization: `Bearer ${loginBearer.token}` } })).status, 200);
    await fetch(`${base}/v1/auth/logout`, {
      method: 'POST',
      headers: { authorization: `Bearer ${loginBearer.token}` },
    });
    assert.equal((await fetch(`${base}/v1/admin/status`, { headers: { authorization: `Bearer ${loginBearer.token}` } })).status, 401);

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

test('GET /v1/identity-codes/cainiao strips refreshedCookie while persisting rotated cookie in store', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kdyzm-idcode-'));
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
  const mockFetch = async () =>
    new Response(
      JSON.stringify({
        ret: ['SUCCESS::ok'],
        data: { model: { identityCode: 'CNID-88889999', fullname: '东门菜鸟', expireTime: 300 } },
      }),
      {
        status: 200,
        headers: { 'set-cookie': 'cookie2=rotated_c2; _m_h5_tk=fresh_tk_1; Path=/' },
      },
    );
  const scheduler = createScheduler({ store, config, browserPool: null, fetchImpl: mockFetch });
  const wsScreencast = createWsScreencastManager({ store, browserPool: null });
  const server = createServer({
    config,
    store,
    scheduler,
    notifier: createNotifier({ store, config }),
    wsScreencast,
    publicDir: join(process.cwd(), 'public'),
    fetchImpl: mockFetch,
    version: '5.0.2',
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const setupRes = await fetch(`${base}/v1/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ setupCode, username: 'owner', password: 'StrongPassword123' }),
    });
    const cookie = setupRes.headers.get('set-cookie').split(';')[0];
    const acc = store.saveAccount({ platform: 'cainiao', label: '菜鸟测试', cookie: 'cookie2=old_c2; unb=999; _m_h5_tk=old_1' });
    const resp = await fetch(`${base}/v1/identity-codes/cainiao`, { headers: { cookie } });
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.identity.code, 'CNID-88889999');
    assert.equal('refreshedCookie' in body.identity, false);
    assert.ok(store.cookie(acc.id).includes('cookie2=rotated_c2'));
  } finally {
    server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shouldAllowBrowserRequest allows platform CDNs while blocking SSRF and third-party navigations', () => {
  const pddHosts = BROWSER_LOGIN_PLATFORMS.pdd.allowedHosts;
  const jdHosts = BROWSER_LOGIN_PLATFORMS.jd.allowedHosts;

  // Main-frame navigation: official allowed (including JD http relay), unrelated blocked
  assert.equal(shouldAllowBrowserRequest('https://mobile.yangkeduo.com/login.html', { isMainFrameNavigation: true, allowedHosts: pddHosts }), true);
  assert.equal(
    shouldAllowBrowserRequest('http://passport.jd.com/relay/loginRelay?rurl=%2F%2Faq.jd.com%2Fcertified%2Findex', {
      isMainFrameNavigation: true,
      allowedHosts: jdHosts,
    }),
    true,
  );
  assert.equal(shouldAllowBrowserRequest('http://example.com/', { isMainFrameNavigation: true, allowedHosts: jdHosts }), false);
  assert.equal(shouldAllowBrowserRequest('https://example.com/', { isMainFrameNavigation: true, allowedHosts: pddHosts }), false);

  // Subresources (scripts/styles/images/fonts): public HTTPS CDN allowed, private/local/non-HTTPS blocked
  assert.equal(shouldAllowBrowserRequest('https://static.pddpic.com/app.js', { isMainFrameNavigation: false, allowedHosts: pddHosts }), true);
  assert.equal(shouldAllowBrowserRequest('https://funimg.pddpic.com/spinner.png', { isMainFrameNavigation: false, allowedHosts: pddHosts }), true);
  assert.equal(shouldAllowBrowserRequest('data:image/png;base64,abc', { isMainFrameNavigation: false, allowedHosts: pddHosts }), true);
  assert.equal(shouldAllowBrowserRequest('http://127.0.0.1:8787/api', { isMainFrameNavigation: false, allowedHosts: pddHosts }), false);
  assert.equal(shouldAllowBrowserRequest('http://192.168.1.100/secret', { isMainFrameNavigation: false, allowedHosts: jdHosts }), false);
  assert.equal(shouldAllowBrowserRequest('https://192.168.1.100/secret', { isMainFrameNavigation: false, allowedHosts: pddHosts }), false);
  assert.equal(shouldAllowBrowserRequest('https://169.254.169.254/latest', { isMainFrameNavigation: false, allowedHosts: pddHosts }), false);
  assert.equal(shouldAllowBrowserRequest('file:///etc/passwd', { isMainFrameNavigation: false, allowedHosts: pddHosts }), false);
  assert.equal(shouldAllowBrowserRequest('pinduoduo://com.xunmeng.pinduoduo/orders.html', { isMainFrameNavigation: true, allowedHosts: pddHosts }), false);

  assert.equal(isPrivateOrLocalHost('localhost'), true);
  assert.equal(isPrivateOrLocalHost('172.17.0.1'), true);
  assert.equal(isPrivateOrLocalHost('static.pddpic.com'), false);

  // JD persistent profile + expanded cookieUrls + redirect-settle guard
  assert.equal(BROWSER_LOGIN_PLATFORMS.jd.persistentProfile, true);
  assert.ok(BROWSER_LOGIN_PLATFORMS.jd.cookieUrls.includes('https://passport.jd.com'));
  assert.ok(BROWSER_LOGIN_PLATFORMS.jd.cookieUrls.includes('https://home.jd.com'));
  assert.ok(BROWSER_LOGIN_PLATFORMS.jd.cookieUrls.includes('https://m.jd.com'));

  const baseNow = 1_700_000_000_000;
  assert.equal(
    shouldDeferJdCapture({ url: 'https://aq.jd.com/certified/index?p=1', nowMs: baseNow + 10_000, firstSeenAt: baseNow }).defer,
    true,
  );
  assert.equal(
    shouldDeferJdCapture({
      url: 'http://passport.jd.com/relay/loginRelay?rurl=%2F%2Faq.jd.com%2Fcertified%2Findex',
      nowMs: baseNow + 1500,
      firstSeenAt: baseNow,
    }).defer,
    true,
  );
  assert.equal(
    shouldDeferJdCapture({
      url: 'http://passport.jd.com/relay/loginRelay?resultCode=1100',
      nowMs: baseNow + 5200,
      firstSeenAt: baseNow,
    }).defer,
    false,
  );
  assert.equal(
    shouldDeferJdCapture({
      url: 'https://order.jd.com/center/list.action',
      nowMs: baseNow + 2000,
      firstSeenAt: baseNow,
      landedAt: 0,
    }).defer,
    true,
  );
  assert.equal(
    shouldDeferJdCapture({
      url: 'https://order.jd.com/center/list.action',
      nowMs: baseNow + 3200,
      firstSeenAt: baseNow,
      landedAt: baseNow + 2000,
    }).defer,
    false,
  );

  // Interactive profile claims block concurrent background locks cleanly and release idempotently
  const pool = createBrowserPool({ dataDir: '' });
  assert.equal(pool.isLocked('jd-1'), false);
  const rel = pool.claimInteractive('jd-1');
  assert.equal(pool.isLocked('jd-1'), true);
  rel();
  rel();
  assert.equal(pool.isLocked('jd-1'), false);
});
