// P1 前端 apps.js 回归：
// - frontend-2：新增/编辑应用在 app-form.reset() 后 previewBody 仍应携带分组；
// - frontend-5：deployApps 仅在后端 /api/deploy 成功后标记“已保存”。
// 1) 复制 public/js 到临时目录并动态 import，验证模块可加载，并在最小 DOM stub 下做行为测试；
// 2) 对 apps.js 做稳健的源码不变量断言（不依赖精确行号）。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const JS_DIR = path.join(__dirname, '..', 'public', 'js');
const APPS_SRC = fs.readFileSync(path.join(JS_DIR, 'apps.js'), 'utf8');

const tmpRoots = [];
let env = null;
let appsNs = null;
let stateNs = null;
let apiNs = null;

function makeClassList() {
  return { add() {}, remove() {}, toggle() {}, contains: () => false };
}

function createElementStub(id) {
  return {
    id,
    value: '',
    checked: false,
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    className: '',
    dataset: {},
    style: {},
    children: [],
    scrollTop: 0,
    scrollHeight: 0,
    parentElement: { classList: makeClassList() },
    classList: makeClassList(),
    addEventListener() {},
    removeEventListener() {},
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    appendChild() {},
    removeChild() {},
    remove() {},
    setAttribute() {},
    removeAttribute() {},
    focus() {},
    select() {},
    click() {},
    reset() {},
  };
}

function installDomStubs() {
  const elements = new Map();
  const events = [];
  const getElement = (id) => {
    if (!elements.has(id)) elements.set(id, createElementStub(id));
    return elements.get(id);
  };
  const saveStateEl = getElement('save-state');
  saveStateEl.classList.toggle = (name, value) => {
    if (name === 'saved' && value === true) events.push('saved');
  };
  // 模拟浏览器 form.reset()：清空用户输入（分组字段会被重置为空）
  const formEl = getElement('app-form');
  formEl.reset = () => {
    for (const id of ['app-name', 'app-prefix', 'app-target', 'app-group']) {
      getElement(id).value = '';
    }
    for (const id of ['app-lucky-enabled', 'app-esa-enabled', 'app-web-auth']) {
      getElement(id).checked = false;
    }
  };

  const documentStub = {
    readyState: 'loading',
    hidden: false,
    documentElement: { setAttribute() {}, dataset: {} },
    body: { classList: makeClassList(), appendChild() {}, removeChild() {} },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
    getElementById: (id) => getElement(id),
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    createElement(tag) {
      return createElementStub(tag);
    },
    createTextNode(text) {
      return { textContent: text };
    },
    execCommand() {
      return false;
    },
  };
  const memoryStorage = () => {
    const map = new Map();
    return {
      getItem: (key) => (map.has(key) ? map.get(key) : null),
      setItem: (key, value) => {
        map.set(key, String(value));
      },
      removeItem: (key) => {
        map.delete(key);
      },
      clear: () => map.clear(),
    };
  };
  const locationStub = { hash: '', href: 'http://localhost/', pathname: '/', origin: 'http://localhost' };
  const windowStub = {
    lucide: undefined,
    document: documentStub,
    location: locationStub,
    isSecureContext: true,
    addEventListener() {},
    removeEventListener() {},
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    scrollTo() {},
    open() {},
    confirm: () => false,
    prompt: () => null,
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
  stubGlobal('document', documentStub);
  stubGlobal('sessionStorage', memoryStorage());
  stubGlobal('localStorage', memoryStorage());
  stubGlobal('location', locationStub);
  stubGlobal('navigator', { clipboard: { writeText: async () => {} } });
  stubGlobal('requestAnimationFrame', () => 0);
  stubGlobal('cancelAnimationFrame', () => {});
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

  return {
    document: documentStub,
    window: windowStub,
    events,
    getElementById: getElement,
    restore() {
      for (const restore of restorers.reverse()) restore();
    },
  };
}

before(async () => {
  env = installDomStubs();
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-apps-fe-esm-'));
  tmpRoots.push(copyDir);
  fs.cpSync(JS_DIR, copyDir, { recursive: true });
  fs.writeFileSync(path.join(copyDir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  appsNs = await import(pathToFileURL(path.join(copyDir, 'apps.js')).href);
  stateNs = await import(pathToFileURL(path.join(copyDir, 'state.js')).href);
  apiNs = await import(pathToFileURL(path.join(copyDir, 'api.js')).href);
});

after(() => {
  if (env) env.restore();
  for (const dir of tmpRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 临时目录清理失败不影响测试结论
    }
  }
});

function setForm({ name = '', prefix = '', target = '', group = '', luckyEnabled = false, esaEnabled = false, webAuth = false } = {}) {
  const el = env.getElementById;
  el('app-name').value = name;
  el('app-prefix').value = prefix;
  el('app-target').value = target;
  el('app-group').value = group;
  el('app-lucky-enabled').checked = luckyEnabled;
  el('app-esa-enabled').checked = esaEnabled;
  el('app-web-auth').checked = webAuth;
}

function extractRegion(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `未找到起始标记：${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `未找到结束标记：${endMarker}`);
  return source.slice(start, end);
}

test('apps.js 可在最小 DOM stub 下作为 ES 模块加载', () => {
  assert.ok(appsNs && typeof appsNs === 'object');
  assert.equal(typeof appsNs.addOrUpdateApp, 'function');
  assert.equal(typeof appsNs.deployApps, 'function');
  assert.equal(typeof appsNs.renderApps, 'function');
  assert.equal(env.document.readyState, 'loading');
});

test('新增应用：表单 reset 后 previewBody 仍携带分组（frontend-2）', async () => {
  const { api } = apiNs;
  const original = { saveConfig: api.saveConfig, patchApp: api.patchApp };
  const previewCalls = [];
  let savedConfig = null;
  try {
    stateNs.state.config = {
      apps: [],
      lucky: {},
      esa: { rootDomain: 'example.test' },
      gateway: { listenIp: '::', listenPort: 8443, originScheme: 'http' },
    };
    stateNs.state.editingId = null;
    stateNs.state.editingIdAfterSave = null;
    setForm({ name: '相册', prefix: 'photos', target: 'http://192.168.1.10:8080', group: '家庭', luckyEnabled: true, esaEnabled: false, webAuth: false });
    api.saveConfig = async (config) => {
      savedConfig = config;
      return { config };
    };
    api.patchApp = async (id, body, opts) => {
      previewCalls.push({ id, body, opts });
      return { plan: { willDeploy: false } };
    };
    await appsNs.addOrUpdateApp({ preventDefault() {} });
  } finally {
    api.saveConfig = original.saveConfig;
    api.patchApp = original.patchApp;
  }
  assert.ok(savedConfig, '应调用 saveConfig 保存配置');
  assert.equal(savedConfig.apps.length, 1);
  assert.equal(savedConfig.apps[0].group, '家庭', '新增的应用应保留分组');
  assert.equal(previewCalls.length, 1, '保存后应调用一次 patchApp 预览');
  assert.equal(previewCalls[0].opts.preview, true);
  assert.equal(previewCalls[0].id, savedConfig.apps[0].id);
  assert.equal(previewCalls[0].body.group, '家庭', 'previewBody.group 不应因表单 reset 变空');
  assert.equal(previewCalls[0].body.prefix, 'photos');
});

test('编辑应用：表单 reset 后 previewBody 仍携带分组（frontend-2）', async () => {
  const { api } = apiNs;
  const original = { saveConfig: api.saveConfig, patchApp: api.patchApp };
  const previewCalls = [];
  let savedConfig = null;
  try {
    stateNs.state.config = {
      apps: [{ id: 'edit-1', name: '旧名称', prefix: 'old', target: 'http://192.168.1.20', group: '旧分组', luckyEnabled: true, esaEnabled: false, webAuth: false }],
      lucky: {},
      esa: { rootDomain: 'example.test' },
      gateway: { listenIp: '::', listenPort: 8443, originScheme: 'http' },
    };
    stateNs.state.editingId = 'edit-1';
    stateNs.state.editingIdAfterSave = null;
    setForm({ name: '新名称', prefix: 'new', target: 'http://192.168.1.21', group: '新分组', luckyEnabled: true, esaEnabled: false, webAuth: false });
    api.saveConfig = async (config) => {
      savedConfig = config;
      return { config };
    };
    api.patchApp = async (id, body, opts) => {
      previewCalls.push({ id, body, opts });
      return { plan: { willDeploy: false } };
    };
    await appsNs.addOrUpdateApp({ preventDefault() {} });
  } finally {
    api.saveConfig = original.saveConfig;
    api.patchApp = original.patchApp;
  }
  assert.ok(savedConfig, '应调用 saveConfig 保存配置');
  assert.equal(savedConfig.apps[0].group, '新分组', '编辑后应用应保留新分组');
  assert.equal(previewCalls.length, 2, 'D10：编辑应先调用一次 patchApp 预览、确认后再真实 PATCH');
  assert.equal(previewCalls[0].opts.preview, true);
  assert.equal(previewCalls[0].id, 'edit-1');
  assert.equal(previewCalls[0].body.group, '新分组', '编辑分支 previewBody.group 不应因表单 reset 变空');
  assert.equal(previewCalls[1].opts?.preview, undefined, '第二次应为真实 PATCH（非预览）');
  assert.equal(previewCalls[1].id, 'edit-1');
  assert.equal(previewCalls[1].body.group, '新分组');
});

test('部署成功后才标记已保存，部署失败不标记（frontend-5）', async () => {
  const { api } = apiNs;
  const original = {
    deploy: api.deploy,
    fetchSummary: api.fetchSummary,
    fetchEsaCnameDiagnostics: api.fetchEsaCnameDiagnostics,
  };
  const deployCalls = [];
  const deployConfig = {
    lucky: { basicAuth: { enabled: false, users: [] } },
    esa: {},
    gateway: {},
    apps: [],
  };
  try {
    stateNs.state.config = {
      apps: [],
      lucky: {},
      esa: { rootDomain: 'example.test' },
      gateway: { listenIp: '::', listenPort: 8443, originScheme: 'http' },
    };
    api.fetchSummary = async () => ({ summary: { lucky: {} } });
    api.fetchEsaCnameDiagnostics = async () => ({ items: [] });
    env.events.length = 0;
    const saveStateEl = env.getElementById('save-state');
    saveStateEl.textContent = '';
    api.deploy = async (config, appId, parts) => {
      env.events.push('deploy');
      deployCalls.push({ config, appId, parts });
      return { config: deployConfig, logs: [{ detail: '完成' }] };
    };
    await appsNs.deployApps();
    assert.equal(deployCalls.length, 1, 'deployApps 应调用一次 api.deploy');
    assert.equal(saveStateEl.textContent, '已保存');
    const deployIdx = env.events.indexOf('deploy');
    const savedIdx = env.events.indexOf('saved');
    assert.ok(deployIdx >= 0 && savedIdx > deployIdx, 'setSaveState 应在 api.deploy 成功之后执行');

    env.events.length = 0;
    saveStateEl.textContent = '尚未保存';
    api.deploy = async () => {
      env.events.push('deploy');
      throw new Error('模拟部署失败');
    };
    await appsNs.deployApps();
    assert.equal(saveStateEl.textContent, '尚未保存', '部署失败不应标记为已保存');
    assert.equal(env.events.includes('saved'), false, '部署失败不应调用 setSaveState(已保存, true)');
  } finally {
    api.deploy = original.deploy;
    api.fetchSummary = original.fetchSummary;
    api.fetchEsaCnameDiagnostics = original.fetchEsaCnameDiagnostics;
  }
});

test('addOrUpdateApp 在 reset 前读取 app-group 并复用局部 group（frontend-2）', () => {
  const region = extractRegion(APPS_SRC, 'export async function addOrUpdateApp(', 'export function editApp(');
  const resetIdx = region.search(/['"]app-form['"]\)\s*\.reset\(\)/);
  assert.notEqual(resetIdx, -1, '应能找到 app-form.reset()');
  const groupReadRe = /\$\(\s*['"]app-group['"]\s*\)\s*\.value\s*\.trim\(\)/g;
  const reads = [...region.matchAll(groupReadRe)];
  assert.equal(reads.length, 1, 'addOrUpdateApp 内只应在开头读取一次 app-group');
  assert.ok(reads[0].index < resetIdx, '应在 app-form.reset() 之前读取 app-group');
  assert.match(
    region.slice(0, resetIdx),
    /const\s+group\s*=\s*\$\(\s*['"]app-group['"]\s*\)\s*\.value\s*\.trim\(\)/,
    '应把分组存入局部变量 group',
  );
  const afterReset = region.slice(resetIdx);
  assert.doesNotMatch(afterReset, /app-group/, 'reset 之后不应再直接读取 app-group');
  const previewIdx = afterReset.indexOf('const previewBody');
  assert.notEqual(previewIdx, -1, '应能找到 previewBody 构造');
  assert.match(afterReset.slice(previewIdx, previewIdx + 400), /\bgroup\b/, 'previewBody 应使用局部变量 group');
});

test('deployApps 保持 gatherConfig 来源并仅在 api.deploy 成功后标记已保存（frontend-5）', () => {
  const region = extractRegion(APPS_SRC, 'export async function deployApps(', 'function buildQrSvg(');
  assert.match(region, /const\s+config\s*=\s*gatherConfig\(\)\s*;/, '应保持从 gatherConfig() 收集配置');
  const commentLine = region.split(/\r?\n/).find((line) => line.includes('//') && line.includes('落盘'));
  assert.ok(commentLine, 'deployApps 应有中文注释说明部署请求会让后端先落盘配置');
  assert.match(commentLine, /部署/, '注释应说明部署流程');
  assert.match(commentLine, /已保存/, '注释应说明成功响应即已保存');
  const deployIdx = region.search(/await\s+api\.deploy\(/);
  assert.notEqual(deployIdx, -1, '应能找到 api.deploy 调用');
  const saveMatches = [...region.matchAll(/setSaveState\(\s*['"]已保存['"]\s*,\s*true\s*\)/g)];
  assert.equal(saveMatches.length, 1, 'deployApps 内应只调用一次 setSaveState(已保存, true)');
  const saveIdx = saveMatches[0].index;
  assert.ok(saveIdx > deployIdx, 'setSaveState 应在 await api.deploy 之后');
  const catchIdx = region.indexOf('catch', deployIdx);
  assert.ok(catchIdx > saveIdx, 'setSaveState 应位于成功分支而非 catch');
  const finallyIdx = region.indexOf('finally', catchIdx);
  const catchBlock = region.slice(catchIdx, finallyIdx === -1 ? undefined : finallyIdx);
  assert.doesNotMatch(catchBlock, /setSaveState/, 'catch 分支不应标记已保存');
});
