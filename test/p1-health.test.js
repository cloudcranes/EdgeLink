// 离线行为测试：后台连通性轮询 tick 异常兜底 + 未启用 ESA 时 building 收敛。
// 不触网、不改真实 config.json：LUCKY_ESA_CONFIG_PATH 指向临时目录，global.fetch 按需 stub。
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-health-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const constants = require('../lib/constants');
const health = require('../lib/health');
const configMod = require('../lib/config');

const origInterval = constants.LIVE_CHECK_INTERVAL_MS;
const origMaxAttempts = constants.LIVE_CHECK_MAX_ATTEMPTS;
const origFetch = global.fetch;
const origReadConfig = configMod.readConfig;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 1000, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

function writeCfg(apps) {
  fs.writeFileSync(CFG, JSON.stringify({ apps }), 'utf8');
}

function readCfgFile() {
  return JSON.parse(fs.readFileSync(CFG, 'utf8'));
}

function makeApp(overrides = {}) {
  return {
    id: 'app-x',
    prefix: 'appx',
    name: 'App X',
    target: 'http://127.0.0.1:80',
    luckyEnabled: true,
    esaEnabled: true,
    status: 'pending',
    ...overrides,
  };
}

function clearLiveChecks() {
  for (const state of health.liveCheckState.values()) {
    if (state && state.timer) clearTimeout(state.timer);
  }
  health.liveCheckState.clear();
}

function countConfigBackups() {
  return fs.readdirSync(tmpDir).filter((n) => n.startsWith('config.json.backup-')).length;
}

before(() => {
  // 缩短轮询周期与尝试次数，测试用真实定时器快速收敛
  constants.LIVE_CHECK_INTERVAL_MS = 5;
  constants.LIVE_CHECK_MAX_ATTEMPTS = 2;
});

after(() => {
  constants.LIVE_CHECK_INTERVAL_MS = origInterval;
  constants.LIVE_CHECK_MAX_ATTEMPTS = origMaxAttempts;
  global.fetch = origFetch;
  configMod.readConfig = origReadConfig;
  clearLiveChecks();
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 清理临时目录失败不影响测试结果
  }
});

beforeEach(() => {
  configMod.readConfig = origReadConfig;
  global.fetch = origFetch;
  clearLiveChecks();
  writeCfg([]);
});

test('tick 内 readConfig 抛错不产生 unhandledRejection，并清理 liveCheckState', async () => {
  writeCfg([makeApp({ id: 'a' })]);
  const rejections = [];
  const onUnhandled = (reason) => {
    rejections.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  configMod.readConfig = () => {
    throw new Error('模拟 readConfig 失败');
  };
  try {
    health.scheduleLiveCheck('a');
    const state = health.liveCheckState.get('a');
    assert.equal(await waitFor(() => !health.liveCheckState.has('a'), 1000), true, 'tick 异常后不应残留 liveCheckState');
    await sleep(30); // 观察窗口：捕获延迟上报的未处理拒绝
    assert.equal(state.lastError, '模拟 readConfig 失败', '异常应记录到 state.lastError');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    configMod.readConfig = origReadConfig;
  }
  assert.equal(rejections.length, 0, `不应出现 unhandledRejection: ${rejections.map(String).join('; ')}`);
  assert.equal(health.liveCheckState.has('a'), false);
});

test('未启用 ESA 且 status=building：收敛为 pending 并落盘，清理 liveCheckState', async () => {
  writeCfg([makeApp({ id: 'b', prefix: 'b', status: 'building', esaEnabled: false })]);
  health.scheduleLiveCheck('b');
  assert.equal(await waitFor(() => !health.liveCheckState.has('b'), 1000), true, '应清理 liveCheckState');
  const saved = readCfgFile().apps.find((a) => a.id === 'b');
  assert.ok(saved, '应用应仍在配置中');
  assert.equal(saved.status, 'pending', 'building 应收敛为 pending，不应永久 building');
});

test('未启用 ESA 且 status 非 building：不重复写盘', async () => {
  writeCfg([makeApp({ id: 'd', prefix: 'd', status: 'live', esaEnabled: false })]);
  const beforeBackups = countConfigBackups();
  health.scheduleLiveCheck('d');
  assert.equal(await waitFor(() => !health.liveCheckState.has('d'), 1000), true, '应清理 liveCheckState');
  assert.equal(countConfigBackups(), beforeBackups, '非 building 状态不应重复写盘');
  assert.equal(readCfgFile().apps.find((a) => a.id === 'd').status, 'live');
});

test('探测成功：building 收敛为 live 并清理状态，不残留 timer 再次触发', async () => {
  writeCfg([makeApp({ id: 'c', prefix: 'c', status: 'building', esaEnabled: true })]);
  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls += 1;
    return { status: 200 };
  };
  health.scheduleLiveCheck('c');
  const state = health.liveCheckState.get('c');
  assert.equal(await waitFor(() => !health.liveCheckState.has('c'), 1000), true, '应清理 liveCheckState');
  const saved = readCfgFile().apps.find((a) => a.id === 'c');
  assert.equal(saved.status, 'live');
  assert.equal(saved.lastError, '');
  assert.ok(fetchCalls >= 1, '应发起探测');
  const callsAfterDone = fetchCalls;
  await sleep(40); // 约 8 个轮询周期，确认没有残留 timer 再次触发 tick
  assert.equal(fetchCalls, callsAfterDone, '结束后不应残留 timer 再次触发 tick');
  assert.equal(state && state.timer, null, '清理后 state.timer 应置空');
});
