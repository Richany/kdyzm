import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { Store } from '../src/store/db.mjs';
import { createNotifier, formatBarkRequest, formatWebhookRequest, validateNotificationUrl } from '../src/app/notifier.mjs';
import { createScheduler } from '../src/app/scheduler.mjs';

test('notification URL validation & Bark/Webhook payload formatting', () => {
  assert.throws(() => validateNotificationUrl('http://169.254.169.254/latest/meta-data'), /内网地址|INVALID_URL/);
  assert.doesNotThrow(() => validateNotificationUrl('http://192.168.1.10:8080/key'));

  const bark = formatBarkRequest({ baseUrl: 'https://api.day.app/abcKey', group: '取件码' }, { title: '快递到了', body: '码 1234' });
  assert.equal(bark.url, 'https://api.day.app/abcKey');
  const barkBody = JSON.parse(bark.init.body);
  assert.equal(barkBody.group, '取件码');
  assert.equal(barkBody.title, '快递到了');

  const wecom = formatWebhookRequest({ preset: 'wecom', url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=1' }, { title: '掉线', body: '请重登', eventType: 'account_expired' });
  assert.equal(JSON.parse(wecom.init.body).msgtype, 'markdown');

  const feishu = formatWebhookRequest(
    { preset: 'feishu', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/x', secret: 'sec123' },
    { title: '失效', body: 'test', eventType: 'account_expired', now: () => 1700000000000 },
  );
  const feishuBody = JSON.parse(feishu.init.body);
  assert.equal(feishuBody.card.header.template, 'red');
  assert.ok(feishuBody.sign);

  const ding = formatWebhookRequest(
    { preset: 'dingtalk', url: 'https://oapi.dingtalk.com/robot/send?access_token=abc', secret: 'dsec' },
    { title: '到站', body: 'body', eventType: 'parcel_arrived', now: () => 1700000000000 },
  );
  assert.ok(ding.url.includes('sign='));
});

test('notifier deduplicates per credentialVersion and arrival eventKey', async () => {
  const key = randomBytes(32);
  const store = new Store({ filename: ':memory:', key });
  const delivered = [];
  const notifier = createNotifier({
    store,
    fetchImpl: async (url, init) => {
      delivered.push({ url, body: JSON.parse(init.body) });
      return new Response('ok', { status: 200 });
    },
  });

  store.saveNotificationChannel({
    type: 'bark',
    name: 'Test Bark',
    config: { baseUrl: 'https://api.day.app/testkey' },
  });

  const acc = store.saveAccount({ platform: 'taobao', label: '主淘宝', cookie: 'cookie2=a; unb=1' });
  await notifier.notifyAccountExpired(acc, 'SESSION_EXPIRED');
  await notifier.notifyAccountExpired(acc, 'SESSION_EXPIRED');
  assert.equal(delivered.length, 1);

  // Re-login increments credentialVersion -> new expiry cycle alerts again!
  const acc2 = store.saveAccount({ platform: 'taobao', label: '主淘宝', cookie: 'cookie2=b; unb=1' }, acc.id);
  await notifier.notifyAccountExpired(acc2, 'SESSION_EXPIRED');
  assert.equal(delivered.length, 2);

  const parcel = { id: 'p1', carrierName: '圆通', pickupCode: '9-1-203', stationDisplay: '菜鸟驿站', productTitle: '台灯' };
  await notifier.notifyParcelArrival(parcel);
  await notifier.notifyParcelArrival(parcel);
  assert.equal(delivered.length, 3);
  store.close();
});

test('scheduler tick skips premature sync when nextSyncAt is 0 or failure backoff is active', async () => {
  const key = randomBytes(32);
  let clock = 1_700_000_000_000;
  const store = new Store({ filename: ':memory:', key, now: () => clock });
  let fengchaoCalls = 0;
  const scheduler = createScheduler({
    store,
    config: { autoSyncEnabled: true },
    browserPool: null,
    now: () => clock,
    fetchImpl: async () => {
      fengchaoCalls++;
      return new Response(JSON.stringify({ code: 0, data: [] }), { status: 200 });
    },
  });

  const acc = store.saveAccount({
    platform: 'fengchao',
    label: '测试丰巢',
    cookie: JSON.stringify({ token: 'tok_test_1', mobile: '13800138000' }),
    enabled: true,
  });

  // Case 1: nextSyncAt === 0 with recent attempt (2m ago) should NOT busy-loop sync
  store.updateAccount(acc.id, {
    lastAttemptAt: clock - 2 * 60_000,
    lastKeepAliveAt: clock - 60_000,
    nextSyncAt: 0,
    consecutiveFailures: 0,
  });
  await scheduler.tick();
  assert.equal(fengchaoCalls, 0);

  // Case 2: failure backoff nextSyncAt in future (e.g. +14m) should NOT be overridden by shorter adaptive interval
  store.updateAccount(acc.id, {
    lastAttemptAt: clock - 35 * 60_000,
    lastKeepAliveAt: clock - 60_000,
    nextSyncAt: clock + 14 * 60_000,
    consecutiveFailures: 2,
  });
  await scheduler.tick();
  assert.equal(fengchaoCalls, 0);

  // Case 3: JD uses its own conservative interval even when another platform has a delivering parcel (15m)
  const jdAcc = store.saveAccount({
    platform: 'jd',
    label: '测试京东',
    cookie: 'thor=test_thor_ok; pin=testpin',
    enabled: true,
  });
  store.addManualParcel({ waybillNo: 'YT1122334455667', status: 'delivering', carrier: '圆通速递' });
  store.updateAccount(acc.id, { lastAttemptAt: clock, nextSyncAt: clock + 60 * 60_000, consecutiveFailures: 0 });
  store.updateAccount(jdAcc.id, {
    lastAttemptAt: clock - 40 * 60_000,
    lastSuccessAt: clock - 40 * 60_000,
    lastKeepAliveAt: clock - 40 * 60_000,
    nextSyncAt: clock + 140 * 60_000,
    consecutiveFailures: 0,
  });
  await scheduler.tick();
  assert.equal(fengchaoCalls, 0);
  assert.equal(store.account(jdAcc.id).lastAttemptAt, clock - 40 * 60_000);

  // Case 4: Disabled account (enabled: false) skips scheduled sync AND keepalive without losing credentials
  store.saveAccount({ enabled: false }, acc.id);
  store.updateAccount(acc.id, { lastAttemptAt: 0, nextSyncAt: clock - 60_000, lastKeepAliveAt: 0 });
  await scheduler.tick();
  assert.equal(fengchaoCalls, 0);
  assert.ok(store.cookie(acc.id).includes('tok_test_1'));
  store.close();
});
