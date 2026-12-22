// 自愈诊断：扫描所有 *.cdn.${root} 应用，检测 ESA 加速域名 vs alidns CNAME 的一致性
// 返回结构供前端"一键修复"按钮使用：
//   - status: 'ok' | 'cname-missing' | 'esa-missing' | 'cname-mismatch'
//   - fixable: true 表示可以调用 /api/esa/enable-domain 自愈
const { readConfig } = require('../lib/config');
const {
  normalizeDomain,
  nasDomainOf,
  cdnDomainOf,
  nativeDomainOf,
  frontHostsOf,
  isCustomDomainManaged,
  certificateCoversDomain,
} = require('../lib/normalize');
const { getEsaClient, esaListDomains, esaListCertificates } = require('../lib/esa');
const { alidnsListRecords } = require('../lib/alidns');
const { getLuckyDdnsTasks, getLuckyDdnsTasksWithSession, hydrateDdnsTasks, readRecordDetail, parseSyncRecord, ddnsRemarkForApp } = require('../lib/ddns');
const { enableEsaDomain, withDeployLock } = require('../lib/deploy');
const { getLuckyRules, findGatewayRule, managedProxyKey, luckyLogin, luckyRequest } = require('../lib/lucky');
const { matchLuckyCert, daysLeftOf } = require('../lib/certs');
const { probeUrl, cdnProbeUrl } = require('../lib/health');
const { pushServerLog } = require('../lib/logs');
const { asyncHandler } = require('../utils/http');
const { assertTokenAppAccess } = require('../middleware/scopes');

const DIAGNOSE_STEP_TIMEOUT_MS = 5000;

// 回源地址打码：仅保留协议、用户名、主机与端口；密码/查询串不进入诊断输出。
function maskTarget(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return '';
  try {
    const url = new URL(text);
    if (!url.username && !url.password) return text;
    return `${url.protocol}//${url.username}:***@${url.host}`;
  } catch {
    return text;
  }
}

// 判断回源地址是否可探测：只允许 http/https；非 URL 或其它协议返回 skipped。
function _classifyTarget(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return { skipped: true, reason: '缺少回源地址' };
  try {
    const url = new URL(text);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { skipped: true, reason: `仅支持 http/https 回源地址（当前 ${url.protocol}）` };
    }
    if (!url.hostname) return { skipped: true, reason: '回源地址格式错误' };
    return { skipped: false, url: url.toString(), target: maskTarget(text) };
  } catch {
    return { skipped: true, reason: '回源地址解析失败' };
  }
}

// 每步独立超时：Promise.race + finally 清理 timer，避免悬挂计时器。
function withTimeout(promise, ms, label) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}超时（>${Math.round(ms / 1000)}s）`)), ms);
  });
  return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function luckyCredsConfigured(config) {
  const lucky = config?.lucky || {};
  return !!(
    String(lucky.baseUrl || '').trim() &&
    (String(lucky.openToken || '').trim() ||
      (String(lucky.account || '').trim() && String(lucky.password || '').trim()))
  );
}

function esaCredsConfigured(config) {
  const esa = config?.esa || {};
  return !!(
    String(esa.accessKeyId || '').trim() &&
    String(esa.accessKeySecret || '').trim() &&
    Number(esa.siteId)
  );
}

// 域外手动域名识别：customDomain 不在根域下，或 legacy externalDomain 不在根域下。
// 这类域名的 CNAME 需用户手动配置，不能按根域内 alidns 记录判定 cname-missing 并自动修复。
function isManualExternalApp(app, config, rootDomain) {
  const root = normalizeDomain(rootDomain);
  const customRaw = String(app?.customDomain || '').trim();
  if (customRaw) return !isCustomDomainManaged(app, config);
  if (app?.externalDomain) {
    const ext = normalizeDomain(app.externalDomain);
    if (!ext) return false;
    if (!root) return true;
    return ext === root || !ext.endsWith(`.${root}`);
  }
  return false;
}

async function runDiagnoseStep(key, label, fn, options = {}) {
  try {
    const result = await withTimeout(Promise.resolve().then(fn), DIAGNOSE_STEP_TIMEOUT_MS, label);
    const status = ['ok', 'fail', 'warn', 'skip'].includes(result?.status) ? result.status : 'fail';
    const fixAction = result?.fixAction || null;
    return {
      key,
      label,
      status,
      detail: String(result?.detail || (status === 'ok' ? '通过' : '未通过')),
      fixable: result?.fixable === true && !!fixAction,
      fixAction: result?.fixable === true && fixAction ? fixAction : null,
    };
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    const status = options.errorStatus || 'fail';
    const fixAction = options.errorFixable === true && options.errorFixAction ? options.errorFixAction : null;
    return {
      key,
      label,
      status,
      detail: `${label}失败：${message}`,
      fixable: !!fixAction,
      fixAction,
    };
  }
}

async function stepCreds(app, config) {
  const luckyOk = luckyCredsConfigured(config);
  const esaOk = esaCredsConfigured(config);
  if (luckyOk && esaOk) {
    return { status: 'ok', detail: 'Lucky 与 ESA 凭据已就绪', fixable: false, fixAction: null };
  }
  if (!luckyOk && !esaOk) {
    return {
      status: 'fail',
      detail: 'Lucky 与 ESA 凭据均未配置，请前往设置填写',
      fixable: true,
      fixAction: 'settings',
    };
  }
  if (!esaOk) {
    return {
      status: 'warn',
      detail: 'Lucky 凭据已就绪，但 ESA AccessKey/站点未配置，请前往设置补齐',
      fixable: true,
      fixAction: 'settings',
    };
  }
  return {
    status: 'warn',
    detail: 'ESA 凭据已就绪，但 Lucky 后台地址/凭据未配置，请前往设置补齐',
    fixable: true,
    fixAction: 'settings',
  };
}

async function stepLucky(app, config) {
  if (app.luckyEnabled === false) {
    return { status: 'skip', detail: '未启用 Lucky 反向代理', fixable: false, fixAction: null };
  }
  if (!luckyCredsConfigured(config)) {
    return { status: 'skip', detail: '未配置 Lucky 凭据，跳过网关检查', fixable: false, fixAction: null };
  }
  let rules;
  try {
    const result = await getLuckyRules(config);
    rules = result.rules;
  } catch (error) {
    return {
      status: 'fail',
      detail: `Lucky 不可达：${error.message}`,
      fixable: true,
      fixAction: 'deploy',
    };
  }
  const gateway = findGatewayRule(rules, config);
  if (!gateway) {
    return {
      status: 'fail',
      detail: '未找到 Lucky 网关规则（请先部署生成网关）',
      fixable: true,
      fixAction: 'deploy',
    };
  }
  const proxies = Array.isArray(gateway.ProxyList) ? gateway.ProxyList : [];
  const expectedKey = managedProxyKey(app.id);
  const proxy = proxies.find((item) => item && item.Key === expectedKey) || null;
  if (!proxy) {
    return {
      status: 'fail',
      detail: `Lucky 网关中缺少托管子规则（${expectedKey}）`,
      fixable: true,
      fixAction: 'deploy',
    };
  }
  if (proxy.Enable === false) {
    return {
      status: 'fail',
      detail: `Lucky 托管子规则已禁用（${expectedKey}）`,
      fixable: true,
      fixAction: 'deploy',
    };
  }
  const expectedDomain = nativeDomainOf(app, config);
  const domains = Array.isArray(proxy.Domains) ? proxy.Domains.map((item) => normalizeDomain(item)) : [];
  if (expectedDomain && !domains.includes(expectedDomain)) {
    return {
      status: 'fail',
      detail: `Lucky 子规则 Domains 与期望域名不一致（期望 ${expectedDomain}）`,
      fixable: true,
      fixAction: 'deploy',
    };
  }
  return {
    status: 'ok',
    detail: `Lucky 网关与托管子规则正常（${expectedDomain || expectedKey}）`,
    fixable: false,
    fixAction: null,
  };
}

async function stepEsa(app, config) {
  if (app.esaEnabled === false) {
    return { status: 'skip', detail: '未启用 ESA 加速', fixable: false, fixAction: null };
  }
  if (!app.prefix && !app.customDomain) {
    return {
      status: 'skip',
      detail: '应用缺少域名前缀（旧 externalDomain 应用不做 ESA 检查）',
      fixable: false,
      fixAction: null,
    };
  }
  const siteId = Number(config?.esa?.siteId);
  if (!siteId) {
    return { status: 'skip', detail: '未选择 ESA 站点，跳过加速域名检查', fixable: false, fixAction: null };
  }
  const domain = normalizeDomain(cdnDomainOf(app, config));
  if (!domain) {
    return { status: 'skip', detail: '缺少 ESA 站点根域，跳过加速域名检查', fixable: false, fixAction: null };
  }
  let records;
  try {
    const client = getEsaClient(config.esa);
    records = await esaListDomains(client, siteId);
  } catch (error) {
    return {
      status: 'fail',
      detail: `ESA 加速域名查询失败：${error.message}`,
      fixable: false,
      fixAction: null,
    };
  }
  const record = records.find((item) => normalizeDomain(item.name) === domain) || null;
  if (!record) {
    return {
      status: 'fail',
      detail: `ESA 加速域名未创建：${domain}`,
      fixable: true,
      fixAction: 'esa-enable',
    };
  }
  // 所有启用 ESA 的应用：校验 ESA 回源 CNAME 指向回源域名 {prefix}.nas.{root}
  // 空值同样判失败（修复动作 esa-enable），不再仅限 customDomain 应用
  const expectedTarget = normalizeDomain(nasDomainOf(app, config));
  const actualValue = normalizeDomain(record.value || '');
  if (!actualValue || actualValue !== expectedTarget) {
    return {
      status: 'fail',
      detail: actualValue
        ? `ESA 加速域名 ${domain} 的 CNAME 指向 ${actualValue}（应指向 ${expectedTarget || '回源域名'}）`
        : `ESA 加速域名 ${domain} 的回源 CNAME 为空（应指向 ${expectedTarget || '回源域名'}）`,
      fixable: true,
      fixAction: 'esa-enable',
    };
  }
  const cname = String(record.recordCname || '').trim();
  if (!cname) {
    return {
      status: 'warn',
      detail: `ESA 加速域名 ${domain} 缺少 recordCname（接入 CNAME 为空）`,
      fixable: true,
      fixAction: 'esa-enable',
    };
  }
  return {
    status: 'ok',
    detail: `ESA 加速域名正常：${domain} -> ${cname}`,
    fixable: false,
    fixAction: null,
  };
}

async function stepDdns(app, config) {
  if (app.esaEnabled === false) {
    return { status: 'skip', detail: '未启用 ESA 加速，跳过 DDNS 检查', fixable: false, fixAction: null };
  }
  const customRaw = String(app.customDomain || '').trim();
  if (!app.prefix && !customRaw) {
    return { status: 'skip', detail: '应用缺少域名前缀，跳过 DDNS 检查', fixable: false, fixAction: null };
  }
  if (!luckyCredsConfigured(config)) {
    return { status: 'skip', detail: '未配置 Lucky 凭据，跳过 DDNS 检查', fixable: false, fixAction: null };
  }
  let tasks;
  let ddnsSession = null;
  try {
    const listed = await getLuckyDdnsTasksWithSession(config);
    tasks = listed.tasks;
    ddnsSession = { baseUrl: listed.baseUrl, token: listed.token };
  } catch (error) {
    return {
      status: 'fail',
      detail: `Lucky DDNS 任务读取失败：${error.message}`,
      fixable: true,
      fixAction: 'deploy',
    };
  }
  const root = normalizeDomain(config?.esa?.rootDomain || '');
  const customDomain = customRaw ? normalizeDomain(customRaw) : '';
  const managedCustom = !!customDomain && isCustomDomainManaged(app, config);
  const nasSub = app.prefix ? `${app.prefix}.nas` : '';
  const nasFull = nasSub ? (root ? `${nasSub}.${root}` : nasSub) : '';
  let cdnSub = '';
  let cdnFull = '';
  if (customDomain) {
    if (managedCustom && root && customDomain !== root && customDomain.endsWith(`.${root}`)) {
      cdnSub = customDomain.slice(0, -(root.length + 1));
      cdnFull = customDomain;
    }
  } else if (app.prefix) {
    cdnSub = `${app.prefix}.cdn`;
    cdnFull = root ? `${cdnSub}.${root}` : cdnSub;
  }
  // list 端点记录不含内容字段，按 Key 从任务明细补全 CNAME/AAAA 内容（复用 list 登录会话）。
  // 只补全与本应用相关的任务，避免无关任务的明细读取失败拖累本应用诊断；
  // 明细读取失败时报告读取失败，不把无内容字段的 list 记录误判为 CNAME 为空
  const cdnSubLc = cdnSub.toLowerCase();
  const cdnFullLc = cdnFull.toLowerCase();
  const nasSubLc = nasSub.toLowerCase();
  const nasFullLc = nasFull.toLowerCase();
  const isRelevantTask = (task) =>
    (Array.isArray(task?.Records) ? task.Records : []).some((record) => {
      const d = readRecordDetail(record);
      const matchCdn = !!cdnSubLc && (d.subDomainName === cdnSubLc || d.fullDomainName === cdnFullLc);
      const matchNas = !!nasSubLc && (d.subDomainName === nasSubLc || d.fullDomainName === nasFullLc);
      return matchCdn || matchNas;
    });
  try {
    const relevantTasks = (Array.isArray(tasks) ? tasks : []).filter(isRelevantTask);
    tasks = await hydrateDdnsTasks(config, relevantTasks, { session: ddnsSession });
  } catch (error) {
    return {
      status: 'fail',
      detail: error.message,
      fixable: true,
      fixAction: 'deploy',
    };
  }
  const records = [];
  for (const task of Array.isArray(tasks) ? tasks : []) {
    const list = Array.isArray(task?.Records) ? task.Records : [];
    for (const record of list) {
      const detail = readRecordDetail(record);
      records.push({
        type: detail.type,
        sub: detail.subDomainName,
        full: detail.fullDomainName,
        cname: detail.cnameContent,
      });
    }
  }
  const hasCname = cdnSub
    ? records.some((r) => r.type === 'CNAME' && (r.full === cdnFull || r.sub === cdnSub))
    : false;
  const hasAaaa = nasSub
    ? records.some((r) => r.type === 'AAAA' && (r.full === nasFull || r.sub === nasSub))
    : false;
  // 域外自定义域名：CNAME 必须由用户手动指向回源域名，跳过期望检查，给 warn/手动提示，不误报 fail
  if (customDomain && !managedCustom) {
    const targetNas = app.prefix
      ? (root ? `${app.prefix}.nas.${root}` : `${app.prefix}.nas`)
      : '回源域名';
    const hint = `自定义域名 ${customDomain} 不在根域 ${root || '(未配置)'} 下，跳过 CNAME 检查，请手动将 CNAME 指向 ${targetNas}`;
    if (!hasAaaa) {
      return {
        status: 'warn',
        detail: `${hint}；且缺少 ${nasFull || targetNas} 的 AAAA 记录（回源 IPv6 动态解析未同步）`,
        fixable: !!nasSub,
        fixAction: nasSub ? 'deploy' : null,
      };
    }
    return {
      status: 'warn',
      detail: `${hint}；AAAA 记录已存在（${nasFull}）`,
      fixable: false,
      fixAction: null,
    };
  }
  if (!hasCname) {
    return {
      status: 'fail',
      detail: `缺少 ${cdnFull} 的 CNAME 记录（应在 Lucky DDNS 任务中同步 ESA 接入 CNAME）`,
      fixable: true,
      fixAction: 'esa-cname-fix',
    };
  }
  // 校验 CNAME 指向：必须与 ESA 当前分配的 recordCname 一致，避免旧节点仍被判 ok
  const expectedDomain = normalizeDomain(cdnDomainOf(app, config));
  if (expectedDomain && Number(config?.esa?.siteId)) {
    try {
      const client = getEsaClient(config.esa);
      const list = await esaListDomains(client, Number(config.esa.siteId));
      const esaRec = (Array.isArray(list) ? list : []).find(
        (item) => normalizeDomain(item.name) === expectedDomain,
      );
      const expectedCname = normalizeDomain(esaRec?.recordCname || '');
      if (expectedCname) {
        const matched = records.find(
          (r) => r.type === 'CNAME' && (r.full === cdnFull || r.sub === cdnSub),
        );
        const actualCname = normalizeDomain(matched?.cname || '');
        if (actualCname !== expectedCname) {
          return {
            status: 'fail',
            detail: `CNAME 指向 ${actualCname || '（空）'}，期望 ${expectedCname}（${cdnFull}）`,
            fixable: true,
            fixAction: 'esa-cname-fix',
          };
        }
      }
    } catch {
      // ESA 查询失败不阻断 DDNS 存在性判定（ESA 步骤会单独报告不可达）
    }
  }
  if (nasSub && !hasAaaa) {
    return {
      status: 'warn',
      detail: `缺少 ${nasFull} 的 AAAA 记录（回源 IPv6 动态解析未同步）`,
      fixable: true,
      fixAction: 'deploy',
    };
  }
  return {
    status: 'ok',
    detail: nasSub && hasAaaa
      ? `DDNS 记录齐全：${cdnFull} CNAME + ${nasFull} AAAA`
      : `DDNS 记录齐全：${cdnFull} CNAME`,
    fixable: false,
    fixAction: null,
  };
}

async function stepCert(app, config) {
  const esaConfig = config?.esa || {};
  const esaConfigured = !!(
    Number(esaConfig.siteId) &&
    String(esaConfig.accessKeyId || '').trim() &&
    String(esaConfig.accessKeySecret || '').trim()
  );
  const luckyConfigured = luckyCredsConfigured(config);
  if (!esaConfigured && !luckyConfigured) {
    return { status: 'skip', detail: '未配置 ESA 站点或 Lucky 凭据，跳过证书检查', fixable: false, fixAction: null };
  }
  const thresholds = config?.certs || {};
  const warnDays =
    thresholds.warnDays !== '' && Number.isFinite(Number(thresholds.warnDays))
      ? Number(thresholds.warnDays)
      : 30;
  const criticalDays =
    thresholds.criticalDays !== '' && Number.isFinite(Number(thresholds.criticalDays))
      ? Number(thresholds.criticalDays)
      : 7;
  const now = Date.now();
  const root = normalizeDomain(config?.esa?.rootDomain || '');
  const details = [];
  let level = 'ok';
  const raise = (next) => {
    if (next === 'fail') level = 'fail';
    else if (next === 'warn' && level !== 'fail') level = 'warn';
  };
  const judgeDays = (label, domain, daysLeft) => {
    if (daysLeft == null) {
      details.push(`${label} 证书已匹配 ${domain}，但无法解析到期时间`);
      raise('warn');
    } else if (daysLeft < 0) {
      details.push(`${label} 证书已过期（${domain}，剩余 ${daysLeft} 天）`);
      raise('fail');
    } else if (daysLeft <= criticalDays) {
      details.push(`${label} 证书临界/即将过期（${domain}，剩余 ${daysLeft} 天）`);
      raise('fail');
    } else if (daysLeft <= warnDays) {
      details.push(`${label} 证书临期（${domain}，剩余 ${daysLeft} 天）`);
      raise('warn');
    } else {
      details.push(`${label} 证书正常（${domain}，剩余 ${daysLeft} 天）`);
    }
  };

  // ESA 证书：按 frontHostsOf 逐 host 检查覆盖（customDomain 应用检查自定义域名，缺省回退 *.cdn）
  if (esaConfigured) {
    const appHosts = frontHostsOf(app, config);
    const esaHosts = appHosts.length > 0 ? appHosts : (root ? [`*.cdn.${root}`] : []);
    try {
      const client = getEsaClient(esaConfig);
      const certsList = await esaListCertificates(client, Number(esaConfig.siteId), '');
      for (const esaDomain of esaHosts) {
        const label = root && esaDomain.endsWith(`.cdn.${root}`) ? 'ESA(*.cdn)' : 'ESA(自定义域名)';
        const covering = (Array.isArray(certsList) ? certsList : []).filter((cert) => {
          if (!cert || typeof cert !== 'object') return false;
          const names = Array.isArray(cert.sans) ? [...cert.sans] : [];
          if (cert.commonName) names.push(cert.commonName);
          return names.some((san) => certificateCoversDomain(san, esaDomain));
        });
        if (covering.length === 0) {
          details.push(`${label} 未找到覆盖 ${esaDomain || '*.cdn'} 的证书`);
          raise('fail');
          continue;
        }
        let best = null;
        let bestMs = -Infinity;
        for (const cert of covering) {
          const ms = Date.parse(cert.notAfter);
          if (Number.isFinite(ms) && ms > bestMs) {
            bestMs = ms;
            best = cert;
          }
        }
        const daysLeft = best ? daysLeftOf(best.notAfter, now) : null;
        judgeDays(label, esaDomain || '*.cdn', daysLeft);
      }
    } catch (error) {
      details.push(`ESA(*.cdn) 证书查询失败：${error && error.message ? error.message : String(error)}`);
      raise('warn');
    }
  }

  // Lucky 证书：覆盖回源域名 nasDomainOf（如 *.nas.{root} 通配或精确域名）
  if (luckyConfigured) {
    const nasTarget = normalizeDomain(nasDomainOf(app, config));
    const fallbackTarget = root && nasTarget.endsWith(`.nas.${root}`) ? `*.nas.${root}` : '';
    const displayTarget = nasTarget || (root ? `*.nas.${root}` : '');
    try {
      const { baseUrl, token } = await luckyLogin(config);
      const data = await luckyRequest(baseUrl, token, 'GET', '/api/ssl');
      const list = Array.isArray(data?.list) ? data.list : [];
      let match = matchLuckyCert(list, nasTarget, now);
      let matchedLabel = nasTarget;
      if (!match.matched && fallbackTarget) {
        match = matchLuckyCert(list, fallbackTarget, now);
        if (match.matched) matchedLabel = fallbackTarget;
      }
      if (!match.matched && nasTarget) {
        for (const cert of list) {
          if (!cert || typeof cert !== 'object') continue;
          const ext = parseSyncRecord(cert.ExtParams) || {};
          const info = parseSyncRecord(cert.CertsInfo) || {};
          const sans = [
            ...(Array.isArray(ext.SubDomainList) ? ext.SubDomainList : []),
            ...(info.SAN ? [info.SAN] : []),
          ];
          if (!sans.some((san) => certificateCoversDomain(san, nasTarget))) continue;
          const notAfter = info.NotAfterTime || cert.NotAfterTime || cert.notAfter;
          match = { matched: true, notAfter, daysLeft: daysLeftOf(notAfter, now) };
          matchedLabel = nasTarget;
          break;
        }
      }
      if (!match.matched) {
        details.push(`Lucky(*.nas) 未找到覆盖 ${displayTarget || '*.nas'} 的证书`);
        raise('fail');
      } else {
        judgeDays('Lucky(*.nas)', matchedLabel || displayTarget || '*.nas', match.daysLeft);
      }
    } catch (error) {
      details.push(`Lucky(*.nas) 证书查询失败：${error && error.message ? error.message : String(error)}`);
      raise('warn');
    }
  }

  return { status: level, detail: details.join('；'), fixable: false, fixAction: null };
}

async function stepCdn(app, config) {
  if (app.esaEnabled === false) {
    return { status: 'skip', detail: '未启用 ESA 加速，跳过 CDN 探测', fixable: false, fixAction: null };
  }
  const url = cdnProbeUrl(app, config);
  if (!url) {
    return { status: 'skip', detail: '缺少 CDN 探测地址', fixable: false, fixAction: null };
  }
  const result = await probeUrl(url, 5000);
  if (result.ok) {
    return {
      status: 'ok',
      detail: `CDN 可达：${url}（HTTP ${result.status}，${result.latency}ms）`,
      fixable: false,
      fixAction: null,
    };
  }
  return {
    status: 'fail',
    detail: `CDN 探测失败：${result.error || `HTTP ${result.status}`}（${url}）`,
    fixable: true,
    fixAction: 'recheck',
  };
}

async function stepTarget(app, config) {
  const raw = app.target || '';
  const check = _classifyTarget(raw);
  const masked = maskTarget(raw);
  if (check.skipped) {
    return {
      status: 'skip',
      detail: `跳过回源探测：${check.reason || '仅支持 http/https 回源地址'}`,
      fixable: false,
      fixAction: null,
    };
  }
  const result = await probeUrl(raw, 3000);
  if (result.ok) {
    return {
      status: 'ok',
      detail: `回源可达：${masked}（HTTP ${result.status}，${result.latency}ms）`,
      fixable: false,
      fixAction: null,
    };
  }
  return {
    status: 'fail',
    detail: `回源不可达：${masked}（${result.error || `HTTP ${result.status}`}）`,
    fixable: false,
    fixAction: null,
  };
}

async function buildDiagnoseSteps(app, config) {
  const steps = [];
  steps.push(await runDiagnoseStep('creds', '配置凭据就绪', () => stepCreds(app, config)));
  steps.push(
    await runDiagnoseStep('lucky', 'Lucky 网关与托管子规则', () => stepLucky(app, config), {
      errorFixable: true,
      errorFixAction: 'deploy',
    }),
  );
  steps.push(await runDiagnoseStep('esa', 'ESA 加速域名与 CNAME', () => stepEsa(app, config)));
  steps.push(
    await runDiagnoseStep('ddns', 'Lucky DDNS 记录', () => stepDdns(app, config), {
      errorFixable: true,
      errorFixAction: 'deploy',
    }),
  );
  steps.push(
    await runDiagnoseStep('cert', '证书覆盖', () => stepCert(app, config), { errorStatus: 'warn' }),
  );
  steps.push(await runDiagnoseStep('cdn', 'CDN 探测', () => stepCdn(app, config)));
  steps.push(await runDiagnoseStep('target', '回源可达性', () => stepTarget(app, config)));
  return steps;
}

function register(app) {
  // GET /api/diagnostics/esa-cname?appId=xxx
  // 不传 appId：扫描所有 esaEnabled=true 的应用
  app.get(
    '/api/diagnostics/esa-cname',
    asyncHandler(async (req, res) => {
      const config = readConfig();
      const rootDomain = String(config.esa?.rootDomain || '').trim().toLowerCase();
      const siteId = Number(config.esa?.siteId);
      const apps = Array.isArray(config.apps) ? config.apps : [];
      const targets = req.query.appId
        ? apps.filter((a) => a.id === req.query.appId)
        : apps.filter((a) => a.esaEnabled !== false && (a.prefix || a.customDomain || a.externalDomain));
      if (!rootDomain) {
        return res.json({ ok: true, rootDomain: '', items: [], message: '未配置站点根域' });
      }
      if (!siteId) {
        return res.json({ ok: true, rootDomain, items: targets.map((a) => ({
          appId: a.id, prefix: a.prefix, name: a.name, domain: normalizeDomain(cdnDomainOf(a, config)), status: 'esa-missing', message: '未选择 ESA 站点', fixable: false,
        })), message: '未选择 ESA 站点' });
      }

      let esaList = [];
      let dnsList = [];
      try {
        const client = getEsaClient(config.esa);
        esaList = await esaListDomains(client, siteId);
      } catch (error) {
        return res.json({ ok: true, rootDomain, items: [], message: `ESA 列表查询失败：${error.message}` });
      }
      try {
        // 传入 getDdnsTasks：优先使用 Lucky DDNS 任务里的 alidns 凭据，缺失/不可用时回退 ESA AccessKey
        dnsList = await alidnsListRecords(config, rootDomain, { getDdnsTasks: getLuckyDdnsTasks });
      } catch (error) {
        // alidns 查不到不阻断（用户可能没在 ESA 配 AccessKey），后续 status 用 dnsUnknown 标记
        pushServerLog('自愈诊断', 'warn', `alidns 解析查询失败：${error.message}`);
      }

      const items = targets.map((app) => {
        const domain = normalizeDomain(cdnDomainOf(app, config));
        const target = normalizeDomain(app.target);
        const esaRec = esaList.find((r) => normalizeDomain(r.name) === domain) || null;
        const cnameTarget = (esaRec && esaRec.recordCname) || '';
        // alidns 中找与该域名同名的 CNAME 记录
        const dnsRec = dnsList.find((r) => {
          const fqdn = r.RR && r.RR !== '@'
            ? `${r.RR}.${r.domainName}`.toLowerCase()
            : (r.domainName || '').toLowerCase();
          return fqdn === domain && (r.type || '').toUpperCase() === 'CNAME';
        });
        const dnsValue = dnsRec ? String(dnsRec.value || '').toLowerCase() : '';
        const expectedCname = cnameTarget.toLowerCase();
        const manualExternal = isManualExternalApp(app, config, rootDomain);

        let status, message, fixable = false;
        if (manualExternal) {
          // 域外手动域名：alidns 只查根域区域，跳过 CNAME 缺失/内容检查，避免永久误报可修复
          status = 'manual';
          message = `域名 ${domain} 不在根域 ${rootDomain} 下，需手动配置 CNAME 指向回源域名`;
          fixable = false;
        } else if (!esaRec) {
          status = 'esa-missing';
          message = 'ESA 加速域名未创建';
          fixable = true;
        } else if (!cnameTarget) {
          status = 'esa-no-cname';
          message = 'ESA 记录缺少接入 CNAME（控制台异常）';
          fixable = false;
        } else if (!dnsRec) {
          status = 'cname-missing';
          message = `alidns 无 CNAME 解析（应指向 ${cnameTarget}）`;
          fixable = true;
        } else if (dnsValue && dnsValue !== expectedCname) {
          status = 'cname-mismatch';
          message = `alidns CNAME 指向错误：${dnsValue}（应指向 ${expectedCname}）`;
          fixable = true;
        } else {
          status = 'ok';
          message = 'ESA 加速域名 + alidns CNAME 一致';
        }
        return {
          appId: app.id,
          prefix: app.prefix,
          name: app.name,
          target,
          domain,
          cnameTarget,
          dnsValue: dnsValue || '',
          status,
          message,
          fixable,
          manual: manualExternal,
        };
      });
      res.json({ ok: true, rootDomain, items });
    }),
  );

  // POST /api/diagnostics/esa-cname/fix { appId }
  // 幂等：调 enableEsaDomain，自动跳过已存在记录、补 CNAME
  app.post(
    '/api/diagnostics/esa-cname/fix',
    asyncHandler(async (req, res) => withDeployLock(async () => {
      const config = readConfig();
      const appId = String(req.body?.appId || '');
      assertTokenAppAccess(req, appId);
      const app = (config.apps || []).find((a) => a.id === appId);
      if (!app) throw new Error('找不到应用');
      if (app.esaEnabled === false) throw new Error('该应用未启用 ESA 加速');
      const rootDomain = String(config.esa?.rootDomain || '').trim().toLowerCase();
      const siteId = Number(config.esa?.siteId);
      if (!siteId) throw new Error('未选择 ESA 站点');
      const domain = normalizeDomain(cdnDomainOf(app, config));
      // ESA 加速域名的 CNAME 值应是回源域名 {prefix}.nas.{root}（与 deploy 一致），不是内网 URL
      const target = nasDomainOf(app, config);
      if (!domain || !target) throw new Error('缺少域名或回源目标');
      const result = await enableEsaDomain(config, domain, target, ddnsRemarkForApp(app));
      const ddnsManualSkip = !!(result.ddns && result.ddns.warning);
      const ddnsError =
        (result.ddns && result.ddns.error) || (result.nasAaaa && result.nasAaaa.error) || '';
      const esaText = result.esa?.updated ? '回源已更新' : result.esa?.existed ? '已存在' : '已创建';
      if (ddnsError) {
        pushServerLog(
          '自愈修复 ESA CNAME',
          'error',
          `${domain}：ESA ${esaText}，但 DDNS 同步失败（${ddnsError}）`,
        );
      } else if (ddnsManualSkip) {
        pushServerLog(
          '自愈修复 ESA CNAME',
          'warn',
          `${domain}：ESA ${esaText}，${result.ddns.warning}`,
        );
      } else {
        pushServerLog(
          '自愈修复 ESA CNAME',
          'ok',
          `${domain}：ESA ${esaText} + DDNS CNAME ${
            result.ddns?.added ? '已补' : result.ddns?.updated ? '已更新' : '已存在'
          }`,
        );
      }
      res.json({
        ok: true,
        ...result,
        fixedAppId: appId,
        fixedDomain: domain,
        fixed: !ddnsError && !ddnsManualSkip,
        manual: ddnsManualSkip,
      });
    })),
  );

  // GET /api/apps/:id/diagnose
  // 引导式单应用故障诊断（只读）：每步独立 try/catch + 5s 超时，绝不写 config/远端/status/oplog。
  app.get(
    '/api/apps/:id/diagnose',
    asyncHandler(async (req, res) => {
      const config = readConfig();
      const appId = String(req.params.id || '');
      const app = (config.apps || []).find((a) => a.id === appId);
      if (!app) {
        return res.status(404).json({ ok: false, error: `找不到应用: ${appId}` });
      }
      const steps = await buildDiagnoseSteps(app, config);
      const ready = steps.every((step) => step.status === 'ok' || step.status === 'skip');
      res.json({
        ok: true,
        appId: app.id,
        app: { id: app.id, name: app.name || '', prefix: app.prefix || '' },
        ready,
        steps,
      });
    }),
  );
}

module.exports = { register, maskTarget, _classifyTarget };
