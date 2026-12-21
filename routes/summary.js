// 总览统计：应用数 / Lucky 子规则 / ESA 域名 / DDNS / 证书
const { readConfig } = require('../lib/config');
const { getLuckyRules, isManagedProxyKey, luckyLogin, luckyRequest } = require('../lib/lucky');
const { getEsaClient, esaListDomains, esaListCertificates } = require('../lib/esa');
const { getLuckyDdnsTasks, hasNasDdnsRecords, parseSyncRecord } = require('../lib/ddns');
const { computeSummaryFromLists } = require('../lib/certs');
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
          if (summary.rootDomain) {
            // 证书职责：*.cdn.{root} 由外部程序签发后上传至 ESA，面板只检查 ESA 上是否存在覆盖它的证书；
            // *.nas.{root} 由 Lucky ACME 负责（见下方 luckyNasSsl），不在 ESA 上检查
            const target = `*.cdn.${summary.rootDomain}`.toLowerCase();
            summary.esaCdnCertificate = certs.some((c) =>
              Array.isArray(c.sans) && c.sans.some((s) => String(s).toLowerCase() === target),
            );
          }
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
          if (summary.rootDomain) {
            const target = `*.nas.${summary.rootDomain}`.toLowerCase();
            // 与 /api/lucky/ssl/nas-check 对齐：SAN + Remark 双匹配（v2.27.2 SAN 常空，靠 Remark 兜底）
            summary.luckyNasSsl = list.some((cert) => {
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
          }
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
