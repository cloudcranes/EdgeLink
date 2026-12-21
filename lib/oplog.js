// 持久化操作历史（oplog）：JSONL 追加写入 + 按大小轮转，供操作历史页与导出使用。
// 依赖：node:fs、node:path、./config（CONFIG_PATH）。
// 埋点不得影响业务主流程：任何异常只 console.warn 并返回 entry，绝不向调用方抛错。

const fs = require('fs');
const path = require('path');
const { CONFIG_PATH } = require('./config');

const OPS_FILE = path.join(path.dirname(CONFIG_PATH), 'operations.jsonl');
// 模块加载时读取阈值（测试可通过 OPLOG_MAX_BYTES 把阈值调小以验证轮转）
const OPLOG_MAX_BYTES = Number(process.env.OPLOG_MAX_BYTES) || 2 * 1024 * 1024;
const OPLOG_KEEP_FILES = 5;

// 顶层字段白名单：未知字段一律丢弃；敏感键名在任意嵌套层级一律丢弃
const ALLOWED_FIELDS = [
  'time',
  'action',
  'target',
  'status',
  'durationMs',
  'summary',
  'steps',
  'actor',
  'snapshotFile',
];
const FORBIDDEN_KEYS = new Set(['config', 'token', 'password', 'secret']);
const VALID_STATUS = new Set(['ok', 'partial', 'failed']);
const SUMMARY_MAX = 500;
const STEP_MAX = 50;
const DETAIL_MAX = 300;
const LIMIT_DEFAULT = 50;
const LIMIT_MAX = 500;

function isForbiddenKey(key) {
  const name = String(key);
  return FORBIDDEN_KEYS.has(name) || FORBIDDEN_KEYS.has(name.toLowerCase());
}

// 深拷贝并剔除敏感键；循环引用与不可序列化值返回 undefined（由调用方跳过）
function sanitizeValue(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean') return value;
  if (type !== 'object') return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const arr = [];
      for (const item of value) {
        const clean = sanitizeValue(item, seen);
        if (clean !== undefined) arr.push(clean);
      }
      return arr;
    }
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (isForbiddenKey(key)) continue;
      const clean = sanitizeValue(item, seen);
      if (clean !== undefined) out[key] = clean;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function sanitizeStep(raw) {
  const clean = sanitizeValue(raw);
  if (clean && typeof clean === 'object' && !Array.isArray(clean)) {
    if ('detail' in clean && clean.detail != null) {
      clean.detail = String(clean.detail).slice(0, DETAIL_MAX);
    }
  }
  return clean;
}

function normalizeEntry(entry) {
  const src = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
  const record = {
    time: src.time ? String(src.time) : new Date().toISOString(),
    action: src.action == null ? '' : String(src.action),
    target: src.target === undefined ? '' : sanitizeValue(src.target),
    status: VALID_STATUS.has(src.status) ? src.status : 'ok',
    summary: src.summary == null ? '' : String(src.summary).slice(0, SUMMARY_MAX),
    steps: Array.isArray(src.steps) ? src.steps.slice(0, STEP_MAX).map((item) => sanitizeStep(item)) : [],
    actor: src.actor === undefined ? null : (sanitizeValue(src.actor) ?? null),
    snapshotFile: src.snapshotFile == null ? '' : String(src.snapshotFile),
  };
  if (record.target === undefined) record.target = '';
  if (typeof src.durationMs === 'number' && Number.isFinite(src.durationMs)) {
    record.durationMs = Math.max(0, Math.round(src.durationMs));
  }
  // 按白名单重建，确保非白名单字段绝不会落盘
  const out = {};
  for (const field of ALLOWED_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(record, field)) out[field] = record[field];
  }
  return out;
}

function chmodBestEffort(target, mode) {
  try {
    fs.chmodSync(target, mode);
  } catch {
    // 忽略：Windows 等平台不支持 POSIX mode 位，不得阻断写入
  }
}

// 轮转：删 .5，.4→.5，.3→.4，.2→.3，.1→.2，current→.1
function rotateFiles() {
  const suffix = (index) => `${OPS_FILE}.${index}`;
  try {
    fs.unlinkSync(suffix(OPLOG_KEEP_FILES));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  for (let i = OPLOG_KEEP_FILES - 1; i >= 1; i -= 1) {
    const from = suffix(i);
    if (fs.existsSync(from)) {
      fs.renameSync(from, suffix(i + 1));
    }
  }
  if (fs.existsSync(OPS_FILE)) {
    fs.renameSync(OPS_FILE, suffix(1));
  }
}

function appendOperation(entry) {
  let record;
  try {
    record = normalizeEntry(entry);
  } catch (error) {
    console.warn(`操作日志规范化失败: ${error.message}`);
    return entry;
  }
  try {
    const dir = path.dirname(OPS_FILE);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodBestEffort(dir, 0o700);
    // 写前检查当前文件大小：超过阈值先轮转，再写新行
    let needRotate = false;
    try {
      if (fs.existsSync(OPS_FILE) && fs.statSync(OPS_FILE).size > OPLOG_MAX_BYTES) {
        needRotate = true;
      }
    } catch {
      needRotate = false;
    }
    if (needRotate) {
      try {
        rotateFiles();
      } catch (error) {
        console.warn(`操作日志轮转失败: ${error.message}`);
      }
    }
    const line = `${JSON.stringify(record)}\n`;
    // 若现有文件非空且末字节不是换行（进程崩溃留下半行或手工编辑/旧备份缺尾换行），
    // 先补一个换行隔离旧尾部，避免新记录与旧半行拼接成坏行而一并被读取/导出丢弃
    let prefix = '';
    try {
      const stat = fs.statSync(OPS_FILE);
      if (stat.size > 0) {
        const fd = fs.openSync(OPS_FILE, 'r');
        try {
          const lastByte = Buffer.alloc(1);
          fs.readSync(fd, lastByte, 0, 1, stat.size - 1);
          if (lastByte[0] !== 0x0a) prefix = '\n';
        } finally {
          fs.closeSync(fd);
        }
      }
    } catch {
      // 文件不存在或读取失败：按正常追加处理
    }
    fs.appendFileSync(OPS_FILE, prefix + line, { encoding: 'utf8', mode: 0o600 });
    chmodBestEffort(OPS_FILE, 0o600);
  } catch (error) {
    console.warn(`操作日志写入失败: ${error.message}`);
  }
  return record;
}

// 解析单行 JSONL；坏行/半行返回 null
function parseLine(line) {
  const text = String(line).trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function readFileRecords(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const records = [];
  for (const line of raw.split(/\r?\n/)) {
    const record = parseLine(line);
    if (record) records.push(record);
  }
  return records;
}

function normalizeLimit(limit) {
  if (limit === undefined || limit === null || limit === '') return LIMIT_DEFAULT;
  const n = Number(limit);
  if (!Number.isFinite(n)) return LIMIT_DEFAULT;
  return Math.max(0, Math.min(LIMIT_MAX, Math.floor(n)));
}

function readOperations({ limit = LIMIT_DEFAULT, action, appId, status } = {}) {
  try {
    const max = normalizeLimit(limit);
    if (max <= 0) return [];
    const actionList = (Array.isArray(action) ? action.join(',') : action == null ? '' : String(action))
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    const appIdText = appId == null ? '' : String(appId).trim();
    const statusText = status == null ? '' : String(status).trim();

    // 依次读 current、.1 … .5；单文件内后写的更新，故逆序读取以保持同 time 写入顺序倒序
    const files = [OPS_FILE];
    for (let i = 1; i <= OPLOG_KEEP_FILES; i += 1) files.push(`${OPS_FILE}.${i}`);
    const collected = [];
    let seq = 0;
    for (const file of files) {
      const records = readFileRecords(file);
      for (let i = records.length - 1; i >= 0; i -= 1) {
        const record = records[i];
        const parsedTime = Date.parse(record.time || '');
        collected.push({
          record,
          time: Number.isFinite(parsedTime) ? parsedTime : 0,
          seq: seq++,
        });
      }
    }
    // 合并后整体按 time 倒序；time 相同按读取顺序（新→旧）稳定排列
    collected.sort((a, b) => b.time - a.time || a.seq - b.seq);

    const result = [];
    for (const { record } of collected) {
      if (actionList.length > 0 && !actionList.includes(record.action)) continue;
      if (appIdText) {
        const target = record.target;
        if (target && typeof target === 'object') {
          if (String(target.appId ?? '') !== appIdText) continue;
        } else if (String(target ?? '') !== appIdText) {
          continue;
        }
      }
      if (statusText && record.status !== statusText) continue;
      result.push(record);
      if (result.length >= max) break;
    }
    return result;
  } catch (error) {
    console.warn(`操作日志读取失败: ${error.message}`);
    return [];
  }
}

// 导出 oldest→newest 的合法 JSONL（先 .5 … .1，再 current）
function exportOperations() {
  const files = [];
  for (let i = OPLOG_KEEP_FILES; i >= 1; i -= 1) files.push(`${OPS_FILE}.${i}`);
  files.push(OPS_FILE);
  let text = '';
  for (const file of files) {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      const record = parseLine(line);
      if (record) text += `${JSON.stringify(record)}\n`;
    }
  }
  return text;
}

function clearOperations() {
  const files = [OPS_FILE];
  for (let i = 1; i <= OPLOG_KEEP_FILES; i += 1) files.push(`${OPS_FILE}.${i}`);
  for (const file of files) {
    try {
      fs.unlinkSync(file);
    } catch {
      // 文件不存在或删除失败忽略
    }
  }
}

function actorOf(req) {
  const rawIp = (req && (req.ip || (req.socket && req.socket.remoteAddress))) || '';
  const ip = String(rawIp).replace(/^::ffff:/i, '');
  const auth = req && req.auth;
  // 旧口令（via='panel'，label='面板口令'）保持 via='panel'，只有 API Token 才记为 token:<label>
  if (!auth || auth.via === 'panel') {
    return { ip, via: 'panel' };
  }
  const label = auth.label;
  return {
    ip,
    via: label ? `token:${label}` : 'panel',
  };
}

module.exports = {
  OPS_FILE,
  OPLOG_MAX_BYTES,
  OPLOG_KEEP_FILES,
  appendOperation,
  readOperations,
  exportOperations,
  clearOperations,
  actorOf,
};
