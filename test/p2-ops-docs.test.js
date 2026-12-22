// P2 ops/docs 回归（security-7 + ops-3、frontend-10、ops-9、ops-10）：
// 静态检查 Dockerfile / deploy.sh / ci.yml / README / docs / .dockerignore / public/style.css，
// 断言遗留资产已删除；deploy.sh 额外用 bash -n 做语法校验。
// 不触网、不改真实 config.json：LUCKY_ESA_CONFIG_PATH 指向临时目录，结束时清理。
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-p2-ops-'));
process.env.LUCKY_ESA_CONFIG_PATH = path.join(tmpDir, 'config.json');

function readRepoFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
}

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Dockerfile：基础镜像升至 node:22-alpine，并以非 root node 运行', () => {
  const df = readRepoFile('Dockerfile');

  const froms = df.split('\n').filter((line) => /^FROM\s+/.test(line));
  assert.ok(froms.length >= 2, '应保留多阶段构建（deps + runtime）');
  for (const line of froms) {
    assert.match(line, /node:22-alpine/, `FROM 应使用受支持 LTS：${line}`);
  }
  assert.doesNotMatch(df, /node:20/);

  assert.match(df, /USER\s+node\b/);
  // 文件与数据目录归属 node 用户（--chown 或 chown -R）
  assert.match(df, /--chown=node:node|chown\s+-R\s+node:node/);
  assert.match(df, /\/app\/data/);
  // 保留关键运行指令
  assert.match(df, /VOLUME\s+\["\/app\/data"\]/);
  assert.match(df, /EXPOSE\s+8787/);
  assert.match(df, /HEALTHCHECK/);
  assert.match(df, /CMD\s+\["node",\s*"server\.js"\]/);

  // USER node 必须在 EXPOSE / HEALTHCHECK / CMD 之前
  const userIdx = df.search(/^USER\s+node\b/m);
  assert.ok(userIdx > 0, '应声明 USER node');
  for (const directive of ['EXPOSE', 'HEALTHCHECK', 'CMD']) {
    const idx = df.search(new RegExp(`^${directive}\\b`, 'm'));
    assert.ok(idx > userIdx, `${directive} 应在 USER node 之后`);
  }
});

test('deploy.sh：--init、json-file 日志轮转、数据目录 chown 1000:1000', () => {
  const deploy = readRepoFile('deploy.sh');

  // P1 的 PANEL_BIND 逻辑保持
  assert.match(deploy, /PANEL_BIND="\$\{PANEL_BIND:-0\.0\.0\.0\}"/);
  assert.match(deploy, /--init\b/);
  assert.match(deploy, /--log-opt\s+max-size=10m/);
  assert.match(deploy, /--log-opt\s+max-file=3/);
  assert.match(deploy, /chown\s+-R\s+1000:1000\s+"?\$DATA_DIR"?/);

  // chown 需发生在 docker run 启动容器之前
  const chownIdx = deploy.search(/chown\s+-R\s+1000:1000/);
  const runIdx = deploy.search(/\bdocker\s+run\b/);
  assert.ok(chownIdx > 0, '应包含 chown -R 1000:1000');
  assert.ok(runIdx > 0, '应包含 docker run');
  assert.ok(chownIdx < runIdx, 'chown 应在 docker run 启动容器之前');
});

test('deploy.sh：bash -n 语法校验通过', (t) => {
  const res = spawnSync('bash', ['-n', path.join(ROOT, 'deploy.sh')], { encoding: 'utf8' });
  if (res.error && res.error.code === 'ENOENT') {
    t.skip('未找到 bash，跳过语法校验');
    return;
  }
  assert.equal(res.status, 0, `bash -n 失败：${res.stderr || res.error || ''}`);
});

test('ci.yml：测试矩阵升级为 Node 22/24，仍不吞失败', () => {
  const ci = readRepoFile('.github/workflows/ci.yml');

  const m = ci.match(/node:\s*\[([^\]]*)\]/);
  assert.ok(m, '应包含 node 版本矩阵');
  const nodes = m[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, ''));
  assert.ok(nodes.includes('22'), '矩阵应含 Node 22');
  assert.ok(nodes.includes('24'), '矩阵应含 Node 24');
  assert.ok(!nodes.includes('20'), '矩阵不应再含 EOL 的 Node 20');

  // P1 加固不变
  assert.doesNotMatch(ci, /continue-on-error/);
  assert.match(ci, /set\s+-o\s+pipefail/);
});

test('README.md：环境要求、测试表述、CI 与 sessionStorage 语义更新', () => {
  const readme = readRepoFile('README.md');

  assert.doesNotMatch(readme, /Node\.js\s*18\+/);
  assert.match(readme, /Node\.js\s*>=\s*22/);
  assert.doesNotMatch(readme, /Node\.js\s*>=\s*20/);
  assert.match(readme, /node:22-alpine/);

  assert.doesNotMatch(readme, /90\s*个测试/);
  assert.doesNotMatch(readme, /90\s*测试/);
  assert.match(readme, /测试数量以\s*`?npm test`?\s*输出为准/);
  assert.doesNotMatch(readme, /Node\s*20\/22/);
  assert.match(readme, /Node\s*22\/24/);

  // 面板口令改为 sessionStorage 语义
  assert.match(readme, /sessionStorage/);
  assert.doesNotMatch(readme, /浏览器记住一次，刷新后需重新输入/);

  // Docker 说明补充非 root 用户
  assert.match(readme, /非\s*root/);
});

test('README-DOCKER.md：导出与验证示例带鉴权头并保留安全提示', () => {
  const doc = readRepoFile('README-DOCKER.md');

  assert.match(doc, /X-Panel-Token/);
  assert.match(doc, /\/api\/health/);

  // 导出示例需带 X-Panel-Token 头
  const exportLine = doc.split('\n').find((l) => l.includes('/export') && l.includes('curl'));
  assert.ok(exportLine, '应保留导出示例');
  assert.match(exportLine, /X-Panel-Token/);

  // 验证示例：先免鉴权 /api/health，再带 token 调 /api/summary
  const verifyIdx = doc.indexOf('## 验证');
  assert.ok(verifyIdx > 0, '应保留验证小节');
  const restartIdx = doc.indexOf('## 重启', verifyIdx);
  const verifyBlock = doc.slice(verifyIdx, restartIdx > verifyIdx ? restartIdx : undefined);
  assert.match(verifyBlock, /curl[^\n]*\/api\/health/);
  assert.match(verifyBlock, /curl[^\n]*X-Panel-Token[^\n]*\/api\/summary/);

  // 数据卷 / 非 root 说明
  assert.match(doc, /uid\s*1000|node\(uid 1000\)/);
  assert.match(doc, /chown/);

  // P1 安全提示仍在
  assert.match(doc, /PANEL_BIND/);
  assert.match(doc, /127\.0\.0\.1/);
  assert.match(doc, /HTTPS|反向代理/);
});

test('docs/backend-modularization.md：标注归档并更新路由清单', () => {
  const doc = readRepoFile('docs/backend-modularization.md');

  assert.match(doc, /归档/);
  assert.match(doc, /routes\/diagnostics\.js/);
  // 不存在的 middleware/errors.js 引用应移除（改指 utils/http.js 的 errorMiddleware）
  assert.doesNotMatch(doc, /middleware\/errors\.js/);
  assert.match(doc, /errorMiddleware/);
  // 过期数字不再写死
  assert.doesNotMatch(doc, /85\s*(个)?测试/);
  assert.doesNotMatch(doc, /85\s*全绿/);
  assert.doesNotMatch(doc, /85\/85/);
  assert.doesNotMatch(doc, /3500\+/);
});

test('.dockerignore：排除遗留资产、危险脚本与本地残留', () => {
  const entries = readRepoFile('.dockerignore')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  const set = new Set(entries);

  for (const entry of [
    'demo', 'demo/', 'demo-server.js',
    'design-system', 'design-system/',
    'audit', 'audit/',
    'docs-ref.md',
    'snapshots', 'snapshots/',
    'deploy.sh', 'start.bat',
  ]) {
    assert.ok(set.has(entry), `.dockerignore 应包含 ${entry}`);
  }
  // 原有条目保留
  for (const entry of ['node_modules', '.git', 'data', 'config.json', 'test/', 'docs/']) {
    assert.ok(set.has(entry), `.dockerignore 应保留 ${entry}`);
  }
});

test('遗留资产已删除（demo/design-system/audit/docs-ref.md/test/ddns-crud.js）', () => {
  for (const rel of ['demo', 'demo-server.js', 'design-system', 'audit', 'docs-ref.md', 'test/ddns-crud.js']) {
    assert.equal(fs.existsSync(path.join(ROOT, rel)), false, `${rel} 应已删除`);
  }
  // start.bat 只加入 .dockerignore，不删除文件
  assert.equal(fs.existsSync(path.join(ROOT, 'start.bat')), true, 'start.bat 应保留');
});

test('public/style.css：全局 [hidden] 兜底规则，保留局部规则', () => {
  const css = readRepoFile('public/style.css');

  assert.match(css, /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/);
  // 现有的局部隐藏规则不删除
  assert.match(css, /\.result-banner\[hidden\]/);
  assert.match(css, /\.page\[hidden\]/);
});
