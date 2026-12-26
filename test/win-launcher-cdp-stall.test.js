'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const launcher = require('../scripts/win-launcher.js');
const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'win-launcher.js'), 'utf8');

const stalledProcess = {
  hasCdpArg: true,
  hasExpectedCdpArg: true,
  cdpPort: 9222,
};

test('recovers once when the verified WorkBuddy process keeps the expected CDP argument but the port is free', () => {
  assert.equal(launcher.shouldRecoverStalledWorkBuddyCdp({
    diagnostics: [stalledProcess],
    elapsedMs: 15000,
    portAvailable: true,
    expectedPort: 9222,
  }), true);
});

test('does not recover a stalled CDP process before the grace period', () => {
  assert.equal(launcher.shouldRecoverStalledWorkBuddyCdp({
    diagnostics: [stalledProcess],
    elapsedMs: 14999,
    portAvailable: true,
    expectedPort: 9222,
  }), false);
});

test('does not recover without the expected CDP argument', () => {
  assert.equal(launcher.shouldRecoverStalledWorkBuddyCdp({
    diagnostics: [{ hasCdpArg: false, hasExpectedCdpArg: false, cdpPort: null }],
    elapsedMs: 20000,
    portAvailable: true,
    expectedPort: 9222,
  }), false);
});

test('does not repeat recovery, touch environment mode, or kill an occupied port', () => {
  for (const overrides of [
    { alreadyRetried: true },
    { environmentMode: true },
    { portAvailable: false },
  ]) {
    assert.equal(launcher.shouldRecoverStalledWorkBuddyCdp({
      diagnostics: [stalledProcess],
      elapsedMs: 20000,
      portAvailable: true,
      expectedPort: 9222,
      ...overrides,
    }), false);
  }
});

test('launcher wires stalled-CDP recovery through exact WorkBuddy shutdown', () => {
  assert.match(source, /shouldRecoverStalledWorkBuddyCdp\(/);
  assert.match(source, /await quitWorkBuddy\(binary\);[\s\S]*retryStalledCdp/);
  assert.match(source, /原生入口检测到 CDP 参数存在但端口不可达[\s\S]*stopNativeWorkBuddy\(\)/);
});
