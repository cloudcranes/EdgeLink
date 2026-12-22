// F14 PWA / 主屏安装静态校验：
// manifest、图标 PNG、Service Worker、index.html head、main.js 注册与 README 限制说明。
// 纯静态离线测试，不启动服务、不触网、不读写 data/。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');

function readPublic(rel) {
  return fs.readFileSync(path.join(PUBLIC, rel), 'utf8').replace(/\r\n/g, '\n');
}

function readRepo(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
}

// 校验 PNG 签名与 IHDR，返回声明的宽高
function readPngSize(file, label) {
  assert.ok(fs.existsSync(file), `${label} 应存在：${file}`);
  const buf = fs.readFileSync(file);
  assert.ok(buf.length >= 33, `${label}: PNG 文件过短`);
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buf.subarray(0, 8).equals(signature), `${label}: PNG 签名不正确`);
  assert.equal(buf.readUInt32BE(8), 13, `${label}: 首个 chunk 应为 13 字节 IHDR`);
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR', `${label}: 缺少 IHDR`);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function parseDeclaredSize(value, label) {
  const m = /^(\d+)x(\d+)$/.exec(String(value || ''));
  assert.ok(m, `${label}: 尺寸声明格式应为 WxH，实际为 ${value}`);
  return { width: Number(m[1]), height: Number(m[2]) };
}

function loadManifest() {
  const raw = readPublic('manifest.webmanifest');
  let manifest;
  assert.doesNotThrow(() => {
    manifest = JSON.parse(raw);
  }, 'manifest.webmanifest 应为合法 JSON');
  return manifest;
}

test('manifest.webmanifest：PWA 字段、图标与快捷方式齐全', () => {
  const manifest = loadManifest();

  assert.equal(manifest.name, 'EdgeLink 面板');
  assert.equal(manifest.short_name, 'EdgeLink');
  assert.equal(typeof manifest.description, 'string');
  assert.ok(manifest.description.trim().length > 0, 'description 不应为空');
  assert.equal(manifest.lang, 'zh-CN');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, '/#/overview');
  assert.equal(manifest.scope, '/');
  assert.match(String(manifest.background_color), /^#[0-9a-fA-F]{6}$/);
  assert.match(String(manifest.theme_color), /^#[0-9a-fA-F]{6}$/);

  assert.ok(Array.isArray(manifest.icons), 'icons 应为数组');
  assert.ok(manifest.icons.length >= 3, 'icons 至少含 192、512、maskable 三项');

  const icon192 = manifest.icons.find((i) => i.src === '/icons/icon-192.png');
  assert.ok(icon192, '应声明 /icons/icon-192.png');
  assert.equal(icon192.sizes, '192x192');
  assert.equal(icon192.type, 'image/png');
  assert.equal(icon192.purpose, 'any');

  const icon512 = manifest.icons.find((i) => i.src === '/icons/icon-512.png');
  assert.ok(icon512, '应声明 /icons/icon-512.png');
  assert.equal(icon512.sizes, '512x512');
  assert.equal(icon512.type, 'image/png');
  assert.equal(icon512.purpose, 'any');

  const maskable = manifest.icons.find((i) => i.src === '/icons/icon-maskable-512.png');
  assert.ok(maskable, '应声明 /icons/icon-maskable-512.png');
  assert.equal(maskable.sizes, '512x512');
  assert.equal(maskable.type, 'image/png');
  assert.ok(String(maskable.purpose).split(/\s+/).includes('maskable'), 'maskable 图标 purpose 应含 maskable');

  assert.ok(Array.isArray(manifest.shortcuts), 'shortcuts 应为数组');
  const appsShortcut = manifest.shortcuts.find((s) => s.url === '/#/apps');
  const overviewShortcut = manifest.shortcuts.find((s) => s.url === '/#/overview');
  assert.ok(appsShortcut && appsShortcut.name === '应用管理', 'shortcuts 应含 应用管理 → /#/apps');
  assert.ok(overviewShortcut && overviewShortcut.name === '概览', 'shortcuts 应含 概览 → /#/overview');
});

test('图标文件：PNG 签名与 IHDR 尺寸正确，favicon.svg 存在', () => {
  const manifest = loadManifest();
  for (const icon of manifest.icons || []) {
    assert.ok(String(icon.src || '').startsWith('/'), `图标 src 应为站内绝对路径：${icon.src}`);
    const file = path.join(PUBLIC, icon.src);
    const actual = readPngSize(file, icon.src);
    const declared = parseDeclaredSize(icon.sizes, icon.src);
    assert.equal(actual.width, declared.width, `${icon.src} 宽度应与声明一致`);
    assert.equal(actual.height, declared.height, `${icon.src} 高度应与声明一致`);
  }

  // Apple Touch Icon：180x180 独立文件
  const apple = readPngSize(path.join(PUBLIC, 'icons', 'apple-touch-icon.png'), 'icons/apple-touch-icon.png');
  assert.equal(apple.width, 180);
  assert.equal(apple.height, 180);

  const favicon = readPublic('favicon.svg');
  assert.match(favicon, /<svg[\s>]/, 'favicon.svg 应包含 <svg');
  assert.match(favicon, /xmlns=["']http:\/\/www\.w3\.org\/2000\/svg["']/);
  assert.doesNotMatch(favicon, /<image[\s>]/i, 'favicon.svg 不应引用位图外链');
});

test('sw.js：PRECACHE 路径均可映射到实际文件，且覆盖全部 public/js 模块', () => {
  const sw = readPublic('sw.js');

  const versionMatch = sw.match(/const\s+VERSION\s*=\s*['"]([^'"]+)['"]/);
  assert.ok(versionMatch && versionMatch[1].length > 0, '应定义 const VERSION');
  const cacheNameMatch = sw.match(/const\s+CACHE_NAME\s*=\s*([^;]+);/);
  assert.ok(cacheNameMatch, '应定义 const CACHE_NAME');
  assert.match(cacheNameMatch[1], /VERSION/, 'CACHE_NAME 应引用 VERSION');

  const precacheMatch = sw.match(/const\s+PRECACHE\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(precacheMatch, '应定义 const PRECACHE 数组');
  const precache = [...precacheMatch[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.ok(precache.length > 0, 'PRECACHE 不应为空');

  // 按 server.js 静态映射解析：全部由 public 静态目录提供（含 /vendor/* 静态资源）
  const resolvePath = (urlPath) => {
    if (urlPath === '/' || urlPath === '/index.html') {
      return path.join(PUBLIC, 'index.html');
    }
    return path.join(PUBLIC, urlPath);
  };

  const required = [
    '/',
    '/index.html',
    '/style.css',
    '/theme.css',
    '/manifest.webmanifest',
    '/favicon.svg',
    '/icons/icon-192.png',
    '/icons/icon-512.png',
    '/icons/apple-touch-icon.png',
    '/vendor/qrcode.min.js',
    '/vendor/lucide.min.js',
  ];
  for (const p of required) {
    assert.ok(precache.includes(p), `PRECACHE 应包含 ${p}`);
  }
  for (const p of precache) {
    const file = resolvePath(p);
    assert.ok(fs.existsSync(file), `PRECACHE 路径 ${p} 应对应实际文件：${file}`);
  }

  // /vendor/lucide.min.js 与 qrcode.min.js 均落在 public/vendor，不再依赖 node_modules 挂载
  assert.ok(
    fs.existsSync(path.join(PUBLIC, 'vendor', 'lucide.min.js')),
    '应存在 public/vendor/lucide.min.js',
  );
  assert.ok(fs.existsSync(path.join(PUBLIC, 'vendor', 'qrcode.min.js')), '应存在 public/vendor/qrcode.min.js');

  // public/js 下所有前端模块都必须缓存，防止新增模块漏加
  const jsDir = path.join(PUBLIC, 'js');
  const jsFiles = fs.readdirSync(jsDir).filter((f) => f.endsWith('.js')).sort();
  assert.ok(jsFiles.length > 0, 'public/js 应包含前端模块');
  for (const f of jsFiles) {
    assert.ok(precache.includes(`/js/${f}`), `PRECACHE 应包含 /js/${f}`);
  }
});

test('sw.js：安装/激活生命周期与导航/JS/CSS network-first、其余静态 stale-while-revalidate', () => {
  const sw = readPublic('sw.js');

  assert.match(sw, /addEventListener\(\s*['"]install['"]/, '应监听 install');
  assert.match(sw, /addAll\(\s*PRECACHE\s*\)/, 'install 应 addAll(PRECACHE)');
  assert.match(sw, /skipWaiting\(\)/, 'install 应 self.skipWaiting()');
  assert.match(sw, /addEventListener\(\s*['"]activate['"]/, '应监听 activate');
  assert.match(sw, /caches\.keys\(\)/, 'activate 应枚举旧缓存');
  assert.match(sw, /caches\.delete\(/, 'activate 应删除旧缓存');
  assert.match(sw, /clients\.claim\(\)/, 'activate 应 self.clients.claim()');

  assert.match(sw, /addEventListener\(\s*['"]fetch['"]/, '应监听 fetch');
  // 非 GET、/api、SSE、跨域放行
  assert.match(sw, /request\.method\s*!==\s*['"]GET['"]/, '应跳过非 GET 请求');
  assert.match(sw, /url\.pathname\.toLowerCase\(\)/, '/api 判断前应小写规范化路径（大小写不敏感）');
  assert.match(sw, /pathname\s*===\s*['"]\/api['"]/, '应识别 /api 路径');
  assert.match(sw, /pathname\.startsWith\(\s*['"]\/api\/['"]\s*\)/, '应识别 /api/ 路径');
  assert.match(sw, /text\/event-stream/, '应放行 text/event-stream');
  assert.match(sw, /url\.origin\s*!==\s*self\.location\.origin/, '应放行跨域请求');

  const apiGuard = sw.match(
    /if\s*\(\s*pathname\s*===\s*['"]\/api['"]\s*\|\|\s*pathname\.startsWith\(\s*['"]\/api\/['"]\s*\)\s*\)\s*\{?\s*return;?\s*\}?/,
  );
  assert.ok(apiGuard, '应在 fetch 开头以 return 直接放行 /api 与 /api/*');
  const respondIdx = sw.indexOf('event.respondWith');
  assert.ok(respondIdx > 0, '应调用 event.respondWith');
  assert.ok(
    sw.indexOf(apiGuard[0]) < respondIdx,
    '/api 放行判断与 return 必须在 event.respondWith 之前',
  );

  assert.match(sw, /request\.mode\s*===\s*['"]navigate['"]/, '导航请求应走 network-first 分支');
  assert.match(sw, /caches\.match\(\s*['"]\/index\.html['"]\s*\)/, '导航失败应回退 /index.html');
  assert.match(sw, /caches\.match\(\s*['"]\/['"]\s*\)/, '导航失败应回退 /');
  assert.match(sw, /text\/html/, '仅缓存 HTML 导航响应为 /index.html');
  assert.match(sw, /response\.type/, '静态缓存应校验 response.type');

  // stale-while-revalidate：命中立即返回并后台更新；未命中 fetch 后写入缓存（保留给非 JS/CSS 静态资源）
  assert.match(sw, /caches\.match\(\s*event\.request\s*\)/, '静态缓存应 caches.match(event.request)');
  assert.match(sw, /\.put\(|cache\.put\(/, '应写入缓存');
  assert.match(sw, /event\.waitUntil\(/, '后台刷新应使用 event.waitUntil');
  assert.match(sw, /stale-while-revalidate/i, '应标注 stale-while-revalidate 策略');
  // D11：同源 JS/CSS 改为 network-first（网络失败回退缓存），版本 bump 以更新旧缓存
  assert.match(sw, /networkFirstAsset\s*\(/, '同源 JS/CSS 应有 network-first 实现');
  assert.match(sw, /request\.destination\s*===\s*['"]script['"]/, '应按 script 目的识别 JS 资源');
  assert.match(sw, /const cached = await caches\.match\(request\)/, 'JS/CSS 网络失败时应回退缓存');
  assert.match(sw, /const VERSION = 'edgelink-v2'/, 'CACHE_NAME 版本应 bump 到 edgelink-v2');
});

test('index.html：head 含 manifest、theme-color、图标与 iOS 主屏 meta', () => {
  const html = readPublic('index.html');

  assert.match(
    html,
    /<link\b[^>]*rel=["']manifest["'][^>]*href=["']\/manifest\.webmanifest["'][^>]*\/?>/,
    '应声明 manifest 链接',
  );
  assert.match(
    html,
    /<meta\b[^>]*name=["']theme-color["'][^>]*content=["']#[0-9a-fA-F]{6}["'][^>]*\/?>/,
    '应声明 theme-color meta',
  );
  assert.match(
    html,
    /<link\b[^>]*rel=["']icon["'][^>]*type=["']image\/svg\+xml["'][^>]*href=["']\/favicon\.svg["'][^>]*\/?>/,
    '应声明 SVG favicon',
  );
  assert.match(
    html,
    /<link\b[^>]*rel=["']apple-touch-icon["'][^>]*href=["']\/icons\/apple-touch-icon\.png["'][^>]*\/?>/,
    '应声明 apple-touch-icon',
  );
  assert.match(
    html,
    /<meta\b[^>]*name=["']apple-mobile-web-app-capable["'][^>]*content=["']yes["'][^>]*\/?>/,
    '应声明 apple-mobile-web-app-capable',
  );
  assert.match(
    html,
    /<meta\b[^>]*name=["']apple-mobile-web-app-title["'][^>]*content=["']EdgeLink["'][^>]*\/?>/,
    '应声明 apple-mobile-web-app-title',
  );

  // 新增 head 标签位于 </head> 之前
  const headEnd = html.indexOf('</head>');
  assert.ok(headEnd > 0);
  assert.ok(html.indexOf('manifest.webmanifest') < headEnd, 'manifest 链接应位于 head 内');
});

test('main.js：安全上下文下注册 Service Worker，失败仅告警不抛错', () => {
  const src = readPublic('js/main.js');

  const registerCall = "serviceWorker.register('/sw.js')";
  const registerIdx = src.indexOf(registerCall);
  assert.ok(registerIdx > 0, `main.js 应调用 navigator.${registerCall}`);

  const before = src.slice(Math.max(0, registerIdx - 700), registerIdx);
  assert.match(before, /typeof\s+window\s*!==\s*['"]undefined['"]/, '注册前应判断 typeof window !== \'undefined\'');
  assert.match(before, /window\.isSecureContext/, '仅在 isSecureContext 下注册');
  assert.match(before, /['"]serviceWorker['"]\s+in\s+navigator/, '应判断 serviceWorker 存在于 navigator');
  assert.match(before, /\btry\s*\{/, '注册应包裹在 try/catch 中');

  const after = src.slice(registerIdx, registerIdx + 600);
  assert.match(before + after, /catch\s*\(/, '注册应包含 catch');
  assert.match(after, /console\.warn/, '注册失败只 console.warn');
  assert.doesNotMatch(after, /throw\s+/, '注册失败不应抛出');
});

test('README.md：包含 PWA / 主屏安装与安全上下文限制说明', () => {
  const readme = readRepo('README.md');

  assert.match(readme, /PWA/, 'README 应说明 PWA');
  assert.match(readme, /主屏/, 'README 应说明主屏安装');
  assert.match(readme, /HTTPS/, 'README 应说明 HTTPS 安全上下文前提');
  assert.match(readme, /Service Worker/i, 'README 应提及 Service Worker');
  assert.match(readme, /非安全上下文/, 'README 应说明明文 HTTP 非安全上下文限制');
  assert.match(readme, /http:\/\/IP:8787|http:\/\/127\.0\.0\.1:8787|局域网/, 'README 应说明局域网 HTTP 场景');
  assert.match(readme, /\/api/, 'README 应说明 /api 不缓存');
  assert.match(readme, /SSE|event-stream/i, 'README 应说明 SSE 不缓存');
  assert.match(readme, /不缓存|不会缓存|绝不缓存/, 'README 应明确 /api 与 SSE 不缓存');
});
