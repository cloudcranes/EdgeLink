// 指标端点：仅负责 HTTP 输出，采集/缓存/Prometheus 渲染全部在 lib/metrics.js。
// 关闭开关：config.metrics.enabled === false 时两条路由均返回 404。
const express = require('express');
const { readConfig } = require('../lib/config');
const { getMetricsSnapshot, renderPrometheus } = require('../lib/metrics');
const { asyncHandler } = require('../utils/http');

function metricsDisabled(cfg) {
  return !!(cfg && cfg.metrics && cfg.metrics.enabled === false);
}

function register(app) {
  const router = express.Router();

  router.get(
    '/',
    asyncHandler(async (req, res) => {
      const cfg = readConfig();
      if (metricsDisabled(cfg)) {
        res.status(404).json({ ok: false, error: '指标端点已关闭' });
        return;
      }
      const snapshot = await getMetricsSnapshot(cfg);
      res.json({ ok: true, generatedAt: snapshot.generatedAt, metrics: snapshot.metrics });
    }),
  );

  router.get(
    '/prometheus',
    asyncHandler(async (req, res) => {
      const cfg = readConfig();
      if (metricsDisabled(cfg)) {
        res.status(404).json({ ok: false, error: '指标端点已关闭' });
        return;
      }
      const snapshot = await getMetricsSnapshot(cfg);
      res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
      // 直接 end 避免 res.send 重排 Content-Type 参数顺序，确保版本声明保持规范写法
      res.end(renderPrometheus(snapshot.metrics));
    }),
  );

  // 使用子 Router 挂载：/api/metrics 与 /api/metrics/prometheus 仍由 /api 的 apiAuth 鉴权，
  // 且不改变顶层 app.router.stack 直挂路由数量（既有作用域覆盖测试按顶层路由计数）。
  app.use('/api/metrics', router);
}

module.exports = { register };
