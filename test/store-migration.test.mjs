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
