// 运行指标采集、缓存与 Prometheus 文本渲染。
// 依赖：node:fs、node:path、node:crypto、./config、./health、./certs、./oplog。
// 设计：
// - 缓存文件位于 CONFIG_PATH 同目录 metrics-cache.json，TTL 60s，临时文件 + rename 原子写（0600 best effort）；
// - 并发 scrape 通过模块级 inFlight Promise 单飞，共享同一次采集；
// - 采集失败保留旧缓存照常输出；无旧缓存输出空指标集，不向 HTTP 层抛错；
// - 调度器联动通过 refreshMetricsCache 暴露；本模块不 require scheduler，避免循环依赖。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const configMod = require('./config');
const healthApi = require('./health');
const certsApi = require('./certs');
const oplog = require('./oplog');

const { CONFIG_PATH } = configMod;
const METRICS_CACHE_FILE = path.join(path.dirname(CONFIG_PATH), 'metrics-cache.json');
const METRICS_CACHE_TTL_MS = 60000;
const CACHE_VERSION = 1;

// 模块级单飞：并发 scrape 共享同一个采集 Promise
let inFlight = null;

function chmodBestEffort(target, mode) {
  try {
    fs.chmodSync(target, mode);
  } catch {
    // 忽略：Windows 等平台不支持 POSIX mode 位，不得阻断指标读写
  }
}

function toFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toLabel(value) {
  return value == null ? '' : String(value);
}

function toUnixSeconds(ms) {
  return Math.floor(ms / 1000);
}

function parseTimeMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const text = value.trim();
    const numeric = Number(text);
    if (Number.isFinite(numeric) && /^-?\d+(\.\d+)?$/.test(text)) return numeric;
    const ms = Date.parse(text);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function emptyMetrics() {
  return {
    appUp: [],
    probeLatencyMs: [],
    certDaysLeft: [],
    auditIssues: [],
    lastDeploySuccessTimestamp: null,
    healthLastCheckTimestamp: null,
  };
}

// 白名单化缓存内容：只保留已知指标字段，防止手工/旧缓存把凭据或 URL 带入输出
function normalizeMetrics(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = emptyMetrics();

  if (Array.isArray(src.appUp)) {
    for (const item of src.appUp) {
      if (!item || typeof item !== 'object') continue;
      const value = toFiniteNumber(item.value);
      if (value == null) continue;
      out.appUp.push({ app: toLabel(item.app), prefix: toLabel(item.prefix), value });
    }
  }
  if (Array.isArray(src.probeLatencyMs)) {
    for (const item of src.probeLatencyMs) {
      if (!item || typeof item !== 'object') continue;
      const value = toFiniteNumber(item.value);
      if (value == null) continue;
      out.probeLatencyMs.push({ app: toLabel(item.app), value });
    }
  }
  if (Array.isArray(src.certDaysLeft)) {
    for (const item of src.certDaysLeft) {
      if (!item || typeof item !== 'object') continue;
      const value = toFiniteNumber(item.value);
      if (value == null) continue;
      out.certDaysLeft.push({
        kind: toLabel(item.kind),
        domain: toLabel(item.domain),
        value,
      });
    }
  }
  if (Array.isArray(src.auditIssues)) {
    for (const item of src.auditIssues) {
      if (!item || typeof item !== 'object') continue;
      const value = toFiniteNumber(item.value);
      if (value == null) continue;
      out.auditIssues.push({ level: toLabel(item.level), value });
    }
  }
  const deployTs = toFiniteNumber(src.lastDeploySuccessTimestamp);
  out.lastDeploySuccessTimestamp = deployTs == null ? null : deployTs;
  const healthTs = toFiniteNumber(src.healthLastCheckTimestamp);
  out.healthLastCheckTimestamp = healthTs == null ? null : healthTs;
  return out;
}

// 读取缓存文件（不判断是否过期）；文件缺失/损坏/结构不合法一律返回 null
function readCacheEntry() {
  let raw;
  let stat;
  try {
    raw = fs.readFileSync(METRICS_CACHE_FILE, 'utf8');
    stat = fs.statSync(METRICS_CACHE_FILE);
  } catch {
    return null;
  }
  try {
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (!parsed.metrics || typeof parsed.metrics !== 'object' || Array.isArray(parsed.metrics)) {
      return null;
    }
    let collectedAt = toFiniteNumber(parsed.collectedAt);
    if (collectedAt == null) {
      const parsedGenerated = parseTimeMs(parsed.generatedAt);
      collectedAt = parsedGenerated == null ? stat.mtimeMs : parsedGenerated;
    }
    const generatedAt =
      typeof parsed.generatedAt === 'string' && parsed.generatedAt.trim()
        ? parsed.generatedAt
        : new Date(stat.mtimeMs).toISOString();
    return {
      generatedAt,
      collectedAt,
      mtimeMs: stat.mtimeMs,
      metrics: normalizeMetrics(parsed.metrics),
    };
  } catch {
    return null;
  }
}

// 同时参考写入时间、generatedAt 与文件 mtime：任一超过 60s 即视为过期（便于测试回拨时间戳/文件时间）
function isCacheFresh(entry, nowMs = Date.now()) {
  if (!entry) return false;
  const collectedAge = nowMs - entry.collectedAt;
  const mtimeAge = nowMs - entry.mtimeMs;
  const generatedMs = parseTimeMs(entry.generatedAt);
  const generatedAge = generatedMs == null ? Infinity : nowMs - generatedMs;
  return (
    collectedAge < METRICS_CACHE_TTL_MS &&
    mtimeAge < METRICS_CACHE_TTL_MS &&
    generatedAge < METRICS_CACHE_TTL_MS
  );
}

// 原子写缓存：同目录临时文件 → rename；权限收紧 best-effort
function writeCacheAtomic(snapshot) {
  const dir = path.dirname(METRICS_CACHE_FILE);
  const tmp = `${METRICS_CACHE_FILE}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodBestEffort(dir, 0o700);
    fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, METRICS_CACHE_FILE);
    chmodBestEffort(METRICS_CACHE_FILE, 0o600);
    return true;
  } catch (error) {
    console.warn(`metrics-cache 写入失败: ${(error && error.message) || String(error)}`);
    try {
      fs.unlinkSync(tmp);
    } catch {
      // 临时文件可能未创建，忽略清理失败
    }
    return false;
  }
}

// 直接读 scheduler-state.json（不 require scheduler，避免循环依赖）
function readSchedulerState() {
  const file = path.join(path.dirname(CONFIG_PATH), 'scheduler-state.json');
  try {
    let raw = fs.readFileSync(file, 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function getTaskState(state, name) {
  if (!state || typeof state !== 'object') return null;
  if (state.tasks && state.tasks[name] && typeof state.tasks[name] === 'object') {
    return state.tasks[name];
  }
  if (state[name] && typeof state[name] === 'object') return state[name];
  return null;
}

const NON_LEVEL_KEYS = new Set(['total', 'count', 'issues', 'checkedAt', 'healed', 'errors']);

// 把 {error:2,warn:1} 或 issue[] 规整为 [{level, value}]；无有效计数返回 []
function normalizeLevelCounts(raw) {
  const counts = new Map();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const level = item.level == null ? 'error' : String(item.level).trim();
      if (!level) continue;
      counts.set(level, (counts.get(level) || 0) + 1);
    }
  } else if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      const level = String(key).trim();
      if (!level || NON_LEVEL_KEYS.has(level)) continue;
      const num = toFiniteNumber(value);
      if (num == null || num < 0) continue;
      counts.set(level, num);
    }
  }
  return [...counts.entries()].map(([level, value]) => ({ level, value }));
}

// 从 scheduler-state.json 读取最近一次 audit 的按 level 计数（兼容若干字段名）
function extractAuditLevels(state) {
  if (!state || typeof state !== 'object') return null;
  const candidates = [];
  const auditTask = getTaskState(state, 'audit');
  if (auditTask) {
    candidates.push(
      auditTask.issuesByLevel,
      auditTask.lastIssuesByLevel,
      auditTask.issueCounts,
      auditTask.lastIssueCounts,
      auditTask.levels,
      auditTask.issues,
      auditTask.details,
      auditTask.lastIssues,
      auditTask.lastDetails,
      auditTask.lastAudit && auditTask.lastAudit.issuesByLevel,
      auditTask.lastAudit && auditTask.lastAudit.issues,
    );
  }
  candidates.push(
    state.auditIssuesByLevel,
    state.issuesByLevel,
    state.lastAudit && state.lastAudit.issuesByLevel,
    state.lastAudit && state.lastAudit.levels,
    state.lastAudit && state.lastAudit.issues,
    state.lastAudit && state.lastAudit.details,
    state.audit && typeof state.audit === 'object' && state.audit !== auditTask
      ? state.audit.issuesByLevel
      : null,
  );
  for (const candidate of candidates) {
    if (candidate == null) continue;
    const counts = normalizeLevelCounts(candidate);
    if (counts.length > 0) return counts;
  }
  return null;
}

function resolveSampleOk(sample) {
  if (!sample || typeof sample !== 'object') return null;
  if (typeof sample.ok === 'boolean') return sample.ok;
  if (sample.ok === 1 || sample.ok === 0) return sample.ok === 1;
  const status = toFiniteNumber(sample.status);
  if (status != null && status > 0) return status < 500;
  return null;
}

function resolveSampleLatency(sample) {
  if (!sample || typeof sample !== 'object') return null;
  const value = toFiniteNumber(sample.latency);
  if (value == null || value < 0) return null;
  return value;
}

// 健康指标：health-history 最新样本优先，调度器刚跑完的 results 可覆盖最新值
function collectHealthMetrics(cfg, options, schedulerState) {
  const latestById = new Map();
  let historyLatestMs = null;

  let history = healthApi.readHealthHistory();
  const series =
    history && history.series && typeof history.series === 'object' ? history.series : {};
  for (const [key, samples] of Object.entries(series)) {
    if (!Array.isArray(samples)) continue;
    const sep = key.lastIndexOf(':');
    const appId = sep > 0 ? key.slice(0, sep) : key;
    for (const sample of samples) {
      if (!sample || typeof sample !== 'object') continue;
      const t = parseTimeMs(sample.t);
      if (t == null) continue;
      if (historyLatestMs == null || t > historyLatestMs) historyLatestMs = t;
      if (!appId) continue;
      const prev = latestById.get(appId);
      if (!prev || t >= prev.t) latestById.set(appId, { t, sample });
    }
  }

  const healthResults = Array.isArray(options.healthResults) ? options.healthResults : null;
  let resultsStampMs = null;
  if (healthResults) {
    resultsStampMs = parseTimeMs(options.healthCheckedAt);
    if (resultsStampMs == null) resultsStampMs = Date.now();
    for (const result of healthResults) {
      if (!result || result.id == null) continue;
      const checks = Array.isArray(result.checks) ? result.checks : [];
      const check = checks.find((item) => item && item.label === 'cdn') || checks[0];
      if (!check) continue;
      const hasOk =
        typeof check.ok === 'boolean' ||
        (toFiniteNumber(check.status) != null && toFiniteNumber(check.status) > 0);
      if (!hasOk) continue;
      latestById.set(String(result.id), {
        t: resultsStampMs,
        sample: check,
        prefix: result.prefix == null ? undefined : String(result.prefix),
      });
    }
  }

  const healthTask = getTaskState(schedulerState, 'health');
  const schedulerLastMs = healthTask ? parseTimeMs(healthTask.lastRunAt) : null;
  let healthLastMs = null;
  for (const candidate of [
    historyLatestMs,
    schedulerLastMs,
    resultsStampMs,
    parseTimeMs(options.healthCheckedAt),
  ]) {
    if (candidate != null && (healthLastMs == null || candidate > healthLastMs)) {
      healthLastMs = candidate;
    }
  }

  const apps = Array.isArray(cfg.apps) ? cfg.apps : [];
  const appPrefix = new Map();
  const orderedIds = [];
  for (const app of apps) {
    if (!app || app.id == null) continue;
    const id = String(app.id);
    if (!appPrefix.has(id)) orderedIds.push(id);
    appPrefix.set(id, app.prefix == null ? '' : String(app.prefix));
  }
  for (const id of latestById.keys()) {
    if (!appPrefix.has(id)) orderedIds.push(id);
  }

  const appUp = [];
  const probeLatencyMs = [];
  for (const id of orderedIds) {
    const item = latestById.get(id);
    if (!item) continue; // 无探测样本：省略整行，不输出 0
    const ok = resolveSampleOk(item.sample);
    if (ok == null) continue;
    const prefix =
      item.prefix !== undefined ? item.prefix : appPrefix.has(id) ? appPrefix.get(id) : '';
    appUp.push({ app: id, prefix, value: ok ? 1 : 0 });
    const latency = resolveSampleLatency(item.sample);
    if (latency != null) probeLatencyMs.push({ app: id, value: latency });
  }

  return {
    appUp,
    probeLatencyMs,
    healthLastCheckTimestamp: healthLastMs == null ? null : toUnixSeconds(healthLastMs),
  };
}

function certMetricsFromStatus(status) {
  const list = Array.isArray(status)
    ? status
    : status && Array.isArray(status.certs)
      ? status.certs
      : [];
  const out = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const value = toFiniteNumber(entry.daysLeft);
    if (value == null) continue; // null/未知/非数值一律省略
    out.push({
      kind: toLabel(entry.kind),
      domain: toLabel(entry.domain),
      value,
    });
  }
  return out;
}

async function collectCertMetrics(cfg, options = {}) {
  if (options.certStatus !== undefined && options.certStatus !== null) {
    return certMetricsFromStatus(options.certStatus);
  }
  if (!certsApi || typeof certsApi.getCachedCertStatus !== 'function') return [];
  // 使用模块对象动态调用，测试可替换 getCachedCertStatus 模拟采集失败/慢采集
  const status = await certsApi.getCachedCertStatus(cfg);
  return certMetricsFromStatus(status);
}

function collectLastDeploySuccessTimestamp() {
  // oplog.readOperations 内部已兜底读取错误；若调用方/测试替换为抛错实现则让异常冒泡为采集失败
  const records = oplog.readOperations({ action: 'deploy', status: 'ok', limit: 100 });
  for (const record of records) {
    if (!record || record.action !== 'deploy' || record.status !== 'ok') continue;
    const ms = parseTimeMs(record.time);
    if (ms != null) return toUnixSeconds(ms);
  }
  return null;
}

function maxTimestamp(...values) {
  let max = null;
  for (const value of values) {
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    if (max == null || value > max) max = value;
  }
  return max;
}

// 仅本地数据源采集（health-history / scheduler-state / oplog），不访问证书外部接口
function collectLocalMetrics(cfg, options = {}) {
  const schedulerState = options.schedulerState || readSchedulerState();
  const health = collectHealthMetrics(cfg, options, schedulerState);
  let auditIssues;
  if (options.auditIssuesByLevel !== undefined && options.auditIssuesByLevel !== null) {
    auditIssues = normalizeLevelCounts(options.auditIssuesByLevel);
  } else {
    auditIssues = extractAuditLevels(schedulerState) || [];
  }
  return {
    appUp: health.appUp,
    probeLatencyMs: health.probeLatencyMs,
    certDaysLeft: [],
    auditIssues,
    lastDeploySuccessTimestamp: collectLastDeploySuccessTimestamp(),
    healthLastCheckTimestamp: health.healthLastCheckTimestamp,
  };
}

// 全量采集：本地数据源 + 证书（getCachedCertStatus 默认缓存 60s）
async function collectMetrics(config, options = {}) {
  const cfg = config || configMod.readConfig();
  const local = collectLocalMetrics(cfg, options);
  const certDaysLeft = await collectCertMetrics(cfg, options);
  return { ...local, certDaysLeft };
}

async function collectAndCache(cfg) {
  // 通过模块导出调用，便于测试注入采集实现/失败场景
  const metrics = await module.exports.collectMetrics(cfg);
  const nowMs = Date.now();
  const snapshot = {
    version: CACHE_VERSION,
    generatedAt: new Date(nowMs).toISOString(),
    collectedAt: nowMs,
    metrics,
  };
  writeCacheAtomic(snapshot);
  return { generatedAt: snapshot.generatedAt, metrics };
}

// 获取指标快照：命中新鲜缓存直接返回；否则单飞采集；失败回退旧缓存/空指标集
async function getMetricsSnapshot(config) {
  const cfg = config || configMod.readConfig();
  const cached = readCacheEntry();
  if (cached && isCacheFresh(cached)) {
    return { generatedAt: cached.generatedAt, metrics: cached.metrics };
  }
  if (!inFlight) {
    inFlight = (async () => {
      try {
        return await collectAndCache(cfg);
      } catch (error) {
        console.warn(`metrics 采集失败: ${(error && error.message) || String(error)}`);
        const stale = readCacheEntry();
        if (stale) {
          // 保留旧缓存并照常输出（不 500）
          return { generatedAt: stale.generatedAt, metrics: stale.metrics };
        }
        return { generatedAt: new Date().toISOString(), metrics: emptyMetrics() };
      } finally {
        inFlight = null;
      }
    })();
  }
  return await inFlight;
}

function inferRefreshKind(results, options = {}) {
  if (options.kind) return options.kind;
  if (options.certStatus !== undefined && options.certStatus !== null) return 'cert';
  if (options.auditIssuesByLevel !== undefined && options.auditIssuesByLevel !== null) return 'audit';
  if (Array.isArray(options.healthResults)) return 'health';
  if (Array.isArray(results)) {
    // 兼容直接传入证书条目数组：{kind, domain, daysLeft}
    if (
      results.length > 0 &&
      results.every(
        (item) =>
          item &&
          typeof item === 'object' &&
          !Array.isArray(item) &&
          !('checks' in item) &&
          ('daysLeft' in item || 'kind' in item),
      )
    ) {
      return 'cert';
    }
    return 'health';
  }
  if (results && typeof results === 'object') {
    if (Array.isArray(results.certs)) return 'cert';
    if (results.issuesByLevel && typeof results.issuesByLevel === 'object') return 'audit';
  }
  return 'full';
}

// 调度器任务成功后刷新指标缓存：
// - health：传入健康任务 results（数组）刷新应用 up/延迟；
// - cert：传入 runCertCheck 结果（含 certs）刷新证书剩余天数；
// - audit：传入含 issuesByLevel 的结果刷新巡检计数；
// 其它指标保留既有缓存（无缓存时从本地文件补全），绝不影响调度任务本身。
async function refreshMetricsCache(config, results, options = {}) {
  const cfg = config || configMod.readConfig();
  if (cfg && cfg.metrics && cfg.metrics.enabled === false) return null;
  const kind = inferRefreshKind(results, options);
  try {
    const previous = readCacheEntry();
    const prevMetrics = previous ? previous.metrics : null;
    let metrics;

    if (kind === 'cert') {
      const certSource = results !== undefined && results !== null ? results : options.certStatus;
      const certDaysLeft = certMetricsFromStatus(certSource);
      const base = prevMetrics || collectLocalMetrics(cfg, options);
      metrics = { ...base, certDaysLeft };
    } else if (kind === 'audit') {
      const rawCounts =
        options.auditIssuesByLevel !== undefined && options.auditIssuesByLevel !== null
          ? options.auditIssuesByLevel
          : results && results.issuesByLevel;
      const auditIssues = normalizeLevelCounts(rawCounts);
      const base = prevMetrics || collectLocalMetrics(cfg, options);
      metrics = { ...base, auditIssues };
    } else if (kind === 'health') {
      const healthResults = Array.isArray(results) ? results : options.healthResults;
      const healthOptions = { ...options, healthResults };
      if (prevMetrics) {
        const local = collectLocalMetrics(cfg, healthOptions);
        metrics = {
          ...prevMetrics,
          appUp: local.appUp,
          probeLatencyMs: local.probeLatencyMs,
          healthLastCheckTimestamp: maxTimestamp(
            prevMetrics.healthLastCheckTimestamp,
            local.healthLastCheckTimestamp,
          ),
        };
      } else {
        metrics = await module.exports.collectMetrics(cfg, healthOptions);
      }
    } else {
      metrics = await module.exports.collectMetrics(cfg, options);
    }

    const nowMs = Date.now();
    const snapshot = {
      version: CACHE_VERSION,
      generatedAt: new Date(nowMs).toISOString(),
      collectedAt: nowMs,
      metrics,
    };
    writeCacheAtomic(snapshot);
    return { generatedAt: snapshot.generatedAt, metrics };
  } catch (error) {
    console.warn(`metrics 缓存刷新失败: ${(error && error.message) || String(error)}`);
    return null;
  }
}

// Prometheus 标签值转义：反斜杠、双引号、换行（含 CRLF/CR 统一按换行处理，防注入新行）
function escapeLabelValue(value) {
  return toLabel(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n/g, '\\n');
}

function formatSampleValue(value) {
  return Object.is(value, -0) ? '0' : String(value);
}

function renderPrometheus(metrics) {
  const src = normalizeMetrics(metrics);
  const lines = [];
  const addFamily = (name, help, entries, buildLine) => {
    if (!entries || entries.length === 0) return;
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} gauge`);
    for (const entry of entries) lines.push(buildLine(entry));
  };

  addFamily(
    'edgelink_app_up',
    '应用最近一次健康探测是否正常（1=正常，0=异常）',
    src.appUp,
    (item) =>
      `edgelink_app_up{app="${escapeLabelValue(item.app)}",prefix="${escapeLabelValue(item.prefix)}"} ${formatSampleValue(item.value)}`,
  );
  addFamily(
    'edgelink_probe_latency_ms',
    '应用最近一次健康探测延迟（毫秒）',
    src.probeLatencyMs,
    (item) =>
      `edgelink_probe_latency_ms{app="${escapeLabelValue(item.app)}"} ${formatSampleValue(item.value)}`,
  );
  addFamily(
    'edgelink_cert_days_left',
    '证书距离到期剩余天数',
    src.certDaysLeft,
    (item) =>
      `edgelink_cert_days_left{kind="${escapeLabelValue(item.kind)}",domain="${escapeLabelValue(item.domain)}"} ${formatSampleValue(item.value)}`,
  );
  addFamily(
    'edgelink_audit_issues',
    '最近一次一致性巡检按级别统计的问题数',
    src.auditIssues,
    (item) =>
      `edgelink_audit_issues{level="${escapeLabelValue(item.level)}"} ${formatSampleValue(item.value)}`,
  );

  if (src.lastDeploySuccessTimestamp != null) {
    lines.push('# HELP edgelink_last_deploy_success_timestamp 最近一次成功部署的 Unix 时间戳（秒）');
    lines.push('# TYPE edgelink_last_deploy_success_timestamp gauge');
    lines.push(
      `edgelink_last_deploy_success_timestamp ${formatSampleValue(src.lastDeploySuccessTimestamp)}`,
    );
  }
  if (src.healthLastCheckTimestamp != null) {
    lines.push('# HELP edgelink_health_last_check_timestamp 最近一次健康检查的 Unix 时间戳（秒）');
    lines.push('# TYPE edgelink_health_last_check_timestamp gauge');
    lines.push(
      `edgelink_health_last_check_timestamp ${formatSampleValue(src.healthLastCheckTimestamp)}`,
    );
  }

  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

// 仅供测试：清空模块级单飞 Promise（不影响缓存文件）
function _resetMetricsInFlightForTests() {
  inFlight = null;
}

module.exports = {
  METRICS_CACHE_FILE,
  METRICS_CACHE_TTL_MS,
  emptyMetrics,
  normalizeMetrics,
  collectMetrics,
  getMetricsSnapshot,
  refreshMetricsCache,
  renderPrometheus,
  escapeLabelValue,
  _resetMetricsInFlightForTests,
};
