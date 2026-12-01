import QRCode from 'qrcode';
import { cleanPickupCode, normalizeImageUrl, normalizeTraceEvents, parseTimestampMs } from '../core/models.mjs';
import { CollectorError, MOBILE_UA, mtopCall, normalizeIncomingRecord } from './registry.mjs';

const VALID_WAYBILL = /^[A-Za-z0-9-]{6,40}$/;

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

function findPackageList(node, depth = 0) {
  if (depth > 5 || !node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findPackageList(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  for (const key of ['packages', 'packageList', 'packageInfoList', 'packageDataList', 'list', 'items', 'result']) {
    if (Array.isArray(node[key]) && node[key].length && typeof node[key][0] === 'object') {
      return node[key];
    }
    if (node[key] && typeof node[key] === 'object') {
      const hit = findPackageList(node[key], depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

export function parseTraceNodes(parsed) {
  const outer = asObj(parsed?.data);
  const inner = Object.keys(asObj(outer.data)).length ? asObj(outer.data) : outer;
  const containers = [];
  if (Array.isArray(inner.result) && inner.result[0]) containers.push(asObj(inner.result[0]));
  if (Object.keys(asObj(inner.result)).length) containers.push(asObj(inner.result));
  containers.push(inner, outer);

  let carrier = '';
  for (const c of containers) {
    carrier = firstText(c, ['partnerName', 'cpName', 'cp_name', 'companyName', 'logisticsCompanyName', 'cpCode']);
    if (carrier) break;
  }

  let events = [];
  for (const c of containers) {
    for (const key of ['detailList', 'traceList', 'transitList', 'traces', 'routeList', 'fullTraceDetail']) {
      const mapped = asList(c[key])
        .map((item) => ({
          time: firstText(item, ['time', 'ocurrTimeStr', 'occurTimeStr', 'gmtCreate', 'statusTime', 'timeStr']),
          description: firstText(item, ['standerdDesc', 'standardDesc', 'statusDesc', 'desc', 'content', 'description', 'action']),
          location: firstText(item, ['city', 'location', 'opCity']),
          provider: 'cainiao',
        }))
        .filter((n) => n.description);
      if (mapped.length) {
        events = normalizeTraceEvents(mapped);
        break;
      }
    }
    if (events.length) break;
  }

  let productTitle = '';
  let productImage = '';
  for (const c of containers) {
    const items = asList(c.packageItems);
    if (items[0]) {
      productTitle ||= firstText(items[0], ['goodsName', 'itemTitle', 'title']);
      productImage ||= normalizeImageUrl(firstText(items[0], ['itemPic', 'allPicUrl', 'picUrl']));
      if (productTitle || productImage) break;
    }
  }

  return { carrier, events, productTitle, productImage };
}

function mapCainiaoStatus(rawStatus, pickupCode) {
  if (pickupCode) return 'arrived';
  const s = String(rawStatus || '').toUpperCase();
  if (['SIGN', 'SIGNED', 'CANCEL', 'REJECT', 'RETURN', 'LOST'].includes(s) || /已签收|已取件|取件成功/.test(s)) {
    return 'signed';
  }
  if (['IN_CABINET', 'ARRIVED', 'WAIT_PICKUP', 'STATION'].includes(s) || /待取|已放入|到达驿站/.test(s)) {
    return 'arrived';
  }
  if (['DELIVERING', 'SEND', 'DISPATCH'].includes(s) || /派送|派件/.test(s)) {
    return 'delivering';
  }
  return 'transit';
}

export async function collectCainiao(cookie, { fetchImpl = fetch, now = Date.now, onCookieRefresh } = {}) {
  const session = { cookie, fetchImpl, now, ua: MOBILE_UA, onCookieRefresh };
  const checkedAt = now();
  const listEntries = [];
  const warnings = [];
  const seenWaybill = new Set();

  for (let page = 1; page <= 5; page++) {
    const res = await mtopCall(session, 'mtop.cainiao.lpc.packageservice.queryPdsPackageDataList', {
      pageSize: 50,
      currentPage: page,
      needTemporality: false,
      needDynInfo: "{'needFindTemporality':true,'needAppointment':true}",
    });
    const outer = asObj(res?.data);
    const body = Object.keys(asObj(outer.data)).length ? asObj(outer.data) : outer;
    const pkgs = findPackageList(body) || [];
    if (!pkgs.length) break;

    for (const pkg of pkgs) {
      const mailNo = firstText(pkg, ['mailNo', 'mail_no', 'waybillCode', 'waybill_code', 'trackingNumber', 'nu']);
      if (!VALID_WAYBILL.test(mailNo) || seenWaybill.has(mailNo.toUpperCase())) continue;
      seenWaybill.add(mailNo.toUpperCase());

      const st = asObj(pkg.stationInfo || pkg.packageStation || pkg.station || pkg.pickupPoint);
      const feat = asObj(pkg.feature);
      const rawCode =
        firstText(st, ['authCode', 'auth_code', 'showPickupCode', 'pickUpCode', 'pickupCode']) ||
        firstText(pkg, ['pickupCode', 'takeCode', 'pickCode', 'code']) ||
        firstText(feat, ['stationOrderPickUpCode', 'station_order_pick_up_code']);
      const pickupCode = cleanPickupCode(rawCode);
      const station =
        firstText(st, ['stationName', 'station_name', 'pointName', 'point_name', 'name']) ||
        firstText(pkg, ['stationName', 'pickupPointName']);

      const rawStatus = firstText(pkg, ['packageStatus', 'status', 'statusDesc', 'statusText']);
      const lastDesc = firstText(pkg, ['lastLogisticDetail', 'last_logistic_detail', 'desc']);
      const lastTimeRaw = firstText(pkg, ['lastLogisticTime', 'gmtModified', 'arriveTime', 'updateTime']);
      const lastTime = parseTimestampMs(lastTimeRaw);
      const status = mapCainiaoStatus(rawStatus, pickupCode);

      // Skip old historical signed packages on first collection (> 7d)
      if (status === 'signed' && !pickupCode && lastTime > 0 && checkedAt - lastTime > 7 * 86_400_000) {
        continue;
      }

      const items = asList(pkg.packageItem || pkg.packageItems);
      const item0 = asObj(items[0]);
      const productTitle =
        firstText(feat, ['recommendPackageTitle', 'recommend_package_title']) ||
        firstText(pkg, ['userRemark', 'goodsTitle', 'title']) ||
        items.map((i) => firstText(i, ['itemTitle', 'item_title', 'goodsName', 'title'])).filter(Boolean).join(' / ');
      const productImage = normalizeImageUrl(firstText(item0, ['itemPic', 'picUrl', 'pic', 'imageUrl']));

      const carrier = firstText(pkg, ['cpName', 'cp_name', 'companyName', 'logisticsName', 'cpCode']);
      const events = lastDesc ? normalizeTraceEvents([{ time: lastTimeRaw, description: lastDesc, provider: 'cainiao' }]) : [];

      listEntries.push({
        sourceKey: firstText(pkg, ['orderCode', 'tradeId']) || `cn_${mailNo}`,
        waybillNo: mailNo,
        carrier,
        pickupCode,
        station,
        productTitle,
        productImage,
        platformStatus: status,
        arrivalAt: pickupCode ? lastTime || checkedAt : 0,
        events,
      });
    }

    const totalPage = Number(body.totalPage || 1);
    if (page >= totalPage) break;
  }

  // Enrich up to 6 active parcels with detailed traces + item info
  let traceBudget = 6;
  for (const entry of listEntries) {
    if (traceBudget <= 0 || entry.platformStatus === 'signed') continue;
    traceBudget--;
    try {
      const detail = await enrichWaybillFromCainiao(session.cookie, entry.waybillNo, {
        fetchImpl,
        now,
        onCookieRefresh: (c) => {
          session.cookie = c;
          onCookieRefresh?.(c);
        },
      });
      if (detail.carrier) entry.carrier ||= detail.carrier;
      if (detail.productTitle && !entry.productTitle) entry.productTitle = detail.productTitle;
      if (detail.productImage && !entry.productImage) entry.productImage = detail.productImage;
      if (detail.events.length) entry.events = detail.events;
    } catch (err) {
      if (err?.code === 'ACCOUNT_EXPIRED') throw err;
      warnings.push('部分菜鸟运单轨迹补查失败，已保留摘要');
    }
  }

  return {
    parcels: listEntries.map(normalizeIncomingRecord),
    refreshedCookie: session.cookie,
    warnings: [...new Set(warnings)],
  };
}

/**
 * Lightweight heartbeat using user-scoped package count MTOP call (fails on dead session).
 */
export async function keepAliveCainiao(cookie, { fetchImpl = fetch, now = Date.now } = {}) {
  let latestCookie = cookie;
  const session = {
    cookie,
    fetchImpl,
    now,
    ua: MOBILE_UA,
    onCookieRefresh: (c) => {
      latestCookie = c;
    },
  };
  try {
    await mtopCall(session, 'mtop.cainiao.lpc.packageservice.user.package.count.query', { appName: 'GUOGUO' });
    return { ok: true, outcome: 'ok', rotatedCookie: latestCookie !== cookie ? latestCookie : '' };
  } catch (err) {
    if (err?.code === 'ACCOUNT_EXPIRED') {
      return { ok: false, outcome: 'auth_expired', error: err.message };
    }
    if (err?.code === 'UPSTREAM_RATE_LIMITED' || err?.code === 'UPSTREAM_BLOCKED') {
      return { ok: false, outcome: 'rate_limited', error: err.message };
    }
    return { ok: false, outcome: 'network_error', error: err?.message || '菜鸟心跳异常' };
  }
}

/**
 * Enrich a waybill with product title, product thumbnail, and trace timeline via MTOP.
 */
export async function enrichWaybillFromCainiao(cookie, mailNo, { fetchImpl = fetch, now = Date.now, onCookieRefresh } = {}) {
  const session = { cookie, fetchImpl, now, ua: MOBILE_UA, onCookieRefresh };
  const parsed = await mtopCall(session, 'mtop.taobao.logisticstracedetailservice.queryalltrace', {
    mailNo,
    appName: 'GUOGUO',
    actor: 'RECEIVER',
    isAccoutOut: true,
    isShowConsignDetail: true,
    ignoreInvalidNode: true,
    isUnique: true,
    isStandard: true,
    isShowItem: true,
    isShowAllDetail: true,
    isShowExpressMan: true,
    isShowDeliveryProgress: true,
    isShowServiceProvider: true,
    isShowStationProxyOrder: true,
  });
  return parseTraceNodes(parsed);
}

function findIdentityCodeRecursive(node, depth = 0) {
  if (depth > 6 || !node) return '';
  if (typeof node === 'string') {
    const trimmed = node.trim();
    return /^[A-Z0-9_-]{6,64}$/i.test(trimmed) ? trimmed : '';
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findIdentityCodeRecursive(item, depth + 1);
      if (hit) return hit;
    }
    return '';
  }
  if (typeof node === 'object') {
    for (const key of ['identityCode', 'code', 'identity']) {
      if (node[key]) {
        const hit = findIdentityCodeRecursive(node[key], depth + 1);
        if (hit) return hit;
      }
    }
    for (const val of Object.values(node)) {
      const hit = findIdentityCodeRecursive(val, depth + 1);
      if (hit) return hit;
    }
  }
  return '';
}

/**
 * Fetch live dynamic Cainiao identity QR code using `mtop.cainiao.nbpickup.identitycode.get`
 * with fallback to `mtop.cainiao.pickup.identity.getIdentityMessage`.
 */
export async function fetchCainiaoIdentityCode(cookie, { fetchImpl = fetch, now = Date.now, onCookieRefresh } = {}) {
  const session = { cookie, fetchImpl, now, ua: MOBILE_UA, onCookieRefresh };
  let code = '';
  let expireSeconds = 600;
  let detail = '';

  try {
    const res = await mtopCall(session, 'mtop.cainiao.nbpickup.identitycode.get', {
      appName: 'GUOGUO',
      verifyVersion: 'V2',
    });
    const model = asObj(res?.data?.model || res?.data?.data?.model || res?.data);
    code = asText(model.identityCode);
    detail = asText(model.fullname || model.stationName);
    const exp = Number(model.expireTime);
    if (Number.isFinite(exp) && exp > 0) expireSeconds = Math.max(60, Math.round(exp > 1e6 ? exp / 1000 : exp));
  } catch (err) {
    if (err?.code === 'ACCOUNT_EXPIRED') throw err;
  }

  if (!code) {
    const res2 = await mtopCall(session, 'mtop.cainiao.pickup.identity.getIdentityMessage', {});
    code = findIdentityCodeRecursive(res2?.data);
    expireSeconds = 300;
  }

  if (!code) {
    throw new CollectorError('UPSTREAM_ERROR', '菜鸟接口未返回有效身份码，请稍后重试');
  }

  const qrDataUrl = await QRCode.toDataURL(code, { width: 280, margin: 1 });
  return {
    platform: 'cainiao',
    code,
    qrDataUrl,
    detail,
    expiresAt: now() + expireSeconds * 1000,
    refreshedCookie: session.cookie,
  };
}
