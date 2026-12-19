'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const daemonSource = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');
const start = daemonSource.indexOf('async function importSessionArchives(');
const end = daemonSource.indexOf('// Session-copy fingerprint cache', start);
assert.ok(start > 0 && end > start, 'importSessionArchives block not found');

function importHarness(options = {}) {
  const calls = [];
  const inserted = [];
  const ctx = vm.createContext({
    PROFILE: { kind: options.kind || 'workbuddy', dataRoot: '/tmp/wb-import' },
    DATA_DIR: '/tmp/workdaddy-import',
    crypto,
    codeBuddyFiles: null,
    MAX_SESSION_EXPORT_SESSIONS: 10000,
    currentAccount: () => ({ uid: options.currentUid === undefined ? 'one' : options.currentUid }),
    sharedSessionPoolEnabled: () => options.poolOn === true,
    isValidSessionId: () => true,
    validImportedSessionUid: (value) => {
      const uid = String(value || '').trim();
      if (!uid) throw new Error('会话归档缺少有效的账号归属');
      return uid;
    },
    restoreSessionArchiveFiles: async () => {},
    restoreStagedSessionArchiveFiles: async () => {},
    insertCopiedSession: async (record, uid, id) => { inserted.push({ id, uid, record }); },
    deleteSessionFiles: () => {},
    summarizeSessionImportErrors: (errors) => errors,
    refreshWorkBuddySessionList: async (uid, reason) => {
      calls.push([uid, reason]);
      if (options.refreshError) throw options.refreshError;
      return true;
    },
  });
  vm.runInContext(daemonSource.slice(start, end), ctx);
  return { ctx, calls, inserted };
}

function payload(ownerUid) {
  return { sessions: [{ record: { id: 'old-session', user_id: ownerUid }, files: [] }] };
}

test('importing into the current WorkBuddy account refreshes the official session list', async () => {
  const h = importHarness();
  const result = await h.ctx.importSessionArchives(payload('one'), '');
  assert.equal(result.imported.length, 1);
  assert.equal(result.imported[0].uid, 'one');
  assert.deepEqual(h.calls, [['one', 'sessions-import']], 'ensureList refresh must run after rows are committed');
  assert.equal(h.inserted.length, 1);
});

test('importing sessions for another account skips the current account refresh', async () => {
  const h = importHarness();
  const result = await h.ctx.importSessionArchives(payload('other'), '');
  assert.equal(result.imported[0].uid, 'other');
  assert.deepEqual(h.calls, [], 'other accounts will load the rows after switching and reloading');

  const targeted = importHarness();
  await targeted.ctx.importSessionArchives(payload('one'), 'two');
  assert.equal(targeted.inserted[0].uid, 'two');
  assert.deepEqual(targeted.calls, [], 'explicit target account is not the signed-in account');
});

test('shared pool imports always land on the current account and refresh its list', async () => {
  const h = importHarness({ poolOn: true });
  const result = await h.ctx.importSessionArchives(payload('other'), '');
  assert.equal(result.imported[0].uid, 'one');
  assert.deepEqual(h.calls, [['one', 'sessions-import']]);
});

test('a renderer refresh failure never fails the completed import', async () => {
  const h = importHarness({ refreshError: new Error('renderer disconnected') });
  const result = await h.ctx.importSessionArchives(payload('one'), '');
  assert.equal(result.imported.length, 1);
  assert.equal(result.failed, 0);
  assert.deepEqual(h.calls, [['one', 'sessions-import']]);
});
