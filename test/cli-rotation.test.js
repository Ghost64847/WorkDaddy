'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { normalizeRotationConfig, decideCliRotation, appendRotationLog } = require('../scripts/cli-rotation.js');

const HOUR = 3600 * 1000;

function account(uid, { credits, segments, unlimited } = {}) {
  const entry = { uid, creditSegments: segments || [] };
  if (unlimited) entry.creditUnlimited = true;
  if (credits != null) entry.credits = credits;
  return entry;
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-rotation-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('rotation config clamps out-of-range values onto safe bounds', () => {
  assert.deepEqual(normalizeRotationConfig({ enabled: true, intervalMinutes: 5, cooldownMinutes: -1, minRemainingCredits: 'x' }), {
    enabled: true, intervalMinutes: 15, cooldownMinutes: 0, minRemainingCredits: 50, minUrgencyHours: 72, minGapHours: 24,
  });
  assert.deepEqual(normalizeRotationConfig({ intervalMinutes: 2000, minUrgencyHours: 400 }).intervalMinutes, 1440);
  assert.deepEqual(normalizeRotationConfig(null).enabled, false);
});

test('rotation decision skips when there is no earlier-expiring candidate', () => {
  const now = Date.now();
  const soon = now + 10 * HOUR;
  const later = now + 40 * HOUR;
  const accounts = [
    account('cur', { credits: 500, segments: [{ remaining: 500, expiresAt: later }] }),
    account('a', { credits: 800, segments: [{ remaining: 800, expiresAt: later + HOUR }] }),
  ];
  assert.equal(decideCliRotation({ accounts, currentUid: 'cur', config: {}, now }).reason, 'no-candidate');
  assert.equal(decideCliRotation({ accounts: [], currentUid: 'cur', config: {}, now }).reason, 'no-candidate');
  // 无限账号与无到期数据账号不构成候选压力。
  const withUnlimited = [account('cur', { credits: 500, segments: [{ remaining: 500, expiresAt: soon }] }), account('u', { unlimited: true })];
  assert.equal(decideCliRotation({ accounts: withUnlimited, currentUid: 'cur', config: {}, now }).reason, 'no-candidate');
});

test('rotation decision walks the guard chain: cooldown, min remaining, urgency and anti-jitter', () => {
  const now = Date.now();
  const day = 24 * HOUR;
  // 候选必须比当前更早到期（selectRotationCandidate 语义），否则视为无可轮换候选。
  const accounts = [
    account('cur', { credits: 500, segments: [{ remaining: 500, expiresAt: now + 10 * day }] }),
    account('a', { credits: 800, segments: [{ remaining: 800, expiresAt: now + 5 * day }] }),
  ];
  const config = { cooldownMinutes: 0, minRemainingCredits: 50, minUrgencyHours: 72, minGapHours: 24 };
  // 未到期紧迫阈值：当前 10 天后到期，72h 阈值内不紧迫 → skip。
  assert.equal(decideCliRotation({ accounts, currentUid: 'cur', config, now }).reason, 'not-urgent');
  // 当前 2 天内到期（紧迫）；候选 1 天后到期（比当前早且差距 ≥ minGap）→ 切换。
  const urgentAccounts = [
    account('cur', { credits: 500, segments: [{ remaining: 500, expiresAt: now + 2 * day }] }),
    account('hot', { credits: 900, segments: [{ remaining: 900, expiresAt: now + 1 * day }] }),
  ];
  assert.deepEqual(decideCliRotation({ accounts: urgentAccounts, currentUid: 'cur', config, now }).action, 'switch');
  // 冷却期跳过（force 场景由调用方把 lastSwitchAt 置 0）。
  const cooldown = decideCliRotation({ accounts: urgentAccounts, currentUid: 'cur', config: { ...config, cooldownMinutes: 120 }, now, state: { lastSwitchAt: now - 30 * 60 * 1000 } });
  assert.equal(cooldown.reason, 'cooldown');
  // 候选剩余低于阈值跳过。
  const lowAccounts = [
    account('cur', { credits: 500, segments: [{ remaining: 500, expiresAt: now + 2 * day }] }),
    account('low', { credits: 10, segments: [{ remaining: 10, expiresAt: now + 1 * day }] }),
  ];
  assert.equal(decideCliRotation({ accounts: lowAccounts, currentUid: 'cur', config, now }).reason, 'below-min-remaining');
  // 防抖动：候选只比当前早不到 minGapHours。
  const jitterAccounts = [
    account('cur', { credits: 500, segments: [{ remaining: 500, expiresAt: now + 2 * day }] }),
    account('near', { credits: 900, segments: [{ remaining: 900, expiresAt: now + 2 * day - 2 * HOUR }] }),
  ];
  assert.equal(decideCliRotation({ accounts: jitterAccounts, currentUid: 'cur', config, now }).reason, 'marginal-gain');
  // 当前账号无到期数据（null 语义）视为紧迫，允许切换。
  const noExpiry = [account('cur', { credits: 500 }), account('hot', { credits: 900, segments: [{ remaining: 900, expiresAt: now + 6 * day }] })];
  assert.deepEqual(decideCliRotation({ accounts: noExpiry, currentUid: 'cur', config, now }).action, 'switch');
});

test('rotation log keeps the newest entries within the cap', () => {
  let log = [];
  for (let i = 0; i < 60; i += 1) log = appendRotationLog(log, { action: 'skip', reason: 'cooldown' });
  assert.equal(log.length, 50);
  assert.equal(log[49].reason, 'cooldown');
});

test('rotation routes preview decisions, run switches and config persists', async t => {
  const dir = fixture(t);
  const token = 'test-token';
  const now = Date.now();
  const accounts = [
    { uid: 'cur', credits: 500, creditSegments: [{ remaining: 500, expiresAt: now + 2 * 24 * 3600 * 1000 }] },
    { uid: 'hot', credits: 900, creditSegments: [{ remaining: 900, expiresAt: now + 1 * 24 * 3600 * 1000 }] },
  ];
  let currentUid = 'cur';
  const switches = [];
  const fakeEngine = {
    id: 'codebuddy-cn',
    config: { id: 'codebuddy-cn', name: 'CodeBuddy CN', kind: 'codebuddy', uiPort: 47834, dataDir: dir, installed: true, appPath: 'z' },
    isRunning: () => true,
    start: () => ({ ok: true }),
    stop: async () => ({ ok: true }),
    launchClient: async () => ({ status: 202, body: { ok: true } }),
    fetchSessions: async () => ({ ok: true, count: 0, sessions: [] }),
    exportSessionsArchive: async () => ({ status: 200, count: 0, archive: Buffer.alloc(0) }),
    importSessionsArchive: async () => ({ status: 200, body: { ok: true } }),
    storageUsage: () => ({ bytes: 0, files: 0, breakdown: [], truncated: false }),
    cleanupTemp: async () => ({ status: 200, body: { ok: true } }),
    status: async () => ({ id: 'codebuddy-cn', name: 'CodeBuddy CN', uiPort: 47834, installed: true, supervised: true, apiOk: true, version: null, clientRunning: false, cdpConnected: false, needsDebugRelaunch: false, developmentAuth: false }),
  };
  const { createManagerServer } = require('../scripts/manager.js');
  const testAuthFile = path.join(dir, 'cli.info');
  const { server, runRotation } = await createManagerServer({
    sharedDir: dir, token, cliAuthFile: testAuthFile,
    engines: [fakeEngine],
    spawn: () => { throw new Error('not used'); },
    fetchStatus: async () => null,
    fetchAccounts: async () => ({ profileId: 'codebuddy-cn', profileName: 'CodeBuddy CN', accounts, currentUid }),
    cliSwitch: async (options) => { switches.push(options); return { ok: true, switched: true, uid: options.uid }; },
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
  const preview = await request('GET', '/api/cli/rotation', null, auth);
  assert.equal(preview.status, 200);
  assert.equal(preview.body.preview.action, 'switch');
  assert.equal(preview.body.preview.targetUid, 'hot');
  assert.equal(preview.body.config.enabled, false);
  const dryRun = await request('POST', '/api/cli/rotation/run', JSON.stringify({ dryRun: true }), auth);
  assert.equal(dryRun.body.dryRun, true);
  assert.equal(switches.length, 0);
  const run = await request('POST', '/api/cli/rotation/run', JSON.stringify({}), auth);
  assert.equal(run.status, 200);
  assert.deepEqual(switches, [{ accountsDir: path.join(dir, 'accounts'), authFile: testAuthFile, uid: 'hot' }]);
  assert.equal(run.body.state.lastTargetUid, 'hot');
  const configSaved = await request('POST', '/api/cli/rotation/config', JSON.stringify({ enabled: true, intervalMinutes: 30 }), auth);
  assert.equal(configSaved.body.config.enabled, true);
  assert.equal(configSaved.body.config.intervalMinutes, 30);
  const rotatedAgain = await runRotation({ force: true });
  assert.equal(rotatedAgain.decision.action, 'switch');
  assert.equal(rotatedAgain.decision.targetUid, 'hot');
  const noToken = await request('GET', '/api/cli/rotation');
  assert.equal(noToken.status, 403);
});
