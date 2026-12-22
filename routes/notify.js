// 主动通知：测试发送已配置渠道（响应不含渠道 url/token/密码原文）与投递历史查询
const express = require('express');
const { readConfig } = require('../lib/config');
const {
  validateChannel,
  sendToChannel,
  readNotificationHistory,
  appendNotificationHistory,
  sanitizeHistoryError,
} = require('../lib/notify');
const { pushServerLog } = require('../lib/logs');
const { asyncHandler } = require('../utils/http');

function register(app) {
  app.post(
    '/api/notify/test',
    asyncHandler(async (req, res) => {
      const config = readConfig();
      const channels = Array.isArray(config.notifications?.channels) ? config.notifications.channels : [];
      const channelId = req.body?.channelId == null ? '' : String(req.body.channelId).trim();

      let targets;
      if (channelId) {
        const found = channels.find((channel) => channel && channel.id === channelId);
        if (!found) {
          const error = new Error('找不到通知渠道');
          error.status = 400;
          throw error;
        }
        targets = [found];
      } else {
        targets = channels.filter((channel) => channel && channel.enabled !== false);
        if (targets.length === 0) {
          const error = new Error('没有可测试的通知渠道');
          error.status = 400;
          throw error;
        }
      }

      const time = new Date().toISOString();
      const payload = {
        event: 'test',
        title: 'EdgeLink 测试通知',
        message: '这是一条来自 EdgeLink 的测试通知',
        time,
      };

      const results = [];
      const historyEntries = [];
      for (const channel of targets) {
        const check = validateChannel(channel, config);
        const result = check.ok
          ? await sendToChannel(channel, payload, config)
          : { ok: false, error: check.error };
        const ok = !!result.ok;
        const itemError = ok ? '' : result.error || '发送失败';
        results.push({
          channelId: channel.id,
          name: channel.name || '',
          type: channel.type || '',
          ok,
          error: itemError,
        });
        // 测试发送同样记入投递历史（event=test），错误信息脱敏后落盘
        historyEntries.push({
          time: new Date().toISOString(),
          event: 'test',
          channelId: channel.id == null ? '' : String(channel.id),
          channelType: channel.type == null ? '' : String(channel.type).trim(),
          ok,
          error: ok ? '' : sanitizeHistoryError(itemError, channel),
        });
      }
      if (historyEntries.length > 0) appendNotificationHistory(historyEntries);

      const okCount = results.filter((item) => item.ok).length;
      const allOk = okCount === results.length;
      pushServerLog(
        '通知',
        allOk ? 'ok' : 'error',
        `测试通知：成功${okCount}/${results.length} 渠道`,
      );
      res.json({ ok: allOk, results });
    }),
  );

  // 投递历史查询：以子 Router 挂载，不改变 server.js 顶层路由计数；最新在前，limit ≤ 100
  const router = express.Router();
  router.get(
    '/api/notify/history',
    asyncHandler(async (req, res) => {
      const rawLimit = req.query && req.query.limit;
      let limit = 100;
      if (rawLimit !== undefined && rawLimit !== null && String(rawLimit).trim() !== '') {
        const parsed = Number.parseInt(String(rawLimit).trim(), 10);
        if (Number.isFinite(parsed)) limit = Math.min(100, Math.max(0, parsed));
      }
      const stored = readNotificationHistory();
      const history = limit <= 0 ? [] : stored.slice(-limit).reverse();
      res.json({ ok: true, history });
    }),
  );
  app.use(router);
}

module.exports = { register };
