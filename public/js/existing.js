import { api } from './api.js';
import { closeDrawer, openDrawer } from './apps.js';
import { fillFormFromConfig, getRootDomain, nasDomainFor, saveConfig, setConfig, state } from './state.js';
import { appendLog, confirmDialog, escapeHtml, refreshIcons, showToast } from './ui.js';

let luckyRules = [];
let esaRules = [];
let esaDomains = [];

function el(id) {
  return document.getElementById(id);
}

function renderEmpty(container, text) {
  container.innerHTML = `<div class="empty-state"><i data-lucide="inbox"></i><span>${escapeHtml(text)}</span></div>`;
  refreshIcons();
}

export function renderExistingRules() {
  const source = document.querySelector('input[name="existing-source"]:checked')?.value || 'lucky';
  const container = el('existing-rules-body');
  if (source === 'lucky') {
    renderLuckyRules(container);
  } else {
    renderEsaRules(container);
  }
}

// 站点根域：优先使用 config.esa.rootDomain（规范化小写），仅缺失时从已有 ESA 加速域名（X.cdn.{root}）反推
export function deriveSiteRoot() {
  const configured = normalizeHost(state.config?.esa?.rootDomain);
  if (configured) {
    return configured;
  }
  const fromDomains = esaDomains.find((d) => d.name && d.name.includes('.cdn.'));
  if (fromDomains) {
    const match = fromDomains.name.match(/\.cdn\.(.+)$/i);
    if (match) {
      return match[1].trim().replace(/\.+$/, '').toLowerCase();
    }
  }
  return '';
}

const ESA_PREFIX_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ESA_DOMAIN_RE = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/;

function normalizeHost(value) {
  return String(value || '')
    .trim()
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .toLowerCase();
}

// 仅 {单级prefix}.nas.{siteRoot} 规则自动推导 {prefix}.cdn.{siteRoot}；其余手写规则走手动弹窗
export function deriveEsaTarget(domain, siteRoot) {
  const root = normalizeHost(siteRoot);
  const host = normalizeHost(domain);
  if (!host) {
    return { eligible: false, accelDomain: '', target: '', reason: '缺少规则域名' };
  }
  if (!root) {
    return { eligible: false, accelDomain: '', target: host, reason: '未配置 ESA 站点根域' };
  }
  const suffix = `.nas.${root}`;
  if (!host.endsWith(suffix)) {
    return { eligible: false, accelDomain: '', target: host, reason: '手写域名不在 {prefix}.nas.{root} 模型内，需手动指定加速域名' };
  }
  const prefix = host.slice(0, -suffix.length);
  if (!prefix || prefix.includes('.') || !ESA_PREFIX_RE.test(prefix)) {
    return { eligible: false, accelDomain: '', target: host, reason: '非单级前缀（如通配或多级域名），需手动指定加速域名' };
  }
  return { eligible: true, accelDomain: `${prefix}.cdn.${root}`, target: host, reason: '' };
}

// 手动开通弹窗的基本校验：非空、非通配、加速域名属 root 下单级 .cdn 子域、目标为合法域名
export function validateManualEsaInputs(accelInput, targetInput, siteRoot) {
  const root = normalizeHost(siteRoot);
  const accel = normalizeHost(accelInput);
  const target = normalizeHost(targetInput);
  if (!root) {
    return { ok: false, error: '未配置 ESA 站点根域，无法校验加速域名' };
  }
  if (!accel) {
    return { ok: false, error: '请填写加速域名' };
  }
  if (accel.includes('*')) {
    return { ok: false, error: '加速域名不能包含通配符' };
  }
  if (!ESA_DOMAIN_RE.test(accel)) {
    return { ok: false, error: '加速域名格式不正确' };
  }
  const suffix = `.cdn.${root}`;
  if (!accel.endsWith(suffix)) {
    return { ok: false, error: `加速域名必须是 ${root} 下的 .cdn 子域` };
  }
  const prefix = accel.slice(0, -suffix.length);
  if (!prefix || prefix.includes('.') || !ESA_PREFIX_RE.test(prefix)) {
    return { ok: false, error: '加速域名须为单级前缀子域（如 app.cdn.example.com）' };
  }
  if (!target) {
    return { ok: false, error: '请填写回源目标域名' };
  }
  if (target.includes('*') || !ESA_DOMAIN_RE.test(target)) {
    return { ok: false, error: '回源目标必须是合法域名（不支持通配符）' };
  }
  return { ok: true, accelDomain: `${prefix}${suffix}`, target };
}

function renderLuckyRules(container) {
  if (luckyRules.length === 0) {
    renderEmpty(container, '未读取到 Lucky 子规则，或未配置 Lucky');
    return;
  }
  const siteRoot = deriveSiteRoot();
  // 双向核对：加速域名名匹配 或 CNAME 目标（value）就是该 Lucky 域名
  const domainSet = new Set(esaDomains.map((d) => d.name));
  const targetSet = new Set(esaDomains.map((d) => d.value));
  container.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>状态</th>
          <th>域名</th>
          <th>开关</th>
          <th class="row-detail-hint-th"></th>
          <th>操作</th>
        </tr>
      </thead>
      <tbody>
        ${luckyRules
          .map((rule) => {
            const domain = rule.domains[0] || '';
            const derived = deriveEsaTarget(domain, siteRoot);
            const accelDomain = derived.eligible ? derived.accelDomain : '';
            const enabled =
              (!!accelDomain && domainSet.has(accelDomain)) || (!!domain && targetSet.has(domain));
            const manual = !derived.eligible;
            const title = enabled
              ? `已开通 ${escapeHtml(accelDomain || domain)}`
              : manual
                ? '手写规则：需手动填写加速域名与回源目标'
                : `开通 ESA：${escapeHtml(accelDomain)} -> ${escapeHtml(domain)}`;
            return `
          <tr data-existing-lucky-key="${escapeHtml(rule.key)}" class="app-row-clickable">
            <td data-label="状态"><span class="pill ${rule.enabled ? 'on' : 'off'}">${rule.enabled ? '启用' : '停用'}</span></td>
            <td class="mono" data-label="域名">${escapeHtml(domain || '—')}</td>
            <td data-label="开关">
              <div class="app-switches">
                <label class="mini-toggle" title="是否反代（Lucky 子规则启停）">
                  <input type="checkbox" data-ex-switch="luckyEnabled" data-key="${escapeHtml(rule.key)}" ${rule.enabled ? 'checked' : ''} />
                  <span class="mini-toggle-track"><span class="mini-toggle-knob"></span></span>
                  <span class="mini-toggle-label">反代</span>
                </label>
                <label class="mini-toggle" title="是否网页认证">
                  <input type="checkbox" data-ex-switch="webAuth" data-key="${escapeHtml(rule.key)}" ${rule.webAuth || rule.enableBasicAuth ? 'checked' : ''} />
                  <span class="mini-toggle-track"><span class="mini-toggle-knob"></span></span>
                  <span class="mini-toggle-label">认证</span>
                </label>
              </div>
            </td>
            <td class="row-detail-hint" data-label="">
              <span class="row-detail-hint-icon"><i data-lucide="chevron-right"></i></span>
            </td>
            <td data-label="操作">
              <div class="existing-row-actions">
                <button class="btn" type="button" data-existing-action="enable-esa" data-key="${escapeHtml(rule.key)}" data-domain="${escapeHtml(domain)}" data-target="${escapeHtml(domain)}" data-accel="${escapeHtml(accelDomain)}" data-manual="${manual ? '1' : '0'}" ${enabled ? 'disabled' : ''} title="${title}">
                  <i data-lucide="${enabled ? 'check-circle' : 'globe'}"></i>
                  <span>${enabled ? '已开通' : manual ? '开通 ESA' : '开通'}</span>
                </button>
              </div>
            </td>
          </tr>`;
          })
          .join('')}
      </tbody>
    </table>`;
  refreshIcons();
}

function renderEsaRules(container) {
  const domainHtml = esaDomains.length
    ? `
    <div class="sub-section">
      <div class="sub-title"><i data-lucide="globe"></i>加速域名</div>
      <table>
        <thead>
          <tr>
            <th>域名</th>
            <th>类型</th>
            <th class="row-detail-hint-th"></th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          ${esaDomains
            .map(
              (domain) => `
            <tr data-existing-esa-record-id="${escapeHtml(String(domain.id || ''))}" class="app-row-clickable">
              <td class="mono" data-label="域名">${escapeHtml(domain.name || '—')}</td>
              <td class="mono" data-label="类型">${escapeHtml(domain.type || '—')}</td>
              <td class="row-detail-hint" data-label="">
                <span class="row-detail-hint-icon"><i data-lucide="chevron-right"></i></span>
              </td>
              <td data-label="操作">
                <div class="existing-row-actions">
                  <button class="btn" type="button" data-existing-action="del-esa" data-record-id="${escapeHtml(String(domain.id || ''))}" data-domain="${escapeHtml(domain.name)}" title="删除 ESA 记录（可连带删 DDNS CNAME）">
                    <i data-lucide="trash-2"></i>
                    <span>删除</span>
                  </button>
                </div>
              </td>
            </tr>`,
            )
            .join('')}
        </tbody>
      </table>
    </div>`
    : '';
  const rulesHtml = esaRules.length
    ? `
    <div class="sub-section">
      <div class="sub-title"><i data-lucide="git-branch"></i>回源规则</div>
      <table>
        <thead>
          <tr>
            <th>状态</th>
            <th>域名</th>
            <th>回源地址</th>
            <th>回源 Host</th>
            <th>端口</th>
            <th>规则名</th>
          </tr>
        </thead>
        <tbody>
          ${esaRules
            .map(
              (rule) => `
            <tr>
              <td data-label="状态"><span class="pill ${rule.enabled ? 'on' : 'off'}">${rule.enabled ? '启用' : '停用'}</span></td>
              <td class="mono" data-label="域名">${escapeHtml(rule.domain || '全部流量')}</td>
              <td class="mono" data-label="回源地址">${escapeHtml(rule.dnsRecord || '-')}</td>
              <td class="mono" data-label="回源 Host">${escapeHtml(rule.originHost || '-')}</td>
              <td class="mono" data-label="端口">${escapeHtml(rule.originHttpPort || rule.originHttpsPort || '-')}</td>
              <td class="mono" data-label="规则名">${escapeHtml(rule.ruleName || '-')}${rule.managed ? '' : ' <span class="manual-tag">手动</span>'}</td>
            </tr>`,
            )
            .join('')}
        </tbody>
      </table>
    </div>`
    : '';
  if (!domainHtml && !rulesHtml) {
    renderEmpty(container, '未读取到 ESA 数据，或未配置 ESA');
    return;
  }
  container.innerHTML = domainHtml + rulesHtml;
  refreshIcons();
}

export async function loadExistingRules() {
  const container = el('existing-rules-body');
  container.innerHTML = '<div class="empty-state"><i data-lucide="loader-circle"></i><span>正在读取…</span></div>';
  refreshIcons();
  // 各自独立取数：Lucky 未配置时 ESA 视图不受影响
  const [luckyRes, esaRes] = await Promise.allSettled([api.fetchLuckyRules(), api.fetchEsaRules()]);
  let luckyErr = null;
  let esaErr = null;
  if (luckyRes.status === 'rejected') {
    luckyErr = luckyRes.reason?.message || String(luckyRes.reason);
    luckyRules = [];
    appendLog('现存规则', 'error', `Lucky 读取失败：${luckyErr}`);
  } else {
    luckyRules = luckyRes.value.rules || [];
  }
  if (esaRes.status === 'rejected') {
    esaErr = esaRes.reason?.message || String(esaRes.reason);
    esaRules = [];
    esaDomains = [];
    appendLog('现存规则', 'error', `ESA 读取失败：${esaErr}`);
  } else {
    esaRules = esaRes.value.rules || [];
    esaDomains = esaRes.value.domains || [];
  }
  if (luckyErr && esaErr) {
    renderEmpty(container, `读取失败：Lucky ${luckyErr}；ESA ${esaErr}`);
    return;
  }
  renderExistingRules();
  appendLog(
    '现存规则',
    'ok',
    `Lucky ${luckyRules.length} 条子规则，ESA 加速域名 ${esaDomains.length} 个，回源规则 ${esaRules.length} 条`,
  );
}

export async function importLuckyRule(key, { autoDeploy = true } = {}) {
  const rule = luckyRules.find((item) => item.key === key);
  if (!rule) {
    return;
  }
  const domain = rule.domains[0];
  const target = rule.locations[0];
  if (!domain || !target) {
    appendLog('导入规则', 'error', '该规则缺少域名或回源目标，无法导入');
    return;
  }
  const apps = state.config?.apps || [];
  const root = getRootDomain(state.config);
  // 与表单同一套去重：比较派生 nas 域名（无根域时退回 prefix/externalDomain）
  if (apps.some((app) => (nasDomainFor(app, root) || app.prefix || app.externalDomain) === domain)) {
    appendLog('导入规则', 'error', `域名 ${domain} 已存在于面板，跳过`);
    return;
  }
  const newApp = {
    id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()),
    name: rule.name || domain,
    externalDomain: domain,
    originDomain: domain,
    originHostHeader: domain,
    target,
    enabled: rule.enabled,
    // 注意：保留 externalDomain 模式以便 Lucky 子规则 Domains 数组保持原样
    luckyEnabled: rule.enabled,
    esaEnabled: false, // externalDomain 模式不走 ESA 加速域名（prefix 未知）
    webAuth: rule.webAuth === true || rule.enableBasicAuth === true,
  };
  apps.push(newApp);
  try {
    await saveConfig(false);
    appendLog('导入规则', 'ok', `已导入 ${domain} -> ${target}（仅 Lucky 子规则，ESA 加速域名需另开通）`);
  } catch (error) {
    appendLog('导入规则', 'error', error.message);
    return;
  }
  // 自动同步 Lucky 子规则（让面板接管这条记录的后续更新/认证切换）
  if (autoDeploy) {
    try {
      const deployData = await api.deploy(state.config, newApp.id, ['lucky']);
      setConfig(deployData.config);
      fillFormFromConfig(deployData.config);
      appendLog('导入规则', 'ok', `已接管 Lucky 子规则（${deployData.logs?.length || 0} 步）`);
    } catch (error) {
      appendLog('导入规则', 'warn', `接管 Lucky 子规则失败：${error.message}（可手动点同步）`);
    }
  }
}

export async function enableEsaForRule(accelDomain, target) {
  appendLog('开通 ESA', 'ok', `正在创建 ${accelDomain} -> ${target}`);
  try {
    const data = await api.enableDomain(accelDomain, target);
    appendLog('开通 ESA', 'ok', data.message);
    if (data.ddns?.error) {
      appendLog('开通 ESA', 'error', `DNS CNAME 未生效：${data.ddns.error}`);
    }
    if (data.created) {
      esaDomains.push({ name: accelDomain, type: 'CNAME', value: target, proxied: true });
      renderExistingRules();
    }
  } catch (error) {
    appendLog('开通 ESA', 'error', error.message);
  }
}

// 行内/抽屉统一入口：合格规则自动推导后直接开通；手写规则打开弹窗显式填写加速域名与回源目标
export function requestEnableEsaForRule(ruleKey, fallbackDomain = '') {
  const rule = findLuckyRuleByKey(ruleKey);
  const domain = (rule && Array.isArray(rule.domains) && rule.domains[0]) || fallbackDomain || '';
  const derived = deriveEsaTarget(domain, deriveSiteRoot());
  if (derived.eligible) {
    return enableEsaForRule(derived.accelDomain, derived.target);
  }
  openEsaEnableModal(domain);
  return null;
}

export function openEsaEnableModal(domain = '') {
  const modal = el('esa-enable-modal');
  if (!modal) {
    appendLog('开通 ESA', 'error', '找不到 esa-enable-modal 容器（index.html 缺失）');
    return;
  }
  const root = deriveSiteRoot();
  const tip = el('esa-enable-tip');
  if (tip) {
    tip.textContent = root
      ? `手写规则无法自动推导加速域名；请显式填写 ${root} 下的单级 .cdn 子域（不能是通配符），并确认回源目标。`
      : '未配置 ESA 站点根域，请先在「设置 → 阿里云 ESA」填写站点根域。';
  }
  const accelInput = el('esa-enable-accel');
  const targetInput = el('esa-enable-target');
  const errorEl = el('esa-enable-error');
  if (accelInput) {
    accelInput.value = '';
    accelInput.placeholder = root ? `app.cdn.${root}` : 'app.cdn.example.com';
  }
  if (targetInput) {
    targetInput.value = domain || '';
  }
  if (errorEl) {
    errorEl.hidden = true;
    errorEl.textContent = '';
  }
  const closeBtn = el('esa-enable-close');
  if (closeBtn) closeBtn.onclick = () => closeEsaEnableModal();
  const cancelBtn = el('esa-enable-cancel');
  if (cancelBtn) cancelBtn.onclick = () => closeEsaEnableModal();
  const form = el('esa-enable-form');
  if (form) {
    form.onsubmit = async (event) => {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      const accel = normalizeHost(accelInput?.value || '');
      const target = normalizeHost(targetInput?.value || '');
      const check = validateManualEsaInputs(accel, target, deriveSiteRoot());
      if (!check.ok) {
        if (errorEl) {
          errorEl.hidden = false;
          errorEl.textContent = check.error;
        }
        showToast(check.error, 'err');
        return;
      }
      closeEsaEnableModal();
      await enableEsaForRule(accel, check.target);
    };
  }
  modal.classList.remove('hidden');
  refreshIcons();
}

export function closeEsaEnableModal() {
  const modal = el('esa-enable-modal');
  if (modal) modal.classList.add('hidden');
}

// 编辑单条 ESA 记录：弹窗编辑（用 index.html 已有 modal 容器，避免 dialog/prompt 兼容性）
// 可编辑字段：value（回源值）、hostPolicy、proxied、ttl、sourceType、bizName
// 删除单条 ESA 加速域名记录（保留面板应用）
// 流程：dryRun 预览 → 询问是否连带删 DDNS CNAME → confirm → 执行
export async function deleteEsaRecord(recordId, domain) {
  if (!recordId) {
    appendLog('删除 ESA', 'error', '缺少 recordId');
    return;
  }
  try {
    // 1) 先看只删 ESA 的计划
    const dry = await api.deleteEsaRecord(recordId, { dryRun: true });
    if (!dry.ok) {
      appendLog('删除 ESA', 'error', dry.error || '预览失败');
      return;
    }
    const plan = dry.willRemove || {};
    // 2) 确认删除：取消安全；默认仅删 ESA；只有显式勾选「同时删除 Lucky DDNS CNAME」才连带 purge
    let purgeDdns = false;
    if (plan.ddnsSub) {
      const result = await confirmDialog({
        title: '删除 ESA 加速域名',
        message: `将删除 ESA 加速域名 ${plan.name}。\n\n默认仅删除 ESA 加速域名（DNS CNAME 保留，解析仍在但不走 ESA）。\n如勾选下方选项，将同时删除 Lucky DDNS 中的 CNAME 记录「${plan.ddnsSub}」，域名将完全不可访问。`,
        okLabel: '删除 ESA',
        cancelLabel: '取消',
        danger: true,
        checkbox: {
          label: `同时删除 Lucky DDNS CNAME 记录「${plan.ddnsSub}」（域名将完全不可访问）`,
          checked: false,
        },
      });
      const confirmed = typeof result === 'object' && result !== null ? result.confirmed === true : result === true;
      if (!confirmed) {
        appendLog('删除 ESA', 'warn', `用户取消：${domain}`);
        return;
      }
      purgeDdns = typeof result === 'object' && result !== null ? result.checked === true : false;
    } else {
      const ok = await confirmDialog({
        title: '删除 ESA 加速域名',
        message: `确认删除 ESA 加速域名 ${plan.name}？`,
        okLabel: '删除',
        danger: true,
      });
      if (!ok) {
        appendLog('删除 ESA', 'warn', `用户取消：${domain}`);
        return;
      }
    }
    // 3) 执行
    const real = await api.deleteEsaRecord(recordId, { purgeDdns, confirm: true });
    (real.logs || []).forEach((l) => {
      appendLog('删除 ESA', l.status === 'error' ? 'error' : 'ok', `${l.step}: ${l.detail}`);
    });
    if (real.deleted) {
      const idx = esaDomains.findIndex((d) => String(d.id) === String(recordId));
      if (idx >= 0) {
        esaDomains.splice(idx, 1);
        renderExistingRules();
      }
      appendLog('删除 ESA', 'ok', `${domain} 已删除${purgeDdns ? '（含 DDNS CNAME）' : ''}`);
    } else {
      appendLog('删除 ESA', 'error', real.message || '删除失败');
    }
  } catch (error) {
    appendLog('删除 ESA', 'error', error.message, { 域名: domain, recordId });
  }
}

export async function editEsaRecord(recordId, domain) {
  if (!recordId) {
    appendLog('编辑 ESA', 'error', '缺少 recordId');
    return;
  }
  const cur = esaDomains.find((d) => String(d.id) === String(recordId)) || {};
  const defValue = cur.value || cur.recordCname || '';
  const defPolicy = cur.hostPolicy || 'follow_origin_domain';
  const defTtl = cur.ttl || 1;
  const defProxied = !!cur.proxied;
  const defSource = cur.sourceType || 'Domain';
  const defBiz = cur.bizName || 'web';

  const modal = document.getElementById('esa-modal');
  const title = document.getElementById('esa-modal-title');
  const body = document.getElementById('esa-modal-body');
  if (!modal || !body) {
    appendLog('编辑 ESA', 'error', '找不到 esa-modal 容器（index.html 缺失）');
    return;
  }
  if (title) title.textContent = `编辑 ESA 记录 — ${domain || ''}`;

  body.innerHTML = `
    <form id="esa-edit-form" class="form">
      <label>回源值 (value)
        <input name="value" value="${escapeHtml(defValue)}" />
      </label>
      <label>hostPolicy
        <select name="hostPolicy">
          <option value="follow_origin_domain"${defPolicy === 'follow_origin_domain' ? ' selected' : ''}>follow_origin_domain（回源到回源域名）</option>
          <option value="follow_hostname"${defPolicy === 'follow_hostname' ? ' selected' : ''}>follow_hostname（回源到 Host 头）</option>
          <option value="none"${defPolicy === 'none' ? ' selected' : ''}>none（不回源到回源域名，按原值转发）</option>
        </select>
        <small>仅对 CNAME 记录生效</small>
      </label>
      <label>TTL (秒，1=自动)
        <input name="ttl" type="number" min="1" max="86400" value="${escapeHtml(String(defTtl))}" />
      </label>
      <label>proxied
        ${cur.type === 'CNAME'
          ? `<input type="hidden" name="proxied" value="true" />
             <div class="form-readonly">true（CNAME 接入类型 ESA 强制开启加速）</div>`
          : `<select name="proxied">
              <option value="true"${defProxied ? ' selected' : ''}>true（启用加速）</option>
              <option value="false"${!defProxied ? ' selected' : ''}>false（关闭加速）</option>
            </select>`}
        ${cur.type === 'CNAME' ? '<small>CNAME 记录必须启用加速（ESA 服务端限制）</small>' : ''}
      </label>
      <details>
        <summary>高级字段（一般无需修改）</summary>
        <label>sourceType
          <select name="sourceType">
            ${['Domain','OSS','S3','LB','OP'].map(v => `<option value="${v}"${defSource === v ? ' selected' : ''}>${v}</option>`).join('')}
          </select>
          <small>回源类型（一般保持 Domain）</small>
        </label>
        <label>bizName
          <select name="bizName">
            ${['web','video_image','api'].map(v => `<option value="${v}"${defBiz === v ? ' selected' : ''}>${v}</option>`).join('')}
          </select>
        </label>
      </details>
      <pre id="esa-preview" class="esa-preview" style="display:none"></pre>
      <div class="form-actions">
        <button type="button" class="btn btn-secondary" data-esa-act="cancel">取消</button>
        <button type="button" class="btn" data-esa-act="dry">dryRun 预览</button>
        <button type="submit" class="btn btn-primary" data-esa-act="save">保存</button>
      </div>
    </form>`;
  modal.classList.remove('hidden');

  // 关闭函数
  const close = () => {
    modal.classList.add('hidden');
    body.innerHTML = '';
  };

  // 关闭按钮
  modal.querySelector('[data-close-esa]').onclick = close;
  body.querySelector('[data-esa-act="cancel"]').onclick = close;

  // dryRun 预览
  body.querySelector('[data-esa-act="dry"]').onclick = async () => {
    const body2 = readEsaForm(body);
    const prev = body.querySelector('#esa-preview');
    prev.style.display = 'block';
    prev.textContent = '请求中…';
    try {
      const r = await api.patchEsaRecord(recordId, body2, { dryRun: true });
      prev.textContent = JSON.stringify({ before: r.before, after: r.after, message: r.message }, null, 2);
    } catch (error) {
      prev.textContent = '错误：' + error.message;
    }
  };

  // 表单提交
  body.querySelector('#esa-edit-form').onsubmit = async (event) => {
    event.preventDefault();
    const body2 = readEsaForm(body);
    const prev = body.querySelector('#esa-preview');
    prev.style.display = 'block';
    prev.textContent = '保存中…';
    try {
      const real = await api.patchEsaRecord(recordId, body2);
      if (real.after) {
        const idx = esaDomains.findIndex((d) => String(d.id) === String(recordId));
        if (idx >= 0) {
          esaDomains[idx] = {
            ...esaDomains[idx],
            value: real.after.value,
            recordCname: real.after.recordCname,
            proxied: real.after.proxied,
            hostPolicy: real.after.hostPolicy,
            ttl: real.after.ttl,
            sourceType: real.after.sourceType,
            bizName: real.after.bizName,
          };
          renderExistingRules();
        }
      }
      appendLog('编辑 ESA', 'ok', `${domain} 已更新：${real.message || ''}`);
      close();
    } catch (error) {
      prev.textContent = '保存失败：' + error.message;
      appendLog('编辑 ESA', 'error', error.message, { 域名: domain, recordId });
    }
  };
}

function readEsaForm(body) {
  const f = (name) => body.querySelector(`[name="${name}"]`).value;
  return {
    value: f('value'),
    hostPolicy: f('hostPolicy'),
    ttl: Number(f('ttl')) || 1,
    proxied: String(f('proxied')).toLowerCase() === 'true',
    sourceType: f('sourceType') || 'Domain',
    bizName: f('bizName') || 'web',
  };
}

export async function enableAllEsa() {
  const siteRoot = deriveSiteRoot();
  if (!siteRoot) {
    appendLog('开通 ESA', 'error', '未配置 ESA 站点');
    return;
  }
  const domainSet = new Set(esaDomains.map((d) => d.name));
  const targetSet = new Set(esaDomains.map((d) => d.value));
  // 仅匹配"符合面板域名模型"的 Lucky 子规则：{单级prefix}.nas.{siteRoot}（与行内共用 deriveEsaTarget）
  // 其它手写域名（如 *.nas 泛解析、外部域名等）批量开通风险高，按行弹窗手动开通
  const pending = luckyRules.filter((rule) => {
    const domain = rule.domains[0] || '';
    const derived = deriveEsaTarget(domain, siteRoot);
    if (!derived.eligible) return false;
    return !domainSet.has(derived.accelDomain) && !targetSet.has(domain);
  });
  if (pending.length === 0) {
    appendLog('开通 ESA', 'ok', '没有待开通的规则');
    return;
  }
  const button = el('existing-enable-all');
  if (button) {
    button.disabled = true;
  }
  appendLog('开通 ESA', 'ok', `批量开通 ${pending.length} 条规则…`);
  let okCount = 0;
  for (const rule of pending) {
    const domain = rule.domains[0];
    const derived = deriveEsaTarget(domain, siteRoot);
    if (!derived.eligible) continue;
    const accelDomain = derived.accelDomain;
    try {
      const data = await api.enableDomain(accelDomain, domain);
      appendLog('开通 ESA', 'ok', data.message);
      if (data.created) {
        esaDomains.push({ name: accelDomain, type: 'CNAME', value: domain, proxied: true });
        okCount += 1;
      }
    } catch (error) {
      appendLog('开通 ESA', 'error', `${accelDomain}: ${error.message}`);
    }
  }
  if (button) {
    button.disabled = false;
  }
  renderExistingRules();
  appendLog('开通 ESA', 'ok', `批量完成：新开通 ${okCount} 条`);
}

/* ---------- 详情弹窗：Lucky 子规则 / ESA 加速域名 ---------- */

function findLuckyRuleByKey(key) {
  return luckyRules.find((r) => r.key === key);
}
function findEsaDomainById(id) {
  return esaDomains.find((d) => String(d.id) === String(id));
}

export function openExistingLuckyModal(key) {
  const rule = findLuckyRuleByKey(key);
  if (!rule) return;
  const siteRoot = deriveSiteRoot();
  const domain = rule.domains[0] || '';
  const derived = deriveEsaTarget(domain, siteRoot);
  const accelDomain = derived.eligible ? derived.accelDomain : '';
  const manual = !derived.eligible;
  const enabled =
    (!!accelDomain && new Set(esaDomains.map((d) => d.name)).has(accelDomain)) ||
    (!!domain && new Set(esaDomains.map((d) => d.value)).has(domain));
  const target = (rule.locations[0] || '').replace(/^https?:\/\//, '');
  el('drawer-title-text').textContent = rule.name || domain || 'Lucky 子规则详情';
  const titleIcon = document.querySelector('#drawer-title svg');
  if (titleIcon) titleIcon.setAttribute('data-lucide', 'database');
  el('drawer-body').innerHTML = `
    <dl class="kv">
      <dt>状态</dt><dd><span class="pill ${rule.enabled ? 'on' : 'off'}">${rule.enabled ? '启用' : '停用'}</span></dd>
      <dt>域名</dt><dd class="mono">${escapeHtml(domain || '—')}</dd>
      <dt>回源目标</dt><dd class="mono">${escapeHtml(target || '—')}</dd>
      <dt>备注</dt><dd>${escapeHtml(rule.name || '—')}</dd>
      <dt>端口</dt><dd class="mono">${escapeHtml(rule.listenPort || '—')}</dd>
      <dt>加速域名</dt><dd class="mono">${escapeHtml(accelDomain || '—')}${enabled ? ' <span class="pill on">已开通</span>' : manual ? ' <span class="pill off">手写规则</span>' : ''}</dd>
      <dt>面板管理</dt><dd>${rule.managed ? '<span class="pill on">是</span>' : '<span class="pill off">否（手动）</span>'}</dd>
    </dl>
  `;
  el('drawer-foot').innerHTML = `
    <button type="button" class="btn" data-existing-detail-action="copy" data-domain="${escapeHtml(enabled ? accelDomain : domain)}" ${enabled ? '' : `data-port="${escapeHtml(rule.listenPort || '')}"`} title="复制域名">
      <i data-lucide="copy"></i><span>复制域名</span>
    </button>
    <button type="button" class="btn" data-existing-detail-action="open" data-domain="${escapeHtml(enabled ? accelDomain : domain)}" data-port="${enabled ? '' : escapeHtml(rule.listenPort || '')}" title="打开域名">
      <i data-lucide="external-link"></i><span>打开</span>
    </button>
    <button type="button" class="btn" data-existing-detail-action="import" data-key="${escapeHtml(rule.key)}" ${rule.managed ? 'disabled' : ''} title="${rule.managed ? '已由面板管理，无需导入' : '导入为面板应用'}">
      <i data-lucide="${rule.managed ? 'check' : 'download'}"></i><span>${rule.managed ? '已由面板管理' : '导入为面板应用'}</span>
    </button>
    <button type="button" class="btn ${enabled ? 'btn-done' : 'btn-secondary'}" data-existing-detail-action="enable-esa" data-key="${escapeHtml(rule.key)}" data-domain="${escapeHtml(domain)}" data-target="${escapeHtml(domain)}" data-accel="${escapeHtml(accelDomain)}" data-manual="${manual ? '1' : '0'}" ${enabled ? 'disabled' : ''} title="${enabled ? `已开通 ${escapeHtml(accelDomain || domain)}` : manual ? '手写规则：需手动填写加速域名与回源目标' : `开通 ESA：${escapeHtml(accelDomain)} -> ${escapeHtml(domain)}`}">
      <i data-lucide="${enabled ? 'check-circle' : 'globe'}"></i><span>${enabled ? '已开通 ESA' : manual ? '手动开通 ESA' : '开通 ESA'}</span>
    </button>
  `;
  openDrawer();
  refreshIcons();
}

export function closeExistingLuckyModal() {
  closeDrawer();
}

export function openExistingEsaModal(recordId) {
  const domain = findEsaDomainById(recordId);
  if (!domain) return;
  el('drawer-title-text').textContent = domain.name || 'ESA 加速域名详情';
  const titleIcon = document.querySelector('#drawer-title svg');
  if (titleIcon) titleIcon.setAttribute('data-lucide', 'globe');
  el('drawer-body').innerHTML = `
    <dl class="kv">
      <dt>域名</dt><dd class="mono">${escapeHtml(domain.name || '—')}</dd>
      <dt>类型</dt><dd class="mono">${escapeHtml(domain.type || '—')}</dd>
      <dt>记录值</dt><dd class="mono">${escapeHtml(domain.value || domain.recordCname || '—')}</dd>
      <dt>记录 CNAME</dt><dd class="mono">${escapeHtml(domain.recordCname || '—')}</dd>
      <dt>加速状态</dt><dd><span class="pill on">已启用</span>（CNAME 接入不允许关闭）</dd>
      <dt>recordId</dt><dd class="mono">${escapeHtml(String(domain.id || '—'))}</dd>
    </dl>
  `;
  el('drawer-foot').innerHTML = `
    <button type="button" class="btn" data-existing-esa-detail-action="edit" data-record-id="${escapeHtml(String(domain.id || ''))}" data-domain="${escapeHtml(domain.name)}" title="编辑 ESA 记录">
      <i data-lucide="edit-3"></i><span>编辑</span>
    </button>
    <button type="button" class="btn btn-danger" data-existing-esa-detail-action="delete" data-record-id="${escapeHtml(String(domain.id || ''))}" data-domain="${escapeHtml(domain.name)}" title="删除 ESA 记录（可连带删 DDNS CNAME）">
      <i data-lucide="trash-2"></i><span>删除</span>
    </button>
    <button type="button" class="btn" data-existing-esa-detail-action="copy" data-domain="${escapeHtml(domain.name)}" title="复制域名">
      <i data-lucide="copy"></i><span>复制域名</span>
    </button>
    <button type="button" class="btn" data-existing-esa-detail-action="open" data-domain="${escapeHtml(domain.name)}" title="打开域名">
      <i data-lucide="external-link"></i><span>打开</span>
    </button>
  `;
  openDrawer();
  refreshIcons();
}

export function closeExistingEsaModal() {
  closeDrawer();
}
