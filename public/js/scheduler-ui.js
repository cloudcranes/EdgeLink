import { api } from './api.js';
import { escapeHtml, showToast } from './ui.js';

// 后台巡检设置 UI：只依赖 api.js / ui.js，不依赖 state.js（避免循环依赖）。

const DEFAULTS = {
  enabled: true,
  healthIntervalSec: 120,
  auditIntervalSec: 900,
  certIntervalSec: 86400,
  backupIntervalSec: 86400,
  autoHeal: false,
  autoHealCooldownSec: 600,
  maxHealPerRun: 3,
};

const TASK_LABELS = {
  health: '健康巡检',
  audit: '一致性巡检',
  cert: '证书巡检',
};

const TASK_ORDER = ['health', 'audit', 'cert'];

const $ = (id) => (typeof document !== 'undefined' ? document.getElementById(id) : null);

function pickNumber(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return fallback;
    const n = Number(text);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

export function renderScheduler(config) {
  const scheduler =
    config && config.scheduler && typeof config.scheduler === 'object' ? config.scheduler : {};
  const enabledEl = $('scheduler-enabled');
  if (enabledEl) enabledEl.checked = scheduler.enabled !== false;
  const healthEl = $('scheduler-health-interval');
  if (healthEl) {
    healthEl.value = String(pickNumber(scheduler.healthIntervalSec, DEFAULTS.healthIntervalSec));
  }
  const auditEl = $('scheduler-audit-interval');
  if (auditEl) {
    auditEl.value = String(pickNumber(scheduler.auditIntervalSec, DEFAULTS.auditIntervalSec));
  }
  const backupEl = $('scheduler-backup-interval');
  if (backupEl) {
    backupEl.value = String(pickNumber(scheduler.backupIntervalSec, DEFAULTS.backupIntervalSec));
  }
  const autoHealEl = $('scheduler-autoheal');
  if (autoHealEl) autoHealEl.checked = scheduler.autoHeal === true;
  const cooldownEl = $('scheduler-autoheal-cooldown');
  if (cooldownEl) {
    cooldownEl.value = String(
      pickNumber(scheduler.autoHealCooldownSec, DEFAULTS.autoHealCooldownSec),
    );
  }
  const maxEl = $('scheduler-autoheal-max');
  if (maxEl) {
    maxEl.value = String(pickNumber(scheduler.maxHealPerRun, DEFAULTS.maxHealPerRun));
  }
}

// 读取巡检表单当前值；base 用于元素缺失/空值时回退，并保留表单未覆盖的 certIntervalSec
export function gatherScheduler(base = null) {
  const src = base && typeof base === 'object' ? base : {};
  const fallback = {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULTS.enabled,
    healthIntervalSec: pickNumber(src.healthIntervalSec, DEFAULTS.healthIntervalSec),
    auditIntervalSec: pickNumber(src.auditIntervalSec, DEFAULTS.auditIntervalSec),
    backupIntervalSec: pickNumber(src.backupIntervalSec, DEFAULTS.backupIntervalSec),
    autoHeal: typeof src.autoHeal === 'boolean' ? src.autoHeal : DEFAULTS.autoHeal,
    autoHealCooldownSec: pickNumber(src.autoHealCooldownSec, DEFAULTS.autoHealCooldownSec),
    maxHealPerRun: pickNumber(src.maxHealPerRun, DEFAULTS.maxHealPerRun),
  };
  const num = (id, fallbackValue) => {
    const el = $(id);
    return el ? pickNumber(el.value, fallbackValue) : fallbackValue;
  };
  const bool = (id, fallbackValue) => {
    const el = $(id);
    return el ? el.checked === true : fallbackValue === true;
  };
  const result = {
    enabled: bool('scheduler-enabled', fallback.enabled),
    healthIntervalSec: num('scheduler-health-interval', fallback.healthIntervalSec),
    auditIntervalSec: num('scheduler-audit-interval', fallback.auditIntervalSec),
    backupIntervalSec: num('scheduler-backup-interval', fallback.backupIntervalSec),
    autoHeal: bool('scheduler-autoheal', fallback.autoHeal),
    autoHealCooldownSec: num('scheduler-autoheal-cooldown', fallback.autoHealCooldownSec),
    maxHealPerRun: num('scheduler-autoheal-max', fallback.maxHealPerRun),
  };
  if (src.certIntervalSec !== undefined) {
    result.certIntervalSec = pickNumber(src.certIntervalSec, DEFAULTS.certIntervalSec);
  }
  return result;
}

export function renderSchedulerState(state) {
  const el = $('scheduler-state');
  if (!el) return;
  if (!state || typeof state !== 'object') {
    el.textContent = '暂无巡检状态';
    return;
  }
  let head;
  if (state.running === true) {
    head = '调度器：运行中';
  } else if (state.disabled === true) {
    head = `调度器：已禁用${state.disabledReason ? `（${state.disabledReason}）` : ''}`;
  } else {
    head = '调度器：未运行';
  }
  const rows = TASK_ORDER.map((name) => {
    const task = (state.tasks && state.tasks[name]) || {};
    const label = TASK_LABELS[name] || name;
    const status = task.lastStatus || '未执行';
    const lastRunAt = task.lastRunAt || '尚未执行';
    const summary = task.lastSummary || '';
    const error = task.lastError ? `错误：${task.lastError}` : '';
    const extra = [summary, error].filter(Boolean).join('；');
    return (
      `<div class="scheduler-task" data-task="${escapeHtml(name)}">` +
      `<strong>${escapeHtml(label)}</strong>` +
      `<span class="scheduler-task-status">${escapeHtml(status)}</span>` +
      `<span class="scheduler-task-time">${escapeHtml(lastRunAt)}</span>` +
      (extra ? `<span class="scheduler-task-summary">${escapeHtml(extra)}</span>` : '') +
      '</div>'
    );
  }).join('');
  el.innerHTML = `<div class="scheduler-state-head">${escapeHtml(head)}</div>${rows}`;
}

export async function refreshSchedulerState(showErrorToast = false) {
  const el = $('scheduler-state');
  try {
    const data = await api.fetchSchedulerState();
    renderSchedulerState(data && data.state);
    return data && data.state;
  } catch (error) {
    const message = (error && error.message) || String(error);
    if (el) el.textContent = `巡检状态加载失败：${message}`;
    if (showErrorToast) showToast(`状态刷新失败：${message}`, 'err');
    return null;
  }
}

export function initSchedulerUI() {
  const saveBtn = $('scheduler-save');
  if (saveBtn && !saveBtn.__edgelinkSchedulerBound) {
    saveBtn.__edgelinkSchedulerBound = true;
    saveBtn.addEventListener('click', async () => {
      const body = gatherScheduler();
      try {
        const data = await api.patchSchedulerConfig(body);
        showToast('巡检设置已保存', 'ok');
        if (data && data.scheduler) {
          renderScheduler({ scheduler: data.scheduler });
          // 通知主流程同步 state.config.scheduler 并清除未保存标记
          if (
            typeof document !== 'undefined' &&
            typeof document.dispatchEvent === 'function' &&
            typeof CustomEvent === 'function'
          ) {
            document.dispatchEvent(new CustomEvent('scheduler-saved', { detail: { scheduler: data.scheduler } }));
          }
        }
        if (data && data.state) renderSchedulerState(data.state);
        else await refreshSchedulerState();
      } catch (error) {
        showToast(`保存巡检设置失败：${(error && error.message) || String(error)}`, 'err');
      }
    });
  }
  const refreshBtn = $('scheduler-state-refresh');
  if (refreshBtn && !refreshBtn.__edgelinkSchedulerBound) {
    refreshBtn.__edgelinkSchedulerBound = true;
    refreshBtn.addEventListener('click', async () => {
      await refreshSchedulerState(true);
    });
  }
  // 初次加载状态行（GET /api/scheduler/state）
  return refreshSchedulerState();
}
