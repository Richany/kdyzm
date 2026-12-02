const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/**
 * Determine recommended keep-alive interval based on credential age.
 * <= 3 days: 12h; 4-10 days: 6h; >= 11 days: 4h.
 */
export function keepAliveIntervalMs(cookieAgeMs) {
  if (!Number.isFinite(cookieAgeMs) || cookieAgeMs <= 3 * DAY) return 12 * HOUR;
  if (cookieAgeMs <= 10 * DAY) return 6 * HOUR;
  return 4 * HOUR;
}

/**
 * Decide whether a platform account should run a lightweight keep-alive heartbeat now.
 */
export function planKeepAlive({
  platform,
  enabled = true,
  status = 'configured',
  cookieUpdatedAt = 0,
  lastSyncAt = 0,
  lastKeepAliveAt = 0,
  now = Date.now(),
} = {}) {
  if (!enabled || status === 'expired') {
    return { shouldRun: false, reason: 'disabled_or_expired', nextAt: 0 };
  }
  // PDD session is fragile and synced only in its persistent browser pool when scheduled.
  if (platform === 'pdd') {
    return { shouldRun: false, reason: 'pdd_uses_sync_only', nextAt: 0 };
  }
  const age = cookieUpdatedAt > 0 ? Math.max(0, now - cookieUpdatedAt) : 0;
  const interval = keepAliveIntervalMs(age);
  const recentSyncGap = 4 * HOUR;
  const minCooldown = 2 * HOUR;

  if (lastSyncAt > 0 && now - lastSyncAt < recentSyncGap) {
    return { shouldRun: false, reason: 'recent_sync', nextAt: lastSyncAt + recentSyncGap };
  }
  if (lastKeepAliveAt > 0 && now - lastKeepAliveAt < Math.max(minCooldown, interval)) {
    return { shouldRun: false, reason: 'cooldown', nextAt: lastKeepAliveAt + Math.max(minCooldown, interval) };
  }
  return { shouldRun: true, reason: 'due', nextAt: now + interval };
}

/**
 * Classify health check / sync outcome into persistent account status.
 * Hard auth failures mark expired immediately; rate limits never expire accounts;
 * soft network errors only mark expired after `softThreshold` (default 3) consecutive failures.
 */
export function evaluateHealthOutcome({
  outcome = 'ok',
  consecutiveFailures = 0,
  softThreshold = 3,
} = {}) {
  if (outcome === 'ok') {
    return { status: 'ok', consecutiveFailures: 0, shouldAlertExpiry: false };
  }
  if (outcome === 'rate_limited') {
    return { status: 'rate_limited', consecutiveFailures, shouldAlertExpiry: false };
  }
  if (outcome === 'auth_expired') {
    return {
      status: 'expired',
      consecutiveFailures: consecutiveFailures + 1,
      shouldAlertExpiry: true,
    };
  }
  // soft network / upstream 5xx error
  const nextFailures = consecutiveFailures + 1;
  if (nextFailures >= softThreshold) {
    return { status: 'expired', consecutiveFailures: nextFailures, shouldAlertExpiry: true };
  }
  return { status: 'warning', consecutiveFailures: nextFailures, shouldAlertExpiry: false };
}

export function isOvernightCst(now = Date.now()) {
  const cstHour = (new Date(now).getUTCHours() + 8) % 24;
  return cstHour >= 23 || cstHour < 7;
}

/**
 * Compute adaptive sync interval in minutes from current active parcels.
 */
export function adaptiveSyncIntervalMinutes(parcels = []) {
  const active = Array.isArray(parcels) ? parcels.filter((p) => !p.deleted && p.status !== 'picked') : [];
  if (active.some((p) => p.status === 'delivering')) return 15;
  if (active.some((p) => p.status === 'arrived' || p.status === 'transit')) return 30;
  return 60;
}

/**
 * Compute platform-aware adaptive sync interval in minutes.
 * JD uses conservative intervals (especially overnight) because `api.m.jd.com` never rolls
 * `thor` TTL forward and frequent polling risks shortening PC session lifetimes.
 */
export function accountSyncIntervalMinutes({ platform = '', parcels = [], now = Date.now() } = {}) {
  const active = Array.isArray(parcels) ? parcels.filter((p) => !p.deleted && p.status !== 'picked') : [];
  if (platform !== 'jd') {
    return adaptiveSyncIntervalMinutes(active);
  }
  const jdActive = active.filter((p) => Array.isArray(p.sources) && p.sources.some((s) => s?.platform === 'jd'));
  const overnight = isOvernightCst(now);
  if (jdActive.some((p) => p.status === 'delivering')) return overnight ? 180 : 60;
  if (jdActive.length > 0) return overnight ? 180 : 90;
  return overnight ? 360 : 180;
}
