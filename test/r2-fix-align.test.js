// R2 第二轮复核（VC-1 后端口径）：summarizeAppHistory 对缺省/不可解析 ok 的旧样本
// 与前端 charts.classifySample / lib/metrics.resolveSampleOk 统一：显式 ok 优先，
// 缺省 ok 时 status > 0 且 < 500 视为正常，>=500 / 0 / 无效视为失败。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { summarizeAppHistory } = require('../lib/health');

test('VC-1 后端：summarizeAppHistory 缺省 ok 按 status>0 且 <500 推断，与前端 classifySample 一致', () => {
  const now = 1_800_000_000_000;
  const series = {
    'app-a:cdn': [
      { t: now - 4000, status: 200, latency: 10 },
      { t: now - 3000, status: 404, latency: 12 },
      { t: now - 2000, status: 503, latency: 20 },
      { t: now - 1000, status: 0, latency: null },
    ],
  };
  const sum = summarizeAppHistory(series, 'app-a', '24h', now);
  assert.equal(sum.samples, 4);
  assert.deepEqual(
    sum.series.map((p) => p.ok),
    [true, true, false, false],
    '2xx/4xx 缺省 ok 正常；5xx/0 缺省 ok 失败'
  );
  assert.equal(sum.uptime, 0.5, '与前端 computeUptime 同口径');
});

test('VC-1 后端：summarizeAppHistory 显式 ok 优先（含布尔、数值 0/1 与字符串），不因 status 500 翻案', () => {
  const now = 1_800_000_000_000;
  const series = {
    'app-b:cdn': [
      { t: now - 5000, status: 500, latency: 5, ok: true },
      { t: now - 4000, status: 200, latency: 5, ok: false },
      { t: now - 3000, status: 200, latency: 5, ok: 1 },
      { t: now - 2000, status: 200, latency: 5, ok: 0 },
      { t: now - 1000, status: 200, latency: 5, ok: 'false' },
    ],
  };
  const sum = summarizeAppHistory(series, 'app-b', '24h', now);
  assert.deepEqual(
    sum.series.map((p) => p.ok),
    [true, false, true, false, false]
  );
  assert.equal(sum.uptime, 0.4);
});
