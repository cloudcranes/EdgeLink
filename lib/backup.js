// 数据卷整体备份 / 恢复：bundle 导出、可选口令加密、校验、dryRun 摘要、恢复前自动备份与恢复落盘。
// 依赖：node:fs、node:path、node:crypto、./config、./snapshots、./health、./oplog。
// 安全约定：
// - 口令只用于 scrypt 派生密钥，绝不写入 bundle、响应、oplog 或日志；
// - 文件名严格白名单，拒绝绝对路径、..、路径分隔符与反斜杠；
// - 单文件 20MB / 总量 50MB 上限，超限 400 明确报错；
// - 恢复前先把当前数据写成未加密 pre-restore 备份（目录 0700、文件 0600，保留最近 10 份）。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  CONFIG_PATH,
  defaultConfig,
  readConfig,
  writeConfig,
  mergeConfig,
} = require('./config');
const { SNAPSHOT_DIR } = require('./snapshots');
const { HEALTH_HISTORY_FILE, clearLiveCheckState } = require('./health');
const { OPS_FILE, OPLOG_KEEP_FILES } = require('./oplog');
const packageJson = require('../package.json');

const SCHEMA_VERSION = 1;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
// 导入 HTTP 请求体上限：覆盖 50MB 明文 bundle 经可选加密信封 base64（约 4/3 膨胀）与 JSON 包装后的体积
const MAX_IMPORT_BODY_BYTES = 80 * 1024 * 1024;
const PRE_RESTORE_KEEP = 10;
const APP_VERSION = packageJson.version || '0.0.0';
const PASSPHRASE_HEADER = 'X-Backup-Passphrase';
const BACKUP_DIR = path.join(path.dirname(CONFIG_PATH), 'backups');
const DATA_DIR = path.dirname(CONFIG_PATH);

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function chmodBestEffort(target, mode) {
  try {
    fs.chmodSync(target, mode);
  } catch {
    // 权限收紧失败不阻断备份/恢复（如 Windows 平台）
  }
}

function timestampCompact(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, '');
}

function uniqueSuffix() {
  return crypto.randomBytes(4).toString('hex');
}

// 临时文件 + rename 原子写入；写前确保父目录存在并收紧权限
function writeAtomic(file, content, mode = 0o600) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodBestEffort(dir, 0o700);
  const tmp = `${file}.tmp-${process.pid}-${uniqueSuffix()}`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
    chmodBestEffort(tmp, mode);
    try {
      fs.renameSync(tmp, file);
    } catch (error) {
      // Windows 上目标已存在时 rename 可能失败：先删除再重命名
      try {
        fs.rmSync(file, { force: true });
        fs.renameSync(tmp, file);
      } catch {
        throw error;
      }
    }
    chmodBestEffort(file, mode);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // 清理临时文件失败不覆盖原始错误
    }
    throw error;
  }
}

function readTextIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function listSnapshotNames() {
  try {
    return fs
      .readdirSync(SNAPSHOT_DIR)
      .filter((name) => name.startsWith('snapshot-') && name.endsWith('.json'))
      .sort();
  } catch {
    return [];
  }
}

// 读取导出所需全部数据：原始 config（含凭据）、snapshots、healthHistory、operations。
function collectBackupData() {
  const config = readConfig();
  const snapshots = [];
  for (const name of listSnapshotNames()) {
    snapshots.push({ name, content: fs.readFileSync(path.join(SNAPSHOT_DIR, name), 'utf8') });
  }
  const healthHistory = readTextIfExists(HEALTH_HISTORY_FILE);
  const operations = [];
  const opsNames = ['operations.jsonl'];
  for (let i = 1; i <= OPLOG_KEEP_FILES; i += 1) opsNames.push(`operations.jsonl.${i}`);
  for (const name of opsNames) {
    const content = readTextIfExists(path.join(DATA_DIR, name));
    if (content !== null) operations.push({ name, content });
  }
  const data = { config, snapshots, healthHistory, operations };
  assertDataSize(data);
  return data;
}

function assertDataSize(data) {
  let total = 0;
  const configBytes = Buffer.byteLength(JSON.stringify(data.config || {}), 'utf8');
  if (configBytes > MAX_FILE_BYTES) throw badRequest('config 超过单文件上限（20MB）');
  total += configBytes;
  if (typeof data.healthHistory === 'string' && data.healthHistory.length > 0) {
    const healthBytes = Buffer.byteLength(data.healthHistory, 'utf8');
    if (healthBytes > MAX_FILE_BYTES) throw badRequest('healthHistory 超过单文件上限（20MB）');
    total += healthBytes;
  }
  for (const item of data.snapshots || []) {
    const bytes = Buffer.byteLength(item.content, 'utf8');
    if (bytes > MAX_FILE_BYTES) throw badRequest(`文件 ${item.name} 超过单文件上限（20MB）`);
    total += bytes;
  }
  for (const item of data.operations || []) {
    const bytes = Buffer.byteLength(item.content, 'utf8');
    if (bytes > MAX_FILE_BYTES) throw badRequest(`文件 ${item.name} 超过单文件上限（20MB）`);
    total += bytes;
  }
  if (total > MAX_TOTAL_BYTES) throw badRequest('备份包总大小超过上限（50MB）');
}

function buildBundle(data = collectBackupData()) {
  return {
    manifest: {
      schemaVersion: SCHEMA_VERSION,
      createdAt: new Date().toISOString(),
      appVersion: APP_VERSION,
      encrypted: false,
    },
    config: data.config,
    snapshots: Array.isArray(data.snapshots) ? data.snapshots : [],
    healthHistory: data.healthHistory === undefined ? null : data.healthHistory,
    operations: Array.isArray(data.operations) ? data.operations : [],
  };
}

function isEncryptedEnvelope(value) {
  return isPlainObject(value) && isPlainObject(value.manifest) && value.manifest.encrypted === true;
}

// 口令加密：scrypt 派生 32 字节密钥 + AES-256-GCM；输出信封只含密文与 KDF 参数，绝不含口令。
function encryptBundle(bundle, passphrase) {
  if (typeof passphrase !== 'string' || passphrase === '') {
    throw badRequest('加密备份需要口令（passphrase）');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = JSON.stringify(bundle);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag().toString('hex');
  const manifest = isPlainObject(bundle && bundle.manifest) ? bundle.manifest : {};
  return {
    manifest: {
      schemaVersion: manifest.schemaVersion || SCHEMA_VERSION,
      createdAt: manifest.createdAt || new Date().toISOString(),
      appVersion: manifest.appVersion || APP_VERSION,
      encrypted: true,
      kdf: 'scrypt',
      cipher: 'aes-256-gcm',
      salt,
      iv: iv.toString('hex'),
      tag,
    },
    ciphertext: ciphertext.toString('base64'),
  };
}

// 解密加密信封；口令错误 / 数据被篡改统一返回 400「口令错误或数据损坏」，不泄露细节。
function decryptBundle(envelope, passphrase) {
  if (typeof passphrase !== 'string' || passphrase === '') {
    throw badRequest('加密备份需要口令（passphrase）');
  }
  if (!isPlainObject(envelope) || !isPlainObject(envelope.manifest)) {
    throw badRequest('加密备份格式无效：缺少 manifest');
  }
  const m = envelope.manifest;
  if (m.kdf !== 'scrypt' || m.cipher !== 'aes-256-gcm') {
    throw badRequest('不支持的备份加密算法');
  }
  if (
    typeof m.salt !== 'string' ||
    typeof m.iv !== 'string' ||
    typeof m.tag !== 'string' ||
    typeof envelope.ciphertext !== 'string' ||
    !m.salt ||
    !m.iv ||
    !m.tag
  ) {
    throw badRequest('加密备份格式无效：缺少密文或 KDF 参数');
  }
  try {
    const key = crypto.scryptSync(passphrase, m.salt, 32);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(m.iv, 'hex'));
    decipher.setAuthTag(Buffer.from(m.tag, 'hex'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    const parsed = JSON.parse(plaintext);
    if (!isPlainObject(parsed)) throw new Error('备份内容不是对象');
    return parsed;
  } catch {
    throw badRequest('备份口令错误或数据损坏');
  }
}

function assertSafeSnapshotName(name) {
  if (typeof name !== 'string' || name === '') throw badRequest('非法快照文件名：文件名必须为非空字符串');
  if (
    name.includes('\0') ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('..') ||
    path.isAbsolute(name)
  ) {
    throw badRequest(`非法快照文件名（禁止路径分隔符、.. 与绝对路径）：${name}`);
  }
  if (!/^snapshot-[A-Za-z0-9][A-Za-z0-9._-]*\.json$/.test(name)) {
    throw badRequest(`非法快照文件名（不在白名单内）：${name}`);
  }
}

function assertSafeOperationsName(name) {
  if (typeof name !== 'string' || name === '') throw badRequest('非法操作历史文件名：文件名必须为非空字符串');
  if (
    name.includes('\0') ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('..') ||
    path.isAbsolute(name)
  ) {
    throw badRequest(`非法操作历史文件名（禁止路径分隔符、.. 与绝对路径）：${name}`);
  }
  if (name === 'operations.jsonl') return;
  const match = /^operations\.jsonl\.(\d+)$/.exec(name);
  if (!match) throw badRequest(`非法操作历史文件名（不在白名单内）：${name}`);
  const index = Number(match[1]);
  if (!Number.isInteger(index) || index < 1 || index > OPLOG_KEEP_FILES || String(index) !== match[1]) {
    throw badRequest(`非法操作历史文件名（轮转序号必须为 1..${OPLOG_KEEP_FILES}）：${name}`);
  }
}

function normalizeHealthHistory(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') {
    if (raw.trim() === '') return null;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw badRequest('healthHistory 不是合法 JSON');
    }
    if (!isPlainObject(parsed)) throw badRequest('healthHistory 格式无效（应为对象）');
    return raw;
  }
  if (isPlainObject(raw)) return JSON.stringify(raw);
  throw badRequest('healthHistory 必须是 null、字符串或对象');
}

// 校验并规整 bundle：schemaVersion、白名单文件名、content 类型、重复条目、单文件与总量上限。
function validateBundle(bundle) {
  if (!isPlainObject(bundle)) throw badRequest('备份包无效：必须是 JSON 对象');
  const manifest = bundle.manifest;
  if (!isPlainObject(manifest)) throw badRequest('备份包缺少有效的 manifest');
  if (manifest.schemaVersion === undefined || manifest.schemaVersion === null) {
    throw badRequest('备份包缺少 schemaVersion');
  }
  if (typeof manifest.schemaVersion !== 'number' || !Number.isInteger(manifest.schemaVersion)) {
    throw badRequest('备份包 schemaVersion 非法（仅支持 1）');
  }
  if (manifest.schemaVersion > SCHEMA_VERSION) {
    throw badRequest(
      `备份包 schemaVersion=${manifest.schemaVersion} 高于当前支持版本 ${SCHEMA_VERSION}，请先升级面板后再导入`,
    );
  }
  if (manifest.schemaVersion !== SCHEMA_VERSION) {
    throw badRequest('备份包 schemaVersion 非法（仅支持 1）');
  }
  if (manifest.encrypted === true) throw badRequest('备份包已加密，请先解密后再导入');
  if (!isPlainObject(bundle.config)) throw badRequest('备份包缺少有效的 config 对象');

  const rawSnapshots = bundle.snapshots === undefined ? [] : bundle.snapshots;
  if (!Array.isArray(rawSnapshots)) throw badRequest('snapshots 必须是数组');
  const snapshots = [];
  const seenSnapshots = new Set();
  for (const item of rawSnapshots) {
    if (!isPlainObject(item)) throw badRequest('快照条目必须是对象');
    assertSafeSnapshotName(item.name);
    if (typeof item.content !== 'string') throw badRequest(`快照 ${item.name} 的 content 必须是字符串`);
    if (seenSnapshots.has(item.name)) throw badRequest(`快照文件名重复：${item.name}`);
    seenSnapshots.add(item.name);
    snapshots.push({ name: item.name, content: item.content });
  }

  const rawOperations = bundle.operations === undefined ? [] : bundle.operations;
  if (!Array.isArray(rawOperations)) throw badRequest('operations 必须是数组');
  const operations = [];
  const seenOperations = new Set();
  for (const item of rawOperations) {
    if (!isPlainObject(item)) throw badRequest('操作历史条目必须是对象');
    assertSafeOperationsName(item.name);
    if (typeof item.content !== 'string') throw badRequest(`操作历史 ${item.name} 的 content 必须是字符串`);
    if (seenOperations.has(item.name)) throw badRequest(`操作历史文件名重复：${item.name}`);
    seenOperations.add(item.name);
    operations.push({ name: item.name, content: item.content });
  }

  const healthHistory = normalizeHealthHistory(bundle.healthHistory);

  assertDataSize({ config: bundle.config, snapshots, healthHistory, operations });

  return {
    manifest: {
      schemaVersion: SCHEMA_VERSION,
      createdAt: typeof manifest.createdAt === 'string' ? manifest.createdAt : '',
      appVersion: typeof manifest.appVersion === 'string' ? manifest.appVersion : '',
      encrypted: false,
    },
    config: bundle.config,
    snapshots,
    healthHistory,
    operations,
  };
}

// 解析导入请求体：支持 { bundle, passphrase?, dryRun?, confirm?, redeploy? } 或直接 bundle 对象；
// 加密信封先校验口令并解密，再走统一校验。返回 { bundle, encrypted }。
function prepareImport(rawBody, headerPassphrase = '') {
  if (!isPlainObject(rawBody)) throw badRequest('请求体必须为 JSON 对象');
  const direct = Object.prototype.hasOwnProperty.call(rawBody, 'manifest');
  const input = direct ? rawBody : rawBody.bundle;
  if (input === undefined || input === null) throw badRequest('缺少 bundle');
  if (!isPlainObject(input)) throw badRequest('备份包无效：必须是 JSON 对象');
  const bodyPassphrase =
    typeof rawBody.passphrase === 'string' && rawBody.passphrase !== '' ? rawBody.passphrase : '';
  const passphrase = bodyPassphrase || (typeof headerPassphrase === 'string' ? headerPassphrase : '');
  const encrypted = isEncryptedEnvelope(input);
  if (encrypted) {
    if (!passphrase) throw badRequest('加密备份需要口令（passphrase）');
    const decrypted = decryptBundle(input, passphrase);
    const bundle = validateBundle(decrypted);
    return { bundle, encrypted: true };
  }
  const bundle = validateBundle(input);
  return { bundle, encrypted: false };
}

function countSeries(healthHistory) {
  if (healthHistory === null || healthHistory === undefined || healthHistory === '') return 0;
  let parsed = healthHistory;
  if (typeof healthHistory === 'string') {
    try {
      parsed = JSON.parse(healthHistory);
    } catch {
      return 0;
    }
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.series)) return 0;
  return Object.keys(parsed.series).length;
}

function credentialsState(config) {
  const lucky = config && config.lucky ? config.lucky : {};
  const esa = config && config.esa ? config.esa : {};
  const luckyConfigured = !!(
    lucky.baseUrl &&
    (lucky.openToken || (lucky.account && lucky.password))
  );
  const esaConfigured = !!(esa.accessKeyId && esa.accessKeySecret);
  const credentialsComplete = luckyConfigured && esaConfigured && !!esa.siteId;
  return { luckyConfigured, esaConfigured, credentialsComplete };
}

// dryRun 摘要：对比当前数据与 bundle，返回条目数、名称与差异摘要；不写盘、不写 oplog、不清探测状态。
function summarizeBundle(bundle, options = {}) {
  const normalized = validateBundle(bundle);
  const encrypted = options.encrypted === true;
  const current = readConfig();
  const targetConfig = normalized.config;
  const targetApps = Array.isArray(targetConfig.apps) ? targetConfig.apps : [];
  const currentApps = Array.isArray(current.apps) ? current.apps : [];
  const currentSnapshotNames = listSnapshotNames();
  const currentSnapSet = new Set(currentSnapshotNames);
  const targetSnapNames = normalized.snapshots.map((item) => item.name);
  const targetSnapSet = new Set(targetSnapNames);
  const added = targetSnapNames.filter((name) => !currentSnapSet.has(name));
  const overwritten = targetSnapNames.filter((name) => currentSnapSet.has(name));

  const currentHealthRaw = readTextIfExists(HEALTH_HISTORY_FILE);
  const currentHealthExists = currentHealthRaw !== null && currentHealthRaw.trim() !== '';
  const currentHealthSeries = countSeries(currentHealthRaw);
  const targetHealthExists = normalized.healthHistory !== null;
  const targetHealthSeries = countSeries(normalized.healthHistory);

  const creds = credentialsState(targetConfig);
  const changes = [];
  changes.push(`应用数：当前 ${currentApps.length} → 恢复后 ${targetApps.length}`);
  for (const name of added) changes.push(`新增快照：${name}`);
  for (const name of overwritten) changes.push(`覆盖快照：${name}`);
  if (targetSnapNames.length === 0) changes.push('快照：恢复后无快照（当前已有快照不会被删除）');
  changes.push(
    `凭据：Lucky ${creds.luckyConfigured ? '已配置' : '未配置'}，ESA ${
      creds.esaConfigured ? '已配置' : '未配置'
    }${creds.credentialsComplete ? '（齐全）' : '（不完整）'}`,
  );
  changes.push(
    targetHealthExists
      ? `健康历史：恢复后 ${targetHealthSeries} 个序列（当前 ${currentHealthExists ? currentHealthSeries : 0} 个）`
      : '健康历史：恢复后无（保留当前健康历史文件）',
  );
  changes.push(`操作历史：恢复后 ${normalized.operations.length} 个文件`);

  return {
    schemaVersion: normalized.manifest.schemaVersion,
    createdAt: normalized.manifest.createdAt,
    appVersion: normalized.manifest.appVersion,
    encrypted,
    config: {
      appCount: targetApps.length,
      currentAppCount: currentApps.length,
      rootDomain: targetConfig.esa?.rootDomain || '',
      luckyConfigured: creds.luckyConfigured,
      esaConfigured: creds.esaConfigured,
      credentialsComplete: creds.credentialsComplete,
    },
    snapshots: {
      count: normalized.snapshots.length,
      names: targetSnapNames,
      added,
      overwritten,
    },
    healthHistory: {
      exists: targetHealthExists,
      seriesCount: targetHealthSeries,
      currentExists: currentHealthExists,
      currentSeriesCount: currentHealthSeries,
    },
    operations: {
      count: normalized.operations.length,
      names: normalized.operations.map((item) => item.name),
    },
    changes,
  };
}

// 恢复前备份：把当前数据写成未加密 bundle，保存在 data/backups/pre-restore-*.json，保留最近 10 份。
function createPreRestoreBackup() {
  const data = collectBackupData();
  const bundle = buildBundle(data);
  fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
  chmodBestEffort(BACKUP_DIR, 0o700);
  const name = `pre-restore-${timestampCompact()}-${uniqueSuffix()}.json`;
  const full = path.join(BACKUP_DIR, name);
  writeAtomic(full, JSON.stringify(bundle), 0o600);
  chmodBestEffort(BACKUP_DIR, 0o700);
  // 清理旧备份：按 mtime 升序（同 mtime 按文件名），仅保留最近 PRE_RESTORE_KEEP 份
  try {
    const files = fs
      .readdirSync(BACKUP_DIR)
      .filter((entry) => entry.startsWith('pre-restore-') && entry.endsWith('.json'))
      .map((entry) => {
        const file = path.join(BACKUP_DIR, entry);
        let mtime = 0;
        try {
          mtime = fs.statSync(file).mtimeMs;
        } catch {
          mtime = 0;
        }
        return { name: entry, file, mtime };
      })
      .sort((a, b) => (a.mtime === b.mtime ? a.name.localeCompare(b.name) : a.mtime - b.mtime));
    while (files.length > PRE_RESTORE_KEEP) {
      const oldest = files.shift();
      try {
        fs.rmSync(oldest.file, { force: true });
      } catch {
        // 单个旧备份清理失败不阻断恢复
      }
    }
  } catch (error) {
    console.warn(`恢复前备份清理失败: ${error.message}`);
  }
  return name;
}

// 合并导入配置：用 defaultConfig 兜底新字段；面板访问口令与 panel.tokens 始终保留当前值
// （防止旧备份回滚或复活已吊销凭据；Token 只能通过 /api/panel/tokens 管理）。
function buildRestoredConfig(current, incomingConfig) {
  const currentPanelToken = current?.panel?.token || '';
  const currentTokens = Array.isArray(current?.panel?.tokens) ? current.panel.tokens : [];
  const base = defaultConfig();
  base.panel = { ...base.panel, tokens: currentTokens };
  const merged = mergeConfig(base, incomingConfig || {});
  merged.panel = isPlainObject(merged.panel) ? merged.panel : { ...defaultConfig().panel };
  merged.panel.token = currentPanelToken;
  merged.panel.tokens = currentTokens;
  return merged;
}

// 执行恢复：先写 pre-restore 备份，再逐文件原子写入 config / snapshots / healthHistory / operations，
// 最后清理实时探测状态。不删除 bundle 之外的历史快照，不读写源码、.env、node_modules 等未知文件。
function restoreBundle(bundle) {
  const normalized = validateBundle(bundle);
  const current = readConfig();
  const preRestoreName = createPreRestoreBackup();
  const merged = buildRestoredConfig(current, normalized.config);
  writeConfig(merged);

  if (normalized.snapshots.length > 0) {
    fs.mkdirSync(SNAPSHOT_DIR, { recursive: true, mode: 0o700 });
    chmodBestEffort(SNAPSHOT_DIR, 0o700);
    for (const item of normalized.snapshots) {
      writeAtomic(path.join(SNAPSHOT_DIR, item.name), item.content, 0o600);
    }
  }

  let healthRestored = false;
  if (normalized.healthHistory !== null) {
    writeAtomic(HEALTH_HISTORY_FILE, normalized.healthHistory, 0o600);
    healthRestored = true;
  }

  // 操作历史：先清理现有 operations.jsonl 及全部轮转文件，再按 bundle 写回，
  // 避免旧历史残留或与 bundle 历史混合（bundle 不含 operations 时视为恢复为空历史）。
  for (let i = 0; i <= OPLOG_KEEP_FILES; i += 1) {
    const file = i === 0 ? OPS_FILE : `${OPS_FILE}.${i}`;
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // 单个旧文件清理失败不阻断恢复
    }
  }
  for (const item of normalized.operations) {
    let content = item.content;
    if (item.name === 'operations.jsonl' && content.length > 0 && !content.endsWith('\n')) {
      content += '\n';
    }
    writeAtomic(path.join(DATA_DIR, item.name), content, 0o600);
  }

  clearLiveCheckState();

  return {
    backup: preRestoreName,
    restored: {
      config: true,
      snapshots: normalized.snapshots.length,
      healthHistory: healthRestored,
      operations: normalized.operations.length,
    },
    config: merged,
  };
}

module.exports = {
  SCHEMA_VERSION,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  MAX_IMPORT_BODY_BYTES,
  PRE_RESTORE_KEEP,
  APP_VERSION,
  PASSPHRASE_HEADER,
  BACKUP_DIR,
  OPS_FILE,
  badRequest,
  timestampCompact,
  collectBackupData,
  buildBundle,
  isEncryptedEnvelope,
  encryptBundle,
  decryptBundle,
  validateBundle,
  prepareImport,
  summarizeBundle,
  createPreRestoreBackup,
  buildRestoredConfig,
  restoreBundle,
};
