// Lucky DDNS 任务操作：通过 Lucky 反代 API 写入/更新/跳过 CNAME/TXT 子域（不直连 alidns）。
// 依赖：./lucky（luckyLogin / luckyRequest）、./normalize（normalizeTarget）、node:crypto。
// 无全局状态。

const crypto = require('crypto');
const { luckyLogin, luckyRequest } = require('./lucky');
const { normalizeTarget } = require('./normalize');

// 应用 DDNS 记录统一备注：部署、预演、巡检修复、诊断修复与调度自愈共用同一口径，
// 避免 fix/heal 后 plan 因 remark 不一致反复判定 update。
function ddnsRemarkForApp(app) {
  const values = app && typeof app === 'object' ? [app.name, app.prefix, app.id] : [];
  let label = '';
  for (const value of values) {
    const text = String(value == null ? '' : value).trim();
    if (text) {
      label = text;
      break;
    }
  }
  return label ? `EdgeLink ${label}` : 'EdgeLink';
}

async function getLuckyDdnsTasksWithSession(config) {
  const session = await luckyLogin(config);
  const data = await luckyRequest(session.baseUrl, session.token, 'GET', '/api/ddnstasklist');
  return { ...session, tasks: data.data || data.list || [] };
}

async function getLuckyDdnsTasks(config) {
  return (await getLuckyDdnsTasksWithSession(config)).tasks;
}

async function fetchTaskDetailRecords(baseUrl, token, taskKey) {
  const detail = await luckyRequest(baseUrl, token, 'GET', `/api/ddns/task/${taskKey}`);
  const task = detail.task || detail.data || {};
  return Array.isArray(task.Records) ? task.Records : [];
}

// 取单个 DDNS 任务明细 records：Lucky /api/ddnstasklist 的 list 记录不含 SyncRecordData 内容，
// 需 GET /api/ddns/task/:taskKey 读取 CNAMEContent / ipv6Address 等字段；失败返回空数组（展示降级用）。
async function getTaskDetailRecords(config, taskKey) {
  if (!taskKey) return [];
  try {
    const { baseUrl, token } = await luckyLogin(config);
    return await fetchTaskDetailRecords(baseUrl, token, taskKey);
  } catch {
    return [];
  }
}

// 提取记录内容值（CNAMEContent / ipv6Address / Value / content，兼容旧版 Lucky 扁平结构）
function extractRecordContent(record) {
  if (!record) return '';
  const srd = record.SyncRecordData && typeof record.SyncRecordData === 'object' ? record.SyncRecordData : null;
  return (
    srd?.CNAMEContent || srd?.ipv6Address || srd?.Value || srd?.content ||
    record.CNAMEContent || record.Value || record.Content || record.content || ''
  );
}

// 记录是否自带可读内容字段（CNAMEContent / ipv6Address / TXTContent，嵌套或扁平）。
// 真实 Lucky /api/ddnstasklist 记录只有 Type/DomainName/SubDomain/Key 等字段，不含内容；
// 仅含 SyncRecordData 空壳或读取器不消费的字段时仍视为缺内容，需要明细补全。
function recordHasContent(record) {
  if (!record || typeof record !== 'object') return false;
  const sd = record.SyncRecordData && typeof record.SyncRecordData === 'object' ? record.SyncRecordData : null;
  return ['CNAMEContent', 'ipv6Address', 'TXTContent'].some((field) => {
    const nested = sd ? sd[field] : undefined;
    if (nested !== undefined && nested !== null && nested !== '') return true;
    const flat = record[field];
    return flat !== undefined && flat !== null && flat !== '';
  });
}

// 合并单任务 list 记录与明细记录：先按 Key 匹配，Key 缺失/漂移时按 type+domain+sub 语义兜底匹配
function mergeTaskRecords(listRecords, detailRecords) {
  const byKey = new Map();
  for (const record of detailRecords) {
    if (record && record.Key) byKey.set(record.Key, record);
  }
  const used = new Set();
  const keyed = listRecords.map((record) => {
    const detail = record && record.Key ? byKey.get(record.Key) || null : null;
    if (detail) used.add(detail);
    return { record, detail };
  });
  return keyed.map(({ record, detail: keyedDetail }) => {
    let detail = keyedDetail;
    if (!detail) {
      const d = readRecordDetail(record);
      detail =
        detailRecords.find((candidate) => {
          if (!candidate || used.has(candidate)) return false;
          const cd = readRecordDetail(candidate);
          return cd.type === d.type && cd.domainName === d.domainName && cd.subDomainName === d.subDomainName;
        }) || null;
      if (detail) used.add(detail);
    }
    if (!detail) return record;
    const syncRecordData =
      detail.SyncRecordData && typeof detail.SyncRecordData === 'object'
        ? detail.SyncRecordData
        : record.SyncRecordData;
    return { ...record, ...detail, SyncRecordData: syncRecordData };
  });
}

function taskNeedsHydration(task) {
  const records = Array.isArray(task?.Records) ? task.Records : [];
  return records.some((record) => !recordHasContent(record));
}

function detailReadError(taskKey, reason, cause) {
  const error = new Error(`Lucky DDNS 任务明细读取失败（${taskKey}）：${reason}`);
  error.code = 'DDNS_DETAIL_FAILED';
  if (cause) error.cause = cause;
  return error;
}

// 按 Key 用任务明细补全 list 记录的 SyncRecordData/内容。
// list 记录自带可读内容（旧版 Lucky 扁平结构）时无需明细；需要补全但明细读取失败、返回空、
// 或补全后仍无可读内容时抛 DDNS_DETAIL_FAILED，避免把无内容字段的记录误判为内容为空。
// options.session 可复用已登录的 { baseUrl, token }，避免再次 luckyLogin 探测 /api/info。
async function hydrateDdnsTasks(config, tasks, options = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  const pending = list.filter((task) => task && typeof task === 'object' && task.TaskKey && taskNeedsHydration(task));
  if (pending.length === 0) return list;
  let session = options && options.session;
  if (!session) {
    try {
      session = await luckyLogin(config);
    } catch (error) {
      throw detailReadError(pending[0].TaskKey, (error && error.message) || String(error), error);
    }
  }
  const hydratedByKey = new Map();
  await Promise.all(
    pending.map(async (task) => {
      let detailRecords;
      try {
        detailRecords = await fetchTaskDetailRecords(session.baseUrl, session.token, task.TaskKey);
      } catch (error) {
        throw detailReadError(task.TaskKey, (error && error.message) || String(error), error);
      }
      if (detailRecords.length === 0) {
        throw detailReadError(task.TaskKey, '明细记录为空');
      }
      const Records = mergeTaskRecords(Array.isArray(task.Records) ? task.Records : [], detailRecords);
      const missing = Records.find((record) => !recordHasContent(record));
      if (missing) {
        const label = readRecordDetail(missing).subDomainName || (missing && missing.Key) || '(未知记录)';
        throw detailReadError(task.TaskKey, `明细缺少记录内容（${label}）`);
      }
      hydratedByKey.set(task.TaskKey, { ...task, Records });
    }),
  );
  return list.map((task) =>
    task && typeof task === 'object' && hydratedByKey.has(task.TaskKey) ? hydratedByKey.get(task.TaskKey) : task,
  );
}

// 从任务列表中挑选"用于写入 cdn CNAME 的 Lucky DDNS 任务"
// 优先级：1) 已有 .cdn CNAME 的任务；2) 含 .nas AAAA 的 alidns 任务；3) 任意 alidns 任务
function findEsaDdnsTask(tasks) {
  const hasCdnCname = (task) =>
    (task.Records || []).some((record) => {
      const sub = String(record.SubDomain || '');
      return record.Type === 'CNAME' && sub.endsWith('.cdn');
    });
  const hasNasAaaa = (task) =>
    (task.Records || []).some((record) => {
      const sub = String(record.SubDomain || '');
      return record.Type === 'AAAA' && sub.endsWith('.nas');
    });
  const isAlidns = (task) => ((task.DNS || {}).Name || '') === 'alidns';
  return (
    tasks.find((task) => hasCdnCname(task)) ||
    tasks.find((task) => isAlidns(task) && hasNasAaaa(task)) ||
    tasks.find((task) => isAlidns(task)) ||
    null
  );
}

// 按 recordType + 用户配置的 ddnsTasks 映射选任务
// recordType 分类：AAAA/A → ipv6 任务；CNAME → esa 任务；TXT/其它 → other 任务
// 显式配置了 TaskKey 但任务列表未命中时抛错（不静默回退到任意 alidns 任务）；
// 仅当用户没配置对应 taskKey 时才回退到 findEsaDdnsTask（兼容旧部署）
function findDdnsTaskByType(tasks, recordType, configured) {
  const cfg = configured && typeof configured === 'object' ? configured : {};
  const target = (() => {
    if (recordType === 'AAAA' || recordType === 'A') return cfg.ipv6 || '';
    if (recordType === 'CNAME') return cfg.esa || '';
    if (recordType === 'TXT' || recordType === 'SRV' || recordType === 'CAA' || recordType === 'NS' || recordType === 'MX') return cfg.other || '';
    return '';
  })();
  if (target) {
    const found = (Array.isArray(tasks) ? tasks : []).find((t) => t.TaskKey === target);
    if (found) return found;
    const error = new Error(
      `未找到已配置的 Lucky DDNS 任务：TaskKey=${target}（recordType=${recordType}），拒绝静默回退到其他任务`,
    );
    error.code = 'DDNS_TASK_NOT_FOUND';
    throw error;
  }
  return findEsaDdnsTask(tasks);
}

// 解析 Lucky SyncRecordData 字符串（PowerShell hashtable 格式：@{k=v; k2=v2}）
function parseSyncRecord(syncRecordData) {
  if (!syncRecordData) return null;
  if (typeof syncRecordData === 'object') return syncRecordData;
  const text = String(syncRecordData);
  const parsed = {};
  for (const match of text.matchAll(/([A-Za-z]+)=([^;]+)/g)) {
    parsed[match[1]] = match[2].trim();
  }
  return parsed;
}

// 抽取一条 record 的语义字段（兼容 Lucky LIST 扁平结构与 DETAIL 的嵌套 SyncRecordData）
function readRecordDetail(record) {
  const sd = record && record.SyncRecordData && typeof record.SyncRecordData === 'object'
    ? record.SyncRecordData
    : null;
  return {
    type: (sd?.type ?? record?.Type ?? '').toString().toUpperCase(),
    domainName: (sd?.DomainName ?? record?.DomainName ?? '').toString().toLowerCase(),
    subDomainName: (sd?.SubDomainName ?? record?.SubDomain ?? '').toString().toLowerCase(),
    fullDomainName: (sd?.fullDomainName ?? record?.fullDomainName ?? '').toString().toLowerCase(),
    cnameContent: (sd?.CNAMEContent ?? record?.CNAMEContent ?? '').toString(),
    ipv6Address: (sd?.ipv6Address ?? record?.ipv6Address ?? '').toString(),
    line: (sd?.line ?? record?.line ?? '').toString(),
    ttl: sd?.ttl ?? record?.ttl ?? 0,
    remark: (sd?.remark ?? record?.remark ?? '').toString(),
    bizName: (sd?.BizName ?? record?.BizName ?? 'web').toString(),
  };
}

// 比较 record 与期望 sub/siteRoot 是否精确匹配该记录
// recordType 限定 'CNAME' / 'TXT' / 其它；contentField 指示同步的内容字段（CNAMEContent / TXTContent）
function recordMatches(record, subDomain, siteRoot, recordType, contentField, contentValue) {
  const d = readRecordDetail(record);
  if (d.type !== recordType) return false;
  if (d.domainName !== siteRoot) return false;
  if (d.subDomainName !== subDomain) return false;
  if (contentField === 'CNAMEContent') return d.cnameContent === contentValue;
  if (contentField === 'TXTContent') {
    const txt = (record.SyncRecordData?.TXTContent ?? record?.TXTContent ?? '').toString();
    return txt === contentValue;
  }
  if (contentField) return readRecordContent(record, contentField) === String(contentValue ?? '');
  return true;
}

function readRecordContent(record, contentField) {
  if (contentField) {
    const sd = record && record.SyncRecordData;
    if (sd && typeof sd === 'object' && sd[contentField] !== undefined && sd[contentField] !== null) {
      return String(sd[contentField]);
    }
    if (record && record[contentField] !== undefined && record[contentField] !== null) {
      return String(record[contentField]);
    }
    if (contentField === 'TXTContent') return '';
  }
  return readRecordDetail(record).cnameContent;
}

// 生成 Lucky Record Key（16 字符 base64url）
function generateRecordKey() {
  return crypto.randomBytes(12).toString('base64url').slice(0, 16);
}

// 向后兼容 CNAME 匹配：仅在 type==CNAME 且 sub/domain 匹配时为 true，不校验内容（addDdnsRecord 二次校验）
function recordMatchesCname(record, subDomain, siteRoot) {
  const d = readRecordDetail(record);
  return d.type === 'CNAME' && d.domainName === siteRoot && d.subDomainName === subDomain;
}

// 校验 DDNS 子域名：拒绝空串、通配符 *、首尾点、空标签（..）、标签首尾连字符及 [a-z0-9_-] 之外字符；
// 允许多级子域与下划线（DNS-01 的 _acme-challenge、{prefix}.nas 等）。
// 校验失败抛 400 中文错误，供路由层与 addDdnsRecord 统一复用。
function validateDdnsSubDomain(value) {
  const text = value == null ? '' : String(value).trim();
  const fail = (detail) => {
    const error = new Error(`subDomain 非法（${detail}）: ${text || '(空)'}`);
    error.status = 400;
    return error;
  };
  if (!text) throw fail('不能为空');
  if (text.includes('*')) throw fail('不得包含通配符 *');
  if (text.startsWith('.') || text.endsWith('.')) throw fail('首尾不得为点');
  for (const label of text.split('.')) {
    if (!label) throw fail('不得包含空标签');
    if (!/^[a-z0-9_-]+$/.test(label)) throw fail('仅允许小写字母、数字、下划线与连字符');
    if (label.startsWith('-') || label.endsWith('-')) throw fail('标签首尾不得为连字符 -');
  }
  return text;
}

// 通过 Lucky DDNS 任务写入 / 更新 / 跳过 CNAME/TXT 子域（不直连 alidns API）
// recordType: 'CNAME' | 'TXT' | 其它（Value 原样转发到 alidns）
// contentField: 'CNAMEContent' | 'TXTContent'
async function addDdnsRecord(config, subDomain, recordType, contentField, contentValue, siteRoot, remark) {
  subDomain = validateDdnsSubDomain(subDomain);
  const tasks = await getLuckyDdnsTasks(config);
  const configured = (config.lucky && config.lucky.ddnsTasks) || {};
  const candidate = findDdnsTaskByType(tasks, recordType, configured);
  if (!candidate) {
    throw new Error('未找到 Lucky DDNS 任务（按 recordType 匹配失败，且无默认 alidns 任务）');
  }
  const taskKey = candidate.TaskKey;
  const { baseUrl, token } = await luckyLogin(config);
  const query = await luckyRequest(baseUrl, token, 'GET', `/api/ddns/task/${taskKey}`);
  const task = query.task || query.data || candidate;
  if (!Array.isArray(task.Records)) task.Records = [];

  const matched = task.Records.find((r) =>
    recordMatches(r, subDomain, siteRoot, recordType, contentField, contentValue),
  ) || task.Records.find((r) => {
    const d = readRecordDetail(r);
    return d.type === recordType && d.domainName === siteRoot && d.subDomainName === subDomain;
  }) || null;
  let action = 'added';
  let message = '';
  const expectedRemark = String(remark == null ? '' : remark);
  if (matched) {
    const currentContent = readRecordContent(matched, contentField);
    const currentRemark = String(readRecordDetail(matched).remark || '');
    if (String(currentContent) === String(contentValue) && currentRemark === expectedRemark) {
      action = 'skipped';
      message = `Lucky DDNS 已存在且一致 ${subDomain}.${siteRoot} ${recordType} -> ${contentValue}，触发 manualSync`;
    } else {
      if (typeof matched.SyncRecordData !== 'object' || matched.SyncRecordData === null) {
        matched.SyncRecordData = {};
      }
      matched.SyncRecordData[contentField] = contentValue;
      matched.SyncRecordData.fullDomainName = `${subDomain}.${siteRoot}`;
      matched.SyncRecordData.remark = expectedRemark;
      matched[contentField] = contentValue;
      matched.fullDomainName = `${subDomain}.${siteRoot}`;
      matched.remark = expectedRemark;
      action = 'updated';
      message = `Lucky DDNS 已更新 ${subDomain}.${siteRoot} ${recordType} -> ${contentValue}`;
    }
  } else {
    const newRecord = {
      SyncRecordData: {
        BizName: 'web',
        DomainName: siteRoot,
        SubDomainName: subDomain,
        fullDomainName: `${subDomain}.${siteRoot}`,
        line: '',
        remark: expectedRemark,
        ttl: 0,
        type: recordType,
      },
      Key: generateRecordKey(),
      Disable: false,
    };
    newRecord.SyncRecordData[contentField] = contentValue;
    task.Records.push(newRecord);
    message = `Lucky DDNS 已追加 ${subDomain}.${siteRoot} ${recordType} -> ${contentValue}`;
  }

  await luckyRequest(
    baseUrl,
    token,
    'PUT',
    `/api/ddns?key=${encodeURIComponent(taskKey)}`,
    task,
  );
  // manualSync 是 best-effort：Lucky PUT 后若引擎仍在同步会回 ret=isSyncing。
  // CNAME 已写入任务对象，公网最终一致性由 Lucky 引擎保证，不阻断。
  let manualSyncWarning = '';
  try {
    await luckyRequest(baseUrl, token, 'GET', `/api/ddns/manualSync/${taskKey}`);
  } catch (error) {
    if (/isSyncing/i.test(error.message)) {
      manualSyncWarning = '（Lucky 引擎同步未结束，公网生效等待其完成）';
    } else {
      throw error;
    }
  }

  return {
    added: action === 'added',
    updated: action === 'updated',
    skipped: action === 'skipped',
    taskKey,
    message: message + manualSyncWarning,
  };
}

// 向后兼容：CNAME 写入委托到通用记录接口
function addDdnsCnameRecord(config, subDomain, cnameContent, siteRoot, remark) {
  return addDdnsRecord(config, subDomain, 'CNAME', 'CNAMEContent', cnameContent, siteRoot, remark);
}

// AAAA 记录写入：Lucky SyncRecordData 字段名是 ipv6Address（不是 AAAA）。
// 写入 Lucky 动态占位符 {ipv6Addr}，由 Lucky DDNS 引擎同步时取本机当前公网 IPv6 替换，
// 前缀变化自动跟随——根治"写死 config.lucky.publicIPv6、IPv6 前缀变更后记录失联"问题。
function addDdnsAaaaRecord(config, subDomain, siteRoot, remark) {
  // nas AAAA 子域固定为 "{prefix}.nas"（无 siteRoot 拼接），与 addDdnsCnameRecord 行为不同
  // 内部走 addDdnsRecord 时用占位 siteRoot（不会被 fullDomainName 字符串用到）
  return addDdnsRecord(config, subDomain, 'AAAA', 'ipv6Address', '{ipv6Addr}', siteRoot, remark);
}

// 查找：主域下 nas 子域的 DDNS 记录（不要求 *.nas 通配，支持逐条子域）
function findNasDdnsTask(tasks, rootDomain, prefix) {
  if (!rootDomain) return null;
  const needle = prefix ? `${prefix}.nas.${rootDomain}`.toLowerCase() : `*.nas.${rootDomain}`;
  const suffix = `.nas.${rootDomain.toLowerCase()}`;
  return (
    tasks.find((task) =>
      (task.Records || []).some((record) => {
        const sdData = record.SyncRecordData || {};
        const sd = String(sdData.SubDomainName || record.SubDomain || '').toLowerCase();
        const dn = String(sdData.DomainName || record.DomainName || '').toLowerCase();
        const isNasRecord = dn === rootDomain.toLowerCase() && sd.endsWith('.nas');
        // 接受两种匹配：精确单条（如 ql.nas.alanmaster.top）或通配（*.nas.alanmaster.top）
        const exact = sd === (prefix ? `${prefix}.nas` : null);
        const wildcard = sd === '*.nas';
        const hasMatching = exact || wildcard || (prefix && isNasRecord && sd === `${prefix}.nas`);
        return hasMatching && needle.endsWith(suffix);
      }),
    ) || null
  );
}

// 简化判断：任务里有任何 .nas.{rootDomain} 子域记录即视为已就绪
function hasNasDdnsRecords(tasks, rootDomain) {
  if (!rootDomain) return false;
  const suffix = `.nas.${rootDomain.toLowerCase()}`;
  return tasks.some((task) =>
    (task.Records || []).some((record) => {
      const sdData = record.SyncRecordData || {};
      const sd = String(sdData.SubDomainName || record.SubDomain || '').toLowerCase();
      const dn = String(sdData.DomainName || record.DomainName || '').toLowerCase();
      return dn === rootDomain.toLowerCase() && sd.endsWith('.nas');
    }),
  );
}

// 创建 *.nas.{rootDomain} AAAA 泛解析 DDNS 任务
// 注：Lucky v3 POST /api/ddns 对 payload 校验严格且 500 响应无 body，难以程序化创建。
// 这里改为返回明确指引，提示用户在 Lucky 后台手动添加 *.nas.{rootDomain} AAAA 记录。
async function createNasDdnsTask(config, rootDomain) {
  return {
    created: false,
    manual: true,
    message: `请到 Lucky 后台 → DDNS 任务 → 在 alidns 任务下为每个应用前缀添加 AAAA 记录（SubDomain=<前缀>.nas, DomainName=${rootDomain}）。当前面板仅做预检，不写入 DDNS（Lucky v3 POST 校验接口限制）。`,
  };
}

module.exports = {
  ddnsRemarkForApp,
  getLuckyDdnsTasks,
  getLuckyDdnsTasksWithSession,
  getTaskDetailRecords,
  extractRecordContent,
  recordHasContent,
  mergeTaskRecords,
  hydrateDdnsTasks,
  findEsaDdnsTask,
  findDdnsTaskByType,
  parseSyncRecord,
  readRecordDetail,
  recordMatches,
  readRecordContent,
  generateRecordKey,
  recordMatchesCname,
  validateDdnsSubDomain,
  addDdnsRecord,
  addDdnsCnameRecord,
  addDdnsAaaaRecord,
  findNasDdnsTask,
  hasNasDdnsRecords,
  createNasDdnsTask,
};
