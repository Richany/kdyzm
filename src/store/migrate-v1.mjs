import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

function safeJsonParse(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function mapLegacyStatus(rawStatus, pickupCode, picked) {
  if (picked) return 'picked';
  if (pickupCode) return 'arrived';
  switch (rawStatus) {
    case 'arrived':
      return 'arrived';
    case 'delivering':
      return 'delivering';
    case 'signed':
      return 'signed';
    case 'transit':
      return 'transit';
    default:
      return 'pending';
  }
}

/**
 * Backup legacy SQLite file before running v1 -> v2 schema migration, then migrate all
 * accounts (preserving ciphertext credentials), non-aliased shipments, and manual picked state.
 */
export function migrateV1IfNeeded(store) {
  const db = store.db;
  const row = db.prepare("SELECT value FROM v2_meta WHERE key='schema_version'").get();
  if (row?.value === '2') return { migrated: false, accounts: 0, parcels: 0, backupPath: '' };

  const existingTables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name),
  );
  const hasLegacyShipments = existingTables.has('shipments') && existingTables.has('orders');
  const hasLegacyAccounts = existingTables.has('accounts');

  let backupPath = '';
  if ((hasLegacyShipments || hasLegacyAccounts) && store.filename !== ':memory:' && existsSync(store.filename)) {
    const backupDir = join(dirname(store.filename), 'backups');
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const stamp = new Date(store.now()).toISOString().replace(/[:.]/g, '-');
    backupPath = join(backupDir, `pickcode-pre-v2-${stamp}.db`);
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // Ignore checkpoint warnings in tests
    }
    copyFileSync(store.filename, backupPath);
    try {
      chmodSync(backupPath, 0o600);
    } catch {
      // Ignore on virtual fs
    }
  }

  let migratedAccounts = 0;
  let migratedParcels = 0;

  store.transaction(() => {
    if (hasLegacyAccounts) {
      const accountRows = db.prepare('SELECT id, data FROM accounts').all();
      for (const accRow of accountRows) {
        const data = safeJsonParse(accRow.data);
        if (!data || typeof data !== 'object') continue;
        const normalized = {
          id: accRow.id,
          platform: data.platform || 'taobao',
          label: data.label || data.platform || '账号',
          enabled: data.enabled !== false,
          intervalMinutes: [15, 30, 60].includes(data.intervalMinutes) ? data.intervalMinutes : 30,
          status: data.status || 'configured',
          lastSuccessAt: Number(data.lastSuccessAt) || 0,
          lastAttemptAt: Number(data.lastAttemptAt) || 0,
          nextSyncAt: Number(data.nextSyncAt) || 0,
          cookieUpdatedAt: Number(data.cookieUpdatedAt || data.lastSuccessAt) || store.now(),
          lastKeepAliveAt: Number(data.lastKeepAliveAt) || 0,
          consecutiveFailures: Number(data.consecutiveFailures) || 0,
          baselineCompleted: Boolean(data.lastSuccessAt),
          error: typeof data.error === 'string' ? data.error : '',
          warnings: Array.isArray(data.warnings) ? data.warnings : [],
          credentialVersion: Number(data.credentialVersion) || 1,
          lastOrderCount: 0,
          lastParcelCount: 0,
        };
        db.prepare('UPDATE accounts SET data=? WHERE id=?').run(JSON.stringify(normalized), accRow.id);
        migratedAccounts++;
      }
    }

    if (hasLegacyShipments) {
      const aliasedOldIds = new Set();
      if (existingTables.has('shipment_aliases')) {
        for (const aliasRow of db.prepare('SELECT old_shipment_id FROM shipment_aliases').all()) {
          aliasedOldIds.add(aliasRow.old_shipment_id);
        }
      }

      const ordersById = new Map();
      for (const orderRow of db.prepare('SELECT id, data FROM orders').all()) {
        const parsed = safeJsonParse(orderRow.data);
        if (parsed) ordersById.set(orderRow.id, parsed);
      }

      const accountsById = new Map(store.accounts().map((a) => [a.id, a]));
      const shipmentRows = db.prepare('SELECT id, account_id, data FROM shipments').all();

      for (const sRow of shipmentRows) {
        if (aliasedOldIds.has(sRow.id)) continue;
        const s = safeJsonParse(sRow.data);
        if (!s || s.deleted) continue;
        const account = accountsById.get(s.accountId || sRow.account_id);
        const order = ordersById.get(s.orderId) || {};
        const platform = account?.platform || order.platform || 'taobao';

        const isPicked = Boolean(s.picked || s.pickupCompletion?.autoPicked || s.pickupManualAt);
        const pickedAt = isPicked
          ? Number(s.pickupConfirmedAt || s.pickupManualAt || s.manualAt || s.updatedAt) || store.now()
          : 0;

        const incoming = {
          id: s.id,
          platform,
          accountId: s.accountId || sRow.account_id || '',
          accountLabel: account?.label || '',
          sourceKey: s.orderId ? `${order.platformOrderId || s.orderId}:${s.waybillNo || s.id}` : s.id,
          waybillNo: s.waybillNo || '',
          carrier: s.carrier || '',
          pickupCode: s.pickupCode || '',
          station: s.station || '',
          productTitle: order.title || '',
          productImage: order.imageUrl || '',
          platformStatus: mapLegacyStatus(s.status, s.pickupCode, isPicked),
          arrivalAt: Number(s.arrivalAt) || 0,
          events: Array.isArray(s.logisticsEvents) ? s.logisticsEvents : [],
        };

        const { parcel } = store.mergeAndSaveIncoming(incoming, { preserveExistingPicked: true });
        if (isPicked || s.hidden) {
          const updated = {
            ...parcel,
            picked: isPicked,
            pickedAt,
            status: isPicked ? 'picked' : parcel.status,
            hidden: Boolean(s.hidden),
          };
          store.saveParcelRow(updated);
        }
        migratedParcels++;
      }
    }

    db.prepare("INSERT OR REPLACE INTO v2_meta(key, value) VALUES('schema_version', '2')").run();
  });

  return { migrated: hasLegacyShipments || hasLegacyAccounts, accounts: migratedAccounts, parcels: migratedParcels, backupPath };
}
