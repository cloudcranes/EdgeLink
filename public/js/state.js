import { api } from './api.js';
import { escapeHtml, setSaveState } from './ui.js';
import {
  gatherDeployConfig,
  renderAlertSettings,
  renderAuditSettings,
  renderBasicAuth,
  renderDeploySettings,
} from './settings.js';
import { gatherBackupConfig, renderBackupSettings } from './backup-ui.js';
import { gatherNotifications, renderNotifications } from './notify-ui.js';
import { gatherScheduler, renderScheduler } from './scheduler-ui.js';

// 审计外送 sink 的凭据字段名（与后端 config.audit.sink 约定一致，沿用 MASK 掩码约定）
const AUDIT_SECRET_FIELD = 'hmacSecret';

let configLoaded = false;
let currentConfig = null;

export const state = {
  get config() {
    return currentConfig;
  },
  set config(value) {
    currentConfig = value;
    configLoaded = !!value && typeof value === 'object';
  },
  // 配置是否成功从服务端加载；首次加载失败时阻止保存/部署等入口提交空配置覆盖磁盘
  get configLoaded() {
    return configLoaded;
  },
  set configLoaded(value) {
    configLoaded = value === true;
  },
  sites: [],
  editingId: null,
  // 应用模板/预设缓存：{ builtin: [], custom: [] }（由 apps.js loadPresets 填充）
  presets: { builtin: [], custom: [] },
};

// 域名前缀模型派生：{prefix}.nas.{root} / {prefix}.cdn.{root} / {prefix}.{root}
// 兼容旧字段：若 app 有 externalDomain（旧），优先用旧字段
export function nasDomainFor(app, rootDomain) {
  if (!app) return '';
  if (app.originDomain) return app.originDomain;
  if (!app.prefix || !rootDomain) return '';
  return `${app.prefix}.nas.${rootDomain}`;
}

export function cdnDomainFor(app, rootDomain) {
  if (!app) return '';
  // 自定义域名优先于 legacy 外网域名与默认 {prefix}.cdn.{root}
  if (app.customDomain) return app.customDomain;
  if (app.externalDomain) return app.externalDomain;
  if (!app.prefix || !rootDomain) return '';
  return `${app.prefix}.cdn.${rootDomain}`;
}

export function originHostFor(app, rootDomain) {
  if (!app) return '';
  if (app.originHostHeader) return app.originHostHeader;
  return nasDomainFor(app, rootDomain);
}

export function getRootDomain(config) {
  return config?.esa?.rootDomain || '';
}

// 对外暴露的加速域名清单，与后端 lib/normalize.js frontHostsOf 同口径：
// customDomain 优先（cdnDomainFor 已优先 customDomain），规范化小写去重。
export function frontHostsFor(app, rootOrConfig) {
  if (!app) return [];
  const root = typeof rootOrConfig === 'string' ? rootOrConfig : getRootDomain(rootOrConfig);
  const hosts = [];
  const push = (value) => {
    const d = String(value || '')
      .trim()
      .replace(/^\.+/, '')
      .replace(/\.+$/, '')
      .toLowerCase();
    if (d && !hosts.includes(d)) hosts.push(d);
  };
  if (app.customDomain) push(app.customDomain);
  push(cdnDomainFor(app, root));
  return hosts;
}

function readDdnsTaskKey(role) {
  const el = document.getElementById(`lucky-ddns-task-${role}`);
  if (el && typeof el.value === 'string') {
    return el.value.trim();
  }
  return String(state.config?.lucky?.ddnsTasks?.[role] || '').trim();
}

export function gatherConfig() {
  if (
    !state.config ||
    typeof state.config !== 'object' ||
    !state.configLoaded ||
    Object.keys(state.config).length === 0
  ) {
    throw new Error('配置尚未加载，请先重试加载配置');
  }
  return {
    lucky: {
      baseUrl: document.getElementById('lucky-base-url').value.trim(),
      pathPrefix: document.getElementById('lucky-path-prefix').value.trim(),
      openToken: document.getElementById('lucky-open-token').value,
      account: document.getElementById('lucky-account').value.trim(),
      password: document.getElementById('lucky-password').value,
      basicAuth: readBasicAuthFromForm(),
      ddnsTasks: {
        ipv6: readDdnsTaskKey('ipv6'),
        esa: readDdnsTaskKey('esa'),
        other: readDdnsTaskKey('other'),
      },
    },
    esa: {
      accessKeyId: document.getElementById('esa-access-key-id').value.trim(),
      accessKeySecret: document.getElementById('esa-access-key-secret').value,
      siteId:
        document.getElementById('esa-site-select').value ||
        document.getElementById('esa-site-id').value.trim(),
      siteName: (() => {
        const selectedId =
          document.getElementById('esa-site-select').value ||
          document.getElementById('esa-site-id').value.trim();
        if (selectedId) {
          const found = state.sites.find((site) => String(site.siteId) === String(selectedId));
          if (found?.siteName) {
            return found.siteName;
          }
        }
        // sites 未加载或未匹配：保留已保存的站点名，绝不取占位符
        return state.config.esa?.siteName || '';
      })(),
      rootDomain: document.getElementById('esa-root-domain')?.value.trim() || state.config.esa?.rootDomain || 'alanmaster.top',
    },
    gateway: {
      listenIp: document.getElementById('gateway-listen-ip').value.trim() || '::',
      listenPort: Number(document.getElementById('gateway-listen-port').value) || 8443,
      originScheme: document.getElementById('gateway-origin-scheme').value,
      originHttpPort: Number(document.getElementById('gateway-origin-http-port').value) || 8000,
      enableTls: document.getElementById('gateway-enable-tls').checked,
      originVerify: document.getElementById('gateway-origin-verify').checked,
      originReadTimeout: Number(document.getElementById('gateway-read-timeout').value) || 30,
    },
    apps: Array.isArray(state.config.apps) ? state.config.apps : [],
    notifications: gatherNotifications(),
    certs: {
      warnDays: readNumberFromForm('certs-warn-days', 30),
      criticalDays: readNumberFromForm('certs-critical-days', 7),
    },
    alerts: {
      enabled: readCheckboxFromForm('alerts-enabled', true),
      failThreshold: readNumberFromForm('alerts-fail-threshold', 2),
    },
    // 审计外送：随主配置保存；密钥沿用 MASK 回传/回填约定
    audit: gatherAuditConfig(state.config.audit),
    // 自动备份与远端目标（凭据沿用 MASK 回传/回填约定）
    backup: gatherBackupConfig(state.config.backup),
    // 部署后自动回滚设置
    deploy: gatherDeployConfig(state.config.deploy),
    // 后台巡检设置随主保存一并持久化，避免设置页修改被静默丢弃
    scheduler: gatherScheduler(state.config.scheduler),
  };
}

function gatherAuditConfig(existingAudit) {
  const existing =
    existingAudit && typeof existingAudit === 'object' && !Array.isArray(existingAudit)
      ? existingAudit
      : {};
  const existingSink =
    existing.sink && typeof existing.sink === 'object' && !Array.isArray(existing.sink)
      ? existing.sink
      : {};
  const typeEl = document.getElementById('audit-sink-type');
  const rawType = typeEl && typeof typeEl.value === 'string' ? typeEl.value.trim().toLowerCase() : '';
  const type =
    rawType === 'syslog' || rawType === 'webhook'
      ? rawType
      : existingSink.type === 'syslog'
        ? 'syslog'
        : 'webhook';
  const urlEl = document.getElementById('audit-sink-url');
  const hostEl = document.getElementById('audit-sink-host');
  const portEl = document.getElementById('audit-sink-port');
  const protocolEl = document.getElementById('audit-sink-protocol');
  const secretEl = document.getElementById('audit-sink-secret');
  let port =
    existingSink.port !== undefined && existingSink.port !== null && existingSink.port !== ''
      ? Number(existingSink.port)
      : 514;
  if (!Number.isFinite(port) || port <= 0) port = 514;
  if (portEl) {
    const rawPort = String(portEl.value ?? '').trim();
    if (rawPort !== '') {
      const parsed = Number(rawPort);
      if (Number.isFinite(parsed) && parsed > 0) port = parsed;
    }
  }
  const rawProtocol =
    protocolEl && typeof protocolEl.value === 'string' ? protocolEl.value.trim().toLowerCase() : '';
  const protocol =
    rawProtocol === 'tcp' || rawProtocol === 'udp'
      ? rawProtocol
      : existingSink.protocol === 'tcp'
        ? 'tcp'
        : 'udp';
  const existingSecret = existingSink[AUDIT_SECRET_FIELD];
  return {
    enabled: readCheckboxFromForm('audit-enabled', existing.enabled === true),
    allowPrivateTargets: readCheckboxFromForm(
      'audit-allow-private',
      existing.allowPrivateTargets === true,
    ),
    sink: {
      type,
      url: urlEl
        ? String(urlEl.value || '').trim()
        : typeof existingSink.url === 'string'
          ? existingSink.url
          : '',
      [AUDIT_SECRET_FIELD]: secretEl
        ? String(secretEl.value || '')
        : typeof existingSecret === 'string'
          ? existingSecret
          : '',
      host: hostEl
        ? String(hostEl.value || '').trim()
        : typeof existingSink.host === 'string'
          ? existingSink.host
          : '',
      port,
      protocol,
    },
  };
}

function readNumberFromForm(id, fallback) {
  const el = document.getElementById(id);
  if (!el) return fallback;
  const raw = el.value;
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function readCheckboxFromForm(id, fallback) {
  const el = document.getElementById(id);
  if (!el) return fallback;
  return el.checked === true;
}

function readBasicAuthFromForm() {
  return {
    enabled: document.getElementById('basic-auth-enabled')?.checked === true,
    users: Array.from(document.querySelectorAll('.basic-auth-user')).map((row) => ({
      username: row.querySelector('.basic-auth-user-name')?.value.trim() || '',
      password: row.querySelector('.basic-auth-user-pass')?.value || '',
    })).filter((u) => u.username),
  };
}

// 比较当前表单收集值与已加载配置（仅比较配置中存在的字段），用于巡检单独保存后判断其它字段是否仍脏
export function formMatchesConfig() {
  if (!state.config || typeof state.config !== 'object' || !state.configLoaded) return false;
  let gathered;
  try {
    gathered = gatherConfig();
  } catch {
    return false;
  }
  const compare = (saved, actual) => {
    if (actual === null || actual === undefined) {
      if (saved === null || saved === undefined) return true;
      return String(saved ?? '') === '';
    }
    if (typeof actual !== 'object') {
      if (saved !== null && typeof saved === 'object') return false;
      if (typeof saved === 'number') return Number(actual) === saved;
      if (typeof saved === 'boolean') return actual === saved;
      return String(actual) === String(saved ?? '');
    }
    if (Array.isArray(actual)) {
      if (!Array.isArray(saved) || saved.length !== actual.length) return false;
      return actual.every((item, index) => compare(saved[index], item));
    }
    if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) return false;
    return Object.keys(actual).every((key) => {
      if (!(key in saved) || saved[key] === undefined) return true;
      return compare(saved[key], actual[key]);
    });
  };
  return compare(state.config, gathered);
}

export function fillFormFromConfig(config) {
  document.getElementById('lucky-base-url').value = config.lucky.baseUrl || '';
  document.getElementById('lucky-path-prefix').value = config.lucky.pathPrefix || '';
  document.getElementById('lucky-open-token').value = config.lucky.openToken || '';
  document.getElementById('lucky-account').value = config.lucky.account || '';
  document.getElementById('lucky-password').value = config.lucky.password || '';
  const ddnsTasks = config.lucky?.ddnsTasks || {};
  for (const role of ['ipv6', 'esa', 'other']) {
    const input = document.getElementById(`lucky-ddns-task-${role}`);
    if (input) input.value = ddnsTasks[role] || '';
  }
  document.getElementById('esa-access-key-id').value = config.esa.accessKeyId || '';
  document.getElementById('esa-access-key-secret').value = config.esa.accessKeySecret || '';
  document.getElementById('esa-site-id').value = config.esa.siteId || '';
  document.getElementById('esa-root-domain').value = config.esa.rootDomain || 'alanmaster.top';
  document.getElementById('gateway-listen-ip').value = config.gateway.listenIp || '::';
  document.getElementById('gateway-listen-port').value = config.gateway.listenPort || 8443;
  document.getElementById('gateway-origin-scheme').value = config.gateway.originScheme || 'http';
  document.getElementById('gateway-origin-http-port').value = config.gateway.originHttpPort || 8000;
  document.getElementById('gateway-enable-tls').checked = !!config.gateway.enableTls;
  document.getElementById('gateway-origin-verify').checked = !!config.gateway.originVerify;
  document.getElementById('gateway-read-timeout').value = config.gateway.originReadTimeout ?? '';
  const certsCfg = config.certs || {};
  const certWarnEl = document.getElementById('certs-warn-days');
  if (certWarnEl) certWarnEl.value = certsCfg.warnDays ?? 30;
  const certCriticalEl = document.getElementById('certs-critical-days');
  if (certCriticalEl) certCriticalEl.value = certsCfg.criticalDays ?? 7;
  const alertsCfg = config.alerts || {};
  const alertsEnabledEl = document.getElementById('alerts-enabled');
  if (alertsEnabledEl) alertsEnabledEl.checked = alertsCfg.enabled !== false;
  const alertsThresholdEl = document.getElementById('alerts-fail-threshold');
  if (alertsThresholdEl) alertsThresholdEl.value = alertsCfg.failThreshold ?? 2;
  renderBasicAuth(config);
  renderNotifications(config);
  renderAlertSettings(config.alerts && typeof config.alerts === 'object' ? config.alerts : {});
  renderScheduler(config);
  renderAuditSettings(config);
  renderBackupSettings(config);
  renderDeploySettings(config);
}

export function renderSiteSelect() {
  const select = document.getElementById('esa-site-select');
  const previous = select.value || state.config?.esa?.siteId;
  select.innerHTML =
    '<option value="">选择站点</option>' +
    state.sites
      .map(
        (site) =>
          `<option value="${escapeHtml(site.siteId)}">${escapeHtml(site.siteName)} · ${escapeHtml(site.accessType)} · ${escapeHtml(site.status)}</option>`,
      )
      .join('');
  if (previous && state.sites.some((site) => String(site.siteId) === String(previous))) {
    select.value = String(previous);
    document.getElementById('esa-site-id').value = String(previous);
  }
}

export function setConfig(config) {
  state.config = config;
  state.configLoaded = !!config && typeof config === 'object';
  document.dispatchEvent(new CustomEvent('config-changed', { detail: { config } }));
}

// 用服务端连通自检返回的权威状态回写内存应用列表（不触发 config-changed，避免清脏标记）。
// 返回是否有变化，供调用方决定是否重渲染应用卡与概览异常条。
export function applyAppStatuses(statuses) {
  if (!Array.isArray(statuses)) return false;
  const apps = state.config?.apps || [];
  let changed = false;
  for (const s of statuses) {
    const app = apps.find((a) => String(a.id) === String(s.id));
    if (!app) continue;
    if (app.status !== s.status || (app.lastError || '') !== (s.lastError || '')) {
      app.status = s.status;
      app.lastError = s.lastError || '';
      app.lastCheckedAt = s.lastCheckedAt || app.lastCheckedAt || '';
      changed = true;
    }
  }
  return changed;
}

export async function loadConfig() {
  try {
    const data = await api.loadConfig();
    setConfig(data.config);
    state.configLoaded = !!data.config && typeof data.config === 'object';
    fillFormFromConfig(data.config);
    setSaveState(data.config.esa?.siteId ? '已保存' : '未保存', !!data.config.esa?.siteId);
  } catch (error) {
    state.configLoaded = false;
    throw error;
  }
}

export async function saveConfig(showSaved = true) {
  const data = await api.saveConfig(gatherConfig());
  setConfig(data.config);
  // 服务端返回掩码（如 audit 外送密钥 / 备份远端凭据）时回填表单，避免再次保存把明文/旧值回传
  renderAuditSettings(data.config);
  renderBackupSettings(data.config);
  renderDeploySettings(data.config);
  if (showSaved) {
    setSaveState('已保存', true);
  }
  return data.config;
}
