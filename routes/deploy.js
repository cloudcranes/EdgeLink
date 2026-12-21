// 部署预演路由：POST /api/deploy/plan（纯只读，不写盘、不写 oplog）。
// 注意：现有 POST /api/deploy 在 routes/apps.js，本文件不重复注册同一路径。
const { readConfig, mergeConfig } = require('../lib/config');
const { planDeploy } = require('../lib/deploy');
const { asyncHandler } = require('../utils/http');

function register(app) {
  app.post(
    '/api/deploy/plan',
    asyncHandler(async (req, res) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      // 与 POST /api/deploy 相同的合并口径（仅在内存中合并，不落盘），保证 planHash 可复核
      const config = mergeConfig(readConfig(), body.config || body, { validatePanelToken: true });
      const options = {};
      if (body.appIds !== undefined) options.appIds = body.appIds;
      if (body.parts !== undefined) options.parts = body.parts;
      const plan = await planDeploy(config, options);
      res.json({ ok: true, plan });
    }),
  );
}

module.exports = { register };
