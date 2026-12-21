// P2 ops-7：findGatewayRule 选择优先级（ruleKey > RuleName > listenPort）
// 以及 applyLucky 改用 findGatewayRule 后，端口回退选中自身不误判端口冲突。
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lucky-esa-p2-gateway-'));
process.env.LUCKY_ESA_CONFIG_PATH = path.join(tmpDir, 'config.json');

const lucky = require('../lib/lucky');
const { findGatewayRule } = lucky;
const { GATEWAY_RULE_NAME } = require('../lib/constants');
const { applyLucky } = require('../lib/deploy');

const realFetch = global.fetch;

after(() => {
  global.fetch = realFetch;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('ruleKey 优先：即使同名/同端口规则排在前面', () => {
  const rules = [
    { RuleKey: 'name-rule', RuleName: GATEWAY_RULE_NAME, ListenPort: 8443 },
    { RuleKey: 'port-rule', RuleName: '', ListenPort: 8443 },
    { RuleKey: 'wanted', RuleName: 'other', ListenPort: 9443 },
  ];
  const got = findGatewayRule(rules, { gateway: { ruleKey: 'wanted', listenPort: 8443 } });
  assert.equal(got.RuleKey, 'wanted');
});

test('ruleKey 缺失或找不到时按 RuleName', () => {
  const rules = [
    { RuleKey: 'port', RuleName: 'x', ListenPort: 8443 },
    { RuleKey: 'gw', RuleName: GATEWAY_RULE_NAME, ListenPort: 9443 },
  ];
  assert.equal(findGatewayRule(rules, { gateway: {} }).RuleKey, 'gw');
  assert.equal(findGatewayRule(rules, { gateway: { listenPort: 8443 } }).RuleKey, 'gw');
  assert.equal(findGatewayRule(rules, { gateway: { ruleKey: 'missing', listenPort: 8443 } }).RuleKey, 'gw');
  assert.equal(findGatewayRule(rules, { gateway: { ruleKey: '' } }).RuleKey, 'gw');
});

test('ruleKey/RuleName 都无时按 listenPort 匹配，缺省 8443', () => {
  const rules = [
    { RuleKey: 'p9443', RuleName: 'x', ListenPort: 9443 },
    { RuleKey: 'p8443', RuleName: 'y', ListenPort: 8443 },
  ];
  assert.equal(findGatewayRule(rules, { gateway: { listenPort: 9443 } }).RuleKey, 'p9443');
  assert.equal(findGatewayRule(rules, { gateway: { listenPort: '9443' } }).RuleKey, 'p9443');
  assert.equal(findGatewayRule(rules, { gateway: {} }).RuleKey, 'p8443');
  assert.equal(findGatewayRule(rules, { gateway: { listenPort: 0 } }).RuleKey, 'p8443');
});

test('找不到返回 null，rules 非数组按 [] 处理', () => {
  assert.equal(findGatewayRule([], { gateway: {} }), null);
  assert.equal(
    findGatewayRule([{ RuleKey: 'a', RuleName: 'x', ListenPort: 80 }], { gateway: { listenPort: 8443 } }),
    null,
  );
  assert.equal(findGatewayRule(null, { gateway: {} }), null);
  assert.equal(findGatewayRule(undefined, { gateway: {} }), null);
  assert.equal(findGatewayRule({}, { gateway: {} }), null);
});

test('applyLucky 端口回退选中的网关规则更新自身不误判端口冲突', async () => {
  lucky.clearLuckyTokenCache();
  const calls = [];
  global.fetch = async (url, options = {}) => {
    const u = new URL(String(url));
    const method = (options.method || 'GET').toUpperCase();
    calls.push({ path: u.pathname, method, body: options.body ? JSON.parse(options.body) : undefined });
    let payload = { ret: 0 };
    if (u.pathname === '/api/webservice/rules') {
      payload = {
        ret: 0,
        ruleList: [
          // 无 RuleKey、非网关规则名，仅靠 listenPort 回退选中（旧 clash 会把它误判为冲突）
          { RuleName: 'custom-gateway', ListenPort: 8443, ProxyList: [] },
        ],
      };
    }
    return { status: 200, text: async () => JSON.stringify(payload) };
  };
  try {
    const config = {
      lucky: {
        baseUrl: 'http://lucky.test:16601',
        pathPrefix: '',
        openToken: 'open-token',
        account: '',
        password: '',
        basicAuth: { users: [] },
      },
      gateway: {
        listenIp: '::',
        listenPort: 8443,
        originScheme: 'http',
        enableTls: false,
        ruleKey: '',
      },
      apps: [],
    };
    const logs = [];
    await applyLucky(config, logs, undefined);
    const put = calls.find((c) => c.method === 'PUT' && c.path.startsWith('/api/webservice/rule/'));
    assert.ok(put, '应按已有规则执行 PUT 更新');
    assert.equal(logs.some((l) => l.status === 'error'), false);
    assert.ok(logs.some((l) => l.step === 'Lucky 反向代理' && l.status === 'ok'));
  } finally {
    global.fetch = realFetch;
  }
});
