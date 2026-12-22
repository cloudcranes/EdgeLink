// R2 第二轮复核（后端阶段 3）离线回归：VB-1、VB-2（SEC-5 修复的回归）
// VB-1：_requestPinned 按 options.body 字节数补 Content-Length（不覆盖已有大小写形式），
//       WebDAV / S3 uploadBackup 经 pinned 路径向严格要求 Content-Length 的服务端上传成功；
// VB-2：globalThis.fetch 被包装/替换后 backup-remote 仍走 _requestPinned 固定连接，
//       仅在显式测试注入（_setFetchImplForTests / options.fetchImpl）时才使用 mock 分支。
// 离线：LUCKY_ESA_CONFIG_PATH 指向系统临时目录；本地 http 服务器模拟远端；不写仓库 data/；
// 收尾关闭 server、恢复 globalThis.fetch / dns.lookup / notify._requestPinned / 注入、删临时目录。
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const dns = require('node:dns');
const net = require('node:net');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-fix-x3-'));
const CONFIG_PATH = path.join(tmpDir, 'config.json');
const origConfigPathEnv = process.env.LUCKY_ESA_CONFIG_PATH;
process.env.LUCKY_ESA_CONFIG_PATH = CONFIG_PATH;

const notify = require('../lib/notify');
const backupRemote = require('../lib/backup-remote');

const PASSWORD_FIELD = 'password';
const realFetch = globalThis.fetch;
const origLookup = dns.lookup;
const origRequestPinned = notify._requestPinned;

const AWS_EXAMPLE_ACCESS_KEY = 'AKIAIOSFODNN7EXAMPLE';
const AWS_EXAMPLE_SECRET_KEY = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const AWS_EXAMPLE_SIGNATURE = 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41';

function resetTestInjection() {
  if (typeof backupRemote._setFetchImplForTests === 'function') {
    backupRemote._setFetchImplForTests(null);
  }
}

async function startLocalServer(handler) {
  const hits = [];
  const local = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      const rawHeaders = Array.isArray(req.rawHeaders) ? req.rawHeaders : [];
      const headerNames = [];
      for (let i = 0; i < rawHeaders.length; i += 2) {
        headerNames.push(String(rawHeaders[i]).toLowerCase());
      }
      const hit = {
        url: req.url,
        method: req.method,
        headers: req.headers,
        rawHeaders,
        headerNames,
        body: rawBody.toString('utf8'),
        bodyBytes: rawBody.length,
        remoteAddress: req.socket.remoteAddress || '',
      };
      hits.push(hit);
      handler(req, res, hit);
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

function webdavLocal(port, overrides = {}) {
  return {
    enabled: true,
    type: 'webdav',
    url: `http://127.0.0.1:${port}/dav`,
    username: 'dav-user',
    [PASSWORD_FIELD]: 'dav-secret-pass',
    bucket: '',
    region: '',
    endpoint: '',
    accessKeyId: '',
    accessKeySecret: '',
    pathPrefix: 'edge',
    allowPrivateTargets: true,
    ...overrides,
  };
}

function s3Local(port, overrides = {}) {
  return {
    enabled: true,
    type: 's3',
    url: '',
    username: '',
    [PASSWORD_FIELD]: '',
    bucket: 'edge-bucket',
    region: 'us-east-1',
    endpoint: `http://127.0.0.1:${port}`,
    accessKeyId: 'AKID-R2X3',
    accessKeySecret: 'r2x3-secret-key',
    pathPrefix: 'edge',
    allowPrivateTargets: true,
    ...overrides,
  };
}

function webdavDomain(overrides = {}) {
  return {
    enabled: true,
    type: 'webdav',
    url: 'https://dav.example.test/dav',
    username: 'dav-user',
    [PASSWORD_FIELD]: 'dav-secret-pass',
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

function mockDns(address = '203.0.113.10') {
  dns.lookup = (host, options, callback) => {
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    let resolved = address;
    if (String(host) === 'localhost') resolved = '127.0.0.1';
    else if (net.isIP(String(host))) resolved = String(host);
    process.nextTick(() => {
      if (opts && opts.all) cb(null, [{ address: resolved, family: 4 }]);
      else cb(null, resolved, 4);
    });
  };
}

before(() => {
  fs.writeFileSync(CONFIG_PATH, '{}', 'utf8');
});

after(() => {
  resetTestInjection();
  globalThis.fetch = realFetch;
  dns.lookup = origLookup;
  notify._requestPinned = origRequestPinned;
  if (origConfigPathEnv === undefined) delete process.env.LUCKY_ESA_CONFIG_PATH;
  else process.env.LUCKY_ESA_CONFIG_PATH = origConfigPathEnv;
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 清理临时目录失败忽略
  }
});

afterEach(() => {
  resetTestInjection();
  globalThis.fetch = realFetch;
  dns.lookup = origLookup;
  notify._requestPinned = origRequestPinned;
});

// ============================================================
// VB-1：_requestPinned 补齐 Content-Length
// ============================================================

test('VB-1：_requestPinned 为携带 body 的请求补齐 Content-Length，UTF-8 按字节数且不重复已有小写 content-length', async () => {
  const local = await startLocalServer((req, res) => {
    res.statusCode = 201;
    res.end('ok');
  });
  try {
    const text = '{"name":"备份内容"}';
    const textBytes = Buffer.byteLength(text, 'utf8');
    assert.ok(textBytes > text.length, '测试文本应包含多字节字符');

    const first = await notify._requestPinned(`http://127.0.0.1:${local.port}/put`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: text,
      allowPrivate: true,
      timeoutMs: 2000,
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.status, 201);
    const hit1 = local.hits[0];
    assert.equal(hit1.headers['content-length'], String(textBytes), 'string body 应按 UTF-8 字节数补 Content-Length');
    assert.equal(hit1.headers['transfer-encoding'], undefined, '补齐 Content-Length 后不得退化为 chunked');
    assert.equal(hit1.headerNames.filter((name) => name === 'content-length').length, 1);
    assert.equal(hit1.bodyBytes, textBytes);

    // 已有小写 content-length：不得重复添加
    const second = await notify._requestPinned(`http://127.0.0.1:${local.port}/put-lower`, {
      method: 'PUT',
      headers: { 'content-type': 'text/plain', 'content-length': '5' },
      body: 'hello',
      allowPrivate: true,
      timeoutMs: 2000,
    });
    assert.equal(second.ok, true, JSON.stringify(second));
    const hit2 = local.hits[1];
    assert.equal(hit2.headers['content-length'], '5');
    assert.equal(hit2.headers['transfer-encoding'], undefined);
    assert.equal(
      hit2.headerNames.filter((name) => name === 'content-length').length,
      1,
      '已有小写 content-length 时不得重复添加',
    );

    // Buffer / TypedArray 按 byteLength 补齐
    const buf = Buffer.from([1, 2, 3, 4, 5]);
    const third = await notify._requestPinned(`http://127.0.0.1:${local.port}/put-buffer`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: buf,
      allowPrivate: true,
      timeoutMs: 2000,
    });
    assert.equal(third.ok, true, JSON.stringify(third));
    assert.equal(local.hits[2].headers['content-length'], '5');
    assert.equal(local.hits[2].headers['transfer-encoding'], undefined);

    const bytes = new Uint8Array([9, 8, 7]);
    const fourth = await notify._requestPinned(`http://127.0.0.1:${local.port}/put-typed`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: bytes,
      allowPrivate: true,
      timeoutMs: 2000,
    });
    assert.equal(fourth.ok, true, JSON.stringify(fourth));
    assert.equal(local.hits[3].headers['content-length'], '3');
    assert.equal(local.hits[3].headers['transfer-encoding'], undefined);
  } finally {
    await local.close();
  }
});

test('VB-1：WebDAV 与 S3 uploadBackup 经 pinned 路径发送正确 Content-Length 并上传成功（缺头服务端返回 411）', async () => {
  const local = await startLocalServer((req, res) => {
    if (req.headers['content-length'] === undefined) {
      res.statusCode = 411;
      res.end('length required');
      return;
    }
    if (req.headers['transfer-encoding'] !== undefined) {
      res.statusCode = 400;
      res.end('chunked not allowed');
      return;
    }
    res.statusCode = 201;
    res.end('ok');
  });
  const content = `{"version":1,"note":"备份内容","padding":"${'x'.repeat(64)}"}`;
  const expectedLength = String(Buffer.byteLength(content, 'utf8'));
  try {
    // WebDAV PUT：缺少 Content-Length 的服务器会 411
    const webdav = await backupRemote.uploadBackup(
      webdavLocal(local.port),
      content,
      'auto-20261221-010101.json',
      { timeoutMs: 2000, maxAttempts: 1 },
    );
    assert.equal(webdav.ok, true, JSON.stringify(webdav));
    assert.equal(webdav.status, 201);
    assert.equal(webdav.type, 'webdav');
    const hit1 = local.hits[0];
    assert.equal(hit1.method, 'PUT');
    assert.equal(hit1.headers['content-length'], expectedLength);
    assert.equal(hit1.headers['transfer-encoding'], undefined);
    assert.equal(hit1.body, content);
    assert.equal(hit1.headerNames.filter((name) => name === 'content-length').length, 1);
    assert.equal(
      hit1.headers.authorization,
      `Basic ${Buffer.from('dav-user:dav-secret-pass', 'utf8').toString('base64')}`,
    );

    // S3 PUT：SigV4 签名后由传输层补 Content-Length，上传成功且未破坏签名
    const s3 = await backupRemote.uploadBackup(
      s3Local(local.port),
      content,
      'auto-20261221-010102.json',
      { timeoutMs: 2000, maxAttempts: 1 },
    );
    assert.equal(s3.ok, true, JSON.stringify(s3));
    assert.equal(s3.status, 201);
    assert.equal(s3.type, 's3');
    const hit2 = local.hits[1];
    assert.equal(hit2.method, 'PUT');
    assert.equal(hit2.headers['content-length'], expectedLength);
    assert.equal(hit2.headers['transfer-encoding'], undefined);
    assert.equal(hit2.body, content);
    const expectedHash = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
    assert.equal(hit2.headers['x-amz-content-sha256'], expectedHash);
    assert.match(String(hit2.headers.authorization), /^AWS4-HMAC-SHA256 /);
    const signedHeadersMatch = String(hit2.headers.authorization).match(/SignedHeaders=([^,]+)/);
    assert.ok(signedHeadersMatch, 'S3 Authorization 应包含 SignedHeaders');
    assert.equal(
      signedHeadersMatch[1].split(';').includes('content-length'),
      false,
      '传输层补的 Content-Length 不应改变已签名头列表',
    );
  } finally {
    await local.close();
  }
});

test('VB-1：S3 SigV4 固定向量签名保持不变', () => {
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
  assert.equal(signed.signature, AWS_EXAMPLE_SIGNATURE);
  assert.equal(
    signed.headers.Authorization,
    `AWS4-HMAC-SHA256 Credential=${AWS_EXAMPLE_ACCESS_KEY}/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=${AWS_EXAMPLE_SIGNATURE}`,
  );
});

// ============================================================
// VB-2：移除 isMockFetchActive 自动分流，仅显式注入才使用 mock
// ============================================================

test('VB-2：globalThis.fetch 被包装后 uploadBackup 仍走 pinned 连接，不降级为普通 fetch', async () => {
  const local = await startLocalServer((req, res) => {
    res.statusCode = 201;
    res.end('ok');
  });
  const nativeFetch = globalThis.fetch;
  let wrappedCalls = 0;
  globalThis.fetch = (input, init) => {
    wrappedCalls += 1;
    return nativeFetch(input, init);
  };
  let pinnedCalls = 0;
  const pinnedSeen = [];
  notify._requestPinned = async (url, options) => {
    pinnedCalls += 1;
    pinnedSeen.push({ url, options });
    return origRequestPinned(url, options);
  };
  try {
    const content = '{"wrapped":true}';
    const webdav = await backupRemote.uploadBackup(
      webdavLocal(local.port),
      content,
      'auto-wrap-1.json',
      { timeoutMs: 2000, maxAttempts: 1 },
    );
    assert.equal(webdav.ok, true, JSON.stringify(webdav));
    const s3 = await backupRemote.uploadBackup(
      s3Local(local.port),
      content,
      'auto-wrap-2.json',
      { timeoutMs: 2000, maxAttempts: 1 },
    );
    assert.equal(s3.ok, true, JSON.stringify(s3));
    assert.equal(wrappedCalls, 0, '包装后的 globalThis.fetch 不得被 backup-remote 调用');
    assert.equal(pinnedCalls, 2, 'WebDAV 与 S3 上传都必须经 _requestPinned 固定连接');
    assert.equal(pinnedSeen[0].options.pinned.address, '127.0.0.1');
    assert.equal(pinnedSeen[1].options.pinned.address, '127.0.0.1');
    assert.equal(local.hits.length, 2, '本地服务器应收到两次直连 PUT');
    for (const hit of local.hits) {
      assert.equal(hit.headers['content-length'], String(Buffer.byteLength(content, 'utf8')));
      assert.equal(hit.remoteAddress, '127.0.0.1');
    }
  } finally {
    globalThis.fetch = nativeFetch;
    notify._requestPinned = origRequestPinned;
    await local.close();
  }
});

test('VB-2：无显式注入时 mock globalThis.fetch 不再影响 backup-remote（仍走 pinned）', async () => {
  const local = await startLocalServer((req, res) => {
    res.statusCode = 200;
    res.end('ok');
  });
  const nativeFetch = globalThis.fetch;
  let mockCalls = 0;
  globalThis.fetch = async () => {
    mockCalls += 1;
    return { status: 200, ok: true, text: async () => '' };
  };
  let pinnedCalls = 0;
  notify._requestPinned = async (url, options) => {
    pinnedCalls += 1;
    return origRequestPinned(url, options);
  };
  try {
    const uploaded = await backupRemote.uploadBackup(
      webdavLocal(local.port),
      '{"noinject":true}',
      'auto-noinject.json',
      { timeoutMs: 2000, maxAttempts: 1 },
    );
    assert.equal(uploaded.ok, true, JSON.stringify(uploaded));
    assert.equal(uploaded.status, 200);
    assert.equal(mockCalls, 0, '未显式注入时不得调用 mock fetch');
    assert.equal(pinnedCalls, 1, 'uploadBackup 必须走 _requestPinned');
    assert.equal(local.hits.length, 1);
    assert.equal(local.hits[0].method, 'PUT');

    const probed = await backupRemote.testRemote(webdavLocal(local.port), {
      timeoutMs: 2000,
      maxAttempts: 1,
    });
    assert.equal(probed.ok, true, JSON.stringify(probed));
    assert.equal(mockCalls, 0, '未显式注入时 testRemote 也不得调用 mock fetch');
    assert.equal(pinnedCalls, 2, 'testRemote 必须走 _requestPinned');
    assert.equal(local.hits[1].method, 'OPTIONS');
  } finally {
    globalThis.fetch = nativeFetch;
    notify._requestPinned = origRequestPinned;
    await local.close();
  }
});

test('VB-2：显式测试注入（_setFetchImplForTests / options.fetchImpl）驱动 mock 分支，重置后恢复 pinned', async () => {
  assert.equal(
    typeof backupRemote._setFetchImplForTests,
    'function',
    'backup-remote 应导出仅供测试的显式注入接口',
  );
  const nativeFetch = globalThis.fetch;
  let globalCalls = 0;
  globalThis.fetch = async () => {
    globalCalls += 1;
    return { status: 500, ok: false, text: async () => '' };
  };
  mockDns('203.0.113.10');
  const injectedCalls = [];
  const injectedFetch = async (url, options = {}) => {
    injectedCalls.push({
      url: String(url),
      method: options.method,
      redirect: options.redirect,
      headers: options.headers,
      body: options.body,
    });
    return { status: 201, ok: true, text: async () => '' };
  };
  try {
    backupRemote._setFetchImplForTests(injectedFetch);
    const uploaded = await backupRemote.uploadBackup(
      webdavDomain(),
      '{"injected":true}',
      'auto-inject-1.json',
      { timeoutMs: 1000, maxAttempts: 1 },
    );
    assert.equal(uploaded.ok, true, JSON.stringify(uploaded));
    assert.equal(uploaded.status, 201);
    assert.equal(injectedCalls.length, 1);
    assert.equal(injectedCalls[0].url, 'https://dav.example.test/dav/edge/auto-inject-1.json');
    assert.equal(injectedCalls[0].method, 'PUT');
    assert.equal(injectedCalls[0].redirect, 'manual', '显式注入路径仍应强制 redirect=manual');
    assert.equal(injectedCalls[0].body, '{"injected":true}');
    assert.equal(globalCalls, 0, '显式注入时不得依赖被替换的 globalThis.fetch');

    // 单次调用 options.fetchImpl 优先于模块级注入
    const perCallCalls = [];
    const perCallFetch = async (url, options = {}) => {
      perCallCalls.push({ url: String(url), method: options.method, redirect: options.redirect });
      return { status: 204, ok: true, text: async () => '' };
    };
    const probed = await backupRemote.testRemote(webdavDomain(), {
      timeoutMs: 1000,
      maxAttempts: 1,
      fetchImpl: perCallFetch,
    });
    assert.equal(probed.ok, true, JSON.stringify(probed));
    assert.equal(probed.status, 204);
    assert.equal(perCallCalls.length, 1);
    assert.equal(perCallCalls[0].method, 'OPTIONS');
    assert.equal(perCallCalls[0].redirect, 'manual');
    assert.equal(injectedCalls.length, 1, '单次调用注入不应落入模块级注入');

    // 重置后不再使用注入；即使 globalThis.fetch 被替换，仍走 pinned 连接
    backupRemote._setFetchImplForTests(null);
    const local = await startLocalServer((req, res) => {
      res.statusCode = 200;
      res.end('ok');
    });
    try {
      const resetResult = await backupRemote.uploadBackup(
        webdavLocal(local.port),
        '{}',
        'auto-reset.json',
        { timeoutMs: 2000, maxAttempts: 1 },
      );
      assert.equal(resetResult.ok, true, JSON.stringify(resetResult));
      assert.equal(local.hits.length, 1, '重置注入后应回到本地服务器 pinned 直连');
      assert.equal(globalCalls, 0, '重置后也不得使用被替换的 globalThis.fetch');
      assert.equal(injectedCalls.length, 1, '重置后不得再调用注入 fetch');
    } finally {
      await local.close();
    }
  } finally {
    resetTestInjection();
    globalThis.fetch = nativeFetch;
    dns.lookup = origLookup;
  }
});
