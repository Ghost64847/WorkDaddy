'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../scripts/inject.js'), 'utf8');

function section(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `missing section: ${startMarker}`);
  return source.slice(start, end);
}

function harness() {
  const requests = [], toasts = [], nodes = {};
  const classes = new Set(), attrs = {};
  const ok = {
    textContent: '确定', disabled: false, onclick: null,
    classList: {
      add: name => classes.add(name),
      remove: name => classes.delete(name),
      contains: name => classes.has(name),
    },
    setAttribute: (name, value) => { attrs[name] = String(value); },
    getAttribute: name => attrs[name] || null,
    removeAttribute: name => { delete attrs[name]; },
  };
  nodes['#wbs-sess-modal-ok'] = ok;
  nodes['#wbs-sess-modal-title'] = { textContent: '' };
  nodes['#wbs-sess-modal-cancel'] = { focus() {} };
  nodes['#wbs-sess-modal'] = { style: { display: 'none' } };
  const previewEl = { textContent: '' };
  let bodyHtml = '', targetSelect = null;
  const body = {
    get innerHTML() { return bodyHtml; },
    set innerHTML(value) {
      bodyHtml = String(value);
      targetSelect = /id="wbs-sess-target"/.test(bodyHtml) ? { value: '' } : null;
    },
    textContent: '',
    querySelector(selector) {
      if (selector === '#wbs-sess-target') return targetSelect;
      if (selector === '#wbs-sess-archive-preview') return previewEl;
      return null;
    },
    querySelectorAll() { return []; },
  };
  nodes['#wbs-sess-modal-body'] = body;
  let loadSessionsCount = 0;
  const sessionsState = { list: [{ id: 's1', user_id: 'owner' }], selected: {}, wsExpanded: {} };
  const ctx = vm.createContext({
    sessionsPane: { querySelector: selector => nodes[selector] || null },
    sessionsState, root: {}, document: { title: '' },
    toast(msg, isError) { toasts.push({ msg, isError }); },
    loadSessions() { loadSessionsCount += 1; },
    esc: value => String(value),
    escAttr: value => String(value),
    sessionCopySummaryText: () => '已同步 1 个会话',
    sessionCopySizeText: () => '1 KB',
    api(route, options) {
      return new Promise((resolve, reject) => requests.push({ route, options, resolve, reject }));
    },
  });
  vm.runInContext(
    section('    function openCopyModal(ids)', '    function showSessModal(show)') + '\n' +
    section('    function showSessModal(show)', '    // ===== 模型 pane'),
    ctx
  );
  return {
    ctx, requests, toasts, nodes, ok, body, sessionsState,
    get loadSessionsCount() { return loadSessionsCount; },
    get target() { return targetSelect; },
  };
}

const flush = async () => {
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
};

const accountsPayload = {
  accounts: [{ uid: 'target', nickname: 'Target Account' }],
  current: { uid: 'owner' },
};

test('sync dialog resets shared confirm button after a previous delete and guards against duplicate submits', async () => {
  const h = harness();
  h.ctx.openDeleteModal(['s1']);
  h.requests[0].resolve({ previewToken: 'range-token', total: 1, accounts: 1 });
  await flush();
  h.ok.onclick();
  assert.equal(h.requests.length, 2);
  h.requests[1].resolve({ deleted: 1 });
  await flush();
  assert.equal(h.nodes['#wbs-sess-modal'].style.display, 'none');
  assert.equal(h.ok.classList.contains('is-loading'), false);
  assert.equal(h.ok.getAttribute('aria-busy'), null);
  assert.equal(h.ok.disabled, false);

  h.ctx.openCopyModal(['s1']);
  assert.equal(h.ok.textContent, '确定');
  assert.equal(h.ok.disabled, false);
  assert.equal(h.ok.classList.contains('is-loading'), false);
  assert.equal(h.ok.getAttribute('aria-busy'), null);
  assert.equal(h.ok.onclick, null);

  h.requests[2].resolve(accountsPayload);
  await flush();
  assert.equal(h.nodes['#wbs-sess-modal'].style.display, '');
  assert.match(h.body.innerHTML, /id="wbs-sess-target"/);
  assert.equal(h.ok.classList.contains('is-loading'), false);
  assert.equal(h.ok.getAttribute('aria-busy'), null);
  assert.equal(h.ok.disabled, false);

  h.target.value = 'target';
  h.ok.onclick();
  h.ok.onclick();
  assert.equal(h.requests.length, 4, 'duplicate confirm clicks must be ignored');
  assert.equal(h.requests[3].route, '/api/sessions/copy');
  assert.equal(h.ok.disabled, true);
  assert.equal(h.ok.classList.contains('is-loading'), true);
  assert.equal(h.ok.getAttribute('aria-busy'), 'true');

  h.requests[3].resolve({ copied: 1 });
  await flush();
  assert.equal(h.nodes['#wbs-sess-modal'].style.display, 'none');
  assert.equal(h.ok.classList.contains('is-loading'), false);
  assert.equal(h.ok.getAttribute('aria-busy'), null);
  assert.equal(h.ok.disabled, false);
  assert.equal(h.ok.onclick, null);
  assert.equal(h.loadSessionsCount, 2, 'delete and copy each refresh the session list');
});

test('stale archive preview cannot leave the sync dialog spinning and disabled', async () => {
  const h = harness();
  h.ctx.openArchiveInactiveModal();
  assert.equal(h.requests[0].route, '/api/sessions/archive-inactive');
  h.ctx.showSessModal(false);

  h.ctx.openDeleteModal(['s1']);
  h.requests[1].resolve({ previewToken: 'range-token', total: 1, accounts: 1 });
  await flush();
  h.ok.onclick();
  assert.equal(h.requests.length, 3);
  h.requests[2].resolve({ deleted: 1 });
  await flush();

  h.ctx.openCopyModal(['s1']);
  h.requests[3].resolve(accountsPayload);
  await flush();
  h.requests[0].resolve({ count: 0, bytes: 0 });
  await flush();

  assert.equal(h.nodes['#wbs-sess-modal'].style.display, '');
  assert.equal(h.ok.classList.contains('is-loading'), false);
  assert.equal(h.ok.getAttribute('aria-busy'), null);
  assert.equal(h.ok.disabled, false);
  assert.equal(typeof h.ok.onclick, 'function');
  h.target.value = 'target';
  h.ok.onclick();
  assert.equal(h.requests.length, 5);
  assert.equal(h.requests[4].route, '/api/sessions/copy');
});

test('copy failure restores the confirm button and keeps the dialog open', async () => {
  const h = harness();
  h.ctx.openCopyModal(['s1']);
  h.requests[0].resolve(accountsPayload);
  await flush();
  h.target.value = 'target';
  h.ok.onclick();
  assert.equal(h.requests.length, 2);
  h.requests[1].reject(new Error('disk full'));
  await flush();
  assert.equal(h.nodes['#wbs-sess-modal'].style.display, '');
  assert.equal(h.ok.disabled, false);
  assert.equal(h.ok.classList.contains('is-loading'), false);
  assert.equal(h.ok.getAttribute('aria-busy'), null);
  assert.ok(h.toasts.some(item => /同步失败/.test(item.msg) && item.isError));
});

test('archive success clears loading state on the shared confirm button', async () => {
  const h = harness();
  h.ctx.openArchiveInactiveModal();
  h.requests[0].resolve({ count: 2, bytes: 2048 });
  await flush();
  assert.equal(h.ok.disabled, false);
  h.ok.onclick();
  assert.equal(h.requests.length, 2);
  assert.equal(h.ok.classList.contains('is-loading'), true);
  assert.equal(h.ok.getAttribute('aria-busy'), 'true');
  h.requests[1].resolve({ archived: 2 });
  await flush();
  assert.equal(h.nodes['#wbs-sess-modal'].style.display, 'none');
  assert.equal(h.ok.classList.contains('is-loading'), false);
  assert.equal(h.ok.getAttribute('aria-busy'), null);
  assert.equal(h.ok.disabled, false);
});

test('stale account responses cannot overwrite or reopen a newer dialog', async () => {
  const h = harness();
  h.ctx.openCopyModal(['s1']);
  h.ctx.showSessModal(false);
  h.ctx.openCopyModal(['s1']);
  h.requests[1].resolve(accountsPayload);
  await flush();
  h.requests[0].resolve({ accounts: [{ uid: 'stale', nickname: 'Stale Account' }], current: { uid: 'owner' } });
  await flush();
  assert.equal(h.nodes['#wbs-sess-modal'].style.display, '');
  assert.match(h.body.innerHTML, /Target Account/);
  assert.doesNotMatch(h.body.innerHTML, /Stale Account/);
});
