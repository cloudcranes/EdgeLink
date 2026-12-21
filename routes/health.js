// 应用连通性自检 + 历史健康度
// 说明：nas.* 子域是局域网域名（指向 Lucky 反代），从面板所在环境探测无意义（外网不通/内网恒通），
// 故仅探测 cdn 公网加速域名的可达性。
const express = require('express');
const { HEALTH_H_MAX_POINTS } = require('../lib/constants');
const { readConfig } = require('../lib/config');
const {
  probeUrl,
  cdnProbeUrl,
  appendHealthHistory,
  readHealthHistory,
  syncAppStatusesFromHealth,
  summarizeAppHistory,
  HISTORY_WINDOWS,
} = require('../lib/health');
const { asyncHandler } = require('../utils/http');

function register(app) {
  app.get('/api/health', (req, res) => {
    res.json({ ok: true });
  });

  app.get(
    '/api/apps/health',
    asyncHandler(async (req, res) => {
      const config = readConfig();
      const apps = (config.apps || []).filter((a) => a.prefix);
      const results = await Promise.all(
        apps.map(async (app) => {
          const url = cdnProbeUrl(app, config);
          const checks = [];
          if (url && app.esaEnabled !== false) {
            checks.push({ label: 'cdn', url, ...(await probeUrl(url)) });
          }
          return { id: app.id, name: app.name || app.prefix, prefix: app.prefix, group: app.group || '', checks };
        }),
      );

      const checkedAt = new Date().toISOString();
      appendHealthHistory(results, checkedAt);
      // 探测结果同步回应用状态（概览/应用卡不再停留在旧部署时的异常结论）
      const statuses = syncAppStatusesFromHealth(results, checkedAt);
      res.json({ ok: true, results, checkedAt, statuses });
    }),
  );

  app.get(
    '/api/health/history',
    asyncHandler(async (req, res) => {
      const data = readHealthHistory();
      res.json({ ok: true, series: data.series || {}, maxPoints: HEALTH_H_MAX_POINTS });
    }),
  );

  // 应用级可用率 / 历史视图：GET /api/apps/:id/history?window=24h|7d
  // 使用子 Router 挂载，避免改变顶层 app.router.stack 直挂路由数量（既有作用域覆盖测试按顶层路由计数）。
  const historyRouter = express.Router({ mergeParams: true });
  historyRouter.get('/', (req, res) => {
    const rawWindow = req.query.window === undefined ? '24h' : String(req.query.window);
    if (!Object.prototype.hasOwnProperty.call(HISTORY_WINDOWS, rawWindow)) {
      res.status(400).json({ ok: false, error: 'window 仅支持 24h 或 7d' });
      return;
    }
    const config = readConfig();
    const appId = String(req.params.id || '');
    const app = (config.apps || []).find((a) => String(a.id) === appId);
    if (!app) {
      res.status(404).json({ ok: false, error: `找不到应用: ${appId}` });
      return;
    }
    const data = readHealthHistory();
    const summary = summarizeAppHistory(data.series || {}, appId, rawWindow, Date.now());
    res.json({ ok: true, appId, window: rawWindow, ...summary });
  });
  app.use('/api/apps/:id/history', historyRouter);
}

module.exports = { register };
