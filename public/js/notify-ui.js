import { api } from './api.js';
import { escapeHtml, showToast } from './ui.js';

// 主动通知设置 UI：只依赖 api.js / ui.js，不依赖 state.js（避免循环依赖）。

const TYPE_LABELS = {
  webhook: 'Webhook',
  bark: 'Bark',
  telegram: 'Telegram',
  serverchan: 'ServerChan',
};

const EVENT_LABELS = {
  app_down: '应用不可用',
  app_up: '应用恢复',
  deploy_failed: '部署失败',
  deploy_partial: '部署部分失败',
  cert_expiring: '证书临期',
  audit_issue: '巡检异常',
  ddns_error: 'DDNS 异常',
};

const KNOWN_EVENTS = Object.keys(EVENT_LABELS);

let channels = [];
let savedChannelIds = new Set(); // 已持久化到服务端配置的渠道 id（未保存渠道禁用测试）
let currentEnabled = false;
let currentCooldownSec = 300;
let currentAllowPrivate = false;
let configListenerBound = false;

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

function formatEvents(events) {
  if (!Array.isArray(events) || events.length === 0) return '全部事件';
  return events.map((event) => EVENT_LABELS[event] || String(event)).join('、');
}

function renderChannels() {
  const list = document.getElementById('notify-channels');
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
        return (
          `<div class="notify-channel" data-channel-id="${id}" data-channel-type="${rawType}">` +
          `<span class="notify-channel-type">${type}</span>` +
          `<span class="notify-channel-name">${name}</span>` +
          `<span class="notify-channel-events">${events}</span>` +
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

  const enabledEl = document.getElementById('notifications-enabled');
  if (enabledEl) enabledEl.checked = currentEnabled;
  const cooldownEl = document.getElementById('notifications-cooldown');
  if (cooldownEl) cooldownEl.value = String(currentCooldownSec);
  const allowEl = document.getElementById('notifications-allow-private');
  if (allowEl) allowEl.checked = currentAllowPrivate;
  renderChannels();
}

export function gatherNotifications() {
  const enabledEl = document.getElementById('notifications-enabled');
  const cooldownEl = document.getElementById('notifications-cooldown');
  const allowEl = document.getElementById('notifications-allow-private');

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
  const el = document.getElementById(id);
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

function clearChannelForm() {
  for (const id of ['notify-channel-name', 'notify-channel-url', 'notify-channel-token', 'notify-channel-chatid']) {
    const el = document.getElementById(id);
    if (el) el.value = '';
  }
  const typeEl = document.getElementById('notify-channel-type');
  if (typeEl) typeEl.value = 'webhook';
  queryEventBoxes().forEach((box) => {
    box.checked = false;
  });
}

function addChannelFromForm() {
  const typeEl = document.getElementById('notify-channel-type');
  const type = (typeEl && String(typeEl.value || '').trim()) || 'webhook';
  const name = readInputValue('notify-channel-name');
  const url = readInputValue('notify-channel-url');
  const token = readInputValue('notify-channel-token');
  const chatId = readInputValue('notify-channel-chatid');

  if (!Object.prototype.hasOwnProperty.call(TYPE_LABELS, type)) {
    showToast('请选择有效的通知渠道类型', 'err');
    return;
  }
  if (url && !/^https?:\/\//i.test(url)) {
    showToast('渠道地址需以 http:// 或 https:// 开头', 'err');
    return;
  }
  if (type === 'webhook') {
    if (!url) {
      showToast('Webhook 渠道需要填写地址', 'err');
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

  channels = [
    ...channels,
    {
      id: createChannelId(),
      type,
      name: name || TYPE_LABELS[type],
      url,
      token,
      chatId,
      events,
      enabled: true,
    },
  ];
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

export function initNotifyUI() {
  const addBtn = document.getElementById('notify-channel-add');
  if (addBtn) {
    addBtn.addEventListener('click', addChannelFromForm);
  }
  const list = document.getElementById('notify-channels');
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
      savedChannelIds = new Set(list.map((channel) => String(channel?.id ?? '')).filter(Boolean));
      renderChannels();
    });
  }
}
