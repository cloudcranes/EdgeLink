// 配置持久化层：默认配置、读写、合并、清理（凭据遮罩）。
// 依赖：node:fs、node:path、node:crypto、./constants（MASK）、./normalize（normalizeApp）。
// 不依赖其他 lib/。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const { AsyncLocalStorage } = require('async_hooks');
const { MASK, CONFIG_BACKUP_LIMIT } = require('./constants');
const { normalizeApp } = require('./normalize');
const { normalizeTemplateList } = require('./templates');

// 主动通知事件白名单：与 lib/notify.js 的 NOTIFY_EVENTS 保持一致；
// 此处本地定义避免 config.js <-> notify.js 循环依赖。
const NOTIFY_EVENTS = [
  'app_down',
  'app_up',
  'deploy_failed',
  'deploy_partial',
  'deploy_rollback',
  'deploy_rollback_failed',
  'cert_expiring',
  'audit_issue',
  'ddns_error',
  'alert_reminder',
  'alert_escalated',
  'backup_failed',
];

// 新增通知渠道类型与 SMTP {{PASSWORD_qfblaubpa}}字段（与 lib/notify.js 保持一致）
const EXTENDED_NOTIFY_CHANNEL_TYPES = new Set(['smtp', 'wecom', 'dingtalk', 'feishu']);
const SMTP_PASSWORD_FIELD = 'password';

// SMTP 端口规整：缺省按 TLS 取 465/587，数字字符串转数字，非法值原样保留交由 validateChannel 拒绝
function normalizeSmtpPortValue(rawPort, secure) {
  const defaultPort = secure === true ? 465 : 587;
  if (rawPort === undefined || rawPort === null || rawPort === '') return defaultPort;
  if (typeof rawPort === 'string' && /^\d+$/.test(rawPort.trim())) return Number(rawPort.trim());
  return rawPort;
}

// SMTP 收件人规整：数组去空去重保持数组；字符串保持字符串（发送时再按逗号/分号解析）
function normalizeSmtpRecipientsValue(raw) {
  if (Array.isArray(raw)) {
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      const value = typeof item === 'string' ? item.trim() : item == null ? '' : String(item).trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      out.push(value);
    }
    return out;
  }
  return typeof raw === 'string' ? raw.trim() : raw == null ? '' : String(raw).trim();
}

// 配置路径支持环境变量覆盖（离线测试用临时目录，避免触碰真实配置）
// 默认优先 /app/data/config.json（Docker 卷挂载点），fallback 到项目根 config.json（本地开发）
const DEFAULT_CONFIG_PATHS = [
  path.join(__dirname, '..', 'data', 'config.json'),
  path.join(__dirname, '..', 'config.json'),
];
function resolveConfigPath() {
  if (process.env.LUCKY_ESA_CONFIG_PATH) {
    return path.resolve(process.env.LUCKY_ESA_CONFIG_PATH);
  }
  for (const p of DEFAULT_CONFIG_PATHS) {
    if (fs.existsSync(p)) return p;
  }
  return DEFAULT_CONFIG_PATHS[0]; // 都不存在时返回 data 路径（Docker 默认）
}
const CONFIG_PATH = resolveConfigPath();

// 权限收紧统一 best-effort：Windows 等不支持 POSIX mode 位的平台不得因 chmod 抛错阻断读写
function chmodBestEffort(target, mode) {
  try {
    fs.chmodSync(target, mode);
  } catch {
    // 忽略：权限收紧失败不阻断配置读写
  }
}

// 唯一备份文件名：时间戳 + 随机后缀，避免同一秒内多次写入互相覆盖
function uniqueConfigBackupPath(tag) {
  const timestamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, '');
  const rand = crypto.randomBytes(3).toString('hex');
  return `${CONFIG_PATH}.${tag}-${timestamp}-${rand}.json`;
}

// 注：DNS 写入统一由 Lucky DDNS 引擎负责，本项目禁止直接调用 alidns API。
function defaultConfig() {
  return {
    lucky: {
      baseUrl: 'http://127.0.0.1:16601',
      pathPrefix: '',
      openToken: '',
      account: '',
      password: '',
      basicAuth: { enabled: false, reuse: true, users: [] },
      // Lucky 主机的公网 IPv6，用于为 nas 子域写 AAAA 记录（不配则跳过 nas 解析写入）
      publicIPv6: '',
      // DDNS 任务按类型拆分：记录类型 → 任务 Key 映射（用户在 Lucky 后台手动建任务后填入）
      // 缺省仍走原 findEsaDdnsTask 自动选（兼容旧部署）
      ddnsTasks: { ipv6: '', esa: '', other: '' },
    },
    esa: {
      accessKeyId: '',
      accessKeySecret: '',
      siteName: '',
      siteId: '',
      rootDomain: 'alanmaster.top',
    },
    gateway: {
      listenIp: '::',
      listenPort: 8443,
      originScheme: 'http',
      originHttpPort: 8000,
      enableTls: false,
      originVerify: false,
      originReadTimeout: 30,
      ruleKey: '',
    },
    panel: {
      token: '',
      theme: 'brutal-sun',
      // 分权 API Token：hash/salt 仅存服务端，明文只在创建时返回一次
      tokens: [],
    },
    notifications: {
      enabled: false,
      cooldownSec: 300,
      allowPrivateTargets: false,
      channels: [],
    },
    // 定时自动备份与可选远端异地导出（WebDAV / S3 兼容）
    backup: {
      keepCopies: 7,
      encrypt: false,
      remote: {
        enabled: false,
        type: 'webdav',
        url: '',
        username: '',
        password: '',
        bucket: '',
        region: '',
        endpoint: '',
        accessKeyId: '',
        accessKeySecret: '',
        pathPrefix: '',
        allowPrivateTargets: false,
      },
    },
    // 审计/安全事件外送：Webhook 或 Syslog（enabled 严格布尔化，默认关闭）
    audit: {
      enabled: false,
      allowPrivateTargets: false,
      sink: {
        type: 'webhook',
        url: '',
        hmacSecret: '',
        host: '',
        port: 514,
        protocol: 'udp',
      },
    },
    // 证书到期监控阈值与健康告警评估配置
    certs: {
      warnDays: 30,
      criticalDays: 7,
    },
    alerts: {
      enabled: true,
      failThreshold: 2,
      // 维护窗口（静默外部通知，告警仍正常记录）：最多 50 条
      maintenanceWindows: [],
      // 未恢复告警重复提醒间隔（分钟，0=关闭）
      renotifyMin: 0,
      // 单个告警最多重复提醒次数（0=不提醒）
      maxReminders: 3,
      // 未恢复告警升级通知阈值（分钟，0=关闭）
      escalateAfterMin: 0,
    },
    // 后台定时巡检：只读巡检默认开启，自动自愈默认关闭（仅幂等安全动作）
    scheduler: {
      enabled: true,
      healthIntervalSec: 120,
      auditIntervalSec: 900,
      certIntervalSec: 86400,
      // 自动备份间隔：0 关闭，非零允许 300~2592000 秒
      backupIntervalSec: 86400,
      autoHeal: false,
      autoHealCooldownSec: 600,
      maxHealPerRun: 3,
    },
    // Prometheus / JSON 指标端点默认开启
    metrics: {
      enabled: true,
    },
    // 部署后健康验证门禁与失败自动回滚：默认关闭；verifyTimeoutSec 为 5–300 秒整数
    deploy: {
      autoRollback: false,
      verifyTimeoutSec: 60,
    },
    // 实验性/门控特性开关：须严格布尔化，默认全部关闭
    features: {
      luckyLocationPath: false,
    },
    // 应用模板 / 预设（不落盘内置预设见 lib/templates.js；此处仅存用户自定义模板）
    appTemplates: [],
    apps: [],
  };
}

function readConfig() {
  let raw;
  try {
    raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return defaultConfig();
    }
    throw error;
  }
  try {
    // 旧配置文件可能已存在重复应用 ID：读取入口不做唯一性校验，避免升级后配置无法加载
    return mergeConfig(defaultConfig(), JSON.parse(raw), { allowDuplicateAppIds: true });
  } catch (error) {
    // 坏 JSON：保留原文件并备份现场（唯一名），然后抛错——拒绝静默回退默认值，
    // 否则后续任意一次保存都会把损坏的原始配置覆盖掉，无法找回。
    const backupPath = uniqueConfigBackupPath('corrupt');
    try {
      fs.copyFileSync(CONFIG_PATH, backupPath);
      chmodBestEffort(backupPath, 0o600);
    } catch {
      // 备份失败不阻断抛错（原文件仍在，不会被覆盖）
    }
    const err = new Error(
      `config.json 解析失败（已备份为 ${path.basename(backupPath)}）: ${error.message}`,
    );
    err.code = 'EINVALID_CONFIG';
    throw err;
  }
}

function writeConfig(config) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true, mode: 0o700 });
  chmodBestEffort(path.dirname(CONFIG_PATH), 0o700);
  // 写入前自动备份旧配置（唯一文件名，防同秒覆盖）；备份失败必须中止写入，
  // 否则会把旧配置覆盖掉且无法找回（不允许静默吞错后继续覆盖）。
  if (fs.existsSync(CONFIG_PATH)) {
    const backupPath = uniqueConfigBackupPath('backup');
    fs.copyFileSync(CONFIG_PATH, backupPath);
    chmodBestEffort(backupPath, 0o600);
    // 只保留最近 N 份备份（清理失败不影响写入本身）；按 mtime 排序，
    // 避免同秒内文件名随机后缀导致字典序≠时间序、误删最新备份
    try {
      const dir = path.dirname(CONFIG_PATH);
      const backups = fs
        .readdirSync(dir)
        .filter((name) => name.startsWith('config.json.backup-') || name.startsWith('config.json.corrupt-'))
        .map((name) => ({ name, mtime: fs.statSync(path.join(dir, name)).mtimeMs }))
        .sort((a, b) => a.mtime - b.mtime);
      while (backups.length > CONFIG_BACKUP_LIMIT) {
        fs.unlinkSync(path.join(dir, backups.shift().name));
      }
    } catch (error) {
      console.error(`config 备份清理失败: ${error.message}`);
    }
  }
  const tmp = `${CONFIG_PATH}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
  chmodBestEffort(CONFIG_PATH, 0o600);
}

// 面板访问口令强度校验（security-6）：空串/掩码视为“不改口令”，非字符串直接放行；
// 默认仅在显式校验新口令时调用（见 mergeConfig options），不得阻断读取旧弱口令配置。
function assertStrongPanelToken(token) {
  if (typeof token !== 'string' || token === '' || token === MASK) return;
  if (token.length < 16) {
    throw new Error('面板访问口令至少需要 16 个字符，请通过「重新生成口令」生成强口令');
  }
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// 应用 ID 唯一性校验：外部输入/合并保存/部署/导入恢复入口统一拒绝重复 ID（防权限比较 last-wins 绕过）
function assertUniqueAppIds(apps) {
  const seen = new Set();
  const duplicates = new Set();
  for (const app of Array.isArray(apps) ? apps : []) {
    const id = app && app.id != null ? String(app.id) : '';
    if (!id) continue;
    if (seen.has(id)) duplicates.add(id);
    else seen.add(id);
  }
  if (duplicates.size > 0) {
    const error = new Error(`应用 ID 不能重复: ${[...duplicates].join('、')}`);
    error.status = 400;
    throw error;
  }
}

function normalizeRootDomain(value) {
  return String(value == null ? '' : value)
    .trim()
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .toLowerCase();
}

// 站点根域不可清空（A3）：配置保存/导入/部署/快照恢复统一校验；须在 ops 权限校验之后调用
function assertRootDomainNotCleared(config) {
  const rootDomain = normalizeRootDomain(config && config.esa && config.esa.rootDomain);
  if (!rootDomain) {
    const error = new Error('站点根域（esa.rootDomain）不能为空');
    error.status = 400;
    throw error;
  }
  return rootDomain;
}

// 后台巡检配置范围：数值越界时收敛到边界，非法/缺失时回退默认值
const SCHEDULER_LIMITS = {
  healthIntervalSec: { min: 30, max: 3600 },
  auditIntervalSec: { min: 60, max: 86400 },
  certIntervalSec: { min: 300, max: 604800 },
  // 0 表示关闭自动备份；非零值收敛到 300~2592000
  backupIntervalSec: { min: 300, max: 2592000, allowZero: true },
  autoHealCooldownSec: { min: 0, max: 86400 },
  maxHealPerRun: { min: 0, max: 50 },
};

function coerceFiniteNumber(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return NaN;
    const num = Number(text);
    return Number.isFinite(num) ? num : NaN;
  }
  return NaN;
}

function normalizeSchedulerConfig(raw, defaults) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const merged = { ...defaults, ...src };
  // 严格布尔化：仅字面 true 视为开启，其它值一律 false
  merged.enabled = merged.enabled === true;
  merged.autoHeal = merged.autoHeal === true;
  for (const [key, limits] of Object.entries(SCHEDULER_LIMITS)) {
    const num = coerceFiniteNumber(merged[key]);
    const value = Number.isFinite(num) ? num : defaults[key];
    if (limits.allowZero === true && value === 0) {
      merged[key] = 0;
    } else {
      merged[key] = Math.min(limits.max, Math.max(limits.min, value));
    }
  }
  return merged;
}

// 备份远端配置规整：类型白名单、严格布尔化、目标敏感凭据 MASK 按「同类型 + 同目标」复用。
// 目标 url（WebDAV）或 effective endpoint（S3，含 region 推导默认端点）变化时绝不复用旧凭据。
function normalizeBackupRemoteType(value, fallback) {
  const type = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (type === 'webdav' || type === 's3') return type;
  return fallback === 's3' ? 's3' : 'webdav';
}

function normalizeBackupRemoteText(value) {
  if (typeof value === 'string') return value.trim();
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

// 备份远端 pathPrefix 校验：拒绝控制字符与 . / .. 路径段（含 URL 编码/多重编码与反斜杠分隔），
// 防止经 URL 规范化越出 WebDAV 基础路径或 S3 bucket（CORE1-2）
const BACKUP_PATH_PREFIX_ERROR =
  '备份远端路径前缀（pathPrefix）无效：不允许包含 . 或 .. 路径段、控制字符或编码后的路径穿越';

function decodeBackupPathSegment(segment) {
  let decoded = String(segment == null ? '' : segment);
  for (let i = 0; i < 3; i += 1) {
    let next;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      break;
    }
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

function assertValidBackupPathPrefix(prefix) {
  const raw = normalizeBackupRemoteText(prefix).replace(/\\/g, '/');
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    const error = new Error(BACKUP_PATH_PREFIX_ERROR);
    error.status = 400;
    throw error;
  }
  const parts = raw
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean);
  for (const part of parts) {
    if (/[\u0000-\u001f\u007f]/.test(part)) {
      const error = new Error(BACKUP_PATH_PREFIX_ERROR);
      error.status = 400;
      throw error;
    }
    const decoded = decodeBackupPathSegment(part);
    if (
      decoded === '.' ||
      decoded === '..' ||
      /[\\/]/.test(decoded) ||
      /[\u0000-\u001f\u007f]/.test(decoded)
    ) {
      const error = new Error(BACKUP_PATH_PREFIX_ERROR);
      error.status = 400;
      throw error;
    }
  }
  return parts.join('/');
}

function effectiveS3EndpointOf(remote) {
  const endpoint = normalizeBackupRemoteText(remote && remote.endpoint).replace(/\/+$/, '');
  if (endpoint) return endpoint;
  const region = normalizeBackupRemoteText(remote && remote.region) || 'us-east-1';
  return `https://s3.${region}.amazonaws.com`;
}

function normalizeBackupConfig(baseValue, incomingValue, defaults) {
  const origin = isPlainObject(baseValue) ? baseValue : {};
  const oldRemote = isPlainObject(origin.remote) ? origin.remote : {};
  const inc = isPlainObject(incomingValue) ? incomingValue : {};
  const incRemote = isPlainObject(inc.remote) ? inc.remote : {};
  const merged = { ...defaults, ...origin, ...inc };
  const keepNum = coerceFiniteNumber(merged.keepCopies);
  const keepValue = Number.isFinite(keepNum) ? Math.floor(keepNum) : defaults.keepCopies;
  const keepCopies = Math.min(50, Math.max(1, keepValue));
  const encrypt = merged.encrypt === true;

  const remoteSource = { ...defaults.remote, ...oldRemote, ...incRemote };
  const oldType = normalizeBackupRemoteType(oldRemote.type, defaults.remote.type);
  const nextType = normalizeBackupRemoteType(remoteSource.type, oldType);
  const resolveTarget = (key) => {
    const raw = remoteSource[key];
    if (raw === MASK) return normalizeBackupRemoteText(oldRemote[key]);
    return normalizeBackupRemoteText(raw);
  };
  const nextRemote = {
    enabled: remoteSource.enabled === true,
    type: nextType,
    url: resolveTarget('url'),
    username: resolveTarget('username'),
    password: '',
    bucket: resolveTarget('bucket'),
    region: resolveTarget('region'),
    endpoint: resolveTarget('endpoint'),
    accessKeyId: resolveTarget('accessKeyId'),
    accessKeySecret: '',
    pathPrefix: resolveTarget('pathPrefix'),
    allowPrivateTargets: remoteSource.allowPrivateTargets === true,
  };

  const oldUrl = normalizeBackupRemoteText(oldRemote.url);
  const sameWebdavTarget = oldType === 'webdav' && nextType === 'webdav' && oldUrl === nextRemote.url;
  const sameS3Target =
    oldType === 's3' &&
    nextType === 's3' &&
    effectiveS3EndpointOf(oldRemote) === effectiveS3EndpointOf(nextRemote);
  const sameTarget = nextType === 's3' ? sameS3Target : sameWebdavTarget;
  // 先用 hasOwnProperty 区分「省略」与「显式传入」：
  // - 显式非空非 MASK 值：采用新值；显式空串：清空；
  // - 省略或 MASK：仅「同类型 + 同目标」才复用旧凭据，否则置空（防止目标变更后旧凭据发往新地址）。
  const resolveSecret = (key) => {
    const provided = Object.prototype.hasOwnProperty.call(incRemote, key);
    const raw = provided ? incRemote[key] : undefined;
    if (!provided || raw === MASK) {
      if (sameTarget && typeof oldRemote[key] === 'string' && oldRemote[key] !== MASK) {
        return oldRemote[key];
      }
      return '';
    }
    return typeof raw === 'string' ? raw : raw == null ? '' : String(raw);
  };
  nextRemote.password = resolveSecret('password');
  nextRemote.accessKeySecret = resolveSecret('accessKeySecret');
  // pathPrefix 校验：非法值返回 400（在写入前拒绝，不落盘）
  assertValidBackupPathPrefix(nextRemote.pathPrefix);
  return { keepCopies, encrypt, remote: nextRemote };
}

// 审计外送配置：类型/协议枚举、端口 1..65535、Webhook URL 与 Syslog 主机校验；
// hmacSecret 仅在“同类型 + 同目标”时按 MASK 复用旧值（URL/主机/端口/协议任一变化绝不复用）。
function auditConfigError(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function isValidAuditWebhookUrl(value) {
  if (!value) return true; // 空值允许（未配置；运行时静默丢弃或由测试接口提示未配置）
  try {
    const parsed = new URL(value);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !!parsed.hostname;
  } catch {
    return false;
  }
}

function isValidAuditSyslogHost(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return true;
  const bare = text.startsWith('[') && text.endsWith(']') ? text.slice(1, -1) : text;
  if (net.isIP(bare)) return true;
  if (bare.length > 253) return false;
  // 全数字点分但非合法 IPv4（如 999.999.999.999）直接拒绝
  if (/^[0-9.]+$/.test(bare)) return false;
  const labels = bare.split('.');
  if (labels.some((label) => !label || label.length > 63)) return false;
  return labels.every((label) => /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label));
}

function normalizeAuditConfig(baseValue, incomingValue, defaults) {
  const origin = isPlainObject(baseValue) ? baseValue : {};
  const oldSink = isPlainObject(origin.sink) ? origin.sink : {};
  const inc = isPlainObject(incomingValue) ? incomingValue : {};
  const incSink = isPlainObject(inc.sink) ? inc.sink : {};
  const merged = { ...defaults, ...origin, ...inc };
  const sinkSource = { ...defaults.sink, ...oldSink, ...incSink };

  const rawType =
    typeof sinkSource.type === 'string'
      ? sinkSource.type.trim().toLowerCase()
      : sinkSource.type == null || sinkSource.type === ''
        ? defaults.sink.type
        : String(sinkSource.type).trim().toLowerCase();
  if (rawType !== 'webhook' && rawType !== 'syslog') {
    throw auditConfigError('审计外送类型无效（仅支持 webhook 或 syslog）');
  }
  const type = rawType;

  let url =
    typeof sinkSource.url === 'string'
      ? sinkSource.url.trim()
      : sinkSource.url == null
        ? ''
        : String(sinkSource.url).trim();
  if (url === MASK) url = typeof oldSink.url === 'string' ? oldSink.url.trim() : '';
  if (!isValidAuditWebhookUrl(url)) {
    throw auditConfigError('Webhook 地址无效（需为 http/https URL）');
  }

  const host =
    typeof sinkSource.host === 'string'
      ? sinkSource.host.trim()
      : sinkSource.host == null
        ? ''
        : String(sinkSource.host).trim();
  if (host && !isValidAuditSyslogHost(host)) {
    throw auditConfigError('Syslog 主机无效（需为有效主机名或 IP）');
  }

  let port;
  const rawPort = sinkSource.port;
  if (rawPort === undefined || rawPort === null || (typeof rawPort === 'string' && rawPort.trim() === '')) {
    port = defaults.sink.port;
  } else {
    const portNum = typeof rawPort === 'number' ? rawPort : Number(String(rawPort).trim());
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw auditConfigError('Syslog 端口必须为 1-65535 的整数');
    }
    port = portNum;
  }

  const rawProtocol =
    typeof sinkSource.protocol === 'string'
      ? sinkSource.protocol.trim().toLowerCase()
      : sinkSource.protocol == null || sinkSource.protocol === ''
        ? defaults.sink.protocol
        : String(sinkSource.protocol).trim().toLowerCase();
  if (rawProtocol !== 'udp' && rawProtocol !== 'tcp') {
    throw auditConfigError('Syslog 协议无效（仅支持 udp 或 tcp）');
  }
  const protocol = rawProtocol;

  const oldSecret =
    typeof oldSink.hmacSecret === 'string' && oldSink.hmacSecret !== MASK
      ? oldSink.hmacSecret
      : '';
  const oldType =
    typeof oldSink.type === 'string' && oldSink.type.trim()
      ? oldSink.type.trim().toLowerCase()
      : defaults.sink.type;
  const oldUrl = typeof oldSink.url === 'string' ? oldSink.url.trim() : '';
  const oldHostRaw = typeof oldSink.host === 'string' ? oldSink.host.trim() : '';
  const oldHost =
    oldHostRaw.startsWith('[') && oldHostRaw.endsWith(']') ? oldHostRaw.slice(1, -1) : oldHostRaw;
  const nextHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const oldPortNum = Number(oldSink.port);
  const oldPort =
    Number.isInteger(oldPortNum) && oldPortNum >= 1 && oldPortNum <= 65535
      ? oldPortNum
      : defaults.sink.port;
  const oldProtocol =
    typeof oldSink.protocol === 'string' && oldSink.protocol.trim()
      ? oldSink.protocol.trim().toLowerCase()
      : defaults.sink.protocol;
  const sameTarget =
    oldType === type &&
    (type === 'webhook'
      ? !!url && oldUrl === url
      : !!nextHost &&
        oldHost.toLowerCase() === nextHost.toLowerCase() &&
        oldPort === port &&
        oldProtocol === protocol);

  const incomingHasSecret = Object.prototype.hasOwnProperty.call(incSink, 'hmacSecret');
  const rawIncomingSecret = incSink.hmacSecret;
  let secret = '';
  if (rawIncomingSecret === MASK) {
    if (sameTarget && oldSecret) secret = oldSecret;
  } else if (rawIncomingSecret !== undefined && rawIncomingSecret !== null) {
    secret = typeof rawIncomingSecret === 'string' ? rawIncomingSecret : String(rawIncomingSecret);
  } else if (incomingHasSecret) {
    secret = '';
  } else if (sameTarget && oldSecret) {
    secret = oldSecret;
  }

  return {
    enabled: merged.enabled === true,
    allowPrivateTargets: merged.allowPrivateTargets === true,
    sink: {
      type,
      url,
      hmacSecret: secret,
      host,
      port,
      protocol,
    },
  };
}

// 证书到期阈值：1..365 天，非法值回退默认值；criticalDays 不得大于 warnDays
function normalizeCertsConfig(raw, defaults) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const merged = { ...defaults, ...src };
  for (const key of ['warnDays', 'criticalDays']) {
    const num = coerceFiniteNumber(merged[key]);
    const value = Number.isFinite(num) ? num : defaults[key];
    merged[key] = Math.min(365, Math.max(1, value));
  }
  if (merged.criticalDays > merged.warnDays) {
    merged.criticalDays = merged.warnDays;
  }
  return merged;
}

// 告警评估与提醒配置：enabled 严格布尔化，failThreshold 1..20；
// 维护窗口严格校验（非法时间 / start>=end / 超过 50 条直接 400），缺省 id 生成稳定确定性 id。
const ALERT_REMIND_LIMITS = {
  renotifyMin: { min: 0, max: 1440 },
  maxReminders: { min: 0, max: 20 },
  escalateAfterMin: { min: 0, max: 1440 },
};
const MAX_MAINTENANCE_WINDOWS = 50;

function alertsConfigError(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function trimAlertText(value) {
  return typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim();
}

function normalizeMaintenanceStringList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const text = item.trim();
    if (!text || out.includes(text)) continue;
    out.push(text);
  }
  return out;
}

function normalizeMaintenanceWindows(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw alertsConfigError('告警维护窗口格式无效（必须为数组）');
  }
  if (raw.length > MAX_MAINTENANCE_WINDOWS) {
    throw alertsConfigError(`告警维护窗口最多 ${MAX_MAINTENANCE_WINDOWS} 条`);
  }
  const out = [];
  const idOccurrences = new Map();
  raw.forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw alertsConfigError(`第 ${index + 1} 个维护窗口格式无效（必须为对象）`);
    }
    const rawStart = item.start;
    const rawEnd = item.end;
    if (typeof rawStart !== 'string' || !rawStart.trim()) {
      throw alertsConfigError(`第 ${index + 1} 个维护窗口开始时间格式无效`);
    }
    if (typeof rawEnd !== 'string' || !rawEnd.trim()) {
      throw alertsConfigError(`第 ${index + 1} 个维护窗口结束时间格式无效`);
    }
    const startMs = Date.parse(rawStart.trim());
    const endMs = Date.parse(rawEnd.trim());
    if (!Number.isFinite(startMs)) {
      throw alertsConfigError(`第 ${index + 1} 个维护窗口开始时间格式无效`);
    }
    if (!Number.isFinite(endMs)) {
      throw alertsConfigError(`第 ${index + 1} 个维护窗口结束时间格式无效`);
    }
    if (startMs >= endMs) {
      throw alertsConfigError(`第 ${index + 1} 个维护窗口结束时间必须晚于开始时间`);
    }
    const label = trimAlertText(item.label);
    const kinds = normalizeMaintenanceStringList(item.kinds);
    const appIds = normalizeMaintenanceStringList(item.appIds);
    const notifyCritical = item.notifyCritical === true;
    const enabled = item.enabled !== false;
    let id = trimAlertText(item.id);
    if (!id) {
      // 缺省 id：按规范化后内容做确定性摘要（与数组位置无关，同一窗口重复合并得到相同 id）；
      // 内容完全相同的多个窗口再追加出现序号保证唯一。
      const digest = crypto
        .createHash('sha1')
        .update(JSON.stringify([label, startMs, endMs, kinds, appIds, notifyCritical, enabled]))
        .digest('hex')
        .slice(0, 12);
      const occurrence = idOccurrences.get(digest) || 0;
      idOccurrences.set(digest, occurrence + 1);
      id = occurrence === 0 ? `mw-${digest}` : `mw-${digest}-${occurrence + 1}`;
    }
    out.push({
      id,
      label,
      start: new Date(startMs).toISOString(),
      end: new Date(endMs).toISOString(),
      kinds,
      appIds,
      notifyCritical,
      enabled,
    });
  });
  return out;
}

function normalizeAlertsConfig(raw, defaults) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const merged = { ...defaults, ...src };
  merged.enabled = merged.enabled === true;
  const thresholdNum = coerceFiniteNumber(merged.failThreshold);
  const thresholdValue = Number.isFinite(thresholdNum) ? thresholdNum : defaults.failThreshold;
  merged.failThreshold = Math.min(20, Math.max(1, thresholdValue));

  const normalized = {
    enabled: merged.enabled,
    failThreshold: merged.failThreshold,
    maintenanceWindows: normalizeMaintenanceWindows(merged.maintenanceWindows),
  };
  for (const [key, limits] of Object.entries(ALERT_REMIND_LIMITS)) {
    const num = coerceFiniteNumber(merged[key]);
    let value = Number.isFinite(num) ? num : defaults[key];
    if (key === 'maxReminders') value = Math.floor(value);
    normalized[key] = Math.min(limits.max, Math.max(limits.min, value));
  }
  return normalized;
}

// 指标配置：enabled 严格布尔化（仅字面 true 开启）；缺省沿用默认/已有值
function normalizeMetricsConfig(raw, defaults) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const merged = { ...defaults, ...src };
  merged.enabled = merged.enabled === true;
  return merged;
}

// 部署后健康验证与自动回滚配置：autoRollback 严格布尔化（仅字面 true 开启）；
// verifyTimeoutSec 为 5–300 的整数（秒），越界收敛、非法值回退默认/已有值。
const DEPLOY_VERIFY_TIMEOUT_MIN = 5;
const DEPLOY_VERIFY_TIMEOUT_MAX = 300;

function normalizeDeployConfig(raw, defaults) {
  const fallback =
    defaults && typeof defaults === 'object' && !Array.isArray(defaults)
      ? defaults
      : { autoRollback: false, verifyTimeoutSec: 60 };
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const merged = { ...fallback, ...src };
  const timeoutNum = coerceFiniteNumber(merged.verifyTimeoutSec);
  const timeoutValue = Number.isFinite(timeoutNum) ? Math.floor(timeoutNum) : fallback.verifyTimeoutSec;
  return {
    autoRollback: merged.autoRollback === true,
    verifyTimeoutSec: Math.min(
      DEPLOY_VERIFY_TIMEOUT_MAX,
      Math.max(DEPLOY_VERIFY_TIMEOUT_MIN, timeoutValue),
    ),
  };
}

// 分权 API Token 合法作用域（层级 admin ⊇ ops ⊇ read；metrics 为独立只读指标作用域）
const TOKEN_SCOPES = ['read', 'ops', 'admin', 'metrics'];
// 每令牌每分钟请求上限：0 表示不限流，最大 600
const TOKEN_RATE_LIMIT_MAX = 600;

function trimTokenString(value) {
  if (typeof value === 'string') return value.trim();
  return value == null ? '' : String(value).trim();
}

// 应用范围白名单：字符串数组，去除首尾空白/空串/非字符串并按首次出现顺序去重；非数组一律视为全部应用 []
function normalizeTokenAppIds(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

// 限流值白名单：0~600 的整数，非法值回退为 0（不限流）
function normalizeTokenRateLimit(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= TOKEN_RATE_LIMIT_MAX) {
    return value === 0 ? 0 : value;
  }
  return 0;
}

// 时间字段：ISO 字符串或 null（空串/缺失统一为 null，保持自洽）
function normalizeTokenTime(value) {
  const text = trimTokenString(value);
  return text || null;
}

// 规整单条 API Token 记录（白名单字段）；hash/salt 为 MASK 时按同 id 复用旧记录，找不到则丢弃
function normalizeTokenRecord(raw, oldTokens) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = trimTokenString(raw.id);
  if (!id) return null;
  const old = oldTokens.find((item) => item && typeof item === 'object' && item.id === id);
  const rawHash = trimTokenString(raw.hash);
  const rawSalt = trimTokenString(raw.salt);
  if (rawHash === MASK || rawSalt === MASK) {
    if (!old) return null;
    // 复用旧记录时同样补齐/规整新字段，且不接受入参对旧范围的篡改
    return {
      ...old,
      appIds: normalizeTokenAppIds(old.appIds),
      rateLimitPerMin: normalizeTokenRateLimit(old.rateLimitPerMin),
    };
  }
  const scopes = Array.isArray(raw.scopes)
    ? [...new Set(raw.scopes.filter((s) => typeof s === 'string' && TOKEN_SCOPES.includes(s)))]
    : [];
  if (scopes.length === 0) return null;
  return {
    id,
    label: trimTokenString(raw.label),
    hash: rawHash,
    salt: rawSalt,
    scopes,
    createdAt: trimTokenString(raw.createdAt),
    expiresAt: normalizeTokenTime(raw.expiresAt),
    revokedAt: normalizeTokenTime(raw.revokedAt),
    prefix: trimTokenString(raw.prefix),
    appIds: normalizeTokenAppIds(raw.appIds),
    rateLimitPerMin: normalizeTokenRateLimit(raw.rateLimitPerMin),
  };
}

function mergeConfig(existing, incoming, options = {}) {
  const base = JSON.parse(JSON.stringify(existing || defaultConfig()));
  const inc = incoming || {};

  const incLucky = inc.lucky || {};
  const {
    password: luckyPassword,
    openToken: luckyOpenToken,
    basicAuth: incBasicAuth,
    ...restLucky
  } = incLucky;
  base.lucky = { ...base.lucky, ...restLucky };
  if (luckyPassword && luckyPassword !== MASK) {
    base.lucky.password = luckyPassword;
  }
  if (luckyOpenToken && luckyOpenToken !== MASK) {
    base.lucky.openToken = luckyOpenToken;
  }
  // basicAuth 单独合并：users 中的 MASK 口令需按 username 复用旧值，绝不保存字面 MASK
  if (incBasicAuth && typeof incBasicAuth === 'object' && !Array.isArray(incBasicAuth)) {
    const baseBasicAuth =
      base.lucky.basicAuth && typeof base.lucky.basicAuth === 'object'
        ? base.lucky.basicAuth
        : defaultConfig().lucky.basicAuth;
    const mergedBasicAuth = { ...baseBasicAuth, ...incBasicAuth };
    if (Array.isArray(incBasicAuth.users)) {
      const oldUsers = Array.isArray(baseBasicAuth.users) ? baseBasicAuth.users : [];
      mergedBasicAuth.users = incBasicAuth.users.map((user) => {
        const { password: userPassword, ...restUser } =
          user && typeof user === 'object' ? user : {};
        let nextPassword;
        if (userPassword === MASK) {
          const oldUser = oldUsers.find((item) => item && item.username === restUser.username);
          const oldPassword = oldUser && oldUser.password;
          nextPassword =
            typeof oldPassword === 'string' && oldPassword !== MASK ? oldPassword : '';
        } else {
          nextPassword = typeof userPassword === 'string' ? userPassword : '';
        }
        return { ...restUser, password: nextPassword };
      });
    } else if (Object.prototype.hasOwnProperty.call(baseBasicAuth, 'users')) {
      mergedBasicAuth.users = baseBasicAuth.users;
    } else {
      delete mergedBasicAuth.users;
    }
    base.lucky.basicAuth = mergedBasicAuth;
  }

  const incEsa = inc.esa || {};
  const { accessKeySecret: esaSecret, ...restEsa } = incEsa;
  base.esa = { ...base.esa, ...restEsa };
  if (esaSecret && esaSecret !== MASK) {
    base.esa.accessKeySecret = esaSecret;
  }

  base.gateway = { ...base.gateway, ...(inc.gateway || {}) };
  base.gateway.listenPort = Number(base.gateway.listenPort) || 8443;
  base.gateway.originHttpPort = Number(base.gateway.originHttpPort) || 8000;
  base.gateway.originReadTimeout = Number(base.gateway.originReadTimeout) || 30;

  // 审计/备份远端配置：backup / audit 区块白名单规整 + 凭据 MASK 复用；
  // 供 findPrivilegedConfigChanges 识别 ops 越权修改（audit 整个区块仍属 admin-only）
  {
    const auditDefaults = defaultConfig().audit;
    base.audit = normalizeAuditConfig(
      isPlainObject(base.audit) ? base.audit : auditDefaults,
      isPlainObject(inc.audit) ? inc.audit : {},
      auditDefaults,
    );
  }
  {
    const backupDefaults = defaultConfig().backup;
    base.backup = normalizeBackupConfig(
      isPlainObject(base.backup) ? base.backup : backupDefaults,
      isPlainObject(inc.backup) ? inc.backup : {},
      backupDefaults,
    );
  }

  const incPanel = inc.panel || {};
  const { token: panelToken, tokens: panelTokens, ...restPanel } = incPanel;
  base.panel = { ...base.panel, ...restPanel };
  if (panelToken && panelToken !== MASK) {
    if (typeof panelToken !== 'string') {
      const error = new Error('面板访问口令格式无效（必须为字符串）');
      error.status = 400;
      throw error;
    }
    if (options.validatePanelToken === true) {
      assertStrongPanelToken(panelToken);
    }
    base.panel.token = panelToken;
  }
  // 分权 API Token：incoming.panel 不含 tokens 时保留 base；含数组时逐条白名单规整并按 id 去重，
  // hash/salt 为 MASK 的条目丢弃并保留 base 同 id 旧记录（绝不落字面 MASK）
  {
    const oldTokens = Array.isArray(base.panel?.tokens) ? base.panel.tokens : [];
    if (Array.isArray(panelTokens)) {
      const seen = new Set();
      const mergedTokens = [];
      for (const raw of panelTokens) {
        const record = normalizeTokenRecord(raw, oldTokens);
        if (!record || seen.has(record.id)) continue;
        seen.add(record.id);
        mergedTokens.push(record);
      }
      base.panel.tokens = mergedTokens;
    } else {
      // 保留 base 旧 Token 表时同样按白名单规整（旧记录补齐 appIds=[] / rateLimitPerMin=0）
      base.panel.tokens = oldTokens
        .map((raw) => normalizeTokenRecord(raw, oldTokens))
        .filter(Boolean);
    }
  }

  // 主动通知：浅合并 + 渠道白名单规整；url/token 收到 MASK 时按同 id 复用旧值，绝不落字面 MASK
  if (inc.notifications && typeof inc.notifications === 'object' && !Array.isArray(inc.notifications)) {
    const baseNotify =
      base.notifications && typeof base.notifications === 'object' && !Array.isArray(base.notifications)
        ? base.notifications
        : defaultConfig().notifications;
    const oldChannels = Array.isArray(baseNotify.channels) ? baseNotify.channels : [];
    const incNotify = inc.notifications;
    const mergedNotify = { ...baseNotify, ...incNotify };
    mergedNotify.enabled = mergedNotify.enabled === true;
    mergedNotify.allowPrivateTargets = mergedNotify.allowPrivateTargets === true;
    const rawCooldown = mergedNotify.cooldownSec;
    const cooldownNum =
      typeof rawCooldown === 'number'
        ? rawCooldown
        : Number(String(rawCooldown == null ? '' : rawCooldown).trim() || NaN);
    mergedNotify.cooldownSec = Number.isFinite(cooldownNum) && cooldownNum >= 0 ? cooldownNum : 300;

    if (Array.isArray(incNotify.channels)) {
      const trimString = (value) => (typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim());
      mergedNotify.channels = incNotify.channels.map((rawChannel) => {
        const src =
          rawChannel && typeof rawChannel === 'object' && !Array.isArray(rawChannel) ? rawChannel : {};
        const providedId = trimString(src.id);
        const id = providedId || `ch-${crypto.randomBytes(4).toString('hex')}`;
        const type = trimString(src.type);
        const rawUrl = trimString(src.url);
        const rawToken = trimString(src.token);
        const oldChannel = oldChannels.find((item) => item && typeof item === 'object' && item.id === id);
        const oldType = oldChannel && typeof oldChannel.type === 'string' ? oldChannel.type.trim() : '';
        const resolveMasked = (value, oldValue) => {
          if (value === MASK) {
            return typeof oldValue === 'string' && oldValue !== MASK ? oldValue : '';
          }
          return value;
        };
        // URL 传 MASK 时仅同 id、同类型才回填旧地址；避免类型切换时沿用旧目标
        const resolvedUrl =
          rawUrl === MASK
            ? oldChannel && oldType === type
              ? resolveMasked(rawUrl, oldChannel.url)
              : ''
            : rawUrl;
        // 仅同 id、同类型且 URL 未变化（或 url 传 MASK 回填旧地址）时复用旧 token；
        // URL 变更时绝不把已保存 token 发往新地址（A1）
        const oldUrl = oldChannel && typeof oldChannel.url === 'string' ? oldChannel.url.trim() : '';
        const sameTarget = !!oldChannel && oldType === type && oldUrl === String(resolvedUrl || '').trim();
        const resolvedToken =
          rawToken === MASK
            ? sameTarget && typeof oldChannel.token === 'string' && oldChannel.token !== MASK
              ? oldChannel.token
              : ''
            : rawToken;
        const events = Array.isArray(src.events)
          ? src.events.filter((event) => typeof event === 'string' && NOTIFY_EVENTS.includes(event))
          : [];
        const name = trimString(src.name);
        const enabled = src.enabled !== false;

        // 企业微信：仅 webhook url（丢弃旧渠道遗留的 token/chatId 等字段）
        if (type === 'wecom') {
          return { id, type, name, url: resolvedUrl, events, enabled };
        }
        // 钉钉 / 飞书：url + 可选 secret；secret 收到 MASK 且目标未变化时回填旧值（主机/URL 变更不复用）
        if (type === 'dingtalk' || type === 'feishu') {
          const rawSecret = trimString(src.secret);
          const oldSecret =
            oldChannel && typeof oldChannel.secret === 'string' && oldChannel.secret !== MASK
              ? oldChannel.secret
              : '';
          const resolvedSecret = rawSecret === MASK ? (sameTarget ? oldSecret : '') : rawSecret;
          return { id, type, name, url: resolvedUrl, secret: resolvedSecret, events, enabled };
        }
        // SMTP：host/port/secure/user/{{PASSWORD_qfblaubpa}}/from/to；密码收到 MASK 仅在同一 SMTP 目标
        // （同类型且主机、端口、TLS、用户均未变化）时回填旧值，主机/端口/用户变更绝不复用旧密码
        if (type === 'smtp') {
          const host = trimString(src.host);
          const secure = src.secure === true;
          const port = normalizeSmtpPortValue(src.port, secure);
          const user = trimString(src.user);
          const rawPass = trimString(src[SMTP_PASSWORD_FIELD]);
          const oldHost = oldChannel ? trimString(oldChannel.host) : '';
          const oldPort = oldChannel ? normalizeSmtpPortValue(oldChannel.port, oldChannel.secure === true) : null;
          const oldSecure = oldChannel ? oldChannel.secure === true : false;
          const oldUser = oldChannel ? trimString(oldChannel.user) : '';
          const sameSmtpTarget =
            !!oldChannel &&
            oldType === 'smtp' &&
            oldHost.toLowerCase() === host.toLowerCase() &&
            Number(oldPort) === Number(port) &&
            oldSecure === secure &&
            oldUser === user;
          const oldPass =
            oldChannel && typeof oldChannel[SMTP_PASSWORD_FIELD] === 'string' && oldChannel[SMTP_PASSWORD_FIELD] !== MASK
              ? oldChannel[SMTP_PASSWORD_FIELD]
              : '';
          const resolvedPass = rawPass === MASK ? (sameSmtpTarget ? oldPass : '') : rawPass;
          return {
            id,
            type,
            name,
            host,
            port,
            secure,
            user,
            [SMTP_PASSWORD_FIELD]: resolvedPass,
            from: trimString(src.from),
            to: normalizeSmtpRecipientsValue(src.to),
            events,
            enabled,
          };
        }

        // 旧类型与未知类型保持原有 8 字段形状（不新增字段，避免破坏既有测试与保存结构）
        return {
          id,
          type,
          name,
          url: resolvedUrl,
          token: resolvedToken,
          chatId: trimString(src.chatId),
          events,
          enabled,
        };
      });
    } else {
      // incoming 未提供数组渠道时保留 base 渠道，避免被非法值覆盖
      mergedNotify.channels = Array.isArray(baseNotify.channels) ? baseNotify.channels : [];
    }
    base.notifications = mergedNotify;
  }

  // 后台巡检：浅合并 + 数值兜底/范围收敛 + enabled/autoHeal 严格布尔化
  {
    const schedulerDefaults = defaultConfig().scheduler;
    const baseScheduler =
      base.scheduler && typeof base.scheduler === 'object' && !Array.isArray(base.scheduler)
        ? base.scheduler
        : {};
    const incScheduler =
      inc.scheduler && typeof inc.scheduler === 'object' && !Array.isArray(inc.scheduler)
        ? inc.scheduler
        : {};
    base.scheduler = normalizeSchedulerConfig({ ...baseScheduler, ...incScheduler }, schedulerDefaults);
  }

  // 证书到期阈值与告警评估：浅合并 + 数值兜底/范围收敛 + alerts.enabled 布尔化
  {
    const defaults = defaultConfig();
    const baseCerts =
      base.certs && typeof base.certs === 'object' && !Array.isArray(base.certs) ? base.certs : {};
    const incCerts =
      inc.certs && typeof inc.certs === 'object' && !Array.isArray(inc.certs) ? inc.certs : {};
    base.certs = normalizeCertsConfig({ ...baseCerts, ...incCerts }, defaults.certs);

    const baseAlerts =
      base.alerts && typeof base.alerts === 'object' && !Array.isArray(base.alerts) ? base.alerts : {};
    const incAlerts =
      inc.alerts && typeof inc.alerts === 'object' && !Array.isArray(inc.alerts) ? inc.alerts : {};
    base.alerts = normalizeAlertsConfig({ ...baseAlerts, ...incAlerts }, defaults.alerts);

    const baseMetrics =
      base.metrics && typeof base.metrics === 'object' && !Array.isArray(base.metrics)
        ? base.metrics
        : {};
    const incMetrics =
      inc.metrics && typeof inc.metrics === 'object' && !Array.isArray(inc.metrics)
        ? inc.metrics
        : {};
    base.metrics = normalizeMetricsConfig({ ...baseMetrics, ...incMetrics }, defaults.metrics);

    // 部署验证/自动回滚：浅合并 + 白名单规整（缺省保留已有值，非敏感字段）
    const baseDeploy =
      base.deploy && typeof base.deploy === 'object' && !Array.isArray(base.deploy)
        ? base.deploy
        : {};
    const incDeploy =
      inc.deploy && typeof inc.deploy === 'object' && !Array.isArray(inc.deploy) ? inc.deploy : {};
    base.deploy = normalizeDeployConfig({ ...baseDeploy, ...incDeploy }, defaults.deploy);
  }

  // 特性开关：浅合并 + 严格布尔化（仅字面 true 开启）；incoming 未带 features 时保留 base
  {
    const baseFeatures =
      base.features && typeof base.features === 'object' && !Array.isArray(base.features)
        ? base.features
        : { luckyLocationPath: false };
    const incFeatures =
      inc.features && typeof inc.features === 'object' && !Array.isArray(inc.features)
        ? inc.features
        : {};
    base.features = { ...baseFeatures, ...incFeatures };
    base.features.luckyLocationPath = base.features.luckyLocationPath === true;
  }

  if (Array.isArray(inc.apps)) {
    const normalizedApps = inc.apps.map((app) => normalizeApp(app));
    if (options.allowDuplicateAppIds !== true) assertUniqueAppIds(normalizedApps);
    base.apps = normalizedApps;
  }
  // 应用自定义模板：incoming 不含数组时保留 base；含数组时逐条白名单规整（非法丢弃）、
  // 按 id 去重并截断到 50 条
  {
    const oldTemplates = Array.isArray(base.appTemplates) ? base.appTemplates : [];
    base.appTemplates = Array.isArray(inc.appTemplates)
      ? normalizeTemplateList(inc.appTemplates)
      : oldTemplates;
  }
  return base;
}

function sanitizeBasicAuth(basicAuth) {
  if (!basicAuth || typeof basicAuth !== 'object') {
    return basicAuth;
  }
  const sanitized = { ...basicAuth };
  if (Array.isArray(basicAuth.users)) {
    sanitized.users = basicAuth.users.map((user) => {
      const baseUser = user && typeof user === 'object' ? user : {};
      const { password: userPassword, ...restUser } = baseUser;
      return { ...restUser, password: userPassword ? MASK : '' };
    });
  }
  return sanitized;
}

function sanitizeNotifications(notifications) {
  if (!notifications || typeof notifications !== 'object' || Array.isArray(notifications)) {
    return notifications;
  }
  const sanitized = { ...notifications };
  if (Array.isArray(notifications.channels)) {
    sanitized.channels = notifications.channels.map((channel) => {
      const baseChannel = channel && typeof channel === 'object' ? channel : {};
      const out = {
        ...baseChannel,
        url: baseChannel.url ? MASK : '',
        token: baseChannel.token ? MASK : '',
      };
      const type = typeof baseChannel.type === 'string' ? baseChannel.type.trim() : '';
      const extended = EXTENDED_NOTIFY_CHANNEL_TYPES.has(type);
      // 新渠道的 secret / SMTP 密码掩码；旧渠道若意外携带这些字段同样掩码，避免明文泄露
      if (extended || Object.prototype.hasOwnProperty.call(baseChannel, 'secret')) {
        out.secret = baseChannel.secret ? MASK : '';
      }
      if (extended || Object.prototype.hasOwnProperty.call(baseChannel, SMTP_PASSWORD_FIELD)) {
        out[SMTP_PASSWORD_FIELD] = baseChannel[SMTP_PASSWORD_FIELD] ? MASK : '';
      }
      return out;
    });
  }
  return sanitized;
}

function sanitizeBackup(backup) {
  const defaults = defaultConfig().backup;
  const src = isPlainObject(backup) ? backup : {};
  const remoteSrc = isPlainObject(src.remote) ? src.remote : {};
  const remoteDefaults = defaults.remote;
  const remote = {
    ...remoteDefaults,
    ...remoteSrc,
    password: remoteSrc.password ? MASK : '',
    accessKeySecret: remoteSrc.accessKeySecret ? MASK : '',
  };
  return {
    ...defaults,
    ...src,
    remote,
  };
}

function sanitizeAudit(audit) {
  const defaults = defaultConfig().audit;
  const src = isPlainObject(audit) ? audit : {};
  const sinkSrc = isPlainObject(src.sink) ? src.sink : {};
  const rawPort = Number(sinkSrc.port);
  return {
    enabled: src.enabled === true,
    allowPrivateTargets: src.allowPrivateTargets === true,
    sink: {
      type: sinkSrc.type === 'syslog' ? 'syslog' : 'webhook',
      url: typeof sinkSrc.url === 'string' ? sinkSrc.url : '',
      hmacSecret: sinkSrc.hmacSecret ? MASK : '',
      host: typeof sinkSrc.host === 'string' ? sinkSrc.host : '',
      port: Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : defaults.sink.port,
      protocol: sinkSrc.protocol === 'tcp' ? 'tcp' : 'udp',
    },
  };
}

function sanitizeConfig(config) {
  const lucky = {
    ...config.lucky,
    password: config.lucky.password ? MASK : '',
    openToken: config.lucky.openToken ? MASK : '',
  };
  if (config.lucky.basicAuth && typeof config.lucky.basicAuth === 'object') {
    lucky.basicAuth = sanitizeBasicAuth(config.lucky.basicAuth);
  }
  return {
    ...config,
    ...(config.features && typeof config.features === 'object' && !Array.isArray(config.features)
      ? { features: { ...config.features } }
      : {}),
    // 应用模板无凭据，原样保留（浅拷贝避免调用方修改 sanitize 结果时影响原配置）
    ...(Array.isArray(config.appTemplates)
      ? { appTemplates: config.appTemplates.map((tpl) => (tpl && typeof tpl === 'object' ? { ...tpl } : tpl)) }
      : {}),
    lucky,
    esa: {
      ...config.esa,
      accessKeySecret: config.esa.accessKeySecret ? MASK : '',
    },
    panel: {
      ...config.panel,
      token: config.panel.token ? MASK : '',
      // 分权 API Token：hash/salt 一律置 MASK，其余字段保留（不修改入参）；新字段按白名单规整
      tokens: Array.isArray(config.panel?.tokens)
        ? config.panel.tokens.map((record) => {
            const baseRecord = record && typeof record === 'object' ? record : {};
            return {
              ...baseRecord,
              appIds: normalizeTokenAppIds(baseRecord.appIds),
              rateLimitPerMin: normalizeTokenRateLimit(baseRecord.rateLimitPerMin),
              hash: baseRecord.hash ? MASK : '',
              salt: baseRecord.salt ? MASK : '',
            };
          })
        : [],
    },
    notifications: sanitizeNotifications(
      config.notifications && typeof config.notifications === 'object'
        ? config.notifications
        : defaultConfig().notifications,
    ),
    // 自动备份与远端目标：WebDAV 密码与 S3 AccessKeySecret 掩码为 MASK，不改入参
    backup: sanitizeBackup(config.backup),
    // 审计外送：仅 hmacSecret 掩码为 MASK，URL/主机保留可读，不改入参
    audit: sanitizeAudit(config.audit),
    // 告警配置无凭据：规整为新字段白名单并深拷贝（维护窗口数组/对象不与入参共享引用）
    alerts: normalizeAlertsConfig(
      config.alerts && typeof config.alerts === 'object' && !Array.isArray(config.alerts)
        ? config.alerts
        : defaultConfig().alerts,
      defaultConfig().alerts,
    ),
    // 部署验证配置无凭据：规整白名单字段并返回新对象（不与入参共享引用）
    deploy: normalizeDeployConfig(
      config.deploy && typeof config.deploy === 'object' && !Array.isArray(config.deploy)
        ? config.deploy
        : defaultConfig().deploy,
      defaultConfig().deploy,
    ),
  };
}

// 令牌表语义比较：按 id 排序后逐字段比较（与数组顺序无关）
function tokenRecordsForCompare(tokens) {
  return (Array.isArray(tokens) ? tokens : [])
    .filter((record) => record && typeof record === 'object')
    .map((record) => ({
      id: String(record.id || ''),
      label: String(record.label || ''),
      hash: String(record.hash || ''),
      salt: String(record.salt || ''),
      scopes: Array.isArray(record.scopes) ? record.scopes.map(String) : [],
      createdAt: String(record.createdAt || ''),
      expiresAt: record.expiresAt ? String(record.expiresAt) : null,
      revokedAt: record.revokedAt ? String(record.revokedAt) : null,
      prefix: String(record.prefix || ''),
      appIds: normalizeTokenAppIds(record.appIds),
      rateLimitPerMin: normalizeTokenRateLimit(record.rateLimitPerMin),
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// 稳定序列化：对象键排序后再比较，避免键顺序差异误报
function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

function stableEqual(a, b) {
  return JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b));
}

const LUCKY_SENSITIVE_KEYS = ['baseUrl', 'openToken', 'account', 'password', 'basicAuth'];
const ESA_SENSITIVE_KEYS = ['accessKeyId', 'accessKeySecret', 'siteId', 'rootDomain'];

// 找出仅 admin 可做的配置改动（面板口令、API Token 表、Lucky/ESA/网关/通知/审计/备份远端、
// 删除应用、修改既有应用 prefix）。供 ops 作用域的配置保存 / 部署合并二次校验：返回中文描述数组。
function findPrivilegedConfigChanges(current, merged) {
  const issues = [];
  const cur = current && typeof current === 'object' ? current : {};
  const next = merged && typeof merged === 'object' ? merged : {};
  const curPanel = cur.panel && typeof cur.panel === 'object' ? cur.panel : {};
  const nextPanel = next.panel && typeof next.panel === 'object' ? next.panel : {};
  if (String(curPanel.token || '') !== String(nextPanel.token || '')) {
    issues.push('修改面板访问口令');
  }
  if (
    JSON.stringify(tokenRecordsForCompare(curPanel.tokens)) !==
    JSON.stringify(tokenRecordsForCompare(nextPanel.tokens))
  ) {
    issues.push('修改 API Token 表');
  }

  const curLucky = isPlainObject(cur.lucky) ? cur.lucky : {};
  const nextLucky = isPlainObject(next.lucky) ? next.lucky : {};
  if (LUCKY_SENSITIVE_KEYS.some((key) => !stableEqual(curLucky[key], nextLucky[key]))) {
    issues.push('修改 Lucky 连接地址或凭据配置');
  }

  const curEsa = isPlainObject(cur.esa) ? cur.esa : {};
  const nextEsa = isPlainObject(next.esa) ? next.esa : {};
  if (ESA_SENSITIVE_KEYS.some((key) => !stableEqual(curEsa[key], nextEsa[key]))) {
    issues.push('修改 ESA 凭据、站点或根域配置');
  }

  if (!stableEqual(cur.gateway, next.gateway)) {
    issues.push('修改网关配置');
  }
  if (!stableEqual(cur.notifications, next.notifications)) {
    issues.push('修改通知配置');
  }
  if (!stableEqual(cur.audit, next.audit)) {
    issues.push('修改审计配置');
  }
  if (!stableEqual(cur.backup && cur.backup.remote, next.backup && next.backup.remote)) {
    issues.push('修改备份远端配置');
  }

  const normalizeApps = (list) =>
    (Array.isArray(list) ? list : [])
      .filter((app) => app && typeof app === 'object' && app.id)
      .map((app) => {
        try {
          return normalizeApp(app);
        } catch {
          return app;
        }
      });
  const curApps = normalizeApps(cur.apps);
  const nextApps = normalizeApps(next.apps);
  // 按 id 分组比较全部条目，不能用 Map last-wins：重复 id 条目中隐藏的新 prefix 也必须识别
  const groupApps = (list) => {
    const map = new Map();
    for (const app of list) {
      const id = String(app.id);
      if (!map.has(id)) map.set(id, []);
      map.get(id).push(app);
    }
    return map;
  };
  const curById = groupApps(curApps);
  const nextById = groupApps(nextApps);
  const prefixByKey = (entries, id) =>
    new Set(entries.map((app) => `${id}\u0000${String(app.prefix || '')}`));
  for (const [id, curEntries] of curById) {
    const nextEntries = nextById.get(id) || [];
    if (nextEntries.length === 0) {
      issues.push(`删除应用 ${curEntries[0].prefix || id}`);
      continue;
    }
    const curKeys = prefixByKey(curEntries, id);
    const nextKeys = prefixByKey(nextEntries, id);
    let changed = false;
    for (const key of curKeys) {
      if (!nextKeys.has(key)) changed = true;
    }
    for (const key of nextKeys) {
      if (!curKeys.has(key)) changed = true;
    }
    if (changed || nextEntries.length !== curEntries.length) {
      const label = curEntries[0].prefix || id;
      if (changed) issues.push(`修改应用 ${label} 的 prefix`);
      else issues.push(`调整应用 ${label} 的重复条目`);
    }
  }
  return issues;
}

// 非 admin 候选配置（/api/lucky/test、/api/deploy/plan、/api/esa/sites）剥离敏感字段，
// 防止 ops 借未保存候选配置把已保存凭据发往恶意地址；admin 仍可测试未保存连接。
function stripSensitiveCandidateConfig(incoming) {
  const inc = isPlainObject(incoming) ? { ...incoming } : {};
  if (isPlainObject(inc.lucky)) {
    const lucky = { ...inc.lucky };
    for (const key of ['baseUrl', 'openToken', 'account', 'password', 'basicAuth']) {
      delete lucky[key];
    }
    inc.lucky = lucky;
  }
  if (isPlainObject(inc.esa)) {
    const esa = { ...inc.esa };
    for (const key of ['accessKeyId', 'accessKeySecret', 'siteId', 'rootDomain']) {
      delete esa[key];
    }
    inc.esa = esa;
  }
  delete inc.gateway;
  delete inc.notifications;
  delete inc.audit;
  delete inc.backup;
  delete inc.panel;
  return inc;
}

function mergeCandidateConfig(current, incoming, options = {}) {
  const allowPrivileged = options && options.allowPrivileged === true;
  const source = allowPrivileged ? incoming || {} : stripSensitiveCandidateConfig(incoming);
  return mergeConfig(current, source, options);
}

// 进程内配置写入串行化：避免 async 路由在 await 后基于旧快照整体写回覆盖并发编辑。
// 同一异步上下文内可重入（路由外层加锁后内部再次调用 updateConfig/withConfigLock 不会自锁）。
const configLockStorage = new AsyncLocalStorage();
let configLockTail = Promise.resolve();

function withConfigLock(fn) {
  if (typeof fn !== 'function') return Promise.reject(new TypeError('withConfigLock 需要函数'));
  if (configLockStorage.getStore() === true) {
    return Promise.resolve().then(fn);
  }
  const run = configLockTail.then(() => configLockStorage.run(true, fn));
  // 队列尾部吞掉异常，确保单次失败不会卡死后续写入
  configLockTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// 排队读-改-写：mutator 返回新配置则写入，返回 undefined 则写入修改后的 latest。
function updateConfig(mutator) {
  if (typeof mutator !== 'function') return Promise.reject(new TypeError('updateConfig 需要函数'));
  return withConfigLock(() => {
    const latest = readConfig();
    const next = mutator(latest);
    const result = next === undefined ? latest : next;
    writeConfig(result);
    return result;
  });
}

function cloneConfigValue(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

// 将 base→next 的改动（三路差值）应用到 target：未改动的字段保持 target 最新值，
// 避免部署等长 await 场景用旧快照覆盖并发写入的 Token/主题/其它应用/设置。
function applyObjectDelta(baseObj, nextObj, targetObj) {
  const base = isPlainObject(baseObj) ? baseObj : {};
  const next = isPlainObject(nextObj) ? nextObj : {};
  const target = isPlainObject(targetObj) ? targetObj : {};
  const keys = new Set([...Object.keys(base), ...Object.keys(next)]);
  for (const key of keys) {
    if (key === 'apps') {
      target.apps = applyAppsDelta(base[key], next[key], target[key]);
      continue;
    }
    const hasBase = Object.prototype.hasOwnProperty.call(base, key);
    const hasNext = Object.prototype.hasOwnProperty.call(next, key);
    if (!hasNext) {
      if (hasBase && Object.prototype.hasOwnProperty.call(target, key)) delete target[key];
      continue;
    }
    if (!hasBase) {
      target[key] = cloneConfigValue(next[key]);
      continue;
    }
    if (stableEqual(base[key], next[key])) continue;
    if (isPlainObject(base[key]) && isPlainObject(next[key])) {
      if (!isPlainObject(target[key])) target[key] = {};
      applyObjectDelta(base[key], next[key], target[key]);
    } else {
      target[key] = cloneConfigValue(next[key]);
    }
  }
  return target;
}

// 应用列表按 id 做三路合并：只删除/新增/修改请求实际改动的应用，保留并发新增或修改的其它应用。
function applyAppsDelta(baseApps, nextApps, targetApps) {
  const base = Array.isArray(baseApps) ? baseApps : [];
  const next = Array.isArray(nextApps) ? nextApps : [];
  const target = Array.isArray(targetApps) ? targetApps : [];
  const baseById = new Map();
  for (const app of base) {
    if (isPlainObject(app) && app.id != null) baseById.set(String(app.id), app);
  }
  const nextById = new Map();
  for (const app of next) {
    if (isPlainObject(app) && app.id != null) nextById.set(String(app.id), app);
  }
  for (const id of baseById.keys()) {
    if (nextById.has(id)) continue;
    const idx = target.findIndex((app) => app && String(app.id) === id);
    if (idx >= 0) target.splice(idx, 1);
  }
  for (const app of next) {
    if (!isPlainObject(app) || app.id == null) continue;
    const id = String(app.id);
    const baseApp = baseById.get(id);
    const targetApp = target.find((item) => item && String(item.id) === id);
    if (!targetApp) {
      // 仅真正新增（base 中原本没有该 id）才插入；base 有而 target 已无视为并发删除，跳过不复活
      if (!baseApp) target.push(cloneConfigValue(app));
      continue;
    }
    if (!baseApp) {
      applyObjectDelta({}, app, targetApp);
    } else if (!stableEqual(baseApp, app)) {
      applyObjectDelta(baseApp, app, targetApp);
    }
  }
  return target;
}

function applyConfigDelta(base, next, target) {
  const out = cloneConfigValue(isPlainObject(target) ? target : {});
  applyObjectDelta(base || {}, next || {}, out);
  return out;
}

module.exports = {
  CONFIG_PATH,
  defaultConfig,
  readConfig,
  writeConfig,
  withConfigLock,
  updateConfig,
  applyConfigDelta,
  mergeConfig,
  mergeCandidateConfig,
  stripSensitiveCandidateConfig,
  sanitizeConfig,
  assertStrongPanelToken,
  normalizeTokenAppIds,
  normalizeTokenRateLimit,
  assertUniqueAppIds,
  assertRootDomainNotCleared,
  normalizeRootDomain,
  normalizeAuditConfig,
  normalizeDeployConfig,
  findPrivilegedConfigChanges,
};
