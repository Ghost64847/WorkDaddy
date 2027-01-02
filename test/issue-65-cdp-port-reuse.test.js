'use strict';
// issue #65：Code CN 固定 CDP 端口被残留监听占用后回退动态端口，更新重启时
// 新 launcher 必须采信 cdp-port.json 的动态端口 / 运行中进程命令行里的实际端口，
// 并在结束旧实例被拒绝（错误码 11）时回退到实际端口接管注入。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const childProcess = require('node:child_process');

const repoRoot = path.join(__dirname, '..');
const launcherPath = path.join(repoRoot, 'scripts', 'win-launcher.js');
const source = fs.readFileSync(launcherPath, 'utf8');

function probeCandidates(profile, savedPort, dir) {
  fs.writeFileSync(path.join(dir, 'cdp-port.json'), JSON.stringify({ port: savedPort }));
  const probe = [
    `process.env.WBSWITCH_PROFILE = ${JSON.stringify(profile)};`,
    `process.env.WBSWITCH_DATA_DIR = ${JSON.stringify(dir)};`,
    'delete process.env.WBSWITCH_CDP_PORT;',
    `const launcher = require(${JSON.stringify(launcherPath)});`,
    'process.stdout.write(JSON.stringify(launcher.cdpPortCandidates()));',
  ].join(' ');
  const result = childProcess.spawnSync(process.execPath, ['-e', probe], {
    encoding: 'utf8', env: { ...process.env }, timeout: 15000, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

test('cdp-port.json 中保存的动态端口被采信，Code CN/Code 固定端口池已扩容', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd65-port-'));
  try {
    const codeCn = probeCandidates('codebuddy-cn', 3745, dir);
    assert.equal(codeCn[0], 3745, '动态端口应排在最前优先探测');
    assert.ok(codeCn.includes(9224));
    assert.ok(codeCn.filter((p) => p >= 9240 && p <= 9248).length === 7);
    assert.equal(codeCn.includes(9244), false, '原生调试端口 9244 不能作为 CDP 候选');
    const codeIntl = probeCandidates('codebuddy-intl', 3746, dir);
    assert.equal(codeIntl[0], 3746);
    assert.ok(codeIntl.includes(9225));
    assert.ok(codeIntl.filter((p) => p >= 9249 && p <= 9255).length === 7);
    assert.equal(codeIntl.includes(9245), false, '原生调试端口 9245 不能作为 CDP 候选');
    // 保存成原生调试端口时不采信
    const reserved = probeCandidates('codebuddy-cn', 9244, dir);
    assert.equal(reserved.includes(9244), false);
    // 其它 profile 的固定端口仍不被采信
    const workbuddyCn = probeCandidates('workbuddy-cn', 9223, dir);
    assert.equal(workbuddyCn.includes(9223), false);
    assert.deepEqual(workbuddyCn, [9222, 9226, 9227, 9228, 9229, 9230, 9231, 9232]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('discoverRunningWorkBuddyCdpPort 从进程命令行取实际调试端口并用 CDP 归属校验', async () => {
  const start = source.indexOf('function runningCdpPortsFromProcesses(');
  const end = source.indexOf('async function isWorkBuddyCdp()', start);
  assert.ok(start > 0 && end > start);
  const checked = [];
  const context = {
    log() {}, PROFILE: { nativeDebugPort: null },
    workBuddyProcesses: () => [
      { ProcessId: 1, CommandLine: '"C:\\Code\\CodeBuddy.exe" --remote-debugging-port=3745' },
      { ProcessId: 2, CommandLine: '"C:\\Code\\CodeBuddy.exe" --type=renderer' },
      { ProcessId: 3, CommandLine: '"C:\\Code\\CodeBuddy.exe" --remote-debugging-port=3745' },
    ],
    processCdpPort: (p) => {
      const m = String(p && p.CommandLine || '').match(/--remote-debugging-port=(\d+)/);
      return m ? Number(m[1]) : 0;
    },
    validCdpPort: (p) => Number.isInteger(p) && p >= 1024 && p <= 65535,
    isWorkBuddyCdpAt: async (port) => { checked.push(port); return port === 3745; },
  };
  vm.runInNewContext(source.slice(start, end), context);
  const port = await context.discoverRunningWorkBuddyCdpPort('C:\\Code\\CodeBuddy.exe');
  assert.equal(port, 3745);
  assert.deepEqual(checked, [3745]);
});

test('native 启动在结束旧实例被拒绝时回退复用实际 CDP 端口', () => {
  const nativeMainStart = source.indexOf('async function nativeStartupMain()');
  const nativeMainEnd = source.indexOf('\n// ---------- legacy script entry', nativeMainStart);
  const nativeMain = source.slice(nativeMainStart, nativeMainEnd);
  assert.match(nativeMain, /stopNativeWorkBuddy\(\)[\s\S]*catch \(error\)[\s\S]*discoverRunningWorkBuddyCdpPort\(wb\)[\s\S]*return true/);
  assert.match(nativeMain, /CDP_PORT = reusedPort;[\s\S]*writeCdpPortFile\(reusedPort\)/);
  // 错误码 11 的提示补充旧实例可能以管理员权限运行或占用动态端口
  const stopStart = source.indexOf('function stopNativeWorkBuddy()');
  const stopEnd = source.indexOf('\nfunction ', stopStart + 1);
  const stop = source.slice(stopStart, stopEnd);
  assert.match(stop, /result\.status === 11[\s\S]*管理员权限[\s\S]*动态 CDP 端口/);
});

test('configureCdpPort 在候选未命中时探测运行中实例的动态端口', () => {
  const start = source.indexOf('async function configureCdpPort()');
  const end = source.indexOf('\nfunction strictPowerShellLines(', start);
  const body = source.slice(start, end);
  assert.ok(body.indexOf('discoverRunningWorkBuddyCdpPort()') < body.indexOf('isLocalPortAvailable(port)'),
    '动态端口探测必须发生在选择新可绑定端口之前');
  assert.match(body, /CDP_PORT_DYNAMIC = true;[\s\S]*发现运行中 WorkBuddy 实际 CDP 端口/);
});
