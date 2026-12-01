export const STATUS_RANK = Object.freeze({
  pending: 1,
  transit: 2,
  delivering: 3,
  arrived: 4,
  signed: 5,
  picked: 6,
});

const ARRIVAL_RE = /(?:待取件|待领取|待自提|请凭取件码|取件码[:：\s]*[0-9A-Za-z-]{2,}|已放入.{0,12}(?:快递柜|丰巢|蜂巢|兔喜|菜鸟|驿站|代收点)|已到达.{0,16}(?:驿站|代收点|快递柜|自提点|服务站|便利店)|已暂存|请到.{0,16}(?:取件|领取)|到达代收点)/u;
const SIGNED_RE = /(?:本人签收|已签收|门卫签收|家人签收|同事签收|前台签收|他人代收|已取件|已完成取件|取件成功|签收人)/u;
const STATION_PROXY_SIGNED_RE = /(?:驿站代收|快递柜代收|代收点代收|已由.{0,16}(?:驿站|代收点|快递柜|丰巢|兔喜).{0,6}代收|已放入.{0,12}(?:驿站|快递柜).{0,6}签收)/u;
const DELIVERING_RE = /(?:正在派送|派送中|正在投递|投递中|派件中|派件员|快递员.{0,12}(?:派送|电话))/u;
const TRANSIT_RE = /(?:已揽收|揽件|发往|到达|离开|分拨中心|转运中心|集散中心|运输中|正在运往|已发货)/u;
const EXCEPTION_RE = /(?:拒收|退回|疑难|异常|丢失|破损|超时未取|退件|无法派送|地址不详|联系不上收件人)/u;

/**
 * Derive normalized parcel lifecycle status and exception flag.
 *
 * Precedence rules:
 * 1. Manual user confirmation (`picked === true`) always wins ('picked').
 * 2. Active pickup code at a station/locker keeps status as 'arrived' even if
 *    an e-commerce platform says "驿站代收/已签收".
 * 3. Otherwise derive from latest trace event, falling back to platformStatus.
 */
export function deriveParcelStatus({
  platformStatus = '',
  events = [],
  pickupCode = '',
  picked = false,
  hasActiveStationCode = false,
  currentStatus = 'pending',
  exceptionHint = false,
} = {}) {
  const hasCode = Boolean(String(pickupCode || '').trim());
  const latestDesc = Array.isArray(events) && events[0]?.description ? String(events[0].description) : '';
  const anyException = Boolean(exceptionHint) || (latestDesc ? EXCEPTION_RE.test(latestDesc) : false);

  if (picked) {
    return { status: 'picked', exception: anyException };
  }
  if (hasActiveStationCode && hasCode) {
    return { status: 'arrived', exception: anyException };
  }

  let derived = '';
  if (latestDesc) {
    if (STATION_PROXY_SIGNED_RE.test(latestDesc) && hasCode) {
      derived = 'arrived';
    } else if (SIGNED_RE.test(latestDesc)) {
      derived = 'signed';
    } else if (ARRIVAL_RE.test(latestDesc)) {
      derived = 'arrived';
    } else if (DELIVERING_RE.test(latestDesc)) {
      derived = 'delivering';
    } else if (TRANSIT_RE.test(latestDesc)) {
      derived = 'transit';
    }
  }

  const normalizedPlatform = STATUS_RANK[platformStatus] ? platformStatus : '';
  if (!derived) {
    derived = normalizedPlatform || (hasCode ? 'arrived' : events.length ? 'transit' : 'pending');
  }

  // If platform explicitly reports arrived or code exists and event is ambiguous
  if (hasCode && STATUS_RANK[derived] < STATUS_RANK.arrived) {
    derived = 'arrived';
  }

  // Monotonic progression unless reverting a false 'signed' when station code is active (handled above)
  const currentRank = STATUS_RANK[currentStatus] || 0;
  const derivedRank = STATUS_RANK[derived] || 1;
  if (currentRank > derivedRank && currentStatus !== 'picked') {
    return { status: currentStatus, exception: anyException };
  }

  return { status: derived, exception: anyException };
}

/**
 * True if status represents an uncompleted / active delivery (`pending`, `transit`, `delivering`, `arrived`).
 */
export function isActiveParcelStatus(status) {
  return ['pending', 'transit', 'delivering', 'arrived'].includes(status);
}
