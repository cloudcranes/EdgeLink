// P1 ops 回归（ops-1/security-10、ops-2/security-8、security-2 可行部分）：
// 静态检查 CI / Dockerfile / deploy.sh / README-DOCKER.md 的加固约束；
// 行为检查 server.js 对 /api 响应设置 Cache-Control: no-store。
// 不触网、不改真实 config.json：LUCKY_ESA_CONFIG_PATH 指向临时目录，服务只监听 127.0.0.1 随机端口。
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-ops-'));
process.env.LUCKY_ESA_CONFIG_PATH = path.join(tmpDir, 'config.json');

function readRepoFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
}

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('ci.yml：测试失败必须阻断，上传失败日志用 failure()', () => {
  const ci = readRepoFile('.github/workflows/ci.yml');

  // 不再吞掉测试失败
  assert.doesNotMatch(ci, /continue-on-error/);
  // pipefail 保留 npm test 的失败退出码
  assert.match(ci, /set\s+-o\s+pipefail/);
  assert.match(ci, /npm test[^\n]*\|\s*tee\s+test-output\.log/);

  // 上传 test log 步骤使用 failure()
  const uploadIdx = ci.indexOf('Upload test log on failure');
  assert.ok(uploadIdx > 0, '应保留上传 test log 步骤');
  const dockerIdx = ci.indexOf('\n  docker:', uploadIdx);
  const uploadBlock = ci.slice(uploadIdx, dockerIdx > uploadIdx ? dockerIdx : undefined);
  assert.match(uploadBlock, /if:\s*failure\(\)/);
  assert.doesNotMatch(uploadBlock, /steps\.run-tests\.outcome/);
});

test('ci.yml：顶层权限最小化，docker job 单独授予 packages: write', () => {
  const ci = readRepoFile('.github/workflows/ci.yml');

  const jobsIdx = ci.indexOf('\njobs:');
  assert.ok(jobsIdx > 0, 'ci.yml 应包含 jobs 段');
  const topLevel = ci.slice(0, jobsIdx);
  assert.match(topLevel, /permissions:\s*\n\s+contents:\s*read/);
  assert.doesNotMatch(topLevel, /packages:\s*write/);

  const dockerIdx = ci.indexOf('\n  docker:');
  assert.ok(dockerIdx > 0, 'ci.yml 应包含 docker job');
  const dockerJob = ci.slice(dockerIdx);
  assert.match(dockerJob, /permissions:\s*\n\s+contents:\s*read\s*\n\s+packages:\s*write/);
});

test('Dockerfile：不再构建期从 CDN 拉取 lucide@latest', () => {
  const dockerfile = readRepoFile('Dockerfile');
  assert.doesNotMatch(dockerfile, /cdn\.jsdelivr\.net/i);
  assert.doesNotMatch(dockerfile, /lucide@latest/i);
});

test('deploy.sh：支持 PANEL_BIND 且对明文暴露打印安全警告', () => {
  const deploy = readRepoFile('deploy.sh');

  assert.match(deploy, /PANEL_BIND/);
  assert.match(deploy, /PANEL_BIND="\$\{PANEL_BIND:-0\.0\.0\.0\}"/);
  // 端口映射带绑定地址
  assert.match(deploy, /-p\s+"\$\{PANEL_BIND\}:\$\{PORT\}:8787"/);
  // 明文 HTTP 暴露警告与缓解建议
  assert.match(deploy, /安全警告/);
  assert.match(deploy, /明文/);
  assert.match(deploy, /HTTPS|反向代理/);
  assert.match(deploy, /PANEL_BIND=127\.0\.0\.1/);
  // 面板地址按绑定地址显示
  assert.match(deploy, /面板地址[^\n]*\$\{PANEL_BIND\}[^\n]*\$\{PORT\}/);
});

test('README-DOCKER.md：包含面板明文暴露的 HTTPS/绑定地址安全提示', () => {
  const doc = readRepoFile('README-DOCKER.md');
  assert.match(doc, /PANEL_BIND/);
  assert.match(doc, /127\.0\.0\.1/);
  assert.match(doc, /HTTPS|反向代理/);
});

test('server.js：所有 /api 响应带 Cache-Control: no-store', async () => {
  const server = require('../server.js');
  const httpServer = await new Promise((resolve) => {
    const s = server.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const { port } = httpServer.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control') || '', /no-store/i);
    await res.text();
  } finally {
    await new Promise((resolve) => httpServer.close(resolve));
  }
});
