'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lib = require('../scripts/lib.js');

// WorkBuddy 5.13+ 在 <dataRoot>/auth/<官方文件名> 另存一份自己的登录副本：
// 启动时读它、退出时用内存身份回写。只写扩展数据目录的官方固定文件时，
// 切号会表现为「面板已切换、重启客户端仍是旧账号」（issue #6）。
test('auth mirror targets cover the client-owned copy under dataRoot/auth', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-auth-mirror-'));
  try {
    fs.mkdirSync(path.join(root, 'auth'), { recursive: true });
    const profile = { kind: 'workbuddy', dataRoot: root };
    const target = path.join(root, 'public', 'workbuddy-desktop.info');
    assert.deepEqual(lib.authMirrorTargets(target, profile), [
      path.join(root, 'auth', 'workbuddy-desktop.info'),
    ]);
    // 客户端没有的目录绝不新建：客户端没这条路径时不镜像。
    fs.rmSync(path.join(root, 'auth'), { recursive: true, force: true });
    assert.deepEqual(lib.authMirrorTargets(target, profile), []);
    // CodeBuddy 系没有这条副本。
    assert.deepEqual(lib.authMirrorTargets(target, { kind: 'codebuddy', dataRoot: root }), []);
    // 目标本身就是镜像文件时不重复写。
    fs.mkdirSync(path.join(root, 'auth'), { recursive: true });
    assert.deepEqual(lib.authMirrorTargets(path.join(root, 'auth', 'workbuddy-desktop.info'), profile), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('daemon re-applies the pending switch after quitting and before relaunching', () => {
  const daemon = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'daemon.js'), 'utf8');
  assert.match(daemon, /let pendingSwitchUid = '';/);
  assert.match(daemon, /pendingSwitchUid = String\(acct\.uid\);/);
  const route = daemon.indexOf("p === '/api/client/relaunch'");
  assert.ok(route > 0, '一键重启路由必须存在');
  const quit = daemon.indexOf('await quitWorkBuddy();', route);
  const reapply = daemon.indexOf('await switchTo(DATA_DIR, uid, log);', route);
  const launch = daemon.indexOf('await relaunchWorkBuddy();', route);
  assert.ok(quit > route, '必须先退出客户端');
  assert.ok(reapply > quit, '客户端退出之后才能重写登录文件');
  assert.ok(launch > reapply, '重写完成后才启动新进程');
});
