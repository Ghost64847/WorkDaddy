'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const daemon = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'daemon.js'), 'utf8');

// 日志膨胀：单条超长（自动化诊断曾把整条 CDP target URL 写进来）与无限增长都会撑爆 daemon.log。
test('log lines are clamped and the daemon log rotates at a bounded size', () => {
  const start = daemon.indexOf('const LOG_ROTATE_BYTES =');
  const end = daemon.indexOf('function log(...args)', start);
  assert.ok(start > 0 && end > start, '日志上限常量必须可提取');
  const ctx = { fs: {}, logFile: () => '', DATA_DIR: '' };
  vm.createContext(ctx);
  // 顶层 const/let 不会挂到 vm 的全局对象上，显式导出再断言。
  vm.runInContext(daemon.slice(start, end) + '\n;globalThis.__probe = { limit: LOG_LINE_MAX, bytes: LOG_ROTATE_BYTES, clamp: clampLogText };', ctx);
  const probe = ctx.__probe;
  assert.ok(probe.limit > 0 && probe.limit <= 8192, '单条日志上限必须存在且不过大');
  assert.ok(probe.bytes <= 8 * 1024 * 1024, '轮转阈值不应超过 8MB');
  const long = 'x'.repeat(probe.limit + 100);
  assert.equal(probe.clamp(long).length, probe.limit + '…[truncated]'.length);
  assert.equal(probe.clamp('short'), 'short');
});

// 完整 URL 携带 wbSeedToken 与 accountSnapshot：写进日志既膨胀又泄露登录票据。
test('automation diagnostics keep the page address without its query string', () => {
  assert.match(daemon, /cdpTargetUrl: String\(cdp\.targetUrl \|\| ''\)\.split\('\?'\)\[0\]/);
  assert.doesNotMatch(daemon, /cdpTargetUrl: cdp\.targetUrl/);
});
