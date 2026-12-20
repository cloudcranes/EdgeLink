// 健康检查：连通性探测、状态机持久化、DoH 公网解析。
// 依赖：node:fs、node:path、./constants（HEALTH_H_MAX_POINTS / DOH_CACHE_TTL_MS）。
// 模块级单例：health-history Map、dohCache Map、dohInFlight Promise、liveCheckState Map。
//
// 包含路由不直接实现：路由 handler 由 routes/health.js 实现（在 Step 9 拆分）。
// 本文件提供 handler 调用的所有逻辑函数 + 状态。

const fs = require('fs');
const path = require('path');
const { HEALTH_H_MAX_POINTS, DOH_CACHE_TTL_MS } = require('./constants');

// 连通性自检历史持久化文件路径（按项目布局写到 data/health-history.json）
const HEALTH_HISTORY_FILE = path.join(__dirname, '..', 'data', 'health-history.json');

// 模块级状态
const liveCheckState = new Map(); // appId -> { timer, attempts, lastUrl, lastError, lastCheckedAt }
const dohCache = new Map(); // key: rootDomain -> { at, payload }
let dohInFlight = null; // 去重并发请求：同一时刻只跑一次实际查询

function readHealthHistory() {
  try {
    // 容忍 UTF-8 BOM（Windows 工具写入可能附加 EF BB BF，Node JSON.parse 会拒绝）
    let raw = fs.readFileSync(HEALTH_HISTORY_FILE, 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    return JSON.parse(raw);
  } catch {
    return { series: {} };
  }
}

function writeHealthHistory(data) {
  try {
    fs.mkdirSync(path.dirname(HEALTH_HISTORY_FILE), { recursive: true });
    fs.writeFileSync(HEALTH_HISTORY_FILE, JSON.stringify(data));
  } catch (error) {
    console.error('health-history 写入失败:', error.message);
  }
}

function appendHealthHistory(results, checkedAt) {
  const data = readHealthHistory();
  const stamp = Date.parse(checkedAt) || Date.now();
  for (const app of results) {
    for (const check of app.checks || []) {
      if (!check || typeof check.latency !== 'number') continue;
      const key = `${app.id}:${check.label}`;
      const series = data.series[key] || (data.series[key] = []);
      series.push({ t: stamp, status: check.status || 0, latency: check.latency, ok: check.ok !== false });
      if (series.length > HEALTH_H_MAX_POINTS) {
        series.splice(0, series.length - HEALTH_H_MAX_POINTS);
      }
    }
  }
  writeHealthHistory(data);
}

// 简单 HEAD/GET 探测：仅看连通性 + 延迟 + 状态码，不解析 body
// 判定口径：拿到 HTTP 响应即说明 DNS→ESA→回源→上游链路可达，4xx（401/403 鉴权、404 根路径等）
// 说明上游正常响应，视为可达；5xx（502/503/504 等网关/上游错误）与网络错误才算失败。
// 部分 CDN 对 HEAD 请求返回 4xx（尤其根路径），故 HEAD 未达可判定状态时回落 GET 再判。
async function probeUrl(url) {
  const startedAt = Date.now();
  const reachable = (status) => status < 500;
  try {
    const response = await fetch(url, {
      method: 'HEAD',
      signal: AbortSignal.timeout(8000),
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
      signal: AbortSignal.timeout(8000),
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
    } else if (error2.name === 'AbortError') {
      msg = `探测超时（>8s）：${new URL(url).host}`;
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

function scheduleLiveCheck(appId) {
  const existing = liveCheckState.get(appId);
  if (existing && existing.timer) return;
  const state = existing || { timer: null, attempts: 0, lastUrl: '', lastError: '', lastCheckedAt: '' };
  liveCheckState.set(appId, state);
  const tick = async () => {
    state.attempts += 1;
    state.lastCheckedAt = new Date().toISOString();
    const { readConfig } = require('./config');
    const config = readConfig();
    const app = (config.apps || []).find((a) => a.id === appId);
    if (!app) {
      state.timer && clearTimeout(state.timer);
      liveCheckState.delete(appId);
      return;
    }
    const url = cdnProbeUrl(app, config);
    if (!url || app.esaEnabled === false) {
      await setAppStatus(appId, app.status === 'building' ? 'building' : app.status, { lastCheckedAt: state.lastCheckedAt });
      state.timer && clearTimeout(state.timer);
      liveCheckState.delete(appId);
      return;
    }
    state.lastUrl = url;
    const result = await probeUrl(state.lastUrl);
    state.lastError = result.ok ? '' : (result.error || `HTTP ${result.status}`);
    if (result.ok) {
      await setAppStatus(appId, 'live', { lastCheckedAt: state.lastCheckedAt, cdnUrl: state.lastUrl, lastError: '' });
      state.timer && clearTimeout(state.timer);
      liveCheckState.delete(appId);
      return;
    }
    await setAppStatus(
      appId,
      state.attempts >= (require('./constants').LIVE_CHECK_MAX_ATTEMPTS || 30) ? 'failed' : 'building',
      { lastCheckedAt: state.lastCheckedAt, lastError: state.lastError },
    );
    if (state.attempts < (require('./constants').LIVE_CHECK_MAX_ATTEMPTS || 30)) {
      state.timer = setTimeout(tick, require('./constants').LIVE_CHECK_INTERVAL_MS || 10000);
    } else {
      state.timer && clearTimeout(state.timer);
      liveCheckState.delete(appId);
    }
  };
  state.timer = setTimeout(tick, require('./constants').LIVE_CHECK_INTERVAL_MS || 10000);
}

// 连通自检结果回写应用状态：避免概览把一次性的旧结论（部署时证书过期、DNS 传播未完成等）
// 长期当作当前异常。探测结果与持久化 status/lastError 不一致时落盘；
// 部署轮询进行中（liveCheckState 有活动 timer）的应用交给 scheduleLiveCheck 收敛，不在此覆盖。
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
    const active = liveCheckState.get(app.id);
    if (active && active.timer) continue;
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
  liveCheckState,
  dohCache,
  dohInFlight,
  readHealthHistory,
  writeHealthHistory,
  appendHealthHistory,
  probeUrl,
  cdnProbeUrl,
  dohLookup,
  pooled,
  setAppStatus,
  scheduleLiveCheck,
  syncAppStatusesFromHealth,
};
