import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cookieIdentity } from './cookie-sync.mjs';
import { fail, onlyKeys, text } from './security.mjs';

const SESSION_IDLE_TIMEOUT = 5 * 60_000;
const CHROMIUM_CANDIDATES = [
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
].filter(Boolean);

const PLATFORM_CONFIG = {
  taobao: {
    label: '淘宝',
    loginUrl: 'https://login.taobao.com/member/login.jhtml',
    viewport: { width: 460, height: 700 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    isMobile: false,
    cookieUrls: ['https://taobao.com', 'https://h5api.m.taobao.com', 'https://buyertrade.taobao.com', 'https://pages-g.m.taobao.com'],
    allowedHosts: /(?:^|\.)(?:taobao\.com|tmall\.com|alipay\.com|alibaba\.com|mmstat\.com)$/i,
    tips: '可直接在画面中扫码、输手机号收验证码或账密登录；登录成功后会自动捕获 Cookie 并保存。',
    shortcuts: [
      { label: '登录页', url: 'https://login.taobao.com/member/login.jhtml' },
      { label: '已买到的宝贝', url: 'https://buyertrade.taobao.com/trade/itemlist/list_bought_items.htm' },
    ],
  },
  pdd: {
    label: '拼多多',
    loginUrl: 'https://mobile.yangkeduo.com/login.html',
    viewport: { width: 390, height: 740 },
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    isMobile: true,
    cookieUrls: ['https://mobile.yangkeduo.com', 'https://yangkeduo.com', 'https://m.pinduoduo.net'],
    allowedHosts: /(?:^|\.)(?:yangkeduo\.com|pinduoduo\.com|pinduoduo\.net)$/i,
    tips: '点击手机号输入框后，可用下方“输入文本”快捷发送手机号与短信验证码；支持按住拖动滑块。',
    shortcuts: [
      { label: '登录页', url: 'https://mobile.yangkeduo.com/login.html' },
      { label: '我的订单', url: 'https://mobile.yangkeduo.com/orders.html' },
    ],
  },
  jd: {
    label: '京东',
    loginUrl: 'https://passport.jd.com/new/login.aspx?ReturnUrl=https%3A%2F%2Forder.jd.com%2Fcenter%2Flist.action',
    viewport: { width: 460, height: 700 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    isMobile: false,
    cookieUrls: ['https://jd.com', 'https://order.jd.com', 'https://api.m.jd.com', 'https://details.jd.com'],
    allowedHosts: /(?:^|\.)(?:jd\.com|360buy\.com)$/i,
    tips: '支持京东 App 扫码或切换短信/账号登录；成功后会自动跳转订单页并提取 Cookie。',
    shortcuts: [
      { label: '桌面登录页', url: 'https://passport.jd.com/new/login.aspx?ReturnUrl=https%3A%2F%2Forder.jd.com%2Fcenter%2Flist.action' },
      { label: '我的订单', url: 'https://order.jd.com/center/list.action' },
    ],
  },
};

export function findChromiumExecutable() {
  for (const candidate of CHROMIUM_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  return '';
}

export function formatCookieHeader(cookies = []) {
  const deduped = new Map();
  for (const cookie of cookies) {
    if (!cookie?.name || typeof cookie.value !== 'string') continue;
    if (/[\s;\x00-\x1f\x7f]/.test(cookie.name) || /[^\x20-\x7e]/.test(cookie.value)) continue;
    deduped.set(cookie.name, cookie.value);
  }
  return [...deduped.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

export function tryExtractValidCookie(platform, cookies = []) {
  const raw = formatCookieHeader(cookies);
  if (!raw) return null;
  try {
    const identity = cookieIdentity(platform, raw, true);
    return { cookie: raw, identity };
  } catch {
    return null;
  }
}

async function defaultLaunchBrowser() {
  const executablePath = findChromiumExecutable();
  if (!executablePath) {
    fail(503, 'BROWSER_UNAVAILABLE', '当前运行环境未找到 Chromium 浏览器，请在 Docker 镜像中运行或配置 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH');
  }
  const { chromium } = await import('playwright-core');
  return chromium.launch({
    executablePath,
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-blink-features=AutomationControlled',
      '--lang=zh-CN',
    ],
  });
}

export function createBrowserLoginManager({ store, jobs, fixture = false, now = Date.now, launchBrowser } = {}) {
  let active = null;
  let closed = false;

  const isAvailable = () => Boolean(launchBrowser || findChromiumExecutable());

  async function destroyActive() {
    const session = active;
    if (!session) return;
    active = null;
    if (session.timer) clearTimeout(session.timer);
    session.status = session.status === 'saved' ? 'saved' : 'closed';
    try { await session.context?.close(); } catch {}
    try { await session.browser?.close(); } catch {}
  }

  function touch(session) {
    session.lastActiveAt = now();
    if (session.timer) clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      if (active === session) void destroyActive();
    }, SESSION_IDLE_TIMEOUT);
    session.timer.unref?.();
  }

  function getActive(id) {
    if (!active || active.id !== id) fail(404, 'SESSION_NOT_FOUND', '登录会话已结束或不存在，请重新发起');
    touch(active);
    return active;
  }

  function persistAccountCookie(session, cookie) {
    const cfg = PLATFORM_CONFIG[session.platform];
    let saved;
    if (session.accountId) {
      saved = store.saveAccount({ cookie }, session.accountId, fixture);
    } else {
      const label = session.label || `${cfg.label}账号 ${new Date(now()).toLocaleDateString('zh-CN')}`;
      saved = store.saveAccount({
        platform: session.platform,
        familyId: session.familyId || '',
        label,
        cookie,
        intervalMinutes: 15,
        enabled: true,
      }, undefined, fixture);
    }
    try { jobs.request(saved.id); } catch { /* Schedule or cooldown may defer immediate job. */ }
    return saved;
  }

  async function checkAndSaveIfReady(session) {
    if (session.status === 'saved') return session.savedAccount;
    const cfg = PLATFORM_CONFIG[session.platform];
    const cookies = await session.context.cookies(cfg.cookieUrls);
    const valid = tryExtractValidCookie(session.platform, cookies);
    if (!valid) return null;
    const saved = persistAccountCookie(session, valid.cookie);
    session.status = 'saved';
    session.savedAccount = saved;
    await destroyActive();
    return saved;
  }

  async function start(body) {
    if (closed) fail(503, 'SERVICE_CLOSING', '服务正在关闭');
    onlyKeys(body, ['platform', 'familyId', 'label', 'accountId']);
    const platform = text(body.platform, '平台', 20);
    const cfg = PLATFORM_CONFIG[platform];
    if (!cfg) fail(400, 'INVALID_PLATFORM', '暂只支持淘宝、拼多多、京东网页登录');
    const accountId = body.accountId ? text(body.accountId, '账号ID', 128) : '';
    if (accountId) {
      const existing = store.account(accountId);
      if (!existing) fail(404, 'NOT_FOUND', '目标账号不存在');
      if (existing.platform !== platform) fail(400, 'PLATFORM_MISMATCH', '目标账号平台不一致');
    }
    const familyId = body.familyId ? text(body.familyId, '角色ID', 128) : '';
    if (familyId && !store.family(familyId)) fail(404, 'NOT_FOUND', '所选角色不存在');
    const label = body.label ? text(body.label, '账号名称', 80) : '';

    await destroyActive();
    const launcher = launchBrowser || defaultLaunchBrowser;
    const browser = await launcher();
    try {
      const context = await browser.newContext({
        viewport: cfg.viewport,
        userAgent: cfg.userAgent,
        isMobile: cfg.isMobile,
        hasTouch: cfg.isMobile,
        locale: 'zh-CN',
        timezoneId: 'Asia/Shanghai',
      });
      await context.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      // Keep popups inside the same remote login viewport so users can complete OAuth/SMS flows seamlessly.
      context.on('page', async popup => {
        try {
          await popup.waitForLoadState('domcontentloaded', { timeout: 5000 });
          const nextUrl = popup.url();
          await popup.close();
          if (nextUrl && nextUrl.startsWith('https://')) await page.goto(nextUrl, { waitUntil: 'domcontentloaded' });
        } catch {}
      });
      await page.goto(cfg.loginUrl, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
      const session = {
        id: randomUUID(),
        platform,
        familyId,
        label,
        accountId,
        browser,
        context,
        page,
        status: 'ready',
        savedAccount: null,
        lastActiveAt: now(),
        timer: null,
      };
      active = session;
      touch(session);
      return {
        sessionId: session.id,
        platform,
        platformLabel: cfg.label,
        width: cfg.viewport.width,
        height: cfg.viewport.height,
        tips: cfg.tips,
        shortcuts: cfg.shortcuts,
      };
    } catch (error) {
      try { await browser.close(); } catch {}
      throw error;
    }
  }

  async function screen(id) {
    const session = getActive(id);
    const saved = await checkAndSaveIfReady(session);
    if (saved) return { status: 'saved', account: saved };
    const buffer = await session.page.screenshot({ type: 'jpeg', quality: 72 });
    return {
      status: 'ready',
      url: session.page.url(),
      image: `data:image/jpeg;base64,${buffer.toString('base64')}`,
    };
  }

  async function input(id, body) {
    const session = getActive(id);
    const cfg = PLATFORM_CONFIG[session.platform];
    onlyKeys(body, ['type', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'text', 'key', 'deltaY', 'url']);
    const kind = text(body.type, '操作类型', 30);
    const clamp = (value, max) => Math.max(0, Math.min(max, Math.round(Number(value) || 0)));
    const { width, height } = cfg.viewport;
    if (kind === 'click') {
      await session.page.mouse.click(clamp(body.x, width), clamp(body.y, height));
    } else if (kind === 'type') {
      const content = typeof body.text === 'string' ? body.text.slice(0, 200) : '';
      if (!content) fail(400, 'INVALID_INPUT', '请输入内容');
      await session.page.keyboard.insertText(content);
    } else if (kind === 'key') {
      const allowedKeys = new Set(['Backspace', 'Enter', 'Tab', 'Escape', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);
      if (!allowedKeys.has(body.key)) fail(400, 'INVALID_KEY', '不支持的按键');
      await session.page.keyboard.press(body.key);
    } else if (kind === 'drag') {
      const x1 = clamp(body.x1, width), y1 = clamp(body.y1, height);
      const x2 = clamp(body.x2, width), y2 = clamp(body.y2, height);
      await session.page.mouse.move(x1, y1);
      await session.page.mouse.down();
      await session.page.mouse.move(x2, y2, { steps: 16 });
      await session.page.mouse.up();
    } else if (kind === 'scroll') {
      const delta = Math.max(-800, Math.min(800, Math.round(Number(body.deltaY) || 0)));
      await session.page.mouse.wheel(0, delta);
    } else if (kind === 'reload') {
      await session.page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
    } else if (kind === 'goto') {
      const target = text(body.url, '地址', 500);
      let parsed;
      try { parsed = new URL(target); } catch { fail(400, 'INVALID_URL', '目标地址无效'); }
      if (parsed.protocol !== 'https:' || !cfg.allowedHosts.test(parsed.hostname)) {
        fail(403, 'URL_NOT_ALLOWED', '仅允许访问对应电商平台官方页面');
      }
      await session.page.goto(parsed.toString(), { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
    } else {
      fail(400, 'INVALID_INPUT', '不支持的交互类型');
    }
    await new Promise(resolve => setTimeout(resolve, 180));
    const saved = await checkAndSaveIfReady(session);
    if (saved) return { status: 'saved', account: saved };
    return { status: 'ready', url: session.page.url() };
  }

  async function capture(id) {
    const session = getActive(id);
    const saved = await checkAndSaveIfReady(session);
    if (!saved) fail(409, 'LOGIN_NOT_COMPLETE', '尚未检测到完整登录凭证，请确认已在画面中完成验证后再试');
    return { status: 'saved', account: saved };
  }

  async function cancel(id) {
    if (active && (!id || active.id === id)) await destroyActive();
    return { closed: true };
  }

  async function close() {
    closed = true;
    await destroyActive();
  }

  return { isAvailable, start, screen, input, capture, cancel, close };
}
