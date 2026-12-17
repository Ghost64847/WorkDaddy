'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../scripts/inject.js'), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));

function harness() {
  const requests = [];
  const classes = new Set();
  const attrs = {};
  const preview = { textContent: '' };
  const radios = [30, 60, 90, 180].map(value => {
    const listeners = {};
    return {
      value: String(value), checked: value === 90,
      addEventListener(type, fn) { listeners[type] = fn; },
      on(type) { return listeners[type]; },
    };
  });
  const body = {
    innerHTML: '',
    querySelector(selector) { return selector === '#wbs-sess-archive-preview' ? preview : null; },
    querySelectorAll(selector) { return selector === 'input[name="wbs-archive-days"]' ? radios : []; },
  };
  const makeNode = () => ({
    textContent: '', disabled: false, onclick: null, focus() {},
    classList: { add: n => classes.add(n), remove: n => classes.delete(n), contains: n => classes.has(n) },
    setAttribute: (n, v) => { attrs[n] = String(v); }, removeAttribute: n => { delete attrs[n]; },
  });
  const nodes = {
    '#wbs-sess-modal-title': makeNode(), '#wbs-sess-modal-body': body,
    '#wbs-sess-modal-ok': makeNode(), '#wbs-sess-modal-cancel': makeNode(),
  };
  const ctx = vm.createContext({
    sessionsPane: { querySelector: id => nodes[id] },
    sessionsState: { uid: undefined, modalSeq: 0 },
    root: {}, toast() {}, loadSessions() {}, showSessModal(show) { ctx.open = show; },
    sessionCopySizeText: v => String(v) + ' B',
    api(route, options) { return new Promise((resolve, reject) => requests.push({ route, options, resolve, reject })); },
  });
  const start = source.indexOf('    function openArchiveInactiveModal() {');
  const end = source.indexOf('    function showSessModal(show)', start);
  vm.runInContext(source.slice(start, end), ctx);
  return { ctx, requests, preview, radios, ok: nodes['#wbs-sess-modal-ok'] };
}

test('switching archive day options updates the preview line once without flashing a loading message', async () => {
  const h = harness();
  h.ctx.openArchiveInactiveModal();
  assert.equal(h.requests.length, 1);
  h.requests[0].resolve({ count: 0, bytes: 0 });
  await flush();
  assert.equal(h.preview.textContent, '没有符合条件的会话');
  for (const value of [30, 60, 90, 180]) {
    const radio = h.radios.find(item => Number(item.value) === value);
    radio.checked = true;
    radio.on('change')();
    assert.equal(h.preview.textContent, '没有符合条件的会话', 'clicking a day option must not reset the preview line to a loading text');
    const request = h.requests[h.requests.length - 1];
    request.resolve({ count: 0, bytes: 0 });
    await flush();
  }
});
