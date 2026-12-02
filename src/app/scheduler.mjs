import {
  accountSyncIntervalMinutes,
  evaluateHealthOutcome,
  planKeepAlive,
} from '../core/keepalive-plan.mjs';
import { PLATFORMS } from '../providers/registry.mjs';
import { collectCainiao, fetchCainiaoIdentityCode, keepAliveCainiao } from '../providers/cainiao.mjs';
import { collectFengchao, keepAliveFengchao } from '../providers/fengchao.mjs';
import { collectMi, keepAliveMi } from '../providers/mi.mjs';
import { collectTaobao, keepAliveTaobao } from '../providers/taobao.mjs';
import { collectJd, fetchJdIdentityCode, keepAliveJd } from '../providers/jd.mjs';
import { createPddCollector, fetchPddIdentityCode } from '../providers/pdd.mjs';

/**
 * Coordinates adaptive parcel collection, tiered keepalive heartbeats, expiry alerts,
 * and identity-code queries across all 6 supported platforms.
 */
export function createScheduler({
  store,
  config,
  browserPool,
  notifier,
  broadcast = () => {},
  fetchImpl = fetch,
  now = Date.now,
}) {
  const collectPdd = createPddCollector({ browserPool });
  const inFlightAccounts = new Set();
  const identityCache = new Map();
  let timer = null;
  let stopped = false;

  async function runCollector(account, cookie) {
    const onCookieRefresh = (nextCookie) => {
      if (nextCookie && nextCookie !== cookie) {
        store.refreshCookieInPlace(account.id, nextCookie);
      }
    };
    switch (account.platform) {
      case 'cainiao':
        return collectCainiao(cookie, { fetchImpl, now, onCookieRefresh });
      case 'fengchao':
        return collectFengchao(cookie, { fetchImpl, now });
      case 'mi':
        return collectMi(cookie, { fetchImpl, now, onCookieRefresh });
      case 'taobao':
        return collectTaobao(cookie, { fetchImpl, now, onCookieRefresh });
      case 'jd':
        return collectJd(cookie, { fetchImpl, now, onCookieRefresh, accountId: account.id, browserPool });
      case 'pdd':
        return collectPdd(account.id, cookie, { fetchImpl, now, onCookieRefresh });
      default:
        throw new Error(`Unsupported platform: ${account.platform}`);
    }
  }

  async function runKeepAlive(account, cookie) {
    switch (account.platform) {
      case 'cainiao':
        return keepAliveCainiao(cookie, { fetchImpl, now });
      case 'taobao':
        return keepAliveTaobao(cookie, { fetchImpl, now });
      case 'fengchao':
        return keepAliveFengchao(cookie, { fetchImpl, now });
      case 'mi':
        return keepAliveMi(cookie, { fetchImpl, now });
      case 'jd':
        return keepAliveJd(cookie, { fetchImpl, now, accountId: account.id, browserPool });
      default:
        return { ok: true, outcome: 'ok' };
    }
  }

  async function syncAccount(accountId, { manual = false } = {}) {
    const account = store.account(accountId);
    if (!account) return { skipped: true, reason: 'not_found' };
    if (inFlightAccounts.has(accountId)) return { skipped: true, reason: 'already_running' };
    if (!manual && !account.enabled) return { skipped: true, reason: 'disabled' };

    inFlightAccounts.add(accountId);
    const startedAt = now();
    store.updateAccount(accountId, { lastAttemptAt: startedAt, status: 'syncing' });
    broadcast('sync_progress', { accountId, platform: account.platform, label: account.label, state: 'running' });

    try {
      const cookie = store.cookie(accountId);
      const result = await runCollector(account, cookie);
      if (result.refreshedCookie && result.refreshedCookie !== cookie) {
        store.refreshCookieInPlace(accountId, result.refreshedCookie);
      }

      const parcelsList = Array.isArray(result.parcels) ? result.parcels : [];
      const mergeStats = store.upsertCollectedParcels(accountId, account.platform, parcelsList);
      const finishedAt = now();
      const wasBaselineDone = Boolean(account.baselineCompleted);

      store.updateAccount(accountId, {
        status: 'ok',
        lastSuccessAt: finishedAt,
        consecutiveFailures: 0,
        baselineCompleted: true,
        error: '',
        warnings: result.warnings || [],
        lastParcelCount: parcelsList.length,
        nextSyncAt:
          finishedAt +
          accountSyncIntervalMinutes({
            platform: account.platform,
            parcels: store.listParcels({ includePicked: false }),
            now: finishedAt,
          }) *
            60_000,
      });

      store.recordSyncLog({
        accountId,
        platform: account.platform,
        label: account.label,
        kind: manual ? 'manual' : 'auto',
        state: 'ok',
        message: `同步 ${parcelsList.length} 件（新增 ${mergeStats.created}，更新 ${mergeStats.updated}）`,
        parcelCount: parcelsList.length,
        durationMs: finishedAt - startedAt,
      });

      // Notify only after initial baseline is established so first import never spams old packages
      if (wasBaselineDone && notifier) {
        const toNotify = new Map();
        for (const p of mergeStats.newlyArrived) toNotify.set(p.id, p);
        for (const p of mergeStats.newlyCoded) toNotify.set(p.id, p);
        for (const p of toNotify.values()) {
          await notifier.notifyParcelArrival(p);
        }
      }

      broadcast('parcels_changed', { reason: 'sync', accountId });
      broadcast('accounts_changed', { reason: 'sync', accountId });
      return { ok: true, count: parcelsList.length, ...mergeStats };
    } catch (err) {
      const finishedAt = now();
      const outcomeType =
        err?.code === 'ACCOUNT_EXPIRED'
          ? 'auth_expired'
          : err?.code === 'UPSTREAM_RATE_LIMITED' || err?.code === 'UPSTREAM_BLOCKED'
            ? 'rate_limited'
            : 'network_error';

      const evalRes = evaluateHealthOutcome({
        outcome: outcomeType,
        consecutiveFailures: account.consecutiveFailures || 0,
      });

      store.updateAccount(accountId, {
        status: evalRes.status,
        consecutiveFailures: evalRes.consecutiveFailures,
        error: err?.message || '同步失败',
        nextSyncAt: finishedAt + (evalRes.status === 'expired' ? 6 * 3600_000 : 15 * 60_000),
      });

      store.recordSyncLog({
        accountId,
        platform: account.platform,
        label: account.label,
        kind: manual ? 'manual' : 'auto',
        state: evalRes.status,
        errorCode: err?.code || 'ERROR',
        message: err?.message || '同步失败',
        durationMs: finishedAt - startedAt,
      });

      if (evalRes.shouldAlertExpiry && notifier) {
        await notifier.notifyAccountExpired(store.account(accountId), err?.message);
      }

      broadcast('accounts_changed', { reason: 'sync_error', accountId });
      return { ok: false, error: err?.message || '同步失败', code: err?.code || 'ERROR' };
    } finally {
      inFlightAccounts.delete(accountId);
      broadcast('sync_progress', { accountId, state: 'idle' });
    }
  }

  async function syncAll({ manual = false } = {}) {
    const accounts = store
      .accounts()
      .filter((a) => a.enabled && (manual || a.status !== 'expired'))
      .sort((a, b) => (PLATFORMS[a.platform]?.priority || 9) - (PLATFORMS[b.platform]?.priority || 9));

    const results = [];
    for (const acc of accounts) {
      if (stopped) break;
      results.push({ accountId: acc.id, platform: acc.platform, ...(await syncAccount(acc.id, { manual })) });
    }
    return results;
  }

  async function tick() {
    if (stopped || !config.autoSyncEnabled) return;
    const t = now();
    const accounts = store.accounts().filter((a) => a.enabled);
    const activeParcels = store.listParcels({ includePicked: false });

    for (const acc of accounts) {
      if (stopped) break;
      // 1. Check scheduled sync due (respect platform-aware adaptive interval & cooldown, skip expired accounts)
      if (acc.status !== 'expired') {
        const adaptiveMin = accountSyncIntervalMinutes({ platform: acc.platform, parcels: activeParcels, now: t });
        const adaptiveDue = (acc.lastAttemptAt || 0) + adaptiveMin * 60_000;
        const dueAt =
          acc.consecutiveFailures > 0 && acc.nextSyncAt > 0
            ? acc.nextSyncAt
            : acc.nextSyncAt > 0
              ? Math.min(acc.nextSyncAt, adaptiveDue)
              : adaptiveDue;
        if (!acc.lastAttemptAt || t >= dueAt) {
          await syncAccount(acc.id, { manual: false });
          continue;
        }
      }

      // 2. Otherwise check tiered keepalive heartbeat
      const kaPlan = planKeepAlive({
        platform: acc.platform,
        enabled: acc.enabled,
        status: acc.status,
        cookieUpdatedAt: acc.cookieUpdatedAt,
        lastSyncAt: acc.lastSuccessAt,
        lastKeepAliveAt: acc.lastKeepAliveAt,
        now: t,
      });
      if (kaPlan.shouldRun && !inFlightAccounts.has(acc.id)) {
        const cookie = store.cookie(acc.id);
        const hb = await runKeepAlive(acc, cookie);
        if (hb.rotatedCookie) store.refreshCookieInPlace(acc.id, hb.rotatedCookie);
        const evalRes = evaluateHealthOutcome({
          outcome: hb.outcome || (hb.ok ? 'ok' : 'network_error'),
          consecutiveFailures: acc.consecutiveFailures || 0,
        });
        store.updateAccount(acc.id, {
          lastKeepAliveAt: t,
          status: evalRes.status,
          consecutiveFailures: evalRes.consecutiveFailures,
          error: hb.ok ? '' : hb.error || '心跳失败',
        });
        if (evalRes.shouldAlertExpiry && notifier) {
          await notifier.notifyAccountExpired(store.account(acc.id), hb.error);
        }
        broadcast('accounts_changed', { reason: 'keepalive', accountId: acc.id });
      }
    }
  }

  async function fetchIdentityCode(platform, { accountId = '', force = false } = {}) {
    const candidates = store
      .accounts()
      .filter((a) => a.enabled && a.status !== 'expired' && (accountId ? a.id === accountId : true));

    let account = null;
    if (platform === 'cainiao') {
      account = candidates.find((a) => a.platform === 'cainiao') || candidates.find((a) => a.platform === 'taobao');
    } else if (platform === 'pdd' || platform === 'jd') {
      account = candidates.find((a) => a.platform === platform);
    } else {
      throw Object.assign(new Error('该平台暂不支持身份码'), { status: 400, code: 'UNSUPPORTED_IDENTITY_PLATFORM' });
    }

    if (!account) {
      const needLabel = platform === 'cainiao' ? '菜鸟或淘宝' : PLATFORMS[platform]?.label || platform;
      throw Object.assign(new Error(`请先添加并启用可用的${needLabel}账号`), { status: 404, code: 'ACCOUNT_NOT_FOUND' });
    }

    const cacheKey = `${platform}:${account.id}`;
    const cached = identityCache.get(cacheKey);
    if (!force && cached && cached.expiresAt > now() + 20_000) {
      return { ...cached, accountLabel: account.label };
    }

    const cookie = store.cookie(account.id);
    const onCookieRefresh = (c) => {
      if (c && c !== cookie) store.refreshCookieInPlace(account.id, c);
    };

    try {
      let result;
      if (platform === 'cainiao') result = await fetchCainiaoIdentityCode(cookie, { fetchImpl, now, onCookieRefresh });
      else if (platform === 'pdd') result = await fetchPddIdentityCode(cookie, { fetchImpl, now, onCookieRefresh });
      else result = await fetchJdIdentityCode(account.id, cookie, { browserPool, now });

      if (result.refreshedCookie && result.refreshedCookie !== cookie) {
        store.refreshCookieInPlace(account.id, result.refreshedCookie);
      }

      const entry = {
        platform: result.platform || platform,
        code: result.code || '',
        qrDataUrl: result.qrDataUrl || '',
        ...(result.barcodeSvg ? { barcodeSvg: result.barcodeSvg } : {}),
        detail: result.detail || '',
        expiresAt: result.expiresAt,
        accountId: account.id,
        accountLabel: account.label,
      };
      identityCache.set(cacheKey, entry);
      return entry;
    } catch (err) {
      if (err?.code === 'ACCOUNT_EXPIRED') {
        store.updateAccount(account.id, { status: 'expired', error: err.message });
        if (notifier) await notifier.notifyAccountExpired(store.account(account.id), err.message);
        broadcast('accounts_changed', { reason: 'identity_expired', accountId: account.id });
      }
      throw err;
    }
  }

  function start() {
    if (timer) return;
    stopped = false;
    timer = setInterval(() => {
      tick().catch((err) => console.warn('[scheduler] tick error:', err?.message));
    }, 60_000);
  }

  function stop() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    syncAccount,
    syncAll,
    tick,
    fetchIdentityCode,
    start,
    stop,
    isRunning: (accountId) => inFlightAccounts.has(accountId),
  };
}
