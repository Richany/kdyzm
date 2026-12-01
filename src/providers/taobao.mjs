import { cleanPickupCode, isFilteredNonParcelOrder, normalizeImageUrl, normalizeTraceEvents, parseTimestampMs } from '../core/models.mjs';
import { CollectorError, MOBILE_UA, mtopCall, normalizeIncomingRecord, withCookies } from './registry.mjs';
import { keepAliveCainiao } from './cainiao.mjs';

const asText = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');
const asList = (v) => (Array.isArray(v) ? v : []);

function extractSsrFields(html) {
  const marker = "__ICE_SUSPENSE_LOADER__']['undefined'] = ";
  const at = html.indexOf(marker);
  if (at < 0) return null;
  const start = html.indexOf('{', at + marker.length);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inString) {
      if (escape) escape = false;
      else if (c === '\\') escape = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try {
        const data = JSON.parse(html.slice(start, i + 1)).result?.data;
        return (data?.newLogistics || data?.logisticsDetailH5)?.fields || null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function stageText(stage) {
  const label = stage?.labelDesc;
  if (Array.isArray(label?.richContent)) return label.richContent.map((r) => asText(r?.text)).join('');
  if (typeof label === 'string') return label;
  return asText(label?.text || stage?.text);
}

function extractCodeFromText(str) {
  const m = String(str || '').match(/(?:取件码|取货码|提货码|自提码)\s*(?:是|为)?\s*[:：]?\s*([A-Za-z0-9][A-Za-z0-9-]{2,15})/);
  return m ? cleanPickupCode(m[1]) : '';
}

function mapTaobaoOrderStatus(order) {
  const tradeStatus = asText(order.tradeStatus || order.extra?.tradeStatus || order.statusInfo?.tradeStatus);
  const statusText = asText(order.statusText || order.statusInfo?.text || order.extra?.statusText || tradeStatus);
  return { tradeStatus, statusText };
}

function extractOrderItems(order) {
  const sub = asList(order.subOrders);
  const title = sub.map((s) => asText(s?.itemInfo?.title || s?.title)).filter(Boolean).join(' / ') || asText(order.title);
  const pic = sub.map((s) => normalizeImageUrl(s?.itemInfo?.pic || s?.pic)).find(Boolean) || '';
  return { title, pic };
}

async function fetchTaobaoDetailParcel(session, bizOrderId, fallbackCode, productTitle, productImage, statusText) {
  const resp = await session.fetchImpl(
    `https://pages-g.m.taobao.com/wow/z/app/mtb/logisticsV2/h5-detail?x-ssr=true&bizOrderId=${encodeURIComponent(bizOrderId)}`,
    {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
      headers: { 'User-Agent': MOBILE_UA, Cookie: session.cookie },
    },
  );
  const nextCookie = withCookies(session.cookie, resp.headers);
  if (nextCookie !== session.cookie) {
    session.cookie = nextCookie;
    session.onCookieRefresh?.(nextCookie);
  }
  if (resp.status === 401) throw new CollectorError('ACCOUNT_EXPIRED', '淘宝登录态已失效');
  if (!resp.ok) return [];

  const html = await resp.text();
  const fields = extractSsrFields(html);
  if (!fields) return [];

  const packages = asList(fields.multiPackages?.packages);
  const baseMail = asText(fields.mailNo || fields.logisticCompany?.mailNo);
  const sources = [...new Map(packages.filter((p) => asText(p?.mailNo)).map((p) => [asText(p.mailNo), { ...p, mailNo: asText(p.mailNo) }])).values()];
  if (baseMail && !sources.some((s) => s.mailNo === baseMail)) sources.push({ mailNo: baseMail });
  if (!sources.length && !fallbackCode) return [];
  if (!sources.length && fallbackCode) sources.push({ mailNo: '' });

  const out = [];
  for (const pkg of sources) {
    const selected = pkg.fields || (pkg.multiStage ? pkg : null) || (!baseMail || pkg.mailNo === baseMail ? fields : {});
    const stages = asList(selected.multiStage).filter((s) => s && typeof s === 'object');
    let pickupCode = '';
    const rawEvents = [];
    for (const stage of stages) {
      const text = stageText(stage);
      const cardCode = cleanPickupCode(stage.cardDesc?.custom?.expressCode?.code);
      if (!pickupCode) pickupCode = cardCode || extractCodeFromText(text);
      const desc = [asText(stage.title), text].filter(Boolean).join('：');
      if (desc) {
        rawEvents.push({
          time: stage.time || stage.date || stage.occurTime || stage.subtitle || '',
          description: desc,
          location: [stage.cardDesc?.title, stage.cardDesc?.subTitle].filter(Boolean).join(' '),
          provider: 'taobao',
        });
      }
    }
    if (!pickupCode && sources.length === 1) pickupCode = fallbackCode;

    const events = normalizeTraceEvents(rawEvents);
    const carrier = asText(pkg.cpName || selected.logisticCompany?.name || fields.logisticCompany?.name || pkg.cpCode);
    const station = asText(stages[0]?.cardDesc?.title || '');

    out.push(
      normalizeIncomingRecord({
        sourceKey: pkg.mailNo ? `${bizOrderId}:${pkg.mailNo}` : `tb_${bizOrderId}`,
        waybillNo: pkg.mailNo,
        carrier,
        pickupCode,
        station,
        productTitle,
        productImage,
        platformStatus: pickupCode ? 'arrived' : /待收货|已发货/.test(statusText) ? 'transit' : 'pending',
        arrivalAt: pickupCode ? events[0]?.time || parseTimestampMs(stages[0]?.time) : 0,
        events,
      }),
    );
  }
  return out;
}

export async function collectTaobao(cookie, { fetchImpl = fetch, now = Date.now, onCookieRefresh, maxPages = 3 } = {}) {
  const session = { cookie, fetchImpl, now, ua: MOBILE_UA, onCookieRefresh };
  const warnings = [];
  const pickupCodes = {};

  // Fetch active wait-confirm pickup codes first
  try {
    const tips = await mtopCall(
      session,
      'mtop.taobao.order.queryboughtlistV2',
      {
        tabCode: 'waitConfirm',
        appVersion: '3.0',
        OrderType: 'OrderList',
        condition: { inner: 1, deviceLevel: 'high', version: '1.0.0', reqFrom: 'tbpc' },
        appName: 'tborder',
        templateConfigVersion: 0,
        forceBoughtlist4: 4,
        page: '1',
      },
      {
        method: 'POST',
        extraParams: {
          jsv: '2.7.2',
          ecode: '1',
          timeout: '8000',
          valueType: 'original',
          ttid: '201200@taobao_iphone_99.99.99',
          needLogin: 'true',
          isHttps: '1',
        },
      },
    );
    for (const [key, cell] of Object.entries(tips?.data || {})) {
      if (key.startsWith('comServiceTips_')) {
        const str = (cell?.fields?.singleLineRiceText || []).map((x) => x.richStr || '').join(' ');
        const code = extractCodeFromText(str);
        if (code) pickupCodes[cell.id || key.slice('comServiceTips_'.length)] = code;
      }
    }
  } catch (err) {
    if (err?.code === 'ACCOUNT_EXPIRED') throw err;
    warnings.push('淘宝取件码提示接口暂不可用，仍继续同步物流');
  }

  const parcels = [];
  const seenOrders = new Set();

  for (let page = 1; page <= maxPages; page++) {
    const res = await mtopCall(session, 'mtop.taobao.order.queryboughtlistv2', {
      tabCode: 'all',
      page: String(page),
      orderType: 'OrderList',
      templateConfigVersion: '0',
      appName: 'tborder',
      appVersion: '3.0',
      condition: '{"version":"1.0.0","appChannel":""}',
      ttid: '201200@taobao_h5_9.18.0',
      requestIdentity: '#t#ip#h5',
    });
    const rawResult = res?.data?.result;
    const inner = typeof rawResult === 'string' ? JSON.parse(rawResult) : rawResult || res?.data;
    const list = asList(inner?.mainOrders);
    if (!list.length) break;

    for (const order of list) {
      const id = asText(order.id || order.orderId);
      if (!id || seenOrders.has(id)) continue;
      seenOrders.add(id);

      const { tradeStatus, statusText } = mapTaobaoOrderStatus(order);
      const { title, pic } = extractOrderItems(order);
      if (isFilteredNonParcelOrder({ tradeStatus, statusText, productTitle: title })) continue;

      const isActive =
        tradeStatus === 'WAIT_BUYER_CONFIRM_GOODS' ||
        tradeStatus === 'WAIT_SELLER_SEND_GOODS' ||
        /待收货|已发货|待发货|运输|派送|待取/.test(statusText);
      if (!isActive) continue;

      if (tradeStatus === 'WAIT_SELLER_SEND_GOODS' && !/发货|待收/.test(statusText)) {
        parcels.push(
          normalizeIncomingRecord({
            sourceKey: `tb_${id}`,
            waybillNo: '',
            carrier: '',
            pickupCode: '',
            station: '',
            productTitle: title,
            productImage: pic,
            platformStatus: 'pending',
            events: [],
          }),
        );
        continue;
      }

      try {
        const items = await fetchTaobaoDetailParcel(session, id, pickupCodes[id] || '', title, pic, statusText);
        if (items.length) parcels.push(...items);
        else {
          parcels.push(
            normalizeIncomingRecord({
              sourceKey: `tb_${id}`,
              waybillNo: '',
              carrier: '',
              pickupCode: pickupCodes[id] || '',
              station: '',
              productTitle: title,
              productImage: pic,
              platformStatus: pickupCodes[id] ? 'arrived' : 'transit',
              events: [],
            }),
          );
        }
      } catch (err) {
        if (err?.code === 'ACCOUNT_EXPIRED') throw err;
        warnings.push('部分淘宝订单物流详情读取失败');
      }
    }
  }

  return { parcels, refreshedCookie: session.cookie, warnings: [...new Set(warnings)] };
}

/**
 * Reuse user-scoped Cainiao MTOP package count as lightweight Taobao heartbeat + token rotation.
 */
export async function keepAliveTaobao(cookie, opts = {}) {
  return keepAliveCainiao(cookie, opts);
}
