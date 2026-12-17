'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { SCHEMA_VERSION, validateTask, executeTask, installBuiltinTask, readAutomations, writeAutomations } = require('../scripts/automation.js');
const { normalizeAutomationModelId, selectAutomationModel, verifyAutomationModel, restoreNewTaskModelPreference } = require('../scripts/automation-model.js');

const builtIn = JSON.parse(fs.readFileSync(path.join(__dirname, '../scripts/builtin/automations/keep-accounts-active.json'), 'utf8'));

// 会话步骤可能被 logic.catch 包一层，断言需要递归查找
function findStep(task, op) {
  const walk = (list) => {
    for (const step of list || []) {
      if (!step) continue;
      if (step.op === op) return step;
      const nested = walk(step.steps) || walk(step.onError) || walk(step.prepare);
      if (nested) return nested;
    }
    return null;
  };
  return walk(task.steps);
}

test('V2 session sends accept a model ID without changing the protocol version', async () => {
  assert.equal(SCHEMA_VERSION, 3);
  const seen = [];
  const task = validateTask({ schemaVersion: 2, id: 'choose-model', name: 'choose-model', variables: { model: 'deepseek-v4.1-flash' }, steps: [
    { op: 'session.create', message: 'hi', model: '{{vars.model}}' },
    { op: 'session.send', conversationId: 'c', message: 'again', model: 'deepseek-v4.1-flash' },
  ] });
  await executeTask(task, { sessionAction: async (op, detail) => { seen.push({ op, model: detail.model }); return { ok: true }; } });
  assert.deepEqual(seen, [
    { op: 'session.create', model: 'deepseek-v4.1-flash' },
    { op: 'session.send', model: 'deepseek-v4.1-flash' },
  ]);
  assert.equal(builtIn.schemaVersion, 3);
  assert.ok(builtIn.revision >= 7);
  assert.equal(findStep(builtIn, 'session.create'), null, 'keep-alive must not send fixed prompt messages');
  assert.equal(findStep(builtIn, 'session.wait'), null);
  assert.ok(findStep(builtIn, 'account.activate'), 'keep-alive activates via standalone cloud conversation');
  assert.equal(builtIn.steps[0].switch, false);
  assert.ok(builtIn.upgradeFromContentHashes.includes('704a50ef689f9b3e3def7a93ed15130d543f822cd582884a868a88001600d2d4'));
  assert.doesNotThrow(() => validateTask(builtIn));
});

test('the revised builtin upgrades only the unchanged installed task', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-model-builtin-'));
  const file = path.join(__dirname, '../scripts/builtin/automations/keep-accounts-active.json');
  try {
    // 显式重建 revision 1 的历史内容：只有这份内容未改动过，内置升级才允许覆盖，
    // 否则会把用户手改过的任务一起冲掉。其哈希必须命中 upgradeFromContentHashes。
    const old = {
      schemaVersion: 1,
      id: builtIn.id,
      name: '逐账号例行发送固定提示词消息',
      description: '依次切换所有账号，新建会话发送 1+1=，按会话回执等待回复完成，最后恢复开始时的账号。',
      variables: {},
      trigger: { type: 'manual', types: [], oncePerNavigation: true },
      schedule: { type: 'manual' },
      steps: [{
        op: 'account.forEach', accounts: 'all', switch: true, steps: [
          { op: 'logic.delay', ms: 1500 },
          { op: 'session.create', message: '1+1=', saveAs: 'receipt' },
          { op: 'session.wait', timeoutMs: 180000, receipt: '{{vars.receipt}}' },
        ],
      }],
      onSuccess: [{ op: 'notify.toast', level: 'success', message: '所有账号已按序处理完毕，已恢复开始时的账号' }],
      onFailure: [{ op: 'notify.toast', level: 'error', message: '存在账号未完成处理，已尝试恢复开始时的账号' }],
    };
    const oldFile = path.join(dir, 'old.json');
    fs.writeFileSync(oldFile, JSON.stringify(old));
    installBuiltinTask(dir, oldFile);
    const installed = readAutomations(dir);
    installed[0].enabled = false;
    writeAutomations(dir, installed);
    assert.equal(installBuiltinTask(dir, file).status, 'upgraded');
    const upgraded = readAutomations(dir)[0];
    assert.equal(upgraded.enabled, false);
    assert.equal(upgraded.schemaVersion, 3);
    assert.equal(findStep(upgraded, 'session.create'), null);
    assert.ok(findStep(upgraded, 'account.activate'));
    assert.equal(upgraded.steps[0].switch, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a mismatched marker hash still upgrades a known builtin release', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-model-marker-'));
  const file = path.join(__dirname, '../scripts/builtin/automations/keep-accounts-active.json');
  try {
    // 显式重建 1.5.x 出厂落盘的 revision 2 内容（Deepseek 模型 + 手动触发）。
    // 只有它的哈希命中历史链，才能证明「标记哈希错位」不再阻断升级。
    const shipped = {
      schemaVersion: 2,
      id: builtIn.id,
      revision: 2,
      name: '逐账号例行发送固定提示词消息',
      description: '依次切换所有账号，使用 Deepseek-V4.1-Flash 新建会话发送 1+1=，按会话回执等待回复完成，最后恢复开始时的账号。',
      variables: {},
      trigger: { type: 'manual', types: [], oncePerNavigation: true },
      schedule: { type: 'manual' },
      steps: [{
        op: 'account.forEach', accounts: 'all', switch: true, steps: [
          { op: 'logic.delay', ms: 1500 },
          { op: 'session.create', message: '1+1=', model: 'deepseek-v4.1-flash', saveAs: 'receipt' },
          { op: 'session.wait', timeoutMs: 180000, receipt: '{{vars.receipt}}' },
        ],
      }],
      onSuccess: [{ op: 'notify.toast', level: 'success', message: '所有账号已按序处理完毕，已恢复开始时的账号' }],
      onFailure: [{ op: 'notify.toast', level: 'error', message: '存在账号未完成处理，已尝试恢复开始时的账号' }],
    };
    const shippedFile = path.join(dir, 'v2.json');
    fs.writeFileSync(shippedFile, JSON.stringify(shipped));
    installBuiltinTask(dir, shippedFile);
    // 1.5.1 的升级标记登记了与落盘内容不一致的哈希，升级不能因此被永久跳过。
    const markerFile = path.join(dir, 'automation-builtins.json');
    const markers = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
    markers[shipped.id] = { managed: true, revision: 2, contentHash: '0'.repeat(64) };
    fs.writeFileSync(markerFile, JSON.stringify(markers));
    assert.equal(installBuiltinTask(dir, file).status, 'upgraded');
    const upgraded = readAutomations(dir)[0];
    assert.equal(upgraded.schemaVersion, 3);
    assert.equal(findStep(upgraded, 'session.create'), null);
    assert.ok(findStep(upgraded, 'account.activate'));
    assert.equal(JSON.parse(fs.readFileSync(markerFile, 'utf8'))[shipped.id].managed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('invalid or missing model IDs stop before session sending', async () => {
  for (const model of [42, '', '  ', 'x'.repeat(121), 'model\nother']) {
    assert.throws(() => validateTask({ schemaVersion: 2, id: 'bad', steps: [{ op: 'session.create', message: 'hi', model }] }), /model/);
  }
  assert.throws(() => validateTask({ schemaVersion: 1, id: 'old', steps: [{ op: 'session.create', message: 'hi', model: 'a' }] }), /V2/);
  assert.equal(normalizeAutomationModelId(' custom-local:Deepseek-V4 '), 'custom-local:Deepseek-V4');
  assert.throws(() => normalizeAutomationModelId(undefined), /model/);
  let sent = false;
  await assert.rejects(executeTask({ schemaVersion: 2, id: 'missing-model', steps: [{ op: 'session.create', message: 'hi', model: '{{vars.absent}}' }] }, {
    sessionAction: async () => { sent = true; return { ok: true }; },
  }), /model/);
  assert.equal(sent, false);
});

function rendererHarness(session, options = {}) {
  let selected = 'original-model';
  let coreModel = selected;
  let menuOpen = false;
  let selectedCalls = 0;
  const storage = new Map([['cb-newtask:model:account', JSON.stringify({ id: selected, reasoningEffort: 'high' })]]);
  const names = { 'original-model': 'Original', ...(options.models || { 'deepseek-v4.1-flash': 'Deepseek-V4.1-Flash' }) };
  const trigger = {
    innerText: names[selected],
    getBoundingClientRect: () => ({ width: 90, height: 25 }),
    click: () => { menuOpen = !menuOpen; },
  };
  const items = Object.keys(names).map(id => ({
    __reactFiber$test: { return: null, get memoizedProps() { return {
      option: { id, name: names[id] }, isSelected: selected === id,
      onSelect() {
        selectedCalls++;
        selected = id;
        trigger.innerText = names[id];
        storage.set('cb-newtask:model:account', JSON.stringify({ id, reasoningEffort: 'high' }));
        if (session && !(options.failCoreForTarget && id === 'deepseek-v4.1-flash')) coreModel = id;
        menuOpen = false;
      },
    }; } },
  }));
  const controller = {
    conversationId: 'conversation',
    sessionStore: { getState: () => ({ model: selected }) },
    config: { getConversation: () => ({ configManager: { model: coreModel } }) },
  };
  const document = {
    querySelector(selector) {
      if (selector === '.cr-model-selector__popover') return menuOpen ? {} : null;
      if (selector === '.cr-document[data-root-id]') return session ? { getAttribute: () => 'conversation' } : null;
      if (selector === 'button.conversation-list-tab-button.active') return session ? null : { textContent: '新建任务', getAttribute: () => null };
      return null;
    },
    querySelectorAll(selector) {
      if (selector === 'button.cr-model-selector__trigger') return [trigger];
      if (selector === '.cr-model-selector__item') return menuOpen ? items : [];
      return [];
    },
  };
  const window = {
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    __wbsWorkBuddyCompat: { findConversationControllers: () => session ? [controller] : [] },
  };
  const run = options => vm.runInNewContext('(' + selectAutomationModel.toString() + ')(' + JSON.stringify(options) + ')', { document, window, setTimeout });
  const verify = options => vm.runInNewContext('(' + verifyAutomationModel.toString() + ')(' + JSON.stringify(options) + ')', { document, window });
  const restore = selection => vm.runInNewContext('(' + restoreNewTaskModelPreference.toString() + ')(' + JSON.stringify(selection) + ')', { window });
  return { run, verify, restore, state: () => ({ selected, coreModel, menuOpen, selectedCalls, raw: storage.get('cb-newtask:model:account') }) };
}

test('renderer invokes the official model option handler and confirms the selection', async () => {
  const home = rendererHarness(false);
  const created = await home.run({ model: 'deepseek-v4.1-flash', accountUid: 'account' });
  assert.equal(created.previousModel, 'original-model');
  assert.equal(created.changed, true);
  assert.equal(home.state().selected, 'deepseek-v4.1-flash');
  assert.equal(home.state().selectedCalls, 1);
  assert.equal(home.state().menuOpen, false);
  assert.equal(home.verify({ model: 'deepseek-v4.1-flash', displayName: 'Deepseek-V4.1-Flash', accountUid: 'account' }), true);
  assert.equal(home.restore(created).restored, true);
  assert.equal(home.state().raw, created.previousRaw);

  const session = rendererHarness(true);
  const sent = await session.run({ model: 'deepseek-v4.1-flash', conversationId: 'conversation' });
  assert.equal(sent.previousModel, 'original-model');
  assert.equal(session.state().coreModel, 'deepseek-v4.1-flash');
  assert.equal(session.state().selectedCalls, 1);
  assert.equal(session.verify({ model: 'deepseek-v4.1-flash', displayName: 'Deepseek-V4.1-Flash', conversationId: 'conversation' }), true);
  await assert.rejects(session.run({ model: 'missing', conversationId: 'conversation' }), /未知模型/);
  assert.equal(session.state().selectedCalls, 1);
  assert.equal(session.state().menuOpen, false);
});

test('an unconfirmed core switch restores the previously selected model', async () => {
  const session = rendererHarness(true, { failCoreForTarget: true });
  await assert.rejects(session.run({ model: 'deepseek-v4.1-flash', conversationId: 'conversation' }), /模型切换未确认/);
  assert.equal(session.state().selected, 'original-model');
  assert.equal(session.state().coreModel, 'original-model');
  assert.equal(session.state().menuOpen, false);
});

test('bare custom model IDs resolve to the real ID for verification and preference restoration', async () => {
  for (const session of [false, true]) {
    const h = rendererHarness(session, { models: { 'custom-local:fixture': 'Fixture' } });
    const selection = await h.run({ model: 'fixture', ...(session ? { conversationId: 'conversation' } : { accountUid: 'account' }) });
    assert.equal(selection.model, 'custom-local:fixture');
    assert.equal(h.verify({ model: selection.model, ...(session ? { conversationId: 'conversation' } : { accountUid: 'account' }) }), true);
    if (!session) assert.equal(h.restore(selection).restored, true);
  }
});

test('exact model IDs take precedence and explicit custom IDs never select an official namesake', async () => {
  const h = rendererHarness(true, { models: { 'custom-local:fixture': 'Custom', fixture: 'Official' } });
  assert.equal((await h.run({ model: 'fixture', conversationId: 'conversation' })).model, 'fixture');
  assert.equal(h.state().selected, 'fixture');
  assert.equal((await h.run({ model: 'custom-local:fixture', conversationId: 'conversation' })).model, 'custom-local:fixture');
  assert.equal(h.verify({ model: 'fixture', conversationId: 'conversation' }), false, 'send guard must use the resolved full ID');
  const officialOnly = rendererHarness(true, { models: { fixture: 'Official' } });
  await assert.rejects(officialOnly.run({ model: 'custom-local:fixture', conversationId: 'conversation' }), /未知模型/);
  assert.equal(officialOnly.state().selectedCalls, 0);
});

test('daemon send guards and receipts use the resolved custom ID for new and existing sessions', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');
  const start = source.indexOf('  const sessionAction = async (op, detail) => {');
  const end = source.indexOf('  // Compatibility aliases', start);
  assert.ok(start > 0 && end > start);
  for (const op of ['session.create', 'session.send']) {
    let submitted = false;
    const confirmed = [];
    const ctx = {
      isCancelled: () => false, currentAccount: () => ({ uid: 'account' }),
      normalizeAutomationModelId, withInput: async fn => fn(),
      ensureAutomationNewTask: async () => {}, appendRunLog() {}, lastReceipt: null,
      readSession: async () => submitted ? { conversationId: 'conversation', userMessageId: 'sent' }
        : op === 'session.send' ? { conversationId: 'conversation', userMessageId: 'previous', busy: false } : null,
      selectAutomationModelById: async model => {
        assert.equal(model, 'fixture');
        return { model: 'custom-local:fixture', changed: true, displayName: 'Fixture' };
      },
      confirmAutomationModel: async model => {
        assert.equal(model, 'custom-local:fixture'); confirmed.push(model);
      },
      acSendPhrase: async (_message, options) => {
        await options.guard(); options.beforeSubmit(); submitted = true;
      },
      readAutomationAgentSurface: async () => ({ newTaskReady: false }),
      restoreAutomationNewTaskPreference: async selection => {
        assert.equal(selection.model, 'custom-local:fixture'); return { restored: true };
      },
      Date,
    };
    vm.runInNewContext(source.slice(start, end) + '\nglobalThis.sessionAction = sessionAction;', ctx);
    const receipt = await ctx.sessionAction(op, { model: 'fixture', message: 'fixture', conversationId: 'conversation' });
    assert.equal(receipt.model, 'custom-local:fixture');
    assert.equal(receipt.userMessageId, 'sent');
    assert.equal(confirmed.length, op === 'session.create' ? 2 : 1);
  }
});

test('daemon selects and checks the model before sending, and ships the renderer helper', () => {
  const daemon = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');
  const selectAt = daemon.indexOf('modelSelection = await withInput(() => selectAutomationModelById(');
  const sendAt = daemon.indexOf("await withInput(() => acSendPhrase(String(detail.message || '')");
  assert.ok(selectAt > 0 && sendAt > selectAt);
  assert.match(daemon, /if \(modelId && !sendSubmitted\) await confirmAutomationModel\(modelId/);
  assert.match(daemon, /restoreAutomationNewTaskPreference\(modelSelection\)/);
  assert.match(daemon, /selected && selected\.conversationId \? \{ conversationId: selected\.conversationId, accountUid \}/);
  assert.match(daemon, /const DAEMON_VERSION = '\d+\.\d+\.\d+'/);
  const staging = fs.readFileSync(path.join(__dirname, '../scripts/build-mac-dmg.sh'), 'utf8');
  assert.match(staging, /automation-model\.js/);
});
