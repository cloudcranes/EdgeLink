// P2 ops-4 健康历史：文件跟随 CONFIG_PATH 所在目录、原子写、损坏备份。
// 不触网、不改真实配置：LUCKY_ESA_CONFIG_PATH 指向临时目录。
const { test, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-p2-health-history-'));
const CFG = path.join(tmpDir, 'config.json');
// 必须在 require lib/health 之前设置（模块顶层会求值 HEALTH_HISTORY_FILE）
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const health = require('../lib/health');
const { CONFIG_PATH } = require('../lib/config');

const REPO_HEALTH_HISTORY = path.join(__dirname, '..', 'data', 'health-history.json');

function repoHistorySnapshot() {
  if (!fs.existsSync(REPO_HEALTH_HISTORY)) return { exists: false };
  const st = fs.statSync(REPO_HEALTH_HISTORY);
  return { exists: true, mtimeMs: st.mtimeMs, size: st.size };
}

// 安全护栏：在任何写入前确认历史文件落在临时目录，绝不触碰仓库 data/health-history.json
function assertIsolated() {
  assert.equal(
    health.HEALTH_HISTORY_FILE,
    path.join(path.dirname(CONFIG_PATH), 'health-history.json'),
    'HEALTH_HISTORY_FILE 应跟随 CONFIG_PATH 所在目录',
  );
  assert.equal(path.dirname(health.HEALTH_HISTORY_FILE), tmpDir, 'HEALTH_HISTORY_FILE 必须在临时目录内');
}

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('HEALTH_HISTORY_FILE 跟随 CONFIG_PATH 所在目录；文件不存在时 readHealthHistory 返回空历史', () => {
  assertIsolated();
  const historyFile = path.join(tmpDir, 'health-history.json');
  try {
    fs.unlinkSync(historyFile);
  } catch {
    // 文件不存在即可
  }
  assert.deepEqual(health.readHealthHistory(), { series: {} });
});

test('appendHealthHistory 写入临时目录 health-history.json（无临时文件残留），不改写仓库 data/', () => {
  assertIsolated();
  const beforeRepo = repoHistorySnapshot();

  health.appendHealthHistory(
    [{ id: 't', checks: [{ label: 'cdn', latency: 12, status: 200, ok: true }] }],
    new Date().toISOString(),
  );

  const historyFile = path.join(tmpDir, 'health-history.json');
  assert.ok(fs.existsSync(historyFile), '应在 CONFIG_PATH 同目录生成 health-history.json');
  const data = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
  assert.equal(data.series['t:cdn'].length, 1);
  assert.equal(data.series['t:cdn'][0].status, 200);
  assert.equal(data.series['t:cdn'][0].latency, 12);
  assert.equal(data.series['t:cdn'][0].ok, true);

  const leftovers = fs.readdirSync(tmpDir).filter((n) => n.includes('.tmp-'));
  assert.deepEqual(leftovers, [], '原子写完成后不应残留临时文件');
  assert.deepEqual(repoHistorySnapshot(), beforeRepo, '仓库 data/health-history.json 不应被本次测试改写');
});

test('health-history 损坏时返回空历史并备份损坏文件，随后可重新写入合法 JSON', () => {
  assertIsolated();
  const historyFile = path.join(tmpDir, 'health-history.json');
  fs.writeFileSync(historyFile, '{ broken json', 'utf8');

  const data = health.readHealthHistory();
  assert.deepEqual(data, { series: {} });

  const corruptBackups = fs
    .readdirSync(tmpDir)
    .filter((n) => n.startsWith('health-history.json.corrupt-'));
  assert.ok(corruptBackups.length >= 1, '应保留损坏文件备份');
  assert.equal(
    fs.readFileSync(path.join(tmpDir, corruptBackups[0]), 'utf8'),
    '{ broken json',
    '备份应保留原始损坏内容',
  );

  health.appendHealthHistory(
    [{ id: 't', checks: [{ label: 'cdn', latency: 12, status: 200, ok: true }] }],
    new Date().toISOString(),
  );
  const recovered = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
  assert.equal(recovered.series['t:cdn'].length, 1);
});

test('writeHealthHistory 原子写失败时不抛错、保留旧文件并清理临时文件', () => {
  assertIsolated();
  const historyFile = path.join(tmpDir, 'health-history.json');
  fs.writeFileSync(historyFile, JSON.stringify({ series: { keep: [1] } }), 'utf8');
  // 静音预期中的 console.error 告警，避免污染测试输出
  const origError = console.error;
  console.error = () => {};
  try {
    mock.method(fs, 'renameSync', () => {
      throw new Error('模拟 rename 失败');
    });
    try {
      assert.doesNotThrow(() => health.writeHealthHistory({ series: { next: [2] } }));
    } finally {
      mock.restoreAll();
    }
  } finally {
    console.error = origError;
  }
  const leftovers = fs.readdirSync(tmpDir).filter((n) => n.includes('.tmp-'));
  assert.deepEqual(leftovers, [], '失败后应清理临时文件');
  const kept = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
  assert.deepEqual(kept.series.keep, [1], '原子写失败不应破坏旧文件');
});

test('writeHealthHistory 收紧文件权限 0600、目录 0700', (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 不支持 POSIX 权限位，跳过权限断言');
    return;
  }
  assertIsolated();
  const historyFile = path.join(tmpDir, 'health-history.json');
  health.writeHealthHistory({ series: {} });
  assert.equal(fs.statSync(historyFile).mode & 0o777, 0o600, 'health-history.json 应为 0600');
  assert.equal(fs.statSync(tmpDir).mode & 0o777, 0o700, '历史文件目录应为 0700');
});
