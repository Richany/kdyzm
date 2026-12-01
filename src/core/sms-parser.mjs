import { cleanPickupCode } from './models.mjs';
import { cleanStationName, isGenericStation } from './station.mjs';

const COMPANY_WORDS = [
  [/顺丰|丰声|SFExpress|SF\s*速运/iu, '顺丰速运'],
  [/京东|京尊达/u, '京东物流'],
  [/圆通/u, '圆通速递'],
  [/中通/u, '中通快递'],
  [/韵达/u, '韵达速递'],
  [/申通/u, '申通快递'],
  [/极兔|J&T/iu, '极兔速递'],
  [/德邦/u, '德邦快递'],
  [/邮政|EMS|中国邮政/iu, 'EMS'],
  [/百世|汇通/u, '百世快递'],
  [/宅急送/u, '宅急送'],
  [/丰巢/u, '丰巢'],
  [/菜鸟/u, '菜鸟驿站'],
  [/兔喜/u, '兔喜生活'],
  [/多多买菜|多多驿站/u, '多多驿站'],
];

const PREFIX_MAIL_PATTERNS = [
  [/\b(SF\d{10,16})\b/i, '顺丰速运'],
  [/\b(JDV?[A-Z0-9]{9,18})\b/i, '京东物流'],
  [/\b(YT\d{10,16})\b/i, '圆通速递'],
  [/\b(JT\d{10,16})\b/i, '极兔速递'],
  [/\b(DPK[A-Z0-9]{8,16})\b/i, '德邦快递'],
  [/\b([A-Z]{2}\d{9}[A-Z]{2})\b/, 'EMS'],
  [/\b(YD\d{10,16})\b/i, '韵达速递'],
  [/\b(STO\d{10,16})\b/i, '申通快递'],
  [/\b(ZT\d{10,16})\b/i, '中通快递'],
];

const LABELED_MAIL_RE = /(?:运单号|快递单号|单号)[:：\s]*([A-Z0-9]{8,24})/iu;

const CODE_PATTERNS = [
  /(?:取件码|提货码|取货码|自提码|取件凭证|领取码)[:：\s]*([0-9A-Za-z][0-9A-Za-z-]{2,15})(?![0-9A-Za-z])/iu,
  /凭[:：\s]*([0-9A-Za-z]{4,10}(?:-[0-9A-Za-z]{1,6}){0,3})(?=[到至去，,。\s])/iu,
  /(?:^|[^\d-])(\d{1,3}-\d{1,3}-\d{3,6})(?=\s*[到至去，,。\s]|$)/u,
  /(?:柜|格口|箱)[:：\s]*([0-9A-Za-z-]{3,10})(?![0-9A-Za-z])/iu,
  /(?:密码|开柜码)[:：\s]*([0-9]{4,8})(?![0-9])/u,
];

const TAIL_PATTERNS = [
  /手机尾号\s*(\d{4})(?!\d)/u,
  /尾号\s*(\d{4})(?!\d)/u,
  /[（(](\d{4})[)）]\s*(?:的|取件|包裹)/u,
];

const STATION_PATTERNS = [
  [/[到至]\s*([^\s，,。；;、]{2,32}?)\s*(?:取|领取|自取)/u, 6],
  [/(?:存放至|放至|放置于|已放[到入]|已到达|已送达|已存入)\s*([^\s，,。；;]{2,32})/u, 5],
  [/(?:位置|地址|网点|驿站)[:：]\s*([^\s，,。；;]{2,40})/u, 4],
  [/(?:已到|到达|已至)\s*([\u4e00-\u9fa5A-Za-z0-9()（）]{2,26}(?:驿站|快递柜|自提点|快递超市|便利店|服务站|代收点|丰巢柜|兔喜|店))/u, 4],
  [/([\u4e00-\u9fa5A-Za-z0-9()（）]{2,26}(?:驿站|快递柜|自提点|快递超市|服务站|代收点|兔喜|丰巢柜))/u, 3],
];

const STATION_JUNK_RE = /(?:如遇|请联系|联系|客服|热线|投诉|咨询|致电|电话|短信|退订|回复|截图|问题|请勿|注意|温馨|谢谢|官方|营业时间|工作时间|自取请|取件请|凭码|凭取件|退回)/u;

function toHalfWidth(str) {
  return String(str || '')
    .normalize('NFKC')
    .replace(/[－—–]+/g, '-');
}

function isNoiseCandidate(v) {
  const s = v.trim();
  if (!s) return true;
  if (/^1[3-9]\d{9}$/.test(s)) return true; // Bare 11-digit mobile phone
  if (/^\d{1,2}:\d{2}$/.test(s)) return true;
  if (/^\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?$/.test(s)) return true;
  if (/^\d+$/.test(s) && s.length <= 3) return true;
  return false;
}

function bestStation(text) {
  let best = '';
  let bestScore = -999;
  for (const [re, baseScore] of STATION_PATTERNS) {
    const match = text.match(re);
    if (!match?.[1]) continue;
    const cand = cleanStationName(match[1]);
    if (!cand || STATION_JUNK_RE.test(cand)) continue;
    let score = baseScore;
    if (!isGenericStation(cand)) score += 3;
    if (/(?:驿站|快递柜|自提点|超市|服务站|代收点|柜|兔喜)/u.test(cand)) score += 2;
    if (score > bestScore) {
      bestScore = score;
      best = cand;
    }
  }
  return best;
}

/**
 * Parse a pickup SMS or clipboard tracking snippet into structured parcel fields.
 * Rejects bare phone numbers and timestamps so unrelated clipboard content isn't misimported.
 */
export function parsePickupSms(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) {
    return { pickupCode: '', station: '', carrier: '', waybillNo: '', phoneTail: '', isEmpty: true };
  }
  const text = toHalfWidth(raw);

  // Extract company name from text
  let carrier = '';
  for (const [re, name] of COMPANY_WORDS) {
    if (re.test(text)) {
      carrier = name;
      break;
    }
  }

  // Extract tracking number (prefixed or explicitly labeled; never bare 11-digit phone numbers)
  let waybillNo = '';
  for (const [re, comp] of PREFIX_MAIL_PATTERNS) {
    const m = text.match(re);
    if (m?.[1]) {
      waybillNo = m[1].toUpperCase();
      if (!carrier) carrier = comp;
      break;
    }
  }
  if (!waybillNo) {
    const labeled = text.match(LABELED_MAIL_RE);
    if (labeled?.[1] && !isNoiseCandidate(labeled[1])) {
      waybillNo = labeled[1].toUpperCase();
    }
  }

  // Extract pickup code
  let pickupCode = '';
  for (const re of CODE_PATTERNS) {
    const m = text.match(re);
    if (m?.[1]) {
      const cleaned = cleanPickupCode(m[1]);
      if (cleaned && !isNoiseCandidate(cleaned) && cleaned !== waybillNo) {
        pickupCode = cleaned;
        break;
      }
    }
  }

  // Extract phone tail
  let phoneTail = '';
  for (const re of TAIL_PATTERNS) {
    const m = text.match(re);
    if (m?.[1]) {
      phoneTail = m[1];
      break;
    }
  }

  const station = bestStation(text);
  const isEmpty = !pickupCode && !waybillNo && !station;

  return {
    pickupCode,
    station,
    carrier,
    waybillNo,
    phoneTail,
    isEmpty,
  };
}
