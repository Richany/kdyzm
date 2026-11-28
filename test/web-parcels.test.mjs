import test from 'node:test';
import assert from 'node:assert/strict';
import { createService } from '../src/service.mjs';

const KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TOKEN = 'admin-token-for-web-only-parcel-console-tests';

async function startWebOnly(t, collector) {
  let clock = Date.parse('2026-11-28T10:00:00+08:00');
  const service = createService({
    encryptionKey: KEY,
    adminToken: TOKEN,
    baseUrl: 'https://web.example.test',
    scheduler: false,
    enableDeviceApi: false,
    now: () => clock,
    collector: collector || (async () => ({ orders: [], shipments: [], warnings: [] })),
  });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  const { port } = service.server.address();
  const base = `http://127.0.0.1:${port}`;
  t.after(() => service.close());
  const req = async (path, { method = 'GET', body, auth = true } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(auth ? { 'x-admin-token': TOKEN } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: res.status, headers: res.headers, text, json };
  };
  return { service, req, base, advance: ms => { clock += ms; } };
}

test('web-only mode disables all Android device/pairing/APK endpoints and serves clean Web UI', async t => {
  const { req } = await startWebOnly(t);
  assert.equal((await req('/app-updates/app-update.json', { auth: false })).status, 404);
  assert.equal((await req('/v1/pairing-codes', { method: 'POST', body: { accountIds: ['a'] } })).status, 404);
  assert.equal((await req('/v1/devices', { method: 'POST', auth: false, body: { code: '1234', deviceName: 'Phone' } })).status, 404);
  assert.equal((await req('/v1/admin/devices')).status, 404);
  assert.equal((await req('/v1/snapshot', { auth: false })).status, 404);

  const status = await req('/v1/admin/status');
  assert.equal(status.status, 200);
  assert.equal(status.json.webOnly, true);

  const html = await req('/', { auth: false });
  assert.equal(html.status, 200);
  assert.match(html.text, /id="page-parcels"/);
  assert.match(html.text, /parcels-web\.css/);
  assert.doesNotMatch(html.text, /id="page-devices"/);
  assert.doesNotMatch(html.text, /id="pair-dialog"/);
  assert.doesNotMatch(html.text, /id="device-dialog"/);

  assert.equal((await req('/parcels-web.js', { auth: false })).status, 200);
  assert.equal((await req('/parcels-web.css', { auth: false })).status, 200);
});

test('admin parcel APIs aggregate multi-account orders, return logistics, apply pick/restore/hide, and trigger sync', async t => {
  const collected = [];
  const { service, req, advance } = await startWebOnly(t, async account => {
    collected.push(account.id);
    return { orders: [], shipments: [], warnings: [] };
  });

  const famSelf = service.store.saveFamily({ name: '本人' });
  const famAlt = service.store.saveFamily({ name: '小号' });
  const tb = service.store.saveAccount({ platform: 'taobao', familyId: famSelf.id, label: '淘宝大号', cookie: 'unb=1; cookie2=a', enabled: true });
  const pdd = service.store.saveAccount({ platform: 'pdd', familyId: famAlt.id, label: '拼多多小号', cookie: 'pdd_user_id=2; PDDAccessToken=b', enabled: true });
  const jdDisabled = service.store.saveAccount({ platform: 'jd', familyId: famSelf.id, label: '京东暂停号', cookie: 'pin=3; thor=c', enabled: false });

  const now = Date.parse('2026-11-28T09:00:00+08:00');
  service.store.importResult(tb.id, {
    orders: [{ platformOrderId: 'TB-1', title: '淘宝测试商品', amount: 88, orderDate: now - 86400000, orderStatus: '待收货' }],
    shipments: [{
      platformOrderId: 'TB-1', waybillNo: 'ZTO10001', carrier: '中通快递', status: 'arrived',
      pickupCode: '8-2-1024', station: '菜鸟驿站测试店', arrivalAt: now - 3600000,
      arrivalAtSource: 'platform_event', arrivalAtPrecision: 'minute',
      logisticsState: 'ok', logisticsCheckedAt: now,
      logisticsEvents: [{ time: now - 3600000, description: '已暂存至菜鸟驿站测试店，取件码8-2-1024' }],
    }],
  });
  service.store.importResult(pdd.id, {
    orders: [{ platformOrderId: 'PDD-1', title: '拼多多测试商品', amount: 25, orderDate: now - 43200000, orderStatus: '运输中' }],
    shipments: [{
      platformOrderId: 'PDD-1', waybillNo: 'YT20002', carrier: '圆通速递', status: 'transit',
      pickupCode: '', station: '', arrivalAt: 0, logisticsState: 'ok', logisticsCheckedAt: now,
      logisticsEvents: [{ time: now - 7200000, description: '快件已发往广州转运中心' }],
    }],
  });

  // Unauthenticated access is blocked
  assert.equal((await req('/v1/admin/parcels', { auth: false })).status, 401);

  // Full multi-account parcel snapshot
  const all = await req('/v1/admin/parcels');
  assert.equal(all.status, 200);
  assert.equal(all.json.families.length, 2);
  assert.equal(all.json.accounts.length, 3);
  assert.equal(all.json.orders.length, 2);
  assert.equal(all.json.shipments.length, 2);

  // Filter by accountId
  const onlyPdd = await req(`/v1/admin/parcels?accountId=${encodeURIComponent(pdd.id)}`);
  assert.equal(onlyPdd.status, 200);
  assert.equal(onlyPdd.json.shipments.length, 1);
  assert.equal(onlyPdd.json.shipments[0].waybillNo, 'YT20002');

  // Shipment logistics detail
  const tbShipment = all.json.shipments.find(s => s.waybillNo === 'ZTO10001');
  const detail = await req(`/v1/admin/shipments/${encodeURIComponent(tbShipment.id)}/logistics`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.logisticsEvents.length, 1);
  assert.match(detail.json.logisticsEvents[0].description, /8-2-1024/);

  // Mark picked -> verify -> restore -> verify -> hide -> verify
  const opTime = Date.parse('2026-11-28T10:00:00+08:00');
  const pickRes = await req('/v1/admin/operations', {
    method: 'POST',
    body: { operations: [{ id: 'web-pick-1', shipmentId: tbShipment.id, action: 'pick', occurredAt: opTime, pickedAt: opTime }] },
  });
  assert.equal(pickRes.status, 200);
  assert.deepEqual(pickRes.json.appliedIds, ['web-pick-1']);
  let refreshed = await req('/v1/admin/parcels');
  assert.equal(refreshed.json.shipments.find(s => s.id === tbShipment.id).picked, true);

  advance(1000);
  const restoreRes = await req('/v1/admin/operations', {
    method: 'POST',
    body: { operations: [{ id: 'web-restore-1', shipmentId: tbShipment.id, action: 'restore', occurredAt: opTime + 1000 }] },
  });
  assert.equal(restoreRes.status, 200);
  refreshed = await req('/v1/admin/parcels');
  assert.equal(refreshed.json.shipments.find(s => s.id === tbShipment.id).picked, false);

  advance(1000);
  await req('/v1/admin/operations', {
    method: 'POST',
    body: { operations: [{ id: 'web-hide-1', shipmentId: tbShipment.id, action: 'hide', occurredAt: opTime + 2000 }] },
  });
  refreshed = await req('/v1/admin/parcels');
  assert.equal(refreshed.json.shipments.find(s => s.id === tbShipment.id).hidden, true);

  // Sync all enabled accounts excludes disabled accounts
  const syncAll = await req('/v1/admin/accounts/sync', { method: 'POST', body: {} });
  assert.equal(syncAll.status, 202);
  assert.equal(syncAll.json.jobs.length, 2);
  assert.ok(!syncAll.json.jobs.some(job => job.accountId === jdDisabled.id));

  // Single-order refresh
  const orderId = all.json.orders.find(o => o.platformOrderId === 'TB-1').id;
  const orderRefresh = await req(`/v1/admin/orders/${encodeURIComponent(orderId)}/refresh`, { method: 'POST', body: {} });
  assert.equal(orderRefresh.status, 202);
  assert.equal(orderRefresh.json.jobs.length, 1);

  // Internal web operator does not appear in store.devices()
  assert.equal(service.store.devices().length, 0);
});
