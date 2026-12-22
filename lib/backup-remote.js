// 远端备份上传：WebDAV（HTTP Basic Auth）与 S3 兼容（path-style 固定路径 + AWS SigV4）。
// 依赖：node:crypto、./notify（复用 DNS 解析安全校验）。
// 安全约定：
// - 错误文案与返回值不得包含凭据、Authorization 或 URL 原文中的敏感信息；
// - 上传前做目标地址安全校验（默认拒绝本机/内网，allowPrivateTargets 显式允许）；
// - 生产路径始终走固定 IP 连接（notify._requestPinned）+ 15 秒超时 + 最多重试 1 次；单文件上限 50MB；
// - 离线测试只能通过显式注入（_setFetchImplForTests / options.fetchImpl）切换 mock，禁止自动判定 globalThis.fetch；
// - S3 固定路径风格 endpoint/bucket/objectKey，纯 node:crypto 实现 SigV4。
const crypto = require('crypto');
const notify = require('./notify');

const REMOTE_TIMEOUT_MS = 15000;
const MAX_REMOTE_BYTES = 50 * 1024 * 1024;
const DEFAULT_S3_REGION = 'us-east-1';
const MAX_ATTEMPTS = 2;
const RETRY_DELAY_MS = 50;
const PRIVATE_TARGET_ERROR = '不允许向本机或内网地址上传备份（可在设置中显式允许内网目标）';
const PATH_PREFIX_ERROR =
  '备份远端路径前缀（pathPrefix）无效：不允许包含 . 或 .. 路径段、控制字符或编码后的路径穿越';
const PASSWORD_FIELD = 'password';

// 仅供离线测试显式注入 fetch 实现：生产路径始终走固定 IP 连接，不依据 globalThis.fetch
// 的身份/源码自动切换（避免 APM 等包装 globalThis.fetch 时降级绕过 pinned lookup，VB-2）。
let testFetchImpl = null;

function _setFetchImplForTests(fn) {
  testFetchImpl = typeof fn === 'function' ? fn : null;
}

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function remoteFailure(message) {
  const error = new Error(message);
  error.status = 502;
  return error;
}

function trimText(value) {
  if (typeof value === 'string') return value.trim();
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

// 多轮解码并校验路径段：拒绝 . / .. 段（含 %2e、%2e%2e 及双重编码）、反斜杠与控制字符
function decodePathSegment(segment) {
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

function assertSafePathSegment(segment, message) {
  const raw = String(segment == null ? '' : segment);
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw badRequest(message);
  const decoded = decodePathSegment(raw);
  if (/[\u0000-\u001f\u007f]/.test(decoded)) throw badRequest(message);
  if (decoded === '.' || decoded === '..' || /[\\/]/.test(decoded)) throw badRequest(message);
}

// 路径前缀规范化：反斜杠转正斜杠、折叠重复斜杠、去掉首尾斜杠；空前缀返回 ''
// 拒绝 . / .. 段（含 URL 编码与反斜杠分隔）及控制字符，防止越出基础路径或存储桶
function normalizePathPrefix(prefix) {
  const raw = trimText(prefix).replace(/\\/g, '/');
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw badRequest(PATH_PREFIX_ERROR);
  const parts = raw
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean);
  for (const part of parts) {
    assertSafePathSegment(part, PATH_PREFIX_ERROR);
  }
  return parts.join('/');
}

function splitSafeName(fileName, message) {
  const name = trimText(fileName).replace(/^\/+/, '');
  if (!name) return [];
  const parts = name.split('/').filter(Boolean);
  for (const part of parts) {
    assertSafePathSegment(part, message);
  }
  return parts;
}

// 构建后校验最终 pathname 仍位于基础路径 + 前缀之下（防止 URL 规范化折叠 .. 越界）
function assertPathnameWithin(baseParts, requiredParts, parsed, message) {
  const finalParts = (parsed.pathname || '').split('/').filter(Boolean);
  const expected = [...baseParts, ...requiredParts].map((part) => decodePathSegment(part));
  if (finalParts.length < expected.length) throw badRequest(message);
  const finalDecoded = finalParts.map((part) => decodePathSegment(part));
  for (let i = 0; i < expected.length; i += 1) {
    if (finalDecoded[i] !== expected[i]) throw badRequest(message);
  }
  for (const part of finalDecoded) {
    if (part === '.' || part === '..') throw badRequest(message);
  }
}

function buildWebdavUrl(baseUrl, pathPrefix, fileName) {
  const raw = trimText(baseUrl);
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw badRequest('WebDAV 服务器地址无效（需为 http/https 地址）');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw badRequest('WebDAV 服务器地址无效（需为 http/https 地址）');
  }
  const baseParts = (parsed.pathname || '').split('/').filter(Boolean);
  const prefix = normalizePathPrefix(pathPrefix);
  const prefixParts = prefix ? prefix.split('/') : [];
  const nameParts = splitSafeName(fileName, '备份文件名无效');
  const allParts = [...baseParts, ...prefixParts, ...nameParts];
  parsed.pathname = `/${allParts.join('/')}`;
  parsed.hash = '';
  assertPathnameWithin(baseParts, [...prefixParts, ...nameParts], parsed, PATH_PREFIX_ERROR);
  return parsed.toString();
}

// S3 objectKey = pathPrefix + 文件名（规范化斜杠，去掉前导斜杠）
function buildS3ObjectKey(pathPrefix, fileName) {
  const prefix = normalizePathPrefix(pathPrefix);
  const nameParts = splitSafeName(fileName, '备份文件名无效');
  const name = nameParts.join('/');
  return prefix ? `${prefix}/${name}` : name;
}

function normalizeS3Endpoint(endpoint, region) {
  const raw = trimText(endpoint).replace(/\/+$/, '');
  if (raw) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw badRequest('S3 Endpoint 无效（需为 http/https 地址）');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw badRequest('S3 Endpoint 无效（需为 http/https 地址）');
    }
    return raw;
  }
  const reg = trimText(region) || DEFAULT_S3_REGION;
  return `https://s3.${reg}.amazonaws.com`;
}

// 路径风格 URL：endpoint/bucket/objectKey（endpoint 缺省 https://s3.<region>.amazonaws.com）
function buildS3ObjectUrl({ endpoint, region, bucket, pathPrefix, fileName } = {}) {
  const base = normalizeS3Endpoint(endpoint, region);
  let parsed;
  try {
    parsed = new URL(base);
  } catch {
    throw badRequest('S3 Endpoint 无效（需为 http/https 地址）');
  }
  const baseParts = (parsed.pathname || '').split('/').filter(Boolean);
  const bucketName = trimText(bucket);
  if (bucketName) {
    if (/[\\/]/.test(bucketName)) throw badRequest('S3 Bucket 名称无效');
    assertSafePathSegment(bucketName, 'S3 Bucket 名称无效');
  }
  const key = buildS3ObjectKey(pathPrefix, fileName);
  const keyParts = key.split('/').filter(Boolean);
  const bucketParts = bucketName ? [bucketName] : [];
  const allParts = [...baseParts, ...bucketParts, ...keyParts].filter(Boolean);
  parsed.pathname = `/${allParts.map((part) => encodeURIComponent(part)).join('/')}`;
  parsed.hash = '';
  assertPathnameWithin(baseParts, [...bucketParts, ...keyParts], parsed, PATH_PREFIX_ERROR);
  return parsed.toString();
}

function sha256Hex(value) {
  const input = value === undefined || value === null ? Buffer.alloc(0) : value;
  return crypto.createHash('sha256').update(input).digest('hex');
}

function hmacSha256(key, value) {
  return crypto.createHmac('sha256', key).update(String(value), 'utf8').digest();
}

// RFC 3986 URI 编码（AWS SigV4 规范：保留 A-Z a-z 0-9 - _ . ~）
function awsUriEncode(value) {
  const encoded = encodeURIComponent(String(value)).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return encoded;
}

function decodeSafe(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function canonicalUriOf(parsed) {
  const rawPath = parsed && parsed.pathname ? parsed.pathname : '/';
  if (!rawPath) return '/';
  return rawPath
    .split('/')
    .map((segment) => (segment ? awsUriEncode(decodeSafe(segment)) : ''))
    .join('/');
}

function canonicalQueryOf(searchParams) {
  if (!searchParams) return '';
  const pairs = [];
  for (const [key, value] of searchParams.entries()) {
    pairs.push([awsUriEncode(key), awsUriEncode(value)]);
  }
  pairs.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    return 0;
  });
  return pairs.map(([key, value]) => `${key}=${value}`).join('&');
}

function formatAmzDate(now) {
  const date = now instanceof Date ? now : now ? new Date(now) : new Date();
  const iso = Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
  const amzDate = iso.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return { amzDate, dateStamp: amzDate.slice(0, 8) };
}

// 纯函数：按 AWS SigV4 生成 S3 请求头（含 host / x-amz-date / x-amz-content-sha256 / Authorization）。
// now 可传入固定时间供固定向量测试。
function signS3Request(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const method = String(opts.method || 'GET').toUpperCase();
  let parsed;
  try {
    parsed = new URL(String(opts.url || ''));
  } catch {
    throw badRequest('S3 请求地址无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw badRequest('S3 请求地址无效');
  }
  const region = trimText(opts.region) || DEFAULT_S3_REGION;
  const accessKeyId = trimText(opts.accessKeyId !== undefined ? opts.accessKeyId : opts.accessKey);
  const secretValue =
    opts.accessKeySecret !== undefined ? opts.accessKeySecret : opts.secretAccessKey;
  const accessKeySecret = typeof secretValue === 'string' ? secretValue : '';
  if (!accessKeyId || !accessKeySecret) {
    throw badRequest('S3 凭据不完整（需要 accessKeyId 与 accessKeySecret）');
  }
  const payload =
    opts.payload !== undefined && opts.payload !== null
      ? opts.payload
      : opts.body !== undefined && opts.body !== null
        ? opts.body
        : Buffer.alloc(0);
  const payloadHash = sha256Hex(payload);
  const nowInput = opts.now !== undefined ? opts.now : opts.date !== undefined ? opts.date : opts.timestamp;
  const { amzDate, dateStamp } = formatAmzDate(nowInput);
  const host = parsed.host;

  const lower = new Map();
  const outputHeaders = {};
  const inputHeaders = opts.headers && typeof opts.headers === 'object' ? opts.headers : {};
  for (const [key, value] of Object.entries(inputHeaders)) {
    if (value === undefined || value === null) continue;
    const lowerKey = String(key).toLowerCase();
    if (
      lowerKey === 'authorization' ||
      lowerKey === 'host' ||
      lowerKey === 'x-amz-date' ||
      lowerKey === 'x-amz-content-sha256'
    ) {
      continue;
    }
    const text = String(value).trim().replace(/\s+/g, ' ');
    lower.set(lowerKey, text);
    outputHeaders[key] = String(value);
  }
  lower.set('host', host);
  lower.set('x-amz-content-sha256', payloadHash);
  lower.set('x-amz-date', amzDate);
  outputHeaders.Host = host;
  outputHeaders['x-amz-content-sha256'] = payloadHash;
  outputHeaders['x-amz-date'] = amzDate;

  const sortedKeys = [...lower.keys()].sort();
  const canonicalHeaders = sortedKeys.map((key) => `${key}:${lower.get(key)}\n`).join('');
  const signedHeaders = sortedKeys.join(';');
  const canonicalRequest = [
    method,
    canonicalUriOf(parsed),
    canonicalQueryOf(parsed.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmacSha256(`AWS4${accessKeySecret}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');
  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  outputHeaders.Authorization = authorization;
  return {
    method,
    url: parsed.toString(),
    headers: outputHeaders,
    payloadHash,
    canonicalRequest,
    stringToSign,
    scope,
    signedHeaders,
    signature,
    authorization,
    amzDate,
  };
}

function validateHttpUrl(value, message) {
  let parsed;
  try {
    parsed = new URL(String(value));
  } catch {
    throw badRequest(message);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw badRequest(message);
  if (!parsed.hostname) throw badRequest(message);
  return parsed;
}

// 远端配置校验：未启用由调用方（路由 / testRemote）检查；此处校验字段完整性与类型。
function validateRemoteConfig(remote) {
  if (!remote || typeof remote !== 'object' || Array.isArray(remote)) {
    throw badRequest('远端备份配置无效');
  }
  const type = trimText(remote.type).toLowerCase();
  if (type !== 'webdav' && type !== 's3') {
    throw badRequest('不支持的远端备份类型（仅支持 webdav 或 s3）');
  }
  const allowPrivate = remote.allowPrivateTargets === true;
  const pathPrefix = normalizePathPrefix(remote.pathPrefix);
  if (type === 'webdav') {
    const url = trimText(remote.url);
    if (!url) throw badRequest('WebDAV 远端配置不完整：缺少服务器地址（url）');
    validateHttpUrl(url, 'WebDAV 服务器地址无效（需为 http/https 地址）');
    const username = trimText(remote.username);
    const password = typeof remote[PASSWORD_FIELD] === 'string' ? remote[PASSWORD_FIELD] : '';
    if (!username) throw badRequest('WebDAV 远端配置不完整：缺少用户名（username）');
    if (password === '') throw badRequest('WebDAV 远端配置不完整：缺少密码');
    return { type, url, username, password, pathPrefix, allowPrivate };
  }
  const bucket = trimText(remote.bucket);
  if (!bucket) throw badRequest('S3 远端配置不完整：缺少 Bucket（bucket）');
  const accessKeyId = trimText(remote.accessKeyId);
  if (!accessKeyId) throw badRequest('S3 远端配置不完整：缺少 AccessKey ID（accessKeyId）');
  const accessKeySecret = typeof remote.accessKeySecret === 'string' ? remote.accessKeySecret : '';
  if (accessKeySecret === '') throw badRequest('S3 远端配置不完整：缺少 AccessKey Secret（accessKeySecret）');
  const region = trimText(remote.region) || DEFAULT_S3_REGION;
  const rawEndpoint = trimText(remote.endpoint);
  let endpoint;
  if (rawEndpoint) {
    endpoint = rawEndpoint.replace(/\/+$/, '');
    validateHttpUrl(endpoint, 'S3 Endpoint 无效（需为 http/https 地址）');
  } else {
    endpoint = `https://s3.${region}.amazonaws.com`;
    validateHttpUrl(endpoint, 'S3 Endpoint 无效（需为 http/https 地址）');
  }
  return { type, endpoint, region, bucket, accessKeyId, accessKeySecret, pathPrefix, allowPrivate };
}

// 目标校验并固定 DNS 解析结果：校验阶段只解析一次，返回 pinned 地址供连接层 lookup 固定使用，
// 避免校验后由 fetch 重新解析造成 DNS 重绑定（SEC-5）。
async function resolveTargetAllowed(urlString, allowPrivate) {
  let checked;
  try {
    checked = await notify.resolveTargetForRequest(urlString, allowPrivate === true);
  } catch {
    throw badRequest('远端目标地址校验失败');
  }
  if (checked && checked.ok) {
    return { pinned: checked.pinned || null, address: checked.address || '', family: checked.family };
  }
  const reason = checked && checked.error ? String(checked.error) : '';
  if (/本机|内网|私网/.test(reason)) throw badRequest(PRIVATE_TARGET_ERROR);
  throw badRequest(`远端目标地址校验失败：${reason || '目标不可用'}`);
}

// 兼容旧名称：仅校验不固定（内部调用应使用 resolveTargetAllowed 获取 pinned）
async function assertTargetAllowed(urlString, allowPrivate) {
  const resolved = await resolveTargetAllowed(urlString, allowPrivate);
  return resolved;
}

function classifyFetchError(error) {
  const name = error && error.name;
  if (name === 'TimeoutError' || name === 'AbortError' || (error && error.code === 'ETIMEDOUT')) {
    return { message: '远端请求超时（15 秒）', retryable: false };
  }
  return { message: '远端网络请求失败', retryable: true };
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
}

// 仅由显式测试注入驱动的 mock fetch 路径：超时 + 有限重试（网络错误/5xx 最多重试 1 次；超时/4xx 不重试）
async function fetchWithTimeout(url, options, timeoutMs, fetchImpl) {
  if (typeof fetchImpl !== 'function') {
    throw remoteFailure('远端网络请求失败');
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timeoutTimer = null;
  try {
    const timeoutPromise = new Promise((resolve, reject) => {
      timeoutTimer = setTimeout(() => {
        const error = new Error('timeout');
        error.name = 'TimeoutError';
        error.code = 'ETIMEDOUT';
        try {
          if (controller) controller.abort(error);
        } catch {
          // AbortController 取消失败忽略
        }
        reject(error);
      }, timeoutMs);
      if (timeoutTimer && typeof timeoutTimer.unref === 'function') timeoutTimer.unref();
    });
    const fetchPromise = Promise.resolve().then(() =>
      fetchImpl(url, {
        ...options,
        signal: controller ? controller.signal : options.signal,
      }),
    );
    fetchPromise.catch(() => {});
    return await Promise.race([fetchPromise, timeoutPromise]);
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }
}

// 生产路径：使用 notify 模块的连接层固定 IP 请求（node:http/https + pinned lookup），
// 不跟随重定向、校验 socket 对端地址；永不自动切换到普通 fetch。
async function fetchPinnedWithTimeout(url, options, timeoutMs) {
  return notify._requestPinned(url, {
    method: options.method,
    headers: options.headers,
    body: options.body,
    pinned: options.pinned || null,
    allowPrivate: options.allowPrivate === true,
    timeoutMs,
  });
}

async function performFetch(
  url,
  { method, headers, body, timeoutMs, maxAttempts, label, pinned, allowPrivate, fetchImpl } = {},
) {
  const attempts = Number.isFinite(Number(maxAttempts)) && Number(maxAttempts) >= 1
    ? Math.floor(Number(maxAttempts))
    : MAX_ATTEMPTS;
  const waitMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : REMOTE_TIMEOUT_MS;
  const name = label || '远端请求';
  // 只有显式注入（单次 options.fetchImpl 或测试接口）才启用 mock 分支；不得检测 globalThis.fetch
  const injectedFetch =
    typeof fetchImpl === 'function'
      ? fetchImpl
      : typeof testFetchImpl === 'function'
        ? testFetchImpl
        : null;
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (attempt > 1) await sleep(RETRY_DELAY_MS);
    let status;
    if (injectedFetch) {
      let response;
      try {
        const fetchOptions = { method, headers, redirect: 'manual' };
        if (body !== undefined && body !== null) fetchOptions.body = body;
        response = await fetchWithTimeout(url, fetchOptions, waitMs, injectedFetch);
      } catch (error) {
        const info = classifyFetchError(error);
        lastError = remoteFailure(`${name}失败：${info.message}`);
        if (!info.retryable || attempt >= attempts) throw lastError;
        continue;
      }
      status = response && typeof response.status === 'number' ? response.status : undefined;
      const ok =
        status !== undefined ? status >= 200 && status < 300 : !!(response && response.ok === true);
      if (response && typeof response.text === 'function') {
        try {
          await response.text();
        } catch {
          // 响应体读取失败不影响状态判断
        }
      }
      if (ok) return { ok: true, status: status === undefined ? 200 : status };
    } else {
      const result = await fetchPinnedWithTimeout(
        url,
        { method, headers, body, pinned, allowPrivate },
        waitMs,
      );
      status = result && typeof result.status === 'number' ? result.status : undefined;
      if (result && result.ok) {
        return { ok: true, status: status === undefined ? 200 : status };
      }
      const rawError = result && result.error ? String(result.error) : '';
      if (status !== undefined && status >= 300 && status < 400) {
        throw remoteFailure(`${name}失败（HTTP ${status}（重定向已拒绝））`);
      }
      if (/超时/.test(rawError)) {
        throw remoteFailure(`${name}失败：远端请求超时（15 秒）`);
      }
      if (/本机|内网|私网|区域标识|目标地址/.test(rawError)) {
        // 目标地址/对端地址安全校验失败属于永久错误，不重试
        throw remoteFailure(`${name}失败：${rawError}`);
      }
      if (status !== undefined && status >= 200 && status < 300) {
        // HTTP 状态成功但连接层判定失败（如对端地址校验失败）
        throw remoteFailure(`${name}失败：${rawError || '远端网络请求失败'}`);
      }
      if (status === undefined) {
        // 网络错误：有限重试
        lastError = remoteFailure(`${name}失败：远端网络请求失败`);
        if (attempt >= attempts) throw lastError;
        continue;
      }
    }
    const statusLabel = status === undefined ? '响应无效' : `HTTP ${status}`;
    const error = remoteFailure(`${name}失败（${statusLabel}）`);
    if (attempt < attempts && status !== undefined && status >= 500) {
      lastError = error;
      continue;
    }
    if (attempt < attempts && status === undefined) {
      lastError = error;
      continue;
    }
    throw error;
  }
  throw lastError || remoteFailure(`${name}失败`);
}

function contentByteLength(content) {
  if (typeof content === 'string') return Buffer.byteLength(content, 'utf8');
  if (Buffer.isBuffer(content)) return content.length;
  if (content && typeof content.byteLength === 'number') return content.byteLength;
  if (content === undefined || content === null) return 0;
  return Buffer.byteLength(String(content), 'utf8');
}

// 上传备份内容：WebDAV PUT / S3 PUT（path-style + SigV4）。成功返回 { ok, status, type, file }。
async function uploadBackup(remote, content, fileName, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const cfg = validateRemoteConfig(remote);
  const bytes = contentByteLength(content);
  if (bytes > MAX_REMOTE_BYTES) {
    throw badRequest('备份文件超过远端上传大小上限（50MB），已拒绝上传');
  }
  const name = trimText(fileName);
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
    throw badRequest('备份文件名无效');
  }
  const allowPrivate = typeof opts.allowPrivate === 'boolean' ? opts.allowPrivate : cfg.allowPrivate;
  const timeoutMs = opts.timeoutMs || REMOTE_TIMEOUT_MS;
  const maxAttempts = opts.maxAttempts || MAX_ATTEMPTS;
  if (cfg.type === 'webdav') {
    const targetUrl = buildWebdavUrl(cfg.url, cfg.pathPrefix, name);
    const target = await resolveTargetAllowed(cfg.url, allowPrivate);
    const auth = Buffer.from(`${cfg.username}:${cfg.password}`, 'utf8').toString('base64');
    const result = await performFetch(targetUrl, {
      method: 'PUT',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
      body: content,
      timeoutMs,
      maxAttempts,
      label: '远端上传',
      pinned: target.pinned,
      allowPrivate,
      fetchImpl: opts.fetchImpl,
    });
    return { ok: true, status: result.status, type: 'webdav', file: name };
  }
  const targetUrl = buildS3ObjectUrl({
    endpoint: cfg.endpoint,
    region: cfg.region,
    bucket: cfg.bucket,
    pathPrefix: cfg.pathPrefix,
    fileName: name,
  });
  const target = await resolveTargetAllowed(cfg.endpoint, allowPrivate);
  const signed = signS3Request({
    method: 'PUT',
    url: targetUrl,
    region: cfg.region,
    accessKeyId: cfg.accessKeyId,
    accessKeySecret: cfg.accessKeySecret,
    payload: content,
    headers: { 'Content-Type': 'application/json' },
  });
  const result = await performFetch(signed.url || targetUrl, {
    method: 'PUT',
    headers: signed.headers,
    body: content,
    timeoutMs,
    maxAttempts,
    label: '远端上传',
    pinned: target.pinned,
    allowPrivate,
    fetchImpl: opts.fetchImpl,
  });
  return { ok: true, status: result.status, type: 's3', file: name };
}

// 连通性探测：不写入任何备份数据（WebDAV OPTIONS / S3 HEAD bucket）。未启用或配置不全抛 400。
async function testRemote(remote, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (!remote || typeof remote !== 'object' || Array.isArray(remote) || remote.enabled !== true) {
    throw badRequest('远端备份未启用');
  }
  const cfg = validateRemoteConfig(remote);
  const allowPrivate = typeof opts.allowPrivate === 'boolean' ? opts.allowPrivate : cfg.allowPrivate;
  const timeoutMs = opts.timeoutMs || REMOTE_TIMEOUT_MS;
  const maxAttempts = opts.maxAttempts || MAX_ATTEMPTS;
  if (cfg.type === 'webdav') {
    const targetUrl = buildWebdavUrl(cfg.url, '', '');
    const target = await resolveTargetAllowed(cfg.url, allowPrivate);
    const auth = Buffer.from(`${cfg.username}:${cfg.password}`, 'utf8').toString('base64');
    const result = await performFetch(targetUrl, {
      method: 'OPTIONS',
      headers: { Authorization: `Basic ${auth}`, Depth: '0' },
      timeoutMs,
      maxAttempts,
      label: '远端连接测试',
      pinned: target.pinned,
      allowPrivate,
      fetchImpl: opts.fetchImpl,
    });
    return { ok: true, status: result.status, type: 'webdav', message: 'WebDAV 远端连接成功' };
  }
  const targetUrl = buildS3ObjectUrl({
    endpoint: cfg.endpoint,
    region: cfg.region,
    bucket: cfg.bucket,
    pathPrefix: '',
    fileName: '',
  });
  const target = await resolveTargetAllowed(cfg.endpoint, allowPrivate);
  const signed = signS3Request({
    method: 'HEAD',
    url: targetUrl,
    region: cfg.region,
    accessKeyId: cfg.accessKeyId,
    accessKeySecret: cfg.accessKeySecret,
    payload: '',
  });
  const result = await performFetch(signed.url || targetUrl, {
    method: 'HEAD',
    headers: signed.headers,
    timeoutMs,
    maxAttempts,
    label: '远端连接测试',
    pinned: target.pinned,
    allowPrivate,
    fetchImpl: opts.fetchImpl,
  });
  return { ok: true, status: result.status, type: 's3', message: 'S3 远端连接成功' };
}

module.exports = {
  REMOTE_TIMEOUT_MS,
  MAX_REMOTE_BYTES,
  DEFAULT_S3_REGION,
  PRIVATE_TARGET_ERROR,
  normalizePathPrefix,
  buildWebdavUrl,
  buildS3ObjectKey,
  buildS3ObjectUrl,
  signS3Request,
  validateRemoteConfig,
  uploadBackup,
  testRemote,
  _setFetchImplForTests,
};
