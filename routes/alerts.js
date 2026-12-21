// 告警中心与证书状态路由：告警列表/确认、证书采集缓存查询/强制刷新。
const { readConfig } = require('../lib/config');
const { listAlerts, activeAlertCount, ackAlert } = require('../lib/alerts');
const { getCachedCertStatus, reconcileStaleCertAlerts } = require('../lib/certs');
const { asyncHandler } = require('../utils/http');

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
}

module.exports = { register };
