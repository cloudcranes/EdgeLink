// R2 功能前端 A：F1 快照差异预览与选择性恢复、G2 导入差异预演、G4 操作历史增强。
// 纯离线测试：复制 public/js 到临时目录按 ESM 加载，最小 DOM stub + fetch mock；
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `edgelink-r2ffa-${tag}-`));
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
    href: '',
    download: '',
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
      if (s.startsWith('button')) {
        const attrMatch = s.match(/\[([^\]]+)\]/);
        if (attrMatch) {
          const attr = attrMatch[1];
          if (Object.prototype.hasOwnProperty.call(el.attrs, attr)) return el;
        }
        if (el.tagName === 'BUTTON') return el;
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
    get: () => innerHTMLValue,
    set: (v) => {
      innerHTMLValue = String(v ?? '');
      el.children = [];
    },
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
      const ev = { type: event && event.type, ...(event || {}) };
      if (typeof ev.preventDefault !== 'function') ev.preventDefault = () => { ev.defaultPrevented = true; };
      if (typeof ev.stopPropagation !== 'function') ev.stopPropagation = () => {};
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
  let reloads = 0;
  const locationStub = {
    hash: '',
    href: 'http://localhost/',
    pathname: '/',
    origin: 'http://localhost',
    reload() {
      reloads += 1;
    },
  };
  const timers = [];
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
    setTimeout(fn, ms) {
      timers.push({ fn, ms });
      return timers.length;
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
  if (typeof globalThis.CustomEvent !== 'function') {
    stubGlobal(
      'CustomEvent',
      class CustomEvent {
        constructor(type, opts = {}) {
          this.type = type;
          this.detail = opts.detail;
        }
      },
    );
  }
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
    timers,
    created,
    getElement: getEl,
    ensure,
    get reloads() {
      return reloads;
    },
    restore() {
      for (const restore of restorers.reverse()) restore();
    },
  };
}

// 为 showDiffModal 准备 DOM stub，并让 bodyEl.querySelectorAll('.diff-app-check') 解析 innerHTML 中的复选框。
function installDiffModal(env) {
  const modal = env.ensure('diff-modal');
  modal.classList.add('hidden');
  env.ensure('diff-modal-title');
  const body = env.ensure('diff-modal-body');
  env.ensure('diff-modal-options');
  const ok = env.ensure('diff-modal-ok');
  const cancel = env.ensure('diff-modal-cancel');
  const close = env.ensure('diff-modal-close');
  let unchecked = new Set();
  const parseBoxes = () => {
    const html = body.innerHTML || '';
    const tags = [...html.matchAll(/<input\b[^>]*>/g)].map((m) => m[0]);
    return tags
      .filter((tag) => /\bdiff-app-check\b/.test(tag))
      .map((tag) => {
        const idMatch = tag.match(/data-diff-app-id="([^"]*)"/);
        const id = idMatch ? idMatch[1] : '';
        return {
          type: 'checkbox',
          checked: !unchecked.has(id),
          dataset: { diffAppId: id },
          getAttribute: (name) => (name === 'data-diff-app-id' ? id : null),
        };
      });
  };
  body._querySelectorAll = (selector) => {
    if (String(selector).includes('diff-app-check')) return parseBoxes();
    return [];
  };
  return {
    modal,
    body,
    ok,
    cancel,
    close,
    setUnchecked(ids) {
      unchecked = new Set(ids);
    },
    parseBoxes,
    latestRedeployCheckbox() {
      const inputs = env.created.filter(
        (el) => el && el.type === 'checkbox' && el.dataset && el.dataset.diffRedeploy === '1',
      );
      return inputs[inputs.length - 1] || null;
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
      'password': '',
      basicAuth: { enabled: false, users: [] },
      publicIPv6: '',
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
    alerts: { enabled: true, failThreshold: 2 },
    scheduler: {
      enabled: true,
      healthIntervalSec: 120,
      auditIntervalSec: 900,
      certIntervalSec: 86400,
      autoHeal: false,
      autoHealCooldownSec: 600,
      maxHealPerRun: 3,
    },
    apps: [],
    features: { luckyLocationPath: false },
  };
  return { ...base, ...overrides };
}

function sampleDiff() {
  return {
    apps: {
      added: [{ id: 'app-add', name: '新应用', prefix: 'new', customDomain: '' }],
      removed: [{ id: 'app-rem', name: '旧应用', prefix: 'old', customDomain: 'old.example.test' }],
      changed: [
        {
          id: 'app-chg',
          name: '改名应用',
          fields: [
            { field: 'target', before: 'http://192.168.1.10:8080', after: 'http://192.168.1.11:8080' },
            { field: 'luckyToken', before: 'secret-before', after: 'secret-after', secret: true },
          ],
        },
      ],
    },
    settings: [
      { path: 'gateway.listenPort', before: 8443, after: 9443 },
      { path: 'esa.accessKeySecret', before: 'old-sk-secret', after: 'new-sk-secret', secret: true },
    ],
    summary: { added: 1, removed: 1, changed: 1, settings: 2 },
  };
}

// ============================================================
// 1. diff-ui.js：渲染、转义、secret 隐藏、空态、可勾选
// ============================================================

test('diff-ui.js：无依赖 ESM；renderDiffHtml 分组渲染并转义所有动态文本、secret 字段不泄露真实值', async () => {
  const src = readPublic('js/diff-ui.js');
  assert.doesNotMatch(src, /^\s*import\s/m, 'diff-ui.js 应为无依赖 ESM');

  const env = createDomHarness();
  try {
    const dir = copyJs('diff-render');
    const diffUi = await import(pathToFileURL(path.join(dir, 'diff-ui.js')).href);
    assert.equal(typeof diffUi.renderDiffHtml, 'function');
    assert.equal(typeof diffUi.showDiffModal, 'function');

    const diff = sampleDiff();
    diff.apps.added[0].name = '<img src=x onerror=alert(1)>';
    diff.apps.added[0].prefix = '"><script>alert(2)</script>';
    diff.apps.added[0].customDomain = 'x"><svg onload=1>';
    diff.apps.removed[0].name = '旧<应用>';
    diff.apps.changed[0].name = '改名<b>应用</b>';
    diff.apps.changed[0].fields[0].before = 'http://old/<b>&"x"';
    diff.apps.changed[0].fields[0].after = 'http://new/<i>';
    diff.settings[0].path = 'gateway.<port>';

    const html = diffUi.renderDiffHtml(diff);
    assert.match(html, /新增应用/);
    assert.match(html, /删除应用/);
    assert.match(html, /修改应用/);
    assert.match(html, /设置变更/);

    // 转义：不出现未转义标签，且保留转义后的文本
    assert.ok(!html.includes('<img src=x'), '应用名必须转义');
    assert.ok(!html.includes('<script>'), 'prefix 必须转义');
    assert.ok(!html.includes('<svg onload'), 'customDomain 必须转义');
    assert.ok(!html.includes('<b>应用</b>'), 'changed 应用名必须转义');
    assert.ok(!html.includes('http://new/<i>'), '字段值必须转义');
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(html.includes('&lt;script&gt;alert(2)&lt;/script&gt;'));
    assert.ok(html.includes('http://old/&lt;b&gt;&amp;&quot;x&quot;'));
    assert.ok(html.includes('http://new/&lt;i&gt;'));

    // 非 secret 字段 before → after
    assert.ok(html.includes('http://old/&lt;b&gt;&amp;&quot;x&quot;'));
    assert.ok(html.includes('http://new/&lt;i&gt;'));
    assert.ok(html.includes('gateway.&lt;port&gt;'));
    assert.ok(html.includes('8443'));
    assert.ok(html.includes('9443'));
    assert.ok(html.includes('→'));

    // secret 字段仅显示脱敏提示，绝不包含真实值
    for (const secretValue of ['secret-before', 'secret-after', 'old-sk-secret', 'new-sk-secret']) {
      assert.ok(!html.includes(secretValue), `secret 值不得出现在渲染结果：${secretValue}`);
    }
    const maskedCount = (html.match(/已变更（已脱敏）/g) || []).length;
    assert.ok(maskedCount >= 2, 'secret 字段应显示已变更（已脱敏）');

    // 空态
    assert.match(
      diffUi.renderDiffHtml({ apps: { added: [], removed: [], changed: [] }, settings: [] }),
      /无差异/,
    );
    assert.match(diffUi.renderDiffHtml(null), /无差异/);

    // 可勾选模式：新增/删除/修改均列出复选框且默认勾选
    const selectableHtml = diffUi.renderDiffHtml(diff, { selectable: true });
    const ids = [...selectableHtml.matchAll(/data-diff-app-id="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(ids, ['app-add', 'app-rem', 'app-chg']);
    const checkInputs = selectableHtml.match(/<input\b[^>]*class="diff-app-check"[^>]*>/g) || [];
    assert.equal(checkInputs.length, 3);
    assert.ok(checkInputs.every((tag) => /\bchecked\b/.test(tag)), '复选框默认全选');

    // normalizeDiff 兼容 { ok, diff } / { diffConfig } / 裸 diffConfig
    const fromDiff = diffUi.normalizeDiff({ ok: true, diff });
    assert.equal(fromDiff.apps.added.length, 1);
    assert.equal(fromDiff.settings.length, 2);
    assert.equal(fromDiff.summary.added, 1);
    const fromDiffConfig = diffUi.normalizeDiff({ ok: true, dryRun: true, diffConfig: diff });
    assert.equal(fromDiffConfig.apps.changed.length, 1);
    const bare = diffUi.normalizeDiff(diff);
    assert.equal(bare.apps.removed.length, 1);
    const empty = diffUi.normalizeDiff({ ok: true });
    assert.equal(empty.apps.added.length, 0);
    assert.equal(empty.settings.length, 0);
  } finally {
    env.restore();
  }
});

// ============================================================
// 2. diff-ui.js：showDiffModal 交互（默认全选、取消、Esc、重新同步勾选）
// ============================================================

test('diff-ui.js showDiffModal：共享模态展示渲染结果，确认返回所选 appIds 与 redeploy，取消/Esc 返回 null', async () => {
  const env = createDomHarness();
  env.document._querySelector = () => null;
  const controls = installDiffModal(env);
  try {
    const dir = copyJs('diff-modal');
    const diffUi = await import(pathToFileURL(path.join(dir, 'diff-ui.js')).href);
    const diff = sampleDiff();

    const p = diffUi.showDiffModal(diff, {
      title: '测试差异',
      message: '<b>注意</b>：覆盖配置',
      selectable: true,
      checkbox: { label: '恢复后重新同步到 Lucky/ESA', checked: false },
    });
    assert.equal(controls.modal.classList.contains('hidden'), false, '应打开模态');
    assert.equal(env.getElement('diff-modal-title').textContent, '测试差异');
    const bodyHtml = controls.body.innerHTML;
    assert.ok(bodyHtml.includes('&lt;b&gt;注意&lt;/b&gt;'), '提示文本必须转义');
    assert.ok(bodyHtml.includes('新应用') && bodyHtml.includes('旧应用'));
    assert.ok(!bodyHtml.includes('secret-before') && !bodyHtml.includes('secret-after'), '模态内不得出现 secret 值');
    assert.ok(!bodyHtml.includes('old-sk-secret') && !bodyHtml.includes('new-sk-secret'));
    assert.equal(controls.parseBoxes().length, 3);
    assert.ok(controls.parseBoxes().every((box) => box.checked === true), '默认全选');
    const redeployBox = controls.latestRedeployCheckbox();
    assert.ok(redeployBox, '应通过 createElement 渲染重新同步复选框');
    assert.equal(redeployBox.checked, false);
    redeployBox.checked = true;
    controls.setUnchecked(['app-chg']);
    controls.ok.onclick();
    const result = await p;
    assert.equal(result && result.confirmed, true);
    assert.equal(result.redeploy, true);
    assert.deepEqual(result.appIds, ['app-add', 'app-rem']);
    assert.equal(controls.modal.classList.contains('hidden'), true, '确认后关闭模态');

    // 取消：不返回任何选择，不写状态
    const p2 = diffUi.showDiffModal(diff, { selectable: true, checkbox: { label: '重新同步', checked: true } });
    assert.equal(controls.modal.classList.contains('hidden'), false);
    controls.cancel.onclick();
    assert.equal(await p2, null);
    assert.equal(controls.modal.classList.contains('hidden'), true);

    // Esc 取消
    const p3 = diffUi.showDiffModal(diff, { selectable: true });
    env.document.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(await p3, null);
    assert.equal(controls.modal.classList.contains('hidden'), true);
  } finally {
    env.restore();
  }
});

// ============================================================
// 3. api.js：snapshotDiff / restoreSnapshot 扩展 / importConfig dryRun / history 参数与导出
// ============================================================

test('api.js：snapshotDiff URL、restoreSnapshot appIds/dryRun、importConfig dryRun、fetchHistory/exportHistory 全参数', async () => {
  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  const calls = [];
  try {
    const dir = copyJs('api');
    const apiNs = await import(pathToFileURL(path.join(dir, 'api.js')).href);
    const { api, snapshotDiff, exportHistory } = apiNs;
    assert.equal(typeof snapshotDiff, 'function', '应导出 snapshotDiff');
    assert.equal(typeof exportHistory, 'function', '应导出 exportHistory');
    assert.equal(api.snapshotDiff, snapshotDiff);
    assert.equal(api.exportHistory, exportHistory);
    apiNs.setToken('tok-abc');

    globalThis.fetch = async (url, opts = {}) => {
      const record = {
        url: String(url),
        method: String(opts.method || 'GET').toUpperCase(),
        body: opts.body && typeof opts.body === 'string' ? JSON.parse(opts.body) : undefined,
        headers: opts.headers || {},
      };
      calls.push(record);
      if (record.url.startsWith('/api/history/export')) {
        return { status: 200, ok: true, text: async () => '{"a":1}\n{"b":2}\n', json: async () => ({}) };
      }
      return jsonResponse(200, { ok: true, diff: sampleDiff(), operations: [], hasMore: false, total: 0 });
    };

    // snapshotDiff
    const encoded = encodeURIComponent('snapshot-2026 <&>.json');
    const diffResp = await api.snapshotDiff('snapshot-2026 <&>.json');
    assert.equal(diffResp.ok, true);
    const diffCall = calls.at(-1);
    assert.equal(diffCall.method, 'GET');
    assert.equal(diffCall.url, `/api/snapshots/${encoded}/diff`);

    // restoreSnapshot 兼容旧形态与新增 appIds/dryRun
    await api.restoreSnapshot('snapshot-x.json');
    assert.equal(calls.at(-1).url, '/api/snapshots/restore');
    assert.equal(calls.at(-1).method, 'POST');
    assert.deepEqual(calls.at(-1).body, { file: 'snapshot-x.json' });

    await api.restoreSnapshot('snapshot-x.json', { redeploy: true, appIds: ['app-a', 'app-b'], dryRun: true });
    assert.deepEqual(calls.at(-1).body, {
      file: 'snapshot-x.json',
      redeploy: true,
      appIds: ['app-a', 'app-b'],
      dryRun: true,
    });

    await api.restoreSnapshot('snapshot-x.json', { appIds: [] });
    assert.deepEqual(calls.at(-1).body, { file: 'snapshot-x.json', appIds: [] });

    await api.restoreSnapshot('snapshot-x.json', { dryRun: true });
    assert.deepEqual(calls.at(-1).body, { file: 'snapshot-x.json', dryRun: true });

    // importConfig dryRun
    const cfg = { esa: { rootDomain: 'new.test' }, apps: [] };
    await api.importConfig(cfg, { dryRun: true });
    const importCall = calls.at(-1);
    assert.equal(importCall.method, 'POST');
    assert.ok(importCall.url.endsWith('/import'), `导入路径应以 /import 结尾：${importCall.url}`);
    assert.deepEqual(importCall.body, { config: cfg, dryRun: true });

    await api.importConfig(cfg);
    assert.deepEqual(calls.at(-1).body, { config: cfg });
    assert.equal('dryRun' in calls.at(-1).body, false, '默认不传 dryRun');

    // fetchHistory 全参数
    await api.fetchHistory({
      limit: 20,
      action: 'deploy',
      appId: 'app a',
      status: 'ok',
      offset: 40,
      since: 1700000000000,
      until: 1800000000000,
    });
    const histUrl = new URL(calls.at(-1).url, 'http://localhost');
    assert.equal(histUrl.pathname, '/api/history');
    assert.equal(histUrl.searchParams.get('limit'), '20');
    assert.equal(histUrl.searchParams.get('action'), 'deploy');
    assert.equal(histUrl.searchParams.get('appId'), 'app a');
    assert.equal(histUrl.searchParams.get('status'), 'ok');
    assert.equal(histUrl.searchParams.get('offset'), '40');
    assert.equal(histUrl.searchParams.get('since'), '1700000000000');
    assert.equal(histUrl.searchParams.get('until'), '1800000000000');

    // fetchHistory offset=0 也不应被当作空值丢弃
    await api.fetchHistory({ offset: 0 });
    assert.equal(new URL(calls.at(-1).url, 'http://localhost').searchParams.get('offset'), '0');

    // exportHistory 过滤参数 + 文本返回 + 口令头
    const exported = await api.exportHistory({
      action: 'deploy',
      appId: 'app-1',
      status: 'ok',
      since: 123,
      until: 456,
      limit: 10,
      offset: 20,
    });
    assert.equal(exported, '{"a":1}\n{"b":2}\n');
    const exportCall = calls.at(-1);
    assert.equal(exportCall.method, 'GET');
    const exportUrl = new URL(exportCall.url, 'http://localhost');
    assert.equal(exportUrl.pathname, '/api/history/export');
    assert.equal(exportUrl.searchParams.get('action'), 'deploy');
    assert.equal(exportUrl.searchParams.get('appId'), 'app-1');
    assert.equal(exportUrl.searchParams.get('status'), 'ok');
    assert.equal(exportUrl.searchParams.get('since'), '123');
    assert.equal(exportUrl.searchParams.get('until'), '456');
    assert.ok(Object.values(exportCall.headers).includes('tok-abc'), '导出请求应携带会话口令头');

    // 导出失败时抛出服务端中文错误
    globalThis.fetch = async () =>
      jsonResponse(500, { ok: false, error: '导出失败测试' });
    await assert.rejects(() => api.exportHistory({ action: 'deploy' }), /导出失败测试/);
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// 4. F1 前端：maintenance 快照差异加载态、失败提示、取消、部分/整包恢复
// ============================================================

test('F1 maintenance：回滚先请求 diff，加载态/失败提示/取消不写状态；index.html 挂载差异模态', async () => {
  const html = readPublic('index.html');
  for (const id of ['diff-modal', 'diff-modal-title', 'diff-modal-body', 'diff-modal-options', 'diff-modal-ok', 'diff-modal-cancel', 'diff-modal-close']) {
    assert.ok(html.includes(`id="${id}"`), `index.html 应包含 #${id}`);
  }
  const maintSrc = readPublic('js/maintenance.js');
  assert.match(maintSrc, /from\s+['"]\.\/diff-ui\.js['"]/);
  assert.match(maintSrc, /normalizeDiff|showDiffModal/);
  const restoreRegion = sliceBetween(maintSrc, 'export async function restoreSnapshot(', 'export async function runAudit(');
  assert.ok(restoreRegion.indexOf('api.snapshotDiff') >= 0, 'restoreSnapshot 应先请求快照差异');
  assert.ok(restoreRegion.indexOf('showDiffModal') > restoreRegion.indexOf('api.snapshotDiff'), '差异加载后弹出模态');
  assert.ok(restoreRegion.indexOf('api.restoreSnapshot') > restoreRegion.indexOf('showDiffModal'), '确认后才调用恢复接口');
  assert.match(restoreRegion, /appIds/);

  const env = createDomHarness();
  const controls = installDiffModal(env);
  const realFetch = globalThis.fetch;
  const calls = [];
  try {
    const dir = copyJs('maint-fail');
    const maintenance = await import(pathToFileURL(path.join(dir, 'maintenance.js')).href);
    let pendingDiff = null;
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      calls.push({ url: u, method: String(opts.method || 'GET').toUpperCase() });
      if (u.includes('/diff')) {
        return new Promise((resolve) => {
          pendingDiff = resolve;
        });
      }
      return jsonResponse(200, { ok: true, snapshots: [] });
    };
    const btn = env.ensure('restore-btn');
    btn.innerHTML = '<i data-lucide="rotate-ccw"></i><span>回滚</span>';
    btn.disabled = false;

    const p = maintenance.restoreSnapshot('snapshot-fail.json', btn);
    assert.equal(btn.disabled, true, '加载差异期间按钮应禁用');
    assert.match(btn.innerHTML, /加载|差异/, '按钮应显示加载差异状态');
    await waitFor(() => typeof pendingDiff === 'function');
    pendingDiff(jsonResponse(400, { ok: false, error: '快照不存在' }));
    await p;
    assert.equal(btn.disabled, false, '失败后按钮应恢复可用');
    assert.match(btn.innerHTML, /回滚/, '失败后应恢复按钮原文本');
    assert.match(env.getElement('deploy-result').textContent, /快照不存在/, '失败应显示错误提示');
    assert.equal(calls.some((c) => c.url.includes('/api/snapshots/restore')), false, 'diff 失败不得调用恢复');
    assert.equal(controls.modal.classList.contains('hidden'), true, 'diff 失败不得打开模态');

    // 成功加载 diff 后取消：不调用恢复、不改状态、关闭模态
    calls.length = 0;
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      calls.push({ url: u, method: String(opts.method || 'GET').toUpperCase() });
      if (u.includes('/diff')) return jsonResponse(200, { ok: true, diff: sampleDiff() });
      return jsonResponse(200, { ok: true, snapshots: [] });
    };
    const btn2 = env.ensure('restore-btn-2');
    btn2.innerHTML = '原按钮';
    const p2 = maintenance.restoreSnapshot('snapshot-cancel.json', btn2);
    assert.equal(btn2.disabled, true);
    await waitFor(() => controls.modal.classList.contains('hidden') === false);
    assert.ok(controls.body.innerHTML.includes('新应用'));
    controls.cancel.onclick();
    await p2;
    assert.equal(btn2.disabled, false);
    assert.equal(btn2.innerHTML, '原按钮');
    assert.equal(controls.modal.classList.contains('hidden'), true);
    assert.equal(calls.some((c) => c.url.includes('/api/snapshots/restore')), false, '取消后不得调用恢复');
    assert.equal(calls.some((c) => c.method === 'POST'), false, '取消后不得发送任何 POST');
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

test('F1 maintenance：部分勾选传 appIds 且保留重新同步；全选/无应用差异走整包恢复（不传 appIds）', async () => {
  const env = createDomHarness();
  const controls = installDiffModal(env);
  const realFetch = globalThis.fetch;
  const calls = [];
  let diffPayload = sampleDiff();
  try {
    const dir = copyJs('maint-select');
    const maintenance = await import(pathToFileURL(path.join(dir, 'maintenance.js')).href);
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body && typeof opts.body === 'string' ? JSON.parse(opts.body) : undefined;
      calls.push({ url: u, method, body });
      if (u.includes('/diff')) return jsonResponse(200, { ok: true, diff: diffPayload });
      if (u.includes('/api/snapshots/restore')) {
        return jsonResponse(200, {
          ok: true,
          message: '已恢复快照 snapshot-x.json',
          backup: 'snapshot-bak.json',
          config: sampleConfig(),
        });
      }
      if (u.includes('/api/snapshots')) return jsonResponse(200, { ok: true, snapshots: [] });
      return jsonResponse(200, { ok: true });
    };

    // 1) 部分选择：取消勾选 app-chg，勾选重新同步
    const p1 = maintenance.restoreSnapshot('snapshot-partial.json');
    await waitFor(() => controls.modal.classList.contains('hidden') === false);
    assert.equal(controls.parseBoxes().length, 3);
    controls.setUnchecked(['app-chg']);
    const redeployBox = controls.latestRedeployCheckbox();
    assert.ok(redeployBox, '模态应提供重新同步复选框');
    assert.equal(redeployBox.checked, false, '重新同步默认不勾选');
    redeployBox.checked = true;
    controls.ok.onclick();
    await p1;
    await flush();
    const restore1 = calls.filter((c) => c.url.includes('/api/snapshots/restore'));
    assert.equal(restore1.length, 1);
    assert.equal(restore1[0].method, 'POST');
    assert.equal(restore1[0].body.file, 'snapshot-partial.json');
    assert.equal(restore1[0].body.redeploy, true);
    assert.deepEqual(restore1[0].body.appIds, ['app-add', 'app-rem']);
    assert.equal(controls.modal.classList.contains('hidden'), true);
    assert.match(env.getElement('deploy-result').textContent, /已恢复快照/, '恢复成功应提示');
    assert.ok(
      calls.filter((c) => c.url.endsWith('/api/snapshots') && c.method === 'GET').length >= 1,
      '恢复后应刷新快照列表',
    );
    const logText = env
      .getElement('logs')
      .children.map((c) => c.textContent || '')
      .join('\n');
    assert.match(logText, /回滚快照/, '应记录回滚日志');

    // 2) 全选（默认）：整包恢复，不传 appIds，也不传 redeploy= false
    calls.length = 0;
    const p2 = maintenance.restoreSnapshot('snapshot-full.json');
    await waitFor(() => controls.modal.classList.contains('hidden') === false);
    controls.setUnchecked([]);
    const redeployBox2 = controls.latestRedeployCheckbox();
    assert.equal(redeployBox2.checked, false);
    controls.ok.onclick();
    await p2;
    await flush();
    const restore2 = calls.filter((c) => c.url.includes('/api/snapshots/restore'));
    assert.equal(restore2.length, 1);
    assert.deepEqual(restore2[0].body, { file: 'snapshot-full.json' });

    // 3) diff 无应用差异：整包恢复，不传 appIds
    calls.length = 0;
    diffPayload = {
      apps: { added: [], removed: [], changed: [] },
      settings: [{ path: 'gateway.listenPort', before: 8443, after: 8443 }],
      summary: { added: 0, removed: 0, changed: 0, settings: 1 },
    };
    const p3 = maintenance.restoreSnapshot('snapshot-settings-only.json');
    await waitFor(() => controls.modal.classList.contains('hidden') === false);
    controls.ok.onclick();
    await p3;
    await flush();
    const restore3 = calls.filter((c) => c.url.includes('/api/snapshots/restore'));
    assert.equal(restore3.length, 1);
    assert.deepEqual(restore3[0].body, { file: 'snapshot-settings-only.json' });
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// 5. G2 前端：main.js 导入配置 dryRun 预演 + 共享差异模态 + 备份提示
// ============================================================

test('G2 main.js importConfigFromFile：先 dryRun 差异预览，取消不发正式请求，确认后提示自动备份文件名', async () => {
  const mainSrc = readPublic('js/main.js');
  assert.match(mainSrc, /from\s+['"]\.\/diff-ui\.js['"]/);
  const importRegion = sliceBetween(mainSrc, 'async function importConfigFromFile(', 'function navigate(');
  const dryIdx = importRegion.indexOf('dryRun: true');
  const modalIdx = importRegion.indexOf('showDiffModal');
  const formalIdx = importRegion.lastIndexOf('api.importConfig(');
  assert.ok(dryIdx >= 0, '导入前应调用 dryRun');
  assert.ok(modalIdx > dryIdx, 'dryRun 后应展示差异预览模态');
  assert.ok(formalIdx > modalIdx, '确认后才正式导入');
  assert.match(importRegion, /data\.backup|backupNote|backup/);
  assert.match(importRegion, /setConfig\(\s*data\.config\s*\)/);

  const env = createDomHarness({ readyState: 'loading' });
  env.document._querySelectorAll = () => [];
  const controls = installDiffModal(env);
  const realFetch = globalThis.fetch;
  const calls = [];
  let previewMode = 'ok';
  let formalMode = 'withBackup';
  try {
    const dir = copyJs('import-main');
    const mainNs = await import(pathToFileURL(path.join(dir, 'main.js')).href);
    assert.equal(typeof mainNs.importConfigFromFile, 'function', '应导出 importConfigFromFile 便于测试');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const parsedConfig = { ...sampleConfig(), esa: { ...sampleConfig().esa, rootDomain: 'imported.test' } };
    const previewDiff = {
      apps: {
        added: [{ id: 'imported-app', name: '导入应用', prefix: 'imp', customDomain: '' }],
        removed: [{ id: 'old-app', name: '旧应用', prefix: 'old', customDomain: '' }],
        changed: [],
      },
      settings: [{ path: 'esa.rootDomain', before: 'example.test', after: 'imported.test' }],
      summary: { added: 1, removed: 1, changed: 0, settings: 1 },
    };
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body && typeof opts.body === 'string' ? JSON.parse(opts.body) : undefined;
      calls.push({ url: u, method, body });
      if (u.includes('/import') && method === 'POST') {
        if (body && body.dryRun === true) {
          if (previewMode === 'error') {
            return jsonResponse(400, { ok: false, error: '配置包含掩码口令（***），无法恢复真实口令' });
          }
          return jsonResponse(200, { ok: true, dryRun: true, diff: previewDiff });
        }
        if (formalMode === 'withBackup') {
          return jsonResponse(200, {
            ok: true,
            config: { ...parsedConfig, esa: { ...parsedConfig.esa, rootDomain: 'formal.test' } },
            backup: 'config-backup-2026.json',
            message: '配置已导入',
          });
        }
        if (formalMode === 'withBackupError') {
          return jsonResponse(200, {
            ok: true,
            config: parsedConfig,
            backup: '',
            backupError: '磁盘只读',
          });
        }
        return jsonResponse(200, { ok: true, config: parsedConfig });
      }
      if (u.includes('/api/summary')) {
        return jsonResponse(200, {
          ok: true,
          summary: {
            lucky: { ok: true },
            esaPanelDomains: 0,
            esaCdnCertificate: false,
            luckyNasDomainCertificate: false,
            luckyDdnsNasTask: false,
          },
        });
      }
      if (u.includes('/api/diagnostics/esa-cname')) return jsonResponse(200, { ok: true, items: [] });
      return jsonResponse(200, { ok: true });
    };
    const file = {
      name: 'my-config.json',
      text: async () => JSON.stringify(parsedConfig),
    };

    // 1) 预览后取消：只发 dryRun，不发正式导入
    const p1 = mainNs.importConfigFromFile(file);
    await waitFor(() => controls.modal.classList.contains('hidden') === false);
    assert.equal(calls.filter((c) => c.url.includes('/import')).length, 1, '确认前只应调用 dryRun');
    assert.equal(calls[0].body.dryRun, true);
    assert.equal(calls[0].body.config.esa.rootDomain, 'imported.test');
    assert.ok(controls.body.innerHTML.includes('导入应用'));
    assert.ok(controls.body.innerHTML.includes('旧应用'));
    controls.cancel.onclick();
    await p1;
    assert.equal(
      calls.filter((c) => c.url.includes('/import') && !c.body.dryRun).length,
      0,
      '取消后不得发送正式导入请求',
    );
    assert.equal(controls.modal.classList.contains('hidden'), true);

    // 2) 确认导入：dryRun -> 正式导入，成功提示含自动备份文件名
    calls.length = 0;
    const p2 = mainNs.importConfigFromFile(file);
    await waitFor(() => controls.modal.classList.contains('hidden') === false);
    controls.ok.onclick();
    await p2;
    await flush();
    const importCalls = calls.filter((c) => c.url.includes('/import'));
    assert.equal(importCalls.length, 2, '应依次执行 dryRun 与正式导入');
    assert.equal(importCalls[0].body.dryRun, true);
    assert.equal(importCalls[1].body.dryRun, undefined, '正式导入不得携带 dryRun');
    assert.equal(importCalls[1].body.config.esa.rootDomain, 'imported.test');
    assert.match(env.getElement('deploy-result').textContent, /配置已导入/);
    assert.match(env.getElement('deploy-result').textContent, /config-backup-2026\.json/, '成功提示应包含自动备份文件名');
    assert.equal(stateNs.state.config.esa.rootDomain, 'formal.test', '正式导入后应更新配置');

    // 3) 缺省备份说明
    calls.length = 0;
    formalMode = 'missingBackup';
    const p3 = mainNs.importConfigFromFile(file);
    await waitFor(() => controls.modal.classList.contains('hidden') === false);
    controls.ok.onclick();
    await p3;
    await flush();
    const banner3 = env.getElement('deploy-result').textContent;
    assert.match(banner3, /配置已导入/);
    assert.match(banner3, /未生成自动备份|未备份|未能自动备份/, '缺省 backup 时应说明未生成备份');

    // 4) 备份失败说明
    calls.length = 0;
    formalMode = 'withBackupError';
    const p4 = mainNs.importConfigFromFile(file);
    await waitFor(() => controls.modal.classList.contains('hidden') === false);
    controls.ok.onclick();
    await p4;
    await flush();
    const banner4 = env.getElement('deploy-result').textContent;
    assert.match(banner4, /配置已导入/);
    assert.match(banner4, /自动备份失败|磁盘只读/, '备份失败时应说明原因');

    // 5) dryRun 校验失败：按既有错误展示中文错误，不弹模态不发正式请求
    calls.length = 0;
    previewMode = 'error';
    controls.modal.classList.add('hidden');
    await mainNs.importConfigFromFile(file);
    await flush();
    assert.equal(calls.filter((c) => c.url.includes('/import')).length, 1);
    assert.equal(calls[0].body.dryRun, true);
    assert.equal(controls.modal.classList.contains('hidden'), true, '预演失败不得打开差异模态');
    const banner5 = env.getElement('deploy-result').textContent;
    assert.match(banner5, /导入失败/);
    assert.match(banner5, /配置包含掩码口令/, '应展示后端中文校验错误');
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// 6. G4 前端：操作历史筛选、加载更多、导出、本地时间显示
// ============================================================

test('G4 history：应用/时间筛选、加载更多合并倒序、hasMore 禁用、导出当前筛选、本地时间格式', async () => {
  const html = readPublic('index.html');
  assert.match(html, /<select id="op-history-app"[\s\S]*?<\/select>/);
  assert.match(html, /<select id="op-history-range"[\s\S]*?<\/select>/);
  const rangeSelect = html.match(/<select id="op-history-range"[\s\S]*?<\/select>/)[0];
  for (const label of ['今天', '近 7 天', '近 30 天', '全部']) {
    assert.ok(rangeSelect.includes(label), `时间范围下拉应包含 ${label}`);
  }
  assert.match(html, /<button\b[^>]*id="op-history-more"[\s\S]*?加载更多[\s\S]*?<\/button>/);
  assert.match(html, /<button\b[^>]*id="op-history-export"[\s\S]*?导出[\s\S]*?<\/button>/);
  const mainSrc = readPublic('js/main.js');
  for (const id of ['op-history-app', 'op-history-range', 'op-history-more', 'op-history-export']) {
    assert.ok(mainSrc.includes(id), `main.js 应绑定 #${id}`);
  }
  assert.match(mainSrc, /loadMoreHistory/);
  assert.match(mainSrc, /exportHistoryFile/);
  const historySrc = readPublic('js/history.js');
  assert.match(historySrc, /toLocaleString\(\s*['"]zh-CN['"]\s*,\s*\{\s*hour12\s*:\s*false\s*\}\s*\)/);
  assert.match(historySrc, /datetime=/);

  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  const historyCalls = [];
  try {
    const dir = copyJs('history-feat');
    const stateNs = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    stateNs.state.config = {
      ...sampleConfig(),
      apps: [
        { id: 'a1', name: '博客 <img src=x>', prefix: 'blog' },
        { id: 'a2', prefix: 'git' },
      ],
    };
    const history = await import(pathToFileURL(path.join(dir, 'history.js')).href);
    assert.equal(typeof history.computeSince, 'function');
    assert.equal(typeof history.loadMoreHistory, 'function');
    assert.equal(typeof history.exportHistoryFile, 'function');
    const apiNs = await import(pathToFileURL(path.join(dir, 'api.js')).href);

    const fixed = new Date(2026, 5, 15, 12, 34, 56).getTime();
    assert.equal(history.computeSince('today', fixed), new Date(2026, 5, 15, 0, 0, 0, 0).getTime());
    assert.equal(history.computeSince('7d', fixed), fixed - 7 * 24 * 60 * 60 * 1000);
    assert.equal(history.computeSince('30d', fixed), fixed - 30 * 24 * 60 * 60 * 1000);
    assert.equal(history.computeSince('all', fixed), undefined);
    assert.equal(history.computeSince('', fixed), undefined);

    const actionEl = env.ensure('op-history-action');
    const statusEl = env.ensure('op-history-status');
    const appEl = env.ensure('op-history-app');
    const rangeEl = env.ensure('op-history-range');
    const container = env.ensure('op-history');
    const moreBtn = env.ensure('op-history-more');
    env.ensure('op-history-export');
    actionEl.value = 'deploy';
    statusEl.value = 'ok';
    appEl.value = 'a1';
    rangeEl.value = '7d';

    const op = (time, summary) => ({
      time,
      action: 'deploy',
      target: { appId: 'a1', prefix: 'blog' },
      status: 'ok',
      durationMs: 42,
      summary,
      steps: [],
    });
    const page1 = [
      op('2026-04-01T10:00:00.000Z', '第一页较新'),
      op('2026-03-30T10:00:00.000Z', '第一页较旧'),
    ];
    const page2 = [
      op('2026-04-02T10:00:00.000Z', '第二页最新'),
      op('2026-03-29T10:00:00.000Z', '第二页最旧'),
    ];
    globalThis.fetch = async (url, opts = {}) => {
      const u = new URL(String(url), 'http://localhost');
      const query = Object.fromEntries(u.searchParams.entries());
      historyCalls.push({ url: String(url), query, method: String(opts.method || 'GET').toUpperCase(), opts });
      if (u.pathname === '/api/history/export') {
        return {
          status: 200,
          ok: true,
          text: async () => '{"time":"1"}\n{"time":"2"}\n',
          json: async () => ({}),
        };
      }
      if (u.pathname === '/api/history') {
        const offset = Number(query.offset || 0);
        if (offset === 0) {
          return jsonResponse(200, {
            ok: true,
            operations: page1,
            count: page1.length,
            limit: 50,
            total: 4,
            hasMore: true,
          });
        }
        if (offset === page1.length) {
          return jsonResponse(200, {
            ok: true,
            operations: page2,
            count: page2.length,
            limit: 50,
            total: 4,
            hasMore: false,
          });
        }
      }
      return jsonResponse(200, { ok: true });
    };

    const nowBefore = Date.now();
    const first = await history.refreshHistory();
    const nowAfter = Date.now();
    assert.equal(first.length, 2);
    assert.equal(historyCalls.length, 1);
    const firstQuery = historyCalls[0].query;
    assert.equal(historyCalls[0].method, 'GET');
    assert.equal(firstQuery.action, 'deploy');
    assert.equal(firstQuery.status, 'ok');
    assert.equal(firstQuery.appId, 'a1');
    assert.equal(firstQuery.limit, '50');
    assert.equal(firstQuery.offset, '0');
    const since = Number(firstQuery.since);
    assert.ok(Number.isFinite(since), '时间范围应换算为 since 毫秒');
    assert.ok(
      since >= nowBefore - 7 * 86400000 - 1000 && since <= nowAfter - 7 * 86400000 + 1000,
      '近 7 天 since 应约为当前时间减 7 天',
    );

    // 应用下拉来自 state.config.apps，且对名称转义
    assert.ok(appEl.innerHTML.includes('全部应用'));
    assert.ok(appEl.innerHTML.includes('value="a1"'));
    assert.ok(appEl.innerHTML.includes('博客 &lt;img src=x&gt;'));
    assert.ok(!appEl.innerHTML.includes('<img src=x>'), '应用名称必须转义');
    assert.ok(appEl.innerHTML.includes('value="a2"'));

    const html1 = container.innerHTML;
    assert.ok(html1.includes('第一页较新') && html1.includes('第一页较旧'));
    assert.ok(html1.includes('datetime="2026-04-01T10:00:00.000Z"'), 'time 元素应保留 ISO datetime 属性');
    const expectedLocal = new Date('2026-04-01T10:00:00.000Z').toLocaleString('zh-CN', { hour12: false });
    const timeMatch = html1.match(/<time[^>]*datetime="2026-04-01T10:00:00\.000Z"[^>]*>([^<]*)<\/time>/);
    assert.ok(timeMatch, '应渲染 time 元素');
    assert.equal(timeMatch[1], expectedLocal, '时间显示应为本地格式 toLocaleString(zh-CN, hour12:false)');
    assert.notEqual(timeMatch[1], '2026-04-01T10:00:00.000Z', '不应直接显示 ISO 原值');
    assert.equal(moreBtn.disabled, false, 'hasMore=true 时加载更多应可用');

    // 加载更多：offset 追加下一页，合并后按时间倒序（最新在前）
    const merged = await history.loadMoreHistory();
    assert.equal(historyCalls.length, 2, '加载更多应追加一次请求');
    const secondQuery = historyCalls[1].query;
    assert.equal(secondQuery.offset, '2', '加载更多 offset 应为已加载条数');
    assert.equal(secondQuery.action, 'deploy');
    assert.equal(secondQuery.status, 'ok');
    assert.equal(secondQuery.appId, 'a1');
    assert.equal(secondQuery.since, firstQuery.since);
    assert.equal(merged.length, 4);
    const html2 = container.innerHTML;
    for (const summary of ['第二页最新', '第一页较新', '第一页较旧', '第二页最旧']) {
      assert.ok(html2.includes(summary), `合并后应包含 ${summary}`);
    }
    const order = ['第二页最新', '第一页较新', '第一页较旧', '第二页最旧'].map((s) => html2.indexOf(s));
    assert.deepEqual(order.slice().sort((a, b) => a - b), order, '合并后应保持最新在前顺序');
    assert.equal(moreBtn.disabled, true, 'hasMore=false 时加载更多应禁用');

    // 无更多时再次调用不发请求
    await history.loadMoreHistory();
    assert.equal(historyCalls.length, 2, 'hasMore=false 不应继续请求');

    // 导出：带当前筛选，返回文本并生成含筛选信息的下载文件名
    apiNs.setToken('tok-hist');
    const exported = await history.exportHistoryFile();
    assert.ok(exported && typeof exported.text === 'string');
    assert.equal(exported.text, '{"time":"1"}\n{"time":"2"}\n');
    assert.match(exported.filename, /deploy/);
    assert.match(exported.filename, /a1/);
    const exportCall = historyCalls.at(-1);
    assert.equal(exportCall.method, 'GET');
    assert.ok(exportCall.url.startsWith('/api/history/export?'));
    assert.equal(exportCall.query.action, 'deploy');
    assert.equal(exportCall.query.status, 'ok');
    assert.equal(exportCall.query.appId, 'a1');
    assert.ok(
      Math.abs(Number(exportCall.query.since) - Number(firstQuery.since)) < 5000,
      '导出应沿用当前时间范围（重新换算为 since 毫秒）',
    );
    assert.ok(Object.values(exportCall.opts.headers || {}).includes('tok-hist'), '导出请求应带口令头');

    // 筛选变更：重置 offset=0，应用/动作/状态为空时不传，今天换算为本地零点
    historyCalls.length = 0;
    actionEl.value = '';
    statusEl.value = '';
    appEl.value = '';
    rangeEl.value = 'today';
    await history.refreshHistory();
    assert.equal(historyCalls.length, 1);
    const todayQuery = historyCalls[0].query;
    assert.equal(todayQuery.offset, '0', '筛选变更应重置 offset');
    assert.equal('action' in todayQuery, false);
    assert.equal('status' in todayQuery, false);
    assert.equal('appId' in todayQuery, false);
    const todaySince = Number(todayQuery.since);
    assert.ok(Number.isFinite(todaySince));
    assert.ok(todaySince <= Date.now());
    assert.ok(todaySince >= Date.now() - 24 * 60 * 60 * 1000 - 1000, '今天应换算为当天本地零点（不早于 24h 前）');
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// 7. SW 预缓存与 index.html module 挂载
// ============================================================

test('sw.js：PRECACHE 包含全部 public/js 模块（含新增 diff-ui.js）', () => {
  const sw = readPublic('sw.js');
  const precacheMatch = sw.match(/const\s+PRECACHE\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(precacheMatch, '应定义 PRECACHE');
  const precache = [...precacheMatch[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.ok(precache.includes('/js/diff-ui.js'), 'PRECACHE 应包含 /js/diff-ui.js');
  assert.ok(fs.existsSync(path.join(JS_DIR, 'diff-ui.js')), 'public/js/diff-ui.js 应存在');
  for (const f of fs.readdirSync(JS_DIR).filter((name) => name.endsWith('.js'))) {
    assert.ok(precache.includes(`/js/${f}`), `PRECACHE 应包含 /js/${f}`);
  }
  const html = readPublic('index.html');
  assert.match(html, /<script\s+type="module"\s+src="\/js\/main\.js"[^>]*><\/script>/);
  assert.ok(html.includes('id="diff-modal"'));
});
