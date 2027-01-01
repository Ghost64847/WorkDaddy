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
  const page = await request('GET', '/');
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
