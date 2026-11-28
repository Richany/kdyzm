const $ = id => document.getElementById(id);

export function initBrowserLogin({ api, notice, run, getFamilies, onSaved }) {
  let session = null;
  let pollTimer = null;
  let dragStart = null;
  let busyFrame = false;
  let busyInput = false;
  let zoomLevel = 'fit';

  function stopPolling() {
    clearTimeout(pollTimer);
    pollTimer = null;
  }

  async function closeRemote() {
    stopPolling();
    const current = session;
    session = null;
    if (current?.sessionId) {
      await api(`/v1/admin/browser-login/${encodeURIComponent(current.sessionId)}`, { method: 'DELETE' }).catch(() => {});
    }
  }

  function applyZoom(level) {
    zoomLevel = level;
    const vp = $('bl-viewport');
    vp.classList.remove('zoom-125', 'zoom-150');
    if (level === '125') vp.classList.add('zoom-125');
    else if (level === '150') vp.classList.add('zoom-150');
    for (const btn of $('bl-zoom-controls').querySelectorAll('button[data-zoom]')) {
      btn.classList.toggle('secondary', btn.getAttribute('data-zoom') !== level);
    }
  }

  function applyDialogLayout(layout) {
    const dialog = $('browser-login-dialog');
    const vp = $('bl-viewport');
    dialog.classList.remove('bl-wide', 'bl-mobile');
    vp.classList.remove('is-desktop', 'is-mobile');
    if (layout === 'desktop') {
      dialog.classList.add('bl-wide');
      vp.classList.add('is-desktop');
    } else if (layout === 'mobile') {
      dialog.classList.add('bl-mobile');
      vp.classList.add('is-mobile');
    }
    applyZoom('fit');
  }

  function showStep(step) {
    $('bl-step-setup').hidden = step !== 'setup';
    $('bl-step-stage').hidden = step !== 'stage';
  }

  function fillFamilies(defaultFamilyId = '') {
    const select = $('bl-family');
    select.replaceChildren();
    const list = [{ id: '', name: '待归属' }, ...(getFamilies() || [])];
    for (const fam of list) {
      const opt = document.createElement('option');
      opt.value = fam.id;
      opt.textContent = fam.name;
      select.append(opt);
    }
    select.value = list.some(f => f.id === defaultFamilyId) ? defaultFamilyId : '';
  }

  function open({ platform = 'pdd', familyId = '', label = '', accountId = '' } = {}) {
    void closeRemote();
    applyDialogLayout('');
    fillFamilies(familyId);
    $('bl-account-id').value = accountId || '';
    $('bl-platform').value = platform;
    $('bl-platform').disabled = Boolean(accountId);
    $('bl-family').disabled = Boolean(accountId);
    $('bl-label').value = label || '';
    $('bl-label').disabled = Boolean(accountId);
    $('bl-dialog-title').textContent = accountId ? `重新网页登录 · ${label || '更新账号'}` : '网页登录添加平台账号';
    $('bl-status').textContent = '';
    $('bl-url').textContent = '';
    $('bl-screen').hidden = true;
    $('bl-loading').hidden = false;
    $('bl-loading').textContent = '正在打开官方登录页…';
    showStep('setup');
    $('browser-login-dialog').showModal();
  }

  function renderFrameResult(result) {
    if (result.status === 'saved' && result.account) {
      handleSaved(result.account);
      return true;
    }
    if (result.image) {
      $('bl-screen').src = result.image;
      $('bl-screen').hidden = false;
      $('bl-loading').hidden = true;
    }
    if (result.url !== undefined) $('bl-url').textContent = result.url || '';
    return false;
  }

  function handleSaved(account) {
    stopPolling();
    session = null;
    $('browser-login-dialog').close();
    notice(`已成功登录并保存「${account.label}」，正在后台自动采集包裹！`);
    onSaved?.(account);
  }

  function scheduleNextFrame(delay = 1100) {
    stopPolling();
    if (!session || !$('browser-login-dialog').open) return;
    pollTimer = window.setTimeout(() => { void pullFrame(); }, delay);
  }

  async function pullFrame() {
    const current = session;
    if (!current || busyFrame || busyInput) {
      if (current) scheduleNextFrame(600);
      return;
    }
    busyFrame = true;
    try {
      const result = await api(`/v1/admin/browser-login/${encodeURIComponent(current.sessionId)}/screen`);
      if (session !== current) return;
      if (renderFrameResult(result)) return;
      $('bl-status').textContent = '';
      scheduleNextFrame(1100);
    } catch (error) {
      if (session !== current) return;
      $('bl-status').textContent = error.message || '画面刷新失败';
      if (error.status === 404) {
        stopPolling();
        session = null;
      } else {
        scheduleNextFrame(2000);
      }
    } finally {
      busyFrame = false;
    }
  }

  function showTapRipple(event) {
    const vp = $('bl-viewport');
    const rect = vp.getBoundingClientRect();
    const dot = document.createElement('span');
    dot.className = 'bl-tap-dot';
    dot.style.left = `${event.clientX - rect.left}px`;
    dot.style.top = `${event.clientY - rect.top}px`;
    vp.append(dot);
    window.setTimeout(() => dot.remove(), 480);
  }

  async function sendInput(payload) {
    const current = session;
    if (!current || busyInput) return;
    busyInput = true;
    stopPolling();
    $('bl-status').textContent = '';
    try {
      const result = await api(`/v1/admin/browser-login/${encodeURIComponent(current.sessionId)}/input`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (session !== current) return;
      if (renderFrameResult(result)) return;
      scheduleNextFrame(1100);
    } catch (error) {
      if (session === current) $('bl-status').textContent = error.message || '操作未完成，请重试';
      scheduleNextFrame(1500);
    } finally {
      busyInput = false;
    }
  }

  function viewportPoint(event) {
    const target = !$('bl-screen').hidden ? $('bl-screen') : $('bl-viewport');
    const rect = target.getBoundingClientRect();
    const scaleX = (session?.width || 1080) / Math.max(1, rect.width);
    const scaleY = (session?.height || 720) / Math.max(1, rect.height);
    return {
      x: Math.round((event.clientX - rect.left) * scaleX),
      y: Math.round((event.clientY - rect.top) * scaleY),
    };
  }

  $('bl-start-form').addEventListener('submit', event => {
    event.preventDefault();
    run(async () => {
      const body = {
        platform: $('bl-platform').value,
        ...($('bl-account-id').value ? { accountId: $('bl-account-id').value } : {
          familyId: $('bl-family').value,
          label: $('bl-label').value.trim(),
        }),
      };
      const started = await api('/v1/admin/browser-login/start', { method: 'POST', body: JSON.stringify(body) });
      session = started;
      applyDialogLayout(started.layout || 'desktop');
      $('bl-tips').textContent = started.tips || '请在画面中完成手机号验证或扫码登录，成功后将自动保存。';
      const shortcuts = $('bl-shortcuts');
      shortcuts.replaceChildren();
      for (const item of started.shortcuts || []) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'secondary';
        btn.textContent = item.label;
        btn.addEventListener('click', () => run(() => sendInput({ type: 'goto', url: item.url }), btn));
        shortcuts.append(btn);
      }
      const reloadBtn = document.createElement('button');
      reloadBtn.type = 'button';
      reloadBtn.className = 'secondary';
      reloadBtn.textContent = '刷新页面';
      reloadBtn.addEventListener('click', () => run(() => sendInput({ type: 'reload' }), reloadBtn));
      shortcuts.append(reloadBtn);

      showStep('stage');
      await pullFrame();
    }, event.currentTarget);
  });

  for (const btn of $('bl-zoom-controls').querySelectorAll('button[data-zoom]')) {
    btn.addEventListener('click', () => applyZoom(btn.getAttribute('data-zoom')));
  }

  const viewport = $('bl-viewport');
  viewport.addEventListener('pointerdown', event => {
    if (!session || event.button > 0) return;
    viewport.setPointerCapture?.(event.pointerId);
    dragStart = viewportPoint(event);
  });
  viewport.addEventListener('pointerup', event => {
    if (!session || !dragStart) return;
    const start = dragStart;
    dragStart = null;
    const end = viewportPoint(event);
    const dist = Math.hypot(end.x - start.x, end.y - start.y);
    showTapRipple(event);
    const payload = dist >= 16
      ? { type: 'drag', x1: start.x, y1: start.y, x2: end.x, y2: end.y }
      : { type: 'click', x: end.x, y: end.y };
    void sendInput(payload);
  });
  viewport.addEventListener('wheel', event => {
    const scroller = viewport.parentElement;
    if (!session || zoomLevel !== 'fit') return;
    if (scroller && scroller.scrollHeight > scroller.clientHeight + 2) return;
    event.preventDefault();
    void sendInput({ type: 'scroll', deltaY: event.deltaY });
  }, { passive: false });

  // Allow direct physical keyboard typing when dialog stage is open and focus is not in text input
  $('browser-login-dialog').addEventListener('keydown', event => {
    if (!session || $('bl-step-stage').hidden) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (['Backspace', 'Enter', 'Tab', 'Delete'].includes(event.key)) {
      event.preventDefault();
      void sendInput({ type: 'key', key: event.key });
    } else if (event.key.length === 1) {
      event.preventDefault();
      void sendInput({ type: 'type', text: event.key });
    }
  });

  $('bl-type-form').addEventListener('submit', event => {
    event.preventDefault();
    const value = $('bl-type-input').value;
    if (!value) return;
    run(async () => {
      await sendInput({ type: 'type', text: value });
      $('bl-type-input').value = '';
    }, event.currentTarget);
  });
  $('bl-key-backspace').addEventListener('click', event => run(() => sendInput({ type: 'key', key: 'Backspace' }), event.currentTarget));
  $('bl-key-enter').addEventListener('click', event => run(() => sendInput({ type: 'key', key: 'Enter' }), event.currentTarget));
  $('bl-capture').addEventListener('click', event => run(async () => {
    if (!session) return;
    const result = await api(`/v1/admin/browser-login/${encodeURIComponent(session.sessionId)}/capture`, { method: 'POST', body: '{}' });
    if (result.status === 'saved' && result.account) handleSaved(result.account);
  }, event.currentTarget));
  $('bl-cancel').addEventListener('click', () => { $('browser-login-dialog').close(); });
  document.querySelector('[data-close="browser-login-dialog"]')?.addEventListener('click', () => { $('browser-login-dialog').close(); });
  $('browser-login-dialog').addEventListener('close', () => { void closeRemote(); });

  return { open, close: closeRemote };
}
