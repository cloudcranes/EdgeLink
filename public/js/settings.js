import { state, gatherConfig } from './state.js';
import { api } from './api.js';
import { escapeHtml, refreshIcons, showToast } from './ui.js';

let nextUserIndex = 0;

function makeUserRow(initial = {}) {
  const idx = nextUserIndex++;
  const wrap = document.createElement('div');
  wrap.className = 'basic-auth-user';
  wrap.innerHTML =
    `<input class="basic-auth-user-name" type="text" placeholder="用户名" value="${escapeHtml(initial.username || '')}" />` +
    `<input class="basic-auth-user-pass" type="password" placeholder="密码" value="${escapeHtml(initial.password || '')}" />` +
    `<button class="btn btn-ghost icon-only" type="button" data-remove-user="${idx}" title="删除"><i data-lucide="trash-2"></i></button>`;
  wrap.dataset.userIndex = String(idx);
  return wrap;
}

function markSettingsDirty() {
  document.dispatchEvent(new CustomEvent('edgelink-dirty'));
}

export function initBasicAuth() {
  const enabled = document.getElementById('basic-auth-enabled');
  const list = document.getElementById('basic-auth-users');
  const addBtn = document.getElementById('basic-auth-add');
  if (!enabled || !list || !addBtn) return;

  addBtn.addEventListener('click', () => {
    list.appendChild(makeUserRow({}));
    markSettingsDirty();
    if (window.lucide) window.lucide.createIcons();
  });

  list.addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-remove-user]');
    if (btn && btn.closest('.basic-auth-user')) {
      btn.closest('.basic-auth-user').remove();
      markSettingsDirty();
    }
  });
}

export function renderBasicAuth(config) {
  const enabled = document.getElementById('basic-auth-enabled');
  const list = document.getElementById('basic-auth-users');
  if (!enabled || !list) return;
  const ba = config?.lucky?.basicAuth || { enabled: false, users: [] };
  enabled.checked = !!ba.enabled;
  list.innerHTML = '';
  nextUserIndex = 0;
  for (const u of ba.users || []) {
    list.appendChild(makeUserRow(u));
  }
  if (window.lucide) window.lucide.createIcons();
}

/* ---------- F3 告警设置：重复提醒 / 升级 / 维护窗口 ---------- */

const $ = (id) => (typeof document !== 'undefined' ? document.getElementById(id) : null);

const ALERT_WINDOW_KINDS = [
  { value: 'app_failure', label: '应用故障' },
  { value: 'cert_expiry', label: '证书临期' },
];

const DEFAULT_ALERT_SETTINGS = {
  renotifyMin: 30,
  maxReminders: 3,
  escalateAfterMin: 60,
};

let alertSettingsState = {
  ...DEFAULT_ALERT_SETTINGS,
  maintenanceWindows: [],
};
let alertSettingsBusy = false;
let maintenanceWindowSeq = 0;
// 维护窗口 appIds 不在表单中展示：按窗口 id 缓存，编辑回填时原样保留
const maintenanceAppIdsById = new Map();

function setElementValue(id, value) {
  const el = $(id);
  if (el) el.value = String(value ?? '');
}

function setElementChecked(id, checked) {
  const el = $(id);
  if (el) el.checked = checked === true;
}

function setStatusText(el, text, tone) {
  if (!el) return;
  el.textContent = text;
  if (el.classList && typeof el.classList.toggle === 'function') {
    el.classList.toggle('ok', tone === 'ok');
    el.classList.toggle('err', tone === 'err');
  }
}

function pickNumber(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const raw = value.trim();
    if (raw === '') return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

// ISO 时间 → datetime-local 本地时间字符串（YYYY-MM-DDTHH:mm，秒非 0 时附加 :ss）
export function isoToDatetimeLocal(iso) {
  if (iso === undefined || iso === null || iso === '') return '';
  const d = new Date(String(iso));
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  let local = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.getSeconds() !== 0) local += `:${pad(d.getSeconds())}`;
  return local;
}

// datetime-local 本地时间字符串 → ISO 时间（UTC）；无效/留空返回空字符串
export function datetimeLocalToIso(value) {
  if (value === undefined || value === null || value === '') return '';
  const raw = String(value).trim();
  if (!raw) return '';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString();
}

function normalizeWindow(raw, index) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    id: src.id ? String(src.id) : `mw-${index + 1}`,
    label: typeof src.label === 'string' ? src.label : '',
    start: typeof src.start === 'string' ? src.start : '',
    end: typeof src.end === 'string' ? src.end : '',
    kinds: Array.isArray(src.kinds) ? src.kinds.map((k) => String(k)).filter(Boolean) : [],
    appIds: Array.isArray(src.appIds) ? src.appIds.map((id) => String(id)) : [],
    notifyCritical: src.notifyCritical === true,
    enabled: src.enabled !== false,
  };
}

function normalizeAlertSettings(raw, fallback = alertSettingsState) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const fb = fallback && typeof fallback === 'object' ? fallback : {};
  const fbWindows = Array.isArray(fb.maintenanceWindows) ? fb.maintenanceWindows : [];
  const rawWindows = Array.isArray(src.maintenanceWindows) ? src.maintenanceWindows : null;
  const windows = rawWindows
    ? rawWindows.map(normalizeWindow)
    : fbWindows.map(normalizeWindow);
  for (let i = 0; i < windows.length; i += 1) {
    const win = windows[i];
    if (!win.id) continue;
    const rawSrc = rawWindows ? rawWindows[i] : null;
    if (rawSrc && Array.isArray(rawSrc.appIds)) {
      maintenanceAppIdsById.set(String(win.id), [...win.appIds]);
    } else if (!maintenanceAppIdsById.has(String(win.id))) {
      maintenanceAppIdsById.set(String(win.id), [...win.appIds]);
    }
  }
  return {
    renotifyMin: pickNumber(
      src.renotifyMin,
      pickNumber(fb.renotifyMin, DEFAULT_ALERT_SETTINGS.renotifyMin),
    ),
    maxReminders: pickNumber(
      src.maxReminders,
      pickNumber(fb.maxReminders, DEFAULT_ALERT_SETTINGS.maxReminders),
    ),
    escalateAfterMin: pickNumber(
      src.escalateAfterMin,
      pickNumber(fb.escalateAfterMin, DEFAULT_ALERT_SETTINGS.escalateAfterMin),
    ),
    maintenanceWindows: windows.map(normalizeWindow),
  };
}

function renderMaintenanceWindowRow(win) {
  const id = String(win.id || '');
  const kinds = [];
  for (const known of ALERT_WINDOW_KINDS) kinds.push(known.value);
  for (const kind of win.kinds || []) {
    if (!kinds.includes(String(kind))) kinds.push(String(kind));
  }
  const kindChecks = kinds
    .map((kind) => {
      const known = ALERT_WINDOW_KINDS.find((item) => item.value === kind);
      const label = known ? known.label : kind;
      const checked = Array.isArray(win.kinds) && win.kinds.includes(kind) ? ' checked' : '';
      return `<label class="toggle alert-mw-kind-label"><input class="alert-mw-kind" type="checkbox" value="${escapeHtml(kind)}"${checked} /> ${escapeHtml(label)}</label>`;
    })
    .join('');
  return (
    `<div class="alert-mw-row" data-mw-id="${escapeHtml(id)}">` +
    `<div class="alert-mw-row-head">` +
    `<input class="alert-mw-label" type="text" autocomplete="off" placeholder="窗口标签（如：例行维护）" value="${escapeHtml(win.label || '')}" />` +
    `<button type="button" class="btn btn-ghost icon-only alert-mw-remove" data-remove-mw="${escapeHtml(id)}" title="删除维护窗口" aria-label="删除维护窗口"><i data-lucide="trash-2"></i></button>` +
    `</div>` +
    `<div class="field-row">` +
    `<label>开始时间<input class="alert-mw-start" type="datetime-local" value="${escapeHtml(isoToDatetimeLocal(win.start))}" /></label>` +
    `<label>结束时间<input class="alert-mw-end" type="datetime-local" value="${escapeHtml(isoToDatetimeLocal(win.end))}" /></label>` +
    `</div>` +
    `<div class="alert-mw-kinds">${kindChecks}</div>` +
    `<div class="toggle-row">` +
    `<label class="toggle"><input class="alert-mw-notify-critical" type="checkbox"${win.notifyCritical === true ? ' checked' : ''} /> 静默时仍通知严重告警</label>` +
    `<label class="toggle"><input class="alert-mw-enabled" type="checkbox"${win.enabled !== false ? ' checked' : ''} /> 启用</label>` +
    `</div>` +
    `</div>`
  );
}

function renderMaintenanceWindows() {
  const container = $('alert-maintenance-windows');
  if (!container) return;
  const windows = alertSettingsState.maintenanceWindows || [];
  if (windows.length === 0) {
    container.innerHTML =
      '<div class="empty-state"><i data-lucide="calendar-off"></i><span>暂无维护窗口</span></div>';
  } else {
    container.innerHTML = windows.map(renderMaintenanceWindowRow).join('');
  }
  refreshIcons();
}

function syncMaintenanceWindowsFromDom() {
  const container = $('alert-maintenance-windows');
  if (!container || typeof container.querySelectorAll !== 'function') return;
  let rowEls = [];
  try {
    rowEls = Array.from(container.querySelectorAll('.alert-mw-row') || []);
  } catch {
    rowEls = [];
  }
  // 测试/异常 DOM 无法解析行时保留内存模型，避免误清空
  if (rowEls.length === 0) return;
  const previous = Array.isArray(alertSettingsState.maintenanceWindows)
    ? alertSettingsState.maintenanceWindows
    : [];
  alertSettingsState.maintenanceWindows = rowEls.map((row, index) => {
    const rawDatasetId = row && row.dataset && row.dataset.mwId != null ? row.dataset.mwId : null;
    const rawAttrId = row && typeof row.getAttribute === 'function' ? row.getAttribute('data-mw-id') : null;
    const fallbackPrev = previous[index] || normalizeWindow({}, index);
    const explicitId =
      rawDatasetId !== null && rawDatasetId !== ''
        ? String(rawDatasetId)
        : rawAttrId
          ? String(rawAttrId)
          : '';
    const prev =
      (explicitId && previous.find((win) => String(win.id) === explicitId)) || fallbackPrev;
    const id =
      explicitId ||
      (prev && prev.id ? String(prev.id) : `mw-${index + 1}`);
    const knownAppIds =
      prev && Array.isArray(prev.appIds) && prev.appIds.length > 0
        ? prev.appIds
        : maintenanceAppIdsById.get(id) || [];
    const getInput = (selector) =>
      row && typeof row.querySelector === 'function' ? row.querySelector(selector) : null;
    const labelEl = getInput('.alert-mw-label');
    const startEl = getInput('.alert-mw-start');
    const endEl = getInput('.alert-mw-end');
    const criticalEl = getInput('.alert-mw-notify-critical');
    const enabledEl = getInput('.alert-mw-enabled');
    let kinds = Array.isArray(prev.kinds) ? [...prev.kinds] : [];
    if (row && typeof row.querySelectorAll === 'function') {
      let boxes = [];
      try {
        boxes = Array.from(row.querySelectorAll('.alert-mw-kind') || []).filter(Boolean);
      } catch {
        boxes = [];
      }
      if (boxes.length > 0 || kinds.length === 0) {
        kinds = boxes.filter((box) => box.checked === true).map((box) => String(box.value)).filter(Boolean);
      }
    }
    const startRaw = startEl ? String(startEl.value || '').trim() : '';
    const endRaw = endEl ? String(endEl.value || '').trim() : '';
    return {
      id,
      label: labelEl ? String(labelEl.value || '') : prev.label || '',
      start: startEl
        ? startRaw
          ? datetimeLocalToIso(startRaw) || startRaw
          : ''
        : prev.start || '',
      end: endEl
        ? endRaw
          ? datetimeLocalToIso(endRaw) || endRaw
          : ''
        : prev.end || '',
      kinds,
      appIds: Array.isArray(knownAppIds) ? knownAppIds.map((item) => String(item)) : [],
      notifyCritical: criticalEl ? criticalEl.checked === true : prev.notifyCritical === true,
      enabled: enabledEl ? enabledEl.checked === true : prev.enabled !== false,
    };
  });
}

function nextMaintenanceWindowId() {
  maintenanceWindowSeq += 1;
  return `mw-${Date.now().toString(36)}-${maintenanceWindowSeq}`;
}

function addMaintenanceWindowRow() {
  syncMaintenanceWindowsFromDom();
  alertSettingsState.maintenanceWindows.push(
    normalizeWindow(
      { id: nextMaintenanceWindowId() },
      alertSettingsState.maintenanceWindows.length,
    ),
  );
  renderMaintenanceWindows();
  markSettingsDirty();
}

function removeMaintenanceWindow(id) {
  const targetId = String(id);
  syncMaintenanceWindowsFromDom();
  const next = alertSettingsState.maintenanceWindows.filter(
    (win) => String(win.id) !== targetId,
  );
  if (next.length !== alertSettingsState.maintenanceWindows.length) {
    alertSettingsState.maintenanceWindows = next;
    renderMaintenanceWindows();
    markSettingsDirty();
  }
}

export function renderAlertSettings(settings) {
  alertSettingsState = normalizeAlertSettings(settings, alertSettingsState);
  setElementValue('alerts-renotify-min', alertSettingsState.renotifyMin);
  setElementValue('alerts-max-reminders', alertSettingsState.maxReminders);
  setElementValue('alerts-escalate-after-min', alertSettingsState.escalateAfterMin);
  renderMaintenanceWindows();
  return alertSettingsState;
}

export function gatherAlertSettings() {
  syncMaintenanceWindowsFromDom();
  const readField = (id, fallback) => {
    const el = $(id);
    if (!el) return fallback;
    const raw = String(el.value ?? '').trim();
    if (raw === '') return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  const renotifyMin = readField('alerts-renotify-min', alertSettingsState.renotifyMin);
  const maxReminders = readField('alerts-max-reminders', alertSettingsState.maxReminders);
  const escalateAfterMin = readField(
    'alerts-escalate-after-min',
    alertSettingsState.escalateAfterMin,
  );
  alertSettingsState = { ...alertSettingsState, renotifyMin, maxReminders, escalateAfterMin };
  return {
    maintenanceWindows: (alertSettingsState.maintenanceWindows || []).map((win) => ({
      id: win.id,
      label: win.label || '',
      start: win.start || '',
      end: win.end || '',
      kinds: Array.isArray(win.kinds) ? [...win.kinds] : [],
      appIds: Array.isArray(win.appIds) ? [...win.appIds] : [],
      notifyCritical: win.notifyCritical === true,
      enabled: win.enabled !== false,
    })),
    renotifyMin,
    maxReminders,
    escalateAfterMin,
  };
}

export async function loadAlertSettings() {
  const statusEl = $('alerts-settings-status');
  setStatusText(statusEl, '正在加载告警设置…');
  try {
    const data = await api.fetchAlertSettings();
    const settings =
      data && typeof data === 'object' && data.settings && typeof data.settings === 'object'
        ? data.settings
        : data;
    renderAlertSettings(settings);
    setStatusText(statusEl, '告警设置已加载', 'ok');
    return alertSettingsState;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    setStatusText(statusEl, `告警设置加载失败：${message}`, 'err');
    return null;
  }
}

export async function saveAlertSettings() {
  if (alertSettingsBusy) return null;
  alertSettingsBusy = true;
  const btn = $('alerts-settings-save');
  const statusEl = $('alerts-settings-status');
  if (btn) btn.disabled = true;
  setStatusText(statusEl, '正在保存告警设置…');
  try {
    const payload = gatherAlertSettings();
    const data = await api.saveAlertSettings(payload);
    const saved =
      data && data.settings && typeof data.settings === 'object' ? data.settings : payload;
    renderAlertSettings(saved);
    setStatusText(statusEl, '告警设置已保存', 'ok');
    showToast('告警设置已保存', 'ok');
    return alertSettingsState;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    setStatusText(statusEl, `保存失败：${message}`, 'err');
    showToast(`保存失败：${message}`, 'err');
    return null;
  } finally {
    alertSettingsBusy = false;
    if (btn) btn.disabled = false;
  }
}

export function initAlertSettingsUI() {
  const addBtn = $('alert-maintenance-add');
  if (addBtn && !addBtn.__edgelinkAlertSettingsBound) {
    addBtn.__edgelinkAlertSettingsBound = true;
    addBtn.addEventListener('click', addMaintenanceWindowRow);
  }
  const saveBtn = $('alerts-settings-save');
  if (saveBtn && !saveBtn.__edgelinkAlertSettingsBound) {
    saveBtn.__edgelinkAlertSettingsBound = true;
    saveBtn.addEventListener('click', () => saveAlertSettings());
  }
  const container = $('alert-maintenance-windows');
  if (container && !container.__edgelinkAlertSettingsBound) {
    container.__edgelinkAlertSettingsBound = true;
    container.addEventListener('click', (event) => {
      const target = event && event.target;
      let button = null;
      if (target && typeof target.closest === 'function') {
        button = target.closest('button[data-remove-mw]');
      }
      if (!button && target && target.dataset && target.dataset.removeMw != null) {
        button = target;
      }
      if (!button) return;
      const id =
        button.dataset && button.dataset.removeMw != null
          ? String(button.dataset.removeMw)
          : typeof button.getAttribute === 'function'
            ? String(button.getAttribute('data-remove-mw') || '')
            : '';
      if (id) removeMaintenanceWindow(id);
    });
    container.addEventListener('input', markSettingsDirty);
    container.addEventListener('change', markSettingsDirty);
  }
  return loadAlertSettings();
}

/* ---------- F4 审计外送设置与发送测试 ---------- */

const AUDIT_SECRET_FIELD = 'hmacSecret';

export function updateAuditSinkVisibility() {
  const typeEl = $('audit-sink-type');
  const type =
    typeEl && String(typeEl.value || '').trim().toLowerCase() === 'syslog'
      ? 'syslog'
      : 'webhook';
  const webhookEl = $('audit-sink-webhook-fields');
  if (webhookEl) webhookEl.hidden = type !== 'webhook';
  const syslogEl = $('audit-sink-syslog-fields');
  if (syslogEl) syslogEl.hidden = type !== 'syslog';
}

export function renderAuditSettings(config) {
  const audit =
    config && typeof config.audit === 'object' && !Array.isArray(config.audit)
      ? config.audit
      : {};
  const sink =
    audit.sink && typeof audit.sink === 'object' && !Array.isArray(audit.sink)
      ? audit.sink
      : {};
  setElementChecked('audit-enabled', audit.enabled === true);
  setElementChecked('audit-allow-private', audit.allowPrivateTargets === true);
  setElementValue('audit-sink-type', sink.type === 'syslog' ? 'syslog' : 'webhook');
  setElementValue('audit-sink-url', typeof sink.url === 'string' ? sink.url : '');
  setElementValue('audit-sink-host', typeof sink.host === 'string' ? sink.host : '');
  setElementValue(
    'audit-sink-port',
    sink.port !== undefined && sink.port !== null && sink.port !== '' ? String(sink.port) : '',
  );
  setElementValue('audit-sink-protocol', sink.protocol === 'tcp' ? 'tcp' : 'udp');
  const secretValue = sink[AUDIT_SECRET_FIELD];
  setElementValue('audit-sink-secret', typeof secretValue === 'string' ? secretValue : '');
  updateAuditSinkVisibility();
}

let auditTestBusy = false;

function setAuditTestResult(message, tone) {
  setStatusText($('audit-test-result'), message, tone);
}

export async function runAuditTest() {
  if (auditTestBusy) return null;
  auditTestBusy = true;
  const btn = $('audit-test');
  if (btn) btn.disabled = true;
  setAuditTestResult('正在发送测试…', '');
  try {
    let config = null;
    try {
      config = gatherConfig();
    } catch {
      config = null;
    }
    const data = await api.testAudit(config);
    const failed = Array.isArray(data && data.results)
      ? data.results.find((item) => item && item.ok === false)
      : null;
    if (data && data.ok === false) {
      throw new Error(data.error || '测试外送失败');
    }
    if (failed) throw new Error(failed.error || '测试外送失败');
    const message = (data && data.message) || '测试外送成功';
    setAuditTestResult(message, 'ok');
    showToast(message, 'ok');
    return data;
  } catch (error) {
    const detail = error && error.message ? error.message : String(error);
    const message = `测试外送失败：${detail}`;
    setAuditTestResult(message, 'err');
    showToast(message, 'err');
    return null;
  } finally {
    auditTestBusy = false;
    if (btn) btn.disabled = false;
  }
}

function fmtAuditTime(value) {
  if (!value) return '';
  try {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return String(value);
    return d.toLocaleString('zh-CN', { hour12: false });
  } catch {
    return String(value);
  }
}

function auditFailureText(value) {
  if (value === undefined || value === null) return '—';
  const text = String(value).trim();
  return text === '' ? '—' : text;
}

export async function refreshAuditFailures(limit) {
  const box = $('audit-failures');
  if (box) {
    box.innerHTML =
      '<div class="empty-state"><i data-lucide="loader-circle"></i><span>正在加载鉴权失败记录…</span></div>';
    refreshIcons();
  }
  try {
    const data = await api.fetchAuditFailures(limit);
    const failures = Array.isArray(data && data.failures)
      ? data.failures
      : Array.isArray(data && data.items)
        ? data.items
        : [];
    if (box) {
      if (failures.length === 0) {
        box.innerHTML =
          '<div class="empty-state"><i data-lucide="inbox"></i><span>暂无鉴权失败记录</span></div>';
      } else {
        const rows = failures
          .map((item) => {
            const record = item && typeof item === 'object' ? item : {};
            const time = fmtAuditTime(record.time || record.at || '') || '—';
            const ip = auditFailureText(record.ip);
            const method = auditFailureText(record.method);
            const failurePath = auditFailureText(record.path);
            const reason = auditFailureText(record.reason);
            return (
              `<div class="audit-failure-item">` +
              `<span class="audit-failure-time">${escapeHtml(time)}</span>` +
              `<span class="audit-failure-ip">${escapeHtml(ip)}</span>` +
              `<span class="audit-failure-method">${escapeHtml(method)}</span>` +
              `<span class="audit-failure-path">${escapeHtml(failurePath)}</span>` +
              `<span class="audit-failure-reason">${escapeHtml(reason)}</span>` +
              `</div>`
            );
          })
          .join('');
        box.innerHTML = `<div class="audit-failures-list">${rows}</div>`;
      }
      refreshIcons();
    }
    return data;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    if (box) {
      box.innerHTML = `<div class="audit-item error"><i data-lucide="x-circle"></i><span>鉴权失败记录加载失败：${escapeHtml(message)}</span></div>`;
      refreshIcons();
    }
    return null;
  }
}

export function initAuditUI() {
  const typeEl = $('audit-sink-type');
  if (typeEl && !typeEl.__edgelinkAuditBound) {
    typeEl.__edgelinkAuditBound = true;
    typeEl.addEventListener('change', updateAuditSinkVisibility);
  }
  const testBtn = $('audit-test');
  if (testBtn && !testBtn.__edgelinkAuditBound) {
    testBtn.__edgelinkAuditBound = true;
    testBtn.addEventListener('click', () => runAuditTest());
  }
  const failuresBtn = $('audit-failures-refresh');
  if (failuresBtn && !failuresBtn.__edgelinkAuditBound) {
    failuresBtn.__edgelinkAuditBound = true;
    failuresBtn.addEventListener('click', () => refreshAuditFailures());
  }
  updateAuditSinkVisibility();
}

/* ---------- F6 部署后自动回滚设置 ---------- */

// 与后端 lib/config.js DEPLOY_VERIFY_TIMEOUT_MIN/MAX 保持一致（秒，整数）
const DEPLOY_VERIFY_TIMEOUT_MIN = 5;
const DEPLOY_VERIFY_TIMEOUT_MAX = 300;
const DEFAULT_DEPLOY_SETTINGS = {
  autoRollback: false,
  verifyTimeoutSec: 60,
};

function clampDeployVerifyTimeout(value) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return null;
  return Math.min(DEPLOY_VERIFY_TIMEOUT_MAX, Math.max(DEPLOY_VERIFY_TIMEOUT_MIN, n));
}

function normalizeDeployVerifyTimeout(value, fallback = DEFAULT_DEPLOY_SETTINGS.verifyTimeoutSec) {
  const parsed = clampDeployVerifyTimeout(value);
  if (parsed !== null) return parsed;
  const fb = clampDeployVerifyTimeout(fallback);
  return fb !== null ? fb : DEFAULT_DEPLOY_SETTINGS.verifyTimeoutSec;
}

// 回填部署设置（自动回滚开关 + 部署后验证超时）
export function renderDeploySettings(config) {
  const deploy =
    config && config.deploy && typeof config.deploy === 'object' && !Array.isArray(config.deploy)
      ? config.deploy
      : {};
  setElementChecked('deploy-auto-rollback', deploy.autoRollback === true);
  setElementValue(
    'deploy-verify-timeout',
    normalizeDeployVerifyTimeout(deploy.verifyTimeoutSec, DEFAULT_DEPLOY_SETTINGS.verifyTimeoutSec),
  );
}

// 收集部署设置；元素缺失/空值回退到已加载配置（existing）与默认值。
// 超范围/小数会被收敛到 5–300 的整数，并回显输入框与提示，避免与后端静默改写产生误解。
export function gatherDeployConfig(existing) {
  const src = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
  const fallbackAutoRollback =
    typeof src.autoRollback === 'boolean' ? src.autoRollback : DEFAULT_DEPLOY_SETTINGS.autoRollback;
  const fallbackTimeout = normalizeDeployVerifyTimeout(
    src.verifyTimeoutSec,
    DEFAULT_DEPLOY_SETTINGS.verifyTimeoutSec,
  );
  const checkboxEl = $('deploy-auto-rollback');
  const timeoutEl = $('deploy-verify-timeout');
  let verifyTimeoutSec = fallbackTimeout;
  if (timeoutEl) {
    const raw = String(timeoutEl.value ?? '').trim();
    if (raw !== '') {
      const parsed = Number(raw);
      const normalized = normalizeDeployVerifyTimeout(parsed, fallbackTimeout);
      verifyTimeoutSec = normalized;
      const adjusted =
        !Number.isFinite(parsed) ||
        parsed !== normalized ||
        !Number.isInteger(parsed);
      if (adjusted) {
        if (String(timeoutEl.value) !== String(normalized)) {
          timeoutEl.value = String(normalized);
        }
        showToast(
          `部署后验证超时需为 ${DEPLOY_VERIFY_TIMEOUT_MIN}–${DEPLOY_VERIFY_TIMEOUT_MAX} 秒的整数，已调整为 ${normalized} 秒`,
          'warn',
        );
      }
    } else if (String(timeoutEl.value) !== String(verifyTimeoutSec)) {
      timeoutEl.value = String(verifyTimeoutSec);
    }
  }
  return {
    autoRollback: checkboxEl ? checkboxEl.checked === true : fallbackAutoRollback,
    verifyTimeoutSec,
  };
}
