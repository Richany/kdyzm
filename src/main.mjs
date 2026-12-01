import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { AdminConfiguration } from './store/config.mjs';
import { Store } from './store/db.mjs';
import { createBrowserPool } from './providers/browser-pool.mjs';
import { createNotifier } from './app/notifier.mjs';
import { createScheduler } from './app/scheduler.mjs';
import { createWsScreencastManager } from './auth/ws-screencast.mjs';
import { createServer } from './api/server.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');
const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));

const dataDir = process.env.DATA_DIR || join(rootDir, 'data');
const dbFile = process.env.DB_FILE || join(dataDir, 'pickcode.db');
const host = process.env.HOST || '0.0.0.0';
const port = Number(process.env.PORT || 8787);

const config = new AdminConfiguration({
  filename: dbFile,
  encryptionKey: process.env.COOKIE_ENCRYPTION_KEY,
  adminToken: process.env.ADMIN_TOKEN,
  baseUrl: process.env.PUBLIC_BASE_URL,
  lanBaseUrl: process.env.LAN_BASE_URL,
  authMode: process.env.AUTH_MODE || 'readonly',
});

const store = new Store({ filename: dbFile, key: config.key });
if (store.migrationReport?.migrated) {
  console.log(
    `[kdyzm-v2] Migrated legacy database -> ${store.migrationReport.accounts} accounts, ${store.migrationReport.parcels} parcels (backup: ${store.migrationReport.backupPath})`,
  );
}

const browserPool = createBrowserPool({ dataDir });
const notifier = createNotifier({ store, config });

let server = null;
const scheduler = createScheduler({
  store,
  config,
  browserPool,
  notifier,
  broadcast: (event, data) => server?.emitSse?.(event, data),
});

const wsScreencast = createWsScreencastManager({
  store,
  browserPool,
  onAccountSaved: (account) => {
    server?.emitSse?.('accounts_changed', { reason: 'ws_login', accountId: account.id });
    if (account.enabled) scheduler.syncAccount(account.id, { manual: true }).catch(() => {});
  },
});

server = createServer({
  config,
  store,
  scheduler,
  notifier,
  wsScreencast,
  browserPool,
  publicDir: join(rootDir, 'public'),
  version: pkg.version,
});

// Wire server SSE clients indirectly via scheduler's event notifications when needed:
// Note: createServer handles direct mutation broadcasts; wrap scheduler to also hit HTTP SSE if mounted
server.listen(port, host, () => {
  console.log(`[kdyzm-v2] Listening on http://${host}:${port} (AUTH_MODE=${config.authMode})`);
  scheduler.start();
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    scheduler.stop();
    server.close(() => {
      store.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
