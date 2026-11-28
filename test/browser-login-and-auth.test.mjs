import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createService } from '../src/service.mjs';

const KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TOKEN = 'admin-token-for-browser-login-and-auth-tests';

function createMockBrowser() {
  let currentUrl = 'about:blank';
  let cookies = [];
  const actions = [];
  let closed = false;

  const page = {
    setDefaultTimeout() {},
    url: () => currentUrl,
    goto: async url => { currentUrl = url; actions.push({ op: 'goto', url }); },
    reload: async () => { actions.push({ op: 'reload' }); },
    screenshot: async () => Buffer.from('fake-jpeg-bytes'),
    mouse: {
      click: async (x, y) => { actions.push({ op: 'click', x, y }); },
      move: async (x, y, opts) => { actions.push({ op: 'move', x, y, opts }); },
      down: async () => { actions.push({ op: 'down' }); },
      up: async () => { actions.push({ op: 'up' }); },
      wheel: async (dx, dy) => { actions.push({ op: 'wheel', dx, dy }); },
    },
    touchscreen: {
      tap: async (x, y) => { actions.push({ op: 'tap', x, y }); },
    },
    keyboard: {
      insertText: async text => { actions.push({ op: 'insertText', text }); },
      press: async key => { actions.push({ op: 'press', key }); },
    },
  };
  const context = {
    addInitScript: async () => {},
    on() {},
    newPage: async () => page,
    cookies: async () => cookies,
    close: async () => { closed = true; },
  };
  const browser = {
    newContext: async () => context,
    close: async () => { closed = true; },
  };
  return {
    launch: async () => browser,
    setCookies: list => { cookies = list; },
    actions,
    isClosed: () => closed,
  };
}

async function startService(t, options = {}) {
  const service = createService({
    encryptionKey: KEY,
    adminToken: TOKEN,
    baseUrl: 'https://web.example.test',
    scheduler: false,
    enableDeviceApi: false,
    collector: async () => ({ orders: [], shipments: [], warnings: [] }),
    ...options,
  });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  const { port } = service.server.address();
  const base = `http://127.0.0.1:${port}`;
  t.after(() => service.close());
  const req = async (path, { method = 'GET', body, cookie, token } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(token ? { 'x-admin-token': token } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, setCookie: res.headers.get('set-cookie') || '' };
  };
  return { service, req };
}

test('AUTH_MODE=readonly allows unauthenticated parcel viewing/actions while protecting admin routes with 30-day cookie sessions', async t => {
  const { service, req } = await startService(t, { authMode: 'readonly' });
  const acc = service.store.saveAccount({ platform: 'pdd', label: '拼多多小号', cookie: 'pdd_user_id=99; PDDAccessToken=abc', enabled: true });
  const now = Date.now();
  service.store.importResult(acc.id, {
    orders: [{ platformOrderId: 'P1', title: '测试快递', orderDate: now - 3600000 }],
    shipments: [{ platformOrderId: 'P1', waybillNo: 'YT001', carrier: '圆通', status: 'arrived', pickupCode: '1-2-3456', arrivalAt: now - 1000, logisticsState: 'ok', logisticsCheckedAt: now }],
  });

  // Unauthenticated session reports canViewParcels=true, authenticated=false, and NEVER exposes username
  const session0 = await req('/v1/web/session');
  assert.equal(session0.status, 200);
  assert.equal(session0.json.authMode, 'readonly');
  assert.equal(session0.json.canViewParcels, true);
  assert.equal(session0.json.authenticated, false);
  assert.equal(session0.json.username, '');
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /id="login-username"[^>]*value=/);
  assert.doesNotMatch(html, /id="setup-username"[^>]*value=/);

  // Parcels & mark picked work without login
  const parcels = await req('/v1/admin/parcels');
  assert.equal(parcels.status, 200);
  assert.equal(parcels.json.shipments.length, 1);
  const shipmentId = parcels.json.shipments[0].id;
  const pick = await req('/v1/admin/operations', { method: 'POST', body: { operations: [{ id: 'op1', shipmentId, action: 'pick', occurredAt: now, pickedAt: now }] } });
  assert.equal(pick.status, 200);

  // Admin account management requires login
  assert.equal((await req('/v1/admin/accounts')).status, 401);

  // Wrong username rejected; correct username + password sets HttpOnly 30-day cookie
  assert.equal((await req('/v1/admin/login', { method: 'POST', body: { username: 'other', password: TOKEN } })).status, 401);
  const login = await req('/v1/admin/login', { method: 'POST', body: { username: 'admin', password: TOKEN } });
  assert.equal(login.status, 200);
  assert.match(login.setCookie, /kdyzm_session=/);
  assert.match(login.setCookie, /HttpOnly/);
  assert.match(login.setCookie, /Max-Age=2592000/);

  const cookie = login.setCookie.split(';')[0];
  // Cookie authenticates all admin routes without x-admin-token header, and authenticated /v1/web/session returns username
  assert.equal((await req('/v1/admin/accounts', { cookie })).status, 200);
  const sessionAuthed = await req('/v1/web/session', { cookie });
  assert.equal(sessionAuthed.json.authenticated, true);
  assert.equal(sessionAuthed.json.username, 'admin');
  const createdFam = await req('/v1/admin/families', { method: 'POST', cookie, body: { name: '小号分组' } });
  assert.equal(createdFam.status, 201);

  // Logout clears cookie
  const out = await req('/v1/admin/logout', { method: 'POST', body: {} });
  assert.equal(out.status, 200);
  assert.match(out.setCookie, /Max-Age=0/);
});

test('AUTH_MODE=none allows full LAN access without any login', async t => {
  const { req } = await startService(t, { authMode: 'none' });
  const session = await req('/v1/web/session');
  assert.equal(session.status, 200);
  assert.equal(session.json.authenticated, true);
  assert.equal(session.json.canViewParcels, true);
  assert.equal((await req('/v1/admin/accounts')).status, 200);
  assert.equal((await req('/v1/admin/families', { method: 'POST', body: { name: '内网角色' } })).status, 201);
});

test('browser login session supports interactive click/type/drag, blocks non-platform URLs, and auto-saves valid cookies', async t => {
  const mock = createMockBrowser();
  const { service, req } = await startService(t, { authMode: 'none', launchBrowser: mock.launch });
  const fam = service.store.saveFamily({ name: '本人' });

  const started = await req('/v1/admin/browser-login/start', {
    method: 'POST',
    body: { platform: 'pdd', familyId: fam.id, label: '拼多多网页登录号' },
  });
  assert.equal(started.status, 201);
  const id = started.json.sessionId;
  assert.equal(started.json.platform, 'pdd');
  assert.equal(started.json.layout, 'mobile');
  assert.equal(started.json.width, 390);

  const frame1 = await req(`/v1/admin/browser-login/${id}/screen`);
  assert.equal(frame1.status, 200);
  assert.equal(frame1.json.status, 'ready');
  assert.match(frame1.json.image, /^data:image\/jpeg;base64,/);

  // Interactive tap (mobile), type, drag all return fresh screenshot frames
  const clickRes = await req(`/v1/admin/browser-login/${id}/input`, { method: 'POST', body: { type: 'click', x: 120, y: 200 } });
  assert.equal(clickRes.status, 200);
  assert.match(clickRes.json.image, /^data:image\/jpeg;base64,/);
  await req(`/v1/admin/browser-login/${id}/input`, { method: 'POST', body: { type: 'type', text: '13800138000' } });
  await req(`/v1/admin/browser-login/${id}/input`, { method: 'POST', body: { type: 'drag', x1: 50, y1: 300, x2: 260, y2: 300 } });
  assert.ok(mock.actions.some(a => a.op === 'tap' && a.x === 120));
  assert.ok(mock.actions.some(a => a.op === 'insertText' && a.text === '13800138000'));
  assert.ok(mock.actions.some(a => a.op === 'down'));

  // Taobao & JD start in full desktop 1080x720 viewport so QR codes are uncropped
  const tbStart = await req('/v1/admin/browser-login/start', { method: 'POST', body: { platform: 'taobao' } });
  assert.equal(tbStart.status, 201);
  assert.equal(tbStart.json.layout, 'desktop');
  assert.equal(tbStart.json.width, 1080);
  assert.equal(tbStart.json.height, 720);
  await req(`/v1/admin/browser-login/${tbStart.json.sessionId}/input`, { method: 'POST', body: { type: 'click', x: 500, y: 300 } });
  assert.ok(mock.actions.some(a => a.op === 'click' && a.x === 500));

  const jdStart = await req('/v1/admin/browser-login/start', { method: 'POST', body: { platform: 'jd' } });
  assert.equal(jdStart.status, 201);
  assert.equal(jdStart.json.layout, 'desktop');
  assert.equal(jdStart.json.width, 1080);

  // Restart PDD session to verify SSRF block + auto-save on valid cookies
  const pdd2 = await req('/v1/admin/browser-login/start', {
    method: 'POST',
    body: { platform: 'pdd', familyId: fam.id, label: '拼多多网页登录号' },
  });
  const id2 = pdd2.json.sessionId;

  // PDD quick SMS endpoints accept valid phone/code and reject invalid phone or non-PDD platforms
  assert.equal((await req(`/v1/admin/browser-login/${id2}/input`, { method: 'POST', body: { type: 'pdd-send-code', phone: 'abc' } })).status, 400);
  const pddSms = await req(`/v1/admin/browser-login/${id2}/input`, { method: 'POST', body: { type: 'pdd-send-code', phone: '13800138000' } });
  assert.equal(pddSms.status, 200);
  const pddSubmit = await req(`/v1/admin/browser-login/${id2}/input`, { method: 'POST', body: { type: 'pdd-login', phone: '13800138000', code: '123456' } });
  assert.equal(pddSubmit.status, 200);

  // SSRF protection: reject non-platform URL
  const badGoto = await req(`/v1/admin/browser-login/${id2}/input`, { method: 'POST', body: { type: 'goto', url: 'http://127.0.0.1:8787/health' } });
  assert.equal(badGoto.status, 403);

  // Capture before login completes returns 409
  assert.equal((await req(`/v1/admin/browser-login/${id2}/capture`, { method: 'POST', body: {} })).status, 409);

  // Simulate user completing SMS login -> cookies appear -> screen poll auto-saves and destroys browser
  mock.setCookies([
    { name: 'pdd_user_id', value: '88886666' },
    { name: 'PDDAccessToken', value: 'PDD_VALID_TOKEN_XYZ' },
  ]);
  const done = await req(`/v1/admin/browser-login/${id2}/screen`);
  assert.equal(done.status, 200);
  assert.equal(done.json.status, 'saved');
  assert.equal(done.json.account.label, '拼多多网页登录号');
  assert.equal(done.json.account.familyId, fam.id);
  assert.equal(mock.isClosed(), true);
  assert.match(service.store.cookie(done.json.account.id), /PDDAccessToken=PDD_VALID_TOKEN_XYZ/);
});
