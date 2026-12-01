import { cleanPickupCode, isFilteredNonParcelOrder, normalizeImageUrl, normalizeTraceEvents } from '../core/models.mjs';
import {
  ANDROID_MOBILE_UA,
  CHROMIUM_LAUNCH_ARGS,
  findChromiumExecutable,
  seedCookiesIntoContext,
} from './browser-pool.mjs';
import { CollectorError, MOBILE_UA, normalizeIncomingRecord, withCookies } from './registry.mjs';

const asText = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');
const asList = (v) => (Array.isArray(v) ? v : []);

function jdCheck(data) {
  if (String(data?.code) === '3') {
    throw new CollectorError('ACCOUNT_EXPIRED', '京东登录态已失效，请重新扫码或通过书签同步', { safeReason: 'jd_session_expired' });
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
  if (detail) query.set('body', JSON.stringify(input));

  const resp = await session.fetchImpl(`https://api.m.jd.com/api?${query}`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
    headers: {
      'User-Agent': MOBILE_UA,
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

export async function collectJd(cookie, { fetchImpl = fetch, now = Date.now, onCookieRefresh, maxPages = 3 } = {}) {
  const session = { cookie, fetchImpl, now, onCookieRefresh };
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

/**
 * Dual-probe JD heartbeat: verifies PC order API & trade order portal; only clear login-required
 * signals count as `auth_expired` so transient portal hiccups don't trigger false expiry alerts.
 */
export async function keepAliveJd(cookie, { fetchImpl = fetch, now = Date.now } = {}) {
  let latestCookie = cookie;
  const session = {
    cookie,
    fetchImpl,
    now,
    onCookieRefresh: (c) => {
      latestCookie = c;
    },
  };
  try {
    await jdApiRequest(session, 'pcorder_center_list', { page: 1, d: 1, s: 4096 }, false);
    return { ok: true, outcome: 'ok', rotatedCookie: latestCookie !== cookie ? latestCookie : '' };
  } catch (err) {
    if (err?.code === 'ACCOUNT_EXPIRED') {
      // Secondary probe against trade portal to double-confirm auth failure
      try {
        const probe = await fetchImpl('https://trade.m.jd.com/order/orderlist_jdm.shtml', {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(15_000),
          headers: { 'User-Agent': MOBILE_UA, Cookie: cookie },
        });
        const loc = probe.headers.get('location') || '';
        if (probe.status === 401 || /plogin\.m\.jd\.com|passport\.jd\.com/i.test(loc)) {
          return { ok: false, outcome: 'auth_expired', error: err.message };
        }
        return { ok: false, outcome: 'auth_expired', error: err.message };
      } catch {
        return { ok: false, outcome: 'network_error', error: err.message };
      }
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
        userAgent: ANDROID_MOBILE_UA,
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
