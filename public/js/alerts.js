// 告警中心 UI：顶栏铃铛计数 + 弹窗列表 + 确认告警 + 状态筛选/全部确认 + 告警直达应用/诊断/证书。
// 只依赖 api.js / ui.js；应用映射通过动态 import state.js 与 config-changed 事件获取，避免循环依赖。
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

const STATUS_FILTERS = ['active', 'resolved', 'all'];
const VALID_STATUS_FILTERS = new Set(STATUS_FILTERS);

let currentFilter = 'all';
let cachedApps = [];
let ackAllAvailable = false;
let ackAllBusy = false;
let configListenerBound = false;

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

async function syncAppCache() {
  try {
    const mod = await import('./state.js');
    const apps = mod && mod.state && mod.state.config && mod.state.config.apps;
    if (Array.isArray(apps)) cachedApps = apps;
  } catch {
    // state.js 不可用时沿用 config-changed 事件缓存
  }
}

function targetCandidates(target) {
  const raw = String(target == null ? '' : target).trim();
  if (!raw) return [];
  const candidates = [raw];
  for (const prefix of ['app_failure:', 'app:', 'app-']) {
    if (raw.startsWith(prefix) && raw.length > prefix.length) {
      candidates.push(raw.slice(prefix.length));
    }
  }
  return candidates;
}

function findAppForAlert(alert) {
  const apps = Array.isArray(cachedApps) ? cachedApps : [];
  if (apps.length === 0) return null;
  const target = String(alert && alert.target != null ? alert.target : '').trim();
  if (!target) return null;
  for (const candidate of targetCandidates(target)) {
    const byId = apps.find((app) => app && String(app.id) === candidate);
    if (byId) return byId;
  }
  return (
    apps.find(
      (app) =>
        app &&
        ((app.prefix && String(app.prefix) === target) ||
          (app.name && String(app.name) === target) ||
          (app.customDomain && String(app.customDomain) === target) ||
          (app.target && String(app.target) === target)),
    ) || null
  );
}

function resolveAppId(alert) {
  const app = findAppForAlert(alert);
  if (app && app.id != null) return String(app.id);
  const target = String(alert && alert.target != null ? alert.target : '').trim();
  const candidates = targetCandidates(target);
  return candidates.length > 1 ? candidates[1] : target;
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

function renderAlertItem(alert) {
  const level = String(alert.level || 'warn');
  const status = String(alert.status || 'active');
  const kind = String(alert.kind || '');
  const levelLabel = LEVEL_LABELS[level] || level;
  const statusLabel = STATUS_LABELS[status] || status;
  const canAck = status === 'active' && !alert.ackedAt && alert.id != null;
  const ackBtn = canAck
    ? `<button type="button" class="btn btn-ghost alert-ack-btn" data-ack-alert="${escapeHtml(alert.id)}">确认</button>`
    : '';
  const acked = alert.ackedAt
    ? `<span class="alert-acked" data-time="${escapeHtml(alert.ackedAt)}" title="${escapeHtml(alert.ackedAt)}">已确认 ${escapeHtml(fmtTime(alert.ackedAt))}</span>`
    : '';
  const firstSeen = alert.firstSeen
    ? `<span class="alert-time alert-first-seen" data-time="${escapeHtml(alert.firstSeen)}" title="${escapeHtml(alert.firstSeen)}">首次 ${escapeHtml(fmtTime(alert.firstSeen))}</span>`
    : '';
  const lastSeen = alert.lastSeen
    ? `<span class="alert-time alert-last-seen" data-time="${escapeHtml(alert.lastSeen)}" title="${escapeHtml(alert.lastSeen)}">最近 ${escapeHtml(fmtTime(alert.lastSeen))}</span>`
    : '';
  const silenced = alert.silenced
    ? `<span class="badge muted alert-silenced" title="${escapeHtml(
        typeof alert.silenced === 'string' ? alert.silenced : '维护窗口静默',
      )}">静默</span>`
    : '';

  const app = kind === 'app_failure' ? findAppForAlert(alert) : null;
  const appId = kind === 'app_failure' ? resolveAppId(alert) : '';
  const target = String(alert.target || '');
  const appLabel = app && (app.name || app.prefix) ? String(app.name || app.prefix) : '';
  const targetText = appLabel && target ? `${appLabel}（${target}）` : target || appLabel;

  const actions = [];
  if (kind === 'app_failure' && appId) {
    actions.push(
      `<button type="button" class="btn btn-ghost alert-action-btn alert-open-app-btn" data-open-app="${escapeHtml(appId)}">查看应用</button>`,
    );
    actions.push(
      `<button type="button" class="btn btn-ghost alert-action-btn alert-diagnose-btn" data-diagnose-alert-app="${escapeHtml(appId)}">诊断</button>`,
    );
  }
  if (kind === 'cert_expiry') {
    actions.push(
      '<button type="button" class="btn btn-ghost alert-action-btn alert-open-certs-btn" data-open-certs="1">查看证书</button>',
    );
  }

  return (
    `<div class="alert-item ${escapeHtml(status)} ${escapeHtml(level)}">` +
    `<div class="alert-item-head">` +
    `<span class="badge ${levelClass(level)}">${escapeHtml(levelLabel)}</span>` +
    `<span class="alert-status">${escapeHtml(statusLabel)}</span>` +
    `${silenced}` +
    `<strong class="alert-title">${escapeHtml(alert.title || alert.message || '告警')}</strong>` +
    `</div>` +
    `<div class="alert-message">${escapeHtml(alert.message || '')}</div>` +
    `<div class="alert-meta">` +
    `<span class="alert-target">${escapeHtml(targetText)}</span>` +
    firstSeen +
    lastSeen +
    acked +
    actions.join('') +
    ackBtn +
    `</div>` +
    `</div>`
  );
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
  listEl.innerHTML = items.map(renderAlertItem).join('');
  refreshIcons();
}

function syncFilterButtons() {
  for (const status of STATUS_FILTERS) {
    const btn = $(`alerts-filter-${status}`);
    if (!btn) continue;
    const active = status === currentFilter;
    if (btn.classList) btn.classList.toggle('active', active);
    if (typeof btn.setAttribute === 'function') {
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }
}

function updateAckAllButton(busy = ackAllBusy) {
  const btn = $('alerts-ack-all');
  if (!btn) return;
  btn.disabled = busy || !ackAllAvailable;
  btn.title = ackAllAvailable ? '确认全部活跃告警' : '没有需要确认的活跃告警';
}

export async function refreshAlerts(status) {
  const filter = String(status == null ? '' : status).toLowerCase();
  if (VALID_STATUS_FILTERS.has(filter)) currentFilter = filter;
  syncFilterButtons();
  try {
    await syncAppCache();
    const data = await api.fetchAlerts(currentFilter);
    const alerts = Array.isArray(data?.alerts) ? data.alerts : [];
    renderAlertsList(alerts);
    const unackedActive = alerts.filter(
      (item) => item && item.status === 'active' && !item.ackedAt,
    ).length;
    const parsedActive = Number(data?.active);
    const activeCount =
      data && data.active != null && Number.isFinite(parsedActive) ? parsedActive : unackedActive;
    ackAllAvailable =
      currentFilter === 'resolved' ? activeCount > 0 : unackedActive > 0;
    renderBell(activeCount);
    updateAckAllButton();
    return data;
  } catch (error) {
    ackAllAvailable = false;
    updateAckAllButton();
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

function actionButtonFrom(target, attrName, datasetKey) {
  if (!target) return null;
  if (typeof target.closest === 'function') {
    const found = target.closest(`button[${attrName}]`);
    if (found) return found;
  }
  if (target.dataset && target.dataset[datasetKey] != null) return target;
  return null;
}

function buttonValue(button, datasetKey, attrName) {
  if (!button) return '';
  if (button.dataset && button.dataset[datasetKey] != null) {
    return String(button.dataset[datasetKey]);
  }
  if (typeof button.getAttribute === 'function') {
    return String(button.getAttribute(attrName) || '');
  }
  return '';
}

function dispatchWindowEvent(type, detail) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return null;
  try {
    const event =
      typeof CustomEvent === 'function'
        ? new CustomEvent(type, { detail, cancelable: true })
        : Object.assign({ type, detail, cancelable: true }, { preventDefault() {} });
    window.dispatchEvent(event);
    return event;
  } catch {
    return null;
  }
}

function setHash(hash) {
  if (typeof location !== 'undefined' && location && location.hash !== hash) {
    location.hash = hash;
  }
}

function handleOpenApp(appId) {
  if (!appId) return;
  closeAlertsModal();
  setHash('#/apps');
  dispatchWindowEvent('edgelink:open-app', { appId: String(appId) });
}

function handleDiagnoseApp(appId) {
  if (!appId) return;
  closeAlertsModal();
  setHash('#/apps');
  dispatchWindowEvent('edgelink:diagnose-app', { appId: String(appId) });
}

function handleOpenCerts() {
  closeAlertsModal();
  const detail = { handled: false };
  const event = dispatchWindowEvent('edgelink:open-certs', detail);
  if ((event && event.defaultPrevented === true) || detail.handled === true) return;
  // 证书面板尚未接线时兜底：切到概览并滚动到证书指标区
  setHash('#/overview');
  const certEl = $('health-metric-cert');
  let scrollTarget = certEl;
  if (certEl && typeof certEl.closest === 'function') {
    const metric = certEl.closest('.health-metric');
    if (metric) scrollTarget = metric;
  }
  if (scrollTarget && typeof scrollTarget.scrollIntoView === 'function') {
    try {
      scrollTarget.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch {
      // 忽略滚动失败
    }
  }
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

async function handleAckAll() {
  if (ackAllBusy) return null;
  if (!ackAllAvailable) {
    showToast('没有需要确认的活跃告警', 'warn');
    return null;
  }
  ackAllBusy = true;
  updateAckAllButton(true);
  try {
    const data = await api.ackAllAlerts();
    const acked = Number(data && data.acked);
    showToast(`已确认 ${Number.isFinite(acked) ? acked : 0} 条活跃告警`, 'ok');
    await refreshAlerts();
    return data;
  } catch (error) {
    showToast(`全部确认失败：${error && error.message ? error.message : String(error)}`, 'err');
    return null;
  } finally {
    ackAllBusy = false;
    updateAckAllButton(false);
  }
}

function statusButtonFrom(target) {
  if (!target) return null;
  if (typeof target.closest === 'function') {
    const found = target.closest('button[data-alert-status]');
    if (found) return found;
  }
  if (target.dataset && target.dataset.alertStatus != null) return target;
  return null;
}

async function handleFilterClick(event) {
  const button = statusButtonFrom(event && event.target);
  if (!button) return;
  const status = buttonValue(button, 'alertStatus', 'data-alert-status').toLowerCase();
  if (!VALID_STATUS_FILTERS.has(status)) return;
  await refreshAlerts(status);
}

async function handleListClick(event) {
  const target = event && event.target;
  if (!target) return;
  const openBtn = actionButtonFrom(target, 'data-open-app', 'openApp');
  if (openBtn) {
    handleOpenApp(buttonValue(openBtn, 'openApp', 'data-open-app'));
    return;
  }
  const diagnoseBtn = actionButtonFrom(target, 'data-diagnose-alert-app', 'diagnoseAlertApp');
  if (diagnoseBtn) {
    handleDiagnoseApp(buttonValue(diagnoseBtn, 'diagnoseAlertApp', 'data-diagnose-alert-app'));
    return;
  }
  const certBtn = actionButtonFrom(target, 'data-open-certs', 'openCerts');
  if (certBtn) {
    handleOpenCerts();
    return;
  }
  const ackBtn = ackButtonFrom(target);
  if (ackBtn) await handleAck(ackBtn);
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
  bindOnce($('alerts-filter'), 'click', handleFilterClick);
  bindOnce($('alerts-ack-all'), 'click', handleAckAll);
  bindOnce($('alerts-list'), 'click', handleListClick);
  // 配置变更时同步应用缓存，避免每次渲染都依赖状态模块可用
  if (
    !configListenerBound &&
    typeof document !== 'undefined' &&
    typeof document.addEventListener === 'function'
  ) {
    configListenerBound = true;
    document.addEventListener('config-changed', (event) => {
      const apps = event && event.detail && event.detail.config && event.detail.config.apps;
      if (Array.isArray(apps)) cachedApps = apps;
    });
  }
  syncFilterButtons();
  updateAckAllButton();
}
