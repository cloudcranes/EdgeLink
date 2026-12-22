import { promptDialog } from './ui.js';

const TOKEN_KEY = 'lucky-esa-panel-token';

function getToken() {
  return sessionStorage.getItem(TOKEN_KEY) || '';
}

export { getToken };

export function setToken(token) {
  if (token) {
    sessionStorage.setItem(TOKEN_KEY, token);
  } else {
    sessionStorage.removeItem(TOKEN_KEY);
  }
}

// 并发 401 单飞：同一时刻只弹一个口令框，多个失败请求复用同一个未决 Promise
let authPrompt = null;

function promptForTokenOnce() {
  if (!authPrompt) {
    authPrompt = promptDialog({
      title: '需要访问口令',
      message: '面板访问口令缺失或已失效，请输入访问口令（取消则跳过本次请求）。',
      placeholder: '访问口令',
      inputType: 'password',
      okLabel: '确认',
    }).finally(() => {
      authPrompt = null;
    });
  }
  return authPrompt;
}

// 长耗时操作（部署 / 备份导入 / 快照恢复重新同步）超时：服务端同步执行远端操作后才返回
const LONG_OPERATION_TIMEOUT_MS = 300000;

async function request(path, options = {}, timeoutMs = 60000) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  const token = getToken();
  if (token) {
    headers['X-Panel-Token'] = token;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(path, {
      ...options,
      headers,
      signal: controller.signal,
    });
  } catch (error) {
    if (error.name === 'AbortError') {
      const timeoutError = new Error(
        timeoutMs > 60000
          ? '请求超时，操作可能仍在服务端进行，请稍后刷新确认'
          : '请求超时，请重试',
      );
      timeoutError.code = 'TIMEOUT';
      throw timeoutError;
    }
    throw new Error(`网络错误: ${error.message}`);
  } finally {
    clearTimeout(timer);
  }
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) {
    const usedToken = token;
    const current = getToken();
    // 并发期间已有新口令写入：直接用它重试，不清空、不重复弹窗
    if (current && current !== usedToken) {
      return request(path, options, timeoutMs);
    }
    if (current === usedToken) {
      setToken('');
    }
    const input = await promptForTokenOnce();
    if (input) {
      setToken(input);
      return request(path, options, timeoutMs);
    }
    const authError = new Error(data.error || '需要访问口令');
    authError.status = 401;
    authError.data = data;
    throw authError;
  }
  if (!response.ok || data.ok === false) {
    // 保留 HTTP 状态码与完整响应体（如 500 时的 restored/config/backup/logs），供调用方区分“本地已恢复但重新同步失败”
    const requestError = new Error(data.error || data.msg || `请求失败 (${response.status})`);
    requestError.status = response.status;
    requestError.data = data;
    throw requestError;
  }
  return data;
}

export function fetchHistory(params = {}) {
  const qs = new URLSearchParams();
  for (const key of ['limit', 'action', 'appId', 'status', 'offset', 'since', 'until']) {
    const value = params[key];
    if (value !== undefined && value !== null && value !== '') {
      qs.set(key, String(value));
    }
  }
  const query = qs.toString();
  return request(`/api/history${query ? '?' + query : ''}`);
}

// 操作历史导出：NDJSON 文本，沿用当前筛选参数（action/appId/status/since/until）
export async function exportHistory(params = {}) {
  const qs = new URLSearchParams();
  for (const key of ['action', 'appId', 'status', 'since', 'until']) {
    const value = params[key];
    if (value !== undefined && value !== null && value !== '') {
      qs.set(key, String(value));
    }
  }
  const query = qs.toString();
  const headers = {};
  const token = getToken();
  if (token) {
    headers['X-Panel-Token'] = token;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  let response;
  try {
    response = await fetch(`/api/history/export${query ? '?' + query : ''}`, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
  } catch (error) {
    if (error.name === 'AbortError') {
      const timeoutError = new Error('请求超时，请重试');
      timeoutError.code = 'TIMEOUT';
      throw timeoutError;
    }
    throw new Error(`网络错误: ${error.message}`);
  } finally {
    clearTimeout(timer);
  }
  if (response.ok === false || (typeof response.status === 'number' && response.status >= 400)) {
    const data = await response.json().catch(() => ({}));
    const requestError = new Error(data.error || data.msg || `请求失败 (${response.status})`);
    requestError.status = response.status;
    requestError.data = data;
    throw requestError;
  }
  return typeof response.text === 'function' ? response.text() : '';
}

export function snapshotDiff(file) {
  return request(`/api/snapshots/${encodeURIComponent(file)}/diff`);
}

export function fetchSchedulerState() {
  return request('/api/scheduler/state');
}

// 数据卷整体备份导出：encrypt=true 时必须提供口令（通过 X-Backup-Passphrase 请求头发送，不进 URL）
export function exportBackup(encrypt = false, passphrase = '') {
  const headers = {};
  if (encrypt) headers['X-Backup-Passphrase'] = passphrase || '';
  return request(encrypt ? '/api/backup/export?encrypt=1' : '/api/backup/export', { headers });
}

// 数据卷整体备份导入：dryRun 预演 / confirm 确认落盘 / redeploy 可选重新同步到 Lucky/ESA
export function importBackup(bundle, opts = {}) {
  const payload = { bundle };
  if (typeof opts.passphrase === 'string' && opts.passphrase !== '') payload.passphrase = opts.passphrase;
  if (opts.dryRun === true) payload.dryRun = true;
  if (opts.confirm === true) payload.confirm = true;
  if (opts.redeploy === true) payload.redeploy = true;
  // 确认导入/重新同步在服务端同步执行远端操作，dryRun 只读预演保持默认 60s
  const timeoutMs =
    opts.dryRun !== true && (opts.confirm === true || opts.redeploy === true)
      ? LONG_OPERATION_TIMEOUT_MS
      : 60000;
  return request('/api/backup/import', { method: 'POST', body: JSON.stringify(payload) }, timeoutMs);
}

export function patchSchedulerConfig(body) {
  return request('/api/scheduler/config', { method: 'PATCH', body: JSON.stringify(body) });
}

// 自动备份（F2）：读取最近自动备份与运行状态 / 立即备份 / 测试远端目标
export function fetchBackupAuto() {
  return request('/api/backup/auto');
}

export function runBackupAuto() {
  return request(
    '/api/backup/auto/run',
    { method: 'POST', body: JSON.stringify({}) },
    LONG_OPERATION_TIMEOUT_MS,
  );
}

export function testBackupRemote() {
  return request(
    '/api/backup/auto/test-remote',
    { method: 'POST', body: JSON.stringify({}) },
    LONG_OPERATION_TIMEOUT_MS,
  );
}

// 部署后回滚（F6）：按部署前快照恢复；不传 snapshotFile 时由服务端使用最近一次部署快照
export function rollbackDeploy(snapshotFile) {
  const payload = {};
  if (snapshotFile !== undefined && snapshotFile !== null && String(snapshotFile) !== '') {
    payload.snapshotFile = String(snapshotFile);
  }
  return request(
    '/api/deploy/rollback',
    { method: 'POST', body: JSON.stringify(payload) },
    LONG_OPERATION_TIMEOUT_MS,
  );
}

// 应用模板 / 预设与单应用导入导出
export function listPresets() {
  return request('/api/apps/presets');
}

export function saveTemplate(tpl) {
  return request('/api/apps/templates', { method: 'POST', body: JSON.stringify(tpl || {}) });
}

export function updateTemplate(id, payload) {
  return request(`/api/apps/templates/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(payload || {}),
  });
}

export function deleteTemplate(id) {
  return request(`/api/apps/templates/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function exportApp(id) {
  return request(`/api/apps/${encodeURIComponent(id)}/export`);
}

export function importApp(app, opts = {}) {
  const payload = { app };
  if (opts.deploy === true) payload.deploy = true;
  return request('/api/apps/import', { method: 'POST', body: JSON.stringify(payload) });
}

export const api = {
  loadConfig: () => request('/api/config'),
  saveConfig: (config) => request('/api/config', { method: 'POST', body: JSON.stringify({ config }) }),
  // 部署预演：纯只读，返回差异清单与 planHash（不落盘、不写 oplog）
  deployPlan: (body = {}) =>
    request('/api/deploy/plan', { method: 'POST', body: JSON.stringify(body) }),
  // 部署执行：兼容旧调用 (config, appId, parts)；批量 appIds 需同时携带 planHash 与 confirm:true
  deploy: (config, appId, parts, opts = {}) => {
    const payload = { config, appId, parts };
    if (opts.appIds !== undefined) payload.appIds = opts.appIds;
    if (opts.planHash) payload.planHash = opts.planHash;
    if (opts.confirm !== undefined) payload.confirm = opts.confirm;
    return request('/api/deploy', { method: 'POST', body: JSON.stringify(payload) }, LONG_OPERATION_TIMEOUT_MS);
  },
  rollbackDeploy,
  loadSites: (config) => request('/api/esa/sites', { method: 'POST', body: JSON.stringify({ config }) }),
  testLucky: (config) => request('/api/lucky/test', { method: 'POST', body: JSON.stringify({ config }) }),
  fetchStatus: () => request('/api/status'),
  fetchLuckyRules: () => request('/api/lucky/rules'),
  fetchLuckyDdns: () => request('/api/lucky/ddns/tasks'),
  recordDeleteDdns: (recordKey, opts = {}) => {
    const qs = opts.dryRun ? '?dryRun=1' : '';
    return request(`/api/lucky/ddns/record-delete${qs}`, {
      method: 'POST',
      body: JSON.stringify({ recordKey, taskKey: opts.taskKey || undefined }),
    });
  },
  fetchEsaCnameDiagnostics: () => request('/api/diagnostics/esa-cname'),
  fixEsaCname: (appId) =>
    request('/api/diagnostics/esa-cname/fix', { method: 'POST', body: JSON.stringify({ appId }) }),
  fetchEsaRules: () => request('/api/esa/rules'),
  enableDomain: (domain, target) =>
    request('/api/esa/enable-domain', { method: 'POST', body: JSON.stringify({ domain, target }) }),
  patchEsaRecord: (recordId, body, opts = {}) => {
    const qs = opts.dryRun ? '?dryRun=1' : '';
    return request(`/api/esa/record/${recordId}${qs}`, { method: 'PATCH', body: JSON.stringify(body) });
  },
  deleteEsaRecord: (recordId, opts = {}) => {
    const params = new URLSearchParams();
    if (opts.dryRun) params.set('dryRun', '1');
    if (opts.purgeDdns) params.set('purgeDdns', '1');
    const qs = params.toString();
    return request(`/api/esa/record/${recordId}${qs ? '?' + qs : ''}`, { method: 'DELETE' });
  },
  regenerateToken: () => request('/api/panel/token', { method: 'POST', body: JSON.stringify({}) }),
  clearToken: () => request('/api/panel/token', { method: 'POST', body: JSON.stringify({ clear: true }) }),
  patchPanelTheme: (theme) =>
    request('/api/panel/theme', { method: 'PATCH', body: JSON.stringify({ theme }) }),
  // 应用部署预检：兼容旧调用 appPrecheck(prefix)；传 appId 时后端按应用真实前端主机集合检查
  appPrecheck: (prefixOrOptions, appId) => {
    let prefix = '';
    let id = '';
    if (prefixOrOptions && typeof prefixOrOptions === 'object') {
      prefix = prefixOrOptions.prefix === undefined || prefixOrOptions.prefix === null ? '' : String(prefixOrOptions.prefix);
      id = prefixOrOptions.appId === undefined || prefixOrOptions.appId === null ? '' : String(prefixOrOptions.appId);
    } else {
      prefix = prefixOrOptions === undefined || prefixOrOptions === null ? '' : String(prefixOrOptions);
      id = appId === undefined || appId === null ? '' : String(appId);
    }
    const params = new URLSearchParams();
    if (id) params.set('appId', id);
    if (prefix) params.set('prefix', prefix);
    const qs = params.toString();
    return request(`/api/app/precheck${qs ? `?${qs}` : ''}`);
  },
  fetchSummary: () => request('/api/summary'),
  fetchHealthHistory: () => request('/api/health/history'),
  fetchAppStatuses: () => request('/api/apps/status'),
  fetchAlerts: (status) => {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    return request(`/api/alerts${qs}`);
  },
  ackAlert: (id) =>
    request(`/api/alerts/${encodeURIComponent(id)}/ack`, { method: 'POST', body: JSON.stringify({}) }),
  // 全部确认活跃告警：返回 { ok, acked }
  ackAllAlerts: () =>
    request('/api/alerts/ack-all', { method: 'POST', body: JSON.stringify({}) }),
  // 告警设置（维护窗口 / 重复提醒 / 升级）：独立于整包配置，GET 读取、PUT 保存
  fetchAlertSettings: () => request('/api/alerts/settings'),
  saveAlertSettings: (settings) =>
    request('/api/alerts/settings', { method: 'PUT', body: JSON.stringify(settings || {}) }),
  fetchCertsStatus: () => request('/api/certs/status'),
  refreshCerts: () => request('/api/certs/refresh', { method: 'POST', body: JSON.stringify({}) }),
  exportConfig: () => request('/api/config/export'),
  importConfig: (config, opts = {}) => {
    const payload = { config };
    if (opts === true || (opts && opts.dryRun === true)) payload.dryRun = true;
    return request('/api/config/import', { method: 'POST', body: JSON.stringify(payload) });
  },
  listSnapshots: () => request('/api/snapshots'),
  snapshotDiff,
  restoreSnapshot: (file, opts = {}) => {
    const payload = { file };
    if (opts && opts.redeploy === true) payload.redeploy = true;
    if (opts && Array.isArray(opts.appIds)) payload.appIds = opts.appIds;
    if (opts && opts.dryRun === true) payload.dryRun = true;
    const longOperation = opts && opts.redeploy === true && opts.dryRun !== true;
    return request(
      '/api/snapshots/restore',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      longOperation ? LONG_OPERATION_TIMEOUT_MS : 60000,
    );
  },
  // 数据卷整体备份 / 恢复（可选口令加密、dryRun 预演、可选恢复后重新同步）
  exportBackup,
  importBackup,
  fetchBackupAuto,
  runBackupAuto,
  testBackupRemote,
  audit: () => request('/api/audit'),
  auditFix: (appId) => request('/api/audit/fix', { method: 'POST', body: JSON.stringify({ appId: appId || null }) }),
  // 审计外送：发送测试（可携带候选配置）与最近外送失败记录
  testAudit: (config) => {
    const payload = {};
    if (config && typeof config === 'object') payload.config = config;
    return request('/api/audit/test', { method: 'POST', body: JSON.stringify(payload) });
  },
  fetchAuditFailures: (limit) => {
    const qs = limit === undefined || limit === null || limit === '' ? '' : `?limit=${encodeURIComponent(limit)}`;
    return request(`/api/audit/failures${qs}`);
  },
  appHealth: () => request('/api/apps/health'),
  appRecheck: (id) => request('/api/apps/status/recheck', { method: 'POST', body: JSON.stringify({ appId: id }) }),
  appRecheckAll: () => request('/api/apps/status/recheck', { method: 'POST', body: JSON.stringify({}) }),
  // 批量重测：后端逐项返回 items（部分失败仍 200）
  appRecheckBatch: (ids) =>
    request('/api/apps/status/recheck', {
      method: 'POST',
      body: JSON.stringify({ appIds: Array.isArray(ids) ? ids : [] }),
    }),
  // 批量修改白名单字段（group / luckyEnabled / esaEnabled / webAuth）
  batchPatch: (appIds, patch) =>
    request('/api/apps/batch-patch', { method: 'POST', body: JSON.stringify({ appIds, patch }) }),
  // 批量删除：先 dryRun 预览拿 confirmToken，再带令牌确认执行
  batchDeleteDryRun: (appIds, opts = {}) =>
    request('/api/apps/batch-delete', {
      method: 'POST',
      body: JSON.stringify({ appIds, purge: opts.purge === true, dryRun: true }),
    }),
  batchDelete: (appIds, opts = {}) =>
    request('/api/apps/batch-delete', {
      method: 'POST',
      body: JSON.stringify({ appIds, purge: opts.purge === true, confirmToken: opts.confirmToken }),
    }),
  // 批量导出：返回 edgelink-apps/v1 包装与白名单应用数组
  exportApps: (appIds) =>
    request('/api/apps/export', { method: 'POST', body: JSON.stringify({ appIds }) }),
  // 引导式单应用故障诊断（只读）：返回步骤清单、状态与修复动作
  diagnoseApp: (id) => request(`/api/apps/${encodeURIComponent(id)}/diagnose`),
  // 应用级可用率 / 历史视图（window=24h|7d）
  appHistory: (id, window = '24h') =>
    request(`/api/apps/${encodeURIComponent(id)}/history?window=${encodeURIComponent(window)}`),
  deleteApp: (id, opts = {}) => {
    const params = new URLSearchParams();
    if (opts.purge) params.set('purge', '1');
    if (opts.dryRun) params.set('dryRun', '1');
    if (opts.confirm) params.set('confirm', String(opts.confirm));
    const qs = params.toString();
    const url = `/api/apps/${encodeURIComponent(id)}${qs ? '?' + qs : ''}`;
    return request(url, { method: 'DELETE', body: qs ? '{}' : undefined });
  },
  patchApp: (id, body, opts = {}) => {
    const params = new URLSearchParams();
    if (opts.preview) params.set('preview', '1');
    const qs = params.toString();
    const url = `/api/apps/${encodeURIComponent(id)}${qs ? '?' + qs : ''}`;
    return request(url, { method: 'PATCH', body: JSON.stringify(body) });
  },
  portPrecheck: () => request('/api/precheck/ports'),
  fetchLogs: () => request('/api/logs'),
  toggleLuckyProxy: (proxyKey, field, value) =>
    request('/api/lucky/proxy/toggle', { method: 'POST', body: JSON.stringify({ proxyKey, field, value }) }),
  toggleEsaDomain: (domain, value) =>
    request('/api/esa/domain/toggle', { method: 'POST', body: JSON.stringify({ domain, value }) }),
  cleanupResidue: (body, opts = {}) => {
    const params = new URLSearchParams();
    if (opts.dryRun) params.set('dryRun', '1');
    if (opts.confirm) params.set('confirm', String(opts.confirm));
    const qs = params.toString();
    return request(`/api/lucky/ddns/cleanup-residue${qs ? '?' + qs : ''}`, { method: 'POST', body: JSON.stringify(body) });
  },
  fetchHistory,
  exportHistory,
  fetchSchedulerState,
  patchSchedulerConfig,
  testNotification: (channelId) =>
    request('/api/notify/test', {
      method: 'POST',
      body: JSON.stringify(channelId ? { channelId } : {}),
    }),
  // 通知投递历史：GET /api/notify/history?limit=
  fetchNotifyHistory: (limit = 20) => {
    const qs = limit === undefined || limit === null || limit === '' ? '' : `?limit=${encodeURIComponent(limit)}`;
    return request(`/api/notify/history${qs}`);
  },
  // 分权 API Token：列表（脱敏）/ 创建（明文仅返回一次）/ 吊销
  listTokens: () => request('/api/panel/tokens'),
  createToken: (body) =>
    request('/api/panel/tokens', { method: 'POST', body: JSON.stringify(body || {}) }),
  deleteToken: (id) =>
    request(`/api/panel/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // 应用模板 / 预设与单应用导入导出
  listPresets,
  saveTemplate,
  updateTemplate,
  deleteTemplate,
  exportApp,
  importApp,
};
