// G6：全局命令面板（Ctrl/Cmd+K）与键盘可达性辅助
// 无依赖原生 ESM：不 import 其它模块；动态文本一律本地 esc() 转义。
// 动作通过既有自定义事件解耦：
//   - edgelink:open-app / edgelink:diagnose-app（由 main.js 复用抽屉/诊断）
//   - edgelink:command（由 main.js 分发页面/主题/部署预演/重测/告警/证书动作）

const PALETTE_ID = 'command-palette';
const INPUT_ID = 'command-palette-input';
const LIST_ID = 'command-palette-list';

const PAGES = [
  { page: 'overview', label: '概览' },
  { page: 'apps', label: '应用管理' },
  { page: 'settings', label: '设置' },
  { page: 'logs', label: '日志' },
];

const THEMES = [
  { id: 'neon', label: '霓虹深空' },
  { id: 'aurora', label: '幻彩玻璃' },
  { id: 'brutal-sun', label: '粗野·黄黑' },
  { id: 'brutal-ocean', label: '粗野·橙蓝' },
  { id: 'brutal-berry', label: '粗野·莓紫' },
  { id: 'terminal', label: '终端绿' },
];

const STATIC_ACTIONS = [
  {
    id: 'action:health-run',
    action: 'command',
    command: 'health-run',
    label: '连通自检（重新探测全部应用）',
    hint: '动作',
    keywords: 'health run 连通自检 健康 探测 全部应用',
  },
  {
    id: 'action:deploy-plan',
    action: 'command',
    command: 'deploy-plan',
    label: '一键部署（先预演差异）',
    hint: '部署',
    keywords: 'deploy plan 部署 同步 预演 差异 全部应用',
  },
  {
    id: 'action:refresh-alerts',
    action: 'command',
    command: 'refresh-alerts',
    label: '刷新告警',
    hint: '告警',
    keywords: 'alerts refresh 告警 刷新 通知',
  },
  {
    id: 'action:open-certs',
    action: 'command',
    command: 'open-certs',
    label: '查看证书状态',
    hint: '证书',
    keywords: 'certs status 证书 状态 查看',
  },
  {
    id: 'action:refresh-certs',
    action: 'command',
    command: 'refresh-certs',
    label: '立即刷新证书状态',
    hint: '证书',
    keywords: 'certs refresh 证书 状态 刷新 立即',
  },
];

const state = {
  open: false,
  options: {},
  items: [],
  filtered: [],
  activeIndex: -1,
  documentBound: false,
};

function esc(value) {
  return String(value === undefined || value === null ? '' : value).replace(/[&<>"']/g, (ch) => {
    if (ch === '&') return '&amp;';
    if (ch === '<') return '&lt;';
    if (ch === '>') return '&gt;';
    if (ch === '"') return '&quot;';
    return '&#39;';
  });
}

function $(id) {
  return typeof document !== 'undefined' && document && typeof document.getElementById === 'function'
    ? document.getElementById(id)
    : null;
}

function getAppsFromOptions() {
  let apps = [];
  try {
    if (state.options && typeof state.options.getApps === 'function') apps = state.options.getApps();
  } catch {
    apps = [];
  }
  if (!Array.isArray(apps) && typeof window !== 'undefined' && Array.isArray(window.__edgelinkPaletteApps)) {
    apps = window.__edgelinkPaletteApps;
  }
  return Array.isArray(apps) ? apps : [];
}

export function buildPaletteItems(apps = []) {
  const items = [];
  const list = Array.isArray(apps) ? apps : [];
  for (const app of list) {
    if (!app || typeof app !== 'object') continue;
    const id = app.id === undefined || app.id === null ? '' : String(app.id);
    if (!id) continue;
    const name = app.name ? String(app.name) : app.prefix ? String(app.prefix) : id;
    const appInfo = [name, id, app.prefix, app.customDomain, app.target, app.group]
      .filter((v) => v !== undefined && v !== null && v !== '')
      .map((v) => String(v))
      .join(' ');
    const meta = [app.prefix, app.customDomain, app.target]
      .filter((v) => v !== undefined && v !== null && v !== '')
      .map((v) => String(v))
      .join(' · ');
    items.push({
      id: `open:${id}`,
      action: 'open-app',
      appId: id,
      label: `打开应用：${name}`,
      hint: `应用${meta ? ` · ${meta}` : ''}`,
      keywords: `${appInfo} 打开应用 open app 应用`,
    });
    items.push({
      id: `diagnose:${id}`,
      action: 'diagnose-app',
      appId: id,
      label: `诊断：${name}`,
      hint: '故障诊断',
      keywords: `${appInfo} 诊断 diagnose 故障`,
    });
    items.push({
      id: `deploy:${id}`,
      action: 'command',
      command: 'deploy-plan',
      appId: id,
      label: `同步/部署预演：${name}`,
      hint: '部署预演',
      keywords: `${appInfo} 同步 部署 预演 deploy sync`,
    });
    items.push({
      id: `recheck:${id}`,
      action: 'command',
      command: 'recheck-app',
      appId: id,
      label: `重新探测：${name}`,
      hint: '重新探测',
      keywords: `${appInfo} 探测 重测 重新探测 recheck`,
    });
  }
  for (const p of PAGES) {
    items.push({
      id: `page:${p.page}`,
      action: 'navigate',
      page: p.page,
      label: `切换到 ${p.label}`,
      hint: '页面导航',
      keywords: `${p.page} ${p.label} 切换页面 页面 导航 navigate`,
    });
  }
  for (const t of THEMES) {
    items.push({
      id: `theme:${t.id}`,
      action: 'theme',
      theme: t.id,
      label: `切换主题：${t.label}`,
      hint: '主题',
      keywords: `${t.id} ${t.label} theme 主题 切换主题 外观`,
    });
  }
  for (const action of STATIC_ACTIONS) {
    items.push({ ...action });
  }
  return items;
}

export function filterPaletteItems(items, query) {
  const list = Array.isArray(items) ? items : [];
  const q = String(query === undefined || query === null ? '' : query)
    .trim()
    .toLowerCase();
  if (!q) return list.slice();
  const tokens = q.split(/\s+/).filter(Boolean);
  return list.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    const hay = [item.id, item.label, item.hint, item.keywords, item.appId, item.page, item.theme, item.command]
      .filter((v) => v !== undefined && v !== null)
      .map((v) => String(v))
      .join(' ')
      .toLowerCase();
    return tokens.every((token) => hay.includes(token));
  });
}

export function getCommandPaletteState() {
  return {
    open: state.open === true,
    activeIndex: state.activeIndex,
    count: state.filtered.length,
    items: state.filtered.map((item) => ({
      id: item.id,
      label: item.label,
      hint: item.hint,
      action: item.action,
      appId: item.appId,
      command: item.command,
      page: item.page,
      theme: item.theme,
    })),
  };
}

export function renderCommandPalette() {
  const list = $(LIST_ID);
  if (!list) return false;
  const items = state.filtered;
  if (items.length === 0) {
    state.activeIndex = -1;
    list.innerHTML = '<div class="command-palette-empty"><i data-lucide="search-x"></i><span>没有匹配的应用或动作</span></div>';
    return true;
  }
  if (!Number.isInteger(state.activeIndex) || state.activeIndex < 0 || state.activeIndex >= items.length) {
    state.activeIndex = 0;
  }
  list.innerHTML = items
    .map((item, index) => {
      const active = index === state.activeIndex;
      return (
        `<button type="button" class="command-palette-item${active ? ' active' : ''}" role="option" aria-selected="${active ? 'true' : 'false'}" ` +
        `data-palette-index="${index}" data-palette-action="${esc(item.action)}">` +
        `<span class="command-palette-item-label">${esc(item.label)}</span>` +
        `<span class="command-palette-item-hint">${esc(item.hint || '')}</span>` +
        '</button>'
      );
    })
    .join('');
  return true;
}

function updatePaletteFilter() {
  const input = $(INPUT_ID);
  state.filtered = filterPaletteItems(state.items, input ? input.value : '');
  state.activeIndex = state.filtered.length > 0 ? 0 : -1;
  renderCommandPalette();
}

export function openCommandPalette() {
  if (typeof document === 'undefined') return false;
  const root = $(PALETTE_ID);
  if (!root) return false;
  state.open = true;
  if (root.classList && typeof root.classList.remove === 'function') root.classList.remove('hidden');
  root.hidden = false;
  state.items = buildPaletteItems(getAppsFromOptions());
  state.filtered = state.items.slice();
  state.activeIndex = state.filtered.length > 0 ? 0 : -1;
  const input = $(INPUT_ID);
  if (input) {
    input.value = '';
    if (typeof input.focus === 'function') input.focus();
    if (typeof input.select === 'function') input.select();
  }
  renderCommandPalette();
  return true;
}

export function closeCommandPalette() {
  if (typeof document === 'undefined') return false;
  const root = $(PALETTE_ID);
  if (root) {
    if (root.classList && typeof root.classList.add === 'function') root.classList.add('hidden');
    root.hidden = true;
  }
  state.open = false;
  state.activeIndex = -1;
  return true;
}

export function toggleCommandPalette() {
  return state.open ? closeCommandPalette() : openCommandPalette();
}

export function moveCommandPaletteSelection(delta) {
  if (!state.open || state.filtered.length === 0) return -1;
  const length = state.filtered.length;
  const step = Number.isFinite(Number(delta)) ? Math.trunc(Number(delta)) : 0;
  const current = state.activeIndex < 0 ? 0 : state.activeIndex;
  state.activeIndex = (((current + step) % length) + length) % length;
  renderCommandPalette();
  return state.activeIndex;
}

function dispatchWindowEvent(type, detail) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return null;
  const ev = typeof CustomEvent === 'function' ? new CustomEvent(type, { detail }) : { type, detail };
  try {
    window.dispatchEvent(ev);
  } catch {
    // 自定义事件派发失败不应阻断面板关闭
  }
  return ev;
}

export function executePaletteItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (state.options && typeof state.options.onCommand === 'function') {
    try {
      state.options.onCommand(item);
    } catch {
      // 回调异常不阻断事件兜底
    }
  }
  if (item.action === 'open-app') {
    dispatchWindowEvent('edgelink:open-app', { appId: String(item.appId || '') });
  } else if (item.action === 'diagnose-app') {
    dispatchWindowEvent('edgelink:diagnose-app', { appId: String(item.appId || '') });
  } else if (item.action === 'navigate') {
    dispatchWindowEvent('edgelink:command', { command: 'navigate', page: item.page });
  } else if (item.action === 'theme') {
    dispatchWindowEvent('edgelink:command', { command: 'theme', theme: item.theme });
  } else if (item.action === 'command') {
    const detail = { command: item.command };
    if (item.appId !== undefined && item.appId !== null && item.appId !== '') detail.appId = String(item.appId);
    dispatchWindowEvent('edgelink:command', detail);
  } else {
    return false;
  }
  return true;
}

export function executeActivePaletteItem() {
  if (!state.open) return false;
  const item = state.filtered[state.activeIndex];
  if (!item) return false;
  closeCommandPalette();
  return executePaletteItem(item);
}

function findClosest(target, selector) {
  if (!target || typeof target.closest !== 'function') return null;
  try {
    return target.closest(selector);
  } catch {
    return null;
  }
}

function isPaletteOwnTarget(target) {
  if (!target || typeof target !== 'object') return false;
  if (target.id === INPUT_ID || target.id === PALETTE_ID) return true;
  return Boolean(findClosest(target, '#command-palette'));
}

function isEditableTarget(target) {
  if (!target || typeof target !== 'object') return false;
  const tag = String(target.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable === true) return true;
  if (typeof target.getAttribute === 'function') {
    const editable = target.getAttribute('contenteditable');
    if (editable !== null && editable !== undefined && editable !== 'false') return true;
  }
  return Boolean(findClosest(target, 'input, textarea, select, [contenteditable="true"]'));
}

function isDialogTarget(target) {
  if (!target || typeof target !== 'object') return false;
  if (typeof target.getAttribute === 'function' && target.getAttribute('role') === 'dialog') return true;
  return Boolean(findClosest(target, '.modal, [role="dialog"]'));
}

function handlePaletteClick(event) {
  const target = event && event.target;
  if (!target) return;
  const root = $(PALETTE_ID);
  if (target === root || root === target) {
    closeCommandPalette();
    return;
  }
  if (findClosest(target, '[data-close-palette]')) {
    closeCommandPalette();
    return;
  }
  const itemEl = findClosest(target, '[data-palette-index]');
  if (!itemEl) return;
  const rawIndex = itemEl.dataset ? itemEl.dataset.paletteIndex : null;
  const idx = rawIndex !== undefined && rawIndex !== null && rawIndex !== '' ? Number(rawIndex) : NaN;
  if (Number.isInteger(idx) && idx >= 0 && idx < state.filtered.length) {
    state.activeIndex = idx;
    executeActivePaletteItem();
  }
}

export function handleCommandPaletteKeydown(event) {
  if (!event || typeof event !== 'object') return false;
  const key = event.key === undefined || event.key === null ? '' : String(event.key);
  const isModK = (event.ctrlKey === true || event.metaKey === true) && key.toLowerCase() === 'k';
  if (isModK) {
    if (typeof event.preventDefault === 'function') event.preventDefault();
    toggleCommandPalette();
    return true;
  }
  if (state.open && key === 'Escape') {
    if (typeof event.preventDefault === 'function') event.preventDefault();
    closeCommandPalette();
    return true;
  }
  const paletteOwn = isPaletteOwnTarget(event.target);
  if (state.open) {
    // 焦点在其它输入框/下拉/对话框时，不拦截方向键与 Enter，避免干扰输入
    if (!paletteOwn && (isEditableTarget(event.target) || isDialogTarget(event.target))) return false;
    if (key === 'ArrowDown') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      moveCommandPaletteSelection(1);
      return true;
    }
    if (key === 'ArrowUp') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      moveCommandPaletteSelection(-1);
      return true;
    }
    if (key === 'Enter') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      executeActivePaletteItem();
      return true;
    }
    return false;
  }
  if (isEditableTarget(event.target) || isDialogTarget(event.target) || paletteOwn) return false;
  if (key === '/') {
    const search = $('app-search');
    if (search && typeof search.focus === 'function') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      search.focus();
      if (typeof search.select === 'function') search.select();
      return true;
    }
  }
  return false;
}

export function initCommandPalette(options = {}) {
  if (typeof document === 'undefined') return false;
  state.options = options && typeof options === 'object' ? options : {};
  if (!state.documentBound && typeof document.addEventListener === 'function') {
    state.documentBound = true;
    document.addEventListener('keydown', handleCommandPaletteKeydown);
  }
  const root = $(PALETTE_ID);
  if (root && typeof root.addEventListener === 'function' && root.__edgelinkPaletteBound !== true) {
    root.__edgelinkPaletteBound = true;
    root.addEventListener('click', handlePaletteClick);
  }
  const input = $(INPUT_ID);
  if (input && typeof input.addEventListener === 'function' && input.__edgelinkPaletteBound !== true) {
    input.__edgelinkPaletteBound = true;
    input.addEventListener('input', updatePaletteFilter);
  }
  const list = $(LIST_ID);
  if (list && typeof list.addEventListener === 'function' && list.__edgelinkPaletteListBound !== true) {
    list.__edgelinkPaletteListBound = true;
    list.addEventListener('click', handlePaletteClick);
  }
  return true;
}
