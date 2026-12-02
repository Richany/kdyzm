import { apiFetch, showToast } from './modules/api.js';
import { renderParcelsView } from './modules/parcels-view.js';
import { openIdentityModal } from './modules/identity-modal.js';
import { openQuickAddModal } from './modules/quick-add-modal.js';
import { renderAccountsView } from './modules/accounts-view.js';
import { renderSettingsView } from './modules/settings-view.js';

const state = {
  tab: 'parcels',
  session: { initialized: true, authenticated: false, authMode: 'readonly', version: '5.0.2' },
  parcels: [],
  accounts: [],
  filter: 'active',
  search: '',
  groupByStation: true,
  syncing: false,
};

let sse = null;

function openAuthModal({ setupMode = false } = {}) {
  const root = document.getElementById('modal-root');
  const close = () => {
    if (!setupMode && state.session.authMode !== 'full') root.innerHTML = '';
  };

  root.innerHTML = `
    <div class="backdrop" id="auth-bg">
      <div class="modal" role="dialog" aria-label="管理员登录">
        <div class="modal-header">
          <h3>${setupMode ? '首次初始化设置' : '管理员登录'}</h3>
          ${!setupMode && state.session.authMode !== 'full' ? '<button class="btn btn-ghost btn-sm" id="auth-close">关闭</button>' : ''}
        </div>
        <div class="col">
          ${
            setupMode
              ? `<label class="muted">初始化 Setup Code（在容器启动日志 KDYZM_SETUP_CODE=... 中查看）</label>
                 <input class="input mono" id="auth-setup-code" placeholder="粘贴 Setup Code">`
              : ''
          }
          <label class="muted">用户名</label>
          <input class="input" id="auth-user" placeholder="用户名（默认 admin）" autocomplete="username">
          <label class="muted">密码${setupMode ? '（12-128 位字符）' : ''}</label>
          <input class="input" id="auth-pass" type="password" autocomplete="current-password">
        </div>
        <button class="btn btn-primary" id="auth-submit">${setupMode ? '完成初始化并登录' : '登录'}</button>
      </div>
    </div>
  `;

  root.querySelector('#auth-close')?.addEventListener('click', close);
  root.querySelector('#auth-bg').addEventListener('click', (e) => {
    if (e.target.id === 'auth-bg') close();
  });

  const submit = async () => {
    const username = root.querySelector('#auth-user').value.trim();
    const password = root.querySelector('#auth-pass').value;
    try {
      if (setupMode) {
        const setupCode = root.querySelector('#auth-setup-code').value.trim();
        await apiFetch('/v1/setup', { method: 'POST', body: { setupCode, username, password } });
      } else {
        await apiFetch('/v1/auth/login', { method: 'POST', body: { username, password } });
      }
      root.innerHTML = '';
      showToast('登录成功');
      await bootstrap();
    } catch (err) {
      showToast(err.message);
    }
  };
  root.querySelector('#auth-submit').addEventListener('click', submit);
  root.querySelector('#auth-pass').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submit();
  });
}

function updateChrome() {
  const verEl = document.getElementById('nav-version');
  if (verEl) verEl.textContent = `v${state.session.version || '5.0.2'}`;

  const authBtn = document.getElementById('btn-auth-toggle');
  if (authBtn) {
    authBtn.textContent = state.session.authenticated ? `${state.session.username || '管理员'} ✓` : '管理员登录';
  }

  document.querySelectorAll('.nav-btn[data-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === state.tab);
  });

  const dot = document.getElementById('nav-expired-dot');
  if (dot) {
    const hasExpired = state.accounts.some((a) => a.enabled !== false && a.status === 'expired');
    dot.classList.toggle('hidden', !hasExpired);
  }
}

function render() {
  updateChrome();
  const root = document.getElementById('view-root');
  if (!root) return;

  const actions = {
    reload: loadData,
    switchTab: (tab) => {
      state.tab = tab;
      render();
    },
    setFilter: (f) => {
      state.filter = f;
      render();
    },
    setSearch: (s, { silent = false } = {}) => {
      state.search = s;
      if (!silent) render();
    },
    toggleGrouping: () => {
      state.groupByStation = !state.groupByStation;
      render();
    },
    requireAuthPrompt: () => openAuthModal({ setupMode: !state.session.initialized }),
    openIdentityModal: () => openIdentityModal({ session: state.session, requireAuthPrompt: actions.requireAuthPrompt }),
    openQuickAddModal: () =>
      openQuickAddModal({ session: state.session, onSaved: loadData, requireAuthPrompt: actions.requireAuthPrompt }),
    syncAll: async () => {
      if (!state.session.authenticated) return actions.requireAuthPrompt();
      state.syncing = true;
      render();
      try {
        await apiFetch('/v1/sync-all', { method: 'POST' });
        showToast('全平台同步完成');
        await loadData();
      } catch (err) {
        showToast(err.message);
      } finally {
        state.syncing = false;
        render();
      }
    },
    markPicked: async (id) => {
      if (!state.session.authenticated) return actions.requireAuthPrompt();
      try {
        await apiFetch(`/v1/parcels/${encodeURIComponent(id)}`, { method: 'PATCH', body: { picked: true } });
        await loadData();
        showToast('已标记取件', {
          actionLabel: '撤销',
          onAction: async () => {
            try {
              await apiFetch(`/v1/parcels/${encodeURIComponent(id)}`, { method: 'PATCH', body: { picked: false } });
              await loadData();
            } catch (err) {
              showToast(err.message);
            }
          },
        });
      } catch (err) {
        showToast(err.message);
      }
    },
    logout: async () => {
      try {
        await apiFetch('/v1/auth/logout', { method: 'POST' });
        await bootstrap();
      } catch (err) {
        showToast(err.message);
      }
    },
  };

  const active = document.activeElement;
  const preserveSearchFocus = active?.id === 'parcel-search' && state.tab === 'parcels';
  const selStart = preserveSearchFocus ? active.selectionStart : null;
  const selEnd = preserveSearchFocus ? active.selectionEnd : null;

  if (state.tab === 'parcels') renderParcelsView(root, state, actions);
  else if (state.tab === 'accounts') renderAccountsView(root, state, actions);
  else renderSettingsView(root, state, actions);

  if (preserveSearchFocus) {
    const nextInput = document.getElementById('parcel-search');
    if (nextInput) {
      nextInput.focus();
      if (selStart !== null && selEnd !== null) {
        try {
          nextInput.setSelectionRange(selStart, selEnd);
        } catch {
          // Ignore on unsupported input types
        }
      }
    }
  }
}

async function loadData({ fromSse = false } = {}) {
  try {
    const parcelData = await apiFetch('/v1/parcels');
    state.parcels = parcelData.parcels || [];
    state.accounts = parcelData.accounts || [];
    if (state.session.authenticated) {
      const accData = await apiFetch('/v1/accounts');
      state.accounts = accData.accounts || state.accounts;
    }
  } catch (err) {
    if (err.status === 401) {
      openAuthModal({ setupMode: !state.session.initialized });
    }
  }
  if (fromSse && state.tab === 'settings') {
    updateChrome();
    return;
  }
  render();
}

function connectSse() {
  if (sse) sse.close();
  if (!state.session.initialized || (state.session.authMode === 'full' && !state.session.authenticated)) return;
  sse = new EventSource('/v1/events');
  const onUpdate = () => loadData({ fromSse: true });
  sse.addEventListener('parcels_changed', onUpdate);
  sse.addEventListener('accounts_changed', onUpdate);
}

async function bootstrap() {
  try {
    state.session = await apiFetch('/v1/session');
  } catch {
    state.session = { initialized: false, authenticated: false };
  }

  if (!state.session.initialized) {
    render();
    openAuthModal({ setupMode: true });
    return;
  }
  if (state.session.authMode === 'full' && !state.session.authenticated) {
    render();
    openAuthModal({ setupMode: false });
    return;
  }

  await loadData();
  connectSse();
}

document.querySelectorAll('.nav-btn[data-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.tab = btn.dataset.tab;
    render();
  });
});

document.getElementById('btn-auth-toggle').addEventListener('click', () => {
  if (state.session.authenticated) {
    state.tab = 'settings';
    render();
  } else {
    openAuthModal({ setupMode: !state.session.initialized });
  }
});

bootstrap();
