'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {
  CLI_UID_PATTERN,
  resolveCliAuthFile,
  isLogoutMarkerActive,
  sessionDomainMatchesCodeBuddyCn,
  freshenSessionRefreshTimestamp,
  buildCliAuthOutput,
  syncFlatCredentialFields,
  switchCliAccount,
  listCliSwitchableAccounts,
} = require('../scripts/cli-switch.js');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const SESSION = (uid, domain, overrides = {}) => ({
  account: { uid, nickname: '账号 ' + uid },
  auth: { accessToken: 'at-' + uid, refreshToken: 'rt-' + uid, expiresAt: '2027-06-01T00:00:00Z', domain, ...overrides },
});

test('uid pattern, auth file resolution and domain matching', () => {
  assert.equal(CLI_UID_PATTERN.test('good_uid-1'), true);
  assert.equal(CLI_UID_PATTERN.test('../escape'), false);
  assert.equal(resolveCliAuthFile({ extensionAuth: 'E', env: {} }), path.join('E', 'Tencent-Cloud.coding-copilot.info'));
  assert.equal(resolveCliAuthFile({ extensionAuth: 'E', env: { CODEBUDDY_AUTH_ID: 'Foo.bar' } }), path.join('E', 'Foo.bar.info'));
  // 显式路径必须是平台绝对路径：Windows 用盘符，POSIX 用 / 开头。
  const explicitPath = process.platform === 'win32' ? 'C:\\explicit\\cli.info' : '/explicit/cli.info';
  assert.equal(resolveCliAuthFile({ extensionAuth: 'E', env: { CODEBUDDY_AUTH_FILE_PATH: explicitPath } }), path.resolve(explicitPath));
  assert.equal(resolveCliAuthFile({ extensionAuth: 'E', env: { CODEBUDDY_AUTH_FILE_PATH: 'relative/cli.info' } }), path.join('E', 'Tencent-Cloud.coding-copilot.info'));
  assert.equal(resolveCliAuthFile({ extensionAuth: '', env: {} }), '');
  assert.equal(sessionDomainMatchesCodeBuddyCn(SESSION('u', 'https://www.codebuddy.cn')), true);
  assert.equal(sessionDomainMatchesCodeBuddyCn(SESSION('u', 'https://www.workbuddy.cn')), false);
  assert.equal(sessionDomainMatchesCodeBuddyCn(SESSION('u', '')), true);
});

test('logout marker only blocks while it is newer than the auth file', t => {
  const dir = fixture(t);
  const file = path.join(dir, 'cli.info');
  fs.writeFileSync(file, '{}');
  assert.equal(isLogoutMarkerActive(file), false);
  fs.writeFileSync(file + '.logged-out', '');
  assert.equal(isLogoutMarkerActive(file), true);
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(file + '.logged-out', future, future);
  fs.utimesSync(file, new Date(Date.now() + 10000), new Date(Date.now() + 10000));
  assert.equal(isLogoutMarkerActive(file), false);
});

test('freshen only bumps lastRefreshTime inside the safe window', () => {
  const now = Date.now();
  const auth = { expiresAt: now + 30 * 24 * 3600 * 1000, lastRefreshTime: now - 60000, accessToken: 'a', refreshToken: 'r' };
  assert.equal(freshenSessionRefreshTimestamp({ auth }, now), true);
  assert.equal(auth.accessToken, 'a');
  assert.equal(auth.refreshToken, 'r');
  assert.equal(auth.lastRefreshTime, now);
  assert.equal(freshenSessionRefreshTimestamp({ auth: { expiresAt: now + 3600 * 1000 } }, now), false);
  assert.equal(freshenSessionRefreshTimestamp({ auth: { expiresAt: now + 30 * 24 * 3600 * 1000, lastRefreshTime: now - 5000 } }, now), false);
  assert.equal(freshenSessionRefreshTimestamp({ auth: { expiresAt: now + 30 * 24 * 3600 * 1000, lastRefreshTime: now + 1000 } }, now), false);
});

test('cli output keeps template fields and mirrors account lists', () => {
  const template = { id: 'Tencent-Cloud.coding-copilot', converted: true, extra: 'keep', accounts: [{ uid: 'old' }] };
  const session = SESSION('u1', 'https://www.codebuddy.cn');
  const output = buildCliAuthOutput(template, session);
  assert.equal(output.id, 'Tencent-Cloud.coding-copilot');
  assert.equal(output.converted, true);
  assert.equal(output.extra, 'keep');
  assert.equal(output.account.uid, 'u1');
  assert.equal(output.auth.accessToken, 'at-u1');
  assert.deepEqual(output.accounts, [output.account]);
  assert.deepEqual(buildCliAuthOutput(null, session).account.uid, 'u1');
});

test('flat credential copy is aligned to auth, including the wrapped accessToken form', () => {
  const session = SESSION('u1', 'https://www.codebuddy.cn');
  // 明文扁平模板：顶层旧 token 必须被对齐，否则 CLI 会拿旧 refresh token 换发触发复用检测。
  const flatTemplate = { token: 'old-at', accessToken: 'old-at', refreshToken: 'old-rt', expiresAt: 1, domain: 'www.codebuddy.cn', account: { uid: 'old' } };
  const flat = buildCliAuthOutput(flatTemplate, session);
  assert.equal(flat.token, 'at-u1');
  assert.equal(flat.refreshToken, 'rt-u1');
  assert.equal(flat.accessToken, 'at-u1');
  assert.equal(flat.expiresAt, session.auth.expiresAt);
  // wrapped 形态（accessToken = uid+'+'+token）按模板形态继续包装。
  const wrappedTemplate = { token: 'old-at', accessToken: 'old+old-at', refreshToken: 'old-rt', account: { uid: 'old' } };
  const wrapped = buildCliAuthOutput(wrappedTemplate, session);
  assert.equal(wrapped.accessToken, 'u1+at-u1');
  // 无扁平字段的模板不新增扁平副本。
  const plain = buildCliAuthOutput({ id: 'x' }, session);
  assert.equal(plain.token, undefined);
  assert.equal(plain.refreshToken, undefined);
});

test('switch refuses invalid uid, missing backup, identity mismatch, foreign domain and encrypted templates', t => {
  const dir = fixture(t);
  const accountsDir = path.join(dir, 'accounts');
  fs.mkdirSync(accountsDir);
  fs.writeFileSync(path.join(accountsDir, 'u1.info'), JSON.stringify(SESSION('u1', 'https://www.codebuddy.cn')));
  fs.writeFileSync(path.join(accountsDir, 'u2.info'), JSON.stringify(SESSION('u2', 'https://www.workbuddy.cn')));
  const opts = { accountsDir, authFile: path.join(dir, 'cli.info'), fs };
  assert.match(switchCliAccount({ ...opts, uid: '../x' }).error, /uid 格式无效/);
  assert.match(switchCliAccount({ ...opts, uid: 'missing' }).error, /读取失败/);
  assert.match(switchCliAccount({ ...opts, uid: 'u2' }).error, /不属于国内版/);
  fs.writeFileSync(path.join(accountsDir, 'bad.info'), JSON.stringify({ account: { uid: 'other' }, auth: {} }));
  fs.writeFileSync(path.join(accountsDir, 'u3.info'), JSON.stringify({ broken: true }));
  assert.match(switchCliAccount({ ...opts, uid: 'u3' }).error, /account\/auth/);
  fs.writeFileSync(path.join(accountsDir, 'env.info'), JSON.stringify({ $wbEncrypted: 1, envelope: 'ZW5jbGV5dGVkLWRhdGE=' }));
  const encrypted = switchCliAccount({ ...opts, uid: 'env' });
  assert.match(encrypted.error, /解密失败|会话结构/);
  fs.writeFileSync(opts.authFile, JSON.stringify({ $wbEncrypted: 1, envelope: 'ZW5jbGV5dGVkLWRhdGE=' }));
  assert.match(switchCliAccount({ ...opts, uid: 'u1' }).error, /加密信封格式/);
});

test('switch writes atomically, preserves template, honours logout marker and skip guards', t => {
  const dir = fixture(t);
  const accountsDir = path.join(dir, 'accounts');
  fs.mkdirSync(accountsDir);
  const authFile = path.join(dir, 'cli.info');
  fs.writeFileSync(path.join(accountsDir, 'u1.info'), JSON.stringify(SESSION('u1', 'https://www.codebuddy.cn')));
  fs.writeFileSync(path.join(accountsDir, 'u2.info'), JSON.stringify(SESSION('u2', 'https://www.codebuddy.cn')));
  const opts = { accountsDir, authFile, fs };
  // 无模板（CLI 未登录过）时直接写入明文会话。
  const first = switchCliAccount({ ...opts, uid: 'u1' });
  assert.equal(first.ok && first.switched, true);
  const written = JSON.parse(fs.readFileSync(authFile, 'utf8'));
  assert.equal(written.account.uid, 'u1');
  assert.equal(written.auth.refreshToken, 'rt-u1');
  // Windows 文件权限不遵循 POSIX mode，不在此断言。
  // 幂等：同账号同凭据跳过。
  const again = switchCliAccount({ ...opts, uid: 'u1' });
  assert.equal(again.skipped, true);
  assert.equal(again.reason, 'already-synced');
  // 用户主动退出：未 force 拒绝；force 清除退出标记并写入。
  fs.writeFileSync(authFile + '.logged-out', '');
  const blocked = switchCliAccount({ ...opts, uid: 'u2' });
  assert.match(blocked.error, /退出标记/);
  const forced = switchCliAccount({ ...opts, uid: 'u2', force: true });
  assert.equal(forced.switched, true);
  assert.equal(fs.existsSync(authFile + '.logged-out'), false);
  assert.equal(JSON.parse(fs.readFileSync(authFile, 'utf8')).account.uid, 'u2');
  // 模板保留 CLI 字段。
  fs.writeFileSync(authFile, JSON.stringify({ id: 'Tencent-Cloud.coding-copilot', converted: true }));
  const withTemplate = switchCliAccount({ ...opts, uid: 'u1' });
  assert.equal(withTemplate.switched, true);
  const output = JSON.parse(fs.readFileSync(authFile, 'utf8'));
  assert.equal(output.id, 'Tencent-Cloud.coding-copilot');
  assert.equal(output.converted, true);
  assert.equal(output.account.uid, 'u1');
});

test('switch never rolls a same-account CLI credential back to an older chain', t => {
  const dir = fixture(t);
  const accountsDir = path.join(dir, 'accounts');
  fs.mkdirSync(accountsDir);
  const authFile = path.join(dir, 'cli.info');
  const now = Date.now();
  const fresh = SESSION('u1', 'https://www.codebuddy.cn', {
    accessToken: 'at-new', refreshToken: 'rt-new',
    expiresAt: new Date(now + 30 * 24 * 3600 * 1000).toISOString(),
    lastRefreshTime: now,
  });
  const stale = SESSION('u1', 'https://www.codebuddy.cn', {
    accessToken: 'at-old', refreshToken: 'rt-old',
    expiresAt: new Date(now + 30 * 24 * 3600 * 1000).toISOString(),
    lastRefreshTime: now - 60000,
  });
  fs.writeFileSync(path.join(accountsDir, 'u1.info'), JSON.stringify(stale));
  fs.writeFileSync(authFile, JSON.stringify(fresh));
  const result = switchCliAccount({ accountsDir, authFile, uid: 'u1', fs, now: now + 60000 });
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'current-newer');
  assert.equal(JSON.parse(fs.readFileSync(authFile, 'utf8')).auth.refreshToken, 'rt-new');
});

test('listing only exposes domestic accounts and the manager route enforces the profile allowlist', async t => {
  const dir = fixture(t);
  const accountsDir = path.join(dir, 'accounts');
  fs.mkdirSync(accountsDir);
  fs.writeFileSync(path.join(accountsDir, 'u1.info'), JSON.stringify(SESSION('u1', 'https://www.codebuddy.cn')));
  fs.writeFileSync(path.join(accountsDir, 'u2.info'), JSON.stringify(SESSION('u2', 'https://www.workbuddy.cn')));
  fs.writeFileSync(path.join(accountsDir, 'not-an-account.txt'), 'junk');
  const listed = listCliSwitchableAccounts({ accountsDir, fs });
  assert.deepEqual(listed.accounts, [{ uid: 'u1', nickname: '账号 u1' }]);
  assert.deepEqual(listCliSwitchableAccounts({ accountsDir: path.join(dir, 'missing'), fs }).accounts, []);

  const token = 'test-token';
  let switchBodies = [];
  const makeEngine = (config) => ({
    id: config.id,
    config,
    isRunning: () => true,
    start: () => ({ ok: true }),
    stop: async () => ({ ok: true }),
    launchClient: async () => ({ status: 202, body: { ok: true } }),
    fetchSessions: async () => ({ ok: true, count: 0, sessions: [] }),
    exportSessionsArchive: async () => ({ status: 200, count: 0, archive: Buffer.alloc(0) }),
    importSessionsArchive: async () => ({ status: 200, body: { ok: true } }),
    storageUsage: () => ({ bytes: 0, files: 0, breakdown: [], truncated: false }),
    cleanupTemp: async () => ({ status: 200, body: { ok: true } }),
    status: async () => ({ id: config.id, name: config.name, uiPort: config.uiPort, installed: config.installed, supervised: true, apiOk: true, version: null, clientRunning: false, cdpConnected: false, needsDebugRelaunch: false, developmentAuth: false }),
  });
  const { createManagerServer } = require('../scripts/manager.js');
  const testAuthFile = path.join(dir, 'cli.info');
  const { server } = await createManagerServer({
    sharedDir: dir,
    token,
    cliAuthFile: testAuthFile,
    engines: [
      makeEngine({ id: 'codebuddy-cn', name: 'CodeBuddy CN', kind: 'codebuddy', uiPort: 47834, dataDir: dir, installed: true, appPath: 'z' }),
      makeEngine({ id: 'workbuddy-cn', name: 'WorkBuddy', kind: 'workbuddy', uiPort: 47832, dataDir: dir, installed: true, appPath: 'x' }),
    ],
    spawn: () => { throw new Error('not used'); },
    fetchStatus: async () => null,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const request = (method, p, payload, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : {} }));
    });
    req.on('error', reject);
    req.end(payload);
  });
  const auth = { 'x-manager-token': token };
  const accounts = await request('GET', '/api/cli/accounts?sourceId=codebuddy-cn', null, auth);
  assert.equal(accounts.status, 200);
  assert.deepEqual(accounts.body.accounts, [{ uid: 'u1', nickname: '账号 u1' }]);
  const wrongEngine = await request('GET', '/api/cli/accounts?sourceId=workbuddy-cn', null, auth);
  assert.equal(wrongEngine.status, 400);
  const noToken = await request('GET', '/api/cli/accounts');
  assert.equal(noToken.status, 403);
  switchBodies = [];
  const switched = await request('POST', '/api/engines/codebuddy-cn/cli-switch', JSON.stringify({ uid: 'u1' }), auth);
  assert.equal(switched.status, 200);
  assert.equal(switched.body.switched, true);
  const unsupported = await request('POST', '/api/engines/workbuddy-cn/cli-switch', JSON.stringify({ uid: 'u1' }), auth);
  assert.equal(unsupported.status, 400);
});
