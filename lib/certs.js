// 证书到期监控：ESA / Lucky 证书匹配、剩余天数计算、采集缓存与统一告警评估。
// 依赖：./esa（getEsaClient/esaListCertificates）、./lucky（luckyLogin/luckyRequest）、
//       ./ddns（parseSyncRecord）、./alerts（syncAlert）、./notify、./logs。
// 模块级缓存：getCachedCertStatus 的结果按 { esaSiteId, rootDomain, luckyBaseUrl } 缓存 60s。
const { getEsaClient, esaListCertificates } = require('./esa');
const { luckyLogin, luckyRequest } = require('./lucky');
const { parseSyncRecord } = require('./ddns');
const { syncAlert, readAlerts } = require('./alerts');
const { pushServerLog } = require('./logs');

const DAY_MS = 86400000;

function normalizeNow(now) {
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'string' && now.trim()) {
    const parsed = Date.parse(now.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  const n = Number(now);
  return Number.isFinite(n) ? n : Date.now();
}

function toIso(now) {
  return new Date(normalizeNow(now)).toISOString();
}

// notAfter 可为秒级/毫秒级时间戳或日期字符串；无法解析返回 null
function notAfterToMs(notAfter) {
  if (typeof notAfter === 'number') {
    if (!Number.isFinite(notAfter)) return null;
    return notAfter < 1e12 ? notAfter * 1000 : notAfter;
  }
  if (typeof notAfter === 'string') {
    const trimmed = notAfter.trim();
    if (!trimmed) return null;
    // 纯数字字符串按 Unix 秒/毫秒时间戳解析（Lucky CertsInfo 经 parseSyncRecord 后字段均为字符串）
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num)) return num < 1e12 ? num * 1000 : num;
    }
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  if (notAfter instanceof Date) {
    const ms = notAfter.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function daysLeftOf(notAfter, now = Date.now()) {
  const ms = notAfterToMs(notAfter);
  if (ms == null) return null;
  return Math.ceil((ms - normalizeNow(now)) / DAY_MS);
}

function toDomainList(value) {
  if (Array.isArray(value)) {
    return value
      .flatMap((item) => toDomainList(item))
      .map((item) => String(item).trim())
      .filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(/[,;\s]+/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function normalizeTarget(target) {
  return String(target == null ? '' : target).trim().toLowerCase();
}

function matchEsaCert(certsList, target, now = Date.now()) {
  const wanted = normalizeTarget(target);
  if (!wanted || !Array.isArray(certsList)) {
    return { matched: false, notAfter: null, daysLeft: null };
  }
  const matched = [];
  for (const cert of certsList) {
    if (!cert || typeof cert !== 'object') continue;
    const sans = toDomainList(cert.sans);
    const commonName = cert.commonName ? String(cert.commonName).trim().toLowerCase() : '';
    if (sans.some((s) => s.toLowerCase() === wanted) || commonName === wanted) {
      matched.push(cert);
    }
  }
  if (matched.length === 0) return { matched: false, notAfter: null, daysLeft: null };
  let best = null;
  let bestMs = -Infinity;
  for (const cert of matched) {
    const ms = notAfterToMs(cert.notAfter);
    if (ms == null) continue;
    if (ms > bestMs) {
      bestMs = ms;
      best = cert;
    }
  }
  if (!best) {
    return {
      matched: true,
      notAfter: matched[0].notAfter === undefined ? null : matched[0].notAfter,
      daysLeft: null,
    };
  }
  return { matched: true, notAfter: best.notAfter, daysLeft: daysLeftOf(best.notAfter, now) };
}

// parseSyncRecord 对 PowerShell hashtable 末字段可能残留结尾的 '}'，这里统一清理
function cleanSyncValue(value) {
  if (typeof value !== 'string') return value;
  let text = value.trim();
  while (text.endsWith('}')) text = text.slice(0, -1).trim();
  return text;
}

function luckySansOf(cert) {
  const ext = parseSyncRecord(cert && cert.ExtParams) || {};
  const info = parseSyncRecord(cert && cert.CertsInfo) || {};
  return [
    ...toDomainList(cleanSyncValue(ext.SubDomainList)),
    ...toDomainList(cleanSyncValue(info.SAN)),
    ...toDomainList(cleanSyncValue(ext.acmeDomains)),
  ];
}

function matchLuckyCert(list, target, now = Date.now()) {
  const wanted = normalizeTarget(target);
  if (!wanted || !Array.isArray(list)) {
    return { matched: false, notAfter: null, daysLeft: null };
  }
  let matchedAny = false;
  let firstNotAfter = null;
  let best = null;
  let bestMs = -Infinity;
  for (const cert of list) {
    if (!cert || typeof cert !== 'object') continue;
    const sans = luckySansOf(cert);
    const remark = cert.Remark ? String(cert.Remark).trim().toLowerCase() : '';
    if (!sans.some((s) => s.toLowerCase() === wanted) && remark !== wanted) continue;
    matchedAny = true;
    const info = parseSyncRecord(cert.CertsInfo) || {};
    const notAfter = cleanSyncValue(info.NotAfterTime || cert.NotAfterTime);
    if (firstNotAfter === null && notAfter !== undefined) firstNotAfter = notAfter;
    const ms = notAfterToMs(notAfter);
    if (ms == null) continue; // 无效 notAfter 视为 -Infinity，仍算 matched
    if (ms > bestMs) {
      bestMs = ms;
      best = { notAfter, daysLeft: daysLeftOf(notAfter, now) };
    }
  }
  if (!matchedAny) return { matched: false, notAfter: null, daysLeft: null };
  if (!best) {
    return { matched: true, notAfter: firstNotAfter === undefined ? null : firstNotAfter, daysLeft: null };
  }
  return { matched: true, notAfter: best.notAfter, daysLeft: best.daysLeft };
}

function pickNumber(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim());
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function certThresholds(config) {
  const c = config && config.certs && typeof config.certs === 'object' ? config.certs : {};
  const warnDays = pickNumber(c.warnDays, 30);
  const criticalDays = pickNumber(c.criticalDays, 7);
  return { warnDays, criticalDays };
}

function buildSummary(esaCdnDaysLeft, luckyNasDaysLeft, config) {
  const esa = Number.isFinite(esaCdnDaysLeft) ? esaCdnDaysLeft : null;
  const lucky = Number.isFinite(luckyNasDaysLeft) ? luckyNasDaysLeft : null;
  const values = [esa, lucky].filter((v) => v != null);
  const worstDaysLeft = values.length ? Math.min(...values) : null;
  const { warnDays, criticalDays } = certThresholds(config);
  let level;
  if (worstDaysLeft == null) level = 'unknown';
  else if (worstDaysLeft <= criticalDays) level = 'critical';
  else if (worstDaysLeft <= warnDays) level = 'warn';
  else level = 'ok';
  return { worstDaysLeft, level, esaCdnDaysLeft: esa, luckyNasDaysLeft: lucky };
}

function computeSummaryFromLists(esaCerts, luckyList, config, now = Date.now()) {
  const rootDomain = String(config?.esa?.rootDomain || '').trim().toLowerCase();
  const esaTarget = rootDomain ? `*.cdn.${rootDomain}` : '';
  const luckyTarget = rootDomain ? `*.nas.${rootDomain}` : '';
  const esaDaysLeft =
    esaCerts == null ? null : matchEsaCert(esaCerts, esaTarget, now).daysLeft;
  const luckyDaysLeft =
    luckyList == null ? null : matchLuckyCert(luckyList, luckyTarget, now).daysLeft;
  return buildSummary(esaDaysLeft, luckyDaysLeft, config);
}

function makeEntry(kind, domain) {
  return {
    kind,
    domain: domain || '',
    matched: false,
    notAfter: null,
    daysLeft: null,
    configured: false,
    error: '',
    ok: true,
  };
}

async function collectCertStatus(config, options = {}) {
  const now =
    typeof options === 'number' || typeof options === 'string' || options instanceof Date
      ? options
      : options && options.now != null
        ? options.now
        : Date.now();
  const cfg = config || {};
  const rootDomain = String(cfg.esa?.rootDomain || '').trim().toLowerCase();
  const esaTarget = rootDomain ? `*.cdn.${rootDomain}` : '';
  const luckyTarget = rootDomain ? `*.nas.${rootDomain}` : '';
  const esa = makeEntry('esa-cdn', esaTarget);
  const lucky = makeEntry('lucky-nas', luckyTarget);

  const esaConfig = cfg.esa || {};
  const esaConfigured =
    !!esaConfig.siteId &&
    !!String(esaConfig.accessKeyId || '').trim() &&
    !!String(esaConfig.accessKeySecret || '').trim();
  esa.configured = esaConfigured;
  if (esaConfigured) {
    try {
      const client = getEsaClient(esaConfig);
      const certsList = await esaListCertificates(client, esaConfig.siteId, '');
      const match = rootDomain ? matchEsaCert(certsList, esaTarget, now) : { matched: false, notAfter: null, daysLeft: null };
      esa.matched = match.matched;
      esa.notAfter = match.notAfter;
      esa.daysLeft = match.daysLeft;
      esa.error = '';
      esa.ok = true;
    } catch (error) {
      esa.matched = false;
      esa.notAfter = null;
      esa.daysLeft = null;
      esa.error = error && error.message ? error.message : String(error);
      esa.ok = false;
    }
  }

  const luckyConfig = cfg.lucky || {};
  const luckyConfigured =
    !!String(luckyConfig.baseUrl || '').trim() &&
    (!!String(luckyConfig.openToken || '').trim() ||
      (!!String(luckyConfig.account || '').trim() && !!String(luckyConfig.password || '').trim()));
  lucky.configured = luckyConfigured;
  if (luckyConfigured) {
    try {
      const { baseUrl, token } = await luckyLogin(cfg);
      const data = await luckyRequest(baseUrl, token, 'GET', '/api/ssl');
      const list = Array.isArray(data?.list) ? data.list : [];
      const match = rootDomain ? matchLuckyCert(list, luckyTarget, now) : { matched: false, notAfter: null, daysLeft: null };
      lucky.matched = match.matched;
      lucky.notAfter = match.notAfter;
      lucky.daysLeft = match.daysLeft;
      lucky.error = '';
      lucky.ok = true;
    } catch (error) {
      lucky.matched = false;
      lucky.notAfter = null;
      lucky.daysLeft = null;
      lucky.error = error && error.message ? error.message : String(error);
      lucky.ok = false;
    }
  }

  return { checkedAt: toIso(now), certs: [esa, lucky] };
}

// 缓存键只包含影响采集来源的三项，配置切换时自动失效
function certCacheKey(config) {
  return JSON.stringify({
    esaSiteId: config?.esa?.siteId ?? '',
    rootDomain: config?.esa?.rootDomain ?? '',
    luckyBaseUrl: config?.lucky?.baseUrl ?? '',
  });
}

let certCache = null;

async function getCachedCertStatus(config, { maxAgeMs = 60000, refresh = false } = {}) {
  const key = certCacheKey(config);
  const nowMs = Date.now();
  if (
    !refresh &&
    certCache &&
    certCache.key === key &&
    nowMs - certCache.at < maxAgeMs
  ) {
    return certCache.status;
  }
  const status = await collectCertStatus(config);
  certCache = { key, at: Date.now(), status };
  return status;
}

function _resetCertsCache() {
  certCache = null;
}

// 对账已有 active 的 cert_expiry 告警：本轮采集成功（ok=true）但已不在当前有效匹配 target 集合
// （未匹配、被移除、根域变更或未配置）中的旧 target 以 level:null 恢复；
// 采集失败（ok=false，如网络错误）的 kind 保留告警不恢复，避免误报恢复。
function reconcileStaleCertAlerts(status, { now = Date.now() } = {}) {
  const entries = Array.isArray(status && status.certs) ? status.certs : [];
  const handledTargets = new Set();
  const failedKinds = new Set();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const kind = String(entry.kind == null ? '' : entry.kind);
    if (entry.ok === false) {
      failedKinds.add(kind);
      continue;
    }
    if (entry.configured && entry.matched) {
      const domain = String(entry.domain == null ? '' : entry.domain);
      handledTargets.add(`${kind}:${domain}`);
    }
  }
  const actions = [];
  const activeAlerts = readAlerts().filter(
    (item) => item && item.kind === 'cert_expiry' && item.status === 'active',
  );
  for (const alert of activeAlerts) {
    const target = String(alert.target == null ? '' : alert.target);
    if (handledTargets.has(target)) continue;
    const colon = target.indexOf(':');
    const alertKind = colon > 0 ? target.slice(0, colon) : '';
    if (failedKinds.has(alertKind)) continue;
    const result = syncAlert(
      { kind: 'cert_expiry', target, level: null, message: '', title: '' },
      { now },
    );
    actions.push({
      kind: 'cert_expiry',
      target,
      action: result ? result.action : 'none',
      alert: result ? result.alert : null,
    });
  }
  return actions;
}

async function runCertCheck(config, { now = Date.now() } = {}) {
  const cfg = config || {};
  const status = await collectCertStatus(cfg, { now });
  certCache = { key: certCacheKey(cfg), at: Date.now(), status };
  const { warnDays, criticalDays } = certThresholds(cfg);
  const actions = [];
  const pending = [];

  for (const entry of status.certs) {
    if (!entry || !entry.configured || !entry.matched || entry.daysLeft == null) continue;
    const domain = entry.domain;
    const alertTarget = `${entry.kind}:${domain}`;
    const daysLeft = entry.daysLeft;
    const level = daysLeft <= criticalDays ? 'critical' : daysLeft <= warnDays ? 'warn' : null;
    const message = `${domain} 证书剩余 ${daysLeft} 天`;
    const title =
      (level === 'critical' ? '证书即将过期：' : '证书临期：') + domain;
    const result = syncAlert(
      { kind: 'cert_expiry', target: alertTarget, level, message, title },
      { now, notifyEvent: 'cert_expiring' },
    );
    if (result && result.__notifyPromise) pending.push(result.__notifyPromise);
    actions.push({
      kind: 'cert_expiry',
      target: alertTarget,
      action: result ? result.action : 'none',
      alert: result ? result.alert : null,
    });
  }
  // 收敛已消失/未匹配的旧告警（采集失败的 kind 不参与，避免误恢复）
  actions.push(...reconcileStaleCertAlerts(status, { now }));
  if (pending.length > 0) await Promise.allSettled(pending);

  const esaEntry = status.certs.find((c) => c && c.kind === 'esa-cdn');
  const luckyEntry = status.certs.find((c) => c && c.kind === 'lucky-nas');
  const summary = buildSummary(
    esaEntry && esaEntry.daysLeft != null ? esaEntry.daysLeft : null,
    luckyEntry && luckyEntry.daysLeft != null ? luckyEntry.daysLeft : null,
    cfg,
  );

  try {
    pushServerLog(
      '证书巡检',
      summary.level === 'critical' ? 'error' : summary.level === 'warn' ? 'warn' : 'ok',
      summary.worstDaysLeft == null
        ? '证书状态未知（未配置或未匹配）'
        : `证书最近到期剩余 ${summary.worstDaysLeft} 天（${summary.level}）`,
    );
  } catch {
    // 日志失败不影响巡检结果
  }

  return { checkedAt: status.checkedAt, certs: status.certs, alerts: actions, summary };
}

module.exports = {
  daysLeftOf,
  matchEsaCert,
  matchLuckyCert,
  computeSummaryFromLists,
  collectCertStatus,
  getCachedCertStatus,
  runCertCheck,
  reconcileStaleCertAlerts,
  _resetCertsCache,
};
