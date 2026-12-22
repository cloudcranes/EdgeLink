// R2 新功能后端验收（F1 快照差异/选择性恢复、G2 配置导入 dryRun+自动备份、G4 操作历史分页/时间过滤）离线测试。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch mock（测试服务器自身请求走 realFetch）；收尾关闭 server、恢复 Module._load 与 fetch、清理定时器、删除临时目录。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-feat-a-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const MASK = '********';
const CURRENT_TOKEN = 'feat-a-panel-token-0123456789';
const READ_PLAIN = 'feat-a-read-token-plain-0001';
const OPS_PLAIN = 'feat-a-ops-token-plain-0001';
const ADMIN_PLAIN = 'feat-a-admin-token-plain-0001';
const X_HEADER = 'X-Panel-Token';
const DAY = 86400000;

// ---- 共享 mock 状态（每个测试 beforeEach 重置） ----
const state = {
  rules: [],
  rulesFail: false,
  rulePuts: [],
  rulePosts: [],
  esaRecords: [],
  esaCertificates: [],
  esaCertError: '',
  esaCertCalls: 0,
  esaCreates: [],
  esaUpdates: [],
  esaDeletes: [],
  tasks: [],
  ddnsPuts: [],
  ddnsPutFail: false,
  ssl: [],
  fetchCalls: [],
};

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
    return { body: { records: clone(state.esaRecords) } };
  }
  async listCertificates() {
    state.esaCertCalls += 1;
    if (state.esaCertError) throw new Error(state.esaCertError);
    return { body: { result: clone(state.esaCertificates) } };
  }
  async createRecord(req) {
    state.esaCreates.push(req);
    const recordName = req && req.recordName;
    if (!state.esaRecords.some((r) => r.recordName === recordName)) {
      state.esaRecords.push({
        recordId: `esa-${recordName}`,
        recordName,
        recordType: (req && req.type) || 'CNAME',
        data: { value: (req && req.data && req.data.value) || '' },
        recordCname: `${recordName}.a1.inittt.com`,
        proxied: !!(req && req.proxied),
        hostPolicy: (req && req.hostPolicy) || 'follow_origin_domain',
        ttl: (req && req.ttl) ?? 1,
        recordSourceType: (req && req.sourceType) || 'Domain',
        bizName: (req && req.bizName) || 'web',
      });
    }
    return { body: {} };
  }
  async updateRecord(req) {
    state.esaUpdates.push(req);
    const rec = state.esaRecords.find(
      (r) => String(r.recordId) === String(req.recordId) || r.recordName === req.recordName,
    );
    if (rec && req.data && req.data.value !== undefined) {
      rec.data = { ...(rec.data || {}), value: req.data.value };
    }
    return { body: {} };
  }
  async deleteRecord(req) {
    state.esaDeletes.push(req.recordId);
    state.esaRecords = state.esaRecords.filter((r) => String(r.recordId) !== String(req.recordId));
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
const configMod = require('../lib/config');
const diffMod = require('../lib/config-diff');
const deployLib = require('../lib/deploy');
const certs = require('../lib/certs');
const scheduler = require('../lib/scheduler');
const health = require('../lib/health');
const notify = require('../lib/notify');
const logsStore = require('../lib/logs');
const snapshots = require('../lib/snapshots');
const oplog = require('../lib/oplog');
const scopesMod = require('../middleware/scopes');
const { clearLuckyTokenCache } = require('../lib/lucky');
const { _resetAuthRateLimit } = require('../middleware/auth');
const { GATEWAY_RULE_NAME } = require('../lib/constants');

const {
  CONFIG_PATH,
  defaultConfig,
  readConfig,
  writeConfig,
  mergeConfig,
} = configMod;
const { SNAPSHOT_DIR, saveSnapshot } = snapshots;
const { OPS_FILE, appendOperation, readOperations, exportOperations, clearOperations } = oplog;

const realFetch = global.fetch;
let serverOrigin = null;
let httpServer = null;
let baseUrl = '';

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function jsonResponse(payload, status = 200) {
  const text = JSON.stringify(payload);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(),
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

function findTask(key) {
  let task = state.tasks.find((t) => t.TaskKey === key);
  if (!task) {
    task = { TaskKey: key, DNS: { Name: 'alidns' }, Records: [] };
    state.tasks.push(task);
  }
  if (!Array.isArray(task.Records)) task.Records = [];
  return task;
}

async function mockFetch(url, opts = {}) {
  const u = new URL(String(url));
  if (serverOrigin && u.origin === serverOrigin) {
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
  state.fetchCalls.push({ url: String(url), method, body, host: u.hostname, pathname: u.pathname });
  if (u.hostname === 'cloudflare-dns.com') {
    return jsonResponse({ Status: 0, Answer: [] });
  }
  const api = u.pathname.includes('/api') ? u.pathname.slice(u.pathname.indexOf('/api')) : u.pathname;
  let payload = { ret: 0 };
  if (api === '/api/info') {
    payload = { ret: 0 };
  } else if (api === '/api/login') {
    payload = { ret: 0, token: 'mock-lucky-session-token' };
  } else if (api === '/api/webservice/rules' && method === 'GET') {
    payload = state.rulesFail ? { ret: 1, msg: 'Lucky 不可用' } : { ret: 0, ruleList: clone(state.rules) };
  } else if (api === '/api/webservice/rules' && method === 'POST') {
    state.rulePosts.push(body);
    payload = { ret: 0, ruleKey: (body && body.RuleKey) || 'created-rule-key' };
  } else if (/^\/api\/webservice\/rule\//.test(api) && method === 'PUT') {
    state.rulePuts.push(body);
    const key = decodeURIComponent(api.slice('/api/webservice/rule/'.length));
    const ruleKey = body && body.RuleKey ? body.RuleKey : key;
    const idx = state.rules.findIndex((r) => r.RuleKey === ruleKey || r.RuleKey === key);
    if (idx >= 0) state.rules[idx] = clone(body);
    else if (body) state.rules.push(clone(body));
    payload = { ret: 0 };
  } else if (api === '/api/ddnstasklist' && method === 'GET') {
    payload = { ret: 0, data: clone(state.tasks) };
  } else if (/^\/api\/ddns\/task\//.test(api) && method === 'GET') {
    const key = decodeURIComponent(api.slice('/api/ddns/task/'.length));
    const task = state.tasks.find((t) => t.TaskKey === key) || { TaskKey: key, DNS: { Name: 'alidns' }, Records: [] };
    payload = { ret: 0, task: clone(task) };
  } else if (api === '/api/ddns' && method === 'PUT') {
    const key = u.searchParams.get('key') || '';
    state.ddnsPuts.push({ key, body });
    if (state.ddnsPutFail) throw new Error('DDNS 写入失败（mock）');
    const task = findTask(key);
    task.Records = clone((body && body.Records) || []);
    payload = { ret: 0 };
  } else if (/^\/api\/ddns\/manualSync\//.test(api)) {
    payload = { ret: 0 };
  } else if (api === '/api/ssl' && method === 'GET') {
    payload = { ret: 0, list: clone(state.ssl) };
  }
  return jsonResponse(payload);
}

async function http(url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.body !== undefined && !headers['Content-Type'] && typeof opts.body !== 'string') {
    headers['Content-Type'] = 'application/json';
  }
  const res = await realFetch(`${baseUrl}${url}`, {
    ...opts,
    headers,
    body: opts.body !== undefined && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data, text, headers: res.headers };
}

function authHeaders(token = CURRENT_TOKEN) {
  return token ? { [X_HEADER]: token } : {};
}

function postJson(url, body, token = CURRENT_TOKEN) {
  return http(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
    body: JSON.stringify(body),
  });
}

function getJson(url, token = CURRENT_TOKEN) {
  return http(url, { headers: authHeaders(token) });
}

function hashToken(salt, plain) {
  return crypto.createHash('sha256').update(String(salt) + String(plain), 'utf8').digest('hex');
}

function makeTokenRecord(plain, opts = {}) {
  const salt = opts.salt !== undefined ? opts.salt : crypto.randomBytes(16).toString('hex');
  return {
    id: opts.id || crypto.randomBytes(6).toString('hex'),
    label: opts.label || '测试令牌',
    hash: opts.hash !== undefined ? opts.hash : hashToken(salt, plain),
    salt,
    scopes: opts.scopes || ['read'],
    createdAt: opts.createdAt || '2026-01-01T00:00:00.000Z',
    expiresAt: opts.expiresAt !== undefined ? opts.expiresAt : null,
    revokedAt: opts.revokedAt !== undefined ? opts.revokedAt : null,
    prefix: opts.prefix || String(plain).slice(0, 8),
  };
}

function mkApp(id, prefix, overrides = {}) {
  return {
    id,
    prefix,
    name: overrides.name || `App ${prefix}`,
    target: overrides.target || 'http://192.168.1.50:8080',
    customDomain: overrides.customDomain || '',
    pathPrefix: overrides.pathPrefix || '',
    group: overrides.group || '',
    webAuth: overrides.webAuth === true,
    luckyEnabled: overrides.luckyEnabled === true,
    esaEnabled: overrides.esaEnabled === true,
    status: overrides.status || 'pending',
    ...overrides,
  };
}

function gatewayRule(proxies = []) {
  return {
    RuleKey: 'gw-key',
    RuleName: GATEWAY_RULE_NAME,
    ListenPort: 8443,
    Network: 'tcp6',
    Enable: true,
    ProxyList: proxies,
  };
}

function esaCert(notAfter, sans = ['*.cdn.alanmaster.top'], commonName = '') {
  return {
    id: 'cert-1',
    name: 'esa cert',
    commonName: commonName || sans[0] || '',
    sans,
    notAfter,
  };
}

function ddnsTask(key, type) {
  return { TaskKey: key, DNS: { Name: 'alidns' }, Records: [] };
}

function baseConfig() {
  const cfg = defaultConfig();
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.pathPrefix = '/master';
  cfg.lucky.openToken = 'lucky-open-token-secret-1';
  cfg.lucky.account = 'lucky-account-secret-2';
  cfg.lucky.password = 'lucky-password-secret-3';
  cfg.lucky.basicAuth = {
    enabled: true,
    reuse: true,
    users: [{ username: 'alice', password: 'basic-user-pass-secret-4' }],
  };
  cfg.esa.accessKeyId = 'LTAI-ACCESS-KEY-ID-5';
  cfg.esa.accessKeySecret = 'esa-access-key-secret-6';
  cfg.esa.siteId = 123;
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.gateway.ruleKey = 'gw-key';
  cfg.gateway.listenPort = 8443;
  cfg.metrics.enabled = false;
  cfg.panel.token = CURRENT_TOKEN;
  cfg.panel.tokens = [
    makeTokenRecord(READ_PLAIN, { id: 'tok-read', label: '只读', scopes: ['read'] }),
    makeTokenRecord(OPS_PLAIN, { id: 'tok-ops', label: '运维', scopes: ['ops'] }),
    makeTokenRecord(ADMIN_PLAIN, { id: 'tok-admin', label: '管理', scopes: ['admin'] }),
  ];
  cfg.apps = [];
  return cfg;
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function clearTmpFiles() {
  for (const name of fs.readdirSync(tmpDir)) {
    try {
      fs.rmSync(path.join(tmpDir, name), { recursive: true, force: true });
    } catch {
      // 清理失败忽略
    }
  }
}

function clearLiveChecks() {
  for (const st of server.liveCheckState.values()) {
    if (st && st.timer) clearTimeout(st.timer);
  }
  server.liveCheckState.clear();
}

function resetState() {
  state.rules = [];
  state.rulesFail = false;
  state.rulePuts = [];
  state.rulePosts = [];
  state.esaRecords = [];
  state.esaCertificates = [];
  state.esaCertError = '';
  state.esaCertCalls = 0;
  state.esaCreates = [];
  state.esaUpdates = [];
  state.esaDeletes = [];
  state.tasks = [];
  state.ddnsPuts = [];
  state.ddnsPutFail = false;
  state.ssl = [];
  state.fetchCalls = [];
}

function snapshotFiles() {
  try {
    return fs
      .readdirSync(SNAPSHOT_DIR)
      .filter((name) => name.startsWith('snapshot-') && name.endsWith('.json'))
      .sort();
  } catch {
    return [];
  }
}

function createSnapshotFile(label, config, opts = {}) {
  const fileName = opts.file || `snapshot-feat-${crypto.randomBytes(4).toString('hex')}.json`;
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(SNAPSHOT_DIR, fileName),
    JSON.stringify(
      { label, time: opts.time || new Date().toISOString(), config },
      null,
      2,
    ),
    'utf8',
  );
  return fileName;
}

function readOpsBySummary() {
  return readOperations({ limit: 500 }).map((op) => op.summary);
}

before(async () => {
  global.fetch = mockFetch;
  await new Promise((resolve) => {
    httpServer = server.app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
      serverOrigin = baseUrl;
      resolve();
    });
  });
});

after(async () => {
  clearLiveChecks();
  clearLuckyTokenCache();
  scheduler._resetForTests();
  health.clearLiveCheckState();
  notify.clearNotificationState();
  certs._resetCertsCache();
  _resetAuthRateLimit();
  global.fetch = realFetch;
  Module._load = origLoad;
  if (httpServer) {
    await new Promise((resolve) => {
      httpServer.close(resolve);
      if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections();
    });
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 清理临时目录失败忽略
  }
});

beforeEach(() => {
  scheduler._resetForTests();
  health.clearLiveCheckState();
  notify.clearNotificationState();
  certs._resetCertsCache();
  clearLuckyTokenCache();
  _resetAuthRateLimit();
  clearOperations();
  logsStore.getServerLogs().length = 0;
  clearTmpFiles();
  clearLiveChecks();
  resetState();
  assert.equal(CONFIG_PATH, path.resolve(CFG));
  assert.equal(path.dirname(SNAPSHOT_DIR), tmpDir);
  writeCfg(baseConfig());
});

afterEach(() => {
  clearLiveChecks();
  clearLuckyTokenCache();
  scheduler._resetForTests();
});

// ======================== F1：lib/config-diff diffConfig ========================

test('diffConfig：纯函数契约、应用按 id 字段级对比、设置叶子/数组差异与排除项', () => {
  const { diffConfig } = diffMod;
  assert.equal(typeof diffConfig, 'function');
  const current = baseConfig();
  current.apps = [
    mkApp('a1', 'a1', {
      name: 'Alpha',
      target: 'http://10.0.0.1:80',
      group: 'g1',
      webAuth: false,
      luckyEnabled: true,
      esaEnabled: true,
      pathPrefix: '/x',
    }),
    mkApp('a2', 'a2', { name: 'Removed App', customDomain: 'gone.cdn.alanmaster.top' }),
    mkApp('a3', 'a3', { name: 'Unchanged' }),
  ];
  current.gateway.listenPort = 8443;
  current.notifications.enabled = false;
  current.appTemplates = [{ id: 'tpl-1', name: 'One', prefix: 'one' }];

  const next = clone(current);
  next.apps = [
    {
      ...clone(current.apps[0]),
      name: 'Alpha 2',
      target: 'http://10.0.0.2:80',
      customDomain: 'alpha.cdn.alanmaster.top',
      webAuth: true,
      group: undefined,
    },
    clone(current.apps[2]),
    mkApp('a4', 'a4', { name: 'Added App', customDomain: 'added.cdn.alanmaster.top' }),
  ];
  delete next.apps[0].group;
  next.gateway.listenPort = 9443;
  next.notifications.enabled = true;
  next.appTemplates = [{ id: 'tpl-2', name: 'Two', prefix: 'two' }];
  // 明确修改排除项：panel.token / panel.tokens 不应进入设置差异
  next.panel.token = 'different-panel-token-value-123456';
  next.panel.tokens = [makeTokenRecord('next-token-plain-0001', { id: 'tok-new', scopes: ['read'] })];

  const beforeCurrent = clone(current);
  const beforeNext = clone(next);
  const diff = diffConfig(current, next);
  assert.deepEqual(current, beforeCurrent, 'diffConfig 不得修改 current');
  assert.deepEqual(next, beforeNext, 'diffConfig 不得修改 next');

  // 应用
  assert.equal(diff.apps.added.length, 1);
  assert.deepEqual(
    { id: diff.apps.added[0].id, name: diff.apps.added[0].name, prefix: diff.apps.added[0].prefix, customDomain: diff.apps.added[0].customDomain },
    { id: 'a4', name: 'Added App', prefix: 'a4', customDomain: 'added.cdn.alanmaster.top' },
  );
  assert.equal(diff.apps.removed.length, 1);
  assert.deepEqual(
    { id: diff.apps.removed[0].id, name: diff.apps.removed[0].name, prefix: diff.apps.removed[0].prefix, customDomain: diff.apps.removed[0].customDomain },
    { id: 'a2', name: 'Removed App', prefix: 'a2', customDomain: 'gone.cdn.alanmaster.top' },
  );
  assert.equal(diff.apps.changed.length, 1);
  const changedApp = diff.apps.changed[0];
  assert.equal(changedApp.id, 'a1');
  assert.equal(changedApp.name, 'Alpha 2');
  const fieldMap = new Map((changedApp.fields || []).map((f) => [f.field, f]));
  assert.equal(fieldMap.get('name').before, 'Alpha');
  assert.equal(fieldMap.get('name').after, 'Alpha 2');
  assert.equal(fieldMap.get('target').before, 'http://10.0.0.1:80');
  assert.equal(fieldMap.get('target').after, 'http://10.0.0.2:80');
  assert.equal(fieldMap.get('customDomain').before, '');
  assert.equal(fieldMap.get('customDomain').after, 'alpha.cdn.alanmaster.top');
  assert.equal(fieldMap.get('group').before, 'g1');
  assert.equal(fieldMap.get('group').after, null);
  assert.equal(fieldMap.get('webAuth').before, 'false');
  assert.equal(fieldMap.get('webAuth').after, 'true');
  assert.equal(fieldMap.has('pathPrefix'), false, '未变化字段不应出现');
  assert.equal(fieldMap.has('prefix'), false);
  for (const field of changedApp.fields) {
    for (const side of [field.before, field.after]) {
      assert.ok(side === null || typeof side === 'string', `应用字段 ${field.field} 值应为字符串或 null`);
    }
  }

  // 设置
  const settingMap = new Map((diff.settings || []).map((s) => [s.path, s]));
  const port = settingMap.get('gateway.listenPort');
  assert.ok(port, '应输出 gateway.listenPort 路径差异');
  assert.equal(String(port.before), '8443');
  assert.equal(String(port.after), '9443');
  const notifyEnabled = settingMap.get('notifications.enabled');
  assert.ok(notifyEnabled, '应输出 notifications.enabled 路径差异');
  assert.equal(String(notifyEnabled.before), 'false');
  assert.equal(String(notifyEnabled.after), 'true');
  const tpl = settingMap.get('appTemplates');
  assert.ok(tpl, '数组应整项输出一条路径差异');
  assert.equal(typeof tpl.before, 'string');
  assert.equal(typeof tpl.after, 'string');
  assert.ok(tpl.before.includes('tpl-1'));
  assert.ok(tpl.after.includes('tpl-2'));
  assert.equal(settingMap.has('panel.token'), false, 'panel.token 应排除');
  assert.equal(settingMap.has('panel.tokens'), false, 'panel.tokens 应排除');
  assert.ok(!(diff.settings || []).some((s) => s.path.startsWith('apps')));
  for (const excludedSecret of ['different-panel-token-value-123456', 'next-token-plain-0001']) {
    assert.ok(!JSON.stringify(diff).includes(excludedSecret), '排除项不得以任何形式泄露');
  }

  // 摘要
  assert.deepEqual(diff.summary, {
    added: 1,
    removed: 1,
    changed: 1,
    settings: diff.settings.length,
  });
  assert.equal(diff.summary.added, diff.apps.added.length);
  assert.equal(diff.summary.removed, diff.apps.removed.length);
  assert.equal(diff.summary.changed, diff.apps.changed.length);

  // 相同配置空差异
  const empty = diffConfig(clone(current), clone(current));
  assert.deepEqual(empty.apps, { added: [], removed: [], changed: [] });
  assert.deepEqual(empty.settings, []);
  assert.deepEqual(empty.summary, { added: 0, removed: 0, changed: 0, settings: 0 });
});

test('diffConfig：敏感凭据全部脱敏为 MASK+secret，序列化结果绝不含原文', () => {
  const { diffConfig, isSensitiveConfigPath } = diffMod;
  assert.equal(typeof isSensitiveConfigPath, 'function');
  assert.equal(isSensitiveConfigPath('esa.accessKeySecret'), true);
  assert.equal(isSensitiveConfigPath('notifications.channels'), true);
  assert.equal(isSensitiveConfigPath('lucky.basicAuth.users'), true);
  assert.equal(isSensitiveConfigPath('gateway.listenPort'), false);
  assert.equal(isSensitiveConfigPath('notifications.enabled'), false);

  const current = baseConfig();
  const next = clone(current);
  const rawSecrets = {
    openToken: 'new-open-token-secret-9001',
    account: 'new-lucky-account-secret-9002',
    luckyPassword: 'new-lucky-password-secret-9003',
    basicPassword: 'new-basic-password-secret-9004',
    esaSecret: 'new-esa-secret-9005',
    esaKeyId: 'NEW-ESA-KEY-ID-9006',
    channelUrl: 'https://hooks.example.test/hook?access_token=CHANNELURLSECRET9007',
    channelToken: 'NEW-CHANNEL-TOKEN-9008',
    backupUrl: 'https://backup.example.test/repo?pass=BACKUPURLSECRET9009',
    backupUser: 'backup-user-secret-9010',
    backupPassword: 'new-backup-password-9011',
    backupSecretKey: 'NEW-BACKUP-SECRETKEY-9012',
    auditUrl: 'https://audit.example.test/hook?key=AUDITURLSECRET9013',
    auditSecret: 'NEW-AUDIT-SECRET-9014',
    auditToken: 'NEW-AUDIT-TOKEN-9015',
    panelToken: 'new-panel-token-secret-9016',
    tokenHash: 'new-token-hash-secret-9017',
    tokenSalt: 'new-token-salt-secret-9018',
  };
  next.panel.token = rawSecrets.panelToken;
  next.panel.tokens = [
    {
      ...next.panel.tokens[0],
      hash: rawSecrets.tokenHash,
      salt: rawSecrets.tokenSalt,
    },
  ];
  next.lucky.openToken = rawSecrets.openToken;
  next.lucky.account = rawSecrets.account;
  next.lucky.password = rawSecrets.luckyPassword;
  next.lucky.basicAuth = {
    enabled: true,
    reuse: true,
    users: [{ username: 'bob', password: rawSecrets.basicPassword }],
  };
  next.esa.accessKeySecret = rawSecrets.esaSecret;
  next.esa.accessKeyId = rawSecrets.esaKeyId;
  next.notifications.channels = [
    {
      id: 'ch-1',
      type: 'webhook',
      name: 'hook',
      url: rawSecrets.channelUrl,
      token: rawSecrets.channelToken,
      chatId: '',
      events: ['app_down'],
      enabled: true,
    },
  ];
  next.backup = {
    remote: {
      enabled: true,
      provider: 's3',
      url: rawSecrets.backupUrl,
      username: rawSecrets.backupUser,
      password: rawSecrets.backupPassword,
      secretKey: rawSecrets.backupSecretKey,
    },
  };
  next.audit = {
    enabled: true,
    url: rawSecrets.auditUrl,
    secret: rawSecrets.auditSecret,
    token: rawSecrets.auditToken,
  };

  const diff = diffConfig(current, next);
  const text = JSON.stringify(diff);
  for (const [name, secret] of Object.entries(rawSecrets)) {
    assert.ok(!text.includes(secret), `diff 序列化结果不得包含敏感原文 ${name}`);
  }

  const settingMap = new Map((diff.settings || []).map((s) => [s.path, s]));
  const expectedSecretPaths = [
    'lucky.openToken',
    'lucky.account',
    'lucky.password',
    'lucky.basicAuth.users',
    'esa.accessKeySecret',
    'esa.accessKeyId',
    'notifications.channels',
    'backup.remote.url',
    'backup.remote.username',
    'backup.remote.password',
    'backup.remote.secretKey',
    'audit.url',
    'audit.secret',
    'audit.token',
  ];
  for (const p of expectedSecretPaths) {
    const item = settingMap.get(p);
    assert.ok(item, `应包含敏感设置差异 ${p}`);
    assert.equal(item.secret, true, `${p} 应标记 secret:true`);
    assert.equal(item.before, MASK, `${p} before 应为 MASK`);
    assert.equal(item.after, MASK, `${p} after 应为 MASK`);
  }
  // 排除项不得出现
  assert.equal(settingMap.has('panel.token'), false);
  assert.equal(settingMap.has('panel.tokens'), false);
  assert.ok(!diff.settings.some((s) => s.path.startsWith('panel.tokens')));
  // 非敏感字段保持可读
  const backupEnabled = settingMap.get('backup.remote.enabled');
  if (backupEnabled) {
    // 新增 backup 默认配置后 before 为 false；旧配置缺少 backup 块时为 null
    assert.ok(['null', 'false'].includes(String(backupEnabled.before)));
    assert.equal(String(backupEnabled.after), 'true');
    assert.notEqual(backupEnabled.secret, true);
  }
});

// ======================== F1：GET /api/snapshots/:file/diff ========================

test('GET /api/snapshots/:file/diff：返回差异与 requiresSync，凭据脱敏，非法名 400/不存在 404', async () => {
  const current = baseConfig();
  current.esa.rootDomain = 'current-root.top';
  current.gateway.listenPort = 8443;
  current.apps = [
    mkApp('app-a', 'appa', { name: 'Current A', target: 'http://10.0.0.1:80' }),
    mkApp('app-b', 'appb', { name: 'Current B' }),
  ];
  writeCfg(current);

  const snapCfg = baseConfig();
  snapCfg.esa.rootDomain = 'snap-root.top';
  snapCfg.gateway.listenPort = 9443;
  snapCfg.lucky.openToken = 'snapshot-open-token-raw-secret-123456';
  snapCfg.apps = [
    mkApp('app-a', 'appa', {
      name: 'Snapshot A',
      target: 'http://10.0.0.2:80',
      customDomain: 'appa.cdn.alanmaster.top',
    }),
    mkApp('app-c', 'appc', { name: 'Snapshot C' }),
  ];
  writeCfg(snapCfg);
  const normalizedSnap = readConfig();
  normalizedSnap.panel.token = 'legacy-snapshot-panel-token-0123456789';
  normalizedSnap.panel.tokens = [
    makeTokenRecord('legacy-snapshot-token-0001', { id: 'legacy-tok', label: '旧令牌', scopes: ['admin'] }),
  ];
  const snapName = createSnapshotFile('差异快照', normalizedSnap, {
    file: 'snapshot-feat-diff.json',
    time: '2026-01-02T03:04:05.000Z',
  });
  writeCfg(current);
  clearOperations();

  const r = await getJson(`/api/snapshots/${encodeURIComponent(snapName)}/diff`, READ_PLAIN);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.file, snapName);
  assert.equal(r.data.label, '差异快照');
  assert.equal(r.data.time, '2026-01-02T03:04:05.000Z');
  const diff = r.data.diff;
  assert.ok(diff && diff.apps && diff.settings && diff.summary);
  assert.equal(r.data.summary.requiresSync, true);
  assert.deepEqual(r.data.summary, { ...diff.summary, requiresSync: true });
  assert.ok(diff.apps.added.some((a) => a.id === 'app-c'), '快照新增应用 app-c 应出现');
  assert.ok(diff.apps.removed.some((a) => a.id === 'app-b'), '快照缺失应用 app-b 应视为删除');
  assert.ok(diff.apps.changed.some((a) => a.id === 'app-a'), 'app-a 应有字段级变化');

  const settingMap = new Map(diff.settings.map((s) => [s.path, s]));
  assert.equal(settingMap.get('esa.rootDomain').before, 'current-root.top');
  assert.equal(settingMap.get('esa.rootDomain').after, 'snap-root.top');
  assert.equal(String(settingMap.get('gateway.listenPort').before), '8443');
  assert.equal(String(settingMap.get('gateway.listenPort').after), '9443');
  const openTokenDiff = settingMap.get('lucky.openToken');
  assert.ok(openTokenDiff, 'lucky.openToken 变化应出现');
  assert.equal(openTokenDiff.secret, true);
  assert.equal(openTokenDiff.before, MASK);
  assert.equal(openTokenDiff.after, MASK);

  // 快照中的历史遗留凭据、当前口令与 Token 表都不得出现在响应任何位置
  const rawSensitive = [
    'legacy-snapshot-panel-token-0123456789',
    'legacy-snapshot-token-0001',
    'snapshot-open-token-raw-secret-123456',
    current.lucky.openToken,
    CURRENT_TOKEN,
  ];
  for (const secret of rawSensitive) {
    assert.ok(!r.text.includes(secret), `diff 响应不得泄露原文: ${secret.slice(0, 8)}`);
  }
  assert.equal(settingMap.has('panel.token'), false);
  assert.equal(settingMap.has('panel.tokens'), false);

  // 非法文件名 / 路径穿越 → 400；不存在 → 404
  const badName = await getJson('/api/snapshots/not-a-snapshot.txt/diff', READ_PLAIN);
  assert.equal(badName.status, 400, badName.text);
  assert.match(String(badName.data.error || ''), /无效的快照文件/);
  const traversal = await getJson(
    `/api/snapshots/${encodeURIComponent('snapshot-..json')}/diff`,
    READ_PLAIN,
  );
  assert.equal(traversal.status, 400, traversal.text);
  const missing = await getJson('/api/snapshots/snapshot-missing-xyz.json/diff', READ_PLAIN);
  assert.equal(missing.status, 404, missing.text);
  assert.match(String(missing.data.error || ''), /快照不存在/);

  // 无差异快照：requiresSync=false
  const sameCfg = baseConfig();
  writeCfg(sameCfg);
  const normalizedSame = readConfig();
  const sameName = createSnapshotFile('无差异', normalizedSame, { file: 'snapshot-feat-same.json' });
  const same = await getJson(`/api/snapshots/${sameName}/diff`, READ_PLAIN);
  assert.equal(same.status, 200, same.text);
  assert.deepEqual(same.data.diff.summary, { added: 0, removed: 0, changed: 0, settings: 0 });
  assert.equal(same.data.summary.requiresSync, false);
});

// ======================== F1：POST /api/snapshots/restore 选择性恢复 ========================

test('POST restore 选择性恢复：仅恢复所选应用、全局设置与 Token 表不变、自动备份、清探测状态与 oplog 标记', async () => {
  const current = baseConfig();
  current.esa.rootDomain = 'current-root.top';
  current.gateway.listenPort = 8443;
  current.notifications.enabled = false;
  current.apps = [
    mkApp('app-a', 'appa', { name: 'Current A', target: 'http://10.0.0.1:80' }),
    mkApp('app-b', 'appb', { name: 'Current B' }),
    mkApp('app-c', 'appc', { name: 'Current C' }),
  ];
  writeCfg(current);

  const snapCfg = baseConfig();
  snapCfg.esa.rootDomain = 'snap-root.top';
  snapCfg.gateway.listenPort = 9443;
  snapCfg.notifications.enabled = true;
  snapCfg.apps = [
    mkApp('app-a', 'appa', {
      name: 'Snapshot A',
      target: 'http://10.0.0.2:80',
      customDomain: 'appa.cdn.alanmaster.top',
    }),
    mkApp('app-d', 'appd', { name: 'Snapshot D' }),
  ];
  writeCfg(snapCfg);
  const snapNorm = readConfig();
  const snapFile = saveSnapshot(snapNorm, '选择性快照');
  assert.ok(snapFile);
  const snapName = path.basename(snapFile);
  writeCfg(current);
  const expectedTokens = clone(readConfig().panel.tokens);

  const ghostTimer = setTimeout(() => {}, 60000);
  server.liveCheckState.set('ghost', { timer: ghostTimer, attempts: 1 });
  clearOperations();
  const snapshotsBefore = snapshotFiles().length;
  try {
    const r = await postJson('/api/snapshots/restore', {
      file: snapName,
      appIds: ['app-a', 'app-d', 'app-a'],
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.ok, true);
    assert.equal(r.data.requiresSync, true);
    assert.deepEqual(r.data.appIds, ['app-a', 'app-d'], 'appIds 应去重保持顺序');
    assert.ok(r.data.backup && /^snapshot-.*\.json$/.test(r.data.backup), '应返回自动备份文件名');
    assert.equal(r.data.config.panel.token, MASK);
    assert.ok(
      r.data.config.panel.tokens.every((t) => t.hash === MASK && t.salt === MASK),
      '响应中 Token hash/salt 应脱敏',
    );
    assert.ok(r.data.diff && r.data.summary, '响应应包含 diff 与 summary');
    assert.equal(r.data.diff.apps.changed.length, 1);
    assert.equal(r.data.diff.apps.changed[0].id, 'app-a');
    assert.equal(r.data.diff.apps.added.length, 1);
    assert.equal(r.data.diff.apps.added[0].id, 'app-d');
    assert.equal(r.data.diff.apps.removed.length, 0);
    assert.deepEqual(r.data.diff.settings, [], '选择性恢复不改全局设置');
    assert.deepEqual(r.data.summary, { added: 1, removed: 0, changed: 1, settings: 0, requiresSync: true });
    assert.ok(!r.text.includes(CURRENT_TOKEN), '响应不得包含当前口令明文');

    const disk = readCfgFile();
    assert.equal(disk.panel.token, CURRENT_TOKEN, '当前面板口令必须保留');
    assert.deepEqual(disk.panel.tokens, expectedTokens, 'Token 表必须保留');
    assert.equal(disk.esa.rootDomain, 'current-root.top', '快照中的全局根域不得应用');
    assert.equal(disk.gateway.listenPort, 8443, '全局网关端口保持当前值');
    assert.equal(disk.notifications.enabled, false, '全局通知开关保持当前值');
    assert.deepEqual(
      disk.apps.map((a) => a.id),
      ['app-a', 'app-b', 'app-c', 'app-d'],
      '已选应用原位覆盖/追加，未选应用保持当前',
    );
    const byId = new Map(disk.apps.map((a) => [a.id, a]));
    assert.equal(byId.get('app-a').name, 'Snapshot A');
    assert.equal(byId.get('app-a').target, 'http://10.0.0.2');
    assert.equal(byId.get('app-a').customDomain, 'appa.cdn.alanmaster.top');
    assert.equal(byId.get('app-b').name, 'Current B');
    assert.equal(byId.get('app-c').name, 'Current C');
    assert.equal(byId.get('app-d').name, 'Snapshot D');

    assert.equal(server.liveCheckState.size, 0, '恢复后应清空 liveCheckState');
    assert.equal(snapshotFiles().length, snapshotsBefore + 1, '应新增恢复前自动备份快照');
    const backupPath = path.join(SNAPSHOT_DIR, r.data.backup);
    assert.ok(fs.existsSync(backupPath), '自动备份文件应存在');
    const backupData = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    assert.equal(backupData.label, '恢复前自动备份');
    assert.equal(backupData.config.panel.token, '', '自动备份快照不得含口令明文');
    assert.equal(backupData.config.esa.rootDomain, 'current-root.top');
    assert.deepEqual(
      backupData.config.apps.map((a) => a.id),
      ['app-a', 'app-b', 'app-c'],
      '自动备份应是恢复前配置',
    );

    const ops = readOperations({ action: 'snapshot_restore' });
    assert.equal(ops.length, 1);
    assert.equal(ops[0].status, 'ok');
    assert.equal(ops[0].snapshotFile, snapName);
    assert.ok(ops[0].summary.includes('选择性恢复 2 个应用'), `oplog 应标记选择性恢复数量：${ops[0].summary}`);
    assert.ok(ops[0].summary.includes(r.data.backup), 'oplog summary 应包含自动备份文件名');
    assert.ok(
      !ops[0].target || ops[0].target === '' || (typeof ops[0].target === 'object' && Object.keys(ops[0].target).length === 0),
      'oplog target 应保持为空',
    );
  } finally {
    clearTimeout(ghostTimer);
    clearLiveChecks();
  }
});

test('POST restore dryRun：仅校验并返回 diff/summary/requiresSync，不写盘不备份不记 oplog 不清理探测状态不部署', async () => {
  const current = baseConfig();
  current.esa.rootDomain = 'current-root.top';
  current.gateway.listenPort = 8443;
  current.apps = [
    mkApp('app-a', 'appa', { name: 'Current A', target: 'http://10.0.0.1:80' }),
    mkApp('app-b', 'appb', { name: 'Current B' }),
  ];
  writeCfg(current);

  const snapCfg = baseConfig();
  snapCfg.esa.rootDomain = 'snap-root.top';
  snapCfg.gateway.listenPort = 9443;
  snapCfg.apps = [
    mkApp('app-a', 'appa', { name: 'Snapshot A', target: 'http://10.0.0.2:80' }),
    mkApp('app-d', 'appd', { name: 'Snapshot D' }),
  ];
  writeCfg(snapCfg);
  const snapName = path.basename(saveSnapshot(readConfig(), 'dryrun快照'));
  writeCfg(current);

  const ghostTimer = setTimeout(() => {}, 60000);
  server.liveCheckState.set('ghost', { timer: ghostTimer, attempts: 1 });
  clearOperations();
  const beforeRaw = fs.readFileSync(CFG, 'utf8');
  const snapshotsBefore = snapshotFiles().length;
  state.fetchCalls = [];
  try {
    // 1) 整包 dryRun（即使带 redeploy 也不得触发远端部署）
    const full = await postJson('/api/snapshots/restore', { file: snapName, dryRun: true, redeploy: true });
    assert.equal(full.status, 200, full.text);
    assert.equal(full.data.ok, true);
    assert.equal(full.data.dryRun, true);
    assert.equal(full.data.requiresSync, true);
    assert.ok(full.data.diff && full.data.summary);
    assert.deepEqual(full.data.summary, { ...full.data.diff.summary, requiresSync: true });
    const settingsMap = new Map(full.data.diff.settings.map((s) => [s.path, s]));
    assert.equal(settingsMap.get('esa.rootDomain').before, 'current-root.top');
    assert.equal(settingsMap.get('esa.rootDomain').after, 'snap-root.top');
    assert.equal(String(settingsMap.get('gateway.listenPort').after), '9443');
    assert.ok(full.data.diff.apps.added.some((a) => a.id === 'app-d'));
    assert.ok(full.data.diff.apps.removed.some((a) => a.id === 'app-b'));

    // 2) 选择性 dryRun：全局设置无差异，仅所选应用差异
    const selective = await postJson('/api/snapshots/restore', {
      file: snapName,
      appIds: ['app-a', 'app-d'],
      dryRun: true,
    });
    assert.equal(selective.status, 200, selective.text);
    assert.equal(selective.data.ok, true);
    assert.equal(selective.data.dryRun, true);
    assert.equal(selective.data.requiresSync, true);
    assert.deepEqual(selective.data.diff.settings, []);
    assert.equal(selective.data.diff.apps.changed.length, 1);
    assert.equal(selective.data.diff.apps.changed[0].id, 'app-a');
    assert.equal(selective.data.diff.apps.added.length, 1);
    assert.equal(selective.data.diff.apps.added[0].id, 'app-d');
    assert.equal(selective.data.diff.apps.removed.length, 0);
    assert.deepEqual(selective.data.summary, { added: 1, removed: 0, changed: 1, settings: 0, requiresSync: true });

    // 无任何副作用
    assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, 'dryRun 不得修改配置磁盘');
    assert.equal(snapshotFiles().length, snapshotsBefore, 'dryRun 不得生成自动备份快照');
    assert.equal(readOperations().length, 0, 'dryRun 不得写入 oplog');
    assert.equal(server.liveCheckState.has('ghost'), true, 'dryRun 不得清理 liveCheckState');
    assert.equal(state.fetchCalls.length, 0, 'dryRun 不得调用 Lucky/ESA 远端');
    assert.equal(state.esaCreates.length, 0);
    assert.equal(state.rulePuts.length, 0);
  } finally {
    clearTimeout(ghostTimer);
    clearLiveChecks();
  }
});

test('POST restore appIds 校验与选择性删除：非法 appIds 返回 400 不落盘；所选快照缺失应用被删除', async () => {
  const current = baseConfig();
  current.esa.rootDomain = 'current-root.top';
  current.apps = [
    mkApp('app-a', 'appa', { name: 'Current A' }),
    mkApp('app-b', 'appb', { name: 'Current B' }),
    mkApp('app-c', 'appc', { name: 'Current C' }),
  ];
  writeCfg(current);

  const snapCfg = baseConfig();
  snapCfg.esa.rootDomain = 'snap-root.top';
  snapCfg.apps = [mkApp('app-a', 'appa', { name: 'Snapshot A' })];
  writeCfg(snapCfg);
  const snapName = path.basename(saveSnapshot(readConfig(), '删除测试快照'));
  writeCfg(current);

  const ghostTimer = setTimeout(() => {}, 60000);
  server.liveCheckState.set('ghost', { timer: ghostTimer, attempts: 1 });
  clearOperations();
  const beforeRaw = fs.readFileSync(CFG, 'utf8');
  const snapshotsBefore = snapshotFiles().length;
  try {
    const cases = [
      { appIds: [], re: /appIds/ },
      { appIds: ['app-a', 123], re: /appIds/ },
      { appIds: ['', 'app-a'], re: /appIds/ },
      { appIds: ['ghost-app'], re: /找不到应用/ },
    ];
    for (const item of cases) {
      const res = await postJson('/api/snapshots/restore', { file: snapName, appIds: item.appIds });
      assert.equal(res.status, 400, `appIds=${JSON.stringify(item.appIds)} 应返回 400：${res.text}`);
      assert.match(String(res.data.error || ''), item.re);
      assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '非法 appIds 不得修改配置');
      assert.equal(snapshotFiles().length, snapshotsBefore, '非法 appIds 不得创建备份快照');
      assert.equal(server.liveCheckState.has('ghost'), true, '非法请求不得清理 liveCheckState');
    }
    assert.equal(readOperations().length, 0, '非法 appIds 不得写 oplog');

    // 只选 app-b：快照中不存在 → 从当前配置删除；其他应用与全局设置保持不变
    const del = await postJson('/api/snapshots/restore', { file: snapName, appIds: ['app-b'] });
    assert.equal(del.status, 200, del.text);
    assert.equal(del.data.ok, true);
    assert.deepEqual(del.data.appIds, ['app-b']);
    assert.equal(del.data.diff.apps.removed.length, 1);
    assert.equal(del.data.diff.apps.removed[0].id, 'app-b');
    assert.equal(del.data.diff.apps.changed.length, 0);
    assert.equal(del.data.diff.apps.added.length, 0);
    assert.deepEqual(del.data.diff.settings, []);
    assert.equal(del.data.summary.removed, 1);

    const disk = readCfgFile();
    assert.deepEqual(disk.apps.map((a) => a.id), ['app-a', 'app-c'], '仅删除 app-b');
    assert.equal(disk.apps.find((a) => a.id === 'app-a').name, 'Current A', '未选应用不被快照覆盖');
    assert.equal(disk.esa.rootDomain, 'current-root.top', '全局设置保持当前');
    assert.equal(disk.panel.token, CURRENT_TOKEN);
    assert.equal(server.liveCheckState.size, 0, '成功后应清理 liveCheckState');
    const ops = readOperations({ action: 'snapshot_restore' });
    assert.equal(ops.length, 1);
    assert.ok(ops[0].summary.includes('选择性恢复 1 个应用'));
  } finally {
    clearTimeout(ghostTimer);
    clearLiveChecks();
  }
});

test('POST restore 选择性恢复 host 冲突返回 400 不写盘；非数组 appIds 视为整包恢复', async () => {
  const current = baseConfig();
  current.esa.rootDomain = 'current-root.top';
  current.apps = [
    mkApp('app-x', 'appx', { name: 'Taken Host', customDomain: 'taken.cdn.alanmaster.top' }),
    mkApp('app-a', 'appa', { name: 'Current A' }),
  ];
  writeCfg(current);

  // 快照中 app-a 使用与未选 app-x 相同的 customDomain → 选择性恢复必须拒绝
  const conflictSnap = baseConfig();
  conflictSnap.esa.rootDomain = 'current-root.top';
  conflictSnap.apps = [
    mkApp('app-a', 'appa', { name: 'Snapshot Conflicting A', customDomain: 'taken.cdn.alanmaster.top' }),
  ];
  writeCfg(conflictSnap);
  const conflictName = path.basename(saveSnapshot(readConfig(), '冲突快照'));
  writeCfg(current);
  clearOperations();
  const beforeRaw = fs.readFileSync(CFG, 'utf8');
  const snapshotsBefore = snapshotFiles().length;
  const conflict = await postJson('/api/snapshots/restore', { file: conflictName, appIds: ['app-a'] });
  assert.equal(conflict.status, 400, conflict.text);
  assert.match(String(conflict.data.error || ''), /冲突/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, 'host 冲突不得写盘');
  assert.equal(snapshotFiles().length, snapshotsBefore, '校验失败不得生成备份快照');

  // 非数组 appIds → 按整包恢复处理
  const fullSnap = baseConfig();
  fullSnap.esa.rootDomain = 'full-snap-root.top';
  fullSnap.gateway.listenPort = 9543;
  fullSnap.apps = [mkApp('full-d', 'fulld', { name: 'Full D' })];
  writeCfg(fullSnap);
  const fullName = path.basename(saveSnapshot(readConfig(), '整包快照'));
  writeCfg(current);
  clearOperations();
  const full = await postJson('/api/snapshots/restore', { file: fullName, appIds: 'not-an-array' });
  assert.equal(full.status, 200, full.text);
  assert.equal(full.data.ok, true);
  assert.equal(full.data.appIds, undefined, '整包恢复不应返回 appIds');
  const disk = readCfgFile();
  assert.equal(disk.esa.rootDomain, 'full-snap-root.top', '非数组 appIds 应整包恢复全局设置');
  assert.equal(disk.gateway.listenPort, 9543);
  assert.deepEqual(disk.apps.map((a) => a.id), ['full-d']);
  assert.ok(full.data.diff.settings.some((s) => s.path === 'esa.rootDomain'));
  assert.ok(full.data.summary.settings > 0);
  const ops = readOperations({ action: 'snapshot_restore' });
  assert.equal(ops.length, 1);
  assert.ok(!ops[0].summary.includes('选择性恢复'), '整包恢复 oplog 不应标记选择性恢复');
  assert.ok(ops[0].summary.includes('恢复快照'));
});

// ======================== F1：选择性恢复 + redeploy 仅同步所选应用 ========================

function deployBaseConfig() {
  const cfg = baseConfig();
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.pathPrefix = '/master';
  cfg.lucky.openToken = 'deploy-open-token-secret-0001';
  cfg.lucky.account = '';
  cfg.lucky.password = '';
  cfg.lucky.basicAuth = { enabled: false, reuse: true, users: [] };
  cfg.lucky.ddnsTasks = { ipv6: 'T_AAAA', esa: 'T_CNAME', other: '' };
  cfg.esa.accessKeyId = 'ak';
  cfg.esa.accessKeySecret = 'sk';
  cfg.esa.siteId = 123;
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.gateway.ruleKey = 'gw-key';
  cfg.gateway.listenPort = 8443;
  cfg.metrics.enabled = false;
  return cfg;
}

function setupDeployState() {
  state.rules = [gatewayRule([])];
  state.rulesFail = false;
  state.rulePuts = [];
  state.rulePosts = [];
  state.esaRecords = [];
  state.esaCertificates = [
    esaCert(new Date(Date.now() + 60 * DAY).toISOString(), ['*.cdn.alanmaster.top']),
  ];
  state.esaCreates = [];
  state.esaUpdates = [];
  state.esaDeletes = [];
  state.tasks = [ddnsTask('T_CNAME', 'CNAME'), ddnsTask('T_AAAA', 'AAAA')];
  state.ddnsPuts = [];
  state.ddnsPutFail = false;
  state.fetchCalls = [];
}

test('POST restore redeploy + appIds：仅重新同步所选应用，未选应用与全局设置保持不变', async () => {
  const current = deployBaseConfig();
  current.apps = [
    mkApp('sel-a', 'sela', {
      name: 'Current A',
      target: 'http://192.168.1.50:8080',
      luckyEnabled: false,
      esaEnabled: true,
    }),
    mkApp('sel-b', 'selb', {
      name: 'Current B',
      target: 'http://192.168.1.51:8081',
      luckyEnabled: false,
      esaEnabled: true,
    }),
  ];
  writeCfg(current);

  const snapCfg = deployBaseConfig();
  snapCfg.gateway.listenPort = 9443;
  snapCfg.apps = [
    mkApp('sel-a', 'sela', {
      name: 'Snapshot A',
      target: 'http://192.168.1.52:8082',
      luckyEnabled: false,
      esaEnabled: true,
    }),
  ];
  writeCfg(snapCfg);
  const snapName = path.basename(saveSnapshot(readConfig(), '选择性部署快照'));
  writeCfg(current);
  setupDeployState();
  clearOperations();

  const r = await postJson('/api/snapshots/restore', {
    file: snapName,
    appIds: ['sel-a'],
    redeploy: true,
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.redeploy, true);
  assert.deepEqual(r.data.appIds, ['sel-a']);
  assert.ok(r.data.deployed && Array.isArray(r.data.deployed.items), '应返回 deployed.items');
  assert.equal(r.data.deployed.items.length, 1, '仅同步 1 个所选应用');
  assert.equal(r.data.deployed.items[0].appId, 'sel-a');
  assert.equal(r.data.deployed.items[0].status, 'ok', JSON.stringify(r.data.deployed.items[0].logs));

  const disk = readCfgFile();
  assert.equal(disk.esa.rootDomain, 'alanmaster.top');
  assert.equal(disk.gateway.listenPort, 8443, '选择性恢复不得应用快照全局设置');
  assert.equal(disk.panel.token, CURRENT_TOKEN);
  assert.deepEqual(disk.apps.map((a) => a.id), ['sel-a', 'sel-b']);
  assert.equal(disk.apps.find((a) => a.id === 'sel-a').name, 'Snapshot A');
  assert.equal(disk.apps.find((a) => a.id === 'sel-b').name, 'Current B');

  assert.ok(
    state.esaCreates.some((c) => c && c.recordName === 'sela.cdn.alanmaster.top'),
    '应为所选应用创建 ESA 加速域名',
  );
  assert.ok(
    !state.esaCreates.some((c) => c && String(c.recordName || '').includes('selb')),
    '不得为未选应用创建 ESA 加速域名',
  );
  const remoteText = JSON.stringify({ fetchCalls: state.fetchCalls, rules: state.rulePuts, esa: state.esaCreates });
  assert.ok(!remoteText.includes('sel-b') && !remoteText.includes('selb.'), '远端同步不得涉及未选应用');

  const ops = readOperations({ action: 'snapshot_restore' });
  assert.equal(ops.length, 1);
  assert.equal(ops[0].status, 'ok');
  assert.ok(ops[0].summary.includes('选择性恢复 1 个应用'), `oplog 应标记选择性恢复：${ops[0].summary}`);
  assert.ok(ops[0].summary.includes('重新同步'), 'oplog 应标记重新同步');
});

test('POST restore redeploy + appIds：所选应用在快照中缺失（仅删除）时不触达远端并成功返回空 items', async () => {
  const current = deployBaseConfig();
  current.apps = [
    mkApp('sel-a', 'sela', {
      name: 'Current A',
      target: 'http://192.168.1.50:8080',
      luckyEnabled: false,
      esaEnabled: true,
    }),
    mkApp('sel-b', 'selb', {
      name: 'Current B',
      target: 'http://192.168.1.51:8081',
      luckyEnabled: false,
      esaEnabled: true,
    }),
  ];
  writeCfg(current);

  const snapCfg = deployBaseConfig();
  snapCfg.apps = [
    mkApp('sel-a', 'sela', {
      name: 'Current A',
      target: 'http://192.168.1.50:8080',
      luckyEnabled: false,
      esaEnabled: true,
    }),
  ];
  writeCfg(snapCfg);
  const snapName = path.basename(saveSnapshot(readConfig(), '仅删除快照'));
  writeCfg(current);
  setupDeployState();
  clearOperations();

  const r = await postJson('/api/snapshots/restore', {
    file: snapName,
    appIds: ['sel-b'],
    redeploy: true,
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.redeploy, true);
  assert.deepEqual(r.data.appIds, ['sel-b']);
  assert.ok(r.data.deployed && Array.isArray(r.data.deployed.items));
  assert.equal(r.data.deployed.items.length, 0);
  const disk = readCfgFile();
  assert.deepEqual(disk.apps.map((a) => a.id), ['sel-a']);
  assert.equal(state.esaCreates.length, 0);
  assert.equal(state.esaUpdates.length, 0);
  assert.equal(state.esaDeletes.length, 0);
  assert.equal(state.rulePuts.length, 0);
  assert.equal(state.rulePosts.length, 0);
  assert.equal(state.fetchCalls.length, 0, '无待同步应用时不应调用 Lucky 远端');
  const ops = readOperations({ action: 'snapshot_restore' });
  assert.equal(ops.length, 1);
  assert.equal(ops[0].status, 'ok');
  assert.ok(ops[0].summary.includes('选择性恢复 1 个应用'));
});

// ======================== G2：配置导入 dryRun + 自动备份 ========================

test('POST /api/config/import dryRun：返回掩码 diff、无任何副作用，且与正式导入共享校验', async () => {
  const current = baseConfig();
  current.esa.rootDomain = 'old.top';
  current.gateway.listenPort = 8443;
  current.apps = [mkApp('old-a', 'olda', { name: 'Old A' })];
  writeCfg(current);
  const beforeRaw = fs.readFileSync(CFG, 'utf8');
  clearOperations();

  const incoming = {
    esa: { rootDomain: 'imported.top' },
    gateway: { listenPort: 9443 },
    apps: [mkApp('imp-1', 'imp1', { name: 'Imported', target: 'http://10.9.8.7:8080' })],
  };
  const r = await postJson('/api/config/import', { config: incoming, dryRun: true });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.dryRun, true);
  assert.ok(r.data.diff && r.data.diff.apps && r.data.diff.settings);
  const settingMap = new Map(r.data.diff.settings.map((s) => [s.path, s]));
  assert.equal(settingMap.get('esa.rootDomain').before, 'old.top');
  assert.equal(settingMap.get('esa.rootDomain').after, 'imported.top');
  assert.equal(String(settingMap.get('gateway.listenPort').before), '8443');
  assert.equal(String(settingMap.get('gateway.listenPort').after), '9443');
  const openTokenDiff = settingMap.get('lucky.openToken');
  assert.ok(openTokenDiff, '导入后 Lucky 凭据变化应出现在差异');
  assert.equal(openTokenDiff.secret, true);
  assert.equal(openTokenDiff.before, MASK);
  assert.equal(openTokenDiff.after, MASK);
  assert.ok(!settingMap.has('panel.token'), '面板口令应排除');
  assert.ok(!settingMap.has('panel.tokens'), 'Token 表应排除');
  assert.ok(r.data.diff.apps.added.some((a) => a.id === 'imp-1'));
  assert.ok(r.data.diff.apps.removed.some((a) => a.id === 'old-a'));
  assert.ok(!r.text.includes(CURRENT_TOKEN), 'dryRun 响应不得含当前口令明文');
  assert.ok(!r.text.includes(current.lucky.openToken), 'dryRun 响应不得含 Lucky OpenToken 原文');
  assert.ok(!r.text.includes(current.esa.accessKeySecret), 'dryRun 响应不得含 ESA Secret 原文');
  assert.ok(!r.text.includes(current.lucky.basicAuth.users[0].password), 'dryRun 响应不得含 basicAuth 口令原文');

  // 无副作用
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, 'dryRun 不得写盘');
  assert.equal(snapshotFiles().length, 0, 'dryRun 不得生成自动备份快照');
  assert.equal(readOperations().length, 0, 'dryRun 不得写 oplog');

  // 外部真实口令被忽略（与正式导入相同），diff 不含口令且排除口令字段
  const externalPlain = '{{SECRET_5uzzbtp3}}';
  const ext = await postJson('/api/config/import', {
    config: { panel: { token: externalPlain }, esa: { rootDomain: 'imported.top' } },
    dryRun: true,
  });
  assert.equal(ext.status, 200, ext.text);
  assert.equal(ext.data.ok, true);
  assert.equal(ext.data.dryRun, true);
  assert.ok(!ext.text.includes(externalPlain), '外部真实口令不得出现在响应');
  assert.ok(!ext.data.diff.settings.some((s) => s.path === 'panel.token'));
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw);
  assert.equal(snapshotFiles().length, 0);
  assert.equal(readOperations().length, 0);

  // 共享校验：invalid / MASK 口令 / 弱口令 / 重复应用 ID / host 冲突 / 清空根域 均被拒绝且无副作用
  const invalidCases = [
    { body: { config: 'oops', dryRun: true }, re: /导入内容无效/, exactStatus: null },
    { body: { config: { panel: { token: MASK } }, dryRun: true }, re: /掩码|\*{8}/, exactStatus: null },
    { body: { config: { panel: { token: 'short' } }, dryRun: true }, re: /16/, exactStatus: null },
    {
      body: {
        config: { apps: [mkApp('dup', 'd1'), mkApp('dup', 'd2')] },
        dryRun: true,
      },
      re: /重复/,
      exactStatus: 400,
    },
    {
      body: {
        config: {
          apps: [
            mkApp('c1', 'c1', { customDomain: 'same.cdn.alanmaster.top' }),
            mkApp('c2', 'c2', { customDomain: 'same.cdn.alanmaster.top' }),
          ],
        },
        dryRun: true,
      },
      re: /冲突/,
      exactStatus: 400,
    },
    { body: { config: { esa: { rootDomain: '' } }, dryRun: true }, re: /根域/, exactStatus: 400 },
  ];
  for (const item of invalidCases) {
    const bad = await postJson('/api/config/import', item.body);
    assert.ok(bad.status >= 400, `应拒绝: ${JSON.stringify(item.body)} -> ${bad.status} ${bad.text}`);
    if (item.exactStatus !== null) assert.equal(bad.status, item.exactStatus, bad.text);
    assert.match(String(bad.data.error || ''), item.re);
    assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, '校验失败不得写盘');
    assert.equal(snapshotFiles().length, 0, '校验失败不得生成备份快照');
    assert.equal(readOperations().length, 0, 'dryRun 校验失败不得写 oplog');
  }
});

test('POST /api/config/import 正式导入：写盘前自动备份为快照，响应与 oplog 带备份文件名', async () => {
  const current = baseConfig();
  current.esa.rootDomain = 'old.top';
  current.gateway.listenPort = 8443;
  current.apps = [mkApp('old-a', 'olda', { name: 'Old A' })];
  writeCfg(current);
  const expectedTokens = clone(readConfig().panel.tokens);
  clearOperations();
  logsStore.getServerLogs().length = 0;

  const incoming = {
    esa: { rootDomain: 'imported.top' },
    gateway: { listenPort: 9443 },
    apps: [mkApp('imp-1', 'imp1', { name: 'Imported', target: 'http://10.9.8.7:8080' })],
  };
  const r = await postJson('/api/config/import', { config: incoming }, ADMIN_PLAIN);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.ok(r.data.backup && /^snapshot-.*\.json$/.test(r.data.backup), '响应应返回自动备份文件名');
  assert.match(String(r.data.message || ''), /面板访问口令保持当前设置/);
  assert.equal(r.data.config.panel.token, MASK);
  assert.ok(
    r.data.config.panel.tokens.every((t) => t.hash === MASK && t.salt === MASK),
    '响应中 Token hash/salt 应脱敏',
  );
  assert.ok(!r.text.includes(CURRENT_TOKEN), '响应不得包含当前口令原文');

  const backupPath = path.join(SNAPSHOT_DIR, r.data.backup);
  assert.ok(fs.existsSync(backupPath), '导入前自动备份快照文件应存在');
  const backupData = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
  assert.equal(backupData.label, '导入前自动备份');
  assert.equal(backupData.config.panel.token, '', '导入前快照不得含当前口令明文');
  assert.equal(backupData.config.esa.rootDomain, 'old.top', '自动备份应为导入前配置');
  assert.equal(backupData.config.gateway.listenPort, 8443);
  assert.deepEqual(backupData.config.apps.map((a) => a.id), ['old-a']);

  const disk = readCfgFile();
  assert.equal(disk.esa.rootDomain, 'imported.top');
  assert.equal(disk.gateway.listenPort, 9443);
  assert.deepEqual(disk.apps.map((a) => a.id), ['imp-1']);
  assert.equal(disk.panel.token, CURRENT_TOKEN, '导入不得更换当前口令');
  assert.deepEqual(disk.panel.tokens, expectedTokens, '导入不得改动 Token 表');

  const ops = readOperations({ action: 'config_import' });
  assert.equal(ops.length, 1);
  assert.equal(ops[0].status, 'ok');
  assert.ok(ops[0].summary.includes(r.data.backup), `oplog summary 应包含备份文件名：${ops[0].summary}`);
  const opsText = fs.readFileSync(OPS_FILE, 'utf8');
  assert.ok(!opsText.includes(CURRENT_TOKEN), 'oplog 不得包含口令原文');
});

test('POST /api/config/import：自动备份失败不阻断导入，响应 backupError 且记录警告', async () => {
  const current = baseConfig();
  current.esa.rootDomain = 'old.top';
  writeCfg(current);
  clearOperations();
  logsStore.getServerLogs().length = 0;

  // 用普通文件占住 snapshots 目录，使 saveSnapshot 失败（返回 null）
  fs.rmSync(SNAPSHOT_DIR, { recursive: true, force: true });
  fs.writeFileSync(SNAPSHOT_DIR, 'blocker', 'utf8');
  const origConsoleError = console.error;
  console.error = () => {};
  let r;
  try {
    r = await postJson('/api/config/import', {
      config: { esa: { rootDomain: 'failed-backup.top' }, gateway: { listenPort: 9443 } },
    });
  } finally {
    console.error = origConsoleError;
  }
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true, '备份失败时导入仍应成功');
  assert.ok(!r.data.backup, '备份失败时 backup 应为空');
  assert.ok(r.data.backupError && String(r.data.backupError).length > 0, '应返回 backupError 说明');
  assert.equal(r.data.config.esa.rootDomain, 'failed-backup.top');
  const disk = readCfgFile();
  assert.equal(disk.esa.rootDomain, 'failed-backup.top', '配置应正常写入');
  assert.equal(disk.panel.token, CURRENT_TOKEN, '口令仍应保留');
  assert.equal(disk.gateway.listenPort, 9443);

  const logsText = logsStore
    .getServerLogs()
    .map((entry) => `${entry.step || ''} ${entry.status || ''} ${entry.detail || ''}`)
    .join('\n');
  assert.match(logsText, /备份/, '应在服务端日志记录自动备份失败警告');
  const ops = readOperations({ action: 'config_import' });
  assert.equal(ops.length, 1);
  assert.equal(ops[0].status, 'ok');
  assert.match(ops[0].summary, /导入配置|自动备份|备份失败/);
});

// ======================== G4：oplog 分页/时间过滤 + /api/history ========================

const OPS_FIXTURE = [
  {
    time: '2026-03-01T00:00:01.000Z',
    action: 'deploy',
    target: { appId: 'a1', prefix: 'a1' },
    status: 'ok',
    summary: 'op1',
  },
  {
    time: '2026-03-01T00:00:02.000Z',
    action: 'app_patch',
    target: { appId: 'a1', prefix: 'a1' },
    status: 'failed',
    summary: 'op2',
  },
  {
    time: '2026-03-01T00:00:03.000Z',
    action: 'deploy',
    target: { appId: 'a2', prefix: 'a2' },
    status: 'ok',
    summary: 'op3',
  },
  {
    time: '2026-03-01T00:00:04.000Z',
    action: 'config_import',
    target: '',
    status: 'ok',
    summary: 'op4',
  },
  {
    time: '2026-03-01T00:00:05.000Z',
    action: 'deploy',
    target: { appId: 'a1', prefix: 'a1' },
    status: 'partial',
    summary: 'op5',
  },
];
const T1 = Date.parse('2026-03-01T00:00:01.000Z');
const T2 = Date.parse('2026-03-01T00:00:02.000Z');
const T3 = Date.parse('2026-03-01T00:00:03.000Z');
const T4 = Date.parse('2026-03-01T00:00:04.000Z');
const T5 = Date.parse('2026-03-01T00:00:05.000Z');

function seedOperations() {
  for (const entry of OPS_FIXTURE) appendOperation(entry);
}

test('lib/oplog readOperations/exportOperations：offset/since/until、先过滤后分页、total/hasMore 与数组兼容', () => {
  seedOperations();

  const all = readOperations({ limit: 10 });
  assert.equal(Array.isArray(all), true);
  assert.equal(all.length, 5);
  assert.equal(all.total, 5);
  assert.equal(all.hasMore, false);
  assert.deepEqual(all.map((o) => o.summary), ['op5', 'op4', 'op3', 'op2', 'op1']);
  assert.deepEqual(Object.keys(all), ['0', '1', '2', '3', '4'], 'total/hasMore 不应变为可枚举元素');
  const serialized = JSON.parse(JSON.stringify(all));
  assert.equal(Array.isArray(serialized), true);
  assert.equal(serialized.length, 5);
  assert.equal(Object.prototype.hasOwnProperty.call(serialized, 'total'), false);
  assert.equal(readOperations().length, 5);
  assert.equal(readOperations().total, 5);
  assert.equal(readOperations().hasMore, false);

  const page1 = readOperations({ limit: 2 });
  assert.deepEqual(page1.map((o) => o.summary), ['op5', 'op4']);
  assert.equal(page1.total, 5);
  assert.equal(page1.hasMore, true);
  const page2 = readOperations({ limit: 2, offset: 2 });
  assert.deepEqual(page2.map((o) => o.summary), ['op3', 'op2']);
  assert.equal(page2.total, 5);
  assert.equal(page2.hasMore, true);
  const page3 = readOperations({ limit: 2, offset: 4 });
  assert.deepEqual(page3.map((o) => o.summary), ['op1']);
  assert.equal(page3.total, 5);
  assert.equal(page3.hasMore, false);
  const beyond = readOperations({ limit: 2, offset: 10 });
  assert.deepEqual(beyond.map((o) => o.summary), []);
  assert.equal(beyond.total, 5);
  assert.equal(beyond.hasMore, false);

  // 先过滤再分页计数
  const deployPage = readOperations({ action: 'deploy', limit: 2 });
  assert.deepEqual(deployPage.map((o) => o.summary), ['op5', 'op3']);
  assert.equal(deployPage.total, 3);
  assert.equal(deployPage.hasMore, true);
  const deployNext = readOperations({ action: 'deploy', limit: 2, offset: 2 });
  assert.deepEqual(deployNext.map((o) => o.summary), ['op1']);
  assert.equal(deployNext.total, 3);
  assert.equal(deployNext.hasMore, false);

  const byApp = readOperations({ appId: 'a1', limit: 10 });
  assert.deepEqual(byApp.map((o) => o.summary), ['op5', 'op2', 'op1']);
  assert.equal(byApp.total, 3);
  const byStatus = readOperations({ status: 'failed', limit: 10 });
  assert.deepEqual(byStatus.map((o) => o.summary), ['op2']);
  assert.equal(byStatus.total, 1);
  const combined = readOperations({ action: 'deploy', appId: 'a1', status: 'partial', limit: 10 });
  assert.deepEqual(combined.map((o) => o.summary), ['op5']);
  assert.equal(combined.total, 1);

  // since / until 闭区间；支持毫秒数与 ISO 字符串
  const sinceOnly = readOperations({ since: T2, limit: 10 });
  assert.deepEqual(sinceOnly.map((o) => o.summary), ['op5', 'op4', 'op3', 'op2']);
  assert.equal(sinceOnly.total, 4);
  const untilOnly = readOperations({ until: T4, limit: 10 });
  assert.deepEqual(untilOnly.map((o) => o.summary), ['op4', 'op3', 'op2', 'op1']);
  assert.equal(untilOnly.total, 4);
  const both = readOperations({ since: T2, until: T4, limit: 10 });
  assert.deepEqual(both.map((o) => o.summary), ['op4', 'op3', 'op2']);
  assert.equal(both.total, 3);
  const isoSince = readOperations({ since: '2026-03-01T00:00:04.000Z', limit: 10 });
  assert.deepEqual(isoSince.map((o) => o.summary), ['op5', 'op4']);
  assert.equal(isoSince.total, 2);
  const rangePaged = readOperations({ since: T2, until: T4, offset: 1, limit: 1 });
  assert.deepEqual(rangePaged.map((o) => o.summary), ['op3']);
  assert.equal(rangePaged.total, 3);
  assert.equal(rangePaged.hasMore, true);

  // exportOperations：无过滤与旧版一致（oldest→newest）；带过滤条件保持同一过滤逻辑
  const oldExport = exportOperations()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.deepEqual(oldExport.map((o) => o.summary), ['op1', 'op2', 'op3', 'op4', 'op5']);
  const emptyOptsExport = exportOperations({})
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.deepEqual(emptyOptsExport.map((o) => o.summary), ['op1', 'op2', 'op3', 'op4', 'op5']);
  const deployExport = exportOperations({ action: 'deploy' })
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.deepEqual(deployExport.map((o) => o.summary), ['op1', 'op3', 'op5']);
  const rangeExport = exportOperations({ action: 'deploy', since: T2, until: T4 })
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.deepEqual(rangeExport.map((o) => o.summary), ['op3']);
  const appExport = exportOperations({ appId: 'a1', status: 'failed' })
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.deepEqual(appExport.map((o) => o.summary), ['op2']);
  assert.equal(exportOperations({ since: 'not-a-date' }), exportOperations(), 'lib 层非法时间忽略');
});

test('GET /api/history 与 /api/history/export：offset/since/until 分页过滤，非法参数 400', async () => {
  seedOperations();

  const paged = await getJson('/api/history?limit=2&offset=1', READ_PLAIN);
  assert.equal(paged.status, 200, paged.text);
  assert.equal(paged.data.ok, true);
  assert.equal(paged.data.count, 2);
  assert.equal(paged.data.limit, 2);
  assert.equal(paged.data.offset, 1);
  assert.equal(paged.data.total, 5);
  assert.equal(paged.data.hasMore, true);
  assert.deepEqual(paged.data.operations.map((o) => o.summary), ['op4', 'op3']);

  const last = await getJson('/api/history?limit=2&offset=4', READ_PLAIN);
  assert.equal(last.status, 200, last.text);
  assert.equal(last.data.count, 1);
  assert.equal(last.data.total, 5);
  assert.equal(last.data.hasMore, false);
  assert.deepEqual(last.data.operations.map((o) => o.summary), ['op1']);

  const filtered = await getJson('/api/history?action=deploy&limit=1&offset=1', READ_PLAIN);
  assert.equal(filtered.status, 200, filtered.text);
  assert.equal(filtered.data.count, 1);
  assert.equal(filtered.data.total, 3, 'total 应为过滤后的总数而非未过滤总数');
  assert.equal(filtered.data.hasMore, true);
  assert.deepEqual(filtered.data.operations.map((o) => o.summary), ['op3']);

  const filteredLast = await getJson('/api/history?action=deploy&limit=1&offset=2', READ_PLAIN);
  assert.equal(filteredLast.data.total, 3);
  assert.equal(filteredLast.data.hasMore, false);
  assert.deepEqual(filteredLast.data.operations.map((o) => o.summary), ['op1']);

  const range = await getJson(
    `/api/history?since=${encodeURIComponent('2026-03-01T00:00:02.000Z')}&until=${encodeURIComponent(
      '2026-03-01T00:00:04.000Z',
    )}&limit=10`,
    READ_PLAIN,
  );
  assert.equal(range.status, 200, range.text);
  assert.equal(range.data.total, 3);
  assert.equal(range.data.hasMore, false);
  assert.deepEqual(range.data.operations.map((o) => o.summary), ['op4', 'op3', 'op2']);

  const rangeMs = await getJson(`/api/history?since=${T2}&until=${T5}&offset=1&limit=1`, READ_PLAIN);
  assert.equal(rangeMs.status, 200, rangeMs.text);
  assert.equal(rangeMs.data.total, 4);
  assert.equal(rangeMs.data.offset, 1);
  assert.equal(rangeMs.data.hasMore, true);
  assert.deepEqual(rangeMs.data.operations.map((o) => o.summary), ['op4']);

  const invalidQueries = [
    { url: '/api/history?offset=-1', re: /offset/ },
    { url: '/api/history?offset=abc', re: /offset/ },
    { url: '/api/history?offset=1.5', re: /offset/ },
    { url: '/api/history?since=not-a-date', re: /since/ },
    { url: '/api/history?until=nope', re: /until/ },
  ];
  for (const item of invalidQueries) {
    const bad = await getJson(item.url, READ_PLAIN);
    assert.equal(bad.status, 400, `${item.url} 应返回 400，实际 ${bad.status} ${bad.text}`);
    assert.match(String(bad.data.error || ''), item.re);
  }

  // 导出：无过滤保持旧格式 oldest→newest
  const exportedAll = await http('/api/history/export', { headers: authHeaders(READ_PLAIN) });
  assert.equal(exportedAll.status, 200);
  assert.match(exportedAll.headers.get('content-type') || '', /application\/x-ndjson/i);
  assert.match(exportedAll.headers.get('content-disposition') || '', /attachment/i);
  const allLines = exportedAll.text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.deepEqual(allLines.map((o) => o.summary), ['op1', 'op2', 'op3', 'op4', 'op5']);

  // 导出带过滤：action/status/since/until
  const exportedFiltered = await http(
    `/api/history/export?action=deploy&status=ok&since=${T2}&until=${T4}`,
    { headers: authHeaders(READ_PLAIN) },
  );
  assert.equal(exportedFiltered.status, 200, exportedFiltered.text);
  const filteredLines = exportedFiltered.text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.deepEqual(filteredLines.map((o) => o.summary), ['op3']);

  const exportedDeploy = await http('/api/history/export?action=deploy', { headers: authHeaders(READ_PLAIN) });
  assert.equal(exportedDeploy.status, 200);
  const deployLines = exportedDeploy.text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.deepEqual(deployLines.map((o) => o.summary), ['op1', 'op3', 'op5']);

  const exportedApp = await http('/api/history/export?appId=a1&status=failed', {
    headers: authHeaders(READ_PLAIN),
  });
  assert.equal(exportedApp.status, 200);
  const appLines = exportedApp.text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.deepEqual(appLines.map((o) => o.summary), ['op2']);

  // 导出非法时间参数 → 400 中文错误，不返回 NDJSON 附件
  const badExportSince = await http('/api/history/export?since=not-a-date', { headers: authHeaders(READ_PLAIN) });
  assert.equal(badExportSince.status, 400, badExportSince.text);
  assert.match(String(badExportSince.data.error || ''), /since/);
  const badExportUntil = await http('/api/history/export?until=bad-time', { headers: authHeaders(READ_PLAIN) });
  assert.equal(badExportUntil.status, 400, badExportUntil.text);
  assert.match(String(badExportUntil.data.error || ''), /until/);
});

// ======================== 作用域与路由登记 ========================

test('路由作用域：快照 diff 为 read，restore/config import 为 admin；read/ops 越权返回 403', async () => {
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/snapshots/snapshot-x.json/diff'), 'read');
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/snapshots/:file/diff'), 'read');
  assert.equal(scopesMod.resolveRequiredScope('POST', '/api/snapshots/restore'), 'admin');
  assert.equal(scopesMod.resolveRequiredScope('POST', '/api/config/import'), 'admin');
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/history'), 'read');
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/history/export'), 'read');

  const current = baseConfig();
  current.apps = [mkApp('scope-a', 'scopea', { name: 'Scope A' })];
  writeCfg(current);
  const normalized = readConfig();
  const snapName = path.basename(saveSnapshot(normalized, '作用域快照'));

  // read token 可读取快照 diff 与历史
  const diff = await getJson(`/api/snapshots/${encodeURIComponent(snapName)}/diff`, READ_PLAIN);
  assert.equal(diff.status, 200, diff.text);
  assert.equal(diff.data.ok, true);
  const history = await getJson('/api/history', READ_PLAIN);
  assert.equal(history.status, 200, history.text);

  // read token 调 admin 路由 → 403 且不写盘/不记 oplog
  clearOperations();
  const beforeRaw = fs.readFileSync(CFG, 'utf8');
  const snapCount = snapshotFiles().length;
  const restoreForbidden = await postJson('/api/snapshots/restore', { file: snapName, appIds: ['scope-a'] }, READ_PLAIN);
  assert.equal(restoreForbidden.status, 403, restoreForbidden.text);
  assert.match(String(restoreForbidden.data.error || ''), /权限不足/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw);
  assert.equal(snapshotFiles().length, snapCount);
  assert.equal(readOperations().length, 0);

  // ops token 调配置导入（含 dryRun）→ 403，不写盘/不记 oplog
  const importForbidden = await postJson(
    '/api/config/import',
    { config: { esa: { rootDomain: 'forbidden.top' } }, dryRun: true },
    OPS_PLAIN,
  );
  assert.equal(importForbidden.status, 403, importForbidden.text);
  assert.match(String(importForbidden.data.error || ''), /权限不足/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw);
  assert.equal(readOperations().length, 0);

  // admin token 调 dryRun 导入放行
  const adminDry = await postJson(
    '/api/config/import',
    { config: { esa: { rootDomain: 'admin-dry.top' } }, dryRun: true },
    ADMIN_PLAIN,
  );
  assert.equal(adminDry.status, 200, adminDry.text);
  assert.equal(adminDry.data.ok, true);
  assert.equal(adminDry.data.dryRun, true);
});
