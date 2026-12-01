import { apiFetch, escapeHtml, formatTimeAgo, showToast } from './api.js';

export function renderSettingsView(container, state, actions) {
  const { session } = state;

  if (!session.authenticated) {
    container.innerHTML = `
      <div class="empty-state">
        <div style="font-size:28px;margin-bottom:8px">⚙️</div>
        <div style="font-weight:700;margin-bottom:6px">设置中心需要管理员登录</div>
        <div class="muted" style="margin-bottom:14px">登录后可配置 Bark / Webhook 推送提醒、驿站别名、备份恢复与修改密码。</div>
        <button class="btn btn-primary" id="set-need-login">立即登录</button>
      </div>
    `;
    container.querySelector('#set-need-login').addEventListener('click', actions.requireAuthPrompt);
    return;
  }

  container.innerHTML = `
    <div class="hero-bar">
      <div>
        <h2 style="margin:0;font-size:18px">通知、驿站与系统设置</h2>
        <div class="muted">当前用户：${escapeHtml(session.username || 'admin')} · 版本 v${escapeHtml(session.version)} · 鉴权模式：${escapeHtml(session.authMode)}</div>
      </div>
      <button class="btn btn-ghost" id="btn-logout">退出登录</button>
    </div>

    <section class="card">
      <div class="section-title">
        <span>🔔 到件与掉线推送（Bark / Webhook）</span>
        <button class="btn btn-soft btn-sm" id="btn-add-notify">+ 添加推送渠道</button>
      </div>
      <div class="muted">支持 Bark、企业微信、飞书、钉钉、Server酱、PushPlus 与自定义 JSON。平台掉线、新取件码均自动去重推送。</div>
      <div id="notify-list" class="col"><span class="muted">加载中…</span></div>
    </section>

    <section class="card">
      <h3 class="section-title">📍 驿站别名归并</h3>
      <div id="alias-list" class="col"></div>
      <div class="row">
        <input class="input" id="alias-pat" placeholder="匹配关键词（如 东门1栋）" style="flex:1">
        <input class="input" id="alias-name" placeholder="统一显示名（如 东门菜鸟）" style="flex:1">
        <button class="btn btn-primary" id="btn-add-alias">添加规则</button>
      </div>
    </section>

    <section class="card">
      <div class="section-title">
        <span>📋 同步运行日志（自动脱敏）</span>
        <button class="btn btn-ghost btn-sm" id="btn-clear-logs">清空日志</button>
      </div>
      <div id="logs-list" class="col" style="max-height:280px;overflow-y:auto"></div>
    </section>

    <section class="card">
      <h3 class="section-title">🛡️ 数据备份与安全选项</h3>
      <div class="row" style="justify-content:space-between">
        <div>
          <div style="font-weight:600;font-size:14px">开启后台自动定时同步</div>
          <div class="muted">按包裹状态自适应间隔（15 / 30 / 60 分钟）并自动保活</div>
        </div>
        <input type="checkbox" id="opt-autosync" ${session.autoSyncEnabled ? 'checked' : ''} style="width:20px;height:20px">
      </div>
      <div class="row" style="justify-content:space-between">
        <div>
          <div style="font-weight:600;font-size:14px">只读模式下免登录查看取件身份码</div>
          <div class="muted">默认关闭，仅推荐在纯个人内网开启</div>
        </div>
        <input type="checkbox" id="opt-pub-id" ${session.publicIdentityCodes ? 'checked' : ''} style="width:20px;height:20px">
      </div>
      <div class="row">
        <button class="btn" id="btn-export-backup">导出 JSON 备份</button>
        <label class="btn" style="cursor:pointer">导入备份<input type="file" id="inp-import-backup" accept=".json" class="hidden"></label>
        <button class="btn btn-soft" id="btn-change-pwd" style="margin-left:auto">修改管理员密码</button>
      </div>
    </section>
  `;

  container.querySelector('#btn-logout').addEventListener('click', actions.logout);

  async function loadNotifications() {
    const { channels } = await apiFetch('/v1/notifications');
    const el = container.querySelector('#notify-list');
    if (!el) return;
    el.innerHTML = channels.length
      ? channels
          .map(
            (c) => `<div class="row" style="justify-content:space-between;background:var(--surface-2);padding:10px 12px;border-radius:10px">
              <div>
                <strong>${escapeHtml(c.name)}</strong>
                <span class="src-tag">${escapeHtml(c.type === 'bark' ? 'Bark' : c.preset || 'Webhook')}</span>
                <div class="muted">${escapeHtml(c.summary || '')}</div>
              </div>
              <button class="btn btn-ghost btn-sm" data-del-notify="${escapeHtml(c.id)}" style="color:var(--red)">删除</button>
            </div>`,
          )
          .join('')
      : '<div class="muted">尚未配置推送渠道。建议添加 Bark 或企业微信机器人，掉线第一时间弹窗通知。</div>';
    el.querySelectorAll('[data-del-notify]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await apiFetch(`/v1/notifications/${encodeURIComponent(btn.dataset.delNotify)}`, { method: 'DELETE' });
        showToast('已删除推送渠道');
        loadNotifications();
      });
    });
  }

  container.querySelector('#btn-add-notify').addEventListener('click', () => {
    const root = document.getElementById('modal-root');
    const close = () => {
      root.innerHTML = '';
    };
    root.innerHTML = `
      <div class="backdrop" id="nf-bg">
        <div class="modal" role="dialog" aria-label="添加推送渠道">
          <div class="modal-header"><h3>配置推送渠道</h3><button class="btn btn-ghost btn-sm" id="nf-close">关闭</button></div>
          <div class="col">
            <label class="muted">渠道类型</label>
            <select class="select" id="nf-type">
              <option value="bark">Bark（iOS 推荐）</option>
              <option value="webhook">Webhook（企业微信 / 飞书 / 钉钉 / Server酱 / PushPlus）</option>
            </select>
            <div id="nf-fields" class="col"></div>
          </div>
          <div class="row" style="justify-content:space-between">
            <button class="btn btn-soft" id="nf-test">发送测试推送</button>
            <button class="btn btn-primary" id="nf-save">保存渠道</button>
          </div>
        </div>
      </div>
    `;
    const renderFields = () => {
      const t = root.querySelector('#nf-type').value;
      const box = root.querySelector('#nf-fields');
      if (t === 'bark') {
        box.innerHTML = `
          <label class="muted">渠道备注名称</label>
          <input class="input" id="nf-name" value="我的 iPhone Bark">
          <label class="muted">Bark 推送地址（含 Key）</label>
          <input class="input mono" id="nf-bark-url" placeholder="https://api.day.app/你的Key">
          <label class="muted">推送分组</label>
          <input class="input" id="nf-bark-group" value="快递取件">
        `;
      } else {
        box.innerHTML = `
          <label class="muted">渠道备注名称</label>
          <input class="input" id="nf-name" value="微信通知">
          <label class="muted">平台模板</label>
          <select class="select" id="nf-preset">
            <option value="wecom">企业微信机器人</option>
            <option value="feishu">飞书机器人</option>
            <option value="dingtalk">钉钉机器人</option>
            <option value="serverchan">Server酱 Turbo</option>
            <option value="pushplus">PushPlus</option>
            <option value="generic">通用 JSON Webhook</option>
          </select>
          <label class="muted">Webhook URL</label>
          <input class="input mono" id="nf-wh-url" placeholder="https://...">
          <label class="muted">加签密钥（飞书/钉钉可选）</label>
          <input class="input mono" id="nf-wh-secret" placeholder="留空表示不加签">
        `;
      }
    };
    const buildPayload = () => {
      const type = root.querySelector('#nf-type').value;
      const name = root.querySelector('#nf-name').value.trim();
      const config =
        type === 'bark'
          ? { baseUrl: root.querySelector('#nf-bark-url').value.trim(), group: root.querySelector('#nf-bark-group').value.trim() }
          : {
              preset: root.querySelector('#nf-preset').value,
              url: root.querySelector('#nf-wh-url').value.trim(),
              secret: root.querySelector('#nf-wh-secret').value.trim(),
            };
      return { type, name, config, enabled: true };
    };
    root.querySelector('#nf-type').addEventListener('change', renderFields);
    root.querySelector('#nf-close').addEventListener('click', close);
    root.querySelector('#nf-bg').addEventListener('click', (e) => {
      if (e.target.id === 'nf-bg') close();
    });
    renderFields();

    root.querySelector('#nf-test').addEventListener('click', async () => {
      try {
        await apiFetch('/v1/notifications/test', { method: 'POST', body: buildPayload() });
        showToast('测试消息已发出！请查收');
      } catch (err) {
        showToast(`测试失败：${err.message}`);
      }
    });
    root.querySelector('#nf-save').addEventListener('click', async () => {
      try {
        await apiFetch('/v1/notifications', { method: 'POST', body: buildPayload() });
        close();
        showToast('推送渠道已保存');
        loadNotifications();
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  async function loadAliases() {
    const { aliases } = await apiFetch('/v1/stations/aliases');
    const el = container.querySelector('#alias-list');
    if (!el) return;
    el.innerHTML = aliases.length
      ? aliases
          .map(
            (a) => `<div class="row" style="justify-content:space-between;background:var(--surface-2);padding:8px 12px;border-radius:10px">
              <span>包含「<strong>${escapeHtml(a.pattern)}</strong>」 → <strong>${escapeHtml(a.displayName)}</strong></span>
              <button class="btn btn-ghost btn-sm" data-del-alias="${escapeHtml(a.id)}" style="color:var(--red)">删除</button>
            </div>`,
          )
          .join('')
      : '<div class="muted">暂无别名规则。如同一驿站因各平台简称不同分开显示，可在此归并。</div>';
    el.querySelectorAll('[data-del-alias]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await apiFetch(`/v1/stations/aliases/${encodeURIComponent(btn.dataset.delAlias)}`, { method: 'DELETE' });
        loadAliases();
        actions.reload();
      });
    });
  }

  container.querySelector('#btn-add-alias').addEventListener('click', async () => {
    const pattern = container.querySelector('#alias-pat').value.trim();
    const displayName = container.querySelector('#alias-name').value.trim();
    try {
      await apiFetch('/v1/stations/aliases', { method: 'POST', body: { pattern, displayName } });
      container.querySelector('#alias-pat').value = '';
      container.querySelector('#alias-name').value = '';
      loadAliases();
      actions.reload();
    } catch (err) {
      showToast(err.message);
    }
  });

  async function loadLogs() {
    const { logs } = await apiFetch('/v1/logs');
    const el = container.querySelector('#logs-list');
    if (!el) return;
    el.innerHTML = logs.length
      ? logs
          .slice(0, 60)
          .map(
            (l) => `<div style="font-size:12.5px;padding:6px 0;border-bottom:1px solid var(--border)">
              <span class="muted">${formatTimeAgo(l.at)}</span> ·
              <strong>${escapeHtml(l.label || l.platform)}</strong> ·
              <span style="color:${l.state === 'ok' ? 'var(--green)' : 'var(--red)'}">${escapeHtml(l.state)}</span>
              — ${escapeHtml(l.message)}
            </div>`,
          )
          .join('')
      : '<div class="muted">暂无同步运行日志</div>';
  }

  container.querySelector('#btn-clear-logs').addEventListener('click', async () => {
    try {
      await apiFetch('/v1/logs', { method: 'DELETE' });
      loadLogs();
    } catch (err) {
      showToast(err.message);
    }
  });

  container.querySelector('#opt-autosync').addEventListener('change', async (e) => {
    const prev = !e.target.checked;
    try {
      await apiFetch('/v1/settings', { method: 'PATCH', body: { autoSyncEnabled: e.target.checked } });
      session.autoSyncEnabled = e.target.checked;
      showToast('已保存自动同步开关');
    } catch (err) {
      e.target.checked = prev;
      showToast(err.message);
    }
  });
  container.querySelector('#opt-pub-id').addEventListener('change', async (e) => {
    const prev = !e.target.checked;
    try {
      await apiFetch('/v1/settings', { method: 'PATCH', body: { publicIdentityCodes: e.target.checked } });
      session.publicIdentityCodes = e.target.checked;
      showToast('已保存身份码权限设置');
    } catch (err) {
      e.target.checked = prev;
      showToast(err.message);
    }
  });

  container.querySelector('#btn-export-backup').addEventListener('click', async () => {
    try {
      const data = await apiFetch('/v1/backup/export');
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const href = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = href;
      a.download = `kdyzm-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(href), 1000);
      showToast('已导出备份文件');
    } catch (err) {
      showToast(err.message);
    }
  });

  container.querySelector('#inp-import-backup').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const payload = JSON.parse(await file.text());
      const res = await apiFetch('/v1/backup/import', { method: 'POST', body: payload });
      showToast(`恢复完成：包裹 ${res.importedParcels} 条，驿站规则 ${res.importedAliases} 条`);
      loadAliases();
      actions.reload();
    } catch (err) {
      showToast(`导入失败：${err.message}`);
    }
  });

  container.querySelector('#btn-change-pwd').addEventListener('click', async () => {
    const currentPassword = window.prompt('请输入当前管理员密码：');
    if (!currentPassword) return;
    const password = window.prompt('请输入新密码（12-128 位字符）：');
    if (!password) return;
    try {
      await apiFetch('/v1/settings/password', { method: 'POST', body: { currentPassword, password } });
      showToast('管理员密码已更新，旧登录凭证已失效');
    } catch (err) {
      showToast(err.message);
    }
  });

  loadNotifications();
  loadAliases();
  loadLogs();
}
