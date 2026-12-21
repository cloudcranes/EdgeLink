// 补漏项（critic）后端/运维回归（离线）：
// 1) /api/summary 返回真实 lucky:{ok,error}，前端 Lucky 指标不再恒为 —；
// 2) alidns 查询/删除优先使用 Lucky DDNS 任务中的 alidns 凭据（routes/ddns.js、routes/diagnostics.js 传入 getDdnsTasks）；
// 3) index.html：CDN 指标标签改名、回源网关未下发字段标注「仅记录」；
// 4) deploy.sh：新容器健康检查失败时回滚到旧容器（旧容器在健康前保留为 edgelink-old）。
// 通过 LUCKY_ESA_CONFIG_PATH 指向临时目录；Module._load 拦截两个阿里云 SDK；global.fetch 只 mock Lucky API。
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-critic-be-'));
const CFG = path.join(tmpDir, 'config.json');
process.env.LUCKY_ESA_CONFIG_PATH = CFG;

const state = {
  luckyMode: 'ok', // ok | rulesfail
  rules: [],
  tasks: [],
  ssl: [],
  luckyCalls: [],
  esaRecords: [],
  alidnsRecords: [],
  alidnsDeletes: [],
  alidnsClients: [],
};

class MockReq {
  constructor(opts = {}) {
    Object.assign(this, opts);
  }
}

class MockEsaClient {
  async listSites() {
    return { body: { sites: [] } };
  }
  async listOriginRules() {
    return { body: { configs: [] } };
  }
  async listRecords() {
    return { body: { records: state.esaRecords } };
  }
  async listCertificates() {
    return { body: { result: [] } };
  }
  async createRecord() {
    return { body: {} };
  }
  async updateRecord() {
    return { body: {} };
  }
  async deleteRecord() {
    return { body: {} };
  }
}

class MockAlidnsClient {
  constructor(opts = {}) {
    // 只记录凭据 ID（不回显密钥），用于断言选用了哪套 alidns 凭据
    state.alidnsClients.push({ accessKeyId: opts.accessKeyId });
  }
  async describeDomainRecords() {
    return { body: { domainRecords: { record: state.alidnsRecords } } };
  }
  async deleteDomainRecord(req) {
    state.alidnsDeletes.push(String(req.recordId));
    return { body: {} };
  }
}

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@alicloud/esa20240910') {
    return {
      default: MockEsaClient,
      ListSitesRequest: MockReq,
      ListOriginRulesRequest: MockReq,
      ListRecordsRequest: MockReq,
      ListCertificatesRequest: MockReq,
      CreateRecordRequest: MockReq,
      UpdateRecordRequest: MockReq,
      DeleteRecordRequest: MockReq,
    };
  }
  if (request === '@alicloud/alidns20150109') {
    return {
      default: MockAlidnsClient,
      DescribeDomainRecordsRequest: MockReq,
      DeleteDomainRecordRequest: MockReq,
    };
  }
  return origLoad.apply(this, arguments);
};

const realFetch = global.fetch;
global.fetch = async (url, opts = {}) => {
  const u = new URL(String(url));
  const method = (opts.method || 'GET').toUpperCase();
  const api = u.pathname.includes('/api') ? u.pathname.slice(u.pathname.indexOf('/api')) : u.pathname;
  state.luckyCalls.push({ api, method });
  let payload = { ret: 0 };
  if (api === '/api/info') {
    payload = { ret: 0 };
  } else if (api === '/api/login') {
    payload = { ret: 0, token: 'mock-token' };
  } else if (api === '/api/webservice/rules') {
    payload = state.luckyMode === 'rulesfail' ? { ret: 1, msg: 'logininvalid' } : { ret: 0, ruleList: state.rules };
  } else if (api === '/api/ddnstasklist') {
    payload = { ret: 0, data: state.tasks };
  } else if (api === '/api/ssl') {
    payload = { ret: 0, list: state.ssl };
  }
  return { status: 200, text: async () => JSON.stringify(payload) };
};

const server = require('../server.js');

let baseUrl = '';
let httpServer = null;

async function http(pathname, { method = 'GET', body, headers } = {}) {
  const res = await realFetch(baseUrl + pathname, {
    method,
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  return { status: res.status, data };
}

function baseConfig(overrides = {}) {
  return {
    lucky: {
      baseUrl: 'http://192.168.1.107:16601',
      pathPrefix: '/master',
      openToken: 'op-ent',
      account: '',
      publicIPv6: '',
      ddnsTasks: { ipv6: '', esa: '', other: '' },
      basicAuth: { enabled: false, users: [] },
      ...(overrides.lucky || {}),
    },
    esa: {
      accessKeyId: 'esa-ak',
      accessKeySecret: 'esa-sk',
      siteId: 123,
      siteName: 'test',
      rootDomain: 'alanmaster.top',
      ...(overrides.esa || {}),
    },
    gateway: {
      listenIp: '::',
      listenPort: 8443,
      originScheme: 'http',
      originHttpPort: 8000,
      enableTls: false,
      originVerify: false,
      originReadTimeout: 30,
      ruleKey: '',
    },
    panel: { token: '', theme: 'brutal-sun' },
    apps: overrides.apps || [],
  };
}

function writeCfg(cfg) {
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
}

before(async () => {
  await new Promise((resolve) => {
    httpServer = server.app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  global.fetch = realFetch;
  Module._load = origLoad;
  await new Promise((resolve) => {
    httpServer.close(resolve);
  });
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 清理临时目录失败不影响测试结果
  }
});

beforeEach(() => {
  state.luckyMode = 'ok';
  state.rules = [];
  state.tasks = [];
  state.ssl = [];
  state.luckyCalls = [];
  state.esaRecords = [];
  state.alidnsRecords = [];
  state.alidnsDeletes = [];
  state.alidnsClients = [];
});

// ---- 1. /api/summary lucky 字段 ----

test('/api/summary：Lucky 可达时返回 lucky.ok=true', async () => {
  state.luckyMode = 'ok';
  state.rules = [
    {
      RuleKey: 'rk-gw',
      RuleName: 'gw',
      ListenPort: 8443,
      ProxyList: [{ Key: 'manual-1' }, { Key: 'manual-2' }],
    },
  ];
  writeCfg(baseConfig());
  const r = await http('/api/summary');
  assert.equal(r.status, 200);
  const s = r.data.summary;
  assert.equal(s.lucky.ok, true);
  assert.equal(s.lucky.error, '');
  assert.equal(s.luckySubRules, 2);
});

test('/api/summary：Lucky 鉴权失败时返回 lucky.ok=false 与真实错误信息', async () => {
  state.luckyMode = 'rulesfail';
  writeCfg(baseConfig());
  const r = await http('/api/summary');
  assert.equal(r.status, 200);
  const s = r.data.summary;
  assert.equal(s.lucky.ok, false);
  assert.equal(typeof s.lucky.error, 'string');
  assert.match(s.lucky.error, /Lucky Token 无效或已失效/);
});

test('/api/summary：未配置 Lucky 时 lucky.ok=false 且 error 为空（前端显示 — 而非 异常）', async () => {
  writeCfg(baseConfig({ lucky: { baseUrl: '', pathPrefix: '', openToken: '', account: '' } }));
  const r = await http('/api/summary');
  assert.equal(r.status, 200);
  const s = r.data.summary;
  assert.equal(s.configured.lucky, false);
  assert.equal(s.lucky.ok, false);
  assert.equal(s.lucky.error, '');
  assert.equal(
    state.luckyCalls.some((c) => c.api === '/api/webservice/rules'),
    false,
    '未配置 Lucky 时不应请求 Lucky 规则接口',
  );
});

// ---- 2. alidns 凭据优先取 Lucky DDNS 任务 ----

const ALIDNS_TASK = { TaskKey: 'tk-alidns', DNS: { Name: 'alidns', ID: 'lucky-ak', Secret: 'lucky-sk' } };
const RESIDUE_RECORD = { recordId: 'r-1', domainName: 'alanmaster.top', RR: 'old.cdn', type: 'CNAME', value: 'x.cdn.alanmaster.top' };
const RESIDUE_BODY = {
  domainName: 'alanmaster.top',
  records: [{ rr: 'old.cdn', type: 'CNAME', value: 'x.cdn.alanmaster.top' }],
};

test('cleanup-residue：查询与删除都传入 getDdnsTasks，优先使用 Lucky DDNS 任务的 alidns 凭据', async () => {
  state.tasks = [ALIDNS_TASK];
  state.alidnsRecords = [RESIDUE_RECORD];
  writeCfg(baseConfig());

  const dry = await http('/api/lucky/ddns/cleanup-residue?dryRun=1', { method: 'POST', body: RESIDUE_BODY });
  assert.equal(dry.status, 200);
  assert.equal(dry.data.ok, true);
  assert.equal(dry.data.willDelete.length, 1);
  assert.equal(state.alidnsClients.length, 1);
  assert.equal(state.alidnsClients[0].accessKeyId, 'lucky-ak', 'dryRun 查询应使用 Lucky DDNS 任务的 alidns 凭据');

  const real = await http('/api/lucky/ddns/cleanup-residue?confirm=yes-i-am-sure', { method: 'POST', body: RESIDUE_BODY });
  assert.equal(real.status, 200);
  assert.equal(real.data.deleted.length, 1);
  assert.equal(state.alidnsClients.length, 3, 'dryRun 查询 + 真实删除的查询 + 真实删除各创建一个 alidns 客户端');
  assert.equal(state.alidnsClients[1].accessKeyId, 'lucky-ak', '真实删除前的查询应使用 Lucky DDNS 任务的 alidns 凭据');
  assert.equal(state.alidnsClients[2].accessKeyId, 'lucky-ak', '真实删除应使用 Lucky DDNS 任务的 alidns 凭据');
  assert.deepEqual(state.alidnsDeletes, ['r-1']);
});

test('cleanup-residue：Lucky 任务不含 alidns 凭据时回退 ESA AccessKey', async () => {
  state.tasks = [{ TaskKey: 'tk-other', DNS: { Name: 'cloudflare', ID: 'cf-id', Secret: 'cf-sk' } }];
  state.alidnsRecords = [RESIDUE_RECORD];
  writeCfg(baseConfig());
  const dry = await http('/api/lucky/ddns/cleanup-residue?dryRun=1', { method: 'POST', body: RESIDUE_BODY });
  assert.equal(dry.data.ok, true);
  assert.equal(state.alidnsClients[0].accessKeyId, 'esa-ak');
});

test('GET /api/diagnostics/esa-cname：alidns 查询传入 getDdnsTasks，优先使用 Lucky DDNS 任务凭据', async () => {
  state.tasks = [ALIDNS_TASK];
  state.esaRecords = [];
  writeCfg(baseConfig());
  const r = await http('/api/diagnostics/esa-cname');
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(state.alidnsClients.length, 1);
  assert.equal(state.alidnsClients[0].accessKeyId, 'lucky-ak');
});

// ---- 3. index.html 文案 ----

test('index.html：CDN 指标标签改为加速域名数量，不再写“CDN 可达”', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(/CDN\s*可达/.test(html), false, 'index.html 不应再出现“CDN 可达”标签');
  const m = html.match(/id="health-metric-cdn"[\s\S]{0,200}?health-metric-label">([^<]+)</);
  assert.ok(m, '应保留 health-metric-cdn 指标');
  assert.match(m[1], /加速域名/);
});

test('index.html：回源网关未下发到 Lucky 的字段标注“仅记录”并给出说明', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8').replace(/\r\n/g, '\n');
  const start = html.indexOf('回源网关</h2>');
  assert.ok(start > 0, '应保留回源网关设置卡片');
  const end = html.indexOf('</section>', start);
  const section = html.slice(start, end);
  assert.match(section, /回源 http 端口（仅记录/);
  assert.match(section, /校验回源证书（仅记录/);
  assert.match(section, /回源超时（[^<]*仅记录/);
  assert.match(section, /不会下发到\s*Lucky/);
});

// ---- 4. deploy.sh 回滚 ----

const FAKE_SRC = {
  sudo: '#!/bin/sh\necho "sudo $*" >> "$FAKE_LOG"\nexec "$@"\n',
  chown: '#!/bin/sh\nexit 0\n',
  sleep: '#!/bin/sh\nexit 0\n',
  curl: `#!/bin/sh
n=0
if [ -f "$FAKE_CURL_COUNT" ]; then
  n=$(cat "$FAKE_CURL_COUNT")
fi
n=$((n + 1))
echo "$n" > "$FAKE_CURL_COUNT"
if [ "$n" -le "\${FAKE_CURL_FAIL_COUNT:-0}" ]; then
  exit 1
fi
exit 0
`,
  docker: `#!/bin/sh
echo "docker $*" >> "$FAKE_LOG"
cmd="$1"
shift
case "$cmd" in
  ps)
    if [ "$1" = "-a" ]; then
      [ -f "$FAKE_NAMES" ] && cat "$FAKE_NAMES"
    else
      echo "NAMES STATUS PORTS"
    fi
    ;;
  run)
    echo "edgelink" >> "$FAKE_NAMES"
    echo "cid-new"
    ;;
  rename)
    awk -v o="$1" -v n="$2" '$0 == o { print n; next } { print }' "$FAKE_NAMES" > "$FAKE_NAMES.tmp" && mv "$FAKE_NAMES.tmp" "$FAKE_NAMES"
    ;;
  rm)
    target=""
    for a in "$@"; do
      case "$a" in
        -*) ;;
        *) target="$a" ;;
      esac
    done
    if [ -n "$target" ] && [ -f "$FAKE_NAMES" ]; then
      awk -v t="$target" '$0 == t { next } { print }' "$FAKE_NAMES" > "$FAKE_NAMES.tmp" && mv "$FAKE_NAMES.tmp" "$FAKE_NAMES"
    fi
    ;;
  logs)
    echo "fake container logs"
    ;;
esac
exit 0
`,
};

function posixPath(p) {
  return p.replace(/\\/g, '/');
}

function simulateDeploy({ names = [], failCount = 0 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'edgelink-deploy-sim-'));
  const fakebin = path.join(root, 'bin');
  const home = path.join(root, 'home');
  fs.mkdirSync(fakebin);
  fs.mkdirSync(home);
  for (const [name, src] of Object.entries(FAKE_SRC)) {
    const file = path.join(fakebin, name);
    fs.writeFileSync(file, src, { mode: 0o755 });
    try {
      fs.chmodSync(file, 0o755);
    } catch {
      // Windows 上 chmod 可能无效，Git Bash 仍可按 shebang 执行
    }
  }
  const logPath = path.join(root, 'log.txt');
  const namesPath = path.join(root, 'names.txt');
  const countPath = path.join(root, 'curl-count.txt');
  fs.writeFileSync(logPath, '');
  fs.writeFileSync(namesPath, names.length ? names.join('\n') + '\n' : '');
  fs.writeFileSync(countPath, '0');
  const env = {
    ...process.env,
    HOME: posixPath(home),
    FAKE_LOG: posixPath(logPath),
    FAKE_NAMES: posixPath(namesPath),
    FAKE_CURL_COUNT: posixPath(countPath),
    FAKE_CURL_FAIL_COUNT: String(failCount),
  };
  const deploySh = path.join(ROOT, 'deploy.sh');
  let res;
  if (process.platform === 'win32') {
    env.FAKEBIN = fakebin;
    env.DEPLOY_SH = posixPath(deploySh);
    res = spawnSync('bash', ['-c', 'export PATH="$(cygpath -u "$FAKEBIN"):$PATH"; exec bash "$DEPLOY_SH"'], {
      env,
      encoding: 'utf8',
      timeout: 20000,
    });
  } else {
    env.PATH = `${fakebin}:${process.env.PATH}`;
    res = spawnSync('bash', [deploySh], { env, encoding: 'utf8', timeout: 20000 });
  }
  if (res.error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw res.error;
  }
  const output = `${res.stdout || ''}\n${res.stderr || ''}`;
  const dockerOps = fs
    .readFileSync(logPath, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('docker '))
    .map((line) => line.slice('docker '.length).trim());
  const finalNames = fs
    .readFileSync(namesPath, 'utf8')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  fs.rmSync(root, { recursive: true, force: true });
  return { status: res.status, output, dockerOps, finalNames };
}

function indexOfOp(dockerOps, re, from = 0) {
  for (let i = from; i < dockerOps.length; i += 1) {
    if (re.test(dockerOps[i])) return i;
  }
  return -1;
}

test('deploy.sh：新容器始终不健康时删除新容器并回滚到旧容器（rename 回去并 start）', () => {
  // 前 15 次 curl 失败（新容器 15 轮健康检查），第 16 次（旧容器回滚后）成功
  const sim = simulateDeploy({ names: ['edgelink'], failCount: 15 });
  assert.equal(sim.status, 1, `回滚后仍应返回非零退出码，输出：\n${sim.output}`);
  assert.match(sim.output, /已回滚到旧容器/);

  const stopIdx = indexOfOp(sim.dockerOps, /^stop edgelink$/);
  const renameOldIdx = indexOfOp(sim.dockerOps, /^rename edgelink edgelink-old$/);
  const runIdx = indexOfOp(sim.dockerOps, /^run -d /);
  const rmNewIdx = indexOfOp(sim.dockerOps, /^rm -f edgelink$/);
  const renameBackIdx = indexOfOp(sim.dockerOps, /^rename edgelink-old edgelink$/);
  const startIdx = indexOfOp(sim.dockerOps, /^start edgelink$/);
  assert.ok(stopIdx >= 0, `应停止旧容器：${JSON.stringify(sim.dockerOps)}`);
  assert.ok(renameOldIdx > stopIdx, '旧容器应先改名保留而非直接删除');
  assert.ok(runIdx > renameOldIdx, '应在保留旧容器备份后启动新容器');
  assert.ok(rmNewIdx > runIdx, '新容器失败后应被删除');
  assert.ok(renameBackIdx > rmNewIdx, '旧容器应改回原名');
  assert.ok(startIdx > renameBackIdx, '应重新启动旧容器');
  assert.deepEqual(sim.finalNames, ['edgelink'], '回滚后只保留原 edgelink 容器');
});

test('deploy.sh：回滚后旧容器仍不健康也保持旧容器运行并退出 1', () => {
  const sim = simulateDeploy({ names: ['edgelink'], failCount: 999 });
  assert.equal(sim.status, 1);
  assert.match(sim.output, /尚未通过健康检查/);
  assert.deepEqual(sim.finalNames, ['edgelink']);
  assert.ok(indexOfOp(sim.dockerOps, /^start edgelink$/) >= 0, '旧容器应被重新启动');
});

test('deploy.sh：新容器健康后删除回滚备份容器并退出 0', () => {
  const sim = simulateDeploy({ names: ['edgelink'], failCount: 0 });
  assert.equal(sim.status, 0, `健康时应退出 0，输出：\n${sim.output}`);
  const renameOldIdx = indexOfOp(sim.dockerOps, /^rename edgelink edgelink-old$/);
  const runIdx = indexOfOp(sim.dockerOps, /^run -d /);
  const rmOldIdx = indexOfOp(sim.dockerOps, /^rm edgelink-old$/);
  assert.ok(renameOldIdx >= 0, '旧容器应先保留为 edgelink-old');
  assert.ok(runIdx > renameOldIdx);
  assert.ok(rmOldIdx > runIdx, '新容器健康后才删除旧容器备份');
  assert.equal(indexOfOp(sim.dockerOps, /^rm -f edgelink$/), -1, '健康时不得删除新容器');
  assert.deepEqual(sim.finalNames, ['edgelink']);
});

test('deploy.sh：无旧容器时不回滚，新容器不健康保留现场并退出 1', () => {
  const sim = simulateDeploy({ names: [], failCount: 999 });
  assert.equal(sim.status, 1);
  assert.equal(indexOfOp(sim.dockerOps, /^rename /), -1, '无旧容器不应尝试改名回滚');
  assert.equal(indexOfOp(sim.dockerOps, /^rm -f edgelink$/), -1, '无旧容器时不删除新容器以便排查');
  assert.ok(indexOfOp(sim.dockerOps, /^logs --tail 50 edgelink$/) >= 0, '应输出新容器日志');
  assert.deepEqual(sim.finalNames, ['edgelink']);
});

test('deploy.sh：存在上次遗留的 edgelink-old 时先清理再改名', () => {
  const sim = simulateDeploy({ names: ['edgelink', 'edgelink-old'], failCount: 0 });
  assert.equal(sim.status, 0, `输出：\n${sim.output}`);
  const rmStaleIdx = indexOfOp(sim.dockerOps, /^rm -f edgelink-old$/);
  const renameOldIdx = indexOfOp(sim.dockerOps, /^rename edgelink edgelink-old$/);
  assert.ok(rmStaleIdx >= 0, `应先清理遗留备份：${JSON.stringify(sim.dockerOps)}`);
  assert.ok(renameOldIdx > rmStaleIdx);
  assert.deepEqual(sim.finalNames, ['edgelink']);
});
