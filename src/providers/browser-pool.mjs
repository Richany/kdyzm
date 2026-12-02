import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

export const CHROMIUM_CANDIDATES = [
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
].filter(Boolean);

export const CHROMIUM_LAUNCH_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-blink-features=AutomationControlled',
  '--lang=zh-CN',
];

export const DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
export const ANDROID_MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.107 Mobile Safari/537.36';

export function findChromiumExecutable() {
  for (const candidate of CHROMIUM_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  return '';
}

function safeSegment(accountId) {
  const cleaned = String(accountId || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!cleaned || cleaned.length > 128) return '';
  return cleaned;
}

export function createBrowserPool({ dataDir = '' } = {}) {
  const baseDir = dataDir ? join(dataDir, 'browser-profiles') : '';
  const queues = new Map();
  const interactiveClaims = new Set();

  function profilePath(accountId) {
    if (!baseDir) return '';
    const seg = safeSegment(accountId);
    return seg ? join(baseDir, seg) : '';
  }

  function hasProfile(accountId) {
    const dir = profilePath(accountId);
    return Boolean(dir && existsSync(dir));
  }

  function ensureProfilePath(accountId) {
    const dir = profilePath(accountId);
    if (!dir) return '';
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  function claimInteractive(accountId) {
    const key = safeSegment(accountId);
    if (!key) return () => {};
    interactiveClaims.add(key);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      interactiveClaims.delete(key);
    };
  }

  async function withLock(accountId, fn) {
    const key = safeSegment(accountId) || '__ephemeral__';
    const prev = queues.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    const next = prev.catch(() => {}).then(() => current);
    queues.set(key, next);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (queues.get(key) === next) queues.delete(key);
    }
  }

  function isLocked(accountId) {
    const key = safeSegment(accountId);
    return Boolean(key && (queues.has(key) || interactiveClaims.has(key)));
  }

  async function removeProfile(accountId) {
    const dir = profilePath(accountId);
    if (!dir) return;
    await withLock(accountId, async () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failure
      }
    });
  }

  return { baseDir, profilePath, hasProfile, ensureProfilePath, claimInteractive, withLock, isLocked, removeProfile };
}

export function parseCookiePairs(cookieHeader = '') {
  const pairs = [];
  for (const part of String(cookieHeader || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!name || /[\s;\x00-\x1f\x7f]/.test(name) || /[^\x20-\x7e]/.test(value)) continue;
    pairs.push({ name, value });
  }
  return pairs;
}

export async function seedCookiesIntoContext(context, cookieHeader, domains = ['.yangkeduo.com', '.pinduoduo.net']) {
  const pairs = parseCookiePairs(cookieHeader);
  if (!pairs.length) return;
  const cookies = [];
  for (const domain of domains) {
    for (const { name, value } of pairs) {
      cookies.push({ name, value, domain, path: '/', secure: true, sameSite: 'Lax' });
    }
  }
  await context.addCookies(cookies).catch(() => {});
}

/**
 * Safe DOM-click helper avoiding Debian Chromium 156's hanging `page.touchscreen.tap()`.
 */
export async function safeDomClickByText(page, labels = []) {
  return page
    .evaluate((targets) => {
      const elements = Array.from(document.querySelectorAll('button, a, div, span'));
      for (const target of targets) {
        const hit = elements.find((el) => {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const text = (el.innerText || el.textContent || '').trim();
          return text === target || (text.length <= 16 && text.includes(target));
        });
        if (hit) {
          if (typeof hit.focus === 'function') hit.focus();
          hit.click();
          return true;
        }
      }
      return false;
    }, labels)
    .catch(() => false);
}
