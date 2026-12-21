import { api } from './api.js';
import { copyText, escapeHtml, showToast } from './ui.js';

// 分权 API Token 设置 UI：只依赖 api.js / ui.js，不依赖 state.js（避免循环依赖）。
// 模块顶层不访问 DOM；initTokensUI 绑定事件并加载列表。

const SCOPE_LABELS = {
  read: '只读',
  ops: '运维写',
  admin: '管理',
};

const SCOPE_HINTS = {
  read: '只读：查看概览、状态、日志、巡检等 GET 接口（含少量只读 POST，如 ESA 站点列表）',
  ops: '运维写：在只读基础上允许部署预演/执行、应用编辑、主题与巡检配置等写操作',
  admin: '管理：全部权限，包括配置导入导出、Token 管理、快照恢复、应用删除与残留清理',
};

let currentTokens = [];
let bound = false;

function refreshIconsIfAny() {
  if (typeof window !== 'undefined' && window.lucide) {
    window.lucide.createIcons();
  }
}

function $(id) {
  return typeof document !== 'undefined' ? document.getElementById(id) : null;
}

// 令牌状态：已吊销 > 已过期 > 有效（时间无法解析视为不过期）
function tokenStatus(record, nowMs = Date.now()) {
  if (record && record.revokedAt) return { key: 'revoked', label: '已吊销' };
  if (record && record.expiresAt) {
    const expiresMs = Date.parse(record.expiresAt);
    if (Number.isFinite(expiresMs) && expiresMs < nowMs) return { key: 'expired', label: '已过期' };
  }
  return { key: 'active', label: '有效' };
}

function formatTime(value) {
  if (!value) return '—';
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return String(value);
  return new Date(ms).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
}

function formatScopes(scopes) {
  if (!Array.isArray(scopes) || scopes.length === 0) return '—';
  return scopes.map((scope) => SCOPE_LABELS[scope] || String(scope)).join('、');
}

// 渲染令牌列表：所有动态文本（label/prefix/scopes/时间）一律 escapeHtml
export function renderTokens(tokens) {
  currentTokens = Array.isArray(tokens) ? tokens.filter((item) => item && typeof item === 'object') : [];
  const list = $('tokens-list');
  if (!list) return;
  if (currentTokens.length === 0) {
    list.innerHTML =
      '<div class="empty-state"><i data-lucide="key-round"></i><span>暂无 API Token</span></div>';
    refreshIconsIfAny();
    return;
  }
  const nowMs = Date.now();
  list.innerHTML = currentTokens
    .map((record) => {
      const id = escapeHtml(record.id || '');
      const label = escapeHtml(record.label || '未命名令牌');
      const prefix = escapeHtml(record.prefix || '');
      const scopes = escapeHtml(formatScopes(record.scopes));
      const status = tokenStatus(record, nowMs);
      const statusLabel = escapeHtml(status.label);
      const createdAt = escapeHtml(formatTime(record.createdAt));
      const expiresAt = escapeHtml(record.expiresAt ? formatTime(record.expiresAt) : '永不过期');
      const lastUsedAt = escapeHtml(record.lastUsedAt ? formatTime(record.lastUsedAt) : '从未使用');
      const revokeBtn = record.revokedAt
        ? ''
        : `<button class="btn btn-ghost token-revoke-btn" type="button" data-token-revoke="${id}">吊销</button>`;
      return (
        `<div class="token-row" data-token-id="${id}">` +
        `<div class="token-main">` +
        `<span class="token-prefix">${prefix}…</span>` +
        `<span class="token-label">${label}</span>` +
        `<span class="token-scopes">${scopes}</span>` +
        `<span class="token-status ${status.key}">${statusLabel}</span>` +
        `</div>` +
        `<div class="token-meta">` +
        `<span>创建：${createdAt}</span>` +
        `<span>过期：${expiresAt}</span>` +
        `<span>最近使用：${lastUsedAt}</span>` +
        `</div>` +
        revokeBtn +
        '</div>'
      );
    })
    .join('');
  refreshIconsIfAny();
}

export async function refreshTokens() {
  try {
    const data = await api.listTokens();
    renderTokens(data && Array.isArray(data.tokens) ? data.tokens : []);
    return currentTokens;
  } catch (error) {
    showToast(`加载 API Token 失败：${error.message}`, 'err');
    return currentTokens;
  }
}

function readSelectedScopes() {
  const scopes = [];
  for (const scope of Object.keys(SCOPE_LABELS)) {
    const box = $(`token-scope-${scope}`);
    if (box && box.checked === true) scopes.push(scope);
  }
  return scopes;
}

function clearCreateForm() {
  const labelEl = $('token-label');
  if (labelEl) labelEl.value = '';
  const daysEl = $('token-expires-days');
  if (daysEl) daysEl.value = '';
  for (const scope of Object.keys(SCOPE_LABELS)) {
    const box = $(`token-scope-${scope}`);
    if (box) box.checked = false;
  }
}

// 一次性明文展示区：创建成功后展示明文 + 复制按钮 + 作用域说明；仅保留在当前页面内存中
function showCreatedToken(plain, record) {
  const box = $('token-created');
  if (!box) return;
  const safePlain = escapeHtml(plain);
  const label = escapeHtml((record && record.label) || '');
  const scopes = escapeHtml(formatScopes(record && record.scopes));
  const hint = Array.isArray(record && record.scopes)
    ? record.scopes.map((scope) => SCOPE_HINTS[scope] || '').filter(Boolean).join('；')
    : '';
  box.hidden = false;
  box.innerHTML =
    `<div class="token-created-head"><i data-lucide="key-round"></i><span>新令牌「${label}」已创建（${scopes}）</span></div>` +
    `<p class="settings-tip">明文仅显示这一次，请立即复制保存；关闭或刷新页面后无法再次查看。</p>` +
    `<div class="token-created-value"><code id="token-created-plain">${safePlain}</code>` +
    `<button class="btn btn-secondary" id="token-created-copy" type="button">复制</button></div>` +
    (hint ? `<p class="settings-tip">${escapeHtml(hint)}</p>` : '');
  const copyBtn = $('token-created-copy');
  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      const ok = await copyText(plain);
      showToast(ok ? '令牌已复制' : '复制失败，请手动选择复制', ok ? 'ok' : 'err');
    });
  }
  refreshIconsIfAny();
}

async function createTokenFromForm() {
  const labelEl = $('token-label');
  const label = labelEl ? String(labelEl.value || '').trim() : '';
  const scopes = readSelectedScopes();
  if (!label) {
    showToast('请填写令牌名称', 'err');
    return;
  }
  if (scopes.length === 0) {
    showToast('请至少选择一个作用域', 'err');
    return;
  }
  const body = { label, scopes };
  const daysEl = $('token-expires-days');
  const rawDays = daysEl ? String(daysEl.value || '').trim() : '';
  if (rawDays !== '') {
    const days = Number(rawDays);
    if (!Number.isFinite(days) || days < 1 || days > 3650) {
      showToast('过期天数需为 1~3650 的整数', 'err');
      return;
    }
    body.expiresInDays = Math.round(days);
  }
  try {
    const data = await api.createToken(body);
    showCreatedToken(data.token || '', data.record || {});
    clearCreateForm();
    await refreshTokens();
    showToast('API Token 已创建', 'ok');
  } catch (error) {
    showToast(`创建 API Token 失败：${error.message}`, 'err');
  }
}

async function revokeToken(id) {
  const targetId = String(id || '');
  if (!targetId) return;
  try {
    await api.deleteToken(targetId);
    await refreshTokens();
    showToast('API Token 已吊销', 'ok');
  } catch (error) {
    showToast(`吊销 API Token 失败：${error.message}`, 'err');
  }
}

export function initTokensUI() {
  if (!bound) {
    bound = true;
    const createBtn = $('token-create');
    if (createBtn) {
      createBtn.addEventListener('click', () => {
        createTokenFromForm();
      });
    }
    const refreshBtn = $('tokens-refresh');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => {
        refreshTokens();
      });
    }
    const list = $('tokens-list');
    if (list) {
      list.addEventListener('click', (event) => {
        const target = event && event.target;
        if (!target) return;
        let btn = null;
        if (typeof target.closest === 'function') {
          btn = target.closest('button[data-token-revoke]');
        }
        if (!btn && target.dataset && target.dataset.tokenRevoke != null) {
          btn = target;
        }
        if (!btn) return;
        const id =
          btn.dataset && btn.dataset.tokenRevoke != null
            ? String(btn.dataset.tokenRevoke)
            : String(btn.getAttribute('data-token-revoke') || '');
        revokeToken(id);
      });
    }
  }
  refreshTokens();
}
