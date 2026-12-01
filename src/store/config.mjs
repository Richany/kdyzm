import { createHmac, randomBytes, scrypt } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { equal, fail, hash, publicUrl, readKey, secret } from './crypto.mjs';

const derive = promisify(scrypt);
const SESSION_DURATION = 8 * 60 * 60_000;
export const COOKIE_SESSION_DURATION = 30 * 86400_000;
export const SESSION_COOKIE_NAME = 'kdyzm_session';
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function passwordInput(value) {
  if (typeof value !== 'string' || value.length < 12 || value.length > 128) {
    fail(400, 'INVALID_PASSWORD', '管理员密码须为12到128个字符');
  }
  return value;
}

function usernameInput(value) {
  if (value === undefined || value === '') return 'admin';
  if (typeof value !== 'string') fail(400, 'INVALID_USERNAME', '用户名格式不正确');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    fail(400, 'INVALID_USERNAME', '用户名须为1到64个字符');
  }
  return trimmed;
}

function managedUrl(value) {
  if (value === '') return '';
  try {
    if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u0020\u007f\\]/.test(value)) {
      throw new Error();
    }
    const origin = publicUrl(value);
    if (!origin.startsWith('https://') || new URL(origin).port === '0') throw new Error();
    return origin;
  } catch {
    fail(400, 'INVALID_BASE_URL', '服务地址须为 HTTPS 根地址（例如 https://pickup.example）');
  }
}

async function passwordRecord(password) {
  const salt = randomBytes(32);
  const derived = await derive(passwordInput(password), salt, 64, SCRYPT);
  return { salt: salt.toString('hex'), hash: derived.toString('hex') };
}

async function matchesPassword(password, record) {
  if (typeof password !== 'string' || !password || password.length > 128) return false;
  if (!record?.salt || !record?.hash) return false;
  const derived = await derive(password, Buffer.from(record.salt, 'hex'), 64, SCRYPT);
  return equal(derived.toString('hex'), record.hash);
}

function saveConfiguration(filename, state) {
  if (!filename) return;
  mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
  const temp = `${filename}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  const fd = openSync(temp, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, filename);
  chmodSync(filename, 0o600);
}

export function parseCookieHeader(header) {
  const map = new Map();
  if (typeof header !== 'string' || !header) return map;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (name && !map.has(name)) map.set(name, val);
  }
  return map;
}

/**
 * Fully v1-compatible configuration manager supporting `/data/service-config.json` and legacy env mode.
 */
export class AdminConfiguration {
  constructor({
    filename,
    encryptionKey,
    adminToken,
    baseUrl,
    lanBaseUrl,
    authMode = 'readonly',
    now = Date.now,
    log = console.log,
  }) {
    this.now = now;
    this.sessions = new Map();
    this.authMode = authMode === 'full' ? 'full' : 'readonly';
    this.filename = filename === ':memory:' ? null : join(dirname(filename), 'service-config.json');

    const hasEnvironment = [encryptionKey, adminToken, baseUrl, lanBaseUrl].some(
      (value) => value !== undefined && value !== '',
    );
    if (hasEnvironment) {
      if (this.filename && existsSync(this.filename)) {
        throw new Error(
          'Managed configuration and legacy environment configuration cannot be combined; remove the legacy variables to keep the saved encryption key',
        );
      }
      if (typeof adminToken !== 'string' || adminToken.length < 32) {
        throw new Error('ADMIN_TOKEN must be at least 32 characters when legacy environment configuration is used');
      }
      this.key = readKey(encryptionKey);
      this.mode = 'environment';
      this.adminToken = adminToken;
      this.state = {
        username: 'admin',
        baseUrl: publicUrl(baseUrl || 'http://127.0.0.1:8787'),
        lanBaseUrl: managedUrl(lanBaseUrl || ''),
        serviceId: createHmac('sha256', this.key).update('pickcode-service-identity-v1').digest('hex').slice(0, 32),
        publicIdentityCodes: false,
        autoSyncEnabled: true,
      };
      return;
    }

    this.mode = 'managed';
    if (this.filename && existsSync(this.filename)) {
      try {
        this.state = JSON.parse(readFileSync(this.filename, 'utf8'));
        const state = this.state;
        if (
          state.version !== 1 ||
          typeof state.baseUrl !== 'string' ||
          managedUrl(state.baseUrl) !== state.baseUrl ||
          (state.password === null
            ? !/^[\w-]{43}$/.test(state.setupCode)
            : !state.password ||
              !/^[a-f0-9]{64}$/.test(state.password.salt) ||
              !/^[a-f0-9]{128}$/.test(state.password.hash) ||
              state.setupCode !== null)
        ) {
          throw new Error('invalid config fields');
        }
        this.key = readKey(state.encryptionKey);
        if (state.lanBaseUrl !== undefined && (typeof state.lanBaseUrl !== 'string' || managedUrl(state.lanBaseUrl) !== state.lanBaseUrl)) {
          throw new Error('invalid lanBaseUrl');
        }
        if (state.serviceId !== undefined && (typeof state.serviceId !== 'string' || !/^[a-f0-9]{32}$/.test(state.serviceId))) {
          throw new Error('invalid serviceId');
        }
        if (state.username !== undefined && (typeof state.username !== 'string' || !state.username.trim() || state.username.length > 64)) {
          throw new Error('invalid username');
        }
        if (state.lanBaseUrl === undefined || state.serviceId === undefined) {
          this.state = {
            ...state,
            lanBaseUrl: state.lanBaseUrl ?? '',
            serviceId: state.serviceId ?? randomBytes(16).toString('hex'),
          };
          saveConfiguration(this.filename, this.state);
        }
        chmodSync(this.filename, 0o600);
      } catch {
        throw new Error('Saved service configuration is invalid; restore it from backup without replacing its encryption key');
      }
    } else {
      if (filename !== ':memory:' && [filename, `${filename}-wal`, `${filename}-shm`].some(existsSync)) {
        throw new Error(
          'Database exists without its encryption configuration; restore service-config.json or supply the original legacy environment variables',
        );
      }
      if (this.filename) mkdirSync(dirname(this.filename), { recursive: true, mode: 0o700 });
      this.state = {
        version: 1,
        encryptionKey: randomBytes(32).toString('hex'),
        setupCode: secret(),
        username: 'admin',
        password: null,
        baseUrl: '',
        lanBaseUrl: '',
        serviceId: randomBytes(16).toString('hex'),
        publicIdentityCodes: false,
        autoSyncEnabled: true,
      };
      this.key = readKey(this.state.encryptionKey);
      saveConfiguration(this.filename, this.state);
    }

    if (!this.initialized) log(`KDYZM_SETUP_CODE=${this.state.setupCode}`);
  }

  get initialized() {
    return this.mode === 'environment' || this.state.password !== null;
  }

  get username() {
    return this.state.username || 'admin';
  }

  get baseUrl() {
    return this.state.baseUrl;
  }

  get lanBaseUrl() {
    return this.state.lanBaseUrl || '';
  }

  get serviceId() {
    return this.state.serviceId;
  }

  get publicIdentityCodes() {
    return Boolean(this.state.publicIdentityCodes);
  }

  get autoSyncEnabled() {
    return this.state.autoSyncEnabled !== false;
  }

  status() {
    return {
      initialized: this.initialized,
      mode: this.mode,
      authMode: this.authMode,
      minPasswordLength: 12,
    };
  }

  requireInitialized() {
    if (!this.initialized) fail(409, 'SETUP_REQUIRED', '请先完成服务初始化');
  }

  requireManaged() {
    if (this.mode !== 'managed') fail(409, 'ENVIRONMENT_READ_ONLY', '当前使用环境变量配置，请在部署配置中修改');
  }

  persist(next) {
    saveConfiguration(this.filename, next);
    this.state = next;
  }

  async setup({ setupCode, username, password, baseUrl = '' }) {
    if (this.initialized || this.initializing) fail(409, 'ALREADY_INITIALIZED', '服务已初始化或正在初始化');
    if (typeof setupCode !== 'string' || setupCode.length > 128 || !equal(setupCode, this.state.setupCode)) {
      fail(401, 'SETUP_UNAUTHORIZED', '初始化凭证无效');
    }
    const normalizedUsername = usernameInput(username);
    passwordInput(password);
    baseUrl = managedUrl(baseUrl);
    this.initializing = true;
    try {
      const record = await passwordRecord(password);
      this.persist({
        ...this.state,
        username: normalizedUsername,
        password: record,
        setupCode: null,
        baseUrl,
      });
      return { initialized: true, username: normalizedUsername };
    } finally {
      this.initializing = false;
    }
  }

  cookieEpoch() {
    if (this.mode === 'environment') return hash(this.adminToken).slice(0, 24);
    return this.state.password?.hash?.slice(0, 24) || 'uninitialized';
  }

  issueCookieSession() {
    this.requireInitialized();
    const expiresAt = this.now() + COOKIE_SESSION_DURATION;
    const nonce = randomBytes(12).toString('hex');
    const payload = `${expiresAt}.${nonce}`;
    const sig = createHmac('sha256', this.key)
      .update(`kdyzm-cookie-v1:${this.cookieEpoch()}:${payload}`)
      .digest('hex');
    return { value: `${payload}.${sig}`, expiresAt };
  }

  verifyCookieHeader(cookieHeader) {
    if (!this.initialized) return false;
    const raw = parseCookieHeader(cookieHeader).get(SESSION_COOKIE_NAME);
    if (!raw || raw.length > 200) return false;
    const parts = raw.split('.');
    if (parts.length !== 3) return false;
    const [expStr, nonce, sig] = parts;
    if (!/^\d{10,16}$/.test(expStr) || !/^[a-f0-9]{24}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(sig)) {
      return false;
    }
    const expiresAt = Number(expStr);
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= this.now()) return false;
    const expected = createHmac('sha256', this.key)
      .update(`kdyzm-cookie-v1:${this.cookieEpoch()}:${expStr}.${nonce}`)
      .digest('hex');
    return equal(sig, expected);
  }

  newSession() {
    for (const [key, expiresAt] of this.sessions) {
      if (expiresAt <= this.now()) this.sessions.delete(key);
    }
    if (this.sessions.size >= 1000) this.sessions.delete(this.sessions.keys().next().value);
    const token = `pca_${secret()}`;
    const expiresAt = this.now() + SESSION_DURATION;
    this.sessions.set(hash(token), expiresAt);
    return { token, expiresAt };
  }

  logout(token) {
    if (typeof token === 'string' && token) {
      this.sessions.delete(hash(token));
    }
  }

  authenticate(token, cookieHeader = '') {
    this.requireInitialized();
    if (typeof token === 'string' && token && token.length <= 4096) {
      if (this.mode === 'environment' && equal(token, this.adminToken)) return;
      const key = hash(token);
      if (this.sessions.get(key) > this.now()) return;
      this.sessions.delete(key);
    }
    if (cookieHeader && this.verifyCookieHeader(cookieHeader)) return;
    fail(401, 'ADMIN_UNAUTHORIZED', '管理员凭证无效或会话已过期，请重新登录');
  }

  isAuthenticated(token, cookieHeader = '') {
    if (!this.initialized) return false;
    try {
      this.authenticate(token, cookieHeader);
      return true;
    } catch {
      return false;
    }
  }

  async login(password, username) {
    this.requireInitialized();
    if (username !== undefined && username !== '') {
      if (typeof username !== 'string' || !equal(username.trim(), this.username)) {
        fail(401, 'ADMIN_UNAUTHORIZED', '用户名或密码错误');
      }
    }
    const record = this.state.password;
    const valid =
      this.mode === 'environment'
        ? typeof password === 'string' && password.length <= 4096 && equal(password, this.adminToken)
        : await matchesPassword(password, record);
    if (!valid || record !== this.state.password) {
      fail(401, 'ADMIN_UNAUTHORIZED', '用户名或密码错误');
    }
    return this.newSession();
  }

  settings(patch = {}) {
    this.requireManaged();
    const next = { ...this.state };
    if (patch.baseUrl !== undefined) next.baseUrl = managedUrl(patch.baseUrl);
    if (patch.lanBaseUrl !== undefined) next.lanBaseUrl = managedUrl(patch.lanBaseUrl);
    if (typeof patch.publicIdentityCodes === 'boolean') next.publicIdentityCodes = patch.publicIdentityCodes;
    if (typeof patch.autoSyncEnabled === 'boolean') next.autoSyncEnabled = patch.autoSyncEnabled;
    this.persist(next);
    return {
      configurationMode: this.mode,
      baseUrl: this.baseUrl,
      lanBaseUrl: this.lanBaseUrl,
      publicIdentityCodes: this.publicIdentityCodes,
      autoSyncEnabled: this.autoSyncEnabled,
    };
  }

  async changePassword(token, currentPassword, password, cookieHeader = '') {
    this.requireManaged();
    passwordInput(password);
    const record = this.state.password;
    if (!(await matchesPassword(currentPassword, record))) {
      fail(401, 'PASSWORD_INVALID', '当前管理员密码无效');
    }
    const next = await passwordRecord(password);
    this.authenticate(token, cookieHeader);
    if (record !== this.state.password) {
      fail(401, 'ADMIN_UNAUTHORIZED', '管理员密码已更改，请重新登录');
    }
    this.persist({ ...this.state, password: next });
    this.sessions.clear();
    return this.newSession();
  }
}

// Keep unused imports guard happy if cleanup needed later
void unlinkSync;
