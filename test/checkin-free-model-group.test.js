'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { validateTask } = require('../scripts/automation.js');
const { selectAutomationModel, isFreeModelRequest, FREE_MODEL_REQUEST } = require('../scripts/automation-model.js');

const builtIn = JSON.parse(fs.readFileSync(path.join(__dirname, '../scripts/builtin/automations/keep-accounts-active.json'), 'utf8'));
const injectSource = fs.readFileSync(path.join(__dirname, '../scripts/inject.js'), 'utf8');
const daemonSource = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');

// 模型菜单桩：credits 对应客户端菜单里的积分倍率，undefined 表示没有徽标。
function freeModelHarness(models) {
  // 菜单里必须先有一个「当前已选」模型，否则无法确认切换前状态。
  const list = models.some((model) => model.id === 'original-model')
    ? models
    : [{ id: 'original-model', credits: 'x0.5' }].concat(models);
  let selected = 'original-model';
  let menuOpen = false;
  const storage = new Map([['cb-newtask:model:account', JSON.stringify({ id: selected })]]);
  const trigger = {
    innerText: 'Original',
    getBoundingClientRect: () => ({ width: 90, height: 25 }),
    click: () => { menuOpen = !menuOpen; },
  };
  const items = list.map((model) => {
    const classes = new Set();
    if (model.disabled) classes.add('cr-model-selector__item--disabled');
    const element = {
      __reactFiber$test: { return: null, get memoizedProps() { return {
        option: { id: model.id, name: model.name || model.id, credits: model.credits, disabled: model.disabled === true },
        isSelected: selected === model.id,
        onSelect() {
          selected = model.id;
          trigger.innerText = model.name || model.id;
          storage.set('cb-newtask:model:account', JSON.stringify({ id: model.id }));
          menuOpen = false;
        },
      }; } },
      classList: { contains: (name) => classes.has(name) },
      querySelector: () => (model.badge === undefined ? null : { textContent: model.badge }),
    };
    return element;
  });
  const document = {
    querySelector(selector) {
      if (selector === '.cr-model-selector__popover') return menuOpen ? {} : null;
      if (selector === 'button.conversation-list-tab-button.active') return { textContent: '新建任务', getAttribute: () => null };
      return null;
    },
    querySelectorAll(selector) {
      if (selector === 'button.cr-model-selector__trigger') return [trigger];
      if (selector === '.cr-model-selector__item') return menuOpen ? items : [];
      return [];
    },
  };
  const window = {
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) },
  };
  const run = (options) => vm.runInNewContext('(' + selectAutomationModel.toString() + ')(' + JSON.stringify(options) + ')', { document, window, setTimeout });
  return { run, state: () => ({ selected }) };
}

test('免费模型哨兵只匹配 auto:free 与 auto-free', () => {
  assert.equal(FREE_MODEL_REQUEST, 'auto:free');
  assert.equal(isFreeModelRequest('auto:free'), true);
  assert.equal(isFreeModelRequest('AUTO-FREE'), true);
  assert.equal(isFreeModelRequest('deepseek-v4.1-flash'), false);
  assert.equal(isFreeModelRequest(''), false);
  assert.equal(isFreeModelRequest(undefined), false);
});

test('auto:free 选中菜单里第一个免费模型并跳过付费与不可用项', async () => {
  const harness = freeModelHarness([
    { id: 'paid-fast', credits: 'x0.21' },
    { id: 'disabled-free', credits: 'x0', disabled: true },
    { id: 'free-first', credits: 'x0' },
    { id: 'free-second' },
  ]);
  const selection = await harness.run({ model: 'auto:free', accountUid: 'account' });
  assert.equal(selection.model, 'free-first');
  assert.equal(selection.freeModel.id, 'free-first');
  assert.equal(selection.freeModel.credits, 0);
  assert.equal(selection.previousModel, 'original-model');
  assert.equal(harness.state().selected, 'free-first');
});

test('没有徽标的模型按客户端口径视为免费，倍率文案也能解析', async () => {
  const badgeFree = freeModelHarness([{ id: 'badge-free', badge: '0 积分' }, { id: 'later' }]);
  assert.equal((await badgeFree.run({ model: 'auto:free', accountUid: 'account' })).model, 'badge-free');

  const allPaid = freeModelHarness([{ id: 'a', credits: 'x0.65' }, { id: 'b', credits: 'x1.20' }]);
  await assert.rejects(allPaid.run({ model: 'auto:free', accountUid: 'account' }), /没有可用的免费模型/);
  assert.equal(allPaid.state().selected, 'original-model');
});

test('分组名称校验限制长度与控制字符', () => {
  const base = { schemaVersion: 2, id: 'group-check', steps: [{ op: 'session.create', message: 'hi', model: 'auto:free', group: '每日签到' }] };
  assert.doesNotThrow(() => validateTask(base));
  for (const group of ['', '   ', 'x'.repeat(25), 'bad\u0007name', 42]) {
    assert.throws(() => validateTask({ ...base, steps: [{ op: 'session.create', message: 'hi', group }] }), /group/);
  }
  assert.throws(() => validateTask({ ...base, schemaVersion: 1, steps: [{ op: 'session.create', message: 'hi', group: '签到' }] }), /V2/);
});

test('prepare 只允许只读步骤，logic.catch 内部也不得夹带会话发送', () => {
  const task = (prepare) => ({ schemaVersion: 3, id: 'prepare-check', steps: [{ op: 'account.forEach', accounts: 'all', switch: true, prepare, steps: [] }] });
  assert.doesNotThrow(() => validateTask(task([
    { op: 'logic.catch', steps: [{ op: 'account.status', fields: ['activity.today'], saveAs: 'status' }], onError: [{ op: 'log.write', message: '读取失败' }] },
  ])));
  assert.throws(() => validateTask(task([{ op: 'session.create', message: 'hi' }])), /prepare 仅支持只读/);
  assert.throws(() => validateTask(task([
    { op: 'logic.catch', steps: [{ op: 'session.create', message: 'hi' }], onError: [] },
  ])), /prepare 仅支持只读/);
});

test('内置保活任务使用独立云端会话激活活跃，不切换账号也不发送消息', () => {
  validateTask(builtIn);
  assert.equal(builtIn.schemaVersion, 3);
  assert.ok(builtIn.revision >= 7);
  assert.deepEqual(builtIn.schedule, { type: 'daily', time: '09:00' });
  assert.ok(builtIn.trigger.types.includes('clientLoaded'));
  assert.ok(builtIn.trigger.types.includes('panelOpened'));
  const loop = builtIn.steps[0];
  assert.equal(loop.op, 'account.forEach');
  assert.equal(loop.switch, false);
  assert.equal(loop.condition, undefined, 'account.activate already checks today activity');
  const nested = loop.steps.flatMap((step) => step.steps || []);
  const activate = nested.find((step) => step.op === 'account.activate');
  assert.ok(activate, '缺少账号活跃激活步骤');
  assert.equal(nested.some((step) => step.op === 'session.create' || step.op === 'session.wait'), false);
  assert.equal(JSON.stringify(builtIn).includes('1+1='), false);
});

test('侧栏分组支持会话成员并暴露登记钩子', () => {
  // 存储清洗：sessions 必须逐项校验、去重并限量
  assert.match(injectSource, /var sessions = \[\];/);
  assert.match(injectSource, /sessions\.length < 500/);
  assert.match(injectSource, /sessions: sessions \}\);/, '分组对象未带上 sessions');
  // 过滤：分组视图要认会话 ID，未分组视图要排除已收录会话
  assert.match(injectSource, /function sgRowKeeps\(cwd, selection, id\)/);
  assert.match(injectSource, /selection\.ids && selection\.ids\.has\(key\)/);
  assert.match(injectSource, /selection\.unionIds && selection\.unionIds\.has\(key\)/);
  // 钩子：守护进程通过它在会话创建后登记归属
  assert.match(injectSource, /window\.__wbsSidebarGroups = \{/);
  assert.match(injectSource, /addSession: function \(name, sessionId\)/);
  assert.match(injectSource, /removeSessionFromGroup\(editingId/);
});

test('守护进程在会话回执后按 group 登记，失败不影响发送结果', () => {
  const at = daemonSource.indexOf("if (op === 'session.create' && detail.group) {");
  assert.ok(at > 0, '缺少 group 登记逻辑');
  const block = daemonSource.slice(at, at + 1200);
  assert.match(block, /__wbsSidebarGroups/);
  assert.match(block, /appendRunLog\('session:group:/);
  assert.match(block, /catch \(error\)/);
  // 登记发生在回执生成之后、返回之前
  assert.ok(daemonSource.indexOf('lastReceipt = {ok:true,accountUid') < at);
});
