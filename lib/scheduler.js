// 服务端后台定时巡检与可选安全自愈。
// 依赖：./config、./health、./lucky、./esa、./deploy、./snapshots、./logs、./oplog、./notify、./normalize。
// 模块级单例：每个任务独立 setTimeout 链、任务状态与自愈冷却 Map。
// 设计约束：
// - 每次 tick 重新 readConfig()，配置变更即时生效；
// - 每任务 single-flight，重入跳过；
// - 任务异常指数退避（上限 600000ms），成功后恢复配置间隔；
// - 只读巡检默认开启；自动自愈仅在 config.scheduler.autoHeal===true 时执行幂等安全动作。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const health = require('./health');
const luckyApi = require('./lucky');
const esaApi = require('./esa');
const deployApi = require('./deploy');
const ddnsApi = require('./ddns');
const snapshots = require('./snapshots');
const logsApi = require('./logs');
const oplog = require('./oplog');
const notify = require('./notify');
const normalize = require('./normalize');
const { syncAlert } = require('./alerts');
const metricsApi = require('./metrics');

const { CONFIG_PATH } = config;
const DATA_DIR = path.dirname(CONFIG_PATH);
const STATE_FILE = path.join(DATA_DIR, 'scheduler-state.json');

const TASKS = ['health', 'audit', 'cert'];
const INTERVAL_KEYS = {
  health: 'healthIntervalSec',
  audit: 'auditIntervalSec',
  cert: 'certIntervalSec',
};
const INTERVAL_RANGES = {
  health: { min: 30, max: 3600 },
  audit: { min: 60, max: 86400 },
  cert: { min: 300, max: 604800 },
};
const DEFAULT_SCHEDULER = { ...config.defaultConfig().scheduler };
const MAX_BACKOFF_MS = 600000;
const MAX_JITTER_MS = 5000;

const timers = { health: null, audit: null, cert: null };
const inFlight = { health: false, audit: false, cert: false };
const consecutiveErrors = { health: 0, audit: 0, cert: 0 };
// 自愈冷却：issue.key -> 最近一次尝试修复的时间戳（毫秒）
const lastHealAt = new Map();
// 健康探测连续失败计数：appId -> 连续失败次数（重启归零；用于 failThreshold 告警评估）
const failCounts = Object.create(null);

function makeTaskState(name) {
  return {
    intervalSec: DEFAULT_SCHEDULER[INTERVAL_KEYS[name]],
    lastRunAt: '',
    lastStatus: '',
    lastError: '',
    lastSummary: '',
    // 仅 audit 任务使用：最近一次巡检按 level 分组的问题数（供指标读取）
    issuesByLevel: null,
  };
}

const state = {
  running: false,
  disabled: false,
  disabledReason: '',
  enabled: true,
  tasks: {
    health: makeTaskState('health'),
    audit: makeTaskState('audit'),
    cert: makeTaskState('cert'),
  },
};

function chmodBestEffort(target, mode) {
  try {
    fs.chmodSync(target, mode);
  } catch {
    // 忽略：Windows 等平台不支持 POSIX mode 位，不得阻断状态读写
  }
}

// 恢复持久化的 lastRunAt（文件缺失/损坏一律忽略，按空状态运行）
function loadPersistedState() {
  try {
    let raw = fs.readFileSync(STATE_FILE, 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const tasks = parsed.tasks && typeof parsed.tasks === 'object' ? parsed.tasks : {};
    for (const name of TASKS) {
      const item = tasks[name] || parsed[name];
      if (item && typeof item.lastRunAt === 'string') {
        state.tasks[name].lastRunAt = item.lastRunAt;
      }
      if (
        name === 'audit' &&
        item &&
        item.issuesByLevel &&
        typeof item.issuesByLevel === 'object' &&
        !Array.isArray(item.issuesByLevel)
      ) {
        const counts = {};
        for (const [level, value] of Object.entries(item.issuesByLevel)) {
          const n = Number(value);
          if (Number.isFinite(n) && n >= 0) counts[level] = n;
        }
        state.tasks.audit.issuesByLevel = counts;
      }
    }
  } catch {
    // 状态文件不存在或损坏：忽略
  }
}

// 原子写回 lastRunAt：同目录临时文件 → rename，权限收紧 best-effort
function persistState() {
  let tmp = '';
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    chmodBestEffort(DATA_DIR, 0o700);
    const payload = { tasks: {} };
    for (const name of TASKS) {
      const entry = { lastRunAt: state.tasks[name].lastRunAt || '' };
      if (
        name === 'audit' &&
        state.tasks[name].issuesByLevel &&
        typeof state.tasks[name].issuesByLevel === 'object'
      ) {
        entry.issuesByLevel = { ...state.tasks[name].issuesByLevel };
      }
      payload.tasks[name] = entry;
    }
    tmp = `${STATE_FILE}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, STATE_FILE);
    chmodBestEffort(STATE_FILE, 0o600);
  } catch (error) {
    console.warn(`scheduler-state 写入失败: ${error.message}`);
    if (tmp) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // 临时文件可能未创建，忽略清理失败
      }
    }
  }
}

function clampIntervalSec(name, raw) {
  const fallback = DEFAULT_SCHEDULER[INTERVAL_KEYS[name]];
  const num =
    typeof raw === 'number'
      ? raw
      : Number(String(raw == null ? '' : raw).trim() || NaN);
  const value = Number.isFinite(num) ? num : fallback;
  const range = INTERVAL_RANGES[name];
  return Math.min(range.max, Math.max(range.min, value));
}

function summarizeResult(name, result) {
  if (name === 'health') {
    if (!result || !result.apps) return '无需要探测的应用';
    return `探测 ${result.apps} 个应用：${result.ok} 正常，${result.failed} 异常`;
  }
  if (name === 'audit') {
    const parts = [`发现 ${result.issues} 项异常`];
    if (result.healed) parts.push(`已自愈 ${result.healed} 项`);
    if (Array.isArray(result.errors) && result.errors.length > 0) {
      parts.push(`${result.errors.length} 项检查/修复失败`);
    }
    if (Array.isArray(result.details) && result.details.length > 0) {
      const kinds = [...new Set(result.details.map((item) => item && item.kind).filter(Boolean))];
      if (kinds.length > 0) parts.push(`类型：${kinds.join('、')}`);
    }
    return parts.join('；');
  }
  if (name === 'cert') {
    if (result && result.summary && typeof result.summary === 'object') {
      const s = result.summary;
      if (s.worstDaysLeft == null) return '证书状态未知（未配置或未匹配）';
      return `证书最近到期剩余 ${s.worstDaysLeft} 天（${s.level}）`;
    }
    if (result && result.summary) return String(result.summary);
    if (result && result.skipped) return '证书模块未启用';
    return '证书巡检完成';
  }
  return '';
}

// ---------- 任务实现 ----------

async function taskHealth() {
  const cfg = config.readConfig();
  const apps = (cfg.apps || []).filter((app) => app && app.prefix && app.esaEnabled !== false);

  const results = await health.pooled(apps, 3, async (app) => {
    const url = health.cdnProbeUrl(app, cfg);
    const checks = [];
    if (url) {
      checks.push({ label: 'cdn', url, ...(await health.probeUrl(url)) });
    }
    return {
      id: app.id,
      name: app.name || app.prefix,
      prefix: app.prefix,
      group: app.group || '',
      checks,
    };
  });

  const checkedAt = new Date().toISOString();
  health.appendHealthHistory(results, checkedAt);
  // 探测结果回写应用状态（status/lastError 由 health 统一维护）
  health.syncAppStatusesFromHealth(results, checkedAt);

  const alertsCfg = cfg.alerts && typeof cfg.alerts === 'object' ? cfg.alerts : {};
  const alertsEnabled = alertsCfg.enabled !== false;
  const thresholdRaw = Number(alertsCfg.failThreshold);
  const failThreshold = Number.isFinite(thresholdRaw) && thresholdRaw >= 1 ? thresholdRaw : 2;

  let ok = 0;
  let failed = 0;
  for (const result of results) {
    const check = (result.checks || []).find((item) => item.label === 'cdn');
    if (!check) {
      failed += 1;
      continue; // 无 cdn 检查的应用跳过连续失败计数与告警评估
    }
    const isOk = check.ok === true;
    if (isOk) ok += 1;
    else failed += 1;

    const id = String(result.id);
    const appName = result.name || result.prefix || id;
    if (isOk) {
      failCounts[id] = 0;
      // 恢复：仅当存在 active 的 app_failure 告警时才会实际 resolved 并通知 app_up
      const recovered = syncAlert(
        { kind: 'app_failure', target: id, level: null, message: '', title: appName },
        { notifyEvent: null, recoverEvent: 'app_up' },
      );
      if (recovered && recovered.__notifyPromise) await recovered.__notifyPromise;
    } else if (check.ok === false) {
      failCounts[id] = (failCounts[id] || 0) + 1;
      const n = failCounts[id];
      if (alertsEnabled && n >= failThreshold) {
        const errText = check.error || '不可达';
        const created = syncAlert(
          {
            kind: 'app_failure',
            target: id,
            level: 'critical',
            message: `${appName} 连续 ${n} 次探测失败：${errText}`,
            title: `${appName} 不可用`,
          },
          { notifyEvent: 'app_down', recoverEvent: 'app_up' },
        );
        if (created && created.__notifyPromise) await created.__notifyPromise;
      }
    }
  }

  const summary = { apps: results.length, ok, failed };
  // 非枚举附带原始探测结果与检查时间：保持既有返回形状兼容，同时供指标缓存刷新使用
  Object.defineProperty(summary, 'healthResults', { value: results, enumerable: false });
  Object.defineProperty(summary, 'checkedAt', { value: checkedAt, enumerable: false });
  return summary;
}

function pushAuditIssue(issues, app, kind, message) {
  issues.push({
    key: `${kind}:${app.id}`,
    appId: app.id,
    prefix: app.prefix || '',
    kind,
    message,
    fixable: true,
    level: 'error',
  });
}

async function runAutoHeal(cfg, apps, issues, errors) {
  const sched = cfg.scheduler && typeof cfg.scheduler === 'object' ? cfg.scheduler : {};
  if (sched.autoHeal !== true || issues.length === 0) return 0;
  const rawCooldown = Number(sched.autoHealCooldownSec);
  const cooldownMs =
    (Number.isFinite(rawCooldown) && rawCooldown >= 0 ? rawCooldown : DEFAULT_SCHEDULER.autoHealCooldownSec) *
    1000;
  const rawMax = Number(sched.maxHealPerRun);
  const maxHeal = Number.isFinite(rawMax) && rawMax >= 0 ? Math.floor(rawMax) : DEFAULT_SCHEDULER.maxHealPerRun;
  if (maxHeal <= 0) return 0;

  let healed = 0;
  let attempts = 0;
  let snapshotSaved = false;

  for (const issue of issues) {
    if (attempts >= maxHeal) break;
    if (!issue || issue.fixable === false) continue;
    if (cooldownMs > 0) {
      const last = lastHealAt.get(issue.key);
      if (typeof last === 'number' && Date.now() - last < cooldownMs) continue;
    }
    const app = apps.find((item) => String(item.id) === String(issue.appId));
    if (!app) {
      errors.push(`${issue.key}：找不到应用 ${issue.appId}`);
      continue;
    }

    // 首条修复前保存配置快照，便于整体回滚
    if (!snapshotSaved) {
      snapshotSaved = true;
      const snapFile = snapshots.saveSnapshot(cfg, '自动自愈前');
      if (snapFile) {
        logsApi.pushServerLog('自动自愈', 'ok', `已保存自愈前快照 ${path.basename(snapFile)}`);
      } else {
        logsApi.pushServerLog('自动自愈', 'warn', '自愈前快照保存失败');
      }
    }

    attempts += 1;
    const startedAt = Date.now();
    const logs = [];
    let success = false;
    let partial = false;
    let failMessage = '';
    try {
      if (issue.kind === 'lucky-missing' || issue.kind === 'lucky-disabled') {
        // applyLucky 实际签名 (config, logs, appId)
        await deployApi.applyLucky(cfg, logs, app.id);
        success = true;
      } else if (issue.kind === 'esa-missing' || issue.kind === 'cname-mismatch') {
        const cdn = normalize.cdnDomainOf(app, cfg).toLowerCase();
        const nas = normalize.nasDomainOf(app, cfg);
        const result = await deployApi.enableEsaDomain(cfg, cdn, nas, '');
        const failures = [];
        const esaHandled = !!(result && (result.created || result.updated || result.esa?.existed));
        if (result && result.ddns && result.ddns.error) {
          failures.push(`Lucky DDNS CNAME：${result.ddns.error}`);
          logs.push({ step: 'Lucky DDNS CNAME', status: 'error', detail: `${cdn}：${result.ddns.error}` });
        } else if (result && result.ddns && result.ddns.warning) {
          logs.push({ step: 'Lucky DDNS CNAME', status: 'warn', detail: `${cdn}：${result.ddns.warning}` });
        } else if (result && result.ddns) {
          logs.push({
            step: 'Lucky DDNS CNAME',
            status: 'ok',
            detail: `${cdn}：${
              result.ddns.added ? '已添加' : result.ddns.updated ? '已更新' : '已存在且一致'
            }`,
          });
        }
        if (result && result.nasAaaa && result.nasAaaa.error) {
          failures.push(`Lucky DDNS nas AAAA：${result.nasAaaa.error}`);
          logs.push({ step: 'Lucky DDNS nas AAAA', status: 'error', detail: `${cdn}：${result.nasAaaa.error}` });
        }
        // 后置校验 1：ESA 加速域名回源值必须等于期望回源域名
        const expectedOrigin = normalize.normalizeDomain(nas);
        try {
          const client = esaApi.getEsaClient(cfg.esa);
          const list = await esaApi.esaListDomains(client, cfg.esa.siteId);
          const rec = (Array.isArray(list) ? list : []).find(
            (item) => normalize.normalizeDomain(item.name) === cdn,
          );
          const actualOrigin = rec ? normalize.normalizeDomain(rec.value) : '';
          if (!rec || actualOrigin !== expectedOrigin) {
            failures.push(`ESA 回源仍为 ${actualOrigin || '（空）'}，期望 ${expectedOrigin}`);
          }
        } catch (error) {
          failures.push(`ESA 回源校验失败：${(error && error.message) || String(error)}`);
        }
        // 后置校验 2：Lucky DDNS CNAME 内容必须指向 ESA 当前 recordCname（域外手动域名跳过）
        const ddnsManual = !!(result && result.ddns && result.ddns.warning);
        const ddnsWriteFailed = !!(result && result.ddns && result.ddns.error);
        if (!ddnsManual && !ddnsWriteFailed) {
          const expectedCname = normalize.normalizeDomain(result && result.cnameTarget);
          if (!expectedCname) {
            failures.push('ESA 记录缺少 recordCname，无法校验 DDNS CNAME');
          } else {
            const root = normalize.normalizeDomain(cfg.esa?.rootDomain || '');
            const customRaw = String(app.customDomain || '').trim();
            let siteRoot = '';
            let cnameSub = '';
            if (customRaw) {
              if (normalize.isCustomDomainManaged(app, cfg)) {
                siteRoot = root;
                if (siteRoot && cdn.endsWith(`.${siteRoot}`)) {
                  cnameSub = cdn.slice(0, -(siteRoot.length + 1));
                }
              }
            } else if (app.prefix) {
              cnameSub = `${app.prefix}.cdn`;
              siteRoot = root;
            }
            if (!cnameSub || !siteRoot) {
              failures.push('无法推导 DDNS CNAME 期望子域，未通过校验');
            } else {
              try {
                const tasks = await ddnsApi.getLuckyDdnsTasks(cfg);
                const records = (Array.isArray(tasks) ? tasks : []).flatMap((task) =>
                  Array.isArray(task?.Records) ? task.Records : [],
                );
                const matched = records.find((record) =>
                  ddnsApi.recordMatches(record, cnameSub, siteRoot, 'CNAME'),
                );
                const currentCname = matched
                  ? normalize.normalizeDomain(ddnsApi.readRecordContent(matched, 'CNAMEContent'))
                  : '';
                if (!matched || currentCname !== expectedCname) {
                  failures.push(
                    `Lucky DDNS CNAME 未达到期望：当前 ${currentCname || '（缺失）'}，期望 ${expectedCname}`,
                  );
                }
              } catch (error) {
                failures.push(`Lucky DDNS CNAME 校验失败：${(error && error.message) || String(error)}`);
              }
            }
          }
        }
        logs.push({
          step: 'ESA 加速域名',
          status: failures.length > 0 ? 'error' : 'ok',
          detail: (result && result.message) || `${cdn} 已处理`,
        });
        if (failures.length > 0) {
          failMessage = failures.join('；');
          partial = esaHandled;
        } else {
          success = true;
        }
      } else {
        throw new Error(`不支持的自愈类型: ${issue.kind}`);
      }
    } catch (error) {
      failMessage = (error && error.message) || String(error);
      logs.push({ step: '自动自愈', status: 'error', detail: `${issue.kind}：${failMessage}` });
    }

    // 只有全部校验通过才写冷却，失败/部分失败不抑制下次重试
    if (success) lastHealAt.set(issue.key, Date.now());
    for (const item of logs) {
      if (item && typeof item === 'object') {
        logsApi.pushServerLog(item.step || '自动自愈', item.status || 'ok', item.detail || '');
      }
    }
    if (logs.length === 0) {
      logsApi.pushServerLog('自动自愈', success ? 'ok' : 'error', `${issue.kind}：${issue.message}`);
    }
    oplog.appendOperation({
      action: 'auto_heal',
      target: { appId: issue.appId, prefix: issue.prefix || app.prefix || '' },
      status: success ? 'ok' : partial ? 'partial' : 'failed',
      durationMs: Date.now() - startedAt,
      summary: `${issue.kind}：${issue.message}`,
      steps: logs,
    });

    if (success) healed += 1;
    else errors.push(`${issue.key}：${failMessage}`);
  }
  return healed;
}

async function taskAudit() {
  const cfg = config.readConfig();
  const apps = Array.isArray(cfg.apps) ? cfg.apps : [];
  const issues = [];
  const errors = [];

  // 1) Lucky 托管子规则一致性（只读 GET）
  try {
    const data = await luckyApi.getLuckyRules(cfg);
    const rules = data && Array.isArray(data.rules) ? data.rules : [];
    const gateway = luckyApi.findGatewayRule(rules, cfg);
    const proxies = gateway && Array.isArray(gateway.ProxyList) ? gateway.ProxyList : [];
    for (const app of apps) {
      if (!app || !app.id) continue;
      // 面板显式关闭反代的应用不要求托管子规则启用；其子规则缺失也不判异常
      if (app.luckyEnabled === false) continue;
      const key = luckyApi.managedProxyKey(app.id);
      const proxy = proxies.find((item) => item && item.Key === key);
      const label = app.name || app.prefix || app.id;
      const native = normalize.nativeDomainOf(app, cfg) || app.prefix || app.id;
      if (!proxy) {
        pushAuditIssue(issues, app, 'lucky-missing', `Lucky 缺少 ${label}（${native}）的托管子规则 ${key}`);
      } else if (proxy.Enable === false) {
        pushAuditIssue(issues, app, 'lucky-disabled', `Lucky 托管子规则 ${key} 已禁用（${label}）`);
      }
    }
  } catch (error) {
    errors.push(`Lucky 读取失败：${(error && error.message) || String(error)}`);
  }

  // 2) ESA 加速域名与 CNAME 指向（只读查询）
  if (cfg.esa && cfg.esa.siteId) {
    try {
      const client = esaApi.getEsaClient(cfg.esa);
      const domains = await esaApi.esaListDomains(client, cfg.esa.siteId);
      const list = Array.isArray(domains) ? domains : [];
      for (const app of apps) {
        if (!app || !app.id) continue;
        if (app.esaEnabled === false || (!app.prefix && !app.customDomain)) continue;
        const cdn = normalize.cdnDomainOf(app, cfg).toLowerCase();
        if (!cdn) continue;
        const nas = normalize.nasDomainOf(app, cfg).toLowerCase();
        const record = list.find((item) => item && normalize.normalizeDomain(item.name) === cdn);
        const label = app.name || app.prefix || app.id;
        if (!record) {
          pushAuditIssue(issues, app, 'esa-missing', `ESA 缺少加速域名 ${cdn}（${label}）`);
          continue;
        }
        // record.value 是 CNAME 记录值（回源域名）；部分 mock/响应可能把目标放在 recordCname
        const candidates = [record.value, record.recordCname]
          .map((value) => normalize.normalizeDomain(value))
          .filter(Boolean);
        if (nas && !candidates.includes(nas)) {
          const actual = candidates[0] || '（空）';
          pushAuditIssue(
            issues,
            app,
            'cname-mismatch',
            `ESA 加速域名 ${cdn} CNAME 指向 ${actual}，期望 ${nas}`,
          );
        }
      }
    } catch (error) {
      errors.push(`ESA 读取失败：${(error && error.message) || String(error)}`);
    }
  }

  // 3) 异常通知（只报告 error 级问题；通知模块自带冷却 key=audit_issue）
  const errorIssues = issues.filter((item) => item.level === 'error');
  if (errorIssues.length > 0) {
    await notify.emit('audit_issue', {
      title: `一致性巡检发现 ${errorIssues.length} 项异常`,
      message: errorIssues
        .slice(0, 3)
        .map((item) => item.message)
        .join('；'),
      target: 'audit',
      key: 'audit_issue',
      level: 'warn',
    });
  }

  // 4) 可选安全自愈（默认关闭；仅幂等动作）
  const healed = await runAutoHeal(cfg, apps, issues, errors);

  const issuesByLevel = {};
  for (const issue of issues) {
    const level = issue && issue.level ? String(issue.level) : 'error';
    issuesByLevel[level] = (issuesByLevel[level] || 0) + 1;
  }
  const result = { issues: issues.length, healed, errors };
  // 非枚举附带 issue 详情与按 level 计数（不影响 deepEqual/JSON 的约定返回形状）
  Object.defineProperty(result, 'details', { value: issues, enumerable: false });
  Object.defineProperty(result, 'issuesByLevel', { value: issuesByLevel, enumerable: false });
  return result;
}

async function taskCert() {
  return await require('./certs').runCertCheck(config.readConfig());
}

const TASK_HANDLERS = {
  health: taskHealth,
  audit: taskAudit,
  cert: taskCert,
};

// ---------- 执行、调度与生命周期 ----------

// 任务成功后刷新指标缓存（失败只告警，绝不影响调度任务状态）
async function refreshMetricsAfterTask(taskName, result) {
  try {
    const cfg = config.readConfig();
    if (cfg && cfg.metrics && cfg.metrics.enabled === false) return;
    if (taskName === 'health') {
      const healthResults = result && Array.isArray(result.healthResults) ? result.healthResults : [];
      await metricsApi.refreshMetricsCache(cfg, healthResults, {
        kind: 'health',
        healthCheckedAt: result && result.checkedAt,
      });
    } else if (taskName === 'cert') {
      await metricsApi.refreshMetricsCache(cfg, result, { kind: 'cert' });
    } else if (taskName === 'audit') {
      await metricsApi.refreshMetricsCache(cfg, result, { kind: 'audit' });
    }
  } catch (error) {
    console.warn(
      `metrics 刷新失败（${taskName}）: ${(error && error.message) || String(error)}`,
    );
  }
}

async function runOnce(taskName) {
  if (!TASKS.includes(taskName)) {
    throw new Error(`未知任务: ${taskName}`);
  }
  if (inFlight[taskName]) {
    // 单飞：任务执行中重入直接跳过，不改变任务状态
    return { skipped: true, reason: 'running', summary: '任务正在执行中，已跳过重入' };
  }
  inFlight[taskName] = true;
  const task = state.tasks[taskName];
  try {
    const result = await TASK_HANDLERS[taskName]();
    task.lastRunAt = new Date().toISOString();
    const skipped = !!(result && result.skipped);
    task.lastStatus = skipped ? 'skipped' : 'ok';
    task.lastError = '';
    task.lastSummary = summarizeResult(taskName, result);
    if (taskName === 'audit') {
      task.issuesByLevel =
        result &&
        result.issuesByLevel &&
        typeof result.issuesByLevel === 'object' &&
        !Array.isArray(result.issuesByLevel)
          ? { ...result.issuesByLevel }
          : {};
    }
    consecutiveErrors[taskName] = 0;
    persistState();
    if (!skipped) {
      await refreshMetricsAfterTask(taskName, result);
    }
    return result;
  } catch (error) {
    const message = (error && error.message) || String(error);
    task.lastRunAt = new Date().toISOString();
    task.lastStatus = 'error';
    task.lastError = message;
    task.lastSummary = '';
    consecutiveErrors[taskName] += 1;
    persistState();
    throw error;
  } finally {
    inFlight[taskName] = false;
  }
}

function scheduleTask(name, delayMs) {
  if (!state.running) return;
  if (timers[name]) {
    clearTimeout(timers[name]);
    timers[name] = null;
  }
  const timer = setTimeout(() => {
    timers[name] = null;
    tick(name).catch((error) => {
      console.error(`后台巡检 ${name} 调度异常:`, (error && error.message) || String(error));
    });
  }, Math.max(0, delayMs));
  // 后台定时器不阻止进程退出（测试/工具进程不会因残留调度挂起；HTTP 服务本身保持进程存活）
  if (timer && typeof timer.unref === 'function') timer.unref();
  timers[name] = timer;
}

function nextDelayAfterError(name, intervalMs) {
  const count = Math.max(1, consecutiveErrors[name] || 1);
  return Math.min(intervalMs * Math.pow(2, count), MAX_BACKOFF_MS);
}

function initialDelay(intervalMs) {
  const jitterCap = Math.min(intervalMs * 0.1, MAX_JITTER_MS);
  const jitter = Math.floor(Math.random() * (jitterCap + 1));
  return intervalMs + jitter;
}

function recordTickError(name, error, fallbackMs) {
  const task = state.tasks[name];
  task.lastRunAt = new Date().toISOString();
  task.lastStatus = 'error';
  task.lastError = (error && error.message) || String(error);
  task.lastSummary = '';
  consecutiveErrors[name] += 1;
  persistState();
  scheduleTask(name, nextDelayAfterError(name, fallbackMs));
}

async function tick(name) {
  if (!state.running) return;
  let cfg;
  try {
    cfg = config.readConfig();
  } catch (error) {
    const fallbackMs = (state.tasks[name].intervalSec || DEFAULT_SCHEDULER[INTERVAL_KEYS[name]]) * 1000;
    recordTickError(name, error, fallbackMs);
    return;
  }
  const schedulerCfg =
    cfg && cfg.scheduler && typeof cfg.scheduler === 'object' ? cfg.scheduler : {};
  const intervalSec = clampIntervalSec(name, schedulerCfg[INTERVAL_KEYS[name]]);
  state.tasks[name].intervalSec = intervalSec;
  const intervalMs = intervalSec * 1000;

  if (schedulerCfg.enabled === false) {
    // 跳过执行但仍按间隔重排；getState 可通过 enabled=false / lastStatus='skipped' 观察
    state.enabled = false;
    state.tasks[name].lastStatus = 'skipped';
    state.tasks[name].lastError = '';
    state.tasks[name].lastSummary = '调度已禁用，跳过执行';
    persistState();
    scheduleTask(name, intervalMs);
    return;
  }
  state.enabled = true;

  if (inFlight[name]) {
    // 单飞：上一轮尚未结束，跳过本轮并按间隔重排
    scheduleTask(name, intervalMs);
    return;
  }

  let failed = false;
  try {
    await runOnce(name);
  } catch {
    failed = true;
  }
  if (!state.running) return;

  // 执行期间可能被 PATCH 修改间隔/开关：重新读取最新配置计算下一轮延迟
  let nextIntervalMs = intervalMs;
  try {
    const latest = config.readConfig();
    const latestSched =
      latest && latest.scheduler && typeof latest.scheduler === 'object' ? latest.scheduler : {};
    const latestSec = clampIntervalSec(name, latestSched[INTERVAL_KEYS[name]]);
    state.tasks[name].intervalSec = latestSec;
    nextIntervalMs = latestSec * 1000;
    state.enabled = latestSched.enabled !== false;
  } catch {
    // 重读失败沿用本轮间隔
  }
  const delay = failed ? nextDelayAfterError(name, nextIntervalMs) : nextIntervalMs;
  scheduleTask(name, delay);
}

function getState() {
  const tasks = {};
  for (const name of TASKS) {
    const task = state.tasks[name];
    tasks[name] = {
      intervalSec: task.intervalSec,
      lastRunAt: task.lastRunAt,
      lastStatus: task.lastStatus,
      lastError: task.lastError,
      lastSummary: task.lastSummary,
    };
    if (
      name === 'audit' &&
      task.issuesByLevel &&
      typeof task.issuesByLevel === 'object' &&
      !Array.isArray(task.issuesByLevel)
    ) {
      tasks[name].issuesByLevel = { ...task.issuesByLevel };
    }
  }
  return {
    running: state.running,
    disabled: state.disabled,
    disabledReason: state.disabledReason,
    enabled: state.enabled,
    tasks,
  };
}

function start() {
  if (state.running) return getState();
  if (process.env.EDGELINK_SCHEDULER === '0') {
    state.running = false;
    state.disabled = true;
    state.disabledReason = '环境变量 EDGELINK_SCHEDULER=0，后台巡检不启动';
    state.enabled = false;
    return getState();
  }
  let cfg;
  try {
    cfg = config.readConfig();
  } catch (error) {
    state.running = false;
    state.disabled = true;
    state.disabledReason = `配置读取失败：${(error && error.message) || String(error)}`;
    state.enabled = false;
    return getState();
  }
  const sched =
    cfg && cfg.scheduler && typeof cfg.scheduler === 'object' ? cfg.scheduler : DEFAULT_SCHEDULER;
  for (const name of TASKS) {
    state.tasks[name].intervalSec = clampIntervalSec(name, sched[INTERVAL_KEYS[name]]);
  }
  if (sched.enabled === false) {
    state.running = false;
    state.disabled = true;
    state.disabledReason = '配置已禁用（scheduler.enabled=false）';
    state.enabled = false;
    return getState();
  }

  state.running = true;
  state.disabled = false;
  state.disabledReason = '';
  state.enabled = true;
  for (const name of TASKS) {
    if (timers[name]) {
      clearTimeout(timers[name]);
      timers[name] = null;
    }
    consecutiveErrors[name] = 0;
    const intervalMs = state.tasks[name].intervalSec * 1000;
    scheduleTask(name, initialDelay(intervalMs));
  }

  // 启动恢复：上次进程退出前处于 building 的应用重新进入连通性轮询
  const apps = Array.isArray(cfg.apps) ? cfg.apps : [];
  for (const app of apps) {
    if (!app || !app.id) continue;
    if (app.status !== 'building') continue;
    if (!app.prefix) continue;
    if (app.esaEnabled === false) continue;
    if (health.liveCheckState.has(app.id)) continue;
    try {
      health.scheduleLiveCheck(app.id);
    } catch (error) {
      logsApi.pushServerLog(
        '后台巡检',
        'error',
        `启动恢复 ${app.id} 失败：${(error && error.message) || String(error)}`,
      );
    }
  }
  return getState();
}

function stop() {
  for (const name of TASKS) {
    if (timers[name]) {
      clearTimeout(timers[name]);
      timers[name] = null;
    }
  }
  state.running = false;
  return getState();
}

function isRunning() {
  return state.running;
}

// 仅供测试：清空调度器计时器与内存状态（避免残留 timer 影响其他用例）
function _resetForTests() {
  for (const name of TASKS) {
    if (timers[name]) clearTimeout(timers[name]);
    timers[name] = null;
    inFlight[name] = false;
    consecutiveErrors[name] = 0;
    state.tasks[name] = makeTaskState(name);
  }
  state.running = false;
  state.disabled = false;
  state.disabledReason = '';
  state.enabled = true;
  lastHealAt.clear();
  for (const key of Object.keys(failCounts)) delete failCounts[key];
  try {
    fs.unlinkSync(STATE_FILE);
  } catch {
    // 状态文件不存在忽略
  }
  // 指标缓存由巡检结果派生：测试重置状态时一并清理，避免跨用例读到旧快照
  try {
    fs.unlinkSync(metricsApi.METRICS_CACHE_FILE);
  } catch {
    // 指标缓存不存在忽略
  }
  if (typeof metricsApi._resetMetricsInFlightForTests === 'function') {
    metricsApi._resetMetricsInFlightForTests();
  }
}

loadPersistedState();

module.exports = {
  STATE_FILE,
  start,
  stop,
  getState,
  runOnce,
  isRunning,
  _resetForTests,
};
