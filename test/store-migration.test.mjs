import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, existsSync, writeFileSync, readdirSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, scryptSync } from 'node:crypto';

import { encryptCookie, decryptCookie } from '../src/store/crypto.mjs';
import { AdminConfiguration, SESSION_COOKIE_NAME } from '../src/store/config.mjs';
import { Store } from '../src/store/db.mjs';

test('v1 service-config.json compatibility, password login, and 30d cookie', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kdyzm-v2-cfg-'));
  try {
    const dbFile = join(dir, 'pickcode.db');
    const encKey = randomBytes(32).toString('hex');
    const salt = randomBytes(32);
    const pwd = 'TestPassword12345';
    const hash = scryptSync(pwd, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString('hex');
    const v1Config = {
      version: 1,
      encryptionKey: encKey,
      setupCode: null,
      username: 'owner',
      password: { salt: salt.toString('hex'), hash },
      baseUrl: '',
      lanBaseUrl: '',
      serviceId: randomBytes(16).toString('hex'),
    };
    writeFileSync(join(dir, 'service-config.json'), JSON.stringify(v1Config), { mode: 0o600 });

    const cfg = new AdminConfiguration({ filename: dbFile, log: () => {} });
    assert.equal(cfg.initialized, true);
    assert.equal(cfg.username, 'owner');
    const session = await cfg.login(pwd, 'owner');
    assert.ok(session.token.startsWith('pca_'));
    const cookie = cfg.issueCookieSession();
    assert.equal(cfg.verifyCookieHeader(`${SESSION_COOKIE_NAME}=${cookie.value}`), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lossless v1 -> v2 SQLite migration creates backup and preserves credentials, picked state, and aliases', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kdyzm-v2-mig-'));
  try {
    const dbFile = join(dir, 'pickcode.db');
    const encKeyHex = randomBytes(32).toString('hex');
    const encKey = Buffer.from(encKeyHex, 'hex');
    const v1Config = {
      version: 1,
      encryptionKey: encKeyHex,
      setupCode: null,
      username: 'admin',
      password: { salt: randomBytes(32).toString('hex'), hash: randomBytes(64).toString('hex') },
      baseUrl: '',
      lanBaseUrl: '',
      serviceId: randomBytes(16).toString('hex'),
    };
    writeFileSync(join(dir, 'service-config.json'), JSON.stringify(v1Config), { mode: 0o600 });

    // Seed synthetic v1 SQLite database
    const legacy = new DatabaseSync(dbFile);
    legacy.exec(`
      CREATE TABLE accounts (id TEXT PRIMARY KEY, data TEXT NOT NULL, credential TEXT NOT NULL);
      CREATE TABLE orders (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE shipments (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE shipment_aliases (old_shipment_id TEXT PRIMARY KEY, target_shipment_id TEXT NOT NULL, account_id TEXT NOT NULL, platform TEXT NOT NULL);
    `);

    const tbCookie = 'cookie2=legacy_tok_123; unb=10001; _m_h5_tk=abc_1';
    const tbCipher = encryptCookie(tbCookie, encKey, 'acc-tb-1');
    legacy.prepare('INSERT INTO accounts VALUES(?,?,?)').run(
      'acc-tb-1',
      JSON.stringify({ id: 'acc-tb-1', platform: 'taobao', label: '主淘宝', enabled: true, status: 'ok', lastSuccessAt: 1700000000000 }),
      tbCipher,
    );

    legacy.prepare('INSERT INTO orders VALUES(?,?,?)').run(
      'ord-1',
      'acc-tb-1',
      JSON.stringify({ id: 'ord-1', platformOrderId: '998877', title: '蓝牙鼠标', imageUrl: '//img.alicdn.com/mouse.jpg' }),
    );
    legacy.prepare('INSERT INTO shipments VALUES(?,?,?)').run(
      'ship-1',
      'acc-tb-1',
      JSON.stringify({
        id: 'ship-1',
        orderId: 'ord-1',
        accountId: 'acc-tb-1',
        waybillNo: 'YT1234567890123',
        carrier: '圆通',
        status: 'arrived',
        pickupCode: '8-1-2020',
        station: '南门菜鸟驿站',
        picked: false,
        logisticsEvents: [{ time: 1700000000000, description: '已到驿站', provider: 'taobao' }],
      }),
    );
    // Duplicate aliased old shipment should be skipped
    legacy.prepare('INSERT INTO shipments VALUES(?,?,?)').run(
      'ship-dup-old',
      'acc-tb-1',
      JSON.stringify({ id: 'ship-dup-old', orderId: 'ord-1', accountId: 'acc-tb-1', waybillNo: 'YT1234567890123', status: 'transit' }),
    );
    legacy.prepare('INSERT INTO shipment_aliases VALUES(?,?,?,?)').run('ship-dup-old', 'ship-1', 'acc-tb-1', 'taobao');

    // Legacy manually picked parcel
    legacy.prepare('INSERT INTO orders VALUES(?,?,?)').run(
      'ord-2',
      'acc-tb-1',
      JSON.stringify({ id: 'ord-2', platformOrderId: '554433', title: 'USB-C 线' }),
    );
    legacy.prepare('INSERT INTO shipments VALUES(?,?,?)').run(
      'ship-2',
      'acc-tb-1',
      JSON.stringify({
        id: 'ship-2',
        orderId: 'ord-2',
        accountId: 'acc-tb-1',
        waybillNo: 'SF9988776655443',
        carrier: '顺丰',
        status: 'arrived',
        pickupCode: '991122',
        picked: true,
        pickupManualAt: 1700005000000,
      }),
    );
    legacy.close();

    // Open with v2 Store -> triggers backup + migration
    const store = new Store({ filename: dbFile, key: encKey });
    assert.equal(store.migrationReport.migrated, true);
    assert.equal(store.migrationReport.accounts, 1);
    assert.equal(store.migrationReport.parcels, 2);
    assert.ok(existsSync(store.migrationReport.backupPath));
    assert.equal(readdirSync(join(dir, 'backups')).length, 1);
    assert.equal(statSync(store.migrationReport.backupPath).mode & 0o777, 0o600);

    // Credentials decrypt identically
    assert.equal(decryptCookie(encryptCookie('x', encKey, 'a'), encKey, 'a'), 'x');
    assert.equal(store.cookie('acc-tb-1'), tbCookie);

    const parcels = store.listParcels();
    assert.equal(parcels.length, 2);
    const p1 = parcels.find((p) => p.waybillNo === 'YT1234567890123');
    assert.equal(p1.productTitle, '蓝牙鼠标');
    assert.equal(p1.productImage, 'https://img.alicdn.com/mouse.jpg');
    assert.equal(p1.pickupCode, '8-1-2020');
    const p2 = parcels.find((p) => p.waybillNo === 'SF9988776655443');
    assert.equal(p2.picked, true);
    assert.equal(p2.status, 'picked');

    // Notification channel secrets encrypted
    const ch = store.saveNotificationChannel({
      type: 'bark',
      name: '我的 iPhone',
      config: { baseUrl: 'https://api.day.app/secretKey123', group: '快递' },
    });
    const publicList = store.notificationChannels({ includeSecrets: false });
    assert.equal(publicList.length, 1);
    assert.equal(publicList[0].id, ch.id);
    const withSecrets = store.notificationChannels({ includeSecrets: true });
    assert.equal(withSecrets[0].config.baseUrl, 'https://api.day.app/secretKey123');

    // Backup export + import into clean store
    const exported = store.exportBackup();
    store.close();

    const store2 = new Store({ filename: ':memory:', key: encKey });
    const imp = store2.importBackup(exported);
    assert.equal(imp.importedParcels, 2);
    assert.equal(store2.listParcels().length, 2);
    store2.close();

    // Cross-ID picked preservation during backup import into a fresh store with an unpicked parcel
    const store3 = new Store({ filename: ':memory:', key: encKey });
    const existingOtherId = store3.addManualParcel({ waybillNo: 'SF9988776655443', carrier: '顺丰', pickupCode: '991122' });
    assert.equal(existingOtherId.picked, false);
    store3.importBackup(exported);
    const mergedAfterImport = store3.parcel(existingOtherId.id);
    assert.equal(mergedAfterImport.picked, true);
    assert.equal(mergedAfterImport.status, 'picked');
    store3.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Store.reconcileParcels deduplicates split JD + Mi records, extracts missing stations, and repairs false signed', () => {
  const store = new Store({ filename: ':memory:', key: randomBytes(32) });
  try {
    const jdAcc = store.saveAccount({ platform: 'jd', label: '京东', cookie: 'thor=ok_thor', enabled: true });
    const miAcc = store.saveAccount({
      platform: 'mi',
      label: '小米',
      cookie: JSON.stringify({ token: 'mi_t', cUserId: '100' }),
      enabled: true,
    });

    // Seed pre-upgrade split JD + Mi duplicate records plus a false-signed courier-pickup parcel
    store.upsertCollectedParcels(jdAcc.id, 'jd', [
      {
        sourceKey: 'jd_3697460000108821_JD0271837603707',
        waybillNo: 'JD0271837603707',
        carrier: '京东物流',
        productTitle: '钢化膜',
        platformStatus: 'transit',
        events: [{ time: '2026-12-01 18:00:00', description: '待取件：您的订单在京东【利辛县巩店镇服务站】投递完成，请上门提货' }],
      },
    ]);
    // Insert separate Mi parcel bypassing merge (simulating DB state from before cross-ID matching existed)
    store.saveParcelRow({
      id: 'mi-legacy-dup',
      waybillNo: '3697460000108821',
      carrierKey: 'JD',
      carrierName: '京东物流',
      status: 'arrived',
      pickupCode: '',
      station: '',
      productTitle: '',
      picked: false,
      deleted: false,
      createdAt: 1700000001000,
      updatedAt: 1700000002000,
      events: [{ time: 1700000002000, description: '您的订单在京东【利辛县巩店镇服务站】投递完成，请上门提货', provider: 'mi' }],
      sources: [{ platform: 'mi', accountId: miAcc.id, sourceKey: 'mi_3697460000108821', status: 'arrived' }],
    });
    // Legacy courier origin pickup misclassified as 'signed'
    store.saveParcelRow({
      id: 'jt-false-signed',
      waybillNo: 'JT5552785586345',
      carrierKey: 'JTSD',
      carrierName: '极兔速递',
      status: 'signed',
      pickupCode: '',
      station: '',
      productTitle: '饮料',
      picked: false,
      deleted: false,
      createdAt: 1700000001000,
      updatedAt: 1700000003000,
      events: [{ time: 1700000003000, description: '【MK浙北项目九部网点】的庄紫萌（18362448816）已取件', provider: 'pdd' }],
      sources: [{ platform: 'pdd', accountId: 'pdd-1', sourceKey: 'pdd_jt', status: 'transit' }],
    });

    const report = store.reconcileParcels();
    assert.equal(report.merged, 1);
    const list = store.listParcels();
    assert.equal(list.length, 2);
    const jdMerged = list.find((p) => p.waybillNo === 'JD0271837603707');
    assert.ok(jdMerged);
    assert.equal(jdMerged.station, '利辛县巩店镇服务站');
    assert.equal(jdMerged.status, 'arrived');
    assert.equal(jdMerged.sources.length, 2);
    assert.deepEqual(jdMerged.altWaybills, ['3697460000108821']);
    // Search matches alias order ID
    assert.equal(store.listParcels({ q: '3697460000108821' }).length, 1);

    const jtFixed = list.find((p) => p.waybillNo === 'JT5552785586345');
    assert.equal(jtFixed.status, 'transit');

    // Idempotent on second run
    const secondRun = store.reconcileParcels();
    assert.deepEqual(secondRun, { merged: 0, updated: 0 });
  } finally {
    store.close();
  }
});
