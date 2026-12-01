import { apiFetch, showToast } from './api.js';

export function openQuickAddModal({ session, onSaved, requireAuthPrompt }) {
  if (!session.authenticated) return requireAuthPrompt();
  const root = document.getElementById('modal-root');

  const close = () => {
    root.innerHTML = '';
  };

  root.innerHTML = `
    <div class="backdrop" id="qa-bg">
      <div class="modal" role="dialog" aria-label="短信解析与手动录入">
        <div class="modal-header">
          <h3>粘贴取件短信 / 添加单号</h3>
          <button class="btn btn-ghost btn-sm" id="qa-close">关闭</button>
        </div>
        <div class="col">
          <label class="muted" for="qa-sms">直接粘贴快递短信或运单号，系统自动识别取件码与驿站</label>
          <textarea class="textarea" id="qa-sms" placeholder="例如：【菜鸟驿站】您的圆通包裹 YT1234567890123 已到达阳光花园东门菜鸟驿站，取件码：12-1-8099"></textarea>
        </div>
        <div class="row" style="gap:8px">
          <div class="col" style="flex:1"><label class="muted">取件码</label><input class="input" id="qa-code" placeholder="如 12-1-8099"></div>
          <div class="col" style="flex:1"><label class="muted">快递单号</label><input class="input mono" id="qa-waybill" placeholder="如 SF1234567890"></div>
        </div>
        <div class="row" style="gap:8px">
          <div class="col" style="flex:1"><label class="muted">驿站 / 快递柜</label><input class="input" id="qa-station" placeholder="如 南门菜鸟驿站"></div>
          <div class="col" style="flex:1"><label class="muted">快递公司</label><input class="input" id="qa-carrier" placeholder="自动识别"></div>
        </div>
        <div class="col">
          <label class="muted">备注 / 商品名（可选）</label>
          <input class="input" id="qa-title" placeholder="例如：机械键盘">
        </div>
        <div class="row" style="justify-content:space-between">
          <button class="btn btn-ghost btn-sm" id="qa-lookup">仅查物流轨迹</button>
          <div class="row">
            <button class="btn" id="qa-cancel">取消</button>
            <button class="btn btn-primary" id="qa-submit">添加到看板</button>
          </div>
        </div>
        <div id="qa-trace-preview" class="muted"></div>
      </div>
    </div>
  `;

  root.querySelector('#qa-close').addEventListener('click', close);
  root.querySelector('#qa-cancel').addEventListener('click', close);
  root.querySelector('#qa-bg').addEventListener('click', (e) => {
    if (e.target.id === 'qa-bg') close();
  });

  let parseTimer = null;
  const smsEl = root.querySelector('#qa-sms');
  smsEl.addEventListener('input', () => {
    clearTimeout(parseTimer);
    parseTimer = setTimeout(async () => {
      const text = smsEl.value.trim();
      if (!text) return;
      try {
        const { parsed } = await apiFetch('/v1/parcels/parse-sms', { method: 'POST', body: { text } });
        if (parsed.pickupCode) root.querySelector('#qa-code').value = parsed.pickupCode;
        if (parsed.waybillNo) root.querySelector('#qa-waybill').value = parsed.waybillNo;
        if (parsed.station) root.querySelector('#qa-station').value = parsed.station;
        if (parsed.carrier) root.querySelector('#qa-carrier').value = parsed.carrier;
      } catch {
        // Ignore transient parse error
      }
    }, 250);
  });

  root.querySelector('#qa-lookup').addEventListener('click', async () => {
    const waybillNo = root.querySelector('#qa-waybill').value.trim();
    if (!waybillNo) return showToast('请先输入快递单号');
    const preview = root.querySelector('#qa-trace-preview');
    preview.textContent = '正在免登录查询菜鸟/淘宝物流轨迹…';
    try {
      const { result } = await apiFetch('/v1/parcels/lookup', { method: 'POST', body: { waybillNo } });
      if (result.carrier) root.querySelector('#qa-carrier').value = result.carrier;
      if (result.productTitle && !root.querySelector('#qa-title').value) root.querySelector('#qa-title').value = result.productTitle;
      preview.textContent = result.events?.length
        ? `最新轨迹：${result.events[0].description}`
        : '暂未查到轨迹（可能刚下单未揽收）';
    } catch (err) {
      preview.textContent = `查询失败：${err.message}`;
    }
  });

  root.querySelector('#qa-submit').addEventListener('click', async () => {
    const btn = root.querySelector('#qa-submit');
    btn.disabled = true;
    try {
      const hasSmsText = Boolean(smsEl.value.trim());
      await apiFetch('/v1/parcels/manual', {
        method: 'POST',
        body: {
          platform: hasSmsText ? 'sms' : 'manual',
          pickupCode: root.querySelector('#qa-code').value.trim(),
          waybillNo: root.querySelector('#qa-waybill').value.trim(),
          station: root.querySelector('#qa-station').value.trim(),
          carrier: root.querySelector('#qa-carrier').value.trim(),
          productTitle: root.querySelector('#qa-title').value.trim(),
        },
      });
      close();
      onSaved();
      showToast('已添加到取件看板');
    } catch (err) {
      btn.disabled = false;
      showToast(err.message);
    }
  });
}
