import QRCode from 'qrcode';
import { cleanPickupCode, normalizeImageUrl, normalizeTraceEvents, parseTimestampMs } from '../core/models.mjs';
import {
  ANDROID_MOBILE_UA,
  CHROMIUM_LAUNCH_ARGS,
  findChromiumExecutable,
  safeDomClickByText,
  seedCookiesIntoContext,
} from './browser-pool.mjs';
import { CollectorError, formatCookieHeader, normalizeIncomingRecord, withCookies } from './registry.mjs';

const STATION_UA = 'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1';
const VALID_WAYBILL = /^[A-Za-z0-9-]{8,40}$/;

const asText = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');
const asObj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const asList = (v) => (Array.isArray(v) ? v : []);

function firstText(obj, keys) {
  const src = asObj(obj);
  for (const key of keys) {
    const val = asText(src[key]);
    if (val) return val;
  }
  return '';
}

function checkPddErrorCode(payload, status = 200) {
  const code = asText(payload?.error_code);
  const msg = asText(payload?.error_msg || payload?.errorMsg);
  const isNonAuth40001 = code === '40001' && status === 200 && /轨迹|不存在|未查|参数|单号/.test(msg);
  if (code === '40001' && !isNonAuth40001) {
    throw new CollectorError('ACCOUNT_EXPIRED', '拼多多登录态已失效（40001，可能被官方 App 挤下线）', {
      safeReason: 'pdd_session_revoked',
    });
  }
  if (code === '54001') {
    throw new CollectorError('UPSTREAM_BLOCKED', '拼多多触发安全验证（54001）', { safeReason: 'pdd_risk_verify' });
  }
  if ((code && code !== '0' && code !== '1000000') || payload?.success === false || status === 424) {
    throw new CollectorError('UPSTREAM_ERROR', '拼多多接口暂不可用，请稍后重试');
  }
}

async function pddStationApi(session, path, { body = null, referer = 'https://m.pinduoduo.net/mdkd/package?pr_page_from=scheme' } = {}) {
  const accessToken = String(session.cookie || '').match(/(?:^|;\s*)PDDAccessToken=([^;]+)/)?.[1]?.trim() || '';
  if (!accessToken) {
    throw new CollectorError('ACCOUNT_EXPIRED', '拼多多缺少登录令牌，请重新登录', { safeReason: 'pdd_session_revoked' });
  }
  const resp = await session.fetchImpl(`https://api.pinduoduo.com${path}`, {
    method: body == null ? 'GET' : 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
    headers: {
      'User-Agent': STATION_UA,
      Referer: referer,
      Accept: 'application/json',
      'Content-Type': 'application/json;charset=UTF-8',
      Cookie: session.cookie,
      AccessToken: accessToken,
    },
    body: body == null ? undefined : JSON.stringify(body),
  });
  const nextCookie = withCookies(session.cookie, resp.headers);
  if (nextCookie !== session.cookie) {
    session.cookie = nextCookie;
    session.onCookieRefresh?.(nextCookie);
  }
  if (resp.status === 401) throw new CollectorError('ACCOUNT_EXPIRED', '拼多多登录态已失效，请重新登录');
  if (resp.status === 403) throw new CollectorError('UPSTREAM_BLOCKED', '拼多多接口拒绝访问或触发风控');
  if (resp.status === 429) throw new CollectorError('UPSTREAM_RATE_LIMITED', '拼多多请求频率受限');

  const raw = await resp.text();
  let parsed = {};
  try {
    parsed = raw ? JSON.parse(raw) : {};
  } catch {
    throw new CollectorError('UPSTREAM_ERROR', '拼多多驿站接口返回格式异常');
  }
  if (!resp.ok && resp.status !== 424) {
    checkPddErrorCode(parsed, resp.status);
    throw new CollectorError('UPSTREAM_ERROR', '拼多多驿站接口暂不可用');
  }
  checkPddErrorCode(parsed, resp.status);
  return parsed;
}

async function fetchPddStationTrack(session, { mailNo, orderSn, shippingId, sourceType }) {
  let payload = {};
  if (orderSn || shippingId) {
    try {
      const body = {
        ...(orderSn ? { order_sn: orderSn } : {}),
        ...(shippingId ? { shipping_id: shippingId } : {}),
        ...(mailNo ? { tracking_number: mailNo } : {}),
        entry_source: 9,
        query_type: 1,
        ...(Number(sourceType) ? { source_type: Number(sourceType) } : {}),
      };
      payload = await pddStationApi(session, '/api/express/dsd/trackbox/shipping/track', {
        body,
        referer: `https://m.pinduoduo.net/mdkd/detail?tracking_number=${encodeURIComponent(mailNo)}`,
      });
    } catch (err) {
      if (err?.code === 'ACCOUNT_EXPIRED') throw err;
    }
  }
  if (!asList(payload?.shipping?.traces).length && !asList(payload?.result?.traces).length && mailNo) {
    try {
      const qs = new URLSearchParams({ tracking_number: mailNo, entry_source: '9' });
      payload = await pddStationApi(
        session,
        `/api/express/shipping/track?${qs}`,
        { referer: `https://m.pinduoduo.net/mdkd/detail?tracking_number=${encodeURIComponent(mailNo)}` },
      );
    } catch (err) {
      if (err?.code === 'ACCOUNT_EXPIRED') throw err;
    }
  }

  const root = asObj(payload.shipping || payload.result || payload);
  const rawTraces = asList(root.traces).length ? asList(root.traces) : asList(root.trace_list);
  const events = normalizeTraceEvents(
    rawTraces.map((t) => ({
      time: t?.timestamp || t?.time_stamp || t?.timeStamp || t?.time || t?.op_time || t?.display_time || t?.displayTime,
      description: firstText(t, ['info', 'desc', 'content']),
      location: firstText(t, ['node_desc', 'city']),
      provider: 'pdd',
    })),
  );
  return {
    carrier: firstText(root, ['shipping_name', 'shippingName']),
    imageUrl: normalizeImageUrl(firstText(root, ['thumb_url', 'image_url', 'express_image_url', 'goods_thumb_url', 'pic_url'])),
    events,
  };
}

export async function collectPddStation(cookie, { fetchImpl = fetch, now = Date.now, onCookieRefresh } = {}) {
  const session = { cookie, fetchImpl, now, onCookieRefresh };
  const checkedAt = now();
  try {
    await pddStationApi(session, '/api/express_trackbox/bind/mobile/station/package', { body: {} });
  } catch (err) {
    if (err?.code === 'ACCOUNT_EXPIRED') throw err;
  }

  const resp = await pddStationApi(session, '/api/express_trackbox/station/package', {
    body: { entry_source: '9', dynamic_qrcode: false, install_token: '', dp_source: '', redirect_app: false },
  });

  const groups = asList(asObj(resp.result).combine_list);
  const parcels = [];
  const warnings = [];
  const seen = new Set();
  let trackBudget = 10;

  for (const group of groups) {
    const station = firstText(group, ['company_name', 'station_name', 'address']);
    const list = asList(group?.combine_track_list).length ? asList(group.combine_track_list) : asList(group?.list);
    for (const item of list) {
      const waybillNo = firstText(item, ['tracking_number', 'mail_no']);
      if (!VALID_WAYBILL.test(waybillNo) || seen.has(waybillNo.toUpperCase())) continue;
      seen.add(waybillNo.toUpperCase());

      let carrier = firstText(item, ['shipping_name', 'shipping_company', 'shipping_company_name']) || firstText(item?.shipping, ['shipping_name', 'name']);
      const pickupCode = cleanPickupCode(item?.pick_code);
      let orderSn = asText(item?.order_sn) || asText(asList(item?.order_list)[0]?.order_sn);
      const shippingId = Number(item?.shipping_id) || 0;
      const sourceType = Number(item?.source_type) || 0;
      if (!orderSn && item?.jump_url) {
        try {
          orderSn = new URL(item.jump_url, 'https://m.pinduoduo.net').searchParams.get('order_sn') || '';
        } catch {
          // Ignore malformed jump URL
        }
      }
      let imageUrl = normalizeImageUrl(firstText(item, ['pic_url', 'thumb_url']) || firstText(asList(item?.order_list)[0], ['pic_url', 'thumb_url']));
      const isLinked = item?.user_relation_flag === false;
      const productTitle =
        firstText(item, ['goods_name', 'goodsName', 'item_title']) ||
        (isLinked ? `${carrier || '快递'} · 多多驿站关联件` : `${carrier || '快递'} · 多多驿站件`);

      let events = [];
      if (trackBudget > 0) {
        trackBudget--;
        try {
          const track = await fetchPddStationTrack(session, { mailNo: waybillNo, orderSn, shippingId, sourceType });
          if (track.carrier) carrier ||= track.carrier;
          if (!imageUrl && track.imageUrl) imageUrl = track.imageUrl;
          events = track.events;
        } catch (err) {
          if (err?.code === 'ACCOUNT_EXPIRED') throw err;
          warnings.push('部分拼多多驿站包裹轨迹补查失败，已保留取件码');
        }
      }

      const opTime = parseTimestampMs(asText(item?.operation_time));
      parcels.push(
        normalizeIncomingRecord({
          sourceKey: `pdd_station_${waybillNo}`,
          waybillNo,
          carrier,
          pickupCode,
          station,
          productTitle,
          productImage: imageUrl,
          platformStatus: pickupCode || station ? 'arrived' : 'transit',
          arrivalAt: pickupCode || station ? opTime || events[0]?.time || checkedAt : 0,
          events,
        }),
      );
    }
  }

  return { parcels, refreshedCookie: session.cookie, warnings: [...new Set(warnings)] };
}

/**
 * Persistent-profile PDD collector combining mobile station API + official orders list inside persistent Chromium.
 * Includes Debian Chromium 156 safe DOM click & anti-empty-wipe protection.
 */
export function createPddCollector({ browserPool }) {
  return async function collectPdd(accountId, cookie, { fetchImpl = fetch, now = Date.now, onCookieRefresh } = {}) {
    let stationRes = null;
    try {
      stationRes = await collectPddStation(cookie, { fetchImpl, now, onCookieRefresh });
    } catch (err) {
      if (err?.code === 'ACCOUNT_EXPIRED') throw err;
      stationRes = { parcels: [], refreshedCookie: cookie, warnings: ['拼多多驿站接口本次未返回，已继续同步订单'] };
    }

    const executablePath = findChromiumExecutable();
    const uid = String(cookie || '').match(/(?:^|;\s*)(?:pdd_user_id|pdduid)=([^;]+)/)?.[1]?.trim() || '';
    if (!executablePath || !uid || !browserPool) {
      return stationRes;
    }

    let browserParcels = [];
    let currentCookie = stationRes.refreshedCookie || cookie;
    const warnings = [...stationRes.warnings];

    await browserPool.withLock(accountId, async () => {
      const { chromium } = await import('playwright-core');
      const profileDir = browserPool.ensureProfilePath(accountId);
      const context = await chromium.launchPersistentContext(profileDir, {
        executablePath,
        headless: true,
        args: CHROMIUM_LAUNCH_ARGS,
        viewport: { width: 390, height: 844 },
        userAgent: ANDROID_MOBILE_UA,
        locale: 'zh-CN',
        timezoneId: 'Asia/Shanghai',
      });
      try {
        await seedCookiesIntoContext(context, currentCookie);
        const page = context.pages()[0] || (await context.newPage());
        const capturedOrders = [];

        page.on('response', async (resp) => {
          const u = resp.url();
          if (!u.includes('/api/aristotle/order_list_v4')) return;
          try {
            const json = await resp.json();
            if (Array.isArray(json?.orders)) capturedOrders.push(...json.orders);
          } catch {
            // Ignore parse errors
          }
        });

        await page.goto('https://mobile.yangkeduo.com/orders.html', { waitUntil: 'domcontentloaded', timeout: 25_000 });
        await page.waitForTimeout(1800);
        // Tap "待收货" tab safely via DOM evaluation (never page.touchscreen.tap on Chromium 156!)
        await safeDomClickByText(page, ['待收货', '全部']);
        await page.waitForTimeout(1800);

        const refreshed = formatCookieHeader(
          await context.cookies(['https://mobile.yangkeduo.com', 'https://yangkeduo.com', 'https://m.pinduoduo.net']),
        );
        if (refreshed && /PDDAccessToken=/.test(refreshed)) {
          currentCookie = refreshed;
          onCookieRefresh?.(refreshed);
        }

        const seenOrderSn = new Set();
        for (const order of capturedOrders) {
          const orderSn = asText(order?.order_sn);
          if (!orderSn || seenOrderSn.has(orderSn)) continue;
          seenOrderSn.add(orderSn);
          const prompt = asText(order.order_status_prompt || order.order_status_text || order.status_text);
          if (/取消|关闭|退款|退货|售后|待付款|未支付|已签收|交易成功|交易完成|已完成|已评价|拼单失败|拼单取消/.test(prompt)) continue;

          const goods = asList(order.order_goods);
          const title = goods.map((g) => asText(g?.goods_name || g?.goods_title)).filter(Boolean).join(' / ') || '拼多多商品';
          const image = normalizeImageUrl(firstText(goods[0], ['thumb_url', 'thumbUrl']));
          const track = asText(order.tracking_number);
          if (!track && !prompt) continue;
          const status = /派送|配送/.test(prompt) ? 'delivering' : /待发货|未发货/.test(prompt) ? 'pending' : 'transit';

          browserParcels.push(
            normalizeIncomingRecord({
              sourceKey: track ? `pdd_${orderSn}_${track}` : `pdd_${orderSn}`,
              waybillNo: track,
              carrier: '',
              pickupCode: '',
              station: '',
              productTitle: title,
              productImage: image,
              platformStatus: status,
              events: [],
            }),
          );
        }
      } catch {
        warnings.push('拼多多订单页读取受限，已保留驿站与历史包裹');
      } finally {
        await context.close().catch(() => {});
      }
    });

    // Combine station parcels (with pickup codes & waybills) and browser order metadata
    const mergedByWaybill = new Map();
    const combined = [];
    for (const p of stationRes.parcels) {
      if (p.waybillNo) mergedByWaybill.set(p.waybillNo, p);
      combined.push(p);
    }
    for (const bp of browserParcels) {
      if (bp.waybillNo && mergedByWaybill.has(bp.waybillNo)) {
        const hit = mergedByWaybill.get(bp.waybillNo);
        if (bp.productTitle && /拼多多.*驿站/.test(hit.productTitle)) hit.productTitle = bp.productTitle;
        if (bp.productImage && !hit.productImage) hit.productImage = bp.productImage;
      } else {
        combined.push(bp);
      }
    }

    return { parcels: combined, refreshedCookie: currentCookie, warnings: [...new Set(warnings)] };
  };
}

/**
 * Fetch PDD dynamic identification code via official trackbox API.
 */
export async function fetchPddIdentityCode(cookie, { fetchImpl = fetch, now = Date.now, onCookieRefresh } = {}) {
  const session = { cookie, fetchImpl, now, onCookieRefresh };
  const resp = await pddStationApi(session, '/api/express_trackbox/generate_identification_code', {
    body: { entry_source: 'APP' },
    referer: 'https://m.pinduoduo.net/mdkd/package?tab=ID_CODE',
  });
  const result = asObj(resp.result);
  const code = asText(result.identification_code);
  if (!code) {
    throw new CollectorError('UPSTREAM_ERROR', '拼多多未返回有效身份码，请稍后重试');
  }
  const expireMills = Number(result.expire_mills) || 300_000;
  const expiresAt = expireMills > 1e12 ? expireMills : now() + expireMills;
  const qrDataUrl = await QRCode.toDataURL(code, { width: 280, margin: 1 });
  return {
    platform: 'pdd',
    code,
    qrDataUrl,
    detail: asText(result.mobile_info || ''),
    expiresAt,
    refreshedCookie: session.cookie,
  };
}
