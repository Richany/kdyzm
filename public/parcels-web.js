const $ = id => document.getElementById(id);

const platformMeta = {
  taobao: { label: '淘宝', mark: '淘', className: '' },
  pdd: { label: '拼多多', mark: '拼', className: 'pdd' },
  jd: { label: '京东', mark: '京', className: 'jd' },
};
const platformOf = platform => platformMeta[platform] || { label: platform || '其他', mark: '?', className: '' };

function node(tag, content = '', className = '') {
  const el = document.createElement(tag);
  if (content !== '') el.textContent = content;
  if (className) el.className = className;
  return el;
}

function formatTime(value) {
  if (!value) return '';
  return new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}

function formatDate(value) {
  if (!value) return '';
  return new Date(value).toLocaleDateString('zh-CN');
}

function copyText(value, notice, label = '内容') {
  const text = String(value || '').trim();
  if (!text) return;
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(() => notice(`已复制${label}：${text}`)).catch(() => fallbackCopy(text, notice, label));
    return;
  }
  fallbackCopy(text, notice, label);
}

function fallbackCopy(text, notice, label) {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  try {
    document.execCommand('copy');
    notice(`已复制${label}：${text}`);
  } catch {
    notice(`请手动复制${label}：${text}`, true);
  } finally {
    area.remove();
  }
}

function isCompleted(shipment) {
  return !!(shipment.picked || shipment.pickupCompletion?.autoPicked && shipment.pickupCompletion?.manualOverride !== 'pending');
}

function classifyItem(shipment, order) {
  const view = shipment.platformView || {};
  const status = view.status || shipment.status || 'unknown';
  const completed = isCompleted(shipment);
  if (shipment.hidden) return { bucket: 'hidden', badge: '已隐藏', badgeClass: 'picked', priority: 9 };
  if (completed) return { bucket: 'picked', badge: shipment.pickupCompletion?.autoPicked && !shipment.pickupManualAt ? '已自动取件' : '已取件', badgeClass: 'picked', priority: 6 };
  if (['returning', 'returned'].includes(status)) return { bucket: status === 'returned' ? 'picked' : 'transit', badge: status === 'returned' ? '已退回' : '退回中', badgeClass: 'returning', priority: 4 };
  if (view.requiresReceiptConfirmation) return { bucket: 'pickup', badge: view.deliveryMode === 'doorstep' ? '已送门口 · 待确认' : '已签收 · 待确认', badgeClass: 'confirm', priority: 1 };
  if (status === 'arrived' || shipment.pickupCode) return { bucket: 'pickup', badge: '待取件', badgeClass: 'pickup', priority: 0 };
  if (view.awaitingShipment || (!shipment.waybillNo && !shipment.shippedAt && /待发货|未发货|出库/.test(order?.orderStatus || ''))) {
    return { bucket: 'awaiting', badge: '待发货', badgeClass: 'awaiting', priority: 3 };
  }
  if (status === 'signed') return { bucket: 'picked', badge: '已签收', badgeClass: 'picked', priority: 6 };
  return { bucket: 'transit', badge: '运输中', badgeClass: 'transit', priority: 2 };
}

function buildRows(data) {
  const familiesById = new Map((data.families || []).map(f => [f.id, f]));
  const accountsById = new Map((data.accounts || []).map(a => [a.id, a]));
  const ordersById = new Map((data.orders || []).map(o => [o.id, o]));
  const rows = [];
  for (const shipment of data.shipments || []) {
    if (shipment.deleted) continue;
    const order = ordersById.get(shipment.orderId) || null;
    const account = accountsById.get(shipment.accountId) || null;
    const familyId = shipment.familyId || order?.familyId || account?.familyId || '';
    const familyName = shipment.familyName || order?.familyName || familiesById.get(familyId)?.name || '待归属';
    const platform = order?.platform || account?.platform || '';
    const accountLabel = account?.label || '已移除账号';
    const cls = classifyItem(shipment, order);
    const view = shipment.platformView || {};
    const stationName = view.station?.displayName || view.station?.rawName || shipment.station || '';
    const subLocation = view.station?.conflict ? '' : (view.station?.subLocation || '');
    const latestEvent = (shipment.logisticsEvents || [])[0] || null;
    const sortTime = Math.max(shipment.arrivalAt || 0, latestEvent?.time || 0, shipment.updatedAt || 0, order?.orderDate || 0);
    rows.push({
      shipment, order, account, familyId, familyName, platform, accountLabel,
      ...cls, stationName, subLocation, latestEvent, sortTime,
      phones: Array.isArray(view.courierPhones)
        ? view.courierPhones.map(item => typeof item === 'string' ? item : (item?.phone || item?.text || '')).filter(value => /^\+?\d{7,15}$/.test(value))
        : [],
      requiresConfirm: !!view.requiresReceiptConfirmation,
      deliveryMode: view.deliveryMode || 'unknown',
    });
  }
  // Include active orders that have not generated a shipment yet (e.g. awaiting shipment)
  const shippedOrders = new Set(rows.map(row => row.order?.id).filter(Boolean));
  for (const order of data.orders || []) {
    if (shippedOrders.has(order.id) || order.archived) continue;
    if (/退款|关闭|取消|已完成|交易成功/.test(`${order.orderStatus || ''} ${order.refundStatus || ''}`)) continue;
    const account = accountsById.get(order.accountId) || null;
    const familyId = order.familyId || account?.familyId || '';
    const familyName = order.familyName || familiesById.get(familyId)?.name || '待归属';
    rows.push({
      shipment: null, order, account, familyId, familyName,
      platform: order.platform || account?.platform || '',
      accountLabel: account?.label || '已移除账号',
      bucket: 'awaiting', badge: order.orderStatus || '待发货', badgeClass: 'awaiting', priority: 3,
      stationName: '', subLocation: '', latestEvent: null,
      sortTime: order.orderDate || order.firstSeenAt || 0,
      phones: [], requiresConfirm: false, deliveryMode: 'unknown',
    });
  }
  rows.sort((a, b) => a.priority - b.priority || b.sortTime - a.sortTime);
  return rows;
}

export function initParcelsWeb({ api, notice, run, goToAccounts, onSyncTriggered }) {
  let snapshot = null;
  let rows = [];
  let state = { tab: 'active', familyId: '', platform: '', accountId: '', search: '' };
  let activeDetail = null;
  let loadGeneration = 0;

  function renderSelectOptions() {
    const familySelect = $('parcels-family-filter');
    const accountSelect = $('parcels-account-filter');
    const families = snapshot?.families || [];
    const accounts = snapshot?.accounts || [];
    const prevFamily = state.familyId;
    const prevAccount = state.accountId;

    familySelect.replaceChildren(node('option', '全部角色'));
    familySelect.options[0].value = '';
    for (const family of families) {
      const opt = node('option', family.name);
      opt.value = family.id;
      familySelect.append(opt);
    }
    if (accounts.some(a => !a.familyId)) {
      const opt = node('option', '待归属');
      opt.value = '__unassigned__';
      familySelect.append(opt);
    }
    familySelect.value = [...familySelect.options].some(o => o.value === prevFamily) ? prevFamily : '';
    state.familyId = familySelect.value;

    const matchingAccounts = accounts.filter(a => {
      if (state.platform && a.platform !== state.platform) return false;
      if (state.familyId === '__unassigned__') return !a.familyId;
      if (state.familyId) return a.familyId === state.familyId;
      return true;
    });
    accountSelect.replaceChildren(node('option', '全部账号'));
    accountSelect.options[0].value = '';
    for (const account of matchingAccounts) {
      const p = platformOf(account.platform);
      const opt = node('option', `[${p.mark}] ${account.label}`);
      opt.value = account.id;
      accountSelect.append(opt);
    }
    accountSelect.value = [...accountSelect.options].some(o => o.value === prevAccount) ? prevAccount : '';
    state.accountId = accountSelect.value;
  }

  function baseFilteredRows() {
    const keyword = state.search.trim().toLowerCase();
    return rows.filter(row => {
      if (state.familyId === '__unassigned__' && row.familyId) return false;
      if (state.familyId && state.familyId !== '__unassigned__' && row.familyId !== state.familyId) return false;
      if (state.platform && row.platform !== state.platform) return false;
      if (state.accountId && (row.shipment?.accountId || row.order?.accountId) !== state.accountId) return false;
      if (keyword) {
        const haystack = [
          row.order?.title, row.order?.platformOrderId, row.shipment?.pickupCode,
          row.shipment?.waybillNo, row.shipment?.carrier, row.stationName, row.subLocation,
          row.familyName, row.accountLabel, platformOf(row.platform).label,
          row.latestEvent?.description,
        ].filter(Boolean).join(' ').toLowerCase();
        if (!haystack.includes(keyword)) return false;
      }
      return true;
    });
  }

  function renderMetricsAndTabs(filtered) {
    const counts = { pickup: 0, transit: 0, awaiting: 0, picked: 0, hidden: 0 };
    for (const row of filtered) if (counts[row.bucket] !== undefined) counts[row.bucket] += 1;
    const activeCount = counts.pickup + counts.transit + counts.awaiting;
    const allVisibleCount = activeCount + counts.picked;

    $('parcels-metric-pickup').textContent = String(counts.pickup);
    $('parcels-metric-transit').textContent = String(counts.transit);
    $('parcels-metric-awaiting').textContent = String(counts.awaiting);
    $('parcels-metric-picked').textContent = String(counts.picked);

    for (const key of ['pickup', 'transit', 'awaiting', 'picked']) {
      $(`parcels-card-metric-${key}`).classList.toggle('active', state.tab === key);
    }
    const tabCounts = { active: activeCount, pickup: counts.pickup, transit: counts.transit, awaiting: counts.awaiting, picked: counts.picked, all: allVisibleCount, hidden: counts.hidden };
    for (const button of $('parcels-tabs').querySelectorAll('button[data-tab]')) {
      const key = button.getAttribute('data-tab');
      button.classList.toggle('active', state.tab === key);
      const badge = button.querySelector('b');
      if (badge) badge.textContent = String(tabCounts[key] ?? 0);
    }
  }

  async function applyOperation(op, successText) {
    const id = `web-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    await api('/v1/admin/operations', {
      method: 'POST',
      body: JSON.stringify({ operations: [{ id, occurredAt: Date.now(), ...op }] }),
    });
    notice(successText);
    await load();
  }

  function renderCard(row) {
    const { shipment, order } = row;
    const card = node('article', '', `parcel-card ${row.bucket === 'pickup' ? (row.requiresConfirm ? 'is-confirm' : 'is-pickup') : ''} ${row.bucket === 'picked' ? 'is-picked' : ''}`);
    const p = platformOf(row.platform);

    // Header: platform + family/account badge + status pill
    const head = node('div', '', 'parcel-card-head');
    const owner = node('div', '', 'parcel-owner');
    owner.append(
      node('span', p.mark, `platform ${p.className}`),
      node('span', `${row.familyName} · ${row.accountLabel}`, 'parcel-account-badge'),
    );
    head.append(owner, node('span', row.badge, `parcel-status ${row.badgeClass}`));
    card.append(head);

    // Body: product image + title + waybill
    const main = node('div', '', 'parcel-main');
    if (order?.imageUrl && order.imageUrl.startsWith('https://')) {
      const img = document.createElement('img');
      img.className = 'parcel-thumb';
      img.src = order.imageUrl;
      img.alt = order.title || '商品图片';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', () => {
        img.replaceWith(node('div', p.mark, 'parcel-thumb-fallback'));
      }, { once: true });
      main.append(img);
    } else {
      main.append(node('div', p.mark, 'parcel-thumb-fallback'));
    }
    const info = node('div', '', 'parcel-info');
    info.append(node('div', order?.title || (shipment?.waybillNo ? `运单 ${shipment.waybillNo}` : '未知商品'), 'parcel-title'));
    const meta = node('div', '', 'parcel-meta-row');
    if (shipment?.carrier) meta.append(node('span', shipment.carrier));
    if (shipment?.waybillNo) {
      const wb = node('button', shipment.waybillNo, 'parcel-waybill');
      wb.type = 'button';
      wb.title = '点击复制运单号';
      wb.addEventListener('click', () => copyText(shipment.waybillNo, notice, '运单号'));
      meta.append(wb);
    }
    if (order?.amount != null && order.amount !== '') meta.append(node('span', `¥${order.amount}`));
    if (order?.orderDate) meta.append(node('span', `下单 ${formatDate(order.orderDate)}`));
    info.append(meta);
    main.append(info);
    card.append(main);

    // Pickup code or doorstep confirmation highlight
    if (shipment && (shipment.pickupCode || row.stationName || row.requiresConfirm)) {
      const box = node('div', '', `parcel-code-box ${row.requiresConfirm && !shipment.pickupCode ? 'is-confirm' : ''}`);
      const left = node('div', '', 'parcel-code-left');
      if (shipment.pickupCode) {
        left.append(node('div', shipment.pickupCode, 'parcel-code-value'));
      } else if (row.requiresConfirm) {
        left.append(node('div', row.deliveryMode === 'doorstep' ? '包裹已放门口，请确认收到' : '物流显示已签收，请确认收到', 'parcel-station-line'));
      }
      if (row.stationName || shipment.arrivalAt) {
        const stationLine = node('div', '', 'parcel-station-line');
        if (row.stationName) stationLine.append(node('span', row.stationName));
        if (row.subLocation) stationLine.append(node('span', row.subLocation, 'parcel-subloc'));
        if (shipment.arrivalAt) stationLine.append(node('span', `· ${formatTime(shipment.arrivalAt)} 到站`, 'hint'));
        left.append(stationLine);
      }
      box.append(left);
      if (shipment.pickupCode) {
        const copyBtn = node('button', '复制取件码', 'parcel-copy-btn');
        copyBtn.type = 'button';
        copyBtn.addEventListener('click', () => copyText(shipment.pickupCode, notice, '取件码'));
        box.append(copyBtn);
      }
      card.append(box);
    }

    // Latest logistics line
    if (row.latestEvent?.description) {
      const latest = node('div', '', 'parcel-latest');
      if (row.latestEvent.time || row.latestEvent.timeText) {
        latest.append(node('span', row.latestEvent.time ? formatTime(row.latestEvent.time) : row.latestEvent.timeText, 'parcel-latest-time'));
      }
      latest.append(document.createTextNode(row.latestEvent.description));
      card.append(latest);
    }

    // Courier phone numbers
    if (row.phones.length) {
      const phones = node('div', '', 'parcel-phones');
      for (const phone of row.phones) {
        const link = node('a', `☎ ${phone}`, 'parcel-phone');
        link.href = `tel:${phone}`;
        phones.append(link);
      }
      card.append(phones);
    }

    // Card actions
    if (shipment) {
      const actions = node('div', '', 'parcel-actions');
      const detailBtn = node('button', '查看轨迹', 'secondary');
      detailBtn.type = 'button';
      detailBtn.addEventListener('click', () => run(() => openDetail(row), detailBtn));
      actions.append(detailBtn);

      if (row.bucket !== 'hidden') {
        if (row.bucket === 'picked') {
          const undoBtn = node('button', '撤销已取', 'secondary');
          undoBtn.type = 'button';
          undoBtn.addEventListener('click', () => run(() => applyOperation({
            shipmentId: shipment.id, action: 'restore',
            ...(shipment.pickupCycle?.id ? { pickupCycleId: shipment.pickupCycle.id } : {}),
          }, '已撤销取件状态。'), undoBtn));
          actions.append(undoBtn);
        } else {
          const pickBtn = node('button', row.requiresConfirm ? '确认收到' : '标记已取');
          pickBtn.type = 'button';
          pickBtn.addEventListener('click', () => run(() => applyOperation({
            shipmentId: shipment.id, action: 'pick', pickedAt: Date.now(),
            ...(shipment.pickupCycle?.id ? { pickupCycleId: shipment.pickupCycle.id } : {}),
          }, row.requiresConfirm ? '已确认收到包裹。' : '已标记为已取件。'), pickBtn));
          actions.append(pickBtn);
        }
      }

      const hideBtn = node('button', shipment.hidden ? '恢复显示' : '隐藏', 'textbtn spacer');
      hideBtn.type = 'button';
      hideBtn.addEventListener('click', () => run(() => applyOperation({
        shipmentId: shipment.id, action: shipment.hidden ? 'unhide' : 'hide',
      }, shipment.hidden ? '已恢复显示。' : '已隐藏该包裹，可在“已隐藏”中找回。'), hideBtn));
      actions.append(hideBtn);

      card.append(actions);
    }
    return card;
  }

  function render() {
    const filtered = baseFilteredRows();
    renderMetricsAndTabs(filtered);
    const visible = filtered.filter(row => {
      if (state.tab === 'active') return ['pickup', 'transit', 'awaiting'].includes(row.bucket);
      if (state.tab === 'all') return row.bucket !== 'hidden';
      return row.bucket === state.tab;
    });

    const summary = $('parcels-summary');
    const accountsCount = snapshot?.accounts?.length || 0;
    summary.textContent = snapshot
      ? `共 ${accountsCount} 个平台账号 · 当前筛选命中 ${visible.length} 件包裹${snapshot.serverTime ? ` · 更新于 ${formatTime(snapshot.serverTime)}` : ''}`
      : '尚未加载包裹数据';

    const container = $('parcels-list');
    container.replaceChildren();
    if (!accountsCount) {
      const empty = node('div', '', 'parcels-empty');
      empty.append(
        node('h3', '还没有添加电商平台账号'),
        node('p', '先到「账号管理」里添加你的淘宝、拼多多或京东账号（支持手动粘贴 Cookie 或用 Chrome 插件一键同步），采集后包裹和取件码就会自动汇总在这里。'),
      );
      const goBtn = node('button', '去添加平台账号');
      goBtn.type = 'button';
      goBtn.addEventListener('click', () => goToAccounts());
      empty.append(goBtn);
      container.append(empty);
      return;
    }
    if (!visible.length) {
      const empty = node('div', '', 'parcels-empty');
      empty.append(
        node('h3', '当前筛选条件下没有包裹'),
        node('p', state.search || state.familyId || state.platform || state.accountId
          ? '可以清空搜索词或切换筛选条件查看其他包裹。'
          : '点击右上角「立即采集全部账号」可拉取最新订单和物流状态。'),
      );
      container.append(empty);
      return;
    }
    const grid = node('div', '', 'parcels-grid');
    for (const row of visible) grid.append(renderCard(row));
    container.append(grid);
  }

  function renderTimeline(events) {
    const list = $('parcel-detail-timeline');
    list.replaceChildren();
    if (!events?.length) {
      list.append(node('p', '平台暂未返回详细物流轨迹。', 'empty'));
      return;
    }
    const ul = node('ul', '', 'timeline');
    for (const event of events) {
      const li = node('li');
      const timeLabel = event.time ? new Date(event.time).toLocaleString('zh-CN', { hour12: false }) : (event.timeText || '时间未知');
      li.append(node('div', timeLabel, 'timeline-time'), node('div', event.description || '', 'timeline-desc'));
      ul.append(li);
    }
    list.append(ul);
  }

  async function openDetail(row) {
    activeDetail = row;
    const { shipment, order } = row;
    const p = platformOf(row.platform);
    $('parcel-detail-title').textContent = order?.title || shipment.waybillNo || '包裹详情';
    const meta = $('parcel-detail-meta');
    meta.replaceChildren();
    const fields = [
      ['归属账号', `${p.label} · ${row.familyName} · ${row.accountLabel}`],
      ['当前状态', row.badge],
      ['快递公司 / 运单号', `${shipment.carrier || '未知快递'} ${shipment.waybillNo || ''}`.trim()],
      ['取件码', shipment.pickupCode || '暂无'],
      ['驿站 / 柜位', [row.stationName, row.subLocation].filter(Boolean).join(' · ') || '暂无'],
      ['平台订单号', order?.platformOrderId || '暂无'],
      ['下单时间', order?.orderDate ? new Date(order.orderDate).toLocaleString('zh-CN', { hour12: false }) : '未知'],
      ['派送员电话', row.phones.join(' / ') || '暂无'],
    ];
    for (const [k, v] of fields) {
      const wrap = node('div');
      wrap.append(node('dt', k), node('dd', v));
      meta.append(wrap);
    }
    $('parcel-detail-refresh').disabled = !order?.id;
    $('parcel-detail-timeline').replaceChildren(node('p', '正在加载完整物流轨迹…', 'hint'));
    $('parcel-detail-dialog').showModal();
    const detail = await api(`/v1/admin/shipments/${encodeURIComponent(shipment.id)}/logistics`);
    if (activeDetail?.shipment?.id !== shipment.id || !$('parcel-detail-dialog').open) return;
    renderTimeline(detail.logisticsEvents || []);
  }

  async function load() {
    const generation = ++loadGeneration;
    const data = await api('/v1/admin/parcels');
    if (generation !== loadGeneration) return;
    snapshot = data;
    rows = buildRows(data);
    renderSelectOptions();
    render();
  }

  async function syncAllAccounts() {
    const result = await api('/v1/admin/accounts/sync', { method: 'POST', body: '{}' });
    const count = result.jobs?.length || 0;
    notice(count ? `已为 ${count} 个已启用账号提交采集任务，后台正在同步中…` : '当前没有已启用的平台账号。');
    onSyncTriggered?.();
    await load();
  }

  function reset() {
    loadGeneration += 1;
    snapshot = null;
    rows = [];
    activeDetail = null;
    state = { tab: 'active', familyId: '', platform: '', accountId: '', search: '' };
    if ($('parcel-detail-dialog')?.open) $('parcel-detail-dialog').close();
    $('parcels-search-input').value = '';
    $('parcels-platform-filter').value = '';
    $('parcels-list').replaceChildren();
    $('parcels-summary').textContent = '';
  }

  // Bind UI controls
  $('parcels-search-input').addEventListener('input', event => { state.search = event.target.value; render(); });
  $('parcels-family-filter').addEventListener('change', event => { state.familyId = event.target.value; renderSelectOptions(); render(); });
  $('parcels-platform-filter').addEventListener('change', event => { state.platform = event.target.value; renderSelectOptions(); render(); });
  $('parcels-account-filter').addEventListener('change', event => { state.accountId = event.target.value; render(); });
  $('parcels-reload').addEventListener('click', event => run(load, event.currentTarget));
  $('parcels-sync-all').addEventListener('click', event => run(syncAllAccounts, event.currentTarget));
  for (const button of $('parcels-tabs').querySelectorAll('button[data-tab]')) {
    button.addEventListener('click', () => { state.tab = button.getAttribute('data-tab'); render(); });
  }
  for (const key of ['pickup', 'transit', 'awaiting', 'picked']) {
    $(`parcels-card-metric-${key}`).addEventListener('click', () => { state.tab = key; render(); });
  }
  document.querySelector('[data-close="parcel-detail-dialog"]')?.addEventListener('click', () => $('parcel-detail-dialog').close());
  $('parcel-detail-refresh').addEventListener('click', event => run(async () => {
    const orderId = activeDetail?.order?.id;
    if (!orderId) return;
    await api(`/v1/admin/orders/${encodeURIComponent(orderId)}/refresh`, { method: 'POST', body: '{}' });
    notice('已提交该订单的定向物流刷新任务。');
    onSyncTriggered?.();
  }, event.currentTarget));

  return { load, reset };
}
