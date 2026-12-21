// P2 security-6 口令策略：assertStrongPanelToken 校验 + mergeConfig 可选校验参数。
// 用临时 LUCKY_ESA_CONFIG_PATH 隔离真实配置；不依赖外部服务。
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-p2-token-policy-'));
const CFG = path.join(tmpDir, 'config.json');
// 必须在 require lib/config 之前设置（模块顶层会求值 CONFIG_PATH）
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const {
  defaultConfig,
  readConfig,
  mergeConfig,
  assertStrongPanelToken,
} = require('../lib/config');
const { MASK } = require('../lib/constants');

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('assertStrongPanelToken 放行空串、掩码、16+ 强口令与 panel.js 生成的 22 位口令', () => {
  assert.equal(typeof assertStrongPanelToken, 'function', 'lib/config 应导出 assertStrongPanelToken');
  assert.doesNotThrow(() => assertStrongPanelToken(''));
  assert.doesNotThrow(() => assertStrongPanelToken(MASK));
  assert.doesNotThrow(() => assertStrongPanelToken('a'.repeat(16)));
  // 与 routes/panel.js 的 crypto.randomBytes(16).toString('base64url') 一致
  const generated = crypto.randomBytes(16).toString('base64url');
  assert.equal(generated.length, 22);
  assert.doesNotThrow(() => assertStrongPanelToken(generated));
  // 非字符串直接放行（留给 mergeConfig 跳过）
  assert.doesNotThrow(() => assertStrongPanelToken(undefined));
  assert.doesNotThrow(() => assertStrongPanelToken(null));
  assert.doesNotThrow(() => assertStrongPanelToken(123456));
});

test('assertStrongPanelToken 拒绝 16 字符以下口令且提示重新生成', () => {
  for (const weak of ['short', 'a'.repeat(15)]) {
    assert.throws(
      () => assertStrongPanelToken(weak),
      (err) => /16/.test(err.message) && /口令/.test(err.message),
    );
  }
});

test('mergeConfig 仅在 validatePanelToken === true 时校验面板口令', () => {
  const base = defaultConfig();
  base.panel.token = 'old-panel-token-123456';

  assert.throws(
    () => mergeConfig(base, { panel: { token: 'short' } }, { validatePanelToken: true }),
    /16/,
  );

  // 不传 options / 显式 false：不校验（读取旧弱口令配置不被阻断）
  const merged = mergeConfig(base, { panel: { token: 'short' } });
  assert.equal(merged.panel.token, 'short');
  const explicitFalse = mergeConfig(base, { panel: { token: 'short' } }, { validatePanelToken: false });
  assert.equal(explicitFalse.panel.token, 'short');

  // 掩码不校验、不覆盖旧口令
  assert.doesNotThrow(() =>
    mergeConfig(base, { panel: { token: MASK } }, { validatePanelToken: true }),
  );
  const masked = mergeConfig(base, { panel: { token: MASK } }, { validatePanelToken: true });
  assert.equal(masked.panel.token, 'old-panel-token-123456');

  // 空串不校验
  assert.doesNotThrow(() =>
    mergeConfig(base, { panel: { token: '' } }, { validatePanelToken: true }),
  );

  // 强口令通过并更新
  const strong = 'new-panel-token-abcdef123456';
  const updated = mergeConfig(base, { panel: { token: strong } }, { validatePanelToken: true });
  assert.equal(updated.panel.token, strong);
});

test('readConfig 可读取磁盘上的旧弱口令配置（不触发校验）', () => {
  const cfg = defaultConfig();
  cfg.panel.token = 'weak';
  fs.writeFileSync(CFG, JSON.stringify(cfg), 'utf8');
  const loaded = readConfig();
  assert.equal(loaded.panel.token, 'weak');
});
