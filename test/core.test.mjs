import test from 'node:test';
import assert from 'node:assert/strict';

import { carrierDisplayName, carrierKey, inferCarrierFromWaybill, normalizeCarrier, normalizeWaybill } from '../src/core/carrier.mjs';
import { cleanPickupCode, isFilteredNonParcelOrder, normalizeImageUrl, normalizeTraceEvents, parseTimestampMs } from '../src/core/models.mjs';
import { deriveParcelStatus } from '../src/core/status-engine.mjs';
import { applyStationAliases, cleanStationName, extractStationFromTrace, isGenericStation } from '../src/core/station.mjs';
import { findMatchingParcel, maskedTrackingMatches, mergeParcel } from '../src/core/merge-engine.mjs';
import { parsePickupSms } from '../src/core/sms-parser.mjs';
import {
  accountSyncIntervalMinutes,
  adaptiveSyncIntervalMinutes,
  evaluateHealthOutcome,
  isOvernightCst,
  planKeepAlive,
} from '../src/core/keepalive-plan.mjs';

test('carrier normalization & inference', () => {
  assert.equal(normalizeWaybill(' yt 1234-5678 '), 'YT1234-5678');
  assert.equal(carrierKey('中通快递'), 'ZTO');
  assert.equal(carrierKey('圆通速递'), 'YTO');
  assert.equal(carrierKey('丰巢代收点'), '');
  assert.equal(inferCarrierFromWaybill('SF1234567890123'), 'SF');
  assert.equal(inferCarrierFromWaybill('JDV123456789012'), 'JD');
  assert.equal(inferCarrierFromWaybill('EA123456789CN'), 'EMS');
  const norm = normalizeCarrier('未知快递', 'YT1234567890123');
  assert.equal(norm.carrierKey, 'YTO');
  assert.equal(norm.carrierName, '圆通速递');
  assert.equal(carrierDisplayName('JTSD'), '极兔速递');
});

test('models cleaning & filtering', () => {
  assert.equal(normalizeImageUrl('//img.alicdn.com/a.jpg'), 'https://img.alicdn.com/a.jpg');
  assert.equal(normalizeImageUrl('javascript:alert(1)'), '');
  assert.equal(cleanPickupCode('needsms'), '');
  assert.equal(cleanPickupCode('-1'), '');
  assert.equal(cleanPickupCode('：12-3-4567。'), '12-3-4567');
  assert.equal(isFilteredNonParcelOrder({ productTitle: '京东秒送鲜花' }), true);
  assert.equal(isFilteredNonParcelOrder({ statusText: '交易关闭' }), true);
  assert.equal(isFilteredNonParcelOrder({ productTitle: '机械键盘', statusText: '卖家已发货' }), false);

  const ts = parseTimestampMs('2026-11-29 10:30:00');
  assert.ok(ts > 0);
  const events = normalizeTraceEvents([
    { time: '2026-11-29 10:00:00', description: '到达分拨中心', provider: 'taobao' },
    { time: '2026-11-29 10:00:00', description: '到达分拨中心', provider: 'cainiao' },
    { time: '2026-11-29 14:00:00', description: '已放入菜鸟驿站', provider: 'cainiao' },
  ]);
  assert.equal(events.length, 2);
  assert.equal(events[0].description, '已放入菜鸟驿站');
});

test('masked tracking & cross-platform merge preserves ecommerce title and aggregator code', () => {
  assert.equal(maskedTrackingMatches('YT12*******5678', 'YT1234567895678'), true);
  assert.equal(maskedTrackingMatches('YT12*******9999', 'YT1234567895678'), false);
  assert.equal(maskedTrackingMatches('Y***8', 'YT1234567895678'), false); // <6 visible chars

  const existing = [];
  const { parcel: tbParcel } = mergeParcel(null, {
    id: 'p1',
    platform: 'taobao',
    accountId: 'acc-tb',
    sourceKey: 'tb-order-100',
    waybillNo: 'YT12*******5678',
    carrier: '圆通',
    productTitle: '索尼降噪耳机',
    productImage: '//img.alicdn.com/ear.jpg',
    platformStatus: 'signed',
    events: [{ time: '2026-11-29 12:00:00', description: '已由阳光花园菜鸟驿站代收并签收' }],
  });
  existing.push(tbParcel);

  const incomingCainiao = {
    platform: 'cainiao',
    accountId: 'acc-cn',
    sourceKey: 'cn-pkg-200',
    waybillNo: 'YT1234567895678',
    carrier: '圆通速递',
    pickupCode: '3-2-1045',
    station: '阳光花园东门菜鸟驿站',
    platformStatus: 'arrived',
    events: [{ time: '2026-11-29 12:05:00', description: '已入库待取件，取件码3-2-1045' }],
  };
  const hit = findMatchingParcel(existing, incomingCainiao);
  assert.ok(hit);
  assert.equal(hit.id, 'p1');

  const { parcel: merged, newlyArrived, newlyCoded } = mergeParcel(hit, incomingCainiao);
  assert.equal(merged.waybillNo, 'YT1234567895678');
  assert.equal(merged.productTitle, '索尼降噪耳机');
  assert.equal(merged.productImage, 'https://img.alicdn.com/ear.jpg');
  assert.equal(merged.pickupCode, '3-2-1045');
  assert.equal(merged.station, '阳光花园东门菜鸟驿站');
  assert.equal(merged.status, 'arrived'); // Station active code overrides Taobao proxy signed!
  assert.equal(newlyArrived, true);
  assert.equal(newlyCoded, true);

  // Manual picked must never be reverted by subsequent syncs
  const pickedParcel = { ...merged, picked: true, pickedAt: 1700000000000, status: 'picked' };
  const afterSync = mergeParcel(pickedParcel, incomingCainiao);
  assert.equal(afterSync.parcel.picked, true);
  assert.equal(afterSync.parcel.status, 'picked');
  assert.equal(afterSync.newlyArrived, false);
});

test('deriveParcelStatus & station alias helpers', () => {
  assert.equal(cleanStationName('您的包裹已到达万科城兔喜生活请及时取件'), '万科城兔喜生活');
  assert.equal(isGenericStation('菜鸟驿站'), true);
  assert.equal(isGenericStation('万科城菜鸟驿站'), false);
  assert.equal(
    applyStationAliases('万科城1期东门兔喜生活', [{ pattern: '兔喜', displayName: '东门兔喜超市' }]),
    '东门兔喜超市',
  );
  assert.equal(
    deriveParcelStatus({ platformStatus: 'transit', events: [{ description: '快递员正在派送中' }] }).status,
    'delivering',
  );
});

test('sms parser extracts pickup code/station/waybill while rejecting bare phone numbers', () => {
  const sms1 = parsePickupSms('【菜鸟驿站】您的圆通包裹YT9988776655443已到阳光花园北门菜鸟驿站，取件码：15-2-3089，请凭码领取。');
  assert.equal(sms1.pickupCode, '15-2-3089');
  assert.equal(sms1.waybillNo, 'YT9988776655443');
  assert.equal(sms1.carrier, '圆通速递');
  assert.match(sms1.station, /阳光花园北门菜鸟驿站/);

  const sms2 = parsePickupSms('【丰巢】凭12345678到1号楼丰巢快递柜取中通快递（尾号6677）');
  assert.equal(sms2.pickupCode, '12345678');
  assert.equal(sms2.carrier, '中通快递');
  assert.equal(sms2.phoneTail, '6677');
  assert.match(sms2.station, /丰巢/);

  // Bare 11-digit mobile phone must NOT be mistaken as parcel
  const phoneOnly = parsePickupSms('13812345678');
  assert.equal(phoneOnly.isEmpty, true);
  assert.equal(phoneOnly.waybillNo, '');
});

test('keepalive plan & health outcome', () => {
  const now = 1_700_000_000_000;
  const DAY = 24 * 60 * 60 * 1000;
  assert.equal(planKeepAlive({ platform: 'pdd', now }).shouldRun, false);
  assert.equal(
    planKeepAlive({ platform: 'taobao', cookieUpdatedAt: now - 12 * DAY, lastSyncAt: now - 5 * 3600e3, now }).shouldRun,
    true,
  );
  assert.deepEqual(evaluateHealthOutcome({ outcome: 'auth_expired', consecutiveFailures: 0 }), {
    status: 'expired',
    consecutiveFailures: 1,
    shouldAlertExpiry: true,
  });
  assert.equal(evaluateHealthOutcome({ outcome: 'rate_limited', consecutiveFailures: 2 }).shouldAlertExpiry, false);
  assert.equal(evaluateHealthOutcome({ outcome: 'network_error', consecutiveFailures: 1 }).status, 'warning');
  assert.equal(evaluateHealthOutcome({ outcome: 'network_error', consecutiveFailures: 2 }).status, 'expired');
  assert.equal(adaptiveSyncIntervalMinutes([{ status: 'delivering' }]), 15);
  assert.equal(adaptiveSyncIntervalMinutes([{ status: 'arrived' }]), 30);
  assert.equal(adaptiveSyncIntervalMinutes([]), 60);

  const daytime = Date.parse('2026-12-02T04:00:00Z'); // 12:00 CST
  const overnight = Date.parse('2026-12-01T19:00:00Z'); // 03:00 CST
  assert.equal(isOvernightCst(daytime), false);
  assert.equal(isOvernightCst(overnight), true);

  const mixedParcels = [
    { status: 'delivering', sources: [{ platform: 'cainiao' }] },
    { status: 'arrived', sources: [{ platform: 'jd' }] },
  ];
  assert.equal(accountSyncIntervalMinutes({ platform: 'cainiao', parcels: mixedParcels, now: daytime }), 15);
  assert.equal(accountSyncIntervalMinutes({ platform: 'jd', parcels: mixedParcels, now: daytime }), 90);
  assert.equal(accountSyncIntervalMinutes({ platform: 'jd', parcels: mixedParcels, now: overnight }), 180);
  assert.equal(
    accountSyncIntervalMinutes({
      platform: 'jd',
      parcels: [{ status: 'delivering', sources: [{ platform: 'jd' }] }],
      now: daytime,
    }),
    60,
  );
  assert.equal(
    accountSyncIntervalMinutes({
      platform: 'jd',
      parcels: [{ status: 'delivering', sources: [{ platform: 'cainiao' }] }],
      now: overnight,
    }),
    360,
  );
});

test('cross-ID JD + Mi merge, courier-pickup vs arrived status, station extraction, and noise filtering', () => {
  // 1. Noise trace placeholder is stripped
  const filteredEvents = normalizeTraceEvents([
    { time: '2026-12-02 09:00:00', description: '快递状态已更新，点击查看>>', provider: 'mi' },
    { time: '2026-12-02 08:30:00', description: '已签收（【二中邮政快递】签收），收件人已取走', provider: 'cainiao' },
  ]);
  assert.equal(filteredEvents.length, 1);
  assert.match(filteredEvents[0].description, /收件人已取走/);

  // 2. Courier origin pickup must classify as 'transit', NOT 'signed', and repair legacy false 'signed'
  assert.equal(
    deriveParcelStatus({
      platformStatus: 'transit',
      currentStatus: 'signed',
      events: [{ description: '【MK浙北项目九部网点】的庄紫萌（18362448816）已取件,物流问题请联系' }],
    }).status,
    'transit',
  );

  // 3. No-code arrival at service station detects 'arrived' and extracts station (without capturing transfer hub)
  const jdArrivalEvents = [{ description: '您的订单在京东【利辛县巩店镇服务站】投递完成，请上门提货' }];
  assert.equal(deriveParcelStatus({ platformStatus: 'transit', events: jdArrivalEvents }).status, 'arrived');
  assert.equal(extractStationFromTrace(jdArrivalEvents), '利辛县巩店镇服务站');
  assert.equal(extractStationFromTrace([{ description: '已到达【宿州黄口站】' }]), '');

  // 4a. JD merges first, Mi arrives second with numeric JD orderId as waybillNo
  const poolA = [];
  const { parcel: jdFirst } = mergeParcel(null, {
    id: 'p-jd-1',
    platform: 'jd',
    accountId: 'acc-jd',
    sourceKey: 'jd_3699460000747704_JD0272091859933',
    waybillNo: 'JD0272091859933',
    altWaybills: ['3699460000747704'],
    carrier: '京东物流',
    productTitle: '绿联光纤音频线',
    platformStatus: 'transit',
    events: [{ time: '2026-12-02 08:00:00', description: '运输中：到达【宿州黄口站】' }],
  });
  poolA.push(jdFirst);
  const incomingMi = {
    platform: 'mi',
    accountId: 'acc-mi',
    sourceKey: 'mi_3699460000747704',
    waybillNo: '3699460000747704',
    carrier: '京东物流',
    platformStatus: 'delivering',
    events: [{ time: '2026-12-02 09:00:00', description: '您的快件正在派送中，请您准备签收' }],
  };
  const matchA = findMatchingParcel(poolA, incomingMi);
  assert.equal(matchA?.id, 'p-jd-1');
  const mergedA = mergeParcel(matchA, incomingMi).parcel;
  assert.equal(mergedA.waybillNo, 'JD0272091859933');
  assert.deepEqual(mergedA.altWaybills, ['3699460000747704']);
  assert.equal(mergedA.productTitle, '绿联光纤音频线');
  assert.equal(mergedA.status, 'delivering');
  assert.equal(mergedA.sources.length, 2);

  // 4b. Reverse order: Mi merges first with orderId, JD arrives second and upgrades primary waybillNo
  const poolB = [];
  const { parcel: miFirst } = mergeParcel(null, { ...incomingMi, id: 'p-mi-1' });
  poolB.push(miFirst);
  const incomingJd = {
    platform: 'jd',
    accountId: 'acc-jd',
    sourceKey: 'jd_3699460000747704_JD0272091859933',
    waybillNo: 'JD0272091859933',
    altWaybills: ['3699460000747704'],
    carrier: '京东物流',
    productTitle: '绿联光纤音频线',
    platformStatus: 'transit',
    events: [],
  };
  const matchB = findMatchingParcel(poolB, incomingJd);
  assert.equal(matchB?.id, 'p-mi-1');
  const mergedB = mergeParcel(matchB, incomingJd).parcel;
  assert.equal(mergedB.waybillNo, 'JD0272091859933');
  assert.deepEqual(mergedB.altWaybills, ['3699460000747704']);
  assert.equal(mergedB.productTitle, '绿联光纤音频线');
});
