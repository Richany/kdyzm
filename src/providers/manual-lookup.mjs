import { parseTraceNodes, enrichWaybillFromCainiao } from './cainiao.mjs';
import { MOBILE_UA, mtopCall, normalizeIncomingRecord } from './registry.mjs';

const VALID_WAYBILL = /^[A-Za-z0-9-]{6,40}$/;

/**
 * Query logistics trace without login via Cainiao/Taobao MTOP public trace gateway,
 * plus optional product title/image enrichment when a valid Cainiao/Taobao cookie is passed.
 */
export async function lookupWaybillPublic(mailNoInput, { cookie = '', fetchImpl = fetch, now = Date.now } = {}) {
  const mailNo = String(mailNoInput || '').trim().toUpperCase();
  if (!VALID_WAYBILL.test(mailNo)) {
    throw new Error('运单号格式无效');
  }

  // Try logged-in enrichment first when caller provides an active Cainiao/Taobao cookie
  if (cookie) {
    try {
      const enriched = await enrichWaybillFromCainiao(cookie, mailNo, { fetchImpl, now });
      if (enriched.events.length || enriched.productTitle) {
        return normalizeIncomingRecord({
          waybillNo: mailNo,
          carrier: enriched.carrier,
          productTitle: enriched.productTitle,
          productImage: enriched.productImage,
          events: enriched.events,
          platformStatus: enriched.events.length ? 'transit' : 'pending',
        });
      }
    } catch {
      // Fall back to anonymous MTOP public route
    }
  }

  const session = { cookie: '', fetchImpl, now, ua: MOBILE_UA };
  let parsed = null;

  try {
    const primary = await mtopCall(session, 'mtop.cainiao.logisticsdetail.packages.pid.orderCode.mailNo.get', { mailNo });
    parsed = parseTraceNodes(primary);
  } catch {
    // Fallback to queryCpByMailNo + queryalltrace
  }

  if (!parsed || !parsed.events.length) {
    let cpCode = '';
    try {
      const cpRes = await mtopCall(session, 'mtop.taobao.logisticsDetailTraceQueryService.queryCpByMailNo', { mailNo });
      const first = Array.isArray(cpRes?.data?.result) ? cpRes.data.result[0] : null;
      cpCode = first?.tpCode || first?.cpCode || '';
    } catch {
      // Continue without cpCode
    }

    const traceRes = await mtopCall(session, 'mtop.taobao.logisticstracedetailservice.queryalltrace', {
      mailNo,
      cpCode,
      actor: 'RECEIVER',
      isShowAllDetail: true,
      isShowExceptionDetail: true,
      isShowExpressMan: true,
      isShowConsignDetail: true,
      isShowDeliveryProgress: true,
      isShowStationProxyOrder: true,
      isShowServiceProvider: true,
      isStandard: true,
      isUnique: true,
      ignoreInvalidNode: true,
    });
    const fallback = parseTraceNodes(traceRes);
    parsed = {
      carrier: fallback.carrier || parsed?.carrier || '',
      events: fallback.events.length ? fallback.events : parsed?.events || [],
      productTitle: fallback.productTitle || parsed?.productTitle || '',
      productImage: fallback.productImage || parsed?.productImage || '',
    };
  }

  return normalizeIncomingRecord({
    waybillNo: mailNo,
    carrier: parsed.carrier,
    productTitle: parsed.productTitle,
    productImage: parsed.productImage,
    events: parsed.events,
    platformStatus: parsed.events.length ? 'transit' : 'pending',
  });
}
