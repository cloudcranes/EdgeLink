// 系统健康度仪表盘：中央大数字（健康率）+ 4 周围小指标 + 异常悬浮按钮 + 待处理条
import { api } from './api.js';
import { cdnDomainFor, getRootDomain, nasDomainFor, state } from './state.js';
import { refreshIcons } from './ui.js';

function setText(id, text, tone, title) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text;
  el.className = `health-metric-value ${tone || ''}`.trim();
  // 始终覆盖 title，避免上一次的错误提示残留在恢复正常的指标上
  el.title = title || '';
}

function numFlash(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove('num-flash');
  void el.offsetWidth; // reflow 重启动画
  el.classList.add('num-flash');
}

// 记录上次健康率文本：仅数字变化时闪烁，避免每 60s 刷新都闪
let lastHealthRateText = null;

function renderSummaryError(message) {
  const big = document.getElementById('health-rate');
  if (big) {
    big.textContent = '—';
    if (big.parentElement) {
      big.parentElement.classList.remove('warn');
      big.parentElement.classList.remove('danger');
    }
  }
  lastHealthRateText = '—';
  const suffix = document.getElementById('health-rate-suffix');
  if (suffix) suffix.textContent = `摘要加载失败：${message}`;
  const errorBox = document.getElementById('health-error');
  if (errorBox) errorBox.hidden = false;
  const errorText = document.getElementById('health-error-text');
  if (errorText) errorText.textContent = `摘要加载失败：${message}`;
  const fab = document.getElementById('exception-fab');
  if (fab) fab.hidden = true;
  const banner = document.getElementById('pending-banner');
  if (banner) banner.hidden = true;
  refreshIcons();
}

export async function refreshSummary() {
  let data;
  let diagItems = [];
  let diagError = '';
  try {
    // 摘要与 CNAME 诊断互不阻塞：诊断失败不清空摘要，也不静默变成「无问题」
    const [summaryRes, diagRes] = await Promise.allSettled([
      api.fetchSummary(),
      api.fetchEsaCnameDiagnostics(),
    ]);
    if (summaryRes.status !== 'fulfilled') throw summaryRes.reason;
    data = summaryRes.value;
    if (diagRes.status === 'fulfilled') {
      diagItems = Array.isArray(diagRes.value?.items) ? diagRes.value.items : [];
    } else {
      const reason = diagRes.reason;
      diagError = reason && reason.message ? reason.message : String(reason || '未知错误');
    }
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    renderSummaryError(message);
    return { healthRate: null, errorApps: [], total: 0, live: 0, error: message };
  }
  try {
    const s = data.summary || {};
    const apps = state.config?.apps || [];
    const fixableCname = diagItems.filter((i) => i && i.fixable);

    // 健康率 = 已就绪应用 / 已探测应用（live+failed+building）；pending 尚未探测，不计入分母
    const total = apps.length;
    const live = apps.filter((a) => a.status === 'live').length;
    const failed = apps.filter((a) => a.status === 'failed').length;
    const building = apps.filter((a) => a.status === 'building').length;
    const pending = apps.filter((a) => a.status === 'pending').length;
    const probed = live + failed + building;
    const healthRate = probed > 0 ? Math.round((live / probed) * 100) : null;
    const errorApps = apps.filter((a) => a.status === 'failed' || (a.lastError && (a.status === 'building' || a.status === 'pending')));

    // 中央大数字
    const big = document.getElementById('health-rate');
    const rateText = healthRate === null ? '—' : String(healthRate);
    if (big) {
      big.textContent = rateText;
      if (big.parentElement) {
        big.parentElement.classList.toggle('warn', healthRate !== null && healthRate < 90);
        big.parentElement.classList.toggle('danger', healthRate !== null && healthRate < 70);
      }
      if (rateText !== lastHealthRateText) {
        numFlash('health-rate');
        lastHealthRateText = rateText;
      }
    }
    const suffix = document.getElementById('health-rate-suffix');
    if (suffix) {
      if (total === 0) suffix.textContent = '尚未配置应用';
      else if (probed === 0) suffix.textContent = `${total} 个应用待检测`;
      else suffix.textContent = `${live}/${probed} 应用已就绪${pending > 0 ? ` · ${pending} 个待检测` : ''}`;
    }
    const errorBox = document.getElementById('health-error');
    if (errorBox) errorBox.hidden = true;

    // 4 周围小指标
    const appMetricParts = [];
    if (errorApps.length) appMetricParts.push(`${errorApps.length} 异常`);
    if (pending > 0) appMetricParts.push(`${pending} 待检测`);
    if (building > 0 && errorApps.length === 0) appMetricParts.push(`${building} 检测中`);
    setText(
      'health-metric-apps',
      total > 0 ? `${total}${appMetricParts.length ? ` / ${appMetricParts.join(' / ')}` : ''}` : '—',
      errorApps.length ? 'warn' : 'ok',
    );
    setText('health-metric-cdn', s.esaPanelDomains ? `${s.esaPanelDomains} 个` : '—', s.esaPanelDomains ? 'ok' : 'muted', '面板管理的 ESA 加速域名（*.cdn）数量');
    setText(
      'health-metric-lucky',
      s.lucky?.ok ? 'OK' : (s.lucky?.error ? '异常' : '—'),
      s.lucky?.ok ? 'ok' : (s.lucky?.error ? 'danger' : 'muted'),
      s.lucky?.ok ? 'Lucky API 连接正常' : (s.lucky?.error || ''),
    );
    const certOk = s.esaCdnCertificate && s.luckyNasSsl && s.luckyDdnsNasTask;
    const certDetail = [
      s.esaCdnCertificate ? '✓ ESA(*.cdn)' : '✗ ESA(*.cdn)',
      s.luckyNasSsl ? '✓ Lucky(*.nas)' : '✗ Lucky(*.nas)',
      s.luckyDdnsNasTask ? '✓ DDNS' : '✗ DDNS',
    ].join(' ');
    // 新后端：按证书最近到期剩余天数展示；unknown 不误报缺失，负天数明确显示已过期；旧后端无 certs 字段时回退齐备/缺失
    const certs = s.certs;
    const worstDaysLeft = certs?.worstDaysLeft;
    const hasWorstDays = worstDaysLeft !== null && worstDaysLeft !== undefined && Number.isFinite(Number(worstDaysLeft));
    if (certs && (certs.level === 'unknown' || (!hasWorstDays && certs.level !== undefined))) {
      setText('health-metric-cert', '未知', 'muted', `${certDetail} · 暂无有效证书数据`);
    } else if (hasWorstDays) {
      const daysLeft = Number(worstDaysLeft);
      const level = certs?.level;
      if (daysLeft < 0) {
        const expiredDays = Math.abs(daysLeft);
        setText('health-metric-cert', `已过期 ${expiredDays} 天`, 'danger', `${certDetail} · 证书已过期 ${expiredDays} 天`);
      } else {
        const certTone = level === 'critical' ? 'danger' : level === 'warn' ? 'warn' : 'ok';
        setText('health-metric-cert', `${daysLeft} 天`, certTone, `${certDetail} · 最近到期剩余 ${daysLeft} 天`);
      }
    } else {
      setText('health-metric-cert', certOk ? '齐备' : '缺失', certOk ? 'ok' : 'warn', certDetail);
    }

    // 顶栏告警铃铛：由摘要中的活跃告警数驱动，无字段时隐藏
    const bellCountEl = document.getElementById('alert-bell-count');
    if (bellCountEl) {
      const activeAlerts = Number(s.alerts?.active);
      if (s.alerts?.active != null && Number.isFinite(activeAlerts) && activeAlerts > 0) {
        bellCountEl.textContent = String(activeAlerts);
        bellCountEl.hidden = false;
      } else {
        bellCountEl.textContent = '0';
        bellCountEl.hidden = true;
      }
    }

    // 异常悬浮按钮
    const fab = document.getElementById('exception-fab');
    const fabCount = document.getElementById('exception-fab-count');
    if (fab && fabCount) {
      if (errorApps.length > 0) {
        fab.hidden = false;
        requestAnimationFrame(() => fab.classList.add('show'));
        fabCount.textContent = String(errorApps.length);
      } else {
        fab.classList.remove('show');
        setTimeout(() => { fab.hidden = true; }, 200);
      }
    }

    // 主页待处理条：文案与主按钮按同一优先级排列，并列出各分项计数
    const banner = document.getElementById('pending-banner');
    const bannerText = document.getElementById('pending-banner-text');
    const bannerAction = document.getElementById('pending-banner-action');
    const cnameAction = document.getElementById('pending-cname-action');
    const failedMenu = document.getElementById('pending-failed-menu');
    const failedSummaryText = document.getElementById('pending-failed-summary-text');
    const failedList = document.getElementById('pending-failed-list');
    const errors = errorApps.length > 0;
    const cnameMissing = fixableCname.length > 0;
    const hasFailedRetries = failedItems.length > 0;
    const hasDiagError = Boolean(diagError);
    if (banner && bannerText) {
      if (errors || cnameMissing || hasFailedRetries || hasDiagError) {
        banner.hidden = false;
        let mainText = '';
        let mode = 'view-apps';
        let actionLabel = '查看';
        let actionIcon = 'arrow-right';
        if (errors) {
          const names = errorApps.slice(0, 3).map((a) => a.name || a.prefix).join('、');
          const more = errorApps.length > 3 ? ` 等 ${errorApps.length} 个` : '';
          mainText = `<strong>${errorApps.length}</strong> 个应用需要关注：${escapeHtml(names)}${escapeHtml(more)} · 最近失败：${escapeHtml(errorApps[0]?.lastError || '查看详情')}`;
          mode = 'view-apps';
          actionLabel = '查看';
          actionIcon = 'arrow-right';
        } else if (hasDiagError) {
          mainText = `<strong>CNAME 诊断暂不可用</strong>：${escapeHtml(diagError)}`;
          mode = 'refresh-summary';
          actionLabel = '重试诊断';
          actionIcon = 'refresh-cw';
        } else if (hasFailedRetries) {
          mainText = `<strong>${failedItems.length}</strong> 项 ESA 修复失败，点击右侧「重试 ${failedItems.length} 项」单独处理`;
          mode = 'fix-cname-retry';
          actionLabel = `重试 ${failedItems.length} 项`;
          actionIcon = 'rotate-cw';
        } else {
          const names = fixableCname.slice(0, 3).map((i) => i.name || i.prefix).join('、');
          const more = fixableCname.length > 3 ? ` 等 ${fixableCname.length} 个` : '';
          mainText = `<strong>${fixableCname.length}</strong> 个应用 ESA CNAME 未配置（${escapeHtml(names)}${escapeHtml(more)}），点击右侧一键修复`;
          mode = 'fix-cname';
          actionLabel = '一键修复';
          actionIcon = 'wand-2';
        }
        const breakdown = [];
        if (errors) breakdown.push(`应用异常 ${errorApps.length}`);
        if (cnameMissing) breakdown.push(`CNAME 缺失 ${fixableCname.length}`);
        if (hasFailedRetries) breakdown.push(`修复失败 ${failedItems.length}`);
        if (hasDiagError) breakdown.push('CNAME 诊断失败');
        const breakdownHtml = breakdown.length
          ? `<span class="pending-banner-breakdown">${breakdown.map((p) => `<span class="pending-breakdown-item">${escapeHtml(p)}</span>`).join('')}</span>`
          : '';
        bannerText.innerHTML = mainText + breakdownHtml;
        if (bannerAction) {
          bannerAction.hidden = false;
          bannerAction.innerHTML = `<i data-lucide="${actionIcon}"></i><span>${escapeHtml(actionLabel)}</span>`;
          bannerAction.dataset.mode = mode;
        }
        if (cnameAction) {
          const showCnameAction = cnameMissing && mode !== 'fix-cname';
          cnameAction.hidden = !showCnameAction;
          if (showCnameAction) {
            cnameAction.innerHTML = '<i data-lucide="wand-2"></i><span>一键修复 CNAME</span>';
            cnameAction.dataset.mode = 'fix-cname';
          } else {
            cnameAction.dataset.mode = '';
          }
        }
        // 失败下拉：只有 hasFailedRetries 时显示
        if (failedMenu && failedSummaryText && failedList) {
          if (hasFailedRetries) {
            failedMenu.hidden = false;
            failedSummaryText.textContent = `失败 ${failedItems.length} 项 ▾`;
            failedList.innerHTML = failedItems.map((f) => `
              <button type="button" class="pending-failed-item" data-failed-app="${escapeHtml(f.appId)}" title="${escapeHtml(f.error || '')}">
                <span class="pending-failed-item-domain">${escapeHtml(f.domain)}</span>
                <span class="pending-failed-item-error">${escapeHtml(f.error || '')}</span>
              </button>
            `).join('');
          } else {
            failedMenu.hidden = true;
            failedMenu.removeAttribute('open');
            failedList.innerHTML = '';
          }
        }
      } else {
        banner.hidden = true;
        if (bannerAction) bannerAction.hidden = true;
        if (cnameAction) cnameAction.hidden = true;
        if (failedMenu) { failedMenu.hidden = true; failedMenu.removeAttribute('open'); }
        if (failedList) failedList.innerHTML = '';
      }
    }
    refreshIcons();

    return { healthRate, errorApps, total, live, fixableCname, pending, diagError };
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    renderSummaryError(message);
    return { healthRate: null, errorApps: [], total: 0, live: 0, error: message };
  }
}

// 自愈诊断：扫描 ESA 加速域名 vs alidns CNAME 一致性
export async function fetchEsaCnameDiagnostics() {
  try {
    const data = await api.fetchEsaCnameDiagnostics();
    return data.items || [];
  } catch {
    return [];
  }
}

export async function fixEsaCname(appId) {
  await api.fixEsaCname(appId);
}

// 失败项管理：模块作用域，render 失败下拉 + 单条 retry
let failedItems = [];
export function setFailedItems(list) { failedItems = Array.isArray(list) ? list : []; }
export function getFailedItems() { return failedItems; }
export function removeFailedItem(appId) {
  failedItems = failedItems.filter((f) => f.appId !== appId);
}
export function addFailedItem(item) {
  const idx = failedItems.findIndex((f) => f.appId === item.appId);
  if (idx >= 0) failedItems[idx] = item; // 已存在则覆盖（更新 error 信息）
  else failedItems.push(item);
}
export function clearFailedItems() { failedItems = []; }

// 单独刷新异常悬浮按钮（renderApps 之后调用，因为 renderApps 可能改了 status）
export function refreshExceptionFab() {
  return refreshSummary();
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
