// 服务端日志：历史 + SSE 实时流（前端用 fetch 流式读取以携带口令头）
const {
  getServerLogs,
  subscribeLogClient,
  unsubscribeLogClient,
  checkSseLimits,
  resolveSseOptions,
} = require('../lib/logs');

function register(app) {
  app.get('/api/logs', (req, res) => {
    res.json({ ok: true, logs: getServerLogs() });
  });

  app.get('/api/logs/stream', (req, res) => {
    // A7：SSE 连接数上限（全局/单 IP），超限返回 503 而非无限占用连接
    const clientIp = req.ip || req.socket?.remoteAddress || '';
    const options = resolveSseOptions();
    const gate = checkSseLimits(clientIp, options);
    if (!gate.allowed) {
      res.setHeader('Retry-After', '5');
      res.status(503).json({
        ok: false,
        error: `日志流连接数已达上限（全局 ${gate.maxClients} / 单 IP ${gate.maxClientsPerIp}），请稍后重试`,
      });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    // 关闭反向代理（如 Nginx/Lucky）对 SSE 的响应缓冲，确保日志实时到达
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    // 幂等清理：close 与 error 都触发同一函数；EventEmitter.removeListener 对未注册函数是 no-op。
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      res.removeListener('close', cleanup);
      res.removeListener('error', cleanup);
      req.removeListener('close', cleanup);
      req.removeListener('error', cleanup);
      unsubscribeLogClient(res);
    };
    res.on('close', cleanup);
    res.on('error', cleanup);
    req.on('close', cleanup);
    req.on('error', cleanup);

    if (!subscribeLogClient(res, { ip: clientIp, ...options })) {
      cleanup();
      res.end();
    }
  });
}

module.exports = { register };
