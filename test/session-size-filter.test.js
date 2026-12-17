'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, '../scripts/inject.js'), 'utf8');
const section = (start, end) => source.includes(start) ? source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start))) : '';
function harness() {
  const controls = {};
  const control = id => controls[id] ||= { innerHTML: '', textContent: '', style: {}, disabled: false, addEventListener(type, callback) { this[type] = callback; }, querySelectorAll: () => [] };
  const ctx = vm.createContext({
    CAPS: {},
    PROFILE_ID: 'workbuddy-cn',
    localStorage: { getItem: () => null, setItem() {} },
    sessionsState: { list: [{ id: 'small', totalBytes: 10 * 1024 ** 2, title: 'small' }, { id: 'large', totalBytes: 100 * 1024 ** 2 + 1, title: '<unsafe>', is_playground: 1 }, { id: 'unknown', totalBytes: null }], selected: {}, wsExpanded: {}, totalBytes: 2 * 1024 ** 3, minBytes: 10 * 1024 ** 2 },
    sessionsPane: { querySelector: id => id === '#wbs-sess-export-progress' ? null : control(id), querySelectorAll: () => [] },
    sessState: { themeTakeover: true }, syncSessionModule() {},
    esc: value => String(value).replace(/</g, '&lt;'), escAttr: String,
    updateAutoCopyAllButton() {}, isTaskSessionRecordUI: s => !!s.is_playground,
    fmtHumanTime: () => 'now', shortWs: String, SESS_WS_INIT: 5,
  });
  vm.runInContext([
    section('    function filteredSessions()', '    // 按空间分组渲染'),
    section('    function sessionCopyAccountLabel(', '    function renderSessionCopyProgress('),
    section('    function renderSessions()', '    function updateAutoCopyAllButton()'),
    section('    function bindSessEvents(', '    function updateSessCount()'),
    section('    function updateSessCount()', '    // 人性化时间'),
    section('    function wireSessionsPane()', '    function selectedSessIds()'),
    section('    function selectedSessIds()', '    function showSessModal('),
    section('    function sessionCopySizeText(', '    function showSessionCopyDetails('),
  ].join('\n'), ctx);
  return { ctx, control };
}
test('size filter excludes exact thresholds and unknown sizes; select-all operates only on matches', () => {
  const { ctx, control } = harness();
  assert.deepEqual(Array.from(ctx.filteredSessions(), s => s.id), ['large']);
  ctx.wireSessionsPane(); control('#wbs-sess-check-all').click();
  assert.deepEqual(Array.from(ctx.selectedSessIds()), ['large']);
  assert.match(control('#wbs-sess-count').innerHTML, /共 <strong>1<\/strong> 个会话/);
  assert.match(control('#wbs-sess-list').innerHTML, /wbs-sess-size.*100\.0 MB/);
  assert.doesNotMatch(control('#wbs-sess-list').innerHTML, /<unsafe>|small/);
  ctx.sessionsState.batchMode = false;
  const select = control('#wbs-sess-size-select');
  select.value = '0';
  select.change();
  assert.match(control('#wbs-sess-count').innerHTML, /总大小 <strong>2\.0 GB<\/strong>/);
  assert.equal(ctx.filteredSessions().length, 3);
  assert.equal(ctx.selectedSessIds().length, 0);
  ctx.sessionsState.minBytes = 500 * 1024 ** 2; ctx.renderSessions();
  assert.match(control('#wbs-sess-list').innerHTML, /当前筛选下没有会话/);
});

test('batch mode is the only switch that renders session checkboxes', () => {
  const { ctx, control } = harness();
  ctx.sessionsState.minBytes = 0;
  ctx.sessionsState.list = [{ id: 'one', cwd: '/repo', title: 'one', totalBytes: 1 }];
  ctx.sessionsState.batchMode = true;
  ctx.renderSessions();
  assert.match(control('#wbs-sess-list').innerHTML, /wbs-sess-check/);
  assert.match(control('#wbs-sess-list').innerHTML, /wbs-ws-check/);
  ctx.sessionsState.batchMode = false;
  ctx.renderSessions();
  assert.doesNotMatch(control('#wbs-sess-list').innerHTML, /wbs-sess-check|wbs-ws-check/);
});

test('task group exposes its own auto-sync switch', () => {
  const { ctx, control } = harness();
  ctx.sessionsState.minBytes = 0;
  ctx.sessionsState.uid = 'account-a';
  ctx.sessionsState.list = [{ id: 'task-1', title: '临时任务', is_playground: 1, totalBytes: 1, user_id: 'account-a' }];
  ctx.renderSessions();
  const html = control('#wbs-sess-list').innerHTML;
  assert.match(html, /wbs-sess-tasks/);
  assert.match(html, /data-auto-kind="workspace" data-auto-key="__TASKS__"/);
});

test('all-accounts view labels same-named workspaces with their account', () => {
  const { ctx, control } = harness();
  ctx.sessionsState.uid = '';
  ctx.sessionsState.minBytes = 0;
  ctx.sessionsState.accounts = [
    { uid: 'account-a', nickname: '账号甲' },
    { uid: 'account-b', nickname: '账号乙' },
  ];
  ctx.sessionsState.list = [
    { id: 'a1', cwd: '/repo', title: 'a', totalBytes: 1, user_id: 'account-a' },
    { id: 'b1', cwd: '/repo', title: 'b', totalBytes: 1, user_id: 'account-b' },
  ];
  ctx.renderSessions();
  const html = control('#wbs-sess-list').innerHTML;
  assert.equal((html.match(/class="wbs-sess-group"/g) || []).length, 2);
  assert.match(html, /账号甲/);
  assert.match(html, /账号乙/);
});

test('session summary formats large counts and emphasizes numeric values', () => {
  const { ctx, control } = harness();
  ctx.sessionsState.list = Array.from({ length: 1111 }, (_, index) => ({ id: String(index), totalBytes: 0 }));
  ctx.sessionsState.minBytes = 0;
  ctx.updateSessionSummary(control('#wbs-sess-count'));
  assert.match(control('#wbs-sess-count').innerHTML, /共 <strong>1,111<\/strong> 个会话/);
  assert.match(control('#wbs-sess-count').innerHTML, /总大小 <strong>2\.0 GB<\/strong>/);
});

test('expanded session groups can collapse back to the default row count', () => {
  const { ctx, control } = harness();
  ctx.SESS_WS_INIT = 2;
  ctx.sessionsState.minBytes = 0;
  ctx.sessionsState.list = Array.from({ length: 5 }, (_, index) => ({ id: String(index), cwd: '/repo', title: 'session ' + index, totalBytes: 1 }));
  ctx.renderSessions();
  const list = control('#wbs-sess-list');
  assert.match(list.innerHTML, />展开<\/button>/);
  assert.doesNotMatch(list.innerHTML, /展开 .*条/);
  assert.equal((list.innerHTML.match(/class="wbs-sess-row"/g) || []).length, 2);
  const button = action => ({ getAttribute: name => name === 'data-ws' ? '::/repo' : name === 'data-action' ? action : null });
  list.onclick({ target: { closest: selector => selector === '.wbs-sess-more' ? button('expand') : null } });
  assert.equal((list.innerHTML.match(/class="wbs-sess-row"/g) || []).length, 5);
  assert.match(list.innerHTML, /收起/);
  assert.doesNotMatch(list.innerHTML, />展开<\/button>/);
  list.onclick({ target: { closest: selector => selector === '.wbs-sess-more' ? button('collapse') : null } });
  assert.match(list.innerHTML, />展开<\/button>/);
  assert.doesNotMatch(list.innerHTML, /收起/);
  assert.equal((list.innerHTML.match(/class="wbs-sess-row"/g) || []).length, 2);
});

test('task session group expands all rows before showing collapse', () => {
  const { ctx, control } = harness();
  ctx.SESS_WS_INIT = 2;
  ctx.sessionsState.minBytes = 0;
  ctx.sessionsState.list = Array.from({ length: 4 }, (_, index) => ({ id: String(index), title: 'task ' + index, totalBytes: 1, is_playground: 1 }));
  ctx.renderSessions();
  const list = control('#wbs-sess-list');
  const button = action => ({ getAttribute: name => name === 'data-ws' ? '__TASKS__' : name === 'data-action' ? action : null });
  assert.match(list.innerHTML, />展开<\/button>/);
  assert.doesNotMatch(list.innerHTML, /收起/);
  list.onclick({ target: { closest: selector => selector === '.wbs-sess-more' ? button('expand') : null } });
  assert.equal((list.innerHTML.match(/class="wbs-sess-row"/g) || []).length, 4);
  assert.match(list.innerHTML, /收起/);
  assert.doesNotMatch(list.innerHTML, />展开<\/button>/);
});

test('session account selector follows the fixed account order', () => {
  const start = source.indexOf('    function sortSessionAccounts(');
  const end = source.indexOf('    function loadSessionAccounts()', start);
  assert.ok(start >= 0 && end > start, 'missing session account ordering helper');
  const ctx = vm.createContext({});
  vm.runInContext(source.slice(start, end), ctx);
  const ordered = ctx.sortSessionAccounts([
    { uid: 'late', sort: 2 }, { uid: 'first', sort: 1 }, { uid: 'new', sort: 0 },
  ], { mode: 'fixed' });
  assert.deepEqual(Array.from(ordered, account => account.uid), ['first', 'late', 'new']);
});

test('session account selector follows the account page credit-expiry order', () => {
  const start = source.indexOf('    function sortSessionAccounts(');
  const end = source.indexOf('    function loadSessionAccounts()', start);
  assert.ok(start >= 0 && end > start, 'missing session account ordering helper');
  const ctx = vm.createContext({ isFinite });
  vm.runInContext(source.slice(start, end), ctx);
  const ordered = ctx.sortSessionAccounts([
    { uid: 'later', creditSegments: [{ remaining: 2, expiresAt: 300 }] },
    { uid: 'first', creditSegments: [{ remaining: 1, expiresAt: 100 }] },
    { uid: 'spent', creditSegments: [{ remaining: 0, expiresAt: 50 }] },
    { uid: 'middle', creditSegments: [{ remaining: 3, expiresAt: 200 }] },
  ], { mode: 'expiry' });
  assert.deepEqual(Array.from(ordered, account => account.uid), ['first', 'middle', 'later', 'spent']);
});

test('time-descending view sorts globally newest first and paginates large session lists', () => {
  const { ctx, control } = harness();
  ctx.sessionsState.minBytes = 0;
  ctx.sessionsState.sortMode = 'time';
  ctx.sessionsState.list = Array.from({ length: 120 }, (_, index) => ({
    id: 'session-' + index, cwd: '/repo', title: 'session-' + index,
    totalBytes: 1, last_activity_at: 1000 + index,
  })).reverse();
  ctx.renderSessions();
  const list = control('#wbs-sess-list');
  const firstRows = list.innerHTML.match(/class="wbs-sess-row/g) || [];
  assert.equal(firstRows.length, 100, 'flat view renders the first page only');
  assert.ok(list.innerHTML.indexOf('session-119') < list.innerHTML.indexOf('session-118'));
  assert.match(list.innerHTML, /data-action="more-flat"/);
  list.onclick({ target: { closest: selector => selector === '.wbs-sess-more' ? {
    getAttribute: name => name === 'data-action' ? 'more-flat' : null,
  } : null } });
  assert.equal((list.innerHTML.match(/class="wbs-sess-row/g) || []).length, 120);
});

test('time view exposes a clickable ascending/descending order toggle', () => {
  const { ctx, control } = harness();
  ctx.sessionsState.minBytes = 0;
  ctx.sessionsState.sortMode = 'time';
  ctx.sessionsState.list = [
    { id: 'older', cwd: '/repo', title: 'older', totalBytes: 1, last_activity_at: 1000 },
    { id: 'newer', cwd: '/repo', title: 'newer', totalBytes: 1, last_activity_at: 2000 },
  ];
  ctx.renderSessions();
  const list = control('#wbs-sess-list');
  const toggle = { getAttribute: name => name === 'data-action' ? 'toggle-time-order' : null };
  assert.match(list.innerHTML, /data-action="toggle-time-order"/);
  assert.match(list.innerHTML, /wbs-sess-group-type">按时间</);
  assert.match(list.innerHTML, /wbs-sess-sort-label">正序</);
  assert.ok(list.innerHTML.indexOf('newer') < list.innerHTML.indexOf('older'));
  list.onclick({ target: { closest: selector => selector === '[data-action="toggle-time-order"]' ? toggle : null } });
  assert.equal(ctx.sessionsState.sortOrder, 'asc');
  assert.match(list.innerHTML, /wbs-sess-sort-label">倒序</);
  assert.ok(list.innerHTML.indexOf('older') < list.innerHTML.indexOf('newer'));
  list.onclick({ target: { closest: selector => selector === '[data-action="toggle-time-order"]' ? toggle : null } });
  assert.equal(ctx.sessionsState.sortOrder, 'desc');
  assert.ok(list.innerHTML.indexOf('newer') < list.innerHTML.indexOf('older'));
});

test('archived view marks rows, hides sync controls and reports archived totals', () => {
  const { ctx, control } = harness();
  ctx.sessionsState.minBytes = 0;
  ctx.sessionsState.archivedView = true;
  ctx.sessionsState.totalBytes = 2048;
  ctx.sessionsState.list = [{ id: 'old', title: 'Old session', totalBytes: 2048, last_activity_at: 1, archivedAt: 2, cwd: '/repo' }];
  ctx.renderSessions();
  const list = control('#wbs-sess-list');
  assert.match(list.innerHTML, /wbs-sess-archived-badge">已归档/);
  assert.doesNotMatch(list.innerHTML, /wbs-sess-sync|wbs-sess-auto/);
  const summary = control('#wbs-sess-count').innerHTML;
  assert.match(summary, /已归档 <strong>1<\/strong> 个会话/);
  assert.match(summary, /总大小 <strong>2\.0 KB<\/strong>/);
});
