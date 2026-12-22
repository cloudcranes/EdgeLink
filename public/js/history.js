// 操作历史（oplog）展示：读取筛选条件（动作/状态/应用/时间范围），调用 /api/history 并渲染列表。
// 支持 offset 加载更多、NDJSON 导出（沿用当前筛选参数）与本地时间显示。
// 所有动态文本必须经 escapeHtml 转义，防止日志摘要/步骤内容注入 HTML。
import { api } from './api.js';
import { escapeHtml, showToast } from './ui.js';
import { state } from './state.js';

export const ACTION_LABELS = {
  deploy: '部署',
  deploy_rollback: '回滚部署',
  app_patch: '编辑应用',
  app_delete: '删除应用',
  app_import: '导入应用',
  app_batch_patch: '批量修改应用',
  app_batch_delete: '批量删除应用',
  audit_fix: '巡检修复',
  audit_test: '测试审计外送',
  auto_heal: '自动自愈',
  alerts_ack_all: '全部确认告警',
  config_save: '保存配置',
  config_import: '导入配置',
  snapshot_restore: '恢复快照',
  esa_record_update: '编辑 ESA 记录',
  esa_record_delete: '删除 ESA 记录',
  esa_enable_domain: '开启 ESA 域名',
  esa_domain_toggle: 'ESA 加速开关',
  ddns_record_delete: '删除 DDNS 记录',
  ddns_cleanup_residue: '清理解析残留',
  lucky_proxy_toggle: 'Lucky 子规则开关',
  backup_export: '导出整体备份',
  backup_import: '导入整体备份',
  backup_auto: '自动备份',
  template_save: '保存模板',
  template_update: '更新模板',
  template_delete: '删除模板',
  token_create: '创建 API Token',
  token_revoke: '吊销 API Token',
  notify: '发送通知',
};

const STATUS_TITLES = { ok: '成功', partial: '部分成功', failed: '失败' };
const STEP_STATUSES = ['ok', 'partial', 'failed', 'warn', 'error'];
const PAGE_SIZE = 50;

// 当前页面状态：筛选条件固定的分页结果（最新在前）
let historyState = {
  operations: [],
  offset: 0,
  hasMore: false,
  filters: {},
  seq: 0,
  loadingMore: false,
};

function formatTarget(target) {
  if (target === null || target === undefined || target === '') return '';
  if (typeof target === 'string') return target;
  if (typeof target !== 'object') return String(target);
  const parts = [];
  const push = (value) => {
    if (value !== null && value !== undefined && value !== '') parts.push(String(value));
  };
  push(target.appId);
  push(target.prefix);
  push(target.name);
  push(target.domain);
  push(target.domainName);
  if (target.recordId !== undefined && target.recordId !== null && target.recordId !== '') {
    push(`#${target.recordId}`);
  }
  push(target.recordKey);
  push(target.taskKey);
  push(target.proxyKey);
  if (typeof target.value === 'boolean') push(target.value ? '开启' : '关闭');
  if (typeof target.purgeDdns === 'boolean') push(`purgeDdns=${target.purgeDdns ? '1' : '0'}`);
  return parts.join(' / ');
}

// 时间显示统一转为本地时间（保留 datetime 属性中的 ISO 原值）
export function formatLocalTime(value) {
  if (value === null || value === undefined || value === '') return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  try {
    return date.toLocaleString('zh-CN', { hour12: false });
  } catch {
    return String(value);
  }
}

// 时间范围下拉换算为 since 毫秒（今天 = 本地零点；近 7/30 天 = 当前时间向前推；全部返回 undefined）
export function computeSince(range, now = Date.now()) {
  const ms = now instanceof Date ? now.getTime() : Number(now);
  if (!Number.isFinite(ms)) return undefined;
  if (range === 'today') {
    const start = new Date(ms);
    start.setHours(0, 0, 0, 0);
    return start.getTime();
  }
  if (range === '7d') return ms - 7 * 24 * 60 * 60 * 1000;
  if (range === '30d') return ms - 30 * 24 * 60 * 60 * 1000;
  return undefined;
}

function renderStep(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const status = typeof raw.status === 'string' ? raw.status : '';
    const statusClass = STEP_STATUSES.includes(status) ? status : 'off';
    const badge = status
      ? ` <span class="pill sm op-step-status ${statusClass}">${escapeHtml(status)}</span>`
      : '';
    return (
      `<li><span class="op-step-name">${escapeHtml(raw.step ?? '')}</span>${badge}` +
      `<div class="op-step-detail">${escapeHtml(raw.detail ?? '')}</div></li>`
    );
  }
  return `<li><div class="op-step-detail">${escapeHtml(raw ?? '')}</div></li>`;
}

function renderOperation(op) {
  const safe = op && typeof op === 'object' ? op : {};
  const action = safe.action == null ? '' : String(safe.action);
  const actionLabel = ACTION_LABELS[action] || action || '未知操作';
  const status = safe.status == null ? '' : String(safe.status);
  const statusClass = ['ok', 'partial', 'failed'].includes(status) ? status : 'off';
  const statusTitle = STATUS_TITLES[status] || status || '未知';
  const statusDisplay = status || '—';
  const targetText = formatTarget(safe.target) || '—';
  const ms = Number(safe.durationMs);
  const hasMs =
    safe.durationMs !== null &&
    safe.durationMs !== undefined &&
    safe.durationMs !== '' &&
    Number.isFinite(ms);
  const durationText = hasMs ? `${escapeHtml(String(ms))} ms` : '—';
  const steps = Array.isArray(safe.steps) ? safe.steps : [];
  const stepsHtml =
    steps.length > 0
      ? `<details class="op-steps"><summary>步骤（${steps.length}）</summary><ol>${steps.map(renderStep).join('')}</ol></details>`
      : '';
  const rawTime = safe.time == null ? '' : String(safe.time);

  return [
    '<li class="op-item">',
    '<div class="op-item-head">',
    `<time class="op-time" datetime="${escapeHtml(rawTime)}">${escapeHtml(formatLocalTime(rawTime))}</time>`,
    `<span class="op-action" data-action="${escapeHtml(action)}" title="${escapeHtml(action)}">${escapeHtml(actionLabel)}</span>`,
    `<span class="op-target">${escapeHtml(targetText)}</span>`,
    `<span class="pill op-status ${statusClass}" title="${escapeHtml(statusTitle)}">${escapeHtml(statusDisplay)}</span>`,
    `<span class="op-duration">${durationText}</span>`,
    '</div>',
    `<div class="op-summary">${escapeHtml(safe.summary ?? '')}</div>`,
    stepsHtml,
    '</li>',
  ].join('');
}

function readControlValue(id) {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return '';
  const el = document.getElementById(id);
  return el && typeof el.value === 'string' ? el.value : '';
}

// 应用下拉选项来自配置应用（id/名称），保留当前选择
export function syncHistoryAppOptions() {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
  const select = document.getElementById('op-history-app');
  if (!select) return;
  const previous = typeof select.value === 'string' ? select.value : '';
  const apps = Array.isArray(state.config?.apps) ? state.config.apps : [];
  const options = ['<option value="">全部应用</option>'];
  const ids = [];
  for (const app of apps) {
    if (!app || typeof app !== 'object') continue;
    const rawId = app.id === undefined || app.id === null ? '' : String(app.id);
    if (!rawId) continue;
    ids.push(rawId);
    const label = app.name || app.prefix || rawId || '未命名应用';
    options.push(`<option value="${escapeHtml(rawId)}">${escapeHtml(label)}</option>`);
  }
  select.innerHTML = options.join('');
  if (previous && ids.includes(previous)) {
    select.value = previous;
  } else {
    select.value = '';
  }
}

function collectHistoryFilters() {
  const filters = {};
  const action = readControlValue('op-history-action').trim();
  const status = readControlValue('op-history-status').trim();
  const appId = readControlValue('op-history-app').trim();
  const range = readControlValue('op-history-range').trim();
  if (action) filters.action = action;
  if (status) filters.status = status;
  if (appId) filters.appId = appId;
  const since = computeSince(range);
  if (since !== undefined) filters.since = since;
  return filters;
}

function readOperations(data) {
  return Array.isArray(data?.operations)
    ? data.operations.filter((op) => op && typeof op === 'object')
    : [];
}

function operationTimeMs(op) {
  const ms = Date.parse(op && op.time != null ? String(op.time) : '');
  return Number.isFinite(ms) ? ms : 0;
}

// 合并旧数据与新一页，按时间倒序（最新在前）；时间相同保持原有顺序
export function mergeHistoryOperations(existing, incoming) {
  const list = [
    ...(Array.isArray(existing) ? existing : []),
    ...(Array.isArray(incoming) ? incoming : []),
  ];
  return list
    .map((op, index) => ({ op, index, ms: operationTimeMs(op) }))
    .sort((a, b) => b.ms - a.ms || a.index - b.index)
    .map((item) => item.op);
}

function resolveHasMore(data, nextOffset, pageCount) {
  if (typeof data?.hasMore === 'boolean') return data.hasMore;
  if (data?.total !== undefined && data?.total !== null) {
    const total = Number(data.total);
    if (Number.isFinite(total)) return nextOffset < total;
  }
  return pageCount >= PAGE_SIZE;
}

function renderHistory(operations) {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
  const container = document.getElementById('op-history');
  if (!container) return;
  container.innerHTML =
    operations.length > 0
      ? `<ul class="op-list">${operations.map(renderOperation).join('')}</ul>`
      : '<div class="op-empty">暂无操作记录</div>';
}

function updateMoreButton() {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
  const btn = document.getElementById('op-history-more');
  if (!btn) return;
  btn.disabled = historyState.loadingMore || !historyState.hasMore;
  if (typeof btn.setAttribute === 'function') {
    btn.setAttribute('aria-busy', historyState.loadingMore ? 'true' : 'false');
  }
}

export async function refreshHistory() {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return [];
  const container = document.getElementById('op-history');
  if (!container) return [];
  syncHistoryAppOptions();
  const filters = collectHistoryFilters();
  const seq = historyState.seq + 1;
  historyState = {
    operations: [],
    offset: 0,
    hasMore: false,
    filters,
    seq,
    loadingMore: false,
  };
  updateMoreButton();
  try {
    const data = await api.fetchHistory({ ...filters, limit: PAGE_SIZE, offset: 0 });
    if (seq !== historyState.seq) return [];
    const pageOps = readOperations(data);
    const operations = mergeHistoryOperations([], pageOps);
    historyState.operations = operations;
    historyState.offset = pageOps.length;
    historyState.hasMore = resolveHasMore(data, historyState.offset, pageOps.length);
    renderHistory(operations);
    updateMoreButton();
    return operations;
  } catch (error) {
    if (seq !== historyState.seq) return [];
    historyState.operations = [];
    historyState.offset = 0;
    historyState.hasMore = false;
    container.innerHTML = `<div class="op-empty">加载失败：${escapeHtml(error?.message || String(error))}</div>`;
    updateMoreButton();
    return [];
  }
}

// 加载更多：按当前筛选条件的 offset 追加下一页，合并后保持最新在前
export async function loadMoreHistory() {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return [];
  const container = document.getElementById('op-history');
  if (!container) return [];
  if (historyState.loadingMore || !historyState.hasMore) return historyState.operations;
  const seq = historyState.seq;
  const offset = historyState.offset;
  const filters = { ...historyState.filters };
  historyState.loadingMore = true;
  updateMoreButton();
  try {
    const data = await api.fetchHistory({ ...filters, limit: PAGE_SIZE, offset });
    if (seq !== historyState.seq) return [];
    const pageOps = readOperations(data);
    const merged = mergeHistoryOperations(historyState.operations, pageOps);
    historyState.operations = merged;
    historyState.offset = offset + pageOps.length;
    historyState.hasMore = resolveHasMore(data, historyState.offset, pageOps.length);
    historyState.loadingMore = false;
    renderHistory(merged);
    updateMoreButton();
    return merged;
  } catch (error) {
    if (seq !== historyState.seq) return [];
    historyState.loadingMore = false;
    updateMoreButton();
    showToast(`加载更多失败：${error?.message || String(error)}`, 'err');
    return historyState.operations;
  }
}

function buildExportFilename(filters) {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const parts = ['edgelink-operations'];
  if (filters.action) parts.push(String(filters.action));
  if (filters.appId) parts.push(String(filters.appId));
  if (filters.status) parts.push(String(filters.status));
  if (filters.since !== undefined) parts.push(`since-${filters.since}`);
  const safeParts = parts.map((part) => part.replace(/[^A-Za-z0-9._-]+/g, '-'));
  return `${safeParts.join('-')}-${stamp}.jsonl`;
}

// 导出当前筛选结果：经 fetch 取 NDJSON 文本后触发浏览器下载
export async function exportHistoryFile() {
  const filters = collectHistoryFilters();
  const btn =
    typeof document !== 'undefined' && typeof document.getElementById === 'function'
      ? document.getElementById('op-history-export')
      : null;
  if (btn) btn.disabled = true;
  try {
    const text = await api.exportHistory(filters);
    const filename = buildExportFilename(filters);
    try {
      if (
        typeof Blob === 'function' &&
        typeof URL !== 'undefined' &&
        typeof URL.createObjectURL === 'function' &&
        typeof document !== 'undefined' &&
        typeof document.createElement === 'function'
      ) {
        const blob = new Blob([text], { type: 'application/x-ndjson;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        if (typeof link.setAttribute === 'function') link.setAttribute('download', filename);
        if (document.body && typeof document.body.appendChild === 'function') {
          document.body.appendChild(link);
        }
        if (typeof link.click === 'function') link.click();
        if (typeof link.remove === 'function') link.remove();
        if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
      }
    } catch {
      // 浏览器下载触发失败时仍返回导出文本
    }
    showToast('操作历史已导出', 'ok');
    return { text, filename, filters };
  } catch (error) {
    showToast(`导出失败：${error?.message || String(error)}`, 'err');
    return null;
  } finally {
    if (btn) btn.disabled = false;
  }
}
