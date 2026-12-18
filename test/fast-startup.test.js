'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'scripts', name), 'utf8');

test('manual injection triggers an immediate single-flight CDP connect', () => {
  const daemon = read('daemon.js');
  const start = daemon.indexOf('function injectWidgetManual()');
  const end = daemon.indexOf('/* ================= 本地 Web 服务', start);
  assert.ok(start > 0 && end > start);
  const block = daemon.slice(start, end);
  assert.match(block, /await ensureCdpConnected\(\)/);
  assert.match(block, /return injectWidget\('manual'\)/);
  assert.match(daemon, /let cdpConnectPromise = null;\nfunction ensureCdpConnected\(\)/);
});

test('Windows native startup launches WorkBuddy in parallel with daemon readiness', () => {
  const launcher = read('win-launcher.js');
  const ensureStart = launcher.indexOf('async function ensureDaemonNative(nodeBin)');
  const ensureEnd = launcher.indexOf('\nasync function waitForWorkBuddyCdpNative', ensureStart);
  const ensure = launcher.slice(ensureStart, ensureEnd);
  assert.ok(ensure.indexOf('startWatchdog();') < ensure.indexOf('onWatchdogStarted'));
  assert.ok(ensure.indexOf('onWatchdogStarted') < ensure.indexOf('await waitWithProgress()'));

  const mainStart = launcher.indexOf('async function nativeStartupMain()');
  const mainEnd = launcher.indexOf('\n// ---------- legacy script entry', mainStart);
  const main = launcher.slice(mainStart, mainEnd);
  assert.match(main, /ensureDaemonNative\(nodeBin, \{ onWatchdogStarted: startWorkBuddyLaunch \}\)/);
  assert.match(main, /waitForWorkBuddyCdpNative\(wb\)/);
});

test('key prefetch skips top-level launchers and bounds the synchronous cache wait', () => {
  const lib = read('lib.js');
  assert.match(lib, /candidates\.some\(\(exe\) => \/-app\\\.exe\$\/i\.test\(path\.basename\(exe\)\)\)\)/);
  assert.match(lib, /Atomics\.wait\(state, 0, 0, 2500\)/);
  assert.doesNotMatch(lib, /Atomics\.wait\(state, 0, 0, 20000\)/);
});
