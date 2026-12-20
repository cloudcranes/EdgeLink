// 运行时状态：Lucky / ESA / 网关端口
const net = require('net');
const { GATEWAY_RULE_NAME, ESA_RULE_PREFIX } = require('../lib/constants');
const { readConfig } = require('../lib/config');
const { getLuckyRules, isManagedProxyKey } = require('../lib/lucky');
const { getEsaClient, esaListOriginRules, esaErrorMessage } = require('../lib/esa');
const { asyncHandler } = require('../utils/http');

// 本地 TCP 探测：仅在 Lucky 不可读时兜底（宿主机直跑面板时有效）。
// 注意 Docker 桥接部署时 127.0.0.1/::1 是容器自身，Lucky 网关监听在宿主机上，
// 探测必然失败，不能作为唯一依据。
function checkGatewayPort(config) {
  const port = Number(config.gateway.listenPort) || 8443;
  const listenIp = config.gateway.listenIp || '::';
  const hosts = listenIp === '::' ? ['::1', '127.0.0.1'] : listenIp === '0.0.0.0' ? ['127.0.0.1'] : [listenIp];
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    let index = 0;
    const tryNext = () => {
      if (index >= hosts.length) {
        finish({ listening: false, error: '无法连接本地回源端口' });
        return;
      }
      const socket = net.createConnection({ host: hosts[index], port }, () => {
        socket.destroy();
        finish({ listening: true });
      });
      socket.once('error', () => {
        socket.destroy();
        index += 1;
        tryNext();
      });
      socket.setTimeout(1200, () => {
        socket.destroy();
        index += 1;
        tryNext();
      });
    };
    tryNext();
  });
}

async function getRuntimeStatus(config) {
  const result = {
    lucky: { configured: false, ok: false, gatewayRule: false, managedProxies: 0 },
    esa: { configured: false, ok: false, managedRules: 0 },
    gateway: { listening: false, error: '' },
  };

  let gatewayRule = null;
  if (config.lucky.baseUrl && (config.lucky.openToken || (config.lucky.account && config.lucky.password))) {
    result.lucky.configured = true;
    try {
      const { rules } = await getLuckyRules(config);
      result.lucky.ok = true;
      gatewayRule = rules.find(
        (rule) =>
          rule.RuleName === GATEWAY_RULE_NAME ||
          Number(rule.ListenPort) === (Number(config.gateway.listenPort) || 8443),
      ) || null;
      result.lucky.gatewayRule = !!gatewayRule;
      result.lucky.managedProxies = gatewayRule
        ? gatewayRule.ProxyList.filter((proxy) => isManagedProxyKey(proxy.Key)).length
        : 0;
    } catch (error) {
      result.lucky.error = error.message;
    }
  } else {
    result.lucky.error = '未配置';
  }

  if (config.esa.accessKeyId && config.esa.accessKeySecret && config.esa.siteId) {
    result.esa.configured = true;
    try {
      const client = getEsaClient(config.esa);
      const rules = await esaListOriginRules(client, config.esa.siteId);
      result.esa.ok = true;
      result.esa.managedRules = rules.filter((rule) =>
        String(rule.ruleName || '').startsWith(ESA_RULE_PREFIX),
      ).length;
    } catch (error) {
      result.esa.error = esaErrorMessage(error);
    }
  } else {
    result.esa.error = config.esa.siteId ? '未配置' : '未选择站点';
  }

  // 回源端口由 Lucky 网关规则监听（面板常与 Lucky 分处容器/宿主机两个网络命名空间）：
  // Lucky 可读时以网关规则状态为准，不可读时才回退本地 TCP 探测。
  if (result.lucky.ok) {
    if (!gatewayRule) {
      result.gateway = { listening: false, error: 'Lucky 中未找到回源网关规则' };
    } else if (gatewayRule.Enable === false) {
      result.gateway = { listening: false, error: '回源网关规则未启用' };
    } else {
      result.gateway = { listening: true, error: '' };
    }
  } else {
    const portCheck = await checkGatewayPort(config);
    result.gateway = { ...result.gateway, ...portCheck };
  }
  return result;
}

function register(app) {
  app.get(
    '/api/status',
    asyncHandler(async (req, res) => {
      const status = await getRuntimeStatus(readConfig());
      res.json({ ok: true, status });
    }),
  );
}

module.exports = { register };
