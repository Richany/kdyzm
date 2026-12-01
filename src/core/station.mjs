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
