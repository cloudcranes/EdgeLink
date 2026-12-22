// 健康检查：连通性探测、状态机持久化、DoH 公网解析。
// 依赖：node:fs、node:path、./constants（HEALTH_H_MAX_POINTS / DOH_CACHE_TTL_MS）。
// 模块级单例：health-history Map、dohCache Map、dohInFlight Promise、liveCheckState Map。
//
// 包含路由不直接实现：路由 handler 由 routes/health.js 实现（在 Step 9 拆分）。
// 本文件提供 handler 调用的所有逻辑函数 + 状态。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { HEALTH_H_MAX_POINTS, DOH_CACHE_TTL_MS } = require('./constants');
const { CONFIG_PATH } = require('./config');

// 连通性自检历史持久化文件路径：跟随 CONFIG_PATH 所在目录（与 snapshots 一致），
// 便于 Docker /app/data 卷持久化，测试通过 LUCKY_ESA_CONFIG_PATH 隔离时不写仓库 data/。
const HEALTH_HISTORY_FILE = path.join(path.dirname(CONFIG_PATH), 'health-history.json');

// 模块级状态
const liveCheckState = new Map(); // appId -> { timer, attempts, lastUrl, lastError, lastCheckedAt, generation }
const liveCheckGeneration = new Map(); // appId -> 世代号：reset/clear 后让旧 tick 即便持有旧 state 也判定过期
const dohCache = new Map(); // key: rootDomain -> { at, payload }
let dohInFlight = null; // 去重并发请求：同一时刻只跑一次实际查询

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readHealthHistory() {
  let raw;
  try {
    raw = fs.readFileSync(HEALTH_HISTORY_FILE, 'utf8');
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      console.warn('health-history 读取失败:', error.message);
    }
    return { series: {} };
  }
  try {
    // 容忍 UTF-8 BOM（Windows 工具写入可能附加 EF BB BF，Node JSON.parse 会拒绝）
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const parsed = JSON.parse(raw);
    // 校验结构：必须是含 series 普通对象（非数组）的普通对象，避免 null/数组导致路由 500 或历史无法积累
    if (!isPlainObject(parsed) || !isPlainObject(parsed.series)) {
      throw new Error('结构无效（缺少 series 对象）');
    }
    return parsed;
  } catch (error) {
    // 文件存在但解析失败：告警并 best-effort 备份损坏现场（唯一名），避免静默丢数据
    console.warn('health-history 解析失败（已备份损坏文件）:', error.message);
    const timestamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, '');
    const rand = crypto.randomBytes(3).toString('hex');
    const backupPath = `${HEALTH_HISTORY_FILE}.corrupt-${timestamp}-${rand}`;
    let backedUp = false;
    try {
      fs.copyFileSync(HEALTH_HISTORY_FILE, backupPath);
      backedUp = true;
      try {
        fs.chmodSync(backupPath, 0o600);
      } catch {
        // 忽略：权限收紧失败不阻断（Windows 不支持 POSIX mode 位）
      }
    } catch {
      // 备份失败不阻断返回空历史
    }
    // 备份成功后重建有效空历史，避免后续读取反复备份同一损坏文件
    if (backedUp) writeHealthHistory({ series: {} });
    return { series: {} };
  }
}

function writeHealthHistory(data) {
  const dir = path.dirname(HEALTH_HISTORY_FILE);
  const tmp = `${HEALTH_HISTORY_FILE}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // 忽略：权限收紧失败不阻断写入
    }
    // 原子写：同目录临时文件 → rename 覆盖目标，避免写到一半损坏历史文件
    fs.writeFileSync(tmp, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, HEALTH_HISTORY_FILE);
    try {
      fs.chmodSync(HEALTH_HISTORY_FILE, 0o600);
    } catch {
      // 忽略：权限收紧失败不阻断写入
    }
  } catch (error) {
    console.error('health-history 写入失败:', error.message);
    try {
      fs.unlinkSync(tmp);
    } catch {
      // 临时文件可能未创建，忽略清理失败
    }
  }
}

// 进程内同步串行队列：appendHealthHistory 的读-改-写全程为同步 fs 调用，单线程事件循环下
// 本不会交错；若写入期间发生重入（如同步钩子/测试 mock 再次触发写入），通过队列把任务排队，
// 当前任务完成后按序执行，避免并发写丢点。任务异常在队列内捕获，绝不外抛为未处理拒绝。
// 保持 appendHealthHistory 同步完成写入语义（现有调用方同步调用后立即读文件断言）。
const historyWriteQueue = [];
let historyWriteBusy = false;

function runHistorySerialized(task) {
  if (historyWriteBusy) {
    historyWriteQueue.push(task);
    return;
  }
  historyWriteBusy = true;
  try {
    task();
    while (historyWriteQueue.length > 0) {
      const next = historyWriteQueue.shift();
      try {
        next();
      } catch (error) {
        console.error('health-history 串行写入失败:', (error && error.message) || String(error));
      }
    }
  } catch (error) {
    console.error('health-history 串行写入失败:', (error && error.message) || String(error));
  } finally {
    historyWriteBusy = false;
  }
}

function appendHealthHistory(results, checkedAt) {
  runHistorySerialized(() => {
    const data = readHealthHistory();
    if (!isPlainObject(data.series)) data.series = {};
    const stamp = Date.parse(checkedAt) || Date.now();
    for (const app of results) {
      for (const check of app.checks || []) {
        if (!check || typeof check.latency !== 'number') continue;
        const key = `${app.id}:${check.label}`;
        let series = data.series[key];
        // 丢弃非数组的 series 值并重建，避免对非法值调用 push 抛错导致样本永远无法积累
        if (!Array.isArray(series)) {
          series = [];
          data.series[key] = series;
        }
        series.push({ t: stamp, status: check.status || 0, latency: check.latency, ok: check.ok !== false });
        if (series.length > HEALTH_H_MAX_POINTS) {
          series.splice(0, series.length - HEALTH_H_MAX_POINTS);
        }
      }
    }
    writeHealthHistory(data);
  });
}

// 应用历史可用率统计：
// - 窗口：24h / 7d（毫秒）；样本按 t 升序后过滤 t >= now - windowMs；
// - 序列口径：优先 `${appId}:cdn`；不存在时取 `${appId}:` 前缀下窗口内样本最多的序列；
// - 旧样本缺 ok 时按 status > 0 推断；缺 latency（非有限数）不计入均值/P95，series 中输出 null；
// - 连续失败段合并：相邻失败样本时间间隔 <= FAILURE_GAP_MS（10 分钟）合并为同一段，
//   超过则断开；段内 error 取首个带 error 的失败样本；窗口末尾仍未恢复则 to 为 null。
const HISTORY_WINDOWS = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
};
const HISTORY_FAILURE_GAP_MS = 10 * 60 * 1000;

// 与前端 charts.classifySample / lib/metrics.resolveSampleOk 同口径：
// 显式 ok 优先（布尔、数值 0/1、字符串 true/false/1/0）；
// 缺省或无法解析时按状态码推断：status > 0 且 < 500 可达（正常），>=500 / 0 / 无效为失败。
function normalizeSampleOk(rawOk, rawStatus) {
  if (typeof rawOk === 'boolean') return rawOk;
  if (rawOk === 1 || rawOk === 0) return rawOk === 1;
  if (rawOk === 'true' || rawOk === '1') return true;
  if (rawOk === 'false' || rawOk === '0') return false;
  const status = Number(rawStatus);
  return Number.isFinite(status) && status > 0 && status < 500;
}

function summarizeAppHistory(seriesMap, appId, windowKey, nowMs) {
  const windowMs = HISTORY_WINDOWS[windowKey];
  const all = seriesMap && typeof seriesMap === 'object' ? seriesMap : {};
  const prefix = `${appId}:`;
  const appKeys = Object.keys(all).filter((key) => key.startsWith(prefix) && Array.isArray(all[key]));
  const cutoff = (Number.isFinite(nowMs) ? nowMs : Date.now()) - windowMs;

  // 候选序列：先按窗口过滤，再选择序列
  const candidates = appKeys.map((key) => {
    const samples = all[key]
      .filter((p) => p && typeof p === 'object' && Number.isFinite(Number(p.t)))
      .map((p) => ({
        t: Number(p.t),
        status: Number.isFinite(Number(p.status)) ? Number(p.status) : 0,
        latency: typeof p.latency === 'number' && Number.isFinite(p.latency) ? p.latency : null,
        ok: normalizeSampleOk(p.ok, p.status),
        error: typeof p.error === 'string' ? p.error : '',
      }))
      .filter((p) => p.t >= cutoff)
      .sort((a, b) => a.t - b.t);
    return { key, samples };
  });

  let chosen = candidates.find((c) => c.key === `${appId}:cdn`) || null;
  if (!chosen) {
    for (const c of candidates) {
      if (!chosen || c.samples.length > chosen.samples.length) chosen = c;
    }
  }
  const samples = chosen ? chosen.samples : [];

  if (samples.length === 0) {
    return {
      uptime: null,
      samples: 0,
      avgLatency: null,
      p95Latency: null,
      failures: [],
      series: [],
    };
  }

  const okCount = samples.filter((p) => p.ok).length;
  const uptime = Math.round((okCount / samples.length) * 10000) / 10000;
  const latencies = samples
    .map((p) => p.latency)
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);
  const round1 = (v) => Math.round(v * 10) / 10;
  const avgLatency = latencies.length > 0 ? round1(latencies.reduce((sum, v) => sum + v, 0) / latencies.length) : null;
  // 最近秩法（nearest-rank）P95：升序第 ceil(0.95 * n) 个样本
  const p95Latency = latencies.length > 0 ? round1(latencies[Math.max(0, Math.ceil(0.95 * latencies.length) - 1)]) : null;

  // 连续失败段合并
  const failures = [];
  let current = null;
  for (const p of samples) {
    if (!p.ok) {
      if (current && p.t - current.to <= HISTORY_FAILURE_GAP_MS) {
        current.to = p.t;
        if (!current.error && p.error) current.error = p.error;
      } else {
        current = { from: p.t, to: p.t, error: p.error || '' };
        failures.push(current);
      }
    } else {
      current = null;
    }
  }
  // 最后一段未恢复（窗口内最后一个样本仍失败）：to 置 null 表示持续中
  const lastSample = samples[samples.length - 1];
  if (current && !lastSample.ok) {
    current.to = null;
  }
  const failuresOut = failures.map((f) => {
    const out = { from: f.from, to: f.to };
    if (f.error) out.error = f.error;
    return out;
  });

  return {
    uptime,
    samples: samples.length,
    avgLatency,
    p95Latency,
    failures: failuresOut,
    series: samples.map((p) => ({ t: p.t, ok: p.ok, status: p.status, latency: p.latency })),
  };
}

// 简单 HEAD/GET 探测：仅看连通性 + 延迟 + 状态码，不解析 body
// 判定口径：拿到 HTTP 响应即说明 DNS→ESA→回源→上游链路可达，4xx（401/403 鉴权、404 根路径等）
// 说明上游正常响应，视为可达；5xx（502/503/504 等网关/上游错误）与网络错误才算失败。
// 部分 CDN 对 HEAD 请求返回 4xx（尤其根路径），故 HEAD 未达可判定状态时回落 GET 再判。
async function probeUrl(url, timeoutMs = 8000) {
  const startedAt = Date.now();
  const timeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 8000;
  const reachable = (status) => status < 500;
  try {
    const response = await fetch(url, {
      method: 'HEAD',
      signal: AbortSignal.timeout(timeout),
      redirect: 'follow',
    });
    if (reachable(response.status)) {
      return { ok: true, status: response.status, latency: Date.now() - startedAt };
    }
    // HEAD 5xx：不直接判失败，回落 GET 再判
  } catch {
    // HEAD 网络错误：回落 GET
  }
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(timeout),
      redirect: 'follow',
    });
    const ok = reachable(response.status);
    return {
      ok,
      status: response.status,
      ...(ok ? {} : { error: `HTTP ${response.status}` }),
      latency: Date.now() - startedAt,
    };
  } catch (error2) {
    // 把 Node fetch 的 TypeError（fetch failed / ENOTFOUND / ECONNREFUSED 等）翻译成可读提示
    const cause = error2.cause;
    let msg;
    if (cause?.code === 'ENOTFOUND') {
      msg = `DNS 未解析：${new URL(url).host}（检查 ESA 加速域名是否已配置 CNAME）`;
    } else if (cause?.code === 'ECONNREFUSED') {
      msg = `连接被拒绝：${new URL(url).host}`;
    } else if (error2.name === 'AbortError' || error2.name === 'TimeoutError') {
      msg = `探测超时（>${Math.round(timeout / 1000)}s）：${new URL(url).host}`;
    } else {
      msg = `探测失败：${cause?.code || error2.message || String(error2)}`;
    }
    return { ok: false, error: msg, latency: Date.now() - startedAt };
  }
}

async function dohLookup(name, type) {
  // Cloudflare DoH（1.1.1.1）—— 改用其 JSON API
  // 与 Google dns.google 协议兼容，Status 字段语义相同
  const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, {
    headers: { Accept: 'application/dns-json' },
    signal: AbortSignal.timeout(2000),
  });
  const j = await r.json();
  // Status: 0 NOERROR w/ Answer, 3 NOERROR no data, 4 NXDOMAIN, etc.
  if (!j || !Array.isArray(j.Answer) || j.Answer.length === 0) return false;
  return true;
}

// 应用 CDN 探测 URL：Lucky 自引用应用（prefix==='lucky'）的根路径无内容，
// 必须带面板 pathPrefix（如 /master）探测，否则根路径 404 会被误判为失败。
function cdnProbeUrl(app, config) {
  const { cdnDomainOf } = require('./normalize');
  const cdn = cdnDomainOf(app, config);
  if (!cdn) return '';
  let url = `https://${cdn}`;
  if (app && app.prefix === 'lucky') {
    const prefix = String((config && config.lucky && config.lucky.pathPrefix) || '').replace(/\/+$/, '');
    if (prefix) url += prefix;
  }
  return url;
}

// 简易并发限制器：限制同时运行的 promise 数量（Cloudflare 1.1.1.1 对突发并发会限流/丢包）
async function pooled(items, limit, worker) {
  const out = new Array(items.length);
  let cursor = 0;
  async function next() {
    const i = cursor++;
    if (i >= items.length) return;
    out[i] = await worker(items[i], i);
    return next();
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, next));
  return out;
}

// 公网 DoH 解析结果缓存：60s 内复用上次查询，避免 1.1.1.1 慢/限流时反复转圈

// 应用状态机（部署后由 deploy 调用 → building；后台轮询收敛到 live/failed）
// building 状态下的重复探测只更新内存，不每次 writeConfig；
// 只有首次进入 building、状态切换、或终态 live/failed 才持久化。
async function setAppStatus(appId, status, extras = {}) {
  const { readConfig, writeConfig } = require('./config');
  const config = readConfig();
  const app = (config.apps || []).find((a) => a.id === appId);
  if (!app) return;
  const prev = app.status;
  const stateBefore = liveCheckState.get(appId);
  // 始终先把最新字段写回内存（extras），便于下一次 tick 看到
  if (stateBefore) {
    if (extras.lastCheckedAt) stateBefore.lastCheckedAt = extras.lastCheckedAt;
    if (extras.lastError !== undefined) stateBefore.lastError = extras.lastError;
    if (extras.lastUrl) stateBefore.lastUrl = extras.lastUrl;
  }
  const changed = prev !== status;
  // building → building 的重复轮询：仅更新 liveCheckState 内存，跳过 writeConfig
  const skipPersist = !changed && status === 'building';
  app.status = status;
  if (extras.lastCheckedAt) app.lastCheckedAt = extras.lastCheckedAt;
  if (extras.lastError !== undefined) app.lastError = extras.lastError;
  if (extras.cdnUrl) app.cdnUrl = extras.cdnUrl;
  if (!skipPersist) {
    writeConfig(config);
  }
  // 服务端日志：状态变化时记录；building→building 不记（避免刷屏）
  if (changed) {
    const { pushServerLog } = require('./logs');
    pushServerLog(
      '应用状态',
      status === 'failed' ? 'error' : 'ok',
      `${app.name || app.prefix}：${prev || 'pending'} → ${status}${extras.lastError ? `（${extras.lastError}）` : ''}`,
    );
  }
}

function bumpLiveCheckGeneration(appId) {
  const key = String(appId);
  const next = (liveCheckGeneration.get(key) || 0) + 1;
  liveCheckGeneration.set(key, next);
  return next;
}

// 取消并移除指定应用的后台轮询（重新部署/手动重探前调用）：
// 旧 tick 持有可能处于 await 的探测结果，reset 后通过 cancelled + 世代守卫使其不再写回或重排定时器。
function resetLiveCheck(appId) {
  const key = String(appId);
  const existing = liveCheckState.get(key);
  if (existing) {
    existing.cancelled = true;
    if (existing.timer) clearTimeout(existing.timer);
    existing.timer = null;
  }
  liveCheckState.delete(key);
  bumpLiveCheckGeneration(key);
  return !!existing;
}

// 删除应用/关闭探测时移除该应用的健康历史序列（key 形如 `${appId}:${label}`）
function removeAppHealthHistory(appId) {
  const keyPrefix = `${String(appId)}:`;
  let removed = 0;
  runHistorySerialized(() => {
    const data = readHealthHistory();
    if (!isPlainObject(data.series)) return;
    for (const key of Object.keys(data.series)) {
      if (!key.startsWith(keyPrefix)) continue;
      delete data.series[key];
      removed += 1;
    }
    if (removed > 0) writeHealthHistory(data);
  });
  return removed;
}

// 清空全部后台连通性轮询状态（快照恢复后旧配置的轮询必须停止，避免继续探测/覆盖新状态）
function clearLiveCheckState() {
  for (const [appId, state] of liveCheckState.entries()) {
    if (state) {
      // 标记取消：让正在等待 probeUrl 的旧 tick 在 await 返回后直接退出，不再写入状态或重排定时器
      state.cancelled = true;
      if (state.timer) clearTimeout(state.timer);
      state.timer = null;
    }
    bumpLiveCheckGeneration(appId);
  }
  liveCheckState.clear();
}

function scheduleLiveCheck(appId) {
  const key = String(appId);
  const existing = liveCheckState.get(key);
  // 已有活动状态（等待下一次定时或正在探测）：保持幂等；需要重排时调用方先 resetLiveCheck
  if (existing) return;
  const state = {
    timer: null,
    attempts: 0,
    lastUrl: '',
    lastError: '',
    lastCheckedAt: '',
    cancelled: false,
    generation: bumpLiveCheckGeneration(key),
  };
  liveCheckState.set(key, state);
  // 取消/替换判定：reset/clear 会置 cancelled、递增世代号并移出 Map；重新调度会替换 Map 中的对象
  const isStale = () =>
    state.cancelled === true ||
    state.generation !== liveCheckGeneration.get(key) ||
    liveCheckState.get(key) !== state;
  // 终态/异常统一清理：清定时器（置空句柄）并仅在仍为当前状态时移出 liveCheckState，避免误删新轮询
  const cleanup = () => {
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    if (liveCheckState.get(key) === state) liveCheckState.delete(key);
  };
  const tick = async () => {
    try {
      if (isStale()) return;
      // 定时器已触发：先置空句柄，避免 await 探测期间被误判为仍有活动 timer
      state.timer = null;
      state.attempts += 1;
      state.lastCheckedAt = new Date().toISOString();
      const { readConfig } = require('./config');
      const config = readConfig();
      const app = (config.apps || []).find((a) => a.id === appId);
      if (!app) {
        cleanup();
        return;
      }
      const url = cdnProbeUrl(app, config);
      if (!url || app.esaEnabled === false) {
        // 未配置探测 URL 或未启用 ESA：building 状态没有探测路径可收敛，改为 pending 落盘；
        // 其他状态无需重复写盘。
        if (app.status === 'building') {
          await setAppStatus(appId, 'pending', { lastCheckedAt: state.lastCheckedAt });
        }
        cleanup();
        return;
      }
      state.lastUrl = url;
      const result = await probeUrl(state.lastUrl);
      // 探测期间可能已被取消/替换（如重新部署、快照恢复）：直接退出，不得写入配置或重排定时器
      if (isStale()) return;
      state.lastError = result.ok ? '' : (result.error || `HTTP ${result.status}`);
      if (result.ok) {
        await setAppStatus(appId, 'live', { lastCheckedAt: state.lastCheckedAt, cdnUrl: state.lastUrl, lastError: '' });
        if (isStale()) return;
        cleanup();
        return;
      }
      const maxAttempts = require('./constants').LIVE_CHECK_MAX_ATTEMPTS || 30;
      if (isStale()) return;
      await setAppStatus(
        appId,
        state.attempts >= maxAttempts ? 'failed' : 'building',
        { lastCheckedAt: state.lastCheckedAt, lastError: state.lastError },
      );
      if (isStale()) return;
      if (state.attempts < maxAttempts) {
        state.timer = setTimeout(() => { tick(); }, require('./constants').LIVE_CHECK_INTERVAL_MS || 10000);
      } else {
        cleanup();
      }
    } catch (error) {
      // tick 由 setTimeout 直接调度，任何异常都必须在此兜住，避免 unhandledRejection 终止进程
      if (isStale()) return;
      const message = (error && error.message) || String(error);
      state.lastError = message;
      console.error(`应用 ${appId} 连通性轮询异常:`, message);
      try {
        // 尽力把状态收敛为 failed（其失败如 readConfig 仍抛错也吞掉，不影响清理）
        await setAppStatus(appId, 'failed', { lastCheckedAt: state.lastCheckedAt, lastError: message });
      } catch (writeError) {
        console.error(`应用 ${appId} 异常状态回写失败:`, (writeError && writeError.message) || String(writeError));
      } finally {
        cleanup();
      }
    }
  };
  state.timer = setTimeout(() => { tick(); }, require('./constants').LIVE_CHECK_INTERVAL_MS || 10000);
}

// 连通自检结果回写应用状态：避免概览把一次性的旧结论（部署时证书过期、DNS 传播未完成等）
// 长期当作当前异常。探测结果与持久化 status/lastError 不一致时落盘；
// 部署轮询进行中（liveCheckState 中存在该应用，含 tick 已触发、timer 已置空的在途探测）的应用
// 交给 scheduleLiveCheck 收敛，不在此覆盖；resetLiveCheck/终态 cleanup 会从 map 移除后恢复同步。
// 返回全量应用当前权威状态（供前端直接回写内存），无变化时不写盘。
function syncAppStatusesFromHealth(results, checkedAt) {
  const { readConfig, writeConfig } = require('./config');
  const config = readConfig();
  const apps = config.apps || [];
  const updates = [];
  for (const app of apps) {
    const r = (results || []).find((x) => String(x.id) === String(app.id));
    const check = r && (r.checks || []).find((c) => c.label === 'cdn');
    if (!check) continue;
    if (liveCheckState.has(String(app.id))) continue;
    const status = check.ok ? 'live' : 'failed';
    const lastError = check.ok ? '' : (check.error || `HTTP ${check.status}`);
    if (app.status !== status || (app.lastError || '') !== lastError) {
      updates.push({ app, prev: app.status, status, lastError });
    }
  }
  if (updates.length > 0) {
    const stamp = checkedAt || new Date().toISOString();
    for (const { app, status, lastError } of updates) {
      app.status = status;
      app.lastError = lastError;
      app.lastCheckedAt = stamp;
    }
    writeConfig(config);
    const { pushServerLog } = require('./logs');
    for (const { app, prev, status, lastError } of updates) {
      pushServerLog(
        '应用状态',
        status === 'failed' ? 'error' : 'ok',
        `${app.name || app.prefix}：${prev || 'pending'} → ${status}（连通自检${lastError ? `：${lastError}` : ''}）`,
      );
    }
  }
  return apps.map((a) => ({
    id: a.id,
    status: a.status || 'pending',
    lastError: a.lastError || '',
    lastCheckedAt: a.lastCheckedAt || '',
  }));
}

module.exports = {
  HEALTH_HISTORY_FILE,
  HISTORY_WINDOWS,
  HISTORY_FAILURE_GAP_MS,
  liveCheckState,
  dohCache,
  dohInFlight,
  readHealthHistory,
  writeHealthHistory,
  appendHealthHistory,
  summarizeAppHistory,
  removeAppHealthHistory,
  probeUrl,
  cdnProbeUrl,
  dohLookup,
  pooled,
  setAppStatus,
  scheduleLiveCheck,
  resetLiveCheck,
  clearLiveCheckState,
  syncAppStatusesFromHealth,
};
