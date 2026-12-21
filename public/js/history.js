// 操作历史（oplog）展示：读取筛选条件，调用 /api/history 并渲染列表。
// 所有动态文本必须经 escapeHtml 转义，防止日志摘要/步骤内容注入 HTML。
import { api } from './api.js';
import { escapeHtml } from './ui.js';

export const ACTION_LABELS = {
  deploy: '部署',
  app_patch: '编辑应用',
  app_delete: '删除应用',
  app_import: '导入应用',
  app_batch_patch: '批量修改应用',
  app_batch_delete: '批量删除应用',
  audit_fix: '巡检修复',
  auto_heal: '自动自愈',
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
  template_save: '保存模板',
  template_delete: '删除模板',
  token_create: '创建 API Token',
  token_revoke: '吊销 API Token',
  notify: '发送通知',
};

const STATUS_TITLES = { ok: '成功', partial: '部分成功', failed: '失败' };
const STEP_STATUSES = ['ok', 'partial', 'failed', 'warn', 'error'];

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

  return [
    '<li class="op-item">',
    '<div class="op-item-head">',
    `<time class="op-time" datetime="${escapeHtml(safe.time ?? '')}">${escapeHtml(safe.time ?? '')}</time>`,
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

export async function refreshHistory() {
  const container = document.getElementById('op-history');
  if (!container) return [];
  const actionEl = document.getElementById('op-history-action');
  const statusEl = document.getElementById('op-history-status');
  const params = {};
  if (actionEl && actionEl.value) params.action = actionEl.value;
  if (statusEl && statusEl.value) params.status = statusEl.value;
  try {
    const data = await api.fetchHistory(params);
    const operations = Array.isArray(data?.operations) ? data.operations : [];
    container.innerHTML =
      operations.length > 0
        ? `<ul class="op-list">${operations.map(renderOperation).join('')}</ul>`
        : '<div class="op-empty">暂无操作记录</div>';
    return operations;
  } catch (error) {
    container.innerHTML = `<div class="op-empty">加载失败：${escapeHtml(error?.message || String(error))}</div>`;
    return [];
  }
}
