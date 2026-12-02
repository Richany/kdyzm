const PLACEHOLDER_CODES = new Set([
  'needsms',
  'need_sms',
  '-1',
  '0',
  'null',
  'none',
  'undefined',
  'true',
  'false',
  'n/a',
  'na',
]);

const NON_PARCEL_KEYWORDS = [
  '秒送',
  '外卖',
  '小时达',
  '闪送',
  '跑腿',
  '同城急送',
  '充值',
  '话费',
  '流量包',
  '虚拟商品',
  '自动发货',
  '电子卡',
  '礼品卡',
  '视频会员',
  '游戏点卡',
];

const CANCELED_STATUS_KEYWORDS = ['已取消', '交易关闭', '已退款', '待付款', '等待买家付款', '未支付', '已作废'];

export const PRIORITY_PRODUCT_PLATFORMS = ['taobao', 'jd', 'pdd', 'cainiao', 'mi', 'fengchao', 'sms', 'manual'];
export const PRIORITY_PICKUP_PLATFORMS = ['cainiao', 'fengchao', 'pdd', 'mi', 'sms', 'manual', 'taobao', 'jd'];

/**
 * Normalize image URLs: convert protocol-relative `//...` to `https://...`, reject unsafe schemes.
 */
export function normalizeImageUrl(url) {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return '';
}

/**
 * Clean a pickup code and reject known platform placeholder tokens like `needsms`, `-1`, `null`.
 */
export function cleanPickupCode(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  const cleaned = String(raw)
    .normalize('NFKC')
    .replace(/[－—–]+/gu, '-')
    .replace(/^[:：\s]+|[。，,；;\s]+$/gu, '')
    .trim();
  if (!cleaned) return '';
  if (PLACEHOLDER_CODES.has(cleaned.toLowerCase())) return '';
  if (cleaned.length > 32) return '';
  return cleaned;
}

/**
 * Return true if an order represents non-express items (food delivery, flash delivery, virtual goods, canceled/unpaid).
 */
export function isFilteredNonParcelOrder(order = {}) {
  const statusText = [order.tradeStatus, order.orderStatus, order.statusText, order.orderStatusPrompt]
    .filter(Boolean)
    .join(' ');
  if (CANCELED_STATUS_KEYWORDS.some((kw) => statusText.includes(kw))) return true;
  if (order.isVirtual === true || order.isInstantDelivery === true) return true;
  const titleText = [
    order.productTitle,
    order.title,
    order.orderTypeName,
    order.deliveryTypeName,
    statusText,
  ]
    .filter(Boolean)
    .join(' ');
  return NON_PARCEL_KEYWORDS.some((kw) => titleText.includes(kw));
}

/**
 * Parse a timestamp (ms, sec, or CN/ISO string) into epoch milliseconds, or 0 if invalid.
 */
export function parseTimestampMs(value) {
  if (!value) return 0;
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value <= 0) return 0;
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }
  const s = String(value).trim();
  if (!s) return 0;
  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s);
    return n < 1e11 ? n * 1000 : n;
  }
  const normalized = s
    .replace(/年/g, '-')
    .replace(/月/g, '-')
    .replace(/日/g, '')
    .replace(/\//g, '-')
    .trim();
  // Interpret naive `YYYY-MM-DD HH:mm[:ss]` as China Standard Time (+08:00) so server TZ never skews dates.
  const naive = normalized.match(/^(\d{4}-\d{1,2}-\d{1,2})[T ](\d{1,2}:\d{2}(?::\d{2})?)$/);
  if (naive) {
    const [, datePart, timePart] = naive;
    const [y, m, d] = datePart.split('-').map((x) => x.padStart(2, '0'));
    const [hh, mm, ss = '00'] = timePart.split(':').map((x) => x.padStart(2, '0'));
    const parsed = Date.parse(`${y}-${m}-${d}T${hh}:${mm}:${ss}+08:00`);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}

const NOISE_TRACE_RE = /^快递状态已更新[，,。\s]*(?:点击查看[>》]*)?$/u;

/**
 * Return true if a trace description is a generic UI placeholder with no real logistics content.
 */
export function isNoiseTraceDescription(description) {
  const s = String(description || '').trim();
  return !s || NOISE_TRACE_RE.test(s);
}

/**
 * Normalize, deduplicate, and sort trace events newest-first (capped at 100 items).
 */
export function normalizeTraceEvents(events = []) {
  if (!Array.isArray(events)) return [];
  const seen = new Map();
  for (const raw of events) {
    if (!raw || typeof raw !== 'object') continue;
    const description = String(raw.description || raw.desc || raw.context || '').trim().slice(0, 600);
    if (isNoiseTraceDescription(description)) continue;
    const timeText = String(raw.timeText || raw.timeStr || (typeof raw.time === 'string' ? raw.time : '') || '').trim().slice(0, 80);
    const time = parseTimestampMs(raw.time) || parseTimestampMs(timeText) || 0;
    const location = String(raw.location || '').trim().slice(0, 120);
    const provider = String(raw.provider || '').trim().slice(0, 32);
    const descKey = description.replace(/\s+/g, '');
    const key = `${time || timeText}::${descKey}`;
    const existing = seen.get(key);
    if (!existing || (!existing.provider && provider) || (!existing.time && time)) {
      seen.set(key, {
        time,
        timeText: timeText || (time ? new Date(time).toISOString() : ''),
        description,
        location,
        provider,
      });
    }
  }
  return [...seen.values()]
    .sort((a, b) => (b.time || 0) - (a.time || 0))
    .slice(0, 100);
}
