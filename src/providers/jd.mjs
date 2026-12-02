import { cleanPickupCode, isFilteredNonParcelOrder, normalizeImageUrl, normalizeTraceEvents } from '../core/models.mjs';
import {
  CHROMIUM_LAUNCH_ARGS,
  DESKTOP_UA,
  findChromiumExecutable,
  seedCookiesIntoContext,
} from './browser-pool.mjs';
import { CollectorError, formatCookieHeader, normalizeIncomingRecord, withCookies } from './registry.mjs';

const asText = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');
const asList = (v) => (Array.isArray(v) ? v : []);

export const JD_LOGIN_SERVICE_URL = 'https://passport.jd.com/loginservice.aspx?method=Login&callback=jsonpLogin';
export const JD_COOKIE_URLS = [
  'https://jd.com',
  'https://order.jd.com',
  'https://home.jd.com',
  'https://passport.jd.com',
  'https://api.m.jd.com',
  'https://details.jd.com',
  'https://m.jd.com',
];

function extractCookieValue(cookieHeader, name) {
  const target = `${name}=`;
  for (const part of String(cookieHeader || '').split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(target)) return trimmed.slice(target.length).trim();
  }
  return '';
}

function extractJdAuthTokens(cookieHeader) {
  return {
    thor: extractCookieValue(cookieHeader, 'thor'),
    lightKey: extractCookieValue(cookieHeader, 'light_key'),
    ptKey: extractCookieValue(cookieHeader, 'pt_key'),
  };
}

function parseJsonpPayload(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

function jdCheck(data) {
  if (String(data?.code) === '3') {
    throw new CollectorError('ACCOUNT_EXPIRED', '京东登录态已失效，请在「账号」重登（推荐短信登录或粘贴电脑 Cookie）', {
      safeReason: 'jd_session_expired',
    });
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new CollectorError('UPSTREAM_ERROR', '京东返回结构已变化');
  }
  if (data.success === false || (data.code != null && String(data.code) !== '0')) {
    throw new CollectorError('UPSTREAM_ERROR', '京东接口暂不可用，请稍后重试');
  }
  return data;
}

export function isJdNonExpressOrder(order) {
  if (!order || typeof order !== 'object') return true;
  if ([4, 69].includes(Number(order.orderType))) return true;
  if (Array.isArray(order.wareList) && order.wareList.length && order.wareList.every((w) => Number(w?.wareType) === 1)) {
    return true;
  }
  const statusName = asText(order.statusInfo?.orderStateName);
  const title = asList(order.wareList).map((w) => asText(w?.name)).join(' ');
  return isFilteredNonParcelOrder({ productTitle: title, statusText: statusName });
}

async function jdApiRequest(session, functionId, input, detail = false) {
  const query = new URLSearchParams({
    appid: detail ? 'details-jd-com' : 'order-jd-com',
    client: 'pc',
    clientVersion: '1.0.0',
    loginType: '3',
    t: String(session.now()),
    functionId,
  });
  const eidToken = extractCookieValue(session.cookie, '3AB9D23F7A4B3CSS');
  if (eidToken) query.set('x-api-eid-token', eidToken);
  if (detail) query.set('body', JSON.stringify(input));

  const resp = await session.fetchImpl(`https://api.m.jd.com/api?${query}`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
    headers: {
      'User-Agent': DESKTOP_UA,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Origin: detail ? 'https://details.jd.com' : 'https://order.jd.com',
      Referer: detail ? 'https://details.jd.com/' : 'https://order.jd.com/center/list.action',
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: session.cookie,
    },
    body: detail ? undefined : new URLSearchParams({ body: JSON.stringify(input) }).toString(),
  });

  const nextCookie = withCookies(session.cookie, resp.headers);
  if (nextCookie !== session.cookie) {
    session.cookie = nextCookie;
    session.onCookieRefresh?.(nextCookie);
  }

  if (resp.status === 401) throw new CollectorError('ACCOUNT_EXPIRED', '京东登录态已失效');
  if (resp.status === 429) throw new CollectorError('UPSTREAM_RATE_LIMITED', '京东请求频率受限');
  if (resp.status === 403) throw new CollectorError('UPSTREAM_BLOCKED', '京东接口触发风控');
  if (!resp.ok) throw new CollectorError('UPSTREAM_ERROR', `京东接口 HTTP ${resp.status}`);

  const parsed = JSON.parse(await resp.text());
  return jdCheck(parsed);
}

async function collectJdOnce(session, maxPages) {
  const warnings = [];
  const activeOrders = [];
  const seen = new Set();

  for (let page = 1; page <= maxPages; page++) {
    const data = await jdApiRequest(session, 'pcorder_center_list', { page, d: 1, s: 4096 }, false);
    const list = asList(data?.data?.orderList);
    if (!list.length) break;

    for (const order of list) {
      const orderId = asText(order.orderId);
      if (!orderId || seen.has(orderId)) continue;
      seen.add(orderId);
      if (isJdNonExpressOrder(order)) continue;

      const state = Number(order.statusInfo?.orderState);
      const stateName = asText(order.statusInfo?.orderStateName);
      if (state === 18 || /已完成|已签收|已取消|已关闭|退款/.test(stateName)) continue;

      const title = asList(order.wareList).map((w) => asText(w?.name)).filter(Boolean).join(' / ') || '京东包裹';
      const pic = normalizeImageUrl(
        asList(order.wareList).map((w) => asText(w?.imgPath || w?.imageUrl || w?.imgUrl)).find(Boolean) || '',
      );
      activeOrders.push({ orderId, title, pic, stateName });
    }
  }

  const parcels = [];
  for (const ord of activeOrders) {
    try {
      const detail = await jdApiRequest(session, 'pcdetail_traceMultiPackage', { orderId: ord.orderId }, true);
      const list = asList(detail?.multiPackageTrackInfoList);
      if (!list.length) {
        parcels.push(
          normalizeIncomingRecord({
            sourceKey: `jd_${ord.orderId}`,
            waybillNo: '',
            carrier: '京东物流',
            pickupCode: '',
            station: '',
            productTitle: ord.title,
            productImage: ord.pic,
            platformStatus: /待发货|等待出库/.test(ord.stateName) ? 'pending' : 'transit',
            events: [],
          }),
        );
        continue;
      }

      for (const item of list) {
        const group = item?.trackGroupInfo || {};
        const carriage = item?.carriageInfo || group.orderCarriageInfo || {};
        const waybillNo = asText(carriage.carriageId);
        const carrier = asText(carriage.carrier) || '京东物流';
        const events = normalizeTraceEvents(
          asList(group.orderTrackShowList).map((step) => ({
            time: step?.CreationTime,
            description: [asText(step?.StatusName), asText(step?.Content)].filter(Boolean).join('：'),
            provider: 'jd',
          })),
        );
        const pickupCode = cleanPickupCode(group.checkCode || '');
        parcels.push(
          normalizeIncomingRecord({
            sourceKey: waybillNo ? `jd_${ord.orderId}_${waybillNo}` : `jd_${ord.orderId}`,
            waybillNo,
            altWaybills: waybillNo && ord.orderId && ord.orderId !== waybillNo ? [ord.orderId] : [],
            carrier,
            pickupCode,
            station: '',
            productTitle: ord.title,
            productImage: ord.pic,
            platformStatus: pickupCode ? 'arrived' : 'transit',
            events,
          }),
        );
      }
    } catch (err) {
      if (err?.code === 'ACCOUNT_EXPIRED') throw err;
      warnings.push('部分京东订单轨迹详情拉取失败，已保留基础信息');
    }
  }

  return { parcels, refreshedCookie: session.cookie, warnings: [...new Set(warnings)] };
}

async function checkJdPassportSession(cookie, { fetchImpl = fetch } = {}) {
  try {
    const resp = await fetchImpl(JD_LOGIN_SERVICE_URL, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
      headers: {
        'User-Agent': DESKTOP_UA,
        Accept: '*/*',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        Referer: 'https://www.jd.com/',
        Cookie: cookie,
      },
    });
    if (resp.status === 429 || resp.status === 403) {
      return { state: 'rate_limited', status: resp.status };
    }
    if (resp.status === 401) return { state: 'expired' };
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location') || '';
      return /plogin\.m\.jd\.com|passport\.jd\.com/i.test(loc) ? { state: 'expired' } : { state: 'unknown' };
    }
    if (!resp.ok) return { state: 'unknown' };
    const parsed = parseJsonpPayload(await resp.text());
    if (parsed?.Identity && typeof parsed.Identity === 'object') {
      if (parsed.Identity.IsAuthenticated === true) {
        // Only apply Set-Cookie when Passport confirms the session is still authenticated
        const nextCookie = withCookies(cookie, resp.headers);
        return { state: 'ok', rotatedCookie: nextCookie !== cookie ? nextCookie : '' };
      }
      if (parsed.Identity.IsAuthenticated === false) {
        return { state: 'expired' };
      }
    }
    return { state: 'unknown' };
  } catch {
    return { state: 'network_error' };
  }
}

/**
 * Attempt silent SSO renewal through an existing persistent Chromium profile when `api.m.jd.com`
 * returns expired; returns fresh cookies only when JD confirms active session or rotates tokens.
 */
export async function recoverJdSession(accountId, deadCookie, { browserPool, fetchImpl = fetch, now = Date.now } = {}) {
  if (!accountId || !browserPool?.hasProfile?.(accountId) || browserPool?.isLocked?.(accountId)) return '';
  const executablePath = findChromiumExecutable();
  if (!executablePath) return '';

  const oldAuth = extractJdAuthTokens(deadCookie);
  return browserPool.withLock(accountId, async () => {
    const profileDir = browserPool.profilePath(accountId);
    if (!profileDir) return '';
    const { chromium } = await import('playwright-core');
    const context = await chromium.launchPersistentContext(profileDir, {
      executablePath,
      headless: true,
      args: CHROMIUM_LAUNCH_ARGS,
      viewport: { width: 1080, height: 720 },
      userAgent: DESKTOP_UA,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
    });
    try {
      await context.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      });
      const page = context.pages()[0] || (await context.newPage());
      await page.goto('https://order.jd.com/center/list.action', { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
      await page.waitForTimeout(1500);
      if (/(?:passport|plogin\.m|aq)\.jd\.com/i.test(page.url())) return '';
      const cookies = await context.cookies(JD_COOKIE_URLS);
      const valid = cookies.filter((c) => c?.name && c?.value && (!c.expires || c.expires <= 0 || c.expires * 1000 > now()));
      const nextCookie = formatCookieHeader(valid);
      const nextAuth = extractJdAuthTokens(nextCookie);
      if (!nextAuth.thor && !nextAuth.lightKey && !nextAuth.ptKey) return '';
      const changed =
        (nextAuth.thor && nextAuth.thor !== oldAuth.thor) ||
        (nextAuth.lightKey && nextAuth.lightKey !== oldAuth.lightKey) ||
        (nextAuth.ptKey && nextAuth.ptKey !== oldAuth.ptKey);
      if (!changed) {
        const probe = await checkJdPassportSession(nextCookie, { fetchImpl });
        if (probe.state !== 'ok') return '';
      }
      return nextCookie;
    } catch {
      return '';
    } finally {
      await context.close().catch(() => {});
    }
  });
}

async function tryRecoverAndRefresh({
  accountId = '',
  deadCookie = '',
  browserPool = null,
  fetchImpl = fetch,
  now = Date.now,
  onCookieRefresh,
  recoverImpl = recoverJdSession,
}) {
  const recovered = await recoverImpl(accountId, deadCookie, { browserPool, fetchImpl, now });
  if (recovered && recovered !== deadCookie) {
    onCookieRefresh?.(recovered);
    return recovered;
  }
  return '';
}

export async function collectJd(
  cookie,
  { fetchImpl = fetch, now = Date.now, onCookieRefresh, maxPages = 3, accountId = '', browserPool = null, recoverImpl = recoverJdSession } = {},
) {
  const session = { cookie, fetchImpl, now, onCookieRefresh };
  try {
    return await collectJdOnce(session, maxPages);
  } catch (err) {
    if (err?.code === 'ACCOUNT_EXPIRED') {
      const recovered = await tryRecoverAndRefresh({
        accountId,
        deadCookie: session.cookie,
        browserPool,
        fetchImpl,
        now,
        onCookieRefresh,
        recoverImpl,
      });
      if (recovered) {
        return collectJdOnce({ cookie: recovered, fetchImpl, now, onCookieRefresh }, maxPages);
      }
    }
    throw err;
  }
}

/**
 * Lightweight JD heartbeat: checks `passport.jd.com/loginservice.aspx` first to avoid unnecessary
 * `api.m.jd.com` traffic, falls back to `pcorder_center_list` confirmation, and attempts persistent
 * browser SSO recovery before reporting `auth_expired`.
 */
export async function keepAliveJd(
  cookie,
  { fetchImpl = fetch, now = Date.now, accountId = '', browserPool = null, onCookieRefresh, recoverImpl = recoverJdSession } = {},
) {
  const probe = await checkJdPassportSession(cookie, { fetchImpl });
  if (probe.state === 'ok') {
    return { ok: true, outcome: 'ok', rotatedCookie: probe.rotatedCookie || '' };
  }
  if (probe.state === 'rate_limited') {
    return { ok: false, outcome: 'rate_limited', error: '京东探活触发频率限制或风控' };
  }

  let latestCookie = cookie;
  const session = {
    cookie,
    fetchImpl,
    now,
    onCookieRefresh: (c) => {
      latestCookie = c;
      onCookieRefresh?.(c);
    },
  };
  try {
    await jdApiRequest(session, 'pcorder_center_list', { page: 1, d: 1, s: 4096 }, false);
    return { ok: true, outcome: 'ok', rotatedCookie: latestCookie !== cookie ? latestCookie : '' };
  } catch (err) {
    if (err?.code === 'ACCOUNT_EXPIRED') {
      const recovered = await tryRecoverAndRefresh({
        accountId,
        deadCookie: latestCookie,
        browserPool,
        fetchImpl,
        now,
        onCookieRefresh: session.onCookieRefresh,
        recoverImpl,
      });
      if (recovered) {
        try {
          await jdApiRequest({ cookie: recovered, fetchImpl, now, onCookieRefresh: session.onCookieRefresh }, 'pcorder_center_list', { page: 1, d: 1, s: 4096 }, false);
          return { ok: true, outcome: 'ok', rotatedCookie: latestCookie };
        } catch (retryErr) {
          if (retryErr?.code !== 'ACCOUNT_EXPIRED') {
            return { ok: false, outcome: 'network_error', error: retryErr?.message || '京东恢复校验异常' };
          }
        }
      }
      return { ok: false, outcome: 'auth_expired', error: err.message };
    }
    if (err?.code === 'UPSTREAM_RATE_LIMITED' || err?.code === 'UPSTREAM_BLOCKED') {
      return { ok: false, outcome: 'rate_limited', error: err.message };
    }
    return { ok: false, outcome: 'network_error', error: err?.message || '京东心跳异常' };
  }
}

/**
 * Render official JD Identity Code barcode SVG using authenticated headless Chromium.
 * Inspects `https://convenient-h5.jd.com/identityCode?channel=xueshengjirukou` and returns
 * the authentic `<svg>` markup + identity code without fabricating anything.
 */
export async function fetchJdIdentityCode(accountId, cookie, { browserPool, now = Date.now } = {}) {
  const executablePath = findChromiumExecutable();
  if (!executablePath) {
    throw new CollectorError('UPSTREAM_ERROR', '未检测到 Chromium，无法获取京东动态条形码');
  }

  const run = async () => {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({
      executablePath,
      headless: true,
      args: CHROMIUM_LAUNCH_ARGS,
    });
    try {
      const context = await browser.newContext({
        viewport: { width: 390, height: 640 },
        userAgent: DESKTOP_UA,
        locale: 'zh-CN',
        timezoneId: 'Asia/Shanghai',
      });
      await seedCookiesIntoContext(context, cookie, ['.jd.com', '.m.jd.com']);
      const page = await context.newPage();

      let observedCode = '';
      page.on('response', async (resp) => {
        if (!resp.url().includes('/generateIdentityCode')) return;
        try {
          const json = await resp.json();
          const c = json?.data?.identityCode;
          if (typeof c === 'string' && c.trim()) observedCode = c.trim();
        } catch {
          // Ignore non-JSON
        }
      });

      await page.goto('https://convenient-h5.jd.com/identityCode?channel=xueshengjirukou', {
        waitUntil: 'domcontentloaded',
        timeout: 25_000,
      });

      const url = page.url();
      if (/plogin\.m\.jd\.com|passport\.jd\.com/i.test(url)) {
        throw new CollectorError('ACCOUNT_EXPIRED', '京东登录态已失效，请重新登录京东账号');
      }

      await page.waitForSelector('.qr svg, svg', { timeout: 12_000 }).catch(() => {});
      await page.waitForTimeout(800);

      if (/plogin\.m\.jd\.com|passport\.jd\.com/i.test(page.url())) {
        throw new CollectorError('ACCOUNT_EXPIRED', '京东登录态已失效，请重新登录京东账号');
      }

      const dom = await page.evaluate(() => {
        const svg = document.querySelector('.qr svg') || document.querySelector('svg');
        const phoneEl = document.querySelector('.font-18');
        let svgHtml = '';
        if (svg && svg.querySelectorAll('rect').length > 5) {
          const cloned = svg.cloneNode(true);
          cloned.querySelectorAll('script, foreignObject').forEach((n) => n.remove());
          cloned.querySelectorAll('*').forEach((el) => {
            for (const attr of [...el.attributes]) {
              if (/^on/i.test(attr.name) || /javascript:/i.test(attr.value)) {
                el.removeAttribute(attr.name);
              }
            }
          });
          svgHtml = cloned.outerHTML;
        }
        return {
          svgHtml,
          phone: phoneEl ? phoneEl.textContent.trim().replace(/(1\d{2})\d{4}(\d{4})/, '$1****$2') : '',
        };
      });

      if (!dom.svgHtml && !observedCode) {
        throw new CollectorError('UPSTREAM_ERROR', '京东身份码页面未生成有效条形码，请刷新重试');
      }

      return {
        platform: 'jd',
        code: observedCode || '官方动态条形码',
        barcodeSvg: dom.svgHtml,
        detail: dom.phone || '每20分钟自动更新',
        expiresAt: now() + 20 * 60 * 1000,
      };
    } finally {
      await browser.close().catch(() => {});
    }
  };

  return browserPool ? browserPool.withLock(accountId, run) : run();
}
