// 主动通知：测试发送已配置渠道（响应不含渠道 url/token 原文）
const { readConfig } = require('../lib/config');
const { validateChannel, sendToChannel } = require('../lib/notify');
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
      for (const channel of targets) {
        const check = validateChannel(channel, config);
        const result = check.ok
          ? await sendToChannel(channel, payload, config)
          : { ok: false, error: check.error };
        results.push({
          channelId: channel.id,
          name: channel.name || '',
          type: channel.type || '',
          ok: !!result.ok,
          error: result.ok ? '' : result.error || '发送失败',
        });
      }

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
}

module.exports = { register };
