// 告警中心 UI：顶栏铃铛计数 + 弹窗列表 + 确认告警。
// 只依赖 api.js / ui.js，不依赖 state.js（避免循环依赖）。
import { api } from './api.js';
import { escapeHtml, refreshIcons, showToast } from './ui.js';

const $ = (id) => (typeof document !== 'undefined' ? document.getElementById(id) : null);

const LEVEL_LABELS = {
  critical: '严重',
  warn: '警告',
};

const STATUS_LABELS = {
  active: '活跃',
  resolved: '已恢复',
};

function bindOnce(el, type, handler) {
  if (!el || el.__edgelinkAlertsBound) return;
  el.__edgelinkAlertsBound = true;
  el.addEventListener(type, handler);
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

function levelClass(level) {
  return level === 'critical' ? 'danger' : 'warn';
}

function renderBell(active) {
  const count = Number.isFinite(Number(active)) ? Number(active) : 0;
  const el = $('alert-bell-count');
  if (!el) return;
  if (count > 0) {
    el.textContent = String(count);
    el.hidden = false;
  } else {
    el.textContent = '0';
    el.hidden = true;
  }
}

function renderAlertsList(alerts) {
  const listEl = $('alerts-list');
  if (!listEl) return;
  const items = Array.isArray(alerts) ? alerts : [];
  if (items.length === 0) {
    listEl.innerHTML = '<div class="empty-state"><i data-lucide="bell-off"></i><span>暂无告警</span></div>';
    refreshIcons();
    return;
  }
  listEl.innerHTML = items
    .map((alert) => {
      const level = String(alert.level || 'warn');
      const status = String(alert.status || 'active');
      const levelLabel = LEVEL_LABELS[level] || level;
      const statusLabel = STATUS_LABELS[status] || status;
      const canAck = status === 'active' && !alert.ackedAt && alert.id != null;
      const ackBtn = canAck
        ? `<button type="button" class="btn btn-ghost alert-ack-btn" data-ack-alert="${escapeHtml(alert.id)}">确认</button>`
        : '';
      const acked = alert.ackedAt
        ? `<span class="alert-acked">已确认 ${escapeHtml(fmtTime(alert.ackedAt))}</span>`
        : '';
      return (
        `<div class="alert-item ${escapeHtml(status)} ${escapeHtml(level)}">` +
        `<div class="alert-item-head">` +
        `<span class="badge ${levelClass(level)}">${escapeHtml(levelLabel)}</span>` +
        `<span class="alert-status">${escapeHtml(statusLabel)}</span>` +
        `<strong class="alert-title">${escapeHtml(alert.title || alert.message || '告警')}</strong>` +
        `</div>` +
        `<div class="alert-message">${escapeHtml(alert.message || '')}</div>` +
        `<div class="alert-meta">` +
        `<span class="alert-target">${escapeHtml(alert.target || '')}</span>` +
        `<span class="alert-time">${escapeHtml(fmtTime(alert.lastSeen || alert.firstSeen))}</span>` +
        acked +
        ackBtn +
        `</div>` +
        `</div>`
      );
    })
    .join('');
  refreshIcons();
}

export async function refreshAlerts(status) {
  try {
    const data = await api.fetchAlerts(status);
    const alerts = Array.isArray(data?.alerts) ? data.alerts : [];
    renderAlertsList(alerts);
    const active =
      data && data.active != null
        ? data.active
        : alerts.filter((item) => item && item.status === 'active').length;
    renderBell(active);
    return data;
  } catch (error) {
    const listEl = $('alerts-list');
    if (listEl) {
      listEl.innerHTML = `<div class="empty-state"><i data-lucide="alert-triangle"></i><span>告警加载失败：${escapeHtml(error && error.message ? error.message : String(error))}</span></div>`;
      refreshIcons();
    }
    return null;
  }
}

function openAlertsModal() {
  const modal = $('alerts-modal');
  if (modal) {
    modal.hidden = false;
    if (modal.classList) modal.classList.remove('hidden');
  }
  refreshAlerts();
}

function closeAlertsModal() {
  const modal = $('alerts-modal');
  if (modal) {
    modal.hidden = true;
    if (modal.classList) modal.classList.add('hidden');
  }
}

function ackButtonFrom(target) {
  if (!target) return null;
  if (typeof target.closest === 'function') {
    const found = target.closest('button[data-ack-alert]');
    if (found) return found;
  }
  if (target.dataset && target.dataset.ackAlert != null) return target;
  return null;
}

async function handleAck(button) {
  if (!button) return;
  const id =
    button.dataset && button.dataset.ackAlert != null
      ? String(button.dataset.ackAlert)
      : typeof button.getAttribute === 'function'
        ? String(button.getAttribute('data-ack-alert') || '')
        : '';
  if (!id) return;
  try {
    await api.ackAlert(id);
    await refreshAlerts();
  } catch (error) {
    showToast(`确认告警失败：${error && error.message ? error.message : String(error)}`, 'err');
  }
}

export function initAlertsUI() {
  bindOnce($('alert-bell'), 'click', openAlertsModal);
  bindOnce($('alerts-close'), 'click', closeAlertsModal);
  bindOnce($('alerts-modal'), 'click', (event) => {
    const target = event && event.target;
    if (
      target === $('alerts-modal') ||
      (target && typeof target.closest === 'function' && target.closest('[data-close-alerts]'))
    ) {
      closeAlertsModal();
    }
  });
  bindOnce($('alerts-refresh'), 'click', () => refreshAlerts());
  bindOnce($('alerts-list'), 'click', async (event) => {
    const button = ackButtonFrom(event && event.target);
    if (button) await handleAck(button);
  });
}
