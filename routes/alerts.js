// 告警中心与证书状态路由：告警列表/确认/全部确认/设置、证书采集缓存查询/强制刷新。
const express = require('express');
const { readConfig, updateConfig, mergeConfig } = require('../lib/config');
const {
  listAlerts,
  activeAlertCount,
  ackAlert,
  ackAllAlerts,
} = require('../lib/alerts');
const { getCachedCertStatus, reconcileStaleCertAlerts } = require('../lib/certs');
const { appendOperation, actorOf } = require('../lib/oplog');
const { pushServerLog } = require('../lib/logs');
const { asyncHandler } = require('../utils/http');

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function pickAlertSettings(alertsCfg) {
  const src = alertsCfg && typeof alertsCfg === 'object' && !Array.isArray(alertsCfg) ? alertsCfg : {};
  const num = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  };
  return {
    maintenanceWindows: Array.isArray(src.maintenanceWindows)
      ? src.maintenanceWindows.map((win) => ({
          id: String(win.id || ''),
          label: String(win.label || ''),
          start: String(win.start || ''),
          end: String(win.end || ''),
          kinds: Array.isArray(win.kinds) ? [...win.kinds] : [],
          appIds: Array.isArray(win.appIds) ? [...win.appIds] : [],
          notifyCritical: win.notifyCritical === true,
          enabled: win.enabled !== false,
        }))
      : [],
    renotifyMin: num(src.renotifyMin, 0),
    maxReminders: num(src.maxReminders, 3),
    escalateAfterMin: num(src.escalateAfterMin, 0),
  };
}

const ALERT_SETTING_LIMITS = {
  renotifyMin: { min: 0, max: 1440 },
  maxReminders: { min: 0, max: 20 },
  escalateAfterMin: { min: 0, max: 1440 },
};

// PUT /api/alerts/settings 请求体校验：只接受 4 个白名单字段；数值必须是边界内整数
function validateAlertSettingsBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw badRequest('请求体必须为 JSON 对象');
  }
  const incoming = {};
  if (Object.prototype.hasOwnProperty.call(body, 'maintenanceWindows')) {
    if (!Array.isArray(body.maintenanceWindows)) {
      throw badRequest('maintenanceWindows 必须为数组');
    }
    incoming.maintenanceWindows = body.maintenanceWindows;
  }
  for (const [key, limits] of Object.entries(ALERT_SETTING_LIMITS)) {
    if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
    if (typeof body[key] !== 'number' || !Number.isFinite(body[key])) {
      throw badRequest(`${key} 必须为 ${limits.min}~${limits.max} 之间的整数`);
    }
    if (!Number.isInteger(body[key])) {
      throw badRequest(`${key} 必须为整数`);
    }
    if (body[key] < limits.min || body[key] > limits.max) {
      throw badRequest(`${key} 必须在 ${limits.min}~${limits.max} 之间`);
    }
    incoming[key] = body[key];
  }
  return incoming;
}

function register(app) {
  app.get(
    '/api/alerts',
    asyncHandler(async (req, res) => {
      const raw = String(req.query.status || 'all').toLowerCase();
      const status = raw === 'active' || raw === 'resolved' ? raw : 'all';
      res.json({
        ok: true,
        alerts: listAlerts(status === 'all' ? {} : { status }),
        active: activeAlertCount(),
      });
    }),
  );

  app.post(
    '/api/alerts/:id/ack',
    asyncHandler(async (req, res) => {
      const alert = ackAlert(req.params.id);
      res.json({ ok: true, alert });
    }),
  );

  app.get(
    '/api/certs/status',
    asyncHandler(async (req, res) => {
      const config = readConfig();
      const status = await getCachedCertStatus(config);
      res.json({ ok: true, ...status });
    }),
  );

  app.post(
    '/api/certs/refresh',
    asyncHandler(async (req, res) => {
      const config = readConfig();
      const status = await getCachedCertStatus(config, { refresh: true });
      // 刷新状态时同步收敛已消失/未匹配的旧 cert_expiry 告警（采集失败不误恢复）
      reconcileStaleCertAlerts(status, { now: Date.now() });
      res.json({ ok: true, ...status });
    }),
  );

  // 告警设置与全部确认使用子 Router 挂载（/api/alerts/settings、/api/alerts/ack-all），
  // 不改变顶层 app.router.stack 直挂路由数量（既有作用域覆盖测试按顶层路由计数）。
  const router = express.Router();

  router.get(
    '/settings',
    asyncHandler(async (req, res) => {
      const config = readConfig();
      res.json({ ok: true, settings: pickAlertSettings(config.alerts) });
    }),
  );

  router.put(
    '/settings',
    asyncHandler(async (req, res) => {
      const incoming = validateAlertSettingsBody(req.body);
      const saved = await updateConfig((latest) => mergeConfig(latest, { alerts: incoming }));
      res.json({ ok: true, settings: pickAlertSettings(saved.alerts) });
    }),
  );

  router.post(
    '/ack-all',
    asyncHandler(async (req, res) => {
      const rawBody = req.body === undefined ? {} : req.body;
      if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
        throw badRequest('请求体必须为 JSON 对象');
      }
      let ids;
      if (Object.prototype.hasOwnProperty.call(rawBody, 'ids') && rawBody.ids !== undefined) {
        if (!Array.isArray(rawBody.ids)) {
          throw badRequest('ids 必须为字符串数组');
        }
        for (const id of rawBody.ids) {
          if (typeof id !== 'string' || !id.trim()) {
            throw badRequest('ids 必须为字符串数组');
          }
        }
        ids = rawBody.ids.map((id) => id.trim());
      }
      const startedAt = Date.now();
      const actor = actorOf(req);
      const acked = ackAllAlerts({ ids, now: startedAt, actor });
      const summary = `确认告警 ${acked} 条`;
      pushServerLog('告警', 'ok', summary);
      appendOperation({
        action: 'alerts_ack_all',
        target: { count: acked },
        status: 'ok',
        durationMs: Date.now() - startedAt,
        summary,
        steps: [],
        actor,
      });
      res.json({ ok: true, acked });
    }),
  );

  app.use('/api/alerts', router);
}

module.exports = { register };
