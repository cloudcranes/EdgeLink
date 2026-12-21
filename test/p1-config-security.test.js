// P1 配置安全回归：basicAuth 用户口令遮罩/合并回填 + 配置文件与快照权限收紧。
// 用临时 LUCKY_ESA_CONFIG_PATH 隔离真实配置；不依赖外部服务。
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-config-security-'));
const configDir = path.join(tmpDir, 'data');
const configPath = path.join(configDir, 'config.json');
// 必须在 require config/snapshots 之前设置（模块顶层会求值路径常量）
process.env.LUCKY_ESA_CONFIG_PATH = configPath;

const { MASK } = require('../lib/constants');
const {
  CONFIG_PATH,
  defaultConfig,
  readConfig,
  writeConfig,
  mergeConfig,
  sanitizeConfig,
} = require('../lib/config');
const { SNAPSHOT_DIR, saveSnapshot } = require('../lib/snapshots');

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeConfig() {
  const cfg = defaultConfig();
  cfg.lucky.account = 'admin';
  cfg.lucky.password = 'admin-pass';
  cfg.lucky.openToken = 'open-token';
  cfg.lucky.basicAuth = {
    enabled: true,
    reuse: false,
    users: [
      { username: 'alice', password: 'alice-secret', remark: 'keep-me' },
      { username: 'bob', password: 'bob-secret' },
      { username: 'nopass', password: '' },
    ],
  };
  cfg.esa.accessKeyId = 'ak';
  cfg.esa.accessKeySecret = 'esa-secret';
  cfg.esa.siteId = 'site-1';
  cfg.panel.token = 'panel-token';
  return cfg;
}

// ---------- security-1：sanitizeConfig 掩码 basicAuth 用户口令 ----------

test('sanitizeConfig 掩码 basicAuth 用户口令并保留其他字段', () => {
  const orig = makeConfig();
  const sanitized = sanitizeConfig(orig);

  assert.equal(sanitized.lucky.password, MASK);
  assert.equal(sanitized.lucky.openToken, MASK);
  assert.equal(sanitized.esa.accessKeySecret, MASK);
  assert.equal(sanitized.panel.token, MASK);

  const basicAuth = sanitized.lucky.basicAuth;
  assert.equal(basicAuth.enabled, true);
  assert.equal(basicAuth.reuse, false);
  assert.equal(basicAuth.users.length, 3);

  assert.equal(basicAuth.users[0].username, 'alice');
  assert.equal(basicAuth.users[0].password, MASK);
  assert.equal(basicAuth.users[0].remark, 'keep-me');
  assert.equal(basicAuth.users[1].username, 'bob');
  assert.equal(basicAuth.users[1].password, MASK);
  // 空串口令保持空串
  assert.equal(basicAuth.users[2].username, 'nopass');
  assert.equal(basicAuth.users[2].password, '');

  // 序列化后的返回体不应包含任何明文用户口令
  const serialized = JSON.stringify(sanitized);
  assert.ok(!serialized.includes('alice-secret'));
  assert.ok(!serialized.includes('bob-secret'));

  // 不应修改入参对象
  assert.equal(orig.lucky.basicAuth.users[0].password, 'alice-secret');
});

// ---------- security-1：mergeConfig 合并 basicAuth ----------

test('mergeConfig(orig, sanitizeConfig(orig)) 保留 basicAuth 用户口令', () => {
  const orig = makeConfig();
  const merged = mergeConfig(orig, sanitizeConfig(orig));

  assert.deepEqual(merged.lucky.basicAuth.users, orig.lucky.basicAuth.users);
  assert.equal(merged.lucky.basicAuth.enabled, true);
  assert.equal(merged.lucky.basicAuth.reuse, false);
  assert.equal(merged.lucky.password, 'admin-pass');
  assert.equal(merged.lucky.openToken, 'open-token');
  assert.equal(merged.esa.accessKeySecret, 'esa-secret');
  assert.equal(merged.panel.token, 'panel-token');
});

test('mergeConfig 按 username 回填 MASK、更新口令并新增用户（不落字面 MASK）', () => {
  const existing = makeConfig();
  const incoming = {
    lucky: {
      basicAuth: {
        enabled: true,
        reuse: true,
        users: [
          { username: 'alice', password: MASK, remark: 'keep-me' },
          { username: 'bob', password: 'bob-new-secret' },
          { username: 'carol', password: MASK },
          { username: 'dave', password: 'dave-secret' },
          { username: 'erin' },
        ],
      },
    },
  };

  const merged = mergeConfig(existing, incoming);
  const users = merged.lucky.basicAuth.users;

  assert.deepEqual(users.map((u) => u.username), ['alice', 'bob', 'carol', 'dave', 'erin']);
  // MASK 命中旧用户：复用旧口令
  assert.equal(users[0].password, 'alice-secret');
  assert.equal(users[0].remark, 'keep-me');
  // 改口令：采用 incoming 新值
  assert.equal(users[1].password, 'bob-new-secret');
  // 新增用户但口令为 MASK 且无旧值：空串，绝不保存字面 MASK
  assert.equal(users[2].password, '');
  // 新增用户带新口令
  assert.equal(users[3].password, 'dave-secret');
  // 新增用户缺省口令：空串
  assert.equal(users[4].password, '');
  assert.ok(
    users.every((u) => u.password !== MASK),
    'basicAuth.users 中绝不能保存字面 MASK',
  );
  assert.equal(merged.lucky.basicAuth.enabled, true);
  assert.equal(merged.lucky.basicAuth.reuse, true);
});

test('mergeConfig 支持删除 basicAuth 用户', () => {
  const existing = makeConfig();
  const merged = mergeConfig(existing, {
    lucky: {
      basicAuth: {
        enabled: true,
        reuse: false,
        users: [
          { username: 'alice', password: MASK },
          { username: 'bob', password: MASK },
        ],
      },
    },
  });

  assert.deepEqual(merged.lucky.basicAuth.users.map((u) => u.username), ['alice', 'bob']);
  assert.equal(merged.lucky.basicAuth.users[0].password, 'alice-secret');
  assert.equal(merged.lucky.basicAuth.users[1].password, 'bob-secret');
});

test('mergeConfig 未提供 basicAuth 或 users 非数组时保留 base 原值', () => {
  const existing = makeConfig();

  const withoutBasicAuth = mergeConfig(existing, { lucky: { account: 'admin2' } });
  assert.deepEqual(withoutBasicAuth.lucky.basicAuth, existing.lucky.basicAuth);
  assert.equal(withoutBasicAuth.lucky.account, 'admin2');

  const withNonArrayUsers = mergeConfig(existing, {
    lucky: { basicAuth: { users: 'not-an-array' } },
  });
  assert.deepEqual(withNonArrayUsers.lucky.basicAuth.users, existing.lucky.basicAuth.users);
  assert.equal(withNonArrayUsers.lucky.basicAuth.enabled, true);
  assert.equal(withNonArrayUsers.lucky.basicAuth.reuse, false);
});

// ---------- security-1 / security-3：写盘往返 ----------

test('writeConfig/readConfig 写盘往返保留 basicAuth 用户口令', () => {
  const cfg = makeConfig();
  writeConfig(cfg);
  const loaded = readConfig();
  assert.deepEqual(loaded.lucky.basicAuth.users, cfg.lucky.basicAuth.users);
  assert.equal(loaded.lucky.password, 'admin-pass');
});

// ---------- security-3：文件与目录权限收紧 ----------

test('writeConfig 与 saveSnapshot 收紧文件/目录权限', (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 不支持 POSIX 权限位，跳过权限断言');
    return;
  }

  const cfg = makeConfig();
  writeConfig(cfg);
  // 第二次写入触发旧配置备份，同时验证备份文件权限
  writeConfig(cfg);

  assert.equal(fs.statSync(CONFIG_PATH).mode & 0o777, 0o600, 'config.json 应为 0600');
  assert.equal(fs.statSync(configDir).mode & 0o777, 0o700, '配置目录应为 0700');

  const backups = fs.readdirSync(configDir).filter((n) => n.startsWith('config.json.backup-'));
  assert.ok(backups.length > 0, '应生成配置备份');
  for (const name of backups) {
    assert.equal(
      fs.statSync(path.join(configDir, name)).mode & 0o777,
      0o600,
      `配置备份 ${name} 应为 0600`,
    );
  }

  const snap = saveSnapshot(cfg, 'perm-test');
  assert.ok(snap && snap.startsWith(SNAPSHOT_DIR), `快照应写入 SNAPSHOT_DIR: ${snap}`);
  assert.equal(fs.statSync(SNAPSHOT_DIR).mode & 0o777, 0o700, 'snapshots 目录应为 0700');
  assert.equal(fs.statSync(snap).mode & 0o777, 0o600, '快照文件应为 0600');
});

test('readConfig 损坏配置的 corrupt 备份权限为 0600', (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 不支持 POSIX 权限位，跳过权限断言');
    return;
  }

  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, '{ not valid json', 'utf8');
  assert.throws(
    () => readConfig(),
    (err) => err.code === 'EINVALID_CONFIG' && /解析失败/.test(err.message),
  );

  const corrupts = fs.readdirSync(configDir).filter((n) => n.startsWith('config.json.corrupt-'));
  assert.ok(corrupts.length > 0, '应生成 corrupt 备份');
  const corruptPath = path.join(configDir, corrupts[corrupts.length - 1]);
  assert.equal(fs.statSync(corruptPath).mode & 0o777, 0o600, 'corrupt 备份应为 0600');

  // 恢复有效配置，避免影响后续使用
  writeConfig(makeConfig());
});
