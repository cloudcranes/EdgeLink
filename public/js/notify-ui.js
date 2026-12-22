import { api } from './api.js';
import { escapeHtml, showToast } from './ui.js';

// 主动通知设置 UI：只依赖 api.js / ui.js，不依赖 state.js（避免循环依赖）。

const MASK = '********';
// SMTP 密码字段名沿用后端通知渠道契约中的密码字段（与 MASK 掩码约定一致）
const SMTP_PASSWORD_FIELD = 'password';

const TYPE_LABELS = {
  webhook: 'Webhook',
  bark: 'Bark',
  telegram: 'Telegram',
  serverchan: 'ServerChan',
  smtp: 'SMTP 邮件',
  wecom: '企业微信',
  dingtalk: '钉钉',
  feishu: '飞书',
};

const LEGACY_TYPES = new Set(['webhook', 'bark', 'telegram', 'serverchan']);
const SIGN_TYPES = new Set(['dingtalk', 'feishu']);

const EVENT_LABELS = {
  app_down: '应用不可用',
  app_up: '应用恢复',
  deploy_failed: '部署失败',
  deploy_partial: '部署部分失败',
  cert_expiring: '证书临期',
  audit_issue: '巡检异常',
  ddns_error: 'DDNS 异常',
  test: '测试通知',
};

const KNOWN_EVENTS = ['app_down', 'app_up', 'deploy_failed', 'deploy_partial', 'cert_expiring', 'audit_issue', 'ddns_error'];

let channels = [];
let savedChannelIds = new Set(); // 已持久化到服务端配置的渠道 id（未保存渠道禁用测试）
let currentEnabled = false;
let currentCooldownSec = 300;
let currentAllowPrivate = false;
let configListenerBound = false;
let historyRequestSeq = 0;

const $ = (id) => (typeof document !== 'undefined' ? document.getElementById(id) : null);

// 通知主流程标记未保存（添加/删除渠道等非输入控件操作）
function markSettingsDirty() {
  if (typeof document === 'undefined' || typeof document.dispatchEvent !== 'function') return;
  if (typeof CustomEvent !== 'function') return;
  document.dispatchEvent(new CustomEvent('edgelink-dirty'));
}

function refreshIconsIfAny() {
  if (typeof window !== 'undefined' && window.lucide) {
    window.lucide.createIcons();
  }
}

function fmtTime(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('zh-CN', { hour12: false });
  } catch {
    return String(iso);
  }
}

function formatEvents(events) {
  if (!Array.isArray(events) || events.length === 0) return '全部事件';
  return events.map((event) => EVENT_LABELS[event] || String(event)).join('、');
}

function setHidden(id, hidden) {
  const el = $(id);
  if (el) el.hidden = hidden === true;
}

// 按渠道类型显示/隐藏动态表单字段
export function updateChannelFormVisibility(type) {
  const current = String(type || '').trim() || 'webhook';
  const legacy = LEGACY_TYPES.has(current);
  const smtp = current === 'smtp';
  const sign = SIGN_TYPES.has(current);
  const showUrl = legacy || current === 'wecom' || sign;
  setHidden('notify-url-field', !showUrl);
  setHidden('notify-legacy-fields', !legacy);
  setHidden('notify-smtp-fields', !smtp);
  setHidden('notify-secret-field', !sign);
}

function renderChannels() {
  const list = $('notify-channels');
  if (!list) return;
  if (channels.length === 0) {
    list.innerHTML =
      '<div class="empty-state"><i data-lucide="bell-off"></i><span>暂无通知渠道</span></div>';
  } else {
    list.innerHTML = channels
      .map((channel) => {
        const id = escapeHtml(channel.id || '');
        const type = escapeHtml(TYPE_LABELS[channel.type] || channel.type || '未知类型');
        const name = escapeHtml(channel.name || channel.id || '未命名渠道');
        const events = escapeHtml(formatEvents(channel.events));
        const enabled = channel.enabled === false ? '已停用' : '已启用';
        const rawType = escapeHtml(channel.type || '');
        const saved = savedChannelIds.has(String(channel.id ?? ''));
        const testBtn = saved
          ? `<button class="btn btn-ghost" type="button" data-notify-test="${id}">测试</button>`
          : `<button class="btn btn-ghost" type="button" data-notify-test="${id}" disabled title="请先保存配置后再测试">测试</button>`;
        const hasCredential = Boolean(
          channel.token || channel.secret || channel[SMTP_PASSWORD_FIELD],
        );
        const credential = hasCredential
          ? `<span class="notify-channel-cred" title="凭据已按掩码展示">${escapeHtml(MASK)}</span>`
          : '';
        return (
          `<div class="notify-channel" data-channel-id="${id}" data-channel-type="${rawType}">` +
          `<span class="notify-channel-type">${type}</span>` +
          `<span class="notify-channel-name">${name}</span>` +
          `<span class="notify-channel-events">${events}</span>` +
          credential +
          `<span class="notify-channel-status">${enabled}</span>` +
          testBtn +
          `<button class="btn btn-ghost" type="button" data-notify-remove="${id}">删除</button>` +
          '</div>'
        );
      })
      .join('');
  }
  refreshIconsIfAny();
}

export function renderNotifications(config) {
  const notifications =
    config && config.notifications && typeof config.notifications === 'object'
      ? config.notifications
      : {};
  currentEnabled = notifications.enabled === true;
  const rawCooldown = Number(notifications.cooldownSec);
  currentCooldownSec = Number.isFinite(rawCooldown) && rawCooldown >= 0 ? rawCooldown : 300;
  currentAllowPrivate = notifications.allowPrivateTargets === true;
  channels = Array.isArray(notifications.channels)
    ? notifications.channels
        .filter((channel) => channel && typeof channel === 'object')
        .map((channel) => ({
          ...channel,
          events: Array.isArray(channel.events) ? [...channel.events] : [],
        }))
    : [];
  savedChannelIds = new Set(channels.map((channel) => String(channel.id ?? '')).filter(Boolean));

  const enabledEl = $('notifications-enabled');
  if (enabledEl) enabledEl.checked = currentEnabled;
  const cooldownEl = $('notifications-cooldown');
  if (cooldownEl) cooldownEl.value = String(currentCooldownSec);
  const allowEl = $('notifications-allow-private');
  if (allowEl) allowEl.checked = currentAllowPrivate;
  renderChannels();
}

export function gatherNotifications() {
  const enabledEl = $('notifications-enabled');
  const cooldownEl = $('notifications-cooldown');
  const allowEl = $('notifications-allow-private');

  const enabled = enabledEl ? enabledEl.checked === true : currentEnabled;
  let cooldownSec = currentCooldownSec;
  if (cooldownEl) {
    const raw = typeof cooldownEl.value === 'string' ? cooldownEl.value.trim() : cooldownEl.value;
    if (raw !== '' && raw !== null && raw !== undefined) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0) cooldownSec = parsed;
      else cooldownSec = 300;
    } else {
      cooldownSec = 300;
    }
  }
  const allowPrivateTargets = allowEl ? allowEl.checked === true : currentAllowPrivate;

  return {
    enabled,
    cooldownSec,
    allowPrivateTargets,
    channels: channels.map((channel) => ({
      ...channel,
      events: Array.isArray(channel.events) ? [...channel.events] : [],
    })),
  };
}

function readInputValue(id) {
  const el = $(id);
  return el ? String(el.value || '').trim() : '';
}

function queryEventBoxes() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return [];
  return Array.from(document.querySelectorAll('.notify-event') || []);
}

function createChannelId() {
  const bytes = new Uint8Array(4);
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return `ch-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function smtpDefaultPort(secure) {
  return secure === true ? 465 : 587;
}

// 端口留空时的缺省值随 TLS 开关同步（与后端 normalizeSmtpPortValue 一致：secure ? 465 : 587）
function updateSmtpPortPlaceholder() {
  const secureEl = $('notify-channel-secure');
  const secure = secureEl ? secureEl.checked === true : false;
  const port = smtpDefaultPort(secure);
  const portEl = $('notify-channel-port');
  if (portEl) portEl.placeholder = String(port);
  const hintEl = $('notify-smtp-port-hint');
  if (hintEl) {
    hintEl.textContent = secure
      ? '端口留空时默认使用 465（TLS/SSL 加密连接）。'
      : '端口留空时默认使用 587（STARTTLS 加密升级）。';
  }
}

function clearChannelForm() {
  for (const id of [
    'notify-channel-name',
    'notify-channel-url',
    'notify-channel-token',
    'notify-channel-chatid',
    'notify-channel-host',
    'notify-channel-port',
    'notify-channel-user',
    'notify-channel-pass',
    'notify-channel-from',
    'notify-channel-to',
    'notify-channel-secret',
  ]) {
    const el = $(id);
    if (el) el.value = '';
  }
  const secureEl = $('notify-channel-secure');
  // 与 index.html 默认勾选 TLS 保持一致
  if (secureEl) secureEl.checked = true;
  updateSmtpPortPlaceholder();
  const typeEl = $('notify-channel-type');
  if (typeEl) typeEl.value = 'webhook';
  updateChannelFormVisibility(typeEl ? typeEl.value : 'webhook');
  queryEventBoxes().forEach((box) => {
    box.checked = false;
  });
}

function addChannelFromForm() {
  const typeEl = $('notify-channel-type');
  const type = (typeEl && String(typeEl.value || '').trim()) || 'webhook';
  const name = readInputValue('notify-channel-name');
  const url = readInputValue('notify-channel-url');
  const token = readInputValue('notify-channel-token');
  const chatId = readInputValue('notify-channel-chatid');
  const host = readInputValue('notify-channel-host');
  const portRaw = readInputValue('notify-channel-port');
  const user = readInputValue('notify-channel-user');
  const pass = readInputValue('notify-channel-pass');
  const from = readInputValue('notify-channel-from');
  const to = readInputValue('notify-channel-to');
  const secret = readInputValue('notify-channel-secret');
  const secureEl = $('notify-channel-secure');
  const secure = secureEl ? secureEl.checked === true : false;

  if (!Object.prototype.hasOwnProperty.call(TYPE_LABELS, type)) {
    showToast('请选择有效的通知渠道类型', 'err');
    return;
  }
  if (url && !/^https?:\/\//i.test(url)) {
    showToast('渠道地址需以 http:// 或 https:// 开头', 'err');
    return;
  }
  if (type === 'webhook' || type === 'wecom' || type === 'dingtalk' || type === 'feishu') {
    if (!url) {
      showToast(`${TYPE_LABELS[type]} 渠道需要填写地址`, 'err');
      return;
    }
  } else if (type === 'smtp') {
    if (!host) {
      showToast('SMTP 渠道需要填写主机', 'err');
      return;
    }
    if (!from) {
      showToast('SMTP 渠道需要填写发件人', 'err');
      return;
    }
    if (!to) {
      showToast('SMTP 渠道需要填写收件人', 'err');
      return;
    }
  } else if (!token) {
    showToast('该渠道需要填写 Token', 'err');
    return;
  } else if (type === 'telegram' && !chatId) {
    showToast('Telegram 渠道需要填写 Chat ID', 'err');
    return;
  }

  const events = queryEventBoxes()
    .filter((box) => box && box.checked === true)
    .map((box) => String(box.value))
    .filter((value) => KNOWN_EVENTS.includes(value));

  const base = {
    id: createChannelId(),
    type,
    name: name || TYPE_LABELS[type],
    events,
    enabled: true,
  };
  let channel;
  if (type === 'smtp') {
    const parsedPort = Number(portRaw);
    const port = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : smtpDefaultPort(secure);
    channel = {
      ...base,
      host,
      port,
      secure,
      user,
      [SMTP_PASSWORD_FIELD]: pass,
      from,
      to,
    };
  } else if (type === 'wecom') {
    channel = { ...base, url };
  } else if (type === 'dingtalk' || type === 'feishu') {
    channel = { ...base, url, secret };
  } else {
    channel = { ...base, url, token, chatId };
  }

  channels = [...channels, channel];
  renderChannels();
  clearChannelForm();
  markSettingsDirty();
}

function channelIdFromButton(button, datasetKey, attrName) {
  if (!button) return '';
  if (button.dataset && button.dataset[datasetKey] != null) {
    return String(button.dataset[datasetKey]);
  }
  if (typeof button.getAttribute === 'function') {
    return String(button.getAttribute(attrName) || '');
  }
  return '';
}

function actionButtonFrom(target, attrName, datasetKey) {
  if (!target) return null;
  if (typeof target.closest === 'function') {
    const found = target.closest(`button[${attrName}]`);
    if (found) return found;
  }
  if (target.dataset && target.dataset[datasetKey] != null) return target;
  return null;
}

async function testChannel(id) {
  if (!savedChannelIds.has(String(id ?? ''))) {
    showToast('请先保存配置后再测试', 'warn');
    return;
  }
  let data;
  try {
    data = await api.testNotification(id);
  } catch {
    // 失败提示不回显服务端错误细节，避免泄露 URL/token 等敏感信息
    showToast('测试通知发送失败', 'err');
    return;
  }
  const failed = Array.isArray(data?.results) ? data.results.find((item) => !item.ok) : null;
  if (data && data.ok === true && !failed) {
    showToast('测试通知发送成功', 'ok');
  } else {
    showToast('测试通知发送失败', 'err');
  }
}

function removeChannel(id) {
  const targetId = String(id ?? '');
  const next = channels.filter((channel) => String(channel.id ?? '') !== targetId);
  if (next.length !== channels.length) {
    channels = next;
    renderChannels();
    markSettingsDirty();
  }
}

/* F7 投递历史：GET /api/notify/history?limit= */

// 纯函数：渲染投递历史（所有动态文本一律 escapeHtml）
export function renderNotifyHistory(history) {
  const items = Array.isArray(history) ? history : [];
  if (items.length === 0) {
    return '<div class="empty-state"><i data-lucide="inbox"></i><span>暂无投递记录</span></div>';
  }
  const rows = items
    .map((item) => {
      const record = item && typeof item === 'object' ? item : {};
      const ok = record.ok === true;
      const eventLabel = EVENT_LABELS[record.event] || String(record.event || '');
      const typeLabel = TYPE_LABELS[record.channelType] || String(record.channelType || '');
      const channelId = String(record.channelId || '');
      const channelText = [channelId, typeLabel].filter(Boolean).join(' · ');
      const errorText = record.error ? String(record.error) : '';
      return (
        `<div class="notify-history-row ${ok ? 'ok' : 'err'}">` +
        `<span class="notify-history-time">${escapeHtml(fmtTime(record.time))}</span>` +
        `<span class="notify-history-event">${escapeHtml(eventLabel)}</span>` +
        `<span class="notify-history-channel">${escapeHtml(channelText)}</span>` +
        `<span class="notify-history-result">${ok ? '成功' : '失败'}</span>` +
        (errorText ? `<span class="notify-history-error">${escapeHtml(errorText)}</span>` : '') +
        `</div>`
      );
    })
    .join('');
  return `<div class="notify-history-list">${rows}</div>`;
}

export async function refreshNotifyHistory(limit = 20) {
  const box = $('notify-history');
  const seq = (historyRequestSeq += 1);
  if (box) {
    box.innerHTML =
      '<div class="empty-state"><i data-lucide="loader-circle"></i><span>正在加载投递历史…</span></div>';
    refreshIconsIfAny();
  }
  try {
    const data = await api.fetchNotifyHistory(limit);
    if (seq !== historyRequestSeq) return data;
    const history = Array.isArray(data && data.history) ? data.history : [];
    if (box) {
      box.innerHTML = renderNotifyHistory(history);
      refreshIconsIfAny();
    }
    return data;
  } catch (error) {
    if (seq !== historyRequestSeq) return null;
    const message = error && error.message ? error.message : String(error);
    if (box) {
      box.innerHTML = `<div class="notify-history-error-state"><i data-lucide="alert-triangle"></i><span>投递历史加载失败：${escapeHtml(message)}</span></div>`;
      refreshIconsIfAny();
    }
    return null;
  }
}

export function initNotifyUI() {
  const addBtn = $('notify-channel-add');
  if (addBtn) {
    addBtn.addEventListener('click', addChannelFromForm);
  }
  const list = $('notify-channels');
  if (list) {
    list.addEventListener('click', async (event) => {
      const target = event && event.target;
      if (!target) return;
      const testBtn = actionButtonFrom(target, 'data-notify-test', 'notifyTest');
      if (testBtn) {
        const id = channelIdFromButton(testBtn, 'notifyTest', 'data-notify-test');
        await testChannel(id);
        return;
      }
      const removeBtn = actionButtonFrom(target, 'data-notify-remove', 'notifyRemove');
      if (removeBtn) {
        const id = channelIdFromButton(removeBtn, 'notifyRemove', 'data-notify-remove');
        removeChannel(id);
      }
    });
  }
  const typeEl = $('notify-channel-type');
  if (typeEl && !typeEl.__edgelinkNotifyTypeBound) {
    typeEl.__edgelinkNotifyTypeBound = true;
    typeEl.addEventListener('change', () => {
      updateChannelFormVisibility(typeEl.value);
    });
    updateChannelFormVisibility(typeEl.value || 'webhook');
  }
  const secureEl = $('notify-channel-secure');
  if (secureEl && !secureEl.__edgelinkNotifySecureBound) {
    secureEl.__edgelinkNotifySecureBound = true;
    secureEl.addEventListener('change', updateSmtpPortPlaceholder);
  }
  updateSmtpPortPlaceholder();
  const historyBtn = $('notify-history-refresh');
  if (historyBtn && !historyBtn.__edgelinkNotifyHistoryBound) {
    historyBtn.__edgelinkNotifyHistoryBound = true;
    historyBtn.addEventListener('click', () => refreshNotifyHistory());
  }
  // 保存配置后（config-changed 携带最新 config）更新已保存渠道集合，恢复新渠道测试按钮
  if (
    !configListenerBound &&
    typeof document !== 'undefined' &&
    typeof document.addEventListener === 'function'
  ) {
    configListenerBound = true;
    document.addEventListener('config-changed', (event) => {
      const config = event && event.detail && event.detail.config;
      if (!config) return;
      const list = Array.isArray(config.notifications?.channels) ? config.notifications.channels : [];
      if (list.length > 0 && channels.length > 0) {
        const byId = new Map(list.map((channel) => [String(channel?.id ?? ''), channel]));
        channels = channels.map((channel) => {
          const updated = byId.get(String(channel.id ?? ''));
          if (!updated || typeof updated !== 'object') return channel;
          return {
            ...updated,
            events: Array.isArray(updated.events) ? [...updated.events] : [],
          };
        });
      }
      savedChannelIds = new Set(list.map((channel) => String(channel?.id ?? '')).filter(Boolean));
      renderChannels();
    });
  }
}
