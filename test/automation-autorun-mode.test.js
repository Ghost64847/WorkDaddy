'use strict';

// 「自动运行」开关回归测试：
// 1) 关闭自动运行只停止自动触发，手动运行保留；开启状态的自动任务仍不提供立即运行。
// 2) 内置保活任务默认关闭自动运行，且预设声明升级时以预设开关为准。
// 3) 任务列表开关按「是否绑定自动触发」显隐，状态文案区分「自动运行已关闭」。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const automation = require('../scripts/automation');

const source = fs.readFileSync(path.join(__dirname, '../scripts/inject.js'), 'utf8');
const builtinFile = path.join(__dirname, '../scripts/builtin/automations/keep-accounts-active.json');
const builtIn = JSON.parse(fs.readFileSync(builtinFile, 'utf8'));

const { canManuallyRunTask, hasAutoTrigger, installBuiltinTask, readAutomations, writeAutomations, validateTask } = automation;

function extract(name) {
  const match = source.match(new RegExp('function ' + name + '\\([\\s\\S]*?\\n      \\}\\r?\\n'));
  assert.ok(match, `inject.js 应包含 ${name}`);
  return match[0];
}

function uiHelpers() {
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(`${extract('taskAutoBound')}\n${extract('taskStatusLabel')}\nthis.taskAutoBound = taskAutoBound; this.taskStatusLabel = taskStatusLabel;`, sandbox);
  return sandbox;
}

test('auto-run off stops triggers but keeps manual execution available', () => {
  for (const task of [
    { trigger: { type: 'manual' } },
    { trigger: { type: 'pageReady' }, enabled: false },
    { trigger: { types: ['clientLoaded', 'panelOpened'] }, enabled: false },
    { schedule: { type: 'daily', time: '09:00' }, enabled: false },
  ]) assert.equal(canManuallyRunTask(task), true);
  // 开启自动运行时，带自动触发的任务仍不允许立即运行，避免与定时/事件重复触发。
  for (const task of [
    { trigger: { type: 'pageReady' } },
    { trigger: { types: ['clientLoaded', 'panelOpened'] } },
    { schedule: { type: 'interval', minutes: 60 } },
  ]) assert.equal(canManuallyRunTask(task), false);
});

test('hasAutoTrigger only reports event or scheduled tasks', () => {
  assert.equal(hasAutoTrigger({ trigger: { type: 'manual' } }), false);
  assert.equal(hasAutoTrigger({ trigger: { type: 'panelOpened' } }), true);
  assert.equal(hasAutoTrigger({ trigger: { types: ['clientLoaded', 'panelOpened'] } }), true);
  assert.equal(hasAutoTrigger({ schedule: { type: 'daily', time: '09:00' } }), true);
  assert.equal(hasAutoTrigger({ schedule: { type: 'manual' } }), false);
});

test('shipped built-in keep-alive task defaults to auto-run off and stays manually runnable', () => {
  const task = validateTask(builtIn);
  assert.equal(task.enabled, false);
  assert.equal(task.revision, 7);
  assert.equal(builtIn.applyEnabledOnUpgrade, true);
  assert.equal(builtIn.applyEnabledSinceRevision, 5);
  assert.equal(hasAutoTrigger(task), true, '定时与事件定义需要保留，开关才有意义');
  assert.equal(canManuallyRunTask(task), true);
  assert.equal(task.steps[0].switch, false);
  assert.ok(task.steps[0].steps.some((step) => (step.steps || []).some((inner) => inner.op === 'account.activate')));
  assert.equal(task.steps[0].steps.flatMap((step) => step.steps || []).some((step) => step.op === 'session.create'), false);
  assert.match(task.description, /自动运行/);
});

test('a preset can force its own switch state on upgrade, otherwise the user choice wins', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-autorun-'));
  const base = { schemaVersion: 3, revision: 1, id: 'auto-preset', name: 'Auto preset', description: 'v1', enabled: true, trigger: { type: 'pageReady' }, schedule: { type: 'daily', time: '09:00' }, variables: {}, steps: [{ op: 'logic.delay', ms: 100 }], onSuccess: [], onFailure: [] };
  const write = (name, value) => { const file = path.join(dir, name); fs.writeFileSync(file, JSON.stringify(value)); return file; };
  try {
    installBuiltinTask(dir, write('v1.json', base));
    assert.equal(readAutomations(dir)[0].enabled, true);

    const forced = installBuiltinTask(dir, write('v2.json', { ...base, revision: 2, description: 'v2', enabled: false, applyEnabledOnUpgrade: true }));
    assert.equal(forced.status, 'upgraded');
    assert.equal(readAutomations(dir)[0].enabled, false, '预设声明时按预设的默认值迁移');

    const tasks = readAutomations(dir);
    tasks[0].enabled = true; // 用户自己重新打开自动运行
    writeAutomations(dir, tasks);
    const kept = installBuiltinTask(dir, write('v3.json', { ...base, revision: 3, description: 'v3', enabled: false }));
    assert.equal(kept.status, 'upgraded');
    assert.equal(readAutomations(dir)[0].enabled, true, '未声明时保留用户当前选择');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the one-time migration window does not reset the switch on later upgrades', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-autorun-window-'));
  const base = { schemaVersion: 3, revision: 5, id: 'auto-window', name: 'Auto window', description: 'v5', enabled: false, trigger: { type: 'pageReady' }, schedule: { type: 'daily', time: '09:00' }, variables: {}, steps: [{ op: 'logic.delay', ms: 100 }], onSuccess: [], onFailure: [] };
  const write = (name, value) => { const file = path.join(dir, name); fs.writeFileSync(file, JSON.stringify(value)); return file; };
  try {
    installBuiltinTask(dir, write('v5.json', { ...base, applyEnabledOnUpgrade: true, applyEnabledSinceRevision: 5 }));
    const tasks = readAutomations(dir);
    tasks[0].enabled = true;
    writeAutomations(dir, tasks);
    // previousRevision = 5，未低于迁移窗口 5，因此不再重置开关。
    const next = installBuiltinTask(dir, write('v6.json', { ...base, revision: 6, description: 'v6', applyEnabledOnUpgrade: true, applyEnabledSinceRevision: 5 }));
    assert.equal(next.status, 'upgraded');
    assert.equal(readAutomations(dir)[0].enabled, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a preset restores the auto-run binding when the stored task was cleared to manual', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-autorun-restore-'));
  const base = { schemaVersion: 3, revision: 1, id: 'auto-restore', name: 'Auto restore', description: 'v1', enabled: true, trigger: { type: 'pageReady' }, schedule: { type: 'daily', time: '09:00' }, variables: {}, steps: [{ op: 'logic.delay', ms: 100 }], onSuccess: [], onFailure: [] };
  const write = (name, value) => { const file = path.join(dir, name); fs.writeFileSync(file, JSON.stringify(value)); return file; };
  try {
    installBuiltinTask(dir, write('v1.json', base));
    const cleared = readAutomations(dir);
    cleared[0].trigger = { type: 'manual', types: [] };
    cleared[0].schedule = { type: 'manual' };
    writeAutomations(dir, cleared);

    const result = installBuiltinTask(dir, write('v2.json', { ...base, revision: 2, description: 'v2', enabled: false, applyEnabledOnUpgrade: true }));
    assert.equal(result.status, 'upgraded');
    const task = readAutomations(dir)[0];
    assert.equal(task.enabled, false);
    assert.equal(task.trigger.type, 'pageReady', '被清空的触发要补回，否则开关没有可控制的对象');
    assert.deepEqual(task.schedule, { type: 'daily', time: '09:00' });
    assert.equal(canManuallyRunTask(task), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a user-customised schedule survives the auto-run migration', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-autorun-keep-'));
  const base = { schemaVersion: 3, revision: 2, id: 'auto-keep', name: 'Auto keep', description: 'v2', enabled: true, trigger: { type: 'pageReady' }, schedule: { type: 'daily', time: '09:00' }, variables: {}, steps: [{ op: 'logic.delay', ms: 100 }], onSuccess: [], onFailure: [] };
  const write = (name, value) => { const file = path.join(dir, name); fs.writeFileSync(file, JSON.stringify(value)); return file; };
  try {
    installBuiltinTask(dir, write('v2.json', base));
    const tasks = readAutomations(dir);
    tasks[0].schedule = { type: 'daily', time: '13:30' };
    writeAutomations(dir, tasks);
    installBuiltinTask(dir, write('v3.json', { ...base, revision: 3, description: 'v3', enabled: false, applyEnabledOnUpgrade: true }));
    assert.deepEqual(readAutomations(dir)[0].schedule, { type: 'daily', time: '13:30' }, '已有的自动定时属于用户自定义，不能被覆盖');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('task list shows the auto-run switch for any auto-triggered task, including a disabled one', () => {
  const ui = uiHelpers();
  assert.equal(ui.taskAutoBound({ trigger: { types: ['clientLoaded', 'panelOpened'] } }), true);
  assert.equal(ui.taskAutoBound({ schedule: { type: 'daily', time: '09:00' } }), true);
  assert.equal(ui.taskAutoBound({ trigger: { type: 'manual' } }), false);

  const toggle = source.match(/<label class="wbs-switch wbs-auto-enabled"[\s\S]*?<\/label>/);
  assert.ok(toggle, '任务行应渲染自动运行开关');
  assert.match(toggle[0], /data-auto-enabled/);
  assert.match(toggle[0], /aria-label="自动运行"/);
  assert.match(toggle[0], /taskAutoBound\(task\) && task\.compatible !== false \? '' : ' hidden'/);
  assert.doesNotMatch(toggle[0], /task\.manualRunnable \|\| task\.compatible === false \? ' hidden'/, '关闭自动运行后开关不能消失，否则无法再打开');
});

test('status label distinguishes auto-run off from plain manual tasks', () => {
  const ui = uiHelpers();
  // manualRunnable 由守护进程按 canManuallyRunTask 下发：自动运行关闭后为 true。
  assert.equal(ui.taskStatusLabel({ enabled: false, manualRunnable: true, trigger: { type: 'panelOpened' } }, null, false), '自动运行已关闭');
  assert.equal(ui.taskStatusLabel({ enabled: false, manualRunnable: true, schedule: { type: 'daily', time: '09:00' } }, null, false), '自动运行已关闭');
  assert.equal(ui.taskStatusLabel({ enabled: true, manualRunnable: false, trigger: { type: 'panelOpened' } }, null, false), '等待触发');
  assert.equal(ui.taskStatusLabel({ enabled: true, manualRunnable: true, trigger: { type: 'manual' } }, null, false), '手动运行');
});
