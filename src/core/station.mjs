const GENERIC_STATION_RE = /^(?:驿站|自提点|快递柜|自提柜|快递超市|便利店|代收点|柜|快递驿站|快递点|服务点|菜鸟驿站|丰巢快递柜|多多买菜代收点)$/u;
const STRIP_PREFIX_RE = /^(?:(?:您的|你的)?(?:包裹|快件|快递|订单)?(?:已经|已)?(?:到达|送到|存放至|放至|放置于|送达|存入|寄存在|滞留于|到了|到)\s*)+/u;
const STRIP_SUFFIX_RE = /(?:等待取件|请及时取件|请尽快领取|请凭.+取件)$/u;

/**
 * Clean a raw pickup station / locker name, removing verb prefixes and punctuation clutter.
 */
export function cleanStationName(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .replace(STRIP_PREFIX_RE, '')
    .replace(STRIP_SUFFIX_RE, '')
    .replace(/^[:：，,。\s]+|[:：，,。；;\s]+$/gu, '')
    .trim();
  if (s.length < 2) return '';
  return s.slice(0, 120);
}

/**
 * Return true if the station name is too generic (e.g. just "驿站" or "快递柜").
 */
export function isGenericStation(raw) {
  const cleaned = cleanStationName(raw);
  return !cleaned || GENERIC_STATION_RE.test(cleaned);
}

/**
 * Pick the more informative station name between an existing and incoming value.
 */
export function pickBetterStation(existing, incoming, preferIncoming = false) {
  const a = cleanStationName(existing);
  const b = cleanStationName(incoming);
  if (!a) return b;
  if (!b) return a;
  if (isGenericStation(a) && !isGenericStation(b)) return b;
  if (!isGenericStation(a) && isGenericStation(b)) return a;
  if (preferIncoming) return b;
  return b.length > a.length + 2 ? b : a;
}

/**
 * Resolve user-defined station aliases (substring or regex-safe literal match).
 *
 * @param {string} station
 * @param {Array<{ pattern: string, displayName: string }>} aliases
 * @returns {string}
 */
export function applyStationAliases(station, aliases = []) {
  const cleaned = cleanStationName(station);
  if (!cleaned || !Array.isArray(aliases) || aliases.length === 0) return cleaned;
  for (const rule of aliases) {
    if (!rule || typeof rule.pattern !== 'string' || typeof rule.displayName !== 'string') continue;
    const pat = rule.pattern.trim();
    const target = rule.displayName.trim();
    if (!pat || !target) continue;
    if (cleaned.includes(pat) || cleaned.toLowerCase() === pat.toLowerCase()) {
      return target;
    }
  }
  return cleaned;
}

const TRANSIT_HUB_RE = /(?:转运中心|分拨中心|集散中心|处理中心|中转场|营业部|分拣中心|网点)$/u;
const PICKUP_STATION_KEYWORD_RE = /(?:服务站|驿站|快递柜|自提柜|代收点|快递超市|快递点|自提点|妈妈驿站|兔喜|菜鸟|丰巢|蜂巢|便民店|便利店|超市)/u;

/**
 * Conservatively extract a pickup station / locker name from trace events when the
 * upstream API left `station` blank (e.g. JD `"在京东【利辛县巩店镇服务站】投递完成，请上门提货"`).
 * Never extracts generic hubs such as `"xx转运中心"`.
 */
export function extractStationFromTrace(events = []) {
  if (!Array.isArray(events) || events.length === 0) return '';
  for (const ev of events.slice(0, 5)) {
    const desc = String(ev?.description || '').trim();
    if (!desc) continue;
    const candidates = [];
    const mJd = desc.match(/在(?:京东|菜鸟|丰巢|快递)?[【\[]([^】\]]{2,40})[】\]](?:投递完成|暂存|待取|等待|自提)/u);
    if (mJd?.[1]) candidates.push(mJd[1]);
    const mPut = desc.match(/(?:已放入|存放至|投递至|投递到|派送至|暂存至?|寄存在|送达至?)[【\[]([^】\]]{2,40})[】\]]/u);
    if (mPut?.[1]) candidates.push(mPut[1]);
    const mExplicit = desc.match(/[【\[]([^】\]]{2,40})[】\]]/u);
    if (mExplicit?.[1] && PICKUP_STATION_KEYWORD_RE.test(mExplicit[1])) {
      candidates.push(mExplicit[1]);
    }
    for (const raw of candidates) {
      const cleaned = cleanStationName(raw);
      if (!cleaned || isGenericStation(cleaned) || TRANSIT_HUB_RE.test(cleaned)) continue;
      return cleaned;
    }
  }
  return '';
}
