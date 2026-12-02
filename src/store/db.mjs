import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { decryptCookie, encryptCookie, fail, text } from './crypto.mjs';
import { validateNotificationUrl } from '../app/notifier.mjs';
import { collectParcelIdentifiers, findMatchingParcel, mergeParcel } from '../core/merge-engine.mjs';
import { applyStationAliases, cleanStationName, extractStationFromTrace } from '../core/station.mjs';
import { cleanPickupCode, normalizeTraceEvents } from '../core/models.mjs';
import { inferCarrierFromWaybill, normalizeCarrier, normalizeWaybill } from '../core/carrier.mjs';
import { deriveParcelStatus } from '../core/status-engine.mjs';
import { migrateV1IfNeeded } from './migrate-v1.mjs';

const SUPPORTED_PLATFORMS = new Set(['cainiao', 'fengchao', 'mi', 'taobao', 'jd', 'pdd']);

function maskNotificationUrl(rawUrl) {
  if (!rawUrl) return '';
  try {
    const u = new URL(String(rawUrl));
    const tail = u.pathname && u.pathname !== '/' ? u.pathname.slice(-4) : '';
    const suffix = tail ? `/****${tail}` : '/****';
    return `${u.origin}${suffix}`;
  } catch {
    return '已加密';
  }
}

function safeParse(raw, fallback = null) {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function validateCredentialFormat(platform, cookie, fixture = false) {
  if (typeof cookie !== 'string' || !cookie.trim() || cookie.length > 32_768) {
    fail(400, 'INVALID_COOKIE', '登录凭证不能为空或过长');
  }
  if (/[\r\n]/.test(cookie)) fail(400, 'INVALID_COOKIE', '登录凭证不得包含换行');
  if (fixture) return;
  if (platform === 'pdd') {
    if (!/(?:^|;\s*)PDDAccessToken=/.test(cookie) || !/(?:^|;\s*)(?:pdd_user_id|pdduid)=/.test(cookie)) {
      fail(400, 'INVALID_COOKIE', '缺少拼多多登录字段（PDDAccessToken / pdd_user_id）');
    }
  } else if (platform === 'jd') {
    if (!/(?:^|;\s*)(?:thor|light_key|pt_key)=[^;\s]+/.test(cookie)) {
      fail(400, 'INVALID_COOKIE', '缺少京东登录字段（thor / pt_key）');
    }
  } else if (platform === 'taobao' || platform === 'cainiao') {
    if (!/(?:^|;\s*)(?:unb|cookie2|tracknick)=[^;\s]+/.test(cookie)) {
      fail(400, 'INVALID_COOKIE', '缺少淘宝/菜鸟登录字段（cookie2 / unb）');
    }
  } else if (platform === 'fengchao') {
    const parsed = safeParse(cookie);
    if (!parsed?.token || typeof parsed.token !== 'string') {
      fail(400, 'INVALID_COOKIE', '缺少丰巢授权令牌，请重新短信登录');
    }
  } else if (platform === 'mi') {
    const parsed = safeParse(cookie);
    if (!parsed?.token || !parsed?.cUserId) {
      fail(400, 'INVALID_COOKIE', '缺少小米 assistant 会话凭证，请重新登录');
    }
  }
}

export class Store {
  constructor({ filename = ':memory:', key, now = Date.now }) {
    this.filename = filename;
    this.key = key;
    this.now = now;
    if (filename !== ':memory:') {
      mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(filename);
    try {
      this.db.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA foreign_keys=ON;
        PRAGMA busy_timeout=5000;

        CREATE TABLE IF NOT EXISTS v2_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS accounts (
          id TEXT PRIMARY KEY,
          data TEXT NOT NULL,
          credential TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS parcels (
          id TEXT PRIMARY KEY,
          waybill_no TEXT NOT NULL DEFAULT '',
          carrier_key TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'pending',
          picked INTEGER NOT NULL DEFAULT 0,
          hidden INTEGER NOT NULL DEFAULT 0,
          deleted INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS parcels_waybill_idx ON parcels(waybill_no);
        CREATE INDEX IF NOT EXISTS parcels_status_idx ON parcels(status, deleted, picked);

        CREATE TABLE IF NOT EXISTS parcel_sources (
          parcel_id TEXT NOT NULL REFERENCES parcels(id) ON DELETE CASCADE,
          platform TEXT NOT NULL,
          account_id TEXT NOT NULL DEFAULT '',
          source_key TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (platform, account_id, source_key)
        );
        CREATE INDEX IF NOT EXISTS parcel_sources_parcel_idx ON parcel_sources(parcel_id);

        CREATE TABLE IF NOT EXISTS station_aliases (
          id TEXT PRIMARY KEY,
          pattern TEXT NOT NULL,
          display_name TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS notification_channels (
          id TEXT PRIMARY KEY,
          data TEXT NOT NULL,
          secret TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS notification_log (
          event_key TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          sent_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS notification_log_at_idx ON notification_log(sent_at);

        CREATE TABLE IF NOT EXISTS sync_logs (
          id TEXT PRIMARY KEY,
          at INTEGER NOT NULL,
          account_id TEXT NOT NULL DEFAULT '',
          platform TEXT NOT NULL DEFAULT '',
          label TEXT NOT NULL DEFAULT '',
          kind TEXT NOT NULL DEFAULT 'sync',
          state TEXT NOT NULL DEFAULT 'ok',
          error_code TEXT NOT NULL DEFAULT '',
          message TEXT NOT NULL DEFAULT '',
          order_count INTEGER NOT NULL DEFAULT 0,
          parcel_count INTEGER NOT NULL DEFAULT 0,
          duration_ms INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS sync_logs_at_idx ON sync_logs(at DESC);
      `);
      this.migrationReport = migrateV1IfNeeded(this);
      this.reconcileParcels();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  transaction(fn) {
    const savepoint = this.db.isTransaction
      ? `sp_${(this._spSeq = (this._spSeq || 0) + 1)}`
      : '';
    this.db.exec(savepoint ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec(savepoint ? `RELEASE ${savepoint}` : 'COMMIT');
      return result;
    } catch (err) {
      this.db.exec(savepoint ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
      throw err;
    }
  }

  /* ───────────────────────── Accounts ───────────────────────── */

  accounts() {
    return this.db
      .prepare('SELECT data FROM accounts ORDER BY id')
      .all()
      .map((r) => safeParse(r.data))
      .filter(Boolean);
  }

  account(id) {
    const row = this.db.prepare('SELECT data FROM accounts WHERE id=?').get(String(id));
    return row ? safeParse(row.data) : null;
  }

  saveAccount(input, id = randomUUID(), { fixture = false } = {}) {
    const old = this.account(id);
    const platform = input.platform ?? old?.platform;
    if (!SUPPORTED_PLATFORMS.has(platform) || (old && platform !== old.platform)) {
      fail(400, 'INVALID_PLATFORM', '平台不受支持或创建后不可更改');
    }
    const label = text(input.label ?? old?.label ?? platform, '账号名称', 80);
    const intervalMinutes = [15, 30, 60].includes(input.intervalMinutes)
      ? input.intervalMinutes
      : old?.intervalMinutes || 30;
    const enabled = input.enabled !== undefined ? Boolean(input.enabled) : old?.enabled ?? true;

    let credential = this.db.prepare('SELECT credential FROM accounts WHERE id=?').get(id)?.credential;
    const now = this.now();
    const credentialChanged = input.cookie !== undefined || !old;
    if (credentialChanged) {
      validateCredentialFormat(platform, input.cookie, fixture);
      credential = encryptCookie(input.cookie, this.key, id);
    }

    const nextStatus = credentialChanged
      ? 'configured'
      : !enabled && old?.status === 'syncing'
        ? 'configured'
        : old?.status || 'configured';
    const reEnabled = Boolean(old && !old.enabled && enabled);

    const data = {
      id,
      platform,
      label,
      enabled,
      intervalMinutes,
      status: nextStatus,
      lastSuccessAt: old?.lastSuccessAt || 0,
      lastAttemptAt: credentialChanged ? 0 : old?.lastAttemptAt || 0,
      nextSyncAt: credentialChanged || reEnabled ? now : old?.nextSyncAt || now,
      cookieUpdatedAt: credentialChanged ? now : old?.cookieUpdatedAt || now,
      lastKeepAliveAt: credentialChanged ? 0 : old?.lastKeepAliveAt || 0,
      consecutiveFailures: credentialChanged ? 0 : old?.consecutiveFailures || 0,
      baselineCompleted: old?.baselineCompleted ?? false,
      error: credentialChanged ? '' : old?.error || '',
      warnings: credentialChanged ? [] : Array.isArray(old?.warnings) ? old.warnings : [],
      credentialVersion: (old?.credentialVersion || 0) + (credentialChanged ? 1 : 0),
      lastOrderCount: old?.lastOrderCount || 0,
      lastParcelCount: old?.lastParcelCount || 0,
      fixture,
    };

    this.db
      .prepare('INSERT INTO accounts(id, data, credential) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data, credential=excluded.credential')
      .run(id, JSON.stringify(data), credential);

    return data;
  }

  updateAccount(id, fields) {
    const account = this.account(id);
    if (!account) fail(404, 'NOT_FOUND', '账号不存在');
    const updated = { ...account, ...fields };
    this.db.prepare('UPDATE accounts SET data=? WHERE id=?').run(JSON.stringify(updated), id);
    return updated;
  }

  cookie(id) {
    const row = this.db.prepare('SELECT credential FROM accounts WHERE id=?').get(String(id));
    if (!row) return null;
    return decryptCookie(row.credential, this.key, String(id));
  }

  /**
   * Rotate tokens in-place without resetting cookieUpdatedAt age anchor or credentialVersion.
   */
  refreshCookieInPlace(id, newCookie) {
    const account = this.account(id);
    if (!account) fail(404, 'NOT_FOUND', '账号不存在');
    if (typeof newCookie !== 'string' || !newCookie.trim()) return;
    const encrypted = encryptCookie(newCookie, this.key, id);
    this.db.prepare('UPDATE accounts SET credential=? WHERE id=?').run(encrypted, id);
  }

  deleteAccount(id) {
    const account = this.account(id);
    if (!account) fail(404, 'NOT_FOUND', '账号不存在');
    this.transaction(() => {
      this.db.prepare('DELETE FROM parcel_sources WHERE account_id=?').run(id);
      this.db.prepare('DELETE FROM accounts WHERE id=?').run(id);
      // Clean source references inside remaining parcels and remove orphan synced-only parcels
      for (const p of this.allParcels({ includeDeleted: true })) {
        const remaining = (p.sources || []).filter((s) => s.accountId !== id);
        if (remaining.length === (p.sources || []).length) continue;
        if (remaining.length === 0) {
          this.db.prepare('DELETE FROM parcels WHERE id=?').run(p.id);
        } else {
          this.saveParcelRow({ ...p, sources: remaining });
        }
      }
    });
    return { deleted: true, id };
  }

  /* ───────────────────────── Parcels & Merging ───────────────────────── */

  allParcels({ includeDeleted = false } = {}) {
    const rows = includeDeleted
      ? this.db.prepare('SELECT data FROM parcels ORDER BY updated_at DESC').all()
      : this.db.prepare('SELECT data FROM parcels WHERE deleted=0 ORDER BY updated_at DESC').all();
    return rows.map((r) => safeParse(r.data)).filter(Boolean);
  }

  listParcels({ includePicked = true, status = '', q = '' } = {}) {
    const aliases = this.stationAliases();
    let list = this.allParcels({ includeDeleted: false }).filter((p) => !p.hidden);
    if (!includePicked) list = list.filter((p) => p.status !== 'picked' && !p.picked);
    if (status) list = list.filter((p) => p.status === status);
    const query = String(q || '').trim().toLowerCase();
    if (query) {
      list = list.filter((p) =>
        [p.pickupCode, p.waybillNo, ...(Array.isArray(p.altWaybills) ? p.altWaybills : []), p.productTitle, p.station, p.carrierName, p.note]
          .filter(Boolean)
          .some((val) => String(val).toLowerCase().includes(query)),
      );
    }
    return list.map((p) => ({
      ...p,
      stationDisplay: applyStationAliases(p.station || '', aliases) || p.station || '',
    }));
  }

  /**
   * Re-normalize active/recent parcels (station extraction, courier-pickup status repair,
   * noise trace stripping) and merge overlapping cross-channel duplicates (e.g. JD waybill +
   * Mi numeric JD order ID) idempotently without losing sources or manual picked state.
   */
  reconcileParcels({ now = this.now() } = {}) {
    const all = this.allParcels({ includeDeleted: false });
    if (!all.length) return { merged: 0, updated: 0 };

    const rankPrimary = (p) => {
      let score = 0;
      if (p.picked) score += 100;
      if (inferCarrierFromWaybill(p.waybillNo)) score += 40;
      if (p.productTitle && !/·\s*多多驿站/.test(p.productTitle)) score += 15;
      if (p.pickupCode) score += 10;
      if (p.station) score += 5;
      return score;
    };

    const ordered = [...all].sort((a, b) => rankPrimary(b) - rankPrimary(a) || (a.createdAt || 0) - (b.createdAt || 0));
    let merged = 0;
    let updated = 0;

    this.transaction(() => {
      const kept = [];
      for (const raw of ordered) {
        const cleanedEvents = normalizeTraceEvents(raw.events || []);
        const inferredStation = cleanStationName(raw.station || '') || extractStationFromTrace(cleanedEvents);
        const ids = collectParcelIdentifiers(raw);
        const hasActiveStationCode = (raw.sources || []).some(
          (s) => ['cainiao', 'fengchao', 'pdd', 'mi'].includes(s.platform) && s.hasCode,
        );
        const rederived = deriveParcelStatus({
          events: cleanedEvents,
          pickupCode: raw.pickupCode,
          picked: Boolean(raw.picked),
          hasActiveStationCode,
          currentStatus: raw.status || 'pending',
        });

        const match = findMatchingParcel(
          kept,
          {
            waybillNo: raw.waybillNo,
            altWaybills: ids,
            carrier: raw.carrierKey || raw.carrierName,
            sources: raw.sources || [],
            sourceKey: raw.sources?.[0]?.sourceKey || '',
          },
          now,
        );

        if (match) {
          let current = match;
          const incomingSources = Array.isArray(raw.sources) && raw.sources.length ? raw.sources : [{ platform: 'manual', sourceKey: raw.waybillNo || raw.id }];
          for (let i = 0; i < incomingSources.length; i++) {
            const s = incomingSources[i];
            const res = mergeParcel(
              current,
              {
                platform: s.platform,
                accountId: s.accountId || '',
                accountLabel: s.accountLabel || '',
                sourceKey: s.sourceKey || raw.waybillNo || raw.id,
                waybillNo: raw.waybillNo,
                altWaybills: ids,
                carrier: raw.carrierKey || raw.carrierName,
                pickupCode: i === 0 ? raw.pickupCode : '',
                station: i === 0 ? inferredStation : s.station || '',
                productTitle: i === 0 ? raw.productTitle : s.productTitle || '',
                productImage: i === 0 ? raw.productImage : '',
                platformStatus: s.status || raw.status,
                arrivalAt: raw.arrivalAt || 0,
                events: i === 0 ? cleanedEvents : [],
                note: raw.note || '',
              },
              { now: Math.max(match.updatedAt || 0, raw.updatedAt || 0) || now },
            );
            current = res.parcel;
          }
          if (raw.picked && !current.picked) {
            current.picked = true;
            current.pickedAt = raw.pickedAt || now;
            current.status = 'picked';
          }
          current.createdAt = Math.min(match.createdAt || now, raw.createdAt || now);
          current.updatedAt = Math.max(match.updatedAt || 0, raw.updatedAt || 0) || now;
          const idx = kept.indexOf(match);
          kept[idx] = current;
          this.saveParcelRow(current);
          this.db.prepare('DELETE FROM parcels WHERE id=?').run(raw.id);
          merged++;
          continue;
        }

        const nextAlt = ids.filter((id) => id !== normalizeWaybill(raw.waybillNo) && !id.includes('*') && id.length >= 8);
        const changed =
          inferredStation !== (raw.station || '') ||
          rederived.status !== raw.status ||
          cleanedEvents.length !== (raw.events || []).length ||
          JSON.stringify(nextAlt) !== JSON.stringify(raw.altWaybills || []);

        if (changed) {
          const repaired = {
            ...raw,
            altWaybills: nextAlt,
            station: inferredStation,
            status: rederived.status,
            exception: rederived.exception,
            events: cleanedEvents,
          };
          kept.push(repaired);
          this.saveParcelRow(repaired);
          updated++;
        } else {
          kept.push(raw);
        }
      }
    });

    return { merged, updated };
  }

  parcel(id) {
    const row = this.db.prepare('SELECT data FROM parcels WHERE id=?').get(String(id));
    return row ? safeParse(row.data) : null;
  }

  saveParcelRow(parcel) {
    this.db
      .prepare(
        `INSERT INTO parcels(id, waybill_no, carrier_key, status, picked, hidden, deleted, updated_at, data)
         VALUES(?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET
           waybill_no=excluded.waybill_no,
           carrier_key=excluded.carrier_key,
           status=excluded.status,
           picked=excluded.picked,
           hidden=excluded.hidden,
           deleted=excluded.deleted,
           updated_at=excluded.updated_at,
           data=excluded.data`,
      )
      .run(
        parcel.id,
        parcel.waybillNo || '',
        parcel.carrierKey || '',
        parcel.status || 'pending',
        parcel.picked ? 1 : 0,
        parcel.hidden ? 1 : 0,
        parcel.deleted ? 1 : 0,
        parcel.updatedAt || this.now(),
        JSON.stringify(parcel),
      );

    for (const src of parcel.sources || []) {
      this.db
        .prepare(
          `INSERT INTO parcel_sources(parcel_id, platform, account_id, source_key, updated_at)
           VALUES(?,?,?,?,?)
           ON CONFLICT(platform, account_id, source_key) DO UPDATE SET
             parcel_id=excluded.parcel_id,
             updated_at=excluded.updated_at`,
        )
        .run(parcel.id, src.platform, src.accountId || '', src.sourceKey, src.updatedAt || this.now());
    }
  }

  mergeAndSaveIncoming(incoming, { now = this.now() } = {}) {
    const existingList = this.allParcels({ includeDeleted: false });
    const match = findMatchingParcel(existingList, incoming, now);
    const id = match?.id || incoming.id || randomUUID();
    const merged = mergeParcel(match, { ...incoming, id }, { now });
    this.saveParcelRow(merged.parcel);
    return merged;
  }

  upsertCollectedParcels(accountId, platform, incomingList = []) {
    const account = this.account(accountId);
    const now = this.now();
    const summary = {
      created: 0,
      updated: 0,
      newlyArrived: [],
      newlyCoded: [],
    };
    this.transaction(() => {
      for (const item of incomingList) {
        const res = this.mergeAndSaveIncoming(
          {
            ...item,
            platform,
            accountId,
            accountLabel: account?.label || platform,
          },
          { now },
        );
        if (res.isNew) summary.created++;
        else summary.updated++;
        if (res.newlyArrived) summary.newlyArrived.push(res.parcel);
        if (res.newlyCoded) summary.newlyCoded.push(res.parcel);
      }
    });
    return summary;
  }

  addManualParcel(input = {}) {
    const now = this.now();
    const waybillNo = normalizeWaybill(input.waybillNo || '');
    const pickupCode = cleanPickupCode(input.pickupCode || '');
    const station = cleanStationName(input.station || '');
    const productTitle = String(input.productTitle || '').trim().slice(0, 200);
    if (!waybillNo && !pickupCode && !station && !productTitle) {
      fail(400, 'INVALID_INPUT', '请至少填写取件码、运单号、驿站或商品名称中的一项');
    }
    const { carrierName } = normalizeCarrier(input.carrier || '', waybillNo);
    const events = normalizeTraceEvents(input.events || []);
    const incoming = {
      platform: input.platform === 'sms' ? 'sms' : 'manual',
      accountId: '',
      accountLabel: input.platform === 'sms' ? '短信导入' : '手动添加',
      sourceKey: waybillNo || `manual:${pickupCode}:${now}:${randomUUID().slice(0, 6)}`,
      waybillNo,
      carrier: carrierName,
      pickupCode,
      station,
      productTitle,
      productImage: input.productImage || '',
      recipientPhoneTail: String(input.phoneTail || '').slice(-4),
      note: String(input.note || '').trim().slice(0, 200),
      platformStatus: pickupCode ? 'arrived' : input.platformStatus || 'transit',
      events,
    };
    return this.transaction(() => this.mergeAndSaveIncoming(incoming, { now })).parcel;
  }

  updateParcel(id, patch = {}) {
    const existing = this.parcel(id);
    if (!existing || existing.deleted) fail(404, 'NOT_FOUND', '包裹不存在');
    const now = this.now();
    const next = { ...existing, updatedAt: now };
    if (patch.note !== undefined) next.note = String(patch.note || '').trim().slice(0, 200);
    if (patch.productTitle !== undefined) next.productTitle = String(patch.productTitle || '').trim().slice(0, 200);
    if (patch.pickupCode !== undefined) {
      next.pickupCode = cleanPickupCode(patch.pickupCode);
      if (next.pickupCode && !next.picked && ['pending', 'transit', 'delivering'].includes(next.status)) {
        next.status = 'arrived';
      }
    }
    if (patch.station !== undefined) next.station = cleanStationName(patch.station);
    if (patch.picked !== undefined) {
      next.picked = Boolean(patch.picked);
      if (next.picked) {
        next.pickedAt = now;
        next.status = 'picked';
      } else {
        next.pickedAt = 0;
        next.status = next.pickupCode ? 'arrived' : next.events?.length ? 'transit' : 'pending';
      }
    }
    this.saveParcelRow(next);
    return next;
  }

  deleteParcel(id) {
    const existing = this.parcel(id);
    if (!existing) fail(404, 'NOT_FOUND', '包裹不存在');
    const deleted = { ...existing, deleted: true, updatedAt: this.now() };
    this.saveParcelRow(deleted);
    return { deleted: true, id };
  }

  /* ───────────────────────── Station Aliases ───────────────────────── */

  stationAliases() {
    return this.db
      .prepare('SELECT id, pattern, display_name, created_at FROM station_aliases ORDER BY created_at DESC')
      .all()
      .map((r) => ({ id: r.id, pattern: r.pattern, displayName: r.display_name, createdAt: r.created_at }));
  }

  saveStationAlias({ id = randomUUID(), pattern, displayName }) {
    const pat = text(pattern, '匹配关键词', 80);
    const display = text(displayName, '别名', 80);
    this.db
      .prepare(
        'INSERT INTO station_aliases(id, pattern, display_name, created_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET pattern=excluded.pattern, display_name=excluded.display_name',
      )
      .run(id, pat, display, this.now());
    return { id, pattern: pat, displayName: display };
  }

  deleteStationAlias(id) {
    const info = this.db.prepare('DELETE FROM station_aliases WHERE id=?').run(String(id));
    if (!info.changes) fail(404, 'NOT_FOUND', '驿站别名不存在');
    return { deleted: true };
  }

  /* ───────────────────────── Notification Channels & Dedup ───────────────────────── */

  notificationChannels({ includeSecrets = false } = {}) {
    return this.db
      .prepare('SELECT id, data, secret FROM notification_channels ORDER BY id')
      .all()
      .map((r) => {
        const meta = safeParse(r.data, {});
        const out = { ...meta, id: r.id };
        if (includeSecrets) {
          out.config = safeParse(decryptCookie(r.secret, this.key, `notify:${r.id}`), {});
        } else {
          const cfg = safeParse(decryptCookie(r.secret, this.key, `notify:${r.id}`), {});
          out.summary = maskNotificationUrl(cfg.baseUrl || cfg.url || '');
          out.preset = cfg.preset || '';
          out.group = cfg.group || '';
        }
        return out;
      });
  }

  saveNotificationChannel(input, id = randomUUID()) {
    const type = ['bark', 'webhook'].includes(input.type) ? input.type : fail(400, 'INVALID_INPUT', '通知渠道类型仅支持 bark 或 webhook');
    const name = text(input.name || (type === 'bark' ? 'Bark 推送' : 'Webhook 推送'), '渠道名称', 80);
    const events = Array.isArray(input.events)
      ? input.events.filter((e) => ['parcel_arrived', 'pickup_code_new', 'account_expired'].includes(e))
      : ['parcel_arrived', 'pickup_code_new', 'account_expired'];
    const enabled = input.enabled !== false;
    const config = input.config && typeof input.config === 'object' ? input.config : {};
    if (type === 'bark') {
      validateNotificationUrl(config.baseUrl);
    } else {
      validateNotificationUrl(config.url);
    }

    const meta = { id, type, name, enabled, events, updatedAt: this.now() };
    const encrypted = encryptCookie(JSON.stringify(config), this.key, `notify:${id}`);
    this.db
      .prepare(
        'INSERT INTO notification_channels(id, data, secret) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data, secret=excluded.secret',
      )
      .run(id, JSON.stringify(meta), encrypted);
    return meta;
  }

  deleteNotificationChannel(id) {
    const info = this.db.prepare('DELETE FROM notification_channels WHERE id=?').run(String(id));
    if (!info.changes) fail(404, 'NOT_FOUND', '通知渠道不存在');
    return { deleted: true };
  }

  hasNotificationSent(eventKey) {
    return Boolean(this.db.prepare('SELECT 1 FROM notification_log WHERE event_key=? LIMIT 1').get(String(eventKey)));
  }

  recordNotificationSent(eventKey, channelId) {
    this.db
      .prepare('INSERT OR REPLACE INTO notification_log(event_key, channel_id, sent_at) VALUES(?,?,?)')
      .run(String(eventKey), String(channelId || ''), this.now());
    // Prune entries older than 60 days
    const cutoff = this.now() - 60 * 24 * 60 * 60 * 1000;
    this.db.prepare('DELETE FROM notification_log WHERE sent_at < ?').run(cutoff);
  }

  /* ───────────────────────── Sync Logs ───────────────────────── */

  recordSyncLog(entry = {}) {
    const id = randomUUID();
    const at = Number(entry.at) || this.now();
    this.db
      .prepare(
        `INSERT INTO sync_logs(id, at, account_id, platform, label, kind, state, error_code, message, order_count, parcel_count, duration_ms)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        at,
        String(entry.accountId || '').slice(0, 128),
        String(entry.platform || '').slice(0, 32),
        String(entry.label || '').slice(0, 80),
        String(entry.kind || 'sync').slice(0, 32),
        String(entry.state || 'ok').slice(0, 32),
        String(entry.errorCode || '').slice(0, 64),
        String(entry.message || '').slice(0, 240),
        Math.max(0, Math.floor(Number(entry.orderCount) || 0)),
        Math.max(0, Math.floor(Number(entry.parcelCount) || 0)),
        Math.max(0, Math.floor(Number(entry.durationMs) || 0)),
      );
    this.db.exec('DELETE FROM sync_logs WHERE id NOT IN (SELECT id FROM sync_logs ORDER BY at DESC, rowid DESC LIMIT 200)');
    return id;
  }

  syncLogs(limit = 200) {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 200)));
    return this.db
      .prepare('SELECT * FROM sync_logs ORDER BY at DESC, rowid DESC LIMIT ?')
      .all(safeLimit)
      .map((r) => ({
        id: r.id,
        at: r.at,
        accountId: r.account_id,
        platform: r.platform,
        label: r.label,
        kind: r.kind,
        state: r.state,
        errorCode: r.error_code,
        message: r.message,
        orderCount: r.order_count,
        parcelCount: r.parcel_count,
        durationMs: r.duration_ms,
      }));
  }

  clearSyncLogs() {
    this.db.exec('DELETE FROM sync_logs');
  }

  /* ───────────────────────── Backup Export / Import ───────────────────────── */

  exportBackup() {
    return {
      version: 2,
      exportedAt: this.now(),
      parcels: this.allParcels({ includeDeleted: false }),
      stationAliases: this.stationAliases(),
    };
  }

  importBackup(payload) {
    if (!payload || payload.version !== 2 || !Array.isArray(payload.parcels)) {
      fail(400, 'INVALID_BACKUP', '备份文件格式无效');
    }
    let importedParcels = 0;
    let importedAliases = 0;
    this.transaction(() => {
      for (const alias of Array.isArray(payload.stationAliases) ? payload.stationAliases : []) {
        if (!alias?.pattern || !alias?.displayName) continue;
        this.saveStationAlias({ id: alias.id || randomUUID(), pattern: alias.pattern, displayName: alias.displayName });
        importedAliases++;
      }
      for (const p of payload.parcels) {
        if (!p || typeof p !== 'object') continue;
        const { parcel: saved } = this.mergeAndSaveIncoming({
          ...p,
          platform: p.sources?.[0]?.platform || 'manual',
          accountId: p.sources?.[0]?.accountId || '',
          sourceKey: p.sources?.[0]?.sourceKey || p.waybillNo || p.id,
          carrier: p.carrierName || p.carrierKey || '',
        });
        if (p.picked && saved && !saved.picked) {
          this.saveParcelRow({ ...saved, picked: true, pickedAt: p.pickedAt || this.now(), status: 'picked' });
        }
        importedParcels++;
      }
    });
    return { importedParcels, importedAliases };
  }
}
