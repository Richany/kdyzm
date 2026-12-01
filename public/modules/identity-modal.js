import { apiFetch, escapeHtml } from './api.js';

export function openIdentityModal({ session, requireAuthPrompt }) {
  if (!session.authenticated && !session.publicIdentityCodes) {
    return requireAuthPrompt();
  }
  const root = document.getElementById('modal-root');
  let activePlatform = 'cainiao';
  let timer = null;
  let loadSeq = 0;

  const cleanup = () => {
    loadSeq++;
    if (timer) clearInterval(timer);
    root.innerHTML = '';
  };

  async function load(force = false) {
    const seq = ++loadSeq;
    const body = root.querySelector('#identity-body');
    if (!body) return;
    body.innerHTML = '<div class="muted" style="padding:32px;text-align:center">正在获取官方实时身份码…</div>';
    try {
      const { identity } = await apiFetch(`/v1/identity-codes/${activePlatform}${force ? '?force=1' : ''}`);
      if (seq !== loadSeq || !root.querySelector('#identity-body')) return;

      const renderCountdown = () => {
        const el = root.querySelector('#id-countdown');
        if (!el) return;
        const left = Math.max(0, Math.floor((identity.expiresAt - Date.now()) / 1000));
        el.textContent = left > 0 ? `有效剩余 ${Math.floor(left / 60)}分${String(left % 60).padStart(2, '0')}秒` : '已过期，建议刷新';
      };

      if (activePlatform === 'jd' && identity.barcodeSvg) {
        body.innerHTML = `
          <div class="id-card-white">
            <div style="font-size:13px;color:#64748b">京东官方身份码 · ${escapeHtml(identity.detail || '')}</div>
            <div id="jd-svg-box" style="width:100%;cursor:pointer" title="点击全屏横屏扫码">${identity.barcodeSvg}</div>
            <div class="mono" style="font-size:13px;color:#334155">${escapeHtml(identity.code)}</div>
            <div style="font-size:12px;color:#64748b" id="id-countdown">点击条形码可横屏全屏出示</div>
          </div>
        `;
        body.querySelector('#jd-svg-box').addEventListener('click', () => {
          const fs = document.createElement('div');
          fs.className = 'id-fullscreen';
          fs.innerHTML = `<div class="id-fullscreen-rotated">${identity.barcodeSvg}<div class="mono" style="margin-top:12px;font-size:16px">${escapeHtml(identity.code)}</div><div style="font-size:12px;color:#666;margin-top:8px">点击任意空白处关闭</div></div>`;
          fs.addEventListener('click', () => fs.remove());
          document.body.appendChild(fs);
        });
      } else {
        body.innerHTML = `
          <div class="id-card-white">
            <div style="font-size:13px;color:#64748b">${escapeHtml(identity.accountLabel || '')} ${escapeHtml(identity.detail || '')}</div>
            <img src="${escapeHtml(identity.qrDataUrl)}" alt="取件身份二维码" style="width:220px;height:220px;display:block">
            <div class="mono" style="font-size:16px;font-weight:700;letter-spacing:0.6px">${escapeHtml(identity.code)}</div>
            <div style="font-size:12px;color:#64748b" id="id-countdown"></div>
          </div>
        `;
      }
      renderCountdown();
      if (timer) clearInterval(timer);
      timer = setInterval(renderCountdown, 1000);
    } catch (err) {
      if (seq !== loadSeq || !root.querySelector('#identity-body')) return;
      body.innerHTML = `<div style="padding:24px;text-align:center;color:var(--red)">${escapeHtml(err.message)}</div>`;
    }
  }

  root.innerHTML = `
    <div class="backdrop" id="identity-bg">
      <div class="modal" role="dialog" aria-label="取件身份码">
        <div class="modal-header">
          <h3>驿站取件身份码</h3>
          <button class="btn btn-ghost btn-sm" id="id-close">关闭</button>
        </div>
        <div class="pill-tabs" style="justify-content:center">
          <button class="pill-tab active" data-id-plat="cainiao">菜鸟身份码</button>
          <button class="pill-tab" data-id-plat="pdd">拼多多身份码</button>
          <button class="pill-tab" data-id-plat="jd">京东身份码</button>
        </div>
        <div id="identity-body"></div>
        <div class="row" style="justify-content:flex-end">
          <button class="btn btn-soft" id="id-refresh">强制刷新</button>
        </div>
      </div>
    </div>
  `;

  root.querySelector('#id-close').addEventListener('click', cleanup);
  root.querySelector('#identity-bg').addEventListener('click', (e) => {
    if (e.target.id === 'identity-bg') cleanup();
  });
  root.querySelector('#id-refresh').addEventListener('click', () => load(true));
  root.querySelectorAll('[data-id-plat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activePlatform = btn.dataset.idPlat;
      root.querySelectorAll('[data-id-plat]').forEach((b) => b.classList.toggle('active', b === btn));
      load(false);
    });
  });

  load(false);
}
