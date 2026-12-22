// 证书到期监控：ESA / Lucky 证书匹配、剩余天数计算、采集缓存与统一告警评估。
// 依赖：./esa（getEsaClient/esaListCertificates）、./lucky（luckyLogin/luckyRequest）、
//       ./ddns（parseSyncRecord）、./alerts（syncAlert）、./notify、./logs。
// 模块级缓存：getCachedCertStatus 的结果按 { esaSiteId, rootDomain, luckyBaseUrl } 缓存 60s。
const { getEsaClient, esaListCertificates } = require('./esa');
const { luckyLogin, luckyRequest } = require('./lucky');
const { parseSyncRecord } = require('./ddns');
const { syncAlert, readAlerts } = require('./alerts');
const { pushServerLog } = require('./logs');
const {
  normalizeDomain,
  certificateCoversDomain,
  frontHostsOf,
  nasDomainOf,
} = require('./normalize');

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

// ESA 证书是否覆盖目标主机：SAN/commonName 按 certificateCoversDomain 判定（精确或单级通配）
function esaCertCovers(cert, target) {
  if (!cert || typeof cert !== 'object') return false;
  const wanted = normalizeDomain(target);
  if (!wanted) return false;
  const sans = toDomainList(cert.sans);
  if (sans.some((san) => certificateCoversDomain(san, wanted))) return true;
  return !!cert.commonName && certificateCoversDomain(cert.commonName, wanted);
}

function findCoveringEsaCerts(certsList, target) {
  const wanted = normalizeDomain(target);
  if (!wanted || !Array.isArray(certsList)) return [];
  return certsList.filter((cert) => esaCertCovers(cert, wanted));
}

// 部署前 ESA 证书覆盖/过期预检（POST /api/deploy、PATCH、batch-patch、模板导入与 planDeploy 共用）。
// 返回阻断信息列表：已过期在前、未覆盖在后；无 siteId / 无 ESA 应用时返回空数组。
// 云端查询失败由调用方决定处理方式（HTTP 路由按预检失败处理，planDeploy 记入 blockingErrors）。
async function precheckEsaCertsForApps(config, apps, { now = Date.now() } = {}) {
  const cfg = config || {};
  const siteId = Number(cfg.esa?.siteId);
  if (!siteId) return [];
  const targets = (Array.isArray(apps) ? apps : []).filter(
    (app) => app && app.esaEnabled !== false,
  );
  if (targets.length === 0) return [];
  const rootDomain = normalizeDomain(cfg.esa?.rootDomain || '');
  const client = getEsaClient(cfg.esa);
  const certs = await esaListCertificates(client, siteId, '');
  const nowMs = typeof now === 'number' ? now : Date.now();
  const missing = [];
  const missingSeen = new Set();
  const expired = [];
  const expiredSeen = new Set();
  for (const app of targets) {
    const frontHosts = frontHostsOf(app, cfg);
    const cdnList =
      frontHosts.length > 0
        ? frontHosts
        : app.prefix && rootDomain
          ? [`${app.prefix}.cdn.${rootDomain}`.toLowerCase()]
          : [];
    for (const cdn of cdnList) {
      const covering = findCoveringEsaCerts(certs, cdn);
      if (covering.length === 0) {
        if (!missingSeen.has(cdn)) {
          missingSeen.add(cdn);
          missing.push(cdn);
        }
        continue;
      }
      // 过期判定：仅当覆盖证书的 notAfter 均可解析且全部早于当前时间才阻断；
      // notAfter 缺失/不可解析的旧数据不阻断部署。
      let hasUnparseable = false;
      let latestMs = null;
      let latestNotAfter = null;
      for (const cert of covering) {
        const ms = notAfterToMs(cert.notAfter);
        if (ms == null) {
          hasUnparseable = true;
          continue;
        }
        if (latestMs == null || ms > latestMs) {
          latestMs = ms;
          latestNotAfter = cert.notAfter;
        }
      }
      if (!hasUnparseable && latestMs != null && latestMs < nowMs && !expiredSeen.has(cdn)) {
        expiredSeen.add(cdn);
        expired.push({ cdn, notAfter: latestNotAfter });
      }
    }
  }
  const errors = [];
  if (expired.length > 0) {
    errors.push(
      `ESA 证书已过期：${expired
        .map((item) => `${item.cdn}（notAfter ${item.notAfter}）`)
        .join('、')}。请到 ESA 控制台续期或上传覆盖 *.cdn.${rootDomain} 的新证书后再部署`,
    );
  }
  if (missing.length > 0) {
    errors.push(
      `ESA 证书未覆盖：${missing.join('、')}。请到 ESA 控制台申请覆盖 *.cdn.${rootDomain} 的证书（含 SAN *.cdn.${rootDomain} 或精确域名）后再部署`,
    );
  }
  return errors;
}

// 证书监控目标：按 frontHostsOf 汇总每应用真实前端主机（customDomain / 精确 / 通配），
// 按 nasDomainOf 汇总具体 {prefix}.nas.{root} 回源主机；无任何主机时保留旧 *.cdn / *.nas 汇总 target，
// 兼容概览指标与历史 cert_expiry 告警 target。
function collectCertTargets(config) {
  const cfg = config || {};
  const root = normalizeDomain(cfg.esa?.rootDomain || '');
  const esa = [];
  const lucky = [];
  const pushUnique = (list, value) => {
    const domain = normalizeDomain(value);
    if (domain && !list.includes(domain)) list.push(domain);
  };
  for (const app of Array.isArray(cfg.apps) ? cfg.apps : []) {
    if (!app || typeof app !== 'object') continue;
    if (app.esaEnabled !== false) {
      for (const host of frontHostsOf(app, cfg)) pushUnique(esa, host);
    }
    if (app.luckyEnabled !== false) {
      pushUnique(lucky, nasDomainOf(app, cfg));
    }
  }
  if (esa.length === 0) esa.push(root ? `*.cdn.${root}` : '');
  if (lucky.length === 0) lucky.push(root ? `*.nas.${root}` : '');
  return { esa, lucky };
}

function matchEsaCert(certsList, target, now = Date.now()) {
  const wanted = normalizeTarget(target);
  if (!wanted || !Array.isArray(certsList)) {
    return { matched: false, notAfter: null, daysLeft: null };
  }
  const matched = [];
  for (const cert of certsList) {
    if (esaCertCovers(cert, wanted)) matched.push(cert);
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

// Lucky 证书是否覆盖目标主机：SAN 与 Remark 均按 certificateCoversDomain 判定
// （*.nas.root 仍覆盖单级 {prefix}.nas.root；精确主机证书亦可匹配具体 nas 主机）
function luckyCertCovers(cert, target) {
  if (!cert || typeof cert !== 'object') return false;
  const wanted = normalizeDomain(target);
  if (!wanted) return false;
  if (luckySansOf(cert).some((san) => certificateCoversDomain(san, wanted))) return true;
  return !!cert.Remark && certificateCoversDomain(cert.Remark, wanted);
}

function findCoveringLuckyCerts(list, target) {
  const wanted = normalizeDomain(target);
  if (!wanted || !Array.isArray(list)) return [];
  return list.filter((cert) => luckyCertCovers(cert, wanted));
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
    if (!luckyCertCovers(cert, wanted)) continue;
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

// 对多个目标主机汇总剩余天数：每个主机由 matchXxx 取最晚覆盖证书，再取全局最差（最小）
function worstDaysLeftForTargets(certsList, targets, matcher, now) {
  let worst = null;
  for (const target of targets) {
    const match = matcher(certsList, target, now);
    if (match.daysLeft == null) continue;
    if (worst == null || match.daysLeft < worst) worst = match.daysLeft;
  }
  return worst;
}

function computeSummaryFromLists(esaCerts, luckyList, config, now = Date.now()) {
  const targets = collectCertTargets(config || {});
  const esaDaysLeft =
    esaCerts == null ? null : worstDaysLeftForTargets(esaCerts, targets.esa, matchEsaCert, now);
  const luckyDaysLeft =
    luckyList == null ? null : worstDaysLeftForTargets(luckyList, targets.lucky, matchLuckyCert, now);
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
  const targets = collectCertTargets(cfg);
  const esaEntries = targets.esa.map((domain) => makeEntry('esa-cdn', domain));
  const luckyEntries = targets.lucky.map((domain) => makeEntry('lucky-nas', domain));

  const esaConfig = cfg.esa || {};
  const esaConfigured =
    !!esaConfig.siteId &&
    !!String(esaConfig.accessKeyId || '').trim() &&
    !!String(esaConfig.accessKeySecret || '').trim();
  for (const entry of esaEntries) entry.configured = esaConfigured;
  if (esaConfigured) {
    try {
      const client = getEsaClient(esaConfig);
      const certsList = await esaListCertificates(client, esaConfig.siteId, '');
      for (const entry of esaEntries) {
        const match = matchEsaCert(certsList, entry.domain, now);
        entry.matched = match.matched;
        entry.notAfter = match.notAfter;
        entry.daysLeft = match.daysLeft;
        entry.error = '';
        entry.ok = true;
      }
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      for (const entry of esaEntries) {
        entry.matched = false;
        entry.notAfter = null;
        entry.daysLeft = null;
        entry.error = message;
        entry.ok = false;
      }
    }
  }

  const luckyConfig = cfg.lucky || {};
  const luckyConfigured =
    !!String(luckyConfig.baseUrl || '').trim() &&
    (!!String(luckyConfig.openToken || '').trim() ||
      (!!String(luckyConfig.account || '').trim() && !!String(luckyConfig.password || '').trim()));
  for (const entry of luckyEntries) entry.configured = luckyConfigured;
  if (luckyConfigured) {
    try {
      const { baseUrl, token } = await luckyLogin(cfg);
      const data = await luckyRequest(baseUrl, token, 'GET', '/api/ssl');
      const list = Array.isArray(data?.list) ? data.list : [];
      for (const entry of luckyEntries) {
        const match = matchLuckyCert(list, entry.domain, now);
        entry.matched = match.matched;
        entry.notAfter = match.notAfter;
        entry.daysLeft = match.daysLeft;
        entry.error = '';
        entry.ok = true;
      }
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      for (const entry of luckyEntries) {
        entry.matched = false;
        entry.notAfter = null;
        entry.daysLeft = null;
        entry.error = message;
        entry.ok = false;
      }
    }
  }

  return { checkedAt: toIso(now), certs: [...esaEntries, ...luckyEntries] };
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

async function getCachedCertStatus(config, { maxAgeMs = 60000, refresh = false, cacheOnly = false } = {}) {
  const key = certCacheKey(config);
  const nowMs = Date.now();
  // 只读缓存模式（供指标采集）：绝不触发外部证书接口网络请求；命中同配置缓存直接返回（可复用较旧结果）
  if (cacheOnly) {
    if (certCache && certCache.key === key) return certCache.status;
    return null;
  }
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

  const worstDaysLeftOfKind = (kind) => {
    let worst = null;
    for (const entry of status.certs) {
      if (!entry || entry.kind !== kind || entry.daysLeft == null) continue;
      if (worst == null || entry.daysLeft < worst) worst = entry.daysLeft;
    }
    return worst;
  };
  const summary = buildSummary(
    worstDaysLeftOfKind('esa-cdn'),
    worstDaysLeftOfKind('lucky-nas'),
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
  collectCertTargets,
  findCoveringEsaCerts,
  findCoveringLuckyCerts,
  precheckEsaCertsForApps,
  computeSummaryFromLists,
  collectCertStatus,
  getCachedCertStatus,
  runCertCheck,
  reconcileStaleCertAlerts,
  _resetCertsCache,
};
