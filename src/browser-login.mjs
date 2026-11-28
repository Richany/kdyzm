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

const DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const ANDROID_MOBILE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.107 Mobile Safari/537.36';

const PLATFORM_CONFIG = {
  taobao: {
    label: '淘宝',
    layout: 'desktop',
    loginUrl: 'https://login.taobao.com/member/login.jhtml',
    viewport: { width: 1080, height: 720 },
    userAgent: DESKTOP_UA,
    isMobile: false,
    deviceScaleFactor: 1,
    cookieUrls: ['https://taobao.com', 'https://h5api.m.taobao.com', 'https://buyertrade.taobao.com', 'https://pages-g.m.taobao.com'],
    allowedHosts: /(?:^|\.)(?:taobao\.com|tmall\.com|alipay\.com|alibaba\.com|mmstat\.com)$/i,
    tips: '左侧可直接用淘宝 App 扫码登录，右侧可切换「短信登录」输手机号收验证码；登录成功后自动抓取 Cookie 并关闭窗口。',
    shortcuts: [
      { label: '扫码 / 短信登录页', url: 'https://login.taobao.com/member/login.jhtml' },
      { label: '已买到的宝贝', url: 'https://buyertrade.taobao.com/trade/itemlist/list_bought_items.htm' },
    ],
  },
  pdd: {
    label: '拼多多',
    layout: 'mobile',
    loginUrl: 'https://mobile.yangkeduo.com/orders.html',
    viewport: { width: 390, height: 580 },
    userAgent: ANDROID_MOBILE_UA,
    isMobile: false,
    useDomClick: true,
    deviceScaleFactor: 1,
    autoTapText: '手机登录',
    cookieUrls: ['https://mobile.yangkeduo.com', 'https://yangkeduo.com', 'https://m.pinduoduo.net'],
    allowedHosts: /(?:^|\.)(?:yangkeduo\.com|pinduoduo\.com|pinduoduo\.net)$/i,
    tips: '直接在下方填入手机号点「发送验证码」（会自动勾选协议），如画面弹出滑块/图形验证直接拖动或点击；收到短信后填验证码点「勾选同意并登录」，成功后自动保存。',
    shortcuts: [
      { label: '重新打开登录页', url: 'https://mobile.yangkeduo.com/orders.html' },
      { label: '包裹取件页', url: 'https://m.pinduoduo.net/mdkd/package?tab=ID_CODE' },
    ],
  },
  jd: {
    label: '京东',
    layout: 'desktop',
    loginUrl: 'https://passport.jd.com/new/login.aspx?ReturnUrl=https%3A%2F%2Forder.jd.com%2Fcenter%2Flist.action',
    viewport: { width: 1080, height: 720 },
    userAgent: DESKTOP_UA,
    isMobile: false,
    deviceScaleFactor: 1,
    cookieUrls: ['https://jd.com', 'https://order.jd.com', 'https://api.m.jd.com', 'https://details.jd.com'],
    allowedHosts: /(?:^|\.)(?:jd\.com|360buy\.com)$/i,
    tips: '左侧可直接用京东 App 扫码登录，右侧可切换「短信登录」输手机号收验证码；登录成功跳转订单页后自动保存 Cookie。',
    shortcuts: [
      { label: '扫码 / 短信登录页', url: 'https://passport.jd.com/new/login.aspx?ReturnUrl=https%3A%2F%2Forder.jd.com%2Fcenter%2Flist.action' },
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

  async function captureFrame(session) {
    const buffer = await session.page.screenshot({ type: 'jpeg', quality: 78 });
    return {
      status: 'ready',
      url: session.page.url(),
      image: `data:image/jpeg;base64,${buffer.toString('base64')}`,
    };
  }

  async function maybeAutoTap(page, textLabel) {
    if (!textLabel) return;
    try {
      if (typeof page.evaluate === 'function') {
        for (let attempt = 0; attempt < 8; attempt++) {
          const clicked = await page.evaluate(label => {
            const target = document.querySelector('.phone-login')
              || [...document.querySelectorAll('button,a,div,span')].find(el => (el.textContent || '').trim() === label);
            if (!target) return false;
            target.click();
            return true;
          }, textLabel).catch(() => false);
          if (clicked) {
            await new Promise(resolve => setTimeout(resolve, 500));
            return;
          }
          await new Promise(resolve => setTimeout(resolve, 400));
        }
      }
    } catch { /* Landing page may already show inputs or use a different layout. */ }
  }

  async function ensurePddAgreementChecked(page) {
    if (typeof page.evaluate !== 'function') return;
    try {
      await page.evaluate(() => {
        const icon = document.querySelector('.agreement-icon');
        if (icon && !icon.classList.contains('checked')) icon.click();
      });
      await new Promise(resolve => setTimeout(resolve, 150));
    } catch {}
  }

  async function domClickAt(page, cx, cy) {
    if (typeof page.evaluate !== 'function') {
      await page.mouse.click(cx, cy);
      return;
    }
    await page.evaluate(([x, y]) => {
      let el = document.elementFromPoint(x, y);
      if (!el) return;
      if (el.closest?.('.agreement-label') || (el.closest?.('.agreement-wrap') && !el.closest?.('a'))) {
        el = document.querySelector('.agreement-icon') || el;
      }
      const field = el.closest?.('input, textarea') || ((el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') ? el : null);
      if (field) {
        field.focus();
        field.click();
        return;
      }
      const clickable = el.closest?.('button, a, label, [role="button"], .phone-login, .agreement-icon') || el;
      if (typeof clickable.click === 'function') clickable.click();
      else clickable.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    }, [cx, cy]);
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
        deviceScaleFactor: cfg.deviceScaleFactor || 1,
        locale: 'zh-CN',
        timezoneId: 'Asia/Shanghai',
      });
      await context.addInitScript(domMobile => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
        Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN', 'zh', 'en'] });
        if (domMobile) Object.defineProperty(navigator, 'platform', { get: () => 'Linux armv8l' });
        window.chrome = window.chrome || { runtime: {} };
        const injectStyle = () => {
          if (document.getElementById('kdyzm-focus-ring')) return;
          const style = document.createElement('style');
          style.id = 'kdyzm-focus-ring';
          style.textContent = 'input:focus,textarea:focus{outline:2px solid #2861da!important;outline-offset:-2px!important;background:#eef5ff!important;}';
          (document.head || document.documentElement)?.appendChild(style);
        };
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', injectStyle);
        else injectStyle();
        if (domMobile) {
          document.addEventListener('click', event => {
            const target = event.target;
            if (target?.closest?.('.agreement-label')) {
              const icon = document.querySelector('.agreement-icon');
              if (icon) icon.click();
            }
          }, true);
        }
      }, Boolean(cfg.useDomClick));
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      context.on('page', async popup => {
        try {
          await popup.waitForLoadState('domcontentloaded', { timeout: 5000 });
          const nextUrl = popup.url();
          await popup.close();
          if (nextUrl && nextUrl.startsWith('https://')) await page.goto(nextUrl, { waitUntil: 'domcontentloaded' });
        } catch {}
      });
      await page.goto(cfg.loginUrl, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
      if (cfg.autoTapText) await maybeAutoTap(page, cfg.autoTapText);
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
        layout: cfg.layout,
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
    return captureFrame(session);
  }

  async function input(id, body) {
    const session = getActive(id);
    const cfg = PLATFORM_CONFIG[session.platform];
    onlyKeys(body, ['type', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'text', 'key', 'deltaY', 'url', 'phone', 'code']);
    const kind = text(body.type, '操作类型', 30);
    const clamp = (value, max) => Math.max(0, Math.min(max, Math.round(Number(value) || 0)));
    const { width, height } = cfg.viewport;
    if (kind === 'click') {
      const cx = clamp(body.x, width), cy = clamp(body.y, height);
      if (cfg.useDomClick) {
        await domClickAt(session.page, cx, cy);
      } else {
        await session.page.mouse.click(cx, cy);
      }
    } else if (kind === 'pdd-send-code') {
      if (session.platform !== 'pdd') fail(400, 'INVALID_PLATFORM', '仅拼多多登录会话支持此快捷操作');
      const phone = text(body.phone, '手机号', 20).replace(/\s+/g, '');
      if (!/^\+?\d{5,20}$/.test(phone)) fail(400, 'INVALID_PHONE', '请输入正确的手机号码');
      if (typeof session.page.locator === 'function') {
        const covered = await session.page.evaluate(() => {
          const inp = document.querySelector('#user-mobile');
          if (!inp) return true;
          const r = inp.getBoundingClientRect();
          const top = document.elementFromPoint(r.x + 20, r.y + r.height / 2);
          return top !== inp;
        }).catch(() => false);
        if (covered) await maybeAutoTap(session.page, '手机登录');
        const mobileInput = session.page.locator('#user-mobile').first();
        const ok = await mobileInput.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false);
        if (!ok) fail(409, 'INPUT_NOT_FOUND', '当前画面未出现拼多多手机号输入框，请点「重新打开登录页」');
        await mobileInput.fill(phone, { force: true });
        await ensurePddAgreementChecked(session.page);
        await session.page.evaluate(() => {
          const btn = [...document.querySelectorAll('button')].find(b => /发送验证码|重新发送/.test(b.textContent || ''));
          if (btn) btn.click();
        });
      }
      await new Promise(resolve => setTimeout(resolve, 650));
    } else if (kind === 'pdd-login') {
      if (session.platform !== 'pdd') fail(400, 'INVALID_PLATFORM', '仅拼多多登录会话支持此快捷操作');
      const code = text(body.code, '验证码', 20).replace(/\s+/g, '');
      const phone = body.phone ? text(body.phone, '手机号', 20).replace(/\s+/g, '') : '';
      if (typeof session.page.locator === 'function') {
        if (phone) {
          const mobileInput = session.page.locator('#user-mobile').first();
          if (await mobileInput.isVisible({ timeout: 500 }).catch(() => false)) {
            const currentVal = await mobileInput.inputValue().catch(() => '');
            if (currentVal !== phone) await mobileInput.fill(phone, { force: true });
          }
        }
        const codeInput = session.page.locator('#input-code').first();
        const ok = await codeInput.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false);
        if (!ok) fail(409, 'INPUT_NOT_FOUND', '当前画面未出现拼多多验证码输入框');
        await codeInput.fill(code, { force: true });
        await ensurePddAgreementChecked(session.page);
        await session.page.evaluate(() => {
          const btn = document.querySelector('#submit-button')
            || [...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '登录');
          if (btn) btn.click();
        });
      }
      await new Promise(resolve => setTimeout(resolve, 850));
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
      await session.page.mouse.move(x2, y2, { steps: 18 });
      await session.page.mouse.up();
    } else if (kind === 'scroll') {
      const delta = Math.max(-800, Math.min(800, Math.round(Number(body.deltaY) || 0)));
      await session.page.mouse.wheel(0, delta);
    } else if (kind === 'reload') {
      await session.page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
      if (cfg.autoTapText) await maybeAutoTap(session.page, cfg.autoTapText);
    } else if (kind === 'goto') {
      const target = text(body.url, '地址', 500);
      let parsed;
      try { parsed = new URL(target); } catch { fail(400, 'INVALID_URL', '目标地址无效'); }
      if (parsed.protocol !== 'https:' || !cfg.allowedHosts.test(parsed.hostname)) {
        fail(403, 'URL_NOT_ALLOWED', '仅允许访问对应电商平台官方页面');
      }
      await session.page.goto(parsed.toString(), { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
      if (cfg.autoTapText && target === cfg.loginUrl) await maybeAutoTap(session.page, cfg.autoTapText);
    } else {
      fail(400, 'INVALID_INPUT', '不支持的交互类型');
    }
    await new Promise(resolve => setTimeout(resolve, 220));
    const saved = await checkAndSaveIfReady(session);
    if (saved) return { status: 'saved', account: saved };
    return captureFrame(session);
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
