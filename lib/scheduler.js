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
const alertsApi = require('./alerts');
const { syncAlert, reconcileAppFailureAlerts } = alertsApi;
const metricsApi = require('./metrics');
const backupApi = require('./backup');
const backupRemote = require('./backup-remote');

const { CONFIG_PATH } = config;
const DATA_DIR = path.dirname(CONFIG_PATH);
const STATE_FILE = path.join(DATA_DIR, 'scheduler-state.json');
const BACKUP_DIR = backupApi.BACKUP_DIR;

const TASKS = ['health', 'audit', 'cert', 'backup'];
const INTERVAL_KEYS = {
  health: 'healthIntervalSec',
  audit: 'auditIntervalSec',
  cert: 'certIntervalSec',
  backup: 'backupIntervalSec',
};
const INTERVAL_RANGES = {
  health: { min: 30, max: 3600 },
  audit: { min: 60, max: 86400 },
  cert: { min: 300, max: 604800 },
  // 0 关闭自动备份；非零 300~2592000
  backup: { min: 300, max: 2592000, allowZero: true },
};
const DEFAULT_SCHEDULER = { ...config.defaultConfig().scheduler };
const MAX_BACKOFF_MS = 600000;
const MAX_JITTER_MS = 5000;
const AUTO_BACKUP_KEEP_MIN = 1;
const AUTO_BACKUP_KEEP_MAX = 50;
const AUTO_BACKUP_KEEP_DEFAULT = 7;

const timers = { health: null, audit: null, cert: null, backup: null };
const inFlight = { health: false, audit: false, cert: false, backup: false };
// 在途任务 Promise 集合：供 stopAndWait 优雅退出时等待（含 tick 与手动 runOnce）
const pendingWork = new Set();
const consecutiveErrors = { health: 0, audit: 0, cert: 0, backup: 0 };
// 自愈冷却：issue.key -> 最近一次尝试修复的时间戳（毫秒）
const lastHealAt = new Map();
// 健康探测连续失败计数：appId -> 连续失败次数（重启归零；用于 failThreshold 告警评估）
const failCounts = Object.create(null);

function makeTaskState(name) {
  const base = {
    intervalSec: DEFAULT_SCHEDULER[INTERVAL_KEYS[name]],
    lastRunAt: '',
    lastStatus: '',
    lastError: '',
    lastSummary: '',
    // 仅 audit 任务使用：最近一次巡检按 level 分组的问题数（供指标读取）
    issuesByLevel: null,
  };
  if (name === 'backup') {
    base.lastFile = '';
    base.lastUploaded = false;
    base.lastRemoteError = '';
    base.lastEncrypted = false;
  }
  return base;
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
    backup: makeTaskState('backup'),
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
      if (item && typeof item.lastStatus === 'string' && item.lastStatus) {
        state.tasks[name].lastStatus = item.lastStatus;
      }
      if (name === 'audit' &&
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
      if (name === 'backup' && item && typeof item === 'object') {
        if (typeof item.lastError === 'string') state.tasks.backup.lastError = item.lastError;
        if (typeof item.lastSummary === 'string') state.tasks.backup.lastSummary = item.lastSummary;
        if (typeof item.lastFile === 'string') state.tasks.backup.lastFile = item.lastFile;
        if (typeof item.lastRemoteError === 'string') state.tasks.backup.lastRemoteError = item.lastRemoteError;
        state.tasks.backup.lastUploaded = item.lastUploaded === true;
        state.tasks.backup.lastEncrypted = item.lastEncrypted === true;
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
      if (state.tasks[name].lastStatus) {
        entry.lastStatus = state.tasks[name].lastStatus;
      }
      if (
        name === 'audit' &&
        state.tasks[name].issuesByLevel &&
        typeof state.tasks[name].issuesByLevel === 'object'
      ) {
        entry.issuesByLevel = { ...state.tasks[name].issuesByLevel };
      }
      if (name === 'backup') {
        if (state.tasks[name].lastError) entry.lastError = state.tasks[name].lastError;
        if (state.tasks[name].lastSummary) entry.lastSummary = state.tasks[name].lastSummary;
        entry.lastFile = state.tasks[name].lastFile || '';
        entry.lastUploaded = state.tasks[name].lastUploaded === true;
        if (state.tasks[name].lastRemoteError) entry.lastRemoteError = state.tasks[name].lastRemoteError;
        entry.lastEncrypted = state.tasks[name].lastEncrypted === true;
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
  if (!range) return Number.isFinite(value) ? value : 0;
  if (range.allowZero === true && value === 0) return 0;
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
  if (name === 'backup') {
    if (!result || typeof result !== 'object') return '自动备份完成';
    if (typeof result.summary === 'string' && result.summary) return result.summary;
    if (result.file) {
      return result.uploaded
        ? `自动备份完成并上传远端：${result.file}`
        : `自动备份完成：${result.file}`;
    }
    return result.failed ? '自动备份失败' : '自动备份完成';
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

  // 任务末尾对账：清理已删除/已关闭探测应用的连续失败计数，并恢复无对应探测应用的残留 app_failure 告警
  const probedIds = new Set(results.map((result) => String(result.id)));
  for (const id of Object.keys(failCounts)) {
    if (!probedIds.has(id)) delete failCounts[id];
  }
  reconcileAppFailureAlerts(cfg, { now: Date.parse(checkedAt) || Date.now(), probeOnly: true });

  // 未恢复告警重复提醒/升级扫描：每轮健康巡检执行一次；失败只记录日志，绝不影响巡检任务结果
  try {
    if (typeof alertsApi.sweepActiveAlerts === 'function') {
      const swept = await alertsApi.sweepActiveAlerts({
        now: Date.parse(checkedAt) || Date.now(),
      });
      if (swept && (swept.reminders > 0 || swept.escalations > 0)) {
        logsApi.pushServerLog(
          '告警提醒',
          'ok',
          `重复提醒 ${swept.reminders || 0} 条，升级通知 ${swept.escalations || 0} 条`,
        );
      }
    }
  } catch (error) {
    console.warn(`告警提醒扫描失败（health）: ${(error && error.message) || String(error)}`);
  }

  const summary = { apps: results.length, ok, failed };
  // 非枚举附带原始探测结果与检查时间：保持既有返回形状兼容，同时供指标缓存刷新使用
  Object.defineProperty(summary, 'healthResults', { value: results, enumerable: false });
  Object.defineProperty(summary, 'checkedAt', { value: checkedAt, enumerable: false });
  return summary;
}

// 自愈 issue 生成时的应用/配置关键字段签名：锁内复核应用仍存在且关键字段未变，
// 避免远程读取 await 期间应用被删除或改 prefix/域名后仍按旧快照重建远端资源。
function healAppSignature(app, cfg) {
  return JSON.stringify({
    prefix: String(app.prefix || ''),
    customDomain: String(app.customDomain || ''),
    externalDomain: String(app.externalDomain || ''),
    originDomain: String(app.originDomain || ''),
    originHostHeader: String(app.originHostHeader || ''),
    target: String(app.target || ''),
    pathPrefix: String(app.pathPrefix || ''),
    webAuth: app.webAuth === true,
    esaEnabled: app.esaEnabled !== false,
    luckyEnabled: app.luckyEnabled !== false,
    rootDomain: normalize.normalizeDomain(cfg?.esa?.rootDomain || ''),
    siteId: String(cfg?.esa?.siteId ?? ''),
  });
}

function pushAuditIssue(issues, app, kind, message, cfg) {
  const issue = {
    key: `${kind}:${app.id}`,
    appId: app.id,
    prefix: app.prefix || '',
    kind,
    message,
    fixable: true,
    level: 'error',
  };
  // 非枚举保存生成 issue 时的关键字段快照，不影响 issue 既有对外形状
  Object.defineProperty(issue, 'appSnapshot', {
    value: healAppSignature(app, cfg),
    enumerable: false,
  });
  issues.push(issue);
}

async function runAutoHeal(cfg, apps, issues, errors) {
  const initialSched = cfg.scheduler && typeof cfg.scheduler === 'object' ? cfg.scheduler : {};
  if (initialSched.autoHeal !== true || issues.length === 0) return 0;
  // 整个修复阶段持部署互斥锁：与并发部署/应用删除/远端规则改写串行化；
  // withDeployLock 基于 AsyncLocalStorage 可重入，内部 applyLucky/enableEsaDomain 不会死锁。
  return deployApi.withDeployLock(async () => {
    const entryCfg = config.readConfig();
    const sched = entryCfg.scheduler && typeof entryCfg.scheduler === 'object' ? entryCfg.scheduler : {};
    if (sched.autoHeal !== true) return 0;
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
      // 每个 issue 前重新读取最新配置：覆盖锁外读取的旧快照，也能捕获仅持配置锁完成的 PATCH 写盘
      const currentCfg = config.readConfig();
      const currentApps = Array.isArray(currentCfg.apps) ? currentCfg.apps : [];
      const app = currentApps.find((item) => String(item.id) === String(issue.appId));
      if (!app) {
        // 应用已被并发删除：跳过，不得按旧快照重建 Lucky 子规则/ESA 域名/DDNS 记录
        logsApi.pushServerLog('自动自愈', 'warn', `跳过 ${issue.key}：应用 ${issue.appId} 已删除`);
        continue;
      }
      const oldApp = (apps || []).find((item) => item && String(item.id) === String(issue.appId));
      const expectedSignature =
        typeof issue.appSnapshot === 'string' ? issue.appSnapshot : healAppSignature(oldApp || app, cfg);
      if (healAppSignature(app, currentCfg) !== expectedSignature) {
        logsApi.pushServerLog('自动自愈', 'warn', `跳过 ${issue.key}：应用配置已变更，等待下轮巡检`);
        continue;
      }

      // 首条修复前保存配置快照，便于整体回滚（使用锁内最新配置）
      if (!snapshotSaved) {
        snapshotSaved = true;
        const snapFile = snapshots.saveSnapshot(currentCfg, '自动自愈前');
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
          await deployApi.applyLucky(currentCfg, logs, app.id);
          success = true;
        } else if (issue.kind === 'esa-missing' || issue.kind === 'cname-mismatch') {
          const cdn = normalize.cdnDomainOf(app, currentCfg).toLowerCase();
          const nas = normalize.nasDomainOf(app, currentCfg);
          const result = await deployApi.enableEsaDomain(currentCfg, cdn, nas, ddnsApi.ddnsRemarkForApp(app));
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
            const client = esaApi.getEsaClient(currentCfg.esa);
            const list = await esaApi.esaListDomains(client, currentCfg.esa.siteId);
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
              const root = normalize.normalizeDomain(currentCfg.esa?.rootDomain || '');
              const customRaw = String(app.customDomain || '').trim();
              let siteRoot = '';
              let cnameSub = '';
              if (customRaw) {
                if (normalize.isCustomDomainManaged(app, currentCfg)) {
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
                  const { tasks, baseUrl, token } = await ddnsApi.getLuckyDdnsTasksWithSession(currentCfg);
                  // 只补全包含本应用 CNAME 的任务（无关任务明细读取失败不拖累后置校验）；
                  // list 端点记录不含内容字段，按 Key 从任务明细补全后再校验 CNAME 内容（复用 list 登录会话）
                  const cnameSubLc = String(cnameSub).toLowerCase();
                  const siteRootLc = String(siteRoot).toLowerCase();
                  const relevantTasks = (Array.isArray(tasks) ? tasks : []).filter((task) =>
                    (Array.isArray(task?.Records) ? task.Records : []).some((record) => {
                      const d = ddnsApi.readRecordDetail(record);
                      return d.type === 'CNAME' && d.subDomainName === cnameSubLc && d.domainName === siteRootLc;
                    }),
                  );
                  const hydratedTasks = await ddnsApi.hydrateDdnsTasks(currentCfg, relevantTasks, {
                    session: { baseUrl, token },
                  });
                  const records = (Array.isArray(hydratedTasks) ? hydratedTasks : []).flatMap((task) =>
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
        target: { appId: issue.appId, prefix: app.prefix || issue.prefix || '' },
        status: success ? 'ok' : partial ? 'partial' : 'failed',
        durationMs: Date.now() - startedAt,
        summary: `${issue.kind}：${issue.message}`,
        steps: logs,
      });

      if (success) healed += 1;
      else errors.push(`${issue.key}：${failMessage}`);
    }
    return healed;
  });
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
        pushAuditIssue(issues, app, 'lucky-missing', `Lucky 缺少 ${label}（${native}）的托管子规则 ${key}`, cfg);
      } else if (proxy.Enable === false) {
        pushAuditIssue(issues, app, 'lucky-disabled', `Lucky 托管子规则 ${key} 已禁用（${label}）`, cfg);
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
          pushAuditIssue(issues, app, 'esa-missing', `ESA 缺少加速域名 ${cdn}（${label}）`, cfg);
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
            cfg,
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

function autoBackupTimestamp(date = new Date()) {
  const iso = date.toISOString();
  const day = iso.slice(0, 10).replace(/-/g, '');
  const time = iso.slice(11, 19).replace(/:/g, '');
  return `${day}-${time}`;
}

// 选择不与现有文件冲突的 auto-YYYYMMDD-HHmmss(.json)；同一秒内多次执行追加序号
function chooseAutoBackupName() {
  const stamp = autoBackupTimestamp();
  let name = `auto-${stamp}.json`;
  let index = 1;
  while (fs.existsSync(path.join(BACKUP_DIR, name)) && index < 10000) {
    name = `auto-${stamp}-${index}.json`;
    index += 1;
  }
  return name;
}

// 原子写入自动备份文件：临时文件 → rename，权限 0600（Windows best-effort）
function writeAutoBackupAtomic(file, content) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodBestEffort(dir, 0o700);
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    chmodBestEffort(tmp, 0o600);
    fs.renameSync(tmp, file);
    chmodBestEffort(file, 0o600);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // 临时文件可能未创建
    }
    throw error;
  }
}

// 仅清理 auto-*.json：按 mtime 降序保留最新 keepCopies 个；用户手动备份永不动
function pruneAutoBackups(keepCopies, protectName) {
  const keepRaw = Number(keepCopies);
  const keep = Number.isFinite(keepRaw)
    ? Math.min(AUTO_BACKUP_KEEP_MAX, Math.max(AUTO_BACKUP_KEEP_MIN, Math.floor(keepRaw)))
    : AUTO_BACKUP_KEEP_DEFAULT;
  let entries;
  try {
    entries = fs.readdirSync(BACKUP_DIR)
      .filter((name) => /^auto-.*\.json$/.test(name))
      .map((name) => {
        const file = path.join(BACKUP_DIR, name);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(file).mtimeMs;
        } catch {
          mtimeMs = 0;
        }
        return { name, file, mtimeMs };
      });
  } catch {
    return [];
  }
  entries.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    if (a.name === b.name) return 0;
    return a.name < b.name ? 1 : -1;
  });
  // 本轮刚写入的文件必须保留（防止系统时间漂移导致新文件被误删）
  if (protectName) {
    const index = entries.findIndex((item) => item.name === protectName);
    if (index >= keep) {
      const [target] = entries.splice(index, 1);
      entries.unshift(target);
    }
  }
  const removed = [];
  for (const item of entries.slice(keep)) {
    try {
      fs.rmSync(item.file, { force: true });
      removed.push(item.name);
    } catch {
      // 单个旧文件删除失败不阻断备份流程
    }
  }
  return removed;
}

async function emitBackupFailed(file, errorMessage) {
  const detail = String(errorMessage || '未知错误').slice(0, 300);
  const message = file
    ? `自动备份 ${file} 已保存，但远端上传失败：${detail}`
    : `自动备份失败：${detail}`;
  try {
    await notify.emit('backup_failed', {
      title: '自动备份失败',
      message,
      target: 'backup',
      level: 'error',
      key: 'backup_failed',
    });
  } catch {
    // 通知失败不得覆盖备份任务的真实结果
  }
}

// 定时/手动自动备份：
// 1) 读取 config.backup，按需使用 EDGELINK_BACKUP_PASSPHRASE 加密（口令绝不落盘/落日志）；
// 2) 原子写入 data/backups/auto-YYYYMMDD-HHmmss.json；
// 3) remote.enabled 时必须远端上传成功才执行保留清理；上传失败不删除任何旧自动备份，
//    任务标记为 partial（失败），并通过 backup_failed 通知。
async function taskBackup() {
  const startedAt = Date.now();
  let file = '';
  let content = '';
  let encrypt = false;
  try {
    const cfg = config.readConfig();
    const backupCfg = cfg && cfg.backup && typeof cfg.backup === 'object' ? cfg.backup : {};
    const keepRaw = Number(backupCfg.keepCopies);
    const keepCopies = Number.isFinite(keepRaw)
      ? Math.min(AUTO_BACKUP_KEEP_MAX, Math.max(AUTO_BACKUP_KEEP_MIN, Math.floor(keepRaw)))
      : AUTO_BACKUP_KEEP_DEFAULT;
    encrypt = backupCfg.encrypt === true;
    const remoteCfg =
      backupCfg.remote && typeof backupCfg.remote === 'object' ? backupCfg.remote : {};
    const remoteEnabled = remoteCfg.enabled === true;
    const passphrase =
      typeof process.env.EDGELINK_BACKUP_PASSPHRASE === 'string'
        ? process.env.EDGELINK_BACKUP_PASSPHRASE
        : '';
    if (encrypt && passphrase.trim() === '') {
      throw new Error('自动备份加密已开启，但未设置环境变量 EDGELINK_BACKUP_PASSPHRASE');
    }

    // 备份间复用现有收集/构建/加密逻辑，确保与手动导出格式一致
    const data = backupApi.collectBackupData();
    const bundle = backupApi.buildBundle(data);
    content = JSON.stringify(encrypt ? backupApi.encryptBundle(bundle, passphrase) : bundle);

    fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
    chmodBestEffort(BACKUP_DIR, 0o700);
    file = chooseAutoBackupName();
    const fullPath = path.join(BACKUP_DIR, file);
    writeAutoBackupAtomic(fullPath, content);
    const stat = fs.statSync(fullPath);
    const size = stat.size;
    const mtime = stat.mtime.toISOString();

    let uploaded = false;
    let remoteError = '';
    if (remoteEnabled) {
      try {
        await backupRemote.uploadBackup(remoteCfg, content, file, {
          allowPrivate: remoteCfg.allowPrivateTargets === true,
        });
        uploaded = true;
      } catch (error) {
        remoteError = (error && error.message) || String(error);
      }
    }

    // 仅本地成功（未启用远端）或远端上传成功后，才清理超出保留数的旧自动备份
    let removed = [];
    if (!remoteEnabled || uploaded) {
      removed = pruneAutoBackups(keepCopies, file);
    }

    if (remoteEnabled && !uploaded) {
      const errorText = remoteError || '远端上传失败';
      const summary = `自动备份 ${file} 已保存，但远端上传失败：${errorText}`.slice(0, 500);
      oplog.appendOperation({
        action: 'backup_auto',
        target: '',
        status: 'failed',
        durationMs: Date.now() - startedAt,
        summary,
        steps: [{ step: '远端上传', status: 'failed', detail: errorText.slice(0, 300) }],
      });
      logsApi.pushServerLog('自动备份', 'error', summary);
      await emitBackupFailed(file, errorText);
      return {
        status: 'partial',
        failed: true,
        error: errorText,
        summary: `自动备份已保存（远端上传失败）：${file}`,
        file,
        size,
        mtime,
        encrypted: encrypt,
        uploaded: false,
        remoteError: errorText,
        keepCopies,
        pruned: false,
      };
    }

    const summary = uploaded
      ? `自动备份完成并上传远端：${file}`
      : `自动备份完成：${file}`;
    oplog.appendOperation({
      action: 'backup_auto',
      target: '',
      status: 'ok',
      durationMs: Date.now() - startedAt,
      summary,
      steps: [],
    });
    logsApi.pushServerLog('自动备份', 'ok', summary);
    return {
      status: 'ok',
      file,
      size,
      mtime,
      encrypted: encrypt,
      uploaded,
      remoteError: '',
      keepCopies,
      removed,
      summary,
    };
  } catch (error) {
    const message = (error && error.message) || String(error);
    const summary = `自动备份失败：${message}`.slice(0, 500);
    oplog.appendOperation({
      action: 'backup_auto',
      target: '',
      status: 'failed',
      durationMs: Date.now() - startedAt,
      summary,
      steps: [],
    });
    logsApi.pushServerLog('自动备份', 'error', summary);
    await emitBackupFailed('', message);
    throw error;
  }
}

const TASK_HANDLERS = {
  health: taskHealth,
  audit: taskAudit,
  cert: taskCert,
  backup: taskBackup,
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

function trackWork(promise) {
  if (!promise || typeof promise.then !== 'function') return promise;
  pendingWork.add(promise);
  const remove = () => pendingWork.delete(promise);
  promise.then(remove, remove);
  return promise;
}

function runOnce(taskName) {
  if (!TASKS.includes(taskName)) {
    return Promise.reject(new Error(`未知任务: ${taskName}`));
  }
  if (inFlight[taskName]) {
    // 单飞：任务执行中重入直接跳过，不改变任务状态
    return Promise.resolve({ skipped: true, reason: 'running', summary: '任务正在执行中，已跳过重入' });
  }
  inFlight[taskName] = true;
  return trackWork(executeRunOnce(taskName));
}

async function executeRunOnce(taskName) {
  const task = state.tasks[taskName];
  try {
    const result = await TASK_HANDLERS[taskName]();
    task.lastRunAt = new Date().toISOString();
    const skipped = !!(result && result.skipped);
    // 自动备份远端上传失败属于“本地已成功、远端失败”的部分成功，单独标记 partial
    const partial = !skipped && !!(result && result.failed === true);
    task.lastStatus = skipped
      ? 'skipped'
      : partial
        ? (result.status === 'failed' ? 'failed' : 'partial')
        : 'ok';
    task.lastError = partial ? String((result && result.error) || '远端上传失败') : '';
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
    if (taskName === 'backup' && result && typeof result === 'object') {
      task.lastFile = typeof result.file === 'string' ? result.file : '';
      task.lastUploaded = result.uploaded === true;
      task.lastRemoteError = result.remoteError ? String(result.remoteError) : '';
      task.lastEncrypted = result.encrypted === true;
    }
    consecutiveErrors[taskName] = partial ? (consecutiveErrors[taskName] || 0) + 1 : 0;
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
    if (taskName === 'backup') {
      task.lastFile = '';
      task.lastUploaded = false;
      task.lastRemoteError = message;
      task.lastEncrypted = false;
    }
    consecutiveErrors[taskName] += 1;
    persistState();
    throw error;
  } finally {
    inFlight[taskName] = false;
  }
}

// Node setTimeout 最大安全延迟为 2^31-1 毫秒（约 24.85 天）；超出时分段等待，避免溢出后 1ms 立即触发
const MAX_TIMER_DELAY_MS = 2147483647;

function scheduleTask(name, delayMs) {
  if (!state.running) return;
  if (timers[name]) {
    clearTimeout(timers[name]);
    timers[name] = null;
  }
  let remaining = Math.max(0, Number(delayMs) || 0);
  const arm = () => {
    if (!state.running) return;
    const chunk = Math.min(remaining, MAX_TIMER_DELAY_MS);
    const timer = setTimeout(() => {
      timers[name] = null;
      remaining -= chunk;
      if (remaining > 0) {
        // 长间隔分段：本段仅等待，不执行任务
        arm();
        return;
      }
      const tickPromise = tick(name).catch((error) => {
        console.error(`后台巡检 ${name} 调度异常:`, (error && error.message) || String(error));
      });
      trackWork(tickPromise);
    }, chunk);
    // 后台定时器不阻止进程退出（测试/工具进程不会因残留调度挂起；HTTP 服务本身保持进程存活）
    if (timer && typeof timer.unref === 'function') timer.unref();
    timers[name] = timer;
  };
  arm();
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
    const fallbackSec = state.tasks[name].intervalSec || DEFAULT_SCHEDULER[INTERVAL_KEYS[name]];
    const fallbackMs = fallbackSec * 1000;
    if (!(fallbackMs > 0)) return;
    recordTickError(name, error, fallbackMs);
    return;
  }
  const schedulerCfg =
    cfg && cfg.scheduler && typeof cfg.scheduler === 'object' ? cfg.scheduler : {};
  const intervalSec = clampIntervalSec(name, schedulerCfg[INTERVAL_KEYS[name]]);
  state.tasks[name].intervalSec = intervalSec;
  const intervalMs = intervalSec * 1000;
  if (!(intervalSec > 0)) {
    // 0 表示关闭该任务调度（仅自动备份支持）：不执行、不重排
    if (timers[name]) {
      clearTimeout(timers[name]);
      timers[name] = null;
    }
    return;
  }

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
  let nextIntervalSec = intervalSec;
  try {
    const latest = config.readConfig();
    const latestSched =
      latest && latest.scheduler && typeof latest.scheduler === 'object' ? latest.scheduler : {};
    const latestSec = clampIntervalSec(name, latestSched[INTERVAL_KEYS[name]]);
    state.tasks[name].intervalSec = latestSec;
    nextIntervalSec = latestSec;
    nextIntervalMs = latestSec * 1000;
    state.enabled = latestSched.enabled !== false;
  } catch {
    // 重读失败沿用本轮间隔
  }
  // 执行期间间隔被改为 0（关闭）则不再调度下一轮
  if (!(nextIntervalSec > 0)) return;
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
    if (name === 'backup') {
      // 兼容前端/调用方读取 error 字段；同时保留 lastError
      tasks[name].error = task.lastError;
      tasks[name].lastFile = task.lastFile || '';
      tasks[name].lastUploaded = task.lastUploaded === true;
      tasks[name].lastRemoteError = task.lastRemoteError || '';
      tasks[name].lastEncrypted = task.lastEncrypted === true;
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
    // 环境变量禁用调度时仍同步一次间隔到状态，便于 PATCH 后读取 tasks.*.intervalSec
    try {
      const cfg = config.readConfig();
      const sched = cfg && cfg.scheduler && typeof cfg.scheduler === 'object' ? cfg.scheduler : DEFAULT_SCHEDULER;
      for (const name of TASKS) {
        state.tasks[name].intervalSec = clampIntervalSec(name, sched[INTERVAL_KEYS[name]]);
      }
    } catch {
      // 配置读取失败时保持现有状态
    }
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
    const intervalSec = state.tasks[name].intervalSec;
    // intervalSec=0 表示关闭该任务调度（自动备份），不创建定时器
    if (!(intervalSec > 0)) continue;
    scheduleTask(name, initialDelay(intervalSec * 1000));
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

// 优雅停止：先清理定时器，再等待在途 tick/runOnce 结束（或超时返回）。
// 返回 { ok, timedOut, pending }；不改变正在执行任务的收尾逻辑（其 finally 会清理 inFlight）。
async function stopAndWait(timeoutMs = 8000) {
  stop();
  const pending = Array.from(pendingWork);
  if (pending.length === 0) {
    return { ok: true, timedOut: false, pending: 0 };
  }
  const waitMs = Math.max(0, Number(timeoutMs) || 0);
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve('timeout'), waitMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  const settled = await Promise.race([
    Promise.allSettled(pending).then(() => 'done'),
    timeoutPromise,
  ]);
  if (timer) clearTimeout(timer);
  const remaining = pendingWork.size;
  return {
    ok: remaining === 0,
    timedOut: settled === 'timeout' && remaining > 0,
    pending: remaining,
  };
}

function isRunning() {
  return state.running;
}

// 删除应用/关闭探测时清理该应用的连续失败计数（避免残留计数导致重新加入后误触发阈值）
function resetFailCountsForApp(appId) {
  const key = String(appId);
  if (Object.prototype.hasOwnProperty.call(failCounts, key)) {
    delete failCounts[key];
    return true;
  }
  return false;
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
  pendingWork.clear();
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
  stopAndWait,
  getState,
  runOnce,
  isRunning,
  resetFailCountsForApp,
  _resetForTests,
};
