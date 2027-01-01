'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {
  secretItemKey,
  vscodeDataDir,
  findExistingStateDbPath,
  resolveStateDbPath,
  decryptSecretPayload,
  encryptSecretPayload,
  buildExtSessionJson,
  accFromBackupSession,
  codebuddyDomainFor,
  switchVscodeAccount,
} = require('../scripts/vscode-switch.js');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-vsc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const SESSION = (uid, domain) => ({
  account: { uid, nickname: '账号 ' + uid },
  auth: { accessToken: 'at-' + uid, refreshToken: 'rt-' + uid, tokenType: 'Bearer', expiresAt: '2027-06-01T00:00:00Z', domain },
});

test('secret item key matches the verified ItemTable format', () => {
  assert.equal(secretItemKey(), 'secret://{"extensionId":"tencent-cloud.coding-copilot","key":"Tencent-Cloud.coding-copilot.new.accessToken"}');
});

test('data dir resolution honours overrides and platform defaults', (t) => {
  const dir = fixture(t);
  assert.equal(vscodeDataDir({ dataDir: 'D:\\override' }), 'D:\\override');
  assert.match(vscodeDataDir({ platform: 'win32', env: { APPDATA: 'R' } }), /Code$/);
  assert.equal(vscodeDataDir({ platform: 'linux', env: { XDG_CONFIG_HOME: '/x' }, home: '/h' }), path.join('/x', 'Code'));
  assert.equal(vscodeDataDir({ platform: 'linux', env: {}, home: '/h' }), path.join('/h', '.config', 'Code'));
  const preferred = path.join(dir, 'User', 'globalStorage', 'state.vscdb');
  assert.equal(findExistingStateDbPath(dir), null);
  assert.equal(resolveStateDbPath(dir), preferred);
  assert.ok(fs.existsSync(path.join(dir, 'User', 'globalStorage')));
  fs.writeFileSync(preferred, '');
  assert.equal(findExistingStateDbPath(dir), preferred);
  assert.equal(resolveStateDbPath(dir), preferred);
});

test('AES-GCM v10 (windows model) round-trips with an injected key', () => {
  const key = Buffer.alloc(32, 7);
  const encrypted = encryptSecretPayload(Buffer.from('payload-json'), null, 'D:\\Data', { platform: 'win32', dpapiUnprotect: () => { throw new Error('not used'); }, vscodeKeyOverride: key });
  assert.equal(encrypted.subarray(0, 3).toString(), 'v10');
  assert.equal(decryptSecretPayload(encrypted, 'D:\\Data', { platform: 'win32', vscodeKeyOverride: key }).toString(), 'payload-json');
});

test('AES-CBC v10 (mac/linux model) round-trips with pbkdf2 key', () => {
  const options = { platform: 'darwin', keychainService: 'Code Safe Storage', macosKeychainPassword: () => 'keychain-password' };
  const encrypted = encryptSecretPayload(Buffer.from('mac-payload'), null, '/x', options);
  assert.equal(encrypted.subarray(0, 3).toString(), 'v10');
  assert.equal(decryptSecretPayload(encrypted, '/x', options).toString(), 'mac-payload');
  // Linux 固定 v10 密钥回退。
  const linuxOptions = { platform: 'linux' };
  const linuxEncrypted = encryptSecretPayload(Buffer.from('linux-payload'), 'v10', '/x', linuxOptions);
  assert.equal(decryptSecretPayload(linuxEncrypted, '/x', linuxOptions).toString(), 'linux-payload');
});

test('payload merge preserves extension-private fields and upserts accounts', () => {
  const existing = JSON.stringify({
    scope: 'offline_access', sessionState: 's', notBeforePolicy: 'n',
    auth: { scope: 'offline', refreshExpiresAt: '1700000000000' },
    accounts: [{ uid: 'old', nickname: '旧账号' }],
    privateTop: 'keep',
  });
  const acc = {
    uid: 'u1', nickname: '新账号', domain: 'www.workbuddy.cn',
    refresh_token: 'rt-1', access_token: 'at-1', token_type: 'Bearer',
    expiresAt: 1800000000000,
  };
  const payload = JSON.parse(buildExtSessionJson(acc, existing));
  assert.equal(payload.privateTop, 'keep');
  assert.equal(payload.id, 'Tencent-Cloud.coding-copilot');
  assert.equal(payload.accessToken, 'u1+at-1');
  assert.equal(payload.converted, true);
  assert.equal(payload.domain, 'www.codebuddy.cn');
  assert.equal(payload.auth.scope, 'offline');
  assert.equal(payload.auth.accessToken, 'at-1');
  assert.equal(payload.auth.refreshToken, 'rt-1');
  assert.equal(payload.auth.refreshExpiresAt, '1700000000000');
  assert.equal(typeof payload.auth.lastRefreshTime, 'number');
  assert.ok(Math.abs(Number(payload.auth.lastRefreshTime) - Date.now()) < 60000);
  assert.equal(payload.account.uid, 'u1');
  assert.equal(payload.account.lastLogin, true);
  assert.equal(payload.accounts.length, 2);
  assert.equal(payload.accounts[0].lastLogin, false);
  assert.equal(payload.accounts[1].uid, 'u1');
  // 无既有 secret 时退化为单账号完整载荷。
  const fresh = JSON.parse(buildExtSessionJson(acc, null));
  assert.deepEqual(fresh.accounts.map(a => a.uid), ['u1']);
  assert.equal(fresh.auth.refreshExpiresAt, 0);
});

test('acc mapping decrypts envelopes and normalizes the domestic domain', () => {
  const acc = accFromBackupSession(SESSION('u1', 'www.codebuddy.cn'));
  assert.equal(acc.access_token, 'at-u1');
  assert.equal(acc.refresh_token, 'rt-u1');
  assert.equal(codebuddyDomainFor('www.workbuddy.cn'), 'www.codebuddy.cn');
  assert.equal(codebuddyDomainFor('workbuddy.cn'), 'www.codebuddy.cn');
  assert.equal(codebuddyDomainFor(''), 'www.codebuddy.cn');
  assert.equal(codebuddyDomainFor('https://custom.example'), 'https://custom.example');
});

test('switch writes the encrypted secret into state.vscdb and refuses while VS Code runs', t => {
  const dir = fixture(t);
  const dataDir = path.join(dir, 'data');
  const accountsDir = path.join(dir, 'accounts');
  fs.mkdirSync(path.join(accountsDir), { recursive: true });
  fs.writeFileSync(path.join(accountsDir, 'u1.info'), JSON.stringify(SESSION('u1', 'www.codebuddy.cn')));
  fs.writeFileSync(path.join(accountsDir, 'u2.info'), JSON.stringify({ broken: true }));
  fs.mkdirSync(path.join(dataDir, 'User', 'globalStorage'), { recursive: true });
  // Local State + 预置密钥：绕过 DPAPI（注入 vscodeKeyOverride）。
  const key = Buffer.alloc(32, 9);
  fs.writeFileSync(path.join(dataDir, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: 'unused' } }));
  const base = { accountsDir, dataDir, fs, platform: 'win32', vscodeKeyOverride: key, vscodeRunningProbe: () => false };
  assert.match(switchVscodeAccount({ ...base, uid: 'u2' }).error, /account\/auth/);
  assert.match(switchVscodeAccount({ ...base, uid: '../x' }).error, /uid 格式无效/);
  const running = switchVscodeAccount({ ...base, uid: 'u1', vscodeRunningProbe: () => true });
  assert.match(running.error, /VS Code 正在运行/);
  assert.equal(switchVscodeAccount({ ...base, uid: 'u1', vscodeRunningProbe: () => true, force: true }).switched, true);
  const ok = switchVscodeAccount({ ...base, uid: 'u1' });
  assert.equal(ok.switched, true);
  // 读回校验：密文可解、载荷身份正确。
  const db = new (require('node:sqlite').DatabaseSync)(path.join(dataDir, 'User', 'globalStorage', 'state.vscdb'));
  const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(secretItemKey());
  db.close();
  const payload = JSON.parse(decryptSecretPayload(Buffer.from(JSON.parse(row.value).data), dataDir, { platform: 'win32', vscodeKeyOverride: key }).toString());
  assert.equal(payload.account.uid, 'u1');
  assert.equal(payload.auth.refreshToken, 'rt-u1');
  // 运行中拒绝（未 force）。
  assert.match(switchVscodeAccount({ ...base, uid: 'u1', vscodeRunningProbe: () => true }).error, /VS Code 正在运行/);
});

test('manager vscode routes enforce the profile allowlist and status surfaces the state db', async t => {
  const dir = fixture(t);
  const token = 'test-token';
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
  const accountsDir = path.join(dir, 'accounts');
  fs.mkdirSync(accountsDir, { recursive: true });
  fs.writeFileSync(path.join(accountsDir, 'u1.info'), JSON.stringify(SESSION('u1', 'www.codebuddy.cn')));
  const key = Buffer.alloc(32, 5);
  const { server } = await createManagerServer({
    sharedDir: dir, token, vscodeDataDir: path.join(dir, 'vsc-data'), vscodePlatform: 'win32',
    vscodeRunningProbe: () => false, vscodeKeyOverride: key,
    engines: [
      makeEngine({ id: 'codebuddy-cn', name: 'CodeBuddy CN', kind: 'codebuddy', uiPort: 47834, dataDir: dir, installed: true, appPath: 'z' }),
      makeEngine({ id: 'workbuddy-cn', name: 'WorkBuddy', kind: 'workbuddy', uiPort: 47832, dataDir: dir, installed: true, appPath: 'x' }),
    ],
    spawn: () => { throw new Error('not used'); },
    fetchStatus: async () => null,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(() => { server.close(); server.closeAllConnections?.(); });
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
  const status = await request('GET', '/api/vscode/status', null, auth);
  assert.equal(status.status, 200);
  assert.equal(status.body.dataDir, path.join(dir, 'vsc-data'));
  const noToken = await request('GET', '/api/vscode/status');
  assert.equal(noToken.status, 403);
  const wrongEngine = await request('POST', '/api/engines/workbuddy-cn/vscode-switch', JSON.stringify({ uid: 'u1' }), auth);
  assert.equal(wrongEngine.status, 400);
  const switched = await request('POST', '/api/engines/codebuddy-cn/vscode-switch', JSON.stringify({ uid: 'u1' }), auth);
  assert.equal(switched.status, 200);
  assert.equal(switched.body.switched, true);
  assert.ok(fs.existsSync(path.join(dir, 'vsc-data', 'User', 'globalStorage', 'state.vscdb')));
});
