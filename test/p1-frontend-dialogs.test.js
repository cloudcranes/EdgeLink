// P1 前端弹窗/口令/删除预览行为测试（离线，不触网；复制 public/js 到临时目录按 ESM 加载）
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-frontend-dialogs-'));
const jsDstDir = path.join(tmpDir, 'js');
const jsSrcDir = path.join(__dirname, '..', 'public', 'js');

let ui;
let apiModule;
let api;
let existing;

// ---------- 最小 fake DOM（支撑 ui.js 的 confirm/prompt 与 existing.js 的 appendLog） ----------

class FakeClassList {
  constructor(initial = '') {
    this._set = new Set();
    this.setFromString(initial);
  }
  setFromString(value) {
    this._set = new Set(String(value).split(/\s+/).filter(Boolean));
  }
  add(...names) {
    names.forEach((n) => this._set.add(n));
  }
  remove(...names) {
    names.forEach((n) => this._set.delete(n));
  }
  toggle(name, force) {
    if (force === undefined) {
      if (this._set.has(name)) {
        this._set.delete(name);
        return false;
      }
      this._set.add(name);
      return true;
    }
    if (force) {
      this._set.add(name);
      return true;
    }
    this._set.delete(name);
    return false;
  }
  contains(name) {
    return this._set.has(name);
  }
  toString() {
    return Array.from(this._set).join(' ');
  }
}

class FakeTextNode {
  constructor(text) {
    this.nodeType = 3;
    this._text = String(text);
    this.parentNode = null;
  }
  get textContent() {
    return this._text;
  }
  set textContent(v) {
    this._text = String(v);
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
}

class FakeElement {
  constructor(tagName = 'div', { id = '', className = '', attrs = {}, dataset = {} } = {}) {
    this.nodeType = 1;
    this.tagName = String(tagName).toUpperCase();
    this.id = id;
    this.classList = new FakeClassList(className);
    this.attrs = { ...attrs };
    this.dataset = { ...dataset };
    this.children = [];
    this.parentNode = null;
    this._innerHTML = '';
    this._textContent = '';
    this._listeners = new Map();
    this.value = '';
    this.style = {};
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.onclick = null;
    this.focusCount = 0;
    this.selectCount = 0;
  }
  get className() {
    return this.classList.toString();
  }
  set className(v) {
    this.classList.setFromString(String(v));
  }
  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(v) {
    this._innerHTML = String(v);
    for (const child of this.children) child.parentNode = null;
    this.children = [];
  }
  get textContent() {
    if (this.children.length) return this._textContent + this.children.map((c) => c.textContent).join('');
    return this._textContent;
  }
  set textContent(v) {
    this._textContent = String(v);
    for (const child of this.children) child.parentNode = null;
    this.children = [];
  }
  appendChild(child) {
    if (child.parentNode) child.remove();
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
  setAttribute(name, value) {
    this.attrs[name] = String(value);
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
  }
  removeAttribute(name) {
    delete this.attrs[name];
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }
  dispatchEvent(event) {
    const type = event.type;
    if (type === 'click' && typeof this.onclick === 'function') this.onclick(event);
    for (const fn of Array.from(this._listeners.get(type) || [])) fn(event);
  }
  click() {
    this.dispatchEvent({
      type: 'click',
      target: this,
      preventDefault() {},
      stopPropagation() {},
    });
  }
  focus() {
    this.focusCount += 1;
  }
  select() {
    this.selectCount += 1;
  }
  matches(selector) {
    const s = String(selector).trim();
    if (!s) return false;
    if (s.startsWith('#')) return this.id === s.slice(1);
    if (/^\.[A-Za-z0-9_-]+$/.test(s)) return this.classList.contains(s.slice(1));
    const attr = s.match(/^\[([A-Za-z0-9_-]+)\]$/);
    if (attr) return Object.prototype.hasOwnProperty.call(this.attrs, attr[1]);
    return false;
  }
  querySelector(selector) {
    for (const child of this.children) {
      if (child.nodeType === 1 && child.matches(selector)) return child;
      if (typeof child.querySelector === 'function') {
        const found = child.querySelector(selector);
        if (found) return found;
      }
    }
    return null;
  }
  querySelectorAll(selector) {
    const result = [];
    const walk = (el) => {
      for (const child of el.children || []) {
        if (child.nodeType === 1 && child.matches(selector)) result.push(child);
        walk(child);
      }
    };
    walk(this);
    return result;
  }
}

class FakeDocument {
  constructor() {
    this._byId = new Map();
    this._elements = [];
    this._listeners = new Map();
    this.createdInputs = [];
    this.documentElement = new FakeElement('html');
    this._elements.push(this.documentElement);
    this.body = new FakeElement('body');
    this._elements.push(this.body);
  }
  createElement(tag) {
    const el = new FakeElement(tag);
    this._elements.push(el);
    if (String(tag).toLowerCase() === 'input') this.createdInputs.push(el);
    return el;
  }
  createEl(tag, opts = {}) {
    const el = new FakeElement(tag, opts);
    this._elements.push(el);
    if (el.id) this._byId.set(el.id, el);
    if (String(tag).toLowerCase() === 'input') this.createdInputs.push(el);
    return el;
  }
  createTextNode(text) {
    return new FakeTextNode(text);
  }
  getElementById(id) {
    return this._byId.get(id) || null;
  }
  querySelector(selector) {
    for (const el of this._elements) {
      if (typeof el.matches === 'function' && el.matches(selector)) return el;
    }
    return null;
  }
  querySelectorAll(selector) {
    return this._elements.filter((el) => typeof el.matches === 'function' && el.matches(selector));
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }
  dispatchEvent(event) {
    const set = this._listeners.get(event.type);
    for (const fn of Array.from(set || [])) fn(event);
  }
  dispatchKey(key) {
    this.dispatchEvent({ type: 'keydown', key });
  }
  listenerCount(type) {
    return (this._listeners.get(type) || new Set()).size;
  }
  listeners(type) {
    return Array.from(this._listeners.get(type) || []);
  }
}

function createFakeDom() {
  const document = new FakeDocument();
  const modal = document.createEl('div', { id: 'confirm-modal', className: 'modal hidden' });
  const title = document.createEl('h3', { id: 'confirm-title' });
  const body = document.createEl('div', { id: 'confirm-body' });
  const closeBtn = document.createEl('button', { attrs: { 'data-confirm-close': '' } });
  const cancelBtn = document.createEl('button', { attrs: { 'data-confirm-cancel': '' } });
  const okBtn = document.createEl('button', { attrs: { 'data-confirm-ok': '' }, className: 'btn btn-primary' });
  modal.appendChild(title);
  modal.appendChild(body);
  modal.appendChild(closeBtn);
  modal.appendChild(cancelBtn);
  modal.appendChild(okBtn);
  const logs = document.createEl('ul', { id: 'logs' });
  const empty = document.createEl('li', { className: 'empty' });
  empty.textContent = '暂无日志';
  logs.appendChild(empty);
  const existingBody = document.createEl('div', { id: 'existing-rules-body' });
  document.body.appendChild(logs);
  document.body.appendChild(existingBody);
  const window = {
    lucide: { createIcons() {} },
    confirm: () => false,
    prompt: () => null,
    setTimeout: (...args) => setTimeout(...args),
    clearTimeout: (...args) => clearTimeout(...args),
  };
  return { document, window, modal, title, body, closeBtn, cancelBtn, okBtn, logs };
}

function useDom(dom) {
  globalThis.document = dom.document;
  globalThis.window = dom.window;
  return dom;
}

function createFakeStorage() {
  const map = new Map();
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    clear() {
      map.clear();
    },
  };
}

function jsonResponse(status, data) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('waitFor 超时');
}

function cancelOpenDialog(dom) {
  const modal = dom?.modal;
  if (!modal || modal.classList.contains('hidden')) return;
  const cancelBtn = modal.querySelector('[data-confirm-cancel]');
  if (cancelBtn && typeof cancelBtn.onclick === 'function') {
    cancelBtn.onclick();
  } else if (typeof modal.onclick === 'function') {
    modal.onclick({ target: modal });
  }
}

before(async () => {
  fs.cpSync(jsSrcDir, jsDstDir, { recursive: true });
  fs.writeFileSync(path.join(jsDstDir, 'package.json'), JSON.stringify({ type: 'module' }));
  const load = (name) => import(pathToFileURL(path.join(jsDstDir, name)).href);
  ui = await load('ui.js');
  apiModule = await load('api.js');
  api = apiModule.api;
  existing = await load('existing.js');
});

after(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 清理临时目录失败不影响测试结果
  }
});

// ---------- confirmDialog 三态 ----------

test('confirmDialog：确认按钮 resolve(true) 并清理监听', async () => {
  const dom = useDom(createFakeDom());
  const p = ui.confirmDialog({
    title: '删除 ESA 加速域名',
    message: '确认？',
    okLabel: '删除',
    cancelLabel: '取消',
    danger: true,
  });
  assert.equal(dom.modal.classList.contains('hidden'), false);
  assert.match(dom.title.innerHTML, /删除 ESA 加速域名/);
  assert.equal(dom.body.textContent, '确认？');
  assert.match(dom.okBtn.innerHTML, /删除/);
  assert.equal(dom.cancelBtn.textContent, '取消');
  assert.equal(dom.okBtn.classList.contains('btn-danger'), true);
  assert.equal(dom.document.listenerCount('keydown'), 1);
  dom.okBtn.click();
  assert.equal(await p, true);
  assert.equal(dom.modal.classList.contains('hidden'), true);
  assert.equal(dom.document.listenerCount('keydown'), 0);
});

test('confirmDialog：显式取消按钮 resolve(false)', async () => {
  const dom = useDom(createFakeDom());
  const p = ui.confirmDialog({ title: 'T', message: 'M', cancelLabel: '只删 ESA' });
  assert.equal(dom.cancelBtn.textContent, '只删 ESA');
  dom.cancelBtn.click();
  assert.equal(await p, false);
  assert.equal(dom.modal.classList.contains('hidden'), true);
  assert.equal(dom.document.listenerCount('keydown'), 0);
});

test('confirmDialog：Esc resolve(null)', async () => {
  const dom = useDom(createFakeDom());
  const p = ui.confirmDialog({ title: 'T', message: 'M' });
  dom.document.dispatchKey('Escape');
  assert.equal(await p, null);
  assert.equal(dom.document.listenerCount('keydown'), 0);
});

test('confirmDialog：关闭按钮 resolve(null)', async () => {
  const dom = useDom(createFakeDom());
  const p = ui.confirmDialog({ title: 'T', message: 'M' });
  dom.closeBtn.click();
  assert.equal(await p, null);
  assert.equal(dom.document.listenerCount('keydown'), 0);
});

test('confirmDialog：点遮罩 resolve(null)', async () => {
  const dom = useDom(createFakeDom());
  const p = ui.confirmDialog({ title: 'T', message: 'M' });
  dom.modal.click();
  assert.equal(await p, null);
  assert.equal(dom.document.listenerCount('keydown'), 0);
});

// ---------- promptDialog 覆盖清理 ----------

test('promptDialog 被覆盖时旧 Promise 结束且旧 keydown 监听与旧输入框被清理', async () => {
  const dom = useDom(createFakeDom());
  const oldPromise = ui.promptDialog({ title: '旧口令', message: '旧', inputType: 'password' });
  assert.equal(dom.document.listenerCount('keydown'), 1);
  const oldListener = dom.document.listeners('keydown')[0];
  const oldInput = dom.document.createdInputs[0];
  assert.ok(oldInput, '第一次弹窗应创建输入框');
  assert.equal(dom.body.children.length, 1);

  const newPromise = ui.promptDialog({ title: '新口令', message: '新', inputType: 'password' });
  const oldResult = await oldPromise;
  assert.ok(oldResult === false || oldResult === null, `旧弹窗 Promise 应结束，实际=${oldResult}`);
  assert.equal(dom.document.createdInputs.length, 2);
  assert.equal(oldInput.parentNode, null, '旧输入框应被移除');
  assert.equal(dom.body.children.length, 1, '只保留新输入框');
  assert.equal(dom.document.listenerCount('keydown'), 1, '旧 keydown 监听应清理，仅剩新弹窗监听');
  assert.notEqual(dom.document.listeners('keydown')[0], oldListener);

  const newInput = dom.document.createdInputs[1];
  newInput.value = 'new-secret';
  dom.okBtn.click();
  assert.equal(await newPromise, 'new-secret');
  assert.equal(dom.document.listenerCount('keydown'), 0);
  assert.equal(dom.body.children.length, 0);
});

// ---------- api.js 401 单飞 ----------

test(
  'api.js 并发 401 只弹一次口令框，输入新口令后两个请求都用新 token 重试成功',
  { timeout: 5000 },
  async () => {
    const dom = useDom(createFakeDom());
    globalThis.sessionStorage = createFakeStorage();
    apiModule.setToken('old-token');

    const fetchCalls = [];
    let initial401Count = 0;
    let releaseInitial;
    const initialGate = new Promise((resolve) => {
      releaseInitial = resolve;
    });
    globalThis.fetch = async (url, opts = {}) => {
      const token = (opts.headers || {})['X-Panel-Token'] || '';
      fetchCalls.push({ url: String(url), token });
      if (token !== 'new-token') {
        initial401Count += 1;
        if (initial401Count >= 2) releaseInitial();
        await initialGate;
        return jsonResponse(401, { ok: false, error: '口令失效' });
      }
      return jsonResponse(200, { ok: true, url: String(url), token });
    };

    const p1 = api.fetchStatus();
    const p2 = api.fetchSummary();
    const all = Promise.allSettled([p1, p2]);
    try {
      await waitFor(() => initial401Count >= 2);
      releaseInitial();
      await waitFor(() => dom.document.createdInputs.length >= 1);
      // 给两个 401 分支都进入等待 promptForTokenOnce 的时间
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(dom.document.createdInputs.length, 1, '并发 401 只应创建一个口令输入框');
      assert.equal(dom.modal.classList.contains('hidden'), false);
      const input = dom.document.createdInputs[0];
      input.value = 'new-token';
      dom.okBtn.click();

      const [r1, r2] = await all;
      assert.equal(r1.status, 'fulfilled', r1.reason?.message);
      assert.equal(r2.status, 'fulfilled', r2.reason?.message);
      assert.equal(r1.value.ok, true);
      assert.equal(r2.value.ok, true);
      assert.equal(apiModule.getToken(), 'new-token');
      const retried = fetchCalls.filter((c) => c.token === 'new-token');
      assert.equal(retried.length, 2, '两个请求都应用新 token 重试');
      assert.deepEqual(
        retried.map((c) => c.url).sort(),
        ['/api/status', '/api/summary'].sort(),
      );
    } finally {
      cancelOpenDialog(dom);
      await Promise.race([all, new Promise((resolve) => setTimeout(resolve, 50))]);
    }
  },
);

test(
  'api.js 旧请求 401 在新 token 已写入后到达：不清空新 token、不再弹窗、直接用新 token 重试',
  { timeout: 5000 },
  async () => {
    const dom = useDom(createFakeDom());
    globalThis.sessionStorage = createFakeStorage();
    apiModule.setToken('old-token');

    const fetchCalls = [];
    let staleStarted = false;
    let releaseStale;
    const staleGate = new Promise((resolve) => {
      releaseStale = resolve;
    });
    globalThis.fetch = async (url, opts = {}) => {
      const token = (opts.headers || {})['X-Panel-Token'] || '';
      const u = String(url);
      fetchCalls.push({ url: u, token });
      if (u === '/api/status' && token === 'old-token') {
        staleStarted = true;
        await staleGate;
        return jsonResponse(401, { ok: false, error: '口令失效' });
      }
      if (token !== 'new-token') {
        return jsonResponse(401, { ok: false, error: '口令失效' });
      }
      return jsonResponse(200, { ok: true, url: u, token });
    };

    const stalePromise = api.fetchStatus();
    const staleHandled = stalePromise.then(
      (value) => ({ settled: true, value }),
      (error) => ({ settled: true, error }),
    );
    const secondPromise = api.fetchSummary();
    const secondHandled = secondPromise.then(
      (value) => ({ settled: true, value }),
      (error) => ({ settled: true, error }),
    );
    try {
      await waitFor(() => staleStarted && dom.document.createdInputs.length >= 1);
      assert.equal(dom.document.createdInputs.length, 1);
      const input = dom.document.createdInputs[0];
      input.value = 'new-token';
      dom.okBtn.click();

      const second = await secondHandled;
      assert.equal(second.settled, true);
      assert.equal(second.error, undefined);
      assert.equal(second.value.ok, true);
      assert.equal(apiModule.getToken(), 'new-token');

      releaseStale();
      const stale = await Promise.race([
        staleHandled,
        new Promise((resolve) => setTimeout(() => resolve({ settled: false }), 300)),
      ]);
      assert.equal(stale.settled, true, '旧请求应直接用新 token 重试完成，不得再次弹窗等待');
      assert.equal(stale.error, undefined);
      assert.equal(stale.value.ok, true);
      assert.equal(dom.document.createdInputs.length, 1, '旧请求不得再次弹窗');
      assert.equal(apiModule.getToken(), 'new-token', '新 token 不得被旧请求的 401 清空');
      const statusCalls = fetchCalls.filter((c) => c.url === '/api/status');
      assert.deepEqual(
        statusCalls.map((c) => c.token),
        ['old-token', 'new-token'],
      );
      assert.equal(dom.modal.classList.contains('hidden'), true);
    } finally {
      cancelOpenDialog(dom);
      releaseStale();
      await Promise.race([staleHandled, new Promise((resolve) => setTimeout(resolve, 100))]);
      await Promise.race([secondHandled, new Promise((resolve) => setTimeout(resolve, 100))]);
    }
  },
);

// ---------- existing.js deleteEsaRecord 三态确认 ----------

function setupEsaDeleteFetch(plan) {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    const u = String(url);
    calls.push({ url: u, method });
    if (u.includes('dryRun=1')) {
      return jsonResponse(200, { ok: true, dryRun: true, willRemove: plan });
    }
    return jsonResponse(200, { ok: true, deleted: true, logs: [] });
  };
  return calls;
}

function latestLogs(dom) {
  return dom.logs.children.map((li) => ({ cls: li.className, text: li.textContent }));
}

test(
  'existing.js deleteEsaRecord：有 ddnsSub 弹确认框；取消/关闭/Esc/点遮罩均视为取消且不调用删除 API',
  { timeout: 5000 },
  async () => {
    for (const action of ['escape', 'close', 'backdrop', 'cancel']) {
      const dom = useDom(createFakeDom());
      globalThis.sessionStorage = createFakeStorage();
      const calls = setupEsaDeleteFetch({ name: 'app1.cdn.alanmaster.top', ddnsSub: 'app1.cdn' });
      const done = existing.deleteEsaRecord('9001', 'app1.cdn.alanmaster.top');
      await waitFor(() => !dom.modal.classList.contains('hidden') && dom.title.innerHTML.includes('删除 ESA 加速域名'));

      assert.match(dom.title.innerHTML, /删除 ESA 加速域名/);
      assert.match(dom.body.textContent, /app1\.cdn\.alanmaster\.top/);
      assert.match(dom.body.textContent, /app1\.cdn/);
      assert.match(dom.body.textContent, /Lucky DDNS/);
      assert.match(dom.body.textContent, /CNAME/);
      assert.match(dom.okBtn.innerHTML, /删除 ESA/);
      assert.equal(dom.cancelBtn.textContent, '取消');
      assert.equal(dom.okBtn.classList.contains('btn-danger'), true);
      assert.ok(dom.body.querySelector('.confirm-checkbox'), '应提供「同时删除 CNAME」复选框');

      if (action === 'escape') dom.document.dispatchKey('Escape');
      else if (action === 'close') dom.closeBtn.click();
      else if (action === 'cancel') dom.cancelBtn.click();
      else dom.modal.click();

      await done;
      assert.equal(calls.length, 1, `${action} 后不得调用删除 API`);
      assert.ok(calls[0].url.includes('dryRun=1'));
      const logs = latestLogs(dom);
      assert.ok(
        logs.some((l) => l.cls.includes('warn') && l.text.includes('用户取消：app1.cdn.alanmaster.top')),
        `${action} 应记录 warn 日志，实际：${JSON.stringify(logs)}`,
      );
    }
  },
);

test('existing.js deleteEsaRecord：默认确认仅删 ESA（purgeDdns=false）', { timeout: 5000 }, async () => {
  const dom = useDom(createFakeDom());
  globalThis.sessionStorage = createFakeStorage();
  const calls = setupEsaDeleteFetch({ name: 'app1.cdn.alanmaster.top', ddnsSub: 'app1.cdn' });
  const done = existing.deleteEsaRecord('9001', 'app1.cdn.alanmaster.top');
  await waitFor(() => !dom.modal.classList.contains('hidden') && dom.title.innerHTML.includes('删除 ESA 加速域名'));
  dom.okBtn.click();
  await done;
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.includes('dryRun=1'));
  assert.equal(calls[1].url, '/api/esa/record/9001');
  assert.equal(calls[1].url.includes('purgeDdns'), false);
  const logs = latestLogs(dom);
  assert.ok(
    logs.some((l) => l.text.includes('app1.cdn.alanmaster.top 已删除') && !l.text.includes('含 DDNS CNAME')),
    JSON.stringify(logs),
  );
});

test('existing.js deleteEsaRecord：勾选连带删除 → purgeDdns=true 真删', { timeout: 5000 }, async () => {
  const dom = useDom(createFakeDom());
  globalThis.sessionStorage = createFakeStorage();
  const calls = setupEsaDeleteFetch({ name: 'app1.cdn.alanmaster.top', ddnsSub: 'app1.cdn' });
  const done = existing.deleteEsaRecord('9001', 'app1.cdn.alanmaster.top');
  await waitFor(() => !dom.modal.classList.contains('hidden') && dom.title.innerHTML.includes('删除 ESA 加速域名'));
  const checkbox = dom.document.createdInputs[dom.document.createdInputs.length - 1];
  assert.ok(checkbox, '应渲染复选框');
  checkbox.checked = true;
  dom.okBtn.click();
  await done;
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.includes('dryRun=1'));
  assert.equal(calls[1].url, '/api/esa/record/9001?purgeDdns=1');
  const logs = latestLogs(dom);
  assert.ok(
    logs.some((l) => l.text.includes('app1.cdn.alanmaster.top 已删除（含 DDNS CNAME）')),
    JSON.stringify(logs),
  );
});

test('existing.js deleteEsaRecord：无 ddnsSub 保持原单确认逻辑（取消中止，确认继续）', { timeout: 5000 }, async () => {
  // 取消（取消按钮 → false → 中止）
  let dom = useDom(createFakeDom());
  globalThis.sessionStorage = createFakeStorage();
  let calls = setupEsaDeleteFetch({ name: 'app1.cdn.alanmaster.top' });
  let done = existing.deleteEsaRecord('9001', 'app1.cdn.alanmaster.top');
  await waitFor(() => !dom.modal.classList.contains('hidden') && dom.cancelBtn.textContent === '取消');
  assert.match(dom.body.textContent, /确认删除 ESA 加速域名 app1\.cdn\.alanmaster\.top/);
  assert.equal(dom.okBtn.innerHTML.includes('连带删除'), false);
  dom.cancelBtn.click();
  await done;
  assert.equal(calls.length, 1, '取消后不得调用删除 API');
  assert.ok(latestLogs(dom).some((l) => l.cls.includes('warn') && l.text.includes('用户取消')));

  // 确认
  dom = useDom(createFakeDom());
  calls = setupEsaDeleteFetch({ name: 'app1.cdn.alanmaster.top' });
  done = existing.deleteEsaRecord('9001', 'app1.cdn.alanmaster.top');
  await waitFor(() => !dom.modal.classList.contains('hidden') && dom.cancelBtn.textContent === '取消');
  dom.okBtn.click();
  await done;
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, '/api/esa/record/9001');
});
