// P2 backend-7：DDNS AAAA 内容读取（ipv6Address）与 addDdnsAaaaRecord 跳过/更新分支。
// 不触网：global.fetch 全量 mock Lucky API；临时 LUCKY_ESA_CONFIG_PATH 隔离；不启动 HTTP 服务器。
const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lucky-esa-p2-ddns-'));
process.env.LUCKY_ESA_CONFIG_PATH = path.join(tmpDir, 'config.json');

const {
  readRecordContent,
  readRecordDetail,
  addDdnsAaaaRecord,
} = require('../lib/ddns');
const { clearLuckyTokenCache } = require('../lib/lucky');

const realFetch = global.fetch;

after(() => {
  global.fetch = realFetch;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  clearLuckyTokenCache();
});

// ---- 单元：内容读取 ----

test('readRecordContent 读取 SyncRecordData.ipv6Address', () => {
  const r = { SyncRecordData: { type: 'AAAA', ipv6Address: '{ipv6Addr}' } };
  assert.equal(readRecordContent(r, 'ipv6Address'), '{ipv6Addr}');
});

test('readRecordContent 回退扁平 record.ipv6Address', () => {
  assert.equal(readRecordContent({ ipv6Address: '2001:db8::1' }, 'ipv6Address'), '2001:db8::1');
  assert.equal(
    readRecordContent({ ipv6Address: '2001:db8::1', SyncRecordData: {} }, 'ipv6Address'),
    '2001:db8::1',
  );
  // 嵌套存在时优先嵌套
  assert.equal(
    readRecordContent(
      { ipv6Address: '2001:db8::1', SyncRecordData: { ipv6Address: '{ipv6Addr}' } },
      'ipv6Address',
    ),
    '{ipv6Addr}',
  );
});

test('readRecordContent 保持 TXT 缺值返回空与 CNAME 回退', () => {
  assert.equal(readRecordContent({ SyncRecordData: {} }, 'TXTContent'), '');
  assert.equal(
    readRecordContent({ SyncRecordData: { CNAMEContent: 'c.example' } }, 'CNAMEContent'),
    'c.example',
  );
  assert.equal(
    readRecordContent({ SyncRecordData: { CNAMEContent: 'c.example' } }, undefined),
    'c.example',
  );
});

test('readRecordDetail 暴露 ipv6Address（嵌套与扁平）', () => {
  const nested = readRecordDetail({ SyncRecordData: { type: 'AAAA', ipv6Address: '{ipv6Addr}' } });
  assert.equal(nested.ipv6Address, '{ipv6Addr}');
  const flat = readRecordDetail({ ipv6Address: '2001:db8::2' });
  assert.equal(flat.ipv6Address, '2001:db8::2');
  assert.equal(readRecordDetail({ SyncRecordData: {} }).ipv6Address, '');
});

// ---- 集成：addDdnsAaaaRecord ----

function makeConfig() {
  return {
    lucky: {
      baseUrl: 'http://lucky.test:16601',
      pathPrefix: '',
      openToken: 'ddns-open-token',
      account: '',
      password: '',
      ddnsTasks: {},
    },
    esa: { rootDomain: 'alanmaster.top' },
  };
}

async function runAaaaSync(records) {
  const calls = { puts: [], manualSync: 0, paths: [] };
  global.fetch = async (url, options = {}) => {
    const u = new URL(String(url));
    const method = (options.method || 'GET').toUpperCase();
    calls.paths.push(`${method} ${u.pathname}`);
    let payload = { ret: 0 };
    if (u.pathname === '/api/info') {
      payload = { ret: 0 };
    } else if (u.pathname === '/api/ddnstasklist') {
      payload = { ret: 0, data: [{ TaskKey: 'T1', DNS: { Name: 'alidns' }, Records: [] }] };
    } else if (u.pathname === '/api/ddns/task/T1') {
      payload = { ret: 0, task: { TaskKey: 'T1', Name: 'ipv6', DNS: { Name: 'alidns' }, Records: records } };
    } else if (u.pathname === '/api/ddns' && method === 'PUT') {
      calls.puts.push(JSON.parse(options.body));
      payload = { ret: 0 };
    } else if (u.pathname === '/api/ddns/manualSync/T1') {
      calls.manualSync += 1;
      payload = { ret: 0 };
    } else {
      payload = { ret: 1, msg: `unexpected ${method} ${u.pathname}` };
    }
    return { status: 200, text: async () => JSON.stringify(payload) };
  };
  try {
    const result = await addDdnsAaaaRecord(makeConfig(), 'app.nas', 'alanmaster.top', '');
    return { result, calls };
  } finally {
    global.fetch = realFetch;
  }
}

test('addDdnsAaaaRecord 已存在且 ipv6Address/remark 一致时 skipped', async () => {
  const { result, calls } = await runAaaaSync([
    {
      Key: 'k1',
      SyncRecordData: {
        type: 'AAAA',
        DomainName: 'alanmaster.top',
        SubDomainName: 'app.nas',
        ipv6Address: '{ipv6Addr}',
        remark: '',
      },
    },
  ]);
  assert.equal(result.added, false);
  assert.equal(result.updated, false);
  assert.equal(result.skipped, true);
  assert.equal(calls.puts.length, 1);
  assert.equal(calls.puts[0].Records[0].SyncRecordData.ipv6Address, '{ipv6Addr}');
  assert.equal(calls.manualSync, 1);
});

test('addDdnsAaaaRecord 已存在但 ipv6Address 不一致时 updated', async () => {
  const { result, calls } = await runAaaaSync([
    {
      Key: 'k2',
      SyncRecordData: {
        type: 'AAAA',
        DomainName: 'alanmaster.top',
        SubDomainName: 'app.nas',
        ipv6Address: '{old}',
        remark: '',
      },
    },
  ]);
  assert.equal(result.added, false);
  assert.equal(result.updated, true);
  assert.equal(result.skipped, false);
  assert.equal(calls.puts.length, 1);
  const putRecord = calls.puts[0].Records[0];
  assert.equal(putRecord.SyncRecordData.ipv6Address, '{ipv6Addr}');
  assert.equal(putRecord.SyncRecordData.fullDomainName, 'app.nas.alanmaster.top');
  assert.equal(calls.manualSync, 1);
});
