'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../scripts/inject.js'), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));

function loadSessionsHarness() {
  const requests = [];
  const list = { innerHTML: 'existing rows', scrollTop: 12 };
  let renders = 0;
  const ctx = vm.createContext({
    alive: true,
    body: { scrollTop: 30 },
    sessionsPane: { classList: { contains: () => true }, querySelector: () => list },
    sessionsState: { range: 'all', list: [{ id: 'old' }], selected: {}, wsExpanded: { workspace: 8 }, batchMode: false },
    api(url) { return new Promise((resolve, reject) => requests.push({ url, resolve, reject })); },
    renderSessions() { renders++; list.innerHTML = 'rendered'; },
    updateSessCount() {}, setSessBatchBar() {}, esc: text => text,
  });
  const start = source.indexOf('    function loadSessions(options) {');
  const end = source.indexOf('    function loadAutomationSyncSetting()', start);
  assert.ok(start > 0 && end > start);
  vm.runInContext(source.slice(start, end), ctx);
  return { ctx, requests, list, renders: () => renders };
}

test('changing the time filter keeps existing rows visible until the response arrives', async () => {
  const h = loadSessionsHarness();
  const run = h.ctx.loadSessions({ preserve: true });
  assert.equal(h.list.innerHTML, 'existing rows', 'no loading placeholder flash while refetching');
  assert.equal(h.requests.length, 1);
  h.requests[0].resolve({ sessions: [{ id: 'new-filter' }], totalBytes: 1 });
  await run;
  assert.equal(h.list.innerHTML, 'rendered');
  assert.equal(h.ctx.sessionsState.list[0].id, 'new-filter');
});

test('time filter dropdown exposes all ranges and requests the list while preserving visible rows', () => {
  for (const value of ['all', 'today', '7d', '30d']) {
    assert.ok(source.includes('<option value="' + value + '"'), 'missing time range option: ' + value);
  }
  const handler = source.slice(source.indexOf('      // 时间筛选：Select 下拉'), source.indexOf('      var viewSeg =', source.indexOf('      // 时间筛选：Select 下拉')));
  assert.ok(handler.length > 0, 'missing time filter select handler');
  assert.ok(handler.includes('loadSessions({ preserve: true })'), 'range select must preserve the current list while loading');
  assert.ok(!/loadSessions\(\)/.test(handler), 'range select must not trigger the loading placeholder path');
});
