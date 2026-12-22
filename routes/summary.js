// 总览统计：应用数 / Lucky 子规则 / ESA 域名 / DDNS / 证书
const { readConfig } = require('../lib/config');
const { getLuckyRules, isManagedProxyKey, luckyLogin, luckyRequest } = require('../lib/lucky');
const { getEsaClient, esaListDomains, esaListCertificates } = require('../lib/esa');
const { getLuckyDdnsTasks, hasNasDdnsRecords } = require('../lib/ddns');
const {
  computeSummaryFromLists,
  collectCertTargets,
  matchEsaCert,
  matchLuckyCert,
} = require('../lib/certs');
const { activeAlertCount } = require('../lib/alerts');
const { asyncHandler } = require('../utils/http');

function register(app) {
  app.get(
    '/api/summary',
    asyncHandler(async (req, res) => {
      const config = readConfig();
      // 采集成功时保留原始列表，供证书到期汇总复用（失败/未配置保持 null）
      let esaCertsForCerts = null;
      let luckyListForCerts = null;
      const summary = {
        apps: (config.apps || []).length,
        luckySubRules: 0,
        luckyPanelProxies: 0,
        esaDomains: 0,
        esaPanelDomains: 0,
        luckyDdnsTasks: 0,
        luckyDdnsNasTask: false,
        luckySsl: 0,
        luckyNasSsl: false,
        esaCertificates: 0,
        esaCdnCertificate: false,
        // 真实 Lucky 连通性：ok=true 表示规则接口可读；configured.lucky=false 时保持 {ok:false,error:''}（前端显示 —）
        lucky: { ok: false, error: '' },
        rootDomain: config.esa?.rootDomain || '',
        configured: {
          lucky: !!config.lucky?.baseUrl && (!!config.lucky?.openToken || !!(config.lucky?.account && config.lucky?.password)),
          esa: !!config.esa?.accessKeyId && !!config.esa?.accessKeySecret && !!config.esa?.siteId,
        },
      };
      try {
        if (summary.configured.lucky) {
          const { rules } = await getLuckyRules(config);
          const allProxies = (rules || []).flatMap((r) => r.ProxyList || []);
          summary.luckySubRules = allProxies.length;
          summary.luckyPanelProxies = allProxies.filter((p) => isManagedProxyKey(p.Key)).length;
          summary.lucky.ok = true;
        }
      } catch (error) {
        summary.lucky.error = (error && error.message) || String(error);
      }
      // 直接复用现有 ESA 域名获取
      try {
        if (config.esa?.siteId) {
          const client = getEsaClient(config.esa);
          const domains = await esaListDomains(client, config.esa.siteId);
          summary.esaDomains = domains.length;
          summary.esaPanelDomains = domains.filter((d) => d.name && d.name.endsWith('.cdn.' + summary.rootDomain)).length;
          const certs = await esaListCertificates(client, config.esa.siteId, '');
          summary.esaCertificates = certs.length;
          esaCertsForCerts = certs;
          // 证书职责：ESA 侧按每应用真实前端主机（frontHostsOf，含 customDomain）判定覆盖；
          // *.nas.{root} 由 Lucky ACME 负责（见下方 luckyNasSsl），不在 ESA 上检查
          const esaHosts = collectCertTargets(config).esa.filter(Boolean);
          const nowMs = Date.now();
          summary.esaCdnCertificate =
            esaHosts.length > 0 &&
            esaHosts.every((host) => matchEsaCert(certs, host, nowMs).matched);
        }
      } catch {}
      try {
        const tasks = await getLuckyDdnsTasks(config);
        summary.luckyDdnsTasks = tasks.length;
        summary.luckyDdnsNasTask = hasNasDdnsRecords(tasks, summary.rootDomain);
      } catch {}
      try {
        if (config.lucky?.baseUrl && (config.lucky?.openToken || (config.lucky?.account && config.lucky?.password))) {
          const { baseUrl, token } = await luckyLogin(config);
          const data = await luckyRequest(baseUrl, token, 'GET', '/api/ssl');
          const list = data.list || [];
          luckyListForCerts = list;
          summary.luckySsl = list.length;
          // 与证书监控一致：按具体 nas 主机做 SAN/Remark 覆盖匹配（通配 *.nas 覆盖单级）
          const luckyHosts = collectCertTargets(config).lucky.filter(Boolean);
          const nowMs = Date.now();
          summary.luckyNasSsl =
            luckyHosts.length > 0 &&
            luckyHosts.every((host) => matchLuckyCert(list, host, nowMs).matched);
        }
      } catch {}
      summary.certs = computeSummaryFromLists(esaCertsForCerts, luckyListForCerts, config, Date.now());
      try {
        summary.alerts = { active: activeAlertCount() };
      } catch {
        summary.alerts = { active: 0 };
      }
      res.json({ ok: true, summary });
    }),
  );
}

module.exports = { register };
