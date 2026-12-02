import http from 'node:http';
import { readFileSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { SESSION_COOKIE_NAME } from '../store/config.mjs';
import { HttpError, RateLimiter, fail } from '../store/crypto.mjs';
import { parsePickupSms } from '../core/sms-parser.mjs';
import { findChromiumExecutable } from '../providers/browser-pool.mjs';
import { PLATFORMS } from '../providers/registry.mjs';
import { miBindPhone, miListPhones, miUnbindPhone } from '../providers/mi.mjs';
import { lookupWaybillPublic } from '../providers/manual-lookup.mjs';
import { createFengchaoAuth } from '../providers/fengchao.mjs';
import { createTaobaoQrAuth } from '../auth/taobao-qr.mjs';
import { createBookmarkletManager } from '../auth/bookmarklet.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "connect-src 'self' ws: wss:",
  "frame-ancestors 'none'",
].join('; ');

function readJsonBody(req, limitBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        req.destroy();
        reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', '请求体过大'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpError(400, 'INVALID_JSON', 'JSON 格式无效'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': CSP,
    ...extraHeaders,
  });
  res.end(body);
}

function setSessionCookieHeader(req, value, maxAgeSec = 30 * 86400) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const secure = forwardedProto === 'https' || req.socket?.encrypted;
  const parts = [
    `${SESSION_COOKIE_NAME}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
    ...(secure ? ['Secure'] : []),
  ];
  return parts.join('; ');
}

export function createServer({
  config,
  store,
  scheduler,
  notifier,
  wsScreencast,
  browserPool = null,
  publicDir,
  fetchImpl = fetch,
  now = Date.now,
  version = '5.0.2',
}) {
  const limiter = new RateLimiter(now);
  const sseClients = new Set();
  const fengchaoAuth = createFengchaoAuth({ fetchImpl, now });
  const taobaoQrAuth = createTaobaoQrAuth({ fetchImpl, now });
  const bookmarkletMgr = createBookmarkletManager({ now });

  function broadcast(event, payload = {}) {
    const line = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(line);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function extractToken(req) {
    const header = req.headers['x-admin-token'] || '';
    const auth = req.headers.authorization || '';
    if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
      return auth.slice(7).trim();
    }
    return String(header || '');
  }

  function isAuthed(req) {
    return config.isAuthenticated(extractToken(req), req.headers.cookie || '');
  }

  function requireAdmin(req) {
    config.authenticate(extractToken(req), req.headers.cookie || '');
  }

  function requireReadAccess(req) {
    if (config.authMode === 'full' || !config.initialized) {
      requireAdmin(req);
    }
  }

  function serverOrigin(req) {
    if (config.baseUrl) return config.baseUrl;
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    const host = req.headers.host || '127.0.0.1:8787';
    return `${proto}://${host}`;
  }

  const sseHeartbeat = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 25_000);

  async function handleApi(req, res, url) {
    const method = req.method || 'GET';
    const path = url.pathname;
    const ip = req.socket?.remoteAddress || 'unknown';

    // Health check (always unauthenticated)
    if (method === 'GET' && path === '/health') {
      return sendJson(res, 200, { ok: true, version, initialized: config.initialized });
    }

    // Legacy 404 compatibility guard for removed Android endpoints
    if (path === '/v1/pairing-codes' || path === '/v1/admin/devices' || path.startsWith('/app-updates/')) {
      return sendJson(res, 404, { code: 'NOT_FOUND', error: 'Web 精简版已移除设备配对接口' });
    }

    // Setup status & initialization
    if (method === 'GET' && (path === '/v1/setup' || path === '/v1/admin/setup')) {
      return sendJson(res, 200, config.status());
    }
    if (method === 'POST' && (path === '/v1/setup' || path === '/v1/admin/setup')) {
      limiter.check(`setup:${ip}`, 10, 60_000);
      const body = await readJsonBody(req);
      const out = await config.setup(body);
      const cookie = config.issueCookieSession();
      return sendJson(res, 200, out, { 'Set-Cookie': setSessionCookieHeader(req, cookie.value) });
    }

    // Login / Logout / Session / Password
    if (method === 'POST' && (path === '/v1/auth/login' || path === '/v1/admin/login')) {
      limiter.check(`login:${ip}`, 12, 60_000);
      const body = await readJsonBody(req);
      const sess = await config.login(body.password, body.username);
      const cookie = config.issueCookieSession();
      return sendJson(
        res,
        200,
        { ok: true, token: sess.token, expiresAt: sess.expiresAt, username: config.username },
        { 'Set-Cookie': setSessionCookieHeader(req, cookie.value) },
      );
    }

    if (method === 'POST' && (path === '/v1/auth/logout' || path === '/v1/admin/logout')) {
      config.logout(extractToken(req));
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': setSessionCookieHeader(req, '', 0) });
    }

    if (method === 'GET' && (path === '/v1/session' || path === '/v1/web/session')) {
      return sendJson(res, 200, {
        version,
        initialized: config.initialized,
        mode: config.mode,
        authMode: config.authMode,
        authenticated: isAuthed(req),
        username: isAuthed(req) ? config.username : '',
        publicIdentityCodes: config.publicIdentityCodes,
        autoSyncEnabled: config.autoSyncEnabled,
        browserLoginAvailable: Boolean(findChromiumExecutable()),
        platforms: Object.values(PLATFORMS),
      });
    }

    if (method === 'GET' && path === '/v1/admin/status') {
      requireAdmin(req);
      return sendJson(res, 200, {
        ok: true,
        version,
        initialized: config.initialized,
        mode: config.mode,
        authMode: config.authMode,
        baseUrl: config.baseUrl,
        lanBaseUrl: config.lanBaseUrl,
        publicIdentityCodes: config.publicIdentityCodes,
        autoSyncEnabled: config.autoSyncEnabled,
        browserLoginAvailable: Boolean(findChromiumExecutable()),
        accountCount: store.accounts().length,
      });
    }

    if (method === 'POST' && (path === '/v1/settings/password' || path === '/v1/admin/password')) {
      requireAdmin(req);
      const body = await readJsonBody(req);
      const sess = await config.changePassword(extractToken(req), body.currentPassword, body.password, req.headers.cookie || '');
      const cookie = config.issueCookieSession();
      return sendJson(
        res,
        200,
        { ok: true, token: sess.token },
        { 'Set-Cookie': setSessionCookieHeader(req, cookie.value) },
      );
    }

    // SSE live updates
    if (method === 'GET' && path === '/v1/events') {
      requireReadAccess(req);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ ts: now() })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    // Parcels (readonly mode allows anonymous GET; mutations require admin)
    if (method === 'GET' && (path === '/v1/parcels' || path === '/v1/admin/parcels')) {
      requireReadAccess(req);
      const status = url.searchParams.get('status') || '';
      const q = url.searchParams.get('q') || '';
      const includePicked = url.searchParams.get('includePicked') !== 'false';
      const parcels = store.listParcels({ status, q, includePicked });
      const accounts = store.accounts().map((a) => ({
        id: a.id,
        platform: a.platform,
        label: a.label,
        enabled: a.enabled !== false,
        status: a.status,
        error: a.error,
        lastSuccessAt: a.lastSuccessAt,
      }));
      return sendJson(res, 200, { parcels, shipments: parcels, accounts });
    }

    if (method === 'POST' && path === '/v1/parcels/parse-sms') {
      requireAdmin(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, { parsed: parsePickupSms(body.text) });
    }

    if (method === 'POST' && path === '/v1/parcels/manual') {
      requireAdmin(req);
      const body = await readJsonBody(req);
      let enriched = {};
      if (body.waybillNo && body.lookupTrace !== false) {
        const cnAccount = store.accounts().find((a) => a.enabled && a.status !== 'expired' && ['cainiao', 'taobao'].includes(a.platform));
        const cnCookie = cnAccount ? store.cookie(cnAccount.id) : '';
        try {
          const looked = await lookupWaybillPublic(body.waybillNo, { cookie: cnCookie, fetchImpl, now });
          enriched = {
            carrier: body.carrier || looked.carrier,
            productTitle: body.productTitle || looked.productTitle,
            productImage: body.productImage || looked.productImage,
            events: looked.events,
          };
        } catch {
          // Proceed with manual input even if public lookup returns nothing yet
        }
      }
      const parcel = store.addManualParcel({ ...enriched, ...body });
      broadcast('parcels_changed', { reason: 'manual_add', parcelId: parcel.id });
      return sendJson(res, 201, { parcel });
    }

    if (method === 'POST' && path === '/v1/parcels/lookup') {
      requireAdmin(req);
      const body = await readJsonBody(req);
      const cnAccount = store.accounts().find((a) => a.enabled && a.status !== 'expired' && ['cainiao', 'taobao'].includes(a.platform));
      const cnCookie = cnAccount ? store.cookie(cnAccount.id) : '';
      const result = await lookupWaybillPublic(body.waybillNo, { cookie: cnCookie, fetchImpl, now });
      return sendJson(res, 200, { result });
    }

    const parcelPatchMatch = path.match(/^\/v1\/parcels\/([^/]+)$/);
    if (parcelPatchMatch && method === 'PATCH') {
      requireAdmin(req);
      const body = await readJsonBody(req);
      const parcel = store.updateParcel(decodeURIComponent(parcelPatchMatch[1]), body);
      broadcast('parcels_changed', { reason: 'update', parcelId: parcel.id });
      return sendJson(res, 200, { parcel });
    }

    if (parcelPatchMatch && method === 'DELETE') {
      requireAdmin(req);
      const out = store.deleteParcel(decodeURIComponent(parcelPatchMatch[1]));
      broadcast('parcels_changed', { reason: 'delete', parcelId: out.id });
      return sendJson(res, 200, out);
    }

    // Identity codes
    const idMatch = path.match(/^\/v1\/identity-codes\/(cainiao|pdd|jd)$/);
    if (idMatch && method === 'GET') {
      if (!config.publicIdentityCodes) requireAdmin(req);
      const force = url.searchParams.get('force') === '1';
      const accountId = url.searchParams.get('accountId') || '';
      const identity = await scheduler.fetchIdentityCode(idMatch[1], { accountId, force });
      return sendJson(res, 200, { identity });
    }

    // Accounts CRUD & Sync
    if (method === 'GET' && (path === '/v1/accounts' || path === '/v1/admin/accounts')) {
      requireAdmin(req);
      return sendJson(res, 200, { accounts: store.accounts() });
    }

    if (method === 'POST' && (path === '/v1/accounts' || path === '/v1/admin/accounts')) {
      requireAdmin(req);
      const body = await readJsonBody(req);
      const account = store.saveAccount(body, undefined, { fixture: Boolean(body.fixture) });
      broadcast('accounts_changed', { reason: 'created', accountId: account.id });
      if (account.enabled && !account.fixture) {
        scheduler.syncAccount(account.id, { manual: true }).catch(() => {});
      }
      return sendJson(res, 201, { account });
    }

    if (method === 'POST' && path === '/v1/accounts/cainiao-from-taobao') {
      requireAdmin(req);
      const body = await readJsonBody(req);
      const taobaoAcc = body.taobaoAccountId
        ? store.account(body.taobaoAccountId)
        : store.accounts().find((a) => a.platform === 'taobao' && a.enabled);
      if (!taobaoAcc || taobaoAcc.platform !== 'taobao') {
        fail(404, 'TAOBAO_NOT_FOUND', '未找到可用的淘宝账号，请先登录淘宝或直接扫码添加菜鸟');
      }
      const cookie = store.cookie(taobaoAcc.id);
      const account = store.saveAccount({
        platform: 'cainiao',
        label: body.label || `菜鸟 (${taobaoAcc.label})`,
        cookie,
        enabled: true,
      });
      broadcast('accounts_changed', { reason: 'created', accountId: account.id });
      scheduler.syncAccount(account.id, { manual: true }).catch(() => {});
      return sendJson(res, 201, { account });
    }

    const accMatch = path.match(/^\/v1\/(?:admin\/)?accounts\/([^/]+)$/);
    if (accMatch && method === 'PATCH') {
      requireAdmin(req);
      const id = decodeURIComponent(accMatch[1]);
      const body = await readJsonBody(req);
      const account = store.saveAccount(body, id);
      broadcast('accounts_changed', { reason: 'updated', accountId: id });
      return sendJson(res, 200, { account });
    }

    if (accMatch && method === 'DELETE') {
      requireAdmin(req);
      const id = decodeURIComponent(accMatch[1]);
      const out = store.deleteAccount(id);
      browserPool?.removeProfile?.(id).catch(() => {});
      broadcast('accounts_changed', { reason: 'deleted', accountId: id });
      broadcast('parcels_changed', { reason: 'account_deleted', accountId: id });
      return sendJson(res, 200, out);
    }

    const syncAccMatch = path.match(/^\/v1\/accounts\/([^/]+)\/sync$/);
    if (syncAccMatch && method === 'POST') {
      requireAdmin(req);
      const result = await scheduler.syncAccount(decodeURIComponent(syncAccMatch[1]), { manual: true });
      return sendJson(res, 200, result);
    }

    if (method === 'POST' && path === '/v1/sync-all') {
      requireAdmin(req);
      const results = await scheduler.syncAll({ manual: true });
      return sendJson(res, 200, { ok: true, results });
    }

    // Mi bound phones management
    const miPhoneMatch = path.match(/^\/v1\/accounts\/([^/]+)\/mi-phones$/);
    if (miPhoneMatch && method === 'GET') {
      requireAdmin(req);
      const id = decodeURIComponent(miPhoneMatch[1]);
      return sendJson(res, 200, { phones: miListPhones(store.cookie(id)) });
    }
    if (miPhoneMatch && method === 'POST') {
      requireAdmin(req);
      const id = decodeURIComponent(miPhoneMatch[1]);
      const body = await readJsonBody(req);
      const resBind = miBindPhone(store.cookie(id), body.phone);
      store.refreshCookieInPlace(id, resBind.credential);
      return sendJson(res, 200, { phones: resBind.phones });
    }
    const miPhoneDelMatch = path.match(/^\/v1\/accounts\/([^/]+)\/mi-phones\/([^/]+)$/);
    if (miPhoneDelMatch && method === 'DELETE') {
      requireAdmin(req);
      const id = decodeURIComponent(miPhoneDelMatch[1]);
      const pid = decodeURIComponent(miPhoneDelMatch[2]);
      const resUnbind = miUnbindPhone(store.cookie(id), pid);
      store.refreshCookieInPlace(id, resUnbind.credential);
      return sendJson(res, 200, { phones: resUnbind.phones });
    }

    // Fast Auth Flows: Taobao/Cainiao Native QR, Fengchao Native SMS, WS Browser Login, Bookmarklet
    if (method === 'POST' && path === '/v1/auth/taobao-qr/start') {
      requireAdmin(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, await taobaoQrAuth.createSession(body));
    }
    const qrPollMatch = path.match(/^\/v1\/auth\/taobao-qr\/([^/]+)$/);
    if (qrPollMatch && method === 'GET') {
      requireAdmin(req);
      const poll = await taobaoQrAuth.pollSession(decodeURIComponent(qrPollMatch[1]));
      if (poll.status === 'CONFIRMED') {
        const accountId = url.searchParams.get('accountId') || undefined;
        const saved = store.saveAccount(
          { platform: poll.platform, label: poll.label, cookie: poll.cookie, enabled: true },
          accountId,
        );
        broadcast('accounts_changed', { reason: 'qr_login', accountId: saved.id });
        scheduler.syncAccount(saved.id, { manual: true }).catch(() => {});
        return sendJson(res, 200, { status: 'CONFIRMED', account: saved });
      }
      return sendJson(res, 200, poll);
    }

    if (method === 'POST' && path === '/v1/auth/fengchao/send-code') {
      requireAdmin(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, await fengchaoAuth.sendCode(body.mobile));
    }
    if (method === 'POST' && path === '/v1/auth/fengchao/login') {
      requireAdmin(req);
      const body = await readJsonBody(req);
      const logged = await fengchaoAuth.login(body.mobile, body.code);
      const saved = store.saveAccount(
        {
          platform: 'fengchao',
          label: body.label || `丰巢 (${logged.maskedMobile})`,
          cookie: logged.credential,
          enabled: true,
        },
        body.accountId || undefined,
      );
      broadcast('accounts_changed', { reason: 'fengchao_login', accountId: saved.id });
      scheduler.syncAccount(saved.id, { manual: true }).catch(() => {});
      return sendJson(res, 200, { account: saved });
    }

    if (method === 'POST' && path === '/v1/auth/browser/start') {
      requireAdmin(req);
      const body = await readJsonBody(req);
      const session = await wsScreencast.startSession(body);
      return sendJson(res, 200, session);
    }
    const browserDelMatch = path.match(/^\/v1\/auth\/browser\/([^/]+)$/);
    if (browserDelMatch && method === 'DELETE') {
      requireAdmin(req);
      await wsScreencast.closeSession(decodeURIComponent(browserDelMatch[1]));
      return sendJson(res, 200, { closed: true });
    }

    if (method === 'POST' && path === '/v1/auth/bookmarklet/token') {
      requireAdmin(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, bookmarkletMgr.issueToken({ ...body, serverOrigin: serverOrigin(req) }));
    }
    if (method === 'OPTIONS' && path === '/v1/auth/bookmarklet/ingest') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      return res.end();
    }
    if (method === 'POST' && path === '/v1/auth/bookmarklet/ingest') {
      const body = await readJsonBody(req);
      const cors = { 'Access-Control-Allow-Origin': '*' };
      try {
        const ingested = bookmarkletMgr.peekIngest(body);
        const saved = store.saveAccount(
          {
            platform: ingested.platform,
            label: ingested.label,
            cookie: ingested.cookie,
            enabled: true,
          },
          ingested.accountId || undefined,
        );
        bookmarkletMgr.markConsumed(ingested.token);
        broadcast('accounts_changed', { reason: 'bookmarklet', accountId: saved.id });
        scheduler.syncAccount(saved.id, { manual: true }).catch(() => {});
        return sendJson(res, 200, { ok: true, account: saved }, cors);
      } catch (err) {
        return sendJson(res, err?.status || 400, { ok: false, error: err?.message || '同步失败' }, cors);
      }
    }

    // Notifications + Test
    if (method === 'GET' && path === '/v1/notifications') {
      requireAdmin(req);
      return sendJson(res, 200, { channels: store.notificationChannels({ includeSecrets: false }) });
    }
    if (method === 'POST' && path === '/v1/notifications') {
      requireAdmin(req);
      const body = await readJsonBody(req);
      const channel = store.saveNotificationChannel(body, body.id || undefined);
      return sendJson(res, 201, { channel });
    }
    if (method === 'POST' && path === '/v1/notifications/test') {
      requireAdmin(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, await notifier.sendTest(body));
    }
    const notifyDelMatch = path.match(/^\/v1\/notifications\/([^/]+)$/);
    if (notifyDelMatch && method === 'DELETE') {
      requireAdmin(req);
      return sendJson(res, 200, store.deleteNotificationChannel(decodeURIComponent(notifyDelMatch[1])));
    }

    // Station Aliases
    if (method === 'GET' && path === '/v1/stations/aliases') {
      requireAdmin(req);
      return sendJson(res, 200, { aliases: store.stationAliases() });
    }
    if (method === 'POST' && path === '/v1/stations/aliases') {
      requireAdmin(req);
      const body = await readJsonBody(req);
      const alias = store.saveStationAlias(body);
      broadcast('parcels_changed', { reason: 'alias' });
      return sendJson(res, 201, { alias });
    }
    const aliasDelMatch = path.match(/^\/v1\/stations\/aliases\/([^/]+)$/);
    if (aliasDelMatch && method === 'DELETE') {
      requireAdmin(req);
      const out = store.deleteStationAlias(decodeURIComponent(aliasDelMatch[1]));
      broadcast('parcels_changed', { reason: 'alias' });
      return sendJson(res, 200, out);
    }

    // Sync logs
    if (method === 'GET' && path === '/v1/logs') {
      requireAdmin(req);
      return sendJson(res, 200, { logs: store.syncLogs(200) });
    }
    if (method === 'DELETE' && path === '/v1/logs') {
      requireAdmin(req);
      store.clearSyncLogs();
      return sendJson(res, 200, { ok: true });
    }

    // Settings
    if (method === 'PATCH' && (path === '/v1/settings' || path === '/v1/admin/settings')) {
      requireAdmin(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, config.settings(body));
    }

    // Backup Export & Import
    if (method === 'GET' && path === '/v1/backup/export') {
      requireAdmin(req);
      return sendJson(res, 200, store.exportBackup());
    }
    if (method === 'POST' && path === '/v1/backup/import') {
      requireAdmin(req);
      const body = await readJsonBody(req, 5 * 1024 * 1024);
      const result = store.importBackup(body);
      broadcast('parcels_changed', { reason: 'backup_import' });
      return sendJson(res, 200, result);
    }

    return sendJson(res, 404, { code: 'NOT_FOUND', error: '接口不存在' });
  }

  function serveStatic(req, res, url) {
    let relPath = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    const root = normalize(publicDir);
    const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
    const resolved = normalize(join(root, relPath));
    if (resolved !== root && !resolved.startsWith(rootPrefix)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    try {
      const content = readFileSync(resolved);
      const ext = extname(resolved).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': CSP,
      });
      res.end(content);
    } catch {
      res.writeHead(404);
      res.end('Not Found');
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    try {
      if (url.pathname.startsWith('/v1/') || url.pathname === '/health' || url.pathname.startsWith('/app-updates/')) {
        await handleApi(req, res, url);
      } else {
        serveStatic(req, res, url);
      }
    } catch (err) {
      if (!res.headersSent) {
        const status = err?.status || (err?.code === 'ACCOUNT_EXPIRED' ? 401 : 500);
        sendJson(res, status, { code: err?.code || 'INTERNAL_ERROR', error: err?.message || '服务内部错误' });
      }
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const handled = wsScreencast.handleUpgrade(req, socket, head, (r) => isAuthed(r));
    if (!handled) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
    }
  });

  server.emitSse = broadcast;
  server.on('close', () => clearInterval(sseHeartbeat));
  return server;
}
