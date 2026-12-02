import { randomBytes, randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { fail } from '../store/crypto.mjs';
import { formatCookieHeader } from '../providers/registry.mjs';
import {
  ANDROID_MOBILE_UA,
  CHROMIUM_LAUNCH_ARGS,
  DESKTOP_UA,
  findChromiumExecutable,
  safeDomClickByText,
} from '../providers/browser-pool.mjs';
import { JD_COOKIE_URLS } from '../providers/jd.mjs';
import { MI_LOGIN_UA, miExchangeBrowserCookies, miResolveLoginUrl, serializeMiCredential } from '../providers/mi.mjs';

const SESSION_IDLE_TIMEOUT = 5 * 60_000;
const JD_AUTH_COOKIE_RE = /^(?:thor|light_key|pt_key|flash|ceshi3\.com|logining|_pst|pin|pinId|unick)$/i;

export const BROWSER_LOGIN_PLATFORMS = {
  taobao: {
    label: '淘宝',
    loginUrl: 'https://login.taobao.com/member/login.jhtml',
    viewport: { width: 1080, height: 720 },
    userAgent: DESKTOP_UA,
    cookieUrls: ['https://taobao.com', 'https://h5api.m.taobao.com', 'https://buyertrade.taobao.com', 'https://pages-g.m.taobao.com'],
    allowedHosts: /(?:^|\.)(?:taobao\.com|tmall\.com|alipay\.com|alibaba\.com|mmstat\.com)$/i,
    shortcuts: [
      { label: '扫码 / 短信登录', url: 'https://login.taobao.com/member/login.jhtml' },
      { label: '已买到的宝贝', url: 'https://buyertrade.taobao.com/trade/itemlist/list_bought_items.htm' },
    ],
  },
  cainiao: {
    label: '菜鸟',
    loginUrl: 'https://login.taobao.com/member/login.jhtml',
    viewport: { width: 1080, height: 720 },
    userAgent: DESKTOP_UA,
    cookieUrls: ['https://taobao.com', 'https://h5api.m.taobao.com', 'https://buyertrade.taobao.com'],
    allowedHosts: /(?:^|\.)(?:taobao\.com|tmall\.com|cainiao\.com|alipay\.com|alibaba\.com|mmstat\.com)$/i,
    shortcuts: [
      { label: '扫码 / 短信登录', url: 'https://login.taobao.com/member/login.jhtml' },
      { label: '淘宝主页', url: 'https://www.taobao.com/' },
    ],
  },
  jd: {
    label: '京东',
    loginUrl: 'https://passport.jd.com/new/login.aspx?ReturnUrl=https%3A%2F%2Forder.jd.com%2Fcenter%2Flist.action',
    viewport: { width: 1080, height: 720 },
    userAgent: DESKTOP_UA,
    persistentProfile: true,
    cookieUrls: JD_COOKIE_URLS,
    allowedHosts: /(?:^|\.)(?:jd\.com|360buy\.com|jdpay\.com|jd\.hk)$/i,
    shortcuts: [
      { label: '扫码 / 短信登录', url: 'https://passport.jd.com/new/login.aspx?ReturnUrl=https%3A%2F%2Forder.jd.com%2Fcenter%2Flist.action' },
      { label: '我的订单', url: 'https://order.jd.com/center/list.action' },
    ],
  },
  mi: {
    label: '小米快递聚合',
    loginUrl: 'https://account.xiaomi.com/fe/service/identity/authStart?sid=assistant',
    viewport: { width: 1080, height: 720 },
    userAgent: MI_LOGIN_UA,
    cookieUrls: ['https://account.xiaomi.com', 'https://api.assistant.miui.com', 'https://verca.xpa.assistant.miui.com', 'https://id.mi.com'],
    allowedHosts: /(?:^|\.)(?:xiaomi\.com|mi\.com|miui\.com)$/i,
    shortcuts: [{ label: '小米登录页', url: 'https://account.xiaomi.com/fe/service/identity/authStart?sid=assistant' }],
  },
  pdd: {
    label: '拼多多',
    loginUrl: 'https://mobile.yangkeduo.com/orders.html',
    viewport: { width: 390, height: 640 },
    userAgent: ANDROID_MOBILE_UA,
    persistentProfile: true,
    useDomClick: true,
    autoTapText: '手机登录',
    cookieUrls: ['https://mobile.yangkeduo.com', 'https://yangkeduo.com', 'https://m.pinduoduo.net'],
    allowedHosts: /(?:^|\.)(?:yangkeduo\.com|pinduoduo\.com|pinduoduo\.net)$/i,
    shortcuts: [
      { label: '登录/订单页', url: 'https://mobile.yangkeduo.com/orders.html' },
      { label: '多多驿站取件', url: 'https://m.pinduoduo.net/mdkd/package?tab=ID_CODE' },
      { label: '关联大号手机号', url: 'https://m.pinduoduo.net/mdkd/cellPhoneList' },
    ],
  },
};

export function isPrivateOrLocalHost(hostname = '') {
  const host = String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '::' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    return true;
  }
  if (/^(?:127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)) {
    return true;
  }
  if (/^(?:fc|fd|fe80:|::ffff:(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.))/i.test(host)) {
    return true;
  }
  return false;
}

export function shouldAllowBrowserRequest(rawUrl, { isMainFrameNavigation = false, allowedHosts } = {}) {
  const url = String(rawUrl || '');
  if (url.startsWith('data:') || url.startsWith('blob:') || url === 'about:blank') {
    return true;
  }
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (isPrivateOrLocalHost(u.hostname)) return false;
    if (isMainFrameNavigation) {
      return Boolean(allowedHosts && allowedHosts.test(u.hostname));
    }
    return true;
  } catch {
    return false;
  }
}

export function shouldDeferJdCapture({ url = '', nowMs = Date.now(), firstSeenAt = 0, landedAt = 0 } = {}) {
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    host = '';
  }
  // Never auto-finalize on JD security center (`aq.jd.com`) so user can complete verification
  if (/(?:^|\.)aq\.jd\.com$/.test(host)) {
    return { defer: true, landed: false };
  }
  if (/(?:^|\.)(?:passport|qq)\.jd\.com$/.test(host)) {
    if (firstSeenAt > 0 && nowMs - firstSeenAt >= 5000) return { defer: false, landed: false };
    return { defer: true, landed: false };
  }
  if (!landedAt || nowMs - landedAt < 1000) {
    return { defer: true, landed: true };
  }
  return { defer: false, landed: true };
}

export function tryExtractCredential(platform, cookies = []) {
  const valid = cookies.filter((c) => c?.name && c?.value && (!c.expires || c.expires <= 0 || c.expires * 1000 > Date.now()));
  const names = new Set(valid.map((c) => c.name));
  if (platform === 'taobao' || platform === 'cainiao') {
    if (!(names.has('cookie2') && names.has('unb'))) return '';
    return formatCookieHeader(valid);
  }
  if (platform === 'jd') {
    if (!(names.has('thor') || names.has('light_key') || names.has('pt_key'))) return '';
    return formatCookieHeader(valid);
  }
  if (platform === 'pdd') {
    if (!(names.has('PDDAccessToken') && (names.has('pdd_user_id') || names.has('pdduid')))) return '';
    return formatCookieHeader(valid);
  }
  return '';
}

/**
 * Manage real-time WebSocket + CDP `Page.startScreencast` (~20 FPS) browser login sessions.
 */
export function createWsScreencastManager({ store, browserPool, onAccountSaved, now = Date.now }) {
  const sessions = new Map();
  const wss = new WebSocketServer({ noServer: true });

  async function closeSession(id) {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    clearInterval(s.pollTimer);
    clearInterval(s.idleTimer);
    for (const client of s.clients) {
      try {
        client.close();
      } catch {
        // Ignore
      }
    }
    try {
      await s.cdp?.send('Page.stopScreencast').catch(() => {});
      await s.browserOrContext?.close().catch(() => {});
    } catch {
      // Ignore cleanup errors
    } finally {
      s.releaseInteractive?.();
      s.releaseInteractive = null;
    }
  }

  function broadcastJson(session, payload) {
    const text = JSON.stringify(payload);
    for (const client of session.clients) {
      if (client.readyState === 1) client.send(text);
    }
  }

  async function finalizeLogin(session, cookie) {
    if (session.completed) return;
    session.completed = true;
    try {
      const saved = store.saveAccount(
        {
          platform: session.platform,
          label: session.label,
          cookie,
          enabled: true,
        },
        session.accountId,
      );
      broadcastJson(session, { type: 'done', account: saved });
      clearInterval(session.pollTimer);
      clearInterval(session.idleTimer);
      const cdp = session.cdp;
      const browserOrContext = session.browserOrContext;
      session.cdp = null;
      session.browserOrContext = null;
      try {
        await cdp?.send('Page.stopScreencast').catch(() => {});
        await browserOrContext?.close().catch(() => {});
      } catch {
        // Ignore cleanup errors
      } finally {
        session.releaseInteractive?.();
        session.releaseInteractive = null;
      }
      onAccountSaved?.(saved);
      setTimeout(() => closeSession(session.id), 1200);
    } catch (err) {
      session.completed = false;
      broadcastJson(session, { type: 'error', message: err?.message || '保存账号失败' });
    }
  }

  async function inspectCookies(session, { force = false } = {}) {
    if (session.completed) return false;
    try {
      const cookies = await session.context.cookies(session.cfg.cookieUrls);
      if (session.platform === 'mi') {
        const minted = await miExchangeBrowserCookies(cookies);
        if (minted?.token && minted?.cUserId) {
          await finalizeLogin(session, serializeMiCredential(minted));
          return true;
        }
        return false;
      }
      const cookie = tryExtractCredential(session.platform, cookies);
      if (cookie) {
        if (session.platform === 'jd' && !force) {
          const currentTime = now();
          session.credentialFirstSeenAt ||= currentTime;
          const deferCheck = shouldDeferJdCapture({
            url: session.page?.url?.() || '',
            nowMs: currentTime,
            firstSeenAt: session.credentialFirstSeenAt,
            landedAt: session.landedAt || 0,
          });
          if (deferCheck.landed && !session.landedAt) session.landedAt = currentTime;
          if (deferCheck.defer) return false;
        }
        await finalizeLogin(session, cookie);
        return true;
      }
    } catch {
      // Keep polling until confirmed
    }
    return false;
  }

  async function startSession({ platform, accountId = '', label = '' }) {
    const cfg = BROWSER_LOGIN_PLATFORMS[platform];
    if (!cfg) fail(400, 'INVALID_PLATFORM', '该平台不支持远程浏览器登录');
    const executablePath = findChromiumExecutable();
    if (!executablePath) fail(503, 'BROWSER_UNAVAILABLE', '当前环境未检测到 Chromium');
    if (sessions.size >= 4) fail(429, 'TOO_MANY_SESSIONS', '同时进行的远程登录过多，请先关闭旧窗口');

    const resolvedId = accountId || randomUUID();
    if (cfg.persistentProfile && browserPool?.isLocked(resolvedId)) {
      fail(409, 'ACCOUNT_BUSY', '该账号正在后台同步或另一登录窗口占用中，请稍候再试');
    }
    const releaseInteractive =
      cfg.persistentProfile && browserPool?.claimInteractive ? browserPool.claimInteractive(resolvedId) : () => {};
    const sessionId = randomUUID();
    const wsTicket = randomBytes(24).toString('base64url');
    const finalLabel = String(label || '').trim() || store.account(resolvedId)?.label || cfg.label;

    const { chromium } = await import('playwright-core');
    let browserOrContext = null;
    let context = null;

    try {
      if (cfg.persistentProfile && browserPool) {
        const profileDir = browserPool.ensureProfilePath(resolvedId);
        context = await chromium.launchPersistentContext(profileDir, {
          executablePath,
          headless: true,
          args: CHROMIUM_LAUNCH_ARGS,
          viewport: cfg.viewport,
          userAgent: cfg.userAgent,
          locale: 'zh-CN',
          timezoneId: 'Asia/Shanghai',
        });
        browserOrContext = context;
      } else {
        const browser = await chromium.launch({
          executablePath,
          headless: true,
          args: CHROMIUM_LAUNCH_ARGS,
        });
        context = await browser.newContext({
          viewport: cfg.viewport,
          userAgent: cfg.userAgent,
          locale: 'zh-CN',
          timezoneId: 'Asia/Shanghai',
        });
        browserOrContext = browser;
      }

      if (cfg.persistentProfile && accountId) {
        if (platform === 'jd') {
          await context.clearCookies?.({ name: JD_AUTH_COOKIE_RE }).catch(() => {});
        } else if (store.account(accountId)?.status === 'expired') {
          await context.clearCookies?.().catch(() => {});
        }
      }

      await context.addInitScript(
        ({ domMobile, rewritePddProxy }) => {
          Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
          Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN', 'zh', 'en'] });
          if (domMobile) Object.defineProperty(navigator, 'platform', { get: () => 'Linux armv8l' });
          window.chrome = window.chrome || { runtime: {} };
          const injectStyle = () => {
            if (document.getElementById('kdyzm-focus-ring')) return;
            const style = document.createElement('style');
            style.id = 'kdyzm-focus-ring';
            style.textContent =
              'input:focus,textarea:focus{outline:2px solid #2861da!important;outline-offset:-2px!important;background:#eef5ff!important;}';
            (document.head || document.documentElement)?.appendChild(style);
          };
          if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', injectStyle);
          else injectStyle();
          if (domMobile) {
            document.addEventListener(
              'click',
              (event) => {
                const target = event.target;
                if (target?.closest?.('.agreement-label')) {
                  const icon = document.querySelector('.agreement-icon');
                  if (icon) icon.click();
                }
              },
              true,
            );
          }
          if (rewritePddProxy) {
            const rewriteUrl = (raw) => {
              try {
                if (location.origin !== 'https://m.pinduoduo.net' || !location.pathname.startsWith('/mdkd/')) return raw;
                const u = new URL(String(raw), location.href);
                if (u.origin === 'https://api.pinduoduo.com' && u.pathname.startsWith('/api/')) {
                  return `${location.origin}/proxy/api${u.pathname}${u.search}${u.hash}`;
                }
              } catch {}
              return raw;
            };
            const origFetch = window.fetch;
            if (typeof origFetch === 'function') {
              window.fetch = function (input, init) {
                if (typeof input === 'string') {
                  const next = rewriteUrl(input);
                  if (next !== input) return origFetch.call(this, next, { ...(init || {}), credentials: 'include' });
                } else if (input && typeof input.url === 'string') {
                  const next = rewriteUrl(input.url);
                  if (next !== input.url) return origFetch.call(this, new Request(next, input), { ...(init || {}), credentials: 'include' });
                }
                return origFetch.call(this, input, init);
              };
            }
            const origOpen = XMLHttpRequest.prototype.open;
            if (typeof origOpen === 'function') {
              XMLHttpRequest.prototype.open = function (method, url, ...rest) {
                const next = typeof url === 'string' ? rewriteUrl(url) : url;
                if (next !== url) {
                  try {
                    this.withCredentials = true;
                  } catch {}
                }
                return origOpen.call(this, method, next, ...rest);
              };
            }
          }
        },
        { domMobile: Boolean(cfg.useDomClick), rewritePddProxy: platform === 'pdd' },
      );

      const page = context.pages()[0] || (await context.newPage());
      context.on('page', async (popup) => {
        try {
          await popup.waitForLoadState('domcontentloaded', { timeout: 5000 });
          const nextUrl = popup.url();
          await popup.close().catch(() => {});
          if (shouldAllowBrowserRequest(nextUrl, { isMainFrameNavigation: true, allowedHosts: cfg.allowedHosts })) {
            await page.goto(nextUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
          }
        } catch {
          await popup.close().catch(() => {});
        }
      });

      // Allow official platform navigation + public HTTPS CDN subresources, block local/private SSRF targets
      await page.route('**/*', (route) => {
        const req = route.request();
        const isMainFrameNavigation = req.isNavigationRequest() && req.frame() === page.mainFrame();
        if (shouldAllowBrowserRequest(req.url(), { isMainFrameNavigation, allowedHosts: cfg.allowedHosts })) {
          return route.continue();
        }
        return route.abort();
      });

      const entryUrl = platform === 'mi' ? await miResolveLoginUrl() : cfg.loginUrl;
      await page.goto(entryUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 }).catch(() => {});

      if (cfg.autoTapText) {
        setTimeout(() => safeDomClickByText(page, [cfg.autoTapText]).catch(() => {}), 900);
      }

      const cdp = await context.newCDPSession(page);
      const session = {
        id: sessionId,
        wsTicket,
        platform,
        accountId: resolvedId,
        label: finalLabel,
        cfg,
        browserOrContext,
        context,
        page,
        cdp,
        clients: new Set(),
        completed: false,
        lastActiveAt: now(),
        pointerDown: false,
        releaseInteractive,
        credentialFirstSeenAt: 0,
        landedAt: 0,
      };

      cdp.on('Page.screencastFrame', async ({ data, sessionId: frameId }) => {
        try {
          await cdp.send('Page.screencastFrameAck', { sessionId: frameId });
        } catch {
          // Session closing
        }
        const buf = Buffer.from(data, 'base64');
        for (const client of session.clients) {
          if (client.readyState === 1 && client.bufferedAmount < 512_000) {
            client.send(buf, { binary: true });
          }
        }
      });

      await cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: 72,
        maxWidth: cfg.viewport.width,
        maxHeight: cfg.viewport.height,
        everyNthFrame: 1,
      });

      session.pollTimer = setInterval(() => inspectCookies(session), 1200);
      session.idleTimer = setInterval(() => {
        if (now() - session.lastActiveAt > SESSION_IDLE_TIMEOUT) {
          broadcastJson(session, { type: 'expired', message: '登录窗口已超时关闭' });
          closeSession(session.id);
        }
      }, 10_000);

      sessions.set(sessionId, session);
      return {
        sessionId,
        wsTicket,
        platform,
        label: finalLabel,
        viewport: cfg.viewport,
        shortcuts: cfg.shortcuts,
        url: page.url(),
      };
    } catch (err) {
      await browserOrContext?.close().catch(() => {});
      releaseInteractive();
      throw err;
    }
  }

  async function handleClientInput(session, msg) {
    session.lastActiveAt = now();
    const { type } = msg;
    const { page, cdp, cfg } = session;

    if (type === 'mouseDown' || type === 'mouseMove' || type === 'mouseUp') {
      const x = Math.max(0, Math.min(cfg.viewport.width, Number(msg.x) || 0));
      const y = Math.max(0, Math.min(cfg.viewport.height, Number(msg.y) || 0));
      if (type === 'mouseDown') {
        session.downPoint = { x, y, at: now() };
        session.pointerDown = true;
      }
      if (type === 'mouseMove' && !session.pointerDown && !msg.hover) return;

      const cdpType = type === 'mouseDown' ? 'mousePressed' : type === 'mouseUp' ? 'mouseReleased' : 'mouseMoved';
      await cdp
        .send('Input.dispatchMouseEvent', {
          type: cdpType,
          x,
          y,
          button: type === 'mouseMove' && !session.pointerDown ? 'none' : 'left',
          buttons: session.pointerDown && type !== 'mouseUp' ? 1 : 0,
          clickCount: 1,
        })
        .catch(() => {});

      if (type === 'mouseUp') {
        const wasTap =
          session.downPoint &&
          Math.hypot(x - session.downPoint.x, y - session.downPoint.y) < 8 &&
          now() - session.downPoint.at < 450;
        session.pointerDown = false;
        // Extra DOM focus helper for Debian Chromium 156 mobile forms
        if (cfg.useDomClick && wasTap) {
          await page
            .evaluate(
              ({ cx, cy }) => {
                const el = document.elementFromPoint(cx, cy);
                if (el && typeof el.focus === 'function') el.focus();
              },
              { cx: x, cy: y },
            )
            .catch(() => {});
        }
      }
      return;
    }

    if (type === 'wheel') {
      await cdp
        .send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: Number(msg.x) || cfg.viewport.width / 2,
          y: Number(msg.y) || cfg.viewport.height / 2,
          deltaX: Number(msg.deltaX) || 0,
          deltaY: Number(msg.deltaY) || 0,
        })
        .catch(() => {});
      return;
    }

    if (type === 'insertText' && typeof msg.text === 'string' && msg.text.length <= 200) {
      await page.keyboard.insertText(msg.text).catch(() => {});
      return;
    }

    if (type === 'keyDown' && typeof msg.key === 'string') {
      await page.keyboard.press(msg.key).catch(() => {});
      return;
    }

    if (type === 'navigate' && typeof msg.url === 'string') {
      try {
        const u = new URL(msg.url);
        if (u.protocol === 'https:' && cfg.allowedHosts.test(u.hostname)) {
          await page.goto(u.toString(), { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
          broadcastJson(session, { type: 'meta', url: page.url() });
        }
      } catch {
        // Ignore bad URL
      }
      return;
    }

    if (type === 'captureNow') {
      const ok = await inspectCookies(session, { force: true });
      if (!ok) {
        broadcastJson(session, { type: 'notice', message: '尚未检测到完整登录凭证，请先确认页面已完成登录' });
      }
    }
  }

  function handleUpgrade(req, socket, head, authenticateRequest) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const match = url.pathname.match(/^\/v1\/ws\/browser-login\/([^/]+)$/);
    if (!match) return false;

    const sessionId = decodeURIComponent(match[1]);
    const session = sessions.get(sessionId);
    const ticket = url.searchParams.get('ticket') || '';
    const authed = authenticateRequest(req) || (session && ticket && ticket === session.wsTicket);

    if (!session || !authed) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return true;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      session.clients.add(ws);
      ws.send(JSON.stringify({ type: 'meta', url: session.page.url(), viewport: session.cfg.viewport }));
      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(String(raw));
          handleClientInput(session, msg).catch(() => {});
        } catch {
          // Ignore malformed control frames
        }
      });
      ws.on('close', () => {
        session.clients.delete(ws);
      });
    });
    return true;
  }

  return {
    startSession,
    closeSession,
    handleUpgrade,
    activeCount: () => sessions.size,
  };
}
