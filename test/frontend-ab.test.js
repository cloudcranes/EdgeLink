// 前端显示审查 甲/乙 批修复测试（纯离线：复制 public/js 至临时目录按 ESM 加载，最小 DOM stub + API mock）
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const JS_DIR = path.join(PUBLIC, 'js');
const tmpRoots = [];

after(() => {
  for (const dir of tmpRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响结论
    }
  }
});

function readPublic(rel) {
  return fs.readFileSync(path.join(PUBLIC, rel), 'utf8').replace(/\r\n/g, '\n');
}

function copyJs(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `edgelink-ab-${tag}-`));
  tmpRoots.push(dir);
  fs.cpSync(JS_DIR, dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  return dir;
}

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `未找到起始标记：${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `未找到结束标记：${endMarker}`);
  return source.slice(start, end);
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function flush(n = 8) {
  for (let i = 0; i < n; i += 1) await tick();
}
async function waitFor(predicate, timeoutMs = 3000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor 超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function jsonResponse(status, data) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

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
    setFromString(value) {
      set.clear();
      String(value || '')
        .split(/\s+/)
        .filter(Boolean)
        .forEach((n) => set.add(n));
    },
    toString: () => Array.from(set).join(' '),
  };
}

function createEnv() {
  const elements = new Map();
  const created = [];
  const docListeners = new Map();
  let activeElement = null;
  let doc;

  function makeEl(tag = 'div', id = '') {
    const listeners = new Map();
    const classList = makeClassList();
    const attrs = {};
    let textContentValue = '';
    let innerHTMLValue = '';
    const el = {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      id,
      value: '',
      checked: false,
      indeterminate: false,
      hidden: false,
      disabled: false,
      title: '',
      placeholder: '',
      type: '',
      href: '',
      download: '',
      style: {},
      dataset: {},
      children: [],
      parentElement: null,
      parentNode: null,
      classList,
      attrs,
      focusCalls: 0,
      scrollCalls: [],
      listeners,
      _querySelector: null,
      _querySelectorAll: null,
      isConnected: true,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        listeners.set(type, (listeners.get(type) || []).filter((f) => f !== fn));
      },
      dispatchEvent(event = {}) {
        const ev = { target: el, currentTarget: el, preventDefault() {}, stopPropagation() {}, ...event };
        if (ev.type === 'click' && typeof el.onclick === 'function') el.onclick(ev);
        for (const fn of [...(listeners.get(ev.type) || [])]) fn(ev);
        return true;
      },
      dispatch(type, event = {}) {
        for (const fn of [...(listeners.get(type) || [])]) fn({ type, target: el, currentTarget: el, ...event });
      },
      click() {
        el.dispatchEvent({ type: 'click' });
      },
      appendChild(child) {
        if (child && typeof child === 'object') {
          child.parentElement = el;
          child.parentNode = el;
        }
        el.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = el.children.indexOf(child);
        if (idx >= 0) el.children.splice(idx, 1);
        if (child && typeof child === 'object') {
          child.parentElement = null;
          child.parentNode = null;
        }
        return child;
      },
      remove() {
        if (el.parentElement) el.parentElement.removeChild(el);
      },
      setAttribute(key, value) {
        attrs[key] = String(value);
      },
      getAttribute(key) {
        return Object.prototype.hasOwnProperty.call(attrs, key) ? attrs[key] : null;
      },
      removeAttribute(key) {
        delete attrs[key];
      },
      focus() {
        el.focusCalls += 1;
        activeElement = el;
        if (doc) doc.activeElement = el;
      },
      select() {},
      reset() {},
      scrollIntoView(opts) {
        el.scrollCalls.push(opts);
      },
      getBoundingClientRect() {
        return { left: 0, top: 0, width: 0, height: 0 };
      },
      closest(selector) {
        const s = String(selector || '').trim();
        if (s.startsWith('.') && classList.contains(s.slice(1))) return el;
        if (s.startsWith('[') && s.endsWith(']')) {
          const attr = s.slice(1, -1);
          if (Object.prototype.hasOwnProperty.call(attrs, attr)) return el;
        }
        if (/^[a-z]+$/i.test(s) && el.tagName === s.toUpperCase()) return el;
        return null;
      },
      contains(target) {
        return target === el;
      },
      querySelector(selector) {
        if (typeof el._querySelector === 'function') return el._querySelector(selector);
        return null;
      },
      querySelectorAll(selector) {
        if (typeof el._querySelectorAll === 'function') return el._querySelectorAll(selector);
        return [];
      },
      scrollTop: 0,
      scrollHeight: 0,
      offsetWidth: 0,
      offsetHeight: 0,
    };
    Object.defineProperty(el, 'className', {
      enumerable: true,
      get: () => classList.toString(),
      set: (v) => classList.setFromString(v),
    });
    Object.defineProperty(el, 'textContent', {
      enumerable: true,
      get: () => (el.children.length ? textContentValue + el.children.map((c) => c.textContent ?? '').join('') : textContentValue),
      set: (v) => {
        textContentValue = String(v ?? '');
        el.children = [];
      },
    });
    Object.defineProperty(el, 'innerHTML', {
      enumerable: true,
      get: () => (el.children.length ? el.children.map((c) => (typeof c.innerHTML === 'string' && c.innerHTML ? c.innerHTML : c.textContent ?? '')).join('') : innerHTMLValue),
      set: (v) => {
        innerHTMLValue = String(v ?? '');
        el.children = [];
      },
    });
    Object.defineProperty(el, 'firstElementChild', {
      enumerable: true,
      get: () => el.children[0] || null,
    });
    return el;
  }

  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl('div', id));
    return elements.get(id);
  };
  const ensure = (id) => getEl(id);
  const body = makeEl('body', 'body');
  doc = {
    readyState: 'complete',
    hidden: false,
    activeElement: null,
    documentElement: makeEl('html', 'html'),
    body,
    _querySelector: null,
    _querySelectorAll: null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      docListeners.set(type, (docListeners.get(type) || []).filter((f) => f !== fn));
    },
    dispatchEvent(event = {}) {
      const ev = event || {};
      if (typeof ev.preventDefault !== 'function') {
        ev.preventDefault = () => {
          ev.defaultPrevented = true;
        };
      }
      if (typeof ev.stopPropagation !== 'function') ev.stopPropagation = () => {};
      ev.target = ev.target || doc;
      for (const fn of [...(docListeners.get(ev.type) || [])]) fn(ev);
      return true;
    },
    getElementById: (id) => getEl(id),
    querySelector(selector) {
      if (typeof doc._querySelector === 'function') return doc._querySelector(selector);
      return null;
    },
    querySelectorAll(selector) {
      if (typeof doc._querySelectorAll === 'function') return doc._querySelectorAll(selector);
      return [];
    },
    createElement(tag) {
      const el = makeEl(tag);
      created.push(el);
      return el;
    },
    createTextNode(text) {
      return { nodeType: 3, textContent: String(text ?? ''), parentNode: null, remove() {} };
    },
  };
  const locationStub = { hash: '', href: 'http://localhost/', pathname: '/', origin: 'http://localhost', reload() {} };
  const windowStub = {
    lucide: { createIcons() {} },
    document: doc,
    location: locationStub,
    isSecureContext: false,
    addEventListener() {},
    removeEventListener() {},
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    scrollTo() {},
    open() {},
    confirm: () => true,
    prompt: () => null,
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
  stubGlobal('document', doc);
  stubGlobal('sessionStorage', storage());
  stubGlobal('localStorage', storage());
  stubGlobal('location', locationStub);
  stubGlobal('navigator', { clipboard: { writeText: async () => {} } });
  stubGlobal('requestAnimationFrame', (fn) => {
    if (typeof fn === 'function') fn();
    return 0;
  });
  return {
    document: doc,
    window: windowStub,
    ensure,
    makeEl,
    created,
    restore() {
      while (restorers.length) restorers.pop()();
    },
  };
}

function ensureConfirmModal(env) {
  const modal = env.ensure('confirm-modal');
  modal.className = 'modal hidden';
  env.ensure('confirm-title');
  env.ensure('confirm-body');
  const close = env.makeEl('button', 'confirm-close');
  const cancel = env.makeEl('button', 'confirm-cancel');
  const ok = env.makeEl('button', 'confirm-ok');
  ok.classList.add('btn');
  modal._querySelector = (sel) =>
    ({ '[data-confirm-ok]': ok, '[data-confirm-cancel]': cancel, '[data-confirm-close]': close }[sel] || null);
  modal._querySelectorAll = () => [close, cancel, ok];
  return { modal, title: env.ensure('confirm-title'), body: env.ensure('confirm-body'), close, cancel, ok };
}

// ============================ 甲：性能图 ============================

test('甲-图表：根 SVG 响应式类名、大序列不输出逐点命中圆、行透明度不再淡化文字、失败末列可标红、sr-only 摘要', async () => {
  const env = createEnv();
  try {
    const dir = copyJs('charts');
    const charts = await import(pathToFileURL(path.join(dir, 'charts.js')).href);
    const base = Date.UTC(2026, 11, 21, 0, 0, 0);
    const points = [
      { t: base, latency: 10, status: 200, ok: true },
      { t: base + 60000, latency: 20, status: 200, ok: true },
      { t: base + 120000, latency: 0, status: 502, ok: false },
    ];
    const svg = charts.buildSparkline(points, { width: 240, height: 28, className: 'perf-line-svg-path' });
    assert.match(svg, /^<svg[^>]*class="perf-line-svg"/, '根 SVG 应带 perf-line-svg 类');
    assert.match(svg, /preserveAspectRatio="none"/, '根 SVG 应允许响应式拉伸');
    assert.match(svg, /class="perf-line-svg-path"/, '兼容旧 polyline 类名');
    assert.match(svg, /perf-sample-hit/, '小序列保留逐点命中圆');

    const many = Array.from({ length: 150 }, (_, i) => ({
      t: base + i * 1000,
      latency: 10 + (i % 7),
      status: 200,
      ok: true,
    }));
    const bigSvg = charts.buildSparkline(many, { width: 600, height: 28, className: 'perf-line-svg-path' });
    assert.ok(!bigSvg.includes('perf-sample-hit'), '大序列不应输出逐点透明命中圆');
    assert.match(bigSvg, /viewBox="0 0 600 28"/);

    const container = env.ensure('perf-line-chart');
    const meta = { 'app-a': { name: '博客' }, 'app-b': { name: 'Git 服务' } };
    charts.renderPerfLineChart(
      container,
      {
        'app-a:cdn': points,
        'app-b:cdn': [
          { t: base, latency: 30, status: 200, ok: true },
          { t: base + 60000, latency: 0, status: 0, ok: false },
        ],
      },
      meta,
      { mode: 'latency', rangeMs: 3600000, now: base + 120000 },
    );
    const html = container.innerHTML;
    const appAIdx = html.indexOf('data-app-id="app-a"');
    const rowStart = html.lastIndexOf('<div class="perf-line-row', appAIdx);
    const rowOpenA = html.slice(rowStart, html.indexOf('>', rowStart) + 1);
    assert.ok(!/[^-]opacity\s*:/.test(rowOpenA), '行级样式不得设置整体 opacity');
    assert.match(rowOpenA, /--perf-opacity:/, '折线透明度应通过 CSS 变量只作用于折线');
    assert.ok(!html.includes('style="color: var(--muted); opacity: 1"'), '末列不得再用行内颜色覆盖失败红');
    assert.match(html, /class="perf-line-svg"/, '渲染出的 SVG 应带响应式类');
    assert.match(html, /class="[^"]*sr-only[^"]*"[^>]*>[^<]*博客[^<]*可用率/, '每行应有读屏摘要（独立于 aria-hidden 图形）');
    for (const cls of ['perf-line-row has-error']) assert.ok(html.includes(cls));

    // 大序列经 renderPerfLineChart 也不逐点输出
    charts.renderPerfLineChart(container, { 'app-a:cdn': many }, meta, { mode: 'latency' });
    assert.ok(!container.innerHTML.includes('perf-sample-hit'));

    // 空态仍保留并刷新图标
    charts.renderPerfLineChart(container, {}, meta);
    assert.match(container.innerHTML, /empty-state/);
    const chartsSrc = readPublic('js/charts.js');
    assert.match(chartsSrc, /import\s*\{[^}]*\brefreshIcons\b[^}]*\}\s*from\s*['"]\.\/ui\.js['"]/, '空态应调用 refreshIcons');
  } finally {
    env.restore();
  }
});

test('甲-图表静态：折线仅在 SVG 内按 --perf-opacity 着色、失败行末列红色规则生效、命中层样式存在', () => {
  const css = readPublic('style.css');
  const rowRule = sliceBetween(css, '.perf-line-row {', '}');
  assert.ok(!/[^-]opacity\s*:/.test(rowRule), '.perf-line-row 不得整体透明');
  assert.match(css, /--perf-opacity/, '应使用 --perf-opacity 变量');
  assert.match(css, /\.perf-line-row\.has-error\s+\.perf-line-last\s*\{[^}]*var\(--danger\)/, '失败行末列应为错误色');
  assert.match(css, /\.perf-line-svg\s+polyline\s*\{[^}]*vector-effect:\s*non-scaling-stroke/, '折线应使用 non-scaling-stroke');
  assert.match(css, /\.sr-only\s*\{/, '应有 sr-only 工具类');
  assert.match(css, /\.perf-hit-layer|\.perf-line-svg-wrap\s*\{[^}]*cursor/, '应有大序列命中层样式');
});

// ============================ 甲：顶栏状态 ============================

test('甲-顶栏状态：展示真实错误原因、端口取已保存配置、静默刷新不动按钮、错误含 aria-label', async () => {
  const env = createEnv();
  try {
    const dir = copyJs('status');
    const statusMod = await import(pathToFileURL(path.join(dir, 'status.js')).href);
    const { api } = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    const { state } = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    state.config = { gateway: { listenPort: 9443 }, apps: [] };
    env.ensure('gateway-listen-port').value = '1234';
    const luckyEl = env.ensure('status-lucky');
    const esaEl = env.ensure('status-esa');
    const gwEl = env.ensure('status-gateway');
    const button = env.ensure('refresh-status');

    let resolveFetch;
    api.fetchStatus = () =>
      new Promise((resolve) => {
        resolveFetch = resolve;
      });
    const silentPromise = statusMod.refreshStatus({ silent: true });
    await flush();
    assert.equal(button.disabled, false, '静默刷新不得禁用刷新按钮');
    assert.equal(button.classList.contains('is-loading'), false, '静默刷新不得切换按钮 loading');
    resolveFetch({
      status: {
        lucky: { configured: true, ok: false, error: 'ECONNREFUSED 127.0.0.1:16601' },
        esa: { configured: true, ok: false, error: '站点无权限访问' },
        gateway: { listening: true },
      },
    });
    await silentPromise;
    assert.equal(luckyEl.textContent, '连接失败');
    assert.match(luckyEl.title, /ECONNREFUSED 127\.0\.0\.1:16601/, '真实错误应进入 title');
    assert.match(luckyEl.getAttribute('aria-label') || '', /连接失败.*ECONNREFUSED/, '真实错误应进入 aria-label');
    assert.match(esaEl.title, /站点无权限访问/);
    assert.equal(gwEl.textContent, '监听中 · 端口 9443', '端口应取已保存配置而非表单草稿');
    assert.equal(button.classList.contains('is-loading'), false);

    let resolveExplicit;
    api.fetchStatus = () =>
      new Promise((resolve) => {
        resolveExplicit = resolve;
      });
    const explicit = statusMod.refreshStatus();
    await flush();
    assert.equal(button.disabled, true, '显式刷新应禁用按钮');
    assert.equal(button.classList.contains('is-loading'), true);
    resolveExplicit({
      status: {
        lucky: { configured: true, ok: true, managedProxies: 2 },
        esa: { configured: true, ok: true, managedRules: 1 },
        gateway: { listening: false, error: '端口未监听' },
      },
    });
    await explicit;
    assert.equal(button.disabled, false);
    assert.equal(button.classList.contains('is-loading'), false);
    assert.match(gwEl.textContent, /端口未监听/);
    assert.match(gwEl.title, /端口未监听/);
  } finally {
    env.restore();
  }
});

test('甲-顶栏与主题静态：自动刷新全路由静默、移动端圆点态、loading 旋转可见、日志面板退出白卡片并具主题 token', () => {
  const mainSrc = readPublic('js/main.js');
  const statusSrc = readPublic('js/status.js');
  const css = readPublic('style.css');
  const themeCss = readPublic('theme.css');
  const html = readPublic('index.html');

  const auto = sliceBetween(mainSrc, 'function startAutoRefresh()', 'let perfBusy');
  assert.match(auto, /refreshStatus\(\s*\{\s*silent:\s*true\s*\}\s*\)/, '自动刷新应静默调用 refreshStatus');
  const tickBody = sliceBetween(auto, 'const tick = () => {', '};');
  const overviewIdx = tickBody.indexOf("route === 'overview'");
  const statusIdx = tickBody.indexOf('refreshStatus({ silent: true })');
  assert.ok(statusIdx !== -1, 'tick 应无条件刷新顶栏状态');
  assert.ok(overviewIdx === -1 || statusIdx < overviewIdx || !/if\s*\(route === 'overview'\)\s*\{[\s\S]*refreshStatus/.test(tickBody), '顶栏刷新不得只存在于 overview 分支');
  assert.match(statusSrc, /title/, '状态应携带 title');
  assert.match(statusSrc, /aria-label/, '状态应携带 aria-label');
  assert.match(statusSrc, /gateway\?\.listenPort|gateway\.listenPort/, '端口应读配置');

  // 移动端不再整块隐藏状态文字，而是收敛为圆点且保留可访问文本
  assert.match(css, /\.status-value\s*\{[^}]*font-size:\s*0/, '移动端状态应保留圆点（font-size:0 隐藏文字）');
  const mobileStatusBlocks = css.match(/@media[^{]*\{[\s\S]*?\.status-value\s*\{[^}]*\}/g) || [];
  assert.ok(mobileStatusBlocks.length > 0);
  assert.ok(!/\.status-value\s*\{\s*display:\s*none/.test(css), '不得再用 display:none 整体隐藏 .status-value');

  // loading 按钮旋转器不透明
  const loadingRule = sliceBetween(css, '.btn.is-loading::after {', '}');
  assert.ok(!/currentColor/.test(loadingRule), 'is-loading 旋转器不能用被置为 transparent 的 currentColor');

  // 日志面板背景恢复深色 token，且不再位于白卡片分组
  assert.ok(!/\.apps-panel,\s*\.logs-panel/.test(css), 'logs-panel 不得留在白卡片背景分组');
  const logsPanelRules = css.match(/\.logs-panel\s*\{[^}]*\}/g) || [];
  assert.ok(logsPanelRules.some((r) => /background:\s*var\(--logs-bg/.test(r)), 'logs-panel 应使用 --logs-bg');
  assert.ok(logsPanelRules.some((r) => /border-color:\s*var\(--logs-bg|border:\s*1px solid var\(--logs-bg/.test(r)), 'logs-panel 边框应随日志底色');

  // 每个主题都定义日志专用对比色 token，日志状态色改用 token
  for (const token of ['--logs-muted', '--logs-warn', '--logs-error', '--logs-step', '--logs-marker', '--logs-empty', '--logs-strong']) {
    const defs = themeCss.match(new RegExp(`${token}\\s*:`, 'g')) || [];
    assert.ok(defs.length >= 6, `theme.css 应为六个主题定义 ${token}`);
  }
  assert.match(css, /#logs[^{]*li\.warn\s*\{[^}]*var\(--logs-warn/, '日志 warn 色应走 token');
  assert.match(css, /#logs[^{]*li\.error\s*\{[^}]*var\(--logs-error/, '日志 error 色应走 token');
  assert.match(css, /#logs[^{]*\.log-meta[^{]*\{[^}]*var\(--logs-muted/, '日志 meta 色应走 token');
  assert.match(css, /#logs[^{]*\.step\s*\{[^}]*var\(--logs-step/, '日志 step 色应走 token');

  // 待处理条可访问性与新增错误/重试节点
  assert.match(html, /id="pending-banner"[^>]*role="status"[^>]*aria-live="polite"/, '待处理条应 aria-live');
  assert.ok(html.includes('id="pending-cname-action"'), '应有独立 CNAME 修复入口');
  assert.ok(html.includes('id="health-error"') && html.includes('id="health-retry"'), '健康区应有错误态与重试按钮');
  assert.ok(html.includes('id="batch-clear-hidden"'), '批量栏应有移除隐藏项按钮');
  assert.ok(html.includes('id="app-target-error"') && html.includes('id="app-custom-domain-error"') && html.includes('id="app-path-prefix-error"'), '表单应有行内错误节点');
});

// ============================ 甲：摘要/健康度/待处理条 ============================

function mockSummary(overrides = {}) {
  return {
    summary: {
      esaPanelDomains: 2,
      lucky: { ok: true },
      esaCdnCertificate: true,
      luckyDdnsNasTask: true,
      alerts: { active: 0 },
      certs: { worstDaysLeft: 20, level: 'ok' },
      ...overrides,
    },
  };
}

test('甲-健康度：待检测应用不计入健康率分母、证书未知/过期文案、numFlash 仅变化时触发、错误态与重试', async () => {
  const env = createEnv();
  try {
    const dir = copyJs('summary');
    const summary = await import(pathToFileURL(path.join(dir, 'summary.js')).href);
    const { api } = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    const { state } = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const { escapeHtml } = await import(pathToFileURL(path.join(dir, 'ui.js')).href);
    assert.equal(typeof escapeHtml, 'function');

    const big = env.ensure('health-rate');
    const bigParent = env.makeEl('div');
    big.parentElement = bigParent;
    const suffix = env.ensure('health-rate-suffix');
    const metricApps = env.ensure('health-metric-apps');
    const metricCert = env.ensure('health-metric-cert');
    const healthError = env.ensure('health-error');
    const healthErrorText = env.ensure('health-error-text');
    const healthRetry = env.ensure('health-retry');
    const banner = env.ensure('pending-banner');
    const bannerText = env.ensure('pending-banner-text');
    const bannerAction = env.ensure('pending-banner-action');
    const cnameAction = env.ensure('pending-cname-action');

    let flashAdds = 0;
    const origAdd = big.classList.add;
    big.classList.add = (...names) => {
      if (names.includes('num-flash')) flashAdds += 1;
      origAdd(...names);
    };

    state.config = {
      esa: { rootDomain: 'example.com' },
      apps: [
        { id: 'a', name: 'A', status: 'live' },
        { id: 'b', name: 'B', status: 'failed', lastError: '502' },
        { id: 'c', name: 'C', status: 'pending' },
      ],
    };
    api.fetchSummary = async () => mockSummary({ certs: { worstDaysLeft: 20, level: 'ok' } });
    api.fetchEsaCnameDiagnostics = async () => ({ items: [] });

    await summary.refreshSummary();
    assert.equal(big.textContent, '50', '健康率分母应只计已探测（live+failed+building）');
    assert.match(suffix.textContent, /1\/2 应用已就绪/);
    assert.match(suffix.textContent, /1 个待检测/);
    assert.ok(bigParent.classList.contains('danger'), '50% 应标 danger');
    assert.match(metricApps.textContent, /3/);
    assert.ok(healthError.hidden, '成功时应隐藏错误态');
    const flashesAfterFirst = flashAdds;

    await summary.refreshSummary();
    assert.equal(flashAdds, flashesAfterFirst, '数字未变化不得再次闪烁');

    state.config.apps[0].status = 'failed';
    await summary.refreshSummary();
    assert.equal(big.textContent, '0');
    assert.ok(flashAdds > flashesAfterFirst, '数字变化时应闪烁');

    // 全 pending：显示 — 且提示待检测
    state.config.apps = [{ id: 'p1', name: 'P1', status: 'pending' }];
    await summary.refreshSummary();
    assert.equal(big.textContent, '—');
    assert.match(suffix.textContent, /待检测/);

    // 证书 unknown 与负天数
    api.fetchSummary = async () => mockSummary({ certs: { worstDaysLeft: null, level: 'unknown' } });
    await summary.refreshSummary();
    assert.equal(metricCert.textContent, '未知');
    assert.ok(metricCert.classList.contains('muted'));
    api.fetchSummary = async () => mockSummary({ certs: { worstDaysLeft: -3, level: 'critical' } });
    await summary.refreshSummary();
    assert.match(metricCert.textContent, /已过期\s*3\s*天/);
    assert.ok(metricCert.classList.contains('danger'));

    // 摘要失败：错误态 + 重试按钮；恢复后隐藏
    api.fetchSummary = async () => {
      throw new Error('boom');
    };
    await summary.refreshSummary();
    assert.equal(healthError.hidden, false, '摘要失败应显示错误态');
    assert.match(healthErrorText.textContent, /摘要加载失败：boom/);
    assert.equal(big.textContent, '—');
    api.fetchSummary = async () => mockSummary();
    await summary.refreshSummary();
    assert.equal(healthError.hidden, true, '恢复后应隐藏错误态');

    // 待处理条：应用异常 + 诊断失败 + CNAME 缺失 + 修复失败 同时存在时给出分项计数且主按钮与最高优先级一致
    state.config.apps = [{ id: 'a', name: 'A', status: 'failed', lastError: '502' }];
    summary.setFailedItems([{ appId: 'a', domain: 'a.cdn.example.com', error: 'timeout' }]);
    api.fetchSummary = async () => mockSummary();
    api.fetchEsaCnameDiagnostics = async () => ({ items: [{ appId: 'b', name: 'B', prefix: 'b', fixable: true }] });
    await summary.refreshSummary();
    assert.equal(banner.hidden, false);
    assert.match(bannerText.innerHTML, /应用异常\s*1/);
    assert.match(bannerText.innerHTML, /CNAME 缺失\s*1/);
    assert.match(bannerText.innerHTML, /修复失败\s*1/);
    assert.equal(bannerAction.dataset.mode, 'view-apps', '有应用异常时主按钮应查看应用');
    assert.equal(cnameAction.hidden, false);
    assert.match(cnameAction.innerHTML, /一键修复/);

    // 诊断失败：可见失败说明，不再静默清空
    summary.clearFailedItems();
    state.config.apps = [];
    api.fetchEsaCnameDiagnostics = async () => {
      throw new Error('diagnose down');
    };
    await summary.refreshSummary();
    assert.equal(banner.hidden, false, '诊断失败时待处理条应可见');
    assert.match(bannerText.innerHTML, /CNAME 诊断暂不可用/);
    assert.match(bannerText.innerHTML, /diagnose down/);
    assert.equal(bannerAction.dataset.mode, 'refresh-summary');
  } finally {
    env.restore();
  }
});

test('甲-性能与摘要静态：refreshPerf 使用 API 封装、加载/错误/重试态、main 绑定重试与日志诊断入口', () => {
  const mainSrc = readPublic('js/main.js');
  const apiSrc = readPublic('js/api.js');
  assert.match(apiSrc, /fetchHealthHistory\s*:/, 'api.js 应提供 fetchHealthHistory');
  const perfRegion = mainSrc.slice(mainSrc.indexOf('async function refreshPerf()'));
  assert.notEqual(mainSrc.indexOf('async function refreshPerf()'), -1);
  assert.match(perfRegion, /api\.fetchHealthHistory\(\)/, 'refreshPerf 应通过 api.fetchHealthHistory 请求历史');
  assert.match(perfRegion, /加载中/, '首次加载应展示加载态');
  assert.match(perfRegion, /性能历史加载失败/, '失败应展示错误态');
  assert.match(perfRegion, /perf-retry/, '错误态应带重试按钮');
  assert.match(perfRegion, /refreshIcons\(\)/, '错误/加载态应刷新图标');
  assert.match(mainSrc, /health-retry/, 'main 应绑定健康区重试');
  assert.match(mainSrc, /perf-retry/, 'main 应绑定性能图重试');
  assert.match(mainSrc, /refresh-summary/, '待处理条主按钮应支持 refresh-summary 模式');
  assert.match(mainSrc, /pending-cname-action/, 'main 应绑定独立 CNAME 修复入口');
});

// ============================ 乙：重测反馈 ============================

test('乙-重测：卡片按钮进入检测中并轮询状态、toast 用应用名、批量汇总成功失败、分组分别统计', async () => {
  const env = createEnv();
  try {
    const dir = copyJs('apps-recheck');
    const apps = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const { api } = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    const { state } = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    assert.equal(typeof apps.recheckApp, 'function');

    state.config = {
      esa: { rootDomain: 'example.com' },
      apps: [
        { id: 'uuid-1111', name: '博客', prefix: 'blog', target: '10.0.0.1:80', group: '工具', status: 'failed', lastError: 'old' },
        { id: 'uuid-2222', name: '影音', prefix: 'media', target: '10.0.0.2:80', group: '影音', status: 'building' },
        { id: 'uuid-3333', name: '待同步', prefix: 'sync', target: '10.0.0.3:80', group: '影音', status: 'pending' },
      ],
    };
    const grid = env.ensure('app-cards');
    const toastStack = env.ensure('toast-stack');
    const logs = env.ensure('logs');
    env.ensure('app-group-filter').value = '';

    apps.renderApps();
    assert.ok(grid.innerHTML.includes('已就绪 0 · 异常 0 · 检测中 1 · 待同步 1'), '分组统计应把 building/pending 单列');
    assert.ok(grid.innerHTML.includes('已就绪 0 · 异常 1'), '仅 failed 计入异常');

    let resolvePoll;
    const polled = [];
    api.appRecheck = async () => ({ ok: true, message: '已重新探测' });
    const fetchStatuses = async () => {
      polled.push(1);
      if (polled.length === 1) {
        return new Promise((resolve) => {
          resolvePoll = resolve;
        });
      }
      return { items: [{ id: 'uuid-1111', status: 'live', lastError: '', lastCheckedAt: '2026-12-22T00:00:00Z' }] };
    };
    const p = apps.recheckApp('uuid-1111', { sleep: async () => {}, pollIntervalMs: 1, maxPollMs: 1000, fetchStatuses });
    await waitFor(() => polled.length === 1);
    assert.match(grid.innerHTML, /data-card-action="retest"[^>]*disabled/, '重测期间按钮应禁用');
    assert.ok(grid.innerHTML.includes('检测中'), '重测期间按钮应显示检测中');
    resolvePoll({ items: [{ id: 'uuid-1111', status: 'building', lastError: '', lastCheckedAt: '' }] });
    await p;
    const blog = state.config.apps.find((a) => a.id === 'uuid-1111');
    assert.equal(blog.status, 'live', '轮询后应写回 live 状态');
    assert.ok(!grid.innerHTML.includes('data-card-action="retest" title="重新探测 cdn 可达性"><i data-lucide="loader-circle"'), '完成后恢复按钮');
    const toastHtml = toastStack.innerHTML;
    assert.ok(toastHtml.includes('博客'), 'toast 应显示应用名');
    assert.ok(!toastHtml.includes('uuid-1111'), 'toast 不应显示 UUID');
    assert.ok(logs.textContent.includes('博客'));

    // 失败响应：不进入 building，toast 展示原因并用名称
    env.ensure('toast-stack').innerHTML = '';
    api.appRecheck = async () => ({ ok: false, error: '应用未启用 ESA 加速或缺少探测域名，无法重新探测' });
    const failRes = await apps.recheckApp('uuid-1111', { sleep: async () => {}, pollIntervalMs: 1, maxPollMs: 100 });
    assert.equal(failRes.ok, false);
    assert.match(toastStack.innerHTML, /博客/);
    assert.match(toastStack.innerHTML, /未启用 ESA/);
    assert.equal(state.config.apps.find((a) => a.id === 'uuid-1111').status, 'live', '失败响应不得改状态为 building');

    // 批量重测：成功项轮询、失败项直接记录
    env.ensure('toast-stack').innerHTML = '';
    state.config.apps[1].status = 'failed';
    state.config.apps[2].status = 'pending';
    apps.setAppSelected('uuid-1111', true);
    apps.setAppSelected('uuid-2222', true);
    let batchPoll = 0;
    api.appRecheckBatch = async () => ({
      ok: true,
      items: [
        { appId: 'uuid-1111', ok: true, message: '已重新探测' },
        { appId: 'uuid-2222', ok: false, error: '未启用 ESA' },
      ],
      message: '批量重新探测完成：成功 1，失败 1',
    });
    const batchFetch = async () => {
      batchPoll += 1;
      return { items: [{ id: 'uuid-1111', status: 'live', lastError: '', lastCheckedAt: '2026-12-22T00:00:01Z' }] };
    };
    await apps.batchRecheckSelected({ sleep: async () => {}, pollIntervalMs: 1, maxPollMs: 1000, fetchStatuses: batchFetch });
    assert.ok(batchPoll >= 1, '批量成功项也应轮询状态');
    assert.equal(state.config.apps[0].status, 'live');
    assert.equal(state.config.apps[1].status, 'failed', '批量接口返回失败的应用不得置为 building');
    assert.match(toastStack.innerHTML, /博客/);
    assert.match(toastStack.innerHTML, /影音/);
    assert.match(toastStack.innerHTML, /成功\s*1/);
    assert.match(toastStack.innerHTML, /失败\s*1/);
    assert.ok(!toastStack.innerHTML.includes('uuid-'), '批量 toast 不应出现 UUID');

    // 静态接线：卡片重试走 recheckApp，api 暴露状态接口
    const mainSrc = readPublic('js/main.js');
    assert.match(mainSrc, /action === 'retest'[\s\S]{0,300}recheckApp\s*\(/, '卡片重试应调用 recheckApp');
    assert.ok(!mainSrc.includes('已重新探测：${id}'), '不得再用 UUID 拼 toast');
    assert.match(readPublic('js/api.js'), /fetchAppStatuses\s*:/, 'api.js 应提供 fetchAppStatuses');
  } finally {
    env.restore();
  }
});

test('乙-重测静态：状态轮询有上限与可注入定时，按钮样式含检测中', () => {
  const appsSrc = readPublic('js/apps.js');
  assert.match(appsSrc, /fetchAppStatuses/, '应查询 /api/apps/status');
  assert.match(appsSrc, /maxPollMs/, '轮询应有超时上限');
  assert.match(appsSrc, /recheckingAppIds|recheckingIds/, '应有重测中标记');
  const css = readPublic('style.css');
  assert.match(css, /\.app-card-retest[^{]*\[disabled\]|\.app-card-retest:disabled/, '重测按钮禁用态应有样式');
});

// ============================ 乙：表单校验 ============================

function setupAppsFormEnv(env) {
  const fields = ['app-name', 'app-prefix', 'app-target', 'app-group', 'app-custom-domain', 'app-path-prefix'];
  for (const id of fields) env.ensure(id).value = '';
  for (const id of ['app-lucky-enabled', 'app-esa-enabled', 'app-web-auth']) env.ensure(id).checked = false;
  env.ensure('app-form').addEventListener = () => {};
  env.ensure('app-form')._reset = null;
  for (const id of ['app-prefix-error', 'app-target-error', 'app-custom-domain-error', 'app-path-prefix-error']) {
    const el = env.ensure(id);
    el.hidden = true;
    el.textContent = '';
  }
  env.ensure('app-group-filter').value = '';
  env.ensure('app-search').value = '';
  return fields;
}

test('乙-表单校验：非法输入写行内错误 + aria-invalid + toast + 聚焦首个错误字段，输入与编辑态保留', async () => {
  const env = createEnv();
  try {
    const dir = copyJs('apps-form');
    const apps = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const { api } = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    const { state } = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    setupAppsFormEnv(env);
    state.config = { esa: { rootDomain: 'example.com' }, features: {}, apps: [{ id: 'x1', name: 'X', prefix: 'blog', target: '10.0.0.1:80', group: '', luckyEnabled: false, esaEnabled: false, webAuth: false, customDomain: '', pathPrefix: '' }] };
    let saveCalls = 0;
    api.saveConfig = async () => {
      saveCalls += 1;
      return { ok: true, config: state.config };
    };
    const toastStack = env.ensure('toast-stack');
    const prefixInput = env.ensure('app-prefix');
    const targetInput = env.ensure('app-target');
    const prefixErr = env.ensure('app-prefix-error');
    const targetErr = env.ensure('app-target-error');
    const customInput = env.ensure('app-custom-domain');
    const customErr = env.ensure('app-custom-domain-error');
    const pathInput = env.ensure('app-path-prefix');
    const pathErr = env.ensure('app-path-prefix-error');
    // 高级设置折叠时，聚焦并展示行内错误前应先展开所在 details
    const advanced = env.ensure('app-advanced');
    advanced.tagName = 'DETAILS';
    advanced.open = false;
    customInput.parentElement = advanced;
    pathInput.parentElement = advanced;
    const submit = () => apps.addOrUpdateApp({ preventDefault() {} });

    // 1) 空目标 + 空前缀/自定义域名
    await submit();
    assert.equal(saveCalls, 0);
    assert.equal(targetErr.hidden, false);
    assert.ok(targetErr.textContent.length > 0);
    assert.equal(prefixErr.hidden, false);
    assert.equal(targetInput.getAttribute('aria-invalid'), 'true');
    assert.equal(prefixInput.getAttribute('aria-invalid'), 'true');
    assert.ok(prefixInput.focusCalls > 0 || targetInput.focusCalls > 0, '应聚焦首个错误字段');
    assert.ok(toastStack.innerHTML.includes('不能为空'), '应显示 toast');

    // 2) 非法前缀
    env.ensure('toast-stack').innerHTML = '';
    prefixInput.value = 'bad_prefix';
    targetInput.value = '10.0.0.2:80';
    await submit();
    assert.equal(saveCalls, 0);
    assert.match(prefixErr.textContent, /域名前缀格式错误/);
    assert.equal(prefixErr.hidden, false);
    assert.equal(prefixInput.getAttribute('aria-invalid'), 'true');
    assert.equal(prefixInput.value, 'bad_prefix', '非法输入不得清空');
    assert.ok(prefixInput.focusCalls > 0, '应聚焦前缀输入框');
    assert.ok(toastStack.innerHTML.includes('域名前缀格式错误'));

    // 3) 自定义域名非法与冲突
    prefixInput.value = 'good';
    customInput.value = '*.bad.example';
    await submit();
    assert.match(customErr.textContent, /自定义域名格式错误/);
    assert.equal(customInput.getAttribute('aria-invalid'), 'true');
    assert.equal(customInput.value, '*.bad.example');
    assert.ok(customInput.focusCalls > 0, '应聚焦自定义域名输入框');
    assert.equal(advanced.open, true, '应展开高级设置以显示自定义域名错误');
    advanced.open = false;
    customInput.value = 'blog.cdn.example.com';
    env.ensure('app-name').value = 'X2';
    await submit();
    assert.equal(saveCalls, 0);
    assert.match(customErr.textContent, /与现有应用冲突/);
    assert.equal(customErr.getAttribute('aria-invalid'), null);
    assert.equal(customInput.getAttribute('aria-invalid'), 'true');
    // 3b) 前缀重复
    customInput.value = '';
    prefixInput.value = 'blog';
    await submit();
    assert.equal(saveCalls, 0);
    assert.equal(customErr.hidden, true, '上一次错误应清除');
    assert.equal(customInput.getAttribute('aria-invalid'), null);
    assert.match(prefixErr.textContent, /已存在/);
    assert.equal(prefixErr.hidden, false);

    // 4) 路径前缀非法（开启门控时仍走校验）
    prefixInput.value = 'newp';
    customInput.value = '';
    env.ensure('app-path-prefix').disabled = false;
    pathInput.value = 'bad-path';
    advanced.open = false;
    await submit();
    assert.equal(saveCalls, 0);
    assert.match(pathErr.textContent, /路径前缀格式错误/);
    assert.equal(pathInput.getAttribute('aria-invalid'), 'true');
    assert.equal(advanced.open, true, '应展开高级设置以显示路径前缀错误');
    assert.equal(toastStack.innerHTML.includes('路径前缀格式错误'), true);

    // 5) 编辑态保持且清空提示恢复
    state.editingId = 'x1';
    prefixInput.value = 'bad_edit';
    await submit();
    assert.equal(state.editingId, 'x1', '校验失败应保留编辑态');
    assert.match(prefixErr.textContent, /域名前缀格式错误/);
    apps.editApp('x1');
    assert.equal(prefixErr.hidden, true);
    assert.equal(prefixInput.getAttribute('aria-invalid'), null);
    assert.equal(targetInput.getAttribute('aria-invalid'), null);
  } finally {
    env.restore();
  }
});

// ============================ 乙：批量选择 ============================

test('乙-批量选择：卡片高亮、全选排除折叠分组、隐藏选中提示与移除、批量删除确认列名与隐藏数', async () => {
  const env = createEnv();
  try {
    const dir = copyJs('apps-batch');
    const apps = await import(pathToFileURL(path.join(dir, 'apps.js')).href);
    const { api } = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    const { state } = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const confirm = ensureConfirmModal(env);
    state.config = {
      esa: { rootDomain: 'example.com' },
      apps: [
        { id: 'a', name: '甲应用', prefix: 'a', target: '10.0.0.1:80', group: '工具', status: 'live' },
        { id: 'b', name: '乙应用', prefix: 'b', target: '10.0.0.2:80', group: '影音', status: 'failed' },
        { id: 'c', name: '丙应用', prefix: 'c', target: '10.0.0.3:80', group: '工具', status: 'pending' },
        { id: 'd', name: '丁应用', prefix: 'd', target: '10.0.0.4:80', group: '', status: 'live' },
      ],
    };
    const grid = env.ensure('app-cards');
    const countEl = env.ensure('app-batch-count');
    const selectAll = env.ensure('app-select-all');
    const clearHidden = env.ensure('batch-clear-hidden');
    const groupFilter = env.ensure('app-group-filter');
    env.ensure('app-search').value = '';
    env.ensure('batch-patch-field').value = 'group';

    apps.renderApps();
    assert.ok(!grid.innerHTML.includes('is-selected'));
    apps.setAppSelected('a', true);
    assert.ok(/class="app-card[^"]*is-selected[^"]*" data-app-id="a"/.test(grid.innerHTML), '选中卡片应高亮');
    assert.ok(countEl.textContent.includes('已选 1 个应用'));
    assert.equal(clearHidden.hidden, true, '无隐藏选中时不显示移除按钮');
    apps.setAppSelected('a', false);
    assert.equal(countEl.textContent, '已选 0 个应用');

    // 折叠「工具」分组后全选只选可见且展开的应用
    apps.toggleGroupCollapsed('工具');
    apps.setVisibleAppsSelection(true);
    assert.ok(!/class="app-card[^"]*is-selected[^"]*" data-app-id="a"/.test(grid.innerHTML), '折叠分组不应被全选');
    assert.ok(/class="app-card[^"]*is-selected[^"]*" data-app-id="b"/.test(grid.innerHTML), '展开分组的可见应用应被选中');
    assert.match(countEl.textContent, /已选 2 个应用/);
    assert.equal(selectAll.checked, true, '可选项已全部选中');
    assert.equal(selectAll.indeterminate, false);
    // 展开并全选
    apps.toggleGroupCollapsed('工具');
    apps.setVisibleAppsSelection(true);
    assert.match(countEl.textContent, /已选 4 个应用/);
    assert.equal(selectAll.checked, true);
    assert.equal(clearHidden.hidden, true);

    // 分组筛选后，隐藏选中项计数并提示
    groupFilter.value = '工具';
    apps.renderApps();
    assert.match(countEl.textContent, /已选 4 个应用/);
    assert.match(countEl.textContent, /2 个在当前筛选或折叠分组外/);
    assert.equal(clearHidden.hidden, false);
    assert.equal(selectAll.checked, true, '当前筛选内可选项已全选');
    assert.equal(selectAll.indeterminate, false);

    // 批量删除确认文案：列出名称、总数与隐藏数；取消不删除
    let deleteCalls = 0;
    api.batchDeleteDryRun = async () => {
      deleteCalls += 1;
      return { ok: true, items: [], summary: {}, confirmToken: 't' };
    };
    const pending = apps.batchDeleteSelected();
    await waitFor(() => !confirm.modal.classList.contains('hidden'));
    const msg = confirm.body.textContent;
    assert.match(msg, /甲应用/);
    assert.match(msg, /乙应用/);
    assert.match(msg, /丙应用/);
    assert.match(msg, /丁应用/);
    assert.match(msg, /4 个应用/);
    assert.match(msg, /2 个.*(筛选|折叠)/, '确认文案应提示隐藏选中数');
    confirm.cancel.click();
    await pending;
    assert.equal(deleteCalls, 0, '取消后不得调用 dryRun');

    // 移除隐藏项
    assert.equal(typeof apps.clearHiddenSelectedApps, 'function', '应导出 clearHiddenSelectedApps');
    apps.clearHiddenSelectedApps();
    assert.match(countEl.textContent, /已选 2 个应用/);
    assert.equal(clearHidden.hidden, true);
    assert.ok(!countEl.textContent.includes('筛选或折叠'));
  } finally {
    env.restore();
  }
});

test('乙-批量静态：卡片选中样式、隐藏项按钮与 main 绑定', () => {
  const css = readPublic('style.css');
  assert.match(css, /\.app-card\.is-selected\s*\{/, '应有卡片选中高亮样式');
  const mainSrc = readPublic('js/main.js');
  assert.match(mainSrc, /batch-clear-hidden/, 'main 应绑定移除隐藏项按钮');
  assert.match(mainSrc, /clearHiddenSelectedApps/, 'main 应调用 clearHiddenSelectedApps');
});

// ============================ 乙：弹窗键盘与删除 ESA ============================

test('乙-弹窗：Enter 仅在确认按钮触发、Tab 焦点陷阱、Esc 关闭并归还焦点、复选框/取消上 Enter 不确认', async () => {
  const env = createEnv();
  try {
    const dir = copyJs('ui-dialog');
    const ui = await import(pathToFileURL(path.join(dir, 'ui.js')).href);
    const confirm = ensureConfirmModal(env);
    const trigger = env.makeEl('button', 'trigger');
    env.document.body.appendChild(trigger);
    trigger.focus();
    assert.equal(env.document.activeElement, trigger);

    const p = ui.confirmDialog({ title: '删除', message: '确认？', danger: true });
    await flush();
    assert.equal(env.document.activeElement, confirm.ok, '打开后应聚焦确认按钮');
    let settled = false;
    p.then(() => {
      settled = true;
    });

    env.document.dispatchEvent({ type: 'keydown', key: 'Enter', target: confirm.cancel, preventDefault() {} });
    await flush();
    assert.equal(settled, false, '焦点在取消按钮时 Enter 不得确认');

    let prevented = false;
    env.document.dispatchEvent({ type: 'keydown', key: 'Tab', target: confirm.ok, preventDefault() { prevented = true; } });
    assert.equal(prevented, true, 'Tab 应被焦点陷阱接管');
    assert.equal(env.document.activeElement, confirm.close, '最后一个可聚焦元素 Tab 后应回到首个');

    env.document.dispatchEvent({ type: 'keydown', key: 'Escape', target: confirm.ok, preventDefault() {} });
    assert.equal(await p, null);
    assert.equal(env.document.activeElement, trigger, '关闭后应归还焦点');

    // checkbox 模式：复选框上按 Enter 不确认；点确认返回勾选值
    const p2 = ui.confirmDialog({ title: '删除', message: '确认？', checkbox: { label: '同时删除 CNAME', checked: false } });
    await flush();
    const checkbox = env.created.filter((el) => el.type === 'checkbox').pop();
    assert.ok(checkbox, '应渲染复选框');
    checkbox.checked = true;
    let settled2 = false;
    p2.then(() => {
      settled2 = true;
    });
    env.document.dispatchEvent({ type: 'keydown', key: 'Enter', target: checkbox, preventDefault() {} });
    await flush();
    assert.equal(settled2, false, '复选框上 Enter 不得确认');
    confirm.ok.click();
    assert.deepEqual(await p2, { confirmed: true, checked: true });
    assert.equal(env.document.activeElement, trigger);

    // 焦点在确认按钮上 Enter 正常确认
    const p3 = ui.confirmDialog({ title: '确认', message: '确定？' });
    await flush();
    env.document.dispatchEvent({ type: 'keydown', key: 'Enter', target: confirm.ok, preventDefault() {} });
    assert.equal(await p3, true);
  } finally {
    env.restore();
  }
});

test('乙-弹窗静态：diff/deploy/confirm 的 Enter 均带焦点守卫，且具备焦点归还/陷阱', () => {
  const uiSrc = readPublic('js/ui.js');
  const diffSrc = readPublic('js/diff-ui.js');
  assert.ok(!/event\.key === 'Enter'\)\s*finish\(true\)/.test(uiSrc), 'confirmDialog 不得无条件 Enter 确认');
  assert.match(uiSrc, /activeElement/, 'ui.js 应记录/归还焦点');
  assert.match(uiSrc, /Tab/, 'ui.js 应处理焦点陷阱');
  assert.ok(!/if\s*\(event\.key === 'Enter'\)\s*finish\(true\)/.test(diffSrc), 'diff 模态不得无条件 Enter 确认');
  assert.match(diffSrc, /Enter[\s\S]{0,160}okBtn/, 'diff 模态 Enter 应限定焦点在确认按钮');
  assert.match(diffSrc, /activeElement/, 'diff 模态应记录/归还焦点');
  assert.match(diffSrc, /Tab/, 'diff 模态应处理焦点陷阱');
  const appsSrc = readPublic('js/apps.js');
  assert.match(appsSrc, /showDeployPlan[\s\S]{0,4000}activeElement/, '部署预演弹窗应归还焦点');
});

test('乙-删除 ESA：取消/Esc/关闭/遮罩均不删除；确认默认仅删 ESA；勾选连带才 purgeDdns=1', async () => {
  const env = createEnv();
  try {
    const dir = copyJs('existing');
    const existing = await import(pathToFileURL(path.join(dir, 'existing.js')).href);
    const confirm = ensureConfirmModal(env);
    await confirmBody(env, confirm);
    const calls = [];
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      calls.push({ url: u, method: (opts.method || 'GET').toUpperCase() });
      if (u.includes('dryRun=1')) {
        return jsonResponse(200, { ok: true, dryRun: true, willRemove: { name: 'app1.cdn.example.com', ddnsSub: 'app1.cdn' } });
      }
      return jsonResponse(200, { ok: true, deleted: true, logs: [] });
    };

    // 1) 取消按钮：中止
    let done = existing.deleteEsaRecord('9001', 'app1.cdn.example.com');
    await waitFor(() => !confirm.modal.classList.contains('hidden'));
    await confirmBody(env, confirm);
    assert.match(confirm.body.textContent, /app1\.cdn\.example\.com/);
    assert.match(confirm.body.textContent, /app1\.cdn/);
    assert.match(confirm.body.textContent, /Lucky DDNS/);
    assert.match(confirm.body.textContent, /CNAME/);
    assert.notEqual(confirm.cancel.textContent, '只删 ESA', '取消位不得再承载删除动作');
    assert.match(confirm.ok.innerHTML, /删除 ESA/);
    confirm.cancel.click();
    await done;
    assert.equal(calls.length, 1, '取消不得调用删除 API');
    assert.ok(calls[0].url.includes('dryRun=1'));

    // 2) Esc 取消
    calls.length = 0;
    done = existing.deleteEsaRecord('9001', 'app1.cdn.example.com');
    await waitFor(() => !confirm.modal.classList.contains('hidden'));
    env.document.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() {} });
    await done;
    assert.equal(calls.length, 1);

    // 3) 默认确认：仅删 ESA（purgeDdns=false）
    calls.length = 0;
    done = existing.deleteEsaRecord('9001', 'app1.cdn.example.com');
    await waitFor(() => !confirm.modal.classList.contains('hidden'));
    await confirmBody(env, confirm);
    confirm.ok.click();
    await done;
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, '/api/esa/record/9001');
    assert.equal(calls[1].url.includes('purgeDdns'), false);

    // 4) 勾选连带删除：purgeDdns=1
    calls.length = 0;
    const before4 = env.created.length;
    done = existing.deleteEsaRecord('9001', 'app1.cdn.example.com');
    await waitFor(() => !confirm.modal.classList.contains('hidden'));
    await confirmBody(env, confirm);
    const checkbox = env.created.slice(before4).filter((el) => el.type === 'checkbox').pop();
    assert.ok(checkbox, '应渲染连带删除复选框');
    assert.match(confirm.body.textContent, /同时删除|连带/, '复选框文案应明确连带含义');
    checkbox.checked = true;
    confirm.ok.click();
    await done;
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, '/api/esa/record/9001?purgeDdns=1');

    // 5) 无 ddnsSub 保持单确认
    calls.length = 0;
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      calls.push({ url: u });
      if (u.includes('dryRun=1')) return jsonResponse(200, { ok: true, dryRun: true, willRemove: { name: 'app1.cdn.example.com' } });
      return jsonResponse(200, { ok: true, deleted: true, logs: [] });
    };
    const before5 = env.created.length;
    done = existing.deleteEsaRecord('9001', 'app1.cdn.example.com');
    await waitFor(() => !confirm.modal.classList.contains('hidden'));
    await confirmBody(env, confirm);
    assert.equal(env.created.slice(before5).filter((el) => el.type === 'checkbox').length, 0, '无 ddnsSub 不应出现连带复选框');
    assert.match(confirm.body.textContent, /确认删除 ESA 加速域名/);
    confirm.cancel.click();
    await done;
    assert.equal(calls.length, 1);
  } finally {
    env.restore();
  }
});

async function confirmBody(env, confirm) {
  // 确保 confirmDialog 已写入 body 文本（body.textContent setter 会清空 children）
  await flush(2);
  return env;
}
