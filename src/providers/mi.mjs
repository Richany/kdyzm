import { createCipheriv, createDecipheriv, createHash, randomUUID } from 'node:crypto';
import { cleanPickupCode, normalizeTraceEvents, parseTimestampMs } from '../core/models.mjs';
import { fail, hash } from '../store/crypto.mjs';
import { CollectorError, normalizeIncomingRecord } from './registry.mjs';

const MI_HOST = 'https://verca.xpa.assistant.miui.com';
const MI_AES_KEY = Buffer.from('d101b17c77ff93cs', 'utf8');
const MI_SALT = '77eb2e8a5755abd016c0d69ba74b219c';
const MI_VERSION = 25000031;
export const MI_LOGIN_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const MI_FALLBACK_LOGIN_URL = 'https://account.xiaomi.com/fe/service/identity/authStart?sid=assistant';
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

export function miAesEncrypt(plainText) {
  const cipher = createCipheriv('aes-128-ecb', MI_AES_KEY, null);
  return Buffer.concat([cipher.update(String(plainText), 'utf8'), cipher.final()]).toString('base64');
}

export function miAesDecrypt(base64Text) {
  const decipher = createDecipheriv('aes-128-ecb', MI_AES_KEY, null);
  return Buffer.concat([decipher.update(Buffer.from(String(base64Text), 'base64')), decipher.final()]).toString('utf8');
}

const sha1HexUpper = (text) => createHash('sha1').update(text, 'utf8').digest('hex').toUpperCase();
const sha1Base64 = (text) => createHash('sha1').update(text, 'utf8').digest('base64');

export function maskMiPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length === 11 ? `${digits.slice(0, 3)}****${digits.slice(-4)}` : '已绑定手机号';
}

export function phoneId(phone) {
  return hash(`mi-phone:${String(phone || '').replace(/\D/g, '')}`).slice(0, 16);
}

export function parseMiCredential(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const p = JSON.parse(raw);
    if (p && typeof p.token === 'string' && p.token.trim() && typeof p.cUserId === 'string' && p.cUserId.trim()) {
      const phones = Array.isArray(p.phones)
        ? [...new Set(p.phones.map((x) => String(x).replace(/\D/g, '')).filter((x) => /^1\d{10}$/.test(x)))].sort()
        : [];
      return {
        token: p.token.trim(),
        cUserId: p.cUserId.trim(),
        phones,
        passToken: asText(p.passToken),
        userId: asText(p.userId),
        deviceId: asText(p.deviceId),
      };
    }
  } catch {
    // Non-JSON
  }
  return null;
}

export function serializeMiCredential({ token, cUserId, phones = [], passToken = '', userId = '', deviceId = '' }) {
  const cleanPhones = [...new Set(phones.map((p) => String(p).replace(/\D/g, '')).filter((p) => /^1\d{10}$/.test(p)))].sort();
  return JSON.stringify({
    token: String(token).trim(),
    cUserId: String(cUserId).trim(),
    phones: cleanPhones,
    ...(passToken ? { passToken: String(passToken).trim() } : {}),
    ...(userId ? { userId: String(userId).trim() } : {}),
    ...(deviceId ? { deviceId: String(deviceId).trim() } : {}),
  });
}

export async function miResolveLoginUrl({ fetchImpl = fetch } = {}) {
  try {
    const resp = await fetchImpl('https://account.xiaomi.com/pass/serviceLogin?sid=assistant&_json=true', {
      method: 'GET',
      signal: AbortSignal.timeout(15_000),
      headers: { 'User-Agent': MI_LOGIN_UA },
    });
    const text = await resp.text();
    const start = text.indexOf('{');
    if (start >= 0) {
      const json = JSON.parse(text.slice(start));
      if (typeof json.location === 'string') {
        const parsed = new URL(json.location);
        if (parsed.protocol === 'https:' && /(?:^|\.)(?:xiaomi\.com|mi\.com|miui\.com)$/i.test(parsed.hostname)) {
          return parsed.toString();
        }
      }
    }
  } catch {
    // Fall back
  }
  return MI_FALLBACK_LOGIN_URL;
}

function cookieMatchesDomain(cookieDomain, suffix) {
  const normalized = String(cookieDomain || '').toLowerCase().replace(/^\./, '');
  return normalized === suffix || normalized.endsWith(`.${suffix}`);
}

export function extractDirectMiCookies(cookies = []) {
  const valid = cookies.filter((c) => c?.name && c?.value && (!c.expires || c.expires <= 0 || c.expires * 1000 > Date.now()));
  const assistant = valid.filter((c) => cookieMatchesDomain(c.domain, 'assistant.miui.com'));
  const account = valid.filter((c) => cookieMatchesDomain(c.domain, 'xiaomi.com') || cookieMatchesDomain(c.domain, 'mi.com'));

  const token = assistant.find((c) => c.name === 'serviceToken' || c.name === 'assistant_serviceToken')?.value || '';
  const cUserId =
    assistant.find((c) => c.name === 'cUserId')?.value ||
    account.find((c) => c.name === 'cUserId')?.value ||
    '';
  const passToken = account.find((c) => c.name === 'passToken')?.value || '';
  const userId = account.find((c) => c.name === 'userId')?.value || '';
  const deviceId = account.find((c) => c.name === 'deviceId')?.value || '';

  if (token && cUserId) return { token, cUserId, passToken, userId, deviceId };
  return null;
}

/**
 * Silent STS mint from saved `passToken + userId + deviceId` (prevents expiry!).
 */
export async function autoMintMiToken({ passToken, userId, deviceId }, { fetchImpl = fetch } = {}) {
  if (!passToken || !userId || !deviceId) return null;
  const cookieHeader = `userId=${encodeURIComponent(userId)}; passToken=${encodeURIComponent(passToken)}; deviceId=${encodeURIComponent(deviceId)}`;
  const stsResp = await fetchImpl(
    'https://account.xiaomi.com/pass/serviceLogin?sid=assistant&_json=true&_appName=com.miui.personalassistant&_locale=zh_CN',
    { method: 'GET', signal: AbortSignal.timeout(20_000), headers: { Cookie: cookieHeader, 'User-Agent': MI_LOGIN_UA } },
  );
  const raw = await stsResp.text();
  const start = raw.indexOf('{');
  if (start < 0) fail(409, 'MI_STS_FAILED', '小米 STS 登录校验未返回有效 JSON');
  const parsed = JSON.parse(raw.slice(start));
  if (asText(parsed.code) !== '0') fail(409, 'MI_STS_FAILED', '小米 STS 登录校验未通过');
  const { nonce, ssecurity, location, cUserId } = parsed;
  if (!nonce || !ssecurity || !location || !cUserId) fail(409, 'MI_STS_INCOMPLETE', '小米 STS 返回参数不完整');

  const target = new URL(location);
  if (target.protocol !== 'https:') fail(409, 'MI_STS_INVALID', '小米 STS 重定向地址无效');
  target.searchParams.set('clientSign', sha1Base64(`nonce=${nonce}&${ssecurity}`));
  target.searchParams.set('_userIdNeedEncrypt', 'true');

  const finalResp = await fetchImpl(target.toString(), {
    method: 'GET',
    redirect: 'manual',
    signal: AbortSignal.timeout(20_000),
    headers: { Cookie: cookieHeader, 'User-Agent': MI_LOGIN_UA },
  });
  const setCookies = finalResp.headers.getSetCookie?.() || (finalResp.headers.get('set-cookie') ? [finalResp.headers.get('set-cookie')] : []);
  let token = '';
  for (const header of setCookies) {
    const match = String(header).match(/(?:^|[;,\n])\s*(?:assistant_)?serviceToken=([^;,\s]+)/);
    if (match?.[1]) {
      token = match[1];
      break;
    }
  }
  if (!token) fail(409, 'MI_TOKEN_MISSING', '小米未能签发 assistant serviceToken');
  return { token, cUserId: String(cUserId), passToken, userId, deviceId };
}

export async function miExchangeBrowserCookies(cookies = [], { fetchImpl = fetch } = {}) {
  const direct = extractDirectMiCookies(cookies);
  if (direct) return direct;
  const valid = cookies.filter((c) => c?.name && c?.value && (!c.expires || c.expires <= 0 || c.expires * 1000 > Date.now()));
  const account = valid.filter((c) => cookieMatchesDomain(c.domain, 'xiaomi.com') || cookieMatchesDomain(c.domain, 'mi.com'));
  const userId = account.find((c) => c.name === 'userId')?.value || '';
  const passToken = account.find((c) => c.name === 'passToken')?.value || '';
  const deviceId = account.find((c) => c.name === 'deviceId')?.value || '';
  if (!userId || !passToken || !deviceId) return null;
  return autoMintMiToken({ passToken, userId, deviceId }, { fetchImpl });
}

function wrapSignal(eventSignal, userId, now) {
  return {
    userSignal: { oaid: '', vaid: '', userId },
    environmentSignal: {
      terminal: 'phone',
      assistantVersion: MI_VERSION,
      launchVersion: 0,
      androidVersion: '14',
      androidSdkVersion: 34,
      miuiType: 'stable',
      phoneModel: '2210132C',
      phoneDevice: 'sky',
      connectionType: 'WIFI',
      miuiVersionName: 'V14',
      miuiVersion: '14.0.6',
      osVersionName: 'HyperOS 1.0',
      osVersion: '1.0',
      miSettingsVersionName: '',
      miSettingsVersionCode: 0,
      timeZone: 'Asia/Shanghai',
      language: 'zh',
      country: 'CN',
      screen: 1,
      coordinate: '',
      reqId: randomUUID().replace(/-/g, ''),
      ip: '',
      cpuArchitecture: 'arm64',
      marketVersion: 0,
      os: '',
      clientFlag: 0,
      hwVersion: '',
    },
    timeSignal: { clientTs: String(now()), timeZone: '中国标准时间' },
    eventSignal,
  };
}

function isMiSuccess(root) {
  const code = asText(root?.code);
  if (code) return code === '0';
  return asText(asObj(root?.status).code) === '0';
}

async function miPost(cred, path, body, { fetchImpl = fetch, now = Date.now, allowAutoMint = true, onCredentialUpdate } = {}) {
  if (!cred?.token || !cred?.cUserId) {
    throw new CollectorError('ACCOUNT_EXPIRED', '小米快递聚合缺少有效会话凭证，请重新扫码登录', { safeReason: 'mi_session_expired' });
  }
  const encodedPath = miAesEncrypt(path);
  const sign = sha1HexUpper(`yellowpage_encparam${encodedPath}${MI_SALT}`);
  const url = new URL(path, MI_HOST);
  url.searchParams.set('version', String(MI_VERSION));
  url.searchParams.set('appkey', 'yellowpage');
  url.searchParams.set('yellowpage_encparam', encodedPath);
  url.searchParams.set('sign', sign);
  url.searchParams.set('_encparam', encodedPath);

  const encryptedBody = miAesEncrypt(JSON.stringify(wrapSignal(body, cred.cUserId, now)));
  const resp = await fetchImpl(url.toString(), {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
    headers: {
      'User-Agent': `Assistant/${MI_VERSION}`,
      'Content-Type': 'text/plain; charset=utf-8',
      Accept: 'application/json',
      Cookie: `cUserId=${encodeURIComponent(cred.cUserId)}; serviceToken=${encodeURIComponent(cred.token)}`,
    },
    body: encryptedBody,
  });

  if (resp.status === 401 || resp.status === 403) {
    if (allowAutoMint && cred.passToken && cred.userId && cred.deviceId) {
      try {
        const minted = await autoMintMiToken(cred, { fetchImpl });
        if (minted?.token) {
          const nextCred = { ...cred, token: minted.token, cUserId: minted.cUserId };
          onCredentialUpdate?.(serializeMiCredential(nextCred));
          return miPost(nextCred, path, body, { fetchImpl, now, allowAutoMint: false, onCredentialUpdate });
        }
      } catch {
        // Fall through to ACCOUNT_EXPIRED
      }
    }
    throw new CollectorError('ACCOUNT_EXPIRED', '小米快递聚合会话已过期，请重新扫码登录', { safeReason: 'mi_session_expired' });
  }
  if (resp.status === 429) {
    throw new CollectorError('UPSTREAM_RATE_LIMITED', '小米快递聚合请求受限，请稍后重试');
  }
  if (!resp.ok) {
    throw new CollectorError('UPSTREAM_ERROR', '小米快递聚合接口暂不可用');
  }

  const rawText = await resp.text();
  let parsed;
  try {
    const trimmed = rawText.trim();
    parsed = trimmed.startsWith('{') ? JSON.parse(trimmed) : JSON.parse(miAesDecrypt(trimmed));
  } catch {
    throw new CollectorError('UPSTREAM_ERROR', '小米接口响应解密失败');
  }

  if (!isMiSuccess(parsed)) {
    const desc = asText(parsed?.desc || parsed?.status?.desc || parsed?.message);
    if (/token|auth|login|过期|失效|401/i.test(desc)) {
      throw new CollectorError('ACCOUNT_EXPIRED', '小米快递聚合会话已失效，请重新扫码登录', { safeReason: 'mi_session_expired' });
    }
    throw new CollectorError('UPSTREAM_ERROR', `小米快递聚合返回错误：${desc || 'UNKNOWN'}`);
  }
  return parsed;
}

export function miListPhones(credentialRaw) {
  const cred = parseMiCredential(credentialRaw);
  if (!cred) fail(400, 'INVALID_CREDENTIAL', '小米凭证格式无效');
  return cred.phones.map((p) => ({ id: phoneId(p), masked: maskMiPhone(p) }));
}

export function miBindPhone(credentialRaw, phoneInput) {
  const cred = parseMiCredential(credentialRaw);
  if (!cred) fail(400, 'INVALID_CREDENTIAL', '小米凭证格式无效');
  const phone = String(phoneInput || '').replace(/\D/g, '');
  if (!/^1\d{10}$/.test(phone)) fail(400, 'INVALID_PHONE', '请输入正确的 11 位中国大陆手机号');
  const phones = cred.phones.includes(phone) ? cred.phones : [...cred.phones, phone];
  return {
    credential: serializeMiCredential({ ...cred, phones }),
    phones: phones.map((p) => ({ id: phoneId(p), masked: maskMiPhone(p) })),
  };
}

export function miUnbindPhone(credentialRaw, targetPhoneId) {
  const cred = parseMiCredential(credentialRaw);
  if (!cred) fail(400, 'INVALID_CREDENTIAL', '小米凭证格式无效');
  const phones = cred.phones.filter((p) => phoneId(p) !== targetPhoneId);
  if (phones.length === cred.phones.length) fail(404, 'NOT_FOUND', '要解绑的手机号不存在');
  return {
    credential: serializeMiCredential({ ...cred, phones }),
    phones: phones.map((p) => ({ id: phoneId(p), masked: maskMiPhone(p) })),
  };
}

export async function collectMi(credentialRaw, { fetchImpl = fetch, now = Date.now, onCookieRefresh } = {}) {
  const cred = parseMiCredential(credentialRaw);
  if (!cred) {
    throw new CollectorError('ACCOUNT_EXPIRED', '小米快递聚合未授权或会话已失效，请重新扫码登录', { safeReason: 'mi_session_expired' });
  }
  if (!cred.phones.length) {
    return {
      parcels: [],
      warnings: ['小米快递聚合尚未绑定收件手机号，请在账号详情中添加手机号后再同步'],
    };
  }

  let refreshedCred = '';
  const checkedAt = now();
  const root = await miPost(
    cred,
    '/cpa/express/v2/getList',
    { info: { limit: 29, phones: cred.phones, deletedMailNos: [], modifiedMailNos: [] } },
    {
      fetchImpl,
      now,
      onCredentialUpdate: (next) => {
        refreshedCred = next;
        onCookieRefresh?.(next);
      },
    },
  );

  const data = asObj(root?.data);
  const list = asList(data.expressList).length
    ? asList(data.expressList)
    : asList(data.info?.list).length
      ? asList(data.info.list)
      : asList(data.list);

  const parcels = [];
  const warnings = [];
  const seen = new Set();
  let traceBudget = 8;

  for (const row of list) {
    const waybillNo = firstText(row, ['mailNo', 'trackingNumber']);
    if (!VALID_WAYBILL.test(waybillNo) || seen.has(waybillNo.toUpperCase())) continue;
    seen.add(waybillNo.toUpperCase());

    const carrier = firstText(row, ['cpName', 'shippingName']);
    const pickupCode = cleanPickupCode(firstText(row, ['pickupCode', 'code']));
    const productTitle = firstText(row, ['productName', 'itemTitle']);
    const station = firstText(row, ['stationName', 'address']);
    const stateDesc = firstText(row, ['stateDesc', 'statusDesc']);

    let events = [];
    if (traceBudget > 0 && !pickupCode) {
      traceBudget--;
      const rawPath = firstText(row, ['detailPath']);
      const detailPath = rawPath.startsWith('/cpa/express/') ? rawPath : '/cpa/express/v2/query';
      try {
        const detail = await miPost(
          cred,
          detailPath,
          {
            info: {
              phones: cred.phones,
              cpCode: row.cpCode ?? null,
              mailNo: waybillNo,
              name: row.cpName ?? null,
              provider: row.provider ?? null,
              stateNum: row.stateNum ?? 0,
              logisticsUpdateTime: row.logisticsUpdateTime ?? null,
              channel: '1',
            },
          },
          { fetchImpl, now },
        );
        const rawList =
          asList(detail?.data?.trace?.list).length
            ? asList(detail.data.trace.list)
            : asList(detail?.data?.traceList).length
              ? asList(detail.data.traceList)
              : asList(detail?.data?.list);
        events = normalizeTraceEvents(
          rawList.map((n) => ({
            time: firstText(n, ['time', 'opTime', 'gmtCreate']),
            description: firstText(n, ['desc', 'description', 'context', 'content']),
            location: firstText(n, ['location', 'city']),
            provider: 'mi',
          })),
        );
      } catch (err) {
        if (err?.code === 'ACCOUNT_EXPIRED') throw err;
        warnings.push('部分小米聚合包裹轨迹查询失败，已保留摘要');
      }
    }

    if (!events.length && stateDesc) {
      events = normalizeTraceEvents([
        {
          time: firstText(row, ['logisticsUpdateTime', 'updateTime']),
          description: stateDesc,
          provider: 'mi',
        },
      ]);
    }

    const arrivalAt = pickupCode ? parseTimestampMs(firstText(row, ['logisticsUpdateTime', 'updateTime'])) || checkedAt : 0;
    parcels.push(
      normalizeIncomingRecord({
        sourceKey: `mi_${waybillNo}`,
        waybillNo,
        carrier,
        pickupCode,
        station,
        productTitle,
        platformStatus: pickupCode ? 'arrived' : 'transit',
        arrivalAt,
        events,
      }),
    );
  }

  return { parcels, warnings: [...new Set(warnings)], ...(refreshedCred ? { refreshedCookie: refreshedCred } : {}) };
}

export async function keepAliveMi(credentialRaw, { fetchImpl = fetch, now = Date.now } = {}) {
  const cred = parseMiCredential(credentialRaw);
  if (!cred) return { ok: false, outcome: 'auth_expired', error: '小米会话无效' };
  try {
    let rotated = '';
    if (cred.passToken && cred.userId && cred.deviceId) {
      const minted = await autoMintMiToken(cred, { fetchImpl });
      if (minted?.token && minted.token !== cred.token) {
        rotated = serializeMiCredential({ ...cred, token: minted.token, cUserId: minted.cUserId });
      }
    } else if (cred.phones.length) {
      await collectMi(credentialRaw, { fetchImpl, now });
    }
    return { ok: true, outcome: 'ok', ...(rotated ? { rotatedCookie: rotated } : {}) };
  } catch (err) {
    if (err?.code === 'ACCOUNT_EXPIRED') return { ok: false, outcome: 'auth_expired', error: err.message };
    return { ok: false, outcome: 'network_error', error: err?.message || '小米心跳异常' };
  }
}
