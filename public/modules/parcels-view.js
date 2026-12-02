import { apiFetch, copyText, escapeHtml, formatTimeAgo, showToast } from './api.js';

const PLATFORM_LABELS = {
  cainiao: '菜鸟',
  fengchao: '丰巢',
  mi: '小米',
  taobao: '淘宝',
  jd: '京东',
  pdd: '拼多多',
  sms: '短信',
  manual: '手动',
};

const STATUS_TEXT = {
  arrived: '待取件',
  delivering: '派送中',
  transit: '运输中',
  pending: '待发货',
  signed: '已签收',
  picked: '已取件',
};

function dwellHours(parcel) {
  if (parcel.status !== 'arrived' || !parcel.arrivalAt) return 0;
  return Math.floor((Date.now() - Number(parcel.arrivalAt)) / 3_600_000);
}

export function openParcelDrawer(parcel, { session, onUpdated, requireAuthPrompt }) {
  const root = document.getElementById('drawer-root');
  if (!root) return;
  const station = parcel.stationDisplay || parcel.station || '未识别取件点';
  const traceHtml = (parcel.events || []).length
    ? parcel.events
        .map(
          (e) => `<div class="timeline-item">
            <div class="timeline-time">${escapeHtml(e.timeText || formatTimeAgo(e.time))}${e.location ? ` · ${escapeHtml(e.location)}` : ''}</div>
            <div class="timeline-desc">${escapeHtml(e.description)}</div>
          </div>`,
        )
        .join('')
    : '<p class="muted">暂无物流轨迹</p>';

  root.innerHTML = `
    <div class="drawer-backdrop" id="parcel-drawer-bg">
      <div class="drawer" role="dialog" aria-label="包裹详情">
        <div class="modal-header">
          <h3>${escapeHtml(parcel.carrierName || '快递')} ${escapeHtml(parcel.waybillNo || '')}</h3>
          <button class="btn btn-ghost btn-sm" id="drawer-close">关闭</button>
        </div>
        ${
          parcel.pickupCode
            ? `<div class="row" style="justify-content:space-between;background:var(--surface-2);padding:12px;border-radius:12px">
                <div>
                  <div class="muted">取件码（点击复制）</div>
                  <div class="mono" style="font-size:24px;font-weight:800;color:var(--accent)">${escapeHtml(parcel.pickupCode)}</div>
                </div>
                <button class="btn btn-soft btn-sm" id="drawer-copy-code">复制</button>
              </div>`
            : ''
        }
        <div class="col" style="font-size:13.5px">
          <div><span class="muted">商品：</span>${escapeHtml(parcel.productTitle || '未获取商品名称')}</div>
          <div><span class="muted">驿站/柜：</span>${escapeHtml(station)}</div>
          <div><span class="muted">运单号：</span><span class="mono">${escapeHtml(parcel.waybillNo || '暂无')}</span></div>
          ${
            Array.isArray(parcel.altWaybills) && parcel.altWaybills.length
              ? `<div><span class="muted">关联单号：</span><span class="mono">${escapeHtml(parcel.altWaybills.join(', '))}</span></div>`
              : ''
          }
          <div><span class="muted">备注：</span>${escapeHtml(parcel.note || '无')}</div>
        </div>
        <div class="row">
          <button class="btn ${parcel.picked ? 'btn-soft' : 'btn-primary'}" id="drawer-toggle-picked" style="flex:1">
            ${parcel.picked ? '恢复为待取件' : '标记已取件'}
          </button>
          <button class="btn btn-ghost" id="drawer-edit-note">编辑备注</button>
          <button class="btn btn-ghost" id="drawer-delete" style="color:var(--red)">删除</button>
        </div>
        <h4 style="margin:6px 0 0;font-size:14px">物流轨迹</h4>
        <div class="timeline">${traceHtml}</div>
      </div>
    </div>
  `;

  const close = () => {
    root.innerHTML = '';
  };
  root.querySelector('#drawer-close').addEventListener('click', close);
  root.querySelector('#parcel-drawer-bg').addEventListener('click', (e) => {
    if (e.target.id === 'parcel-drawer-bg') close();
  });
  root.querySelector('#drawer-copy-code')?.addEventListener('click', () => copyText(parcel.pickupCode));

  root.querySelector('#drawer-toggle-picked').addEventListener('click', async () => {
    if (!session.authenticated) return requireAuthPrompt();
    try {
      await apiFetch(`/v1/parcels/${encodeURIComponent(parcel.id)}`, {
        method: 'PATCH',
        body: { picked: !parcel.picked },
      });
      close();
      onUpdated();
      showToast(parcel.picked ? '已恢复到待取列表' : '已标记取件', {
        actionLabel: '撤销',
        onAction: async () => {
          try {
            await apiFetch(`/v1/parcels/${encodeURIComponent(parcel.id)}`, {
              method: 'PATCH',
              body: { picked: parcel.picked },
            });
            onUpdated();
          } catch (err) {
            showToast(err.message);
          }
        },
      });
    } catch (err) {
      showToast(err.message);
    }
  });

  root.querySelector('#drawer-edit-note').addEventListener('click', async () => {
    if (!session.authenticated) return requireAuthPrompt();
    const note = window.prompt('输入包裹备注：', parcel.note || '');
    if (note === null) return;
    try {
      await apiFetch(`/v1/parcels/${encodeURIComponent(parcel.id)}`, {
        method: 'PATCH',
        body: { note },
      });
      close();
      onUpdated();
    } catch (err) {
      showToast(err.message);
    }
  });

  root.querySelector('#drawer-delete').addEventListener('click', async () => {
    if (!session.authenticated) return requireAuthPrompt();
    if (!window.confirm('确认删除这条包裹记录吗？')) return;
    try {
      await apiFetch(`/v1/parcels/${encodeURIComponent(parcel.id)}`, { method: 'DELETE' });
      close();
      onUpdated();
      showToast('已删除包裹');
    } catch (err) {
      showToast(err.message);
    }
  });
}

function isArchivedParcel(p) {
  return Boolean(p.picked || p.status === 'picked' || (p.status === 'signed' && !p.pickupCode));
}

function isArrivedParcel(p) {
  return Boolean(p.status === 'arrived' || p.pickupCode);
}

function parcelUrgencyRank(p) {
  if (isArrivedParcel(p)) return 0;
  if (p.status === 'delivering') return 1;
  if (p.status === 'transit') return 2;
  if (p.status === 'pending') return 3;
  return 4;
}

export function renderParcelsView(container, state, actions) {
  const { parcels, accounts, filter, groupByStation, session } = state;

  const activeParcels = parcels.filter((p) => !isArchivedParcel(p));
  const arrivedCount = activeParcels.filter(isArrivedParcel).length;
  const deliveringCount = activeParcels.filter((p) => !isArrivedParcel(p) && p.status === 'delivering').length;
  const transitCount = activeParcels.filter((p) => !isArrivedParcel(p) && ['transit', 'pending'].includes(p.status)).length;
  const expiredAccounts = (accounts || []).filter((a) => a.enabled !== false && a.status === 'expired');

  const cardHtml = (p) => {
    const isArrived = isArrivedParcel(p);
    const hrs = dwellHours(p);
    const dwellBadge = hrs >= 24 ? `<span class="dwell-warn">已放 ${Math.floor(hrs / 24)} 天</span>` : '';
    const srcTags = [...new Set((p.sources || []).map((s) => PLATFORM_LABELS[s.platform] || s.platform))]
      .map((lbl) => `<span class="src-tag">${escapeHtml(lbl)}</span>`)
      .join('');
    const stationText = p.stationDisplay || p.station || '';
    const thumb = p.productImage
      ? `<img class="parcel-thumb" src="${escapeHtml(p.productImage)}" alt="" loading="lazy">`
      : `<div class="parcel-thumb">${escapeHtml((p.carrierName || '快').slice(0, 1))}</div>`;
    const latestTrace = p.events?.[0]?.description || '';
    const chipLabel = isArrived && !p.pickupCode ? '待取件（无取件码）' : STATUS_TEXT[p.status] || '运输中';
    const cardStateClass = isArrived ? 'card-arrived' : p.status === 'delivering' ? 'card-delivering' : '';

    return `
      <article class="parcel-card ${cardStateClass}" data-parcel-id="${escapeHtml(p.id)}">
        ${thumb}
        <div class="parcel-body">
          <div class="parcel-top">
            ${
              p.pickupCode
                ? `<button class="code-btn" data-copy-code="${escapeHtml(p.pickupCode)}" title="点击复制取件码">${escapeHtml(p.pickupCode)}</button>`
                : `<span class="status-chip status-${escapeHtml(isArrived ? 'arrived' : p.status)}">${escapeHtml(chipLabel)}</span>`
            }
            <div class="row" style="gap:4px">
              ${dwellBadge}
              ${p.pickupCode ? `<span class="status-chip status-${escapeHtml(p.status)}">${escapeHtml(STATUS_TEXT[p.status] || '待取')}</span>` : ''}
            </div>
          </div>
          <div class="parcel-title">${escapeHtml(p.productTitle || `${p.carrierName || '快递'} ${p.waybillNo ? p.waybillNo.slice(-4) : ''}`)}</div>
          <div class="parcel-meta">
            <span>${escapeHtml(p.carrierName || '快递')}</span>
            ${p.waybillNo ? `<span class="mono">${escapeHtml(p.waybillNo)}</span>` : ''}
            ${stationText ? `<span>· ${escapeHtml(stationText)}</span>` : ''}
          </div>
          ${latestTrace ? `<div class="parcel-trace">${escapeHtml(latestTrace)}</div>` : ''}
          <div class="parcel-actions">
            <div class="row" style="gap:4px">${srcTags}</div>
            ${
              !p.picked
                ? `<button class="btn btn-soft btn-sm" data-mark-picked="${escapeHtml(p.id)}">✓ 已取</button>`
                : `<span class="muted">${formatTimeAgo(p.pickedAt)}已取</span>`
            }
          </div>
        </div>
      </article>
    `;
  };

  container.innerHTML = `
    <section class="hero-bar">
      <div class="hero-stats">
        <div class="stat-pill"><span class="stat-val accent">${arrivedCount}</span><span class="stat-lbl">待取件</span></div>
        <div class="stat-pill"><span class="stat-val">${deliveringCount}</span><span class="stat-lbl">派送中</span></div>
        <div class="stat-pill"><span class="stat-val">${transitCount}</span><span class="stat-lbl">在途</span></div>
      </div>
      <div class="hero-actions">
        <button class="btn btn-soft" id="btn-open-identity">身份码</button>
        <button class="btn" id="btn-open-quick-add">+ 短信/单号</button>
        <button class="btn btn-primary" id="btn-sync-now" ${state.syncing ? 'disabled' : ''}>
          ${state.syncing ? '同步中…' : '立即同步'}
        </button>
      </div>
    </section>

    ${
      expiredAccounts.length
        ? `<section class="expiry-banner" role="alert">
            <div>
              <strong>⚠️ 有 ${expiredAccounts.length} 个账号登录已掉线（${expiredAccounts.map((a) => escapeHtml(a.label)).join('、')}）</strong>
              <p>已暂停该账号同步并保留历史包裹，点击右侧前往重新授权。</p>
            </div>
            <button class="btn btn-danger btn-sm" id="btn-goto-expired">去重登</button>
          </section>`
        : ''
    }

    <section class="toolbar">
      <div class="pill-tabs" role="tablist">
        <button class="pill-tab ${filter === 'active' ? 'active' : ''}" data-filter="active">待处理 (${activeParcels.length})</button>
        <button class="pill-tab ${filter === 'arrived' ? 'active' : ''}" data-filter="arrived">待取 (${arrivedCount})</button>
        <button class="pill-tab ${filter === 'delivering' ? 'active' : ''}" data-filter="delivering">派送中 (${deliveringCount})</button>
        <button class="pill-tab ${filter === 'transit' ? 'active' : ''}" data-filter="transit">在途 (${transitCount})</button>
        <button class="pill-tab ${filter === 'picked' ? 'active' : ''}" data-filter="picked">已取归档</button>
      </div>
      <div class="row" style="flex:1;justify-content:flex-end">
        <input class="input search-box" id="parcel-search" type="search" placeholder="搜索取件码 / 商品 / 驿站 / 单号" value="${escapeHtml(state.search)}">
        <button class="btn btn-sm ${groupByStation ? 'btn-soft' : ''}" id="btn-toggle-group">
          ${groupByStation ? '按驿站分组 ✓' : '平铺列表'}
        </button>
      </div>
    </section>

    <div id="parcel-list-region"></div>
  `;

  const renderListOnly = () => {
    const region = container.querySelector('#parcel-list-region');
    if (!region) return;
    const query = (state.search || '').trim().toLowerCase();
    const visible = parcels.filter((p) => {
      const archived = isArchivedParcel(p);
      if (filter === 'arrived') {
        if (archived || !isArrivedParcel(p)) return false;
      } else if (filter === 'delivering') {
        if (archived || isArrivedParcel(p) || p.status !== 'delivering') return false;
      } else if (filter === 'transit') {
        if (archived || isArrivedParcel(p) || !['transit', 'pending'].includes(p.status)) return false;
      } else if (filter === 'picked') {
        if (!archived) return false;
      } else {
        if (archived) return false;
      }
      if (!query) return true;
      return [
        p.pickupCode,
        p.waybillNo,
        ...(Array.isArray(p.altWaybills) ? p.altWaybills : []),
        p.productTitle,
        p.stationDisplay,
        p.station,
        p.carrierName,
        p.note,
      ]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(query));
    });

    visible.sort((a, b) => parcelUrgencyRank(a) - parcelUrgencyRank(b) || (b.updatedAt || 0) - (a.updatedAt || 0));

    const groups = new Map();
    if (groupByStation && filter !== 'picked') {
      for (const p of visible) {
        const fallbackGroup = isArrivedParcel(p)
          ? '待取件（暂未识别驿站）'
          : p.status === 'delivering'
            ? '派送中（快递员配送）'
            : p.status === 'pending'
              ? '待发货 / 待揽收'
              : '运输中';
        const key = p.stationDisplay || p.station || fallbackGroup;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(p);
      }
    } else {
      groups.set('', visible);
    }

    const sortedGroups = [...groups.entries()].sort(([, aItems], [, bItems]) => {
      const aRank = Math.min(...aItems.map(parcelUrgencyRank));
      const bRank = Math.min(...bItems.map(parcelUrgencyRank));
      return aRank - bRank;
    });

    region.innerHTML =
      visible.length === 0
        ? `<div class="empty-state">
            <div style="font-size:28px;margin-bottom:8px">📭</div>
            <div style="font-weight:600;margin-bottom:4px">当前筛选下没有包裹</div>
            <div class="muted">${session.authenticated ? '点击右上角「+ 短信/单号」录入或前往「账号」绑定平台。' : '局域网只读视图：登录后可录入短信单号、管理账号或立即同步。'}</div>
          </div>`
        : sortedGroups
            .map(
              ([stationName, items]) => `
            <section class="station-group">
              ${
                stationName
                  ? `<div class="station-header"><span>📍 ${escapeHtml(stationName)}</span><span class="station-count">${items.length} 件</span></div>`
                  : ''
              }
              <div class="parcel-grid">${items.map(cardHtml).join('')}</div>
            </section>
          `,
            )
            .join('');

    region.querySelectorAll('[data-copy-code]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        copyText(btn.dataset.copyCode);
      });
    });

    region.querySelectorAll('[data-mark-picked]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await actions.markPicked(btn.dataset.markPicked);
      });
    });

    region.querySelectorAll('.parcel-card').forEach((card) => {
      card.addEventListener('click', () => {
        const p = parcels.find((item) => item.id === card.dataset.parcelId);
        if (p) openParcelDrawer(p, { session, onUpdated: actions.reload, requireAuthPrompt: actions.requireAuthPrompt });
      });
    });
  };

  renderListOnly();

  container.querySelector('#btn-open-identity').addEventListener('click', actions.openIdentityModal);
  container.querySelector('#btn-open-quick-add').addEventListener('click', actions.openQuickAddModal);
  container.querySelector('#btn-sync-now').addEventListener('click', actions.syncAll);
  container.querySelector('#btn-goto-expired')?.addEventListener('click', () => actions.switchTab('accounts'));

  container.querySelectorAll('[data-filter]').forEach((btn) => {
    btn.addEventListener('click', () => actions.setFilter(btn.dataset.filter));
  });

  const searchInput = container.querySelector('#parcel-search');
  searchInput.addEventListener('input', (e) => {
    actions.setSearch(e.target.value, { silent: true });
    renderListOnly();
  });
  container.querySelector('#btn-toggle-group').addEventListener('click', actions.toggleGrouping);
}
