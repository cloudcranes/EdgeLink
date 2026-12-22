import { api } from './api.js';
import { confirmDialog, copyText, escapeHtml, showToast } from './ui.js';

// 分权 API Token 设置 UI：只依赖 api.js / ui.js，不依赖 state.js（避免循环依赖）。
// 模块顶层不访问 DOM；initTokensUI 绑定事件并加载列表。

const SCOPE_LABELS = {
  read: '只读',
  ops: '运维写',
  admin: '管理',
  metrics: '指标（只读）',
};

const SCOPE_HINTS = {
  read: '只读：查看概览、状态、日志、巡检等 GET 接口（含少量只读 POST，如 ESA 站点列表）',
  ops: '运维写：在只读基础上允许部署预演/执行、应用编辑、主题与巡检配置等写操作',
  admin: '管理：全部权限，包括配置导入导出、Token 管理、快照恢复、应用删除与残留清理',
  metrics: 'metrics：只读指标，仅可访问指标端点（/api/metrics、/api/metrics/prometheus），不能查看配置、日志或执行写操作',
};

let currentTokens = [];
let currentApps = [];
let bound = false;
let createInFlight = false;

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

// 最近使用时间按本地时区展示；无效值原样返回
function formatLocalTime(value) {
  if (!value) return '—';
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return String(value);
  try {
    return new Date(ms).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return new Date(ms).toISOString();
  }
}

function formatScopes(scopes) {
  if (!Array.isArray(scopes) || scopes.length === 0) return '—';
  return scopes.map((scope) => SCOPE_LABELS[scope] || String(scope)).join('、');
}

function appDisplayName(app) {
  if (!app || typeof app !== 'object') return '';
  return String(app.name || app.prefix || app.id || '');
}

// 应用范围：空数组 = 全部应用；否则按当前配置映射应用名（未知 id 原样展示）
function formatAppScope(appIds) {
  if (!Array.isArray(appIds) || appIds.length === 0) return '全部应用';
  const names = appIds.map((id) => {
    const key = String(id ?? '');
    const app = currentApps.find((item) => String(item.id) === key);
    if (app) {
      const name = appDisplayName(app);
      if (name) return name;
    }
    return key;
  });
  return names.filter(Boolean).join('、') || '全部应用';
}

// 每令牌限流：0/缺省 = 不限，其余展示 N 次/分钟
function formatRateLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '不限';
  return `${Math.round(n)} 次/分钟`;
}

// 渲染应用多选：选项来自当前配置；保留已有勾选；不勾选=全部应用
export function renderTokenAppOptions(apps) {
  currentApps = Array.isArray(apps) ? apps.filter((item) => item && typeof item === 'object') : [];
  const container = $('token-apps');
  if (container) {
    if (currentApps.length === 0) {
      container.innerHTML =
        '<div class="empty-state token-apps-empty"><i data-lucide="layout-grid"></i><span>当前没有应用；不勾选任何应用 = 全部应用</span></div>';
    } else {
      const checked = new Set(readSelectedAppIds());
      const rows = currentApps
        .map((app) => {
          const id = String(app.id ?? '');
          const name = appDisplayName(app) || id;
          const prefix = app.prefix && app.prefix !== name ? `（${app.prefix}）` : '';
          const isChecked = checked.has(id) ? ' checked' : '';
          return (
            `<label class="toggle token-app-item">` +
            `<input type="checkbox" class="token-app-check" value="${escapeHtml(id)}"${isChecked} /> ` +
            `${escapeHtml(name)}${escapeHtml(prefix)}` +
            `</label>`
          );
        })
        .join('');
      container.innerHTML =
        `<div class="token-apps-list">${rows}</div>` +
        '<p class="settings-tip">不勾选任何应用 = 全部应用（含以后新增的应用）。</p>';
    }
    refreshIconsIfAny();
  }
  // 应用配置晚于列表加载时，刷新列表中的应用名映射
  if (currentTokens.length > 0 && container) {
    renderTokens(currentTokens);
  }
}

// 渲染令牌列表：所有动态文本（label/prefix/scopes/应用名/用量）一律 escapeHtml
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
      const appScope = escapeHtml(formatAppScope(record.appIds));
      const rateLimit = escapeHtml(formatRateLimit(record.rateLimitPerMin));
      const lastUsedAt = record.lastUsedAt
        ? `<time datetime="${escapeHtml(String(record.lastUsedAt))}">${escapeHtml(formatLocalTime(record.lastUsedAt))}</time>`
        : '从未使用';
      const usage = record.usage && typeof record.usage === 'object' ? record.usage : null;
      let usageHtml = '';
      if (usage) {
        const parts = [];
        if (usage.count !== undefined && usage.count !== null) {
          parts.push(`${escapeHtml(String(usage.count))} 次`);
        }
        if (usage.lastIp) parts.push(`IP ${escapeHtml(String(usage.lastIp))}`);
        if (usage.lastPath) parts.push(`路径 ${escapeHtml(String(usage.lastPath))}`);
        if (parts.length > 0) {
          usageHtml = `<span class="token-usage">调用：${parts.join(' · ')}</span>`;
        }
      }
      const revokeBtn = record.revokedAt
        ? ''
        : `<button class="btn btn-ghost token-revoke-btn" type="button" data-token-revoke="${id}">吊销</button>`;
      return (
        `<div class="token-row" data-token-id="${id}">` +
        `<div class="token-main">` +
        `<span class="token-prefix">${prefix}…</span>` +
        `<span class="token-label">${label}</span>` +
        `<span class="token-scopes">${scopes}</span>` +
        `<span class="token-app-scope">应用范围：${appScope}</span>` +
        `<span class="token-rate-limit">限流：${rateLimit}</span>` +
        `<span class="token-status ${status.key}">${statusLabel}</span>` +
        `</div>` +
        `<div class="token-meta">` +
        `<span>创建：${createdAt}</span>` +
        `<span>过期：${expiresAt}</span>` +
        `<span>最近使用：${lastUsedAt}</span>` +
        usageHtml +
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

function appCheckBoxes() {
  const container = $('token-apps');
  if (!container || typeof container.querySelectorAll !== 'function') return [];
  try {
    return Array.from(container.querySelectorAll('.token-app-check') || []).filter(Boolean);
  } catch {
    return [];
  }
}

function readSelectedAppIds() {
  return appCheckBoxes()
    .filter((box) => box.checked === true)
    .map((box) => String(box.value || ''))
    .filter(Boolean);
}

function clearSelectedApps() {
  for (const box of appCheckBoxes()) box.checked = false;
}

// 应用列表来自 state.config（不静态 import state.js，避免循环依赖）；配置变化时同步选项
async function syncAppOptionsFromState() {
  try {
    const ns = await import('./state.js');
    const config = ns && ns.state ? ns.state.config : null;
    const apps = config && Array.isArray(config.apps) ? config.apps : [];
    renderTokenAppOptions(apps);
  } catch {
    // state 尚未加载或不可用时保留当前选项
  }
}

function clearCreateForm() {
  const labelEl = $('token-label');
  if (labelEl) labelEl.value = '';
  const daysEl = $('token-expires-days');
  if (daysEl) daysEl.value = '';
  const rateEl = $('token-rate-limit');
  if (rateEl) rateEl.value = '';
  for (const scope of Object.keys(SCOPE_LABELS)) {
    const box = $(`token-scope-${scope}`);
    if (box) box.checked = false;
  }
  clearSelectedApps();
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
  if (createInFlight) return;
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
  const appIds = readSelectedAppIds();
  const rateEl = $('token-rate-limit');
  const rawRate = rateEl ? String(rateEl.value ?? '').trim() : '';
  let rateLimitPerMin = 0;
  if (rawRate !== '') {
    const parsedRate = Number(rawRate);
    if (
      !Number.isFinite(parsedRate) ||
      !Number.isInteger(parsedRate) ||
      parsedRate < 0 ||
      parsedRate > 600
    ) {
      showToast('限流需为 0~600 的整数（0 表示不限）', 'err');
      return;
    }
    rateLimitPerMin = parsedRate;
  }
  const body = { label, scopes, appIds, rateLimitPerMin };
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
  createInFlight = true;
  const createBtn = $('token-create');
  const originalBtnHtml = createBtn ? createBtn.innerHTML : '';
  if (createBtn) {
    createBtn.disabled = true;
    createBtn.innerHTML = '<i data-lucide="loader-circle"></i><span>创建中…</span>';
    refreshIconsIfAny();
  }
  try {
    const data = await api.createToken(body);
    showCreatedToken(data.token || '', data.record || {});
    clearCreateForm();
    await refreshTokens();
    showToast('API Token 已创建', 'ok');
  } catch (error) {
    showToast(`创建 API Token 失败：${error.message}`, 'err');
  } finally {
    createInFlight = false;
    if (createBtn) {
      createBtn.disabled = false;
      createBtn.innerHTML = originalBtnHtml;
      refreshIconsIfAny();
    }
  }
}

async function revokeToken(id) {
  const targetId = String(id || '');
  if (!targetId) return;
  const record = currentTokens.find((item) => String(item.id) === targetId) || null;
  const label = (record && record.label) || '未命名令牌';
  const prefix = record && record.prefix ? `${record.prefix}…` : '—';
  const scopes = formatScopes(record && record.scopes);
  const confirmed = await confirmDialog({
    title: '吊销 API Token',
    message:
      `确认吊销 API Token「${label}」？\n\n` +
      `前缀：${prefix}\n作用域：${scopes}\n\n` +
      '吊销后使用该令牌的客户端将立即失去访问权限，且无法恢复。',
    okLabel: '吊销',
    danger: true,
  });
  if (!confirmed) return;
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
    if (
      typeof document !== 'undefined' &&
      typeof document.addEventListener === 'function' &&
      typeof CustomEvent === 'function'
    ) {
      document.addEventListener('config-changed', () => {
        syncAppOptionsFromState();
      });
    }
  }
  refreshTokens();
  syncAppOptionsFromState();
}
