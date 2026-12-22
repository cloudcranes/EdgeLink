// 差异预览渲染与共享模态（无依赖 ESM，供快照回滚与配置导入复用）。
// 所有动态文本一律经 escapeHtml 转义；secret 字段只显示脱敏提示，绝不输出真实值。
// diffConfig 形状：
// {
//   apps: { added: [{ id, name, prefix, customDomain }], removed: [...], changed: [{ id, name, fields: [{ field, before, after, secret? }] }] },
//   settings: [{ path, before, after, secret? }],
//   summary: { added, removed, changed, settings }
// }

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function createEmptyDiff() {
  return {
    apps: { added: [], removed: [], changed: [] },
    settings: [],
    summary: { added: 0, removed: 0, changed: 0, settings: 0 },
  };
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

// 兼容后端包装形态 { ok, diff } / { ok, diffConfig } / 裸 diffConfig；未知响应归一为空差异
export function normalizeDiff(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return createEmptyDiff();
  }
  const wrappedDiff = asObject(payload.diff);
  if (wrappedDiff) return normalizeDiff(wrappedDiff);
  const wrappedDiffConfig = asObject(payload.diffConfig);
  if (wrappedDiffConfig) return normalizeDiff(wrappedDiffConfig);
  const rawApps = asObject(payload.apps) || {};
  const added = Array.isArray(rawApps.added) ? rawApps.added.filter((item) => item && typeof item === 'object') : [];
  const removed = Array.isArray(rawApps.removed) ? rawApps.removed.filter((item) => item && typeof item === 'object') : [];
  const changed = Array.isArray(rawApps.changed) ? rawApps.changed.filter((item) => item && typeof item === 'object') : [];
  const settings = Array.isArray(payload.settings)
    ? payload.settings.filter((item) => item && typeof item === 'object')
    : [];
  return {
    ...payload,
    apps: { ...rawApps, added, removed, changed },
    settings,
    summary: {
      added: added.length,
      removed: removed.length,
      changed: changed.length,
      settings: settings.length,
    },
  };
}

export function isDiffEmpty(diff) {
  const normalized = normalizeDiff(diff);
  const { added, removed, changed } = normalized.apps;
  return added.length === 0 && removed.length === 0 && changed.length === 0 && normalized.settings.length === 0;
}

// 差异中涉及的全部应用 ID（新增、删除、修改，按展示顺序去重）
export function getDiffAppIds(diff) {
  const normalized = normalizeDiff(diff);
  const ids = [];
  for (const list of [normalized.apps.added, normalized.apps.removed, normalized.apps.changed]) {
    for (const item of list) {
      const rawId = item && item.id;
      if (rawId === undefined || rawId === null || rawId === '') continue;
      const id = String(rawId);
      if (!ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

function formatValue(value) {
  if (value === null || value === undefined || value === '') return '（空）';
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function renderAppIdentity(app) {
  const safeApp = app && typeof app === 'object' ? app : {};
  const name = safeApp.name || safeApp.prefix || safeApp.id || '未知应用';
  const meta = [];
  if (safeApp.id !== undefined && safeApp.id !== null && safeApp.id !== '') meta.push(`id: ${safeApp.id}`);
  if (safeApp.prefix) meta.push(`prefix: ${safeApp.prefix}`);
  if (safeApp.customDomain) meta.push(`customDomain: ${safeApp.customDomain}`);
  return (
    '<div class="diff-app-main">' +
    `<span class="diff-app-name">${escapeHtml(name)}</span>` +
    (meta.length ? `<span class="diff-app-meta">${escapeHtml(meta.join(' · '))}</span>` : '') +
    '</div>'
  );
}

function renderAppCheckbox(app, selectable) {
  if (!selectable) return '';
  const rawId = app && app.id !== undefined && app.id !== null ? app.id : '';
  const id = String(rawId);
  return (
    '<label class="diff-app-select">' +
    `<input type="checkbox" class="diff-app-check" data-diff-app-id="${escapeHtml(id)}" checked />` +
    '<span class="diff-app-select-text">纳入处理</span>' +
    '</label>'
  );
}

function renderValueChange(before, after, secret) {
  if (secret === true) {
    return '<span class="diff-secret">已变更（已脱敏）</span>';
  }
  return (
    `<span class="diff-before">${escapeHtml(formatValue(before))}</span>` +
    '<span class="diff-arrow"> → </span>' +
    `<span class="diff-after">${escapeHtml(formatValue(after))}</span>`
  );
}

function renderFieldRow(rawField) {
  const field = rawField && typeof rawField === 'object' ? rawField : {};
  const name = field.field ?? field.path ?? '';
  const secret = field.secret === true;
  return (
    `<li class="diff-field${secret ? ' diff-field-secret' : ''}" data-diff-field="${escapeHtml(name)}">` +
    `<span class="diff-field-name">${escapeHtml(name)}</span>` +
    '<span class="diff-colon">: </span>' +
    renderValueChange(field.before, field.after, secret) +
    '</li>'
  );
}

function renderSettingRow(rawItem) {
  const item = rawItem && typeof rawItem === 'object' ? rawItem : {};
  const path = item.path ?? item.field ?? '';
  const secret = item.secret === true;
  return (
    `<li class="diff-setting${secret ? ' diff-field-secret' : ''}" data-diff-path="${escapeHtml(path)}">` +
    `<span class="diff-field-name">${escapeHtml(path)}</span>` +
    '<span class="diff-colon">: </span>' +
    renderValueChange(item.before, item.after, secret) +
    '</li>'
  );
}

function renderSimpleApp(app, selectable) {
  return `<li class="diff-app-item">${renderAppCheckbox(app, selectable)}${renderAppIdentity(app)}</li>`;
}

function renderChangedApp(app, selectable) {
  const fields = Array.isArray(app && app.fields) ? app.fields : [];
  const fieldsHtml = fields.length
    ? `<ul class="diff-field-list">${fields.map(renderFieldRow).join('')}</ul>`
    : '';
  return `<li class="diff-app-item diff-app-changed">${renderAppCheckbox(app, selectable)}${renderAppIdentity(app)}${fieldsHtml}</li>`;
}

function renderSection(key, title, items, renderItem) {
  if (!Array.isArray(items) || items.length === 0) return '';
  return (
    `<section class="diff-section diff-section-${key}" data-diff-section="${key}">` +
    `<h4 class="diff-section-title">${escapeHtml(title)}（${items.length}）</h4>` +
    `<ul class="diff-list">${items.map(renderItem).join('')}</ul>` +
    '</section>'
  );
}

// 渲染差异预览 HTML。options.selectable=true 时每个应用变更带可勾选复选框（默认全选）。
export function renderDiffHtml(diff, options = {}) {
  const normalized = normalizeDiff(diff);
  const selectable = options.selectable === true || options.selectableApps === true;
  const { added, removed, changed } = normalized.apps;
  const settings = normalized.settings;
  const counts = normalized.summary;
  if (isDiffEmpty(normalized)) {
    return '<div class="diff-view"><div class="diff-empty">无差异</div></div>';
  }
  const summaryHtml =
    '<div class="diff-summary">' +
    `<span class="diff-count diff-count-added">新增 ${escapeHtml(counts.added)}</span>` +
    `<span class="diff-count diff-count-removed">删除 ${escapeHtml(counts.removed)}</span>` +
    `<span class="diff-count diff-count-changed">修改 ${escapeHtml(counts.changed)}</span>` +
    `<span class="diff-count diff-count-settings">设置 ${escapeHtml(counts.settings)}</span>` +
    '</div>';
  const appsHtml =
    renderSection('added', '新增应用', added, (app) => renderSimpleApp(app, selectable)) +
    renderSection('removed', '删除应用', removed, (app) => renderSimpleApp(app, selectable)) +
    renderSection('changed', '修改应用', changed, (app) => renderChangedApp(app, selectable));
  const settingsHtml = renderSection('settings', '设置变更', settings, renderSettingRow);
  return `<div class="diff-view">${summaryHtml}${appsHtml}${settingsHtml}</div>`;
}

let activeDiffModal = null;

// 轻量对话框栈（本模块保持无依赖 ESM）：仅栈顶响应 Esc/Tab/Enter
const diffDialogStack = [];

function diffFocusableIn(modal) {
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

function diffTrapTab(event, modal) {
  if (!event || event.key !== 'Tab') return;
  const items = diffFocusableIn(modal);
  if (items.length === 0) return;
  const current = typeof document !== 'undefined' ? document.activeElement : null;
  let idx = items.indexOf(current);
  if (idx === -1) idx = event.shiftKey ? 0 : items.length - 1;
  const nextIdx = event.shiftKey ? (idx - 1 + items.length) % items.length : (idx + 1) % items.length;
  if (typeof event.preventDefault === 'function') event.preventDefault();
  const next = items[nextIdx];
  if (next && typeof next.focus === 'function') next.focus();
}

function diffRestoreFocus(previousFocus) {
  if (!previousFocus || typeof previousFocus.focus !== 'function') return;
  if (previousFocus.isConnected === false) return;
  try {
    previousFocus.focus();
  } catch {
    // 焦点归还失败不影响关闭
  }
}

function closeModalState(state, value) {
  if (activeDiffModal === state) activeDiffModal = null;
  try {
    state.finish(value);
  } catch {
    // 旧模态清理失败不应阻断新模态
  }
}

// 打开共享差异模态。
// options: { title, message, okLabel, cancelLabel, danger, selectable, checkbox: { label, checked }, redeployCheckbox? }
// 返回 Promise：取消/关闭/Esc → null；确认 → { confirmed: true, appIds: string[], redeploy: boolean }
export function showDiffModal(diff, options = {}) {
  const chooseOptions = options && typeof options === 'object' ? options : {};
  const modal = typeof document !== 'undefined' ? document.getElementById('diff-modal') : null;
  const checkboxOption = chooseOptions.checkbox || chooseOptions.redeployCheckbox || null;
  const selectable = chooseOptions.selectable === true || chooseOptions.selectableApps === true;
  const title = chooseOptions.title || '差异预览';
  const message = chooseOptions.message || '';
  if (!modal) {
    const confirmed =
      typeof window !== 'undefined' && typeof window.confirm === 'function'
        ? window.confirm(message || title)
        : false;
    return Promise.resolve(
      confirmed
        ? {
            confirmed: true,
            appIds: selectable ? getDiffAppIds(diff) : [],
            redeploy: checkboxOption ? checkboxOption.checked === true : false,
          }
        : null,
    );
  }
  if (activeDiffModal) {
    const prev = activeDiffModal;
    closeModalState(prev, null);
  }
  const previousFocus = typeof document !== 'undefined' ? document.activeElement : null;

  const titleEl = document.getElementById('diff-modal-title');
  if (titleEl) titleEl.textContent = title;
  const bodyEl = document.getElementById('diff-modal-body');
  if (bodyEl) {
    const messageHtml = message ? `<div class="diff-modal-message">${escapeHtml(message)}</div>` : '';
    bodyEl.innerHTML = `${messageHtml}${renderDiffHtml(diff, { selectable })}`;
  }
  const optionsEl = document.getElementById('diff-modal-options');
  if (optionsEl) optionsEl.innerHTML = '';
  let checkboxInput = null;
  if (checkboxOption) {
    checkboxInput = document.createElement('input');
    checkboxInput.type = 'checkbox';
    checkboxInput.checked = checkboxOption.checked === true;
    if (checkboxInput.dataset) checkboxInput.dataset.diffRedeploy = '1';
    const label = document.createElement('label');
    label.className = 'confirm-checkbox diff-modal-checkbox';
    const text = document.createElement('span');
    text.textContent = checkboxOption.label || '';
    label.appendChild(checkboxInput);
    label.appendChild(text);
    if (optionsEl) optionsEl.appendChild(label);
  }
  const okBtn = document.getElementById('diff-modal-ok') || modal.querySelector('[data-diff-ok]');
  const cancelBtn = document.getElementById('diff-modal-cancel') || modal.querySelector('[data-diff-cancel]');
  const closeBtn = document.getElementById('diff-modal-close') || modal.querySelector('[data-diff-close]');
  if (okBtn) {
    okBtn.textContent = chooseOptions.okLabel || '确认';
    if (okBtn.classList) {
      okBtn.classList.toggle('btn-danger', chooseOptions.danger === true);
      okBtn.classList.toggle('btn-primary', chooseOptions.danger !== true);
    }
  }
  if (cancelBtn) cancelBtn.textContent = chooseOptions.cancelLabel || '取消';
  modal.classList.remove('hidden');
  if (typeof window !== 'undefined') window.lucide?.createIcons?.();

  return new Promise((resolve) => {
    let settled = false;
    const token = { modal };
    const cleanup = () => {
      if (okBtn) okBtn.onclick = null;
      if (cancelBtn) cancelBtn.onclick = null;
      if (closeBtn) closeBtn.onclick = null;
      modal.onclick = null;
      if (typeof document !== 'undefined') document.removeEventListener('keydown', onKey);
      const stackIdx = diffDialogStack.lastIndexOf(token);
      if (stackIdx >= 0) diffDialogStack.splice(stackIdx, 1);
      if (activeDiffModal === state) activeDiffModal = null;
    };
    function finish(value) {
      if (settled) return;
      settled = true;
      let result = null;
      if (value === true) {
        const scope = bodyEl || modal;
        let boxes = [];
        try {
          boxes =
            scope && typeof scope.querySelectorAll === 'function'
              ? Array.from(scope.querySelectorAll('.diff-app-check') || [])
              : [];
        } catch {
          boxes = [];
        }
        const appIds = selectable
          ? boxes
              .filter((box) => box && box.checked === true)
              .map((box) => {
                const raw =
                  (box.dataset && box.dataset.diffAppId !== undefined && box.dataset.diffAppId !== null
                    ? box.dataset.diffAppId
                    : box.getAttribute && box.getAttribute('data-diff-app-id')) || '';
                return String(raw);
              })
              .filter((id) => id !== '')
          : [];
        result = {
          confirmed: true,
          appIds,
          redeploy: checkboxInput ? checkboxInput.checked === true : false,
        };
      }
      modal.classList.add('hidden');
      cleanup();
      diffRestoreFocus(previousFocus);
      resolve(result);
    }
    function onKey(event) {
      if (!event) return;
      if (diffDialogStack.length > 0 && diffDialogStack[diffDialogStack.length - 1] !== token) return;
      if (event.key === 'Escape') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        finish(false);
        return;
      }
      if (event.key === 'Tab') {
        diffTrapTab(event, modal);
        return;
      }
      // Enter 仅当焦点位于确认按钮时确认；复选框/关闭/取消等不触发
      if (event.key === 'Enter') {
        const target = event.target;
        const onOk = target && okBtn && (target === okBtn || (typeof okBtn.contains === 'function' && okBtn.contains(target)));
        if (onOk) {
          if (typeof event.preventDefault === 'function') event.preventDefault();
          finish(true);
        }
      }
    }
    if (okBtn) okBtn.onclick = () => finish(true);
    if (cancelBtn) cancelBtn.onclick = () => finish(false);
    if (closeBtn) closeBtn.onclick = () => finish(false);
    modal.onclick = (event) => {
      if (event && event.target === modal) finish(false);
    };
    if (typeof document !== 'undefined') document.addEventListener('keydown', onKey);
    const state = {
      cancel: () => finish(false),
      finish,
    };
    diffDialogStack.push(token);
    activeDiffModal = state;
    if (okBtn && typeof okBtn.focus === 'function') okBtn.focus();
    if (typeof window !== 'undefined') window.lucide?.createIcons?.();
  });
}
