// 应用模板 / 预设与单应用导入导出规范化工具。
// 依赖：node:crypto、./normalize（normalizePathPrefix、normalizeCustomDomain）。
// 不依赖 routes 与 config，可被 routes/templates.js 与 lib/config.js 复用。

const crypto = require('crypto');
const { normalizePathPrefix, normalizeCustomDomain } = require('./normalize');

// 导入导出协议标识：单应用 JSON 顶层 schema
const APP_EXPORT_SCHEMA = 'edgelink-app/v1';
const APP_SCHEMA_FIELD = 'schema';

// 模板名称 / targetHint 长度上限
const TEMPLATE_NAME_MAX = 60;
const TEMPLATE_TARGET_HINT_MAX = 120;
// 自定义模板数量上限（与 lib/config.js mergeConfig 截断保持一致）
const TEMPLATE_LIMIT = 50;

// 内置预设（不落盘）：id 以 builtin: 前缀，避免与用户模板 id 冲突
const BUILTIN_PRESETS = [
  {
    id: 'builtin:web',
    name: '常规 Web',
    group: '',
    luckyEnabled: true,
    esaEnabled: true,
    webAuth: false,
  },
  {
    id: 'builtin:panel',
    name: '面板自反代',
    group: '工具',
    luckyEnabled: true,
    esaEnabled: true,
    webAuth: false,
    targetHint: 'http://127.0.0.1:8787',
  },
  {
    id: 'builtin:stream',
    name: 'WebSocket / 流媒体',
    group: '影音',
    luckyEnabled: true,
    esaEnabled: true,
    webAuth: false,
  },
  {
    id: 'builtin:webauth',
    name: '带网页认证',
    group: '',
    luckyEnabled: true,
    esaEnabled: true,
    webAuth: true,
  },
];

// 模板白名单字段
const TEMPLATE_FIELDS = [
  'id',
  'name',
  'group',
  'luckyEnabled',
  'esaEnabled',
  'webAuth',
  'pathPrefix',
  'targetHint',
  'customDomain',
];

// 单应用导出白名单字段（schema 之外）
const APP_EXPORT_FIELDS = [
  'name',
  'prefix',
  'target',
  'group',
  'luckyEnabled',
  'esaEnabled',
  'webAuth',
  'customDomain',
  'pathPrefix',
];
const APP_IMPORT_ALLOWED = [APP_SCHEMA_FIELD, ...APP_EXPORT_FIELDS];

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function trimString(value) {
  if (typeof value === 'string') return value.trim();
  return value == null ? '' : String(value).trim();
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// 规整单条模板：白名单字段 + trim + 严格布尔化 + pathPrefix 复用 normalizeApp 规则。
// 非法输入抛 err.status=400（mergeConfig 逐条捕获后丢弃）。
function normalizeTemplate(input) {
  if (!isPlainObject(input)) {
    throw badRequest('模板格式无效：必须是 JSON 对象');
  }
  const name = trimString(input.name);
  if (!name) {
    throw badRequest('模板名称不能为空');
  }
  if (name.length > TEMPLATE_NAME_MAX) {
    throw badRequest(`模板名称不能超过 ${TEMPLATE_NAME_MAX} 个字符`);
  }
  const group = trimString(input.group);
  const targetHint = trimString(input.targetHint);
  if (targetHint.length > TEMPLATE_TARGET_HINT_MAX) {
    throw badRequest(`targetHint 不能超过 ${TEMPLATE_TARGET_HINT_MAX} 个字符`);
  }
  // 严格布尔化：仅字面 true 视为开启；luckyEnabled 缺省 true，其余缺省 false
  const luckyEnabled = input.luckyEnabled === undefined ? true : input.luckyEnabled === true;
  const esaEnabled = input.esaEnabled === true;
  const webAuth = input.webAuth === true;
  // pathPrefix 与 normalizeApp 共用校验（非法抛 err.status=400）
  const pathPrefix = normalizePathPrefix(input.pathPrefix);
  // customDomain 与 normalizeApp 共用校验：可为空、合法域名或补全规范化；泛域名/非法格式抛 400
  const customDomain = normalizeCustomDomain(input.customDomain);
  const providedId = trimString(input.id);
  const id = providedId || crypto.randomBytes(6).toString('hex');

  const template = {
    id,
    name,
    group,
    luckyEnabled,
    esaEnabled,
    webAuth,
    pathPrefix,
    targetHint,
    customDomain,
  };
  // 白名单防御：输出只含允许字段
  const out = {};
  for (const key of TEMPLATE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(template, key)) out[key] = template[key];
  }
  return out;
}

// 规范化模板列表：逐条白名单规整（非法丢弃）、按 id 去重（先到先得）、截断到上限
function normalizeTemplateList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const list = [];
  for (const item of rawList) {
    if (list.length >= TEMPLATE_LIMIT) break;
    let template;
    try {
      template = normalizeTemplate(item);
    } catch {
      continue; // 非法条目直接丢弃
    }
    if (!template || !template.id || seen.has(template.id)) continue;
    seen.add(template.id);
    list.push(template);
  }
  return list;
}

// 单应用导出：纯白名单对象，绝不含 id/status/lastError/lastCheckedAt/cdnUrl/webAuth 用户/凭据/未知字段；
// customDomain、pathPrefix 有值时才附加；legacy 字段（externalDomain 等）不导出。
function sanitizeAppExport(app) {
  const src = isPlainObject(app) ? app : {};
  const prefix = trimString(src.prefix);
  const legacyDefaultOn =
    src.luckyEnabled === undefined && src.esaEnabled === undefined ? src.enabled !== false : true;
  const exported = {
    schema: APP_EXPORT_SCHEMA,
    name: trimString(src.name) || prefix || '未命名应用',
    prefix,
    target: trimString(src.target),
    group: trimString(src.group),
    luckyEnabled:
      src.luckyEnabled === undefined ? legacyDefaultOn : src.luckyEnabled !== false,
    esaEnabled: src.esaEnabled === undefined ? legacyDefaultOn : src.esaEnabled !== false,
    webAuth: src.webAuth === true,
  };
  const customDomain = trimString(src.customDomain);
  if (customDomain) exported.customDomain = customDomain;
  const pathPrefix = trimString(src.pathPrefix);
  if (pathPrefix) exported.pathPrefix = pathPrefix;
  // 白名单重建，确保未知字段不会泄露
  const out = {};
  for (const key of [APP_SCHEMA_FIELD, ...APP_EXPORT_FIELDS]) {
    if (Object.prototype.hasOwnProperty.call(exported, key)) out[key] = exported[key];
  }
  return out;
}

function unsupportedImport(detail) {
  return badRequest(detail || `不支持的导入格式：需要 schema 为 ${APP_EXPORT_SCHEMA} 的导出对象`);
}

// 解析单应用导入：接受导出对象或 { app: 导出对象 }。
// schema 缺失/不识别抛 err.status=400（消息含「不支持的导入格式」）；
// 未知字段忽略并在 warnings 中列出字段名；raw 仅保留白名单字段。
function parseAppImport(input) {
  let src = input;
  const warnings = [];
  if (isPlainObject(src)) {
    const wrapped =
      !Object.prototype.hasOwnProperty.call(src, APP_SCHEMA_FIELD) && isPlainObject(src.app);
    if (wrapped) {
      // 包装形式 { app: {...} }：外层除 app 外的字段同样视为未知字段
      for (const key of Object.keys(src)) {
        if (key !== 'app' && !warnings.includes(key)) warnings.push(key);
      }
      src = src.app;
    }
  }
  if (!isPlainObject(src)) {
    throw unsupportedImport('不支持的导入格式：导入内容必须是 JSON 对象');
  }
  if (src.schema !== APP_EXPORT_SCHEMA) {
    throw unsupportedImport(`不支持的导入格式：schema 必须为 ${APP_EXPORT_SCHEMA}`);
  }
  const raw = {};
  for (const key of Object.keys(src)) {
    if (key === APP_SCHEMA_FIELD) continue;
    if (!APP_IMPORT_ALLOWED.includes(key)) {
      if (!warnings.includes(key)) warnings.push(key);
      continue;
    }
    raw[key] = src[key];
  }
  return { raw, warnings };
}

module.exports = {
  APP_EXPORT_SCHEMA,
  TEMPLATE_NAME_MAX,
  TEMPLATE_TARGET_HINT_MAX,
  TEMPLATE_LIMIT,
  TEMPLATE_FIELDS,
  APP_EXPORT_FIELDS,
  BUILTIN_PRESETS,
  normalizeTemplate,
  normalizeTemplateList,
  sanitizeAppExport,
  parseAppImport,
};
