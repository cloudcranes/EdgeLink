// 部署前配置快照：保存 / 列表 / 加载。
// 依赖：node:fs、node:path、./constants（SNAPSHOT_LIMIT）、./config（CONFIG_PATH）。
// 单进程模块级单例：SNAPSHOT_DIR 跟随 config.json 所在目录的 snapshots 子目录，
// 便于 Docker /app/data 卷持久化（与 config 同生共死）。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { SNAPSHOT_LIMIT } = require('./constants');
const { CONFIG_PATH } = require('./config');

const SNAPSHOT_DIR = path.join(path.dirname(CONFIG_PATH), 'snapshots');
// 部署前自动快照标签与保留上限：每轮部署自动保存一份，目录中最多保留最近 20 份
const PRE_DEPLOY_LABEL = '部署前自动备份';
const PRE_DEPLOY_KEEP = 20;

// 读取单个快照的排序元数据：优先内容 time（毫秒），缺失/非法时回退文件 mtimeMs；
// mtime/文件名用于同一时间值的稳定排序，避免同秒保存的快照按随机后缀决定先后。
function readSnapshotMeta(name) {
  const full = path.join(SNAPSHOT_DIR, name);
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(full).mtimeMs;
  } catch {
    mtimeMs = 0;
  }
  let valid = false;
  let label = '';
  let time = name;
  let apps = 0;
  let timeMs = mtimeMs;
  try {
    const data = JSON.parse(fs.readFileSync(full, 'utf8'));
    valid = !!data && typeof data === 'object';
    label = data && typeof data.label === 'string' ? data.label : '';
    if (data && data.time !== undefined && data.time !== null && data.time !== '') {
      time = data.time;
    }
    apps = (data && data.config && Array.isArray(data.config.apps) ? data.config.apps : []).length;
    const rawTime = data && data.time;
    if (typeof rawTime === 'number' && Number.isFinite(rawTime)) {
      timeMs = rawTime;
    } else if (typeof rawTime === 'string' && rawTime.trim()) {
      const parsed = Date.parse(rawTime);
      if (Number.isFinite(parsed)) timeMs = parsed;
    }
  } catch {
    valid = false;
  }
  return { name, label, time, apps, timeMs, mtimeMs, valid };
}

// 统一时间序（升序 = 旧 → 新）：内容 time 优先，其次 mtime，最后文件名稳定排序
function compareSnapshotMetaAsc(a, b) {
  if (a.timeMs !== b.timeMs) return a.timeMs - b.timeMs;
  if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
  if (a.name === b.name) return 0;
  return a.name < b.name ? -1 : 1;
}

// 按标签分组清理：部署前自动备份保留 PRE_DEPLOY_KEEP 份且不动其它标签；
// 其它标签快照仍按 SNAPSHOT_LIMIT 单独保留，也不影响部署前快照。
// 使用与 listSnapshots/findLatestPreDeploySnapshot 相同的内容时间序，淘汰最旧快照。
function pruneSnapshots(savedLabel) {
  let names = [];
  try {
    names = fs
      .readdirSync(SNAPSHOT_DIR)
      .filter((n) => n.startsWith('snapshot-') && n.endsWith('.json'));
  } catch {
    return;
  }
  const preDeploy = [];
  const others = [];
  for (const meta of names.map((name) => readSnapshotMeta(name)).sort(compareSnapshotMetaAsc)) {
    if (meta.label === PRE_DEPLOY_LABEL) preDeploy.push(meta.name);
    else if (savedLabel !== PRE_DEPLOY_LABEL) others.push(meta.name);
  }
  while (preDeploy.length > PRE_DEPLOY_KEEP) {
    const name = preDeploy.shift();
    try {
      fs.unlinkSync(path.join(SNAPSHOT_DIR, name));
    } catch {
      // 单个旧快照清理失败不阻断保存
    }
  }
  while (others.length > SNAPSHOT_LIMIT) {
    const name = others.shift();
    try {
      fs.unlinkSync(path.join(SNAPSHOT_DIR, name));
    } catch {
      // 单个旧快照清理失败不阻断保存
    }
  }
}

// 权限收紧 best-effort：不支持 POSIX mode 位的平台不得因 chmod 抛错阻断快照保存
function chmodBestEffort(target, mode) {
  try {
    fs.chmodSync(target, mode);
  } catch {
    // 忽略：权限收紧失败不阻断快照保存
  }
}

function saveSnapshot(config, label) {
  try {
    fs.mkdirSync(SNAPSHOT_DIR, { recursive: true, mode: 0o700 });
    chmodBestEffort(SNAPSHOT_DIR, 0o700);
    // security-5：写盘前深拷贝并剔除面板访问口令，避免快照/恢复回滚 token；不修改调用方对象
    const safeConfig = JSON.parse(JSON.stringify(config));
    if (safeConfig.panel && typeof safeConfig.panel === 'object') {
      safeConfig.panel.token = '';
    }
    const timestamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, '');
    // 秒级时间戳 + 3 字节随机后缀：避免同秒连续两次保存互相覆盖（保留 snapshot-*.json 兼容）
    const rand = crypto.randomBytes(3).toString('hex');
    const file = path.join(SNAPSHOT_DIR, `snapshot-${timestamp}-${rand}.json`);
    fs.writeFileSync(
      file,
      JSON.stringify({ label, time: new Date().toISOString(), config: safeConfig }, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    );
    chmodBestEffort(file, 0o600);
    // 保留策略：部署前自动备份最多 20 份、其它标签各自最多 SNAPSHOT_LIMIT 份
    pruneSnapshots(label);
    return file;
  } catch (error) {
    console.error(`快照保存失败: ${error.message}`);
    return null;
  }
}

function listSnapshots() {
  try {
    if (!fs.existsSync(SNAPSHOT_DIR)) {
      return [];
    }
    return fs
      .readdirSync(SNAPSHOT_DIR)
      .filter((n) => n.startsWith('snapshot-') && n.endsWith('.json'))
      .map((name) => readSnapshotMeta(name))
      .filter((meta) => meta.valid)
      // 最新在前：按内容 time 降序（解析失败已回退 mtime），同值再按 mtime/文件名稳定排序
      .sort((a, b) => compareSnapshotMetaAsc(b, a))
      .map((meta) => ({
        file: meta.name,
        label: meta.label || '部署前快照',
        time: meta.time || meta.name,
        apps: meta.apps,
      }));
  } catch {
    return [];
  }
}

function loadSnapshot(file) {
  const safeName = String(file || '');
  if (!safeName || !safeName.startsWith('snapshot-') || !safeName.endsWith('.json') || safeName.includes('..')) {
    throw new Error('无效的快照文件');
  }
  const full = path.join(SNAPSHOT_DIR, safeName);
  if (!fs.existsSync(full)) {
    throw new Error(`快照不存在: ${safeName}`);
  }
  return JSON.parse(fs.readFileSync(full, 'utf8'));
}

// 最近一份部署前自动快照（手动回滚缺省目标）：无则返回 null
function findLatestPreDeploySnapshot() {
  return listSnapshots().find((item) => item.label === PRE_DEPLOY_LABEL) || null;
}

module.exports = {
  SNAPSHOT_DIR,
  PRE_DEPLOY_LABEL,
  PRE_DEPLOY_KEEP,
  saveSnapshot,
  listSnapshots,
  loadSnapshot,
  findLatestPreDeploySnapshot,
};
