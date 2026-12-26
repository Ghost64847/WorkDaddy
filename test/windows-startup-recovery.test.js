'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../scripts/win-launcher.js'), 'utf8');

function harness({ changed = false, running = false, stable = true, recovered = true, exitCode = 3221226505, incomplete = false } = {}) {
  let now = 0, launches = 0, stops = 0, waits = 0;
  const logs = [];
  const context = {
    DATA_DIR: '/fixture', runPendingClientTempCleanup: async () => ({}),
    PROFILE: { id: 'workbuddy-cn' }, nativeLaunchState: null, CDP_PORT: 9222, CDP_STARTUP_TIMEOUT_MS: 60000,
    STALLED_CDP_RECOVERY_GRACE_MS: 15000,
    Date: { now: () => now }, process: { env: {} }, log: (...args) => logs.push(args.join(' ')), writeCdpPortFile() {},
    sleep: async ms => { now += ms; }, cdpPortCandidates: () => [9222],
    isWorkBuddyCdpAt: async () => launches > 1 && recovered,
    launchWorkBuddy: () => { launches++; return { exitCode }; },
    nativeWorkBuddyRunning: () => running, stopNativeWorkBuddy: () => { stops++; },
    nativeWorkBuddyProcessSummary: () => ({}), nativeWorkBuddyDiscoverySummary: () => ({}),
    readWorkBuddyInstallation: () => ({
      signature: changed && launches ? 'new' : 'old',
      ready: !(incomplete && launches === 0),
    }),
    waitForStableWorkBuddyInstallation: async () => { waits++; if (!stable) { const e = Error('安装文件仍在变化'); e.exitCode = 15; throw e; } },
  };
  const recoveryStart = source.indexOf('function shouldRecoverStalledWorkBuddyCdp(');
  const recoveryEnd = source.indexOf('\nfunction logProcessDiagnostics', recoveryStart);
  const waitStart = source.indexOf('async function waitForWorkBuddyCdpNative(');
  const waitEnd = source.indexOf('\nasync function nativeStartupMain()', waitStart);
  vm.runInNewContext(source.slice(recoveryStart, recoveryEnd) + '\n' + source.slice(waitStart, waitEnd), context);
  return { context, logs, run: () => context.waitForWorkBuddyCdpNative('fixture.exe'), counts: () => ({ launches, stops, waits }) };
}

test('installation changed during a failed launch: wait for stability then retry even without surviving processes', async () => {
  const h = harness({ changed: true });
  assert.equal(await h.run(), true);
  assert.deepEqual(h.counts(), { launches: 2, stops: 0, waits: 1 });
});
test('update handoff with a successful child exit still waits for installation stability before restarting', async () => {
  const h = harness({ changed: true, running: true, exitCode: 0 });
  assert.equal(await h.run(), true);
  assert.deepEqual(h.counts(), { launches: 2, stops: 1, waits: 1 });
});
test('successful update handoff does not stop or respawn while installation remains unstable', async () => {
  const h = harness({ changed: true, running: true, stable: false, exitCode: 0 });
  await assert.rejects(h.run(), error => error.exitCode === 15);
  assert.deepEqual(h.counts(), { launches: 1, stops: 0, waits: 1 });
});
test('successful update handoff preserves termination denial without another launch', async () => {
  const h = harness({ changed: true, running: true, exitCode: 0 });
  h.context.stopNativeWorkBuddy = () => { const e = Error('boundary'); e.exitCode = 11; throw e; };
  await assert.rejects(h.run(), error => error.exitCode === 11);
  assert.deepEqual(h.counts(), { launches: 1, stops: 0, waits: 1 });
});
test('successful update handoff reuses CDP that becomes ready during the stability wait', async () => {
  const h = harness({ changed: true, running: true, exitCode: 0 });
  let ready = false;
  h.context.waitForStableWorkBuddyInstallation = async () => { ready = true; };
  h.context.isWorkBuddyCdpAt = async () => ready;
  assert.equal(await h.run(), true);
  assert.deepEqual(h.counts(), { launches: 1, stops: 0, waits: 0 });
});
test('an unexplained crash fails without retry and keeps decimal/hex exit details', async () => {
  const h = harness();
  await assert.rejects(h.run(), error => error.exitCode === 14 && /3221226505.*0xC0000409/.test(error.message));
  assert.deepEqual(h.counts(), { launches: 1, stops: 0, waits: 0 });
});
test('update recovery is bounded to one retry', async () => {
  const h = harness({ changed: true, recovered: false });
  await assert.rejects(h.run(), error => error.exitCode === 14);
  assert.deepEqual(h.counts(), { launches: 2, stops: 0, waits: 1 });
});
test('unstable installation stops recovery without another spawn', async () => {
  const h = harness({ changed: true, stable: false });
  await assert.rejects(h.run(), error => error.exitCode === 15);
  assert.equal(h.counts().launches, 1);
});
test('existing handoff retry still stops only the verified profile process', async () => {
  const h = harness({ running: true });
  assert.equal(await h.run(), true);
  assert.deepEqual(h.counts(), { launches: 2, stops: 1, waits: 0 });
});
test('update recovery reuses a verified CDP endpoint that became ready while waiting', async () => {
  const h = harness({ changed: true, running: true });
  let ready = false;
  h.context.waitForStableWorkBuddyInstallation = async () => { ready = true; };
  h.context.isWorkBuddyCdpAt = async () => ready;
  assert.equal(await h.run(), true);
  assert.equal(h.counts().launches, 1);
  assert.equal(h.counts().stops, 0);
});
test('update recovery does not bypass a privilege or identity failure', async () => {
  const h = harness({ changed: true, running: true });
  h.context.stopNativeWorkBuddy = () => { const e = Error('boundary'); e.exitCode = 11; throw e; };
  await assert.rejects(h.run(), error => error.exitCode === 11);
  assert.equal(h.counts().launches, 1);
});
test('native termination errors retain boundary exit codes; unrelated exceptions remain generic', () => {
  const c = { PROFILE: { id: 'workbuddy-cn' }, runNativeHelper: () => ({ status: 11, stderr: 'fixture' }) };
  vm.runInNewContext(source.slice(source.indexOf('function stopNativeWorkBuddy()'), source.indexOf('function findWorkBuddyNative()')), c);
  assert.throws(() => c.stopNativeWorkBuddy(), error => error.exitCode === 11);
  const { nativeStartupExitCode } = require('../scripts/win-launcher');
  assert.equal(nativeStartupExitCode({ exitCode: 11 }), 11);
  assert.equal(nativeStartupExitCode({ exitCode: 12 }), 12);
  assert.equal(nativeStartupExitCode({ exitCode: 13 }), 13);
  assert.equal(nativeStartupExitCode({ exitCode: 14 }), 14);
  assert.equal(nativeStartupExitCode({ exitCode: 15 }), 15);
  assert.equal(nativeStartupExitCode({ exitCode: 16 }), 16);
  assert.equal(nativeStartupExitCode(Object.assign(new Error('spawn EPERM'), { code: 'EPERM' })), 16);
  assert.equal(nativeStartupExitCode({ exitCode: 0 }), 4);
  assert.equal(nativeStartupExitCode({ exitCode: 10 }), 4);
  assert.equal(nativeStartupExitCode(Error('unknown')), 4);
  assert.match(source, /process\.exit\(nativeStartupExitCode\(error\)\)/);
});

test('Windows startup avoids hidden encoded PowerShell and classifies watchdog spawn EPERM', async () => {
  const fnStart = source.indexOf('function runHiddenPowerShell(script, options = {})');
  const fnEnd = source.indexOf('\nfunction showWindowsMessageBox', fnStart);
  assert.ok(fnStart >= 0 && fnEnd > fnStart);
  const captured = [];
  const context = {
    process: { platform: 'win32', env: { SystemRoot: 'C:\\Windows' } },
    path, Buffer, log() {},
    spawnSync: (cmd, args, opts) => { captured.push({ cmd, args, opts }); return { status: 0 }; },
    spawn: () => assert.fail('detached spawn not expected'),
  };
  vm.runInNewContext(source.slice(fnStart, fnEnd), context);
  context.runHiddenPowerShell('Write-Output 1');
  assert.equal(captured.length, 1);
  assert.equal(captured[0].args.includes('-WindowStyle'), false, 'must not combine hidden window style with encoded command');
  assert.ok(captured[0].args.includes('-EncodedCommand'));
  assert.equal(captured[0].opts.windowsHide, true);

  const daemon = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');
  const restoreStart = daemon.indexOf('async function restoreWorkBuddyWindow(');
  const restoreEnd = daemon.indexOf('\nfunction verifiedWindowsWorkBuddyProcesses', restoreStart);
  assert.ok(restoreStart >= 0 && restoreEnd > restoreStart);
  assert.doesNotMatch(daemon.slice(restoreStart, restoreEnd), /-WindowStyle['"],\s*['"]Hidden['"][\s\S]{0,200}-EncodedCommand/);

  const waitStart = source.indexOf('const NATIVE_DAEMON_PROGRESS_INTERVALS_MS');
  const waitEnd = source.indexOf('\nfunction stopNativeLifecycle', waitStart);
  let statusReads = 0;
  const waitContext = {
    Date, sleep: async () => {}, nativeDaemonStatusMatches: () => false,
    readStatus: async () => { statusReads++; return null; },
  };
  vm.runInNewContext(source.slice(waitStart, waitEnd), waitContext);
  const spawnError = Object.assign(new Error('spawn EPERM'), { code: 'EPERM' });
  await assert.rejects(() => waitContext.waitForNativeDaemon(240, null, () => spawnError), error => error === spawnError);
  assert.equal(statusReads, 0);

  const ensureStart = source.indexOf('async function ensureDaemonNative');
  const ensureEnd = source.indexOf('\nasync function waitForWorkBuddyCdpNative', ensureStart);
  const ensure = source.slice(ensureStart, ensureEnd);
  assert.match(ensure, /try\s*\{\s*child = spawn\(nodeBin/);
  assert.match(ensure, /fatal\.code = error\.code/);
  assert.match(ensure, /watchdogSpawnError/);

  assert.doesNotMatch(source, /'-WindowStyle'\s*,\s*'Hidden'/);
  const sleepStart = daemon.indexOf("const child = spawn('powershell', ['-NoProfile'");
  assert.ok(sleepStart >= 0);
  assert.doesNotMatch(daemon.slice(sleepStart, sleepStart + 220), /-WindowStyle/);
  const relaunchStart = source.indexOf('function relaunchWithDesktopShell(nodeBin)');
  const relaunchEnd = source.indexOf('\nfunction runHiddenPowerShell', relaunchStart);
  assert.ok(relaunchStart >= 0 && relaunchEnd > relaunchStart);
  assert.doesNotMatch(source.slice(relaunchStart, relaunchEnd), /-WindowStyle/);

  const notifyStart = source.indexOf('function showWindowsNotification(title, message)');
  const notifyEnd = source.indexOf('\nfunction powershellQuote', notifyStart);
  const logged = [];
  let psCalls = 0;
  const notifyContext = {
    process: { env: { WBSWITCH_NATIVE_LAUNCHER: '1' } },
    log: line => logged.push(line),
    runHiddenPowerShell: () => { psCalls += 1; },
  };
  vm.runInNewContext(source.slice(notifyStart, notifyEnd), notifyContext);
  notifyContext.showWindowsNotification('WorkDaddy', '正在启动 WorkDaddy 后台服务，请稍候……');
  assert.equal(psCalls, 0, 'native startup notifications must not spawn PowerShell');
  assert.ok(logged.some(line => line.includes('通知(WorkDaddy)')));
});

test('installation sampling uses file metadata and waits for a continuous quiet period', async t => {
  const { readWorkBuddyInstallation, waitForStableWorkBuddyInstallation } = require('../scripts/windows-startup-recovery');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-startup-stability-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binary = path.join(root, 'WorkBuddy.exe');
  fs.mkdirSync(path.join(root, 'resources'));
  fs.writeFileSync(binary, 'fixture'); fs.writeFileSync(path.join(root, 'resources', 'app.asar'), 'fixture');
  const before = readWorkBuddyInstallation(binary);
  assert.equal(before.ready, true);
  fs.writeFileSync(path.join(root, 'resources', 'app.asar'), 'changed fixture');
  assert.notEqual(readWorkBuddyInstallation(binary).signature, before.signature);
  fs.unlinkSync(binary);
  assert.equal(readWorkBuddyInstallation(binary).ready, false);
  let now = 0;
  const samples = [{ signature: 'a', ready: true }, { signature: 'b', ready: true }, { signature: 'b', ready: false }];
  await waitForStableWorkBuddyInstallation(binary, 10000, {
    now: () => now, sleep: async ms => { now += ms; },
    read: () => samples.shift() || { signature: 'b', ready: true },
  });
  assert.ok(now >= 6000, 'missing files and later changes must reset the quiet interval');
  now = 0;
  await assert.rejects(waitForStableWorkBuddyInstallation(binary, 4000, {
    now: () => now, sleep: async ms => { now += ms; }, read: () => ({ signature: String(now), ready: true }),
  }), error => error.exitCode === 15);
});

test('an incomplete official installation during launch waits for stability and retries once', async () => {
  const h = harness({ incomplete: true });
  assert.equal(await h.run(), true);
  assert.deepEqual(h.counts(), { launches: 2, stops: 0, waits: 1 });
  assert.ok(h.logs.some(line => line.includes('安装文件发生变化或不完整')));
});

test('a replacement official version binary detected during launch triggers the stability retry', async () => {
  const h = harness();
  let current = 'C:\\WorkBuddy\\versions\\5.13.1\\WorkBuddy-app.exe';
  const originalLaunch = h.context.launchWorkBuddy;
  h.context.resolveLatestOfficialWorkBuddyBinary = () => current;
  h.context.launchWorkBuddy = (binary) => {
    const result = originalLaunch();
    if (binary.includes('5.13.1')) current = 'C:\\WorkBuddy\\versions\\5.14.0\\WorkBuddy-app.exe';
    return result;
  };
  assert.equal(await h.run(), true);
  assert.deepEqual(h.counts(), { launches: 2, stops: 0, waits: 1 });
  assert.ok(h.logs.some(line => line.includes('检测到新的 WorkBuddy 主程序')));
});

test('Windows launcher resolves official versioned main binaries before launching or discovery', () => {
  const launcher = fs.readFileSync(path.join(__dirname, '../scripts/win-launcher.js'), 'utf8');
  const daemon = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');
  assert.match(launcher, /resolveOfficialWindowsBinary/);
  assert.match(launcher, /function resolveLatestOfficialWorkBuddyBinary/);
  assert.match(launcher, /resolveOfficialWindowsBinary\(original, PROFILE\.id, \{ platform: 'win32' \}\)/);
  assert.match(launcher, /return typeof resolveLatestOfficialWorkBuddyBinary === 'function'/);
  assert.match(launcher, /nativeLaunchState = launchWorkBuddy\(binary\)/);
  assert.match(daemon, /resolveOfficialWindowsBinary\(resolved, PROFILE\.id, \{ platform: 'win32' \}\)/);
});
