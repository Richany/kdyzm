import { createHmac } from 'node:crypto';
import { fail } from '../store/crypto.mjs';

export function validateNotificationUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    fail(400, 'INVALID_URL', '推送地址格式无效');
  }
  if (!['https:', 'http:'].includes(u.protocol)) {
    fail(400, 'INVALID_URL', '推送地址仅支持 HTTP 或 HTTPS');
  }
  const host = u.hostname.toLowerCase();
  if (host === '169.254.169.254' || host === 'metadata.google.internal' || host.endsWith('.internal')) {
    fail(400, 'INVALID_URL', '不允许指向云元数据内网地址');
  }
  return u;
}

export function formatBarkRequest(config, { title, body, group = '', jumpUrl = '' }) {
  const base = validateNotificationUrl(config.baseUrl);
  const endpoint = `${base.origin}${base.pathname.replace(/\/$/, '')}`;
  const payload = {
    title,
    body,
    group: config.group || group || '快递助手',
    sound: config.sound || 'bell',
    ...(config.icon ? { icon: config.icon } : {}),
    ...(jumpUrl ? { url: jumpUrl } : {}),
  };
  return {
    url: endpoint,
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload),
    },
  };
}

export function formatWebhookRequest(config, { title, body, eventType, data = {}, now = Date.now }) {
  const u = validateNotificationUrl(config.url);
  const preset = config.preset || 'generic';
  const markdown = `**${title}**\n${body}`;

  let targetUrl = u.toString();
  let payload;

  if (preset === 'wecom') {
    payload = { msgtype: 'markdown', markdown: { content: markdown } };
  } else if (preset === 'feishu') {
    const reqBody = {
      msg_type: 'interactive',
      card: {
        header: {
          title: { tag: 'plain_text', content: title },
          template: eventType === 'account_expired' ? 'red' : 'blue',
        },
        elements: [{ tag: 'markdown', content: body }],
      },
    };
    if (config.secret) {
      const ts = String(Math.floor(now() / 1000));
      const sign = createHmac('sha256', `${ts}\n${config.secret}`).digest('base64');
      reqBody.timestamp = ts;
      reqBody.sign = sign;
    }
    payload = reqBody;
  } else if (preset === 'dingtalk') {
    if (config.secret) {
      const ts = String(now());
      const sig = createHmac('sha256', config.secret).update(`${ts}\n${config.secret}`).digest('base64');
      u.searchParams.set('timestamp', ts);
      u.searchParams.set('sign', sig);
      targetUrl = u.toString();
    }
    payload = { msgtype: 'markdown', markdown: { title, text: `### ${title}\n\n${body}` } };
  } else if (preset === 'serverchan') {
    payload = { title, desp: body };
  } else if (preset === 'pushplus') {
    payload = { title, content: body, template: 'txt' };
  } else {
    payload = { event: eventType, title, body, data, timestamp: now() };
  }

  return {
    url: targetUrl,
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload),
    },
  };
}

/**
 * Notification dispatcher for Bark and multi-template Webhooks with persistent dedup.
 */
export function createNotifier({ store, config, fetchImpl = fetch, now = Date.now }) {
  async function dispatchToChannel(channel, msg) {
    const req =
      channel.type === 'bark'
        ? formatBarkRequest(channel.config, { ...msg, jumpUrl: config?.baseUrl || config?.lanBaseUrl || '' })
        : formatWebhookRequest(channel.config, { ...msg, now });

    const resp = await fetchImpl(req.url, {
      ...req.init,
      signal: AbortSignal.timeout(12_000),
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
  }

  async function notifyEvent({ eventType, eventKey, title, body, data = {}, group = '' }) {
    const channels = store.notificationChannels({ includeSecrets: true }).filter((c) => c.enabled && c.events?.includes(eventType));
    if (!channels.length) return { sent: 0 };
    if (eventKey && store.hasNotificationSent(eventKey)) return { sent: 0, skipped: 'dedup' };

    let sent = 0;
    for (const ch of channels) {
      try {
        await dispatchToChannel(ch, { title, body, eventType, data, group });
        sent++;
      } catch (err) {
        console.warn(`[notify] channel=${ch.name} failed:`, err?.message);
      }
    }

    if (sent > 0 && eventKey) {
      store.recordNotificationSent(eventKey, channels[0].id);
    }
    return { sent };
  }

  async function notifyParcelArrival(parcel) {
    const code = parcel.pickupCode ? `取件码：${parcel.pickupCode}` : '已到站待取';
    const station = parcel.stationDisplay || parcel.station || '驿站/快递柜';
    const title = parcel.productTitle ? parcel.productTitle.slice(0, 28) : `${parcel.carrierName || '快递'}到了`;
    const body = `${parcel.carrierName || '快递'} · ${code} · ${station}`;
    const eventKey = `arrived:${parcel.id}:${parcel.pickupCode || 'nocode'}`;
    return notifyEvent({
      eventType: parcel.pickupCode ? 'pickup_code_new' : 'parcel_arrived',
      eventKey,
      title,
      body,
      data: { parcelId: parcel.id, waybillNo: parcel.waybillNo, pickupCode: parcel.pickupCode, station },
    });
  }

  async function notifyAccountExpired(account, reason = '') {
    const eventKey = `expired:${account.id}:${account.credentialVersion || 1}`;
    return notifyEvent({
      eventType: 'account_expired',
      eventKey,
      title: `⚠️ 快递账号已掉线：${account.label}`,
      body: `${account.platform} 账号登录已失效（${reason || '请尽快重新扫码或短信登录'}），同步已暂停，请前往后台更新。`,
      data: { accountId: account.id, platform: account.platform },
    });
  }

  async function sendTest(channelInput) {
    const tempChannel = {
      type: channelInput.type,
      name: channelInput.name || '测试推送',
      config: channelInput.config || {},
    };
    await dispatchToChannel(tempChannel, {
      title: 'kdyzm 推送测试成功',
      body: `这是一条测试消息（${new Date(now()).toLocaleString('zh-CN', { hour12: false })}）`,
      eventType: 'test',
      data: { test: true },
    });
    return { ok: true };
  }

  return {
    notifyEvent,
    notifyParcelArrival,
    notifyAccountExpired,
    sendTest,
  };
}
