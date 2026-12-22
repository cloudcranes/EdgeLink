// 第二轮对抗审查前端修复（阶段 2，设置区）：
// FE-2 / INTEG-3 鉴权失败记录按真实 schema（time/ip/method/path/reason）渲染并修正文案；
// FE-6 配置导入与 config-restored 后按新 config.alerts 重新渲染告警设置面板（避免旧值覆盖）；
// FE-7 部署后验证超时与后端一致为 5–300 整数，越界前端收敛回显并提示；
// FE-8 SMTP 端口留空按 secure 取 465/587，placeholder 与说明随 TLS 开关同步。
// 纯离线：复制 public/js 到临时目录按 ESM 加载，最小 DOM stub + fetch/api mock；
// 不启动服务、不触网、不读写仓库 data/。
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
      // 临时目录清理失败不影响结论
    }
  }
});

function readPublic(rel) {
  return fs.readFileSync(path.join(PUBLIC, rel), 'utf8').replace(/\r\n/g, '\n');
}

function copyJs(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `edgelink-r2fixf2-${tag}-`));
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

function jsonResponse(status, data) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function flush(n = 6) {
  for (let i = 0; i < n; i += 1) await tick();
}
async function waitFor(predicate, timeoutMs = 3000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor 超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

class TestCustomEvent {
  constructor(type, opts = {}) {
    this.type = type;
    this.detail = opts.detail;
    this.cancelable = opts.cancelable === true;
    this.defaultPrevented = false;
    this.bubbles = opts.bubbles === true;
  }
  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }
  stopPropagation() {}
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

function makeElement(tag = 'div', id = '') {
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
    dataset: {},
    style: {},
    children: [],
    parentElement: null,
    listeners,
    classList,
    attrs,
    _reset: null,
    _querySelector: null,
    _querySelectorAll: null,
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
      if (child && typeof child === 'object') child.parentElement = el;
      el.children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = el.children.indexOf(child);
      if (idx >= 0) el.children.splice(idx, 1);
      if (child && typeof child === 'object') child.parentElement = null;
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
    focus() {},
    select() {},
    reset() {
      if (typeof el._reset === 'function') el._reset();
    },
    closest(selector) {
      const s = String(selector || '').trim();
      if (s.startsWith('[') && s.endsWith(']')) {
        const attr = s.slice(1, -1);
        if (Object.prototype.hasOwnProperty.call(el.attrs, attr)) return el;
        if (attr.startsWith('data-')) {
          const camel = attr
            .slice(5)
            .replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          if (Object.prototype.hasOwnProperty.call(el.dataset, camel)) return el;
        }
      }
      return null;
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
    offsetHeight: 0,
    offsetWidth: 0,
  };
  Object.defineProperty(el, 'className', {
    enumerable: true,
    get: () => classList.toString(),
    set: (v) => classList.setFromString(v),
  });
  Object.defineProperty(el, 'textContent', {
    enumerable: true,
    get: () => (el.children.length ? el.children.map((c) => c.textContent ?? '').join('') : textContentValue),
    set: (v) => {
      textContentValue = String(v ?? '');
      el.children = [];
    },
  });
  Object.defineProperty(el, 'innerHTML', {
    enumerable: true,
    get: () =>
      el.children.length
        ? el.children
            .map((c) => (typeof c.innerHTML === 'string' && c.innerHTML ? c.innerHTML : c.textContent ?? ''))
            .join('')
        : innerHTMLValue,
    set: (v) => {
      innerHTMLValue = String(v ?? '');
      el.children = [];
    },
  });
  Object.defineProperty(el, 'firstElementChild', {
    enumerable: true,
    get: () => el.children[0] || null,
  });
  Object.defineProperty(el, 'lastElementChild', {
    enumerable: true,
    get: () => el.children[el.children.length - 1] || null,
  });
  return el;
}

function createDomHarness({ readyState = 'complete', nullIds = [] } = {}) {
  const elements = new Map();
  const created = [];
  const docListeners = new Map();
  const winListeners = new Map();
  const getEl = (id) => {
    if (nullIds.includes(id)) return null;
    if (!elements.has(id)) elements.set(id, makeElement('div', id));
    return elements.get(id);
  };
  const ensure = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement('div', id));
    return elements.get(id);
  };
  const body = makeElement('body', 'body');
  const documentStub = {
    readyState,
    hidden: false,
    documentElement: makeElement('html', 'html'),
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
    dispatchEvent(event) {
      const ev = event || {};
      if (typeof ev.preventDefault !== 'function') {
        ev.preventDefault = () => {
          ev.defaultPrevented = true;
        };
      }
      if (typeof ev.stopPropagation !== 'function') ev.stopPropagation = () => {};
      ev.target = ev.target || documentStub;
      for (const fn of [...(docListeners.get(ev.type) || [])]) fn(ev);
      return true;
    },
    getElementById: (id) => getEl(id),
    querySelector(selector) {
      if (typeof documentStub._querySelector === 'function') return documentStub._querySelector(selector);
      return null;
    },
    querySelectorAll(selector) {
      if (typeof documentStub._querySelectorAll === 'function') return documentStub._querySelectorAll(selector);
      return [];
    },
    createElement(tag) {
      const el = makeElement(tag);
      created.push(el);
      return el;
    },
    createTextNode(text) {
      return { nodeType: 3, textContent: String(text ?? ''), parentNode: null, remove() {} };
    },
    execCommand: () => true,
  };
  const locationStub = {
    hash: '',
    href: 'http://localhost/',
    pathname: '/',
    origin: 'http://localhost',
    reload() {},
  };
  const windowStub = {
    lucide: { createIcons() {} },
    document: documentStub,
    location: locationStub,
    isSecureContext: false,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      winListeners.set(type, (winListeners.get(type) || []).filter((f) => f !== fn));
    },
    dispatchEvent(event) {
      const ev = event || {};
      for (const fn of [...(winListeners.get(ev.type) || [])]) fn(ev);
      return true;
    },
    setTimeout() {
      return 0;
    },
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
  stubGlobal('CustomEvent', TestCustomEvent);
  stubGlobal('window', windowStub);
  stubGlobal('document', documentStub);
  stubGlobal('sessionStorage', storage());
  stubGlobal('localStorage', storage());
  stubGlobal('location', locationStub);
  stubGlobal('navigator', { clipboard: { writeText: async () => {} } });
  stubGlobal('requestAnimationFrame', (fn) => {
    if (typeof fn === 'function') fn();
    return 0;
  });
  stubGlobal('cancelAnimationFrame', () => {});
  return {
    document: documentStub,
    window: windowStub,
    location: locationStub,
    created,
    getElement: getEl,
    ensure,
    restore() {
      for (const restore of restorers.reverse()) restore();
    },
  };
}

function sampleConfig(overrides = {}) {
  const base = {
    lucky: {
      baseUrl: 'http://127.0.0.1:16601',
      pathPrefix: '',
      openToken: 'tok',
      account: '',
      password: '',
      basicAuth: { enabled: false, users: [] },
      ddnsTasks: { ipv6: 'T_IPV6', esa: 'T_ESA', other: '' },
    },
    esa: {
      accessKeyId: 'ak',
      accessKeySecret: 'sk',
      siteName: 'example.test',
      siteId: '123',
      rootDomain: 'example.test',
    },
    gateway: {
      listenIp: '::',
      listenPort: 8443,
      originScheme: 'http',
      originHttpPort: 8000,
      enableTls: false,
      originVerify: false,
      originReadTimeout: 30,
    },
    panel: { token: '', theme: 'brutal-sun', tokens: [] },
    notifications: { enabled: false, cooldownSec: 300, allowPrivateTargets: false, channels: [] },
    certs: { warnDays: 30, criticalDays: 7 },
    alerts: { enabled: true, failThreshold: 2, renotifyMin: 30, maxReminders: 3, escalateAfterMin: 60, maintenanceWindows: [] },
    scheduler: {
      enabled: true,
      healthIntervalSec: 120,
      auditIntervalSec: 900,
      certIntervalSec: 86400,
      autoHeal: false,
      autoHealCooldownSec: 600,
      maxHealPerRun: 3,
      backupIntervalSec: 86400,
    },
    backup: {
      keepCopies: 7,
      encrypt: false,
      remote: {
        enabled: false,
        type: 'webdav',
        url: '',
        username: '',
        password: '',
        bucket: '',
        region: '',
        endpoint: '',
        accessKeyId: '',
        accessKeySecret: '',
        pathPrefix: '',
        allowPrivateTargets: false,
      },
    },
    deploy: { autoRollback: false, verifyTimeoutSec: 60 },
    apps: [],
    features: { luckyLocationPath: false },
  };
  return { ...base, ...overrides };
}

// 为 showDiffModal 准备 DOM stub（与 r2-feat-front-a 测试同法）。
function installDiffModal(env) {
  const modal = env.ensure('diff-modal');
  modal.classList.add('hidden');
  env.ensure('diff-modal-title');
  const body = env.ensure('diff-modal-body');
  env.ensure('diff-modal-options');
  const ok = env.ensure('diff-modal-ok');
  const cancel = env.ensure('diff-modal-cancel');
  const close = env.ensure('diff-modal-close');
  body._querySelectorAll = () => [];
  return { modal, body, ok, cancel, close };
}

function summaryPayload() {
  return {
    ok: true,
    summary: {
      lucky: { ok: true },
      esaPanelDomains: 0,
      esaCdnCertificate: false,
      luckyNasSsl: false,
      luckyDdnsNasTask: false,
    },
  };
}

// ============================================================
// FE-2 / INTEG-3：最近鉴权失败记录
// ============================================================

test('FE-2/INTEG-3 index.html 与 settings.js：鉴权失败记录文案、真实五字段渲染、转义、占位与加载/空/错态', async () => {
  const html = readPublic('index.html');
  assert.ok(html.includes('最近鉴权失败'), 'index.html 标题应为「最近鉴权失败」');
  assert.ok(html.includes('暂无鉴权失败记录'), 'index.html 空态应为「暂无鉴权失败记录」');
  assert.ok(!html.includes('最近外送失败'), '不应再使用「最近外送失败」文案');
  assert.ok(!html.includes('暂无外送失败记录'), '不应再使用「暂无外送失败记录」文案');
  const section = sliceBetween(html, 'id="audit-failures-section"', '</section>');
  assert.ok(section.includes('id="audit-failures"'), '保持 #audit-failures 元素 id 不变');
  assert.ok(section.includes('id="audit-failures-refresh"'), '保持 #audit-failures-refresh 元素 id 不变');
  assert.ok(!section.includes('外送失败'), '鉴权失败区块不应再称外送失败');

  const settingsSrc = readPublic('js/settings.js');
  const region = sliceBetween(settingsSrc, 'export async function refreshAuditFailures', 'export function initAuditUI');
  assert.match(region, /record\.ip/, '应读取真实字段 ip');
  assert.match(region, /record\.method/, '应读取真实字段 method');
  assert.match(region, /record\.path/, '应读取真实字段 path');
  assert.match(region, /record\.reason/, '应读取真实字段 reason');
  assert.doesNotMatch(region, /record\.sink|record\.error\b/, '不应再按虚构的 sink/error 渲染');
  assert.doesNotMatch(region, /外送失败/, '加载/空态/错误文案不应再称外送失败');

  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  try {
    const dir = copyJs('fe2-audit');
    const settingsNs = await import(pathToFileURL(path.join(dir, 'settings.js')).href);
    const box = env.ensure('audit-failures');
    let deferred = null;
    let mode = 'records';
    globalThis.fetch = async (url) => {
      assert.ok(String(url).includes('/api/audit/failures'));
      if (deferred) {
        const d = deferred;
        deferred = null;
        await d.promise;
      }
      if (mode === 'records') {
        return jsonResponse(200, {
          ok: true,
          failures: [
            {
              time: '2026-06-01T12:34:56.000Z',
              ip: '203.0.113.7',
              method: 'POST',
              path: '/api/apps/<b>x</b>',
              reason: '口令无效 <script>alert(1)</script>',
            },
            {
              time: '2026-06-01T12:00:00.000Z',
              ip: '',
              method: '',
              path: '',
              reason: '',
            },
          ],
        });
      }
      if (mode === 'empty') return jsonResponse(200, { ok: true, failures: [] });
      throw new Error('boom <down>');
    };

    let resolveFetch;
    deferred = { promise: new Promise((resolve) => { resolveFetch = resolve; }) };
    const pending = settingsNs.refreshAuditFailures();
    await flush();
    assert.ok(box.innerHTML.includes('正在加载鉴权失败记录'), '加载态应为「正在加载鉴权失败记录」');
    assert.ok(!box.innerHTML.includes('外送失败'));
    resolveFetch();
    await pending;

    const expectedTime = new Date('2026-06-01T12:34:56.000Z').toLocaleString('zh-CN', { hour12: false });
    assert.ok(box.innerHTML.includes(expectedTime), '时间应本地化展示');
    assert.ok(box.innerHTML.includes('203.0.113.7'), '应渲染 ip');
    assert.ok(box.innerHTML.includes('POST'), '应渲染 method');
    assert.ok(box.innerHTML.includes('/api/apps/&lt;b&gt;x&lt;/b&gt;'), 'path 应转义渲染');
    assert.ok(
      box.innerHTML.includes('口令无效 &lt;script&gt;alert(1)&lt;/script&gt;'),
      'reason 应转义渲染',
    );
    assert.ok(!box.innerHTML.includes('<script>'), 'reason 中脚本注入必须转义');
    assert.ok(!box.innerHTML.includes('<b>x</b>'), 'path 中标签必须转义');
    assert.ok(box.innerHTML.includes('—'), '空字段应显示占位');
    assert.equal(
      (box.innerHTML.match(/class="audit-failure-item"/g) || []).length,
      2,
      '应渲染两条记录',
    );

    mode = 'empty';
    await settingsNs.refreshAuditFailures();
    assert.match(box.innerHTML, /暂无鉴权失败记录/);
    assert.ok(!box.innerHTML.includes('外送失败'));

    mode = 'error';
    await settingsNs.refreshAuditFailures();
    assert.match(box.innerHTML, /鉴权失败记录加载失败/);
    assert.ok(box.innerHTML.includes('boom &lt;down&gt;'), '错误消息应转义');
    assert.ok(!box.innerHTML.includes('外送失败'));
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// FE-6：配置导入 / config-restored 后刷新告警设置面板
// ============================================================

test('FE-6 state.fillFormFromConfig：按新 config.alerts 重新渲染告警设置并同步 gatherAlertSettings', async () => {
  const stateSrc = readPublic('js/state.js');
  const fillRegion = sliceBetween(stateSrc, 'export function fillFormFromConfig', 'export function renderSiteSelect');
  assert.match(fillRegion, /renderAlertSettings\s*\(/, 'fillFormFromConfig 应刷新告警设置面板');
  assert.match(
    stateSrc,
    /import\s*\{[^}]*\brenderAlertSettings\b[^}]*\}\s*from\s*['"]\.\/settings\.js['"]/,
    'state.js 应从 settings.js 导入 renderAlertSettings',
  );
  const mainSrc = readPublic('js/main.js');
  const importRegion = sliceBetween(mainSrc, 'async function importConfigFromFile(', 'function navigate(');
  assert.match(importRegion, /fillFormFromConfig\(\s*data\.config\s*\)/, '导入成功后应回填含告警的整份配置');
  assert.match(mainSrc, /addEventListener\(\s*['"]config-restored['"][\s\S]{0,600}fillFormFromConfig\(\s*config\s*\)/, 'config-restored 应回填含告警的整份配置');

  const env = createDomHarness();
  try {
    const dir = copyJs('fe6-fill');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const settingsNs = await import(pathToFileURL(path.join(dir, 'settings.js')).href);

    const oldStart = new Date('2026-01-01T01:00').toISOString();
    settingsNs.renderAlertSettings({
      renotifyMin: 30,
      maxReminders: 3,
      escalateAfterMin: 60,
      maintenanceWindows: [
        {
          id: 'mw-old',
          label: '旧维护窗口',
          start: oldStart,
          end: oldStart,
          kinds: ['app_failure'],
          appIds: ['app-old'],
          notifyCritical: false,
          enabled: true,
        },
      ],
    });
    assert.equal(env.ensure('alerts-renotify-min').value, '30');
    assert.ok(env.ensure('alert-maintenance-windows').innerHTML.includes('旧维护窗口'));

    const startIso = new Date('2026-06-01T10:00').toISOString();
    const endIso = new Date('2026-06-01T12:00').toISOString();
    const newCfg = sampleConfig({
      alerts: {
        enabled: true,
        failThreshold: 3,
        renotifyMin: 10,
        maxReminders: 5,
        escalateAfterMin: 20,
        maintenanceWindows: [
          {
            id: 'mw-import',
            label: '导入维护窗口 <tag>',
            start: startIso,
            end: endIso,
            kinds: ['cert_expiry'],
            appIds: ['app-a', 'app-b'],
            notifyCritical: true,
            enabled: false,
          },
        ],
      },
    });
    stateNs.setConfig(newCfg);
    stateNs.fillFormFromConfig(newCfg);

    assert.equal(env.ensure('alerts-renotify-min').value, '10');
    assert.equal(env.ensure('alerts-max-reminders').value, '5');
    assert.equal(env.ensure('alerts-escalate-after-min').value, '20');
    const container = env.ensure('alert-maintenance-windows');
    assert.ok(container.innerHTML.includes('导入维护窗口 &lt;tag&gt;'), '维护窗口标签应转义渲染');
    assert.ok(!container.innerHTML.includes('旧维护窗口'), '旧维护窗口应被替换');
    assert.ok(container.innerHTML.includes('data-remove-mw="mw-import"'));

    const gathered = settingsNs.gatherAlertSettings();
    assert.equal(gathered.renotifyMin, 10, 'gather 应返回新 renotifyMin 而非旧值');
    assert.equal(gathered.maxReminders, 5);
    assert.equal(gathered.escalateAfterMin, 20);
    assert.equal(gathered.maintenanceWindows.length, 1);
    assert.equal(gathered.maintenanceWindows[0].id, 'mw-import');
    assert.equal(gathered.maintenanceWindows[0].label, '导入维护窗口 <tag>');
    assert.equal(gathered.maintenanceWindows[0].start, startIso);
    assert.equal(gathered.maintenanceWindows[0].end, endIso);
    assert.deepEqual(gathered.maintenanceWindows[0].kinds, ['cert_expiry']);
    assert.deepEqual(gathered.maintenanceWindows[0].appIds, ['app-a', 'app-b']);
    assert.equal(gathered.maintenanceWindows[0].notifyCritical, true);
    assert.equal(gathered.maintenanceWindows[0].enabled, false);
  } finally {
    env.restore();
  }
});

test('FE-6 main.js：配置导入成功后按导入的 config.alerts 重新渲染告警设置，保存不再用旧值覆盖', async () => {
  const env = createDomHarness({ readyState: 'loading' });
  const realFetch = globalThis.fetch;
  try {
    const dir = copyJs('fe6-import');
    const mainNs = await import(pathToFileURL(path.join(dir, 'main.js')).href);
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const settingsNs = await import(pathToFileURL(path.join(dir, 'settings.js')).href);
    const controls = installDiffModal(env);

    settingsNs.renderAlertSettings({
      renotifyMin: 30,
      maxReminders: 3,
      escalateAfterMin: 60,
      maintenanceWindows: [],
    });
    const startIso = new Date('2026-07-01T01:00').toISOString();
    const endIso = new Date('2026-07-01T02:00').toISOString();
    const imported = sampleConfig({
      alerts: {
        enabled: true,
        failThreshold: 2,
        renotifyMin: 10,
        maxReminders: 4,
        escalateAfterMin: 15,
        maintenanceWindows: [
          {
            id: 'mw-imported',
            label: '导入维护窗口',
            start: startIso,
            end: endIso,
            kinds: ['app_failure', 'cert_expiry'],
            appIds: ['app-z'],
            notifyCritical: true,
            enabled: true,
          },
        ],
      },
    });
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String((opts && opts.method) || 'GET').toUpperCase();
      const body = opts && typeof opts.body === 'string' ? JSON.parse(opts.body) : undefined;
      if (u.includes('/import') && method === 'POST') {
        if (body && body.dryRun === true) {
          return jsonResponse(200, {
            ok: true,
            dryRun: true,
            diff: {
              apps: { added: [], removed: [], changed: [] },
              settings: [],
              summary: { added: 0, removed: 0, changed: 0, settings: 0 },
            },
          });
        }
        return jsonResponse(200, {
          ok: true,
          config: imported,
          backup: 'config-backup-2026.json',
          message: '配置已导入',
        });
      }
      if (u.includes('/api/summary')) return jsonResponse(200, summaryPayload());
      if (u.includes('/api/diagnostics/esa-cname')) return jsonResponse(200, { ok: true, items: [] });
      return jsonResponse(200, { ok: true });
    };

    const file = { name: 'alerts-import.json', text: async () => JSON.stringify(imported) };
    const pending = mainNs.importConfigFromFile(file);
    await waitFor(() => controls.modal.classList.contains('hidden') === false);
    assert.equal(env.ensure('alerts-renotify-min').value, '30', '确认前不应应用导入的告警设置');
    controls.ok.onclick();
    await pending;
    await flush();

    assert.equal(env.ensure('alerts-renotify-min').value, '10');
    assert.equal(env.ensure('alerts-max-reminders').value, '4');
    assert.equal(env.ensure('alerts-escalate-after-min').value, '15');
    const container = env.ensure('alert-maintenance-windows');
    assert.ok(container.innerHTML.includes('导入维护窗口'), '导入后的维护窗口应渲染到面板');
    assert.ok(container.innerHTML.includes('data-remove-mw="mw-imported"'));
    const gathered = settingsNs.gatherAlertSettings();
    assert.equal(gathered.renotifyMin, 10, '保存应收集导入后的新值');
    assert.equal(gathered.maxReminders, 4);
    assert.equal(gathered.escalateAfterMin, 15);
    assert.equal(gathered.maintenanceWindows.length, 1);
    assert.equal(gathered.maintenanceWindows[0].id, 'mw-imported');
    assert.deepEqual(gathered.maintenanceWindows[0].appIds, ['app-z']);
    assert.equal(stateNs.state.config.alerts.renotifyMin, 10);
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

test('FE-6 main.js：config-restored 事件后按恢复的 config.alerts 重新渲染告警设置', async () => {
  const env = createDomHarness({ readyState: 'loading' });
  const realFetch = globalThis.fetch;
  try {
    const dir = copyJs('fe6-restored');
    const mainNs = await import(pathToFileURL(path.join(dir, 'main.js')).href);
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const settingsNs = await import(pathToFileURL(path.join(dir, 'settings.js')).href);
    assert.equal(typeof mainNs.importConfigFromFile, 'function');

    settingsNs.renderAlertSettings({
      renotifyMin: 30,
      maxReminders: 3,
      escalateAfterMin: 60,
      maintenanceWindows: [],
    });
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/api/summary')) return jsonResponse(200, summaryPayload());
      if (u.includes('/api/diagnostics/esa-cname')) return jsonResponse(200, { ok: true, items: [] });
      return jsonResponse(200, { ok: true });
    };

    const startIso = new Date('2026-08-01T03:00').toISOString();
    const endIso = new Date('2026-08-01T04:00').toISOString();
    const restored = sampleConfig({
      alerts: {
        enabled: true,
        failThreshold: 2,
        renotifyMin: 5,
        maxReminders: 2,
        escalateAfterMin: 9,
        maintenanceWindows: [
          {
            id: 'mw-restored',
            label: '恢复维护窗口',
            start: startIso,
            end: endIso,
            kinds: ['cert_expiry'],
            appIds: ['app-r'],
            notifyCritical: false,
            enabled: true,
          },
        ],
      },
    });
    env.document.dispatchEvent(new TestCustomEvent('config-restored', { detail: { config: restored } }));
    await flush();

    assert.equal(stateNs.state.config.alerts.renotifyMin, 5, 'config-restored 应更新内存配置');
    assert.equal(env.ensure('alerts-renotify-min').value, '5');
    assert.equal(env.ensure('alerts-max-reminders').value, '2');
    assert.equal(env.ensure('alerts-escalate-after-min').value, '9');
    const container = env.ensure('alert-maintenance-windows');
    assert.ok(container.innerHTML.includes('恢复维护窗口'));
    assert.ok(container.innerHTML.includes('data-remove-mw="mw-restored"'));
    const gathered = settingsNs.gatherAlertSettings();
    assert.equal(gathered.renotifyMin, 5);
    assert.equal(gathered.maxReminders, 2);
    assert.equal(gathered.escalateAfterMin, 9);
    assert.equal(gathered.maintenanceWindows.length, 1);
    assert.equal(gathered.maintenanceWindows[0].id, 'mw-restored');
    assert.deepEqual(gathered.maintenanceWindows[0].appIds, ['app-r']);
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// FE-7：部署后验证超时 5–300
// ============================================================

test('FE-7 index.html 与 settings.js：部署后验证超时统一 5–300 整数，越界收敛回显并提示', async () => {
  const html = readPublic('index.html');
  const card = sliceBetween(html, 'id="deploy-card"', '</section>');
  assert.ok(card.includes('部署后验证超时（秒，5–300）'), '标签文案应为 5–300');
  assert.ok(!card.includes('1–600'), '不应保留 1–600 文案');
  const timeoutTag = card.match(/<input[^>]*id="deploy-verify-timeout"[^>]*>/);
  assert.ok(timeoutTag, '应存在 #deploy-verify-timeout');
  assert.match(timeoutTag[0], /\bmin="5"/, 'min 应为 5');
  assert.match(timeoutTag[0], /\bmax="300"/, 'max 应为 300');
  assert.match(timeoutTag[0], /\bplaceholder="60"/);

  const env = createDomHarness();
  try {
    const dir = copyJs('fe7-deploy');
    const settingsNs = await import(pathToFileURL(path.join(dir, 'settings.js')).href);
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const input = env.ensure('deploy-verify-timeout');

    settingsNs.renderDeploySettings({ deploy: { autoRollback: true, verifyTimeoutSec: 90 } });
    assert.equal(input.value, '90');
    settingsNs.renderDeploySettings({ deploy: { autoRollback: false, verifyTimeoutSec: 999 } });
    assert.equal(input.value, '300', '回填越界值应收敛到上限');
    settingsNs.renderDeploySettings({ deploy: { autoRollback: false, verifyTimeoutSec: 1 } });
    assert.equal(input.value, '5', '回填越界值应收敛到下限');

    input.value = '75';
    assert.deepEqual(settingsNs.gatherDeployConfig({ verifyTimeoutSec: 60 }), {
      autoRollback: false,
      verifyTimeoutSec: 75,
    });

    input.value = '1';
    let gathered = settingsNs.gatherDeployConfig({ verifyTimeoutSec: 60 });
    assert.equal(gathered.verifyTimeoutSec, 5, '低于 5 应收敛到 5');
    assert.equal(input.value, '5', '收敛结果应回显输入框，避免静默改写');
    assert.match(env.ensure('toast-stack').innerHTML, /5–300|5-300|5.*300/);

    input.value = '600';
    gathered = settingsNs.gatherDeployConfig({ verifyTimeoutSec: 60 });
    assert.equal(gathered.verifyTimeoutSec, 300, '高于 300 应收敛到 300');
    assert.equal(input.value, '300');

    input.value = '12.7';
    gathered = settingsNs.gatherDeployConfig({ verifyTimeoutSec: 60 });
    assert.equal(gathered.verifyTimeoutSec, 12, '应保持整数');
    assert.equal(input.value, '12');

    input.value = '';
    gathered = settingsNs.gatherDeployConfig({ verifyTimeoutSec: 45 });
    assert.equal(gathered.verifyTimeoutSec, 45, '留空回退已加载配置');

    input.value = '300';
    env.ensure('deploy-auto-rollback').checked = true;
    assert.deepEqual(settingsNs.gatherDeployConfig({ autoRollback: true, verifyTimeoutSec: 60 }), {
      autoRollback: true,
      verifyTimeoutSec: 300,
    });
    env.ensure('deploy-auto-rollback').checked = false;

    const cfg = sampleConfig({ deploy: { autoRollback: false, verifyTimeoutSec: 60 } });
    stateNs.state.config = cfg;
    stateNs.fillFormFromConfig(cfg);
    input.value = '600';
    assert.equal(stateNs.gatherConfig().deploy.verifyTimeoutSec, 300, 'gatherConfig 应输出收敛后的整数');
  } finally {
    env.restore();
  }
});

// ============================================================
// FE-8：SMTP 端口留空按 secure 取 465/587
// ============================================================

test('FE-8 notify-ui 与 index.html：SMTP 端口留空按 secure 取 465/587，placeholder 与说明随 TLS 同步', async () => {
  const html = readPublic('index.html');
  const smtp = sliceBetween(html, 'id="notify-smtp-fields"', 'id="notify-channel-add"');
  const portTag = smtp.match(/<input[^>]*id="notify-channel-port"[^>]*>/);
  assert.ok(portTag, '应存在 #notify-channel-port');
  assert.match(portTag[0], /\bplaceholder="465"/, '默认 TLS 时 placeholder 应为 465');
  const secureTag = smtp.match(/<input[^>]*id="notify-channel-secure"[^>]*>/);
  assert.ok(secureTag, '应存在 #notify-channel-secure');
  assert.match(secureTag[0], /\bchecked\b/, 'index.html 默认应勾选 TLS，与 placeholder 465 一致');
  assert.ok(smtp.includes('id="notify-smtp-port-hint"'), '应提供端口缺省说明元素');

  const notifySrc = readPublic('js/notify-ui.js');
  const addRegion = sliceBetween(notifySrc, 'function addChannelFromForm()', 'function channelIdFromButton');
  assert.match(notifySrc, /587/, '端口留空应按 secure 计算 465/587 缺省');
  assert.match(addRegion, /smtpDefaultPort|587/, 'SMTP 端口留空应按 secure 取缺省端口');
  assert.doesNotMatch(addRegion, /:\s*465\s*,/, '端口留空不应固定提交 465');
  assert.match(notifySrc, /notify-channel-secure/, '应监听 secure 变化');
  assert.match(notifySrc, /placeholder/, '应更新端口 placeholder');

  const env = createDomHarness();
  try {
    const dir = copyJs('fe8-smtp');
    const notifyUi = await import(pathToFileURL(path.join(dir, 'notify-ui.js')).href);
    const eventBoxes = [];
    env.document._querySelectorAll = (sel) => (sel === '.notify-event' ? eventBoxes : []);
    const secureEl = env.ensure('notify-channel-secure');
    const portEl = env.ensure('notify-channel-port');
    const hintEl = env.ensure('notify-smtp-port-hint');
    secureEl.checked = true; // 与 index.html 默认一致
    notifyUi.initNotifyUI();

    assert.equal(portEl.placeholder, '465', '初始 TLS 默认 placeholder 应为 465');
    const secureChange = (secureEl.listeners.get('change') || [])[0];
    assert.equal(typeof secureChange, 'function', '应绑定 #notify-channel-secure change');
    secureEl.checked = false;
    secureChange({ target: secureEl });
    assert.equal(portEl.placeholder, '587', '关闭 TLS 后 placeholder 应切换为 587');
    assert.match(hintEl.textContent, /587/);
    secureEl.checked = true;
    secureChange({ target: secureEl });
    assert.equal(portEl.placeholder, '465', '开启 TLS 后 placeholder 应切回 465');
    assert.match(hintEl.textContent, /465/);

    const typeEl = env.ensure('notify-channel-type');
    const addHandler = (env.ensure('notify-channel-add').listeners.get('click') || [])[0];
    assert.equal(typeof addHandler, 'function', '应绑定添加渠道按钮');
    const setSmtpForm = ({ secure, port, name, host = 'smtp.example.test' }) => {
      typeEl.value = 'smtp';
      env.ensure('notify-channel-name').value = name;
      env.ensure('notify-channel-host').value = host;
      env.ensure('notify-channel-port').value = port;
      env.ensure('notify-channel-user').value = 'u@example.test';
      env.ensure('notify-channel-pass').value = 'pass';
      env.ensure('notify-channel-from').value = 'from@example.test';
      env.ensure('notify-channel-to').value = 'to@example.test';
      secureEl.checked = secure;
    };

    // 留空 + secure=false → 不得提交 465，应取后端缺省 587
    setSmtpForm({ secure: false, port: '', name: '无TLS邮件' });
    addHandler({ target: env.ensure('notify-channel-add') });
    let channels = notifyUi.gatherNotifications().channels;
    let added = channels[channels.length - 1];
    assert.equal(added.type, 'smtp');
    assert.equal(added.secure, false);
    assert.notEqual(added.port, 465, '留空 + secure=false 不得提交 465');
    assert.equal(added.port, 587, '留空 + secure=false 应取缺省 587');
    assert.equal(secureEl.checked, true, '添加后表单 secure 重置为与 index.html 一致的默认勾选');
    assert.equal(portEl.placeholder, '465', '添加后 placeholder 应与重置后的默认 TLS 一致');

    // 留空 + secure=true → 465
    setSmtpForm({ secure: true, port: '', name: 'TLS邮件' });
    addHandler({ target: env.ensure('notify-channel-add') });
    channels = notifyUi.gatherNotifications().channels;
    added = channels[channels.length - 1];
    assert.equal(added.secure, true);
    assert.equal(added.port, 465, '留空 + secure=true 应取缺省 465');

    // 显式端口原样保留
    setSmtpForm({ secure: false, port: '2525', name: '显式端口' });
    addHandler({ target: env.ensure('notify-channel-add') });
    channels = notifyUi.gatherNotifications().channels;
    added = channels[channels.length - 1];
    assert.equal(added.port, 2525);
  } finally {
    env.restore();
  }
});
