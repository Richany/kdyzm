import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { Store } from './store.mjs';
import { AdminConfiguration, COOKIE_SESSION_DURATION, SESSION_COOKIE_NAME } from './configuration.mjs';
import { createBrowserLoginManager } from './browser-login.mjs';
import { createCollector } from './collectors.mjs';
import { LogisticsRuleStore } from './logistics-rule-store.mjs';
import { createSyncJobs } from './sync-jobs.mjs';
import { StationStore, enqueuePlatformCandidates, enqueueStationProposal } from './stations.mjs';
import { StationAiJobs } from './station-ai.mjs';
import { MatchingFeedbackStore } from './matching-feedback.mjs';
import { AiAssistance } from './ai-assistance.mjs';
import { LogisticsAiJobs } from './logistics-ai.mjs';
import { LogisticsDailyLearning } from './logistics-daily-learning.mjs';
import { RecognitionWorkflow } from './recognition-workflow.mjs';
import { RecognitionAi } from './recognition-ai.mjs';
import { createRecognitionApi } from './recognition-api.mjs';
import { DiagnosticAccess } from './diagnostic-access.mjs';
import { createDiagnosticApi } from './diagnostic-api.mjs';
import { clientSnapshot, shipmentDetails } from './client-snapshot.mjs';
import { stationKey } from './station-text.mjs';
import { PickupCompletionAi } from './pickup-completion-ai.mjs';
import { serverVersion } from './version.mjs';
import { orderRetention } from './order-retention.mjs';
import { createCookieSyncHandler } from './cookie-sync.mjs';
import { createInteractionDiagnostics } from './interaction-diagnostics.mjs';
import { fail, hash, HttpError, onlyKeys, publicUrl, RateLimiter } from './security.mjs';

const PUBLIC = new URL('../public/', import.meta.url);
const STATIC = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/admin.js', ['admin.js', 'text/javascript; charset=utf-8']],
  ['/parcels-web.js', ['parcels-web.js', 'text/javascript; charset=utf-8']],
  ['/parcels-web.css', ['parcels-web.css', 'text/css; charset=utf-8']],
  ['/browser-login.js', ['browser-login.js', 'text/javascript; charset=utf-8']],
  ['/browser-login.css', ['browser-login.css', 'text/css; charset=utf-8']],
  ['/station-admin.js', ['station-admin.js', 'text/javascript; charset=utf-8']],
  ['/station-admin.css', ['station-admin.css', 'text/css; charset=utf-8']],
  ['/sync-status.js', ['sync-status.js', 'text/javascript; charset=utf-8']],
  ['/admin.css', ['admin.css', 'text/css; charset=utf-8']],
  ['/logistics-admin.js', ['logistics-admin.js', 'text/javascript; charset=utf-8']],
  ['/pickup-completion-admin.js', ['pickup-completion-admin.js', 'text/javascript; charset=utf-8']],
  ['/station-location.js', ['station-location.js', 'text/javascript; charset=utf-8']],
]);

async function bodyOf(req) {
  if (!(req.headers['content-type'] || '').startsWith('application/json')) fail(415, 'JSON_REQUIRED', '请使用 application/json');
  let length = 0;
  const chunks = [];
  for await (const chunk of req) { length += chunk.length; if (length > 65536) fail(413, 'BODY_TOO_LARGE', '请求过大'); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail(400, 'INVALID_JSON', 'JSON格式不正确'); }
}
function send(res, status, data, extra = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
  res.end(data === undefined ? undefined : JSON.stringify(data));
}

export function createService({ filename = ':memory:', encryptionKey, adminToken, baseUrl, lanBaseUrl,
  now = Date.now, collector, fixture = false, scheduler = true, corsOrigins = [], log = console.log, aiRequest,
  enableDeviceApi = true, authMode = 'full', launchBrowser } = {}) {
  if (!['full', 'readonly', 'none'].includes(authMode)) throw new Error('AUTH_MODE must be one of: full, readonly, none');
  const origins = new Set(corsOrigins.map(publicUrl));
  const configuration = new AdminConfiguration({ filename, encryptionKey, adminToken, baseUrl, lanBaseUrl, now, log });
  let logisticsRules;
  const getLogisticsRules = () => logisticsRules.read().rules;
  const store = new Store({ filename, key: configuration.key, now, getLogisticsRules });
  logisticsRules = new LogisticsRuleStore(store.db, now, { onRulesChanged: rules => store.refreshLogisticsRules(rules) });
  const stations = new StationStore({ db: store.db, key: configuration.key, now, onRulesChanged: catalog => store.refreshStationRecognition(catalog) });
  store.getStationRules = () => stations.stationRules();
  const matchingFeedback = new MatchingFeedbackStore({ store, stations, now });
  let jobs, recognitionAi;
  const recognition = new RecognitionWorkflow({ store, now, automaticEvents: scheduler,
    requestOrder: (accountId, orderId) => jobs.request(accountId, orderId), analyze: task => recognitionAi.analyze(task),
    refreshAnalysis: task => recognitionAi?.refresh(task),
    authorizeReport: task => {
      const owner = store.devices().find(device => device.id === task.deviceId && !device.revokedAt);
      return !!owner && task.candidateShipmentIds.every(id => store.canRead(owner, store.shipment(id)));
    } });
  const stationAi = new StationAiJobs({ stations, now, automaticEvents: scheduler,
    allowAutomatic: candidate => candidate.source === 'manual' || recognition.tasks().some(task => {
      const shipment = store.shipment(task.shipmentId);
      return shipment && recognition.allowAutomatic(shipment) && [task.source?.station, shipment.station]
        .some(name => name && stationKey(name) === stationKey(candidate.stationName));
    }), ...(aiRequest ? { request: aiRequest } : {}) });
  const aiAssistance = new AiAssistance({ stations, now, ...(aiRequest ? { request: aiRequest } : {}) });
  const logisticsAi = new LogisticsAiJobs({ stations, rules: logisticsRules, store, assistance: aiAssistance, now, automaticEvents: scheduler,
    allowAutomatic: (shipment, target) => recognition.allowAutomatic(shipment, target) });
  const logisticsDaily = new LogisticsDailyLearning({ store, stations, logisticsAi, now, automaticEvents: scheduler });
  recognitionAi = new RecognitionAi({ store, stations, logisticsAi, assistance: aiAssistance, workflow: recognition, now });
  const recognitionApi = createRecognitionApi({ store, workflow: recognition, recognitionAi, stations, logisticsRules, logisticsDaily, now });
  const diagnosticAccess = new DiagnosticAccess({ store, now });
  const interactionDiagnostics = createInteractionDiagnostics({ now });
  const diagnosticApi = createDiagnosticApi({ store, workflow: recognition, interactions: interactionDiagnostics, matchingFeedback });
  const pickupCompletion = store.pickupCompletion;
  const pickupCompletionAi = new PickupCompletionAi({ store, completionStore: pickupCompletion, stations, assistance: aiAssistance, now, automaticEvents: scheduler });
  const enrichCandidates = (accountIds, shipmentIds) => {
    store.refreshStationRecognition(stations.stationRules().stations, shipmentIds);
    const snapshot = shipmentIds ? { shipments: shipmentIds.map(id => store.shipment(id)).filter(shipment => shipment
      && !orderRetention(store.order(shipment.orderId), now()).archived) } : store.snapshot(accountIds);
    recognition.observe(snapshot);
    enqueuePlatformCandidates(stations, { shipments: snapshot.shipments.filter(shipment => recognition.allowAutomatic(shipment)) }, now());
    logisticsAi.intake(snapshot);
    pickupCompletionAi.intake(snapshot);
  };
  const unsubscribeOptimization = stations.onAiConfigChange(() => {
    if (stations.aiConfig().enabled) enrichCandidates(store.accounts().filter(account => account.enabled).map(account => account.id));
  });
  if (stations.aiConfig().enabled) enrichCandidates(store.accounts().filter(account => account.enabled).map(account => account.id));
  else store.refreshStationRecognition(stations.stationRules().stations);
  pickupCompletionAi.intake(store.snapshot(store.accounts().filter(account => account.enabled).map(account => account.id)));
  recognition.observe(store.snapshot(store.accounts().filter(account => account.enabled).map(account => account.id)));
  const rate = new RateLimiter(now);
  jobs = createSyncJobs({ store, collector: collector || createCollector({ now, getLogisticsRules }), now,
    onImported: (accountId, shipmentIds) => enrichCandidates([accountId], shipmentIds) });
  const browserLogin = createBrowserLoginManager({ store, jobs, fixture, now, launchBrowser });
  const running = jobs.running;
  const allowed = (device, id) => { if (!device.accountIds.includes(id)) fail(403, 'SCOPE_FORBIDDEN', '账号不在授权范围内'); };
  const isSecureReq = req => Boolean(req.socket?.encrypted || req.headers['x-forwarded-proto'] === 'https');
  const sessionCookieHeader = (req, value, maxAgeSeconds) =>
    `${SESSION_COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${isSecureReq(req) ? '; Secure' : ''}`;
  const admin = req => {
    rate.check(`admin:${req.socket.remoteAddress}`, 240);
    if (authMode === 'none') return;
    configuration.authenticate(req.headers['x-admin-token'], req.headers.cookie || '');
  };
  const recheckAdmin = req => {
    if (authMode === 'none') return;
    configuration.authenticate(req.headers['x-admin-token'], req.headers.cookie || '');
  };
  const parcelAccess = req => {
    rate.check(`parcels:${req.socket.remoteAddress}`, 240);
    if (authMode === 'none' || authMode === 'readonly') return;
    configuration.authenticate(req.headers['x-admin-token'], req.headers.cookie || '');
  };
  const credentialLimit = req => {
    rate.check(`credentials:${req.socket.remoteAddress}`, 10, 10 * 60000);
    rate.check('credentials:global', 100, 10 * 60000);
  };
  const pairingLimit = req => {
    rate.check(`pair:${req.socket.remoteAddress}`, 10, 10 * 60000);
    rate.check('pair:global', 100, 10 * 60000);
  };
  const device = req => {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer ') || auth.length > 300) fail(401, 'DEVICE_UNAUTHORIZED', '请绑定设备');
    const current = store.device(auth.slice(7));
    rate.check(`device:${current.id}`, 180);
    const context = requestInfo.get(req);
    if (context) context.deviceId = current.id;
    return current;
  };
  const requestSync = id => jobs.request(id).done;
  const cookieSync = createCookieSyncHandler({ store, jobs, configuration, now, rate, fixture, bodyOf, send, admin, recheckAdmin });
  const timer = scheduler ? setInterval(() => {
    jobs.runDue();
    recognition.runDue();
    stationAi.runDue();
    logisticsAi.runDue();
    logisticsDaily.runDue();
    pickupCompletionAi.runDue();
  }, 30000).unref() : null;

  const requestInfo = new WeakMap();
  const interactionCategory = path => {
    if (path === '/v1/snapshot') return 'snapshot';
    if (/^\/v1\/shipments\/[^/]+\/logistics$/.test(path)) return 'shipment_detail';
    if (/^\/v1\/operations(?:\/[^/]+)?$/.test(path)) return 'operations';
    if (/^\/v1\/(?:sync-jobs\/[^/]+|accounts(?:\/[^/]+)?\/sync)$/.test(path)) return 'sync_job';
    if (path === '/v1/accounts') return 'accounts';
    if (path === '/v1/matching-feedback') return 'feedback';
    if (path === '/v1/recognition-issues') return 'recognition';
    if (path === '/v1/device/diagnostics') return null;
    if (path.startsWith('/v1/') && !path.startsWith('/v1/admin/') && !path.startsWith('/v1/diagnostics/')
      && !path.startsWith('/v1/cookie-sync/') && !path.startsWith('/v1/app-updates/')) return 'other_device';
    return null;
  };
  const server = createServer(async (req, res) => {
    const context = { startedAt: now(), category: null, deviceId: null, mode: undefined, metadataOnly: undefined, operationAckCount: undefined, operationResult: undefined };
    requestInfo.set(req, context);
    res.once('finish', () => {
      if (!context.category) return;
      const status = res.statusCode;
      const result = status === 304 ? 'not_modified' : status >= 400 ? 'error'
        : (context.operationResult || (context.category === 'snapshot' && context.metadataOnly ? 'metadata_only' : 'success'));
      try {
        interactionDiagnostics.recordServer({
          kind: context.category,
          phase: 'request',
          result,
          status,
          durationMs: Math.max(0, now() - context.startedAt),
          ...(context.mode ? { mode: context.mode } : {}),
          ...(context.category === 'snapshot' && context.metadataOnly !== undefined ? { metadataOnly: context.metadataOnly } : {}),
          ...(context.operationAckCount === undefined ? {} : { count: context.operationAckCount, ackCount: context.operationAckCount })
        }, context.deviceId);
      } catch { /* Diagnostics must never affect the primary request. */ }
    });
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https://*.alicdn.com https://*.360buyimg.com https://*.pddpic.com https://img.yangkeduo.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      const url = new URL(req.url, configuration.baseUrl || 'http://localhost');
      const path = url.pathname;
      context.category = interactionCategory(path);
      if (path === '/v1/snapshot') context.mode = url.searchParams.get('view') === 'compact' ? 'compact' : 'full';
      const origin = req.headers.origin;
      let localFixtureOrigin = false;
      if (fixture && origin) {
        try { const source = new URL(origin); localFixtureOrigin = source.origin === origin && source.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(source.hostname); } catch { /* Invalid Origin is rejected below. */ }
      }
      const chromeOrigin = typeof origin === 'string' && /^chrome-extension:\/\/[a-p]{32}$/.test(origin);
      const extensionOrigin = chromeOrigin && path.startsWith('/v1/cookie-sync/');
      const corsAllowed = origins.has(origin) || localFixtureOrigin || extensionOrigin;
      let sameHost = false;
      if (origin && req.headers.host) {
        try {
          const source = new URL(origin);
          sameHost = source.origin === origin && ['http:', 'https:'].includes(source.protocol) && source.host === new URL(`${source.protocol}//${req.headers.host}`).host;
        } catch { /* Invalid Origin or Host is rejected below. */ }
      }
      if (origin && origin !== configuration.baseUrl && !sameHost && !corsAllowed) fail(403, 'ORIGIN_FORBIDDEN', '来源不允许');
      if (chromeOrigin && !extensionOrigin) fail(403, 'ORIGIN_FORBIDDEN', '插件只能访问 Cookie 同步接口');
      if (origin && corsAllowed) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Expose-Headers', 'ETag');
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, If-None-Match, X-Admin-Token', 'Access-Control-Max-Age': '600' });
        res.end(); return;
      }
      if (req.method === 'GET' && STATIC.has(path)) {
        const [file, type] = STATIC.get(path);
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
        const content = await readFile(new URL(file, PUBLIC));
        res.end(file === 'index.html' ? content.toString('utf8').replaceAll('__SERVER_VERSION__', serverVersion) : content); return;
      }
      if (path === '/health' && req.method === 'GET') { send(res, 200, { ok: true, serviceId: configuration.serviceId }); return; }
      if (!path.startsWith('/v1/')) fail(404, 'NOT_FOUND', '接口不存在');

      if (path === '/v1/setup' && req.method === 'GET') { send(res, 200, configuration.status()); return; }
      if (path === '/v1/web/session' && req.method === 'GET') {
        const authenticated = authMode === 'none' || configuration.isAuthenticated(req.headers['x-admin-token'], req.headers.cookie || '');
        send(res, 200, {
          initialized: authMode === 'none' ? true : configuration.initialized,
          needsSetup: authMode !== 'none' && !configuration.initialized,
          mode: configuration.mode,
          authMode,
          authenticated,
          canViewParcels: authMode === 'none' || authMode === 'readonly' || authenticated,
          username: authenticated ? configuration.username : '',
          webOnly: !enableDeviceApi,
          browserLoginAvailable: browserLogin.isAvailable(),
        });
        return;
      }
      if (path === '/v1/setup' && req.method === 'POST') {
        if (configuration.initialized) fail(409, 'ALREADY_INITIALIZED', '服务已初始化');
        credentialLimit(req);
        const body = await bodyOf(req); onlyKeys(body, ['setupCode', 'username', 'password', 'baseUrl']);
        send(res, 200, await configuration.setup(body)); return;
      }
      if (authMode !== 'none') {
        // In readonly mode, parcel view still works even before setup (shows empty guide), while admin routes require initialization.
        const isReadonlyParcelPath = authMode === 'readonly' && (
          (path === '/v1/admin/parcels' && req.method === 'GET')
          || (/^\/v1\/admin\/shipments\/[^/]+\/logistics$/.test(path) && req.method === 'GET')
          || (path === '/v1/admin/operations' && req.method === 'POST')
          || (path === '/v1/admin/accounts/sync' && req.method === 'POST')
          || (/^\/v1\/admin\/orders\/[^/]+\/refresh$/.test(path) && req.method === 'POST')
        );
        if (!isReadonlyParcelPath) configuration.requireInitialized();
      }
      if (path.startsWith('/v1/diagnostics/')) {
        rate.check(`diagnostics:${req.socket.remoteAddress}`, 120);
        const auth = req.headers.authorization;
        const credential = typeof auth === 'string' && auth.startsWith('Bearer ') && diagnosticAccess.authenticate(auth.slice(7));
        if (!credential) fail(401, 'DIAGNOSTIC_UNAUTHORIZED', '请提供有效的只读诊断 API 凭据');
        rate.check(`diagnostic-token:${credential.id}`, 120);
        if (req.method !== 'GET') fail(405, 'READ_ONLY', '诊断 API 仅支持读取');
        if (path === '/v1/diagnostics/status') { send(res, 200, { serverVersion, serverTime: now(), scope: 'diagnostics:read', expiresAt: null }); return; }
        if (path === '/v1/diagnostics/interactions') {
          send(res, 200, { serverVersion, serverTime: now(), ...diagnosticApi.interactions(url.searchParams) }); return;
        }
        if (path === '/v1/diagnostics/accounts') { send(res, 200, { accounts: diagnosticApi.accounts() }); return; }
        if (path === '/v1/diagnostics/station-feedback') { send(res, 200, diagnosticApi.stationFeedback(url.searchParams)); return; }
        if (path === '/v1/diagnostics/orders') { send(res, 200, diagnosticApi.orders(url.searchParams)); return; }
        const diagnosticOrder = path.match(/^\/v1\/diagnostics\/orders\/([^/]+)$/);
        if (diagnosticOrder) { send(res, 200, diagnosticApi.order(diagnosticOrder[1])); return; }
        if (path === '/v1/diagnostics/recognition-tasks') { send(res, 200, recognition.summary()); return; }
        if (path === '/v1/diagnostics/recognition-review') {
          send(res, 200, recognitionApi.review({ limit: Number(url.searchParams.get('limit') ?? 100), after: Number(url.searchParams.get('after') ?? 0) })); return;
        }
        fail(404, 'NOT_FOUND', '诊断接口不存在');
      }
      if ((path.startsWith('/v1/cookie-sync/') || path.startsWith('/v1/admin/cookie-sync/')) && await cookieSync(req, res, url)) return;
      if (path === '/v1/admin/login' && req.method === 'POST') {
        credentialLimit(req);
        const body = await bodyOf(req); onlyKeys(body, ['username', 'password']);
        const session = await configuration.login(body.password, body.username);
        const cookie = configuration.issueCookieSession();
        send(res, 200, session, { 'Set-Cookie': sessionCookieHeader(req, cookie.value, Math.floor(COOKIE_SESSION_DURATION / 1000)) });
        return;
      }
      if (path === '/v1/admin/logout' && req.method === 'POST') {
        send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookieHeader(req, '', 0) });
        return;
      }

      if (enableDeviceApi && path === '/v1/devices' && req.method === 'POST') {
        // Never trust a client-provided X-Forwarded-For to partition guessing limits.
        pairingLimit(req);
        const body = await bodyOf(req);
        onlyKeys(body, ['code', 'deviceName']);
        send(res, 201, store.redeem(body.code, body.deviceName)); return;
      }
      if (enableDeviceApi && path === '/v1/pairing-codes/preview' && req.method === 'POST') {
        pairingLimit(req);
        const body = await bodyOf(req); onlyKeys(body, ['code']);
        send(res, 200, { service: { name: '取件助手', baseUrl: configuration.baseUrl }, ...store.previewPairing(body.code) }); return;
      }
      if (enableDeviceApi && path === '/v1/pairing-codes' && req.method === 'POST') {
        admin(req);
        const body = await bodyOf(req);
        recheckAdmin(req);
        onlyKeys(body, ['accountIds', 'familyIds']);
        const baseUrl = configuration.baseUrl;
        if (!baseUrl) fail(409, 'BASE_URL_REQUIRED', '请先在设置中填写HTTPS服务地址，再生成绑定码');
        const pair = store.createPairing(body);
        const qrPayload = JSON.stringify({ schemaVersion: 1, baseUrl, code: pair.code });
        const qrDataUrl = await QRCode.toDataURL(qrPayload, { width: 256, margin: 2, errorCorrectionLevel: 'M' });
        recheckAdmin(req);
        send(res, 201, { ...pair, baseUrl, qrPayload, qrDataUrl }); return;
      }
      if (path.startsWith('/v1/admin/')) {
        if (path === '/v1/admin/parcels' && req.method === 'GET') {
          parcelAccess(req);
          const requested = url.searchParams.getAll('accountId').filter(Boolean);
          requested.forEach(id => { if (!store.account(id)) fail(404, 'NOT_FOUND', '账号不存在'); });
          const parcels = store.adminParcels(requested.length ? requested : undefined);
          const syncJobs = Object.fromEntries(store.accounts().map(account => [account.id, jobs.latest(account.id)]).filter(([, job]) => job));
          send(res, 200, { ...parcels, syncJobs, serverTime: now() }); return;
        }
        const adminLogisticsPath = path.match(/^\/v1\/admin\/shipments\/([^/]+)\/logistics$/);
        if (adminLogisticsPath && req.method === 'GET') {
          parcelAccess(req);
          send(res, 200, shipmentDetails(store, store.adminScope(), adminLogisticsPath[1])); return;
        }
        if (path === '/v1/admin/operations' && req.method === 'POST') {
          parcelAccess(req);
          const body = await bodyOf(req); onlyKeys(body, ['operations']);
          parcelAccess(req);
          send(res, 200, store.adminApplyOperations(body.operations)); return;
        }
        if (path === '/v1/admin/accounts/sync' && req.method === 'POST') {
          parcelAccess(req);
          const body = await bodyOf(req); onlyKeys(body, ['onlyIfStale']);
          parcelAccess(req);
          if (body.onlyIfStale !== undefined && typeof body.onlyIfStale !== 'boolean') fail(400, 'INVALID_INPUT', 'onlyIfStale 必须是布尔值');
          const enabledIds = store.accounts().filter(account => account.enabled).map(account => account.id);
          send(res, 202, { accepted: true, jobs: enabledIds.map(id => jobs.request(id, '', { onlyIfStale: body.onlyIfStale === true })).filter(Boolean).map(record => record.job) }); return;
        }
        const adminOrderRefresh = path.match(/^\/v1\/admin\/orders\/([^/]+)\/refresh$/);
        if (adminOrderRefresh && req.method === 'POST') {
          parcelAccess(req);
          onlyKeys(await bodyOf(req), []);
          parcelAccess(req);
          const order = store.order(adminOrderRefresh[1]);
          if (!order) fail(404, 'NOT_FOUND', '订单不存在');
          send(res, 202, { accepted: true, jobs: [jobs.request(order.accountId, order.id).job] }); return;
        }
        const browserLoginPath = path.match(/^\/v1\/admin\/browser-login\/([^/]+)(?:\/(screen|input|capture))?$/);
        if (path === '/v1/admin/browser-login/start' && req.method === 'POST') {
          rate.check(`browser-login-start:${req.socket.remoteAddress}`, 30);
          recheckAdmin(req);
          const body = await bodyOf(req); recheckAdmin(req);
          send(res, 201, await browserLogin.start(body)); return;
        }
        if (browserLoginPath) {
          rate.check(`browser-login:${req.socket.remoteAddress}`, 1200);
          recheckAdmin(req);
          const [, sessionId, action] = browserLoginPath;
          if (action === 'screen' && req.method === 'GET') { send(res, 200, await browserLogin.screen(sessionId)); return; }
          if (action === 'input' && req.method === 'POST') { const body = await bodyOf(req); recheckAdmin(req); send(res, 200, await browserLogin.input(sessionId, body)); return; }
          if (action === 'capture' && req.method === 'POST') { onlyKeys(await bodyOf(req), []); recheckAdmin(req); send(res, 200, await browserLogin.capture(sessionId)); return; }
          if (!action && req.method === 'DELETE') { send(res, 200, await browserLogin.cancel(sessionId)); return; }
        }
        admin(req);
        if (path === '/v1/admin/diagnostic-tokens' && req.method === 'GET') { send(res, 200, { credentials: diagnosticAccess.list() }); return; }
        if (path === '/v1/admin/diagnostic-tokens' && req.method === 'POST') {
          const body = await bodyOf(req); recheckAdmin(req);
          send(res, 201, diagnosticAccess.create(body)); return;
        }
        const diagnosticToken = path.match(/^\/v1\/admin\/diagnostic-tokens\/([^/]+)$/);
        if (diagnosticToken && req.method === 'DELETE') { send(res, 200, diagnosticAccess.revoke(diagnosticToken[1])); return; }
        if (path === '/v1/admin/recognition-tasks' && req.method === 'GET') { send(res, 200, recognition.summary()); return; }
        if (path === '/v1/admin/recognition-review' && req.method === 'GET') {
          send(res, 200, recognitionApi.review({ limit: Number(url.searchParams.get('limit') ?? 100), after: Number(url.searchParams.get('after') ?? 0) })); return;
        }
        const completionStatus = () => ({ config: pickupCompletion.config(), ...pickupCompletionAi.status() });
        if (path === '/v1/admin/pickup-completion' && req.method === 'GET') { send(res, 200, completionStatus()); return; }
        if (path === '/v1/admin/pickup-completion' && req.method === 'PUT') {
          const body = await bodyOf(req); recheckAdmin(req);
          pickupCompletion.saveConfig(body); pickupCompletionAi.configChanged();
          send(res, 200, completionStatus()); return;
        }
        if (path === '/v1/admin/pickup-completion/history' && req.method === 'GET') { send(res, 200, { changes: pickupCompletionAi.history(), candidates: pickupCompletionAi.candidates() }); return; }
        if (path === '/v1/admin/pickup-completion/candidates' && req.method === 'GET') { send(res, 200, { candidates: pickupCompletionAi.candidates() }); return; }
        if (path === '/v1/admin/pickup-completion/rollback' && req.method === 'POST') {
          const body = await bodyOf(req); onlyKeys(body, ['historyId']); recheckAdmin(req);
          send(res, 200, { change: pickupCompletionAi.rollback(body.historyId) }); return;
        }
        const channelList = () => { const config = stations.aiConfig(); return { channels: stations.aiChannels(), dailyLimit: config.dailyLimit, usageToday: config.usageToday, defaultChannelId: config.channelId }; };
        if (path === '/v1/admin/ai-channels' && req.method === 'GET') { send(res, 200, channelList()); return; }
        if (path === '/v1/admin/ai-channels' && req.method === 'POST') {
          const body = await bodyOf(req); recheckAdmin(req);
          stations.saveAiChannel(undefined, body); send(res, 201, channelList()); return;
        }
        const aiChannelPath = path.match(/^\/v1\/admin\/ai-channels\/([^/]+)(\/test)?$/);
        if (aiChannelPath && !aiChannelPath[2] && req.method === 'PATCH') {
          const body = await bodyOf(req); recheckAdmin(req);
          send(res, 200, { channel: stations.saveAiChannel(aiChannelPath[1], body) }); return;
        }
        if (aiChannelPath?.[2] && req.method === 'POST') {
          onlyKeys(await bodyOf(req), []); recheckAdmin(req);
          rate.check('station-ai:test', 5, 60000);
          const result = await aiAssistance.test(aiChannelPath[1]); recheckAdmin(req);
          send(res, 200, result); return;
        }
        if (path === '/v1/admin/logistics-rules' && req.method === 'GET') { send(res, 200, logisticsRules.read()); return; }
        if (path === '/v1/admin/logistics-rules' && req.method === 'PATCH') {
          const body = await bodyOf(req); recheckAdmin(req);
          send(res, 200, logisticsRules.save(body)); return;
        }
        if (path === '/v1/admin/logistics-rules/test' && req.method === 'POST') {
          const body = await bodyOf(req); recheckAdmin(req);
          send(res, 200, logisticsRules.test(body)); return;
        }
        if (path === '/v1/admin/stations' && req.method === 'GET') { send(res, 200, { stations: stations.stations(), revision: stations.revision }); return; }
        if (path === '/v1/admin/stations' && req.method === 'POST') {
          const body = await bodyOf(req); recheckAdmin(req);
          send(res, 201, { station: stations.saveStation(undefined, body) }); return;
        }
        const stationPath = path.match(/^\/v1\/admin\/stations\/([^/]+)$/);
        if (stationPath && req.method === 'PATCH') {
          if (!stations.station(stationPath[1])) fail(404, 'NOT_FOUND', '站点不存在');
          const body = await bodyOf(req); recheckAdmin(req);
          send(res, 200, { station: stations.saveStation(stationPath[1], body) }); return;
        }
        if (path === '/v1/admin/matching-feedback' && req.method === 'GET') {
          const number = (name, fallback = 0) => {
            const raw = url.searchParams.get(name);
            if (raw === null || raw === '') return fallback;
            const value = Number(raw); if (!Number.isSafeInteger(value) || value < 0) fail(400, 'INVALID_FEEDBACK_QUERY', `${name}参数无效`); return value;
          };
          const limit = number('limit', 50);
          if (limit < 1 || limit > 100) fail(400, 'INVALID_FEEDBACK_QUERY', '每页反馈数须为1到100');
          send(res, 200, matchingFeedback.adminQuery({ limit, before: number('before'), from: number('from'), to: number('to'),
            status: url.searchParams.get('status') || '', kind: url.searchParams.get('kind') || '', reasonCode: url.searchParams.get('reasonCode') || '',
            device: url.searchParams.get('device') || '', station: url.searchParams.get('station') || '' })); return;
        }
        if (path === '/v1/admin/station-candidates' && req.method === 'GET') { send(res, 200, { candidates: stations.candidates(), running: !!stationAi.running }); return; }
        const candidatePath = path.match(/^\/v1\/admin\/station-candidates\/([^/]+)\/(approve|ignore)$/);
        if (candidatePath && req.method === 'POST') {
          const body = await bodyOf(req); recheckAdmin(req);
          if (candidatePath[2] === 'ignore') { onlyKeys(body, []); send(res, 200, { candidate: stations.ignoreCandidate(candidatePath[1]) }); }
          else send(res, 200, stations.approveCandidate(candidatePath[1], body));
          return;
        }
        if (path === '/v1/admin/station-ai' && req.method === 'GET') { send(res, 200, { config: stations.aiConfig(), running: !!stationAi.running }); return; }
        if (path === '/v1/admin/logistics-ai' && req.method === 'GET') { send(res, 200, { candidates: logisticsAi.candidates(), running: !!logisticsAi.running, dailyLearning: logisticsDaily.summary() }); return; }
        const logisticsCandidatePath = path.match(/^\/v1\/admin\/logistics-ai\/([^/]+)\/ignore$/);
        if (logisticsCandidatePath && req.method === 'POST') {
          onlyKeys(await bodyOf(req), []); recheckAdmin(req);
          send(res, 200, { candidate: logisticsAi.ignore(logisticsCandidatePath[1]) }); return;
        }
        if (path === '/v1/admin/ai-optimization/history' && req.method === 'GET') {
          send(res, 200, { changes: [...stations.automationHistory(), ...logisticsAi.history()].sort((a, b) => b.appliedAt - a.appliedAt) }); return;
        }
        const optimizationRollback = path.match(/^\/v1\/admin\/ai-optimization\/history\/(station_alias|logistics_rule)\/([^/]+)\/rollback$/);
        if (optimizationRollback && req.method === 'POST') {
          onlyKeys(await bodyOf(req), []); recheckAdmin(req);
          const change = optimizationRollback[1] === 'station_alias' ? stations.rollbackAutomaticAlias(optimizationRollback[2]) : logisticsAi.rollback(optimizationRollback[2]);
          send(res, 200, { change }); return;
        }
        if (path === '/v1/admin/station-ai' && req.method === 'PATCH') {
          const body = await bodyOf(req); recheckAdmin(req);
          send(res, 200, { config: stations.saveAiConfig(body) }); return;
        }
        if (path === '/v1/admin/station-ai/test' && req.method === 'POST') {
          onlyKeys(await bodyOf(req), []); recheckAdmin(req);
          rate.check('station-ai:test', 5, 60000);
          const result = await stationAi.testConnection(); recheckAdmin(req);
          send(res, 200, result); return;
        }
        if (path === '/v1/admin/station-ai/run' && req.method === 'POST') {
          onlyKeys(await bodyOf(req), []); recheckAdmin(req);
          rate.check('station-ai:run', 10, 60000);
          send(res, 202, stationAi.request()); return;
        }
        if (path === '/v1/admin/families' && req.method === 'GET') { send(res, 200, { families: store.families() }); return; }
        if (path === '/v1/admin/families' && req.method === 'POST') {
          const body = await bodyOf(req); recheckAdmin(req);
          send(res, 201, { family: store.saveFamily(body) }); return;
        }
        const familyPath = path.match(/^\/v1\/admin\/families\/([^/]+)$/);
        if (familyPath && req.method === 'PATCH') {
          if (!store.family(familyPath[1])) fail(404, 'NOT_FOUND', '家人不存在');
          const body = await bodyOf(req); recheckAdmin(req);
          send(res, 200, { family: store.saveFamily(body, familyPath[1]) }); return;
        }
        const devicePath = enableDeviceApi ? path.match(/^\/v1\/admin\/devices\/([^/]+)$/) : null;
        if (devicePath && req.method === 'PATCH') {
          const body = await bodyOf(req); recheckAdmin(req);
          send(res, 200, { device: store.updateDevice(devicePath[1], body) }); return;
        }
        if (path === '/v1/admin/status' && req.method === 'GET') { send(res, 200, { fixture, serverVersion, ...(enableDeviceApi ? {} : { webOnly: true }), baseUrl: configuration.baseUrl, lanBaseUrl: configuration.lanBaseUrl, configurationMode: configuration.mode }); return; }
        if (path === '/v1/admin/settings' && req.method === 'PATCH') {
          const body = await bodyOf(req); onlyKeys(body, ['baseUrl', 'lanBaseUrl']);
          recheckAdmin(req);
          send(res, 200, configuration.settings(body.baseUrl, body.lanBaseUrl)); return;
        }
        if (path === '/v1/admin/password' && req.method === 'POST') {
          credentialLimit(req);
          const body = await bodyOf(req); onlyKeys(body, ['currentPassword', 'password']);
          recheckAdmin(req);
          const nextSession = await configuration.changePassword(req.headers['x-admin-token'], body.currentPassword, body.password, req.headers.cookie || '');
          const nextCookie = configuration.issueCookieSession();
          send(res, 200, nextSession, { 'Set-Cookie': sessionCookieHeader(req, nextCookie.value, Math.floor(COOKIE_SESSION_DURATION / 1000)) }); return;
        }
        if (path === '/v1/admin/accounts' && req.method === 'GET') {
          send(res, 200, { accounts: store.accounts().map(account => ({ ...account, syncJob: jobs.latest(account.id) })), serverTime: now() }); return;
        }
        if (path === '/v1/admin/accounts' && req.method === 'POST') {
          const body = await bodyOf(req);
          recheckAdmin(req);
          send(res, 201, { account: store.saveAccount(body, undefined, fixture) }); return;
        }
        if (enableDeviceApi && path === '/v1/admin/devices' && req.method === 'GET') { send(res, 200, { devices: store.devices() }); return; }
        const accountPath = path.match(/^\/v1\/admin\/accounts\/([^/]+)(\/sync)?$/);
        if (accountPath) {
          if (!store.account(accountPath[1])) fail(404, 'NOT_FOUND', '账号不存在');
          if (!accountPath[2] && req.method === 'PATCH') {
            const body = await bodyOf(req);
            recheckAdmin(req);
            send(res, 200, { account: store.saveAccount(body, accountPath[1], fixture) }); return;
          }
          if (accountPath[2] && req.method === 'POST') {
            const body = await bodyOf(req);
            recheckAdmin(req);
            onlyKeys(body, []); send(res, 202, { accepted: true, jobs: [jobs.request(accountPath[1]).job] }); return;
          }
        }
        fail(404, 'NOT_FOUND', '管理接口不存在');
      }
      if (!enableDeviceApi) fail(404, 'NOT_FOUND', '接口不存在');
      const revokePath = path.match(/^\/v1\/devices\/([^/]+)$/);
      if (revokePath && revokePath[1] !== 'current' && req.method === 'DELETE') {
        admin(req); send(res, 200, store.revoke(revokePath[1])); return;
      }
      const current = device(req);
      if (path === '/v1/device/diagnostics' && req.method === 'POST') {
        rate.check(`device-diagnostics:${current.id}`, 6);
        const body = await bodyOf(req);
        onlyKeys(body, ['events']);
        let result;
        try {
          result = interactionDiagnostics.recordClient(current.id, body.events);
        } catch (error) {
          if (error instanceof HttpError) throw error;
          result = { accepted: 0 };
        }
        send(res, 202, result); return;
      }
      if (path === '/v1/ai/channels' && req.method === 'GET') { send(res, 200, aiAssistance.channels()); return; }
      if (path === '/v1/ai/template-proposals' && req.method === 'POST') {
        const body = await bodyOf(req), authorized = device(req);
        rate.check(`ai-template:${authorized.id}`, 4, 60000);
        rate.check(`ai-template-hour:${authorized.id}`, 20, 3600000);
        const identityOf = value => hash(JSON.stringify([req.headers.authorization, value.id, [...value.accountIds].sort(), [...(value.familyIds || [])].sort(), [...(value.legacyAccountIds || [])].sort()]));
        const identity = identityOf(authorized);
        const authorize = () => { if (identityOf(store.device(req.headers.authorization.slice(7))) !== identity) fail(403, 'SCOPE_FORBIDDEN', '设备授权已变化，请重新准备建议'); };
        const result = await aiAssistance.template(body, identity, authorize);
        authorize(); send(res, 200, result); return;
      }
      if (path === '/v1/connection' && req.method === 'GET') {
        send(res, 200, { schemaVersion: 1, serviceId: configuration.serviceId, lanBaseUrl: configuration.lanBaseUrl }); return;
      }
      if (path === '/v1/station-candidates' && req.method === 'POST') {
        const body = await bodyOf(req); onlyKeys(body, ['items']);
        const authorized = device(req); rate.check(`station-upload:${authorized.id}`, 12, 3600000);
        send(res, 200, stations.enqueue(body.items, { deviceId: authorized.id, source: 'sms' })); return;
      }
      if (path === '/v1/station-proposals' && req.method === 'POST') {
        const body = await bodyOf(req); const authorized = device(req);
        rate.check(`station-proposal:${authorized.id}`, 20, 3600000);
        send(res, 202, enqueueStationProposal(stations, body, authorized.id)); return;
      }
      if (path === '/v1/matching-feedback' && req.method === 'GET') { send(res, 200, matchingFeedback.summary(current)); return; }
      if (path === '/v1/recognition-issues' && req.method === 'POST') {
        const body = await bodyOf(req), authorized = device(req);
        rate.check(`recognition-issues:${authorized.id}`, 60, 3600000);
        send(res, 200, recognitionApi.submit(authorized, body)); return;
      }
      if (path === '/v1/matching-feedback' && req.method === 'POST') {
        const body = await bodyOf(req), authorized = device(req);
        rate.check(`matching-feedback:${authorized.id}`, 60, 3600000);
        send(res, 200, matchingFeedback.submit(authorized, body)); return;
      }
      if (path === '/v1/station-rule-receipts' && req.method === 'POST') {
        const body = await bodyOf(req), authorized = device(req);
        rate.check(`station-rule-receipts:${authorized.id}`, 120, 3600000);
        send(res, 200, matchingFeedback.submitRuleReceipt(authorized, body, { stationRulesVersion: stations.revision, serverLogisticsRulesVersion: logisticsRules.read().revision })); return;
      }
      if (path === '/v1/devices/current' && req.method === 'DELETE') { send(res, 200, store.revoke(current.id)); return; }
      if (path === '/v1/accounts' && req.method === 'GET') { send(res, 200, { accounts: store.accounts(current.accountIds), familyIds: current.familyIds, legacyAccountIds: current.legacyAccountIds, families: store.families(current.familyIds) }); return; }
      if (path === '/v1/accounts/sync' && req.method === 'POST') {
        const body = await bodyOf(req); onlyKeys(body, ['onlyIfStale']);
        if (body.onlyIfStale !== undefined && typeof body.onlyIfStale !== 'boolean') fail(400, 'INVALID_INPUT', 'onlyIfStale 必须是布尔值');
        send(res, 202, { accepted: true, jobs: device(req).accountIds.map(id => jobs.request(id, '', { onlyIfStale: body.onlyIfStale === true }))
          .filter(Boolean).map(record => record.job) }); return;
      }
      const syncPath = path.match(/^\/v1\/accounts\/([^/]+)\/sync$/);
      if (syncPath && req.method === 'POST') {
        onlyKeys(await bodyOf(req), []); allowed(device(req), syncPath[1]);
        send(res, 202, { accepted: true, jobs: [jobs.request(syncPath[1]).job] }); return;
      }
      const orderRefresh = path.match(/^\/v1\/orders\/([^/]+)\/refresh$/);
      if (orderRefresh && req.method === 'POST') {
        onlyKeys(await bodyOf(req), []);
        const order = store.order(orderRefresh[1]);
        if (!store.canRead(device(req), order)) fail(403, 'SCOPE_FORBIDDEN', '订单不在授权范围内');
        send(res, 202, { accepted: true, jobs: [jobs.request(order.accountId, order.id).job] }); return;
      }
      const jobPath = path.match(/^\/v1\/sync-jobs\/([^/]+)$/);
      if (jobPath && req.method === 'GET') {
        const job = jobs.read(jobPath[1]);
        if (job.orderId) {
          if (!store.canRead(current, store.order(job.orderId))) fail(403, 'SCOPE_FORBIDDEN', '订单不在授权范围内');
        } else allowed(current, job.accountId);
        send(res, 200, { job }); return;
      }
      if (path === '/v1/snapshot' && req.method === 'GET') {
        const requested = url.searchParams.getAll('accountId');
        requested.forEach(id => { if (!store.canFilterAccount(current, id)) fail(403, 'SCOPE_FORBIDDEN', '账号不在授权范围内'); });
        const rules = stations.stationRules(), logistics = logisticsRules.read();
        const additional = { stationRulesVersion: rules.revision, stationRules: rules.stations, matchingFeedback: matchingFeedback.summary(current),
          recognitionIssues: recognitionApi.issues(current, requested),
          serverLogisticsRulesVersion: logistics.revision,
          serverLogisticsRules: logistics.rules.map(({ id, name, enabled, kind, starts, end, keywords, origin }) => ({ id, name, enabled, kind, starts, end, keywords, origin })),
          ...jobs.snapshot(current, requested.length ? requested : undefined) };
        let snapshot = Object.assign(store.snapshot(current, requested.length ? requested : undefined, Buffer.byteLength(JSON.stringify(additional), 'utf8'), url.searchParams.get('view') !== 'compact'), additional);
        snapshot.capabilities = [...new Set([...(snapshot.capabilities || []), 'station_rule_receipts_v1', 'recognition_workflow_v1'])];
        if (url.searchParams.get('view') === 'compact') snapshot = clientSnapshot(snapshot, url.searchParams.get('dataVersion') || '');
        requestInfo.get(req).metadataOnly = snapshot.metadataOnly === true;
        const etag = `"${hash(JSON.stringify(snapshot))}"`;
        const matches = (req.headers['if-none-match'] || '').split(',').map(t => t.trim().replace(/^W\//, '')).includes(etag);
        send(res, matches ? 304 : 200, matches ? undefined : snapshot, { ETag: etag }); return;
      }
      const detailPath = path.match(/^\/v1\/shipments\/([^/]+)\/logistics$/);
      if (detailPath && req.method === 'GET') {
        send(res, 200, shipmentDetails(store, current, detailPath[1])); return;
      }
      if (path === '/v1/operations' && req.method === 'POST') {
        const body = await bodyOf(req); onlyKeys(body, ['operations']);
        const result = store.applyOperations(current, body.operations);
        requestInfo.get(req).operationAckCount = result.appliedIds?.length || 0;
        requestInfo.get(req).operationResult = 'accepted';
        send(res, 200, result); return;
      }
      const operationPath = path.match(/^\/v1\/operations\/([^/]+)$/);
      if (operationPath && req.method === 'GET') { send(res, 200, store.operation(current, decodeURIComponent(operationPath[1]))); return; }
      fail(404, 'NOT_FOUND', '接口不存在');
    } catch (error) {
      if (!res.headersSent) send(res, error instanceof HttpError ? error.status : 500, { error: { code: error instanceof HttpError ? error.code : 'INTERNAL_ERROR', message: error instanceof HttpError ? error.message : '服务暂不可用' } });
      else res.end();
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  server.maxHeadersCount = 60;
  return { server, store, requestSync, fixture, running, jobs, stations, stationAi, matchingFeedback, aiAssistance, logisticsRules, logisticsAi, logisticsDaily, recognition, recognitionAi, pickupCompletion, pickupCompletionAi, interactionDiagnostics,
    async close() {
      cookieSync.close();
      unsubscribeOptimization();
      const browserClosing = browserLogin.close();
      const dailyClosing = logisticsDaily.close();
      const recognitionClosing = recognition.close();
      const recognitionAiClosing = recognitionAi.close();
      aiAssistance.close();
      if (timer) clearInterval(timer);
      await browserClosing;
      await dailyClosing;
      await recognitionClosing;
      await recognitionAiClosing;
      await new Promise(resolve => server.close(resolve));
      await jobs.close();
      await stationAi.close();
      await logisticsAi.close();
      await pickupCompletionAi.close();
      store.close();
    } };
}

export const serviceDirectory = fileURLToPath(new URL('../', import.meta.url));
