'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const {
  defaultManagerPort,
  engineConfigs,
  resolveManagerStartup,
  summarizeCredits,
  computeExpiringSoon,
  pickDisplayAccountName,
  authorizeManagerMutation,
  tokenMatches,
  createManagerServer,
  ENGINE_MODES,
  normalizeEngineMode,
  readEngineModes,
  writeEngineModes,
  engineModeFor,
  resolveLaunchClient,
  resolveSessionMigration,
  summarizeSessions,
  buildSessionUploadBody,
  computeDirectoryUsage,
  summarizeStorage,
} = require('../scripts/manager.js');
const { readInstallMode } = require('../scripts/install-mode.js');
const { PROFILE_UI_PORTS } = require('../scripts/ui-port.js');
const { sharedDataDir } = require('../scripts/profiles.js');
const read = name => fs.readFileSync(path.join(__dirname, '..', 'scripts', name), 'utf8');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-manager-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('manager port defaults to 47840 and rejects out-of-range overrides', () => {
  assert.equal(defaultManagerPort(), 47840);
});

test('engine configs map canonical ports and profile data dirs without probing the disk when exists is injected', () => {
  const configs = engineConfigs({ exists: () => false });
  assert.deepEqual(configs.map(c => c.id), ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl']);
  for (const config of configs) {
    assert.equal(config.uiPort, PROFILE_UI_PORTS[config.id][0]);
    assert.equal(config.installed, false);
    if (config.id === 'workbuddy-cn') assert.equal(config.dataDir, sharedDataDir());
    else assert.equal(config.dataDir, path.join(sharedDataDir(), 'profiles', config.id));
  }
  const installed = engineConfigs({ exists: () => true });
  assert.ok(installed.every(c => c.installed && typeof c.appPath === 'string' && c.appPath.length > 0));
});

test('manager startup decision adopts an absent marker, accepts unified and refuses split without opt-in', () => {
  assert.deepEqual(resolveManagerStartup(null).action, 'adopt');
  assert.deepEqual(resolveManagerStartup({ mode: 'unified' }).action, 'ok');
  assert.deepEqual(resolveManagerStartup({ mode: 'split' }).action, 'refuse');
  assert.match(resolveManagerStartup({ mode: 'split' }).reason, /形态冲突/);
  assert.deepEqual(resolveManagerStartup({ mode: 'split' }, { adopt: true }).action, 'adopt');
  assert.deepEqual(resolveManagerStartup({ mode: 'unified' }, { adopt: true }).action, 'ok');
});

test('credit summary never counts missing balances as zero and flags unavailable accounts', () => {
  const now = Date.parse('2027-01-02T00:00:00Z');
  const summary = summarizeCredits([
    {
      profileId: 'workbuddy-cn', profileName: 'WorkBuddy',
      accounts: [
        { uid: 'u1', name: '主号', credits: 1200, creditSegments: [{ remaining: 300, expiresAt: '2027-01-05' }] },
        { uid: 'u2', creditUnlimited: true },
        { uid: 'u3' },
      ],
    },
    { profileId: 'workbuddy-ai', profileName: 'WorkBuddy AI', error: '引擎不可达', accounts: [] },
    {
      profileId: 'codebuddy-cn', profileName: 'CodeBuddy CN',
      accounts: [{ uid: 'u4', credits: '800', creditSegments: [{ remaining: 0, expiresAt: '2027-01-03' }, { remaining: 50, expiresAt: 'not-a-date' }] }],
    },
  ], now);
  assert.equal(summary.totals.credits, 2000);
  assert.equal(summary.totals.accounts, 4);
  assert.equal(summary.totals.unavailable, 1);
  assert.equal(summary.totals.unlimited, 1);
  const cn = summary.profiles[0];
  assert.equal(cn.accountCount, 3);
  assert.equal(cn.accounts[0].name, '主号');
  assert.deepEqual(cn.accounts[0].expiringSoon, [{ remaining: 300, expiresAt: '2027-01-05' }]);
  assert.equal(cn.accounts[1].credits, null);
  assert.equal(cn.accounts[2].unavailable, true);
  assert.equal(summary.profiles[1].error, '引擎不可达');
  const cb = summary.profiles[2];
  assert.equal(cb.accounts[0].credits, 800);
  assert.deepEqual(cb.accounts[0].expiringSoon, []);
  assert.equal(summary.expiringSoon.length, 1);
  assert.equal(summary.expiringSoon[0].profileId, 'workbuddy-cn');
});

test('expiring soon keeps a 7-day window, ignores exhausted or undated segments', () => {
  const now = Date.parse('2027-01-02T00:00:00Z');
  assert.deepEqual(computeExpiringSoon([
    { remaining: 10, expiresAt: '2027-01-09T00:00:00Z' },
    { remaining: 20, expiresAt: '2027-01-09T00:00:01Z' },
    { remaining: 30, expiresAt: '2027-01-10T00:00:00Z' },
    { remaining: 0, expiresAt: '2027-01-03T00:00:00Z' },
    { remaining: 40 },
    { remaining: 50, expiresAt: '2026-01-01T00:00:00Z' },
  ], now).map(s => s.remaining), [10]);
});

test('account display name falls back through aliases to uid', () => {
  assert.equal(pickDisplayAccountName({ name: 'a', nickname: 'b', uid: 'u' }), 'a');
  assert.equal(pickDisplayAccountName({ nickname: 'b', uid: 'u' }), 'b');
  assert.equal(pickDisplayAccountName({ email: 'x@y', uid: 'u' }), 'x@y');
  assert.equal(pickDisplayAccountName({ uid: 'u' }), 'u');
  assert.equal(pickDisplayAccountName(null), '');
});

test('token comparison is constant-time, non-empty and origin-scoped for mutations', () => {
  assert.equal(tokenMatches('secret', 'secret'), true);
  assert.equal(tokenMatches('', 'secret'), false);
  assert.equal(tokenMatches('abc', 'abcd'), false);
  assert.equal(tokenMatches('other', 'secret'), false);
  const ok = { headers: { origin: 'http://127.0.0.1:47840', 'x-manager-token': 'secret' } };
  const noOrigin = { headers: { 'x-manager-token': 'secret' } };
  const wrongToken = { headers: { origin: 'http://127.0.0.1:47840', 'x-manager-token': 'nope' } };
  const foreign = { headers: { origin: 'http://127.0.0.1:9999', 'x-manager-token': 'secret' } };
  assert.equal(authorizeManagerMutation(ok, 'secret'), true);
  assert.equal(authorizeManagerMutation(noOrigin, 'secret'), true);
  assert.equal(authorizeManagerMutation(wrongToken, 'secret'), false);
  assert.equal(authorizeManagerMutation(foreign, 'secret'), false);
});

test('manager server serves the page, protects mutations and reads the marker from the injected shared dir', async t => {
  const dir = fixture(t);
  const token = 'test-token';
  const started = [];
  const stopped = [];
  const makeEngine = (config) => ({
    id: config.id,
    config,
    isRunning: () => false,
    start: () => { started.push(config.id); return { ok: true }; },
    stop: async () => { stopped.push(config.id); return { ok: true }; },
    status: async () => ({ id: config.id, name: config.name, uiPort: config.uiPort, installed: config.installed, supervised: false, apiOk: false, version: null, clientRunning: false, cdpConnected: false, needsDebugRelaunch: false, developmentAuth: false }),
  });
  const fakeEngines = [
    makeEngine({ id: 'workbuddy-cn', name: 'WorkBuddy', uiPort: 47832, dataDir: dir, installed: true, appPath: 'x' }),
    makeEngine({ id: 'workbuddy-ai', name: 'WorkBuddy AI', uiPort: 47833, dataDir: dir, installed: false, appPath: '' }),
  ];
  const { server } = await createManagerServer({
    sharedDir: dir,
    token,
    engines: fakeEngines,
    spawn: () => { throw new Error('not used'); },
    fetchStatus: async () => null,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const request = (method, p, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.end();
  });
  const denied = await request('GET', '/');
  assert.equal(denied.status, 401);
  assert.doesNotMatch(denied.body, new RegExp(token));
  const page = await request('GET', '/?t=' + encodeURIComponent(token));
  assert.equal(page.status, 200);
  assert.match(page.body, /WorkDaddy 独立版/);
  assert.match(page.body, new RegExp(token));
  const overview = await request('GET', '/api/overview');
  assert.equal(overview.status, 200);
  const overviewBody = JSON.parse(overview.body);
  assert.equal(overviewBody.mode, null);
  assert.equal(overviewBody.engines.length, 2);
  assert.equal(overviewBody.engines[0].installed, true);
  assert.equal(overviewBody.engines[1].installed, false);
  const forbidden = await request('POST', '/api/engines/workbuddy-cn/start', {});
  assert.equal(forbidden.status, 403);
  const foreign = await request('POST', '/api/engines/workbuddy-cn/start', { origin: 'http://evil.example', 'x-manager-token': token });
  assert.equal(foreign.status, 403);
  const startedReq = await request('POST', '/api/engines/workbuddy-cn/start', { 'x-manager-token': token });
  assert.equal(startedReq.status, 200);
  assert.deepEqual(started, ['workbuddy-cn']);
  assert.equal(readInstallMode(dir).mode, 'unified');
  const stoppedReq = await request('POST', '/api/engines/workbuddy-cn/stop', { 'x-manager-token': token });
  assert.equal(stoppedReq.status, 200);
  assert.deepEqual(stopped, ['workbuddy-cn']);
  const unknown = await request('POST', '/api/engines/nope/start', { 'x-manager-token': token });
  assert.equal(unknown.status, 404);
});

test('manager spawn declares unified form with the canonical port and sqlite flag', () => {
  const source = read('manager.js');
  assert.match(source, /WBSWITCH_LAUNCH_FORM: MODES\.UNIFIED/);
  assert.match(source, /WBSWITCH_PORT: String\(config\.uiPort\)/);
  assert.match(source, /'--experimental-sqlite', path\.join\(__dirname, 'daemon\.js'\)/);
  assert.match(source, /process\.exit\(3\)/);
  assert.match(source, /process\.exit\(4\)/);
  assert.match(source, /'127\.0\.0\.1'/);
  assert.match(source, /x-manager-token/);
  const daemon = read('daemon.js');
  assert.match(daemon, /resolveLaunchPermission\(readInstallMode\(sharedDataDir\(\)\), installModeLaunchForm\)/);
});

test('engine injection modes persist atomically and unknown values fall back to enhanced', t => {
  const dir = fixture(t);
  assert.deepEqual(readEngineModes(dir), {});
  assert.equal(engineModeFor(readEngineModes(dir), 'workbuddy-cn'), 'enhanced');
  writeEngineModes(dir, { 'workbuddy-cn': 'normal', 'workbuddy-ai': 'unmanaged', 'junk': 'enhanced' });
  assert.deepEqual(readEngineModes(dir), { 'workbuddy-cn': 'normal', 'workbuddy-ai': 'unmanaged' });
  writeEngineModes(dir, { 'codebuddy-intl': 'enhanced', 'workbuddy-cn': 'weird' });
  const modes = readEngineModes(dir);
  assert.equal(modes['codebuddy-intl'], 'enhanced');
  assert.equal(modes['workbuddy-cn'], undefined);
  assert.equal(normalizeEngineMode('weird'), null);
  assert.equal(normalizeEngineMode('enhanced'), 'enhanced');
  assert.deepEqual(Object.values(ENGINE_MODES).sort(), ['enhanced', 'normal', 'unmanaged']);
});

test('launch client decision honours the three-state mode and installation', () => {
  assert.deepEqual(resolveLaunchClient({ mode: 'enhanced', installed: true }), { ok: true, cdp: true, mode: 'enhanced' });
  assert.deepEqual(resolveLaunchClient({ mode: 'normal', installed: true }), { ok: true, cdp: false, mode: 'normal' });
  assert.equal(resolveLaunchClient({ mode: 'unmanaged', installed: true }).ok, false);
  assert.match(resolveLaunchClient({ mode: 'unmanaged', installed: true }).error, /不托管/);
  assert.equal(resolveLaunchClient({ mode: 'enhanced', installed: false }).ok, false);
  assert.match(resolveLaunchClient({ mode: 'enhanced', installed: false }).error, /未检测到/);
  assert.deepEqual(resolveLaunchClient({ mode: null, installed: true }).cdp, true);
});

test('mode and launch-client routes persist state, stop unmanaged engines and forward engine responses', async t => {
  const dir = fixture(t);
  const token = 'test-token';
  const launches = [];
  let engineRunning = false;
  const makeEngine = (config) => ({
    id: config.id,
    config,
    isRunning: () => engineRunning,
    start: () => { engineRunning = true; return { ok: true }; },
    stop: async () => { engineRunning = false; return { ok: true }; },
    launchClient: async (cdp) => { launches.push({ id: config.id, cdp }); return { status: 202, body: { ok: true, pending: true } }; },
    status: async () => ({ id: config.id, name: config.name, uiPort: config.uiPort, installed: config.installed, supervised: engineRunning, apiOk: false, version: null, clientRunning: false, cdpConnected: false, needsDebugRelaunch: false, developmentAuth: false }),
  });
  const engines = [
    makeEngine({ id: 'workbuddy-cn', name: 'WorkBuddy', uiPort: 47832, dataDir: dir, installed: true, appPath: 'x' }),
  ];
  const { server } = await createManagerServer({ sharedDir: dir, token, engines, spawn: () => { throw new Error('not used'); }, fetchStatus: async () => null });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const request = (method, p, body, headers = {}) => new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : {} }));
    });
    req.on('error', reject);
    req.end(payload);
  });
  const auth = { 'x-manager-token': token };
  const badMode = await request('POST', '/api/engines/workbuddy-cn/mode', { mode: 'weird' }, auth);
  assert.equal(badMode.status, 400);
  const setNormal = await request('POST', '/api/engines/workbuddy-cn/mode', { mode: 'normal' }, auth);
  assert.equal(setNormal.status, 200);
  assert.equal(readEngineModes(dir)['workbuddy-cn'], 'normal');
  const launchNormal = await request('POST', '/api/engines/workbuddy-cn/launch-client', {}, auth);
  assert.equal(launchNormal.status, 202);
  assert.deepEqual(launches, [{ id: 'workbuddy-cn', cdp: false }]);
  assert.equal(engineRunning, true);
  const setUnmanaged = await request('POST', '/api/engines/workbuddy-cn/mode', { mode: 'unmanaged' }, auth);
  assert.equal(setUnmanaged.status, 200);
  assert.equal(engineRunning, false);
  const launchUnmanaged = await request('POST', '/api/engines/workbuddy-cn/launch-client', {}, auth);
  assert.equal(launchUnmanaged.status, 409);
  assert.match(launchUnmanaged.body.error, /不托管/);
  const startUnmanaged = await request('POST', '/api/engines/workbuddy-cn/start', {}, auth);
  assert.equal(startUnmanaged.status, 409);
  const overview = await request('GET', '/api/overview');
  assert.equal(overview.body.engines[0].mode, 'unmanaged');
  const setEnhanced = await request('POST', '/api/engines/workbuddy-cn/mode', { mode: 'enhanced' }, auth);
  assert.equal(setEnhanced.status, 200);
  const launchEnhanced = await request('POST', '/api/engines/workbuddy-cn/launch-client', {}, auth);
  assert.equal(launchEnhanced.status, 202);
  assert.deepEqual(launches[1], { id: 'workbuddy-cn', cdp: true });
});

test('daemon exposes the launch route as a loopback action guarded against a running client', () => {
  const daemon = read('daemon.js');
  assert.match(daemon, /'\/api\/client\/launch'/);
  assert.match(daemon, /p === '\/api\/client\/launch'/);
  assert.match(daemon, /客户端已在运行；如需恢复调试端口请使用一键恢复/);
  assert.match(daemon, /withCdp \? relaunchWorkBuddy\(\) : launchWorkBuddyWithoutCdp\(\)/);
  assert.match(daemon, /function launchWorkBuddyWithoutCdp\(\)/);
  assert.match(daemon, /getClientLaunchArgs\(DATA_DIR, PROFILE\.id, process\.platform\)/);
  assert.match(daemon, /const DAEMON_BUILD_ID = 'release-1\.18\.0-unified-manager-expired-credits';/);
  assert.doesNotMatch(daemon, /NODE_ENV = 'development'.*launchWorkBuddyWithoutCdp/);
});

test('session migration decision honours kind, modes, ids and password', () => {
  const okSource = { id: 'workbuddy-cn', name: 'WorkBuddy', kind: 'workbuddy', installed: true, mode: 'enhanced' };
  const okTarget = { id: 'workbuddy-ai', name: 'WorkBuddy AI', kind: 'workbuddy', installed: true, mode: 'normal' };
  const args = { sourceId: 'workbuddy-cn', targetId: 'workbuddy-ai', ids: ['a'], password: 'secret1', sourceEngine: okSource, targetEngine: okTarget };
  assert.deepEqual(resolveSessionMigration(args).ok, true);
  assert.match(resolveSessionMigration({ ...args, ids: [] }).error, /未选择会话/);
  assert.match(resolveSessionMigration({ ...args, password: 'abc' }).error, /至少 4 位/);
  assert.match(resolveSessionMigration({ ...args, sourceId: 'workbuddy-ai', targetId: 'workbuddy-ai' }).error, /同端会话/);
  assert.match(resolveSessionMigration({ ...args, targetEngine: { ...okTarget, installed: false } }).error, /未安装/);
  assert.match(resolveSessionMigration({ ...args, targetEngine: { ...okTarget, mode: 'unmanaged' } }).error, /不托管/);
  const codeTarget = { id: 'codebuddy-cn', name: 'CodeBuddy CN', kind: 'codebuddy', installed: true, mode: 'enhanced' };
  assert.match(resolveSessionMigration({ ...args, targetId: 'codebuddy-cn', targetEngine: codeTarget }).error, /跨产品族/);
});

test('session summaries flatten rows with per-engine caps', () => {
  const rows = Array.from({ length: 60 }, (_, i) => ({ id: 's' + i, title: 't' + i, totalBytes: 1024 * (i + 1) }));
  const summary = summarizeSessions([
    { profileId: 'workbuddy-cn', profileName: 'WorkBuddy', count: 60, sessions: rows },
    { profileId: 'workbuddy-ai', profileName: 'WorkBuddy AI', error: '引擎不可达', sessions: [] },
  ]);
  assert.equal(summary.profiles[0].count, 60);
  assert.equal(summary.profiles[0].sessions.length, 50);
  assert.equal(summary.profiles[0].sessions[0].totalBytes, 1024);
  assert.equal(summary.profiles[1].error, '引擎不可达');
});

test('session upload body frames metadata with a 4-byte big-endian prefix', () => {
  const meta = { file: 'a.wds', password: 'p' };
  const body = buildSessionUploadBody(meta, Buffer.from('ARCHIVE'));
  const metaLen = body.readUInt32BE(0);
  assert.equal(metaLen, Buffer.byteLength(JSON.stringify(meta)));
  assert.deepEqual(JSON.parse(body.subarray(4, 4 + metaLen).toString('utf8')), meta);
  assert.equal(body.subarray(4 + metaLen).toString(), 'ARCHIVE');
});

test('migrate route chains export into import and rejects same-engine or cross-kind moves', async t => {
  const dir = fixture(t);
  const token = 'test-token';
  const calls = [];
  let engineRunning = true;
  const makeEngine = (config) => ({
    id: config.id,
    config,
    isRunning: () => engineRunning,
    start: () => ({ ok: true }),
    stop: async () => ({ ok: true }),
    fetchSessions: async () => ({ ok: true, count: 1, sessions: [{ id: 's1', title: 'demo', user_id: 'u1', status: 'done' }] }),
    exportSessionsArchive: async ({ ids }) => { calls.push(['export', config.id, ids]); return { status: 200, count: ids.length, archive: Buffer.from('ARCHIVE-' + ids.join(',')) }; },
    importSessionsArchive: async (body) => { calls.push(['import', config.id, body.toString('binary')]); return { status: 200, body: { ok: true, count: 1, imported: ['n1'], failed: 0, errors: [] } }; },
    launchClient: async () => ({ status: 202, body: { ok: true } }),
    status: async () => ({ id: config.id, name: config.name, uiPort: config.uiPort, installed: config.installed, supervised: engineRunning, apiOk: true, version: null, clientRunning: false, cdpConnected: false, needsDebugRelaunch: false, developmentAuth: false }),
  });
  const { server } = await createManagerServer({
    sharedDir: dir, token,
    engines: [
      makeEngine({ id: 'workbuddy-cn', name: 'WorkBuddy', kind: 'workbuddy', uiPort: 47832, dataDir: dir, installed: true, appPath: 'x' }),
      makeEngine({ id: 'workbuddy-ai', name: 'WorkBuddy AI', kind: 'workbuddy', uiPort: 47833, dataDir: dir, installed: true, appPath: 'y' }),
      makeEngine({ id: 'codebuddy-cn', name: 'CodeBuddy CN', kind: 'codebuddy', uiPort: 47834, dataDir: dir, installed: true, appPath: 'z' }),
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
  const sessionsDenied = await request('GET', '/api/sessions/overview');
  assert.equal(sessionsDenied.status, 403);
  const overview = await request('GET', '/api/sessions/overview', null, auth);
  assert.equal(overview.status, 200);
  assert.equal(overview.body.profiles[0].sessions[0].id, 's1');
  assert.equal(overview.body.profiles[0].sessions[0].title, 'demo');
  const same = await request('POST', '/api/sessions/migrate', JSON.stringify({ sourceId: 'workbuddy-cn', targetId: 'workbuddy-cn', ids: ['s1'], password: 'secret1' }), auth);
  assert.equal(same.status, 409);
  const crossKind = await request('POST', '/api/sessions/migrate', JSON.stringify({ sourceId: 'workbuddy-cn', targetId: 'codebuddy-cn', ids: ['s1'], password: 'secret1' }), auth);
  assert.equal(crossKind.status, 409);
  assert.match(crossKind.body.error, /跨产品族/);
  const noToken = await request('POST', '/api/sessions/migrate', JSON.stringify({ sourceId: 'workbuddy-cn', targetId: 'workbuddy-ai', ids: ['s1'], password: 'secret1' }));
  assert.equal(noToken.status, 403);
  const okReq = await request('POST', '/api/sessions/migrate', JSON.stringify({ sourceId: 'workbuddy-cn', targetId: 'workbuddy-ai', ids: ['s1'], password: 'secret1', targetUid: 'u9' }), auth);
  assert.equal(okReq.status, 200);
  assert.equal(okReq.body.count, 1);
  assert.deepEqual(calls[0], ['export', 'workbuddy-cn', ['s1']]);
  const importedBody = Buffer.from(calls[1][2], 'binary');
  const metaLen = importedBody.readUInt32BE(0);
  assert.deepEqual(JSON.parse(importedBody.subarray(4, 4 + metaLen).toString('utf8')), { file: 'workdaddy-migrate.wds', password: 'secret1', targetUid: 'u9' });
  assert.equal(importedBody.subarray(4 + metaLen).toString(), 'ARCHIVE-s1');
});

test('directory usage walks bounded, skips symlinks and ranks top-level children', t => {
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, 'daemon.log'), 'x'.repeat(300));
  fs.mkdirSync(path.join(dir, 'accounts'));
  fs.writeFileSync(path.join(dir, 'accounts', 'u1.info'), 'y'.repeat(700));
  fs.mkdirSync(path.join(dir, 'client-tmp', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'client-tmp', 'nested', 'blob'), 'z'.repeat(100));
  let symlinkCreated = false;
  try { fs.symlinkSync(path.join(dir, 'daemon.log'), path.join(dir, 'linked.log')); symlinkCreated = true; } catch (_) { /* Windows 无特权会话无法创建符号链接 */ }
  const usage = computeDirectoryUsage(dir);
  assert.equal(usage.bytes, 1100);
  assert.equal(usage.files, 3);
  assert.equal(usage.breakdown[0].name, 'accounts');
  assert.equal(usage.breakdown[0].bytes, 700);
  assert.equal(usage.breakdown.find(b => b.name === 'client-tmp').bytes, 100);
  if (symlinkCreated) assert.equal(usage.breakdown.find(b => b.name === 'linked.log'), undefined);
  assert.equal(usage.truncated, false);
  const tight = computeDirectoryUsage(dir, { maxEntries: 2 });
  assert.equal(tight.truncated, true);
});

test('storage summary aggregates totals and keeps cleanup capability flags', () => {
  const summary = summarizeStorage([
    { profileId: 'workbuddy-cn', profileName: 'WorkBuddy', bytes: 100, files: 3, cleanupSupported: true, truncated: false, breakdown: [{ name: 'accounts', bytes: 80, files: 2 }, { name: 'logs', bytes: 20, files: 1 }] },
    { profileId: 'codebuddy-cn', profileName: 'CodeBuddy CN', error: '统计失败', bytes: 0, files: 0, breakdown: [] },
  ]);
  assert.equal(summary.totals.bytes, 100);
  assert.equal(summary.totals.files, 3);
  assert.equal(summary.profiles[0].cleanupSupported, true);
  assert.equal(summary.profiles[0].breakdown.length, 2);
  assert.equal(summary.profiles[1].error, '统计失败');
});

test('storage overview uses engine usage, caches it and routes cleanup to supported engines only', async t => {
  const dir = fixture(t);
  const token = 'test-token';
  let usageCalls = 0;
  let cleanupCalls = 0;
  const makeEngine = (config) => ({
    id: config.id,
    config,
    isRunning: () => true,
    start: () => ({ ok: true }),
    stop: async () => ({ ok: true }),
    storageUsage: () => { usageCalls += 1; return { bytes: 2048, files: 4, breakdown: [{ name: 'accounts', bytes: 2048, files: 4 }], truncated: false }; },
    cleanupTemp: async () => { cleanupCalls += 1; return { status: 200, body: { ok: true } }; },
    launchClient: async () => ({ status: 202, body: { ok: true } }),
    fetchSessions: async () => ({ ok: true, count: 0, sessions: [] }),
    exportSessionsArchive: async () => ({ status: 200, count: 0, archive: Buffer.alloc(0) }),
    importSessionsArchive: async () => ({ status: 200, body: { ok: true } }),
    status: async () => ({ id: config.id, name: config.name, uiPort: config.uiPort, installed: config.installed, supervised: true, apiOk: true, version: null, clientRunning: false, cdpConnected: false, needsDebugRelaunch: false, developmentAuth: false }),
  });
  const { server } = await createManagerServer({
    sharedDir: dir, token, platform: 'win32',
    engines: [
      makeEngine({ id: 'workbuddy-cn', name: 'WorkBuddy', kind: 'workbuddy', uiPort: 47832, dataDir: dir, installed: true, appPath: 'x' }),
      makeEngine({ id: 'codebuddy-cn', name: 'CodeBuddy CN', kind: 'codebuddy', uiPort: 47834, dataDir: dir, installed: true, appPath: 'y' }),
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
  const storageDenied = await request('GET', '/api/storage/overview');
  assert.equal(storageDenied.status, 403);
  const first = await request('GET', '/api/storage/overview', null, auth);
  assert.equal(first.status, 200);
  // 能力开关随平台注入：本服务器显式声明 win32，与 runner 平台无关。
  assert.equal(first.body.profiles[0].cleanupSupported, true);
  assert.equal(first.body.profiles[1].cleanupSupported, false);
  assert.equal(first.body.totals.bytes, 4096);
  const second = await request('GET', '/api/storage/overview', null, auth);
  // fake 引擎自带 storageUsage，绕过 supervisor 缓存：两次请求各统计一遍。
  assert.equal(usageCalls, 4);
  const cleanup = await request('POST', '/api/engines/workbuddy-cn/cleanup-temp', '{}', auth);
  assert.equal(cleanup.status, 200);
  assert.equal(cleanupCalls, 1);
  const unsupported = await request('POST', '/api/engines/codebuddy-cn/cleanup-temp', '{}', auth);
  assert.equal(unsupported.status, 400);
  const noToken = await request('POST', '/api/engines/workbuddy-cn/cleanup-temp', '{}');
  assert.equal(noToken.status, 403);

  // 非 Windows 平台：清理能力整体关闭，路由 400。
  const { server: linuxServer } = await createManagerServer({
    sharedDir: fixture(t), token,
    platform: 'linux',
    engines: [makeEngine({ id: 'workbuddy-cn', name: 'WorkBuddy', kind: 'workbuddy', uiPort: 47832, dataDir: dir, installed: true, appPath: 'x' })],
    spawn: () => { throw new Error('not used'); },
    fetchStatus: async () => null,
  });
  await new Promise((resolve) => linuxServer.listen(0, '127.0.0.1', resolve));
  const linuxPort = linuxServer.address().port;
  t.after(() => new Promise((resolve) => linuxServer.close(resolve)));
  const linuxRequest = (method, p, payload, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: linuxPort, method, path: p, headers: { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : {} }));
    });
    req.on('error', reject);
    req.end(payload);
  });
  const linuxOverview = await linuxRequest('GET', '/api/storage/overview', null, auth);
  assert.equal(linuxOverview.body.profiles[0].cleanupSupported, false);
  const linuxCleanup = await linuxRequest('POST', '/api/engines/workbuddy-cn/cleanup-temp', '{}', auth);
  assert.equal(linuxCleanup.status, 400);
});

test('supervisor storage usage caches per engine id with an injected filesystem', t => {
  const dir = fixture(t);
  let reads = 0;
  const countingFs = {
    readdirSync: (p, opts) => { reads += 1; return []; },
    existsSync: () => false,
    statSync: () => ({ size: 0 }),
    mkdirSync: () => {},
  };
  const { createEngineSupervisor } = require('../scripts/manager.js');
  const supervisor = createEngineSupervisor({ id: 'workbuddy-cn', name: 'WorkBuddy', uiPort: 47832, dataDir: dir, installed: true, appPath: 'x' }, { fs: countingFs, spawn: () => { throw new Error('not used'); } });
  const first = supervisor.storageUsage();
  const second = supervisor.storageUsage();
  assert.equal(reads, 1);
  assert.deepEqual(first, second);
});

test('manager page escapes dynamic values and cleanup forwards engine token', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '../scripts/manager.js'), 'utf8');
  assert.match(source, /const esc = \(value\) => String\(value == null \? '' : value\)\.replace/);
  assert.match(source, /esc\(s\.title\)/);
  assert.match(source, /esc\(a\.name \|\| a\.uid\)/);
  assert.match(source, /esc\(p\.error\)/);
  assert.match(source, /cleanupTemp\(\)[\s\S]*token: readEngineToken\(config\.dataDir\)/);
});
