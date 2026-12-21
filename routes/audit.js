// 一致性巡检：面板配置 vs 实际 Lucky/ESA 状态 + 一键修复
const { readConfig } = require('../lib/config');
const {
  normalizeDomain,
  nasDomainOf,
  cdnDomainOf,
  nativeDomainOf,
  isCustomDomainManaged,
  validateLuckySelfReference,
} = require('../lib/normalize');
const { getLuckyRules, managedProxyKey, isManagedProxyKey, findGatewayRule, luckyLogin, luckyRequest } = require('../lib/lucky');
const { getEsaClient, esaListDomains } = require('../lib/esa');
const { getLuckyDdnsTasks, readRecordDetail } = require('../lib/ddns');
const { applyLucky, enableEsaDomain } = require('../lib/deploy');
const { pushServerLog } = require('../lib/logs');
const { asyncHandler } = require('../utils/http');
const { appendOperation, actorOf } = require('../lib/oplog');
const { authHasScope, sendForbidden } = require('../middleware/scopes');

function register(app) {
  // 一致性巡检：面板配置 vs 实际 Lucky/ESA 状态
  app.get(
    '/api/audit',
    asyncHandler(async (req, res) => {
      const config = readConfig();
      const rootDomain = String(config.esa?.rootDomain || '').toLowerCase();
      const issues = [];
      const summary = { apps: 0, luckyRules: 0, esaDomains: 0, checkedAt: new Date().toISOString() };

      summary.apps = (config.apps || []).length;

      // 1. Lucky 子规则对比
      try {
        const { rules } = await getLuckyRules(config);
        const allProxies = (rules || []).flatMap((r) => r.ProxyList || []);
        summary.luckyRules = allProxies.length;
        const luckyDomains = new Set(allProxies.map((p) => (p.Domains || [])[0]).filter(Boolean));
        for (const app of config.apps || []) {
          const native = nativeDomainOf(app, config);
          if (!native) continue;
          const proxy = allProxies.find((p) => (p.Domains || []).includes(native));
          if (!proxy) {
            issues.push({ type: 'lucky-missing', level: 'error', app: app.name, detail: `Lucky 缺少 ${native} 的反代子规则` });
          } else if (proxy.Enable !== (app.luckyEnabled !== false)) {
            issues.push({ type: 'lucky-enabled', level: 'warn', app: app.name, detail: `${native} 反代开关不一致（Lucky=${proxy.Enable}, 面板=${app.luckyEnabled !== false}）` });
          }
          // 认证一致性：面板用网页认证（WebAuth），Lucky 上 WebAuth 或 EnableBasicAuth 任一开启都算"开"
          const proxyAuthOn = proxy.WebAuth === true || (proxy.EnableBasicAuth === true && !!proxy.BasicAuthUser);
          const appAuthOn = app.webAuth === true;
          if (proxyAuthOn !== appAuthOn) {
            issues.push({
              type: 'lucky-auth-mismatch',
              level: 'warn',
              app: app.name,
              detail: `${native} 认证状态不一致（Lucky=${proxyAuthOn ? '开' : '关'}，面板=${appAuthOn ? '开' : '关'}）。请在面板重新点击「同步」或在 Lucky 后台手动调整`,
            });
          }
        }
        // lucky-prefix 专项：target 必须与 lucky.baseUrl host:port 一致，否则反代命中错误
        for (const app of config.apps || []) {
          if (app.prefix !== 'lucky') continue;
          try {
            validateLuckySelfReference(app, config);
          } catch (error) {
            issues.push({ type: 'lucky-self-misroute', level: 'error', app: app.name, detail: error.message });
          }
        }
        // 端口冲突扫描（跨所有 Lucky 规则）
        const portMap = new Map();
        for (const rule of rules || []) {
          const key = `${rule.ListenPort || '?'}/${rule.Network || '?'}`;
          if (!portMap.has(key)) portMap.set(key, []);
          portMap.get(key).push(rule.RuleName || '未命名');
        }
        for (const [key, names] of portMap) {
          if (names.length > 1) {
            issues.push({ type: 'port-conflict', level: 'warn', detail: `监听端口 ${key} 被多个规则占用：${[...new Set(names)].join('、')}` });
          }
        }
      } catch (error) {
        issues.push({ type: 'lucky-error', level: 'error', detail: `Lucky 读取失败：${error.message}` });
      }

      // 2. ESA 加速域名对比
      try {
        if (config.esa?.siteId) {
          const client = getEsaClient(config.esa);
          const domains = await esaListDomains(client, config.esa.siteId);
          summary.esaDomains = domains.length;
          const esaNames = new Set(domains.map((d) => d.name));
          for (const app of config.apps || []) {
            if (app.esaEnabled === false) continue;
            const cdn = cdnDomainOf(app, config).toLowerCase();
            if (!cdn) continue;
            if (!esaNames.has(cdn)) {
              issues.push({ type: 'esa-missing', level: 'error', app: app.name, detail: `ESA 缺少加速域名 ${cdn}` });
            }
          }
        } else {
          issues.push({ type: 'esa-not-configured', level: 'info', detail: '未选择 ESA 站点，跳过 ESA 对比' });
        }
      } catch (error) {
        issues.push({ type: 'esa-error', level: 'error', detail: `ESA 读取失败：${error.message}` });
      }

      // 3. Lucky DDNS CNAME 对比：ESA 域名已存在但 Lucky 任务里缺少对应的 .cdn CNAME
      try {
        if (config.lucky?.baseUrl && (config.lucky?.openToken || (config.lucky?.account && config.lucky?.password)) && rootDomain) {
          const tasks = await getLuckyDdnsTasks(config);
          const cdnCnameSet = new Set();
          for (const task of tasks || []) {
            for (const r of task.Records || []) {
              const d = readRecordDetail(r);
              if (d.type === 'CNAME' && d.subDomainName) {
                cdnCnameSet.add(d.subDomainName);
              }
            }
          }
          const root = String(rootDomain || '').toLowerCase();
          for (const app of config.apps || []) {
            if (app.esaEnabled === false) continue;
            const customRaw = String(app.customDomain || '').trim();
            let cdnSub = '';
            if (customRaw) {
              // 根域内 customDomain 的 CNAME 子域为相对根域部分；域外 customDomain 不做 CNAME 期望
              if (isCustomDomainManaged(app, config) && root) {
                const cdnHost = normalizeDomain(cdnDomainOf(app, config));
                cdnSub = cdnHost.endsWith(`.${root}`) ? cdnHost.slice(0, -(root.length + 1)) : '';
              }
            } else if (app.prefix) {
              cdnSub = `${app.prefix}.cdn`.toLowerCase();
            }
            if (!cdnSub) continue;
            if (!cdnCnameSet.has(cdnSub.toLowerCase())) {
              issues.push({
                type: 'lucky-cname-missing',
                level: 'warn',
                app: app.name,
                detail: `Lucky DDNS 缺少 ${cdnSub} 的 CNAME 记录`,
              });
            }
          }
        }
      } catch (error) {
        issues.push({ type: 'lucky-dns-error', level: 'warn', detail: `Lucky DDNS 读取失败：${error.message}` });
      }

      issues.sort((a, b) => (a.level === b.level ? 0 : a.level === 'error' ? -1 : 1));
      res.json({ ok: true, summary, issues });
    }),
  );

  // 一键修复巡检差异：重查差异后按应用补齐 Lucky 子规则 / ESA 加速域名 + 回源规则
  // purgeOrphans 默认 dryRun=1：返回将被删除的孤儿清单；要真删带 confirm="yes-i-am-sure"
  app.post(
    '/api/audit/fix',
    asyncHandler(async (req, res) => {
      const config = readConfig();
      const logs = [];
      const targetAppId = req.body?.appId || null;
      const purgeOrphans = !!req.body?.purgeOrphans;
      // 条件 admin：purgeOrphans 为真（含 dryRun 预演）才要求 admin；普通修复 ops 即可
      if (purgeOrphans && !authHasScope(req, 'admin')) {
        sendForbidden(res);
        return;
      }
      const purgeOrphansDryRun = purgeOrphans && req.body?.confirm !== 'yes-i-am-sure';
      const rootDomain = String(config.esa?.rootDomain || '').toLowerCase();
      const startedAt = Date.now();
      const actor = actorOf(req);
      const target = targetAppId || 'all';
      let recorded = false;
      const fixStatus = (fixedList, errorList, logList) => {
        const hasLogError = (logList || []).some((l) => l && l.status === 'error');
        const hasLogWarn = (logList || []).some((l) => l && l.status === 'warn');
        if ((!errorList || errorList.length === 0) && !hasLogError && !hasLogWarn) return 'ok';
        if (fixedList && fixedList.length > 0) return 'partial';
        return hasLogError || (errorList && errorList.length > 0) ? 'failed' : 'partial';
      };
      const recordFix = (status, summary) => {
        if (recorded) return;
        recorded = true;
        appendOperation({
          action: 'audit_fix',
          target,
          status,
          durationMs: Date.now() - startedAt,
          summary,
          steps: logs,
          actor,
        });
      };
      const failFix = (error) => {
        if (!purgeOrphansDryRun) {
          recordFix('failed', error && error.message ? error.message : String(error));
        }
      };
      let rules;
      try {
        const data = await getLuckyRules(config);
        rules = data.rules;
      } catch (error) {
        failFix(error);
        throw error;
      }
      const allProxies = (rules || []).flatMap((r) => r.ProxyList || []);
      // 收集面板 apps 期望的子规则 Key
      const managedKeys = new Set((config.apps || []).map((a) => managedProxyKey(a.id)));
      // 孤儿：Lucky 上存在但面板已已删除（无对应 app）的 lucky-esa-* 子规则
      const orphans = allProxies.filter((p) => isManagedProxyKey(p.Key) && !managedKeys.has(p.Key));
      // 只要处于 purgeOrphans 预演（未带 confirm），立即返回 dryRun，不继续执行任何普通修复
      if (purgeOrphansDryRun) {
        return res.json({
          ok: true,
          dryRun: true,
          willRemove: orphans.map((o) => ({ key: o.Key, domains: o.Domains, locations: o.Locations })),
          message:
            orphans.length > 0
              ? `dryRun 模式：${orphans.length} 条孤儿将被删除。要真删请带 confirm="yes-i-am-sure"`
              : 'dryRun 模式：未发现孤儿 Lucky 子规则，无变更。要真删请带 confirm="yes-i-am-sure"',
        });
      }
      if (purgeOrphans && orphans.length > 0) {
        // 找出 Lucky 主规则（带 ProxyList 的那条），从 ProxyList 里过滤掉孤儿，回写
        const gatewayRule = findGatewayRule(rules, config) || null;
        if (gatewayRule) {
          const orphanKeys = orphans.map((o) => o.Key);
          const before = gatewayRule.ProxyList.length;
          gatewayRule.ProxyList = gatewayRule.ProxyList.filter((p) => !orphanKeys.includes(p.Key));
          try {
            const { baseUrl, token } = await luckyLogin(config);
            await luckyRequest(baseUrl, token, 'PUT', `/api/webservice/rule/${gatewayRule.RuleKey}`, gatewayRule);
            logs.push({
              step: '孤儿 Lucky 子规则',
              status: 'ok',
              detail: `已删除 ${orphanKeys.length} 条孤儿（${before} → ${gatewayRule.ProxyList.length}）：${orphanKeys.join(', ')}`,
            });
          } catch (error) {
            logs.push({ step: '孤儿 Lucky 子规则', status: 'error', detail: error.message });
          }
        } else {
          logs.push({ step: '孤儿 Lucky 子规则', status: 'warn', detail: '未找到 Lucky 主规则，无法清理' });
        }
      }
      // 立即把 orphan 处理日志刷到服务端环形缓冲（fixable 为 0 时不会走到下面 pushServerLog）
      for (const item of logs) pushServerLog(item.step, item.status, item.detail);

      let esaNames = new Set();
      if (config.esa?.siteId) {
        try {
          const client = getEsaClient(config.esa);
          esaNames = new Set((await esaListDomains(client, config.esa.siteId)).map((d) => d.name));
        } catch (error) {
          failFix(error);
          throw error;
        }
      }
      // 收集 Lucky DDNS 已存在的 CNAME 子域；用于判断 lucky-cname-missing
      let luckyCdnCnameSet = new Set();
      if (config.lucky?.baseUrl && (config.lucky?.openToken || (config.lucky?.account && config.lucky?.password))) {
        try {
          const tasks = await getLuckyDdnsTasks(config);
          for (const task of tasks || []) {
            for (const r of task.Records || []) {
              const d = readRecordDetail(r);
              if (d.type === 'CNAME' && d.subDomainName) {
                luckyCdnCnameSet.add(d.subDomainName);
              }
            }
          }
        } catch {}
      }
      const fixable = [];
      const root = normalizeDomain(rootDomain);
      for (const app of config.apps || []) {
        if (targetAppId && app.id !== targetAppId) continue;
        const native = nativeDomainOf(app, config);
        const nas = nasDomainOf(app, config);
        const proxy = native ? allProxies.find((p) => (p.Domains || []).includes(native)) : null;
        const luckyNeedsFix = !!native && (!proxy || proxy.Enable !== (app.luckyEnabled !== false));
        const cdn = normalizeDomain(cdnDomainOf(app, config));
        const customRaw = String(app.customDomain || '').trim();
        let cdnSub = '';
        if (customRaw) {
          if (isCustomDomainManaged(app, config) && root && cdn.endsWith(`.${root}`)) {
            cdnSub = cdn.slice(0, -(root.length + 1)).toLowerCase();
          }
        } else if (app.prefix) {
          cdnSub = `${app.prefix}.cdn`.toLowerCase();
        }
        const esaEnabled = app.esaEnabled !== false && !!config.esa?.siteId && !!rootDomain && !!cdn;
        const esaMissing = esaEnabled && !esaNames.has(cdn);
        const cnameMissing = esaEnabled && !!cdnSub && !luckyCdnCnameSet.has(cdnSub);
        // 任何 ESA 维度（加速域名缺失 或 Lucky CNAME 缺失）都触发幂等 enableEsaDomain
        const esaNeedsFix = esaEnabled && (esaMissing || cnameMissing);
        if (luckyNeedsFix || esaNeedsFix) {
          fixable.push({ app, luckyNeedsFix, esaNeedsFix, esaMissing, cnameMissing });
        }
      }
      if (fixable.length === 0) {
        const orphanCleanupLog = logs.find((l) => l && l.step === '孤儿 Lucky 子规则' && l.status === 'ok');
        const cleanedOrphans = orphanCleanupLog ? orphans.length : 0;
        const message =
          cleanedOrphans > 0
            ? `已清理 ${cleanedOrphans} 条孤儿 Lucky 子规则，未发现其它可修复的差异`
            : '未发现可修复的差异';
        recordFix(fixStatus([], [], logs), message);
        return res.json({
          ok: true,
          fixed: [],
          errors: [],
          logs,
          cleanedOrphans,
          message,
        });
      }
      const fixed = [];
      const errors = [];
      for (const { app, luckyNeedsFix, esaNeedsFix } of fixable) {
        const label = app.name || app.prefix;
        try {
          if (luckyNeedsFix) {
            await applyLucky(config, logs, app.id);
          }
          if (esaNeedsFix) {
            const nas = nasDomainOf(app, config);
            const cdn = normalizeDomain(cdnDomainOf(app, config));
            const r = await enableEsaDomain(config, cdn, nas, `面板修复 ${label}`);
            const failureMessages = [];
            if (r.ddns && r.ddns.error) failureMessages.push(`Lucky DDNS CNAME：${r.ddns.error}`);
            if (r.nasAaaa && r.nasAaaa.error) failureMessages.push(`Lucky DDNS nas AAAA：${r.nasAaaa.error}`);
            if (failureMessages.length > 0) {
              const message = failureMessages.join('；');
              errors.push({ app: label, message });
              logs.push({ step: '修复 ESA', status: 'error', detail: `${label}: ${message}` });
              continue;
            }
            if (r.ddns && r.ddns.warning) {
              logs.push({ step: '修复 ESA', status: 'warn', detail: `${label}: ${r.ddns.warning}` });
              continue;
            }
            logs.push({ step: '修复 ESA', status: 'ok', detail: r.message });
          }
          fixed.push(label);
        } catch (error) {
          errors.push({ app: label, message: error.message });
          logs.push({ step: '修复', status: 'error', detail: `${label}: ${error.message}` });
        }
      }
      for (const item of logs) {
        pushServerLog(item.step, item.status, item.detail);
      }
      const message = fixed.length ? `已修复 ${fixed.join('、')}` : '修复未完成';
      recordFix(fixStatus(fixed, errors, logs), errors.length ? `${message}（${errors.length} 项失败）` : message);
      res.json({ ok: true, fixed, errors, logs, message });
    }),
  );
}

module.exports = { register };
