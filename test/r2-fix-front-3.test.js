// 第二轮对抗审查前端修复（阶段 3，备份/图表/证书/快照）：
// FE-9 自动备份 502 partial：警告样式展示本地已保存文件与远端错误，并刷新列表/状态；
// FE-10 charts 失败判定优先显式 ok，4xx 且 ok:true 不再标红，与可用率口径一致；
// FE-11 证书采集失败（configured:true, matched:false, ok:false, error）显示 danger「采集失败」而非「未匹配」；
// FE-12 快照恢复取消勾选全部应用时中止并提示「请至少选择一个应用」，不发送 appIds: []。
// 纯离线：复制 public/js 到临时目录按 ESM 加载，最小 DOM stub + fetch mock；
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

function copyJs(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `edgelink-r2fixf3-${tag}-`));
  tmpRoots.push(dir);
  fs.cpSync(JS_DIR, dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  return dir;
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
    get: () => innerHTMLValue,
    set: (v) => {
      innerHTMLValue = String(v ?? '');
      el.children = [];
    },
  });
  Object.defineProperty(el, 'firstElementChild', {
    enumerable: true,
    get: () => (el.children.length ? el.children[0] : null),
  });
  Object.defineProperty(el, 'lastElementChild', {
    enumerable: true,
    get: () => (el.children.length ? el.children[el.children.length - 1] : null),
  });
  return el;
}

function createDomHarness() {
  const elements = new Map();
  const created = [];
  const docListeners = new Map();
  const winListeners = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement('div', id));
    return elements.get(id);
  };
  const ensure = (id) => getEl(id);
  const body = makeElement('body', 'body');
  const documentStub = {
    readyState: 'complete',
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
    timers,
    created,
    getElement: getEl,
    ensure,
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
  };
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
          fields: [{ field: 'target', before: 'http://192.168.1.10:8080', after: 'http://192.168.1.11:8080' }],
        },
      ],
    },
    settings: [{ path: 'gateway.listenPort', before: 8443, after: 9443 }],
    summary: { added: 1, removed: 1, changed: 1, settings: 1 },
  };
}

// ============================================================
// FE-9：自动备份 502 partial
// ============================================================

test('FE-9 backup-ui runAutoBackup：502 partial 以警告展示已保存文件与远端错误并刷新列表/状态，其他错误仍为失败', async () => {
  const env = createDomHarness();
  const realFetch = globalThis.fetch;
  const calls = [];
  let runMode = 'partial';
  try {
    const dir = copyJs('fe9-backup');
    const backupUi = await import(pathToFileURL(path.join(dir, 'backup-ui.js')).href);
    const stack = env.ensure('toast-stack');
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      calls.push({ url: u, method });
      if (u === '/api/backup/auto' && method === 'GET') {
        return jsonResponse(200, {
          ok: true,
          backups: [{ file: 'auto-new.json', size: 2048, mtime: '2026-06-02T00:00:00.000Z' }],
          state: { lastRunAt: '2026-06-02T00:00:00.000Z', lastStatus: 'partial', error: 'webdav 503 <down>' },
        });
      }
      if (u === '/api/backup/auto/run' && method === 'POST') {
        if (runMode === 'partial') {
          return jsonResponse(502, {
            ok: false,
            partial: true,
            error: 'webdav 503 <down>',
            backup: { file: 'auto-<partial>.json', size: 1024, mtime: '2026-06-02T00:00:00.000Z' },
            message: '自动备份已保存，但远端上传失败',
            state: { lastRunAt: '2026-06-02T00:00:00.000Z', lastStatus: 'partial', error: 'webdav 503 <down>' },
          });
        }
        return jsonResponse(500, { ok: false, error: 'disk <full>' });
      }
      return jsonResponse(200, { ok: true });
    };

    const runBtn = env.ensure('backup-auto-run');
    runBtn.innerHTML = '<span>立即备份</span>';
    const resultEl = env.ensure('backup-auto-result');
    const listEl = env.ensure('backup-auto-list');
    const stateEl = env.ensure('backup-auto-state');

    // 502 partial：本地已保存，仅远端失败
    await backupUi.runAutoBackup();
    await flush();
    assert.match(resultEl.textContent, /已保存/, '应明确提示本地备份已保存');
    assert.ok(resultEl.textContent.includes('auto-<partial>.json'), '应展示本地备份文件名');
    assert.ok(resultEl.textContent.includes('webdav 503 <down>'), '应保留远端错误详情');
    assert.doesNotMatch(resultEl.textContent, /立即备份失败/, 'partial 不应显示为纯失败');
    assert.ok(resultEl.classList.contains('warn'), '结果应以警告样式展示');
    const partialGetCount = calls.filter((c) => c.method === 'GET' && c.url === '/api/backup/auto').length;
    assert.ok(partialGetCount >= 1, 'partial 后应刷新自动备份列表与状态卡片');
    assert.ok(listEl.innerHTML.includes('auto-new.json'), '列表应刷新为新数据');
    assert.ok(stateEl.innerHTML.includes('webdav 503 &lt;down&gt;'), '状态卡片应刷新并转义错误');
    const lastToast = stack.children[stack.children.length - 1];
    assert.ok(lastToast, '应弹出提示');
    assert.match(lastToast.className, /\bwarn\b/, 'toast 应为警告样式');
    assert.ok(lastToast.innerHTML.includes('auto-&lt;partial&gt;.json'), 'toast 动态文件名应转义');
    assert.equal(runBtn.disabled, false, '按钮应恢复');

    // 其它错误（如 500）仍按失败提示
    calls.length = 0;
    runMode = 'fail';
    await backupUi.runAutoBackup();
    await flush();
    assert.match(resultEl.textContent, /立即备份失败/);
    assert.ok(resultEl.textContent.includes('disk <full>'));
    assert.ok(resultEl.classList.contains('err'));
    assert.equal(
      calls.filter((c) => c.method === 'GET' && c.url === '/api/backup/auto').length,
      0,
      '非 partial 失败不额外刷新列表',
    );
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});

// ============================================================
// FE-10：charts 失败判定优先显式 ok
// ============================================================

test('FE-10 charts.js：失败判定优先显式 ok，4xx+ok:true 不标红且与可用率一致，缺 ok 才回退 status', async () => {
  const env = createDomHarness();
  try {
    const dir = copyJs('fe10-charts');
    const chartsNs = await import(pathToFileURL(path.join(dir, 'charts.js')).href);
    const base = Date.UTC(2026, 11, 21, 0, 0, 0);

    // 显式 ok 优先
    assert.equal(chartsNs.isFailedSample({ t: base, latency: 20, ok: true, status: 404 }), false, '404+ok:true 不算失败');
    assert.equal(chartsNs.isFailedSample({ t: base, latency: 20, ok: 'true', status: 404 }), false);
    assert.equal(chartsNs.isFailedSample({ t: base, latency: 20, ok: false, status: 500 }), true);
    assert.equal(chartsNs.isFailedSample({ t: base, latency: 20, ok: false, status: 200 }), true, 'ok:false 优先于 status');
    assert.equal(chartsNs.isFailedSample({ t: base, latency: 20, ok: true, status: 500 }), false, 'ok:true 优先于 status');
    assert.equal(chartsNs.isFailedSample({ t: base, latency: 20, status: 404 }), false, 'ok 缺失时回退 status<500 可达正常（4xx 不标红）');
    assert.equal(chartsNs.isFailedSample({ t: base, latency: 20, status: 200 }), false);
    assert.equal(chartsNs.isFailedSample({ t: base, latency: 20, status: 500 }), true, 'ok 缺失时 5xx 判失败');
    assert.equal(chartsNs.isFailedSample({ t: base, latency: 20, status: 0 }), true, 'ok 缺失时 status 0 无效判失败');
    assert.equal(chartsNs.isFailedSample({ t: base, latency: 20, ok: 'weird', status: 404 }), false, 'ok 无法解析时回退 status<500');
    assert.equal(chartsNs.isFailedSample({ t: base, latency: 20, ok: 'weird', status: 500 }), true, 'ok 无法解析时回退 status>=500');
    assert.equal(chartsNs.isFailedSample({ t: base, latency: 20, ok: 0, status: 200 }), true, '数值 0 视为失败');
    assert.equal(chartsNs.isFailedSample({ t: base, latency: 20, ok: 1, status: 404 }), false, '数值 1 视为正常');

    // 与可用率一致：同一行 100% 可用且无失败标记
    const ok404Points = [
      { t: base, latency: 20, ok: true, status: 404 },
      { t: base + 60000, latency: 18, ok: true, status: 404 },
    ];
    assert.equal(chartsNs.computeUptime(ok404Points), 1);
    const coords = chartsNs.sampleCoords(ok404Points, 240, 28);
    assert.equal(coords[0].failed, false);
    assert.equal(coords[0].ok, true);
    assert.equal(coords[1].failed, false);
    assert.equal(coords[1].ok, true);

    // tooltip 不标失败
    const tip = chartsNs.formatSampleTooltip({ t: base, latency: 20, ok: true, status: 404 });
    assert.ok(tip.includes('404'), 'tooltip 应保留状态码');
    assert.ok(tip.includes('正常'), '404+ok:true tooltip 应显示正常');
    assert.ok(!tip.includes('失败'), '404+ok:true tooltip 不应标失败');
    const tipHtml = chartsNs.renderSampleTooltipHtml({ t: base, latency: 20, ok: true, status: 404 });
    assert.ok(tipHtml.includes('404'));
    assert.ok(!tipHtml.includes('失败'));
    // 来自 data 属性的样本（buildSparkline 生成的 ok/failed 字符串）
    const attrTip = chartsNs.formatSampleTooltip({ t: base, latency: 20, status: '404', ok: 'true', failed: 'false' });
    assert.ok(!attrTip.includes('失败'));
    const missingOkTip = chartsNs.formatSampleTooltip({ t: base, latency: 20, status: '404' });
    assert.ok(missingOkTip.includes('正常'), 'ok 缺失且 404 按统一口径视为可达正常');
    assert.ok(!missingOkTip.includes('失败'), 'ok 缺失且 404 不得标失败');
    const missingOk500Tip = chartsNs.formatSampleTooltip({ t: base, latency: 20, status: '500' });
    assert.ok(missingOk500Tip.includes('失败'), 'ok 缺失且 500 应标失败');
    assert.ok(!missingOk500Tip.includes('正常'));
    const explicitFailTip = chartsNs.formatSampleTooltip({ t: base, latency: 0, status: 500, ok: false });
    assert.ok(explicitFailTip.includes('失败'));

    // 渲染：404+ok:true 行无 has-error、无红色失败点/段
    const container = env.ensure('perf-line-chart');
    env.ensure('perf-tooltip');
    chartsNs.renderPerfLineChart(
      container,
      { 'app-ok:cdn': ok404Points },
      { 'app-ok': { name: '正常应用' } },
      { mode: 'latency', rangeMs: 3600000, now: base + 120000 },
    );
    const okHtml = container.innerHTML;
    assert.match(okHtml, /class="perf-line-row"/, '404+ok:true 行不应带 has-error');
    assert.ok(!okHtml.includes('has-error'), '404+ok:true 不应标红整行');
    assert.ok(!okHtml.includes('perf-line-fail-dot'), '404+ok:true 不应绘制失败点');
    assert.ok(!okHtml.includes('perf-line-fail"'), '404+ok:true 不应绘制失败段');
    assert.ok(okHtml.includes('100.0%'), '可用率应为 100.0%');
    assert.ok(okHtml.includes('data-ok="true"'));
    assert.ok(okHtml.includes('data-failed="false"'));

    // 对照：ok:false 500 仍标红
    const failPoints = [
      { t: base, latency: 20, ok: false, status: 500 },
      { t: base + 60000, latency: 0, ok: false, status: 500 },
    ];
    chartsNs.renderPerfLineChart(
      container,
      { 'app-fail:cdn': failPoints },
      { 'app-fail': { name: '失败应用' } },
      { mode: 'latency', rangeMs: 3600000, now: base + 120000 },
    );
    const failHtml = container.innerHTML;
    assert.ok(failHtml.includes('has-error'), 'ok:false 行应标红');
    assert.ok(failHtml.includes('perf-line-fail-dot'), 'ok:false 应绘制失败点');
    assert.ok(failHtml.includes('perf-line-fail"'), '连续失败应绘制失败段');
    assert.ok(failHtml.includes('0.0%'));
  } finally {
    env.restore();
  }
});

// ============================================================
// FE-11：证书采集失败徽章
// ============================================================

test('FE-11 certs-ui：configured:true+matched:false+ok:false+error 显示 danger「采集失败」而非「未匹配」', async () => {
  const env = createDomHarness();
  try {
    const dir = copyJs('fe11-certs');
    const certsNs = await import(pathToFileURL(path.join(dir, 'certs-ui.js')).href);

    // 真实后端采集失败形状：configured:true, matched:false, ok:false, error
    const failHtml = certsNs.renderCertsHtml({
      ok: true,
      checkedAt: '2026-12-21T01:02:03.000Z',
      certs: [
        {
          kind: 'esa-cdn',
          domain: 'err.cdn.example.test',
          configured: true,
          matched: false,
          ok: false,
          notAfter: null,
          daysLeft: null,
          error: 'timeout <x>',
        },
      ],
    });
    assert.ok(failHtml.includes('certs-item level-danger'), '采集失败条目应为 danger 级别');
    assert.ok(failHtml.includes('badge certs-badge danger'), '徽章应为 danger');
    assert.ok(failHtml.includes('采集失败'), '徽章应显示「采集失败」');
    assert.ok(!failHtml.includes('未匹配'), '采集失败不应显示「未匹配」');
    assert.ok(failHtml.includes('timeout &lt;x&gt;'), '错误详情应转义展示');

    // 仅有 errorText 时也按采集失败
    const errorOnlyHtml = certsNs.renderCertsHtml({
      ok: true,
      certs: [
        { kind: 'lucky-nas', domain: 'a.nas.example.test', configured: true, matched: true, error: 'auth failed' },
      ],
    });
    assert.ok(errorOnlyHtml.includes('采集失败'));
    assert.ok(errorOnlyHtml.includes('level-danger'));

    // 真正未匹配（无错误且 ok 非 false）：warn「未匹配」
    const unmatchedHtml = certsNs.renderCertsHtml({
      ok: true,
      certs: [
        { kind: 'lucky-nas', domain: 'none.nas.example.test', configured: true, matched: false, ok: true, error: '' },
      ],
    });
    assert.ok(unmatchedHtml.includes('未匹配'), '无错误未匹配应显示「未匹配」');
    assert.ok(unmatchedHtml.includes('level-warn'));
    assert.ok(!unmatchedHtml.includes('采集失败'));

    // 未配置优先于错误：configured:false 仍为「未配置」
    const unconfiguredHtml = certsNs.renderCertsHtml({
      ok: true,
      certs: [
        { kind: 'lucky-nas', domain: 'missing.example.test', configured: false, matched: false, ok: false, error: 'not configured' },
      ],
    });
    assert.ok(unconfiguredHtml.includes('未配置'));
    assert.ok(unconfiguredHtml.includes('level-muted'));
    assert.ok(!unconfiguredHtml.includes('采集失败'));
    assert.ok(!unconfiguredHtml.includes('未匹配'));
  } finally {
    env.restore();
  }
});

// ============================================================
// FE-12：快照恢复零勾选保护
// ============================================================

test('FE-12 maintenance restoreSnapshot：diff 含应用但全部取消勾选时中止提示，不发请求；全选整包、部分传 appIds', async () => {
  const env = createDomHarness();
  const controls = installDiffModal(env);
  const realFetch = globalThis.fetch;
  const calls = [];
  let diffPayload = sampleDiff();
  try {
    const dir = copyJs('fe12-restore');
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
          config: { apps: [] },
        });
      }
      if (u.includes('/api/snapshots')) return jsonResponse(200, { ok: true, snapshots: [] });
      return jsonResponse(200, { ok: true });
    };

    // 1) 全部取消勾选：中止并提示，不调用 restoreSnapshot
    const btn = env.ensure('restore-btn-empty');
    btn.innerHTML = '<span>回滚</span>';
    const pEmpty = maintenance.restoreSnapshot('snapshot-empty.json', btn);
    await waitFor(() => controls.modal.classList.contains('hidden') === false);
    assert.equal(controls.parseBoxes().length, 3);
    controls.setUnchecked(['app-add', 'app-rem', 'app-chg']);
    controls.ok.onclick();
    await pEmpty;
    await flush();
    const restoreCallsEmpty = calls.filter((c) => c.url.includes('/api/snapshots/restore'));
    assert.equal(restoreCallsEmpty.length, 0, '零勾选不得发送恢复请求');
    assert.equal(
      calls.some((c) => c.method === 'POST'),
      false,
      '零勾选不得发送任何 POST',
    );
    assert.equal(controls.modal.classList.contains('hidden'), true, '模态应关闭');
    assert.equal(btn.disabled, false, '按钮应恢复可用');
    assert.match(env.getElement('deploy-result').textContent, /请至少选择一个应用/, '应显示至少选择一个应用的提示');
    const logText = env
      .getElement('logs')
      .children.map((c) => c.textContent || '')
      .join('\n');
    assert.match(logText, /请至少选择一个应用/, '应记录回滚日志提示');
    assert.ok(!logText.includes('已恢复'), '零勾选不得记录恢复成功');

    // 2) 全选：走整包恢复（不传 appIds）
    calls.length = 0;
    const pFull = maintenance.restoreSnapshot('snapshot-full.json');
    await waitFor(() => controls.modal.classList.contains('hidden') === false);
    controls.setUnchecked([]);
    controls.ok.onclick();
    await pFull;
    await flush();
    const restoreFull = calls.filter((c) => c.url.includes('/api/snapshots/restore'));
    assert.equal(restoreFull.length, 1);
    assert.deepEqual(restoreFull[0].body, { file: 'snapshot-full.json' });

    // 3) 部分选择：只传选中的 appIds
    calls.length = 0;
    const pPartial = maintenance.restoreSnapshot('snapshot-partial.json');
    await waitFor(() => controls.modal.classList.contains('hidden') === false);
    controls.setUnchecked(['app-chg']);
    controls.ok.onclick();
    await pPartial;
    await flush();
    const restorePartial = calls.filter((c) => c.url.includes('/api/snapshots/restore'));
    assert.equal(restorePartial.length, 1);
    assert.equal(restorePartial[0].body.file, 'snapshot-partial.json');
    assert.deepEqual(restorePartial[0].body.appIds, ['app-add', 'app-rem']);

    // 4) diff 无应用差异：仍走整包恢复，不受零勾选保护影响
    calls.length = 0;
    diffPayload = {
      apps: { added: [], removed: [], changed: [] },
      settings: [{ path: 'gateway.listenPort', before: 8443, after: 9443 }],
      summary: { added: 0, removed: 0, changed: 0, settings: 1 },
    };
    const pSettings = maintenance.restoreSnapshot('snapshot-settings-only.json');
    await waitFor(() => controls.modal.classList.contains('hidden') === false);
    controls.setUnchecked([]);
    controls.ok.onclick();
    await pSettings;
    await flush();
    const restoreSettings = calls.filter((c) => c.url.includes('/api/snapshots/restore'));
    assert.equal(restoreSettings.length, 1);
    assert.deepEqual(restoreSettings[0].body, { file: 'snapshot-settings-only.json' });
  } finally {
    globalThis.fetch = realFetch;
    env.restore();
  }
});
