// Lucky 业务路由：规则 / 分组 / 子规则开关 / SSL / 连接测试
const { readConfig, mergeCandidateConfig } = require('../lib/config');
const { PROXY_KEY_PREFIX } = require('../lib/constants');
const {
  authHasScope,
  isTokenAppRestricted,
  assertTokenAppAccess,
} = require('../middleware/scopes');
const { luckyLogin, luckyRequest, getLuckyRules, isManagedProxyKey } = require('../lib/lucky');
const { withDeployLock } = require('../lib/deploy');
const { parseSyncRecord } = require('../lib/ddns');
const { asyncHandler } = require('../utils/http');
const { appendOperation, actorOf } = require('../lib/oplog');

function forbiddenError(message) {
  const error = new Error(message);
  error.status = 403;
  return error;
}

function register(app) {
  app.get(
    '/api/lucky/rules',
    asyncHandler(async (req, res) => {
      const config = readConfig();
      const { rules } = await getLuckyRules(config);
      const subRules = [];
      for (const rule of rules || []) {
        for (const proxy of rule.ProxyList || []) {
          subRules.push({
            key: proxy.Key,
            managed: isManagedProxyKey(proxy.Key),
            name: proxy.Remark,
            domains: proxy.Domains || [],
            locations: proxy.Locations || [],
            enabled: proxy.Enable !== false,
            enableBasicAuth: proxy.EnableBasicAuth === true,
            webAuth: proxy.WebAuth === true || (proxy.OtherParams && proxy.OtherParams.WebAuth === true),
            groupKey: proxy.GroupKey || '',
            ruleKey: rule.RuleKey,
            listenPort: rule.ListenPort,
          });
        }
      }
      res.json({ ok: true, rules: subRules });
    }),
  );

  // Lucky 分组列表：所有 group + 每个分组的子规则数
  app.get(
    '/api/lucky/groups',
    asyncHandler(async (req, res) => {
      const config = readConfig();
      const { baseUrl, token } = await luckyLogin(config);
      const data = await luckyRequest(baseUrl, token, 'GET', '/api/webservice/groups');
      const groups = data.list || data.groups || [];
      let counts = {};
      try {
        const c = await luckyRequest(baseUrl, token, 'GET', '/api/webservice/groups/subrulecount');
        counts = c.counts || c.data || {};
      } catch {
        counts = {};
      }
      res.json({ ok: true, groups, counts });
    }),
  );

  // Lucky 现存子规则开关（反代 Enable / 网页认证 BasicAuth）
  app.post(
    '/api/lucky/proxy/toggle',
    asyncHandler(async (req, res) => {
      const proxyKey = String(req.body.proxyKey || '');
      const field = String(req.body.field || '');
      const value = !!req.body.value;
      if (!proxyKey || !['luckyEnabled', 'webAuth'].includes(field)) {
        throw new Error('参数无效');
      }
      if (isTokenAppRestricted(req)) {
        // 受限令牌：按 body.appId 或托管子规则 Key 前缀解析目标应用，无法解析/未授权均 403
        const config = readConfig();
        const explicitAppId =
          req.body?.appId !== undefined && req.body?.appId !== null
            ? String(req.body.appId).trim()
            : '';
        if (explicitAppId) {
          const explicitApp = (config.apps || []).find((app) => app.id === explicitAppId);
          if (!explicitApp) {
            throw forbiddenError('权限不足：该 API Token 未授权访问该应用（找不到目标应用）');
          }
          assertTokenAppAccess(req, explicitApp.id);
        }
        let resolvedAppId = '';
        if (isManagedProxyKey(proxyKey)) {
          resolvedAppId = proxyKey.slice(PROXY_KEY_PREFIX.length);
        } else if (explicitAppId) {
          resolvedAppId = explicitAppId;
        }
        if (!resolvedAppId) {
          throw forbiddenError('权限不足：该 API Token 未授权访问该反代规则（无法确定应用）');
        }
        const resolvedApp = (config.apps || []).find((app) => app.id === resolvedAppId);
        if (!resolvedApp) {
          throw forbiddenError('权限不足：该 API Token 未授权访问该反代规则（找不到对应应用）');
        }
        assertTokenAppAccess(req, resolvedApp.id);
      }
      const startedAt = Date.now();
      const actor = actorOf(req);
      const opTarget = { proxyKey };
      let recorded = false;
      const toggleSummary = `切换 Lucky 子规则 ${proxyKey}（field=${field}，value=${value}）`;
      const recordToggle = (status, summary) => {
        if (recorded) return;
        recorded = true;
        appendOperation({
          action: 'lucky_proxy_toggle',
          target: opTarget,
          status,
          durationMs: Date.now() - startedAt,
          summary,
          steps: [],
          actor,
        });
      };
      // 与部署/删除/巡检共用远端读改写锁，持锁后重新拉取规则再改单个子规则
      await withDeployLock(async () => {
        const config = readConfig();
        const { baseUrl, token, rules } = await getLuckyRules(config);
        const rule = (rules || []).find((r) =>
          (r.ProxyList || []).some((p) => p.Key === proxyKey),
        );
        if (!rule) throw new Error('未找到该子规则');
        const proxy = rule.ProxyList.find((p) => p.Key === proxyKey);
        if (field === 'luckyEnabled') {
          proxy.Enable = value;
        } else {
          // 网页认证（WebAuth）：浏览器走 Lucky 内置登录页，非浏览器回退 BasicAuth。
          // 用户要求"认证用网页认证不用 basic"：开启时写 WebAuth=true + BasicAuthUserList，
          // 关闭时清掉 WebAuth + 认证信息，EnableBasicAuth 始终为 false。
          const ba = config.lucky && config.lucky.basicAuth;
          const users = (ba && ba.users) || [];
          const first = users[0] || {};
          proxy.WebAuth = value;
          if (!proxy.OtherParams) proxy.OtherParams = {};
          proxy.OtherParams.WebAuth = value;
          proxy.EnableBasicAuth = false;
          proxy.BasicAuthUser = value ? (first.username || '') : '';
          proxy.BasicAuthPasswd = value ? (first.password || '') : '';
          proxy.BasicAuthUserList = value
            ? users.map((u) => (u.username || '') + ':' + (u.password || '')).filter((l) => l !== ':').join('\n')
            : '';
          // 定制模式高级开关：Lucky UI 从顶层读取，确保新创建/更新子规则带上
          if (proxy.EasyLucky === undefined) proxy.EasyLucky = true;
          if (proxy.AutoProxyLocation === undefined) proxy.AutoProxyLocation = true;
          if (proxy.EnableAccessLog === undefined) proxy.EnableAccessLog = true;
        }
        try {
          try {
            // Lucky 的 PUT /api/webservice/rule/{ruleKey} 期望整个主规则对象（含 RuleKey/DefaultProxy/ProxyList），
            // 不能只 PUT 单个子规则 proxy，否则 Lucky 返回 500。
            await luckyRequest(baseUrl, token, 'PUT', '/api/webservice/rule/' + rule.RuleKey, rule);
          } catch (error) {
            // 部分 Lucky 版本对未知字段严格返回 500，但实际已落盘——回读校验
            const refreshed = await luckyRequest(baseUrl, token, 'GET', '/api/webservice/rules');
            const recheck = (refreshed.ruleList || refreshed.list || []).flatMap((r) => r.ProxyList || []).find((p) => p.Key === proxyKey);
            const gotValue = field === 'luckyEnabled' ? recheck?.Enable : recheck?.WebAuth === true;
            const wantValue = field === 'luckyEnabled' ? value : value;
            if (gotValue === wantValue) {
              // 已落盘，500 是 Lucky 对 PUT 中未知字段的抱怨；放行
              recordToggle('ok', `${toggleSummary}（Lucky 忽略部分字段警告，已生效）`);
              res.json({ ok: true, message: (field === 'luckyEnabled' ? '反代' : '网页认证') + (value ? '已开启' : '已关闭') + '（Lucky 忽略部分字段警告，已生效）' });
              return;
            }
            throw error;
          }
          recordToggle('ok', toggleSummary);
          res.json({ ok: true, message: (field === 'luckyEnabled' ? '反代' : '网页认证') + (value ? '已开启' : '已关闭') });
        } catch (error) {
          recordToggle('failed', error && error.message ? error.message : String(error));
          throw error;
        }
      });
    }),
  );

  app.get(
    '/api/lucky/ssl',
    asyncHandler(async (req, res) => {
      const config = readConfig();
      const { baseUrl, token } = await luckyLogin(config);
      const data = await luckyRequest(baseUrl, token, 'GET', '/api/ssl');
      const list = data.list || [];
      const parsed = list.map((cert) => {
        const ext = parseSyncRecord(cert.ExtParams) || {};
        const info = parseSyncRecord(cert.CertsInfo) || {};
        const sansFromExt = ext.SubDomainList || [];
        const sansFromInfo = info.SAN ? [info.SAN] : [];
        return {
          key: cert.Key,
          remark: cert.Remark,
          enable: cert.Enable !== false,
          addFrom: cert.AddFrom,
          san: sansFromExt.length ? sansFromExt : sansFromInfo,
          notBefore: info.NotBeforeTime || cert.NotBeforeTime,
          notAfter: info.NotAfterTime || cert.NotAfterTime,
          acmeDomains: ext.acmeDomains || [],
          acmeDNS: ext.acmeDNSServer,
          acmeRunning: cert.ACMEing === true,
        };
      });
      res.json({ ok: true, certificates: parsed });
    }),
  );

  app.get(
    '/api/lucky/ssl/nas-check',
    asyncHandler(async (req, res) => {
      const config = readConfig();
      const rootDomain = String(req.query.rootDomain || config.esa?.rootDomain || '').trim().toLowerCase();
      if (!rootDomain) {
        throw new Error('缺少站点根域');
      }
      const { baseUrl, token } = await luckyLogin(config);
      const data = await luckyRequest(baseUrl, token, 'GET', '/api/ssl');
      const list = data.list || [];
      const target = `*.nas.${rootDomain}`;
      // 同时按 SAN 字符串、证书 Remark、acmeDomains 三处匹配（SAN 字段在 v2.27.2 经常为空，靠 Remark 兜底）
      const found = list.find((cert) => {
        const ext = parseSyncRecord(cert.ExtParams) || {};
        const info = parseSyncRecord(cert.CertsInfo) || {};
        const sans = [
          ...(ext.SubDomainList || []),
          ...(info.SAN ? [info.SAN] : []),
          ...(ext.acmeDomains || []),
        ];
        if (sans.some((s) => String(s).toLowerCase() === target)) return true;
        if (String(cert.Remark || '').toLowerCase() === target) return true;
        return false;
      });
      if (!found) {
        return res.json({
          ok: true,
          exists: false,
          target,
          message: `未找到 ${target} 的 SSL 证书，请到 Lucky 后台申请 ACME 证书（AddFrom=acme，SAN 包含 ${target}，DNS 验证选 alidns）`,
        });
      }
      const ext = parseSyncRecord(found.ExtParams) || {};
      const info = parseSyncRecord(found.CertsInfo) || {};
      return res.json({
        ok: true,
        exists: true,
        target,
        certificate: {
          key: found.Key,
          remark: found.Remark,
          notAfter: info.NotAfterTime || found.NotAfterTime,
          san: ext.SubDomainList || (info.SAN ? [info.SAN] : []),
          acmeDNS: ext.acmeDNSServer,
        },
      });
    }),
  );

  app.post(
    '/api/lucky/test',
    asyncHandler(async (req, res) => {
      const current = readConfig();
      // 前端 api.testLucky(config) 发送 { config }，需优先解包候选配置；
      // 非 admin 的候选配置不得覆盖已保存的 baseUrl/openToken/账号口令等敏感字段（A1）
      const candidate = mergeCandidateConfig(current, req.body?.config || req.body || {}, {
        allowPrivileged: authHasScope(req, 'admin'),
      });
      await luckyLogin(candidate);
      res.json({ ok: true });
    }),
  );
}

module.exports = { register };
