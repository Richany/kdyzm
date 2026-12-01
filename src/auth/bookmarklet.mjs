import { randomBytes } from 'node:crypto';
import { fail } from '../store/crypto.mjs';

const TOKEN_TTL = 10 * 60_000;

const HOST_TO_PLATFORM = [
  [/(?:^|\.)(?:taobao\.com|tmall\.com|cainiao\.com)$/i, 'cainiao'],
  [/(?:^|\.)jd\.com$/i, 'jd'],
  [/(?:^|\.)(?:yangkeduo\.com|pinduoduo\.com|pinduoduo\.net)$/i, 'pdd'],
];

/**
 * Manage one-time short-lived bookmarklet tokens so users can sync desktop browser cookies
 * in 1 click without installing any extension or fighting headless browser captchas.
 */
export function createBookmarkletManager({ now = Date.now } = {}) {
  const tokens = new Map();

  function sweep() {
    const t = now();
    for (const [k, entry] of tokens) {
      if (entry.expiresAt <= t) tokens.delete(k);
    }
  }

  function issueToken({ platform = 'taobao', label = '', accountId = '', serverOrigin = '' } = {}) {
    sweep();
    const token = randomBytes(24).toString('base64url');
    const createdAt = now();
    tokens.set(token, {
      platform,
      label: String(label || '').trim(),
      accountId: String(accountId || '').trim(),
      createdAt,
      expiresAt: createdAt + TOKEN_TTL,
    });

    const endpoint = `${serverOrigin.replace(/\/$/, '')}/v1/auth/bookmarklet/ingest`;
    const snippet = `javascript:(function(){var c=document.cookie;if(!c){alert('当前页面无可用Cookie，请先登录');return;}fetch(${JSON.stringify(endpoint)},{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:${JSON.stringify(token)},platform:${JSON.stringify(platform)},label:${JSON.stringify(label)},host:location.hostname,cookie:c})}).then(function(r){return r.json()}).then(function(d){alert(d.ok?'同步成功！可返回快递看板':'同步失败：'+(d.error||d.message||'未知错误'))}).catch(function(e){alert('请求失败：'+e.message)})})();`;

    return {
      token,
      expiresIn: Math.floor(TOKEN_TTL / 1000),
      snippet,
    };
  }

  function peekIngest({ token, cookie, host = '', platform: requestedPlatform, label }) {
    sweep();
    const tokenKey = String(token || '');
    const entry = tokens.get(tokenKey);
    if (!entry) {
      fail(401, 'BOOKMARKLET_INVALID', '书签同步口令已过期或已使用，请在看板重新生成');
    }

    const cleanHost = String(host || '').toLowerCase().trim();
    const matchedHostPlatform = HOST_TO_PLATFORM.find(([re]) => re.test(cleanHost))?.[1] || '';
    if (cleanHost && !matchedHostPlatform) {
      fail(400, 'BOOKMARKLET_HOST_UNSUPPORTED', `不支持从 ${cleanHost} 同步，请在淘宝/菜鸟/京东/拼多多页面点击书签`);
    }

    const platform = requestedPlatform || entry.platform || matchedHostPlatform || 'taobao';
    if (typeof cookie !== 'string' || !cookie.trim() || cookie.length > 32_768) {
      fail(400, 'INVALID_COOKIE', '未读取到有效 Cookie（注意：某些 HttpOnly 字段若缺失请改用内置扫码或远程浏览器）');
    }

    return {
      token: tokenKey,
      platform,
      accountId: entry.accountId || '',
      label: String(label || entry.label || '').trim() || `${platform} 书签同步`,
      cookie: cookie.trim(),
    };
  }

  function markConsumed(token) {
    tokens.delete(String(token || ''));
  }

  function consumeIngest(input) {
    const out = peekIngest(input);
    markConsumed(out.token);
    return out;
  }

  return { issueToken, peekIngest, markConsumed, consumeIngest };
}
