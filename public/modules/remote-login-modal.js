import { apiFetch, escapeHtml, showToast } from './api.js';

/**
 * Interactive 20FPS WebSocket + CDP Screencast remote browser login modal.
 * Supports smooth drag gestures (slider captchas), clicks, wheel scrolling, and text input.
 */
export function openRemoteLoginModal({ platform, accountId = '', label = '', onSuccess }) {
  const root = document.getElementById('modal-root');
  let sessionInfo = null;
  let ws = null;
  let closed = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    try {
      ws?.close();
    } catch {
      // Ignore
    }
    if (sessionInfo?.sessionId) {
      apiFetch(`/v1/auth/browser/${encodeURIComponent(sessionInfo.sessionId)}`, { method: 'DELETE' }).catch(() => {});
    }
    root.innerHTML = '';
  };

  root.innerHTML = `
    <div class="backdrop" id="rl-bg">
      <div class="modal modal-lg" role="dialog" aria-label="实时远程浏览器登录">
        <div class="modal-header">
          <div>
            <h3 style="margin:0">实时远程登录 · ${escapeHtml(label || platform)}</h3>
            <div class="muted" id="rl-status">正在启动隔离浏览器并连接实时画面…</div>
          </div>
          <button class="btn btn-ghost btn-sm" id="rl-close">关闭</button>
        </div>
        <div class="row" id="rl-shortcuts" style="gap:6px"></div>
        <div class="remote-stage">
          <canvas id="rl-canvas" width="720" height="480" tabindex="0"></canvas>
        </div>
        <div class="row" style="gap:8px">
          <input class="input" id="rl-text" placeholder="在此输入手机号/验证码后点发送（支持直接键盘输入）" style="flex:1">
          <button class="btn btn-soft btn-sm" id="rl-send-text">发送文本</button>
          <button class="btn btn-primary btn-sm" id="rl-capture">我已登录，立即保存</button>
        </div>
      </div>
    </div>
  `;

  root.querySelector('#rl-close').addEventListener('click', cleanup);
  root.querySelector('#rl-bg').addEventListener('click', (e) => {
    if (e.target.id === 'rl-bg') cleanup();
  });

  const canvas = root.querySelector('#rl-canvas');
  const ctx = canvas.getContext('2d');
  const statusEl = root.querySelector('#rl-status');

  const sendWs = (payload) => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  };

  const toViewportCoords = (e) => {
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / (rect.width || 1);
    const scaleY = canvas.height / (rect.height || 1);
    return {
      x: Math.round((e.clientX - rect.left) * scaleX),
      y: Math.round((e.clientY - rect.top) * scaleY),
    };
  };

  let dragging = false;
  canvas.addEventListener('pointerdown', (e) => {
    canvas.focus();
    canvas.setPointerCapture?.(e.pointerId);
    dragging = true;
    sendWs({ type: 'mouseDown', ...toViewportCoords(e) });
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    sendWs({ type: 'mouseMove', ...toViewportCoords(e) });
  });
  const endPointer = (e) => {
    if (!dragging) return;
    dragging = false;
    sendWs({ type: 'mouseUp', ...toViewportCoords(e) });
  };
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      sendWs({ type: 'wheel', ...toViewportCoords(e), deltaX: e.deltaX, deltaY: e.deltaY });
    },
    { passive: false },
  );
  canvas.addEventListener('keydown', (e) => {
    if (['Backspace', 'Tab', 'Enter', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Escape', ' '].includes(e.key)) {
      e.preventDefault();
    }
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
      sendWs({ type: 'insertText', text: e.key });
    } else {
      sendWs({ type: 'keyDown', key: e.key });
    }
  });

  const sendInputText = () => {
    const input = root.querySelector('#rl-text');
    if (input.value) {
      sendWs({ type: 'insertText', text: input.value });
      input.value = '';
    }
  };
  root.querySelector('#rl-send-text').addEventListener('click', sendInputText);
  root.querySelector('#rl-text').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      sendInputText();
    }
  });
  root.querySelector('#rl-capture').addEventListener('click', () => sendWs({ type: 'captureNow' }));

  (async () => {
    try {
      const started = await apiFetch('/v1/auth/browser/start', {
        method: 'POST',
        body: { platform, accountId, label },
      });
      if (closed) {
        if (started?.sessionId) {
          apiFetch(`/v1/auth/browser/${encodeURIComponent(started.sessionId)}`, { method: 'DELETE' }).catch(() => {});
        }
        return;
      }
      sessionInfo = started;

      canvas.width = sessionInfo.viewport.width;
      canvas.height = sessionInfo.viewport.height;
      statusEl.textContent = '实时画面已连接 · 请扫码或输入验证，成功后自动保存';

      const shortcutsEl = root.querySelector('#rl-shortcuts');
      for (const sc of sessionInfo.shortcuts || []) {
        const b = document.createElement('button');
        b.className = 'btn btn-ghost btn-sm';
        b.textContent = sc.label;
        b.addEventListener('click', () => sendWs({ type: 'navigate', url: sc.url }));
        shortcutsEl.appendChild(b);
      }

      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${proto}//${location.host}/v1/ws/browser-login/${encodeURIComponent(sessionInfo.sessionId)}?ticket=${encodeURIComponent(sessionInfo.wsTicket)}`;
      ws = new WebSocket(wsUrl);
      ws.binaryType = 'blob';

      ws.onmessage = async (event) => {
        if (typeof event.data === 'string') {
          const msg = JSON.parse(event.data);
          if (msg.type === 'done') {
            closed = true;
            showToast('账号授权成功！已自动开始同步');
            sessionInfo = null; // Already finalized server-side
            ws?.close();
            root.innerHTML = '';
            onSuccess?.(msg.account);
          } else if (msg.type === 'expired' || msg.type === 'error' || msg.type === 'notice') {
            statusEl.textContent = msg.message;
            showToast(msg.message);
          }
          return;
        }
        const bmp = await createImageBitmap(event.data);
        ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
        bmp.close();
      };
      ws.onerror = () => {
        statusEl.textContent = '实时画面连接中断，请关闭后重试';
      };
    } catch (err) {
      statusEl.textContent = err.message;
      showToast(err.message);
    }
  })();
}
