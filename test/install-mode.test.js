'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { readInstallMode, writeInstallMode, resolveLaunchPermission, launchFormFromEnv, modeFilePath } = require('../scripts/install-mode.js');
const read = name => fs.readFileSync(path.join(__dirname, '..', 'scripts', name), 'utf8');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-install-mode-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('install mode marker is written atomically, read back and survives rewrites', t => {
  const dir = fixture(t);
  assert.equal(readInstallMode(dir), null);
  const record = writeInstallMode(dir, { mode: 'split', version: '1.16.0', installPath: 'C:\\Programs\\WorkDaddy' });
  assert.equal(record.mode, 'split');
  assert.equal(record.version, '1.16.0');
  assert.ok(Number.isFinite(record.updatedAt));
  assert.deepEqual(readInstallMode(dir), record);
  const rewritten = writeInstallMode(dir, { mode: 'unified', version: '1.16.0' });
  assert.equal(readInstallMode(dir).mode, 'unified');
  assert.equal(rewritten.installPath, '');
  assert.match(fs.readFileSync(modeFilePath(dir), 'utf8'), /"mode": "unified"/);
});

test('invalid or corrupt markers are rejected instead of changing the effective form', t => {
  const dir = fixture(t);
  assert.throws(() => writeInstallMode(dir, { mode: 'single' }), /未知安装形态/);
  assert.throws(() => writeInstallMode(dir, null), /未知安装形态/);
  assert.equal(readInstallMode(dir), null);
  fs.writeFileSync(modeFilePath(dir), '{broken');
  assert.equal(readInstallMode(dir), null);
  fs.writeFileSync(modeFilePath(dir), '{"mode":"portable"}');
  assert.equal(readInstallMode(dir), null);
  fs.writeFileSync(modeFilePath(dir), '[]');
  assert.equal(readInstallMode(dir), null);
});

test('launch permission only conflicts when both marker and launch form are declared', () => {
  const split = { mode: 'split' };
  const unified = { mode: 'unified' };
  assert.deepEqual(resolveLaunchPermission(null, 'split'), { allowed: true, conflict: null });
  assert.deepEqual(resolveLaunchPermission(split, null), { allowed: true, conflict: null });
  assert.deepEqual(resolveLaunchPermission(split, 'split'), { allowed: true, conflict: null });
  assert.deepEqual(resolveLaunchPermission(unified, 'unified'), { allowed: true, conflict: null });
  assert.deepEqual(resolveLaunchPermission(unified, 'split'), { allowed: false, conflict: 'unified' });
  assert.deepEqual(resolveLaunchPermission(split, 'unified'), { allowed: false, conflict: 'split' });
});

test('launch form parsing ignores unset, unknown or wrongly-cased values', () => {
  assert.equal(launchFormFromEnv({}), null);
  assert.equal(launchFormFromEnv({ WBSWITCH_LAUNCH_FORM: '' }), null);
  assert.equal(launchFormFromEnv({ WBSWITCH_LAUNCH_FORM: 'legacy' }), null);
  assert.equal(launchFormFromEnv({ WBSWITCH_LAUNCH_FORM: ' Split ' }), 'split');
  assert.equal(launchFormFromEnv({ WBSWITCH_LAUNCH_FORM: 'UNIFIED' }), 'unified');
  assert.equal(launchFormFromEnv({ WBSWITCH_LAUNCH_FORM: ['split'] }), null);
});

test('daemon and watchdog both enforce the shared marker before starting any lifecycle', () => {
  const daemon = read('daemon.js');
  assert.match(daemon, /resolveLaunchPermission\(readInstallMode\(sharedDataDir\(\)\), installModeLaunchForm\)/);
  assert.match(daemon, /if \(!installModeConflict\.allowed\)/);
  assert.match(daemon, /process\.exit\(0\)/);
  const watchdog = read('watchdog.js');
  assert.match(watchdog, /resolveLaunchPermission\(record, launchForm\)/);
  assert.match(watchdog, /installModeConflict\(\)/);
  assert.match(watchdog, /process\.exit\(0\)/);
  const launcher = read('win-launcher.js');
  assert.match(launcher, /WBSWITCH_LAUNCH_FORM = 'split'/);
});

test('watchdog stops itself instead of restarting a daemon that lost the mode race', () => {
  const watchdog = read('watchdog.js');
  const start = watchdog.indexOf('function installModeConflict()');
  const end = watchdog.indexOf('function startDaemon()');
  const stop = watchdog.indexOf('function shutdown()');
  assert.ok(start >= 0 && end > start);
  const ctx = {
    launchFormFromEnv: env => (env && env.WBSWITCH_LAUNCH_FORM) || null,
    readInstallMode: dir => (dir && dir.record) || null,
    resolveLaunchPermission: (record, form) => (!record || !form || record.mode === form)
      ? { allowed: true, conflict: null } : { allowed: false, conflict: record.mode },
    sharedDataDir: () => ({ record: { mode: 'unified' } }),
    process: { env: { WBSWITCH_LAUNCH_FORM: 'split' }, exit: code => { ctx.exitCode = code; } },
    log: () => {},
    stopping: false,
    removePidFile: () => {},
    lockServer: { close: () => {} },
    path,
  };
  vm.runInNewContext(watchdog.slice(start, stop >= 0 ? stop : end), ctx);
  ctx.__wrapped = null;
  // installModeConflict returns the conflict message; simulate the guard body
  const conflict = vm.runInNewContext('installModeConflict()', ctx);
  assert.match(conflict, /安装形态冲突/);
  assert.match(conflict, /unified/);
  // A matching form or missing marker never reports a conflict.
  ctx.sharedDataDir = () => ({ record: null });
  assert.equal(vm.runInNewContext('installModeConflict()', ctx), null);
  ctx.sharedDataDir = () => ({ record: { mode: 'split' } });
  assert.equal(vm.runInNewContext('installModeConflict()', ctx), null);
});
