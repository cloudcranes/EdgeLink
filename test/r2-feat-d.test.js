// R2 新功能后端 F4 验收（审计日志外送 Webhook/Syslog + 鉴权失败持久化审计）离线测试。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；AUTH_FAILURES_MAX_BYTES 调小以验证轮转（默认 2MB）；
// Module._load 拦截两个阿里云 SDK；global.fetch mock（测试服务器自身请求走 realFetch）；
// 收尾关闭 server、恢复 Module._load 与 fetch、清定时器、删临时目录。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const dgram = require('node:dgram');
const Module = require('node:module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-feat-d-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;
// 仅本测试进程：把鉴权失败文件轮转阈值调小，验证保留 3 份（生产默认 2MB）
process.env.AUTH_FAILURES_MAX_BYTES = '600';

const MASK = '********';
const X_HEADER = 'X-Panel-Token';
const AUDIT_SECRET_FIELD = 'hmacSecret';
const CONFIG_API = '/api/config';
const READ_PLAIN = 'feat-d-read-token-plain-0001';
const OPS_PLAIN = 'feat-d-ops-token-plain-0001';
const ADMIN_PLAIN = 'feat-d-admin-token-plain-0001';
const WEBHOOK_SECRET = 'feat-d-webhook-secret-0123456789';
const AUDIT_URL = 'http://203.0.113.10/audit-hook';

const state = {
  fetchCalls: [],
  auditResponses: [],
  auditStatus: 200,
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
const configMod = require('../lib/config');
const audit = require('../lib/audit');
const oplog = require('../lib/oplog');
const logsStore = require('../lib/logs');
const scheduler = require('../lib/scheduler');
const health = require('../lib/health');
const notifyLib = require('../lib/notify');
const scopesMod = require('../middleware/scopes');
const authMod = require('../middleware/auth');

const {
  CONFIG_PATH,
  defaultConfig,
  mergeConfig,
  sanitizeConfig,
  findPrivilegedConfigChanges,
} = configMod;
const {
  AUTH_FAILURES_FILE,
  AUDIT_QUEUE_LIMIT,
  recordAuthFailure,
  readAuthFailures,
  clearAuthFailures,
  emitAuditEvent,
  getAuditStats,
  resetAuditStats,
  flushAuditQueue,
  signAuditWebhook,
  buildSyslogMessage,
  sendAuditEvent,
} = audit;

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
    headers: new Headers({ 'content-type': 'application/json' }),
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

function normalizeHeaderMap(raw) {
  const out = {};
  if (!raw) return out;
  if (typeof raw.forEach === 'function' && !Array.isArray(raw)) {
    raw.forEach((value, key) => {
      out[String(key).toLowerCase()] = String(value);
    });
    return out;
  }
  if (Array.isArray(raw)) {
    for (const pair of raw) {
      if (Array.isArray(pair) && pair.length >= 2) out[String(pair[0]).toLowerCase()] = String(pair[1]);
    }
    return out;
  }
  if (typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) out[String(key).toLowerCase()] = String(value);
  }
  return out;
}

async function mockFetch(url, opts = {}) {
  const u = new URL(String(url));
  if (serverOrigin && u.origin === serverOrigin) {
    return realFetch(url, opts);
  }
  const method = String(opts.method || 'GET').toUpperCase();
  const headers = normalizeHeaderMap(opts.headers);
  const record = {
    url: String(url),
    host: u.hostname,
    pathname: u.pathname,
    method,
    headers,
    body: opts.body === undefined || opts.body === null ? '' : String(opts.body),
    redirect: opts.redirect,
  };
  state.fetchCalls.push(record);
  let status = state.auditStatus;
  if (state.auditResponses.length > 0) status = state.auditResponses.shift();
  if (status === 'throw') throw new TypeError('fetch failed');
  return jsonResponse(status >= 200 && status < 300 ? { ok: true } : { ok: false }, status);
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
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

function authHeaders(token) {
  return token ? { [X_HEADER]: token } : {};
}

function postJson(url, body, token) {
  return http(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
    body: JSON.stringify(body),
  });
}

function getJson(url, token) {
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

function makeAudit(opts = {}) {
  const sink = { type: 'webhook', url: AUDIT_URL, [AUDIT_SECRET_FIELD]: WEBHOOK_SECRET, host: '', port: 514, protocol: 'udp', ...(opts.sink || {}) };
  return {
    enabled: opts.enabled !== undefined ? opts.enabled : true,
    allowPrivateTargets: opts.allowPrivateTargets === true,
    sink,
  };
}

function baseConfig() {
  const cfg = defaultConfig();
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.pathPrefix = '';
  cfg.lucky.openToken = 'feat-d-open-token';
  cfg.lucky.account = '';
  cfg.esa.accessKeyId = 'ak';
  cfg.esa.accessKeySecret = 'sk';
  cfg.esa.siteId = 123;
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.gateway.ruleKey = 'gw-key';
  cfg.metrics.enabled = false;
  cfg.panel.token = '';
  cfg.panel.tokens = [
    makeTokenRecord(READ_PLAIN, { id: 'tok-read', label: '只读', scopes: ['read'] }),
    makeTokenRecord(OPS_PLAIN, { id: 'tok-ops', label: '运维', scopes: ['ops'] }),
    makeTokenRecord(ADMIN_PLAIN, { id: 'tok-admin', label: '管理', scopes: ['admin'] }),
  ];
  cfg.apps = [];
  return cfg;
}

function makeFakeAuthReq(opts = {}) {
  const headers = opts.headers || {};
  const lower = {};
  for (const [key, value] of Object.entries(headers)) lower[String(key).toLowerCase()] = value;
  const reqPath = opts.path || '/api/apps';
  const url = opts.url || reqPath;
  return {
    method: opts.method || 'POST',
    path: reqPath,
    url,
    originalUrl: url,
    headers,
    query: opts.query || {},
    get(name) {
      const key = String(name).toLowerCase();
      return Object.prototype.hasOwnProperty.call(lower, key) ? lower[key] : undefined;
    },
    ip: opts.ip === undefined ? '203.0.113.44' : opts.ip,
    socket: opts.remoteAddress === undefined ? {} : { remoteAddress: opts.remoteAddress },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 1500, stepMs = 5) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

function listenUdp(handler) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.on('error', reject);
    socket.on('message', (msg) => handler(msg));
    socket.bind(0, '127.0.0.1', () => resolve(socket));
  });
}

function listenTcp(handler) {
  return new Promise((resolve, reject) => {
    const sockets = new Set();
    const srv = net.createServer((sock) => {
      sockets.add(sock);
      sock.on('data', (chunk) => handler(chunk));
      sock.on('error', () => {});
      sock.on('close', () => sockets.delete(sock));
    });
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve({ srv, sockets }));
  });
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
  try {
    resetAuditStats();
    if (typeof audit._setAuditTransportForTests === 'function') audit._setAuditTransportForTests(null);
  } catch {
    // 清理失败忽略
  }
  clearAuthFailures();
  authMod._resetAuthRateLimit();
  scheduler._resetForTests();
  health.clearLiveCheckState();
  notifyLib.clearNotificationState();
  logsStore.getServerLogs().length = 0;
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
  state.fetchCalls = [];
  state.auditResponses = [];
  state.auditStatus = 200;
  authMod._resetAuthRateLimit();
  scheduler._resetForTests();
  health.clearLiveCheckState();
  notifyLib.clearNotificationState();
  logsStore.getServerLogs().length = 0;
  oplog.clearOperations();
  clearAuthFailures();
  resetAuditStats();
  if (typeof audit._setAuditTransportForTests === 'function') audit._setAuditTransportForTests(null);
  assert.equal(CONFIG_PATH, path.resolve(CFG));
  assert.ok(AUTH_FAILURES_FILE.startsWith(tmpDir), '鉴权失败文件必须位于临时目录');
  writeCfg(baseConfig());
});

afterEach(() => {
  authMod._resetAuthRateLimit();
  if (typeof audit._setAuditTransportForTests === 'function') audit._setAuditTransportForTests(null);
});

// ======================== 配置：默认值 / 校验 / 掩码 / 权限 ========================

test('config.audit：默认值、mergeConfig 枚举/端口/目标校验、MASK 同目标复用与变更不复用、sanitizeConfig 掩码', () => {
  const def = defaultConfig();
  assert.deepEqual(def.audit, {
    enabled: false,
    allowPrivateTargets: false,
    sink: { type: 'webhook', url: '', [AUDIT_SECRET_FIELD]: '', host: '', port: 514, protocol: 'udp' },
  });

  const saved = mergeConfig(def, {
    audit: {
      enabled: true,
      allowPrivateTargets: false,
      sink: {
        type: 'webhook',
        url: AUDIT_URL,
        [AUDIT_SECRET_FIELD]: WEBHOOK_SECRET,
        host: '',
        port: 514,
        protocol: 'udp',
      },
    },
  });
  assert.equal(saved.audit.enabled, true);
  assert.equal(saved.audit.allowPrivateTargets, false);
  assert.equal(saved.audit.sink.type, 'webhook');
  assert.equal(saved.audit.sink.url, AUDIT_URL);
  assert.equal(saved.audit.sink[AUDIT_SECRET_FIELD], WEBHOOK_SECRET);
  assert.equal(saved.audit.sink.port, 514);

  // 严格布尔化 + 未知字段丢弃
  const coerced = mergeConfig(def, {
    audit: {
      enabled: 'true',
      allowPrivateTargets: 1,
      sink: { type: 'webhook', url: AUDIT_URL, unknownField: 'x' },
      extra: 'drop',
    },
  });
  assert.equal(coerced.audit.enabled, false);
  assert.equal(coerced.audit.allowPrivateTargets, false);
  assert.equal(Object.prototype.hasOwnProperty.call(coerced.audit, 'extra'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(coerced.audit.sink, 'unknownField'), false);

  // 同目标 MASK 复用旧密钥；URL 变更不复用；不落字面 MASK
  const same = mergeConfig(saved, {
    audit: { sink: { type: 'webhook', url: AUDIT_URL, [AUDIT_SECRET_FIELD]: MASK } },
  });
  assert.equal(same.audit.sink[AUDIT_SECRET_FIELD], WEBHOOK_SECRET, '同 URL 应复用旧 hmacSecret');
  assert.ok(!JSON.stringify(same.audit).includes(MASK), '不得把字面 MASK 落盘');

  const changedUrl = mergeConfig(saved, {
    audit: { sink: { type: 'webhook', url: 'http://203.0.113.11/hook2', [AUDIT_SECRET_FIELD]: MASK } },
  });
  assert.equal(changedUrl.audit.sink.url, 'http://203.0.113.11/hook2');
  assert.equal(changedUrl.audit.sink[AUDIT_SECRET_FIELD], '', 'URL 变更不得复用旧密钥');

  const changedPartial = mergeConfig(saved, {
    audit: { sink: { type: 'webhook', url: 'http://203.0.113.12/hook3' } },
  });
  assert.equal(changedPartial.audit.sink[AUDIT_SECRET_FIELD], '', 'URL 变更且未提供密钥时也不得携带旧密钥');

  // Syslog：枚举规范化、端口字符串、IPv4/IPv6/主机名、同目标 MASK 复用/目标变更不复用
  const syslogSaved = mergeConfig(def, {
    audit: {
      enabled: true,
      sink: {
        type: 'syslog',
        host: 'log.example.com',
        port: '514',
        protocol: 'TCP',
        [AUDIT_SECRET_FIELD]: 'syslog-secret',
      },
    },
  });
  assert.equal(syslogSaved.audit.sink.type, 'syslog');
  assert.equal(syslogSaved.audit.sink.port, 514);
  assert.equal(syslogSaved.audit.sink.protocol, 'tcp');
  assert.equal(syslogSaved.audit.sink.host, 'log.example.com');

  const syslogSame = mergeConfig(syslogSaved, {
    audit: { sink: { type: 'syslog', host: 'log.example.com', port: 514, protocol: 'tcp', [AUDIT_SECRET_FIELD]: MASK } },
  });
  assert.equal(syslogSame.audit.sink[AUDIT_SECRET_FIELD], 'syslog-secret');
  const syslogChangedHost = mergeConfig(syslogSaved, {
    audit: { sink: { type: 'syslog', host: 'other.example.com', port: 514, protocol: 'tcp', [AUDIT_SECRET_FIELD]: MASK } },
  });
  assert.equal(syslogChangedHost.audit.sink[AUDIT_SECRET_FIELD], '', 'Syslog 目标变更不得复用旧密钥');
  const syslogChangedPort = mergeConfig(syslogSaved, {
    audit: { sink: { type: 'syslog', host: 'log.example.com', port: 1514, protocol: 'tcp', [AUDIT_SECRET_FIELD]: MASK } },
  });
  assert.equal(syslogChangedPort.audit.sink[AUDIT_SECRET_FIELD], '');
  for (const host of ['127.0.0.1', '::1', 'localhost', 'syslog.internal']) {
    const ok = mergeConfig(def, { audit: { sink: { type: 'syslog', host, port: 1 } } });
    assert.equal(ok.audit.sink.host, host);
  }
  const maxPort = mergeConfig(def, { audit: { sink: { type: 'syslog', host: 'log.example.com', port: 65535 } } });
  assert.equal(maxPort.audit.sink.port, 65535);

  // 非法值应 400 拒绝
  const badCases = [
    [{ audit: { sink: { port: 0 } } }, /端口/],
    [{ audit: { sink: { port: 65536 } } }, /端口/],
    [{ audit: { sink: { port: 'abc' } } }, /端口/],
    [{ audit: { sink: { port: 51.5 } } }, /端口/],
    [{ audit: { sink: { type: 'kafka' } } }, /类型/],
    [{ audit: { sink: { protocol: 'quic' } } }, /协议/],
    [{ audit: { sink: { type: 'webhook', url: 'ftp://example.com/x' } } }, /Webhook|http/i],
    [{ audit: { sink: { type: 'webhook', url: 'not a url' } } }, /Webhook|http/i],
    [{ audit: { sink: { type: 'syslog', host: 'bad host' } } }, /主机/],
    [{ audit: { sink: { type: 'syslog', host: 'http://evil.example' } } }, /主机/],
    [{ audit: { sink: { type: 'syslog', host: '999.999.999.999' } } }, /主机/],
  ];
  for (const [input, re] of badCases) {
    assert.throws(
      () => mergeConfig(def, input),
      (error) => error && error.status === 400 && re.test(String(error.message)),
      `应拒绝非法 audit 配置：${JSON.stringify(input)}`,
    );
  }

  // sanitizeConfig：仅 hmacSecret 掩码为 MASK，URL 保留可读，不修改入参
  const cfg = baseConfig();
  cfg.audit = makeAudit({ enabled: true, allowPrivateTargets: true, sink: { port: 515, protocol: 'tcp' } });
  const sanitized = sanitizeConfig(cfg);
  assert.equal(sanitized.audit.enabled, true);
  assert.equal(sanitized.audit.allowPrivateTargets, true);
  assert.equal(sanitized.audit.sink.type, 'webhook');
  assert.equal(sanitized.audit.sink.url, AUDIT_URL);
  assert.equal(sanitized.audit.sink[AUDIT_SECRET_FIELD], MASK);
  assert.equal(sanitized.audit.sink.port, 515);
  assert.equal(sanitized.audit.sink.protocol, 'tcp');
  assert.ok(!JSON.stringify(sanitized).includes(WEBHOOK_SECRET), '脱敏结果不得包含 hmacSecret 原文');
  assert.equal(cfg.audit.sink[AUDIT_SECRET_FIELD], WEBHOOK_SECRET, 'sanitizeConfig 不得修改入参');
  const emptySanitized = sanitizeConfig(defaultConfig());
  assert.equal(emptySanitized.audit.sink[AUDIT_SECRET_FIELD], '');
  assert.equal(emptySanitized.audit.enabled, false);

  // findPrivilegedConfigChanges：audit 属 admin-only 敏感变更
  assert.ok(
    findPrivilegedConfigChanges(def, saved).some((item) => /审计/.test(item)),
    'audit 变更应被识别为敏感变更',
  );
  const ordinary = clone(def);
  ordinary.panel.theme = 'neon';
  assert.deepEqual(findPrivilegedConfigChanges(def, ordinary), []);
});

test('POST 配置保存：audit 修改仅 admin 可保存，ops 403 不落盘，admin 保存后响应掩码且磁盘为明文', async () => {
  const current = baseConfig();
  writeCfg(current);
  const beforeRaw = fs.readFileSync(CFG, 'utf8');
  const patch = {
    config: {
      audit: makeAudit({ enabled: true, allowPrivateTargets: false }),
    },
  };
  const opsRes = await postJson(CONFIG_API, patch, OPS_PLAIN);
  assert.equal(opsRes.status, 403, opsRes.text);
  assert.match(String(opsRes.data.error || ''), /权限不足/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeRaw, 'ops 越权不得写盘');

  const adminRes = await postJson(CONFIG_API, patch, ADMIN_PLAIN);
  assert.equal(adminRes.status, 200, adminRes.text);
  assert.equal(adminRes.data.ok, true);
  assert.equal(adminRes.data.config.audit.enabled, true);
  assert.equal(adminRes.data.config.audit.sink[AUDIT_SECRET_FIELD], MASK);
  assert.ok(!adminRes.text.includes(WEBHOOK_SECRET), '响应不得包含 hmacSecret 原文');
  const disk = readCfgFile();
  assert.equal(disk.audit.enabled, true);
  assert.equal(disk.audit.sink.url, AUDIT_URL);
  assert.equal(disk.audit.sink[AUDIT_SECRET_FIELD], WEBHOOK_SECRET);
  assert.ok(!JSON.stringify(disk).includes(MASK), '磁盘不得保存字面 MASK');
});

// ======================== lib/audit：队列 / 签名 / SSRF / syslog ========================

test('审计队列：上限 500 丢最旧并累计 dropped、非阻塞不抛错；sink 禁用/不全静默丢弃不计错误', async () => {
  resetAuditStats();
  assert.equal(AUDIT_QUEUE_LIMIT, 500);
  writeCfg(defaultConfig()); // audit.enabled=false
  const start = Date.now();
  for (let i = 0; i < 505; i += 1) {
    emitAuditEvent({ action: 'burst', status: 'ok', level: 'info', summary: `e-${i}` });
  }
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 1000, `emitAuditEvent 应非阻塞，实际耗时 ${elapsed}ms`);
  const stats = getAuditStats();
  assert.equal(stats.dropped, 5, '超出上限应丢弃最旧 5 条');
  assert.ok(stats.queued <= AUDIT_QUEUE_LIMIT, '队列长度不得超过上限');
  assert.ok(stats.enqueued >= 505);

  // 畸形事件不得抛出
  assert.doesNotThrow(() => emitAuditEvent(null));
  assert.doesNotThrow(() => emitAuditEvent({ get action() { throw new Error('boom'); } }));
  assert.doesNotThrow(() => emitAuditEvent({ action: 'x', actor: { ip: { toString() { throw new Error('bad'); } } } }));

  await flushAuditQueue();
  const after = getAuditStats();
  assert.equal(after.dropped, 5);
  assert.ok(after.skipped >= 500, 'sink 禁用时应静默丢弃');
  assert.equal(after.failed, 0, '未启用 sink 不应计为错误');
  assert.equal(after.sent, 0);
  assert.equal(state.fetchCalls.length, 0);

  // 配置不全（enabled=true 但无 URL）静默丢弃不计错误
  writeCfg({
    audit: {
      enabled: true,
      allowPrivateTargets: false,
      sink: { type: 'webhook', url: '', [AUDIT_SECRET_FIELD]: '', host: '', port: 514, protocol: 'udp' },
    },
  });
  resetAuditStats();
  emitAuditEvent({ action: 'x', status: 'ok', level: 'info', summary: 'incomplete' });
  await flushAuditQueue();
  const incomplete = getAuditStats();
  assert.equal(incomplete.skipped, 1);
  assert.equal(incomplete.failed, 0);
  assert.equal(state.fetchCalls.length, 0);
});

test('审计队列：同步入队后后台异步处理；慢投递不阻塞 emitAuditEvent', async () => {
  resetAuditStats();
  const cfg = baseConfig();
  cfg.audit = makeAudit({ enabled: true });
  writeCfg(cfg);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let transportCalls = 0;
  audit._setAuditTransportForTests(async () => {
    transportCalls += 1;
    await gate;
    return { ok: true };
  });
  try {
    const start = Date.now();
    for (let i = 0; i < 3; i += 1) {
      emitAuditEvent({ action: 'async', status: 'ok', level: 'info', summary: `s-${i}` });
    }
    assert.ok(Date.now() - start < 200, 'emitAuditEvent 不应等待投递完成');
    assert.ok(await waitFor(() => transportCalls >= 1, 1000), '后台应开始处理队列');
    release();
    await flushAuditQueue();
    assert.equal(transportCalls, 3);
    assert.equal(getAuditStats().sent, 3);
  } finally {
    audit._setAuditTransportForTests(null);
  }
});

test('webhook：请求体字段、X-Edgelink 头与 sha256=HMAC(hmacSecret, timestamp.body) 可复算；失败重试 1 次后记录安全日志', async () => {
  resetAuditStats();
  state.fetchCalls = [];
  state.auditResponses = [];
  state.auditStatus = 200;
  const cfg = baseConfig();
  cfg.audit = makeAudit({ enabled: true });
  writeCfg(cfg);

  const event = {
    time: '2026-07-01T00:00:00.000Z',
    level: 'info',
    action: 'deploy',
    status: 'ok',
    actor: { ip: '203.0.113.50', via: 'token:运维', label: '运维' },
    summary: '部署完成',
  };
  emitAuditEvent(event);
  await flushAuditQueue();
  const calls = state.fetchCalls.filter((c) => c.url === AUDIT_URL);
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.method, 'POST');
  const ts = call.headers['x-edgelink-timestamp'];
  assert.ok(ts, '应包含 X-Edgelink-Timestamp 请求头');
  assert.ok(Number.isFinite(Date.parse(ts)), '时间戳应为 ISO 时间或可解析毫秒值');
  const expectedSig = `sha256=${crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${ts}.${call.body}`, 'utf8').digest('hex')}`;
  assert.equal(call.headers['x-edgelink-signature'], expectedSig);
  assert.equal(signAuditWebhook(ts, call.body, WEBHOOK_SECRET), expectedSig, '导出签名函数应可复算');
  const payload = JSON.parse(call.body);
  assert.deepEqual(payload, {
    time: '2026-07-01T00:00:00.000Z',
    level: 'info',
    action: 'deploy',
    status: 'ok',
    actor: { ip: '203.0.113.50', via: 'token:运维', label: '运维' },
    summary: '部署完成',
  });
  assert.ok(!call.body.includes(WEBHOOK_SECRET), '请求体不得含 hmacSecret');
  assert.ok(!JSON.stringify(call.headers).includes(WEBHOOK_SECRET), '请求头不得含 hmacSecret 原文');

  // 首次失败、重试成功
  state.fetchCalls = [];
  state.auditResponses = [500, 200];
  const retried = await sendAuditEvent(event, { audit: cfg.audit });
  assert.equal(retried.ok, true);
  assert.equal(retried.attempts, 2);
  assert.equal(state.fetchCalls.filter((c) => c.url === AUDIT_URL).length, 2);

  // 连续两次失败：丢弃并记录服务端日志，日志不含密钥/请求头原文
  state.fetchCalls = [];
  state.auditResponses = [500, 503];
  logsStore.getServerLogs().length = 0;
  const failed = await sendAuditEvent(event, { audit: cfg.audit });
  assert.equal(failed.ok, false);
  assert.equal(failed.attempts, 2);
  assert.match(String(failed.error), /HTTP 50/);
  const logsText = logsStore
    .getServerLogs()
    .map((entry) => `${entry.step || ''} ${entry.status || ''} ${entry.detail || ''}`)
    .join('\n');
  assert.match(logsText, /审计外送失败/);
  assert.ok(!logsText.includes(WEBHOOK_SECRET), '失败日志不得包含 hmacSecret');
  assert.ok(!logsText.includes('x-edgelink-signature'), '失败日志不得包含请求头原文');
});

test('webhook SSRF：allowPrivateTargets=false 拒绝私网/本机且不发起请求，显式允许后放行', async () => {
  const privateUrl = 'http://127.0.0.1:9/audit-private';
  const event = { action: 'ssrf', level: 'info', status: 'ok', summary: 'ssrf', actor: { ip: '203.0.113.60' } };
  const denyAudit = makeAudit({
    enabled: true,
    allowPrivateTargets: false,
    sink: { type: 'webhook', url: privateUrl },
  });
  state.fetchCalls = [];
  logsStore.getServerLogs().length = 0;
  const denied = await sendAuditEvent(event, { audit: denyAudit });
  assert.equal(denied.ok, false);
  assert.match(String(denied.error), /本机|内网/);
  assert.equal(state.fetchCalls.length, 0, '私网目标不得发起 HTTP 请求');

  // 队列路径同样拒绝并记录安全日志
  resetAuditStats();
  const cfg = baseConfig();
  cfg.audit = denyAudit;
  writeCfg(cfg);
  logsStore.getServerLogs().length = 0;
  emitAuditEvent(event);
  await flushAuditQueue();
  assert.equal(state.fetchCalls.length, 0);
  assert.ok(getAuditStats().failed >= 1);
  const logsText = JSON.stringify(logsStore.getServerLogs());
  assert.ok(!logsText.includes(WEBHOOK_SECRET), '失败日志不得包含 hmacSecret');
  assert.ok(!logsText.includes(privateUrl), '失败日志不应打印带路径的 URL 原文');

  // 其他私网字面量（localhost / 192.168 / 10.0 / IPv6 回环）同样拒绝
  for (const badUrl of ['http://localhost:8080/a', 'http://192.168.1.20/a', 'http://10.0.0.5/a', 'http://[::1]:8080/a']) {
    const res = await sendAuditEvent(event, {
      audit: makeAudit({ enabled: true, allowPrivateTargets: false, sink: { type: 'webhook', url: badUrl } }),
    });
    assert.equal(res.ok, false, `${badUrl} 应被拒绝`);
  }

  // 显式允许内网目标后放行（mock fetch 捕获请求）
  state.fetchCalls = [];
  const allowAudit = makeAudit({
    enabled: true,
    allowPrivateTargets: true,
    sink: { type: 'webhook', url: privateUrl },
  });
  const allowed = await sendAuditEvent(event, { audit: allowAudit });
  assert.equal(allowed.ok, true, allowed.error || '');
  assert.equal(state.fetchCalls.filter((c) => c.url === privateUrl).length, 1);

  // Syslog 私网目标同样受 allowPrivateTargets 控制
  const sysBad = await sendAuditEvent(event, {
    audit: { enabled: true, allowPrivateTargets: false, sink: { type: 'syslog', host: '127.0.0.1', port: 514, protocol: 'udp' } },
  });
  assert.equal(sysBad.ok, false);
  assert.match(String(sysBad.error), /本机|内网/);
});

test('syslog：RFC5424 风格消息、UDP/TCP 本地送达、失败重试 1 次，消息不含凭据', async () => {
  const event = {
    time: '2026-07-01T00:00:00.000Z',
    level: 'error',
    action: 'deploy',
    status: 'failed',
    actor: { ip: '203.0.113.70', via: 'token:运维', label: '运维' },
    summary: '部署失败',
  };
  const msg = buildSyslogMessage(event);
  assert.match(msg, /^<11>1 2026-07-01T00:00:00\.000Z \S+ edgelink \d+ deploy - \{/);
  const jsonStart = msg.indexOf('{');
  assert.ok(jsonStart > 0);
  const parsed = JSON.parse(msg.slice(jsonStart));
  assert.deepEqual(parsed, {
    time: '2026-07-01T00:00:00.000Z',
    level: 'error',
    action: 'deploy',
    status: 'failed',
    actor: { ip: '203.0.113.70', via: 'token:运维', label: '运维' },
    summary: '部署失败',
  });
  assert.ok(!msg.includes(WEBHOOK_SECRET), 'syslog 消息不得包含 hmacSecret');
  assert.match(buildSyslogMessage({ ...event, level: 'warn' }), /^<12>1 /);
  assert.match(buildSyslogMessage({ ...event, level: 'info' }), /^<14>1 /);

  // UDP 本地送达
  const udpReceived = [];
  const udpSocket = await listenUdp((buf) => udpReceived.push(buf.toString('utf8')));
  try {
    const port = udpSocket.address().port;
    const cfg = {
      audit: {
        enabled: true,
        allowPrivateTargets: true,
        sink: { type: 'syslog', host: '127.0.0.1', port, protocol: 'udp', [AUDIT_SECRET_FIELD]: WEBHOOK_SECRET },
      },
    };
    const res = await sendAuditEvent(event, cfg);
    assert.equal(res.ok, true, res.error || '');
    assert.equal(await waitFor(() => udpReceived.length >= 1, 1000), true, 'UDP syslog 应收到消息');
    const received = udpReceived[0];
    assert.match(received, /^<11>1 /);
    assert.ok(received.includes('"action":"deploy"'));
    assert.ok(!received.includes(WEBHOOK_SECRET));
  } finally {
    await new Promise((resolve) => udpSocket.close(resolve));
  }

  // TCP 本地送达
  const tcpReceived = [];
  const { srv: tcpServer, sockets: tcpSockets } = await listenTcp((chunk) => tcpReceived.push(chunk.toString('utf8')));
  try {
    const port = tcpServer.address().port;
    const cfg = {
      audit: {
        enabled: true,
        allowPrivateTargets: true,
        sink: { type: 'syslog', host: '127.0.0.1', port, protocol: 'tcp' },
      },
    };
    const res = await sendAuditEvent(event, cfg);
    assert.equal(res.ok, true, res.error || '');
    assert.equal(await waitFor(() => tcpReceived.join('').includes('"action":"deploy"'), 1500), true, 'TCP syslog 应收到消息');
    const text = tcpReceived.join('');
    assert.match(text, /^<11>1 /);
    assert.ok(!text.includes(WEBHOOK_SECRET));
  } finally {
    for (const sock of tcpSockets) {
      try { sock.destroy(); } catch {}
    }
    await new Promise((resolve) => tcpServer.close(resolve));
  }

  // Syslog 失败重试 1 次（通过 transport 注入模拟首次失败）
  let attempts = 0;
  const retryAudit = {
    audit: {
      enabled: true,
      allowPrivateTargets: true,
      sink: { type: 'syslog', host: '127.0.0.1', port: 514, protocol: 'udp' },
    },
  };
  const retried = await sendAuditEvent(event, retryAudit, {
    transport: async () => {
      attempts += 1;
      return attempts === 1 ? { ok: false, error: '模拟失败' } : { ok: true };
    },
  });
  assert.equal(attempts, 2);
  assert.equal(retried.ok, true);
  assert.equal(retried.attempts, 2);

  // 连续失败最终丢弃并写入服务端日志（不含密钥）
  logsStore.getServerLogs().length = 0;
  const failed = await sendAuditEvent(event, retryAudit, {
    transport: async () => ({ ok: false, error: '模拟持续失败' }),
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.attempts, 2);
  const logsText = JSON.stringify(logsStore.getServerLogs());
  assert.match(logsText, /审计外送失败（syslog）/);
  assert.ok(!logsText.includes(WEBHOOK_SECRET));
});

// ======================== 鉴权失败持久化审计 ========================

test('recordAuthFailure/readAuthFailures：字段脱敏、路径去查询串、轮转保留 3 份、最新在前', () => {
  clearAuthFailures();
  const req = makeFakeAuthReq({
    method: 'post',
    path: '/api/apps',
    url: '/api/apps?token=query-secret-should-not-leak&x=1',
    headers: {
      Authorization: 'Bearer header-secret-should-not-leak',
      [X_HEADER]: 'token-secret-should-not-leak',
      'X-Forwarded-For': '198.51.100.9',
    },
    ip: '203.0.113.44',
    remoteAddress: '::ffff:203.0.113.44',
  });
  const rec = recordAuthFailure(req, { reason: '访问口令无效或未提供', status: 401 });
  assert.ok(rec);
  assert.deepEqual(Object.keys(rec).sort(), ['ip', 'method', 'path', 'reason', 'time']);
  assert.equal(rec.ip, '203.0.113.44');
  assert.equal(rec.method, 'POST');
  assert.equal(rec.path, '/api/apps', 'path 必须去除查询串');
  assert.equal(rec.reason, '访问口令无效或未提供');
  assert.match(rec.time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.ok(fs.existsSync(AUTH_FAILURES_FILE), '应写入 auth-failures.jsonl');
  const raw = fs.readFileSync(AUTH_FAILURES_FILE, 'utf8');
  for (const secret of ['query-secret-should-not-leak', 'header-secret-should-not-leak', 'token-secret-should-not-leak', 'Authorization', X_HEADER]) {
    assert.ok(!raw.includes(secret), `鉴权失败日志不得记录敏感原文/请求头：${secret}`);
  }
  const lines = raw.split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].includes('\n'), false);

  // 读取仅返回白名单字段（即使文件中混入额外敏感字段也不外泄）
  fs.appendFileSync(
    AUTH_FAILURES_FILE,
    `${JSON.stringify({ time: '2026-07-01T00:00:09.000Z', ip: '203.0.113.45', method: 'GET', path: '/api/x', reason: '权限不足', token: 'file-secret-leak', headers: { a: 1 } })}\n`,
    'utf8',
  );
  const one = readAuthFailures({ limit: 50 });
  const extra = one.find((item) => item.path === '/api/x');
  assert.ok(extra);
  assert.deepEqual(Object.keys(extra).sort(), ['ip', 'method', 'path', 'reason', 'time']);
  assert.ok(!JSON.stringify(one).includes('file-secret-leak'));

  // 轮转：写入足够多条，保留 .1..3，不生成 .4，最新在前
  clearAuthFailures();
  for (let i = 0; i < 24; i += 1) {
    recordAuthFailure(
      makeFakeAuthReq({
        method: 'GET',
        path: `/api/diag-${i}`,
        url: `/api/diag-${i}?secret=leak-${i}`,
        ip: `203.0.113.${100 + i}`,
      }),
      { reason: '权限不足', status: 403, time: new Date(Date.UTC(2026, 6, 1, 0, 0, i)).toISOString() },
    );
  }
  for (const suffix of ['', '.1', '.2', '.3']) {
    assert.ok(fs.existsSync(`${AUTH_FAILURES_FILE}${suffix}`), `应存在 auth-failures.jsonl${suffix}`);
  }
  assert.equal(fs.existsSync(`${AUTH_FAILURES_FILE}.4`), false, '轮转仅保留 3 份');
  const all = readAuthFailures({ limit: 200 });
  assert.ok(all.length > 0 && all.length <= 200);
  assert.equal(typeof all.total, 'number');
  assert.ok(all.total >= all.length);
  for (let i = 1; i < all.length; i += 1) {
    assert.ok(Date.parse(all[i - 1].time) >= Date.parse(all[i].time), '结果应按时间最新在前');
  }
  assert.ok(all.some((item) => item.path === '/api/diag-23'), '最新失败应可读取');
  assert.equal(all[0].path, '/api/diag-23');
  assert.ok(!JSON.stringify(all).includes('leak-'), '读取结果不得包含查询串敏感值');
  const limited = readAuthFailures({ limit: 3 });
  assert.equal(limited.length, 3);
  assert.deepEqual(limited.map((item) => item.path), ['/api/diag-23', '/api/diag-22', '/api/diag-21']);
});

test('middleware/auth：401/403 写入鉴权失败文件并外送 warn 审计事件（不含原始凭据/查询串）', async () => {
  const cfg = baseConfig();
  cfg.audit = makeAudit({ enabled: true });
  writeCfg(cfg);
  resetAuditStats();
  state.fetchCalls = [];
  logsStore.getServerLogs().length = 0;

  const wrong = 'feat-d-wrong-token-should-not-leak';
  const querySecret = 'query-secret-should-not-leak';
  const r401 = await http(`/api/apps?token=${querySecret}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [X_HEADER]: wrong,
      Authorization: `Bearer ${wrong}`,
    },
    body: '{}',
  });
  assert.equal(r401.status, 401, r401.text);
  assert.equal(r401.data.ok, false);

  const failures401 = readAuthFailures({ limit: 50 });
  const rec401 = failures401.find((item) => item.method === 'POST' && item.path === '/api/apps');
  assert.ok(rec401, '401 应持久化鉴权失败记录');
  assert.match(rec401.reason, /访问口令/);
  assert.ok(rec401.ip);
  const rawFile = fs.readFileSync(AUTH_FAILURES_FILE, 'utf8');
  for (const secret of [wrong, querySecret, X_HEADER]) {
    assert.ok(!rawFile.includes(secret), `鉴权失败文件不得包含敏感值：${secret}`);
  }

  // 403：只读 Token 调用 ops 路由
  const r403 = await postJson('/api/audit/test', {}, READ_PLAIN);
  assert.equal(r403.status, 403, r403.text);
  assert.match(String(r403.data.error || ''), /权限不足/);
  const failures403 = readAuthFailures({ limit: 50 });
  const rec403 = failures403.find((item) => item.method === 'POST' && item.path === '/api/audit/test');
  assert.ok(rec403, '403 应持久化鉴权失败记录');
  assert.match(rec403.reason, /权限不足/);

  await flushAuditQueue();
  const auditCalls = state.fetchCalls.filter((call) => call.url === AUDIT_URL);
  assert.ok(auditCalls.length >= 2, `应外送 401/403 审计事件，实际 ${auditCalls.length}`);
  const payloads = auditCalls.map((call) => JSON.parse(call.body));
  const p401 = payloads.find((item) => item.action === 'auth_failed');
  assert.ok(p401, '401 应外送 action=auth_failed 事件');
  assert.equal(p401.level, 'warn');
  assert.equal(p401.status, 401);
  assert.ok(p401.actor && p401.actor.ip);
  assert.ok(String(p401.summary).includes('/api/apps'));
  const p403 = payloads.find((item) => item.action === 'forbidden');
  assert.ok(p403, '403 应外送 action=forbidden 事件');
  assert.equal(p403.level, 'warn');
  assert.equal(p403.status, 403);
  assert.ok(String(p403.actor.via).startsWith('token:'), '403 actor 应使用 token:<label>');
  assert.equal(p403.actor.label, '只读');
  assert.ok(String(p403.summary).includes('/api/audit/test'));

  const allText = JSON.stringify(payloads);
  for (const secret of [wrong, querySecret, READ_PLAIN, WEBHOOK_SECRET]) {
    assert.ok(!allText.includes(secret), `审计事件不得泄露敏感原文：${secret}`);
  }
  for (const call of auditCalls) {
    assert.ok(call.headers['x-edgelink-timestamp']);
    assert.match(call.headers['x-edgelink-signature'], /^sha256=[0-9a-f]{64}$/);
  }
});

test('oplog.appendOperation：写盘成功后外送映射 level/action/actor/summary，不携带 steps/detail 敏感原文', async () => {
  const cfg = baseConfig();
  cfg.audit = makeAudit({ enabled: true });
  writeCfg(cfg);
  resetAuditStats();
  state.fetchCalls = [];
  oplog.clearOperations();
  const detailSecret = 'detail-secret-should-not-leak';

  oplog.appendOperation({
    time: '2026-07-02T00:00:00.000Z',
    action: 'deploy',
    target: { appId: 'app-1', prefix: 'demo' },
    status: 'failed',
    summary: '部署失败',
    steps: [{ step: '同步', status: 'error', detail: `失败原因 ${detailSecret}`, token: detailSecret }],
    actor: { ip: '203.0.113.55', via: 'token:运维' },
  });
  oplog.appendOperation({
    time: '2026-07-02T00:00:01.000Z',
    action: 'config_save',
    status: 'partial',
    summary: '部分完成',
    actor: { ip: '203.0.113.55', via: 'panel' },
  });
  oplog.appendOperation({
    time: '2026-07-02T00:00:02.000Z',
    action: 'config_save',
    status: 'ok',
    summary: '完成',
    actor: { ip: '203.0.113.55', via: 'panel' },
  });
  await flushAuditQueue();

  const calls = state.fetchCalls.filter((call) => call.url === AUDIT_URL);
  assert.equal(calls.length, 3, '每条 oplog 写盘成功后应外送一条审计事件');
  const payloads = calls.map((call) => JSON.parse(call.body));
  const failed = payloads.find((item) => item.action === 'deploy');
  assert.ok(failed);
  assert.equal(failed.level, 'error', 'failed 应映射为 error');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.summary, '部署失败');
  assert.deepEqual(failed.actor, { ip: '203.0.113.55', via: 'token:运维', label: '运维' });
  const partial = payloads.find((item) => item.action === 'config_save' && item.status === 'partial');
  assert.equal(partial.level, 'warn', 'partial 应映射为 warn');
  const ok = payloads.find((item) => item.action === 'config_save' && item.status === 'ok');
  assert.equal(ok.level, 'info', '其它状态应映射为 info');
  assert.deepEqual(ok.actor, { ip: '203.0.113.55', via: 'panel', label: '' });
  const text = JSON.stringify(payloads);
  assert.ok(!text.includes(detailSecret), 'steps/detail 中的敏感原文不得进入审计外送事件');
  for (const payload of payloads) {
    assert.deepEqual(Object.keys(payload).sort(), ['action', 'actor', 'level', 'status', 'summary', 'time']);
  }
});

// ======================== 路由：/api/audit/test 与 /api/audit/failures ========================

test('作用域与路由：GET failures 为 read、POST test 为 ops；未配置 400；ops 可测试已配置 sink；read 不能测试', async () => {
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/audit/failures'), 'read');
  assert.equal(scopesMod.resolveRequiredScope('POST', '/api/audit/test'), 'ops');
  assert.equal(scopesMod.ROUTE_SCOPES['GET /api/audit/failures'], 'read');
  assert.equal(scopesMod.ROUTE_SCOPES['POST /api/audit/test'], 'ops');

  // 未配置 sink：ops 返回 400 中文错误
  writeCfg(baseConfig());
  const unconfigured = await postJson('/api/audit/test', {}, OPS_PLAIN);
  assert.equal(unconfigured.status, 400, unconfigured.text);
  assert.equal(unconfigured.data.ok, false);
  assert.match(String(unconfigured.data.error || ''), /未配置|尚未配置/);
  // 无 body 请求也应为 400 而非 500
  const noBody = await http('/api/audit/test', { method: 'POST', headers: authHeaders(OPS_PLAIN) });
  assert.equal(noBody.status, 400, noBody.text);

  // read 可读 failures（含 limit 上限收敛）
  recordAuthFailure(makeFakeAuthReq({ path: '/api/one', url: '/api/one?secret=x' }), {
    reason: '权限不足',
    status: 403,
    time: '2026-07-03T00:00:01.000Z',
  });
  recordAuthFailure(makeFakeAuthReq({ path: '/api/two', url: '/api/two' }), {
    reason: '权限不足',
    status: 403,
    time: '2026-07-03T00:00:02.000Z',
  });
  const list = await getJson('/api/audit/failures?limit=1', READ_PLAIN);
  assert.equal(list.status, 200, list.text);
  assert.equal(list.data.ok, true);
  assert.equal(list.data.failures.length, 1);
  assert.equal(list.data.failures[0].path, '/api/two', '最新记录在前');
  assert.equal(list.data.total, 2);
  assert.ok(!list.text.includes('secret=x'));
  const bigLimit = await getJson('/api/audit/failures?limit=99999', READ_PLAIN);
  assert.equal(bigLimit.status, 200, bigLimit.text);
  assert.equal(bigLimit.data.failures.length, 2);
  // read token 调用 ops 测试接口 → 403
  const readTest = await postJson('/api/audit/test', {}, READ_PLAIN);
  assert.equal(readTest.status, 403, readTest.text);
  assert.match(String(readTest.data.error || ''), /权限不足/);

  // 配置 webhook sink 后，ops 可发送测试事件（绕过 enabled 开关：enabled=false 也能测试）
  const cfg = baseConfig();
  cfg.audit = makeAudit({ enabled: false });
  writeCfg(cfg);
  state.fetchCalls = [];
  state.auditResponses = [];
  state.auditStatus = 200;
  const tested = await postJson('/api/audit/test', {}, OPS_PLAIN);
  assert.equal(tested.status, 200, tested.text);
  assert.equal(tested.data.ok, true);
  assert.ok(Array.isArray(tested.data.results));
  assert.equal(tested.data.results[0].ok, true);
  assert.match(String(tested.data.message || ''), /成功/);
  const testCalls = state.fetchCalls.filter((call) => call.url === AUDIT_URL);
  assert.equal(testCalls.length, 1, '测试事件应直接投递到已配置 sink');
  const payload = JSON.parse(testCalls[0].body);
  assert.equal(payload.action, 'audit_test');
  assert.equal(payload.level, 'info');
  assert.equal(payload.status, 'ok');
  assert.ok(payload.actor && payload.actor.ip);
  assert.ok(!testCalls[0].body.includes(WEBHOOK_SECRET));
  assert.equal(signAuditWebhook(testCalls[0].headers['x-edgelink-timestamp'], testCalls[0].body, WEBHOOK_SECRET), testCalls[0].headers['x-edgelink-signature']);

  // 投递失败返回非 ok 且错误语义（重试 1 次后 502）
  state.fetchCalls = [];
  state.auditResponses = [500, 500];
  const failedTest = await postJson('/api/audit/test', {}, OPS_PLAIN);
  assert.equal(failedTest.status, 502, failedTest.text);
  assert.equal(failedTest.data.ok, false);
  assert.match(String(failedTest.data.error || ''), /失败/);
  assert.equal(state.fetchCalls.filter((call) => call.url === AUDIT_URL).length, 2);

  // admin 候选配置可测试未保存配置（不写盘），ops 候选配置被忽略（使用已保存配置）
  state.fetchCalls = [];
  state.auditResponses = [];
  const candidateUrl = 'http://203.0.113.20/candidate-hook';
  const adminCandidate = await postJson(
    '/api/audit/test',
    {
      config: {
        audit: makeAudit({ enabled: false, sink: { url: candidateUrl } }),
      },
    },
    ADMIN_PLAIN,
  );
  assert.equal(adminCandidate.status, 200, adminCandidate.text);
  assert.equal(adminCandidate.data.ok, true);
  assert.ok(state.fetchCalls.some((call) => call.url === candidateUrl), 'admin 候选配置应生效');
  assert.equal(readCfgFile().audit.sink.url, AUDIT_URL, '测试路由不得写入配置');

  state.fetchCalls = [];
  state.auditResponses = [];
  const opsCandidate = await postJson(
    '/api/audit/test',
    {
      config: {
        audit: makeAudit({ enabled: true, allowPrivateTargets: true, sink: { url: 'http://127.0.0.1:9/evil' } }),
      },
    },
    OPS_PLAIN,
  );
  assert.equal(opsCandidate.status, 200, opsCandidate.text);
  assert.ok(state.fetchCalls.every((call) => call.url === AUDIT_URL), 'ops 候选审计配置必须被忽略');
  assert.equal(state.fetchCalls.some((call) => call.url.includes('127.0.0.1')), false);
});
