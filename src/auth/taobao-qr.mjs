import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import { MOBILE_UA, mtopCall, withCookies } from '../providers/registry.mjs';
import { fail } from '../store/crypto.mjs';

const LOGIN_BASE = 'https://login.m.taobao.com';
const LOGIN_REFERER = `${LOGIN_BASE}/login.htm?loginFrom=wap_tb`;
const SESSION_TTL = 5 * 60_000;

function extractQrConfirmUrls(confirmed) {
  const raw = [];
  for (const key of ['asyncUrls', 'miniLogouts', 'miniVsts']) {
    const val = confirmed?.[key];
    if (Array.isArray(val)) raw.push(...val);
    else if (val && typeof val === 'object') raw.push(...Object.values(val));
  }
  for (const key of ['redirectUrl', 'replaceUrl', 'parentRedirectUrl', 'iframeRedirectUrl']) {
    if (typeof confirmed?.[key] === 'string') raw.push(confirmed[key]);
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    try {
      const u = new URL(item);
      if (u.protocol === 'https:' && !seen.has(u.toString())) {
        seen.add(u.toString());
        out.push(u.toString());
      }
    } catch {
      // Skip invalid URL
    }
  }
  return out;
}

/**
 * Pure-HTTP Taobao/Cainiao QR login manager (zero Chromium needed).
 */
export function createTaobaoQrAuth({ fetchImpl = fetch, now = Date.now } = {}) {
  const sessions = new Map();

  function sweep() {
    const t = now();
    for (const [id, s] of sessions) {
      if (s.expiresAt <= t) sessions.delete(id);
    }
  }

  async function createSession({ platform = 'cainiao', label = '' } = {}) {
    sweep();
    const url = `${LOGIN_BASE}/havanaone/loginLegacy/qrCode/generate.do?bizEntrance=taobao_h5&bizName=taobao`;
    const resp = await fetchImpl(url, {
      method: 'GET',
      signal: AbortSignal.timeout(20_000),
      headers: {
        'User-Agent': MOBILE_UA,
        Referer: LOGIN_REFERER,
        Accept: 'application/json, text/plain, */*',
      },
    });
    if (!resp.ok) fail(502, 'QR_GENERATE_FAILED', `获取淘宝二维码失败（HTTP ${resp.status}）`);

    const jar = withCookies('', resp.headers);
    const body = await resp.json();
    const data = body?.content?.data;
    if (!data?.ck || !data?.codeContent) {
      fail(502, 'QR_GENERATE_FAILED', '淘宝未返回有效二维码，请稍后重试');
    }

    const sessionId = randomUUID();
    const createdAt = now();
    sessions.set(sessionId, {
      id: sessionId,
      platform: platform === 'taobao' ? 'taobao' : 'cainiao',
      label: String(label || '').trim() || (platform === 'taobao' ? '淘宝账号' : '菜鸟账号'),
      jar,
      ck: String(data.ck),
      t: String(data.t || ''),
      createdAt,
      expiresAt: createdAt + SESSION_TTL,
    });

    const qrDataUrl = await QRCode.toDataURL(data.codeContent, { width: 260, margin: 1 });
    return {
      sessionId,
      qrDataUrl,
      expiresIn: Math.floor(SESSION_TTL / 1000),
    };
  }

  async function pollSession(sessionId) {
    sweep();
    const s = sessions.get(sessionId);
    if (!s) return { status: 'EXPIRED' };

    const form = new URLSearchParams({
      t: s.t,
      ck: s.ck,
      ua: MOBILE_UA,
      umidToken: '',
      umidTag: '',
      navlanguage: 'zh-CN',
      navUserAgent: MOBILE_UA,
      navPlatform: 'Linux x86_64',
      bizEntrance: 'taobao_h5',
      bizName: 'taobao',
    });

    const resp = await fetchImpl(`${LOGIN_BASE}/havanaone/loginLegacy/qrCode/query.do`, {
      method: 'POST',
      signal: AbortSignal.timeout(20_000),
      headers: {
        'User-Agent': MOBILE_UA,
        Referer: LOGIN_REFERER,
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: s.jar,
      },
      body: form.toString(),
    });
    s.jar = withCookies(s.jar, resp.headers);
    if (!resp.ok) fail(502, 'QR_POLL_FAILED', `查询扫码状态失败（HTTP ${resp.status}）`);

    const body = await resp.json();
    const data = body?.content?.data || {};
    const status = String(data.qrCodeStatus || 'NEW').toUpperCase();

    if (status === 'EXPIRED' || status === 'CANCELED') {
      sessions.delete(sessionId);
      return { status };
    }

    if (status === 'CONFIRMED') {
      sessions.delete(sessionId);
      // Collect final subdomain session cookies across asyncUrls / miniVsts / redirectUrl
      const finalizeUrls = extractQrConfirmUrls(data);
      for (const u of finalizeUrls) {
        try {
          const hop = await fetchImpl(u, {
            method: 'GET',
            redirect: 'manual',
            signal: AbortSignal.timeout(15_000),
            headers: { 'User-Agent': MOBILE_UA, Referer: LOGIN_REFERER, Cookie: s.jar },
          });
          s.jar = withCookies(s.jar, hop.headers);
        } catch {
          // Best effort per redirect hop
        }
      }

      // Verify session works cleanly on Cainiao/Taobao MTOP
      const mtopSession = { cookie: s.jar, fetchImpl, now, ua: MOBILE_UA };
      try {
        await mtopCall(mtopSession, 'mtop.cainiao.lpc.packageservice.user.package.count.query', { appName: 'GUOGUO' });
      } catch (err) {
        if (err?.code === 'ACCOUNT_EXPIRED') {
          fail(409, 'QR_SESSION_INCOMPLETE', '扫码确认成功但会话未完整签发，请再试一次或使用网页扫码');
        }
      }

      return {
        status: 'CONFIRMED',
        cookie: mtopSession.cookie,
        platform: s.platform,
        label: s.label,
      };
    }

    return { status };
  }

  return { createSession, pollSession };
}
