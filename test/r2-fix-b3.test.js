// R2 第二轮对抗审查修复（后端阶段 3）离线回归：
// CORE1-1：SMTP 私网目标校验拒绝 IPv6 zone ID（%eth0/%lo/%0，裸地址与方括号）；
// CORE1-3：非 secure SMTP 连接强制 STARTTLS，未通告 STARTTLS 时拒绝进入 AUTH LOGIN（不发明文凭据）；
// SEC-5：备份远端 WebDAV/S3 使用已校验并固定的 IP 建立连接，拒绝 3xx 重定向，显式注入 mock fetch 兼容；
// CORE1-2：backup.remote.pathPrefix 拒绝 ./.. 段（含 URL 编码与反斜杠）、控制字符，配置保存 400。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；SMTP 本地服务器使用
// 自签名测试证书（仅加入进程默认 CA，测试后恢复）；收尾关闭 server、恢复 Module._load/fetch/dns/tls、删临时目录。
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const tls = require('node:tls');
const httpMod = require('node:http');
const dns = require('node:dns');
const { EventEmitter } = require('node:events');
const Module = require('node:module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-fix-b3-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;
delete process.env.EDGELINK_TRUST_PROXY;

const X_HEADER = 'X-Panel-Token';
const CONFIG_API = '/api/config';
const PANEL_TOKEN = 'r2fixb3-panel-token-0001';
const SMTP_PASSWORD_FIELD = 'password';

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
const backupRemote = require('../lib/backup-remote');
const authMod = require('../middleware/auth');
const oplog = require('../lib/oplog');
const { getServerLogs } = require('../lib/logs');

const { CONFIG_PATH, defaultConfig, mergeConfig } = configMod;

const realFetch = global.fetch;
const origLookup = dns.lookup;
let serverOrigin = null;
let httpServer = null;
let baseUrl = '';

function writeCfg(cfg) {
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function clearTmpData() {
  for (const name of fs.readdirSync(tmpDir)) {
    try {
      fs.rmSync(path.join(tmpDir, name), { recursive: true, force: true });
    } catch {
      // 忽略清理失败
    }
  }
}

function baseConfig() {
  const cfg = defaultConfig();
  cfg.panel.token = PANEL_TOKEN;
  cfg.esa.rootDomain = 'alanmaster.top';
  cfg.notifications.enabled = false;
  cfg.notifications.channels = [];
  return cfg;
}

async function http(url, opts = {}) {
  const headers = {
    'Content-Type': 'application/json',
    [X_HEADER]: PANEL_TOKEN,
    ...(opts.headers || {}),
  };
  const res = await realFetch(`${baseUrl}${url}`, {
    ...opts,
    headers,
    body: opts.body !== undefined && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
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

function smtpChannel(overrides = {}) {
  return {
    id: 'ch-smtp',
    type: 'smtp',
    name: '测试邮件',
    host: 'smtp.example.test',
    port: 587,
    secure: false,
    user: 'alert@example.test',
    [SMTP_PASSWORD_FIELD]: 'smtp-secret-pass',
    from: 'alert@example.test',
    to: 'ops@example.test',
    events: [],
    enabled: true,
    ...overrides,
  };
}

// 生成纯 JS 自签名 EC 证书（CN=localhost，SAN 含 localhost 与 127.0.0.1），避免在测试中硬编码私钥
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
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
  return { cert, key };
}

async function startSmtpTestServer(opts = {}) {
  const captured = {
    connections: 0,
    plainCommands: [],
    tlsCommands: [],
    auth: [],
    mailFrom: [],
    rcptTo: [],
    messages: [],
  };
  const secureContext = opts.startTls
    ? tls.createSecureContext({ key: opts.key, cert: opts.cert })
    : null;
  const smtpServer = net.createServer((rawSocket) => {
    captured.connections += 1;
    let socket = rawSocket;
    let buffer = '';
    let phase = 'plain';
    let authStep = 0;
    let authUser = '';
    let inData = false;

    const write = (text) => {
      try {
        socket.write(text);
      } catch {
        // 连接已关闭忽略
      }
    };
    const onData = (chunk) => {
      buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      while (true) {
        if (inData) {
          const endIdx = buffer.indexOf('\r\n.\r\n');
          if (endIdx < 0) break;
          captured.messages.push(buffer.slice(0, endIdx));
          buffer = buffer.slice(endIdx + 5);
          inData = false;
          write('250 2.0.0 Queued\r\n');
          continue;
        }
        const idx = buffer.indexOf('\r\n');
        if (idx < 0) break;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (phase === 'plain') captured.plainCommands.push(line);
        else captured.tlsCommands.push(line);
        const upper = line.toUpperCase();
        if (phase === 'plain') {
          if (upper.startsWith('EHLO')) {
            if (opts.startTls) write('250-local.test\r\n250 STARTTLS\r\n');
            else write('250-local.test\r\n250 AUTH LOGIN\r\n');
          } else if (upper === 'STARTTLS' && opts.startTls) {
            rawSocket.pause();
            rawSocket.removeListener('data', onData);
            write('220 2.0.0 Ready to start TLS\r\n');
            phase = 'tls';
            const tlsSocket = new tls.TLSSocket(rawSocket, {
              isServer: true,
              secureContext,
            });
            tlsSocket.on('error', () => {});
            tlsSocket.on('data', onData);
            socket = tlsSocket;
          } else {
            write('500 unexpected\r\n');
          }
          continue;
        }
        if (authStep === 1) {
          authUser = Buffer.from(line, 'base64').toString('utf8');
          authStep = 2;
          write('334 UGFzc3dvcmQ6\r\n');
        } else if (authStep === 2) {
          captured.auth.push({ user: authUser, pass: Buffer.from(line, 'base64').toString('utf8') });
          authStep = 0;
          write('235 2.7.0 Authenticated\r\n');
        } else if (upper.startsWith('EHLO')) {
          write('250-local.test\r\n250 AUTH LOGIN\r\n');
        } else if (upper === 'AUTH LOGIN') {
          authStep = 1;
          write('334 VXNlcm5hbWU6\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          captured.mailFrom.push(line);
          write('250 2.1.0 OK\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          captured.rcptTo.push(line);
          write('250 2.1.5 OK\r\n');
        } else if (upper === 'DATA') {
          write('354 End data with <CR><LF>.<CR><LF>\r\n');
          inData = true;
        } else if (upper === 'QUIT') {
          write('221 2.0.0 Bye\r\n');
          try {
            socket.end();
          } catch {
            // ignore
          }
        } else {
          write('250 OK\r\n');
        }
      }
    };
    rawSocket.on('data', onData);
    rawSocket.on('error', () => {});
    write('220 local.test ESMTP\r\n');
  });
  await new Promise((resolve) => smtpServer.listen(0, '127.0.0.1', resolve));
  return {
    port: smtpServer.address().port,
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
  await new Promise((resolve) => {
    httpServer = server.app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
      serverOrigin = baseUrl;
      resolve();
    });
  });
});

after(async () => {
  global.fetch = realFetch;
  dns.lookup = origLookup;
  Module._load = origLoad;
  authMod._resetAuthRateLimit();
  if (typeof authMod._resetTokenRateLimitsForTests === 'function') authMod._resetTokenRateLimitsForTests();
  oplog.clearOperations();
  getServerLogs().length = 0;
  if (httpServer) {
    await new Promise((resolve) => {
      httpServer.close(resolve);
      if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections();
    });
  }
  try {
    delete require.cache[require.resolve('../server.js')];
  } catch {
    // ignore
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 忽略清理失败
  }
});

beforeEach(() => {
  global.fetch = realFetch;
  dns.lookup = origLookup;
  authMod._resetAuthRateLimit();
  if (typeof authMod._resetTokenRateLimitsForTests === 'function') authMod._resetTokenRateLimitsForTests();
  oplog.clearOperations();
  getServerLogs().length = 0;
  clearTmpData();
  assert.equal(CONFIG_PATH, path.resolve(CFG), '配置路径必须位于临时目录');
  writeCfg(baseConfig());
});

afterEach(() => {
  global.fetch = realFetch;
  dns.lookup = origLookup;
});

// ============================================================
// CORE1-1：SMTP 私网目标校验拒绝 IPv6 zone ID
// ============================================================

test('CORE1-1：validateChannel / resolveSmtpHost / sendToChannel 拒绝含 % 的 IPv6 zone ID（裸地址与方括号）', async () => {
  const cfgOff = { notifications: { enabled: true, allowPrivateTargets: false } };
  const zoneHosts = [
    '::ffff:127.0.0.1%eth0',
    '[::ffff:127.0.0.1%eth0]',
    '::1%lo',
    '[::1%lo]',
    '::ffff:127.0.0.1%0',
    '[::ffff:127.0.0.1%0]',
    'fe80::1%eth0',
    '::%0',
  ];

  for (const host of zoneHosts) {
    const ch = smtpChannel({ host });
    const validated = notifyLib.validateChannel(ch, cfgOff);
    assert.equal(validated.ok, false, `validateChannel 应拒绝 ${host}`);
    assert.match(String(validated.error), /主机|区域|无效|不允许/, `应返回中文错误：${host}`);
    const resolved = await notifyLib.resolveSmtpHost(host, false);
    assert.equal(resolved.ok, false, `resolveSmtpHost 应拒绝 ${host}`);
    assert.equal(resolved.pinned, undefined, `不得返回固定地址：${host}`);
  }

  // 即使 allowPrivate=true 也拒绝 zone ID（不静默剥离后连接）
  const allowedCfg = { notifications: { enabled: true, allowPrivateTargets: true } };
  assert.equal(
    notifyLib.validateChannel(smtpChannel({ host: '::ffff:127.0.0.1%eth0' }), allowedCfg).ok,
    false,
  );

  // isPrivateIPv6 / isSafeTarget 对含 % 的地址按不可信处理
  assert.equal(notifyLib.isPrivateIPv6('::ffff:127.0.0.1%eth0'), true);
  assert.equal(notifyLib.isPrivateIPv6('::1%lo'), true);
  assert.equal(notifyLib.isPrivateIPv6('::1%0'), true);
  for (const url of [
    'http://[::1%25lo]/hook',
    'http://[::ffff:127.0.0.1%25eth0]/hook',
    'http://[::ffff:127.0.0.1%25eth0]/hook',
  ]) {
    assert.equal(notifyLib.isSafeTarget(url, false).ok, false, `isSafeTarget 应拒绝 ${url}`);
    assert.equal(notifyLib.isSafeTarget(url, true).ok, false, `allowPrivate 也拒绝 zone URL ${url}`);
  }

  // sendToChannel：本地回环 SMTP 监听，zone 主机必须在建立连接前被拒绝
  let connections = 0;
  const listener = net.createServer((socket) => {
    connections += 1;
    socket.write('220 local.test ESMTP\r\n');
    socket.on('data', () => {});
    socket.on('error', () => {});
  });
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  try {
    for (const host of ['::ffff:127.0.0.1%0', '[::ffff:127.0.0.1%0]', '::1%0']) {
      const result = await notifyLib.sendToChannel(
        smtpChannel({ host, port }),
        { event: 'test', title: 't', message: 'm' },
        cfgOff,
      );
      assert.equal(result.ok, false, `sendToChannel 应拒绝 ${host}`);
    }
    assert.equal(connections, 0, 'zone ID 主机不得建立任何连接');
  } finally {
    await new Promise((resolve) => {
      listener.close(resolve);
      if (typeof listener.closeAllConnections === 'function') listener.closeAllConnections();
    });
  }
});

// ============================================================
// CORE1-3：非 secure 连接强制 STARTTLS
// ============================================================

class FakeSmtpSocket extends EventEmitter {
  constructor(handler) {
    super();
    this.handler = handler;
    this.writes = [];
    this.destroyed = false;
  }
  setTimeout() {}
  write(chunk) {
    const text = String(chunk);
    this.writes.push(text);
    this.handler(this, text);
    return true;
  }
  end() {}
  destroy() {
    this.destroyed = true;
  }
}

test('CORE1-3：runSmtpSession 在未通告 STARTTLS 时拒绝进入 AUTH LOGIN，不发送 base64 凭据', async () => {
  for (const sessionOptions of [
    { port: 587, secure: false },
    { port: 587, secure: false, requireStartTls: true },
    { port: 25, secure: false },
  ]) {
    const writes = [];
    const handler = {
      onWrite(sock, text) {
        const line = text.replace(/\r\n$/, '');
        writes.push(line);
        if (line.startsWith('EHLO')) {
          sock.emit('data', Buffer.from('250-mock.local\r\n250 AUTH LOGIN\r\n', 'utf8'));
        } else if (line === 'AUTH LOGIN') {
          sock.emit('data', Buffer.from('334 VXNlcm5hbWU6\r\n', 'utf8'));
        } else {
          sock.emit('data', Buffer.from('235 2.7.0 Authenticated\r\n', 'utf8'));
        }
      },
    };
    const socket = new FakeSmtpSocket((sock, text) => handler.onWrite(sock, text));
    const promise = notifyLib.runSmtpSession({
      socket,
      host: 'smtp.example.test',
      user: 'alert@example.test',
      [SMTP_PASSWORD_FIELD]: 'smtp-secret-pass',
      from: 'alert@example.test',
      to: 'ops@example.test',
      subject: '测试',
      text: '正文',
      ...sessionOptions,
    });
    setImmediate(() => {
      socket.emit('data', Buffer.from('220 mock.local ESMTP\r\n', 'utf8'));
    });
    const result = await promise;
    assert.equal(result.ok, false, `未通告 STARTTLS 必须失败：${JSON.stringify(result)}`);
    assert.equal(result.retryable, false, 'STARTTLS 不可用应为非可重试错误');
    assert.match(String(result.error), /STARTTLS/i);
    assert.ok(writes.some((line) => line.startsWith('EHLO')), '应发送 EHLO');
    assert.equal(writes.some((line) => /^AUTH LOGIN/i.test(line)), false, '不得发送 AUTH LOGIN');
    const forbidden = [
      Buffer.from('alert@example.test', 'utf8').toString('base64'),
      Buffer.from('smtp-secret-pass', 'utf8').toString('base64'),
    ];
    for (const b64 of forbidden) {
      assert.equal(writes.includes(b64), false, '不得在明文连接发送 base64 凭据');
    }
  }
});

test('CORE1-3：sendToChannel 对无 STARTTLS 的明文 SMTP 服务器拒绝发送且不发送凭据', async () => {
  const smtpServer = await startSmtpTestServer({ startTls: false });
  try {
    const result = await notifyLib.sendToChannel(
      smtpChannel({ host: '127.0.0.1', port: smtpServer.port, secure: false }),
      { event: 'test', title: '标题', message: '正文' },
      { notifications: { enabled: true, allowPrivateTargets: true } },
    );
    assert.equal(result.ok, false, `无 STARTTLS 服务器应拒绝发送：${JSON.stringify(result)}`);
    assert.match(String(result.error), /STARTTLS/i);
    assert.ok(smtpServer.captured.plainCommands.some((line) => line.startsWith('EHLO')));
    assert.equal(
      smtpServer.captured.plainCommands.some((line) => /^AUTH LOGIN/i.test(line)),
      false,
      '不得在明文连接发送 AUTH LOGIN',
    );
    assert.equal(smtpServer.captured.tlsCommands.length, 0);
    assert.equal(smtpServer.captured.messages.length, 0);
  } finally {
    await smtpServer.close();
  }
});

test('CORE1-3：真实本地服务器通告 STARTTLS 时完成 TLS 升级后再 AUTH LOGIN 并投递', async () => {
  const { cert, key } = makeSelfSignedCert('localhost', [127, 0, 0, 1]);
  const originalCAs = tls.getCACertificates('default');
  tls.setDefaultCACertificates([...originalCAs, cert]);
  const smtpServer = await startSmtpTestServer({ startTls: true, cert, key });
  try {
    const result = await notifyLib.sendToChannel(
      smtpChannel({ host: '127.0.0.1', port: smtpServer.port, secure: false }),
      { event: 'test', title: 'TLS 标题', message: 'TLS 正文' },
      { notifications: { enabled: true, allowPrivateTargets: true } },
    );
    assert.equal(result.ok, true, `STARTTLS 投递应成功：${JSON.stringify(result)}`);
    assert.ok(smtpServer.captured.plainCommands.includes('STARTTLS'), '明文阶段应发送 STARTTLS');
    assert.equal(
      smtpServer.captured.plainCommands.some((line) => /^AUTH LOGIN/i.test(line)),
      false,
      'AUTH LOGIN 不得在明文阶段发送',
    );
    assert.ok(
      smtpServer.captured.tlsCommands.some((line) => /^AUTH LOGIN/i.test(line)),
      'TLS 升级后应发送 AUTH LOGIN',
    );
    assert.deepEqual(smtpServer.captured.auth, [
      { user: 'alert@example.test', pass: 'smtp-secret-pass' },
    ]);
    assert.equal(smtpServer.captured.mailFrom[0], 'MAIL FROM:<alert@example.test>');
    assert.deepEqual(smtpServer.captured.rcptTo, ['RCPT TO:<ops@example.test>']);
    assert.equal(smtpServer.captured.messages.length, 1);
  } finally {
    await smtpServer.close();
    tls.setDefaultCACertificates(originalCAs);
  }
});

// ============================================================
// SEC-5：备份远端固定连接、拒绝重定向、mock fetch 兼容
// ============================================================

function remoteWebdav(url, overrides = {}) {
  return {
    enabled: true,
    type: 'webdav',
    url,
    username: 'dav-user',
    [SMTP_PASSWORD_FIELD]: 'dav-secret-pass',
    bucket: '',
    region: '',
    endpoint: '',
    accessKeyId: '',
    accessKeySecret: '',
    pathPrefix: 'edge',
    allowPrivateTargets: false,
    ...overrides,
  };
}

async function startLocalHttpServer(handler) {
  const hits = [];
  const local = httpMod.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      hits.push({ url: req.url, method: req.method, headers: req.headers, body });
      handler(req, res, hits);
    });
  });
  await new Promise((resolve) => local.listen(0, '127.0.0.1', resolve));
  return {
    port: local.address().port,
    hits,
    async close() {
      await new Promise((resolve) => {
        local.close(resolve);
        if (typeof local.closeAllConnections === 'function') local.closeAllConnections();
      });
    },
  };
}

test('SEC-5：DNS 重绑定场景只解析一次并使用校验后的固定 IP，不连接重解析后的回环地址', async () => {
  const local = await startLocalHttpServer((req, res) => {
    res.statusCode = 201;
    res.end('ok');
  });
  try {
    let lookups = 0;
    dns.lookup = (host, options, callback) => {
      let opts = options;
      let cb = callback;
      if (typeof opts === 'function') {
        cb = opts;
        opts = {};
      }
      if (String(host) !== 'rebind.example.test') {
        const err = new Error('ENOTFOUND');
        err.code = 'ENOTFOUND';
        process.nextTick(() => cb(err));
        return;
      }
      lookups += 1;
      // 第一次解析返回公网地址（通过校验），后续解析返回本机回环（重绑定攻击目标）
      const address = lookups === 1 ? '93.184.216.34' : '127.0.0.1';
      process.nextTick(() => {
        if (opts && opts.all) cb(null, [{ address, family: 4 }]);
        else cb(null, address, 4);
      });
    };

    // 直接观察连接层拿到的 pinned 地址，避免依赖外网连通性
    const captured = [];
    const origPinned = notifyLib._requestPinned;
    notifyLib._requestPinned = async (url, options) => {
      captured.push({ url, options });
      return { ok: true, status: 201 };
    };
    try {
      const result = await backupRemote.uploadBackup(
        remoteWebdav(`http://rebind.example.test:${local.port}/dav`),
        '{"backup":true}',
        'auto-20260101-000000.json',
        { timeoutMs: 1000, maxAttempts: 1 },
      );
      assert.equal(result.ok, true);
      assert.equal(result.status, 201);
    } finally {
      notifyLib._requestPinned = origPinned;
    }
    assert.equal(lookups, 1, '目标校验只应解析一次 DNS');
    assert.equal(captured.length, 1);
    assert.equal(captured[0].options.pinned.address, '93.184.216.34', '连接层必须使用校验过的固定 IP');
    assert.equal(captured[0].options.pinned.family, 4);
    assert.equal(captured[0].options.allowPrivate, false);
    assert.equal(local.hits.length, 0, '不得连接重解析后的本机地址');
  } finally {
    await local.close();
  }
});

test('SEC-5：生产固定连接路径成功上传（allowPrivate 显式允许本机）、拒绝私网字面量与 3xx 重定向', async () => {
  // 原生 fetch 未 mock：走 node:http + pinned lookup 生产路径
  assert.equal(notifyLib.isMockFetchActive(), false, '本测试应处于原生 fetch 环境');
  const local = await startLocalHttpServer((req, res) => {
    if (req.url === '/redirect') {
      res.statusCode = 302;
      res.setHeader('Location', `http://127.0.0.1:${local.port}/secret`);
      res.end();
      return;
    }
    res.statusCode = req.method === 'OPTIONS' ? 200 : 201;
    res.end('ok');
  });
  try {
    // allowPrivate=true：本机 WebDAV PUT 成功，路径前缀与 Basic Auth 正确
    const uploaded = await backupRemote.uploadBackup(
      remoteWebdav(`http://127.0.0.1:${local.port}/dav`, { allowPrivateTargets: true }),
      '{"backup":true}',
      'auto-20260101-000001.json',
      { timeoutMs: 2000, maxAttempts: 1 },
    );
    assert.equal(uploaded.ok, true);
    assert.equal(uploaded.status, 201);
    assert.equal(local.hits.length, 1);
    assert.equal(local.hits[0].method, 'PUT');
    assert.equal(local.hits[0].url, '/dav/edge/auto-20260101-000001.json');
    assert.equal(local.hits[0].body, '{"backup":true}');
    assert.equal(
      local.hits[0].headers.authorization,
      `Basic ${Buffer.from('dav-user:dav-secret-pass', 'utf8').toString('base64')}`,
    );

    // testRemote WebDAV OPTIONS 走固定连接路径
    const probed = await backupRemote.testRemote(
      remoteWebdav(`http://127.0.0.1:${local.port}/dav`, { allowPrivateTargets: true }),
      { timeoutMs: 2000, maxAttempts: 1 },
    );
    assert.equal(probed.ok, true);
    assert.equal(probed.type, 'webdav');
    assert.equal(local.hits[1].method, 'OPTIONS');

    // allowPrivate=false：本机字面量拒绝，不发起请求
    const beforeHits = local.hits.length;
    await assert.rejects(
      () =>
        backupRemote.uploadBackup(
          remoteWebdav(`http://127.0.0.1:${local.port}/dav`, { allowPrivateTargets: false }),
          '{"backup":true}',
          'auto-20260101-000002.json',
          { timeoutMs: 2000, maxAttempts: 1 },
        ),
      (error) => error && error.status === 400 && /本机|内网|私网/.test(error.message),
    );
    assert.equal(local.hits.length, beforeHits, '私网目标拒绝不得发起请求');

    // 3xx 重定向：拒绝且不跟随到 /secret
    await assert.rejects(
      () =>
        backupRemote.testRemote(
          remoteWebdav(`http://127.0.0.1:${local.port}/redirect`, { allowPrivateTargets: true }),
          { timeoutMs: 2000, maxAttempts: 1 },
        ),
      (error) => error && /302|重定向/.test(error.message),
    );
    assert.equal(local.hits.some((hit) => hit.url === '/secret'), false, '不得跟随重定向');
  } finally {
    await local.close();
  }
});

test('SEC-5：显式注入测试 fetch 路径保持兼容，仍强制 redirect=manual', async () => {
  const calls = [];
  const injectedFetch = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method, redirect: options.redirect, headers: options.headers });
    return {
      status: 200,
      ok: true,
      text: async () => '',
      json: async () => ({}),
    };
  };
  dns.lookup = (host, options, callback) => {
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    const address = String(host) === 's3.example.test' ? '203.0.113.20' : '203.0.113.10';
    process.nextTick(() => {
      if (opts && opts.all) cb(null, [{ address, family: 4 }]);
      else cb(null, address, 4);
    });
  };
  backupRemote._setFetchImplForTests(injectedFetch);
  try {
    const result = await backupRemote.testRemote(
      remoteWebdav('https://dav.example.test/dav'),
      { timeoutMs: 1000, maxAttempts: 1 },
    );
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'OPTIONS');
    assert.equal(calls[0].redirect, 'manual');
  } finally {
    backupRemote._setFetchImplForTests(null);
    global.fetch = realFetch;
    dns.lookup = origLookup;
  }
});

// ============================================================
// CORE1-2：backup.remote.pathPrefix 路径穿越校验
// ============================================================

test('CORE1-2：normalizePathPrefix / validateRemoteConfig / URL 构建拒绝 . 与 .. 段及控制字符，合法前缀正常', () => {
  const badPrefixes = [
    '../other',
    'a/../../..',
    '..',
    '.',
    'a/./b',
    '%2e%2e',
    '%2E%2E',
    '%2e',
    '%2e%2e/other',
    '.%2e',
    '%2e.',
    'a\\..\\b',
    '..\\other',
    'a/%2e%2e/b',
    'a/%2f/b',
    'a\u0000b',
    'a\u001fb',
    'a\nb',
  ];
  for (const prefix of badPrefixes) {
    assert.throws(
      () => backupRemote.normalizePathPrefix(prefix),
      (error) => error && error.status === 400 && /路径前缀|pathPrefix|无效/.test(error.message),
      `非法 pathPrefix 应拒绝：${JSON.stringify(prefix)}`,
    );
    assert.throws(
      () => backupRemote.buildWebdavUrl('https://dav.example.com/dav/edgelink', prefix, 'auto.json'),
      (error) => error && error.status === 400,
      `WebDAV 构建应拒绝：${JSON.stringify(prefix)}`,
    );
    assert.throws(
      () =>
        backupRemote.buildS3ObjectUrl({
          endpoint: 'https://s3.example.com',
          bucket: 'prod-backups',
          pathPrefix: prefix,
          fileName: 'auto.json',
        }),
      (error) => error && error.status === 400,
      `S3 构建应拒绝：${JSON.stringify(prefix)}`,
    );
    assert.throws(
      () =>
        backupRemote.validateRemoteConfig(
          remoteWebdav('https://dav.example.com/dav', { pathPrefix: prefix }),
        ),
      (error) => error && error.status === 400,
      `validateRemoteConfig 应拒绝：${JSON.stringify(prefix)}`,
    );
  }

  // 合法前缀正常规范化与构建
  assert.equal(backupRemote.normalizePathPrefix('a/b'), 'a/b');
  assert.equal(backupRemote.normalizePathPrefix('/a//b/'), 'a/b');
  assert.equal(backupRemote.normalizePathPrefix('a/b\\c'), 'a/b/c');
  assert.equal(
    backupRemote.buildWebdavUrl('https://dav.example.com/dav/edgelink', 'a/b', 'auto.json'),
    'https://dav.example.com/dav/edgelink/a/b/auto.json',
  );
  assert.equal(
    backupRemote.buildS3ObjectUrl({
      endpoint: 'https://s3.example.com',
      bucket: 'prod-backups',
      pathPrefix: 'a/b',
      fileName: 'auto.json',
    }),
    'https://s3.example.com/prod-backups/a/b/auto.json',
  );

  // 构建后 pathname 越界（文件名或 bucket 带 ..）必须拒绝
  assert.throws(
    () => backupRemote.buildWebdavUrl('https://dav.example.com/dav/edgelink', 'a/b', '../escape.json'),
    (error) => error && error.status === 400,
  );
  assert.throws(
    () =>
      backupRemote.buildS3ObjectUrl({
        endpoint: 'https://s3.example.com',
        bucket: '../other-bucket',
        pathPrefix: '',
        fileName: 'auto.json',
      }),
    (error) => error && error.status === 400,
  );
  assert.throws(
    () =>
      backupRemote.buildS3ObjectUrl({
        endpoint: 'https://s3.example.com',
        bucket: 'prod-backups',
        pathPrefix: 'a/b',
        fileName: '../escape.json',
      }),
    (error) => error && error.status === 400,
  );
});

test('CORE1-2：mergeConfig 与 POST /api/config 保存非法 pathPrefix 返回 400 中文错误且不落盘，合法前缀可保存', async () => {
  const def = defaultConfig();
  for (const prefix of ['../other', 'a/../../..', '%2e%2e', 'a\\..\\b', 'a\u0000b']) {
    assert.throws(
      () =>
        mergeConfig(def, {
          backup: { remote: { enabled: true, type: 'webdav', pathPrefix: prefix } },
        }),
      (error) => error && error.status === 400 && /pathPrefix|路径前缀|无效/.test(error.message),
      `mergeConfig 应拒绝 ${JSON.stringify(prefix)}`,
    );
  }
  const mergedValid = mergeConfig(def, {
    backup: { remote: { enabled: true, type: 'webdav', pathPrefix: 'a/b' } },
  });
  assert.equal(mergedValid.backup.remote.pathPrefix, 'a/b');

  const beforeText = fs.readFileSync(CFG, 'utf8');
  const denied = await http(CONFIG_API, {
    method: 'POST',
    body: {
      config: {
        backup: {
          remote: {
            enabled: true,
            type: 'webdav',
            url: 'https://dav.example.test/dav',
            username: 'dav-user',
            [SMTP_PASSWORD_FIELD]: 'dav-secret-pass',
            pathPrefix: '../other',
          },
        },
      },
    },
  });
  assert.equal(denied.status, 400, denied.text);
  assert.equal(denied.data.ok, false);
  assert.match(String(denied.data.error), /pathPrefix|路径前缀|无效/);
  assert.equal(fs.readFileSync(CFG, 'utf8'), beforeText, '非法 pathPrefix 不得落盘');

  const saved = await http(CONFIG_API, {
    method: 'POST',
    body: {
      config: {
        backup: {
          remote: {
            enabled: true,
            type: 'webdav',
            url: 'https://dav.example.test/dav',
            username: 'dav-user',
            [SMTP_PASSWORD_FIELD]: 'dav-secret-pass',
            pathPrefix: 'a/b',
          },
        },
      },
    },
  });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.data.ok, true);
  assert.equal(readCfgFile().backup.remote.pathPrefix, 'a/b');
});
