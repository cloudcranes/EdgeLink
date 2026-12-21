// 操作历史：查询 + NDJSON 导出（持久化数据来自 lib/oplog）
const { readOperations, exportOperations } = require('../lib/oplog');

function queryText(value) {
  if (Array.isArray(value)) return value.join(',');
  return value == null ? '' : String(value);
}

// 与服务端 readOperations 保持同一 limit 归一规则：默认 50，上限 500
function parseLimit(raw) {
  if (raw === undefined || raw === null || raw === '') return 50;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 50;
  return Math.max(0, Math.min(500, Math.floor(n)));
}

function exportTimestamp() {
  // YYYYMMDD-HHmmss（UTC，与文件名其余部分一致）
  return new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
}

function register(app) {
  app.get('/api/history', (req, res) => {
    const limit = parseLimit(req.query.limit);
    const action = queryText(req.query.action).trim();
    const appId = queryText(req.query.appId).trim();
    const status = queryText(req.query.status).trim();
    const filters = { limit };
    if (action) filters.action = action;
    if (appId) filters.appId = appId;
    if (status) filters.status = status;
    const operations = readOperations(filters);
    res.json({ ok: true, operations, count: operations.length, limit });
  });

  app.get('/api/history/export', (req, res) => {
    const filename = `edgelink-operations-${exportTimestamp()}.jsonl`;
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(exportOperations());
  });
}

module.exports = { register };
