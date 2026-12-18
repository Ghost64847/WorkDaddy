'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createSessionDb } = require('../scripts/session-db.js');
const lib = require('../scripts/lib.js');

const daemonSource = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-delete-cascade-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function fixture(t) {
  const root = tempDir(t);
  const db = createSessionDb({ dbPath: path.join(root, 'sessions.db') });
  await db.run('CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, deleted_at INTEGER, updated_at INTEGER, is_background_automation INTEGER DEFAULT 0)');
  const lineage = lib.ensureAutoCopySession(root, 'one', 'a');
  lib.addAutoCopySessionMember(root, lineage, 'two', 'b');
  lib.addAutoCopySessionMember(root, lineage, 'three', 'c');
  for (const [id, uid, deletedAt] of [['a', 'one', 100], ['b', 'two', null], ['c', 'three', null]]) {
    await db.run('INSERT INTO sessions (id, user_id, deleted_at, updated_at) VALUES (?, ?, ?, 200)', [id, uid, deletedAt]);
  }
  const removedFiles = [];
  const ctx = vm.createContext({
    DATA_DIR: root,
    PROFILE: { kind: 'workbuddy', dataRoot: root },
    codeBuddyFiles: null,
    log() {},
    fs, path,
    sqliteQuery: (sql, params = []) => db.all(sql, Array.from(params)),
    sqliteRun: (sql, params = []) => db.run(sql, Array.from(params)),
    sqlPlaceholders: (values) => values.map(() => '?').join(','),
    assertSessionAccountIdentity: (uid) => uid,
    isValidSessionId: (id) => /^[a-z-]+$/.test(id),
    assertSessionSyncIdle: async () => {},
    deleteSessionFiles: (_root, id) => { removedFiles.push(id); return 1; },
    unarchiveSessionIds: () => {},
    sharedSessionPoolEnabled: () => false,
    readAutoCopyConfig: lib.readAutoCopyConfig,
    recordSessionDeletion: lib.recordSessionDeletion,
    ensureAutoCopyDeletionSyncBaseline: lib.ensureAutoCopyDeletionSyncBaseline,
    clearAutoCopyDeletionExclusions: lib.clearAutoCopyDeletionExclusions,
  });
  const start = daemonSource.indexOf('async function deleteLiveSessionCopiesForReconcile(');
  const end = daemonSource.indexOf('async function buildAutoCopyPlan(', start);
  assert.ok(start > 0 && end > start, 'reconcile helpers must exist in daemon.js');
  vm.runInContext(daemonSource.slice(start, end), ctx);
  return {
    root, db, ctx, removedFiles, lineage,
    rows: () => db.all('SELECT * FROM sessions ORDER BY id'),
  };
}

async function markNewOfficialDeletion(f, id) {
  const baseline = lib.ensureAutoCopyDeletionSyncBaseline(f.root);
  await f.db.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [baseline + 1000, id]);
}

test('legacy soft-deleted copies from before the upgrade never cascade-delete live sessions', async (t) => {
  const f = await fixture(t);
  // a was deleted before this WorkDaddy version introduced official-delete sync.
  const result = await f.ctx.reconcileOfficialSessionDeletions();
  assert.deepEqual({ ...result }, { deleted: 0, cleared: 0 });
  assert.deepEqual(f.removedFiles, []);
  const rows = await f.rows();
  assert.deepEqual(rows.map((row) => [row.id, row.deleted_at]), [['a', 100], ['b', null], ['c', null]]);
  assert.ok(!lib.readAutoCopyConfig(f.root).sessions[f.lineage].excludedUids);
  const again = await f.ctx.reconcileOfficialSessionDeletions();
  assert.deepEqual({ ...again }, { deleted: 0, cleared: 0 });
});

test('new official deletion after the baseline cascades to sibling copies and records lineage exclusion', async (t) => {
  const f = await fixture(t);
  await markNewOfficialDeletion(f, 'a');
  const result = await f.ctx.reconcileOfficialSessionDeletions();
  assert.deepEqual({ ...result }, { deleted: 2, cleared: 0 });
  assert.deepEqual(f.removedFiles.sort(), ['b', 'c']);
  const rows = await f.rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'a');
  assert.ok(rows[0].deleted_at > Date.now() - 60000);
  const config = lib.readAutoCopyConfig(f.root);
  assert.deepEqual(new Set(config.sessions[f.lineage].excludedUids), new Set(['one', 'two', 'three']));
  const again = await f.ctx.reconcileOfficialSessionDeletions();
  assert.deepEqual({ ...again }, { deleted: 0, cleared: 0 });
});

test('official deletion reconcile skips sessions without lineage provenance', async (t) => {
  const f = await fixture(t);
  await markNewOfficialDeletion(f, 'a');
  await f.db.run('INSERT INTO sessions (id, user_id, deleted_at, updated_at) VALUES (?, ?, ?, 300)', ['solo', 'one', 150]);
  await f.db.run('INSERT INTO sessions (id, user_id, deleted_at, updated_at) VALUES (?, ?, ?, 300)', ['solo-copy', 'two', null]);
  const result = await f.ctx.reconcileOfficialSessionDeletions();
  assert.equal(result.deleted, 2);
  const rows = await f.rows();
  assert.ok(rows.find((row) => row.id === 'solo-copy'), 'unrelated live session must stay');
});

test('restoring an excluded copy clears lineage exclusion and soft-delete markers', async (t) => {
  const f = await fixture(t);
  await markNewOfficialDeletion(f, 'a');
  await f.ctx.reconcileOfficialSessionDeletions();
  // 用户在另外的账号恢复了该会话：活副本重新出现。
  await f.db.run('INSERT INTO sessions (id, user_id, deleted_at, updated_at) VALUES (?, ?, NULL, 400)', ['b', 'two']);
  const result = await f.ctx.reconcileOfficialSessionDeletions();
  assert.equal(result.cleared, 1);
  const rows = await f.rows();
  assert.equal(rows.find((row) => row.id === 'a').deleted_at, null, 'soft-delete marker is cleared for the whole lineage');
  assert.equal(rows.find((row) => row.id === 'b').deleted_at, null);
  const lineage = lib.readAutoCopyConfig(f.root).sessions[f.lineage];
  assert.ok(!lineage.excludedUids || !lineage.excludedUids.length);
});

test('recordSessionDeletion excludeLineageMembers excludes every member account', (t) => {
  const root = tempDir(t);
  const lineage = lib.ensureAutoCopySession(root, 'one', 'a');
  lib.addAutoCopySessionMember(root, lineage, 'two', 'b');
  lib.recordSessionDeletion(root, [{ id: 'a', user_id: 'one' }], { preserveMembers: true, excludeLineageMembers: true });
  const config = lib.readAutoCopyConfig(root);
  assert.deepEqual(new Set(config.sessions[lineage].excludedUids), new Set(['one', 'two']));
  assert.equal(lib.clearAutoCopyDeletionExclusions(root, [{ id: 'b', user_id: 'two' }], { lineageWide: true }), 1);
  const after = lib.readAutoCopyConfig(root);
  assert.ok(!after.sessions[lineage].excludedUids || !after.sessions[lineage].excludedUids.length);
});
