import { apiFetch, copyText, escapeHtml, formatTimeAgo, showToast } from './api.js';
import { openRemoteLoginModal } from './remote-login-modal.js';

const PLATFORM_META = {
  cainiao: { name: '菜鸟', group: 'aggregator', desc: '免互踢主力 · 覆盖多快递驿站取件码与身份码' },
  fengchao: { name: '丰巢', group: 'aggregator', desc: '免互踢主力 · 丰巢快递柜原生短信直连' },
  mi: { name: '小米快递聚合', group: 'aggregator', desc: '免互踢主力 · 绑定多个手机号全网查件' },
  taobao: { name: '淘宝', group: 'ecommerce', desc: '电商主力 · 补全商品名称/缩略图，可一键共用给菜鸟' },
  jd: { name: '京东', group: 'ecommerce', desc: '电商订单 · 过滤秒送外卖，支持京东动态身份码（推荐远程短信登录或粘贴电脑 Cookie）' },
  pdd: { name: '拼多多（推荐小号）', group: 'ecommerce', desc: '建议用小号关联大号手机号读多多驿站，防挤掉主号 App' },
};

function openTaobaoQrModal({ platform, accountId = '', label = '', onSuccess }) {
  const root = document.getElementById('modal-root');
  let pollTimer = null;
  let closed = false;

  const close = () => {
    closed = true;
    clearInterval(pollTimer);
    root.innerHTML = '';
  };

  root.innerHTML = `
    <div class="backdrop" id="tbqr-bg">
      <div class="modal" role="dialog" aria-label="淘宝/菜鸟原生扫码">
        <div class="modal-header">
          <h3>淘宝 App 扫码授权 · ${escapeHtml(PLATFORM_META[platform]?.name || platform)}</h3>
          <button class="btn btn-ghost btn-sm" id="tbqr-close">关闭</button>
        </div>
        <div class="col" style="align-items:center;padding:8px 0">
          <div id="tbqr-box" class="id-card-white" style="min-height:240px;justify-content:center">
            <span class="muted">正在向淘宝网关申请二维码…</span>
          </div>
          <div id="tbqr-status" class="muted" style="margin-top:8px">打开手机淘宝 → 扫一扫（免开远程浏览器）</div>
        </div>
      </div>
    </div>
  `;
  root.querySelector('#tbqr-close').addEventListener('click', close);
  root.querySelector('#tbqr-bg').addEventListener('click', (e) => {
    if (e.target.id === 'tbqr-bg') close();
  });

  (async () => {
    try {
      const start = await apiFetch('/v1/auth/taobao-qr/start', {
        method: 'POST',
        body: { platform, label },
      });
      if (closed) return;
      root.querySelector('#tbqr-box').innerHTML = `<img src="${escapeHtml(start.qrDataUrl)}" alt="淘宝扫码登录" style="width:220px;height:220px">`;
      const qs = accountId ? `?accountId=${encodeURIComponent(accountId)}` : '';
      pollTimer = setInterval(async () => {
        try {
          const res = await apiFetch(`/v1/auth/taobao-qr/${encodeURIComponent(start.sessionId)}${qs}`);
          if (closed) return;
          if (res.status === 'SCANED') {
            root.querySelector('#tbqr-status').textContent = '已扫码！请在手机上点击「确认登录」…';
          } else if (res.status === 'CONFIRMED') {
            clearInterval(pollTimer);
            root.innerHTML = '';
            showToast('扫码授权成功，正在后台同步包裹');
            onSuccess?.(res.account);
          } else if (res.status === 'EXPIRED' || res.status === 'CANCELED') {
            clearInterval(pollTimer);
            root.querySelector('#tbqr-status').textContent = `二维码已${res.status === 'EXPIRED' ? '过期' : '取消'}，请关闭重试`;
          }
        } catch (err) {
          clearInterval(pollTimer);
          root.querySelector('#tbqr-status').textContent = err.message;
        }
      }, 2000);
    } catch (err) {
      root.querySelector('#tbqr-box').innerHTML = `<span style="color:var(--red)">${escapeHtml(err.message)}</span>`;
    }
  })();
}

function openFengchaoSmsModal({ accountId = '', label = '', onSuccess }) {
  const root = document.getElementById('modal-root');
  let countdown = 0;
  let timer = null;
  const close = () => {
    clearInterval(timer);
    root.innerHTML = '';
  };

  root.innerHTML = `
    <div class="backdrop" id="fc-bg">
      <div class="modal" role="dialog" aria-label="丰巢短信登录">
        <div class="modal-header">
          <h3>丰巢手机号短信登录</h3>
          <button class="btn btn-ghost btn-sm" id="fc-close">关闭</button>
        </div>
        <div class="col">
          <label class="muted">手机号</label>
          <input class="input" id="fc-mobile" type="tel" maxlength="11" placeholder="11 位中国大陆手机号">
          <label class="muted">短信验证码</label>
          <div class="row">
            <input class="input" id="fc-code" maxlength="8" placeholder="短信验证码" style="flex:1">
            <button class="btn btn-soft" id="fc-send">获取验证码</button>
          </div>
          <label class="muted">账号备注（可选）</label>
          <input class="input" id="fc-label" value="${escapeHtml(label)}" placeholder="例如：主手机号丰巢">
        </div>
        <div class="row" style="justify-content:flex-end">
          <button class="btn" id="fc-cancel">取消</button>
          <button class="btn btn-primary" id="fc-login">登录并绑定</button>
        </div>
      </div>
    </div>
  `;
  root.querySelector('#fc-close').addEventListener('click', close);
  root.querySelector('#fc-cancel').addEventListener('click', close);
  root.querySelector('#fc-bg').addEventListener('click', (e) => {
    if (e.target.id === 'fc-bg') close();
  });

  const sendBtn = root.querySelector('#fc-send');
  sendBtn.addEventListener('click', async () => {
    const mobile = root.querySelector('#fc-mobile').value.trim();
    sendBtn.disabled = true;
    try {
      await apiFetch('/v1/auth/fengchao/send-code', { method: 'POST', body: { mobile } });
      showToast('验证码已发送');
      countdown = 60;
      timer = setInterval(() => {
        countdown--;
        if (countdown <= 0) {
          clearInterval(timer);
          sendBtn.disabled = false;
          sendBtn.textContent = '获取验证码';
        } else {
          sendBtn.textContent = `${countdown}s`;
        }
      }, 1000);
    } catch (err) {
      sendBtn.disabled = false;
      showToast(err.message);
    }
  });

  root.querySelector('#fc-login').addEventListener('click', async () => {
    const mobile = root.querySelector('#fc-mobile').value.trim();
    const code = root.querySelector('#fc-code').value.trim();
    const lbl = root.querySelector('#fc-label').value.trim();
    const btn = root.querySelector('#fc-login');
    btn.disabled = true;
    try {
      const res = await apiFetch('/v1/auth/fengchao/login', {
        method: 'POST',
        body: { mobile, code, label: lbl, accountId },
      });
      close();
      showToast('丰巢登录成功');
      onSuccess?.(res.account);
    } catch (err) {
      btn.disabled = false;
      showToast(err.message);
    }
  });
}

function openMiPhonesModal(account, onUpdated) {
  const root = document.getElementById('modal-root');
  const close = () => {
    root.innerHTML = '';
  };

  async function renderList() {
    const { phones } = await apiFetch(`/v1/accounts/${encodeURIComponent(account.id)}/mi-phones`);
    const listEl = root.querySelector('#mi-phone-list');
    if (!listEl) return;
    listEl.innerHTML = phones.length
      ? phones
          .map(
            (p) => `<div class="row" style="justify-content:space-between;background:var(--surface-2);padding:8px 12px;border-radius:10px">
              <span class="mono">${escapeHtml(p.masked)}</span>
              <button class="btn btn-ghost btn-sm" data-unbind="${escapeHtml(p.id)}" style="color:var(--red)">解绑</button>
            </div>`,
          )
          .join('')
      : '<div class="muted">尚未绑定收件手机号，请添加大号及家人手机号。</div>';

    listEl.querySelectorAll('[data-unbind]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await apiFetch(`/v1/accounts/${encodeURIComponent(account.id)}/mi-phones/${encodeURIComponent(btn.dataset.unbind)}`, {
          method: 'DELETE',
        });
        showToast('已解绑手机号');
        await renderList();
        onUpdated?.();
      });
    });
  }

  root.innerHTML = `
    <div class="backdrop" id="mi-bg">
      <div class="modal" role="dialog" aria-label="小米绑定手机号">
        <div class="modal-header">
          <h3>小米快递聚合 · 收件手机号管理</h3>
          <button class="btn btn-ghost btn-sm" id="mi-close">关闭</button>
        </div>
        <div id="mi-phone-list" class="col"></div>
        <div class="row">
          <input class="input" id="mi-new-phone" maxlength="11" placeholder="输入收件手机号（支持多个）" style="flex:1">
          <button class="btn btn-primary" id="mi-add-phone">添加绑定</button>
        </div>
      </div>
    </div>
  `;
  root.querySelector('#mi-close').addEventListener('click', close);
  root.querySelector('#mi-bg').addEventListener('click', (e) => {
    if (e.target.id === 'mi-bg') close();
  });
  root.querySelector('#mi-add-phone').addEventListener('click', async () => {
    const input = root.querySelector('#mi-new-phone');
    try {
      await apiFetch(`/v1/accounts/${encodeURIComponent(account.id)}/mi-phones`, {
        method: 'POST',
        body: { phone: input.value.trim() },
      });
      input.value = '';
      showToast('已添加绑定手机号');
      await renderList();
      onUpdated?.();
    } catch (err) {
      showToast(err.message);
    }
  });
  renderList().catch((err) => showToast(err.message));
}

function openBookmarkletModal({ platform, label, accountId = '', onSuccess }) {
  const root = document.getElementById('modal-root');
  const close = () => {
    root.innerHTML = '';
    onSuccess?.();
  };
  root.innerHTML = `
    <div class="backdrop" id="bm-bg">
      <div class="modal" role="dialog" aria-label="桌面浏览器书签一键同步">
        <div class="modal-header">
          <h3>桌面浏览器一键同步（免风控）</h3>
          <button class="btn btn-ghost btn-sm" id="bm-close">关闭</button>
        </div>
        <p class="muted" style="margin:0">
          适合经常触发远程验证码滑块的平台：在电脑浏览器先登录对应网站（淘宝/京东/拼多多），把下方链接拖到书签栏或复制代码，在网页上点一下即可把 Cookie 安全发送给 NAS（10 分钟内一次性有效）。
        </p>
        <div id="bm-content" class="col"><span class="muted">正在生成一次性同步口令…</span></div>
      </div>
    </div>
  `;
  root.querySelector('#bm-close').addEventListener('click', close);
  root.querySelector('#bm-bg').addEventListener('click', (e) => {
    if (e.target.id === 'bm-bg') close();
  });
  apiFetch('/v1/auth/bookmarklet/token', { method: 'POST', body: { platform, label, accountId } })
    .then((res) => {
      const box = root.querySelector('#bm-content');
      if (!box) return;
      box.innerHTML = `
        <div class="row">
          <a href="${escapeHtml(res.snippet)}" class="btn btn-soft" style="text-decoration:none">拖我到书签栏：一键同步到快递看板</a>
          <button class="btn btn-primary" id="bm-copy">复制书签脚本</button>
        </div>
        <textarea class="textarea mono" readonly style="font-size:11.5px">${escapeHtml(res.snippet)}</textarea>
      `;
      box.querySelector('#bm-copy').addEventListener('click', () => copyText(res.snippet, '书签脚本'));
    })
    .catch((err) => {
      const box = root.querySelector('#bm-content');
      if (box) box.innerHTML = `<span style="color:var(--red)">${escapeHtml(err.message)}</span>`;
    });
}

export function openAddAccountModal({ accounts = [], initialPlatform = 'cainiao', initialAccountId = '', onSuccess }) {
  const root = document.getElementById('modal-root');
  let platform = initialPlatform;
  const existingAcc = accounts.find((a) => a.id === initialAccountId);
  const taobaoAvailable = accounts.find((a) => a.platform === 'taobao' && a.enabled);

  const renderBody = () => {
    const meta = PLATFORM_META[platform];
    const hasNativeQr = platform === 'cainiao' || platform === 'taobao';
    const isFengchao = platform === 'fengchao';
    const canReuseTb = platform === 'cainiao' && Boolean(taobaoAvailable);

    root.innerHTML = `
      <div class="backdrop" id="add-acc-bg">
        <div class="modal" role="dialog" aria-label="账号授权向导">
          <div class="modal-header">
            <h3>${existingAcc ? `重新授权 · ${escapeHtml(existingAcc.label)}` : '添加快递/电商账号'}</h3>
            <button class="btn btn-ghost btn-sm" id="add-acc-close">关闭</button>
          </div>
          ${
            existingAcc
              ? ''
              : `<div class="col">
                  <label class="muted">选择平台</label>
                  <select class="select" id="acc-plat-sel">
                    ${Object.entries(PLATFORM_META)
                      .map(([k, v]) => `<option value="${k}" ${k === platform ? 'selected' : ''}>${escapeHtml(v.name)}</option>`)
                      .join('')}
                  </select>
                </div>`
          }
          <div class="muted">${escapeHtml(meta.desc)}</div>
          <div class="col">
            <label class="muted">账号备注名</label>
            <input class="input" id="acc-label" value="${escapeHtml(existingAcc?.label || meta.name)}" placeholder="例如：主菜鸟 / 拼多多小号">
          </div>
          <div class="col" style="gap:8px">
            ${canReuseTb ? `<button class="btn btn-primary" id="act-reuse-tb">✨ 一键复用已有淘宝账号开启菜鸟（推荐）</button>` : ''}
            ${hasNativeQr ? `<button class="btn ${canReuseTb ? 'btn-soft' : 'btn-primary'}" id="act-native-qr">📱 淘宝 App 原生扫码登录（免开浏览器，推荐）</button>` : ''}
            ${isFengchao ? `<button class="btn btn-primary" id="act-fc-sms">💬 丰巢手机号短信验证登录</button>` : ''}
            ${!isFengchao ? `<button class="btn ${hasNativeQr ? '' : 'btn-primary'}" id="act-ws-browser">🖥️ 实时远程浏览器登录（20FPS 流畅拖拽）</button>` : ''}
            ${['taobao', 'cainiao', 'pdd'].includes(platform) ? `<button class="btn" id="act-bookmarklet">🔖 桌面浏览器书签一键同步</button>` : ''}
          </div>
          ${
            ['taobao', 'cainiao', 'jd', 'pdd'].includes(platform)
              ? `<details ${platform === 'jd' ? 'open' : ''}>
                  <summary class="muted" style="cursor:pointer">高级：手动粘贴 Cookie 字符串${platform === 'jd' ? '（支持从电脑浏览器 F12 复制 HttpOnly thor）' : ''}</summary>
                  <div class="col" style="margin-top:8px">
                    ${
                      platform === 'jd'
                        ? `<div class="muted" style="font-size:12px">提示：京东核心凭证（thor）带 HttpOnly 标记，书签无法读取；如容器扫码掉线较快，可在远程页点「短信登录」，或从电脑 Chrome/Edge 按 F12 → Network 复制请求头 Cookie 粘贴至此。</div>`
                        : ''
                    }
                    <textarea class="textarea mono" id="acc-raw-cookie" placeholder="粘贴完整 Cookie 字符串"></textarea>
                    <button class="btn btn-soft" id="act-raw-save">保存 Cookie</button>
                  </div>
                </details>`
              : ''
          }
        </div>
      </div>
    `;

    const close = () => {
      root.innerHTML = '';
    };
    const getLabel = () => root.querySelector('#acc-label')?.value.trim() || meta.name;

    root.querySelector('#add-acc-close').addEventListener('click', close);
    root.querySelector('#add-acc-bg').addEventListener('click', (e) => {
      if (e.target.id === 'add-acc-bg') close();
    });
    root.querySelector('#acc-plat-sel')?.addEventListener('change', (e) => {
      platform = e.target.value;
      renderBody();
    });

    root.querySelector('#act-reuse-tb')?.addEventListener('click', async () => {
      try {
        await apiFetch('/v1/accounts/cainiao-from-taobao', {
          method: 'POST',
          body: { taobaoAccountId: taobaoAvailable.id, label: getLabel() },
        });
        close();
        showToast('已开启菜鸟同步');
        onSuccess?.();
      } catch (err) {
        showToast(err.message);
      }
    });

    root.querySelector('#act-native-qr')?.addEventListener('click', () => {
      openTaobaoQrModal({ platform, accountId: initialAccountId, label: getLabel(), onSuccess });
    });

    root.querySelector('#act-fc-sms')?.addEventListener('click', () => {
      openFengchaoSmsModal({ accountId: initialAccountId, label: getLabel(), onSuccess });
    });

    root.querySelector('#act-ws-browser')?.addEventListener('click', () => {
      openRemoteLoginModal({ platform, accountId: initialAccountId, label: getLabel(), onSuccess });
    });

    root.querySelector('#act-bookmarklet')?.addEventListener('click', () => {
      openBookmarkletModal({ platform, label: getLabel(), accountId: initialAccountId, onSuccess });
    });

    root.querySelector('#act-raw-save')?.addEventListener('click', async () => {
      const cookie = root.querySelector('#acc-raw-cookie').value.trim();
      try {
        if (initialAccountId) {
          await apiFetch(`/v1/accounts/${encodeURIComponent(initialAccountId)}`, {
            method: 'PATCH',
            body: { label: getLabel(), cookie, enabled: true },
          });
        } else {
          await apiFetch('/v1/accounts', {
            method: 'POST',
            body: { platform, label: getLabel(), cookie, enabled: true },
          });
        }
        close();
        showToast('Cookie 已加密保存');
        onSuccess?.();
      } catch (err) {
        showToast(err.message);
      }
    });
  };

  renderBody();
}

export function renderAccountsView(container, state, actions) {
  const { accounts = [], session } = state;

  if (!session.authenticated) {
    container.innerHTML = `
      <div class="empty-state">
        <div style="font-size:28px;margin-bottom:8px">🔒</div>
        <div style="font-weight:700;margin-bottom:6px">账号管理需要管理员登录</div>
        <div class="muted" style="margin-bottom:14px">当前处于局域网只读模式，登录后可添加/管理 6 大平台授权账号。</div>
        <button class="btn btn-primary" id="acc-need-login">立即登录</button>
      </div>
    `;
    container.querySelector('#acc-need-login').addEventListener('click', actions.requireAuthPrompt);
    return;
  }

  const aggregators = accounts.filter((a) => PLATFORM_META[a.platform]?.group === 'aggregator');
  const ecommerce = accounts.filter((a) => PLATFORM_META[a.platform]?.group !== 'aggregator');

  const renderCard = (a) => {
    const isEnabled = a.enabled !== false;
    const statusLabel = !isEnabled
      ? '已停用'
      : a.status === 'ok'
        ? '运行正常'
        : a.status === 'expired'
          ? '登录已失效'
          : a.status === 'syncing'
            ? '同步中'
            : a.status === 'warning'
              ? '暂有波动'
              : '已配置';
    const dotClass = !isEnabled ? 'disabled' : a.status || 'configured';
    return `
      <article class="card ${isEnabled ? '' : 'card-disabled'}">
        <div class="row" style="justify-content:space-between">
          <div class="row" style="gap:8px">
            <span class="health-dot dot-${escapeHtml(dotClass)}"></span>
            <strong>${escapeHtml(a.label)}</strong>
            <span class="src-tag">${escapeHtml(PLATFORM_META[a.platform]?.name || a.platform)}</span>
          </div>
          <span class="muted">${statusLabel}</span>
        </div>
        <div class="muted">
          上次成功：${formatTimeAgo(a.lastSuccessAt)} · 上次采集 ${a.lastParcelCount || 0} 件
        </div>
        ${!isEnabled ? '<div class="muted">已临时禁用：暂停自动同步、保活与掉线提醒（保留历史包裹）</div>' : ''}
        ${isEnabled && a.error ? `<div style="font-size:12.5px;color:var(--red)">${escapeHtml(a.error)}</div>` : ''}
        ${
          isEnabled && a.warnings?.length
            ? `<div style="font-size:12px;color:var(--amber)">${a.warnings.map(escapeHtml).join('；')}</div>`
            : ''
        }
        <div class="row" style="margin-top:auto">
          <button class="btn btn-soft btn-sm" data-acc-sync="${escapeHtml(a.id)}">同步</button>
          <button class="btn ${isEnabled ? '' : 'btn-primary'} btn-sm" data-acc-toggle="${escapeHtml(a.id)}">${isEnabled ? '停用' : '启用'}</button>
          <button class="btn btn-sm" data-acc-reauth="${escapeHtml(a.id)}">重登</button>
          ${a.platform === 'mi' ? `<button class="btn btn-sm" data-acc-phones="${escapeHtml(a.id)}">手机号</button>` : ''}
          <button class="btn btn-ghost btn-sm" data-acc-del="${escapeHtml(a.id)}" style="margin-left:auto;color:var(--red)">删除</button>
        </div>
      </article>
    `;
  };

  container.innerHTML = `
    <div class="hero-bar">
      <div>
        <h2 style="margin:0;font-size:18px">多平台账号授权</h2>
        <div class="muted">所有凭证经 AES-256-GCM 本地加密保存；掉线立即告警并保留历史取件码</div>
      </div>
      <div class="row">
        <button class="btn btn-primary" id="btn-add-account">+ 添加账号</button>
      </div>
    </div>

    <div class="col">
      <h3 class="section-title">主力免互踢聚合（推荐优先接入：菜鸟 / 丰巢 / 小米）</h3>
      ${
        aggregators.length
          ? `<div class="account-grid">${aggregators.map(renderCard).join('')}</div>`
          : `<div class="card"><div class="muted">暂未添加聚合账号。点击右上角「+ 添加账号」一键开启菜鸟或短信登录丰巢，手机 App 不掉线。</div></div>`
      }
    </div>

    <div class="col">
      <h3 class="section-title">电商平台补充（淘宝 / 京东 / 拼多多小号）</h3>
      ${
        ecommerce.length
          ? `<div class="account-grid">${ecommerce.map(renderCard).join('')}</div>`
          : `<div class="card"><div class="muted">暂无电商平台账号。</div></div>`
      }
    </div>
  `;

  container.querySelector('#btn-add-account').addEventListener('click', () => {
    openAddAccountModal({ accounts, onSuccess: actions.reload });
  });

  container.querySelectorAll('[data-acc-sync]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = '同步中…';
      try {
        const res = await apiFetch(`/v1/accounts/${encodeURIComponent(btn.dataset.accSync)}/sync`, { method: 'POST' });
        showToast(res.ok ? `同步完成（${res.count || 0} 件）` : res.error || '同步结束');
        actions.reload();
      } catch (err) {
        showToast(err.message);
        actions.reload();
      }
    });
  });

  container.querySelectorAll('[data-acc-toggle]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const acc = accounts.find((a) => a.id === btn.dataset.accToggle);
      if (!acc) return;
      const nextEnabled = acc.enabled === false;
      btn.disabled = true;
      try {
        await apiFetch(`/v1/accounts/${encodeURIComponent(acc.id)}`, {
          method: 'PATCH',
          body: { enabled: nextEnabled },
        });
        showToast(nextEnabled ? `已启用「${acc.label}」` : `已临时禁用「${acc.label}」`);
        actions.reload();
      } catch (err) {
        btn.disabled = false;
        showToast(err.message);
      }
    });
  });

  container.querySelectorAll('[data-acc-reauth]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const acc = accounts.find((a) => a.id === btn.dataset.accReauth);
      if (acc) {
        openAddAccountModal({ accounts, initialPlatform: acc.platform, initialAccountId: acc.id, onSuccess: actions.reload });
      }
    });
  });

  container.querySelectorAll('[data-acc-phones]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const acc = accounts.find((a) => a.id === btn.dataset.accPhones);
      if (acc) openMiPhonesModal(acc, actions.reload);
    });
  });

  container.querySelectorAll('[data-acc-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const acc = accounts.find((a) => a.id === btn.dataset.accDel);
      if (!window.confirm(`确认删除账号「${acc?.label || ''}」及其独占同步记录吗？`)) return;
      await apiFetch(`/v1/accounts/${encodeURIComponent(btn.dataset.accDel)}`, { method: 'DELETE' });
      showToast('账号已删除');
      actions.reload();
    });
  });
}
