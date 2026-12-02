import { createHash } from 'node:crypto';
import { cleanPickupCode, isFilteredNonParcelOrder, parseTimestampMs } from '../core/models.mjs';
import { normalizeCarrier, normalizeWaybill } from '../core/carrier.mjs';

export class CollectorError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    if (extra?.safeReason) this.safeReason = extra.safeReason;
    if (extra?.retryAfterMs) this.retryAfterMs = extra.retryAfterMs;
  }
}

export const PLATFORMS = Object.freeze({
  cainiao: { id: 'cainiao', label: '菜鸟', group: 'aggregator', priority: 1 },
  fengchao: { id: 'fengchao', label: '丰巢', group: 'aggregator', priority: 2 },
  mi: { id: 'mi', label: '小米快递聚合', group: 'aggregator', priority: 3 },
  taobao: { id: 'taobao', label: '淘宝', group: 'ecommerce', priority: 4 },
  jd: { id: 'jd', label: '京东', group: 'ecommerce', priority: 5 },
  pdd: { id: 'pdd', label: '拼多多', group: 'ecommerce', priority: 6 },
});

export const APPKEY = '12574478';
export const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
export const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.107 Mobile Safari/537.36';

export function md5Hex(input) {
  return createHash('md5').update(String(input), 'utf8').digest('hex');
}

export function withCookies(cookieHeader, headers) {
  const values = new Map(
    String(cookieHeader || '')
      .split(';')
      .map((part) => {
        const idx = part.indexOf('=');
        return idx > 0 ? [part.slice(0, idx).trim(), part.slice(idx + 1).trim()] : ['', ''];
      })
      .filter(([k]) => Boolean(k)),
  );
  const setCookies = headers?.getSetCookie?.() || (headers?.get?.('set-cookie') ? [headers.get('set-cookie')] : []);
  for (const raw of setCookies) {
    const pair = String(raw || '').split(';')[0];
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const name = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (!name) continue;
    if (val) values.set(name, val);
    else values.delete(name);
  }
  return [...values.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

export function formatCookieHeader(cookies = []) {
  const deduped = new Map();
  for (const c of cookies) {
    if (!c?.name || typeof c.value !== 'string') continue;
    if (/[\s;\x00-\x1f\x7f]/.test(c.name) || /[^\x20-\x7e]/.test(c.value)) continue;
    deduped.set(c.name, c.value);
  }
  return [...deduped.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

export function sortedJson(value) {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${sortedJson(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

const MTOP_RETRY_RE = /TOKEN_EMPTY|TOKEN_EXPIRED|TOKEN_EXOIRED|ILLEGAL_ACCESS/i;
const MTOP_EXPIRED_RE = /SESSION_EXPIRED|FAIL_SYS_SESSION_EXPIRED|FAIL_SYS_SID_INVALID|NOT_LOGIN|USER_NOT_LOGIN|NEED_LOGIN|您需要登录才能继续访问/i;
const MTOP_BLOCK_RE = /TRAFFIC_LIMIT|USER_VALIDATE|RGV587|FAIL_SYS_USER_VALIDATE|FAIL_BIZ_SYS_LIMIT/i;

/**
 * Shared MTOP H5 gateway caller with automatic `_m_h5_tk` refresh retry and
 * accurate error classification (`TOKEN_EXOIRED` typo handled).
 */
export async function mtopCall(session, api, data = {}, { version = '1.0', method = 'GET', extraParams = {} } = {}) {
  const gateway = `https://h5api.m.taobao.com/h5/${api.toLowerCase()}/${version}/`;
  const payload = sortedJson(data);
  const fetchImpl = session.fetchImpl || fetch;
  const now = session.now || Date.now;
  let lastRet = '';

  for (let attempt = 0; attempt < 3; attempt++) {
    let token = String(session.cookie || '').match(/(?:^|;\s*)_m_h5_tk=([^;]+)/)?.[1]?.split('_')[0] || '';
    if (!token && attempt === 0) {
      // Prime `_m_h5_tk` once when session cookie has none yet
      try {
        const prime = await fetchImpl(`${gateway}?appKey=${APPKEY}`, {
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(15_000),
          headers: {
            'User-Agent': session.ua || MOBILE_UA,
            Origin: 'https://h5.m.taobao.com',
            Referer: 'https://h5.m.taobao.com/',
            Cookie: session.cookie || '',
          },
        });
        const nextCookie = withCookies(session.cookie, prime.headers);
        if (nextCookie !== session.cookie) {
          session.cookie = nextCookie;
          session.onCookieRefresh?.(nextCookie);
          token = nextCookie.match(/(?:^|;\s*)_m_h5_tk=([^;]+)/)?.[1]?.split('_')[0] || '';
        }
      } catch {
        // Proceed with empty token; gateway may return token + retryable code
      }
    }

    const t = String(now());
    const sign = md5Hex(`${token}&${t}&${APPKEY}&${payload}`);
    const qs = new URLSearchParams({
      jsv: '2.7.4',
      appKey: APPKEY,
      t,
      sign,
      api,
      v: version,
      type: 'originaljson',
      dataType: 'json',
      ...extraParams,
    });
    if (method === 'GET') qs.set('data', payload);

    const resp = await fetchImpl(`${gateway}?${qs}`, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
      headers: {
        'User-Agent': session.ua || MOBILE_UA,
        Origin: 'https://h5.m.taobao.com',
        Referer: 'https://h5.m.taobao.com/',
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        ...(session.cookie ? { Cookie: session.cookie } : {}),
        ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      },
      body: method === 'POST' ? `data=${encodeURIComponent(payload)}` : undefined,
    });

    const nextCookie = withCookies(session.cookie, resp.headers);
    if (nextCookie !== session.cookie) {
      session.cookie = nextCookie;
      session.onCookieRefresh?.(nextCookie);
    }

    if (resp.status === 401) {
      throw new CollectorError('ACCOUNT_EXPIRED', '登录态已失效，请重新扫码登录', { safeReason: 'mtop_http_401' });
    }
    if (resp.status === 429) {
      throw new CollectorError('UPSTREAM_RATE_LIMITED', '平台请求频率受限，请稍后重试');
    }
    if (resp.status === 403) {
      throw new CollectorError('UPSTREAM_BLOCKED', '平台触发风控验证，请稍后重试');
    }
    if (!resp.ok) {
      throw new CollectorError('UPSTREAM_ERROR', `平台接口返回 HTTP ${resp.status}`);
    }

    const raw = await resp.text();
    let parsed;
    try {
      const trimmed = raw.trim();
      parsed = JSON.parse(trimmed.startsWith('{') ? trimmed : trimmed.slice(trimmed.indexOf('(') + 1, trimmed.lastIndexOf(')')));
    } catch {
      throw new CollectorError('UPSTREAM_ERROR', '平台接口返回格式异常');
    }

    const ret = Array.isArray(parsed.ret) ? parsed.ret.join(' ') : String(parsed.ret || parsed.retCode || '');
    if (/^SUCCESS/i.test(ret)) return parsed;
    lastRet = ret || 'MTOP_FAILED';

    if (MTOP_EXPIRED_RE.test(lastRet)) {
      throw new CollectorError('ACCOUNT_EXPIRED', '登录态已失效，请重新扫码登录', { safeReason: 'mtop_session_expired' });
    }
    if (MTOP_BLOCK_RE.test(lastRet) || /punish/i.test(raw.slice(0, 300))) {
      throw new CollectorError('UPSTREAM_RATE_LIMITED', '平台触发限流或风控，已暂停本轮避免误判过期');
    }
    if (MTOP_RETRY_RE.test(lastRet) && attempt < 2) {
      continue;
    }
    break;
  }

  throw new CollectorError('UPSTREAM_ERROR', `平台接口暂不可用（${lastRet || 'UNKNOWN'}）`);
}

export function normalizeIncomingRecord(raw) {
  const waybillNo = normalizeWaybill(raw.waybillNo || '');
  const { carrierName } = normalizeCarrier(raw.carrier || '', waybillNo);
  const pickupCode = cleanPickupCode(raw.pickupCode || '');
  const arrivalAt = parseTimestampMs(raw.arrivalAt);
  const altWaybills = [
    ...new Set(
      (Array.isArray(raw.altWaybills) ? raw.altWaybills : [])
        .map(normalizeWaybill)
        .filter((id) => Boolean(id) && id !== waybillNo),
    ),
  ];
  return {
    ...raw,
    waybillNo,
    altWaybills,
    carrier: carrierName,
    pickupCode,
    arrivalAt,
  };
}

export { isFilteredNonParcelOrder };
