// ESA 业务路由：域名加速开关 / 证书 / 规则 / 站点 / 记录编辑与删除 / 部署预检
const { ListRecordsRequest, UpdateRecordRequest } = require('@alicloud/esa20240910');
const { ESA_RULE_PREFIX, DOMAIN_RE } = require('../lib/constants');
const { readConfig, mergeCandidateConfig } = require('../lib/config');
const {
  authHasScope,
  isTokenAppRestricted,
  assertTokenAppAccess,
} = require('../middleware/scopes');
const {
  normalizeDomain,
  cdnDomainOf,
  nasDomainOf,
  frontHostsOf,
  isCustomDomainManaged,
} = require('../lib/normalize');
const { luckyLogin, luckyRequest, getLuckyRules } = require('../lib/lucky');
const {
  getEsaClient,
  esaListSites,
  esaListOriginRules,
  extractEsaDomain,
  esaListDomains,
  esaListCertificates,
} = require('../lib/esa');
const { getLuckyDdnsTasks, hasNasDdnsRecords, ddnsRemarkForApp } = require('../lib/ddns');
const { enableEsaDomain, disableEsaDomain, deleteDdnsRecords, withDeployLock } = require('../lib/deploy');
const { pushServerLog } = require('../lib/logs');
const { asyncHandler } = require('../utils/http');
const { appendOperation, actorOf } = require('../lib/oplog');
const { daysLeftOf, findCoveringEsaCerts, matchLuckyCert } = require('../lib/certs');

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function forbiddenError(message) {
  const error = new Error(message);
  error.status = 403;
  return error;
}

function notFoundError(message) {
  const error = new Error(message);
  error.status = 404;
  return error;
}

// FE-3：预检用真实前端主机集合。
// legacy/customDomain 应用（空 prefix + externalDomain/customDomain）由 frontHostsOf 给出真实主机；
// 历史数据中 prefix 本身是完整域名（含点）且无 customDomain/externalDomain 时，
// 不能再拼接 {prefix}.cdn.{root} 造成双后缀，直接以 prefix 作为主机。
function frontHostsForPrecheck(app, config) {
  const hosts = frontHostsOf(app, config).map((host) => normalizeDomain(host)).filter(Boolean);
  const prefix = normalizeDomain(app && app.prefix);
  const hasCustom = !!normalizeDomain(app && app.customDomain);
  const hasExternal = !!normalizeDomain(app && app.externalDomain);
  if (prefix && prefix.includes('.') && !hasCustom && !hasExternal) {
    return [prefix];
  }
  return hosts;
}

// FE-3：预检 Lucky SSL 目标主机；历史带点 prefix 且无 originDomain 时不再拼双后缀。
function nasTargetForPrecheck(app, config) {
  const nas = normalizeDomain(nasDomainOf(app, config));
  const prefix = normalizeDomain(app && app.prefix);
  const root = normalizeDomain(config && config.esa && config.esa.rootDomain);
  if (prefix && prefix.includes('.') && !String((app && app.originDomain) || '').trim() && root && nas === `${prefix}.nas.${root}`) {
    return '';
  }
  return nas;
}

// 按域名反查托管应用；受限令牌必须能解析且命中授权范围
function resolveAppByDomain(config, domain) {
  const target = normalizeDomain(domain);
  if (!target) return null;
  return (
    (config.apps || []).find((app) => normalizeDomain(cdnDomainOf(app, config)) === target) || null
  );
}

function isSingleDomainLabel(value) {
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value);
}

function collectRuleDomains(rules) {
  const domains = new Set();
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (!rule) continue;
    for (const value of Array.isArray(rule.Domains) ? rule.Domains : []) {
      const d = normalizeDomain(value);
      if (d) domains.add(d);
    }
    for (const proxy of Array.isArray(rule.ProxyList) ? rule.ProxyList : []) {
      for (const value of Array.isArray(proxy && proxy.Domains) ? proxy.Domains : []) {
        const d = normalizeDomain(value);
        if (d) domains.add(d);
      }
    }
  }
  return domains;
}

// 解析证书 notAfter（秒/毫秒时间戳或日期字符串）；无法解析返回 null（不阻断旧数据）
function certNotAfterMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value.trim());
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function register(app) {
  app.post(
    '/api/esa/domain/toggle',
    asyncHandler(async (req, res) => withDeployLock(async () => {
      const config = readConfig();
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const domain = normalizeDomain(body.domain);
      const proxied = !!body.value;
      if (!domain) throw new Error('缺少域名');
      if (isTokenAppRestricted(req)) {
        // 受限令牌：显式 appId 必须授权；域名必须能解析到托管应用且该应用已授权
        const explicitAppId =
          body.appId !== undefined && body.appId !== null ? String(body.appId).trim() : '';
        if (explicitAppId) {
          const explicitApp = (config.apps || []).find((app) => app.id === explicitAppId);
          if (!explicitApp) {
            throw forbiddenError('权限不足：该 API Token 未授权访问该应用（找不到目标应用）');
          }
          assertTokenAppAccess(req, explicitApp.id);
        }
        const targetApp = resolveAppByDomain(config, domain);
        if (!targetApp) {
          throw forbiddenError('权限不足：该 API Token 未授权访问该加速域名（无法确定应用）');
        }
        assertTokenAppAccess(req, targetApp.id);
      }
      const client = getEsaClient(config.esa);
      const siteId = Number(config.esa.siteId);
      if (!siteId) throw new Error('请先选择 ESA 站点');
      const records = await client.listRecords(new ListRecordsRequest({ siteId, pageSize: 500 }));
      const rec = (records.body?.records || []).find((r) => normalizeDomain(r.recordName) === domain);
      if (!rec) throw new Error('ESA 未找到该加速域名');
      const startedAt = Date.now();
      const actor = actorOf(req);
      const opTarget = { domain, value: proxied };
      try {
        await client.updateRecord(
          new UpdateRecordRequest({
            siteId,
            recordId: rec.recordId,
            recordName: rec.recordName,
            type: rec.recordType,
            data: rec.data,
            proxied,
            hostPolicy: rec.hostPolicy,
            sourceType: rec.recordSourceType,
            ttl: rec.ttl,
          }),
        );
      } catch (error) {
        appendOperation({
          action: 'esa_domain_toggle',
          target: opTarget,
          status: 'failed',
          durationMs: Date.now() - startedAt,
          summary: error && error.message ? error.message : String(error),
          steps: [],
          actor,
        });
        throw error;
      }
      const message = domain + (proxied ? ' 已开启加速' : ' 已关闭加速');
      appendOperation({
        action: 'esa_domain_toggle',
        target: opTarget,
        status: 'ok',
        durationMs: Date.now() - startedAt,
        summary: message,
        steps: [],
        actor,
      });
      res.json({ ok: true, message });
    })),
  );

  app.get(
    '/api/esa/certificates',
    asyncHandler(async (req, res) => {
      const config = readConfig();
      const client = getEsaClient(config.esa);
      const siteId = Number(config.esa.siteId);
      if (!siteId) {
        throw new Error('请先选择 ESA 站点');
      }
      const keyword = String(req.query.keyword || '').trim();
      const certs = await esaListCertificates(client, siteId, keyword);
      res.json({ ok: true, certificates: certs });
    }),
  );

  // 应用部署预检：DNS nas 记录 / Lucky SSL / ESA SSL
  app.get(
    '/api/app/precheck',
    asyncHandler(async (req, res) => {
      const config = readConfig();
      const rootDomain = String(config.esa?.rootDomain || '').trim().toLowerCase();
      const rawPrefix = String(req.query.prefix || '').trim().toLowerCase();
      const prefix = normalizeDomain(rawPrefix) || rawPrefix;
      const appIdParam =
        req.query.appId !== undefined && req.query.appId !== null
          ? String(req.query.appId).trim()
          : '';
      const apps = Array.isArray(config.apps) ? config.apps : [];
      let matchedApp = null;
      let displayPrefix = prefix;

      // FE-3：显式 appId 优先（legacy/customDomain/空前缀应用无法靠 prefix 定位）；
      // 仅 prefix 时先按 prefix 精确匹配，再按各应用真实前端主机匹配；
      // 仍未命中且是完整域名（含点）则报中文 404，绝不回退拼接 {prefix}.cdn.{root} 双后缀；
      // 单级前缀（无点）保持旧回退行为。
      if (appIdParam) {
        matchedApp = apps.find((a) => String(a && a.id) === appIdParam) || null;
        if (!matchedApp) throw notFoundError(`找不到应用: ${appIdParam}`);
        if (!displayPrefix) displayPrefix = normalizeDomain(matchedApp.prefix || '');
      } else if (prefix) {
        matchedApp = apps.find((a) => normalizeDomain(a && a.prefix) === prefix) || null;
        if (!matchedApp) {
          matchedApp =
            apps.find((a) => frontHostsForPrecheck(a, config).includes(prefix)) || null;
        }
        if (!matchedApp && prefix.includes('.')) {
          throw notFoundError(`未找到匹配域名 ${prefix} 的应用，无法确定预检主机`);
        }
      }

      const result = {
        prefix: displayPrefix,
        rootDomain,
        dns: { ok: false, message: '' },
        luckySsl: { ok: false, message: '' },
        esaSsl: { ok: false, message: '', error: '' },
        ready: false,
      };
      if (!rootDomain || (!matchedApp && !displayPrefix)) {
        result.dns.message = '缺少域名前缀或站点根域';
        return res.json({ ok: true, precheck: result });
      }

      // DNS：检查主域下是否已有 nas 子域 DDNS 记录（不要求 *.nas 通配；逐条子域亦可）
      try {
        const tasks = await getLuckyDdnsTasks(config);
        if (hasNasDdnsRecords(tasks, rootDomain)) {
          result.dns.ok = true;
          result.dns.message = `主域 ${rootDomain} 下已有 nas 子域 DDNS 记录`;
        } else {
          const nasExample = matchedApp
            ? nasTargetForPrecheck(matchedApp, config) ||
              (displayPrefix ? `${displayPrefix}.nas.${rootDomain}` : `*.nas.${rootDomain}`)
            : `${displayPrefix}.nas.${rootDomain}`;
          result.dns.message = `主域 ${rootDomain} 下尚未发现 nas 子域 DDNS 记录，请到 Lucky 后台 DDNS 任务中添加（如 ${nasExample} 的 AAAA 记录）`;
        }
      } catch (error) {
        result.dns.message = `DDNS 检查失败：${error.message}`;
      }

      // Lucky SSL：优先检查应用具体 {prefix}.nas.{root}（legacy 用 originDomain），无匹配应用时回退 *.nas.{root}
      // 复用共享匹配：SAN/Remark + 单级通配覆盖（v2.27.2 SAN 常空，靠 Remark 兜底）
      try {
        const { baseUrl, token } = await luckyLogin(config);
        const data = await luckyRequest(baseUrl, token, 'GET', '/api/ssl');
        const list = data.list || [];
        const matchedNas = matchedApp ? nasTargetForPrecheck(matchedApp, config) : '';
        const target = matchedNas || `*.nas.${rootDomain}`;
        const match = matchLuckyCert(list, target, Date.now());
        if (match.matched) {
          result.luckySsl.ok = true;
          result.luckySsl.message = `${target} SSL 证书已就绪`;
        } else {
          result.luckySsl.message = `未找到 ${target} SSL 证书，请到 Lucky 后台申请 ACME 证书`;
        }
      } catch (error) {
        result.luckySsl.message = `Lucky SSL 检查失败：${error.message}`;
      }

      // ESA SSL：逐 host 检查覆盖证书（customDomain/legacy 应用用 frontHostsForPrecheck，缺省单级前缀回退 *.cdn.{root}）
      const siteId = Number(config.esa.siteId);
      if (siteId) {
        try {
          const client = getEsaClient(config.esa);
          const matchedHosts = matchedApp ? frontHostsForPrecheck(matchedApp, config) : [];
          const cdnHosts =
            matchedHosts.length > 0
              ? matchedHosts
              : displayPrefix && !displayPrefix.includes('.')
                ? [`${displayPrefix}.cdn.${rootDomain}`]
                : [];
          if (cdnHosts.length === 0) {
            result.esaSsl.message = '应用未配置可用于检查的外网域名';
            result.ready = false;
            return res.json({ ok: true, precheck: result });
          }
          const allCdnRoot = cdnHosts.every((host) => host.endsWith(`.cdn.${rootDomain}`));
          const cdnKeyword = allCdnRoot ? `*.cdn.${rootDomain}` : '';
          const certs = await esaListCertificates(client, siteId, cdnKeyword);
          const nowMs = Date.now();
          const missingHosts = [];
          const expiredHosts = [];
          const readyHosts = [];
          const validCerts = [];
          for (const cdnExact of cdnHosts) {
            const covering = findCoveringEsaCerts(certs, cdnExact);
            if (covering.length === 0) {
              missingHosts.push(cdnExact);
              continue;
            }
            const parsed = covering.map((cert) => ({ cert, ms: certNotAfterMs(cert.notAfter) }));
            const allExpired = parsed.every((item) => item.ms != null && item.ms < nowMs);
            if (allExpired) {
              let latest = parsed[0];
              for (const item of parsed) {
                if (item.ms > latest.ms) latest = item;
              }
              expiredHosts.push({ host: cdnExact, notAfter: latest.cert.notAfter });
              continue;
            }
            readyHosts.push(cdnExact);
            for (const item of parsed) {
              if (item.ms != null) validCerts.push({ host: cdnExact, cert: item.cert, ms: item.ms });
            }
          }
          if (expiredHosts.length > 0) {
            const expiredMsg =
              `ESA 证书已过期：${expiredHosts.map((item) => `${item.host} 的覆盖证书 notAfter ${item.notAfter} 已过期`).join('、')}，` +
              '请到 ESA 控制台续期或重新上传证书后再部署';
            result.esaSsl.ok = false;
            result.esaSsl.error = expiredMsg;
            result.esaSsl.message = expiredMsg;
          } else if (missingHosts.length > 0) {
            const displayHosts = missingHosts.join('、');
            const hint =
              missingHosts.length === 1 && allCdnRoot
                ? `需要 SAN ${cdnKeyword} 或精确域名`
                : '需要覆盖对应域名的 SAN（如通配符或精确域名）';
            result.esaSsl.message = `未找到覆盖 ${displayHosts} 的 ESA 证书（${hint}），请到 ESA 控制台申请后再部署`;
          } else {
            result.esaSsl.ok = true;
            result.esaSsl.message =
              cdnHosts.length === 1 && allCdnRoot
                ? `${cdnHosts[0]} ESA 证书已就绪（含 SAN ${cdnKeyword}）`
                : `${cdnHosts.join('、')} ESA 证书已就绪`;
            if (validCerts.length > 0) {
              let latestValid = validCerts[0];
              for (const item of validCerts) {
                if (item.ms > latestValid.ms) latestValid = item;
              }
              const daysLeft = daysLeftOf(latestValid.cert.notAfter, nowMs);
              const rawWarn = Number(config.certs?.warnDays);
              const warnDays = Number.isFinite(rawWarn) ? rawWarn : 30;
              if (daysLeft != null && daysLeft <= warnDays) {
                result.esaSsl.warning =
                  cdnHosts.length > 1
                    ? `ESA 证书 ${latestValid.host} 剩余 ${daysLeft} 天，请及时续期`
                    : `ESA 证书剩余 ${daysLeft} 天，请及时续期`;
              }
            }
          }
        } catch (error) {
          result.esaSsl.message = `ESA 证书检查失败：${error.message}`;
        }
      } else {
        result.esaSsl.message = '未选择 ESA 站点，跳过证书检查';
      }

      result.ready = result.dns.ok && result.luckySsl.ok && result.esaSsl.ok;
      res.json({ ok: true, precheck: result });
    }),
  );

  app.get(
    '/api/esa/rules',
    asyncHandler(async (req, res) => {
      const config = readConfig();
      const client = getEsaClient(config.esa);
      const siteId = Number(config.esa.siteId);
      if (!siteId) {
        throw new Error('请先选择 ESA 站点');
      }
      const rules = await esaListOriginRules(client, siteId);
      const list = (rules || []).map((rule) => ({
        configId: rule.configId,
        managed: String(rule.ruleName || '').startsWith(ESA_RULE_PREFIX),
        ruleName: rule.ruleName,
        domain: extractEsaDomain(rule.rule),
        dnsRecord: rule.dnsRecord,
        originHost: rule.originHost,
        originHttpPort: rule.originHttpPort,
        originHttpsPort: rule.originHttpsPort,
        enabled: rule.ruleEnable === 'on',
      }));
      const domains = await esaListDomains(client, siteId);
      res.json({ ok: true, rules: list, domains });
    }),
  );

  app.post(
    '/api/esa/sites',
    asyncHandler(async (req, res) => {
      const current = readConfig();
      // 前端 api.loadSites(config) 发送 { config }，需优先解包候选配置；
      // 非 admin 候选配置不得覆盖已保存 ESA 凭据/站点/根域等敏感字段（A1）
      const candidate = mergeCandidateConfig(current, req.body?.config || req.body || {}, {
        allowPrivileged: authHasScope(req, 'admin'),
      });
      const sites = await esaListSites(candidate.esa);
      res.json({ ok: true, sites });
    }),
  );

  // 创建 ESA 加速域名记录 + 同步 alidns CNAME（enable-domain 与巡检修复共用）
  app.post(
    '/api/esa/enable-domain',
    asyncHandler(async (req, res) => withDeployLock(async () => {
      // A3：仅使用已保存配置，忽略请求体中的 esa 配置，避免以候选 rootDomain/siteId/凭据越权开域名
      const config = readConfig();
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const rootDomain = normalizeDomain(config.esa?.rootDomain || '');
      const bodyPrefix = normalizeDomain(body.prefix);
      const explicitAppId =
        body.appId !== undefined && body.appId !== null ? String(body.appId).trim() : '';
      const explicitApp = explicitAppId
        ? (config.apps || []).find((a) => a.id === explicitAppId) || null
        : null;
      const prefixApp = bodyPrefix
        ? (config.apps || []).find((a) => normalizeDomain(a.prefix) === bodyPrefix) || null
        : null;
      const matchedApp = prefixApp || explicitApp;
      // 显式 body.domain 优先（显式域名覆盖）；其次显式 body.customDomain；缺省按 prefix 匹配应用（customDomain 优先）
      const bodyCustomDomain = normalizeDomain(body.customDomain);
      let domain = normalizeDomain(body.domain);
      if (!domain) {
        if (bodyCustomDomain) {
          domain = bodyCustomDomain;
        } else if (matchedApp) {
          domain = normalizeDomain(cdnDomainOf(matchedApp, config));
        } else if (bodyPrefix && rootDomain) {
          domain = `${bodyPrefix}.cdn.${rootDomain}`;
        }
      }
      let target = normalizeDomain(body.target);
      if (!target) {
        if (matchedApp) {
          target = normalizeDomain(nasDomainOf(matchedApp, config));
        } else if (bodyPrefix && rootDomain) {
          target = `${bodyPrefix}.nas.${rootDomain}`;
        }
      }
      const appByDomain = domain ? resolveAppByDomain(config, domain) : null;
      if (isTokenAppRestricted(req)) {
        // 受限令牌：显式 appId / prefix / 域名任一可解析目标都必须存在且已授权；
        // 最终必须落到某个已授权的托管应用，无法解析（如手工域名）一律 403
        if (explicitAppId) {
          if (!explicitApp) {
            throw forbiddenError('权限不足：该 API Token 未授权访问该应用（找不到目标应用）');
          }
          assertTokenAppAccess(req, explicitApp.id);
        }
        if (bodyPrefix) {
          if (!prefixApp) {
            throw forbiddenError('权限不足：该 API Token 未授权访问该应用（无法确定前缀对应应用）');
          }
          assertTokenAppAccess(req, prefixApp.id);
        }
        if (!appByDomain) {
          throw forbiddenError('权限不足：该 API Token 未授权访问该加速域名（无法确定应用）');
        }
        assertTokenAppAccess(req, appByDomain.id);
        if (matchedApp) assertTokenAppAccess(req, matchedApp.id);
      }
      // 站点/根域检查放在应用授权之后：受限令牌即使配置不完整也先得到明确的 403 授权错误
      const siteId = Number(config.esa.siteId);
      if (!siteId) {
        throw badRequest('请先选择 ESA 站点');
      }
      if (!rootDomain) {
        throw badRequest('未配置站点根域（esa.rootDomain），拒绝开启 ESA 加速域名');
      }
      if (!domain || !target) {
        throw badRequest('缺少域名或回源目标');
      }
      // 加速域名必须是配置根域下的单级 .cdn 子域（<前缀>.cdn.<root>）或托管应用的根域内自定义域名，
      // 拒绝通配符/多级/域外
      if (domain.includes('*')) {
        throw badRequest('加速域名不能为通配符域名');
      }
      if (target.includes('*')) {
        throw badRequest('回源目标不能为通配符域名');
      }
      if (domain === rootDomain || !domain.endsWith(`.${rootDomain}`)) {
        throw badRequest(`加速域名仅允许位于配置根域 ${rootDomain} 下`);
      }
      const managedCustomDomain =
        !!(
          appByDomain &&
          String(appByDomain.customDomain || '').trim() &&
          isCustomDomainManaged(appByDomain, config) &&
          normalizeDomain(appByDomain.customDomain) === domain
        );
      const relative = domain.slice(0, -(rootDomain.length + 1));
      const relativeParts = relative.split('.');
      const isCdnDomain =
        relativeParts.length === 2 &&
        relativeParts[1] === 'cdn' &&
        isSingleDomainLabel(relativeParts[0]);
      if (!isCdnDomain && !managedCustomDomain) {
        throw badRequest(`加速域名仅允许单级子域 <前缀>.cdn.${rootDomain} 或托管应用的自定义域名`);
      }
      const domainLabel = relativeParts[0];
      if (!DOMAIN_RE.test(target)) {
        throw badRequest('回源目标不是合法域名');
      }
      if (target === rootDomain || !target.endsWith(`.${rootDomain}`)) {
        throw badRequest(`回源目标仅允许位于配置根域 ${rootDomain} 下`);
      }
      // 回源目标必须与托管应用派生回源一致，或命中对应 Lucky 反代规则
      if (appByDomain) {
        const expectedTarget = normalizeDomain(nasDomainOf(appByDomain, config));
        if (!expectedTarget || target !== expectedTarget) {
          throw badRequest(
            `回源目标与应用 ${appByDomain.prefix || appByDomain.id || ''} 不匹配，应为 ${expectedTarget || '应用派生回源域名'}`,
          );
        }
      } else {
        if (!isCdnDomain) {
          throw badRequest('未找到与该加速域名对应的托管应用或 Lucky 规则');
        }
        let ruleDomains = new Set();
        try {
          const { rules } = await getLuckyRules(config);
          ruleDomains = collectRuleDomains(rules);
        } catch (error) {
          throw badRequest(`无法查询 Lucky 规则校验回源目标：${error && error.message ? error.message : String(error)}`);
        }
        const targetLabel = target.split('.')[0];
        if (!ruleDomains.has(target) || targetLabel !== domainLabel) {
          throw badRequest('回源目标未关联到对应的 Lucky 规则');
        }
      }
      const startedAt = Date.now();
      const actor = actorOf(req);
      const opTarget = { domain };
      let result;
      try {
        // B8：显式 remark 优先；未指定时按托管应用统一 EdgeLink 备注，保证后续 plan 收敛
        const remarkApp = appByDomain || matchedApp;
        const remark =
          String(body.remark || '').trim() || (remarkApp ? ddnsRemarkForApp(remarkApp) : '');
        result = await enableEsaDomain(config, domain, target, remark);
      } catch (error) {
        appendOperation({
          action: 'esa_enable_domain',
          target: opTarget,
          status: 'failed',
          durationMs: Date.now() - startedAt,
          summary: error && error.message ? error.message : String(error),
          steps: [],
          actor,
        });
        throw error;
      }
      // 推送两条服务端日志：ESA 加速域名状态、Lucky DDNS CNAME 状态
      pushServerLog(
        'ESA 加速域名',
        result.esa?.existed ? 'ok' : 'ok',
        result.esa?.existed ? `${domain} ESA 加速域名已存在` : `${domain} ESA 加速域名已创建 -> ${result.cnameTarget}`,
      );
      const ddns = result.ddns || {};
      if (ddns.error) {
        pushServerLog('Lucky DDNS CNAME', 'error', `${domain} Lucky DDNS CNAME 失败：${ddns.error}`);
      } else if (ddns.warning) {
        pushServerLog('Lucky DDNS CNAME', 'warn', `${domain} Lucky DDNS CNAME 跳过：${ddns.warning}`);
      } else if (ddns.added) {
        pushServerLog('Lucky DDNS CNAME', 'ok', `${domain} Lucky DDNS CNAME added -> ${result.cnameTarget}`);
      } else if (ddns.updated) {
        pushServerLog('Lucky DDNS CNAME', 'ok', `${domain} Lucky DDNS CNAME updated -> ${result.cnameTarget}`);
      } else {
        pushServerLog('Lucky DDNS CNAME', 'ok', `${domain} Lucky DDNS CNAME skipped（已存在且一致）`);
      }
      const partial = !!(ddns.error || (result.nasAaaa && result.nasAaaa.error));
      const steps = [
        {
          step: 'ESA 加速域名',
          status: 'ok',
          detail: result.esa?.existed
            ? `${domain} ESA 加速域名已存在`
            : `${domain} ESA 加速域名已创建 -> ${result.cnameTarget || ''}`,
        },
      ];
      if (ddns.error) {
        steps.push({ step: 'Lucky DDNS CNAME', status: 'error', detail: `${domain} Lucky DDNS CNAME 失败：${ddns.error}` });
      } else if (ddns.warning) {
        steps.push({ step: 'Lucky DDNS CNAME', status: 'warn', detail: `${domain} Lucky DDNS CNAME 跳过：${ddns.warning}` });
      } else if (ddns.added) {
        steps.push({ step: 'Lucky DDNS CNAME', status: 'ok', detail: `${domain} Lucky DDNS CNAME added -> ${result.cnameTarget}` });
      } else if (ddns.updated) {
        steps.push({ step: 'Lucky DDNS CNAME', status: 'ok', detail: `${domain} Lucky DDNS CNAME updated -> ${result.cnameTarget}` });
      } else {
        steps.push({ step: 'Lucky DDNS CNAME', status: 'ok', detail: `${domain} Lucky DDNS CNAME skipped（已存在且一致）` });
      }
      if (result.nasAaaa && result.nasAaaa.error) {
        steps.push({ step: 'Lucky DDNS nas AAAA', status: 'warn', detail: `${domain} ${result.nasAaaa.error}` });
      }
      appendOperation({
        action: 'esa_enable_domain',
        target: opTarget,
        status: partial ? 'partial' : 'ok',
        durationMs: Date.now() - startedAt,
        summary: `开启 ESA 域名 ${domain} -> ${target}`,
        steps,
        actor,
      });
      res.json({ ok: true, ...result });
    })),
  );

  // 编辑 ESA 加速域名记录（单条）：支持修改回源值/hostPolicy/proxied/ttl/sourceType/bizName
  // ?dryRun=1 返回预览（不真改）
  app.patch(
    '/api/esa/record/:recordId',
    asyncHandler(async (req, res) => withDeployLock(async () => {
      const config = readConfig();
      const recordId = Number(req.params.recordId);
      if (!Number.isInteger(recordId) || recordId <= 0) {
        throw new Error('缺少 recordId（recordId 必须是正整数）');
      }
      const dryRun = String(req.query.dryRun || '') === '1' || req.body?.dryRun === true;
      const body = req.body || {};
      // 允许的字段白名单 + 严格边界校验（拒绝 NaN/越界/非法枚举/空 value）
      const allowed = {};
      if ('value' in body) {
        const value = String(body.value).trim();
        if (!value) throw new Error('value 不能为空');
        allowed.data = { value };
      }
      if ('hostPolicy' in body) {
        const hostPolicy = String(body.hostPolicy || '');
        if (!['follow_origin_domain', 'follow_hostname', 'none'].includes(hostPolicy)) {
          throw new Error('hostPolicy 只能是 follow_origin_domain / follow_hostname / none');
        }
        allowed.hostPolicy = hostPolicy;
      }
      if ('proxied' in body) {
        const p = body.proxied;
        if (p !== true && p !== false && p !== 'true' && p !== 'false') {
          throw new Error('proxied 必须是 true/false');
        }
        allowed.proxied = p === true || p === 'true';
      }
      if ('ttl' in body) {
        const ttl = Number(body.ttl);
        // ESA 合法值：1（自动）或 30..86400 整数
        if (!Number.isInteger(ttl) || !(ttl === 1 || (ttl >= 30 && ttl <= 86400))) {
          throw new Error('ttl 必须是 1（自动）或 30~86400 的整数');
        }
        allowed.ttl = ttl;
      }
      if ('sourceType' in body) {
        const sourceType = String(body.sourceType || '');
        if (!['Domain', 'OSS', 'S3', 'LB', 'OP'].includes(sourceType)) {
          throw new Error('sourceType 只能是 Domain / OSS / S3 / LB / OP');
        }
        allowed.sourceType = sourceType;
      }
      if ('bizName' in body) {
        const bizName = String(body.bizName || '');
        if (!['web', 'video_image', 'api'].includes(bizName)) {
          throw new Error('bizName 只能是 web / video_image / api');
        }
        allowed.bizName = bizName;
      }
      if ('comment' in body) allowed.comment = String(body.comment);
      if (Object.keys(allowed).length === 0) {
        throw new Error('没有可编辑的字段（value/hostPolicy/proxied/ttl/sourceType/bizName/comment）');
      }
      allowed.recordId = recordId;
      // 先查当前值（用于返回 preview / 实际对比）
      const client = getEsaClient(config.esa);
      const siteId = Number(config.esa.siteId);
      if (!siteId) throw new Error('请先选择 ESA 站点');
      const currentList = await esaListDomains(client, siteId);
      const current = currentList.find((r) => Number(r.id) === recordId);
      if (!current) {
        if (isTokenAppRestricted(req)) {
          throw forbiddenError('权限不足：该 API Token 未授权访问该 ESA 记录（无法确定对应应用）');
        }
        return res.json({ ok: false, error: `未找到 recordId=${recordId} 对应的 ESA 记录`, dryRun });
      }
      if (isTokenAppRestricted(req)) {
        const explicitAppId =
          body.appId !== undefined && body.appId !== null ? String(body.appId).trim() : '';
        if (explicitAppId) {
          const explicitApp = (config.apps || []).find((app) => app.id === explicitAppId);
          if (!explicitApp) {
            throw forbiddenError('权限不足：该 API Token 未授权访问该应用（找不到目标应用）');
          }
          assertTokenAppAccess(req, explicitApp.id);
        }
        const recordApp = resolveAppByDomain(config, current.name);
        if (!recordApp) {
          throw forbiddenError('权限不足：该 API Token 未授权访问该 ESA 记录（无法确定应用）');
        }
        assertTokenAppAccess(req, recordApp.id);
      }
      // ESA 拒绝缺失 data 字段（CNAME 记录的 data.value 是回源地址，必须保留）
      if (!('data' in allowed) && current.value) {
        allowed.data = { value: current.value };
      }
      // CNAME 接入类型 ESA 强制 proxied=true；主动拒绝 false 避免报错 + 回滚
      if (current.type === 'CNAME' && 'proxied' in allowed && !allowed.proxied) {
        return res.json({
          ok: false,
          error: 'CNAME 接入类型 ESA 强制开启加速（proxied 必须为 true），无法关闭。如需彻底下线加速请删除该 ESA 记录（调用 DELETE /api/apps/:id?purge=1）',
          dryRun,
        });
      }
      const before = {
        recordId,
        name: current.name,
        type: current.type,
        value: current.value,
        recordCname: current.recordCname || '',
        proxied: !!current.proxied,
        hostPolicy: current.hostPolicy || '',
        ttl: current.ttl,
        sourceType: current.sourceType || '',
        bizName: current.bizName || '',
        comment: current.comment || '',
      };
      const after = {
        ...before,
        ...(allowed.data ? { value: allowed.data.value } : {}),
        ...('hostPolicy' in allowed ? { hostPolicy: allowed.hostPolicy } : {}),
        ...('proxied' in allowed ? { proxied: allowed.proxied } : {}),
        ...('ttl' in allowed ? { ttl: allowed.ttl } : {}),
        ...('sourceType' in allowed ? { sourceType: allowed.sourceType } : {}),
        ...('bizName' in allowed ? { bizName: allowed.bizName } : {}),
      };
      if (dryRun) {
        return res.json({
          ok: true,
          dryRun: true,
          before,
          after,
          message: 'dryRun 模式：以下变更将发生；不带 dryRun=1 才会真正执行',
        });
      }
      const startedAt = Date.now();
      const actor = actorOf(req);
      const opTarget = { recordId, domain: current.name || '' };
      const editableFields = ['value', 'hostPolicy', 'proxied', 'ttl', 'sourceType', 'bizName', 'comment'];
      const changedFields = Object.keys(body).filter((k) => editableFields.includes(k));
      let afterPut;
      try {
        const request = new UpdateRecordRequest(allowed);
        await client.updateRecord(request);
        // 重新拉取确认
        const refreshed = await esaListDomains(client, siteId);
        afterPut = refreshed.find((r) => Number(r.id) === recordId) || current;
      } catch (error) {
        appendOperation({
          action: 'esa_record_update',
          target: opTarget,
          status: 'failed',
          durationMs: Date.now() - startedAt,
          summary: error && error.message ? error.message : String(error),
          steps: [],
          actor,
        });
        throw error;
      }
      const changeText = changedFields.length > 0 ? changedFields.join(',') : '无字段变更';
      appendOperation({
        action: 'esa_record_update',
        target: opTarget,
        status: 'ok',
        durationMs: Date.now() - startedAt,
        summary: `编辑 ESA 记录 ${current.name || recordId}（${changeText}）`,
        steps: [],
        actor,
      });
      res.json({
        ok: true,
        before,
        after: {
          recordId,
          name: afterPut.name,
          type: afterPut.type,
          value: afterPut.value,
          recordCname: afterPut.recordCname || '',
          proxied: !!afterPut.proxied,
          hostPolicy: afterPut.hostPolicy || '',
          ttl: afterPut.ttl,
          sourceType: afterPut.sourceType || '',
          bizName: afterPut.bizName || '',
          comment: afterPut.comment || '',
        },
        message: 'ESA 记录已更新',
      });
    })),
  );

  // 删除单条 ESA 加速域名记录（保留应用，仅删加速域名）
  // ?purgeDdns=1 连带删除 Lucky DDNS 任务中对应的 .cdn CNAME 记录
  // ?dryRun=1 预览待删项
  app.delete(
    '/api/esa/record/:recordId',
    asyncHandler(async (req, res) => withDeployLock(async () => {
      const config = readConfig();
      const recordId = Number(req.params.recordId);
      if (!Number.isInteger(recordId) || recordId <= 0) {
        throw new Error('缺少 recordId（recordId 必须是正整数）');
      }
      const purgeDdns = String(req.query.purgeDdns || '') === '1';
      const dryRun = String(req.query.dryRun || '') === '1';
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      // 受限令牌显式传入 appId 时先校验授权，再访问 ESA
      if (isTokenAppRestricted(req) && body.appId !== undefined && body.appId !== null) {
        const explicitAppId = String(body.appId).trim();
        if (explicitAppId) {
          const explicitApp = (config.apps || []).find((app) => app.id === explicitAppId);
          if (!explicitApp) {
            throw forbiddenError('权限不足：该 API Token 未授权访问该应用（找不到目标应用）');
          }
          assertTokenAppAccess(req, explicitApp.id);
        }
      }

      const client = getEsaClient(config.esa);
      const siteId = Number(config.esa.siteId);
      if (!siteId) throw new Error('请先选择 ESA 站点');
      const currentList = await esaListDomains(client, siteId);
      const current = currentList.find((r) => Number(r.id) === recordId);
      if (!current) {
        if (isTokenAppRestricted(req)) {
          throw forbiddenError('权限不足：该 API Token 未授权访问该 ESA 记录（无法确定对应应用）');
        }
        return res.json({ ok: false, error: `未找到 recordId=${recordId} 对应的 ESA 记录`, dryRun });
      }
      if (isTokenAppRestricted(req)) {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const explicitAppId =
          body.appId !== undefined && body.appId !== null ? String(body.appId).trim() : '';
        if (explicitAppId) {
          const explicitApp = (config.apps || []).find((app) => app.id === explicitAppId);
          if (!explicitApp) {
            throw forbiddenError('权限不足：该 API Token 未授权访问该应用（找不到目标应用）');
          }
          assertTokenAppAccess(req, explicitApp.id);
        }
        const recordApp = resolveAppByDomain(config, current.name);
        if (!recordApp) {
          throw forbiddenError('权限不足：该 API Token 未授权访问该 ESA 记录（无法确定应用）');
        }
        assertTokenAppAccess(req, recordApp.id);
      }

      const plan = {
        recordId,
        name: current.name,
        type: current.type,
        value: current.value,
        recordCname: current.recordCname || '',
        purgeDdns,
      };

      // 关联的 DDNS CNAME 子域（如 aiusage.cdn）。dryRun 时无条件暴露给前端询问是否连带删除；
      // 实际连带删除只在 purgeDdns=1 时执行，且 ESA-only 语义只清 CNAME，绝不动 nas AAAA。
      let ddnsRoot = '';
      let ddnsTargets = [];
      if (current.name) {
        const currentName = normalizeDomain(current.name);
        const rootDomain = normalizeDomain(config.esa?.rootDomain || '');
        const matchedApp =
          (config.apps || []).find((a) => normalizeDomain(cdnDomainOf(a, config)) === currentName) || null;
        const customRaw = matchedApp ? String(matchedApp.customDomain || '').trim() : '';
        if (customRaw && isCustomDomainManaged(matchedApp, config)) {
          // 根域内 customDomain：CNAME 子域为相对根域部分
          ddnsRoot = rootDomain;
          const custom = normalizeDomain(customRaw);
          plan.ddnsSub =
            rootDomain && custom !== rootDomain && custom.endsWith(`.${rootDomain}`)
              ? custom.slice(0, -(rootDomain.length + 1))
              : null;
        } else if (customRaw) {
          // 域外 customDomain：不在根域 DNS 任务内，无 CNAME 子域可清理
          plan.ddnsSub = null;
        } else {
          const m = current.name.match(/^(.+)\.cdn\.(.+)$/);
          if (m) {
            ddnsRoot = normalizeDomain(m[2]);
            plan.ddnsSub = `${m[1]}.cdn`;
          } else {
            plan.ddnsSub = null;
          }
        }
      }
      if (purgeDdns && ddnsRoot && plan.ddnsSub) {
        ddnsTargets = [{ sub: plan.ddnsSub, type: 'CNAME' }];
      }

      if (dryRun) {
        return res.json({
          ok: true,
          dryRun: true,
          willRemove: plan,
          message: `dryRun 模式：将删除 ESA 加速域名 ${current.name}${ddnsTargets.length ? ` + DDNS CNAME ${ddnsTargets[0].sub}` : ''}；不带 dryRun=1 才会真正执行`,
        });
      }

      const startedAt = Date.now();
      const actor = actorOf(req);
      const opTarget = { recordId, domain: current.name || '', purgeDdns };
      const logs = [];
      let recorded = false;
      const recordEsaDelete = (status, summary) => {
        if (recorded) return;
        recorded = true;
        appendOperation({
          action: 'esa_record_delete',
          target: opTarget,
          status,
          durationMs: Date.now() - startedAt,
          summary,
          steps: logs,
          actor,
        });
      };
      // 先清理 DDNS，再删除 ESA：DDNS 失败则中止并保留 ESA 记录，
      // 原 recordId 仍可查得 → 同一请求重试即可补齐；ESA 删除失败同理可重试。
      let ddnsRemoved = 0;
      if (purgeDdns && ddnsTargets.length) {
        if (!(config.lucky.openToken || (config.lucky.account && config.lucky.password))) {
          return res.json({
            ok: false,
            deleted: false,
            error: '无法连带清理 DDNS：未配置 Lucky 凭据。ESA 记录已保留，配置凭据后可重试',
            purgeDdns,
            dryRun,
          });
        }
        try {
          const ddnsResult = await deleteDdnsRecords(config, ddnsRoot, ddnsTargets);
          ddnsRemoved = ddnsResult.count;
          logs.push({
            step: 'Lucky DDNS CNAME',
            status: ddnsResult.count ? 'ok' : 'warn',
            detail: ddnsResult.count ? `已删除 ${ddnsTargets[0].sub} CNAME` : `未找到 ${ddnsTargets[0].sub} 记录`,
          });
        } catch (error) {
          recordEsaDelete('failed', `DDNS 清理失败，ESA 记录已保留（可重试）: ${error.message}`);
          return res.json({
            ok: false,
            deleted: false,
            error: `DDNS 清理失败，ESA 记录已保留（可重试）: ${error.message}`,
            purgeDdns,
            dryRun,
            ddnsRemoved,
            logs,
          });
        }
      }

      let esaDeleted = false;
      try {
        // 按 recordId 删除并重试（避免按 name 重试时误删同名其他类型记录）
        const result = await disableEsaDomain(config, current.name, { recordId: current.id });
        esaDeleted = !!result.deleted;
        logs.push({
          step: 'ESA 加速域名',
          status: result.deleted ? 'ok' : 'warn',
          detail: result.deleted ? `已删除 ${current.name}` : `未删除 ${current.name}（${result.reason}）`,
        });
      } catch (error) {
        logs.push({ step: 'ESA 加速域名', status: 'error', detail: error.message });
      }

      for (const item of logs) pushServerLog(item.step, item.status, item.detail);
      const failed = logs.some((l) => l.status === 'error');
      const hasOk = logs.some((l) => l.status === 'ok');
      const failedText = failed
        ? `部分失败：${logs.filter((l) => l.status === 'error').map((l) => `${l.step}: ${l.detail}`).join('；')}`
        : undefined;
      const message = failed
        ? failedText
        : esaDeleted
          ? `已删除 ${current.name}${ddnsRemoved ? '（含 DDNS CNAME）' : ''}`
          : `未删除 ${current.name}（${(logs[0] || {}).detail || '未知原因'}）`;
      recordEsaDelete(
        failed ? (hasOk ? 'partial' : 'failed') : 'ok',
        `删除 ESA 记录 ${current.name}（purgeDdns=${purgeDdns ? '1' : '0'}，ddnsRemoved=${ddnsRemoved}）${failed ? '：部分失败' : ''}`,
      );
      res.json({
        ok: !failed,
        deleted: esaDeleted,
        purgeDdns,
        ddnsRemoved,
        logs,
        error: failedText,
        message,
      });
    })),
  );
}

module.exports = { register };
