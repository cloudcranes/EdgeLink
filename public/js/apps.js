import { api } from './api.js';
import { applyAppStatuses, cdnDomainFor, fillFormFromConfig, frontHostsFor, gatherConfig, getRootDomain, loadConfig, nasDomainFor, saveConfig, setConfig, state } from './state.js';
import { appendLog, confirmDialog, copyText, escapeHtml, promptDialog, refreshIcons, setSaveState, showBanner, showToast } from './ui.js';
import { refreshSummary } from './summary.js';
const $ = (id) => document.getElementById(id);
// 与后端 normalizeAppPrefix 一致：单级 DNS label（字母、数字与连字符，首尾须为字母/数字，最长 63）
const APP_PREFIX_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const LEGACY_APP_FIELD_NAMES = ['externalDomain', 'originDomain', 'originHostHeader'];

// 表单字段与行内错误节点（纯文本 textContent，避免动态内容注入 HTML）
const APP_FORM_FIELDS = [
  ['app-prefix', 'app-prefix-error'],
  ['app-target', 'app-target-error'],
  ['app-custom-domain', 'app-custom-domain-error'],
  ['app-path-prefix', 'app-path-prefix-error'],
];

function setFieldError(fieldId, errorId, message) {
  const input = $(fieldId);
  const el = $(errorId);
  if (message) {
    if (el) {
      el.textContent = String(message);
      el.hidden = false;
    }
    if (input && typeof input.setAttribute === 'function') input.setAttribute('aria-invalid', 'true');
  } else {
    if (el) {
      el.textContent = '';
      el.hidden = true;
    }
    if (input && typeof input.removeAttribute === 'function') input.removeAttribute('aria-invalid');
  }
}

// 兼容旧调用：仅设置前缀字段错误
function setPrefixFieldError(message) {
  setFieldError('app-prefix', 'app-prefix-error', message);
}

function clearAppFormErrors() {
  for (const [fieldId, errorId] of APP_FORM_FIELDS) setFieldError(fieldId, errorId, '');
}

function closestDetails(node) {
  if (!node) return null;
  const isDetails = String(node.tagName || '').toUpperCase() === 'DETAILS';
  let current = isDetails ? node.parentElement || node.parentNode || null : node;
  if (!current) return null;
  if (typeof current.closest === 'function') {
    try {
      const found = current.closest('details');
      if (found && found !== node) return found;
    } catch {
      // 忽略异常选择器/非 DOM 节点
    }
  }
  while (current) {
    if (String(current.tagName || '').toUpperCase() === 'DETAILS') return current;
    current = current.parentElement || current.parentNode || null;
  }
  return null;
}

function focusFirstInvalid(fieldIds) {
  for (const id of fieldIds) {
    if (!id) continue;
    const input = $(id);
    if (!input || typeof input.focus !== 'function') continue;
    // 自定义域名/路径前缀位于折叠的 <details> 内：先展开再聚焦，保证行内错误可见
    let details = closestDetails(input);
    const seen = new Set();
    while (details && !seen.has(details)) {
      seen.add(details);
      if (details.open !== true) details.open = true;
      details = closestDetails(details);
    }
    input.focus();
    if (typeof input.scrollIntoView === 'function') {
      try {
        input.scrollIntoView({ block: 'center', behavior: 'smooth' });
      } catch {
        try { input.scrollIntoView(); } catch { /* 忽略滚动失败 */ }
      }
    }
    return true;
  }
  return false;
}

function reportFieldError({ fieldIds, errorId, message, step = '添加应用', context = null }) {
  const fieldId = Array.isArray(fieldIds) ? fieldIds[0] : fieldIds;
  setFieldError(fieldId, errorId, message);
  appendLog(step, 'error', message, context);
  showToast(message, 'err');
  focusFirstInvalid(fieldIds);
}

// 编辑 legacy 应用时显示只读历史字段提示（不自动迁移；迁移需用户显式填写自定义域名）
function renderLegacyFieldHint(app) {
  const el = $('app-legacy-hint');
  if (!el) return;
  const hasCustomDomain = !!(app && String(app.customDomain || '').trim());
  const fields = hasCustomDomain
    ? []
    : LEGACY_APP_FIELD_NAMES.map((key) => {
        const value = app && app[key];
        const text = value === null || value === undefined ? '' : String(value).trim();
        return text ? `${key}=${text}` : '';
      }).filter(Boolean);
  if (fields.length === 0) {
    el.textContent = '';
    el.hidden = true;
    return;
  }
  el.textContent = `检测到历史字段 ${fields.join('、')}；如需迁移，请在自定义域名中填写后保存`;
  el.hidden = false;
}

function clearAppFormHints() {
  clearAppFormErrors();
  const legacyHint = $('app-legacy-hint');
  if (legacyHint) {
    legacyHint.textContent = '';
    legacyHint.hidden = true;
  }
}

// 侧边抽屉：openDrawer/closeDrawer 供 apps.js / existing.js / 后续模块复用
// 当前抽屉应用 id 与诊断请求序号：切换应用/关闭抽屉后丢弃过期诊断响应
let currentDrawerAppId = '';
let diagnoseRequestSeq = 0;

export function openDrawer() {
  const drawer = $('drawer');
  const backdrop = $('drawer-backdrop');
  if (!drawer || !backdrop) return;
  drawer.hidden = false;
  backdrop.hidden = false;
  // 强制 reflow 触发动画
  drawer.offsetHeight; // eslint-disable-line no-unused-expressions
  backdrop.offsetHeight;
  requestAnimationFrame(() => {
    drawer.classList.add('open');
    backdrop.classList.add('open');
    document.body.classList.add('drawer-open');
  });
}
export function closeDrawer() {
  // 清除抽屉归属应用并使在途诊断响应失效，避免旧结果写入后续打开的其它应用抽屉
  currentDrawerAppId = '';
  diagnoseRequestSeq += 1;
  const drawer = $('drawer');
  const backdrop = $('drawer-backdrop');
  if (!drawer || !backdrop) return;
  drawer.classList.remove('open');
  backdrop.classList.remove('open');
  document.body.classList.remove('drawer-open');
  setTimeout(() => {
    drawer.hidden = true;
    backdrop.hidden = true;
  }, 250);
}
export function isDrawerOpen() {
  return !!$('drawer')?.classList.contains('open');
}

// 路径前缀门控：仅 config.features.luckyLocationPath=true 时可编辑
function syncPathPrefixGate() {
  const input = $('app-path-prefix');
  const hint = $('app-path-prefix-hint');
  const gateOn = state.config?.features?.luckyLocationPath === true;
  if (input) {
    input.disabled = !gateOn;
    input.title = gateOn
      ? '按路径前缀匹配（Lucky 路径匹配实测开启）'
      : '路径前缀需 Lucky 路径匹配实测后开启（config.features.luckyLocationPath=true）';
  }
  if (hint) hint.hidden = gateOn;
}

// 应用状态文本 + 图标
const APP_STATUS_TEXT = { live: '已就绪', building: '部署中', failed: '失败', pending: '待同步' };
const APP_STATUS_ICON = { live: 'check-circle-2', building: 'loader-circle', failed: 'x-circle', pending: 'circle-dashed' };

// 批量操作：选中集合与分组折叠状态（模块级，跨 renderApps 保留）
const selectedAppIds = new Set();
const collapsedGroups = new Set();
// 重测进行中的应用 id：期间禁用卡片重测按钮并显示「检测中…」
const recheckingAppIds = new Set();
const UNGROUPED_GROUP = '未分组';
const BATCH_PATCH_LABELS = { group: '分组', luckyEnabled: 'Lucky 反代', esaEnabled: 'ESA 加速', webAuth: '网页认证' };
// 部署进行中标记（所有部署入口共享）与当前未决预演弹窗
let deployInFlight = false;
let pendingDeployPlan = null;
// 部署后回滚（F6）：待回滚的部署前快照、回滚请求进行中标记、按钮绑定标记
let pendingRollbackSnapshot = '';
let rollbackInFlight = false;
let rollbackBound = false;

// 应用分组名：空 group 统一归入「未分组」
function groupNameOf(app) {
  const raw = (app?.group || '').trim();
  return raw || UNGROUPED_GROUP;
}

// 当前搜索 / 分组筛选后的可见应用（搜索字段与旧版保持一致）
function visibleAppsOf() {
  const apps = state.config?.apps || [];
  const root = getRootDomain(state.config);
  const search = ($('app-search')?.value || '').trim().toLowerCase();
  const group = ($('app-group-filter')?.value || '').trim();
  return apps.filter((app) => {
    if (group && (app.group || '').trim() !== group) return false;
    if (!search) return true;
    const hay = [app.name, app.prefix, app.target, app.group, app.customDomain, nasDomainFor(app, root), cdnDomainFor(app, root)]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return hay.includes(search);
  });
}

// 当前筛选可见且所在分组未折叠的可选应用（全选/取消只作用于这些应用）
function selectableAppsOf() {
  return visibleAppsOf().filter((app) => !collapsedGroups.has(groupNameOf(app)));
}

function hiddenSelectedIds() {
  const selectable = new Set(selectableAppsOf().map((app) => app.id));
  return [...selectedAppIds].filter((id) => !selectable.has(id));
}

// 按配置顺序返回已选应用 id，并清理不存在的 id
function selectedAppIdsInOrder() {
  const apps = state.config?.apps || [];
  const known = new Set(apps.map((app) => app.id));
  for (const id of [...selectedAppIds]) {
    if (!known.has(id)) selectedAppIds.delete(id);
  }
  return apps.filter((app) => selectedAppIds.has(app.id)).map((app) => app.id);
}

// 同步批量操作栏：显示/隐藏、已选数量、隐藏选中提示、全选复选框（含半选）状态
function syncBatchUi() {
  const apps = state.config?.apps || [];
  const known = new Set(apps.map((app) => app.id));
  for (const id of [...selectedAppIds]) {
    if (!known.has(id)) selectedAppIds.delete(id);
  }
  const count = selectedAppIds.size;
  const hidden = hiddenSelectedIds();
  const bar = $('app-batch-bar');
  if (bar) bar.hidden = count === 0;
  const countEl = $('app-batch-count');
  if (countEl) {
    countEl.textContent = count === 0
      ? '已选 0 个应用'
      : `已选 ${count} 个应用${hidden.length > 0 ? `（其中 ${hidden.length} 个在当前筛选或折叠分组外）` : ''}`;
  }
  const clearHidden = $('batch-clear-hidden');
  if (clearHidden) clearHidden.hidden = hidden.length === 0;
  const selectable = selectableAppsOf();
  const selectableSelected = selectable.filter((app) => selectedAppIds.has(app.id)).length;
  const selectAll = $('app-select-all');
  if (selectAll) {
    selectAll.checked = selectable.length > 0 && selectableSelected === selectable.length;
    selectAll.indeterminate = selectableSelected > 0 && selectableSelected < selectable.length;
    selectAll.disabled = selectable.length === 0;
  }
  syncBatchPatchValueOptions();
}

// 单个应用卡片：保留旧结构与卡片内按钮，头部新增批量选择复选框
function renderAppCard(app, root, idx) {
  const status = app.status || 'pending';
  const isError = status === 'failed' || (app.lastError && (status === 'building' || status === 'pending'));
  const nas = nasDomainFor(app, root);
  const cdn = cdnDomainFor(app, root);
  const showDomain = cdn || nas || app.target || '—';
  const statusText = APP_STATUS_TEXT[status] || APP_STATUS_TEXT.pending;
  const selected = selectedAppIds.has(app.id);
  const rechecking = recheckingAppIds.has(app.id);
  return `
    <div class="app-card status-${status}${isError ? ' has-error' : ''}${selected ? ' is-selected' : ''}" data-app-id="${escapeHtml(app.id)}" style="animation-delay:${idx * 50}ms" role="button" tabindex="0" title="点击查看详情">
      <div class="app-card-head">
        <input class="app-card-select" type="checkbox" data-select-id="${escapeHtml(app.id)}"${selected ? ' checked' : ''} title="选择应用" aria-label="选择应用" />
        <h3 class="app-card-name">
          <span class="app-card-name-dot"></span>
          <span>${escapeHtml(app.name || app.prefix || '(未命名)')}</span>
        </h3>
        <span class="app-card-status-badge ${status}"><i data-lucide="${APP_STATUS_ICON[status] || APP_STATUS_ICON.pending}"></i>${statusText}</span>
      </div>
      <div class="app-card-domain" title="${escapeHtml(showDomain)}">${escapeHtml(showDomain)}</div>
      ${app.lastError ? `<div class="app-card-error"><i data-lucide="alert-circle"></i>${escapeHtml(app.lastError)}</div>` : ''}
      <div class="app-card-foot">
        <button type="button" class="app-card-retest" data-card-action="retest" data-id="${escapeHtml(app.id)}" title="重新探测 cdn 可达性"${rechecking ? ' disabled' : ''}>
          <i data-lucide="${rechecking ? 'loader-circle' : 'refresh-cw'}"></i><span>${rechecking ? '检测中…' : '重试'}</span>
        </button>
        <button type="button" class="app-card-menu" data-card-action="menu" data-id="${escapeHtml(app.id)}" title="更多操作" aria-label="更多操作">
          <i data-lucide="more-horizontal"></i>
        </button>
      </div>
    </div>`;
}

export function renderApps() {
  const apps = state.config?.apps || [];
  const root = getRootDomain(state.config);
  syncPathPrefixGate();
  const group = $('app-group-filter')?.value || '';

  // 分组下拉选项（保留当前选择）
  const filter = $('app-group-filter');
  if (filter) {
    const current = filter.value;
    const groups = [...new Set(apps.map((a) => (a.group || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
    filter.innerHTML = '<option value="">全部分组</option>' + groups.map((g) => `<option value="${escapeHtml(g)}">${escapeHtml(g)}</option>`).join('');
    filter.value = current;
  }

  // 选中集合只保留仍存在的应用 id
  const known = new Set(apps.map((app) => app.id));
  for (const id of [...selectedAppIds]) {
    if (!known.has(id)) selectedAppIds.delete(id);
  }

  const visible = visibleAppsOf();
  $('app-count').textContent = apps.length > 0 && visible.length !== apps.length ? `${visible.length}/${apps.length} 个` : `${apps.length} 个`;
  const grid = $('app-cards');
  if (!grid) return;
  if (visible.length === 0) {
    grid.innerHTML = `
      <div class="empty-state" style="grid-column: 1 / -1;">
        <i data-lucide="${apps.length === 0 ? 'inbox' : 'search-x'}"></i>
        <span>${apps.length === 0 ? '还没有应用，先在上方添加一个域名。' : '没有匹配的应用，换个关键词或分组试试。'}</span>
      </div>`;
    syncBatchUi();
    refreshIcons();
    return;
  }

  // 按分组分区：有名称的组按 zh-CN 排序，「未分组」置末
  const byGroup = new Map();
  for (const app of visible) {
    const name = groupNameOf(app);
    if (!byGroup.has(name)) byGroup.set(name, []);
    byGroup.get(name).push(app);
  }
  const groupNames = [...byGroup.keys()]
    .filter((name) => name !== UNGROUPED_GROUP)
    .sort((a, b) => a.localeCompare(b, 'zh-CN'));
  if (byGroup.has(UNGROUPED_GROUP)) groupNames.push(UNGROUPED_GROUP);

  grid.innerHTML = groupNames
    .map((groupName) => {
      const list = byGroup.get(groupName) || [];
      const collapsed = collapsedGroups.has(groupName);
      const readyCount = list.filter((app) => (app.status || 'pending') === 'live').length;
      // 仅 failed 计入异常；building / pending 单列，避免把检测中/待检测误判为异常
      const abnormalCount = list.filter((app) => (app.status || 'pending') === 'failed').length;
      const buildingCount = list.filter((app) => (app.status || 'pending') === 'building').length;
      const pendingCount = list.filter((app) => !APP_STATUS_TEXT[app.status || 'pending'] || (app.status || 'pending') === 'pending').length;
      let groupHealthText = `已就绪 ${readyCount} · 异常 ${abnormalCount}`;
      if (buildingCount > 0) groupHealthText += ` · 检测中 ${buildingCount}`;
      if (pendingCount > 0) groupHealthText += ` · 待同步 ${pendingCount}`;
      const cardsHtml = list.map((app, idx) => renderAppCard(app, root, idx)).join('');
      return `
        <section class="app-group-section" data-group="${escapeHtml(groupName)}">
          <button type="button" class="app-group-head" data-group-toggle="${escapeHtml(groupName)}" aria-expanded="${collapsed ? 'false' : 'true'}" title="${collapsed ? '展开分组' : '折叠分组'}">
            <i data-lucide="${collapsed ? 'chevron-right' : 'chevron-down'}"></i>
            <span class="app-group-name">${escapeHtml(groupName)}</span>
            <span class="app-group-count">${list.length}</span>
            <span class="app-group-health">${groupHealthText}</span>
          </button>
          <div class="app-group-cards"${collapsed ? ' hidden' : ''}>${cardsHtml}</div>
        </section>`;
    })
    .join('');
  syncBatchUi();
  refreshIcons();
}

/* ---------- 应用模板 / 预设 ---------- */

const DEFAULT_TARGET_PLACEHOLDER = '192.168.1.5:8080';

function allPresets() {
  const presets = state.presets && typeof state.presets === 'object' ? state.presets : {};
  return {
    builtin: Array.isArray(presets.builtin) ? presets.builtin : [],
    custom: Array.isArray(presets.custom) ? presets.custom : [],
  };
}

export function findPreset(id) {
  const key = String(id || '');
  if (!key) return null;
  const { builtin, custom } = allPresets();
  return [...builtin, ...custom].find((preset) => preset && String(preset.id) === key) || null;
}

// 渲染预设下拉选项（内置预设 + 自定义模板），动态文本一律 escapeHtml
export function renderPresetOptions() {
  const select = $('app-preset-select');
  if (!select) return;
  const { builtin, custom } = allPresets();
  const current = select.value || '';
  const optionsOf = (list) =>
    list
      .filter((preset) => preset && preset.id)
      .map(
        (preset) =>
          `<option value="${escapeHtml(preset.id)}">${escapeHtml(preset.name || preset.id)}</option>`,
      )
      .join('');
  let html = '<option value="">选择预设…</option>';
  if (builtin.length > 0) {
    html += `<optgroup label="内置预设">${optionsOf(builtin)}</optgroup>`;
  }
  if (custom.length > 0) {
    html += `<optgroup label="自定义模板">${optionsOf(custom)}</optgroup>`;
  }
  select.innerHTML = html;
  if (current && findPreset(current)) {
    select.value = current;
  } else {
    select.value = '';
  }
}

// 从服务端加载预设与自定义模板；失败时保留已有缓存，不阻断页面
export async function loadPresets() {
  try {
    const data = await api.listPresets();
    state.presets = {
      builtin: Array.isArray(data.builtin) ? data.builtin : [],
      custom: Array.isArray(data.custom) ? data.custom : [],
    };
  } catch {
    if (!state.presets || typeof state.presets !== 'object') {
      state.presets = { builtin: [], custom: [] };
    }
  }
  renderPresetOptions();
  return state.presets;
}

// 选择预设只预填分组 / 开关 / 路径前缀与 target placeholder，不清空已填的 name/prefix/target
export function applyPreset(preset) {
  if (!preset || typeof preset !== 'object') return false;
  const groupEl = $('app-group');
  if (groupEl) groupEl.value = typeof preset.group === 'string' ? preset.group : '';
  const luckyEl = $('app-lucky-enabled');
  if (luckyEl) luckyEl.checked = preset.luckyEnabled === true;
  const esaEl = $('app-esa-enabled');
  if (esaEl) esaEl.checked = preset.esaEnabled === true;
  const authEl = $('app-web-auth');
  if (authEl) authEl.checked = preset.webAuth === true;
  const pathEl = $('app-path-prefix');
  if (pathEl) pathEl.value = typeof preset.pathPrefix === 'string' ? preset.pathPrefix : '';
  const targetEl = $('app-target');
  if (targetEl) {
    targetEl.placeholder =
      typeof preset.targetHint === 'string' && preset.targetHint
        ? preset.targetHint
        : DEFAULT_TARGET_PLACEHOLDER;
  }
  // G5：模板带 customDomain 时一并带出（旧模板无此字段则清空，避免沿用上一个模板的域名）
  const customDomainEl = $('app-custom-domain');
  if (customDomainEl) {
    customDomainEl.value = typeof preset.customDomain === 'string' ? preset.customDomain : '';
  }
  return true;
}

// 另存为模板：promptDialog 输入名称，收集当前表单模板字段并调用 api.saveTemplate
export async function saveTemplateFromForm() {
  const nameInput = await promptDialog({
    title: '另存为模板',
    message: '输入模板名称（最多 60 个字符），将当前表单的分组、开关、路径前缀与目标地址保存为自定义模板。',
    placeholder: '模板名称',
    okLabel: '保存',
  });
  if (nameInput === null || nameInput === undefined) return null;
  const name = String(nameInput).trim();
  if (!name) {
    showToast('模板名称不能为空', 'err');
    return null;
  }
  if (name.length > 60) {
    showToast('模板名称不能超过 60 个字符', 'err');
    return null;
  }
  const customDomainRaw = ($('app-custom-domain')?.value || '').trim().toLowerCase().replace(/\.+$/, '');
  if (customDomainRaw) {
    const domainPattern = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/;
    if (customDomainRaw.startsWith('*.') || !domainPattern.test(customDomainRaw)) {
      appendLog('应用模板', 'error', `自定义域名格式错误：${customDomainRaw}`, { 自定义域名: customDomainRaw });
      showToast(`自定义域名格式错误：${customDomainRaw}`, 'err');
      return null;
    }
  }
  const targetValue = ($('app-target')?.value || '').trim();
  const pathPrefixRaw = ($('app-path-prefix')?.value || '').trim();
  const payload = {
    name,
    group: ($('app-group')?.value || '').trim(),
    luckyEnabled: $('app-lucky-enabled')?.checked === true,
    esaEnabled: $('app-esa-enabled')?.checked === true,
    webAuth: $('app-web-auth')?.checked === true,
    pathPrefix: pathPrefixRaw ? pathPrefixRaw.replace(/\/+$/, '') : '',
    customDomain: customDomainRaw,
  };
  if (targetValue && targetValue.length <= 120) payload.targetHint = targetValue;
  try {
    const data = await api.saveTemplate(payload);
    const template = data.template || {};
    const custom = Array.isArray(data.templates)
      ? data.templates
      : [...((state.presets && state.presets.custom) || []), template];
    state.presets = { ...(state.presets || {}), custom };
    renderPresetOptions();
    const select = $('app-preset-select');
    if (select && template.id) select.value = String(template.id);
    appendLog('应用模板', 'ok', `已保存模板「${template.name || name}」`);
    showToast(`模板「${template.name || name}」已保存`, 'ok');
    return template;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    appendLog('应用模板', 'error', `保存模板失败：${message}`);
    showToast(`保存模板失败：${message}`, 'err');
    return null;
  }
}

/* G5：自定义模板管理界面（列表 / 新建 / 编辑 / 删除 / 导入导出，含 customDomain） */

const TEMPLATE_DOMAIN_RE = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/;
const TEMPLATE_PATH_PREFIX_RE = /^\/[A-Za-z0-9._~-]+$/;
let templateEditingId = '';
let templatesModalBound = false;

function normalizeTemplateDomain(value) {
  return String(value === undefined || value === null ? '' : value)
    .trim()
    .toLowerCase()
    .replace(/\.+$/, '');
}

function validateTemplateDomain(domain) {
  if (!domain) return '';
  if (domain.startsWith('*.') || !TEMPLATE_DOMAIN_RE.test(domain)) {
    return `自定义域名格式错误：${domain}`;
  }
  return '';
}

function normalizeTemplatePathPrefix(value) {
  const raw = String(value === undefined || value === null ? '' : value).trim();
  return raw ? raw.replace(/\/+$/, '') : '';
}

function isBuiltinTemplateId(id) {
  const key = String(id === undefined || id === null ? '' : id);
  if (!key) return false;
  return allPresets().builtin.some((preset) => preset && String(preset.id) === key);
}

function setTemplateStatus(text, tone = '') {
  const el = $('template-status');
  if (!el) return;
  el.textContent = text || '';
  if (el.classList && typeof el.classList.remove === 'function') {
    el.classList.remove('error', 'ok', 'warn');
    if (tone) el.classList.add(tone);
  }
}

function templateMetaHtml(tpl) {
  const t = tpl && typeof tpl === 'object' ? tpl : {};
  const parts = [];
  if (t.group) parts.push(`分组：${escapeHtml(t.group)}`);
  parts.push(`反代：${t.luckyEnabled !== false ? '开' : '关'}`);
  parts.push(`加速：${t.esaEnabled === true ? '开' : '关'}`);
  parts.push(`网页认证：${t.webAuth === true ? '开' : '关'}`);
  if (t.pathPrefix) parts.push(`路径前缀：${escapeHtml(t.pathPrefix)}`);
  if (t.targetHint) parts.push(`目标提示：${escapeHtml(t.targetHint)}`);
  if (t.customDomain) parts.push(`自定义域名：${escapeHtml(t.customDomain)}`);
  return `<div class="template-item-meta">${parts.map((part) => `<span class="template-meta-item">${part}</span>`).join('')}</div>`;
}

function renderBuiltinTemplateItem(tpl) {
  const t = tpl && typeof tpl === 'object' ? tpl : {};
  const id = t.id === undefined || t.id === null ? '' : String(t.id);
  const name = t.name ? String(t.name) : id;
  return `
    <div class="template-item builtin read-only" data-template-id="${escapeHtml(id)}" data-builtin="1">
      <div class="template-item-head">
        <strong class="template-item-name">${escapeHtml(name)}</strong>
        <span class="template-item-badge">内置预设 · 只读</span>
      </div>
      ${templateMetaHtml(t)}
      <div class="template-item-actions">
        <span class="template-readonly-hint"><i data-lucide="lock"></i>只读</span>
      </div>
    </div>`;
}

function renderCustomTemplateItem(tpl) {
  const t = tpl && typeof tpl === 'object' ? tpl : {};
  const id = t.id === undefined || t.id === null ? '' : String(t.id);
  const name = t.name ? String(t.name) : id;
  return `
    <div class="template-item custom" data-template-id="${escapeHtml(id)}">
      <div class="template-item-head">
        <strong class="template-item-name">${escapeHtml(name)}</strong>
        <span class="badge muted">自定义模板</span>
      </div>
      ${templateMetaHtml(t)}
      <div class="template-item-actions">
        <button type="button" class="btn btn-ghost btn-sm" data-template-edit="${escapeHtml(id)}">
          <i data-lucide="pencil"></i><span>编辑</span>
        </button>
        <button type="button" class="btn btn-danger btn-sm" data-template-delete="${escapeHtml(id)}">
          <i data-lucide="trash-2"></i><span>删除</span>
        </button>
      </div>
    </div>`;
}

export function renderTemplatesModal() {
  const listEl = $('templates-list');
  if (!listEl) return false;
  const { builtin, custom } = allPresets();
  const builtinHtml = builtin.length
    ? builtin.map(renderBuiltinTemplateItem).join('')
    : '<div class="empty-state templates-empty"><span>暂无内置预设。</span></div>';
  const customHtml = custom.length
    ? custom.map(renderCustomTemplateItem).join('')
    : '<div class="empty-state templates-empty"><span>暂无自定义模板，点击「新建自定义模板」创建。</span></div>';
  listEl.innerHTML = `
    <section class="templates-section" data-template-section="builtin">
      <h4 class="templates-section-title">
        <span><i data-lucide="lock"></i>内置预设</span>
        <span class="templates-section-hint">只读 · 不可编辑 / 删除</span>
      </h4>
      <div class="templates-items">${builtinHtml}</div>
    </section>
    <section class="templates-section" data-template-section="custom">
      <h4 class="templates-section-title">
        <span><i data-lucide="bookmark"></i>自定义模板</span>
        <span class="templates-section-hint">${custom.length} 个</span>
      </h4>
      <div class="templates-items">${customHtml}</div>
    </section>`;
  refreshIcons();
  return true;
}

export function openTemplatesModal() {
  const modal = $('templates-modal');
  if (!modal) return false;
  if (modal.classList && typeof modal.classList.remove === 'function') modal.classList.remove('hidden');
  modal.hidden = false;
  const editor = $('template-editor');
  if (editor) editor.hidden = true;
  const importBox = $('template-import-box');
  if (importBox) importBox.hidden = true;
  setTemplateStatus('');
  renderTemplatesModal();
  refreshIcons();
  return true;
}

export function closeTemplatesModal() {
  const modal = $('templates-modal');
  if (!modal) return false;
  if (modal.classList && typeof modal.classList.add === 'function') modal.classList.add('hidden');
  modal.hidden = true;
  return true;
}

export function openTemplateEditor(template = null) {
  if (template && template.id && isBuiltinTemplateId(template.id)) {
    const message = '内置预设为只读，不能编辑';
    setTemplateStatus(message, 'error');
    showToast(message, 'warn');
    return false;
  }
  const editor = $('template-editor');
  if (!editor) return false;
  const isEdit = Boolean(template && template.id);
  templateEditingId = isEdit ? String(template.id) : '';
  editor.hidden = false;
  const titleEl = $('template-editor-title');
  if (titleEl) titleEl.textContent = isEdit ? '编辑自定义模板' : '新建自定义模板';
  const idInput = $('template-editing-id');
  if (idInput) idInput.value = templateEditingId;
  const nameEl = $('template-name');
  if (nameEl) nameEl.value = template && template.name ? String(template.name) : '';
  const groupEl = $('template-group');
  if (groupEl) groupEl.value = template && template.group ? String(template.group) : '';
  const luckyEl = $('template-lucky-enabled');
  if (luckyEl) luckyEl.checked = template ? template.luckyEnabled !== false : true;
  const esaEl = $('template-esa-enabled');
  if (esaEl) esaEl.checked = template ? template.esaEnabled === true : true;
  const authEl = $('template-web-auth');
  if (authEl) authEl.checked = template ? template.webAuth === true : false;
  const pathEl = $('template-path-prefix');
  if (pathEl) pathEl.value = template && template.pathPrefix ? String(template.pathPrefix) : '';
  const hintEl = $('template-target-hint');
  if (hintEl) hintEl.value = template && template.targetHint ? String(template.targetHint) : '';
  const domainEl = $('template-custom-domain');
  if (domainEl) domainEl.value = template && template.customDomain ? String(template.customDomain) : '';
  setTemplateStatus('');
  return true;
}

export function editTemplateById(id) {
  const key = String(id === undefined || id === null ? '' : id);
  if (!key) return false;
  if (isBuiltinTemplateId(key)) {
    const message = '内置预设为只读，不能编辑';
    setTemplateStatus(message, 'error');
    showToast(message, 'warn');
    return false;
  }
  const template = allPresets().custom.find((item) => item && String(item.id) === key);
  if (!template) {
    const message = '找不到要编辑的模板';
    setTemplateStatus(message, 'error');
    showToast(message, 'err');
    return false;
  }
  return openTemplateEditor(template);
}

export function collectTemplateEditor() {
  const targetHintRaw = ($('template-target-hint')?.value || '').trim();
  return {
    name: ($('template-name')?.value || '').trim(),
    group: ($('template-group')?.value || '').trim(),
    luckyEnabled: $('template-lucky-enabled')?.checked === true,
    esaEnabled: $('template-esa-enabled')?.checked === true,
    webAuth: $('template-web-auth')?.checked === true,
    pathPrefix: normalizeTemplatePathPrefix($('template-path-prefix')?.value),
    targetHint: targetHintRaw,
    customDomain: normalizeTemplateDomain($('template-custom-domain')?.value),
  };
}

export function validateTemplatePayload(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const name = String(p.name || '').trim();
  if (!name) return '模板名称不能为空';
  if (name.length > 60) return '模板名称不能超过 60 个字符';
  if (p.targetHint && String(p.targetHint).length > 120) return '目标地址提示不能超过 120 个字符';
  const prefix = normalizeTemplatePathPrefix(p.pathPrefix);
  if (prefix && !TEMPLATE_PATH_PREFIX_RE.test(prefix)) {
    return `路径前缀格式错误：${prefix}（需以 / 开头，仅允许字母、数字、. _ ~ -）`;
  }
  const domain = normalizeTemplateDomain(p.customDomain);
  const domainError = validateTemplateDomain(domain);
  if (domainError) return domainError;
  return '';
}

function applyTemplateMutationState(data, { mode = 'append', id = '', template = null } = {}) {
  const current = allPresets();
  const key = String(id || (template && template.id) || '');
  let custom;
  if (data && Array.isArray(data.custom)) {
    custom = data.custom.slice();
  } else if (data && Array.isArray(data.templates)) {
    custom = data.templates.slice();
  } else {
    custom = current.custom.slice();
    const idx = key ? custom.findIndex((item) => item && String(item.id) === key) : -1;
    if (mode === 'delete') {
      if (key) custom = custom.filter((item) => !item || String(item.id) !== key);
    } else if (mode === 'replace') {
      if (idx >= 0) custom[idx] = template;
      else if (template && template.id) custom.push(template);
    } else if (template && template.id) {
      custom.push(template);
    }
  }
  state.presets = {
    ...(state.presets && typeof state.presets === 'object' ? state.presets : {}),
    builtin: data && Array.isArray(data.builtin) ? data.builtin : current.builtin,
    custom,
  };
}

export async function saveTemplateEditor() {
  const saveBtn = $('template-save');
  const payload = collectTemplateEditor();
  const validation = validateTemplatePayload(payload);
  if (validation) {
    setTemplateStatus(validation, 'error');
    showToast(validation, 'err');
    return null;
  }
  const idInput = $('template-editing-id');
  const editingId = templateEditingId || (idInput && idInput.value ? String(idInput.value).trim() : '');
  if (editingId && isBuiltinTemplateId(editingId)) {
    const message = '内置预设为只读，不能编辑';
    setTemplateStatus(message, 'error');
    showToast(message, 'warn');
    return null;
  }
  if (saveBtn) saveBtn.disabled = true;
  setTemplateStatus('正在保存模板…', '');
  try {
    const data = editingId ? await api.updateTemplate(editingId, payload) : await api.saveTemplate(payload);
    const template =
      data && data.template && typeof data.template === 'object'
        ? data.template
        : { id: editingId, ...payload };
    applyTemplateMutationState(data, {
      mode: editingId ? 'replace' : 'append',
      id: editingId || template.id,
      template,
    });
    const savedId = template.id ? String(template.id) : editingId;
    templateEditingId = savedId;
    if (idInput) idInput.value = savedId;
    const titleEl = $('template-editor-title');
    if (titleEl && savedId) titleEl.textContent = '编辑自定义模板';
    renderPresetOptions();
    const select = $('app-preset-select');
    if (select && savedId) select.value = savedId;
    renderTemplatesModal();
    const displayName = template.name || payload.name;
    setTemplateStatus(`模板「${displayName}」已保存`, 'ok');
    appendLog('应用模板', 'ok', `已保存模板「${displayName}」`);
    showToast(`模板「${displayName}」已保存`, 'ok');
    return template;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    setTemplateStatus(`保存失败：${message}`, 'error');
    appendLog('应用模板', 'error', `保存模板失败：${message}`);
    showToast(`保存模板失败：${message}`, 'err');
    return null;
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

export async function deleteTemplateById(id) {
  const key = String(id === undefined || id === null ? '' : id);
  if (!key) return null;
  if (isBuiltinTemplateId(key)) {
    const message = '内置预设为只读，不能删除';
    setTemplateStatus(message, 'error');
    showToast(message, 'warn');
    return null;
  }
  const template = allPresets().custom.find((item) => item && String(item.id) === key);
  if (!template) {
    const message = '找不到要删除的模板';
    setTemplateStatus(message, 'error');
    showToast(message, 'err');
    return null;
  }
  const displayName = template.name || key;
  const confirmed = await confirmDialog({
    title: '删除自定义模板',
    message: `确认删除自定义模板「${displayName}」？此操作不可撤销。`,
    okLabel: '删除',
    danger: true,
  });
  if (confirmed !== true) return null;
  try {
    const data = await api.deleteTemplate(key);
    applyTemplateMutationState(data, { mode: 'delete', id: key });
    renderPresetOptions();
    renderTemplatesModal();
    if (templateEditingId === key) {
      templateEditingId = '';
      const idInput = $('template-editing-id');
      if (idInput) idInput.value = '';
      const editor = $('template-editor');
      if (editor) editor.hidden = true;
    }
    setTemplateStatus(`模板「${displayName}」已删除`, 'ok');
    appendLog('应用模板', 'ok', `已删除模板「${displayName}」`);
    showToast(`模板「${displayName}」已删除`, 'ok');
    return data || { ok: true };
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    setTemplateStatus(`删除失败：${message}`, 'error');
    appendLog('应用模板', 'error', `删除模板失败：${message}`);
    showToast(`删除模板失败：${message}`, 'err');
    return null;
  }
}

function sanitizeTemplateForExport(tpl) {
  const t = tpl && typeof tpl === 'object' ? tpl : {};
  return {
    name: String(t.name || ''),
    group: String(t.group || ''),
    luckyEnabled: t.luckyEnabled !== false,
    esaEnabled: t.esaEnabled === true,
    webAuth: t.webAuth === true,
    pathPrefix: normalizeTemplatePathPrefix(t.pathPrefix),
    targetHint: String(t.targetHint || ''),
    customDomain: normalizeTemplateDomain(t.customDomain),
  };
}

export function buildTemplatesExport() {
  const { custom } = allPresets();
  return {
    schema: 'edgelink-templates/v1',
    templates: custom.filter((item) => item && typeof item === 'object').map(sanitizeTemplateForExport),
  };
}

export function exportTemplatesJson() {
  const payload = buildTemplatesExport();
  try {
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'edgelink-templates.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    appendLog('应用模板', 'ok', `已导出 ${payload.templates.length} 个自定义模板`);
    showToast(`已导出 ${payload.templates.length} 个模板`, 'ok');
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    appendLog('应用模板', 'error', `导出模板失败：${message}`);
    showToast(`导出模板失败：${message}`, 'err');
  }
  return payload;
}

export function parseTemplatesImportJson(text) {
  const raw = String(text === undefined || text === null ? '' : text).trim();
  if (!raw) throw new Error('模板 JSON 为空');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`模板 JSON 解析失败：${error && error.message ? error.message : String(error)}`);
  }
  let list = null;
  if (Array.isArray(parsed)) list = parsed;
  else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.templates)) list = parsed.templates;
  else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.custom)) list = parsed.custom;
  else if (parsed && typeof parsed === 'object' && typeof parsed.name === 'string') list = [parsed];
  if (!list) throw new Error('不支持的模板导入格式（应为模板数组或 { templates: [...] }）');
  return list.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('模板条目必须是 JSON 对象');
    }
    return {
      name: String(item.name === undefined || item.name === null ? '' : item.name).trim(),
      group: String(item.group === undefined || item.group === null ? '' : item.group).trim(),
      luckyEnabled: item.luckyEnabled === undefined ? true : item.luckyEnabled === true,
      esaEnabled: item.esaEnabled === true,
      webAuth: item.webAuth === true,
      pathPrefix: normalizeTemplatePathPrefix(item.pathPrefix),
      targetHint: String(item.targetHint === undefined || item.targetHint === null ? '' : item.targetHint).trim(),
      customDomain: normalizeTemplateDomain(item.customDomain),
    };
  });
}

export async function importTemplatesFromText(text) {
  let templates;
  try {
    templates = parseTemplatesImportJson(text);
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    setTemplateStatus(`导入失败：${message}`, 'error');
    showToast(`导入失败：${message}`, 'err');
    return { imported: 0, failed: [message], templates: [] };
  }
  if (templates.length === 0) {
    const message = '没有可导入的模板';
    setTemplateStatus(message, 'error');
    showToast(message, 'warn');
    return { imported: 0, failed: [message], templates: [] };
  }
  let imported = 0;
  const failed = [];
  const saved = [];
  setTemplateStatus('正在导入模板…', '');
  for (const payload of templates) {
    const validation = validateTemplatePayload(payload);
    if (validation) {
      failed.push(`${payload.name || '未命名模板'}：${validation}`);
      continue;
    }
    try {
      const data = await api.saveTemplate(payload);
      const template =
        data && data.template && typeof data.template === 'object' ? data.template : { ...payload };
      saved.push(template);
      applyTemplateMutationState(data, { mode: 'append', id: template.id, template });
      imported += 1;
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      failed.push(`${payload.name || '未命名模板'}：${message}`);
    }
  }
  renderPresetOptions();
  renderTemplatesModal();
  if (imported > 0) {
    const select = $('app-preset-select');
    const lastSaved = saved[saved.length - 1];
    if (select && lastSaved && lastSaved.id) select.value = String(lastSaved.id);
    const summary = failed.length
      ? `已导入 ${imported} 个模板，${failed.length} 个失败`
      : `已导入 ${imported} 个模板`;
    setTemplateStatus(summary, failed.length ? 'warn' : 'ok');
    appendLog('应用模板', 'ok', summary);
    showToast(summary, failed.length ? 'warn' : 'ok');
  } else {
    const message = failed.length ? `导入失败：${failed.join('；')}` : '导入失败';
    setTemplateStatus(message, 'error');
    showToast(message, 'err');
  }
  const importBox = $('template-import-box');
  if (importBox) importBox.hidden = true;
  const importText = $('template-import-text');
  if (importText) importText.value = '';
  return { imported, failed, templates: saved };
}

async function handleTemplatesImportFile(event) {
  const file = event && event.target && event.target.files ? event.target.files[0] : null;
  if (!file) return;
  try {
    const text = typeof file.text === 'function' ? await file.text() : '';
    const textarea = $('template-import-text');
    if (textarea) textarea.value = text;
    const box = $('template-import-box');
    if (box) box.hidden = false;
    setTemplateStatus(`已读取文件 ${file.name || ''}，确认后点击「确认导入」`, '');
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    setTemplateStatus(`读取文件失败：${message}`, 'error');
    showToast(`读取文件失败：${message}`, 'err');
  }
  if (event && event.target) event.target.value = '';
}

export function handleTemplatesListClick(event) {
  const target = event && event.target;
  if (!target || typeof target.closest !== 'function') return null;
  const editBtn = target.closest('[data-template-edit]');
  if (editBtn) {
    const id = editBtn.dataset ? editBtn.dataset.templateEdit : null;
    return editTemplateById(id);
  }
  const deleteBtn = target.closest('[data-template-delete]');
  if (deleteBtn) {
    const id = deleteBtn.dataset ? deleteBtn.dataset.templateDelete : null;
    return deleteTemplateById(id);
  }
  return null;
}

export function initTemplatesModal() {
  if (typeof document === 'undefined') return false;
  if (templatesModalBound) return false;
  templatesModalBound = true;
  const bind = (id, type, handler) => {
    const el = $(id);
    if (el && typeof el.addEventListener === 'function') el.addEventListener(type, handler);
  };
  bind('app-manage-templates', 'click', () => openTemplatesModal());
  bind('templates-close', 'click', () => closeTemplatesModal());
  const modal = $('templates-modal');
  if (modal && typeof modal.addEventListener === 'function') {
    modal.addEventListener('click', (event) => {
      const target = event && event.target;
      if (!target) return;
      if (target === modal || target.id === 'templates-modal') {
        closeTemplatesModal();
        return;
      }
      if (typeof target.closest === 'function' && target.closest('[data-close-templates]')) {
        closeTemplatesModal();
      }
    });
  }
  bind('templates-list', 'click', (event) => handleTemplatesListClick(event));
  bind('template-new', 'click', () => openTemplateEditor(null));
  bind('template-cancel-edit', 'click', () => {
    templateEditingId = '';
    const idInput = $('template-editing-id');
    if (idInput) idInput.value = '';
    const editor = $('template-editor');
    if (editor) editor.hidden = true;
    setTemplateStatus('');
  });
  bind('template-save', 'click', () => saveTemplateEditor());
  const form = $('template-editor');
  if (form && typeof form.addEventListener === 'function') {
    form.addEventListener('submit', (event) => {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      return saveTemplateEditor();
    });
  }
  bind('template-export', 'click', () => exportTemplatesJson());
  bind('template-import-btn', 'click', () => {
    const box = $('template-import-box');
    if (box) box.hidden = false;
    const textarea = $('template-import-text');
    if (textarea && typeof textarea.focus === 'function') textarea.focus();
  });
  bind('template-import-file', 'change', (event) => handleTemplatesImportFile(event));
  bind('template-import-confirm', 'click', () => {
    const textarea = $('template-import-text');
    return importTemplatesFromText(textarea ? textarea.value : '');
  });
  if (
    typeof document.addEventListener === 'function' &&
    document.__edgelinkTemplatesEscBound !== true
  ) {
    document.__edgelinkTemplatesEscBound = true;
    document.addEventListener('keydown', (event) => {
      if (!event || event.key !== 'Escape') return;
      const modalEl = $('templates-modal');
      if (!modalEl) return;
      const open =
        modalEl.hidden !== true &&
        !(modalEl.classList && typeof modalEl.classList.contains === 'function' && modalEl.classList.contains('hidden'));
      if (!open) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      closeTemplatesModal();
    });
  }
  return true;
}

// 重测轮询默认参数：后端首次探测在 10s 后触发，2s 轮询、最长 60s；测试可注入 sleep/fetchStatuses
const RECHECK_POLL_INTERVAL_MS = 2000;
const RECHECK_POLL_MAX_MS = 60000;

function recheckSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollRecheckTargets(targetIds, opts = {}) {
  const ids = Array.isArray(targetIds) ? targetIds.filter(Boolean) : [];
  if (ids.length === 0) return;
  const fetchStatuses =
    typeof opts.fetchStatuses === 'function'
      ? opts.fetchStatuses
      : async () => {
          const data = await api.fetchAppStatuses();
          return data && Array.isArray(data.items) ? data : { items: data?.statuses || [] };
        };
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : recheckSleep;
  const interval = Number(opts.pollIntervalMs) > 0 ? Number(opts.pollIntervalMs) : RECHECK_POLL_INTERVAL_MS;
  const maxMs = Number(opts.maxPollMs) >= 0 ? Number(opts.maxPollMs) : RECHECK_POLL_MAX_MS;
  const started = Date.now();
  const pending = new Set(ids.map(String));
  while (pending.size > 0) {
    if (Date.now() - started >= maxMs) break;
    await sleep(interval);
    if (Date.now() - started > maxMs) break;
    let statuses = [];
    try {
      const data = await fetchStatuses();
      statuses = Array.isArray(data?.items) ? data.items : Array.isArray(data?.statuses) ? data.statuses : [];
    } catch {
      break; // 轮询失败：保守退出，保留 building 状态由后端定时器继续推进
    }
    const known = new Set((state.config?.apps || []).map((app) => String(app.id)));
    for (const item of statuses) {
      if (!item) continue;
      const itemId = String(item.id ?? item.appId ?? '');
      if (!pending.has(itemId)) continue;
      if (item.status && item.status !== 'building') pending.delete(itemId);
    }
    if (applyAppStatuses(statuses)) {
      renderApps();
      Promise.resolve(refreshSummary()).catch(() => {});
    }
    for (const id of [...pending]) if (!known.has(id)) pending.delete(id);
  }
}

function toastRecheckResult(label, app, fallbackMessage) {
  if (app && app.status === 'failed') {
    const errMsg = app.lastError || fallbackMessage || '重新探测失败';
    appendLog('重新探测', 'error', `${label}：${errMsg}`);
    showToast(`${label}：${errMsg}`, 'err');
    return;
  }
  if (app && app.status === 'building') {
    appendLog('重新探测', 'ok', `${label}：${fallbackMessage}`);
    showToast(`${label}：探测仍在进行，稍后自动刷新状态`, 'ok');
    return;
  }
  appendLog('重新探测', 'ok', `${label}：${fallbackMessage}`);
  showToast(`${label}：${fallbackMessage}`, 'ok');
}

// 重新探测单个应用（命令面板/卡片重试共用；实际探测仍走 api.appRecheck）
export async function recheckApp(appId, opts = {}) {
  const id = String(appId === undefined || appId === null ? '' : appId);
  if (!id) return null;
  const app = (state.config?.apps || []).find((item) => item && String(item.id) === id) || null;
  const label = app ? app.name || app.prefix || id : id;
  if (recheckingAppIds.has(id)) return null;
  recheckingAppIds.add(id);
  renderApps();
  try {
    const data = await api.appRecheck(id);
    if (!data || data.ok === false) {
      const message = data && (data.error || data.message) ? String(data.error || data.message) : '重新探测失败';
      appendLog('重新探测', 'error', `${label}：${message}`);
      showToast(`${label}：${message}`, 'err');
      return data || { ok: false, error: message };
    }
    const target = (state.config?.apps || []).find((item) => item && String(item.id) === id);
    if (target) {
      target.status = 'building';
      target.lastError = '';
    }
    renderApps();
    Promise.resolve(refreshSummary()).catch(() => {});
    const message = data && (data.message || data.msg) ? String(data.message || data.msg) : '已重新探测';
    await pollRecheckTargets([id], opts);
    const latest = (state.config?.apps || []).find((item) => item && String(item.id) === id) || null;
    toastRecheckResult(label, latest, message);
    return data;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    appendLog('重新探测', 'error', `${label}：${message}`);
    showToast(`${label}：${message}`, 'err');
    return { ok: false, error: message };
  } finally {
    recheckingAppIds.delete(id);
    renderApps();
  }
}

// G6：应用卡片键盘可达性（委托 keydown；卡片 role=button tabindex=0，Enter/Space 打开抽屉）
export function handleAppCardKeydown(event, openFn = openAppDetailModal) {
  if (!event || typeof event !== 'object') return false;
  const key = event.key;
  if (key !== 'Enter' && key !== ' ' && key !== 'Spacebar') return false;
  const target = event.target;
  if (!target || typeof target.closest !== 'function') return false;
  if (typeof target.closest === 'function') {
    const interactive = target.closest(
      'button, input, a, select, textarea, [data-card-action], .app-card-select',
    );
    if (interactive) return false;
  }
  const card = target.closest('.app-card');
  if (!card) return false;
  const appId =
    card.dataset && card.dataset.appId !== undefined && card.dataset.appId !== null
      ? card.dataset.appId
      : typeof card.getAttribute === 'function'
        ? card.getAttribute('data-app-id')
        : null;
  if (!appId) return false;
  if (typeof event.preventDefault === 'function') event.preventDefault();
  if (typeof openFn === 'function') openFn(String(appId));
  return true;
}

export function initAppCardKeyboard(openFn = openAppDetailModal) {
  if (typeof document === 'undefined') return false;
  const container = $('app-cards');
  if (!container || typeof container.addEventListener !== 'function') return false;
  if (container.__edgelinkCardKeyBound === true) return false;
  container.__edgelinkCardKeyBound = true;
  container.addEventListener('keydown', (event) => handleAppCardKeydown(event, openFn));
  return true;
}

/* ---------- 单应用导出 / 导入 ---------- */

// 导出单应用为 edgelink-app-{prefix}.json 并触发浏览器下载（webAuth note 额外提示）
export async function exportAppFile(appId) {
  const app = (state.config?.apps || []).find((item) => item.id === appId);
  const fallbackPrefix = app?.prefix || appId || 'app';
  try {
    const data = await api.exportApp(appId);
    const exported = data && data.export;
    if (!exported || typeof exported !== 'object') {
      throw new Error('导出响应格式错误');
    }
    const prefix = exported.prefix || fallbackPrefix;
    const blob = new Blob([JSON.stringify(exported, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `edgelink-app-${prefix}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    appendLog('导出应用', 'ok', `已导出应用 ${prefix}`);
    showToast(`应用 ${prefix} 已导出`, 'ok');
    if (data.note) {
      appendLog('导出应用', 'warn', data.note);
      showToast(data.note, 'warn');
    }
    return exported;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    appendLog('导出应用', 'error', `导出失败：${message}`);
    showToast(`导出失败：${message}`, 'err');
    return null;
  }
}

// 解析导入 JSON：支持纯导出对象或 { app: 导出对象 }，schema 必须为 edgelink-app/v1
export function parseImportJson(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text || ''));
  } catch (error) {
    throw new Error(`JSON 解析失败：${error && error.message ? error.message : '格式错误'}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('不支持的导入格式：导入内容必须是 JSON 对象');
  }
  const wrapped =
    !Object.prototype.hasOwnProperty.call(parsed, 'schema') &&
    parsed.app &&
    typeof parsed.app === 'object' &&
    !Array.isArray(parsed.app);
  const app = wrapped ? parsed.app : parsed;
  if (!app || typeof app !== 'object' || Array.isArray(app) || app.schema !== 'edgelink-app/v1') {
    throw new Error('不支持的导入格式：schema 必须为 edgelink-app/v1');
  }
  return app;
}

// 纯函数：渲染导入预览（所有动态文本一律 escapeHtml）
export function renderImportPreview(app) {
  const src = app && typeof app === 'object' ? app : {};
  const onOff = (value) => (value ? '开' : '关');
  const rows = [
    ['名称', src.name || '（未命名）'],
    ['域名前缀', src.prefix || '—'],
    ['内网服务', src.target || '—'],
    ['分组', src.group || '—'],
    ['Lucky 反代', onOff(src.luckyEnabled !== false)],
    ['ESA 加速', onOff(src.esaEnabled !== false)],
    ['网页认证', onOff(src.webAuth === true)],
    src.customDomain ? ['自定义域名', src.customDomain] : null,
    src.pathPrefix ? ['路径前缀', src.pathPrefix] : null,
  ].filter(Boolean);
  return `<dl class="kv app-import-kv">${rows
    .map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`)
    .join('')}</dl>`;
}

// 读取 #app-import-text 并刷新预览区：解析失败时展示 escapeHtml 后的错误
export function refreshImportPreview() {
  const box = $('app-import-preview');
  if (!box) return null;
  const text = ($('app-import-text')?.value || '').trim();
  if (!text) {
    box.innerHTML =
      '<div class="hint app-import-hint">粘贴应用导出 JSON 或选择文件后显示预览</div>';
    return null;
  }
  try {
    const app = parseImportJson(text);
    box.innerHTML = renderImportPreview(app);
    refreshIcons();
    return app;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    box.innerHTML = `<div class="app-import-error"><i data-lucide="x-circle"></i><span>${escapeHtml(message)}</span></div>`;
    refreshIcons();
    return null;
  }
}

export function openImportModal() {
  const modal = $('app-import-modal');
  if (!modal) return;
  const text = $('app-import-text');
  if (text) text.value = '';
  const file = $('app-import-file');
  if (file) file.value = '';
  const preview = $('app-import-preview');
  if (preview) {
    preview.innerHTML =
      '<div class="hint app-import-hint">粘贴应用导出 JSON 或选择文件后显示预览</div>';
  }
  modal.classList.remove('hidden');
  refreshIcons();
  if (text && typeof text.focus === 'function') text.focus();
}

export function closeImportModal() {
  $('app-import-modal')?.classList.add('hidden');
}

// 确认导入：解析 JSON → confirmDialog 展示摘要 → api.importApp(app, { deploy: false })
export async function confirmImportApp() {
  const box = $('app-import-preview');
  const showError = (message) => {
    if (box) {
      box.innerHTML = `<div class="app-import-error"><i data-lucide="x-circle"></i><span>${escapeHtml(message)}</span></div>`;
    }
    refreshIcons();
  };
  const text = ($('app-import-text')?.value || '').trim();
  let app;
  try {
    app = parseImportJson(text);
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    showError(message);
    appendLog('导入应用', 'error', message);
    return null;
  }
  const onOff = (value) => (value ? '开' : '关');
  const summary = [
    `名称：${app.name || '（未命名）'}`,
    `前缀：${app.prefix || '（空）'}`,
    `目标：${app.target || '（空）'}`,
    `Lucky 反代：${onOff(app.luckyEnabled !== false)}`,
    `ESA 加速：${onOff(app.esaEnabled !== false)}`,
    `网页认证：${onOff(app.webAuth === true)}`,
  ].join('\n');
  const confirmed = await confirmDialog({
    title: '导入应用',
    message: `${summary}\n\n导入将创建新应用，不会覆盖已有应用。确认导入？`,
    okLabel: '导入',
  });
  if (!confirmed) return null;
  try {
    const data = await api.importApp(app, { deploy: false });
    if (data.config) setConfig(data.config);
    renderApps();
    const imported = data.app || app;
    appendLog('导入应用', 'ok', data.message || `应用 ${imported.prefix || ''} 已导入`);
    (data.warnings || []).forEach((field) => {
      appendLog('导入应用', 'warn', `已忽略未知字段：${field}`);
    });
    (data.logs || []).forEach((log) => {
      appendLog(
        '导入部署',
        log && log.status === 'error' ? 'error' : 'ok',
        `${log?.step}: ${log?.detail}`,
      );
    });
    closeImportModal();
    refreshIcons();
    showToast(`应用 ${imported.prefix || imported.name || ''} 已导入`, 'ok');
    return data;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    showError(message);
    appendLog('导入应用', 'error', message);
    showToast(`导入失败：${message}`, 'err');
    return null;
  }
}

// 编辑应用 PATCH 预览中的旧域名/旧记录清理项文案（纯文本，confirmDialog 以 textContent 渲染）
function patchCleanupLines(plan) {
  const lines = [];
  if (!plan || typeof plan !== 'object') return lines;
  const oldHost =
    plan.oldHost ||
    (typeof plan.willDeleteOldEsaDomain === 'string' ? plan.willDeleteOldEsaDomain : '');
  if (plan.willDeleteOldCdn || plan.willDeleteOldEsaDomain) {
    lines.push(oldHost ? `⚠️ 将删除旧 ESA 加速域名：${oldHost}` : '⚠️ 将删除旧 ESA 加速域名');
  }
  if (plan.willDeleteOldDdnsCname) lines.push('⚠️ 将删除旧 DDNS CNAME 记录');
  if (plan.willDeleteOldDdnsAaaa) lines.push('⚠️ 将删除旧 DDNS AAAA 记录');
  const targets = Array.isArray(plan.willDeleteOldDdnsTargets) ? plan.willDeleteOldDdnsTargets : [];
  if (targets.length > 0) {
    const text = targets
      .map((t) => {
        const sub = t?.sub || t?.subDomain || t?.name || '';
        return `${sub}${t?.type ? ` (${t.type})` : ''}`.trim();
      })
      .filter(Boolean)
      .join('、');
    if (text) lines.push(`⚠️ 将清理旧 DDNS 记录：${text}`);
  }
  return lines;
}

export async function addOrUpdateApp(event) {
  event.preventDefault();
  clearAppFormErrors();
  if (!state.config || !state.configLoaded) {
    setSaveState('保存失败', false);
    appendLog('保存配置', 'error', '配置尚未加载，请先重试加载配置');
    showBanner('配置尚未加载，请先重试加载配置', 'err');
    showToast('配置尚未加载，请先重试加载配置', 'err');
    return;
  }
  const name = $('app-name').value.trim();
  const prefixRaw = $('app-prefix').value.trim();
  const prefix = prefixRaw.toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '');
  const target = $('app-target').value.trim();
  const group = $('app-group').value.trim();
  const luckyEnabled = $('app-lucky-enabled').checked;
  const esaEnabled = $('app-esa-enabled').checked;
  const webAuth = $('app-web-auth').checked;
  const customDomain = $('app-custom-domain').value.trim().toLowerCase().replace(/\.+$/, '');
  const pathPrefixRaw = $('app-path-prefix').value.trim();
  const pathPrefix = pathPrefixRaw.replace(/\/+$/, '');
  const apps = state.config?.apps || [];
  const editingIndex = state.editingId ? apps.findIndex((app) => app.id === state.editingId) : -1;
  const prevApp = editingIndex >= 0 ? apps[editingIndex] : null;
  const existingPrefix = prevApp
    ? String(prevApp.prefix || '').trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '')
    : '';
  // 新增应用仍要求前缀或自定义域名；编辑 legacy/customDomain 应用允许空前缀（由 customDomain 接管）
  const missingPrefixIdentity = !prevApp && !prefix && !customDomain;
  if (!target || missingPrefixIdentity) {
    if (missingPrefixIdentity) setFieldError('app-prefix', 'app-prefix-error', '域名前缀不能为空（或填写自定义域名）');
    if (!target) setFieldError('app-target', 'app-target-error', '内网服务不能为空');
    const message =
      !target && missingPrefixIdentity
        ? '域名前缀和内网服务不能为空'
        : !target
          ? '内网服务不能为空'
          : '域名前缀不能为空（或填写自定义域名）';
    appendLog('添加应用', 'error', message, { 前缀: prefix || '(空)', 目标: target || '(空)' });
    showToast(message, 'err');
    focusFirstInvalid([
      missingPrefixIdentity ? 'app-prefix' : null,
      !target ? 'app-target' : null,
    ].filter(Boolean));
    return;
  }
  // 与后端一致的单级前缀校验：空值允许；编辑时前缀未变化跳过严格校验
  if (prefix && (!prevApp || prefix !== existingPrefix) && !APP_PREFIX_RE.test(prefix)) {
    const message = `域名前缀格式错误：${prefixRaw || prefix}（仅允许单级字母、数字与连字符）`;
    reportFieldError({
      fieldIds: ['app-prefix'],
      errorId: 'app-prefix-error',
      message,
      step: '更新应用',
      context: { 前缀: prefixRaw || prefix },
    });
    return;
  }
  // 统一用派生 nas 域名（无根域时退回 prefix/externalDomain）识别同一域名，表单与导入共用
  const root = getRootDomain(state.config);
  const domainKey = (app) => nasDomainFor(app, root) || app.prefix || app.externalDomain;
  // 前端基础校验：自定义域名格式与 host 冲突（后端仍会二次校验）
  if (customDomain) {
    const domainPattern = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/;
    if (customDomain.startsWith('*.') || !domainPattern.test(customDomain)) {
      reportFieldError({
        fieldIds: ['app-custom-domain'],
        errorId: 'app-custom-domain-error',
        message: `自定义域名格式错误：${customDomain}`,
        context: { 自定义域名: customDomain },
      });
      return;
    }
    const otherHosts = new Set();
    for (const app of apps) {
      if (state.editingId && app.id === state.editingId) continue;
      [app.customDomain, cdnDomainFor(app, root), nasDomainFor(app, root)]
        .filter(Boolean)
        .forEach((host) => otherHosts.add(String(host).toLowerCase()));
    }
    if (otherHosts.has(customDomain)) {
      reportFieldError({
        fieldIds: ['app-custom-domain'],
        errorId: 'app-custom-domain-error',
        message: `自定义域名 ${customDomain} 与现有应用冲突，请更换域名`,
        context: { 自定义域名: customDomain },
      });
      return;
    }
  }
  if (pathPrefixRaw && pathPrefix && !/^\/[A-Za-z0-9._~-]+$/.test(pathPrefix)) {
    reportFieldError({
      fieldIds: ['app-path-prefix'],
      errorId: 'app-path-prefix-error',
      message: `路径前缀格式错误：${pathPrefixRaw}`,
      context: { 路径前缀: pathPrefixRaw },
    });
    return;
  }
  // 编辑模式：先以磁盘旧值做 PATCH 预览 → 确认 → 真正 PATCH（后端清理旧 ESA/DDNS）→ 再保存其它设置
  if (state.editingId) {
    const index = apps.findIndex((app) => app.id === state.editingId);
    if (index < 0) {
      appendLog('更新应用', 'error', `找不到应用：${state.editingId}`, { 前缀: prefix });
      return;
    }
    const prev = apps[index];
    const previewBody = {
      name: name || prefix,
      prefix,
      target,
      group,
      luckyEnabled,
      esaEnabled,
      webAuth,
      customDomain,
      pathPrefix,
    };
    const updatedApp = { ...prev, ...previewBody };
    // legacy 字段（externalDomain/originDomain/originHostHeader）的迁移/清理由后端 PATCH
    // 根据 prefix/customDomain 变更执行；前端展示以预览 plan.after、落盘以真实响应 real.config 为准
    const targetId = state.editingId;
    const snapshotConfig = state.config;
    const snapshotApps = apps;
    try {
      const dry = await api.patchApp(targetId, previewBody, { preview: true });
      const plan = dry.plan || {};
      const cleanupLines = patchCleanupLines(plan);
      const lines = [
        `应用：${plan.after?.name || name || prefix}（${plan.after?.prefix || prefix}）`,
        `目标：${plan.after?.target ?? target}`,
        `Lucky 反代：${plan.after?.luckyEnabled !== false ? '开' : '关'}`,
        `ESA 加速：${plan.after?.esaEnabled !== false ? '开' : '关'}`,
        `网页认证：${plan.after?.webAuth === true ? '开' : '关'}`,
        plan.after?.customDomain ? `自定义域名：${plan.after.customDomain}` : null,
        plan.after?.pathPrefix ? `路径前缀：${plan.after.pathPrefix}` : null,
        ...cleanupLines,
      ].filter(Boolean).join('\n');
      const needsConfirm = plan.willDeploy || cleanupLines.length > 0;
      if (needsConfirm) {
        // 确认框由 confirmDialog 以 textContent 渲染纯文本，此处保持原始文本
        const confirmed = await confirmDialog({
          title: '更新应用预览',
          message: `以下变更将基于磁盘上的旧配置执行：\n\n${lines}\n\n确认执行？`,
          okLabel: '更新',
          danger: cleanupLines.length > 0,
        });
        if (!confirmed) {
          appendLog('更新应用', 'warn', `用户取消更新：${prefix}`);
          return;
        }
      }
      const real = await api.patchApp(targetId, previewBody);
      // PATCH 已按磁盘旧值完成清理与部署；同步内存中的 app 后再保存其它设置
      if (real.config) {
        state.config = real.config;
      } else {
        const savedApp = { ...updatedApp, ...(plan.after || {}), ...(real.app || {}) };
        const nextApps = snapshotApps.slice();
        nextApps[index] = savedApp;
        state.config.apps = nextApps;
      }
      await saveConfig(false);
      if (real.config) {
        fillFormFromConfig(real.config);
      }
      (real.logs || []).forEach((l) => {
        appendLog('同步应用', l.status === 'error' ? 'error' : 'ok', `${l.step}: ${l.detail}`);
      });
      appendLog('更新应用', 'ok', `${prefix} 已更新并同步到 Lucky`);
      state.editingId = null;
      $('app-form').reset();
      clearAppFormHints();
      $('add-app-submit-label').textContent = '添加';
      return;
    } catch (error) {
      // 失败：回滚内存状态，保留用户输入与 editingId
      state.config = snapshotConfig;
      if (snapshotConfig && typeof snapshotConfig === 'object') {
        snapshotConfig.apps = snapshotApps;
        snapshotApps[index] = prev;
      }
      setSaveState('保存失败', false);
      appendLog('更新应用', 'error', error.message, { 前缀: prefix });
      showBanner(`更新应用失败：${error.message}`, 'err');
      showToast(`更新应用失败：${error.message}`, 'err');
      return;
    }
  }

  // 新增模式：先保存成功再 reset 表单，失败回滚内存并保留输入
  if (apps.some((app) => domainKey(app) === domainKey({ prefix }))) {
    reportFieldError({
      fieldIds: ['app-prefix'],
      errorId: 'app-prefix-error',
      message: `域名前缀 ${prefix} 已存在`,
      context: { 前缀: prefix },
    });
    return;
  }
  const newApp = {
    id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()),
    name: name || prefix,
    prefix,
    target,
    group,
    luckyEnabled,
    esaEnabled,
    webAuth,
    customDomain,
    pathPrefix,
  };
  const snapshotConfig = state.config;
  const snapshotApps = apps;
  if (snapshotConfig && typeof snapshotConfig === 'object') {
    snapshotConfig.apps = [...apps, newApp];
  }
  try {
    await saveConfig(false);
    appendLog('保存配置', 'ok', `应用 ${prefix} 已保存`, {
      前缀: prefix,
      名称: name || prefix,
      内网服务: target,
      nas域名: nasDomainFor({ prefix }, state.config?.esa?.rootDomain),
    });
  } catch (error) {
    state.config = snapshotConfig;
    if (snapshotConfig && typeof snapshotConfig === 'object') {
      snapshotConfig.apps = snapshotApps;
    }
    setSaveState('保存失败', false);
    appendLog('保存配置', 'error', error.message, { 前缀: prefix });
    showBanner(`保存失败：${error.message}`, 'err');
    showToast(`保存失败：${error.message}`, 'err');
    return;
  }
  state.editingId = null;
  $('app-form').reset();
  clearAppFormHints();
  $('add-app-submit-label').textContent = '添加';
  // 保存后预览是否需要同步到 Lucky
  const targetId = state.editingIdAfterSave || newApp.id;
  if (!targetId) return;
  try {
    const previewBody = {
      name: name || prefix,
      prefix,
      target,
      group,
      luckyEnabled,
      esaEnabled,
      webAuth,
      customDomain,
      pathPrefix,
    };
    const dry = await api.patchApp(targetId, previewBody, { preview: true });
    const plan = dry.plan || {};
    if (!plan.willDeploy) {
      appendLog('同步预览', 'warn', `应用 ${prefix} lucky/esa 开关均关闭，无需同步`);
      return;
    }
    const lines = [
      `应用：${plan.after?.name || prefix}（${plan.after?.prefix || prefix}）`,
      `目标：${plan.after?.target ?? ''}`,
      `Lucky 反代：${plan.after?.luckyEnabled !== false ? '开' : '关'}`,
      `ESA 加速：${plan.after?.esaEnabled !== false ? '开' : '关'}`,
      `网页认证：${plan.after?.webAuth === true ? '开' : '关'}`,
      plan.after?.customDomain ? `自定义域名：${plan.after.customDomain}` : null,
      plan.after?.pathPrefix ? `路径前缀：${plan.after.pathPrefix}` : null,
      ...patchCleanupLines(plan),
    ].filter(Boolean).join('\n');
    // 确认框 message 由 confirmDialog 以 textContent 渲染纯文本，此处保持原始文本，不再做 HTML 转义
    if (!(await confirmDialog({
      title: '同步到 Lucky',
      message: `配置已保存。是否同步到 Lucky？\n\n${lines}\n\n确认执行？`,
      okLabel: '同步',
    }))) {
      appendLog('同步预览', 'warn', `用户取消同步：${prefix}`);
      return;
    }
    const real = await api.patchApp(targetId, previewBody);
    if (real.config) setConfig(real.config);
    if (real.config) fillFormFromConfig(real.config);
    (real.logs || []).forEach((l) => {
      appendLog('同步应用', l.status === 'error' ? 'error' : 'ok', `${l.step}: ${l.detail}`);
    });
    appendLog('同步应用', 'ok', `${prefix} 已同步到 Lucky`);
  } catch (error) {
    appendLog('同步应用', 'error', error.message, { 前缀: prefix });
    showToast(`同步应用失败：${error.message}`, 'err');
  }
}

export function editApp(id) {
  const app = (state.config?.apps || []).find((item) => item.id === id);
  if (!app) {
    return;
  }
  state.editingId = id;
  clearAppFormErrors();
  $('app-name').value = app.name;
  // 单级前缀输入只回填 app.prefix；legacy externalDomain 不再自动迁移为 customDomain，
  // 仅展示只读历史字段提示，迁移需用户显式填写自定义域名后保存（避免仅改名即触发后端清理 legacy 字段）
  $('app-prefix').value = app.prefix || '';
  $('app-target').value = app.target;
  $('app-group').value = app.group || '';
  // 向后兼容旧 `enabled` 字段：新字段各自独立判断，仅老数据（无新字段）用 enabled 兜底
  const legacyOn =
    app.luckyEnabled === undefined && app.esaEnabled === undefined
      ? app.enabled !== false
      : true;
  $('app-lucky-enabled').checked = app.luckyEnabled !== false && legacyOn;
  $('app-esa-enabled').checked = app.esaEnabled !== false && legacyOn;
  $('app-web-auth').checked = app.webAuth === true;
  $('app-custom-domain').value = app.customDomain || '';
  $('app-path-prefix').value = app.pathPrefix || '';
  renderLegacyFieldHint(app);
  const pathGateOn = state.config?.features?.luckyLocationPath === true;
  const pathPrefixInput = $('app-path-prefix');
  pathPrefixInput.disabled = !pathGateOn;
  pathPrefixInput.title = pathGateOn
    ? '按路径前缀匹配（Lucky 路径匹配实测开启）'
    : '路径前缀需 Lucky 路径匹配实测后开启（config.features.luckyLocationPath=true）';
  const pathPrefixHint = $('app-path-prefix-hint');
  if (pathPrefixHint) pathPrefixHint.hidden = pathGateOn;
  const advanced = $('app-advanced');
  if (advanced) advanced.open = true;
  $('add-app-submit-label').textContent = '更新';
  $('app-name').focus();
}

export async function deleteApp(id, { purge = false } = {}) {
  const app = (state.config?.apps || []).find((item) => item.id === id);
  if (!app) return;
  const label = app.prefix || app.externalDomain;
  const action = purge ? '删除（purge=1，连带 ESA 加速域名 + DDNS CNAME）' : '删除（Lucky 子规则同步）';
  if (!(await confirmDialog({
    title: '删除应用',
    message: `${action}：${label}？此操作不可撤销，建议先 dryRun 预览。`,
    okLabel: '继续',
    danger: true,
  }))) {
    return;
  }
  // 1) dryRun 预览
  let plan;
  try {
    const dry = await api.deleteApp(id, { dryRun: true, purge });
    plan = dry.plan;
    const planText = [
      `应用：${plan.name}（${plan.prefix}）`,
      plan.willRemove.luckySubRule && `Lucky 子规则：${plan.willRemove.luckySubRule.key} → ${(plan.willRemove.luckySubRule.domains||[]).join(',')}`,
      plan.willRemove.esaDomain && `ESA 加速域名：${plan.willRemove.esaDomain}`,
      plan.willRemove.ddnsRecord && `Lucky DDNS CNAME：${plan.willRemove.ddnsRecord}`,
    ].filter(Boolean).join('\n');
    if (!(await confirmDialog({
      title: '确认删除',
      message: `dryRun 预览：\n${planText}\n\n确认执行？`,
      okLabel: '删除',
      danger: true,
    }))) {
      appendLog('删除应用', 'warn', `dryRun 预览后取消：${label}`);
      return;
    }
  } catch (error) {
    appendLog('删除应用', 'error', `dryRun 失败：${error.message}`, { 前缀: label });
    return;
  }
  // 2) 乐观更新：先本地剔除，失败再回滚
  const previousApps = state.config.apps.slice();
  state.config.apps = state.config.apps.filter((item) => item.id !== id);
  if (state.editingId === id) {
    state.editingId = null;
    $('app-form').reset();
    clearAppFormHints();
    $('add-app-submit-label').textContent = '添加';
  }
  try {
    const r = await api.deleteApp(id, { purge, confirm: id });
    setConfig(r.config || state.config);
    fillFormFromConfig(state.config);
    appendLog(
      '删除应用',
      'ok',
      `${label} 已删除${r.luckyRemoved ? '（含 Lucky 子规则）' : ''}${purge && r.esaRemoved ? ' + ESA 加速域名' : ''}${purge && r.ddnsRemoved ? ' + DDNS CNAME' : ''}`,
      { 前缀: label },
    );
  } catch (error) {
    state.config.apps = previousApps;
    appendLog('删除应用', 'error', error.message, { 前缀: label });
  }
}

function currentParts() {
  const active = document.querySelector('.deploy-parts button.active');
  return active && active.dataset.parts && active.dataset.parts !== 'both' ? [active.dataset.parts] : null;
}

function setDeployLoading(loading) {
  const button = $('deploy-all');
  if (!button) {
    return;
  }
  button.disabled = loading;
  button.classList.toggle('is-loading', loading);
  // refreshIcons 会把 <i data-lucide> 替换为 <svg data-lucide>，每次重新查询当前图标节点
  const icon = button.querySelector('i, svg[data-lucide]');
  if (icon) {
    icon.setAttribute('data-lucide', loading ? 'loader-circle' : 'zap');
  }
  refreshIcons();
}

// 当前自动回滚设置摘要（供部署预演清单/确认区展示）
function deployAutoRollbackInfo() {
  const deploy =
    state.config && state.config.deploy && typeof state.config.deploy === 'object'
      ? state.config.deploy
      : {};
  const enabled = deploy.autoRollback === true;
  const raw = deploy.verifyTimeoutSec;
  const timeout =
    raw !== undefined && raw !== null && String(raw).trim() !== '' && Number.isFinite(Number(raw))
      ? Number(raw)
      : 60;
  return { enabled, timeout };
}

function deployAutoRollbackText() {
  const { enabled, timeout } = deployAutoRollbackInfo();
  return enabled
    ? `自动回滚：已开启（部署后验证超时 ${timeout} 秒）`
    : `自动回滚：未开启（验证超时 ${timeout} 秒）`;
}

function deploySnapshotFile(data) {
  return data && typeof data.snapshotFile === 'string' ? data.snapshotFile.trim() : '';
}

// 自动回滚结果摘要：突出“已自动回滚”与回滚备份/日志
function rolledBackBannerMessage(data) {
  const rollback =
    data && data.rollback && typeof data.rollback === 'object' ? data.rollback : {};
  const backup = rollback.backup ? String(rollback.backup) : '';
  const rollbackLogs = Array.isArray(rollback.logs) ? rollback.logs : [];
  const lastRollbackLog = rollbackLogs.length ? rollbackLogs[rollbackLogs.length - 1] : null;
  const detail = lastRollbackLog && lastRollbackLog.detail ? String(lastRollbackLog.detail) : '';
  return `部署失败，已自动回滚${backup ? `（回滚前备份：${backup}）` : ''}${detail ? `：${detail}` : ''}`;
}

function rollbackUiElements() {
  return {
    offer: $('deploy-rollback-offer'),
    text: $('deploy-rollback-text'),
    btn: $('deploy-rollback-btn'),
    status: $('deploy-rollback-status'),
  };
}

function resetDeployRollbackOffer() {
  pendingRollbackSnapshot = '';
  const { offer, text, btn, status } = rollbackUiElements();
  if (offer) offer.hidden = true;
  if (text) text.textContent = '';
  if (status) {
    status.textContent = '';
    if (status.classList) status.classList.remove('ok', 'err');
  }
  if (btn) {
    btn.disabled = false;
    btn.innerHTML = '<i data-lucide="rotate-ccw"></i><span>回滚此次部署</span>';
  }
  refreshIcons();
}

function ensureRollbackBound() {
  if (rollbackBound) return;
  const btn = $('deploy-rollback-btn');
  if (!btn || typeof btn.addEventListener !== 'function') return;
  rollbackBound = true;
  btn.addEventListener('click', () => handleRollbackClick());
}

function showDeployRollbackOffer(snapshotFile) {
  const snapshot = String(snapshotFile || '').trim();
  if (!snapshot) {
    resetDeployRollbackOffer();
    return;
  }
  ensureRollbackBound();
  pendingRollbackSnapshot = snapshot;
  const { offer, text, btn, status } = rollbackUiElements();
  if (text) text.textContent = `已部署（部署前快照：${snapshot}），如需撤销可回滚此次部署。`;
  if (status) {
    status.textContent = '';
    if (status.classList) status.classList.remove('ok', 'err');
  }
  if (offer) offer.hidden = false;
  if (btn) {
    btn.disabled = false;
    btn.innerHTML = '<i data-lucide="rotate-ccw"></i><span>回滚此次部署</span>';
  }
  refreshIcons();
}

async function handleRollbackClick() {
  if (rollbackInFlight) return null;
  const snapshotFile = pendingRollbackSnapshot;
  if (!snapshotFile) {
    showToast('没有可回滚的部署快照', 'warn');
    return null;
  }
  const { offer, text, btn, status } = rollbackUiElements();
  const confirmed = await confirmDialog({
    title: '回滚此次部署',
    message: `确认回滚此次部署？将使用部署前快照 ${snapshotFile} 恢复配置，并重新同步 Lucky/ESA，当前部署结果将被撤销。`,
    okLabel: '回滚此次部署',
    danger: true,
  });
  if (confirmed !== true) return null;
  rollbackInFlight = true;
  let rollbackSucceeded = false;
  const originalHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<i data-lucide="loader-circle"></i><span>回滚中…</span>';
  }
  if (status) {
    status.textContent = '正在回滚此次部署…';
    if (status.classList) {
      status.classList.remove('ok', 'err');
    }
  }
  refreshIcons();
  try {
    const data = await api.rollbackDeploy(snapshotFile);
    const backup = data && (data.backup || data.backupFile) ? String(data.backup || data.backupFile) : '';
    const logs = data && Array.isArray(data.logs) ? data.logs : [];
    const lastLog = logs.length ? logs[logs.length - 1] : null;
    const detail = lastLog && lastLog.detail ? String(lastLog.detail) : '';
    const message = `已回滚此次部署${backup ? `（回滚前备份：${backup}）` : ''}${detail ? `：${detail}` : ''}`;
    rollbackSucceeded = true;
    pendingRollbackSnapshot = '';
    // 回滚已恢复磁盘配置：优先用响应中的 config 同步内存/表单/卡片，缺失时重新加载配置
    let configSynced = false;
    if (data && data.config && typeof data.config === 'object') {
      try {
        setConfig(data.config);
        fillFormFromConfig(data.config);
        configSynced = true;
      } catch {
        configSynced = false;
      }
    }
    if (!configSynced) {
      await loadConfig().catch(() => {});
    }
    renderApps();
    if (status) {
      status.textContent = message;
      if (status.classList) {
        status.classList.add('ok');
        status.classList.remove('err');
      }
    }
    if (text) text.textContent = `已回滚部署前快照：${snapshotFile}`;
    appendLog('部署回滚', 'ok', message);
    showBanner(message, 'ok', { persistent: true });
    refreshSummary().catch(() => {});
    return data;
  } catch (error) {
    // 500 可能表示「配置已恢复但重新同步失败」：重新加载配置，避免前端继续使用旧状态
    await loadConfig().catch(() => {});
    renderApps();
    const detail = error && error.message ? error.message : String(error);
    const message = `回滚失败：${detail}`;
    if (status) {
      status.textContent = message;
      if (status.classList) {
        status.classList.add('err');
        status.classList.remove('ok');
      }
    }
    appendLog('部署回滚', 'error', message);
    showBanner(message, 'err');
    return null;
  } finally {
    rollbackInFlight = false;
    if (btn) {
      if (rollbackSucceeded) {
        btn.disabled = true;
        btn.innerHTML = '<i data-lucide="rotate-ccw"></i><span>已回滚</span>';
      } else {
        btn.disabled = false;
        btn.innerHTML = originalHtml;
      }
      refreshIcons();
    }
  }
}

// 部署/重新同步结果中的回滚与快照提示；返回是否已接管横幅
function handleDeployRollbackOutcome(data, scopeText, normalBanner) {
  if (data && data.rolledBack) {
    resetDeployRollbackOffer();
    const message = rolledBackBannerMessage(data);
    appendLog('部署回滚', 'warn', message);
    showBanner(message, 'err');
    return true;
  }
  const snapshotFile = deploySnapshotFile(data);
  if (snapshotFile) {
    showDeployRollbackOffer(snapshotFile);
    const logs = data && Array.isArray(data.logs) ? data.logs : [];
    const lastLog = logs.length ? logs[logs.length - 1] : null;
    const detail = lastLog && lastLog.detail ? String(lastLog.detail) : '同步完成';
    const bannerType = data.status && data.status !== 'ok' ? 'err' : 'ok';
    showBanner(`已部署：${detail}（部署前快照：${snapshotFile}）`, bannerType);
    if (scopeText) appendLog('部署快照', 'ok', `部署前快照：${snapshotFile}`);
    return true;
  }
  if (typeof normalBanner === 'function') normalBanner();
  return false;
}

export async function deployApps(appId = null) {
  // 同步加锁：任何 await 之前先占位，防止重复点击/并发部署绕过预演确认
  if (deployInFlight) {
    showToast('部署正在进行中，请等待当前部署完成', 'warn');
    return null;
  }
  deployInFlight = true;
  setDeployLoading(true);
  resetDeployRollbackOffer();
  let scopeText = appId ? `同步 ${appId}` : '一键部署全部';
  let ctxBase = {};
  try {
    // 部署请求会让后端先把合并后的配置落盘再执行部署，成功响应即表示配置已保存（gatherConfig 语义为“保存并部署”）
    const config = gatherConfig();
    const parts = currentParts();
    const startedAt = new Date();
    scopeText = appId
      ? `同步 ${appId}`
      : parts
        ? `部署（${parts.join(' + ')}）`
        : '一键部署全部';
    const targetApps = appId
      ? config.apps.filter((a) => a.id === appId)
      : config.apps;
    ctxBase = {
      范围: parts ? parts.join(' + ') : '全部',
      应用数: targetApps.length,
      网关: `${config.gateway.listenIp}:${config.gateway.listenPort}`,
      回源: config.gateway.originScheme,
    };
    // ESA 证书预检（门控 ESA 部署，避免无证书时创建无效加速域名）
    const includesEsa = !parts || parts.includes('esa');
    if (includesEsa) {
      const blocked = [];
      const rootDomain = getRootDomain(config);
      for (const a of targetApps) {
        // 按实际前端主机集合判断（与后端 frontHostsOf 同口径），不再仅因缺少 prefix 跳过
        const frontHosts = frontHostsFor(a, rootDomain);
        if (a.esaEnabled === false || frontHosts.length === 0) continue;
        const label = a.prefix || a.name || frontHosts[0];
        // 优先传应用 id（同时只在单级前缀时附带 prefix 兼容旧后端）；
        // 不把 legacy/customDomain 完整主机名当 prefix，避免后端拼出双重后缀
        const precheckPrefix = a.prefix && !String(a.prefix).includes('.') ? String(a.prefix) : '';
        if (!a.id && !precheckPrefix) continue;
        try {
          const r = a.id ? await api.appPrecheck(precheckPrefix, a.id) : await api.appPrecheck(precheckPrefix);
          const pc = r.precheck;
          if (!pc.esaSsl.ok) {
            blocked.push({ prefix: label, message: pc.esaSsl.message });
          }
        } catch (error) {
          // 预检失败不阻断（可能 ESA 未配置），后端 /api/deploy 还会再查
          appendLog('部署预检', 'warn', `应用 ${label} 预检失败：${error.message}`);
        }
      }
      if (blocked.length > 0) {
        const msg = `ESA 证书未就绪：${blocked.map((b) => b.prefix).join('、')}。请先到 ESA 控制台申请对应泛域名证书。`;
        appendLog(scopeText, 'error', msg, { ...ctxBase, 阻塞: 'ESA 证书缺失', 应用: blocked.map((b) => b.prefix).join('、') });
        showBanner(msg, 'err');
        return null;
      }
    }
    appendLog(scopeText, 'ok', '开始执行', ctxBase);
    // 1) 先只读预演：拿到差异清单与 planHash，用户确认后才执行；预演不可用（旧后端/网络）时回退旧版直接部署
    let plan = null;
    try {
      const planBody = { config, parts };
      if (appId) planBody.appIds = [appId];
      const planned = await api.deployPlan(planBody);
      plan = planned.plan || null;
    } catch (error) {
      appendLog('部署预演', 'warn', `预演不可用，改为直接部署：${error.message}`);
    }
    if (plan) {
      const confirmed = await showDeployPlan(plan, scopeText);
      if (!confirmed) {
        appendLog(scopeText, 'warn', '用户取消部署');
        return null;
      }
    }
    // 2) 确认后执行：带 planHash + confirm:true（全量走旧全量路径，单应用走 appId；后端按同一口径复核 planHash）
    const deployOpts = plan ? { planHash: plan.planHash, confirm: true } : {};
    const data = await api.deploy(config, appId, parts, deployOpts);
    setConfig(data.config);
    fillFormFromConfig(data.config);
    // 部署步骤日志由服务端 SSE 实时推送，避免重复；此处仅保留摘要
    setSaveState('已保存', true);
    refreshSummary();
    // 批量部署逐应用结果（部分失败不整体 500，按 items 展示失败项）
    const items = Array.isArray(data.items) ? data.items : [];
    if (items.length > 0) {
      const failedItems = items.filter((item) => item.status !== 'ok');
      appendLog(scopeText, failedItems.length ? 'warn' : 'ok', `应用结果：成功 ${items.length - failedItems.length}，异常 ${failedItems.length}`);
      for (const item of failedItems) {
        appendLog(scopeText, item.status === 'failed' ? 'error' : 'warn', `${item.appId}：${item.error || '部分步骤失败'}`);
      }
    }
    const logs = Array.isArray(data.logs) ? data.logs : [];
    const lastLog = logs.length ? logs[logs.length - 1] : null;
    const bannerType = data.status && data.status !== 'ok' ? 'err' : 'ok';
    const rolledBack = !!(data && data.rolledBack);
    handleDeployRollbackOutcome(data, scopeText, () => {
      resetDeployRollbackOffer();
      showBanner(lastLog ? lastLog.detail : '同步完成', bannerType);
    });
    const cost = ((new Date() - startedAt) / 1000).toFixed(1);
    if (rolledBack) {
      appendLog(scopeText, 'warn', `部署后验证未通过，已自动回滚（耗时 ${cost}s，${logs.length} 步）`);
    } else {
      appendLog(scopeText, 'ok', `完成（耗时 ${cost}s，${logs.length} 步）`);
    }
  } catch (error) {
    appendLog(scopeText, 'error', error.message, ctxBase);
    showBanner(error.message, 'err');
  } finally {
    deployInFlight = false;
    setDeployLoading(false);
  }
}

// 计划清单单行：符号 + 标签 + 文本（所有动态文本一律 escapeHtml）
function planItemLine(symbol, label, text, cls = '') {
  return `<li class="deploy-plan-item ${escapeHtml(cls)}"><span class="deploy-plan-symbol">${escapeHtml(symbol)}</span><span class="deploy-plan-tag">${escapeHtml(label)}</span><span class="deploy-plan-text">${escapeHtml(text)}</span></li>`;
}

// 纯文本摘要：预演弹窗容器缺失时的降级确认文案
function planSummaryText(plan) {
  const lucky = plan.lucky || {};
  const esa = plan.esa || {};
  const ddns = plan.ddns || {};
  const lines = [];
  if ((plan.blockingErrors || []).length) lines.push(`阻塞错误：${plan.blockingErrors.join('；')}`);
  if ((plan.warnings || []).length) lines.push(`警告：${plan.warnings.join('；')}`);
  lines.push(`Lucky：+ 创建 ${(lucky.create || []).length} / ~ 更新 ${(lucky.update || []).length} / − 删除 ${(lucky.remove || []).length} / 冲突 ${(lucky.conflicts || []).length}`);
  lines.push(`ESA：+ 创建 ${(esa.domainsCreate || []).length} / 已存在 ${(esa.domainsExist || []).length}`);
  lines.push(`DDNS：+ 新增 ${(ddns.add || []).length} / ~ 更新 ${(ddns.update || []).length} / − 删除 ${(ddns.remove || []).length}`);
  lines.push(deployAutoRollbackText());
  return lines.join('\n');
}

// 渲染部署预演清单：+ 创建 / ~ 更新 / − 删除、冲突项、warnings、blockingErrors
export function renderDeployPlanHtml(plan) {
  const lucky = plan.lucky || {};
  const esa = plan.esa || {};
  const ddns = plan.ddns || {};
  const blockingErrors = plan.blockingErrors || [];
  const warnings = plan.warnings || [];
  const sections = [];
  if (blockingErrors.length > 0) {
    sections.push(`<div class="deploy-plan-blocking"><strong>阻塞错误（需先解决，已禁用执行）</strong><ul>${blockingErrors.map((msg) => `<li>${escapeHtml(msg)}</li>`).join('')}</ul></div>`);
  }
  if (warnings.length > 0) {
    sections.push(`<div class="deploy-plan-warnings"><strong>警告</strong><ul>${warnings.map((msg) => `<li>${escapeHtml(msg)}</li>`).join('')}</ul></div>`);
  }

  const luckyLines = [];
  for (const item of lucky.create || []) {
    luckyLines.push(planItemLine('+', '创建', `${item.name || item.appId}：${(item.domains || []).join('、')} → ${(item.locations || []).join('、')}`, 'create'));
  }
  for (const item of lucky.update || []) {
    const fields = (item.changedFields || []).join('、');
    luckyLines.push(planItemLine('~', '更新', `${item.name || item.appId}：${(item.domains || []).join('、')}${fields ? `（变化字段：${fields}）` : ''}`, 'update'));
  }
  for (const item of lucky.remove || []) {
    luckyLines.push(planItemLine('−', '删除', `${item.key}：${(item.domains || []).join('、')}`, 'remove'));
  }
  for (const item of lucky.conflicts || []) {
    luckyLines.push(planItemLine('!', '冲突', `${item.key}：${(item.domains || []).join('、')} 与托管子规则同域名，部署时将移除该手动规则`, 'conflict'));
  }
  sections.push(`<div class="deploy-plan-section"><strong>Lucky 反向代理</strong>${luckyLines.length ? `<ul>${luckyLines.join('')}</ul>` : '<p class="deploy-plan-empty">无变化</p>'}</div>`);

  const esaLines = [];
  for (const item of esa.domainsCreate || []) {
    esaLines.push(planItemLine('+', '创建 ESA 加速域名', `${item.name || item.appId}：${item.domain} → ${item.target || ''}`, 'create'));
  }
  for (const item of esa.domainsExist || []) {
    esaLines.push(planItemLine('=', '已存在', `${item.name || item.appId}：${item.domain}`, 'exist'));
  }
  const statusMap = { add: ['+', '新增'], update: ['~', '更新'], unchanged: ['=', '一致'], pending: ['…', '待定'] };
  for (const item of [...(esa.cnames || []), ...(esa.aaaa || [])]) {
    const [symbol, label] = statusMap[item.status] || ['…', '待定'];
    const currentText = item.current ? `（当前：${item.current}）` : '';
    esaLines.push(planItemLine(symbol, `${label} ${item.type}`, `${item.domain}${item.target ? ` → ${item.target}` : ''}${currentText}`, item.status));
  }
  sections.push(`<div class="deploy-plan-section"><strong>ESA 加速域名与解析</strong>${esaLines.length ? `<ul>${esaLines.join('')}</ul>` : '<p class="deploy-plan-empty">无变化</p>'}</div>`);

  const ddnsLines = [];
  for (const item of ddns.add || []) {
    ddnsLines.push(planItemLine('+', '新增', `${item.type} ${item.domain || `${item.sub}.${item.siteRoot}`} → ${item.target}`, 'create'));
  }
  for (const item of ddns.update || []) {
    ddnsLines.push(planItemLine('~', '更新', `${item.type} ${item.domain || `${item.sub}.${item.siteRoot}`}：${item.current || '(空)'} → ${item.target}`, 'update'));
  }
  for (const item of ddns.remove || []) {
    ddnsLines.push(planItemLine('−', '删除', `${item.type} ${item.domain}（孤儿记录，仅提示不自动删除）`, 'remove'));
  }
  sections.push(`<div class="deploy-plan-section"><strong>Lucky DDNS 记录</strong>${ddnsLines.length ? `<ul>${ddnsLines.join('')}</ul>` : '<p class="deploy-plan-empty">无变化</p>'}</div>`);

  const autoInfo = deployAutoRollbackInfo();
  sections.push(
    `<div class="deploy-plan-section deploy-plan-auto-rollback"><strong>自动回滚</strong><span>${escapeHtml(
      autoInfo.enabled
        ? `已开启（部署后验证超时 ${autoInfo.timeout} 秒）`
        : `未开启（验证超时 ${autoInfo.timeout} 秒）`,
    )}</span></div>`,
  );

  return sections.join('');
}

// 展示部署预演弹窗：有 blockingErrors 时禁用执行按钮；resolve true=确认执行，false=取消/关闭
function deployPlanFocusable(modal) {
  if (!modal || typeof modal.querySelectorAll !== 'function') return [];
  let list = [];
  try {
    list = Array.from(
      modal.querySelectorAll(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ) || [],
    );
  } catch {
    list = [];
  }
  return list.filter((el) => el && el.hidden !== true);
}

function showDeployPlan(plan, scopeText = '部署') {
  // 覆盖前先完整结算上一个未决预演弹窗（resolve false 并清理 keydown 监听），避免旧 Promise 永久挂起
  if (pendingDeployPlan) {
    const prev = pendingDeployPlan;
    pendingDeployPlan = null;
    try {
      prev.finish(false);
    } catch {
      // 旧弹窗清理异常不应阻断新弹窗
    }
  }
  const blockingErrors = plan.blockingErrors || [];
  const previousFocus = typeof document !== 'undefined' ? document.activeElement : null;
  const modal = $('deploy-plan-modal');
  const body = $('deploy-plan-body');
  if (!modal || !body) {
    if (blockingErrors.length > 0) {
      showBanner(`部署预演存在阻塞错误：${blockingErrors.join('；')}`, 'err');
      return Promise.resolve(false);
    }
    return confirmDialog({
      title: '部署预演',
      message: `${scopeText} 计划：\n${planSummaryText(plan)}\n\n确认执行？`,
      okLabel: '确认执行',
    });
  }
  body.innerHTML = renderDeployPlanHtml(plan);
  const okBtn = modal.querySelector('[data-deploy-plan-ok]');
  const cancelBtn = modal.querySelector('[data-deploy-plan-cancel]');
  const closeBtn = modal.querySelector('[data-close-deploy-plan]');
  if (okBtn) {
    okBtn.disabled = blockingErrors.length > 0;
    okBtn.title = blockingErrors.length > 0 ? '存在阻塞错误，无法执行' : '';
  }
  modal.classList.remove('hidden');
  refreshIcons();
  return new Promise((resolve) => {
    let settled = false;
    function cleanup() {
      if (okBtn) okBtn.onclick = null;
      if (cancelBtn) cancelBtn.onclick = null;
      if (closeBtn) closeBtn.onclick = null;
      modal.onclick = null;
      document.removeEventListener('keydown', onKey);
      if (pendingDeployPlan && pendingDeployPlan.finish === finish) pendingDeployPlan = null;
    }
    function finish(value) {
      if (settled) return;
      settled = true;
      modal.classList.add('hidden');
      cleanup();
      if (previousFocus && typeof previousFocus.focus === 'function' && previousFocus.isConnected !== false) {
        try { previousFocus.focus(); } catch { /* 忽略焦点归还失败 */ }
      }
      resolve(value);
    }
    function onKey(event) {
      if (!event) return;
      if (pendingDeployPlan && pendingDeployPlan.finish !== finish) return;
      if (event.key === 'Escape') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        finish(false);
        return;
      }
      if (event.key === 'Tab') {
        const items = deployPlanFocusable(modal);
        if (items.length === 0) return;
        const current = typeof document !== 'undefined' ? document.activeElement : null;
        let idx = items.indexOf(current);
        if (idx === -1) idx = event.shiftKey ? 0 : items.length - 1;
        const nextIdx = event.shiftKey ? (idx - 1 + items.length) % items.length : (idx + 1) % items.length;
        if (typeof event.preventDefault === 'function') event.preventDefault();
        const next = items[nextIdx];
        if (next && typeof next.focus === 'function') next.focus();
        return;
      }
      // Enter 仅当焦点位于确认按钮（且无阻塞错误）时执行
      if (event.key === 'Enter' && okBtn && event.target === okBtn && blockingErrors.length === 0) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        finish(true);
      }
    }
    if (okBtn) {
      okBtn.onclick = () => {
        if (blockingErrors.length > 0) return;
        finish(true);
      };
    }
    if (cancelBtn) cancelBtn.onclick = () => finish(false);
    if (closeBtn) closeBtn.onclick = () => finish(false);
    modal.onclick = (event) => {
      if (event.target === modal) finish(false);
    };
    pendingDeployPlan = { finish };
    document.addEventListener('keydown', onKey);
    okBtn?.focus();
  });
}

/* ---------- 访问二维码 ---------- */

function buildQrSvg(text) {
  try {
    if (!window.QRCode || typeof window.QRCode.toString !== 'function') return null;
    // margin:0 让 QR 节点尺寸更紧凑（去掉白边）；CSS 用固定宽度 96px
    return window.QRCode.toString(text, { type: 'svg', margin: 0, color: { dark: '#111827', light: '#ffffff' } });
  } catch {
    return null;
  }
}

function qrBlock(label, url) {
  const svg = buildQrSvg(url);
  return `
    <div class="qr-block">
      <div class="qr-block-code">${svg || '<span class="qr-error">二维码生成失败</span>'}</div>
      <div class="qr-block-info">
        <span class="qr-label">${escapeHtml(label)}</span>
        <span class="qr-url" title="${escapeHtml(url)}">${escapeHtml(url)}</span>
        <div class="qr-block-actions">
          <button type="button" class="btn" data-qr-open="${escapeHtml(url)}" title="新窗打开链接">
            <i data-lucide="external-link"></i><span>打开</span>
          </button>
          <button type="button" class="btn" data-qr-copy="${escapeHtml(url)}" title="复制链接">
            <i data-lucide="copy"></i><span>复制</span>
          </button>
        </div>
      </div>
    </div>`;
}

export function showQrModal(appId) {
  const app = (state.config?.apps || []).find((a) => a.id === appId);
  if (!app) return;
  const root = getRootDomain(state.config);
  const port = state.config?.gateway?.listenPort || '';
  const blocks = [];
  const nas = nasDomainFor(app, root);
  if (nas) {
    blocks.push(qrBlock('nas 域名（直连 Lucky）', `https://${nas}${port ? `:${port}` : ''}`));
  }
  const cdn = cdnDomainFor(app, root);
  if (cdn) {
    blocks.push(qrBlock('cdn 加速域名（走 ESA）', `https://${cdn}`));
  }
  const body = $('qr-modal-body');
  body.innerHTML = blocks.join('') || '<div class="qr-url">未配置域名</div>';
  $('qr-modal').classList.remove('hidden');
  refreshIcons();
}

export function closeQrModal() {
  $('qr-modal')?.classList.add('hidden');
}

/* ---------- 应用详情侧边抽屉 ---------- */

export function openAppDetailModal(appId) {
  const app = (state.config?.apps || []).find((a) => a.id === appId);
  if (!app) return;
  // 记录当前抽屉归属应用并使在途诊断响应失效
  currentDrawerAppId = String(app.id);
  diagnoseRequestSeq += 1;
  const root = getRootDomain(state.config);
  const nas = nasDomainFor(app, root);
  const cdn = cdnDomainFor(app, root);
  const port = state.config?.gateway?.listenPort || '';
  $('drawer-title-text').textContent = app.name || app.prefix || '应用详情';
  // 切换标题图标为 layout-grid（drawer 默认）
  const titleIcon = document.querySelector('#drawer-title svg');
  if (titleIcon) titleIcon.setAttribute('data-lucide', 'layout-grid');
  $('drawer-body').innerHTML = `
    <dl class="kv">
      <dt>状态</dt><dd>${`<span class="app-card-status-badge ${app.status || 'pending'}"><i data-lucide="${APP_STATUS_ICON[app.status] || APP_STATUS_ICON.pending}"></i>${APP_STATUS_TEXT[app.status] || APP_STATUS_TEXT.pending}</span>`} ${app.lastError ? `<span class="ddns-badge warn" style="margin-left:6px">${escapeHtml(app.lastError)}</span>` : ''}</dd>
      <dt>上次探测</dt><dd>${escapeHtml(app.lastCheckedAt || '—')}</dd>
      <dt>分组</dt><dd>${escapeHtml(app.group || '—')}</dd>
      <dt>域名前缀</dt><dd class="mono">${escapeHtml(app.prefix || '')}</dd>
      <dt>nas 域名</dt>
      <dd class="mono domain-cell">
        <span class="domain-text" title="${escapeHtml(nas || '')}">${escapeHtml(nas || '—')}</span>
        <span class="domain-actions">
          <button type="button" class="icon-btn" data-drawer-action="copy" data-domain="${escapeHtml(nas || '')}" title="复制 nas 域名" aria-label="复制 nas 域名" ${nas ? '' : 'disabled'}>
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
          </button>
          <button type="button" class="icon-btn" data-drawer-action="open" data-domain="${escapeHtml(nas || '')}" data-port="${escapeHtml(port)}" title="打开 nas（新窗）" aria-label="打开 nas" ${nas ? '' : 'disabled'}>
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>
          </button>
        </span>
      </dd>
      <dt>cdn 加速域名</dt>
      <dd class="mono domain-cell">
        <span class="domain-text" title="${escapeHtml(cdn || '')}">${escapeHtml(cdn || '—')}</span>
        <span class="domain-actions">
          <button type="button" class="icon-btn" data-drawer-action="copy" data-domain="${escapeHtml(cdn || '')}" title="复制 cdn 域名" aria-label="复制 cdn 域名" ${cdn ? '' : 'disabled'}>
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
          </button>
          <button type="button" class="icon-btn" data-drawer-action="open" data-domain="${escapeHtml(cdn || '')}" title="打开 cdn（新窗）" aria-label="打开 cdn" ${cdn ? '' : 'disabled'}>
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>
          </button>
        </span>
      </dd>
      <dt>内网服务</dt><dd class="mono">${escapeHtml(app.target || '')}</dd>
    </dl>
    <h4 class="drawer-section-title">开关</h4>
    <div class="drawer-toggles">
      <label class="mini-toggle" title="是否反代（写入 Lucky 子规则）">
        <input type="checkbox" data-app-toggle="luckyEnabled" data-id="${escapeHtml(app.id)}" ${app.luckyEnabled !== false ? 'checked' : ''} />
        <span class="mini-toggle-track"><span class="mini-toggle-knob"></span></span>
        <span class="mini-toggle-label">反代</span>
      </label>
      <label class="mini-toggle" title="是否加速（ESA 加速域名 + 回源）">
        <input type="checkbox" data-app-toggle="esaEnabled" data-id="${escapeHtml(app.id)}" ${app.esaEnabled !== false ? 'checked' : ''} />
        <span class="mini-toggle-track"><span class="mini-toggle-knob"></span></span>
        <span class="mini-toggle-label">加速</span>
      </label>
      <label class="mini-toggle" title="仅控制本子规则 BasicAuth">
        <input type="checkbox" data-app-toggle="webAuth" data-id="${escapeHtml(app.id)}" ${app.webAuth === true ? 'checked' : ''} />
        <span class="mini-toggle-track"><span class="mini-toggle-knob"></span></span>
        <span class="mini-toggle-label">网页认证</span>
      </label>
    </div>
    <h4 class="drawer-section-title">故障诊断</h4>
    <div class="drawer-diagnose">
      <button type="button" class="btn diagnose-run-btn" data-drawer-action="diagnose" data-id="${escapeHtml(app.id)}" title="逐步检查凭据、Lucky、ESA、DDNS、证书与探测">
        <i data-lucide="stethoscope"></i><span>诊断</span>
      </button>
      <div id="drawer-diagnose-result" class="diagnose-result" aria-live="polite"></div>
    </div>
    <h4 class="drawer-section-title">历史 / 可用率</h4>
    <div class="drawer-history" data-history-app-id="${escapeHtml(app.id)}">
      <div class="drawer-history-head">
        <div class="segmented history-range" role="group" aria-label="历史时间窗口">
          <button type="button" class="active" data-history-range="24h" aria-pressed="true">24h</button>
          <button type="button" data-history-range="7d" aria-pressed="false">7d</button>
        </div>
        <span class="history-hint">采样可能不连续（后台巡检未启用或间隔较长时）</span>
      </div>
      <div id="drawer-history-result" class="history-result" aria-live="polite">
        <div class="empty-state"><i data-lucide="loader-circle"></i><span>正在加载历史…</span></div>
      </div>
    </div>
  `;
  $('drawer-foot').innerHTML = `
    <button type="button" class="btn" data-drawer-action="qr" data-id="${escapeHtml(app.id)}" title="访问二维码">
      <i data-lucide="qr-code"></i><span>二维码</span>
    </button>
    <button type="button" class="btn" data-drawer-action="deploy" data-id="${escapeHtml(app.id)}" title="同步到 Lucky + ESA">
      <i data-lucide="refresh-cw"></i><span>同步</span>
    </button>
    <button type="button" class="btn" data-drawer-action="edit" data-id="${escapeHtml(app.id)}" title="编辑">
      <i data-lucide="edit-3"></i><span>编辑</span>
    </button>
    <button type="button" class="btn" data-drawer-action="export-app" data-id="${escapeHtml(app.id)}" title="导出为应用 JSON 文件">
      <i data-lucide="download"></i><span>导出</span>
    </button>
    <button type="button" class="btn btn-danger" data-drawer-action="delete" data-id="${escapeHtml(app.id)}" title="删除（破坏性 — 会弹确认）">
      <i data-lucide="trash-2"></i><span>删除</span>
    </button>
  `;
  openDrawer();
  refreshIcons();
  // 打开抽屉即加载默认 24h 历史（失败时在区块内展示错误空态，不抛出）
  loadAppHistory(app.id, '24h');
}

/* ---------- 应用级可用率 / 历史视图 ---------- */

// 本地时间格式化：YYYY-MM-DD HH:mm:ss（失败时间线展示用）
function formatLocalTime(ts) {
  const ms = Number(ts);
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatLatency(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `${Number.isInteger(value) ? value : value.toFixed(1)}ms`;
}

// 纯函数：把 GET /api/apps/:id/history 响应渲染为抽屉历史区块（所有动态文本一律 escapeHtml）
export function renderAppHistory(data) {
  const d = data && typeof data === 'object' ? data : {};
  const uptime = typeof d.uptime === 'number' && Number.isFinite(d.uptime) ? d.uptime : null;
  const samples = typeof d.samples === 'number' && Number.isFinite(d.samples) ? d.samples : 0;
  const uptimeText = uptime === null ? '—' : `${(uptime * 100).toFixed(1)}%`;
  const avgText = formatLatency(d.avgLatency);
  const p95Text = formatLatency(d.p95Latency);
  const failures = Array.isArray(d.failures) ? d.failures : [];
  const windowText = d.window === '7d' ? '7d' : '24h';

  let failureHtml;
  if (failures.length > 0) {
    const items = failures
      .map((f) => {
        const from = escapeHtml(formatLocalTime(f && f.from));
        const to = f && f.to === null ? '持续中' : escapeHtml(formatLocalTime(f && f.to));
        const error = f && f.error ? `<span class="history-failure-error">${escapeHtml(f.error)}</span>` : '';
        return `<li class="history-failure"><span class="history-failure-time">${from} → ${to}</span>${error}</li>`;
      })
      .join('');
    failureHtml = `<ul class="history-failures">${items}</ul>`;
  } else if (samples === 0) {
    failureHtml = '<div class="history-empty">窗口内暂无采样数据</div>';
  } else {
    failureHtml = '<div class="history-no-failure">窗口内无故障</div>';
  }

  return `
    <div class="history-metrics">
      <div class="history-metric"><span class="history-metric-label">可用率（${escapeHtml(windowText)}）</span><span class="history-metric-value">${escapeHtml(uptimeText)}</span></div>
      <div class="history-metric"><span class="history-metric-label">平均延迟</span><span class="history-metric-value">${escapeHtml(avgText)}</span></div>
      <div class="history-metric"><span class="history-metric-label">P95 延迟</span><span class="history-metric-value">${escapeHtml(p95Text)}</span></div>
      <div class="history-metric"><span class="history-metric-label">样本数</span><span class="history-metric-value">${escapeHtml(samples)}</span></div>
    </div>
    <div class="history-failures-wrap">
      <div class="history-failures-title">故障时间线</div>
      ${failureHtml}
    </div>`;
}

// 抽屉历史请求序号：切换应用/窗口时丢弃过期响应
let historyRequestSeq = 0;

// 加载并渲染抽屉内历史区块；任何失败都转为错误空态，不向调用方抛出
export async function loadAppHistory(appId, range = '24h') {
  const box = $('drawer-history-result');
  if (!box) return null;
  const win = range === '7d' ? '7d' : '24h';
  const seq = ++historyRequestSeq;
  box.innerHTML = '<div class="empty-state"><i data-lucide="loader-circle"></i><span>正在加载历史…</span></div>';
  refreshIcons();
  try {
    const data = await api.appHistory(appId, win);
    if (seq !== historyRequestSeq) return data;
    box.innerHTML = renderAppHistory(data);
    refreshIcons();
    return data;
  } catch (error) {
    if (seq !== historyRequestSeq) return null;
    const message = error && error.message ? error.message : String(error);
    box.innerHTML = `<div class="history-error"><i data-lucide="x-circle"></i><span>${escapeHtml(message)}</span></div>`;
    refreshIcons();
    return null;
  }
}

export function closeAppDetailModal() {
  closeDrawer();
}

/* ---------- 连通性自检 ---------- */

export async function runAppHealth() {
  const box = $('app-health-results');
  if (!box) return;
  box.hidden = false;
  box.innerHTML = '<div class="empty-state"><i data-lucide="loader-circle"></i><span>正在探测各域名…</span></div>';
  refreshIcons();
  try {
    const data = await api.appHealth();
    const rows = (data.results || [])
      .map((app) => {
        const chips = (app.checks || [])
          .map((c) => {
            if (c.ok) {
              return `<span class="health-chip on" title="${escapeHtml(c.url)}">${escapeHtml(c.label)} ${c.status} ${c.latency}ms</span>`;
            }
            return `<span class="health-chip off" title="${escapeHtml(c.url)}">${escapeHtml(c.label)} ✗ ${escapeHtml(c.error)}</span>`;
          })
          .join('');
        return `<div class="health-row"><span class="health-name">${escapeHtml(app.name)}</span><span class="health-chips">${chips || '<span class="health-chip off">未配置域名</span>'}</span></div>`;
      })
      .join('');
    box.innerHTML = rows || '<div class="empty-state"><i data-lucide="inbox"></i><span>暂无应用，先添加一个。</span></div>';
    // 服务端已把探测结果落盘：同步内存状态并刷新应用卡与概览异常条
    if (applyAppStatuses(data.statuses)) {
      renderApps();
      refreshSummary();
    }
    appendLog('连通自检', 'ok', `已探测 ${(data.results || []).length} 个应用`);
  } catch (error) {
    box.innerHTML = `<div class="audit-item error"><i data-lucide="x-circle"></i><span>${escapeHtml(error.message)}</span></div>`;
    appendLog('连通自检', 'error', error.message);
  }
  refreshIcons();
}

/* ---------- 引导式故障诊断与自愈 ---------- */

const DIAGNOSE_STATUS_TEXT = { ok: '通过', fail: '失败', warn: '警告', skip: '跳过' };
const DIAGNOSE_ACTION_LABELS = {
  deploy: '重新同步',
  'esa-enable': '开通 ESA',
  'esa-cname-fix': '补 CNAME',
  recheck: '重新探测',
  settings: '前往设置',
};

// 纯函数：把诊断响应渲染为步骤列表（所有动态文本一律 escapeHtml）
export function renderDiagnoseResult(data, appId) {
  const steps = Array.isArray(data?.steps) ? data.steps : [];
  const targetAppId = appId || data?.appId || data?.app?.id || '';
  const ready = data?.ready === true;
  const hasFail = steps.some((step) => step?.status === 'fail');
  const hasWarn = steps.some((step) => step?.status === 'warn');
  const summary = ready
    ? '全部通过，链路就绪'
    : hasFail
      ? '存在失败步骤，可按提示逐项修复'
      : hasWarn
        ? '部分步骤需要关注'
        : '暂无异常';
  const rows = steps
    .map((step) => {
      const status = ['ok', 'fail', 'warn', 'skip'].includes(step?.status) ? step.status : 'skip';
      const label = escapeHtml(step?.label || step?.key || '');
      const detail = escapeHtml(step?.detail || '');
      const statusText = escapeHtml(DIAGNOSE_STATUS_TEXT[status] || status);
      const fixable = step?.fixable === true && typeof step?.fixAction === 'string' && step.fixAction;
      const actionLabel = fixable ? escapeHtml(DIAGNOSE_ACTION_LABELS[step.fixAction] || '修复') : '';
      const actionBtn = fixable
        ? `<button type="button" class="btn btn-sm diagnose-action-btn" data-diagnose-action="${escapeHtml(step.fixAction)}" data-app-id="${escapeHtml(targetAppId)}">${actionLabel}</button>`
        : '';
      return `<div class="diagnose-step ${status}"><div class="diagnose-step-head"><span class="diagnose-step-status ${status}">${statusText}</span><span class="diagnose-step-label">${label}</span>${actionBtn}</div><div class="diagnose-step-detail">${detail}</div></div>`;
    })
    .join('');
  return `<div class="diagnose-title"><i data-lucide="stethoscope"></i><span>诊断步骤</span></div><div class="diagnose-summary ${ready ? 'ok' : hasFail ? 'fail' : 'warn'}">${escapeHtml(summary)}</div><div class="diagnose-steps">${rows || '<div class="empty-state"><span>暂无诊断步骤</span></div>'}</div>`;
}

// 运行诊断并把结果写入抽屉内结果区（仅当前抽屉应用且最新请求可写入，过期响应丢弃）
export async function runAppDiagnose(appId) {
  if (!appId) return null;
  const targetId = String(appId);
  const requestId = (diagnoseRequestSeq += 1);
  const box = $('drawer-diagnose-result');
  // 抽屉已切换到其它应用，或已有更新的诊断请求发出时，本请求视为过期
  const isStale = () => requestId !== diagnoseRequestSeq || (currentDrawerAppId && currentDrawerAppId !== targetId);
  if (box && !isStale()) {
    box.innerHTML = '<div class="empty-state"><i data-lucide="loader-circle"></i><span>正在诊断…</span></div>';
    refreshIcons();
  }
  try {
    const data = await api.diagnoseApp(appId);
    if (isStale()) return data;
    if (box) box.innerHTML = renderDiagnoseResult(data, appId);
    refreshIcons();
    return data;
  } catch (error) {
    if (isStale()) return null;
    const message = error && error.message ? error.message : String(error);
    if (box) {
      box.innerHTML = `<div class="diagnose-error"><i data-lucide="x-circle"></i><span>${escapeHtml(message)}</span></div>`;
    }
    appendLog('故障诊断', 'error', message);
    refreshIcons();
    return null;
  }
}

function diagnoseActionApp(appId) {
  return (state.config?.apps || []).find((a) => a.id === appId) || null;
}

// 诊断步骤动作：二次确认后复用既有写接口，完成后自动重新诊断
export async function handleDiagnoseAction(fixAction, appId) {
  const action = String(fixAction || '');
  const id = String(appId || '');
  if (action === 'settings') {
    if (isDrawerOpen()) closeDrawer();
    location.hash = '#/settings';
    return true;
  }
  const app = diagnoseActionApp(id);
  const appName = app ? app.name || app.prefix || id : id;
  try {
    if (action === 'deploy') {
      const confirmed = await confirmDialog({
        title: '重新同步应用',
        message: `确认将应用 ${appName} 重新同步到 Lucky / ESA？`,
        okLabel: '继续',
      });
      if (!confirmed) {
        appendLog('故障诊断', 'warn', `用户取消重新同步 ${appName}`);
        return false;
      }
      let plan = null;
      try {
        const planned = await api.deployPlan({ appIds: [id] });
        plan = planned.plan || null;
      } catch (error) {
        appendLog('部署预演', 'warn', `预演不可用，改为直接同步：${error.message}`);
      }
      if (plan) {
        const ok = await showDeployPlan(plan, `诊断修复 ${appName}`);
        if (!ok) {
          appendLog('故障诊断', 'warn', `用户取消部署预演 ${appName}`);
          return false;
        }
      }
      const opts = plan ? { planHash: plan.planHash, confirm: true } : {};
      // 与其他部署入口共享进行中标记，避免诊断修复与一键/批量部署并发执行
      if (deployInFlight) {
        showToast('部署正在进行中，请等待当前部署完成', 'warn');
        appendLog('故障诊断', 'warn', `部署正在进行中，跳过重新同步 ${appName}`);
        return false;
      }
      deployInFlight = true;
      resetDeployRollbackOffer();
      let data;
      try {
        data = await api.deploy(gatherConfig(), id, null, opts);
      } finally {
        deployInFlight = false;
      }
      if (data?.config) {
        setConfig(data.config);
        fillFormFromConfig(data.config);
      }
      setSaveState('已保存', true);
      appendLog('故障诊断', 'ok', `应用 ${appName} 已重新同步`);
      handleDeployRollbackOutcome(data, '诊断修复', () => {
        showBanner('重新同步完成', 'ok');
      });
      refreshSummary();
      await runAppDiagnose(id);
      return true;
    }
    if (action === 'esa-enable') {
      if (!app) {
        appendLog('故障诊断', 'error', `找不到应用 ${id}`);
        return false;
      }
      const root = getRootDomain(state.config);
      const cdn = cdnDomainFor(app, root);
      const nas = nasDomainFor(app, root);
      const confirmed = await confirmDialog({
        title: '开通 ESA 加速',
        message: `确认为 ${cdn || appName} 创建 ESA 加速域名并同步 DDNS？`,
        okLabel: '开通',
      });
      if (!confirmed) {
        appendLog('故障诊断', 'warn', `用户取消开通 ESA ${appName}`);
        return false;
      }
      const result = await api.enableDomain(cdn, nas);
      appendLog('故障诊断', 'ok', result?.message || `${cdn} 已开通 ESA 加速`);
      showBanner('ESA 加速域名已就绪', 'ok');
      refreshSummary();
      await runAppDiagnose(id);
      return true;
    }
    if (action === 'esa-cname-fix') {
      const confirmed = await confirmDialog({
        title: '补全 ESA CNAME',
        message: `确认为应用 ${appName} 补全 ESA 加速域名与 DDNS CNAME？`,
        okLabel: '修复',
      });
      if (!confirmed) {
        appendLog('故障诊断', 'warn', `用户取消补 CNAME ${appName}`);
        return false;
      }
      const result = await api.fixEsaCname(id);
      appendLog('故障诊断', 'ok', result?.message || `应用 ${appName} CNAME 修复完成`);
      refreshSummary();
      await runAppDiagnose(id);
      return true;
    }
    if (action === 'recheck') {
      const confirmed = await confirmDialog({
        title: '重新探测',
        message: `确认重新探测应用 ${appName} 的 CDN 可达性？`,
        okLabel: '探测',
      });
      if (!confirmed) {
        appendLog('故障诊断', 'warn', `用户取消重新探测 ${appName}`);
        return false;
      }
      const result = await api.appRecheck(id);
      if (result && result.ok === false) {
        appendLog('故障诊断', 'error', result.error || '重新探测失败');
        showToast(result.error || '重新探测失败', 'err');
        return false;
      }
      appendLog('故障诊断', 'ok', result?.message || `应用 ${appName} 已重新探测`);
      refreshSummary();
      await runAppDiagnose(id);
      return true;
    }
    appendLog('故障诊断', 'warn', `未知修复动作：${action}`);
    return false;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    appendLog('故障诊断', 'error', message);
    showToast(message, 'err');
    return false;
  }
}

/* ---------- 分组选择与批量操作 ---------- */

// 全选/取消全选当前筛选后可见且所在分组未折叠的应用
export function setVisibleAppsSelection(checked) {
  const selectable = selectableAppsOf();
  for (const app of selectable) {
    if (checked) selectedAppIds.add(app.id);
    else selectedAppIds.delete(app.id);
  }
  renderApps();
  return [...selectedAppIds];
}

// 单个卡片复选框勾选/取消：立即重绘以同步卡片高亮与批量栏提示
export function setAppSelected(appId, checked) {
  const id = String(appId || '');
  if (!id) return false;
  if (checked) selectedAppIds.add(id);
  else selectedAppIds.delete(id);
  renderApps();
  return selectedAppIds.has(id);
}

// 移除当前筛选或折叠分组之外仍被选中的项，保留当前可选项
export function clearHiddenSelectedApps() {
  for (const id of hiddenSelectedIds()) selectedAppIds.delete(id);
  renderApps();
  return selectedAppIdsInOrder();
}

// 折叠/展开某个分组（状态存模块级 Set，重渲染后保持）
export function toggleGroupCollapsed(group) {
  const name = String(group ?? '').trim() || UNGROUPED_GROUP;
  if (collapsedGroups.has(name)) collapsedGroups.delete(name);
  else collapsedGroups.add(name);
  renderApps();
  return !collapsedGroups.has(name);
}

// 批量修改字段切换时联动值控件：分组用文本输入，开关字段用开/关下拉
export function syncBatchPatchValueOptions() {
  const field = $('batch-patch-field')?.value || 'group';
  const isGroup = field === 'group';
  const valueSelect = $('batch-patch-value');
  if (valueSelect) valueSelect.hidden = isGroup;
  const groupInput = $('batch-patch-group-value');
  if (groupInput) {
    groupInput.hidden = !isGroup;
    groupInput.placeholder = '分组名称（留空表示未分组）';
  }
  const label = BATCH_PATCH_LABELS[field] || field;
  const apply = $('batch-patch-apply');
  if (apply) apply.title = `将「${label}」批量应用到选中应用`;
}

function selectedAppLabel(appId) {
  const app = (state.config?.apps || []).find((a) => a.id === appId);
  return app ? app.name || app.prefix || appId : appId;
}

// 批量重测：逐项写入日志，成功项进入 building 并轮询直至收敛；单个失败不影响其余
export async function batchRecheckSelected(opts = {}) {
  const ids = selectedAppIdsInOrder();
  if (ids.length === 0) {
    showToast('请先选择要重测的应用', 'warn');
    return null;
  }
  const targets = ids.filter((id) => !recheckingAppIds.has(id));
  if (targets.length === 0) {
    showToast('所选应用正在检测中', 'warn');
    return null;
  }
  targets.forEach((id) => recheckingAppIds.add(id));
  renderApps();
  appendLog('批量重测', 'ok', `开始重新探测 ${targets.length} 个应用`);
  try {
    const data = await api.appRecheckBatch(targets);
    const items = Array.isArray(data.items) ? data.items : [];
    const started = [];
    const successLabels = [];
    const failLabels = [];
    for (const item of items) {
      const itemId = String(item.appId ?? item.id ?? '');
      const label = selectedAppLabel(itemId);
      if (item.ok) {
        started.push(itemId);
        const app = (state.config?.apps || []).find((a) => a && String(a.id) === itemId);
        if (app) {
          app.status = 'building';
          app.lastError = '';
        }
        appendLog('批量重测', 'ok', `${label}：${item.message || '已重新探测'}`);
      } else {
        recheckingAppIds.delete(itemId);
        failLabels.push(`${label}：${item.error || '重新探测失败'}`);
        appendLog('批量重测', 'error', `${label}：${item.error || '重新探测失败'}`);
      }
    }
    for (const id of targets) {
      if (!items.some((item) => String(item.appId ?? item.id ?? '') === id)) recheckingAppIds.delete(id);
    }
    renderApps();
    Promise.resolve(refreshSummary()).catch(() => {});
    if (started.length > 0) await pollRecheckTargets(started, opts);
    for (const id of started) {
      const label = selectedAppLabel(id);
      const app = (state.config?.apps || []).find((a) => a && String(a.id) === id);
      if (app && app.status === 'failed') {
        failLabels.push(`${label}：${app.lastError || '探测失败'}`);
        appendLog('批量重测', 'error', `${label}：${app.lastError || '探测失败'}`);
      } else {
        successLabels.push(label);
      }
    }
    const okCount = successLabels.length;
    const failCount = failLabels.length;
    const detail = [
      okCount > 0 ? `成功 ${okCount}（${successLabels.join('、')}）` : null,
      failCount > 0 ? `失败 ${failCount}（${failLabels.join('；')}）` : null,
    ].filter(Boolean).join('，');
    const summaryMessage = `批量重测完成：${detail || '成功 0，失败 0'}`;
    appendLog('批量重测', failCount > 0 ? 'warn' : 'ok', summaryMessage);
    showToast(summaryMessage, failCount > 0 ? 'warn' : 'ok');
    refreshIcons();
    return { ...(data || {}), message: summaryMessage };
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    appendLog('批量重测', 'error', message);
    showToast(`批量重测失败：${message}`, 'err');
    return null;
  } finally {
    targets.forEach((id) => recheckingAppIds.delete(id));
    renderApps();
  }
}

// 批量同步：先只读预演（仅选中 appIds）→ 确认 → 携带 planHash 执行 → 逐应用结果
export async function batchDeploySelected() {
  // 与 deployApps 共享同步加锁：任何 await 之前先占位，避免并发部署/重复预演
  if (deployInFlight) {
    showToast('部署正在进行中，请等待当前部署完成', 'warn');
    return null;
  }
  const ids = selectedAppIdsInOrder();
  if (ids.length === 0) {
    showToast('请先选择要同步的应用', 'warn');
    return null;
  }
  deployInFlight = true;
  setDeployLoading(true);
  resetDeployRollbackOffer();
  const parts = currentParts();
  const scopeText = `批量同步 ${ids.length} 个应用`;
  try {
    appendLog(scopeText, 'ok', '开始预演');
    let plan = null;
    try {
      const planned = await api.deployPlan({ appIds: ids, parts });
      plan = planned.plan || null;
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      appendLog('部署预演', 'error', `预演失败：${message}`);
      showBanner(message, 'err');
      return null;
    }
    if (!plan) {
      showBanner('部署预演未返回计划', 'err');
      return null;
    }
    const confirmed = await showDeployPlan(plan, scopeText);
    if (!confirmed) {
      appendLog(scopeText, 'warn', '用户取消批量同步');
      return null;
    }
    const data = await api.deploy(state.config, null, parts, { appIds: ids, planHash: plan.planHash, confirm: true });
    if (data.config) {
      setConfig(data.config);
      fillFormFromConfig(data.config);
    }
    setSaveState('已保存', true);
    const items = Array.isArray(data.items) ? data.items : [];
    const failedItems = items.filter((item) => item.status !== 'ok');
    for (const item of items) {
      const label = selectedAppLabel(item.appId);
      if (item.status === 'ok') appendLog(scopeText, 'ok', `${label}：同步成功`);
      else appendLog(scopeText, item.status === 'failed' ? 'error' : 'warn', `${label}：${item.error || '部分步骤失败'}`);
    }
    appendLog(
      scopeText,
      failedItems.length ? 'warn' : 'ok',
      `应用结果：成功 ${items.length - failedItems.length}，异常 ${failedItems.length}`,
    );
    const bannerType = data.status && data.status !== 'ok' ? 'err' : failedItems.length ? 'warn' : 'ok';
    const tone = bannerType === 'warn' ? 'ok' : bannerType;
    const baseMessage = data.message || (failedItems.length ? '批量同步部分失败' : '批量同步完成');
    if (data && data.rolledBack) {
      const message = rolledBackBannerMessage(data);
      appendLog('部署回滚', 'warn', message);
      showBanner(message, 'err');
    } else if (deploySnapshotFile(data)) {
      const snapshotFile = deploySnapshotFile(data);
      showDeployRollbackOffer(snapshotFile);
      showBanner(`已部署：${baseMessage}（部署前快照：${snapshotFile}）`, tone);
    } else {
      showBanner(baseMessage, tone);
    }
    renderApps();
    refreshSummary().catch(() => {});
    return data;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    appendLog(scopeText, 'error', message);
    showBanner(message, 'err');
    return null;
  } finally {
    deployInFlight = false;
    setDeployLoading(false);
  }
}

// 批量导出：下载 edgelink-apps.json（edgelink-apps/v1 包装）
export async function batchExportSelected() {
  const ids = selectedAppIdsInOrder();
  if (ids.length === 0) {
    showToast('请先选择要导出的应用', 'warn');
    return null;
  }
  try {
    const data = await api.exportApps(ids);
    const payload = {
      schema: data.schema || 'edgelink-apps/v1',
      apps: Array.isArray(data.apps) ? data.apps : [],
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'edgelink-apps.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    appendLog('批量导出', 'ok', `已导出 ${payload.apps.length} 个应用`);
    showToast(`已导出 ${payload.apps.length} 个应用`, 'ok');
    return payload;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    appendLog('批量导出', 'error', `导出失败：${message}`);
    showToast(`导出失败：${message}`, 'err');
    return null;
  }
}

// 批量删除：首次确认（含 purge 勾选）→ dryRun 预览 → 二次确认 → 携带 confirmToken 执行
export async function batchDeleteSelected() {
  const ids = selectedAppIdsInOrder();
  if (ids.length === 0) {
    showToast('请先选择要删除的应用', 'warn');
    return null;
  }
  const names = ids.map((id) => selectedAppLabel(id));
  const hiddenCount = ids.filter((id) => !selectableAppsOf().some((app) => app.id === id)).length;
  const first = await confirmDialog({
    title: '批量删除应用',
    message: `即将删除以下 ${ids.length} 个应用${hiddenCount > 0 ? `（其中 ${hiddenCount} 个在当前筛选或折叠分组外）` : ''}：\n${names.map((name) => `- ${name}`).join('\n')}\n\n此操作不可撤销，建议先通过预览确认影响范围。`,
    okLabel: '下一步：预览',
    danger: true,
    checkbox: { label: '同时清理 ESA 加速域名与 DDNS CNAME（purge，不可撤销）', checked: false },
  });
  const confirmed = typeof first === 'object' && first !== null ? first.confirmed === true : first === true;
  const purge = typeof first === 'object' && first !== null ? first.checked === true : false;
  if (!confirmed) {
    appendLog('批量删除', 'warn', '用户取消批量删除');
    return null;
  }
  let dry;
  try {
    dry = await api.batchDeleteDryRun(ids, { purge });
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    appendLog('批量删除', 'error', `dryRun 失败：${message}`);
    showToast(`dryRun 失败：${message}`, 'err');
    return null;
  }
  const dryItems = Array.isArray(dry.items) ? dry.items : [];
  const summary = dry.summary || {};
  const previewLines = dryItems.map((item) => {
    const wr = item.willRemove || {};
    const effects = [
      wr.luckySubRule ? `Lucky 子规则 ${wr.luckySubRule.key || ''}` : '',
      wr.esaDomain ? `ESA 加速域名 ${wr.esaDomain}` : '',
      wr.ddnsRecord ? `DDNS CNAME ${wr.ddnsRecord}` : '',
    ].filter(Boolean);
    return `- ${item.name || item.appId || ''}（${item.prefix || ''}）：${effects.length ? effects.join('、') : '仅删除配置'}`;
  });
  const previewText = [
    `应用数：${summary.count ?? ids.length}`,
    `域名前缀：${(summary.prefixes || []).join('、') || '—'}`,
    `ESA 加速域名：${(summary.esaDomains || []).join('、') || '—'}`,
    `DDNS 记录：${(summary.ddnsRecords || []).join('、') || '—'}`,
    ...previewLines,
  ].join('\n');
  const second = await confirmDialog({
    title: '确认批量删除',
    message: `dryRun 预览：\n${previewText}\n\n${purge ? '将同时清理 ESA 加速域名与 DDNS CNAME（purge）。' : '仅删除应用配置（不清理 ESA / DDNS）。'}\n确认执行？此操作不可撤销。`,
    okLabel: '删除',
    danger: true,
  });
  if (!second) {
    appendLog('批量删除', 'warn', 'dryRun 预览后取消批量删除');
    return null;
  }
  try {
    const result = await api.batchDelete(ids, { purge, confirmToken: dry.confirmToken });
    if (result.config) setConfig(result.config);
    const items = Array.isArray(result.items) ? result.items : [];
    const failedItems = items.filter((item) => item.ok === false);
    for (const item of items) {
      if (item.ok === false) {
        appendLog('批量删除', 'error', `${selectedAppLabel(item.appId)}：${item.error || '删除失败'}`);
        continue;
      }
      (Array.isArray(item.logs) ? item.logs : []).forEach((log) => {
        appendLog('批量删除', log && log.status === 'error' ? 'error' : 'ok', `${selectedAppLabel(item.appId)}：${log?.step}: ${log?.detail}`);
      });
    }
    ids.forEach((id) => selectedAppIds.delete(id));
    renderApps();
    appendLog(
      '批量删除',
      failedItems.length ? 'warn' : 'ok',
      `批量删除完成：成功 ${items.length - failedItems.length}，失败 ${failedItems.length}`,
    );
    showToast(result.message || '批量删除完成', failedItems.length ? 'warn' : 'ok');
    refreshSummary().catch(() => {});
    return result;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    appendLog('批量删除', 'error', message);
    showToast(`批量删除失败：${message}`, 'err');
    return null;
  }
}

// 批量修改：白名单字段 group / luckyEnabled / esaEnabled / webAuth
export async function applyBatchPatch() {
  const ids = selectedAppIdsInOrder();
  if (ids.length === 0) {
    showToast('请先选择要修改的应用', 'warn');
    return null;
  }
  const field = $('batch-patch-field')?.value || 'group';
  let value;
  if (field === 'group') {
    value = ($('batch-patch-group-value')?.value || '').trim();
  } else {
    value = ($('batch-patch-value')?.value || 'on') === 'on';
  }
  const label = BATCH_PATCH_LABELS[field] || field;
  const valueText = field === 'group' ? value || '（未分组）' : value ? '开' : '关';
  const hiddenCount = ids.filter((id) => !selectableAppsOf().some((app) => app.id === id)).length;
  const names = ids.map((id) => selectedAppLabel(id));
  const confirmed = await confirmDialog({
    title: '批量修改',
    message: `将选中的 ${ids.length} 个应用${hiddenCount > 0 ? `（其中 ${hiddenCount} 个在当前筛选或折叠分组外）` : ''}的「${label}」修改为 ${valueText}？\n${names.map((name) => `- ${name}`).join('\n')}${field === 'group' ? '' : '\n\n修改 Lucky 反代 / ESA 加速开关会触发对应应用重新部署。'}`,
    okLabel: '应用',
  });
  if (!confirmed) {
    appendLog('批量修改', 'warn', '用户取消批量修改');
    return null;
  }
  appendLog('批量修改', 'ok', `开始批量修改 ${ids.length} 个应用：${label} → ${valueText}`);
  try {
    const data = await api.batchPatch(ids, { [field]: value });
    if (data.config) setConfig(data.config);
    const items = Array.isArray(data.items) ? data.items : [];
    const failedItems = items.filter((item) => item.ok === false);
    for (const item of items) {
      const appLabel = selectedAppLabel(item.appId);
      (Array.isArray(item.logs) ? item.logs : []).forEach((log) => {
        appendLog('批量同步', log && log.status === 'error' ? 'error' : 'ok', `${appLabel}：${log?.step}: ${log?.detail}`);
      });
      if (item.ok === false) appendLog('批量修改', 'error', `${appLabel}：${item.error || '修改失败'}`);
    }
    const failed = typeof data.failed === 'number' ? data.failed : failedItems.length;
    const updated = typeof data.updated === 'number' ? data.updated : items.length - failed;
    appendLog('批量修改', failed > 0 ? 'warn' : 'ok', data.message || `批量修改完成：成功 ${updated}，失败 ${failed}`);
    showToast(data.message || '批量修改完成', failed > 0 ? 'warn' : 'ok');
    renderApps();
    refreshSummary().catch(() => {});
    return data;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    appendLog('批量修改', 'error', message);
    showToast(`批量修改失败：${message}`, 'err');
    return null;
  }
}
