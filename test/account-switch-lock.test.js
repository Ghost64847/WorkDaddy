'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');

function sliceBetween(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `missing slice: ${startMarker}`);
  return source.slice(start, end);
}

// 生产 daemon 对 CDP 超时定时器调用 unref()，避免它阻止进程退出；测试进程
// 没有常驻服务器句柄，Node 22 下事件循环会先结束并取消等待中的用例。
// 这里屏蔽 unref()，让测试中的超时定时器保持事件循环存活。
function referencedTimeout(fn, ms) {
  const timer = setTimeout(fn, ms);
  timer.unref = () => timer;
  return timer;
}

function cdpHarness() {
  const sent = [], logs = [];
  const handlers = {};
  const ctx = {
    cdp: {
      id: 0,
      pending: new Map(),
      ws: {
        readyState: 1,
        send(raw) {
          const msg = JSON.parse(raw);
          sent.push(msg);
          if (typeof handlers.send === 'function') handlers.send(msg);
        },
      },
    },
    log: msg => logs.push(String(msg)),
    setTimeout: referencedTimeout,
    clearTimeout,
  };
  vm.runInNewContext(sliceBetween('function rejectPendingCdpRequests(', '\nfunction cdpActivatePage('), ctx);
  return { ctx, sent, logs, handlers };
}

function themeHarness({ respond, timeoutMs = 1500 } = {}) {
  const logs = [], sent = [];
  const ctx = {
    PROFILE: { capabilities: { theme: true, themeTakeover: true } },
    cdp: {
      connected: true,
      id: 0,
      pending: new Map(),
      ws: {
        readyState: 1,
        send(raw) {
          const msg = JSON.parse(raw);
          sent.push(msg);
          if (typeof respond === 'function') respond(ctx, msg);
        },
      },
    },
    log: msg => logs.push(String(msg)),
    redactLogText: text => String(text).replace(/secret-[A-Za-z0-9]+/g, '[redacted]'),
    setTimeout: referencedTimeout,
    clearTimeout,
  };
  const cdpCode = sliceBetween('function rejectPendingCdpRequests(', '\nfunction cdpActivatePage(');
  const themeCode = sliceBetween('const ACCOUNT_SWITCH_THEME_TIMEOUT_MS = 1500;', '\n// WorkBuddy 的外观设置在独立窗口中运行。')
    .replace('const ACCOUNT_SWITCH_THEME_TIMEOUT_MS = 1500;', `const ACCOUNT_SWITCH_THEME_TIMEOUT_MS = ${timeoutMs};`);
  vm.runInNewContext(cdpCode + '\n' + themeCode, ctx);
  return { ctx, logs, sent };
}

function lockHarness() {
  let now = 1000000;
  const logs = [];
  const ctx = {
    accountSwitchInProgress: false,
    autoCopyWorkerRunning: false,
    autoCopyQueue: [],
    sessionCopyLocks: new Map(),
    log: msg => logs.push(String(msg)),
    redactLogText: text => String(text),
    Date: { now: () => now },
  };
  vm.runInNewContext(sliceBetween('const ACCOUNT_SWITCH_LOCK_STALE_MS = 120000;', '\nlet automationAccountSwitchTail'), ctx);
  return { ctx, logs, advance: ms => { now += ms; } };
}

test('cdpSend rejects timed-out command and cleans pending entry', async () => {
  const h = cdpHarness();
  const pending = h.ctx.cdpSend('Runtime.evaluate', { expression: '1' }, 0, { timeoutMs: 25 });
  await assert.rejects(pending, /CDP 请求超时: Runtime\.evaluate \(25ms\)/);
  assert.equal(h.ctx.cdp.pending.size, 0);
  assert.ok(h.logs.some(line => line.includes('[cdp] 请求超时已中止: Runtime.evaluate (25ms)')));
});

test('cdpSend clears its timeout timer when a response arrives in time', async () => {
  const h = cdpHarness();
  h.handlers.send = msg => setTimeout(() => {
    const entry = h.ctx.cdp.pending.get(msg.id);
    assert.ok(entry, 'request must remain pending until response');
    h.ctx.cdp.pending.delete(msg.id);
    entry.resolve({ result: { value: 42 } });
  }, 1);
  const result = await h.ctx.cdpSend('Runtime.evaluate', {}, 0, { timeoutMs: 60 });
  assert.equal(result.result.value, 42);
  assert.equal(h.ctx.cdp.pending.size, 0);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(h.logs.filter(line => line.includes('请求超时已中止')).length, 0);
});

test('disconnect aborts all pending CDP requests and socket handlers are wired', async () => {
  const h = cdpHarness();
  const first = h.ctx.cdpSend('Runtime.evaluate', { expression: '1' }, 0, { timeoutMs: 5000 });
  const second = h.ctx.cdpSend('Page.enable');
  const firstCheck = assert.rejects(first, /CDP 连接已断开/);
  const secondCheck = assert.rejects(second, /CDP 连接已断开/);
  assert.equal(h.ctx.rejectPendingCdpRequests('CDP 连接已断开'), 2);
  assert.equal(h.ctx.cdp.pending.size, 0);
  await Promise.all([firstCheck, secondCheck]);
  assert.equal(h.ctx.rejectPendingCdpRequests('CDP 连接已断开'), 0);

  const onmessage = sliceBetween('ws.onmessage = (ev) => {', 'ws.onerror = () => {');
  const handlers = sliceBetween('ws.onerror = () => {', '\nfunction waitForPageReadyThenDispatch(');
  assert.match(onmessage, /if \(p\.timer\) clearTimeout\(p\.timer\)/);
  assert.match(handlers, /rejectPendingCdpRequests\(`CDP 连接错误: \$\{cdp\.error\}`\)/);
  assert.match(handlers, /rejectPendingCdpRequests\('CDP 连接已断开'\)/);
  assert.match(handlers, /\[cdp\] 连接断开，已中止 \$\{aborted\} 个未完成请求/);
});

test('preserveAccountSwitchTheme times out, aborts pending request, and lets switching continue', async () => {
  const h = themeHarness({ timeoutMs: 30 });
  const prepared = await h.ctx.preserveAccountSwitchTheme('target-uid');
  assert.equal(prepared, false);
  assert.equal(h.ctx.cdp.pending.size, 0);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].method, 'Runtime.evaluate');
  assert.equal(h.sent[0].params.awaitPromise, true);
  assert.equal(h.sent[0].params.timeout, undefined);
  assert.ok(h.logs.some(line => line.includes('[theme] 切号前外观同步开始 target=target-uid timeout=30ms')));
  assert.ok(h.logs.some(line => line.includes('[theme] 切号前外观同步未完成')
    && line.includes('CDP 请求超时: Runtime.evaluate (30ms)') && line.includes('继续切换')));
});

test('preserveAccountSwitchTheme logs completion and redacts failures', async () => {
  const h = themeHarness({
    respond(ctx, msg) {
      setTimeout(() => {
        const entry = ctx.cdp.pending.get(msg.id);
        if (!entry) return;
        ctx.cdp.pending.delete(msg.id);
        entry.resolve({ result: { value: { prepared: true } } });
      }, 1);
    },
  });
  assert.equal(await h.ctx.preserveAccountSwitchTheme('target-uid'), true);
  assert.ok(h.logs.some(line => line.includes('[theme] 切号前外观同步完成')));

  h.ctx.cdpSend = async () => { throw new Error('connect failed token=secret-abc123'); };
  assert.equal(await h.ctx.preserveAccountSwitchTheme('target-uid'), false);
  const failure = h.logs.find(line => line.includes('[theme] 切号前外观同步未完成'));
  assert.ok(failure && failure.includes('继续切换'));
  assert.ok(failure.includes('[redacted]'));
  assert.ok(!failure.includes('secret-abc123'));
});

test('preserveAccountSwitchTheme logs skip reasons without calling CDP', async () => {
  const h = themeHarness();
  h.ctx.cdp.connected = false;
  assert.equal(await h.ctx.preserveAccountSwitchTheme('target-uid'), false);
  assert.ok(h.logs.some(line => line.includes('[theme] 切号前外观同步跳过')));
  assert.equal(h.sent.length, 0);
});

test('switch lock logs acquire and release and rejects concurrent acquisition', async () => {
  const h = lockHarness();
  const release = await h.ctx.assertAccountSwitchIdle('api-switch');
  assert.equal(h.ctx.accountSwitchInProgress, true);
  assert.ok(h.logs.some(line => line.includes('[switch-lock] 获取 owner=api-switch token=1')));
  await assert.rejects(h.ctx.assertAccountSwitchIdle('automation-switch'), /账号正在切换，请稍后重试/);
  assert.ok(h.logs.some(line => line.includes('[switch-lock] 拒绝获取 owner=automation-switch 持有者=api-switch held=0ms')));
  h.advance(1500);
  release();
  release();
  assert.equal(h.ctx.accountSwitchInProgress, false);
  const released = h.logs.filter(line => line.includes('[switch-lock] 释放 owner=api-switch token=1 held=1500ms'));
  assert.equal(released.length, 1);
});

test('stale switch lock is reclaimed and old holder release is ignored', async () => {
  const h = lockHarness();
  const staleRelease = await h.ctx.assertAccountSwitchIdle('api-switch');
  h.advance(121000);
  const freshRelease = await h.ctx.assertAccountSwitchIdle('automation-switch');
  assert.ok(h.logs.some(line => line.includes('[switch-lock] 检测到陈旧切号锁 owner=automation-switch 持有者=api-switch held=121000ms，强制回收')));
  assert.ok(h.logs.some(line => line.includes('[switch-lock] 获取 owner=automation-switch token=2')));
  staleRelease();
  assert.equal(h.ctx.accountSwitchInProgress, true);
  assert.ok(h.logs.some(line => line.includes('[switch-lock] 忽略过期释放 owner=api-switch token=1')));
  freshRelease();
  assert.equal(h.ctx.accountSwitchInProgress, false);
});

test('stale lock reclaim still respects session sync busy guard', async () => {
  const h = lockHarness();
  const release = await h.ctx.assertAccountSwitchIdle('api-switch');
  h.advance(121000);
  h.ctx.sessionCopyLocks.set('busy', Promise.resolve());
  await assert.rejects(h.ctx.assertAccountSwitchIdle('automation-switch'), /会话同步尚未完成/);
  assert.ok(h.logs.some(line => line.includes('[switch-lock] 等待会话同步完成 owner=automation-switch reasons=session-copy-locks=1')));
  assert.equal(h.ctx.accountSwitchInProgress, false);
  h.ctx.sessionCopyLocks.clear();
  const fresh = await h.ctx.assertAccountSwitchIdle('automation-switch');
  assert.equal(h.ctx.accountSwitchInProgress, true);
  release();
  assert.equal(h.ctx.accountSwitchInProgress, true);
  fresh();
  assert.equal(h.ctx.accountSwitchInProgress, false);
});

test('preserveAccountSwitchTheme logs a redacted script exception reason', async () => {
  const h = themeHarness({
    respond(ctx, msg) {
      setTimeout(() => {
        const entry = ctx.cdp.pending.get(msg.id);
        if (!entry) return;
        ctx.cdp.pending.delete(msg.id);
        entry.resolve({ exceptionDetails: { exception: { description: 'ReferenceError token=secret-abc123' } } });
      }, 1);
    },
  });
  assert.equal(await h.ctx.preserveAccountSwitchTheme('target-uid'), false);
  const line = h.logs.find(item => item.includes('[theme] 切号前外观同步跳过') && item.includes('页面脚本异常'));
  assert.ok(line, 'script exception skip reason must be logged');
  assert.ok(line.includes('ReferenceError'));
  assert.ok(!line.includes('secret-abc123'));
});

test('switchAccountForProfile logs preparation, write completion, and redacted failures', async () => {
  const logs = [];
  const ctx = {
    captureSessionPins: async () => {},
    codeBuddyNative: null,
    PROFILE: { kind: 'workbuddy', id: 'workbuddy-cn', dataRoot: '/tmp/persona' },
    DATA_DIR: '/tmp/data',
    AUTH_FILE: '/tmp/auth/workbuddy-desktop.info',
    fs: { existsSync: () => false },
    log: msg => logs.push(String(msg)),
    redactLogText: text => String(text).replace(/secret-[A-Za-z0-9]+/g, '[redacted]'),
    listAccounts: () => [],
    currentAccount: () => ({ uid: 'source' }),
    syncSharedPersonaForSwitch: () => null,
    accountTokenRefreshes: new Map(),
    backupCurrent: () => {},
    switchTo: async (_dir, uid) => ({ uid }),
  };
  vm.runInNewContext(sliceBetween('async function switchAccountForProfile(', '\nfunction scheduleBackup('), ctx);
  assert.equal((await ctx.switchAccountForProfile('target')).uid, 'target');
  assert.ok(logs.some(line => line.includes('[switch] 开始写入新登录态 target=target profile=workbuddy-cn pendingTokenRefreshes=0')));
  assert.ok(logs.some(line => line.includes('[switch] 会话状态与令牌刷新已准备完成 target=target')));
  assert.ok(logs.some(line => line.includes('[switch] 登录态文件已写入 target=target source=source')));

  ctx.switchTo = async () => { throw new Error('auth failed secret-abc123'); };
  await assert.rejects(ctx.switchAccountForProfile('target-fail'), /auth failed/);
  const failure = logs.find(line => line.includes('[switch] 登录态文件写入失败 target=target-fail'));
  assert.ok(failure, 'write failure must be logged');
  assert.ok(failure.includes('[redacted]'));
  assert.ok(!failure.includes('secret-abc123'));
});

test('reloadWorkBuddyPage logs start and page reload steps', async () => {
  const logs = [];
  const ctx = {
    cdp: { connected: true },
    cdpSend: async method => (method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'frame' } } } : {}),
    armPendingReloadInjection: () => ({ ready: Promise.resolve(true) }),
    settlePendingReloadInjection: () => {},
    log: msg => logs.push(String(msg)),
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(sliceBetween('async function reloadWorkBuddyPage(', '\nasync function readRendererAccountSnapshot('), ctx);
  assert.equal(await ctx.reloadWorkBuddyPage({ waitForInjection: false }), true);
  assert.ok(logs.some(line => line.includes('[cdp] 开始刷新 WorkBuddy 页面 target=- waitForInjection=false')));
  assert.ok(logs.some(line => line.includes('[cdp] 已发送页面刷新命令')));
});

test('switch lifecycle logging covers request, stage results, failure and terminal outcomes', () => {
  const route = sliceBetween("if (req.method === 'POST' && p === '/api/switch')", '\n  return json(res, 404');
  assert.match(route, /\[switch\] 收到手动切号请求/);
  assert.match(route, /\[switch\] 登录态切换完成/);
  assert.match(route, /\[switch\] 窗口刷新阶段结束/);
  assert.match(route, /\[switch\] 手动切号成功/);
  assert.match(route, /\[switch\] 手动切号失败/);
  assert.match(route, /redactLogText/);
  const reload = sliceBetween('async function reloadWorkBuddyPage(', '\nasync function readRendererAccountSnapshot(');
  assert.match(reload, /\[cdp\] 开始刷新 WorkBuddy 页面/);
  assert.match(reload, /\[cdp\] 切号后页面刷新流程结束/);
  assert.match(reload, /\[cdp\] 刷新 WorkBuddy 页面失败/);
  const automation = sliceBetween('function automationSwitchAccount(', '\nfunction automationNotificationNamespace(');
  assert.match(automation, /\[automation-switch\] 请求自动切号/);
  assert.match(automation, /\[automation-switch\] 已获取切号锁/);
  assert.match(automation, /\[automation-switch\] 登录态切换完成/);
  assert.match(automation, /\[automation-switch\] 自动切号成功/);
  assert.match(automation, /\[automation-switch\] 自动切号失败/);
});

test('manual switch and automation routes claim the loggable lock owners', () => {
  assert.match(source, /releaseAccountSwitch = await assertAccountSwitchIdle\('api-switch'\)/);
  assert.match(source, /return assertAccountSwitchIdle\('automation-switch'\)/);
});
