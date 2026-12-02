const CARRIER_PATTERNS = [
  [/中通|^ZTO(?:EXPRESS)?$/i, 'ZTO', '中通快递'],
  [/圆通|^YTO(?:EXPRESS)?$/i, 'YTO', '圆通速递'],
  [/申通|^STO(?:EXPRESS)?$/i, 'STO', '申通快递'],
  [/顺丰|丰声|^SF(?:EXPRESS)?$/i, 'SF', '顺丰速运'],
  [/韵达|^YUNDA(?:EXPRESS)?$/i, 'YUNDA', '韵达速递'],
  [/极兔|J&T|^JT(?:S?D)?(?:EXPRESS)?$/i, 'JTSD', '极兔速递'],
  [/邮政快递包裹|^YZPY$/i, 'YZPY', '邮政快递包裹'],
  [/中国邮政|邮政速递|^EMS$/i, 'EMS', 'EMS'],
  [/邮政/i, 'EMS', 'EMS'],
  [/京东|京尊达|^JD(?:EXPRESS|WL)?$/i, 'JD', '京东物流'],
  [/百世|汇通|^HTKY(?:EXPRESS)?$/i, 'HTKY', '百世快递'],
  [/德邦|^DB(?:KD)?(?:EXPRESS)?$|^DOP$/i, 'DBKD', '德邦快递'],
  [/丹鸟|^DN(?:WL)?$/i, 'DN', '丹鸟物流'],
  [/跨越|^KYE$/i, 'KYE', '跨越速运'],
  [/安能|^ANE$/i, 'ANE', '安能物流'],
  [/宅急送|^ZJS$/i, 'ZJS', '宅急送'],
  [/天天|^TTKDEX$/i, 'TTKD', '天天快递'],
  [/菜鸟|^CAINIAO$/i, 'CAINIAO', '菜鸟驿站'],
  [/丰巢|^FENGCHAO$|^FC$/i, 'FENGCHAO', '丰巢'],
];

const KEY_TO_NAME = Object.fromEntries(CARRIER_PATTERNS.map(([, key, name]) => [key, name]));
const GENERIC_CARRIER_RE = /^(?:快递|物流|快递公司|物流公司|其他|其它|其他快递|其它快递|未知|未知快递|未知物流|UNKNOWN|OTHER|EXPRESS|暂无)$/iu;

const WAYBILL_PREFIXES = [
  [/^SF\d{10,16}$/, 'SF'],
  [/^JDV?[A-Z0-9]{9,18}$/, 'JD'],
  [/^YT\d{10,16}$/, 'YTO'],
  [/^JT\d{10,16}$/, 'JTSD'],
  [/^DPK[A-Z0-9]{8,16}$/, 'DBKD'],
  [/^STO\d{10,16}$/, 'STO'],
  [/^YD\d{10,16}$/, 'YUNDA'],
  [/^ZT\d{10,16}$/, 'ZTO'],
  [/^[A-Z]{2}\d{9}[A-Z]{2}$/, 'EMS'],
];

/**
 * Normalize a waybill / tracking number into uppercase ASCII without spaces.
 */
export function normalizeWaybill(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  return String(raw)
    .normalize('NFKC')
    .replace(/[\s\u00A0]+/gu, '')
    .replace(/[－—–]+/gu, '-')
    .toUpperCase()
    .trim();
}

/**
 * Resolve a raw carrier name/code into a canonical short key (e.g. 'ZTO', 'SF'), or ''.
 */
export function carrierKey(raw) {
  const s = String(raw || '').normalize('NFKC').trim();
  if (!s || GENERIC_CARRIER_RE.test(s)) return '';
  if (/(?:代收点|快递超市|驿站|快递柜|自提柜|兔喜)$/u.test(s)) {
    return '';
  }
  const compact = s.toUpperCase().replace(/[\s._-]+/gu, '');
  for (const [pattern, key] of CARRIER_PATTERNS) {
    if (pattern.test(compact) || pattern.test(s)) return key;
  }
  return compact.slice(0, 24);
}

/**
 * Convert a carrier key or raw name into a clean Chinese display name.
 */
export function carrierDisplayName(keyOrRaw, fallbackRaw = '') {
  const k = carrierKey(keyOrRaw);
  if (k && KEY_TO_NAME[k]) return KEY_TO_NAME[k];
  const raw = String(fallbackRaw || keyOrRaw || '').normalize('NFKC').trim();
  if (!raw || GENERIC_CARRIER_RE.test(raw)) return '快递';
  return raw;
}

/**
 * Normalize raw carrier label + optional waybill fallback into `{ carrierKey, carrierName }`.
 */
export function normalizeCarrier(raw, waybillNo = '') {
  const keyFromRaw = carrierKey(raw);
  if (keyFromRaw) {
    return {
      carrierKey: keyFromRaw,
      carrierName: carrierDisplayName(keyFromRaw, raw),
    };
  }
  const inferred = inferCarrierFromWaybill(waybillNo);
  if (inferred) {
    return {
      carrierKey: inferred,
      carrierName: carrierDisplayName(inferred),
    };
  }
  const clean = String(raw || '').normalize('NFKC').trim();
  return {
    carrierKey: '',
    carrierName: clean && !GENERIC_CARRIER_RE.test(clean) ? clean : '',
  };
}

/**
 * Infer a canonical carrier key from well-known tracking number prefixes.
 */
export function inferCarrierFromWaybill(waybillNo) {
  const norm = normalizeWaybill(waybillNo).replace(/\*+/g, '');
  if (!norm || norm.length < 8) return '';
  for (const [re, key] of WAYBILL_PREFIXES) {
    if (re.test(norm)) return key;
  }
  return '';
}

/**
 * Return true if `raw` looks like a pure numeric order ID (e.g. JD order ID `3699460000747704`
 * reported by aggregators instead of `JD027...`).
 */
export function isPureNumericOrderId(raw) {
  const norm = normalizeWaybill(raw);
  return /^\d{10,18}$/.test(norm);
}

/**
 * Extract cross-channel alias identifiers embedded in structured `sourceKey` values
 * (such as `jd_<orderId>_<waybillNo>`).
 */
export function extractEmbeddedAltWaybills(sourceKey = '') {
  const raw = String(sourceKey || '').trim();
  if (!raw) return [];
  const jdMatch = raw.match(/^jd_(\d{10,18})(?:_([A-Za-z0-9-]+))?$/i);
  if (jdMatch) {
    return [jdMatch[1], jdMatch[2]].map(normalizeWaybill).filter(Boolean);
  }
  return [];
}

/**
 * Choose the higher-quality primary waybill between two candidates:
 * unmasked beats masked, and carrier-prefixed tracking numbers (like `JD027...`)
 * beat pure-digit order IDs (like `3699460000747704`).
 */
export function preferPrimaryWaybill(rawA, rawB) {
  const a = normalizeWaybill(rawA);
  const b = normalizeWaybill(rawB);
  if (!a) return b;
  if (!b) return a;
  const aMasked = a.includes('*');
  const bMasked = b.includes('*');
  if (aMasked !== bMasked) return aMasked ? b : a;
  if (!aMasked && !bMasked) {
    const aCarrier = Boolean(inferCarrierFromWaybill(a));
    const bCarrier = Boolean(inferCarrierFromWaybill(b));
    if (aCarrier !== bCarrier) return aCarrier ? a : b;
    const aNum = isPureNumericOrderId(a);
    const bNum = isPureNumericOrderId(b);
    if (aNum !== bNum) return aNum ? b : a;
  }
  return a;
}
