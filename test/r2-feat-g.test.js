// R2 新功能后端 F7（通知渠道扩展 SMTP/企业微信/钉钉加签/飞书、投递历史、失败重试）
// 与 G5（模板 customDomain 与 PUT /api/apps/templates/:id）验收测试（离线）。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch 仅 mock 通知目标地址（测试服务器自身请求走 realFetch）；SMTP 使用本地 net 服务器 / mock socket；
// 收尾关闭 server 与本地 SMTP 服务器、恢复 Module._load 与 fetch、清定时器、删临时目录。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const tls = require('node:tls');
const { EventEmitter } = require('node:events');
const Module = require('node:module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-feat-g-'));
const CFG = path.join(tmpDir, 'config.json');
const HISTORY_FILE = path.join(tmpDir, 'notifications-history.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;
delete process.env.EDGELINK_TRUST_PROXY;

const MASK = '********';
const X_HEADER = 'X-Panel-Token';
const SMTP_PASSWORD_FIELD = 'password';
const PANEL_PLAIN = 'feat-g-panel-plain-0001';
const READ_PLAIN = 'feat-g-read-token-plain-0001';
const OPS_PLAIN = 'feat-g-ops-token-plain-0001';
const METRICS_PLAIN = 'feat-g-metrics-token-plain-0001';
const DING_SECRET = 'SECtestDingSecret0123456789';
const DING_TS = '1700000000000';
// 固定向量：Base64(HMAC-SHA256(key=secret, data=timestamp + "\n" + secret))
const DING_SIGN = '3zoEjszeMzHAv/sv1RGihMzzNqZlUah7dZEOZ2Q1kLs=';
const FEISHU_SECRET = 'SECtestFeishuSecret0123456789';
const FEISHU_TS = '1700000000';
// 固定向量（飞书自定义机器人官方口径）：Base64(HMAC-SHA256(key=timestamp + "\n" + secret, data=""))
const FEISHU_SIGN = 'TisndNwlD4Yc8GjE4BgI+ax0Q9SRnGub1VEDWLOPaWk=';

const state = {
  notifyCalls: [],
  notifyResponder: null,
  fetchCalls: [],
  smtpServers: [],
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
const notifyLib = require('../lib/notify');
const templateLib = require('../lib/templates');
const oplog = require('../lib/oplog');
const scopesMod = require('../middleware/scopes');
const authMod = require('../middleware/auth');
const luckyLib = require('../lib/lucky');
const logStore = require('../lib/logs');
const constants = require('../lib/constants');

const {
  CONFIG_PATH,
  defaultConfig,
  readConfig,
  mergeConfig,
  sanitizeConfig,
  findPrivilegedConfigChanges,
} = configMod;
const { BUILTIN_PRESETS, TEMPLATE_FIELDS, normalizeTemplate } = templateLib;
const { clearOperations, readOperations } = oplog;

const realFetch = global.fetch;
let serverOrigin = null;
let httpServer = null;
let baseUrl = '';

function jsonResponse(status, payload) {
  const text = JSON.stringify(payload);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers({ 'content-type': 'application/json' }),
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

function parseBody(opts) {
  if (!opts || opts.body === undefined || opts.body === null) return undefined;
  if (typeof opts.body !== 'string') return opts.body;
  try {
    return JSON.parse(opts.body);
  } catch {
    return opts.body;
  }
}

async function mockFetch(url, opts = {}) {
  const target = new URL(String(url));
  if (serverOrigin && target.origin === serverOrigin) {
    return realFetch(url, opts);
  }
  const method = String(opts.method || 'GET').toUpperCase();
  const body = parseBody(opts);
  const call = { url: String(url), method, headers: opts.headers || {}, body, opts };
  state.notifyCalls.push(call);
  state.fetchCalls.push({ url: String(url), method, body });
  if (typeof state.notifyResponder === 'function') {
    return state.notifyResponder(call);
  }
  return jsonResponse(200, { ok: true });
}

function hashToken(salt, plain) {
  return crypto.createHash('sha256').update(String(salt) + String(plain), 'utf8').digest('hex');
}

function makeTokenRecord(plain, opts = {}) {
  const salt = opts.salt !== undefined ? opts.salt : crypto.randomBytes(16).toString('hex');
  const record = {
    id: opts.id || crypto.randomBytes(6).toString('hex'),
    label: opts.label || '测试令牌',
    hash: opts.hash !== undefined ? opts.hash : hashToken(salt, plain),
    salt,
    scopes: opts.scopes || ['read'],
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: null,
    revokedAt: null,
    prefix: String(plain).slice(0, 8),
  };
  if (opts.appIds !== undefined) record.appIds = opts.appIds;
  if (opts.rateLimitPerMin !== undefined) record.rateLimitPerMin = opts.rateLimitPerMin;
  return record;
}

function baseConfig(opts = {}) {
  const cfg = defaultConfig();
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.openToken = 'lucky-open-token';
  cfg.esa.accessKeyId = 'esa-ak-id';
  cfg.esa.accessKeySecret = 'esa-ak-secret';
  cfg.esa.siteId = 123;
  cfg.esa.rootDomain = 'alanmaster.top';
  if (opts.notifications) cfg.notifications = opts.notifications;
  if (opts.appTemplates) cfg.appTemplates = opts.appTemplates;
  if (opts.tokens) {
    cfg.panel.token = opts.panelToken === undefined ? PANEL_PLAIN : opts.panelToken;
    cfg.panel.tokens = opts.tokens;
  }
  return cfg;
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function removeFile(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // 忽略清理失败
  }
}

function clearLiveChecks() {
  for (const st of server.liveCheckState.values()) {
    if (st && st.timer) clearTimeout(st.timer);
  }
  server.liveCheckState.clear();
}

async function http(url, opts = {}, token = PANEL_PLAIN) {
  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { [X_HEADER]: token } : {}),
    ...(opts.headers || {}),
  };
  const res = await realFetch(`${baseUrl}${url}`, {
    ...opts,
    headers,
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
  });
  const text = await res.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    data = {};
  }
  return { status: res.status, data, text };
}

function readHistoryFile() {
  try {
    const parsed = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// 生成纯 JS 自签名 EC 证书（CN=localhost，SAN 含 localhost 与 127.0.0.1），供本地 STARTTLS 测试服务器使用
function makeSelfSignedCert(hostName = 'localhost', ipv4 = [127, 0, 0, 1]) {
  const len = (n) => {
    if (n < 128) return Buffer.from([n]);
    const bytes = [];
    let value = n;
    while (value > 0) {
      bytes.unshift(value & 255);
      value >>= 8;
    }
    return Buffer.from([0x80 | bytes.length, ...bytes]);
  };
  const tlv = (tag, content) => {
    const body = Buffer.isBuffer(content) ? content : Buffer.concat(content);
    return Buffer.concat([Buffer.from([tag]), len(body.length), body]);
  };
  const seq = (...parts) => tlv(0x30, parts);
  const oid = (bytes) => tlv(0x06, Buffer.from(bytes));
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const sigAlg = seq(oid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
  const name = seq(tlv(0x31, seq(oid([0x55, 0x04, 0x03]), tlv(0x0c, Buffer.from(hostName)))));
  const validity = seq(
    tlv(0x17, Buffer.from('250101000000Z')),
    tlv(0x17, Buffer.from('350101000000Z')),
  );
  const san = seq(
    tlv(0x82, Buffer.from(hostName)),
    ...(ipv4 ? [tlv(0x87, Buffer.from(ipv4))] : []),
  );
  const basicConstraints = seq(tlv(0x01, Buffer.from([0xff])));
  const ext = (id, critical, value) =>
    seq(oid(id), ...(critical ? [tlv(0x01, Buffer.from([0xff]))] : []), tlv(0x04, value));
  const extensions = seq(
    ext([0x55, 0x1d, 0x13], true, basicConstraints),
    ext([0x55, 0x1d, 0x11], false, san),
  );
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    tlv(0x02, Buffer.from([1])),
    sigAlg,
    name,
    validity,
    name,
    spki,
    tlv(0xa3, extensions),
  );
  const signature = crypto.sign('sha256', tbs, privateKey);
  const certDer = seq(tbs, sigAlg, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const cert =
    '-----BEGIN CERTIFICATE-----\n' +
    certDer
      .toString('base64')
      .match(/.{1,64}/g)
      .join('\n') +
    '\n-----END CERTIFICATE-----\n';
  return { cert, key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

const origDefaultCAs = tls.getCACertificates('default');
// 每进程仅生成并信任一次测试证书（多次 setDefaultCACertificates 会导致先前自定义 CA 失效）
let testTlsPair = null;
let testTlsCaInstalled = false;
function ensureTestTlsPair() {
  if (!testTlsPair) {
    testTlsPair = makeSelfSignedCert('localhost', [127, 0, 0, 1]);
    if (!testTlsCaInstalled) {
      testTlsCaInstalled = true;
      tls.setDefaultCACertificates([...origDefaultCAs, testTlsPair.cert]);
    }
  }
  return testTlsPair;
}

async function startLocalSmtpServer(opts = {}) {
  const captured = {
    commands: [],
    mailFrom: [],
    rcptTo: [],
    messages: [],
    authUsers: [],
    connections: 0,
  };
  // 默认通告 STARTTLS 并完成 TLS 升级（与生产强制 STARTTLS 语义一致）；opts.startTls=false 可模拟不支持 STARTTLS 的服务器
  const startTls = opts.startTls !== false;
  let secureContext = null;
  if (startTls) {
    const pair = ensureTestTlsPair();
    secureContext = tls.createSecureContext({ key: pair.key, cert: pair.cert });
  }
  const smtpServer = net.createServer((rawSocket) => {
    captured.connections += 1;
    let socket = rawSocket;
    let buffer = '';
    let inData = false;
    let authStep = 0;
    const tryRespond = (line) => {
      captured.commands.push(line);
      const upper = line.toUpperCase();
      if (authStep === 1) {
        captured.authUsers.push(line);
        authStep = 2;
        socket.write(`334 ${Buffer.from('Password:').toString('base64')}\r\n`);
        return;
      }
      if (authStep === 2) {
        authStep = 0;
        if (opts.failAuth) {
          socket.write('535 5.7.8 Authentication failed\r\n');
        } else {
          socket.write('235 2.7.0 Authentication successful\r\n');
        }
        return;
      }
      if (upper.startsWith('EHLO')) {
        socket.write(startTls ? '250-local.test\r\n250 STARTTLS\r\n' : '250-local.test\r\n250 AUTH LOGIN\r\n');
      } else if (upper === 'STARTTLS' && startTls) {
        // 先暂停明文 socket 并移除 data 监听，避免 TLS 握手字节在切换窗口丢失或按 utf8 解码损坏
        rawSocket.pause();
        rawSocket.removeListener('data', onData);
        socket.write('220 2.0.0 Ready to start TLS\r\n');
        const tlsSocket = new tls.TLSSocket(rawSocket, { isServer: true, secureContext });
        socket = tlsSocket;
        tlsSocket.on('data', onData);
        tlsSocket.on('error', () => {});
      } else if (upper.startsWith('AUTH LOGIN')) {
        authStep = 1;
        socket.write(`334 ${Buffer.from('Username:').toString('base64')}\r\n`);
      } else if (upper.startsWith('MAIL FROM:')) {
        captured.mailFrom.push(line);
        socket.write('250 2.1.0 OK\r\n');
      } else if (upper.startsWith('RCPT TO:')) {
        captured.rcptTo.push(line);
        socket.write('250 2.1.5 OK\r\n');
      } else if (upper === 'DATA') {
        socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        inData = true;
      } else if (upper === 'QUIT') {
        socket.write('221 2.0.0 Bye\r\n');
        socket.end();
      } else {
        socket.write('250 OK\r\n');
      }
    };
    const onData = (chunk) => {
      buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      while (true) {
        if (inData) {
          const endIdx = buffer.indexOf('\r\n.\r\n');
          if (endIdx < 0) break;
          const rawMessage = buffer.slice(0, endIdx);
          buffer = buffer.slice(endIdx + 5);
          captured.messages.push(rawMessage);
          inData = false;
          socket.write('250 2.0.0 Queued\r\n');
          continue;
        }
        const idx = buffer.indexOf('\r\n');
        if (idx < 0) break;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        tryRespond(line);
      }
    };
    rawSocket.write('220 local.test ESMTP\r\n');
    rawSocket.on('data', onData);
    rawSocket.on('error', () => {});
  });
  await new Promise((resolve) => smtpServer.listen(0, '127.0.0.1', resolve));
  const port = smtpServer.address().port;
  state.smtpServers.push(smtpServer);
  return {
    port,
    captured,
    async close() {
      await new Promise((resolve) => {
        smtpServer.close(resolve);
        if (typeof smtpServer.closeAllConnections === 'function') smtpServer.closeAllConnections();
      });
    },
  };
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
  // 恢复进程默认 CA（移除本地 STARTTLS 测试自签名证书）
  try {
    tls.setDefaultCACertificates(origDefaultCAs);
  } catch {
    // 忽略恢复失败
  }
  for (const smtpServer of state.smtpServers) {
    try {
      await new Promise((resolve) => {
        smtpServer.close(resolve);
        if (typeof smtpServer.closeAllConnections === 'function') smtpServer.closeAllConnections();
      });
    } catch {
      // 忽略关闭失败
    }
  }
  state.smtpServers.length = 0;
  authMod._resetAuthRateLimit();
  if (typeof authMod._resetTokenRateLimitsForTests === 'function') {
    authMod._resetTokenRateLimitsForTests();
  }
  luckyLib.clearLuckyTokenCache();
  clearOperations();
  notifyLib.clearNotificationState();
  if (typeof notifyLib.clearNotificationHistory === 'function') notifyLib.clearNotificationHistory();
  global.fetch = realFetch;
  Module._load = origLoad;
  await new Promise((resolve) => {
    httpServer.close(resolve);
    if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections();
  });
  try {
    delete require.cache[require.resolve('../server.js')];
  } catch {
    // ignore
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 清理失败不影响测试结果
  }
});

beforeEach(() => {
  clearLiveChecks();
  authMod._resetAuthRateLimit();
  if (typeof authMod._resetTokenRateLimitsForTests === 'function') {
    authMod._resetTokenRateLimitsForTests();
  }
  luckyLib.clearLuckyTokenCache();
  clearOperations();
  notifyLib.clearNotificationState();
  if (typeof notifyLib.clearNotificationHistory === 'function') notifyLib.clearNotificationHistory();
  removeFile(HISTORY_FILE);
  removeFile(CFG);
  removeFile(path.join(tmpDir, 'notifications-state.json'));
  state.notifyCalls.length = 0;
  state.notifyResponder = null;
  state.fetchCalls.length = 0;
  logStore.getServerLogs().length = 0;
  assert.equal(CONFIG_PATH, path.resolve(CFG), '配置路径必须位于临时目录');
});

afterEach(() => {
  clearLiveChecks();
});

// ============================================================
// 1. F7 配置：渠道白名单、校验、掩码与 SSRF
// ============================================================

test('F7 config：CHANNEL_TYPES 扩展、validateChannel 新渠道必填与格式校验、SSRF 语义', () => {
  assert.equal(typeof notifyLib.CHANNEL_TYPES, 'object');
  for (const type of ['webhook', 'bark', 'telegram', 'serverchan', 'smtp', 'wecom', 'dingtalk', 'feishu']) {
    assert.equal(notifyLib.CHANNEL_TYPES.has(type), true, `CHANNEL_TYPES 应包含 ${type}`);
  }

  const cfgOff = { notifications: { enabled: true, allowPrivateTargets: false } };
  const cfgOn = { notifications: { enabled: true, allowPrivateTargets: true } };

  // wecom：仅需 webhook url
  assert.equal(notifyLib.validateChannel({ type: 'wecom' }, cfgOff).ok, false);
  assert.deepEqual(
    notifyLib.validateChannel({ type: 'wecom', url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc' }, cfgOff),
    { ok: true },
  );
  assert.equal(notifyLib.validateChannel({ type: 'wecom', url: 'http://127.0.0.1:9999/hook' }, cfgOff).ok, false);
  assert.deepEqual(notifyLib.validateChannel({ type: 'wecom', url: 'http://127.0.0.1:9999/hook' }, cfgOn), { ok: true });

  // dingtalk / feishu：url 必填，secret 可选；私网目标默认拒绝
  for (const type of ['dingtalk', 'feishu']) {
    assert.equal(notifyLib.validateChannel({ type }, cfgOff).ok, false, `${type} 缺 url 应拒绝`);
    assert.deepEqual(
      notifyLib.validateChannel({ type, url: 'https://open.example.test/hook', secret: 'sec' }, cfgOff),
      { ok: true },
    );
    assert.deepEqual(notifyLib.validateChannel({ type, url: 'https://open.example.test/hook' }, cfgOff), {
      ok: true,
    });
    assert.equal(
      notifyLib.validateChannel({ type, url: 'http://192.168.1.2/hook', secret: 'sec' }, cfgOff).ok,
      false,
      `${type} 私网地址默认拒绝`,
    );
    assert.deepEqual(
      notifyLib.validateChannel({ type, url: 'http://192.168.1.2/hook', secret: 'sec' }, cfgOn),
      { ok: true },
    );
  }

  // smtp：必填 host/from/to、端口范围、主机格式、to 支持字符串与数组
  const baseSmtp = {
    type: 'smtp',
    host: 'smtp.example.test',
    port: 587,
    secure: false,
    user: 'alert@example.test',
    [SMTP_PASSWORD_FIELD]: 'smtp-pass',
    from: 'alert@example.test',
    to: 'ops@example.test',
  };
  assert.deepEqual(notifyLib.validateChannel(baseSmtp, cfgOff), { ok: true });
  assert.deepEqual(
    notifyLib.validateChannel({ ...baseSmtp, to: ['ops@example.test', 'dev@example.test'] }, cfgOff),
    { ok: true },
  );
  for (const patch of [
    { host: '' },
    { host: 'bad host' },
    { host: 'http://smtp.example.test' },
    { host: '999.999.999.999' },
    { port: 0 },
    { port: 70000 },
    { port: 1.5 },
    { port: 'abc' },
    { from: '' },
    { from: 'not-an-email' },
    { to: '' },
    { to: [] },
    { to: ['not-an-email'] },
  ]) {
    assert.equal(
      notifyLib.validateChannel({ ...baseSmtp, ...patch }, cfgOff).ok,
      false,
      `非法 SMTP 配置应拒绝：${JSON.stringify(patch)}`,
    );
  }
  // 缺失端口按 secure 默认（465/587），非法端口仍拒绝
  assert.deepEqual(notifyLib.validateChannel({ ...baseSmtp, port: undefined }, cfgOff), { ok: true });
  // 私网 SMTP 主机遵循 allowPrivateTargets
  assert.equal(notifyLib.validateChannel({ ...baseSmtp, host: '127.0.0.1' }, cfgOff).ok, false);
  assert.equal(notifyLib.validateChannel({ ...baseSmtp, host: 'localhost' }, cfgOff).ok, false);
  assert.deepEqual(notifyLib.validateChannel({ ...baseSmtp, host: '127.0.0.1' }, cfgOn), { ok: true });
});

test('F7 config：mergeConfig 新字段白名单/规范化/严格布尔化、unknown 类型 key 兼容', () => {
  const existing = baseConfig({
    notifications: {
      enabled: true,
      cooldownSec: 300,
      allowPrivateTargets: false,
      channels: [
        {
          id: 'ch-ok',
          type: 'webhook',
          name: '旧钩子',
          url: 'http://203.0.113.10/hook',
          token: 'tok-1',
          events: ['app_down'],
          enabled: true,
        },
      ],
    },
  });

  const merged = mergeConfig(existing, {
    notifications: {
      channels: [
        {
          id: 'ch-ding',
          type: 'dingtalk',
          name: '  钉钉  ',
          url: '  https://oapi.dingtalk.com/robot/send?access_token=abc  ',
          secret: '  ding-secret  ',
          extra: 'drop-me',
          events: ['app_down', 'bogus'],
          enabled: true,
        },
        {
          id: 'ch-smtp',
          type: 'smtp',
          name: ' 邮件 ',
          host: '  smtp.example.test  ',
          port: '587',
          secure: 'true',
          user: '  alert@example.test ',
          [SMTP_PASSWORD_FIELD]: ' pass ',
          from: ' alert@example.test ',
          to: [' ops@example.test ', ' dev@example.test '],
          events: [],
        },
        {
          id: 'ch-wecom',
          type: 'wecom',
          url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xyz',
          token: 'ignored-but-kept',
        },
      ],
    },
  });
  const n = merged.notifications;
  const ding = n.channels.find((c) => c.id === 'ch-ding');
  assert.equal(ding.name, '钉钉');
  assert.equal(ding.url, 'https://oapi.dingtalk.com/robot/send?access_token=abc');
  assert.equal(ding.secret, 'ding-secret');
  assert.equal(ding.extra, undefined, '白名单外字段应丢弃');
  assert.deepEqual(ding.events, ['app_down']);
  assert.equal(ding.enabled, true);

  const smtp = n.channels.find((c) => c.id === 'ch-smtp');
  assert.equal(smtp.host, 'smtp.example.test');
  assert.equal(smtp.port, 587, '数字字符串端口应规范化为数字');
  assert.equal(smtp.secure, false, 'secure 仅字面 true 才为 true');
  assert.equal(smtp.user, 'alert@example.test');
  assert.equal(smtp[SMTP_PASSWORD_FIELD], 'pass');
  assert.equal(smtp.from, 'alert@example.test');
  assert.deepEqual(smtp.to, ['ops@example.test', 'dev@example.test']);

  const wecom = n.channels.find((c) => c.id === 'ch-wecom');
  assert.equal(wecom.url, 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xyz');

  // to 字符串保持字符串，数组保持数组
  const strTo = mergeConfig(existing, {
    notifications: {
      channels: [
        {
          id: 'ch-smtp2',
          type: 'smtp',
          host: 'smtp.example.test',
          port: 465,
          secure: true,
          from: 'a@example.test',
          to: '  b@example.test ',
        },
      ],
    },
  });
  assert.equal(strTo.notifications.channels[0].to, 'b@example.test');
  assert.equal(strTo.notifications.channels[0].secure, true);

  // 旧/未知类型仍保持既有 8 个键（兼容既有断言）
  const unknown = mergeConfig(existing, {
    notifications: {
      channels: [{ type: 'custom-provider', name: ' 自定义 ', url: 'http://203.0.113.20/x', token: 'tok' }],
    },
  });
  assert.deepEqual(
    Object.keys(unknown.notifications.channels[0]).sort(),
    ['chatId', 'enabled', 'events', 'id', 'name', 'token', 'type', 'url'].sort(),
  );
});

test('F7 config：sanitizeConfig 掩码 secret/SMTP 密码、mergeConfig MASK 按目标复用且主机变更不复用', () => {
  const cfg = baseConfig({
    notifications: {
      enabled: true,
      cooldownSec: 60,
      allowPrivateTargets: false,
      channels: [
        {
          id: 'ch-ding',
          type: 'dingtalk',
          name: '钉钉',
          url: 'https://oapi.dingtalk.com/robot/send?access_token=dingtoken',
          secret: 'ding-secret-value',
          events: [],
          enabled: true,
        },
        {
          id: 'ch-feishu',
          type: 'feishu',
          name: '飞书',
          url: 'https://open.feishu.cn/open-apis/bot/v2/hook/feishu-token',
          secret: 'feishu-secret-value',
          events: [],
          enabled: true,
        },
        {
          id: 'ch-smtp',
          type: 'smtp',
          name: '邮件',
          host: 'smtp.example.test',
          port: 587,
          secure: false,
          user: 'user@example.test',
          [SMTP_PASSWORD_FIELD]: 'smtp-plain-pass',
          from: 'user@example.test',
          to: 'to@example.test',
          events: [],
          enabled: true,
        },
      ],
    },
  });
  const sanitized = sanitizeConfig(cfg);
  const sDing = sanitized.notifications.channels.find((c) => c.id === 'ch-ding');
  const sFeishu = sanitized.notifications.channels.find((c) => c.id === 'ch-feishu');
  const sSmtp = sanitized.notifications.channels.find((c) => c.id === 'ch-smtp');
  assert.equal(sDing.url, MASK);
  assert.equal(sDing.secret, MASK);
  assert.equal(sFeishu.url, MASK);
  assert.equal(sFeishu.secret, MASK);
  assert.equal(sSmtp.url, '');
  assert.equal(sSmtp.secret, '', '无 secret 字段的空值保持空串');
  assert.equal(sSmtp[SMTP_PASSWORD_FIELD], MASK);
  assert.equal(sSmtp.host, 'smtp.example.test', '主机保持可读');
  assert.equal(sSmtp.port, 587);
  for (const secret of [
    'dingtoken',
    'ding-secret-value',
    'feishu-token',
    'feishu-secret-value',
    'smtp-plain-pass',
  ]) {
    assert.equal(JSON.stringify(sanitized).includes(secret), false, `脱敏结果不得泄露 ${secret}`);
  }
  assert.equal(cfg.notifications.channels[0].secret, 'ding-secret-value', '不应修改入参');

  // 相同 id/类型/目标，回传 MASK：复用旧 secret 与旧 url / 密码
  const roundTrip = mergeConfig(cfg, { notifications: sanitized.notifications });
  const rDing = roundTrip.notifications.channels.find((c) => c.id === 'ch-ding');
  const rFeishu = roundTrip.notifications.channels.find((c) => c.id === 'ch-feishu');
  const rSmtp = roundTrip.notifications.channels.find((c) => c.id === 'ch-smtp');
  assert.equal(rDing.url, 'https://oapi.dingtalk.com/robot/send?access_token=dingtoken');
  assert.equal(rDing.secret, 'ding-secret-value');
  assert.equal(rFeishu.secret, 'feishu-secret-value');
  assert.equal(rSmtp[SMTP_PASSWORD_FIELD], 'smtp-plain-pass');
  assert.ok(!JSON.stringify(roundTrip.notifications.channels).includes(MASK), '合并结果不得保存字面 MASK');

  // 目标 URL 变更：即使传 MASK 也不得复用旧 secret
  const urlChanged = mergeConfig(cfg, {
    notifications: {
      channels: [
        {
          id: 'ch-ding',
          type: 'dingtalk',
          url: 'https://oapi.dingtalk.com/robot/send?access_token=newtoken',
          secret: MASK,
          events: [],
          enabled: true,
        },
        {
          id: 'ch-feishu',
          type: 'feishu',
          url: 'https://open.feishu.cn/open-apis/bot/v2/hook/new-token',
          secret: MASK,
          events: [],
          enabled: true,
        },
      ],
    },
  });
  assert.equal(urlChanged.notifications.channels[0].secret, '', 'URL 变更不得复用旧 secret');
  assert.equal(urlChanged.notifications.channels[1].secret, '', 'URL 变更不得复用旧 secret');

  // SMTP 主机变更：不得复用旧密码；仅改名称/from可复用
  const hostChanged = mergeConfig(cfg, {
    notifications: {
      channels: [
        {
          id: 'ch-smtp',
          type: 'smtp',
          name: '新名字',
          host: 'smtp2.example.test',
          port: 587,
          secure: false,
          user: 'user@example.test',
          [SMTP_PASSWORD_FIELD]: MASK,
          from: 'user@example.test',
          to: 'to@example.test',
          events: [],
          enabled: true,
        },
      ],
    },
  });
  assert.equal(hostChanged.notifications.channels[0][SMTP_PASSWORD_FIELD], '', 'SMTP 主机变更不得复用旧密码');
  const portChanged = mergeConfig(cfg, {
    notifications: {
      channels: [
        {
          id: 'ch-smtp',
          type: 'smtp',
          host: 'smtp.example.test',
          port: 465,
          secure: true,
          user: 'user@example.test',
          [SMTP_PASSWORD_FIELD]: MASK,
          from: 'user@example.test',
          to: 'to@example.test',
          events: [],
          enabled: true,
        },
      ],
    },
  });
  assert.equal(portChanged.notifications.channels[0][SMTP_PASSWORD_FIELD], '', 'SMTP 端口变更不得复用旧密码');
  const userChanged = mergeConfig(cfg, {
    notifications: {
      channels: [
        {
          id: 'ch-smtp',
          type: 'smtp',
          host: 'smtp.example.test',
          port: 587,
          secure: false,
          user: 'other@example.test',
          [SMTP_PASSWORD_FIELD]: MASK,
          from: 'other@example.test',
          to: 'to@example.test',
          events: [],
          enabled: true,
        },
      ],
    },
  });
  assert.equal(userChanged.notifications.channels[0][SMTP_PASSWORD_FIELD], '', 'SMTP 用户变更不得复用旧密码');

  // notifications 整体变更仍属 admin-only 敏感变更
  const next = JSON.parse(JSON.stringify(cfg));
  next.notifications.channels[2].host = 'evil.example.test';
  assert.ok(
    findPrivilegedConfigChanges(cfg, next).some((msg) => /通知/.test(msg)),
    '新渠道字段变更应被识别为通知敏感变更',
  );
});

// ============================================================
// 2. F7 渠道 payload 与加签固定向量
// ============================================================

test('F7 渠道请求：wecom/dingtalk/feishu payload 与钉钉/飞书加签固定向量', () => {
  const payload = { title: '标题A', message: '正文B', event: 'app_down' };
  assert.equal(typeof notifyLib.buildChannelRequest, 'function', '应导出 buildChannelRequest 便于固定向量测试');
  assert.equal(typeof notifyLib.signDingtalk, 'function');
  assert.equal(typeof notifyLib.signFeishu, 'function');

  const dingSign = notifyLib.signDingtalk(DING_SECRET, DING_TS);
  assert.equal(dingSign, DING_SIGN, '钉钉加签固定向量（key=secret, data=timestamp\\nsecret）');
  const feishuSign = notifyLib.signFeishu(FEISHU_SECRET, FEISHU_TS);
  assert.equal(feishuSign, FEISHU_SIGN, '飞书加签固定向量（官方口径）');

  const wecomReq = notifyLib.buildChannelRequest(
    { type: 'wecom', url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc' },
    payload,
    { now: Number(DING_TS) },
  );
  assert.equal(wecomReq.url, 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc');
  assert.deepEqual(wecomReq.body, { msgtype: 'text', text: { content: '标题A\n正文B' } });

  const dingReq = notifyLib.buildChannelRequest(
    { type: 'dingtalk', url: 'https://oapi.dingtalk.com/robot/send?access_token=abc', secret: DING_SECRET },
    payload,
    { now: Number(DING_TS) },
  );
  const dingUrl = new URL(dingReq.url);
  assert.equal(dingUrl.searchParams.get('access_token'), 'abc');
  assert.equal(dingUrl.searchParams.get('timestamp'), DING_TS);
  assert.equal(dingUrl.searchParams.get('sign'), DING_SIGN);
  assert.ok(dingReq.url.includes(`sign=${encodeURIComponent(DING_SIGN)}`), 'sign 应为 URL 编码后拼入');
  assert.deepEqual(dingReq.body, { msgtype: 'text', text: { content: '标题A\n正文B' } });

  const dingNoSecret = notifyLib.buildChannelRequest(
    { type: 'dingtalk', url: 'https://oapi.dingtalk.com/robot/send?access_token=abc', secret: '' },
    payload,
    { now: Number(DING_TS) },
  );
  assert.equal(dingNoSecret.url, 'https://oapi.dingtalk.com/robot/send?access_token=abc');
  assert.equal(new URL(dingNoSecret.url).searchParams.has('sign'), false);

  const feishuReq = notifyLib.buildChannelRequest(
    { type: 'feishu', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc', secret: FEISHU_SECRET },
    payload,
    { now: Number(DING_TS) },
  );
  assert.equal(feishuReq.url, 'https://open.feishu.cn/open-apis/bot/v2/hook/abc');
  assert.deepEqual(feishuReq.body, {
    msg_type: 'text',
    content: { text: '标题A\n正文B' },
    timestamp: FEISHU_TS,
    sign: FEISHU_SIGN,
  });

  const feishuNoSecret = notifyLib.buildChannelRequest(
    { type: 'feishu', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc', secret: '' },
    payload,
    { now: Number(DING_TS) },
  );
  assert.deepEqual(feishuNoSecret.body, {
    msg_type: 'text',
    content: { text: '标题A\n正文B' },
  });

  // 旧渠道 payload 形状保持
  assert.deepEqual(
    notifyLib.buildChannelRequest(
      { type: 'webhook', url: 'http://203.0.113.10/hook' },
      { event: 'app_down', title: 't', message: 'm', time: '2026-01-02T03:04:05.000Z' },
    ),
    {
      url: 'http://203.0.113.10/hook',
      body: {
        event: 'app_down',
        title: 't',
        message: 'm',
        target: '',
        level: 'info',
        time: '2026-01-02T03:04:05.000Z',
      },
    },
  );
});

// ============================================================
// 3. F7 SMTP：MIME 构造、mock socket STARTTLS + AUTH LOGIN、本地服务器与 SSRF
// ============================================================

test('F7 SMTP buildSmtpMessage：MIME 头与 UTF-8 base64 正文、支持字符串/数组收件人', () => {
  assert.equal(typeof notifyLib.buildSmtpMessage, 'function', '应导出 buildSmtpMessage');
  const text = '这是一条中文正文\n第二行内容';
  const msg = notifyLib.buildSmtpMessage({
    from: 'alert@example.test',
    to: ['ops@example.test', 'dev@example.test'],
    subject: '测试标题',
    text,
  });
  assert.equal(typeof msg, 'string');
  assert.ok(msg.includes('\r\n'), '应使用 CRLF 换行');
  assert.match(msg, /^From: alert@example\.test\r\n/m);
  assert.match(msg, /^To: ops@example\.test, dev@example\.test\r\n/m);
  assert.match(msg, /^Subject: 测试标题\r\n/m);
  assert.match(msg, /^MIME-Version: 1\.0\r\n/m);
  assert.match(msg, /^Content-Type: text\/plain; charset=UTF-8\r\n/m);
  assert.match(msg, /^Content-Transfer-Encoding: base64\r\n/m);
  const [, bodyPart = ''] = msg.split('\r\n\r\n');
  assert.equal(Buffer.from(bodyPart.replace(/\r\n/g, ''), 'base64').toString('utf8'), text);
  assert.ok(msg.endsWith('\r\n'));

  // 单收件人字符串同样支持
  const single = notifyLib.buildSmtpMessage({
    from: 'a@example.test',
    to: 'b@example.test',
    subject: 'Hello',
    text: 'World',
  });
  assert.match(single, /^To: b@example\.test\r\n/m);
  assert.equal(Buffer.from(single.split('\r\n\r\n')[1], 'base64').toString('utf8'), 'World');
});

class FakeSmtpSocket extends EventEmitter {
  constructor(label, handler) {
    super();
    this.label = label;
    this.handler = handler;
    this.writes = [];
    this.destroyed = false;
    this.ended = false;
  }
  setTimeout() {}
  write(chunk) {
    const text = String(chunk);
    this.writes.push(text);
    this.handler(this, text);
    return true;
  }
  end(chunk) {
    if (chunk !== undefined && chunk !== null) this.write(chunk);
    this.ended = true;
    this.handler.onEnd(this);
  }
  destroy() {
    this.destroyed = true;
    this.handler.onDestroy(this);
  }
  removeListener(...args) {
    return super.removeListener(...args);
  }
}

test('F7 SMTP runSmtpSession：STARTTLS 升级、AUTH LOGIN、MAIL/RCPT/DATA 与多行响应（mock socket）', async () => {
  const dataMessages = [];
  const ends = [];
  const commandLog = [];
  let authStep = 0;
  let authUser = '';
  let authPass = '';
  let upgraded = false;
  const handler = {
    onEnd(sock) {
      ends.push(sock.label);
    },
    onDestroy() {},
  };
  const respond = (sock, text) => {
    sock.emit('data', Buffer.from(text, 'utf8'));
  };
  const onSocketWrite = (sock, text) => {
    const line = text.replace(/\r\n$/, '');
    commandLog.push({ sock: sock.label, line });
    if (sock.label === 'plain') {
      if (line.startsWith('EHLO')) {
        respond(sock, '250-mock.local\r\n250-STARTTLS\r\n250 AUTH LOGIN\r\n');
      } else if (line === 'STARTTLS') {
        respond(sock, '220 2.0.0 Ready to start TLS\r\n');
      } else if (line === 'QUIT') {
        respond(sock, '221 Bye\r\n');
      } else {
        respond(sock, '500 unexpected\r\n');
      }
      return;
    }
    if (line.startsWith('EHLO')) {
      respond(sock, '250-mock.local\r\n250 AUTH LOGIN\r\n');
    } else if (line === 'AUTH LOGIN') {
      authStep = 1;
      respond(sock, '334 VXNlcm5hbWU6\r\n');
    } else if (authStep === 1) {
      authUser = Buffer.from(line, 'base64').toString('utf8');
      authStep = 2;
      respond(sock, '334 UGFzc3dvcmQ6\r\n');
    } else if (authStep === 2) {
      authPass = Buffer.from(line, 'base64').toString('utf8');
      authStep = 0;
      respond(sock, '235 2.7.0 Authenticated\r\n');
    } else if (line.startsWith('MAIL FROM:')) {
      respond(sock, '250 2.1.0 OK\r\n');
    } else if (line.startsWith('RCPT TO:')) {
      respond(sock, '250 2.1.5 OK\r\n');
    } else if (line === 'DATA') {
      respond(sock, '354 End data\r\n');
    } else if (line === 'QUIT') {
      respond(sock, '221 Bye\r\n');
    } else if (text.includes('\r\n.\r\n')) {
      dataMessages.push({ sock: sock.label, raw: text });
      respond(sock, '250 2.0.0 Queued\r\n');
    } else {
      respond(sock, '500 unexpected\r\n');
    }
  };
  let plainSocket;
  let tlsSocket;
  plainSocket = new FakeSmtpSocket('plain', { ...handler, onEnd: handler.onEnd, onDestroy: handler.onDestroy });
  plainSocket.handler = { ...handler, onEnd: handler.onEnd, onDestroy: handler.onDestroy };
  // 重写 write 走上面定义的状态机（按 socket 标签区分）
  for (const s of [plainSocket]) {
    s.handler = {
      onEnd: handler.onEnd,
      onDestroy: handler.onDestroy,
    };
    s.write = (chunk) => {
      const text = String(chunk);
      s.writes.push(text);
      onSocketWrite(s, text);
      return true;
    };
  }
  tlsSocket = new FakeSmtpSocket('tls', handler);
  tlsSocket.write = (chunk) => {
    const text = String(chunk);
    tlsSocket.writes.push(text);
    onSocketWrite(tlsSocket, text);
    return true;
  };
  const upgradeCalls = [];
  const text = '中文正文\n第二行';
  const promise = notifyLib.runSmtpSession({
    socket: plainSocket,
    host: 'smtp.example.test',
    port: 587,
    secure: false,
    user: 'alert@example.test',
    [SMTP_PASSWORD_FIELD]: 'smtp-pass-123',
    from: 'alert@example.test',
    to: ['ops@example.test', 'dev@example.test'],
    subject: '测试标题',
    text,
    upgradeToTls: async (socket, opts) => {
      upgradeCalls.push({ socket, opts });
      upgraded = true;
      return tlsSocket;
    },
  });
  setImmediate(() => {
    plainSocket.emit('data', Buffer.from('220 mock.local ESMTP\r\n', 'utf8'));
  });
  const result = await promise;
  assert.equal(result.ok, true, `SMTP 会话应成功：${JSON.stringify(result)}`);
  assert.equal(upgraded, true, '应执行 STARTTLS 升级');
  assert.equal(upgradeCalls.length, 1);
  assert.ok(plainSocket.writes.some((w) => /^EHLO /.test(w)), '首次连接应发送 EHLO');
  assert.ok(plainSocket.writes.some((w) => /^STARTTLS\r\n$/.test(w)), '应发送 STARTTLS');
  assert.ok(tlsSocket.writes.some((w) => /^EHLO /.test(w)), 'STARTTLS 后应再次发送 EHLO');
  assert.equal([...plainSocket.writes, ...tlsSocket.writes].filter((w) => /^STARTTLS/.test(w)).length, 1);

  const tlsCommands = tlsSocket.writes.map((w) => w.replace(/\r\n$/, ''));
  assert.ok(tlsCommands.includes('AUTH LOGIN'), '应使用 AUTH LOGIN');
  assert.equal(authUser, 'alert@example.test');
  assert.equal(authPass, 'smtp-pass-123');
  assert.ok(tlsCommands.includes('MAIL FROM:<alert@example.test>'));
  assert.ok(tlsCommands.includes('RCPT TO:<ops@example.test>'));
  assert.ok(tlsCommands.includes('RCPT TO:<dev@example.test>'));
  assert.ok(tlsCommands.includes('DATA'));
  assert.equal(dataMessages.length, 1, '应发送一次 DATA 正文并以 . 结束');
  const rawSent = dataMessages[0].raw;
  assert.ok(rawSent.includes('Subject: 测试标题'));
  assert.ok(rawSent.includes('Content-Transfer-Encoding: base64'));
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  assert.ok(rawSent.includes(b64), '应包含 UTF-8 base64 正文');
  assert.ok(rawSent.endsWith('\r\n.\r\n'), 'DATA 应以 CRLF.CRLF 结束');
  assert.ok(
    ends.includes('plain') || ends.includes('tls') || plainSocket.ended || tlsSocket.ended,
    '成功后应发送 QUIT/关闭连接',
  );
});

test('F7 SMTP sendToChannel：本地 net 服务器投递成功，默认禁止私网 SMTP 主机（allowPrivateTargets 语义）', async () => {
  const smtpServer = await startLocalSmtpServer();
  const channel = {
    id: 'ch-smtp-local',
    type: 'smtp',
    name: '本地邮件',
    host: '127.0.0.1',
    port: smtpServer.port,
    secure: false,
    user: 'alert@example.test',
    [SMTP_PASSWORD_FIELD]: 'smtp-local-pass',
    from: 'alert@example.test',
    to: ['ops@example.test', 'dev@example.test'],
    events: [],
    enabled: true,
  };
  try {
    // 默认禁止私网：validateChannel 与 sendToChannel 均拒绝且不建立连接
    const cfgOff = { notifications: { allowPrivateTargets: false } };
    assert.equal(notifyLib.validateChannel(channel, cfgOff).ok, false);
    const blocked = await notifyLib.sendToChannel(
      channel,
      { event: 'test', title: '被拒', message: '不应发送' },
      cfgOff,
    );
    assert.equal(blocked.ok, false);
    assert.equal(smtpServer.captured.connections, 0, '禁止私网时不得连接本地 SMTP');

    // allowPrivateTargets=true：真实本地连接、AUTH LOGIN、MAIL/RCPT/DATA
    const cfgOn = { notifications: { allowPrivateTargets: true } };
    const msg = '这是一条来自 EdgeLink 的 SMTP 测试通知\n第二行';
    const result = await notifyLib.sendToChannel(
      channel,
      { event: 'test', title: '测试标题', message: msg },
      cfgOn,
    );
    assert.equal(result.ok, true, `本地 SMTP 投递应成功：${JSON.stringify(result)}`);
    assert.equal(smtpServer.captured.mailFrom[0], 'MAIL FROM:<alert@example.test>');
    assert.deepEqual(smtpServer.captured.rcptTo, [
      'RCPT TO:<ops@example.test>',
      'RCPT TO:<dev@example.test>',
    ]);
    assert.equal(smtpServer.captured.messages.length, 1);
    const sent = smtpServer.captured.messages[0];
    assert.match(sent, /^Subject: 测试标题\r\n/m);
    assert.match(sent, /^From: alert@example\.test\r\n/m);
    assert.match(sent, /^To: ops@example\.test, dev@example\.test\r\n/m);
    assert.match(sent, /^Content-Type: text\/plain; charset=UTF-8\r\n/m);
    const [, bodyPart = ''] = sent.split('\r\n\r\n');
    assert.equal(Buffer.from(bodyPart.replace(/\r\n/g, ''), 'base64').toString('utf8'), msg);
    assert.ok(smtpServer.captured.commands.some((c) => /^AUTH LOGIN/i.test(c)));
  } finally {
    await smtpServer.close();
  }
});

test('F7 SMTP 主机 DNS 解析私网拦截：resolveSmtpHost 遵循 allowPrivateTargets', async () => {
  assert.equal(typeof notifyLib.resolveSmtpHost, 'function', '应导出 resolveSmtpHost');
  const dns = require('node:dns');
  const origLookup = dns.lookup;
  dns.lookup = (host, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    if (host === 'smtp-private.example') {
      callback(null, [{ address: '192.168.1.20', family: 4 }]);
      return;
    }
    if (host === 'smtp-public.example') {
      callback(null, [{ address: '93.184.216.34', family: 4 }]);
      return;
    }
    const err = new Error('ENOTFOUND');
    err.code = 'ENOTFOUND';
    callback(err);
  };
  try {
    const denied = await notifyLib.resolveSmtpHost('smtp-private.example', false);
    assert.equal(denied.ok, false);
    assert.match(String(denied.error), /内网|本机/);
    const deniedMix = await notifyLib.resolveSmtpHost('smtp-private.example', false);
    assert.equal(deniedMix.ok, false);
    const allowed = await notifyLib.resolveSmtpHost('smtp-private.example', true);
    assert.equal(allowed.ok, true);
    const pub = await notifyLib.resolveSmtpHost('smtp-public.example', false);
    assert.equal(pub.ok, true);
    assert.equal(pub.address, '93.184.216.34');
    const nx = await notifyLib.resolveSmtpHost('missing.example', false);
    assert.equal(nx.ok, false);
  } finally {
    dns.lookup = origLookup;
  }
});

// ============================================================
// 4. F7 重试、投递历史、脱敏与 GET /api/notify/history
// ============================================================

function simpleWebhookConfig(overrides = {}) {
  return baseConfig({
    notifications: {
      enabled: true,
      cooldownSec: 0,
      allowPrivateTargets: false,
      channels: [
        {
          id: 'ch-retry',
          type: 'webhook',
          name: '重试钩子',
          url: 'http://203.0.113.10/hook?token=url-secret-value',
          token: 'channel-token-secret',
          events: [],
          enabled: true,
        },
      ],
      ...overrides,
    },
  });
}

test('F7 重试：503/网络错误指数退避 200ms→600ms 后成功，4xx 不重试，历史仅记录最终结果', async () => {
  writeCfg(simpleWebhookConfig());
  const sleeps = [];
  const sleep = async (ms) => {
    sleeps.push(ms);
  };

  // 两次 503 后成功：1 次初始 + 2 次重试
  let remaining = [
    () => jsonResponse(503, { error: 'unavailable' }),
    () => jsonResponse(503, { error: 'unavailable' }),
    () => jsonResponse(200, { ok: true }),
  ];
  state.notifyResponder = async () => {
    const next = remaining.shift() || (() => jsonResponse(200, { ok: true }));
    return next();
  };
  const res = await notifyLib.emit('app_down', { title: '应用不可用', target: 'app-1' }, { sleep });
  assert.equal(res.skipped, undefined);
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].ok, true);
  assert.equal(state.notifyCalls.length, 3, '应进行首次 + 2 次重试，共 3 次请求');
  assert.deepEqual(sleeps, [200, 600], '退避应为 200ms/600ms');
  const history1 = readHistoryFile();
  assert.equal(history1.length, 1, '重试成功后历史只记录一条最终结果');
  assert.equal(history1[0].event, 'app_down');
  assert.equal(history1[0].channelId, 'ch-retry');
  assert.equal(history1[0].channelType, 'webhook');
  assert.equal(history1[0].ok, true);
  assert.equal(history1[0].error, '');
  assert.equal(Number.isNaN(Date.parse(history1[0].time)), false);
  assert.deepEqual(
    Object.keys(history1[0]).sort(),
    ['channelId', 'channelType', 'error', 'event', 'ok', 'time'],
  );
  removeFile(HISTORY_FILE);
  removeFile(path.join(tmpDir, 'notifications-state.json'));

  // 网络错误后成功：重试 1 次
  sleeps.length = 0;
  state.notifyCalls.length = 0;
  let firstNetworkFail = true;
  state.notifyResponder = async () => {
    if (firstNetworkFail) {
      firstNetworkFail = false;
      throw new Error(
        'connect ECONNREFUSED http://203.0.113.10/hook?token=url-secret-value channel-token-secret',
      );
    }
    return jsonResponse(200, { ok: true });
  };
  const netRes = await notifyLib.emit('app_up', { title: '应用恢复', target: 'app-2' }, { sleep });
  assert.equal(netRes.results[0].ok, true);
  assert.equal(state.notifyCalls.length, 2);
  assert.deepEqual(sleeps, [200]);
  const history2 = readHistoryFile();
  assert.equal(history2.length, 1);
  assert.equal(history2[0].event, 'app_up');
  assert.equal(history2[0].ok, true);
  assert.equal(JSON.stringify(history2).includes('url-secret-value'), false);
  assert.equal(JSON.stringify(history2).includes('channel-token-secret'), false);
  removeFile(HISTORY_FILE);
  removeFile(path.join(tmpDir, 'notifications-state.json'));

  // 4xx 业务错误不重试
  sleeps.length = 0;
  state.notifyCalls.length = 0;
  state.notifyResponder = async () => jsonResponse(400, { error: 'bad request' });
  const badRes = await notifyLib.emit('deploy_failed', { title: '部署失败', target: 'app-3' }, { sleep });
  assert.equal(badRes.results[0].ok, false);
  assert.match(String(badRes.results[0].error), /400/);
  assert.equal(state.notifyCalls.length, 1, '4xx 不得重试');
  assert.deepEqual(sleeps, []);
  const history3 = readHistoryFile();
  assert.equal(history3.length, 1);
  assert.equal(history3[0].ok, false);
  assert.match(String(history3[0].error), /400/);
});

test('F7 重试：耗尽后失败并记录脱敏错误；总预算上限可中止重试', async () => {
  writeCfg(simpleWebhookConfig());
  const sleeps = [];
  const sleep = async (ms) => {
    sleeps.push(ms);
  };
  state.notifyResponder = async () =>
    jsonResponse(500, {
      error: 'internal http://203.0.113.10/hook?access_token=SECRET_ACCESS_SIGN&sign=SECRET_SIGN',
    });
  const res = await notifyLib.emit('app_down', { title: '应用不可用', target: 'app-x' }, { sleep });
  assert.equal(res.results[0].ok, false);
  assert.match(String(res.results[0].error), /500/);
  assert.equal(state.notifyCalls.length, 3, '失败应重试至 3 次');
  assert.deepEqual(sleeps, [200, 600]);
  assert.equal(fs.existsSync(path.join(tmpDir, 'notifications-state.json')), false, '全失败不写冷却状态');
  const history = readHistoryFile();
  assert.equal(history.length, 1);
  assert.equal(history[0].ok, false);
  assert.ok(!JSON.stringify(history).includes('url-secret-value'), '历史错误不得包含 URL 中的 token');
  assert.ok(!JSON.stringify(history).includes('channel-token-secret'), '历史错误不得包含渠道 token');
  assert.ok(!JSON.stringify(history).includes('SECRET_ACCESS_SIGN'));
  assert.ok(!JSON.stringify(history).includes('SECRET_SIGN'));

  // 总预算上限：延迟 200ms 已超过预算 100ms，首次失败后不再重试
  removeFile(HISTORY_FILE);
  sleeps.length = 0;
  state.notifyCalls.length = 0;
  state.notifyResponder = async () => jsonResponse(503, {});
  const capped = await notifyLib.emit(
    'app_down',
    { title: '预算', target: 'app-y' },
    { sleep, totalBudgetMs: 100 },
  );
  assert.equal(capped.results[0].ok, false);
  assert.equal(state.notifyCalls.length, 1, '超过总预算不得继续重试');
  assert.deepEqual(sleeps, []);
});

test('F7 投递历史：环形缓冲上限 100、原子写、错误脱敏函数、GET /api/notify/history 作用域与 limit', async () => {
  // 错误脱敏：URL 凭据/token/查询参数/密钥值
  const sanitized = notifyLib.sanitizeHistoryError(
    'connect https://user:pass123@example.test/hook?access_token=SECRET_TOKEN&sign=SECRET_SIGN failed ' +
      'token=SECRET_TOKEN2 Authorization: Bearer SECRET_BEARER channel-secret-value',
    { token: 'channel-secret-value' },
  );
  for (const secret of [
    'pass123',
    'SECRET_TOKEN',
    'SECRET_SIGN',
    'SECRET_TOKEN2',
    'SECRET_BEARER',
    'channel-secret-value',
    '/hook',
  ]) {
    assert.equal(sanitized.includes(secret), false, `脱敏错误不得包含 ${secret}`);
  }

  // 环形缓冲：写入 105 条仅保留最新 100 条
  const bulk = [];
  for (let i = 0; i < 105; i += 1) {
    bulk.push({
      time: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      event: 'app_down',
      channelId: `ch-${String(i).padStart(3, '0')}`,
      channelType: 'webhook',
      ok: i % 2 === 0,
      error: i % 2 === 0 ? '' : `第 ${i} 条错误`,
    });
  }
  notifyLib.appendNotificationHistory(bulk);
  const stored = readHistoryFile();
  assert.equal(stored.length, 100, '环形缓冲上限 100');
  assert.equal(stored[0].channelId, 'ch-005', '最旧 5 条应被淘汰');
  assert.equal(stored[99].channelId, 'ch-104');
  assert.equal(JSON.stringify(stored).includes('SECRET_TOKEN'), false);
  const leftovers = fs.readdirSync(tmpDir).filter((name) => name.includes('notifications-history.json.tmp-'));
  assert.equal(leftovers.length, 0, '原子写不得残留临时文件');

  // 作用域登记
  assert.equal(scopesMod.ROUTE_SCOPES['GET /api/notify/history'], 'read');
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/notify/history'), 'read');
  assert.equal(scopesMod.resolveRequiredScope('POST', '/api/notify/history'), 'admin');

  const cfg = baseConfig({
    tokens: [
      makeTokenRecord(READ_PLAIN, { id: 'r1', label: '只读', scopes: ['read'] }),
      makeTokenRecord(OPS_PLAIN, { id: 'o1', label: '运维', scopes: ['ops'] }),
      makeTokenRecord(METRICS_PLAIN, { id: 'm1', label: '指标', scopes: ['metrics'] }),
    ],
  });
  writeCfg(cfg);

  // 未认证 401；metrics-only 403；read/ops 可读
  const noAuth = await http('/api/notify/history', {}, '');
  assert.equal(noAuth.status, 401);
  const metricsRes = await http('/api/notify/history', {}, METRICS_PLAIN);
  assert.equal(metricsRes.status, 403);
  const readRes = await http('/api/notify/history?limit=3', {}, READ_PLAIN);
  assert.equal(readRes.status, 200, readRes.text);
  assert.equal(readRes.data.ok, true);
  assert.equal(readRes.data.history.length, 3);
  assert.deepEqual(
    readRes.data.history.map((item) => item.channelId),
    ['ch-104', 'ch-103', 'ch-102'],
    '最新在前',
  );
  const opsRes = await http('/api/notify/history?limit=2', {}, OPS_PLAIN);
  assert.equal(opsRes.status, 200);
  assert.equal(opsRes.data.history.length, 2);
  const clampRes = await http('/api/notify/history?limit=500', {}, PANEL_PLAIN);
  assert.equal(clampRes.status, 200);
  assert.equal(clampRes.data.history.length, 100, 'limit 超过 100 应截断到 100');
  assert.deepEqual(Object.keys(clampRes.data).sort(), ['history', 'ok']);
  assert.equal(clampRes.text.includes('SECRET'), false);
  for (const dropped of ['ch-000', 'ch-001', 'ch-004']) {
    assert.equal(clampRes.text.includes(dropped), false, `最旧条目 ${dropped} 应已被淘汰`);
  }
});

// ============================================================
// 5. F7 POST /api/notify/test 新渠道可测并记录历史
// ============================================================

test('F7 POST /api/notify/test：wecom/dingtalk/feishu/smtp 均可测试且响应不泄露凭据，记录 test 历史', async () => {
  const smtpServer = await startLocalSmtpServer();
  const cfg = baseConfig({
    notifications: {
      enabled: true,
      cooldownSec: 0,
      allowPrivateTargets: true,
      channels: [
        {
          id: 'ch-wecom',
          type: 'wecom',
          name: '企微',
          url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=wecom-key-secret',
          events: [],
          enabled: true,
        },
        {
          id: 'ch-ding',
          type: 'dingtalk',
          name: '钉钉',
          url: 'https://oapi.dingtalk.com/robot/send?access_token=ding-access-secret',
          secret: DING_SECRET,
          events: [],
          enabled: true,
        },
        {
          id: 'ch-feishu',
          type: 'feishu',
          name: '飞书',
          url: 'https://open.feishu.cn/open-apis/bot/v2/hook/feishu-hook-secret',
          secret: FEISHU_SECRET,
          events: [],
          enabled: true,
        },
        {
          id: 'ch-smtp',
          type: 'smtp',
          name: '邮件',
          host: '127.0.0.1',
          port: smtpServer.port,
          secure: false,
          user: 'alert@example.test',
          [SMTP_PASSWORD_FIELD]: 'smtp-route-pass',
          from: 'alert@example.test',
          to: 'ops@example.test',
          events: [],
          enabled: true,
        },
      ],
    },
  });
  writeCfg(cfg);
  try {
    const r = await http('/api/notify/test', { method: 'POST', body: '{}' }, '');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.ok, true, r.text);
    assert.equal(r.data.results.length, 4);
    assert.ok(r.data.results.every((item) => item.ok === true), JSON.stringify(r.data.results));
    assert.deepEqual(
      r.data.results.map((item) => item.type),
      ['wecom', 'dingtalk', 'feishu', 'smtp'],
    );
    assert.equal(state.notifyCalls.length, 3, '三个 HTTP 渠道各发送一次');
    const byHost = Object.fromEntries(state.notifyCalls.map((call) => [new URL(call.url).hostname, call]));
    assert.deepEqual(byHost['qyapi.weixin.qq.com'].body, {
      msgtype: 'text',
      text: { content: 'EdgeLink 测试通知\n这是一条来自 EdgeLink 的测试通知' },
    });
    const dingUrl = new URL(byHost['oapi.dingtalk.com'].url);
    assert.equal(dingUrl.searchParams.get('access_token'), 'ding-access-secret');
    assert.equal(typeof dingUrl.searchParams.get('timestamp'), 'string');
    assert.equal(
      dingUrl.searchParams.get('sign'),
      notifyLib.signDingtalk(DING_SECRET, dingUrl.searchParams.get('timestamp')),
    );
    assert.deepEqual(byHost['oapi.dingtalk.com'].body, {
      msgtype: 'text',
      text: { content: 'EdgeLink 测试通知\n这是一条来自 EdgeLink 的测试通知' },
    });
    const feishuBody = byHost['open.feishu.cn'].body;
    assert.equal(feishuBody.msg_type, 'text');
    assert.deepEqual(feishuBody.content, {
      text: 'EdgeLink 测试通知\n这是一条来自 EdgeLink 的测试通知',
    });
    assert.match(String(feishuBody.timestamp), /^\d{10}$/, '飞书 timestamp 应为秒级字符串');
    assert.equal(feishuBody.sign, notifyLib.signFeishu(FEISHU_SECRET, feishuBody.timestamp));

    assert.equal(smtpServer.captured.messages.length, 1);
    assert.equal(smtpServer.captured.mailFrom[0], 'MAIL FROM:<alert@example.test>');
    assert.deepEqual(smtpServer.captured.rcptTo, ['RCPT TO:<ops@example.test>']);

    for (const secret of [
      'wecom-key-secret',
      'ding-access-secret',
      DING_SECRET,
      'feishu-hook-secret',
      FEISHU_SECRET,
      'smtp-route-pass',
      '127.0.0.1',
    ]) {
      assert.equal(r.text.includes(secret), false, `测试响应不得泄露 ${secret}`);
    }

    const history = readHistoryFile();
    assert.equal(history.length, 4, '测试发送应写入投递历史');
    assert.ok(history.every((entry) => entry.event === 'test' && entry.ok === true));
    assert.deepEqual(
      history.map((entry) => entry.channelId),
      ['ch-wecom', 'ch-ding', 'ch-feishu', 'ch-smtp'],
    );
  } finally {
    await smtpServer.close();
  }
});

// ============================================================
// 6. G5 模板 customDomain 与 PUT /api/apps/templates/:id
// ============================================================

test('G5 normalizeTemplate/config：TEMPLATE_FIELDS 与 customDomain 校验、规范化、非法丢弃；内置预设不受影响', () => {
  assert.ok(TEMPLATE_FIELDS.includes('customDomain'), 'TEMPLATE_FIELDS 应包含 customDomain');

  const def = normalizeTemplate({ name: '默认模板' });
  assert.equal(def.customDomain, '', '缺省 customDomain 为空串');

  const normalized = normalizeTemplate({
    name: ' 域名模板 ',
    group: ' 工具 ',
    customDomain: '  Git.Example.COM.  ',
  });
  assert.equal(normalized.customDomain, 'git.example.com', '应 trim/小写/去尾点');
  assert.equal(normalized.name, '域名模板');

  for (const bad of ['*.example.com', 'bad domain', 'https://example.com', 'example.com/path', 'not a domain']) {
    assert.throws(
      () => normalizeTemplate({ name: '非法', customDomain: bad }),
      (err) => err.status === 400 && /自定义域名/.test(err.message),
      `非法 customDomain 应抛 400 中文错误：${bad}`,
    );
  }

  const merged = mergeConfig(defaultConfig(), {
    appTemplates: [
      { id: 't1', name: '模板 A', customDomain: 'A.Example.COM.' },
      { id: 't2', name: '模板 B', customDomain: '*.example.com' },
      { id: 't3', name: '模板 C', customDomain: 'bad domain' },
      { id: 't4', name: '模板 D', customDomain: '' },
    ],
  });
  assert.equal(merged.appTemplates.length, 2, '非法 customDomain 模板应在合并时丢弃');
  assert.equal(merged.appTemplates[0].id, 't1');
  assert.equal(merged.appTemplates[0].customDomain, 'a.example.com');
  assert.equal(merged.appTemplates[1].id, 't4');
  assert.equal(merged.appTemplates[1].customDomain, '');

  const cfg = defaultConfig();
  cfg.appTemplates = merged.appTemplates;
  const sanitized = sanitizeConfig(cfg);
  assert.equal(sanitized.appTemplates[0].customDomain, 'a.example.com', '模板 customDomain 原样保留');

  // 内置预设保持只读且不受影响
  assert.ok(BUILTIN_PRESETS.length >= 4);
  assert.ok(BUILTIN_PRESETS.every((preset) => String(preset.id).startsWith('builtin:')));
  assert.ok(BUILTIN_PRESETS.every((preset) => !Object.prototype.hasOwnProperty.call(preset, 'customDomain')));
});

test('G5 HTTP POST/GET/PUT/DELETE：customDomain 存取、PUT 更新、id 保持、404/内置拒绝/校验/oplog', async () => {
  const cfg = baseConfig({
    appTemplates: [
      {
        id: 'tpl-1',
        name: '模板一',
        group: '',
        luckyEnabled: true,
        esaEnabled: false,
        webAuth: false,
        pathPrefix: '',
        targetHint: '',
        customDomain: '',
      },
      {
        id: 'tpl-2',
        name: '模板二',
        group: '工具',
        luckyEnabled: true,
        esaEnabled: true,
        webAuth: false,
        pathPrefix: '/two',
        targetHint: '10.0.0.2:80',
        customDomain: 'two.example.test',
      },
    ],
  });
  writeCfg(cfg);

  // presets 返回 customDomain
  const presets = await http('/api/apps/presets', {}, '');
  assert.equal(presets.status, 200);
  assert.equal(presets.data.custom.find((t) => t.id === 'tpl-2').customDomain, 'two.example.test');

  // POST 新建支持 customDomain
  const created = await http(
    '/api/apps/templates',
    {
      method: 'POST',
      body: { name: '模板三', customDomain: 'New.Example.Test.', targetHint: '10.0.0.3:80', pathPrefix: '/three/' },
    },
    '',
  );
  assert.equal(created.status, 200, created.text);
  assert.equal(created.data.ok, true);
  assert.equal(created.data.template.customDomain, 'new.example.test');
  assert.equal(created.data.template.pathPrefix, '/three');
  assert.match(created.data.template.id, /^[0-9a-f]{12}$/);
  const createdId = created.data.template.id;
  assert.equal(readCfgFile().appTemplates.length, 3);

  // PUT 更新自定义模板：id 以路径为准（忽略 body.id 冲突），字段与 customDomain 更新
  const updated = await http(
    '/api/apps/templates/tpl-1',
    {
      method: 'PUT',
      body: {
        id: 'tpl-2',
        name: '  更新后的模板  ',
        group: ' 生产 ',
        luckyEnabled: false,
        esaEnabled: true,
        webAuth: true,
        pathPrefix: '/new/',
        targetHint: ' 10.0.0.9:8080 ',
        customDomain: 'Updated.Example.Test.',
        evil: 'drop',
      },
    },
    '',
  );
  assert.equal(updated.status, 200, updated.text);
  assert.equal(updated.data.ok, true);
  assert.equal(updated.data.template.id, 'tpl-1', 'PUT 应保持路径 id，不得被 body id 覆盖');
  assert.equal(updated.data.template.name, '更新后的模板');
  assert.equal(updated.data.template.group, '生产');
  assert.equal(updated.data.template.luckyEnabled, false);
  assert.equal(updated.data.template.esaEnabled, true);
  assert.equal(updated.data.template.webAuth, true);
  assert.equal(updated.data.template.pathPrefix, '/new');
  assert.equal(updated.data.template.targetHint, '10.0.0.9:8080');
  assert.equal(updated.data.template.customDomain, 'updated.example.test');
  assert.equal(updated.data.template.evil, undefined);
  assert.equal(updated.data.templates.length, 3, 'PUT 不得新增模板');
  assert.equal(updated.data.templates.find((t) => t.id === 'tpl-2').name, '模板二');
  const disk = readCfgFile();
  assert.equal(disk.appTemplates.length, 3);
  assert.equal(disk.appTemplates.find((t) => t.id === 'tpl-1').customDomain, 'updated.example.test');
  const ops = readOperations({ limit: 20, action: 'template_update' });
  assert.equal(ops.length, 1, '应写入 template_update oplog');
  assert.equal(ops[0].status, 'ok');
  assert.equal(ops[0].target, 'tpl-1');

  // PUT 支持仅传部分字段（保留未传字段，覆盖传入字段）
  const partial = await http(
    '/api/apps/templates/tpl-1',
    { method: 'PUT', body: { customDomain: 'partial.example.test' } },
    '',
  );
  assert.equal(partial.status, 200, partial.text);
  assert.equal(partial.data.template.name, '更新后的模板', '未传字段应保留现有值');
  assert.equal(partial.data.template.customDomain, 'partial.example.test');

  // PUT 校验：非法 customDomain / 空名称 400；不存在 404；内置预设拒绝
  const beforeCfg = JSON.stringify(readCfgFile());
  for (const body of [
    { name: '坏域名', customDomain: '*.example.com' },
    { name: '坏域名2', customDomain: 'bad domain' },
    { name: '   ' },
  ]) {
    const bad = await http('/api/apps/templates/tpl-1', { method: 'PUT', body }, '');
    assert.equal(bad.status, 400, `非法 PUT 应 400：${JSON.stringify(body)} -> ${bad.text}`);
    assert.equal(bad.data.ok, false);
    assert.match(String(bad.data.error), /自定义域名|名称/);
  }
  assert.equal(JSON.stringify(readCfgFile()), beforeCfg, '非法 PUT 不得修改配置');
  const missing = await http('/api/apps/templates/no-such-template', {
    method: 'PUT',
    body: { name: '不存在' },
  }, '');
  assert.equal(missing.status, 404);
  assert.equal(missing.data.ok, false);
  assert.match(String(missing.data.error), /找不到模板/);
  for (const builtinId of ['builtin:web', 'builtin:panel']) {
    const builtin = await http(`/api/apps/templates/${encodeURIComponent(builtinId)}`, {
      method: 'PUT',
      body: { name: '试图编辑内置' },
    }, '');
    assert.ok([400, 403].includes(builtin.status), `内置预设应 400/403，实际 ${builtin.status}`);
    assert.equal(builtin.data.ok, false);
    assert.match(String(builtin.data.error), /内置|只读|不可/);
  }
  assert.equal(JSON.stringify(readCfgFile()), beforeCfg, '内置/不存在拒绝不得修改配置');

  // DELETE 仍保持
  const del = await http(`/api/apps/templates/${encodeURIComponent(createdId)}`, { method: 'DELETE' }, '');
  assert.equal(del.status, 200, del.text);
  assert.equal(del.data.ok, true);
  assert.equal(readCfgFile().appTemplates.length, 2);

  // 模板上限 50：更新不突破上限
  const many = Array.from({ length: 50 }, (_, i) => ({
    id: `limit-${i}`,
    name: `上限模板 ${i}`,
    group: '',
    luckyEnabled: true,
    esaEnabled: false,
    webAuth: false,
    pathPrefix: '',
    targetHint: '',
    customDomain: i === 0 ? 'limit.example.test' : '',
  }));
  writeCfg(baseConfig({ appTemplates: many }));
  const limitPut = await http(
    '/api/apps/templates/limit-0',
    { method: 'PUT', body: { name: '上限模板 0 更新' } },
    '',
  );
  assert.equal(limitPut.status, 200, limitPut.text);
  assert.equal(limitPut.data.templates.length, 50, '保持模板上限 50');
  assert.equal(limitPut.data.template.id, 'limit-0');
  assert.equal(limitPut.data.template.name, '上限模板 0 更新');
  assert.equal(limitPut.data.template.customDomain, 'limit.example.test');
  assert.equal(readCfgFile().appTemplates.length, 50);
});

test('G5 PUT 作用域与鉴权：ops 可改，read/metrics 403，未认证 401；scopes 登记正确', async () => {
  assert.equal(scopesMod.ROUTE_SCOPES['PUT /api/apps/templates/:id'], 'ops');
  assert.equal(scopesMod.resolveRequiredScope('PUT', '/api/apps/templates/tpl-1'), 'ops');
  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/apps/templates/tpl-1'), 'admin');

  const cfg = baseConfig({
    tokens: [
      makeTokenRecord(READ_PLAIN, { id: 'r1', label: '只读', scopes: ['read'] }),
      makeTokenRecord(OPS_PLAIN, { id: 'o1', label: '运维', scopes: ['ops'] }),
      makeTokenRecord(METRICS_PLAIN, { id: 'm1', label: '指标', scopes: ['metrics'] }),
    ],
    appTemplates: [
      {
        id: 'tpl-auth',
        name: '鉴权模板',
        group: '',
        luckyEnabled: true,
        esaEnabled: false,
        webAuth: false,
        pathPrefix: '',
        targetHint: '',
        customDomain: '',
      },
    ],
  });
  writeCfg(cfg);

  const noAuth = await http('/api/apps/templates/tpl-auth', {
    method: 'PUT',
    body: { name: '未认证' },
  }, '');
  assert.equal(noAuth.status, 401);
  const readRes = await http('/api/apps/templates/tpl-auth', {
    method: 'PUT',
    body: { name: '只读越权' },
  }, READ_PLAIN);
  assert.equal(readRes.status, 403);
  const metricsRes = await http('/api/apps/templates/tpl-auth', {
    method: 'PUT',
    body: { name: '指标越权' },
  }, METRICS_PLAIN);
  assert.equal(metricsRes.status, 403);
  assert.equal(readCfgFile().appTemplates[0].name, '鉴权模板', '403 不得修改模板');

  const opsRes = await http('/api/apps/templates/tpl-auth', {
    method: 'PUT',
    body: { name: '运维更新', customDomain: 'ops.example.test' },
  }, OPS_PLAIN);
  assert.equal(opsRes.status, 200, opsRes.text);
  assert.equal(opsRes.data.template.name, '运维更新');
  assert.equal(opsRes.data.template.customDomain, 'ops.example.test');
  assert.equal(readCfgFile().appTemplates[0].name, '运维更新');

  const panelRes = await http('/api/apps/templates/tpl-auth', {
    method: 'PUT',
    body: { name: '口令更新', customDomain: 'panel.example.test' },
  }, PANEL_PLAIN);
  assert.equal(panelRes.status, 200, panelRes.text);
  assert.equal(readCfgFile().appTemplates[0].name, '口令更新');
});
