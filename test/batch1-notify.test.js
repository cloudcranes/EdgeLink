// feature-ops-2 主动通知渠道（Webhook/Bark/Telegram/ServerChan）离线回归。
// 覆盖：
// 1) 配置：默认值、sanitizeConfig 掩码 url/token、mergeConfig MASK 回填/缺 id/事件过滤/trim/布尔严格化；
// 2) 通知模块：isSafeTarget 私网拦截、channelTargetUrl、validateChannel、4 种渠道请求形状、
//    emit 开关/订阅过滤/冷却/串行/失败记录；
// 3) HTTP：POST /api/notify/test 指定渠道/全部启用渠道/未知渠道/失败响应不泄露敏感信息；
// 4) 前端：notify-ui.js render/gather/添加/删除/测试按钮，以及 index.html 关键节点。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch 仅 mock 通知目标地址（测试服务器自身 HTTP 请求走真实 fetch）。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch1-notify-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

// 配置 API 路由（照抄 test/p2-core-routes.test.js 顶部常量写法）
const CONFIG_API = '/api/config';

// ---- 最小阿里云 SDK mock（server.js 加载时使用） ----
class MockReq {
  constructor(opts = {}) {
    Object.assign(this, opts);
  }
}

class MockEsaClient {
  async listSites() {
    return { body: { sites: [] } };
  }
  async listOriginRules() {
    return { body: { configs: [] } };
  }
  async listRecords() {
    return { body: { records: [] } };
  }
  async listCertificates() {
    return { body: { result: [] } };
  }
  async createRecord() {
    return { body: {} };
  }
  async updateRecord() {
    return { body: {} };
  }
  async deleteRecord() {
    return { body: {} };
  }
}

class MockAlidnsClient {
  async describeDomainRecords() {
    return { body: { domainRecords: { record: [] } } };
  }
  async deleteDomainRecord() {
    return { body: {} };
  }
}

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@alicloud/esa20240910') {
    return {
      default: MockEsaClient,
      ListSitesRequest: MockReq,
      ListOriginRulesRequest: MockReq,
      ListRecordsRequest: MockReq,
      ListCertificatesRequest: MockReq,
      CreateRecordRequest: MockReq,
      UpdateRecordRequest: MockReq,
      DeleteRecordRequest: MockReq,
    };
  }
  if (request === '@alicloud/alidns20150109') {
    return {
      default: MockAlidnsClient,
      DescribeDomainRecordsRequest: MockReq,
      DeleteDomainRecordRequest: MockReq,
    };
  }
  return origLoad.apply(this, arguments);
};

const server = require('../server.js');
const { MASK } = require('../lib/constants');
const {
  CONFIG_PATH,
  defaultConfig,
  mergeConfig,
  sanitizeConfig,
} = require('../lib/config');
const {
  NOTIFY_EVENTS,
  STATE_FILE,
  isSafeTarget,
  channelTargetUrl,
  validateChannel,
  emit,
  clearNotificationState,
} = require('../lib/notify');
const { OPS_FILE, clearOperations } = require('../lib/oplog');
const logStore = require('../lib/logs');
const { _resetAuthRateLimit } = require('../middleware/auth');

// ---- 通知目标 fetch mock：测试服务器自身请求走真实 fetch ----
const notifyCalls = [];
let notifyResponder = null;
let httpServer = null;
let baseUrl = '';
const realFetch = global.fetch;
const cleanupDirs = [tmpDir];

function okResponse() {
  return { ok: true, status: 200, text: async () => '{}' };
}

async function mockFetch(url, opts = {}) {
  const u = new URL(String(url));
  if (baseUrl && u.origin === new URL(baseUrl).origin) {
    return realFetch(url, opts);
  }
  const method = (opts.method || 'GET').toUpperCase();
  let body;
  if (opts.body !== undefined) {
    try {
      body = JSON.parse(opts.body);
    } catch {
      body = opts.body;
    }
  }
  const call = { url: String(url), method, headers: opts.headers || {}, body, signal: opts.signal };
  notifyCalls.push(call);
  if (notifyResponder) return notifyResponder(call);
  return okResponse();
}

before(async () => {
  global.fetch = mockFetch;
  await new Promise((resolve) => {
    httpServer = server.app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  _resetAuthRateLimit();
  global.fetch = realFetch;
  Module._load = origLoad;
  if (httpServer) {
    await new Promise((resolve) => {
      httpServer.close(resolve);
      if (typeof httpServer.closeAllConnections === 'function') {
        httpServer.closeAllConnections();
      }
    });
  }
  for (const dir of cleanupDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理临时目录失败不影响测试结果
    }
  }
});

beforeEach(() => {
  _resetAuthRateLimit();
  notifyCalls.length = 0;
  notifyResponder = null;
  clearNotificationState();
  clearOperations();
  logStore.getServerLogs().length = 0;
  fs.writeFileSync(CFG, JSON.stringify(defaultConfig(), null, 2), 'utf8');
});

afterEach(() => {
  _resetAuthRateLimit();
  logStore.getServerLogs().length = 0;
});

const http = (url, opts = {}) =>
  realFetch(`${baseUrl}${url}`, opts).then(async (r) => {
    const text = await r.text();
    let data = {};
    try {
      data = JSON.parse(text);
    } catch {
      data = {};
    }
    return { status: r.status, headers: r.headers, data, text };
  });

function writeConfigWithNotifications(notifications) {
  const cfg = defaultConfig();
  cfg.notifications = notifications;
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function baseNotifyConfig() {
  const cfg = defaultConfig();
  cfg.notifications = {
    enabled: true,
    cooldownSec: 120,
    allowPrivateTargets: true,
    channels: [
      {
        id: 'ch-hook',
        type: 'webhook',
        name: '旧钩子',
        url: 'http://203.0.113.10/hook',
        token: 'hook-token',
        chatId: '',
        events: ['app_down'],
        enabled: true,
      },
      {
        id: 'ch-tg',
        type: 'telegram',
        name: 'TG',
        url: '',
        token: 'tg-token',
        chatId: '111',
        events: ['deploy_failed'],
        enabled: true,
      },
    ],
  };
  return cfg;
}

// ======================== 1. 配置层 ========================

test('config：默认 notifications 关闭、冷却 300 秒、禁止内网目标、渠道为空', () => {
  const n = defaultConfig().notifications;
  assert.deepEqual(n, { enabled: false, cooldownSec: 300, allowPrivateTargets: false, channels: [] });
});

test('config：sanitizeConfig 掩码渠道 url/token 且不修改原配置', () => {
  const cfg = defaultConfig();
  const hookUrl = 'http://203.0.113.10/hook';
  const barkToken = 'bark-secret-token';
  cfg.notifications = {
    enabled: true,
    cooldownSec: 60,
    allowPrivateTargets: true,
    channels: [
      {
        id: 'ch-hook',
        type: 'webhook',
        name: '钩子',
        url: hookUrl,
        token: '',
        chatId: '',
        events: ['app_down'],
        enabled: true,
      },
      {
        id: 'ch-bark',
        type: 'bark',
        name: 'Bark',
        url: '',
        token: barkToken,
        chatId: '',
        events: [],
        enabled: true,
      },
    ],
  };
  const sanitized = sanitizeConfig(cfg);
  assert.equal(sanitized.notifications.enabled, true);
  assert.equal(sanitized.notifications.cooldownSec, 60);
  assert.equal(sanitized.notifications.allowPrivateTargets, true);
  assert.equal(sanitized.notifications.channels[0].url, MASK);
  assert.equal(sanitized.notifications.channels[0].token, '');
  assert.equal(sanitized.notifications.channels[0].name, '钩子');
  assert.deepEqual(sanitized.notifications.channels[0].events, ['app_down']);
  assert.equal(sanitized.notifications.channels[1].url, '');
  assert.equal(sanitized.notifications.channels[1].token, MASK);
  assert.ok(!JSON.stringify(sanitized).includes(hookUrl), '脱敏结果不得包含 url 原文');
  assert.ok(!JSON.stringify(sanitized).includes(barkToken), '脱敏结果不得包含 token 原文');
  assert.equal(cfg.notifications.channels[0].url, hookUrl, '不得修改入参');
  assert.equal(cfg.notifications.channels[1].token, barkToken, '不得修改入参');
});

test('config：mergeConfig 收到 MASK 按 id 回填旧 url/token，过滤未知事件，不落字面 MASK', () => {
  const existing = baseNotifyConfig();
  const merged = mergeConfig(existing, {
    notifications: {
      enabled: true,
      cooldownSec: 45,
      allowPrivateTargets: false,
      channels: [
        {
          id: 'ch-hook',
          type: 'webhook',
          name: '新钩子',
          url: MASK,
          token: MASK,
          chatId: '',
          events: ['app_up', 'unknown_event'],
          enabled: true,
          extra: 'drop-me',
        },
        {
          id: 'ch-tg',
          type: 'telegram',
          name: 'TG',
          url: '',
          token: MASK,
          chatId: '222',
          events: [],
          enabled: false,
        },
        {
          id: 'ch-new',
          type: 'bark',
          name: '新 Bark',
          url: MASK,
          token: MASK,
          chatId: '',
          events: ['cert_expiring'],
          enabled: true,
        },
      ],
    },
  });
  const n = merged.notifications;
  assert.equal(n.enabled, true);
  assert.equal(n.cooldownSec, 45);
  assert.equal(n.allowPrivateTargets, false);

  const hook = n.channels.find((c) => c.id === 'ch-hook');
  assert.equal(hook.url, 'http://203.0.113.10/hook');
  assert.equal(hook.token, 'hook-token');
  assert.equal(hook.name, '新钩子');
  assert.deepEqual(hook.events, ['app_up']);
  assert.equal('extra' in hook, false, '非白名单字段应丢弃');

  const tg = n.channels.find((c) => c.id === 'ch-tg');
  assert.equal(tg.token, 'tg-token');
  assert.equal(tg.chatId, '222');
  assert.equal(tg.enabled, false);
  assert.deepEqual(tg.events, []);

  const fresh = n.channels.find((c) => c.id === 'ch-new');
  assert.equal(fresh.url, '', '找不到同 id 旧渠道时 url 置空串');
  assert.equal(fresh.token, '', '找不到同 id 旧渠道时 token 置空串');
  assert.ok(!JSON.stringify(n).includes(MASK), '合并结果不得保存字面 MASK');
  assert.equal(existing.notifications.channels[0].name, '旧钩子', '不得修改入参');
});

test('config：mergeConfig 缺 id 自动生成、未知类型保留、trim、布尔严格化与默认值保留', () => {
  const existing = baseNotifyConfig();
  const merged = mergeConfig(existing, {
    notifications: {
      enabled: 'true',
      cooldownSec: 'not-a-number',
      allowPrivateTargets: 1,
      channels: [
        {
          type: 'custom-provider',
          name: '  自定义  ',
          url: '  http://203.0.113.20/x  ',
          token: '  tok  ',
          chatId: '  123  ',
          events: ['app_down', 42, 'bogus'],
          enabled: true,
        },
      ],
    },
  });
  const n = merged.notifications;
  assert.equal(n.enabled, false, 'enabled 严格布尔化');
  assert.equal(n.allowPrivateTargets, false, 'allowPrivateTargets 严格布尔化');
  assert.equal(n.cooldownSec, 300, '非法冷却时间兜底 300');
  assert.equal(n.channels.length, 1);
  const ch = n.channels[0];
  assert.match(ch.id, /^ch-[0-9a-f]{8}$/);
  assert.equal(ch.type, 'custom-provider', '未知类型保留原字符串，发送时拒绝');
  assert.equal(ch.name, '自定义');
  assert.equal(ch.url, 'http://203.0.113.20/x');
  assert.equal(ch.token, 'tok');
  assert.equal(ch.chatId, '123');
  assert.deepEqual(ch.events, ['app_down']);
  assert.equal(ch.enabled, true);
  assert.deepEqual(Object.keys(ch).sort(), ['chatId', 'enabled', 'events', 'id', 'name', 'token', 'type', 'url']);
  assert.equal(validateChannel(ch, merged).ok, false, '未知类型在 validateChannel 被拒绝');

  // 未提供 notifications 时保留 base 原值
  const kept = mergeConfig(existing, { esa: { rootDomain: 'keep.top' } });
  assert.deepEqual(kept.notifications, existing.notifications);
  assert.equal(kept.esa.rootDomain, 'keep.top');

  // 仅部分字段时浅合并，其余保留 base
  const partial = mergeConfig(existing, { notifications: { cooldownSec: 10 } });
  assert.equal(partial.notifications.enabled, true);
  assert.equal(partial.notifications.allowPrivateTargets, true);
  assert.equal(partial.notifications.cooldownSec, 10);
  assert.deepEqual(partial.notifications.channels, existing.notifications.channels);

  // 渠道数组非数组时不应破坏 base 渠道
  const badChannels = mergeConfig(existing, { notifications: { channels: 'not-an-array' } });
  assert.deepEqual(badChannels.notifications.channels, existing.notifications.channels);
});

test('HTTP：POST 配置 API 回传掩码通知渠道时按 id 恢复旧 url/token，磁盘不保存 MASK', async () => {
  fs.writeFileSync(CFG, JSON.stringify(baseNotifyConfig(), null, 2), 'utf8');
  const got = await http(CONFIG_API);
  assert.equal(got.status, 200);
  assert.equal(got.data.ok, true);
  const sanitized = got.data.config;
  const hookMasked = sanitized.notifications.channels.find((c) => c.id === 'ch-hook');
  assert.equal(hookMasked.url, MASK);
  assert.equal(hookMasked.token, MASK);

  const saved = await http(CONFIG_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ config: sanitized }),
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.ok, true);
  const disk = JSON.parse(fs.readFileSync(CFG, 'utf8'));
  const diskHook = disk.notifications.channels.find((c) => c.id === 'ch-hook');
  assert.equal(diskHook.url, 'http://203.0.113.10/hook');
  assert.equal(diskHook.token, 'hook-token');
  const diskTg = disk.notifications.channels.find((c) => c.id === 'ch-tg');
  assert.equal(diskTg.token, 'tg-token');
  assert.ok(!JSON.stringify(disk.notifications.channels).includes(MASK), '磁盘渠道不得保存字面 MASK');
});

// ======================== 2. 通知模块 ========================

test('isSafeTarget：拒绝本机/私网/IPv6 私网与非法协议，放行公网地址，allowPrivate 时放行 127.0.0.1', () => {
  const rejected = [
    'http://127.0.0.1:8787/hook',
    'http://127.1.2.3/',
    'http://localhost/hook',
    'http://api.localhost/hook',
    'http://nas.local/hook',
    'http://10.0.0.5/hook',
    'http://172.16.0.1/hook',
    'http://172.31.255.255/hook',
    'http://192.168.1.1/hook',
    'http://169.254.1.1/hook',
    'http://0.0.0.0/hook',
    'http://100.64.0.1/hook',
    'http://100.127.255.254/hook',
    'http://[::1]/hook',
    'http://[fc00::1]/hook',
    'http://[fd12:3456::1]/hook',
    'http://[fe80::1]/hook',
    'http://[::ffff:127.0.0.1]/hook',
    'http://[::ffff:192.168.1.1]/hook',
    'http://[::ffff:10.0.0.1]/hook',
  ];
  for (const url of rejected) {
    const r = isSafeTarget(url);
    assert.equal(r.ok, false, `应拒绝 ${url}`);
    assert.equal(typeof r.error, 'string');
    assert.ok(!r.error.includes(url), '错误信息不得回显 URL 原文');
  }

  const allowed = [
    'http://203.0.113.10/push',
    'https://api.day.app/push',
    'https://example.com/webhook?a=1',
    'http://172.15.0.1/',
    'http://172.32.0.1/',
    'http://100.63.255.255/',
    'http://100.128.0.1/',
    'http://[2001:db8::1]/',
  ];
  for (const url of allowed) {
    assert.deepEqual(isSafeTarget(url), { ok: true }, `应放行 ${url}`);
  }

  for (const bad of ['ftp://example.com/x', 'file:///etc/passwd', 'not-a-url', 'javascript:alert(1)', 'http://', '']) {
    assert.equal(isSafeTarget(bad).ok, false, `应拒绝非法地址 ${bad}`);
  }

  assert.deepEqual(isSafeTarget('http://127.0.0.1:9999/hook', true), { ok: true });
  assert.deepEqual(isSafeTarget('http://localhost:9999/hook', true), { ok: true });
  assert.equal(isSafeTarget('ftp://127.0.0.1/x', true).ok, false, '即使允许内网也仅限 http/https');
});

test('channelTargetUrl/validateChannel：4 种渠道 URL 构造、必填项与私网目标校验', () => {
  assert.equal(channelTargetUrl({ type: 'webhook', url: 'https://example.com/hook' }), 'https://example.com/hook');
  assert.equal(channelTargetUrl({ type: 'bark', token: 'k' }), 'https://api.day.app/push');
  assert.equal(
    channelTargetUrl({ type: 'bark', token: 'k', url: 'https://bark.example.com///' }),
    'https://bark.example.com/push',
  );
  assert.equal(channelTargetUrl({ type: 'telegram', token: 'tk' }), 'https://api.telegram.org/bottk/sendMessage');
  assert.equal(
    channelTargetUrl({ type: 'telegram', token: 'tk', url: 'https://tg.example.com/' }),
    'https://tg.example.com/bottk/sendMessage',
  );
  assert.equal(channelTargetUrl({ type: 'serverchan', token: 'sc' }), 'https://sctapi.ftqq.com/sc.send');
  assert.equal(
    channelTargetUrl({ type: 'serverchan', token: 'sc', url: 'https://sc.example.com/base/' }),
    'https://sc.example.com/base/sc.send',
  );

  const cfgOff = { notifications: { enabled: true, allowPrivateTargets: false } };
  const cfgOn = { notifications: { enabled: true, allowPrivateTargets: true } };
  assert.deepEqual(validateChannel({ type: 'webhook', url: 'http://203.0.113.10/hook' }, cfgOff), { ok: true });
  assert.equal(validateChannel({ type: 'webhook' }, cfgOff).ok, false, 'webhook 缺 url 应拒绝');
  assert.equal(validateChannel({ type: 'bark', token: '' }, cfgOff).ok, false, 'bark 缺 token 应拒绝');
  assert.deepEqual(validateChannel({ type: 'bark', token: 'k' }, cfgOff), { ok: true });
  assert.equal(validateChannel({ type: 'telegram', token: 'tk' }, cfgOff).ok, false, 'telegram 缺 chatId 应拒绝');
  assert.deepEqual(validateChannel({ type: 'telegram', token: 'tk', chatId: '1' }, cfgOff), { ok: true });
  assert.deepEqual(validateChannel({ type: 'serverchan', token: 'sc' }, cfgOff), { ok: true });
  assert.equal(validateChannel({ type: 'unknown', url: 'https://example.com' }, cfgOff).ok, false);
  assert.equal(validateChannel({ type: 'webhook', url: 'http://127.0.0.1:9999/hook' }, cfgOff).ok, false);
  assert.deepEqual(validateChannel({ type: 'webhook', url: 'http://127.0.0.1:9999/hook' }, cfgOn), { ok: true });
  assert.equal(
    validateChannel({ type: 'webhook', url: 'http://203.0.113.10/hook' }, {}).ok,
    true,
    '缺少 notifications 配置时默认禁止内网，但不影响公网目标',
  );
});

test('NOTIFY_EVENTS 包含 12 个事件常量（F6 新增 deploy_rollback / deploy_rollback_failed）', () => {
  assert.deepEqual(NOTIFY_EVENTS, [
    'app_down',
    'app_up',
    'deploy_failed',
    'deploy_partial',
    'deploy_rollback',
    'deploy_rollback_failed',
    'cert_expiring',
    'audit_issue',
    'ddns_error',
    'alert_reminder',
    'alert_escalated',
    'backup_failed',
  ]);
  assert.equal(path.dirname(STATE_FILE), tmpDir, '状态文件应落在配置同目录');
});

test('emit：关闭状态不发送任何请求', async () => {
  writeConfigWithNotifications({
    enabled: false,
    cooldownSec: 300,
    allowPrivateTargets: false,
    channels: [
      {
        id: 'ch-hook',
        type: 'webhook',
        name: '钩子',
        url: 'http://203.0.113.10/hook',
        events: [],
        enabled: true,
      },
    ],
  });
  const res = await emit('app_down', { title: '应用不可用', target: 'app-1' });
  assert.equal(res.skipped, 'disabled');
  assert.deepEqual(res.results, []);
  assert.equal(notifyCalls.length, 0);
});

test('emit：按 enabled 与 events 过滤渠道，无匹配时返回 no-channels', async () => {
  writeConfigWithNotifications({
    enabled: true,
    cooldownSec: 0,
    allowPrivateTargets: false,
    channels: [
      { id: 'ch-1', type: 'webhook', name: '只收下线', url: 'http://203.0.113.10/h1', events: ['app_down'], enabled: true },
      { id: 'ch-2', type: 'webhook', name: '只收恢复', url: 'http://203.0.113.10/h2', events: ['app_up'], enabled: true },
      { id: 'ch-3', type: 'webhook', name: '已停用', url: 'http://203.0.113.10/h3', events: ['app_down'], enabled: false },
      { id: 'ch-4', type: 'webhook', name: '全部事件', url: 'http://203.0.113.10/h4', events: [], enabled: true },
    ],
  });
  const res = await emit('app_down', { title: '应用不可用', target: 'app-1' });
  assert.equal(res.skipped, undefined);
  assert.deepEqual(res.results.map((r) => r.channelId), ['ch-1', 'ch-4']);
  assert.ok(res.results.every((r) => r.ok === true));
  assert.deepEqual(
    notifyCalls.map((c) => c.url),
    ['http://203.0.113.10/h1', 'http://203.0.113.10/h4'],
  );

  clearNotificationState();
  notifyCalls.length = 0;
  writeConfigWithNotifications({
    enabled: true,
    cooldownSec: 0,
    allowPrivateTargets: false,
    channels: [
      { id: 'ch-1', type: 'webhook', name: '只收下线', url: 'http://203.0.113.10/h1', events: ['app_down'], enabled: true },
    ],
  });
  const none = await emit('audit_issue', { title: '巡检异常' });
  assert.equal(none.skipped, 'no-channels');
  assert.deepEqual(none.results, []);
  assert.equal(notifyCalls.length, 0);
});

test('emit：冷却期内同一 key 跳过，clearNotificationState 后可再次发送', async () => {
  writeConfigWithNotifications({
    enabled: true,
    cooldownSec: 300,
    allowPrivateTargets: false,
    channels: [
      { id: 'ch-1', type: 'webhook', name: '钩子', url: 'http://203.0.113.10/hook', events: [], enabled: true },
    ],
  });
  const first = await emit('app_down', { title: '应用不可用', target: 'app-1' });
  assert.equal(first.skipped, undefined);
  assert.equal(first.results.length, 1);
  assert.equal(notifyCalls.length, 1);
  assert.ok(fs.existsSync(STATE_FILE), '应写入通知状态文件');
  const stateObj = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  assert.equal(typeof stateObj['app_down:app-1'], 'number');

  const skipped = await emit('app_down', { title: '应用不可用', target: 'app-1' });
  assert.equal(skipped.skipped, 'cooldown');
  assert.deepEqual(skipped.results, []);
  assert.equal(notifyCalls.length, 1, '冷却期内不应再发请求');

  const otherTarget = await emit('app_down', { target: 'app-2' });
  assert.equal(otherTarget.skipped, undefined);
  assert.equal(notifyCalls.length, 2, '不同 target 的 key 不受影响');

  const customKey1 = await emit('app_up', { target: 'a', key: 'same-key' });
  assert.equal(customKey1.skipped, undefined);
  const customKey2 = await emit('app_up', { target: 'b', key: 'same-key' });
  assert.equal(customKey2.skipped, 'cooldown', 'payload.key 优先作为冷却 key');

  clearNotificationState();
  assert.equal(fs.existsSync(STATE_FILE), false);
  const again = await emit('app_down', { target: 'app-1' });
  assert.equal(again.skipped, undefined);
  assert.equal(notifyCalls.length, 4);
});

test('emit：并发调用通过串行队列执行，后一次命中冷却被跳过', async () => {
  writeConfigWithNotifications({
    enabled: true,
    cooldownSec: 300,
    allowPrivateTargets: false,
    channels: [
      { id: 'ch-1', type: 'webhook', name: '钩子', url: 'http://203.0.113.10/hook', events: [], enabled: true },
    ],
  });
  const [a, b] = await Promise.all([
    emit('deploy_failed', { title: '部署失败', target: 'app-x' }),
    emit('deploy_failed', { title: '部署失败', target: 'app-x' }),
  ]);
  assert.equal(a.skipped, undefined);
  assert.equal(b.skipped, 'cooldown');
  assert.equal(notifyCalls.length, 1);
});

test('emit：4 种渠道请求 URL/method/body 形状正确且结果不泄露凭据', async () => {
  writeConfigWithNotifications({
    enabled: true,
    cooldownSec: 0,
    allowPrivateTargets: false,
    channels: [
      {
        id: 'ch-web',
        type: 'webhook',
        name: 'Webhook',
        url: 'http://203.0.113.10/hook',
        token: 'web-token',
        chatId: '',
        events: [],
        enabled: true,
      },
      {
        id: 'ch-bark',
        type: 'bark',
        name: 'Bark',
        url: 'http://203.0.113.11/',
        token: 'bark-key',
        chatId: '',
        events: [],
        enabled: true,
      },
      {
        id: 'ch-tg',
        type: 'telegram',
        name: 'Telegram',
        url: 'http://203.0.113.12',
        token: 'tg-token',
        chatId: 'chat-9',
        events: [],
        enabled: true,
      },
      {
        id: 'ch-sc',
        type: 'serverchan',
        name: 'ServerChan',
        url: 'http://203.0.113.13',
        token: 'sc-token',
        chatId: '',
        events: [],
        enabled: true,
      },
    ],
  });
  const payload = {
    title: '标题A',
    message: '正文B',
    target: 'app-1',
    level: 'error',
    time: '2026-01-02T03:04:05.000Z',
  };
  const res = await emit('app_down', payload);
  assert.equal(res.results.length, 4);
  assert.ok(res.results.every((r) => r.ok === true));
  assert.deepEqual(notifyCalls.map((c) => c.method), ['POST', 'POST', 'POST', 'POST']);

  const byUrl = Object.fromEntries(notifyCalls.map((c) => [c.url, c]));
  const web = byUrl['http://203.0.113.10/hook'];
  assert.ok(web, 'webhook 应直连 channel.url');
  assert.deepEqual(web.body, {
    event: 'app_down',
    title: '标题A',
    message: '正文B',
    target: 'app-1',
    level: 'error',
    time: '2026-01-02T03:04:05.000Z',
  });

  const bark = byUrl['http://203.0.113.11/push'];
  assert.ok(bark, 'bark 应拼接 /push');
  assert.deepEqual(bark.body, {
    device_key: 'bark-key',
    title: '标题A',
    body: '正文B',
    group: 'EdgeLink',
  });

  const tg = byUrl['http://203.0.113.12/bottg-token/sendMessage'];
  assert.ok(tg, 'telegram 应拼接 /bot<token>/sendMessage');
  assert.deepEqual(tg.body, {
    chat_id: 'chat-9',
    text: '标题A\n正文B',
    disable_web_page_preview: true,
  });

  const sc = byUrl['http://203.0.113.13/sc-token.send'];
  assert.ok(sc, 'serverchan 应拼接 /<token>.send');
  assert.deepEqual(sc.body, { title: '标题A', desp: '正文B' });

  for (const call of notifyCalls) {
    assert.match(String(call.headers['Content-Type'] || ''), /application\/json/i);
    assert.ok(call.signal, '应传入 AbortSignal 超时控制');
  }

  const serialized = JSON.stringify(res);
  for (const secret of ['web-token', 'bark-key', 'tg-token', 'sc-token', '203.0.113.11']) {
    assert.ok(!serialized.includes(secret), `emit 结果不得包含敏感信息 ${secret}`);
  }
  const logs = JSON.stringify(logStore.getServerLogs());
  assert.ok(!logs.includes('bark-key') && !logs.includes('203.0.113.11'), '服务日志不得包含 token/URL');
});

test('emit：fetch reject 与 HTTP 500 全失败不抛错，记录 notify failed 操作与错误日志', async () => {
  writeConfigWithNotifications({
    enabled: true,
    cooldownSec: 0,
    allowPrivateTargets: false,
    channels: [
      {
        id: 'ch-fail',
        type: 'webhook',
        name: '失败渠道',
        url: 'http://203.0.113.30/secret-path',
        token: 'secret-token-xyz',
        events: [],
        enabled: true,
      },
    ],
  });

  notifyResponder = async () => {
    throw new Error('connect ECONNREFUSED http://203.0.113.30/secret-path secret-token-xyz');
  };
  const rejected = await emit('deploy_failed', { title: '部署失败', target: 'app-1' });
  assert.equal(rejected.results.length, 1);
  assert.equal(rejected.results[0].ok, false);
  assert.equal(typeof rejected.results[0].error, 'string');
  assert.ok(!JSON.stringify(rejected).includes('secret-path'));
  assert.ok(!JSON.stringify(rejected).includes('secret-token-xyz'));

  notifyResponder = async () => ({ ok: false, status: 500, text: async () => 'oops' });
  const httpErr = await emit('app_up', { title: '应用恢复', target: 'app-2' });
  assert.equal(httpErr.results[0].ok, false);
  assert.match(String(httpErr.results[0].error || ''), /500/);

  const raw = fs.readFileSync(OPS_FILE, 'utf8');
  const records = raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const failed = records.filter((r) => r.action === 'notify' && r.status === 'failed');
  assert.ok(failed.length >= 2, '两次全失败应各有 notify failed 记录');
  assert.ok(failed.some((r) => r.summary === 'deploy_failed 通知发送失败'));
  assert.ok(failed.some((r) => r.summary === 'app_up 通知发送失败'));
  assert.ok(!raw.includes('secret-path') && !raw.includes('secret-token-xyz'), '操作日志不得包含 URL/token');

  const logs = logStore.getServerLogs().filter((l) => l.step === '通知');
  const last = logs[logs.length - 1];
  assert.ok(last, '应写入通知服务日志');
  assert.equal(last.status, 'error');
  assert.match(last.detail, /app_up：应用恢复（成功0\/1 渠道）/);
  assert.ok(!JSON.stringify(logs).includes('secret-path'));
  assert.ok(!JSON.stringify(logs).includes('secret-token-xyz'));
});

// ======================== 3. HTTP 路由 ========================

test('POST /api/notify/test：指定已保存渠道发送成功，响应不含 url/token 原文', async () => {
  const hookUrl = 'http://203.0.113.40/secret-webhook';
  const tgToken = 'http-tg-secret-token';
  writeConfigWithNotifications({
    enabled: true,
    cooldownSec: 0,
    allowPrivateTargets: false,
    channels: [
      {
        id: 'ch-http-hook',
        type: 'webhook',
        name: 'Hook',
        url: hookUrl,
        token: 'hook-secret-token',
        chatId: '',
        events: [],
        enabled: true,
      },
      {
        id: 'ch-http-tg',
        type: 'telegram',
        name: 'TG',
        url: 'http://203.0.113.41',
        token: tgToken,
        chatId: '42',
        events: [],
        enabled: true,
      },
    ],
  });
  const r = await http('/api/notify/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channelId: 'ch-http-hook' }),
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.results.length, 1);
  assert.deepEqual(r.data.results[0], {
    channelId: 'ch-http-hook',
    name: 'Hook',
    type: 'webhook',
    ok: true,
    error: '',
  });
  assert.equal(notifyCalls.length, 1);
  assert.equal(notifyCalls[0].url, hookUrl);
  assert.equal(notifyCalls[0].method, 'POST');
  assert.equal(notifyCalls[0].body.event, 'test');
  assert.equal(notifyCalls[0].body.title, 'EdgeLink 测试通知');
  assert.equal(notifyCalls[0].body.message, '这是一条来自 EdgeLink 的测试通知');
  assert.equal(typeof notifyCalls[0].body.time, 'string');
  assert.ok(!Number.isNaN(Date.parse(notifyCalls[0].body.time)));
  for (const secret of [hookUrl, 'hook-secret-token', tgToken, '203.0.113.41']) {
    assert.ok(!r.text.includes(secret), `响应不得包含敏感信息 ${secret}`);
  }
  const logs = logStore.getServerLogs().filter((l) => l.step === '通知');
  assert.ok(logs.some((l) => l.status === 'ok'), '应写入通知测试成功日志');
});

test('POST /api/notify/test：未指定 channelId 测试所有启用渠道；无可用渠道返回 4xx', async () => {
  writeConfigWithNotifications({
    enabled: true,
    cooldownSec: 0,
    allowPrivateTargets: false,
    channels: [
      { id: 'ch-on', type: 'webhook', name: '启用', url: 'http://203.0.113.50/hook', events: [], enabled: true },
      { id: 'ch-off', type: 'webhook', name: '禁用', url: 'http://203.0.113.51/hook', events: [], enabled: false },
    ],
  });
  const r = await http('/api/notify/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.deepEqual(r.data.results.map((x) => x.channelId), ['ch-on']);
  assert.equal(notifyCalls.length, 1);

  writeConfigWithNotifications({
    enabled: false,
    cooldownSec: 300,
    allowPrivateTargets: false,
    channels: [
      { id: 'ch-off', type: 'webhook', name: '禁用', url: 'http://203.0.113.51/hook', events: [], enabled: false },
    ],
  });
  const none = await http('/api/notify/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.ok(none.status >= 400 && none.status < 500, `无可用渠道应返回 4xx，实际 ${none.status}`);
  assert.equal(none.data.ok, false);
  assert.match(String(none.data.error || ''), /没有可测试的通知渠道/);
});

test('POST /api/notify/test：未知 channelId 返回 4xx 且不发送请求', async () => {
  writeConfigWithNotifications({
    enabled: true,
    cooldownSec: 0,
    allowPrivateTargets: false,
    channels: [
      { id: 'ch-a', type: 'webhook', name: 'A', url: 'http://203.0.113.60/hook', events: [], enabled: true },
    ],
  });
  const r = await http('/api/notify/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channelId: 'not-exist' }),
  });
  assert.ok(r.status >= 400 && r.status < 500, `未知渠道应返回 4xx，实际 ${r.status}`);
  assert.equal(r.data.ok, false);
  assert.match(String(r.data.error || ''), /找不到通知渠道/);
  assert.equal(notifyCalls.length, 0);
});

test('POST /api/notify/test：发送失败时 ok=false 且响应不含敏感信息', async () => {
  const url = 'http://203.0.113.61/secret-path';
  const token = 'serverchan-secret-token';
  writeConfigWithNotifications({
    enabled: true,
    cooldownSec: 0,
    allowPrivateTargets: false,
    channels: [
      {
        id: 'ch-sc',
        type: 'serverchan',
        name: 'ServerChan',
        url,
        token,
        chatId: '',
        events: [],
        enabled: true,
      },
    ],
  });
  notifyResponder = async () => ({ ok: false, status: 502, text: async () => 'bad gateway' });
  const r = await http('/api/notify/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channelId: 'ch-sc' }),
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, false);
  assert.equal(r.data.results[0].ok, false);
  assert.match(String(r.data.results[0].error || ''), /502/);
  assert.ok(!r.text.includes(url) && !r.text.includes(token), '失败响应不得泄露 url/token');
  const logs = logStore.getServerLogs().filter((l) => l.step === '通知');
  assert.ok(logs.some((l) => l.status === 'error'));
});

// ======================== 4. 前端 ========================

function makeClassList(initial = '') {
  const set = new Set(String(initial).split(/\s+/).filter(Boolean));
  return {
    add(...names) {
      names.forEach((n) => set.add(n));
    },
    remove(...names) {
      names.forEach((n) => set.delete(n));
    },
    toggle(name, force) {
      if (force === undefined) {
        if (set.has(name)) {
          set.delete(name);
          return false;
        }
        set.add(name);
        return true;
      }
      if (force) set.add(name);
      else set.delete(name);
      return !!force;
    },
    contains: (name) => set.has(name),
    setFromString(v) {
      set.clear();
      String(v).split(/\s+/).filter(Boolean).forEach((n) => set.add(n));
    },
    toString: () => Array.from(set).join(' '),
  };
}

function createElementStub(id) {
  const classList = makeClassList();
  const el = {
    id,
    value: '',
    checked: false,
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    title: '',
    dataset: {},
    style: {},
    children: [],
    listeners: {},
    classList,
    addEventListener(type, fn) {
      if (!el.listeners[type]) el.listeners[type] = [];
      el.listeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      if (!el.listeners[type]) return;
      el.listeners[type] = el.listeners[type].filter((item) => item !== fn);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    appendChild(child) {
      el.children.push(child);
      return child;
    },
    removeChild() {},
    remove() {},
    setAttribute() {},
    getAttribute: () => null,
    removeAttribute() {},
    focus() {},
    select() {},
    click() {},
  };
  Object.defineProperty(el, 'className', {
    get: () => classList.toString(),
    set: (v) => classList.setFromString(v),
    enumerable: true,
  });
  return el;
}

function installDomStubs() {
  const elements = new Map();
  let eventBoxes = [];
  const getElement = (id) => {
    if (!elements.has(id)) elements.set(id, createElementStub(id));
    return elements.get(id);
  };
  const documentStub = {
    readyState: 'complete',
    hidden: false,
    documentElement: { setAttribute() {}, dataset: {} },
    body: { classList: makeClassList(), appendChild() {}, removeChild() {} },
    addEventListener() {},
    removeEventListener() {},
    getElementById: (id) => getElement(id),
    querySelector: () => null,
    querySelectorAll: (selector) => (selector === '.notify-event' ? eventBoxes : []),
    createElement: (tag) => createElementStub(tag),
    createTextNode: (text) => ({ textContent: text }),
    execCommand: () => false,
  };
  const storage = () => {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
      clear: () => map.clear(),
    };
  };
  const locationStub = { hash: '', href: 'http://localhost/', pathname: '/', origin: 'http://localhost' };
  const windowStub = {
    lucide: { createIcons() {} },
    document: documentStub,
    location: locationStub,
    isSecureContext: true,
    addEventListener() {},
    removeEventListener() {},
    setTimeout: () => 0,
    clearTimeout() {},
    open() {},
    confirm: () => false,
    prompt: () => null,
  };
  const restorers = [];
  const stubGlobal = (name, value) => {
    const prev = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    restorers.push(() => {
      if (prev) Object.defineProperty(globalThis, name, prev);
      else delete globalThis[name];
    });
  };
  stubGlobal('window', windowStub);
  stubGlobal('document', documentStub);
  stubGlobal('sessionStorage', storage());
  stubGlobal('localStorage', storage());
  stubGlobal('location', locationStub);
  return {
    document: documentStub,
    getElement,
    createElementStub,
    setEventBoxes(boxes) {
      eventBoxes = boxes;
    },
    restore() {
      for (const restore of restorers.reverse()) restore();
    },
  };
}

test('index.html：设置页包含主动通知卡片及关键控件（位于维护卡片之前）', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(html, /id="notify-card"/);
  const notifyIdx = html.indexOf('id="notify-card"');
  const maintIdx = html.indexOf('维护</h2>');
  assert.ok(notifyIdx > 0 && maintIdx > notifyIdx, '主动通知卡片应在维护卡片之前');
  for (const id of [
    'notifications-enabled',
    'notifications-cooldown',
    'notifications-allow-private',
    'notify-channels',
    'notify-channel-type',
    'notify-channel-name',
    'notify-channel-url',
    'notify-channel-token',
    'notify-channel-chatid',
    'notify-channel-add',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 应包含 #${id}`);
  }
  assert.equal((html.match(/class="notify-event"/g) || []).length, 7, '应有 7 个事件复选框');
  for (const label of ['应用不可用', '应用恢复', '部署失败', '部署部分失败', '证书临期', '巡检异常', 'DDNS 异常']) {
    assert.ok(html.includes(label), `应包含事件中文标签：${label}`);
  }
  assert.match(html, /主动通知/);
  assert.match(html, /默认关闭/);
  assert.match(html, /冷却/);
  assert.match(html, /内网/);
});

test('notify-ui.js：render/gather 回读、添加/删除渠道、测试按钮 Toast 提示', async () => {
  const feRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-batch1-notify-fe-'));
  cleanupDirs.push(feRoot);
  const feJs = path.join(feRoot, 'js');
  fs.cpSync(path.join(ROOT, 'public', 'js'), feJs, { recursive: true });
  fs.writeFileSync(path.join(feJs, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');

  const domEnv = installDomStubs();
  const prevFetch = global.fetch;
  try {
    const notifyUi = await import(pathToFileURL(path.join(feJs, 'notify-ui.js')).href);

    // 1) renderNotifications 填充表单并渲染渠道列表
    const config = {
      notifications: {
        enabled: true,
        cooldownSec: 600,
        allowPrivateTargets: true,
        channels: [
          {
            id: 'ch-a',
            type: 'webhook',
            name: '钩子A',
            url: 'http://203.0.113.70/hook',
            token: MASK,
            chatId: '',
            events: ['app_down', 'deploy_failed'],
            enabled: true,
          },
          {
            id: 'ch-b',
            type: 'telegram',
            name: 'TG群',
            url: '',
            token: MASK,
            chatId: '123',
            events: [],
            enabled: false,
          },
        ],
      },
    };
    notifyUi.renderNotifications(config);
    const en = domEnv.getElement('notifications-enabled');
    const cd = domEnv.getElement('notifications-cooldown');
    const ap = domEnv.getElement('notifications-allow-private');
    const list = domEnv.getElement('notify-channels');
    assert.equal(en.checked, true);
    assert.equal(String(cd.value), '600');
    assert.equal(ap.checked, true);
    assert.ok(list.innerHTML.includes('钩子A'));
    assert.ok(list.innerHTML.includes('应用不可用'));
    assert.ok(list.innerHTML.includes('部署失败'));
    assert.ok(list.innerHTML.includes('全部事件'));
    assert.ok(list.innerHTML.includes('已启用'));
    assert.ok(list.innerHTML.includes('已停用'));
    assert.match(list.innerHTML, /data-notify-test="ch-a"/);
    assert.match(list.innerHTML, /data-notify-remove="ch-a"/);

    // 2) gatherNotifications 回读并原样保留 MASK
    const gathered = notifyUi.gatherNotifications();
    assert.equal(gathered.enabled, true);
    assert.equal(gathered.cooldownSec, 600);
    assert.equal(gathered.allowPrivateTargets, true);
    assert.equal(gathered.channels.length, 2);
    assert.equal(gathered.channels[0].id, 'ch-a');
    assert.equal(gathered.channels[0].url, 'http://203.0.113.70/hook');
    assert.equal(gathered.channels[0].token, MASK, 'gather 应原样保留 MASK 以便服务端合并回填');
    assert.deepEqual(gathered.channels[0].events, ['app_down', 'deploy_failed']);
    assert.equal(gathered.channels[1].enabled, false);

    // 修改表单后 gather 回读新值
    en.checked = false;
    cd.value = '120';
    ap.checked = false;
    const gathered2 = notifyUi.gatherNotifications();
    assert.equal(gathered2.enabled, false);
    assert.equal(gathered2.cooldownSec, 120);
    assert.equal(gathered2.allowPrivateTargets, false);

    // 3) initNotifyUI：添加渠道校验与成功添加、清空输入
    const eventBoxes = NOTIFY_EVENTS.map((value) => {
      const box = domEnv.createElementStub(`event-${value}`);
      box.value = value;
      box.checked = false;
      return box;
    });
    domEnv.setEventBoxes(eventBoxes);
    notifyUi.initNotifyUI();
    const addBtn = domEnv.getElement('notify-channel-add');
    const addHandler = addBtn.listeners.click && addBtn.listeners.click[0];
    assert.equal(typeof addHandler, 'function');

    domEnv.getElement('notify-channel-type').value = 'webhook';
    domEnv.getElement('notify-channel-name').value = '无地址';
    domEnv.getElement('notify-channel-url').value = '';
    domEnv.getElement('notify-channel-token').value = '';
    domEnv.getElement('notify-channel-chatid').value = '';
    addHandler();
    assert.equal(notifyUi.gatherNotifications().channels.length, 2, 'webhook 缺 URL 不应添加');
    assert.ok(domEnv.getElement('toast-stack').children.length >= 1, '校验失败应 showToast');

    const toastBefore = domEnv.getElement('toast-stack').children.length;
    domEnv.getElement('notify-channel-type').value = 'bark';
    domEnv.getElement('notify-channel-name').value = 'Bark 手机';
    domEnv.getElement('notify-channel-url').value = '';
    domEnv.getElement('notify-channel-token').value = 'bark-device-key';
    domEnv.getElement('notify-channel-chatid').value = '';
    eventBoxes.find((b) => b.value === 'app_down').checked = true;
    eventBoxes.find((b) => b.value === 'audit_issue').checked = true;
    addHandler();
    const afterAdd = notifyUi.gatherNotifications();
    assert.equal(afterAdd.channels.length, 3);
    const added = afterAdd.channels[2];
    assert.equal(added.type, 'bark');
    assert.equal(added.name, 'Bark 手机');
    assert.equal(added.token, 'bark-device-key');
    assert.deepEqual(added.events, ['app_down', 'audit_issue']);
    assert.equal(added.enabled, true);
    assert.equal(domEnv.getElement('notify-channel-name').value, '', '添加后清空名称输入');
    assert.equal(domEnv.getElement('notify-channel-token').value, '', '添加后清空 token 输入');
    assert.equal(eventBoxes.some((b) => b.checked), false, '添加后清空事件勾选');
    assert.ok(list.innerHTML.includes('Bark 手机'));
    assert.ok(domEnv.getElement('toast-stack').children.length >= toastBefore);

    // 4) 删除渠道
    const clickHandler = list.listeners.click && list.listeners.click[0];
    assert.equal(typeof clickHandler, 'function');
    const removeBtn = { dataset: { notifyRemove: 'ch-a' } };
    await clickHandler({
      target: { closest: (sel) => (String(sel).includes('data-notify-remove') ? removeBtn : null) },
    });
    const afterRemove = notifyUi.gatherNotifications();
    assert.deepEqual(afterRemove.channels.map((c) => c.id), ['ch-b', added.id]);
    assert.ok(!list.innerHTML.includes('钩子A'), '删除后列表应重渲染');
    assert.ok(list.innerHTML.includes('TG群'));

    // 5) 测试按钮：调用 api.testNotification(id)，成功/失败用 showToast 提示
    const fetchCalls = [];
    global.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url: String(url), method: opts.method, body: opts.body ? JSON.parse(opts.body) : {} });
      return {
        status: 200,
        ok: true,
        json: async () => ({
          ok: true,
          results: [{ channelId: 'ch-b', name: 'TG群', type: 'telegram', ok: true, error: '' }],
        }),
        text: async () => '',
      };
    };
    const testBtn = { dataset: { notifyTest: 'ch-b' } };
    const toastCount = domEnv.getElement('toast-stack').children.length;
    await clickHandler({
      target: { closest: (sel) => (String(sel).includes('data-notify-test') ? testBtn : null) },
    });
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, '/api/notify/test');
    assert.equal(fetchCalls[0].method, 'POST');
    assert.deepEqual(fetchCalls[0].body, { channelId: 'ch-b' });
    const toasts = domEnv.getElement('toast-stack').children;
    assert.equal(toasts.length, toastCount + 1);
    assert.match(String(toasts[toasts.length - 1].innerHTML || ''), /测试通知发送成功/);

    global.fetch = async () => {
      throw new Error('boom http://203.0.113.70/secret-token');
    };
    const toastCount2 = domEnv.getElement('toast-stack').children.length;
    await clickHandler({
      target: { closest: (sel) => (String(sel).includes('data-notify-test') ? testBtn : null) },
    });
    const toasts2 = domEnv.getElement('toast-stack').children;
    assert.equal(toasts2.length, toastCount2 + 1);
    const lastToast = toasts2[toasts2.length - 1];
    assert.ok(String(lastToast.className || '').includes('err'), '失败 toast 应为 err 样式');
    assert.ok(!String(lastToast.innerHTML || '').includes('secret-token'), '失败提示不得包含敏感信息');
    assert.ok(!String(lastToast.innerHTML || '').includes('203.0.113.70'), '失败提示不得包含 URL 原文');
  } finally {
    global.fetch = prevFetch;
    domEnv.restore();
  }
});
