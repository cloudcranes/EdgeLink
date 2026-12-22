// R2 E4 静态资源治理回归（离线）：
// 1) lucide 仅以 public/vendor/lucide.min.js 提供，public/vendor 下无 source map；
// 2) server.js 不再挂载 node_modules/lucide，/vendor 由 express.static(public) 提供；
// 3) package.json / package-lock.json 移除未使用的 lucide、qrcode 及其独占传递依赖；
// 4) 启动真实 Express 实例验证 /vendor/lucide.min.js 可访问，.map / 非 min 文件 / node_modules 路径均 404。
// 离线：LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；
// global.fetch 仅放行测试服务器自身请求（realFetch）；收尾关闭 server、恢复 Module._load 与 fetch、删临时目录。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-r2-vendor-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

function readRepoFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
}

class MockReq {
  constructor(opts = {}) {
    Object.assign(this, opts);
  }
}

class MockEsaClient {}

class MockAlidnsClient {}

const origLoad = Module._load;
Module._load = function (request) {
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
const realFetch = global.fetch;
let httpServer = null;
let baseUrl = '';
let serverOrigin = null;

before(async () => {
  global.fetch = function (url, opts) {
    const u = new URL(String(url));
    if (serverOrigin && u.origin === serverOrigin) {
      return realFetch(url, opts);
    }
    return Promise.reject(new Error(`E4 测试不应访问外部网络：${url}`));
  };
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
  Module._load = origLoad;
  if (httpServer) {
    await new Promise((resolve) => {
      httpServer.close(resolve);
      if (typeof httpServer.closeAllConnections === 'function') {
        httpServer.closeAllConnections();
      }
    });
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 清理临时目录失败不影响测试结果
  }
});

function listFilesRecursive(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push({ full, rel: path.relative(PUBLIC, full), dir: true });
      out.push(...listFilesRecursive(full));
    } else {
      out.push({ full, rel: path.relative(PUBLIC, full), dir: false });
    }
  }
  return out;
}

test('public/vendor：lucide.min.js 与 qrcode.min.js 存在，且无 .map / node_modules 拷贝', () => {
  const vendorDir = path.join(PUBLIC, 'vendor');
  assert.ok(fs.existsSync(vendorDir), '应存在 public/vendor 目录');

  const lucidePath = path.join(vendorDir, 'lucide.min.js');
  const qrcodePath = path.join(vendorDir, 'qrcode.min.js');
  assert.ok(fs.existsSync(lucidePath), '应存在 public/vendor/lucide.min.js');
  assert.ok(fs.existsSync(qrcodePath), '应存在 public/vendor/qrcode.min.js');

  const lucideStat = fs.statSync(lucidePath);
  assert.ok(lucideStat.size > 400 * 1024, `public/vendor/lucide.min.js 应包含完整图标库（约 439KB），实际 ${lucideStat.size}`);
  assert.ok(lucideStat.size < 600 * 1024, `public/vendor/lucide.min.js 应仅保留压缩版，实际 ${lucideStat.size}`);
  const lucideSource = fs.readFileSync(lucidePath, 'utf8');
  assert.match(lucideSource, /createIcons/, 'public/vendor/lucide.min.js 应为可用的 UMD 构建');
  assert.match(fs.readFileSync(qrcodePath, 'utf8'), /QRCode/, 'public/vendor/qrcode.min.js 应为可用的二维码库');

  // vendor 下只允许平铺的静态 js 文件，不得出现 .map 或目录
  for (const entry of fs.readdirSync(vendorDir, { withFileTypes: true })) {
    assert.ok(entry.isFile(), `public/vendor 下不应包含子目录：${entry.name}`);
    assert.ok(!entry.name.endsWith('.map'), `public/vendor 下不应包含 source map：${entry.name}`);
  }

  // 整个 public 目录不得出现 .map 文件或误拷贝的 node_modules
  const publicFiles = listFilesRecursive(PUBLIC);
  const maps = publicFiles.filter((f) => !f.dir && f.rel.endsWith('.map')).map((f) => f.rel);
  const nodeModulesDirs = publicFiles.filter((f) => f.dir && path.basename(f.full) === 'node_modules').map((f) => f.rel);
  assert.deepEqual(maps, [], 'public 下不应存在 source map 文件');
  assert.deepEqual(nodeModulesDirs, [], 'public 下不应复制 node_modules');
});

test('server.js：/vendor 仅由 public 静态目录提供，不再挂载 node_modules', () => {
  const src = readRepoFile('server.js');

  assert.doesNotMatch(src, /node_modules\/lucide/, 'server.js 不应再引用 node_modules/lucide');
  assert.doesNotMatch(src, /express\.static\([^)]*node_modules/i, 'server.js 不应把 node_modules 挂载为静态目录');
  assert.doesNotMatch(src, /app\.use\(\s*['"]\/vendor['"]/, 'server.js 不应再单独挂载 /vendor 静态路由');
  assert.match(
    src,
    /app\.use\(express\.static\(path\.join\(__dirname,\s*['"]public['"]\)\)\)/,
    '应保留 public 静态目录挂载以提供 /vendor/lucide.min.js',
  );
});

test('index.html：lucide 与 qrcode 均从 /vendor 加载，不引用 node_modules 或 .map', () => {
  const html = readRepoFile('public/index.html');

  assert.match(html, /<script\s+src=["']\/vendor\/lucide\.min\.js["']><\/script>/, 'index.html 应从 /vendor/lucide.min.js 加载 lucide');
  assert.match(html, /<script\s+src=["']\/vendor\/qrcode\.min\.js["']><\/script>/, 'index.html 应从 /vendor/qrcode.min.js 加载 qrcode');
  assert.doesNotMatch(html, /node_modules/, 'index.html 不应引用 node_modules 路径');
  assert.doesNotMatch(html, /\.min\.js\.map/, 'index.html 不应引用 source map');
});

test('package.json：依赖中不再包含 lucide 与 qrcode', () => {
  const pkg = JSON.parse(readRepoFile('package.json'));

  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const deps = pkg[field] || {};
    assert.ok(!Object.prototype.hasOwnProperty.call(deps, 'lucide'), `${field} 不应包含 lucide`);
    assert.ok(!Object.prototype.hasOwnProperty.call(deps, 'qrcode'), `${field} 不应包含 qrcode`);
  }
  // 运行时依赖仍应保留服务端必需项
  for (const name of ['express', '@alicloud/esa20240910', '@alicloud/alidns20150109']) {
    assert.ok(pkg.dependencies && pkg.dependencies[name], `dependencies 应保留 ${name}`);
  }
});

test('package-lock.json：与 package.json 依赖一致，无 lucide/qrcode 及孤立条目', () => {
  const pkg = JSON.parse(readRepoFile('package.json'));
  const lock = JSON.parse(readRepoFile('package-lock.json'));
  const pkgs = lock.packages;
  const root = pkgs[''];

  assert.deepEqual(
    Object.keys(root.dependencies || {}).sort(),
    Object.keys(pkg.dependencies || {}).sort(),
    'package-lock.json 根依赖应与 package.json 完全一致',
  );
  assert.deepEqual(root.engines, pkg.engines, 'package-lock.json 根 engines 应与 package.json 一致');

  for (const key of [
    'node_modules/lucide',
    'node_modules/qrcode',
    'node_modules/dijkstrajs',
    'node_modules/pngjs',
    'node_modules/yargs',
  ]) {
    assert.ok(!pkgs[key], `package-lock.json 不应保留 ${key}`);
  }

  // 按 Node 模块解析规则从根依赖遍历，确认所有条目均可达（无已删依赖留下的孤立包）
  const resolveDep = (from, name) => {
    let base = from;
    while (true) {
      const key = `${base ? `${base}/` : ''}node_modules/${name}`;
      if (pkgs[key]) return key;
      if (!base) return null;
      const idx = base.lastIndexOf('/node_modules/');
      base = idx >= 0 ? base.slice(0, idx) : '';
    }
  };
  const reachable = new Set();
  const stack = Object.keys(root.dependencies || {})
    .map((name) => resolveDep('', name))
    .filter(Boolean);
  while (stack.length > 0) {
    const key = stack.pop();
    if (reachable.has(key)) continue;
    reachable.add(key);
    const entry = pkgs[key] || {};
    for (const field of ['dependencies', 'optionalDependencies']) {
      for (const dep of Object.keys(entry[field] || {})) {
        const target = resolveDep(key, dep);
        if (!target) throw new Error(`锁文件缺少依赖：${key} -> ${dep}`);
        stack.push(target);
      }
    }
    for (const dep of Object.keys(entry.peerDependencies || {})) {
      const optional = entry.peerDependenciesMeta && entry.peerDependenciesMeta[dep] && entry.peerDependenciesMeta[dep].optional;
      if (optional) continue;
      const target = resolveDep(key, dep);
      if (target) stack.push(target);
    }
  }
  const orphans = Object.keys(pkgs).filter((key) => key && !reachable.has(key));
  assert.deepEqual(orphans, [], 'package-lock.json 不应保留不可达的孤立包');
});

test('Dockerfile 与 .gitignore：保持 npm ci 精简安装，不忽略 public/vendor', () => {
  const dockerfile = readRepoFile('Dockerfile');
  assert.match(dockerfile, /RUN npm ci --omit=dev --no-audit --no-fund/, 'Dockerfile 应继续使用 npm ci 安装精简依赖');
  assert.doesNotMatch(dockerfile, /lucide|qrcode/i, 'Dockerfile 不应单独处理已移除的 lucide/qrcode');
  assert.match(dockerfile, /COPY\s+--chown=node:node\s+public\s+\.\/public/, 'Dockerfile 应复制包含 vendor 的 public 目录');

  const ignoreLines = readRepoFile('.gitignore')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  for (const pattern of ignoreLines) {
    assert.ok(
      !/^(?:\/)?(?:public\/)?vendor\/?$/.test(pattern) && !/^(?:\/)?public\/vendor\//.test(pattern),
      `.gitignore 不应忽略 public/vendor：${pattern}`,
    );
  }
});

test('HTTP：/vendor/lucide.min.js 可访问，.map / 非 min 文件 / node_modules 路径均 404', async () => {
  const lucideRes = await realFetch(`${baseUrl}/vendor/lucide.min.js`);
  assert.equal(lucideRes.status, 200, '/vendor/lucide.min.js 应可访问');
  assert.match(String(lucideRes.headers.get('content-type') || ''), /javascript/, '应以 JS 内容类型返回');
  assert.equal(lucideRes.headers.get('x-content-type-options'), 'nosniff');
  const lucideBody = await lucideRes.text();
  assert.match(lucideBody, /createIcons/, '返回内容应为 lucide 压缩构建');

  const qrcodeRes = await realFetch(`${baseUrl}/vendor/qrcode.min.js`);
  assert.equal(qrcodeRes.status, 200, '/vendor/qrcode.min.js 应可访问');
  assert.match(await qrcodeRes.text(), /QRCode/, '返回内容应为二维码库');

  for (const urlPath of [
    '/vendor/lucide.min.js.map',
    '/vendor/lucide.js',
    '/vendor/lucide.js.map',
    '/vendor/qrcode.min.js.map',
    '/node_modules/lucide/dist/umd/lucide.min.js',
  ]) {
    const res = await realFetch(`${baseUrl}${urlPath}`);
    assert.equal(res.status, 404, `${urlPath} 不应被暴露`);
    await res.text();
  }
});
