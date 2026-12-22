// R2 功能 F2 后端验收（定时自动备份与保留策略 · WebDAV / S3 兼容异地导出）离线测试。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch mock（测试服务器自身请求走 realFetch）；dns.lookup mock 提供公网解析；
// 收尾关闭 server、恢复 Module._load/fetch/dns、清定时器、删临时目录，不触达仓库 data/。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const dns = require('node:dns');
const net = require('node:net');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-feat-c-'));
const CFG = path.join(tmpDir, 'config.json');
const BACKUP_DIR = path.join(tmpDir, 'backups');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const X_HEADER = 'X-Panel-Token';
const CONFIG_API = '/api/config';
const CURRENT_TOKEN = '{{SECRET_featcpaneltoken0001}}';
const READ_PLAIN = 'feat-c-read-token-plain-0001';
const OPS_PLAIN = 'feat-c-ops-token-plain-0001';
const ADMIN_PLAIN = 'feat-c-admin-token-plain-0001';
const MASK = '********';
const PASSWORD_FIELD = 'password';
const REMOTE_PASSWORD = 'webdav-pass-SENTINEL-9001';
const S3_SECRET = 's3-secret-SENTINEL-9002';
const PLAIN_CONFIG_SECRET = 'ESA-SECRET-SENTINEL-9003';
const BACKUP_PASSPHRASE = 'backup-passphrase-SENTINEL-9004';
const AWS_EXAMPLE_ACCESS_KEY = 'AKIAIOSFODNN7EXAMPLE';
const AWS_EXAMPLE_SECRET_KEY = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const AWS_EXAMPLE_SIGNATURE = 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41';

const origEnv = {
  scheduler: process.env.EDGELINK_SCHEDULER,
  backupPassphrase: process.env.EDGELINK_BACKUP_PASSPHRASE,
};

const state = {
  remoteCalls: [],
  remoteHandler: null,
  hookCalls: [],
  hookStatus: 200,
  fetchCalls: [],
  dnsMap: {},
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
const scheduler = require('../lib/scheduler');
const backupLib = require('../lib/backup');
const backupRemote = require('../lib/backup-remote');
const notify = require('../lib/notify');
const oplog = require('../lib/oplog');
const scopesMod = require('../middleware/scopes');
const authMod = require('../middleware/auth');

const {
  CONFIG_PATH,
  defaultConfig,
  readConfig,
  writeConfig,
  mergeConfig,
  sanitizeConfig,
  findPrivilegedConfigChanges,
} = configMod;
const { BACKUP_DIR: BACKUP_LIB_DIR } = backupLib;
const { OPS_FILE, readOperations, clearOperations } = oplog;

let serverOrigin = null;
let httpServer = null;
let baseUrl = '';
const realFetch = global.fetch;
const origLookup = dns.lookup;

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function jsonResponse(status, payload) {
  const text = JSON.stringify(payload === undefined ? {} : payload);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(),
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

function headerOf(call, name) {
  const wanted = String(name).toLowerCase();
  const headers = call && call.headers ? call.headers : {};
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

async function mockFetch(url, opts = {}) {
  const u = new URL(String(url));
  if (serverOrigin && u.origin === serverOrigin) {
    return realFetch(url, opts);
  }
  const method = (opts.method || 'GET').toUpperCase();
  let body = opts.body;
  const call = {
    url: String(url),
    method,
    headers: { ...(opts.headers || {}) },
    body,
    host: u.hostname,
    pathname: u.pathname,
    signal: opts.signal,
  };
  state.fetchCalls.push(call);
  if (u.hostname === 'hook.example.test' || u.hostname === '203.0.113.30') {
    let parsed = body;
    if (typeof body === 'string') {
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = body;
      }
    }
    state.hookCalls.push({ url: String(url), method, body: parsed });
    return jsonResponse(state.hookStatus, {});
  }
  state.remoteCalls.push(call);
  if (typeof state.remoteHandler === 'function') {
    return state.remoteHandler(call, u);
  }
  return jsonResponse(200, {});
}

function mockLookup(host, options, callback) {
  let opts = options;
  let cb = callback;
  if (typeof opts === 'function') {
    cb = opts;
    opts = {};
  }
  let address = state.dnsMap[host];
  if (!address) {
    // 与真实 dns.lookup 一致：IP 字面量/ localhost 直接返回本机地址，避免测试服务器监听失败
    if (host === 'localhost') address = '127.0.0.1';
    else if (net.isIP(String(host))) address = String(host);
    else address = '203.0.113.99';
  }
  process.nextTick(() => {
    if (opts && opts.all) cb(null, [{ address, family: 4 }]);
    else cb(null, address, 4);
  });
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

function getJson(url, token = CURRENT_TOKEN) {
  return http(url, { headers: authHeaders(token) });
}

function sendJson(method, url, body, token = CURRENT_TOKEN) {
  return http(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
    body: JSON.stringify(body === undefined ? {} : body),
  });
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

function baseConfig() {
  const cfg = defaultConfig();
  cfg.lucky.baseUrl = 'http://192.168.1.107:16601';
  cfg.lucky.openToken = 'LUCKY-OPEN-TOKEN-SENTINEL';
  cfg.lucky.account = 'leak-user';
  cfg.lucky[PASSWORD_FIELD] = 'LUCKY-PASSWORD-SENTINEL';
  cfg.esa.accessKeyId = 'AKID-SENTINEL';
  cfg.esa.accessKeySecret = PLAIN_CONFIG_SECRET;
  cfg.esa.siteId = 123;
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.panel.token = CURRENT_TOKEN;
  cfg.panel.tokens = [
    makeTokenRecord(READ_PLAIN, { id: 'tok-read', label: '只读', scopes: ['read'] }),
    makeTokenRecord(OPS_PLAIN, { id: 'tok-ops', label: '运维写', scopes: ['ops'] }),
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

function clearBackupDir() {
  try {
    fs.rmSync(BACKUP_DIR, { recursive: true, force: true });
  } catch {
    // 不存在忽略
  }
}

function clearTmpData() {
  for (const name of fs.readdirSync(tmpDir)) {
    if (name === 'backups') continue;
    try {
      fs.rmSync(path.join(tmpDir, name), { recursive: true, force: true });
    } catch {
      // 清理失败忽略
    }
  }
}

function listAutoFiles() {
  try {
    return fs.readdirSync(BACKUP_DIR).filter((name) => /^auto-.*\.json$/.test(name)).sort();
  } catch {
    return [];
  }
}

function seedAutoBackup(name, ageMs, content = '{"seed":true}') {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const file = path.join(BACKUP_DIR, name);
  fs.writeFileSync(file, content, 'utf8');
  const when = new Date(Date.now() - ageMs);
  fs.utimesSync(file, when, when);
  return file;
}

function remoteConfig(overrides = {}) {
  return {
    enabled: true,
    type: 'webdav',
    url: 'https://dav.example.test/backups/',
    username: 'dav-user',
    [PASSWORD_FIELD]: REMOTE_PASSWORD,
    bucket: '',
    region: '',
    endpoint: '',
    accessKeyId: '',
    accessKeySecret: '',
    pathPrefix: '/edge/daily/',
    allowPrivateTargets: false,
    ...overrides,
  };
}

function s3Config(overrides = {}) {
  return remoteConfig({
    type: 's3',
    url: '',
    username: '',
    [PASSWORD_FIELD]: '',
    bucket: 'my-bucket',
    region: 'ap-east-1',
    endpoint: 'https://s3.example.test',
    accessKeyId: 'AKID-FEAT-C',
    accessKeySecret: S3_SECRET,
    pathPrefix: 'edge/backups/',
    ...overrides,
  });
}

function notifyConfig(events = ['backup_failed']) {
  return {
    enabled: true,
    cooldownSec: 0,
    allowPrivateTargets: false,
    channels: [
      {
        id: 'ch-hook',
        type: 'webhook',
        name: '备份失败钩子',
        url: 'https://hook.example.test/hook',
        token: '',
        chatId: '',
        events,
        enabled: true,
      },
    ],
  };
}

function resetState() {
  state.remoteCalls = [];
  state.remoteHandler = null;
  state.hookCalls = [];
  state.hookStatus = 200;
  state.fetchCalls = [];
  state.dnsMap = {
    'dav.example.test': '203.0.113.10',
    's3.example.test': '203.0.113.20',
    'hook.example.test': '203.0.113.30',
  };
}

before(async () => {
  global.fetch = mockFetch;
  dns.lookup = mockLookup;
  // backup-remote 生产路径固定走 pinned 连接，测试通过显式注入复用 mockFetch（VB-2）
  backupRemote._setFetchImplForTests(mockFetch);
  await new Promise((resolve) => {
    httpServer = server.app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
      serverOrigin = baseUrl;
      resolve();
    });
  });
});

after(async () => {
  backupRemote._setFetchImplForTests(null);
  global.fetch = realFetch;
  Module._load = origLoad;
  dns.lookup = origLookup;
  scheduler._resetForTests();
  authMod._resetAuthRateLimit();
  try {
    notify.clearNotificationState();
  } catch {
    // 忽略
  }
  if (httpServer) {
    await new Promise((resolve) => {
      httpServer.close(resolve);
      if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections();
    });
  }
  if (origEnv.scheduler === undefined) delete process.env.EDGELINK_SCHEDULER;
  else process.env.EDGELINK_SCHEDULER = origEnv.scheduler;
  if (origEnv.backupPassphrase === undefined) delete process.env.EDGELINK_BACKUP_PASSPHRASE;
  else process.env.EDGELINK_BACKUP_PASSPHRASE = origEnv.backupPassphrase;
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 清理临时目录失败忽略
  }
});

beforeEach(() => {
  delete process.env.EDGELINK_SCHEDULER;
  delete process.env.EDGELINK_BACKUP_PASSPHRASE;
  scheduler._resetForTests();
  clearBackupDir();
  clearTmpData();
  clearOperations();
  try {
    authMod._resetAuthRateLimit();
  } catch {
    // 忽略
  }
  try {
    notify.clearNotificationState();
  } catch {
    // 忽略
  }
  resetState();
  dns.lookup = mockLookup;
  global.fetch = mockFetch;
  backupRemote._setFetchImplForTests(mockFetch);
  assert.equal(CONFIG_PATH, path.resolve(CFG));
  assert.equal(BACKUP_DIR, path.resolve(BACKUP_LIB_DIR), '测试备份目录应与 lib/backup.js 的 BACKUP_DIR 一致');
  writeCfg(baseConfig());
});

afterEach(() => {
  delete process.env.EDGELINK_SCHEDULER;
  delete process.env.EDGELINK_BACKUP_PASSPHRASE;
  dns.lookup = mockLookup;
  global.fetch = mockFetch;
  backupRemote._setFetchImplForTests(mockFetch);
  scheduler._resetForTests();
  authMod._resetAuthRateLimit();
  try {
    notify.clearNotificationState();
  } catch {
    // 忽略
  }
});

// ======================== 1. 配置模型 / 掩码 / 提权防护 / 作用域 ========================

test('F2 config：默认值、范围收敛、MASK 复用规则与目标变更不复用，sanitizeConfig 掩码凭据', () => {
  const def = defaultConfig();
  assert.equal(def.scheduler.backupIntervalSec, 86400);
  assert.deepEqual(def.backup, {
    keepCopies: 7,
    encrypt: false,
    remote: {
      enabled: false,
      type: 'webdav',
      url: '',
      username: '',
      [PASSWORD_FIELD]: '',
      bucket: '',
      region: '',
      endpoint: '',
      accessKeyId: '',
      accessKeySecret: '',
      pathPrefix: '',
      allowPrivateTargets: false,
    },
  });

  // scheduler.backupIntervalSec：0 关闭；非零 300~2592000；非法回退 86400
  assert.equal(mergeConfig(def, { scheduler: { backupIntervalSec: 0 } }).scheduler.backupIntervalSec, 0);
  assert.equal(mergeConfig(def, { scheduler: { backupIntervalSec: 10 } }).scheduler.backupIntervalSec, 300);
  assert.equal(mergeConfig(def, { scheduler: { backupIntervalSec: 299 } }).scheduler.backupIntervalSec, 300);
  assert.equal(mergeConfig(def, { scheduler: { backupIntervalSec: 300 } }).scheduler.backupIntervalSec, 300);
  assert.equal(mergeConfig(def, { scheduler: { backupIntervalSec: 9999999 } }).scheduler.backupIntervalSec, 2592000);
  assert.equal(mergeConfig(def, { scheduler: { backupIntervalSec: 'abc' } }).scheduler.backupIntervalSec, 86400);
  assert.equal(mergeConfig(def, { scheduler: { backupIntervalSec: null } }).scheduler.backupIntervalSec, 86400);

  // keepCopies 1..50，encrypt/严格布尔，remote 字段白名单与类型兜底
  const merged = mergeConfig(def, {
    backup: {
      keepCopies: 999,
      encrypt: 'yes',
      remote: {
        enabled: 1,
        type: 'ftp',
        url: ' https://dav.example.test/root ',
        username: 'u1',
        [PASSWORD_FIELD]: 'pw1',
        pathPrefix: 'p/',
        allowPrivateTargets: 1,
        evilField: 'drop-me',
      },
    },
  });
  assert.equal(merged.backup.keepCopies, 50);
  assert.equal(merged.backup.encrypt, false);
  assert.equal(merged.backup.remote.enabled, false);
  assert.equal(merged.backup.remote.type, 'webdav');
  assert.equal(merged.backup.remote.url, 'https://dav.example.test/root');
  assert.equal(merged.backup.remote.username, 'u1');
  assert.equal(merged.backup.remote.allowPrivateTargets, false);
  assert.equal(merged.backup.remote.evilField, undefined);
  assert.equal(mergeConfig(def, { backup: { keepCopies: 0 } }).backup.keepCopies, 1);
  assert.equal(mergeConfig(def, { backup: { keepCopies: 'abc' } }).backup.keepCopies, 7);
  assert.equal(
    mergeConfig(def, { backup: { encrypt: true, remote: { enabled: true, type: 's3', allowPrivateTargets: true } } })
      .backup.remote.allowPrivateTargets,
    true,
  );

  // MASK 复用：同类型/同目标保留旧凭据；变更 url/endpoint/type 时绝不复用旧凭据
  const withWebdav = mergeConfig(def, {
    backup: { remote: { enabled: true, type: 'webdav', url: 'https://dav.example.test/a', username: 'u', [PASSWORD_FIELD]: 'old-pass' } },
  });
  const sameWebdav = mergeConfig(withWebdav, {
    backup: { remote: { [PASSWORD_FIELD]: MASK, username: 'u2' } },
  });
  assert.equal(sameWebdav.backup.remote[PASSWORD_FIELD], 'old-pass');
  assert.equal(sameWebdav.backup.remote.username, 'u2');

  const changedUrl = mergeConfig(withWebdav, {
    backup: { remote: { url: 'https://evil.example.test/a', [PASSWORD_FIELD]: MASK } },
  });
  assert.equal(changedUrl.backup.remote[PASSWORD_FIELD], '', 'WebDAV URL 变更不得复用旧密码');
  assert.ok(!JSON.stringify(changedUrl).includes(MASK));

  const changedType = mergeConfig(withWebdav, {
    backup: {
      remote: {
        type: 's3',
        endpoint: 'https://s3.example.test',
        bucket: 'b',
        accessKeyId: 'ak',
        accessKeySecret: MASK,
        [PASSWORD_FIELD]: MASK,
      },
    },
  });
  assert.equal(changedType.backup.remote[PASSWORD_FIELD], '');
  assert.equal(changedType.backup.remote.accessKeySecret, '');

  const withS3 = mergeConfig(def, {
    backup: {
      remote: {
        enabled: true,
        type: 's3',
        endpoint: 'https://s3.example.test',
        bucket: 'b1',
        region: 'us-east-1',
        accessKeyId: 'ak1',
        accessKeySecret: 'old-sk',
      },
    },
  });
  const sameS3 = mergeConfig(withS3, {
    backup: { remote: { accessKeySecret: MASK } },
  });
  assert.equal(sameS3.backup.remote.accessKeySecret, 'old-sk');
  const changedEndpoint = mergeConfig(withS3, {
    backup: { remote: { endpoint: 'https://s3.other.test', accessKeySecret: MASK } },
  });
  assert.equal(changedEndpoint.backup.remote.accessKeySecret, '', 'S3 Endpoint 变更不得复用旧 Secret');
  const changedRegionDefault = mergeConfig(withS3, {
    backup: { remote: { endpoint: '', region: 'eu-west-1', accessKeySecret: MASK } },
  });
  assert.equal(changedRegionDefault.backup.remote.accessKeySecret, '');

  // sanitizeConfig：掩码密码与 Secret，空值保持空串，不修改入参
  const raw = baseConfig();
  raw.backup = {
    keepCopies: 5,
    encrypt: true,
    remote: {
      enabled: true,
      type: 'webdav',
      url: 'https://dav.example.test/backups',
      username: 'u',
      [PASSWORD_FIELD]: REMOTE_PASSWORD,
      bucket: '',
      region: '',
      endpoint: '',
      accessKeyId: 'ak',
      accessKeySecret: S3_SECRET,
      pathPrefix: 'p/',
      allowPrivateTargets: true,
    },
  };
  const sanitized = sanitizeConfig(raw);
  assert.equal(sanitized.backup.remote[PASSWORD_FIELD], MASK);
  assert.equal(sanitized.backup.remote.accessKeySecret, MASK);
  assert.equal(sanitized.backup.remote.url, 'https://dav.example.test/backups');
  assert.equal(sanitized.backup.remote.username, 'u');
  assert.equal(sanitized.backup.remote.allowPrivateTargets, true);
  const serialized = JSON.stringify(sanitized);
  assert.ok(!serialized.includes(REMOTE_PASSWORD));
  assert.ok(!serialized.includes(S3_SECRET));
  assert.equal(raw.backup.remote[PASSWORD_FIELD], REMOTE_PASSWORD, 'sanitizeConfig 不得修改入参');
  const emptySanitized = sanitizeConfig(defaultConfig());
  assert.equal(emptySanitized.backup.remote[PASSWORD_FIELD], '');
  assert.equal(emptySanitized.backup.remote.accessKeySecret, '');
});

test('F2 权限：backup.remote 变更属 admin-only；ops 保存 403 不落盘；新路由作用域登记正确', async () => {
  const current = baseConfig();
  const next = clone(current);
  next.backup.remote.enabled = true;
  next.backup.remote.url = 'https://dav.example.test/backups';
  assert.ok(
    findPrivilegedConfigChanges(current, next).some((item) => /备份远端/.test(item)),
    'backup.remote 变更应被识别为敏感变更',
  );
  const onlyKeepCopies = clone(current);
  onlyKeepCopies.backup.keepCopies = 9;
  assert.deepEqual(findPrivilegedConfigChanges(current, onlyKeepCopies), []);

  writeCfg(current);
  const before = fs.readFileSync(CFG, 'utf8');
  const denied = await http(CONFIG_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(OPS_PLAIN) },
    body: JSON.stringify({
      config: {
        backup: {
          remote: {
            enabled: true,
            type: 'webdav',
            url: 'https://evil.example.test/dav',
            username: 'evil',
            [PASSWORD_FIELD]: 'evil-pass',
            allowPrivateTargets: true,
          },
        },
      },
    }),
  });
  assert.equal(denied.status, 403, denied.text);
  assert.equal(denied.data.ok, false);
  assert.equal(fs.readFileSync(CFG, 'utf8'), before, 'ops 越权修改 backup.remote 不得落盘');

  assert.equal(scopesMod.resolveRequiredScope('GET', '/api/backup/auto'), 'read');
  assert.equal(scopesMod.resolveRequiredScope('POST', '/api/backup/auto/run'), 'ops');
  assert.equal(scopesMod.resolveRequiredScope('POST', '/api/backup/auto/test-remote'), 'ops');
  assert.equal(scopesMod.ROUTE_SCOPES['GET /api/backup/auto'], 'read');
  assert.equal(scopesMod.ROUTE_SCOPES['POST /api/backup/auto/run'], 'ops');
  assert.equal(scopesMod.ROUTE_SCOPES['POST /api/backup/auto/test-remote'], 'ops');
  assert.ok(notify.NOTIFY_EVENTS.includes('backup_failed'));
  assert.ok(notify.NOTIFY_EVENTS.length >= 10);
  // config 侧事件白名单同步接受 backup_failed
  const withBackupEvent = mergeConfig(current, {
    notifications: {
      channels: [
        {
          id: 'ch-backup',
          type: 'webhook',
          name: '备份',
          url: 'https://hook.example.test/hook',
          events: ['backup_failed', 'bogus_event'],
          enabled: true,
        },
      ],
    },
  });
  assert.deepEqual(withBackupEvent.notifications.channels[0].events, ['backup_failed']);
});

// ======================== 2. 自动备份任务 / 保留策略 / 加密 ========================

test('F2 runOnce("backup")：原子写入 auto-*.json、bundle 完整、状态/oplog 正确；GET /api/backup/auto 返回排序列表与状态', async () => {
  const cfg = baseConfig();
  cfg.backup.keepCopies = 3;
  writeCfg(cfg);

  const emptyGet = await getJson('/api/backup/auto', READ_PLAIN);
  assert.equal(emptyGet.status, 200, emptyGet.text);
  assert.equal(emptyGet.data.ok, true);
  assert.deepEqual(emptyGet.data.backups, []);
  assert.ok(emptyGet.data.state && typeof emptyGet.data.state === 'object');

  const result = await scheduler.runOnce('backup');
  assert.equal(result.status, 'ok');
  assert.match(result.file, /^auto-\d{8}-\d{6}(?:-\d+)?\.json$/);
  assert.ok(result.size > 0);
  const full = path.join(BACKUP_DIR, result.file);
  assert.ok(fs.existsSync(full), '自动备份文件应写入 data/backups');
  const bundle = JSON.parse(fs.readFileSync(full, 'utf8'));
  assert.equal(bundle.manifest.schemaVersion, 1);
  assert.equal(bundle.manifest.encrypted, false);
  assert.equal(bundle.config.esa.rootDomain, 'alanmaster.top');
  assert.equal(bundle.config.esa.accessKeySecret, PLAIN_CONFIG_SECRET, '未加密 bundle 应含完整配置');
  assert.ok(Array.isArray(bundle.snapshots));
  assert.equal(fs.readdirSync(BACKUP_DIR).filter((name) => name.includes('.tmp-')).length, 0, '不得残留临时文件');

  const st = scheduler.getState();
  assert.ok(st.tasks.backup, 'getState().tasks 应包含 backup');
  assert.equal(st.tasks.backup.lastStatus, 'ok');
  assert.ok(st.tasks.backup.lastRunAt);
  assert.equal(st.tasks.backup.lastError, '');
  assert.equal(st.tasks.backup.error, '');
  assert.equal(st.tasks.backup.lastFile, result.file);
  assert.equal(st.tasks.backup.lastUploaded, false);

  const persisted = JSON.parse(fs.readFileSync(scheduler.STATE_FILE, 'utf8'));
  assert.equal(persisted.tasks.backup.lastRunAt, st.tasks.backup.lastRunAt);
  assert.equal(persisted.tasks.backup.lastStatus, 'ok');

  const ops = readOperations({ action: 'backup_auto' });
  assert.equal(ops.length, 1);
  assert.equal(ops[0].status, 'ok');
  assert.match(ops[0].summary, /自动备份/);
  assert.ok(ops[0].summary.includes(result.file));
  const opsRaw = fs.readFileSync(OPS_FILE, 'utf8');
  assert.ok(!opsRaw.includes(PLAIN_CONFIG_SECRET), 'oplog 不得包含配置凭据');
  assert.ok(!opsRaw.includes(REMOTE_PASSWORD), 'oplog 不得包含远端凭据');

  const list = await getJson('/api/backup/auto', READ_PLAIN);
  assert.equal(list.status, 200, list.text);
  assert.equal(list.data.backups.length, 1);
  const item = list.data.backups[0];
  assert.equal(item.file, result.file);
  assert.equal(item.size, fs.statSync(full).size);
  assert.equal(typeof item.mtime, 'string');
  assert.equal(list.data.state.lastStatus, 'ok');
  assert.equal(list.data.state.error, '');
  assert.ok(list.data.state.lastRunAt);
});

test('F2 保留策略：仅保留最近 keepCopies 份 auto-*.json，不清理手动备份；列表按 mtime 倒序', async () => {
  const cfg = baseConfig();
  cfg.backup.keepCopies = 2;
  writeCfg(cfg);
  seedAutoBackup('auto-20200101-000000.json', 5000);
  seedAutoBackup('auto-20200102-000000.json', 4000);
  seedAutoBackup('auto-20200103-000000.json', 3000);
  const manualA = seedAutoBackup('pre-restore-20200101-000000-aaaa.json', 6000);
  const manualB = seedAutoBackup('manual-20200101.json', 2500);

  const result = await scheduler.runOnce('backup');
  const autoFiles = listAutoFiles();
  assert.equal(autoFiles.length, 2, `应只保留 2 份自动备份，实际: ${autoFiles.join(',')}`);
  assert.ok(autoFiles.includes(result.file), '最新自动备份必须保留');
  assert.ok(autoFiles.includes('auto-20200103-000000.json'), '次新自动备份应保留');
  assert.equal(fs.existsSync(manualA), true, 'pre-restore 手动/恢复前备份不得被清理');
  assert.equal(fs.existsSync(manualB), true, '非 auto-* 文件不得被清理');

  // 列表按 mtime 倒序，第一项为刚生成的文件
  const list = await getJson('/api/backup/auto', READ_PLAIN);
  assert.equal(list.status, 200);
  assert.deepEqual(list.data.backups[0].file, result.file);
  const times = list.data.backups.map((entry) => Date.parse(entry.mtime));
  for (let i = 1; i < times.length; i += 1) {
    assert.ok(times[i - 1] >= times[i], 'backups 应按 mtime 倒序');
  }
});

test('F2 加密：缺少 EDGELINK_BACKUP_PASSPHRASE 时任务失败、不写文件、oplog failed、触发 backup_failed 通知', async () => {
  const cfg = baseConfig();
  cfg.backup.encrypt = true;
  cfg.notifications = notifyConfig(['backup_failed']);
  writeCfg(cfg);

  await assert.rejects(
    () => scheduler.runOnce('backup'),
    (error) => /EDGELINK_BACKUP_PASSPHRASE|口令/.test(String(error && error.message)),
  );
  assert.deepEqual(listAutoFiles(), [], '加密口令缺失时不得写入任何备份文件');
  const st = scheduler.getState().tasks.backup;
  assert.ok(['error', 'failed'].includes(st.lastStatus), `任务状态应为失败，实际 ${st.lastStatus}`);
  assert.match(st.lastError, /EDGELINK_BACKUP_PASSPHRASE|口令/);
  assert.match(st.error, /EDGELINK_BACKUP_PASSPHRASE|口令/);
  assert.ok(st.lastRunAt);
  assert.equal(st.lastFile, '');

  const ops = readOperations({ action: 'backup_auto' });
  assert.equal(ops.length, 1);
  assert.equal(ops[0].status, 'failed');
  assert.match(ops[0].summary, /失败/);

  assert.equal(state.hookCalls.length, 1, '失败应触发 backup_failed 通知');
  assert.equal(state.hookCalls[0].body.event, 'backup_failed');
  assert.match(String(state.hookCalls[0].body.title), /备份/);
  assert.match(String(state.hookCalls[0].body.message), /EDGELINK_BACKUP_PASSPHRASE|口令/);
  const opsRaw = fs.readFileSync(OPS_FILE, 'utf8');
  assert.ok(!opsRaw.includes(PLAIN_CONFIG_SECRET));
});

test('F2 加密：设置 EDGELINK_BACKUP_PASSPHRASE 后写入加密信封（无明文凭据），可用口令解密恢复', async () => {
  const cfg = baseConfig();
  cfg.backup.encrypt = true;
  writeCfg(cfg);
  process.env.EDGELINK_BACKUP_PASSPHRASE = BACKUP_PASSPHRASE;

  const result = await scheduler.runOnce('backup');
  assert.equal(result.status, 'ok');
  assert.equal(result.encrypted, true);
  const full = path.join(BACKUP_DIR, result.file);
  const rawText = fs.readFileSync(full, 'utf8');
  assert.ok(!rawText.includes(PLAIN_CONFIG_SECRET), '加密备份不得含明文配置凭据');
  assert.ok(!rawText.includes(BACKUP_PASSPHRASE), '加密备份不得含口令明文');
  const envelope = JSON.parse(rawText);
  assert.equal(envelope.manifest.encrypted, true);
  assert.equal(envelope.manifest.kdf, 'scrypt');
  assert.equal(envelope.manifest.cipher, 'aes-256-gcm');
  const decrypted = backupLib.decryptBundle(envelope, BACKUP_PASSPHRASE);
  assert.equal(decrypted.config.esa.rootDomain, 'alanmaster.top');
  assert.equal(decrypted.config.esa.accessKeySecret, PLAIN_CONFIG_SECRET);
  const st = scheduler.getState().tasks.backup;
  assert.equal(st.lastStatus, 'ok');
  assert.equal(st.lastEncrypted, true);
  const ops = readOperations({ action: 'backup_auto' });
  assert.equal(ops[0].status, 'ok');
  assert.ok(!JSON.stringify(ops).includes(BACKUP_PASSPHRASE), 'oplog 不得含加密口令');
});

// ======================== 3. 远端上传（WebDAV / S3 SigV4 / SSRF） ========================

test('F2 signS3Request：AWS SigV4 固定向量一致；S3 路径风格 URL 与默认 endpoint 正确', () => {
  assert.equal(typeof backupRemote.signS3Request, 'function');
  const signed = backupRemote.signS3Request({
    method: 'GET',
    url: 'https://examplebucket.s3.amazonaws.com/test.txt',
    region: 'us-east-1',
    accessKeyId: AWS_EXAMPLE_ACCESS_KEY,
    accessKeySecret: AWS_EXAMPLE_SECRET_KEY,
    payload: '',
    headers: { Range: 'bytes=0-9' },
    now: new Date('2013-05-24T00:00:00Z'),
  });
  assert.equal(signed.headers['x-amz-date'], '20130524T000000Z');
  assert.equal(
    signed.headers['x-amz-content-sha256'],
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
  assert.equal(signed.signature, AWS_EXAMPLE_SIGNATURE);
  assert.equal(
    signed.headers.Authorization,
    `AWS4-HMAC-SHA256 Credential=${AWS_EXAMPLE_ACCESS_KEY}/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=${AWS_EXAMPLE_SIGNATURE}`,
  );

  assert.equal(
    backupRemote.buildS3ObjectUrl({ endpoint: '', region: 'eu-west-1', bucket: 'bkt', pathPrefix: '/a/b/', fileName: 'auto-1.json' }),
    'https://s3.eu-west-1.amazonaws.com/bkt/a/b/auto-1.json',
  );
  assert.equal(
    backupRemote.buildS3ObjectUrl({ endpoint: 'https://s3.example.test/', region: 'ap-east-1', bucket: 'bkt', pathPrefix: 'edge//daily', fileName: 'auto-2.json' }),
    'https://s3.example.test/bkt/edge/daily/auto-2.json',
  );
  assert.equal(
    backupRemote.buildS3ObjectUrl({ endpoint: '', region: '', bucket: 'bkt', pathPrefix: '', fileName: 'auto-3.json' }),
    'https://s3.us-east-1.amazonaws.com/bkt/auto-3.json',
  );
  assert.equal(
    backupRemote.buildWebdavUrl('https://dav.example.test/backups/', '/edge//daily/', 'auto-1.json'),
    'https://dav.example.test/backups/edge/daily/auto-1.json',
  );
  assert.equal(
    backupRemote.buildWebdavUrl('https://dav.example.test/', '', 'auto-1.json'),
    'https://dav.example.test/auto-1.json',
  );
});

test('F2 WebDAV 上传：PUT 拼接路径、Basic Auth、成功后再按保留策略清理旧备份', async () => {
  const cfg = baseConfig();
  cfg.backup.keepCopies = 1;
  cfg.backup.remote = remoteConfig();
  writeCfg(cfg);
  const oldAuto = seedAutoBackup('auto-20200101-000000.json', 5000, '{"old":1}');
  const oldManual = seedAutoBackup('manual-old.json', 6000, '{"manual":1}');
  state.remoteHandler = async (call) => {
    assert.equal(call.method, 'PUT');
    return jsonResponse(201, {});
  };

  const result = await scheduler.runOnce('backup');
  assert.equal(result.status, 'ok');
  assert.equal(result.uploaded, true);
  assert.equal(state.remoteCalls.length, 1);
  const call = state.remoteCalls[0];
  assert.equal(
    call.url,
    `https://dav.example.test/backups/edge/daily/${result.file}`,
    'WebDAV URL 应规范化斜杠并拼接 pathPrefix 与文件名',
  );
  const expectedAuth = `Basic ${Buffer.from(`dav-user:${REMOTE_PASSWORD}`, 'utf8').toString('base64')}`;
  assert.equal(headerOf(call, 'authorization'), expectedAuth);
  assert.equal(call.body, fs.readFileSync(path.join(BACKUP_DIR, result.file), 'utf8'), 'PUT 请求体应为备份文件内容');
  assert.ok(call.signal, 'fetch 应带超时 signal');

  assert.equal(fs.existsSync(oldAuto), false, '上传成功后应清理超出 keepCopies 的旧自动备份');
  assert.equal(fs.existsSync(oldManual), true, '手动备份不得被清理');
  assert.deepEqual(listAutoFiles(), [result.file]);

  const st = scheduler.getState().tasks.backup;
  assert.equal(st.lastStatus, 'ok');
  assert.equal(st.lastUploaded, true);
  assert.equal(st.lastRemoteError, '');
  const ops = readOperations({ action: 'backup_auto' });
  assert.equal(ops[0].status, 'ok');
  assert.match(ops[0].summary, /远端|上传/);
  assert.ok(!ops[0].summary.includes(REMOTE_PASSWORD));
  assert.ok(!JSON.stringify(ops).includes(Buffer.from(`dav-user:${REMOTE_PASSWORD}`).toString('base64')));
});

test('F2 WebDAV 上传失败：保留全部旧自动备份、不清理、记录错误并触发 backup_failed', async () => {
  const cfg = baseConfig();
  cfg.backup.keepCopies = 1;
  cfg.backup.remote = remoteConfig();
  cfg.notifications = notifyConfig(['backup_failed']);
  writeCfg(cfg);
  const old1 = seedAutoBackup('auto-20200101-000000.json', 5000);
  const old2 = seedAutoBackup('auto-20200102-000000.json', 4000);
  state.remoteHandler = async () => jsonResponse(500, { error: 'boom' });

  const result = await scheduler.runOnce('backup');
  assert.ok(['partial', 'failed'].includes(result.status), '远端失败应返回 partial 或 failed');
  assert.equal(result.failed, true);
  assert.equal(result.uploaded, false);
  assert.match(result.error, /500|上传失败|远端/);
  assert.ok(state.remoteCalls.length >= 1);
  assert.equal(fs.existsSync(path.join(BACKUP_DIR, result.file)), true, '本地备份文件应保留');
  assert.equal(fs.existsSync(old1), true, '上传失败不得删除旧自动备份');
  assert.equal(fs.existsSync(old2), true, '上传失败不得删除旧自动备份');
  assert.equal(listAutoFiles().length, 3);

  const st = scheduler.getState().tasks.backup;
  assert.ok(['partial', 'failed'].includes(st.lastStatus), `任务状态应为 partial/failed，实际 ${st.lastStatus}`);
  assert.match(st.lastError, /500|上传失败|远端/);
  assert.match(st.error, /500|上传失败|远端/);
  assert.equal(st.lastFile, result.file);
  assert.equal(st.lastUploaded, false);
  assert.match(st.lastRemoteError, /500|上传失败|远端/);

  const ops = readOperations({ action: 'backup_auto' });
  assert.equal(ops.length, 1);
  assert.ok(['partial', 'failed'].includes(ops[0].status));
  assert.match(ops[0].summary, /远端|上传|失败/);
  assert.ok(!JSON.stringify(ops).includes(REMOTE_PASSWORD));
  assert.equal(state.hookCalls.length, 1, '远端上传失败应触发 backup_failed');
  assert.equal(state.hookCalls[0].body.event, 'backup_failed');
});

test('F2 WebDAV 上传：首次网络错误有限重试 1 次后成功；网络失败不泄露凭据', async () => {
  const cfg = baseConfig();
  cfg.backup.remote = remoteConfig();
  writeCfg(cfg);
  let attempts = 0;
  state.remoteHandler = async () => {
    attempts += 1;
    if (attempts === 1) throw new TypeError('fetch failed');
    return jsonResponse(201, {});
  };
  const okResult = await scheduler.runOnce('backup');
  assert.equal(okResult.uploaded, true);
  assert.equal(attempts, 2, '网络错误应重试 1 次');

  // 再次失败场景：始终网络错误，错误信息不得包含 URL 凭据/密码
  state.remoteCalls = [];
  state.remoteHandler = async () => {
    throw new TypeError('fetch failed');
  };
  const failResult = await scheduler.runOnce('backup');
  assert.equal(failResult.uploaded, false);
  assert.ok(!String(failResult.error).includes(REMOTE_PASSWORD));
  assert.ok(!String(failResult.error).includes('dav-user'));
  assert.equal(state.remoteCalls.length, 2, '网络错误最多重试 1 次（共 2 次）');
});

test('F2 S3 兼容上传：固定路径风格、SigV4 头与 payload SHA256、成功上传', async () => {
  const cfg = baseConfig();
  cfg.backup.keepCopies = 7;
  cfg.backup.remote = s3Config();
  writeCfg(cfg);
  state.remoteHandler = async () => jsonResponse(200, {});

  const result = await scheduler.runOnce('backup');
  assert.equal(result.status, 'ok');
  assert.equal(result.uploaded, true);
  assert.equal(state.remoteCalls.length, 1);
  const call = state.remoteCalls[0];
  assert.equal(call.method, 'PUT');
  assert.equal(call.url, `https://s3.example.test/my-bucket/edge/backups/${result.file}`);
  const payload = fs.readFileSync(path.join(BACKUP_DIR, result.file), 'utf8');
  assert.equal(call.body, payload);
  const payloadHash = crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
  assert.equal(headerOf(call, 'x-amz-content-sha256'), payloadHash);
  assert.match(String(headerOf(call, 'x-amz-date')), /^\d{8}T\d{6}Z$/);
  const auth = String(headerOf(call, 'authorization'));
  assert.match(auth, /^AWS4-HMAC-SHA256 Credential=AKID-FEAT-C\/\d{8}\/ap-east-1\/s3\/aws4_request, SignedHeaders=/);
  assert.match(auth, /host/);
  assert.match(auth, /x-amz-content-sha256/);
  assert.match(auth, /x-amz-date/);
  assert.match(auth, /Signature=[0-9a-f]{64}$/);
  assert.equal(headerOf(call, 'host'), 's3.example.test');
  assert.ok(!String(call.url).includes(S3_SECRET));
  const st = scheduler.getState().tasks.backup;
  assert.equal(st.lastStatus, 'ok');
  assert.equal(st.lastUploaded, true);
  const opsRaw = fs.readFileSync(OPS_FILE, 'utf8');
  assert.ok(!opsRaw.includes(S3_SECRET), 'oplog 不得包含 S3 Secret');
});

test('F2 上传大小上限：超过 50MB 拒绝上传且不发请求', async () => {
  const cfg = baseConfig();
  cfg.backup.remote = remoteConfig();
  writeCfg(cfg);
  const maxBytes = Number(backupRemote.MAX_REMOTE_BYTES);
  assert.equal(maxBytes, 50 * 1024 * 1024);
  const big = Buffer.alloc(maxBytes + 1, 0x61);
  await assert.rejects(
    () => backupRemote.uploadBackup(cfg.backup.remote, big, 'auto-big.json', { allowPrivate: false }),
    /50MB|上限|过大/,
  );
  assert.equal(state.remoteCalls.length, 0, '超限不得发起远端请求');
});

test('F2 目标安全校验：allowPrivateTargets=false 拒绝本机/内网（字面量与 DNS 解析）；显式允许时可探测', async () => {
  const cfg = baseConfig();
  cfg.backup.remote = remoteConfig({ url: 'http://127.0.0.1:8080/dav', pathPrefix: '' });
  writeCfg(cfg);
  const literalDenied = await sendJson('POST', '/api/backup/auto/test-remote', {}, OPS_PLAIN);
  assert.equal(literalDenied.status, 400, literalDenied.text);
  assert.equal(literalDenied.data.ok, false);
  assert.match(literalDenied.data.error, /本机|内网|私网/);
  assert.equal(state.remoteCalls.length, 0, 'SSRF 拒绝不得发起请求');
  assert.ok(!JSON.stringify(literalDenied.data).includes(REMOTE_PASSWORD));

  // DNS 解析结果为内网的域名同样拒绝
  cfg.backup.remote = remoteConfig({ url: 'https://internal.example.test/dav' });
  state.dnsMap['internal.example.test'] = '10.20.30.40';
  writeCfg(cfg);
  const dnsDenied = await sendJson('POST', '/api/backup/auto/test-remote', {}, OPS_PLAIN);
  assert.equal(dnsDenied.status, 400, dnsDenied.text);
  assert.match(dnsDenied.data.error, /本机|内网|私网/);
  assert.equal(state.remoteCalls.length, 0);

  // allowPrivateTargets=true：允许本机目标，测试远端发出 OPTIONS 且带 Basic Auth
  cfg.backup.remote = remoteConfig({
    url: 'http://127.0.0.1:8080/dav',
    pathPrefix: '',
    allowPrivateTargets: true,
  });
  writeCfg(cfg);
  state.remoteHandler = async (call) => {
    assert.equal(call.method, 'OPTIONS');
    return jsonResponse(200, {});
  };
  const allowed = await sendJson('POST', '/api/backup/auto/test-remote', {}, OPS_PLAIN);
  assert.equal(allowed.status, 200, allowed.text);
  assert.equal(allowed.data.ok, true);
  assert.match(allowed.data.message, /WebDAV|成功/);
  assert.equal(state.remoteCalls.length, 1);
  assert.equal(state.remoteCalls[0].url, 'http://127.0.0.1:8080/dav');
  assert.equal(
    headerOf(state.remoteCalls[0], 'authorization'),
    `Basic ${Buffer.from(`dav-user:${REMOTE_PASSWORD}`, 'utf8').toString('base64')}`,
  );
});

// ======================== 4. 路由：列表 / 立即执行 / 测试远端 / 作用域 ========================

test('F2 路由 test-remote：未启用或配置不全 400；S3 HEAD bucket 签名探测；远端失败返回错误且不含凭据', async () => {
  const cfg = baseConfig();
  writeCfg(cfg);
  const disabled = await sendJson('POST', '/api/backup/auto/test-remote', {}, OPS_PLAIN);
  assert.equal(disabled.status, 400, disabled.text);
  assert.equal(disabled.data.ok, false);
  assert.match(disabled.data.error, /未启用/);

  cfg.backup.remote = remoteConfig({ url: '', username: '', [PASSWORD_FIELD]: '' });
  writeCfg(cfg);
  const incomplete = await sendJson('POST', '/api/backup/auto/test-remote', {}, OPS_PLAIN);
  assert.equal(incomplete.status, 400, incomplete.text);
  assert.match(incomplete.data.error, /配置|不完整|缺少/);

  cfg.backup.remote = s3Config({ bucket: '' });
  writeCfg(cfg);
  const missingBucket = await sendJson('POST', '/api/backup/auto/test-remote', {}, OPS_PLAIN);
  assert.equal(missingBucket.status, 400, missingBucket.text);
  assert.match(missingBucket.data.error, /bucket|Bucket|配置|缺少/);

  cfg.backup.remote = s3Config();
  writeCfg(cfg);
  state.remoteHandler = async (call) => {
    assert.equal(call.method, 'HEAD');
    assert.equal(call.url, 'https://s3.example.test/my-bucket');
    assert.match(String(headerOf(call, 'authorization')), /^AWS4-HMAC-SHA256 /);
    assert.equal(
      headerOf(call, 'x-amz-content-sha256'),
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    return jsonResponse(200, {});
  };
  const ok = await sendJson('POST', '/api/backup/auto/test-remote', {}, OPS_PLAIN);
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.data.ok, true);
  assert.match(ok.data.message, /S3|成功/);

  state.remoteCalls = [];
  state.remoteHandler = async () => jsonResponse(403, {});
  const failed = await sendJson('POST', '/api/backup/auto/test-remote', {}, OPS_PLAIN);
  assert.ok(failed.status >= 400, '远端探测失败应返回错误状态');
  assert.equal(failed.data.ok, false);
  assert.match(failed.data.error, /403|失败/);
  assert.ok(!JSON.stringify(failed.data).includes(S3_SECRET));
  assert.ok(!JSON.stringify(failed.data).includes('AKID-FEAT-C'));
});

test('F2 路由作用域与立即执行：read 可 GET、不可 POST；ops 可 POST run/test-remote；并发调用加锁拒绝重入', async () => {
  const cfg = baseConfig();
  cfg.backup.remote = remoteConfig();
  writeCfg(cfg);

  const readGet = await getJson('/api/backup/auto', READ_PLAIN);
  assert.equal(readGet.status, 200, readGet.text);
  const readRun = await sendJson('POST', '/api/backup/auto/run', {}, READ_PLAIN);
  assert.equal(readRun.status, 403, readRun.text);
  const readRemote = await sendJson('POST', '/api/backup/auto/test-remote', {}, READ_PLAIN);
  assert.equal(readRemote.status, 403, readRemote.text);
  const opsGet = await getJson('/api/backup/auto', OPS_PLAIN);
  assert.equal(opsGet.status, 200, opsGet.text);

  // 用延迟的远端上传制造在途任务，第二次 POST run 必须被单飞锁拒绝
  let releaseRemote;
  let remoteStartedResolve;
  const remoteStarted = new Promise((resolve) => {
    remoteStartedResolve = resolve;
  });
  state.remoteHandler = async () => {
    remoteStartedResolve();
    await new Promise((resolve) => {
      releaseRemote = resolve;
    });
    return jsonResponse(201, {});
  };
  const firstPromise = sendJson('POST', '/api/backup/auto/run', {}, OPS_PLAIN);
  await remoteStarted;
  const second = await sendJson('POST', '/api/backup/auto/run', {}, OPS_PLAIN);
  assert.equal(second.status, 409, `并发调用应被拒绝：${second.text}`);
  assert.equal(second.data.ok, false);
  assert.match(second.data.error, /正在执行|进行中|稍后/);
  releaseRemote();
  const first = await firstPromise;
  assert.equal(first.status, 200, first.text);
  assert.equal(first.data.ok, true);
  assert.match(first.data.message, /自动备份完成/);
  assert.ok(first.data.backup && /^auto-\d{8}-\d{6}(?:-\d+)?\.json$/.test(first.data.backup.file));
  assert.ok(first.data.state && first.data.state.lastStatus === 'ok');
  assert.equal(listAutoFiles().length, 1, '并发重入不得生成重复备份文件');
  assert.equal(state.remoteCalls.length, 1, '并发重入不得发起第二次上传');
  assert.equal(readOperations({ action: 'backup_auto' }).length, 1);
});

test('F2 路由 run 失败：加密口令缺失返回错误与状态，不写文件；状态可从 GET 读取', async () => {
  const cfg = baseConfig();
  cfg.backup.encrypt = true;
  writeCfg(cfg);
  const failed = await sendJson('POST', '/api/backup/auto/run', {}, OPS_PLAIN);
  assert.ok(failed.status >= 400, failed.text);
  assert.equal(failed.data.ok, false);
  assert.match(failed.data.error, /EDGELINK_BACKUP_PASSPHRASE|口令/);
  assert.ok(failed.data.state);
  assert.ok(['error', 'failed'].includes(failed.data.state.lastStatus));
  assert.match(failed.data.state.error, /EDGELINK_BACKUP_PASSPHRASE|口令/);
  assert.deepEqual(listAutoFiles(), []);

  const list = await getJson('/api/backup/auto', READ_PLAIN);
  assert.equal(list.status, 200, list.text);
  assert.deepEqual(list.data.backups, []);
  assert.match(list.data.state.error, /EDGELINK_BACKUP_PASSPHRASE|口令/);
  const ops = readOperations({ action: 'backup_auto' });
  assert.equal(ops.length, 1);
  assert.equal(ops[0].status, 'failed');
});

// ======================== 5. 调度配置 PATCH 与 backupIntervalSec ========================

test('F2 PATCH /api/scheduler/config：backupIntervalSec 校验（0 或 300~2592000）、写盘并进入 state.tasks.backup', async () => {
  const cfg = baseConfig();
  writeCfg(cfg);

  for (const bad of [1, 299, -1, 2592001, 'abc', null]) {
    const res = await sendJson('PATCH', '/api/scheduler/config', { backupIntervalSec: bad }, CURRENT_TOKEN);
    assert.equal(res.status, 400, `非法值 ${JSON.stringify(bad)} 应 400：${res.text}`);
    assert.equal(res.data.ok, false);
  }

  // 0 表示关闭自动备份
  const disabled = await sendJson('PATCH', '/api/scheduler/config', { backupIntervalSec: 0 }, CURRENT_TOKEN);
  assert.equal(disabled.status, 200, disabled.text);
  assert.equal(disabled.data.scheduler.backupIntervalSec, 0);
  assert.equal(disabled.data.state.tasks.backup.intervalSec, 0);
  assert.equal(readCfgFile().scheduler.backupIntervalSec, 0);

  // 边界值 300 与 2592000 可保存
  const min = await sendJson('PATCH', '/api/scheduler/config', { backupIntervalSec: 300 }, CURRENT_TOKEN);
  assert.equal(min.status, 200, min.text);
  assert.equal(min.data.scheduler.backupIntervalSec, 300);
  assert.equal(min.data.state.tasks.backup.intervalSec, 300);
  const max = await sendJson('PATCH', '/api/scheduler/config', { backupIntervalSec: 2592000 }, CURRENT_TOKEN);
  assert.equal(max.status, 200, max.text);
  assert.equal(max.data.scheduler.backupIntervalSec, 2592000);
  assert.equal(readCfgFile().scheduler.backupIntervalSec, 2592000);

  // 合法保存并重启调度器（默认健康/审计/证书仍可运行，测试收尾 stop）
  const custom = await sendJson('PATCH', '/api/scheduler/config', { backupIntervalSec: 5400 }, OPS_PLAIN);
  assert.equal(custom.status, 200, custom.text);
  assert.equal(custom.data.scheduler.backupIntervalSec, 5400);
  assert.equal(custom.data.state.tasks.backup.intervalSec, 5400);
  scheduler.stop();

  // EDGELINK_SCHEDULER=0 时调度器禁用，但手动执行 backup 任务仍可用
  process.env.EDGELINK_SCHEDULER = '0';
  const started = await sendJson('PATCH', '/api/scheduler/config', { backupIntervalSec: 0 }, CURRENT_TOKEN);
  assert.equal(started.status, 200, started.text);
  assert.equal(started.data.state.running, false);
  assert.equal(started.data.state.disabled, true);
  scheduler.stop();
  const manual = await scheduler.runOnce('backup');
  assert.equal(manual.status, 'ok', '环境变量禁用调度时手动执行 backup 任务仍应成功');
  const stateFile = JSON.parse(fs.readFileSync(scheduler.STATE_FILE, 'utf8'));
  assert.ok(stateFile.tasks.backup, 'scheduler-state 应包含 backup 任务状态');
});
