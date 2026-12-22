// G3：证书状态详情面板（复用 GET /api/certs/status 与 POST /api/certs/refresh）
// 展示 esa-cdn / lucky-nas 两类证书条目、阈值、checkedAt、error 与当前 cert_expiry 活跃告警。
// 动态文本一律 escapeHtml；无数据或失败时展示降级提示，不保留空白。
import { api } from './api.js';
import { state } from './state.js';
import { escapeHtml, refreshIcons, showToast } from './ui.js';

const DEFAULT_WARN_DAYS = 30;
const DEFAULT_CRITICAL_DAYS = 7;
const REFRESH_IDLE_HTML = '<i data-lucide="refresh-cw"></i><span>立即刷新</span>';
const REFRESH_LOADING_HTML = '<i data-lucide="loader-circle"></i><span>刷新中…</span>';

const KIND_META = {
  'esa-cdn': { label: 'ESA 加速证书', desc: '*.cdn / 自定义域名' },
  'lucky-nas': { label: 'Lucky 回源证书', desc: '*.nas 回源域名' },
};

function $(id) {
  return typeof document !== 'undefined' ? document.getElementById(id) : null;
}

function pickFinite(...values) {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    const num = Number(value);
    if (Number.isFinite(num)) return num;
  }
  return null;
}

function resolveThresholds(status, opts = {}) {
  const configCerts = state && state.config && state.config.certs ? state.config.certs : {};
  const warn = pickFinite(opts.warnDays, status && status.warnDays, configCerts.warnDays, DEFAULT_WARN_DAYS);
  const critical = pickFinite(
    opts.criticalDays,
    status && status.criticalDays,
    configCerts.criticalDays,
    DEFAULT_CRITICAL_DAYS,
  );
  return {
    warnDays: warn === null ? DEFAULT_WARN_DAYS : warn,
    criticalDays: critical === null ? DEFAULT_CRITICAL_DAYS : critical,
  };
}

function certEntryState(entry, warnDays, criticalDays) {
  const configured =
    entry.configured === true || (entry.configured === undefined && Boolean(entry.domain));
  const matched = entry.matched === true;
  const errorText = entry.error ? String(entry.error) : '';
  const daysLeft = pickFinite(entry.daysLeft);
  if (!configured) return { level: 'muted', label: '未配置' };
  // 后端采集失败时条目为 { configured:true, matched:false, ok:false, error }，需先于 !matched 判定
  if (errorText || entry.ok === false) return { level: 'danger', label: '采集失败' };
  if (!matched) return { level: 'warn', label: '未匹配' };
  if (daysLeft === null) return { level: 'muted', label: '到期未知' };
  if (daysLeft <= 0) return { level: 'danger', label: '已过期' };
  if (daysLeft <= criticalDays) return { level: 'danger', label: '紧急' };
  if (daysLeft <= warnDays) return { level: 'warn', label: '临期' };
  return { level: 'ok', label: '有效' };
}

function renderCertEntry(entry, thresholds) {
  const item = entry && typeof entry === 'object' ? entry : {};
  const kind = item.kind === undefined || item.kind === null ? '' : String(item.kind);
  const stateInfo = certEntryState(item, thresholds.warnDays, thresholds.criticalDays);
  const configured =
    item.configured === true || (item.configured === undefined && Boolean(item.domain));
  const matched = item.matched === true;
  const domain = item.domain === undefined || item.domain === null || item.domain === '' ? '（未配置域名）' : String(item.domain);
  const notAfter =
    item.notAfter === undefined || item.notAfter === null || item.notAfter === '' ? '—' : String(item.notAfter);
  const daysLeft = pickFinite(item.daysLeft);
  const daysText = daysLeft === null ? '—' : `${escapeHtml(String(daysLeft))} 天`;
  const errorText = item.error ? String(item.error) : '';
  return `
    <div class="certs-item level-${stateInfo.level}" data-cert-kind="${escapeHtml(kind)}" data-cert-domain="${escapeHtml(domain)}">
      <div class="certs-item-head">
        <span class="certs-domain mono">${escapeHtml(domain)}</span>
        <span class="badge certs-badge ${stateInfo.level}">${escapeHtml(stateInfo.label)}</span>
      </div>
      <dl class="certs-kv">
        <dt>类型</dt><dd>${escapeHtml(kind || '—')}</dd>
        <dt>已配置</dt><dd>${configured ? '是' : '否'}</dd>
        <dt>已匹配</dt><dd>${matched ? '是' : '否'}</dd>
        <dt>到期时间</dt><dd>${escapeHtml(notAfter)}</dd>
        <dt>剩余天数</dt><dd>${daysText}</dd>
        <dt>告警阈值</dt><dd>临期 ≤ ${escapeHtml(String(thresholds.warnDays))} 天 / 紧急 ≤ ${escapeHtml(String(thresholds.criticalDays))} 天</dd>
      </dl>
      ${errorText ? `<div class="certs-item-error"><i data-lucide="triangle-alert"></i><span>${escapeHtml(errorText)}</span></div>` : ''}
    </div>`;
}

function renderCertAlert(alert) {
  const item = alert && typeof alert === 'object' ? alert : {};
  const levelRaw = item.level === 'critical' ? 'critical' : item.level === 'warn' ? 'warn' : 'info';
  const levelLabel = levelRaw === 'critical' ? '紧急' : levelRaw === 'warn' ? '警告' : '提示';
  const title = item.title || item.message || '证书告警';
  const message = item.message || '';
  const target = item.target || '';
  const firstSeen = item.firstSeen ? String(item.firstSeen) : '';
  const lastSeen = item.lastSeen ? String(item.lastSeen) : '';
  const metaParts = [];
  if (target) metaParts.push(`<span class="certs-alert-target">对象：${escapeHtml(target)}</span>`);
  if (firstSeen) metaParts.push(`<span>首次：${escapeHtml(firstSeen)}</span>`);
  if (lastSeen) metaParts.push(`<span>最近：${escapeHtml(lastSeen)}</span>`);
  return `
    <div class="certs-alert level-${levelRaw}">
      <div class="certs-alert-head">
        <span class="badge ${levelRaw === 'critical' ? 'danger' : levelRaw === 'warn' ? 'warn' : 'muted'}">${escapeHtml(levelLabel)}</span>
        <strong class="certs-alert-title">${escapeHtml(String(title))}</strong>
      </div>
      ${message ? `<div class="certs-alert-message">${escapeHtml(String(message))}</div>` : ''}
      ${metaParts.length ? `<div class="certs-alert-meta">${metaParts.join('')}</div>` : ''}
    </div>`;
}

// 纯渲染：返回证书状态面板 HTML（供模态与测试复用）
export function renderCertsHtml(status, opts = {}) {
  const statusObj = status && typeof status === 'object' ? status : null;
  const certs = statusObj && Array.isArray(statusObj.certs) ? statusObj.certs : [];
  if (!statusObj || !Array.isArray(statusObj.certs) || certs.length === 0) {
    return '<div class="empty-state certs-empty"><i data-lucide="shield-alert"></i><span>暂无证书状态数据，请检查 ESA / Lucky 配置后点击「立即刷新」。</span></div>';
  }
  const thresholds = resolveThresholds(statusObj, opts);
  const checkedAt = statusObj.checkedAt ? String(statusObj.checkedAt) : '';
  const alerts = Array.isArray(opts.alerts)
    ? opts.alerts.filter(
        (a) => a && a.kind === 'cert_expiry' && String(a.status || 'active') !== 'resolved',
      )
    : [];
  const byKind = new Map();
  for (const entry of certs) {
    const kind = entry && entry.kind !== undefined && entry.kind !== null ? String(entry.kind) : 'unknown';
    if (!byKind.has(kind)) byKind.set(kind, []);
    byKind.get(kind).push(entry);
  }
  const knownKinds = ['esa-cdn', 'lucky-nas'];
  for (const kind of byKind.keys()) {
    if (!knownKinds.includes(kind)) knownKinds.push(kind);
  }
  const sections = knownKinds
    .map((kind) => {
      const items = byKind.get(kind) || [];
      const meta = KIND_META[kind] || { label: kind, desc: '' };
      const content = items.length
        ? items.map((entry) => renderCertEntry(entry, thresholds)).join('')
        : `<div class="empty-state certs-kind-empty"><span>暂无 ${escapeHtml(kind)} 证书条目</span></div>`;
      return `
        <section class="certs-section" data-cert-kind="${escapeHtml(kind)}">
          <h4 class="certs-section-title">
            <span><i data-lucide="shield-check"></i>${escapeHtml(meta.label)} <code class="certs-kind-code">${escapeHtml(kind)}</code></span>
            <span class="certs-section-desc">${escapeHtml(meta.desc)} · ${items.length} 项</span>
          </h4>
          <div class="certs-list">${content}</div>
        </section>`;
    })
    .join('');
  const alertsHtml = alerts.length
    ? `<section class="certs-alerts"><h4 class="certs-section-title"><span><i data-lucide="bell-ring"></i>当前证书告警</span><span class="certs-section-desc">${alerts.length} 条活跃</span></h4><div class="certs-alert-list">${alerts.map(renderCertAlert).join('')}</div></section>`
    : '';
  return `
    <div class="certs-content">
      <div class="certs-meta">
        <span class="certs-thresholds">告警阈值：临期 ≤ ${escapeHtml(String(thresholds.warnDays))} 天 · 紧急 ≤ ${escapeHtml(String(thresholds.criticalDays))} 天</span>
        <span class="certs-checked-at">检查时间：${escapeHtml(checkedAt || '—')}</span>
      </div>
      ${alertsHtml}
      ${sections}
    </div>`;
}

function setStatusText(text, tone = '') {
  const el = $('certs-status');
  if (!el) return;
  el.textContent = text || '';
  if (el.classList && typeof el.classList.remove === 'function') {
    el.classList.remove('error', 'ok', 'warn');
    if (tone) el.classList.add(tone);
  }
}

function setRefreshLoading(loading) {
  const btn = $('certs-refresh');
  if (!btn) return;
  btn.disabled = loading === true;
  btn.innerHTML = loading ? REFRESH_LOADING_HTML : REFRESH_IDLE_HTML;
  refreshIcons();
}

function renderCertsLoading() {
  const body = $('certs-body');
  if (body) {
    body.innerHTML = '<div class="empty-state certs-loading"><i data-lucide="loader-circle"></i><span>正在加载证书状态…</span></div>';
  }
  refreshIcons();
}

function renderCertsError(message) {
  const text = message === undefined || message === null || message === '' ? '未知错误' : String(message);
  const body = $('certs-body');
  if (body) {
    body.innerHTML = `<div class="empty-state certs-error"><i data-lucide="shield-alert"></i><span>证书状态加载失败：${escapeHtml(text)}。请点击「立即刷新」重试。</span></div>`;
  }
  setStatusText(`证书状态加载失败：${text}`, 'error');
  refreshIcons();
}

let statusRequestSeq = 0;

// 拉取 /api/certs/status 与活跃告警并渲染（不触发 POST refresh）
export async function loadCertStatus(opts = {}) {
  const seq = (statusRequestSeq += 1);
  if (opts.loading !== false) renderCertsLoading();
  let statusResult;
  let alertsResult;
  try {
    [statusResult, alertsResult] = await Promise.allSettled([
      api.fetchCertsStatus(),
      typeof api.fetchAlerts === 'function' ? api.fetchAlerts('active') : Promise.resolve({ alerts: [] }),
    ]);
  } catch (error) {
    if (seq === statusRequestSeq) renderCertsError(error && error.message ? error.message : String(error));
    return null;
  }
  if (seq !== statusRequestSeq) return null;
  if (!statusResult || statusResult.status !== 'fulfilled') {
    const reason = statusResult && statusResult.reason;
    renderCertsError(reason && reason.message ? reason.message : String(reason || '未知错误'));
    return null;
  }
  const status = statusResult.value && typeof statusResult.value === 'object' ? statusResult.value : {};
  const alerts =
    alertsResult &&
    alertsResult.status === 'fulfilled' &&
    alertsResult.value &&
    Array.isArray(alertsResult.value.alerts)
      ? alertsResult.value.alerts
      : [];
  const thresholds = resolveThresholds(status, {});
  const body = $('certs-body');
  if (body) {
    body.innerHTML = renderCertsHtml(status, {
      alerts,
      warnDays: thresholds.warnDays,
      criticalDays: thresholds.criticalDays,
    });
  }
  const checkedAt = status.checkedAt ? String(status.checkedAt) : '';
  if (checkedAt) {
    setStatusText(`最近检查：${checkedAt}`, 'ok');
  } else if (!Array.isArray(status.certs) || status.certs.length === 0) {
    setStatusText('暂无证书状态数据，请点击「立即刷新」重试。', 'warn');
  } else {
    setStatusText('', '');
  }
  refreshIcons();
  return { status, alerts };
}

async function doRefreshAndLoad({ notify = true } = {}) {
  setRefreshLoading(true);
  setStatusText('正在刷新证书状态…', '');
  try {
    await api.refreshCerts();
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    renderCertsError(message);
    setRefreshLoading(false);
    return null;
  }
  try {
    const result = await loadCertStatus({ loading: false });
    if (result && notify) showToast('证书状态已刷新', 'ok');
    return result;
  } finally {
    setRefreshLoading(false);
  }
}

function revealCertsModal() {
  const modal = $('certs-modal');
  if (!modal) return false;
  if (modal.classList && typeof modal.classList.remove === 'function') modal.classList.remove('hidden');
  modal.hidden = false;
  refreshIcons();
  return true;
}

// 立即刷新：先确保面板可见，POST /api/certs/refresh 成功后重新 GET /api/certs/status 并重渲染
export function refreshCertsStatus() {
  revealCertsModal();
  return doRefreshAndLoad({ notify: true });
}

export async function openCertsModal(opts = {}) {
  revealCertsModal();
  if (opts && opts.refresh === true) return doRefreshAndLoad({ notify: true });
  return loadCertStatus();
}

export function closeCertsModal() {
  const modal = $('certs-modal');
  if (!modal) return false;
  if (modal.classList && typeof modal.classList.add === 'function') modal.classList.add('hidden');
  modal.hidden = true;
  return true;
}

function isCertsModalOpen() {
  const modal = $('certs-modal');
  if (!modal) return false;
  if (modal.hidden === true) return false;
  if (modal.classList && typeof modal.classList.contains === 'function' && modal.classList.contains('hidden')) {
    return false;
  }
  return true;
}

export function initCertsUI() {
  if (typeof document === 'undefined') return false;
  const card = $('health-metric-cert-card');
  if (card && card.__edgelinkCertBound !== true) {
    card.__edgelinkCertBound = true;
    card.addEventListener('click', () => openCertsModal());
    card.addEventListener('keydown', (event) => {
      if (!event) return;
      const key = event.key;
      if (key !== 'Enter' && key !== ' ' && key !== 'Spacebar') return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      return openCertsModal();
    });
  }
  const modal = $('certs-modal');
  if (modal && modal.__edgelinkCertBound !== true) {
    modal.__edgelinkCertBound = true;
    modal.addEventListener('click', (event) => {
      const target = event && event.target;
      if (!target) return;
      if (target === modal || target.id === 'certs-modal') {
        closeCertsModal();
        return;
      }
      if (typeof target.closest === 'function' && target.closest('[data-close-certs]')) {
        closeCertsModal();
      }
    });
  }
  const closeBtn = $('certs-close');
  if (closeBtn && closeBtn.__edgelinkCertBound !== true) {
    closeBtn.__edgelinkCertBound = true;
    closeBtn.addEventListener('click', () => closeCertsModal());
  }
  const refreshBtn = $('certs-refresh');
  if (refreshBtn && refreshBtn.__edgelinkCertBound !== true) {
    refreshBtn.__edgelinkCertBound = true;
    refreshBtn.addEventListener('click', () => refreshCertsStatus());
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && window.__edgelinkCertsEventBound !== true) {
    window.__edgelinkCertsEventBound = true;
    window.addEventListener('edgelink:open-certs', (event) => {
      if (event && event.detail && typeof event.detail === 'object') event.detail.handled = true;
      openCertsModal();
    });
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function' && document.__edgelinkCertsEscBound !== true) {
    document.__edgelinkCertsEscBound = true;
    document.addEventListener('keydown', (event) => {
      if (!event || event.key !== 'Escape') return;
      if (!isCertsModalOpen()) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      closeCertsModal();
    });
  }
  return true;
}
