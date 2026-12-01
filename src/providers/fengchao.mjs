import { constants as cryptoConstants, createHash, publicEncrypt } from 'node:crypto';
import { fail } from '../store/crypto.mjs';
import { CollectorError, normalizeIncomingRecord } from './registry.mjs';

const FENGCHAO_HOST = 'https://consumer.fcbox.com';
const FENGCHAO_OP_CODE = '30b2718363204beeae98b7d03a75c3a4';
const CHALLENGE_TTL = 10 * 60_000;

function androidUa(now) {
  return `channel=xiaomi,ip=,os=15,deviceType=2211133C,platform=Android,resolution=1080*2296,versionCode=6007000,versionName=6.7.0,timestamp=${now()}`;
}

const asText = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');
const md5Hex = (text) => createHash('md5').update(String(text), 'utf8').digest('hex');

function pemFromSpkiBase64(b64) {
  const clean = String(b64 || '').replace(/[^A-Za-z0-9+/=]/g, '');
  const lines = clean.match(/.{1,64}/g)?.join('\n') || '';
  return `-----BEGIN PUBLIC KEY-----\n${lines}\n-----END PUBLIC KEY-----`;
}

export function fengchaoRsaSign(plainText, pubKeyBase64) {
  const pem = pemFromSpkiBase64(pubKeyBase64);
  const encrypted = publicEncrypt(
    { key: pem, padding: cryptoConstants.RSA_PKCS1_PADDING },
    Buffer.from(plainText, 'utf8'),
  );
  return encrypted.toString('base64');
}

export function parseFengchaoCredential(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.token === 'string' && parsed.token.trim()) {
      return { token: parsed.token.trim(), mobile: asText(parsed.mobile) };
    }
  } catch {
    // Ignore non-JSON
  }
  return null;
}

export function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length === 11 ? `${digits.slice(0, 3)}****${digits.slice(-4)}` : '丰巢用户';
}

async function fcRequest(path, params, { fetchImpl = fetch, method = 'GET', token = '', now = Date.now } = {}) {
  const url = new URL(path, FENGCHAO_HOST);
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  const headers = {
    'User-Agent': androidUa(now),
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  };
  if (token) headers.Authorization = token;

  const resp = await fetchImpl(url.toString(), {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
    headers,
  });
  const text = await resp.text();
  let parsed = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    throw new CollectorError('UPSTREAM_ERROR', '丰巢接口返回格式异常，请稍后重试');
  }
  return { status: resp.status, headers: resp.headers, body: parsed };
}

function isFcSuccess(body) {
  const code = asText(body?.code);
  return code === '0' || code === '200' || /^\d{2}0100000$/.test(code) || body?.success === true;
}

export function createFengchaoAuth({ fetchImpl = fetch, now = Date.now } = {}) {
  const pending = new Map();

  function sweep() {
    const t = now();
    for (const [k, v] of pending) {
      if (v.expiresAt <= t) pending.delete(k);
    }
  }

  async function sendCode(mobileInput) {
    sweep();
    const mobile = String(mobileInput || '').replace(/\D/g, '');
    if (!/^1\d{10}$/.test(mobile)) fail(400, 'INVALID_PHONE', '请输入正确的 11 位中国大陆手机号');

    const prev = pending.get(mobile);
    if (prev && now() - prev.sentAt < 55_000) {
      const wait = Math.ceil((55_000 - (now() - prev.sentAt)) / 1000);
      fail(429, 'RATE_LIMITED', `验证码发送太频繁，请在 ${wait} 秒后再试`);
    }

    const baseParams = { mobile, type: '11', opCode: FENGCHAO_OP_CODE, nationCode: '86' };
    const check = await fcRequest('/v1/account/secureCheckMobile', baseParams, { fetchImpl, method: 'GET', now });

    const data = check.body?.data;
    if (!isFcSuccess(check.body) || !data || typeof data !== 'object') {
      const msg = asText(check.body?.msg) || '丰巢预检失败';
      fail(502, 'FENGCHAO_CHECK_FAILED', `丰巢手机号校验失败：${msg.slice(0, 80)}`);
    }
    if (data.needSliderCode === true || String(data.needSliderCode) === 'true') {
      fail(409, 'FENGCHAO_SLIDER_REQUIRED', '丰巢要求滑块验证，请先在丰巢官方 App / 小程序完成一次验证后重试');
    }

    const order = asText(data.keyOrder).split(',').filter(Boolean).slice(0, 5);
    const assembledPubKey = order.map((idx) => asText(data[`key${idx}`])).join('');
    const pubKey = assembledPubKey || asText(data.pubKey);
    const ip = asText(data.clientIp || data.ip);
    const requestCode = asText(data.requestCode);
    const timestamp = asText(data.timestamp) || String(now());
    if (pubKey.length < 100 || !requestCode || !ip) {
      fail(502, 'FENGCHAO_CHECK_FAILED', '丰巢公钥或校验参数不完整，请稍后重试');
    }

    const signPlain = `86${mobile}${md5Hex(`86${mobile}11${timestamp}${ip}${requestCode}${FENGCHAO_OP_CODE}`)}`;
    const sign = fengchaoRsaSign(signPlain, pubKey);

    const sent = await fcRequest(
      '/v1/account/secureSendCode',
      { ...baseParams, sliderTicket: '', sliderRandstr: '', sign },
      { fetchImpl, method: 'POST', now },
    );
    if (!isFcSuccess(sent.body)) {
      const msg = asText(sent.body?.msg) || '发送验证码失败';
      fail(400, 'FENGCHAO_SEND_FAILED', `丰巢短信发送失败：${msg.slice(0, 80)}`);
    }

    pending.set(mobile, {
      mobile,
      pubKey,
      requestCode,
      ip,
      timestamp,
      sentAt: now(),
      expiresAt: now() + CHALLENGE_TTL,
    });
    return { sent: true, maskedMobile: maskPhone(mobile) };
  }

  async function login(mobileInput, verifyCode) {
    sweep();
    const mobile = String(mobileInput || '').replace(/\D/g, '');
    const code = String(verifyCode || '').trim();
    if (!/^1\d{10}$/.test(mobile)) fail(400, 'INVALID_PHONE', '请输入正确的 11 位手机号');
    if (!/^[A-Za-z0-9]{4,8}$/.test(code)) fail(400, 'INVALID_CODE', '请输入收到的短信验证码');

    const challenge = pending.get(mobile);
    if (!challenge || challenge.expiresAt <= now()) {
      fail(409, 'CHALLENGE_EXPIRED', '验证码会话已过期，请重新点击「获取验证码」');
    }

    const sigPlain = `86${mobile}${md5Hex(`86${mobile}${code}01${challenge.timestamp}${challenge.ip}${challenge.requestCode}${FENGCHAO_OP_CODE}`)}`;
    const sign = fengchaoRsaSign(sigPlain, challenge.pubKey);

    const res = await fcRequest(
      '/v1/account/secureLoginByPhone',
      { mobile, verifyCode: code, channel: '0', type: '1', weiXinUser: '', nationCode: '86', opCode: FENGCHAO_OP_CODE, sign },
      { fetchImpl, method: 'POST', now },
    );

    const token = res.headers.get('authorization') || res.headers.get('Authorization') || '';
    if (!token) {
      const msg = asText(res.body?.msg) || '验证码不正确或已失效';
      fail(401, 'FENGCHAO_LOGIN_FAILED', `丰巢登录失败：${msg.slice(0, 80)}`);
    }

    pending.delete(mobile);
    return {
      mobile,
      maskedMobile: maskPhone(mobile),
      credential: JSON.stringify({ mobile, token }),
    };
  }

  return { sendCode, login };
}

export async function collectFengchao(credentialRaw, { fetchImpl = fetch, now = Date.now } = {}) {
  const cred = parseFengchaoCredential(credentialRaw);
  if (!cred?.token) {
    throw new CollectorError('ACCOUNT_EXPIRED', '丰巢登录信息缺失或已失效，请重新短信登录', { safeReason: 'fengchao_session_expired' });
  }

  const checkedAt = now();
  const { status, body } = await fcRequest(
    '/post/mobilePick/queryWaitPick',
    { channelCode: 'ANDROID_FC_APP' },
    { fetchImpl, method: 'GET', token: cred.token, now },
  );

  if (status === 401 || (status === 403 && /登录|过期|token|auth/i.test(asText(body?.msg)))) {
    throw new CollectorError('ACCOUNT_EXPIRED', '丰巢登录已过期，请重新短信登录授权', { safeReason: 'fengchao_session_expired' });
  }
  if (!isFcSuccess(body)) {
    const msg = asText(body?.msg);
    if (/登录|过期|失效|token|未授权/i.test(msg)) {
      throw new CollectorError('ACCOUNT_EXPIRED', '丰巢登录已过期，请重新短信登录授权', { safeReason: 'fengchao_session_expired' });
    }
    throw new CollectorError('UPSTREAM_ERROR', '丰巢待取包裹查询失败，请稍后重试');
  }

  const parcels = [];
  const seen = new Set();
  for (const cabinet of Array.isArray(body?.data?.cabinets) ? body.data.cabinets : []) {
    const address = asText(cabinet?.address) || '丰巢快递柜';
    for (const box of Array.isArray(cabinet?.boxes) ? cabinet.boxes : []) {
      for (const pkg of Array.isArray(box?.packages) ? box.packages : []) {
        const waybillNo = asText(pkg?.expressId || pkg?.mailNo);
        if (!waybillNo || seen.has(waybillNo.toUpperCase())) continue;
        seen.add(waybillNo.toUpperCase());

        const pickupCode = asText(pkg?.code);
        const carrier = asText(pkg?.companyName || pkg?.expressCompanyName);
        const rawTime = Number(pkg?.putTime || pkg?.createTime || 0) || checkedAt;
        const arrivalAt = rawTime < 1e11 ? rawTime * 1000 : rawTime;
        const safeArrival = arrivalAt > 0 && arrivalAt <= checkedAt ? arrivalAt : checkedAt;

        parcels.push(
          normalizeIncomingRecord({
            sourceKey: `fc_${waybillNo}`,
            waybillNo,
            carrier,
            pickupCode,
            station: address,
            platformStatus: 'arrived',
            arrivalAt: safeArrival,
            events: [
              {
                time: safeArrival,
                description: pickupCode ? `已存入${address}，取件码 ${pickupCode}` : `已存入${address}，待取件`,
                location: address,
                provider: 'fengchao',
              },
            ],
          }),
        );
      }
    }
  }

  return { parcels, warnings: [] };
}

export async function keepAliveFengchao(credentialRaw, opts = {}) {
  try {
    await collectFengchao(credentialRaw, opts);
    return { ok: true, outcome: 'ok' };
  } catch (err) {
    if (err?.code === 'ACCOUNT_EXPIRED') return { ok: false, outcome: 'auth_expired', error: err.message };
    return { ok: false, outcome: 'network_error', error: err?.message || '丰巢心跳异常' };
  }
}
