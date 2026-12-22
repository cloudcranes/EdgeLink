export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function refreshIcons() {
  if (window.lucide) {
    window.lucide.createIcons();
  }
  // 图标均为装饰性（旁有文字或按钮带 aria-label），从无障碍树隐藏
  document.querySelectorAll('svg[data-lucide]').forEach((svg) => {
    svg.setAttribute('aria-hidden', 'true');
  });
}

export async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 降级到 execCommand
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  textarea.remove();
  return ok;
}

export function openDomain(domain, port) {
  if (!domain) {
    return;
  }
  const scheme = /^https?:\/\//i.test(domain) ? '' : 'https://';
  const url = `${scheme}${domain}${port ? `:${port}` : ''}`;
  window.open(url, '_blank', 'noopener');
}

export function setSaveState(text, saved = false) {
  const el = document.getElementById('save-state');
  el.textContent = text;
  el.classList.toggle('saved', saved);
}

let bannerTimer = null;

export function showBanner(message, type = 'ok', opts = {}) {
  const banner = document.getElementById('deploy-result');
  if (!banner) return;
  banner.textContent = '';
  banner.className = `result-banner ${type}`;
  banner.hidden = false;
  const span = document.createElement('span');
  span.textContent = message;
  banner.appendChild(span);
  // 可选复制按钮（如新生成的面板口令）
  if (opts.copy) {
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'banner-copy';
    copyBtn.textContent = '复制';
    copyBtn.addEventListener('click', async () => {
      const ok = await copyText(String(opts.copy));
      showToast(ok ? '已复制' : '复制失败', ok ? 'ok' : 'err');
    });
    banner.appendChild(copyBtn);
  }
  // 错误态与 persistent 横幅不自动消失，提供手动关闭；成功态 6 秒后消失
  if (type === 'err' || opts.persistent) {
    if (!banner.querySelector('.banner-close')) {
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'banner-close';
      close.setAttribute('aria-label', '关闭');
      close.innerHTML = '<i data-lucide="x"></i>';
      close.addEventListener('click', () => {
        banner.hidden = true;
      });
      banner.appendChild(close);
      window.lucide?.createIcons();
    }
    window.clearTimeout(bannerTimer);
    bannerTimer = null;
  } else {
    window.clearTimeout(bannerTimer);
    bannerTimer = window.setTimeout(() => {
      banner.hidden = true;
    }, 6000);
  }
}

export function appendLog(step, status, detail, context = null) {
  const logs = document.getElementById('logs');
  const empty = logs.querySelector('.empty');
  if (empty) {
    empty.remove();
  }
  const li = document.createElement('li');
  if (status === 'error') {
    li.className = 'error';
  } else if (status === 'warn') {
    li.className = 'warn';
  }
  const time = document.createElement('span');
  time.className = 'log-time';
  const now = new Date();
  time.textContent = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
  li.appendChild(time);
  const stepSpan = document.createElement('span');
  stepSpan.className = 'step';
  stepSpan.textContent = `[${step}] `;
  li.appendChild(stepSpan);
  li.appendChild(document.createTextNode(detail));
  if (context && typeof context === 'object') {
    const meta = document.createElement('div');
    meta.className = 'log-meta';
    const parts = [];
    for (const [key, value] of Object.entries(context)) {
      if (value === undefined || value === null || value === '') continue;
      parts.push(`<span>${escapeHtml(key)}=<b>${escapeHtml(String(value))}</b></span>`);
    }
    if (parts.length > 0) {
      meta.innerHTML = parts.join('');
      li.appendChild(meta);
    }
  }
  logs.appendChild(li);
  logs.scrollTop = logs.scrollHeight;
}

export function clearLogs() {
  document.getElementById('logs').innerHTML = '<li class="empty">暂无日志</li>';
}

/* ---------- 全局 Toast 通知 ---------- */

export function showToast(message, type = 'ok', opts = {}) {
  const stack = document.getElementById('toast-stack');
  if (!stack) return;
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  const iconName = type === 'err' ? 'circle-alert' : type === 'warn' ? 'triangle-alert' : 'circle-check';
  toast.innerHTML = `<i data-lucide="${iconName}"></i><span>${escapeHtml(message)}</span>`;
  stack.appendChild(toast);
  window.lucide?.createIcons();
  const duration = opts.duration ?? (type === 'err' ? 6000 : 3000);
  const dismiss = () => {
    if (toast.classList.contains('leaving')) return;
    toast.classList.add('leaving');
    toast.addEventListener('animationend', () => toast.remove(), { once: true });
  };
  const timer = window.setTimeout(dismiss, duration);
  toast.addEventListener('click', () => {
    window.clearTimeout(timer);
    dismiss();
  });
  // 上限 5 条，超出挤掉最早的
  while (stack.children.length > 5) {
    stack.firstElementChild?.remove();
  }
  return dismiss;
}

/* ---------- 自定义确认弹窗（替换 window.confirm） ---------- */

let confirmState = null; // { finish } 当前活动弹窗的结束函数

// 轻量对话框栈：仅栈顶响应 Esc/Tab/Enter，关闭后回收栈项
const dialogStack = [];

function isTopDialog(token) {
  return dialogStack.length > 0 && dialogStack[dialogStack.length - 1] === token;
}

function popDialog(token) {
  const idx = dialogStack.lastIndexOf(token);
  if (idx >= 0) dialogStack.splice(idx, 1);
}

function focusableIn(modal) {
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
  return list.filter((el) => el && el.hidden !== true && !(el.classList && typeof el.classList.contains === 'function' && el.classList.contains('hidden')));
}

function trapTab(event, modal) {
  if (!event || event.key !== 'Tab') return;
  const items = focusableIn(modal);
  if (items.length === 0) return;
  const current = typeof document !== 'undefined' ? document.activeElement : null;
  let idx = items.indexOf(current);
  if (idx === -1) idx = event.shiftKey ? 0 : items.length - 1;
  const nextIdx = event.shiftKey ? (idx - 1 + items.length) % items.length : (idx + 1) % items.length;
  if (typeof event.preventDefault === 'function') event.preventDefault();
  const next = items[nextIdx];
  if (next && typeof next.focus === 'function') next.focus();
}

function focusTargets(target, button) {
  if (!button || !target) return false;
  if (target === button) return true;
  if (typeof button.contains === 'function' && button.contains(target)) return true;
  return false;
}

function restoreFocus(previousFocus) {
  if (!previousFocus || typeof previousFocus.focus !== 'function') return;
  if (previousFocus.isConnected === false) return;
  try {
    previousFocus.focus();
  } catch {
    // 焦点归还失败不影响关闭
  }
}

function getConfirmModal() {
  return document.getElementById('confirm-modal');
}

// 覆盖前先完整结束并清理上一个未决弹窗（避免遗留 keydown 监听或输入框）
function supersedeDialog(value) {
  if (!confirmState) return;
  const prev = confirmState;
  confirmState = null;
  try {
    prev.finish(value);
  } catch {
    // 旧弹窗清理失败不应阻断新弹窗
  }
}

// checkbox 可选：{ label, checked }
// - 不传 checkbox：保持旧语义，resolve true / false / null；
// - 传 checkbox：resolve { confirmed: true|false|null, checked: boolean }，便于调用方读取勾选状态。
export function confirmDialog({ title = '确认操作', message = '', okLabel = '确定', cancelLabel = '取消', danger = false, checkbox = null } = {}) {
  const modal = getConfirmModal();
  if (!modal) {
    // 容器缺失（异常场景）：降级到原生 confirm，保证功能不中断
    const confirmed = window.confirm(message || title);
    if (checkbox) {
      return Promise.resolve({ confirmed, checked: checkbox.checked === true });
    }
    return Promise.resolve(confirmed);
  }
  // 关闭上一个未决弹窗（旧 confirm 取消 = false；旧 prompt 取消 = null）
  supersedeDialog(false);
  const previousFocus = typeof document !== 'undefined' ? document.activeElement : null;
  document.getElementById('confirm-title').innerHTML = `<i data-lucide="${danger ? 'triangle-alert' : 'help-circle'}"></i>${escapeHtml(title)}`;
  const body = document.getElementById('confirm-body');
  body.textContent = message;
  // 可选勾选项（如恢复快照后重新同步）：未传入 checkbox 时不渲染任何额外节点
  let checkboxRow = null;
  let checkboxInput = null;
  if (checkbox) {
    checkboxRow = document.createElement('label');
    checkboxRow.className = 'confirm-checkbox';
    checkboxInput = document.createElement('input');
    checkboxInput.type = 'checkbox';
    checkboxInput.checked = checkbox.checked === true;
    const checkboxText = document.createElement('span');
    checkboxText.textContent = checkbox.label || '';
    checkboxRow.appendChild(checkboxInput);
    checkboxRow.appendChild(checkboxText);
    body.appendChild(checkboxRow);
  }
  const okBtn = modal.querySelector('[data-confirm-ok]');
  const cancelBtn = modal.querySelector('[data-confirm-cancel]');
  const closeBtn = modal.querySelector('[data-confirm-close]');
  okBtn.innerHTML = `<i data-lucide="${danger ? 'trash-2' : 'check'}"></i><span>${escapeHtml(okLabel)}</span>`;
  cancelBtn.textContent = cancelLabel;
  okBtn.classList.toggle('btn-danger', danger);
  okBtn.classList.toggle('btn-primary', !danger);
  modal.classList.remove('hidden');

  return new Promise((resolve) => {
    let settled = false;
    const token = { modal };
    function cleanup() {
      okBtn.onclick = null;
      cancelBtn.onclick = null;
      closeBtn.onclick = null;
      modal.onclick = null;
      document.removeEventListener('keydown', onKey);
      popDialog(token);
      if (confirmState && confirmState.finish === finish) confirmState = null;
      if (checkboxRow) {
        checkboxRow.remove();
      }
    }
    function finish(value) {
      if (settled) return;
      settled = true;
      const checked = checkboxInput ? checkboxInput.checked === true : false;
      modal.classList.add('hidden');
      cleanup();
      restoreFocus(previousFocus);
      if (checkbox) {
        resolve({ confirmed: value, checked });
      } else {
        resolve(value);
      }
    }
    function onKey(event) {
      if (!event || !isTopDialog(token)) return;
      if (event.key === 'Escape') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        finish(null);
        return;
      }
      if (event.key === 'Tab') {
        trapTab(event, modal);
        return;
      }
      // 仅焦点位于确认按钮时 Enter 才确认；取消/关闭/复选框/输入框上的 Enter 不触发
      if (event.key === 'Enter' && focusTargets(event.target, okBtn)) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        finish(true);
      }
    }
    // 语义：确认按钮 → true；显式取消按钮 → false；关闭按钮/Esc/点遮罩 → null（一律视为中止）
    okBtn.onclick = () => finish(true);
    cancelBtn.onclick = () => finish(false);
    closeBtn.onclick = () => finish(null);
    modal.onclick = (event) => {
      if (event.target === modal) finish(null);
    };
    dialogStack.push(token);
    document.addEventListener('keydown', onKey);
    confirmState = { finish };
    okBtn.focus();
    window.lucide?.createIcons();
  });
}

/* ---------- 自定义输入弹窗（替换 window.prompt，用于面板访问口令） ---------- */

export function promptDialog({ title = '输入', message = '', placeholder = '', initial = '', okLabel = '确定', cancelLabel = '取消', inputType = 'text' } = {}) {
  const modal = getConfirmModal();
  if (!modal) {
    return Promise.resolve(window.prompt(message || title, initial));
  }
  supersedeDialog(false);
  const previousFocus = typeof document !== 'undefined' ? document.activeElement : null;
  document.getElementById('confirm-title').innerHTML = `<i data-lucide="key-round"></i>${escapeHtml(title)}`;
  const body = document.getElementById('confirm-body');
  body.textContent = message;
  const input = document.createElement('input');
  input.type = inputType;
  input.placeholder = placeholder;
  input.value = initial;
  input.autocomplete = 'off';
  input.spellcheck = false;
  body.appendChild(input);
  const okBtn = modal.querySelector('[data-confirm-ok]');
  const cancelBtn = modal.querySelector('[data-confirm-cancel]');
  const closeBtn = modal.querySelector('[data-confirm-close]');
  okBtn.innerHTML = `<i data-lucide="check"></i><span>${escapeHtml(okLabel)}</span>`;
  cancelBtn.textContent = cancelLabel;
  okBtn.classList.remove('btn-danger');
  okBtn.classList.add('btn-primary');
  modal.classList.remove('hidden');

  return new Promise((resolve) => {
    let settled = false;
    const token = { modal };
    function cleanup() {
      okBtn.onclick = null;
      cancelBtn.onclick = null;
      closeBtn.onclick = null;
      modal.onclick = null;
      document.removeEventListener('keydown', onKey);
      popDialog(token);
      if (confirmState && confirmState.finish === finish) confirmState = null;
      input.remove();
    }
    function finish(value) {
      if (settled) return;
      settled = true;
      modal.classList.add('hidden');
      cleanup();
      restoreFocus(previousFocus);
      resolve(value);
    }
    function onKey(event) {
      if (!event || !isTopDialog(token)) return;
      if (event.key === 'Escape') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        finish(null);
        return;
      }
      if (event.key === 'Tab') {
        trapTab(event, modal);
        return;
      }
      // Enter 仅在输入框或确认按钮上提交；取消/关闭按钮上的 Enter 交由其原生 click 处理
      if (event.key === 'Enter' && (focusTargets(event.target, input) || focusTargets(event.target, okBtn))) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        finish(input.value.trim());
      }
    }
    okBtn.onclick = () => finish(input.value.trim());
    cancelBtn.onclick = () => finish(null);
    closeBtn.onclick = () => finish(null);
    modal.onclick = (event) => {
      if (event.target === modal) finish(null);
    };
    dialogStack.push(token);
    document.addEventListener('keydown', onKey);
    confirmState = { finish };
    input.focus();
    input.select();
    window.lucide?.createIcons();
  });
}
