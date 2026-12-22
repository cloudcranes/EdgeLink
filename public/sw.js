// EdgeLink Service Worker：离线应用壳与同源静态资源缓存（无构建，原生实现）
// 缓存策略：
//   - 页面导航：network-first，断网回退缓存的 index.html
//   - 同源 JS/CSS：network-first（网络失败回退缓存），保证仅改脚本/样式的发布首次打开即用新模块
//   - 其它同源静态资源（图片/字体/manifest 等）：stale-while-revalidate
//   - /api、/api/* 与 SSE（text/event-stream）一律直接放行，绝不缓存
// 版本升级：install 时 skipWaiting + activate 时清理旧缓存并 clients.claim，确保 edgelink-v2 立即接管
const VERSION = 'edgelink-v2';
const CACHE_NAME = `edgelink-static-${VERSION}`;

const PRECACHE = [
  '/',
  '/index.html',
  '/style.css',
  '/theme.css',
  '/manifest.webmanifest',
  '/favicon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/vendor/qrcode.min.js',
  '/vendor/lucide.min.js',
  '/js/alerts.js',
  '/js/api.js',
  '/js/apps.js',
  '/js/backup-ui.js',
  '/js/certs-ui.js',
  '/js/charts.js',
  '/js/command-palette.js',
  '/js/ddns.js',
  '/js/diff-ui.js',
  '/js/existing.js',
  '/js/history.js',
  '/js/main.js',
  '/js/maintenance.js',
  '/js/notify-ui.js',
  '/js/quickstart.js',
  '/js/scheduler-ui.js',
  '/js/settings.js',
  '/js/state.js',
  '/js/status.js',
  '/js/summary.js',
  '/js/tokens-ui.js',
  '/js/ui.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // 非 GET 请求不做任何缓存拦截
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // 接口与 SSE 流绝不缓存：直接交由网络处理（Express 路由大小写不敏感，统一按小写并折叠重复斜杠判断）
  const pathname = url.pathname.toLowerCase().replace(/\/{2,}/g, '/');
  if (pathname === '/api' || pathname.startsWith('/api/')) return;

  // 显式接受 text/event-stream 的请求同样放行
  const accept = request.headers.get('accept') || '';
  if (accept.includes('text/event-stream')) return;

  // 跨域资源不缓存
  if (url.origin !== self.location.origin) return;

  // 导航请求：network-first
  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request));
    return;
  }

  // 同源 JS/CSS：network-first（避免旧模块被 stale-while-revalidate 长期命中）
  const isCodeAsset = /\.(?:js|css)$/i.test(pathname) || request.destination === 'script' || request.destination === 'style';
  if (isCodeAsset) {
    event.respondWith(networkFirstAsset(event));
    return;
  }

  // 其余同源静态资源：stale-while-revalidate
  event.respondWith(staleWhileRevalidate(event));
});

// 同源 JS/CSS network-first：先取网络并更新缓存，网络失败时回退缓存
async function networkFirstAsset(event) {
  const request = event.request;
  try {
    const response = await fetch(request);
    if (isCacheableStatic(response)) {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(request, response.clone());
    }
    return response;
  } catch (error) {
    const cached = await caches.match(request);
    if (cached) return cached;
    return new Response('离线状态下无法加载该资源', {
      status: 503,
      statusText: 'Offline',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}

async function networkFirst(request) {
  const url = new URL(request.url);
  const isShell = url.pathname === '/' || url.pathname === '/index.html';
  try {
    const response = await fetch(request);
    if (isShell && response && response.ok) {
      const type = (response.headers.get('content-type') || '').toLowerCase();
      // 仅缓存真正的 HTML 应用壳，避免同源非 HTML 导航响应污染 /index.html
      if (type.includes('text/html')) {
        const cache = await caches.open(CACHE_NAME);
        await cache.put('/index.html', response.clone());
      }
    }
    return response;
  } catch (error) {
    const cached = (await caches.match('/index.html')) || (await caches.match('/'));
    if (cached) return cached;
    throw error;
  }
}

// 仅缓存同源基本响应中的静态资源类型（HTML/JSON 等不进入静态缓存）
function isCacheableStatic(response) {
  if (!response || !response.ok) return false;
  if (response.type && response.type !== 'basic') return false;
  const type = (response.headers.get('content-type') || '').toLowerCase();
  return (
    type.startsWith('text/css') ||
    type.startsWith('text/javascript') ||
    type.startsWith('application/javascript') ||
    type.startsWith('image/') ||
    type.startsWith('font/') ||
    type.startsWith('application/font') ||
    type.startsWith('application/manifest+json')
  );
}

async function staleWhileRevalidate(event) {
  const request = event.request;
  const cached = await caches.match(event.request);
  const refresh = fetch(request)
    .then(async (response) => {
      if (isCacheableStatic(response)) {
        const cache = await caches.open(CACHE_NAME);
        await cache.put(request, response.clone());
      }
      return response;
    })
    .catch(() => null);

  if (cached) {
    // 命中缓存立即返回，后台请求更新缓存
    event.waitUntil(refresh);
    return cached;
  }

  const response = await refresh;
  if (response) return response;
  return new Response('离线状态下无法加载该资源', {
    status: 503,
    statusText: 'Offline',
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}
