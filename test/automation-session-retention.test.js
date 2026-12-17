'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const retention = require('../scripts/automation-session-retention.js');
const lib = require('../scripts/lib.js');
const { createSessionDb } = require('../scripts/session-db.js');

const daemonSource = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');
const injectSource = fs.readFileSync(path.join(__dirname, '../scripts/inject.js'), 'utf8');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-automation-retention-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('retention keep normalisation stays within 0-5 and falls back for empty values', () => {
  assert.equal(retention.normalizeKeep(null), 1);
  assert.equal(retention.normalizeKeep(undefined), 1);
  assert.equal(retention.normalizeKeep(true), 1);
  assert.equal(retention.normalizeKeep(''), 1);
  assert.equal(retention.normalizeKeep('   '), 1);
  assert.equal(retention.normalizeKeep('3'), 3);
  assert.equal(retention.normalizeKeep(0), 0);
  assert.equal(retention.normalizeKeep(-4), 0);
  assert.equal(retention.normalizeKeep(99), 5);
  assert.equal(retention.normalizeKeep(2.6), 3);
});

test('planPrune protects the latest run, running runs and up to five recent failed runs', () => {
  const entries = [
    { sessionId: 's1', status: 'success', at: 1 },
    { sessionId: 's2', status: 'success', at: 2 },
    { sessionId: 's3', status: 'success', at: 3 },
    { sessionId: 's4', status: 'failed', at: 4 },
    { sessionId: 's5', status: 'running', at: 5 },
    { sessionId: 's6', status: 'success', at: 6 },
  ];
  const keep2 = retention.planPrune(entries, 2);
  assert.deepEqual(keep2.drop, ['s1', 's2']);
  assert.deepEqual(keep2.kept, ['s3', 's4', 's5', 's6']);
  const keep0 = retention.planPrune(entries, 0);
  assert.equal(keep0.kept.includes('s6'), true, 'latest session is always protected');
  assert.equal(keep0.kept.includes('s5'), true, 'running session is protected');
  assert.equal(keep0.kept.includes('s4'), true, 'failed session is protected');
  assert.deepEqual(keep0.drop, ['s1', 's2', 's3']);
});

test('planAllPrune keeps each task quota independent', () => {
  const tracking = {
    version: 1,
    retired: [],
    sessions: {
      a: [{ sessionId: 'a1', status: 'success', at: 1 }, { sessionId: 'a2', status: 'success', at: 2 }],
      b: [{ sessionId: 'b1', status: 'success', at: 1 }],
    },
  };
  const plans = retention.planAllPrune(tracking, 1);
  assert.equal(plans.length, 1);
  assert.equal(plans[0].taskId, 'a');
  assert.deepEqual(plans[0].drop, ['a1']);
});

test('tracking records run results and the recycle-bin ledger expires after seven days', (t) => {
  const dir = tempDir(t);
  const recorded = retention.recordSession(dir, { taskId: 'task', runId: 'run', sessionId: 's1', accountUid: 'u', status: 'running', at: 1000 });
  assert.equal(recorded.ok, true);
  retention.recordSession(dir, { taskId: 'task', runId: 'run', sessionId: 's2', accountUid: 'u', status: 'running', at: 2000 });
  assert.equal(retention.markRunResult(dir, { taskId: 'task', runId: 'run', status: 'success' }).updated, 2);
  const tracking = retention.readTracking(dir);
  assert.equal(tracking.sessions.task.length, 2);
  assert.ok(tracking.sessions.task.every((item) => item.status === 'success'));
  retention.recordPruned(dir, ['s1', 's2'], 5000);
  assert.deepEqual(retention.planRetiredPurge(retention.readTracking(dir), 5000 + retention.RETIRED_KEEP_MS - 1), []);
  assert.deepEqual(retention.planRetiredPurge(retention.readTracking(dir), 5000 + retention.RETIRED_KEEP_MS), ['s1', 's2']);
  retention.forgetRetired(dir, ['s1']);
  assert.deepEqual(retention.readTracking(dir).retired.map((item) => item.sessionId), ['s2']);
  retention.forgetSessions(dir, 'task', ['s1', 's2']);
  assert.equal(retention.readTracking(dir).sessions.task, undefined);
});

test('reconcileRunning marks stale running entries as failed', (t) => {
  const dir = tempDir(t);
  retention.recordSession(dir, { taskId: 'task', runId: 'run', sessionId: 's1', status: 'running', at: 1 });
  assert.equal(retention.reconcileRunning(dir).updated, 1);
  assert.equal(retention.readTracking(dir).sessions.task[0].status, 'failed');
});

test('empty shell detection ignores session-meta-only transcripts and young sessions', () => {
  assert.equal(retention.classifyTranscriptText('{"type":"session-meta"}\n\n{"type":"session-meta"}\n'), 'empty');
  assert.equal(retention.classifyTranscriptText('{"type":"session-meta"}\n{"type":"message","text":"hi"}\n'), 'content');
  assert.equal(retention.classifyTranscriptText(null), 'unreadable');
  const now = 10 * 24 * 3600 * 1000;
  const old = now - 48 * 3600 * 1000;
  assert.equal(retention.isEmptyShellSession({ id: 's', title: '', custom_title: '', created_at: old, updated_at: old }, 'empty', now), true);
  assert.equal(retention.isEmptyShellSession({ id: 's', title: 'named', custom_title: '', created_at: old, updated_at: old }, 'empty', now), false);
  assert.equal(retention.isEmptyShellSession({ id: 's', title: '', custom_title: 'c', created_at: old, updated_at: old }, 'empty', now), false);
  assert.equal(retention.isEmptyShellSession({ id: 's', title: '', custom_title: '', created_at: old, updated_at: old }, 'content', now), false);
  assert.equal(retention.isEmptyShellSession({ id: 's', title: '', custom_title: '', created_at: old, updated_at: old }, 'unreadable', now), false);
  assert.equal(retention.isEmptyShellSession({ id: 's', title: '', custom_title: '', created_at: now - 3600 * 1000, updated_at: now - 3600 * 1000 }, 'empty', now), false, 'sessions younger than 24h are preserved');
  assert.equal(retention.isEmptyShellSession({ id: 's', title: '', custom_title: '', is_background_automation: 1, created_at: old, updated_at: old }, 'empty', now), false);
  assert.equal(retention.isEmptyShellSession({ id: 's', title: '', custom_title: '', deleted_at: 1, created_at: old, updated_at: old }, 'empty', now), false);
});

test('daemon and panel wire automation session retention, recycle bin and empty-shell cleanup', () => {
  assert.match(daemonSource, /require\('\.\/automation-session-retention\.js'\)/);
  assert.match(daemonSource, /p === '\/api\/automations\/session-retention'/);
  assert.match(daemonSource, /p === '\/api\/sessions\/cleanup-empty'/);
  assert.match(daemonSource, /automationSessionRetention\.recordSession\(DATA_DIR, \{/);
  assert.match(daemonSource, /automationSessionRetention\.markRunResult\(DATA_DIR, \{ taskId: task\.id, runId: id, status: run\.status \}\)/);
  assert.match(daemonSource, /pruneAutomationSessionsForTask\(task\.id, '任务结束'\)/);
  assert.match(daemonSource, /automationSessionRetention\.reconcileRunning\(DATA_DIR\)/);
  assert.match(daemonSource, /purgeRetiredAutomationSessions\('定期清理'\)/);
  assert.match(daemonSource, /purgeRetiredAutomationSessions\('启动清理'\)/);
  assert.match(daemonSource, /PROFILE\.capabilities\.automationRecycleBin === false/);
  assert.match(injectSource, /id="wbs-auto-retention-select"/);
  assert.match(injectSource, /id="wbs-auto-clean-empty"/);
  assert.match(injectSource, /<div class="wbs-auto-retention" id="wbs-auto-retention">/);
  assert.doesNotMatch(injectSource, /wbs-sess-official-scope wbs-auto-retention/);
  assert.match(injectSource, /\.wbs-auto-retention \.wbs-sess-flabel\{[^}]*width:auto/);
  assert.match(injectSource, /loadAutomationRetention\(\)/);
  assert.match(injectSource, /cleanupEmptySessions/);
  const profiles = require('../scripts/profiles.js');
  assert.notEqual(profiles.getProfile('workbuddy-cn').capabilities.automationRecycleBin, false);
  assert.equal(profiles.getProfile('codebuddy-cn').capabilities.automationRecycleBin, false);
  assert.equal(profiles.getProfile('codebuddy-intl').capabilities.automationRecycleBin, false);
});


test('daemon retention runtime soft-deletes, records recycle-bin ledger and purges files on this machine', async (t) => {
  const root = tempDir(t);
  const db = createSessionDb({ dbPath: path.join(root, 'sessions.db') });
  await db.run('CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, title TEXT, custom_title TEXT, created_at INTEGER, updated_at INTEGER, deleted_at INTEGER, is_background_automation INTEGER DEFAULT 0)');
  const lineage = lib.ensureAutoCopySession(root, 'one', 's1');
  lib.addAutoCopySessionMember(root, lineage, 'two', 's1-copy');
  const now = Date.now();
  const rows = [['s1', 'one'], ['s1-copy', 'two'], ['s2', 'one'], ['s3', 'one'], ['s4', 'one'], ['s5', 'one']];
  for (const [id, uid] of rows) await db.run(
    'INSERT INTO sessions (id, user_id, title, custom_title, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, NULL)',
    [id, uid, 'T ' + id, '', now - 10000, now - 10000]
  );
  const removedFiles = [];
  const ctx = vm.createContext({
    DATA_DIR: root,
    PROFILE: { kind: 'workbuddy', dataRoot: root, capabilities: {} },
    codeBuddyFiles: null,
    log: () => {},
    Date, Map, Set, Array, Object, String, Number, Math, JSON, isFinite, Promise,
    sqliteQuery: (sql, params = []) => db.all(sql, Array.from(params)),
    sqliteRun: (sql, params = []) => db.run(sql, Array.from(params)),
    sqlPlaceholders: (values) => values.map(() => '?').join(','),
    isValidSessionId: (id) => typeof id === 'string' && /^[a-z0-9-]+$/.test(id),
    assertSessionAccountIdentity: (uid) => uid,
    collectLineageMembersForDelete: lib.collectLineageMembersForDelete,
    recordSessionDeletion: lib.recordSessionDeletion,
    pruneAutoCopyStaleEntries: lib.pruneAutoCopyStaleEntries,
    deleteSessionFiles: (_root, id) => { removedFiles.push(id); return 1; },
    unarchiveSessionIds: () => {},
    assertAccountSwitchIdle: async () => () => {},
    refreshWorkBuddySessionList: async () => {},
    currentAccount: () => ({ uid: 'one' }),
    automationSessionRetention: retention,
  });
  const start = daemonSource.indexOf('// ---- 自动化会话保留（#60）----');
  const end = daemonSource.indexOf('function startAutomationRun(', start);
  assert.ok(start > 0 && end > start);
  vm.runInContext(daemonSource.slice(start, end), ctx);

  retention.writeSettings(root, { enabled: true, keep: 1 });
  retention.recordSession(root, { taskId: 'task-a', sessionId: 's1', accountUid: 'one', status: 'success', at: now - 3000 });
  retention.recordSession(root, { taskId: 'task-a', sessionId: 's2', accountUid: 'one', status: 'success', at: now - 2000 });
  retention.recordSession(root, { taskId: 'task-a', sessionId: 's3', accountUid: 'one', status: 'success', at: now - 1000 });

  const preview = await ctx.buildAutomationRetentionPreview({ enabled: true, keep: 1 });
  assert.equal(preview.total, 3, 'preview includes the lineage sibling copy');
  const pruned = await ctx.pruneAutomationSessionsForTask('task-a', 'test');
  assert.equal(pruned.deleted, 3);
  assert.deepEqual(Array.from(pruned.ids).sort(), ['s1', 's1-copy', 's2']);
  const softRows = await db.all('SELECT id, deleted_at FROM sessions WHERE id IN (?, ?, ?)', ['s1', 's1-copy', 's2']);
  assert.ok(softRows.every((row) => row.deleted_at != null), 'soft delete writes deleted_at instead of removing rows');
  assert.deepEqual(removedFiles, [], 'soft delete keeps message files for the recycle bin');
  assert.ok(retention.readTracking(root).retired.some((item) => item.sessionId === 's1'));
  const lineageAfter = lib.readAutoCopyConfig(root).sessions[lineage];
  assert.deepEqual(new Set(lineageAfter.excludedUids), new Set(['one', 'two']));
  assert.deepEqual(retention.readTracking(root).sessions['task-a'].map((item) => item.sessionId), ['s3']);

  const purged = await ctx.purgeSoftDeletedSessions(['s1', 's1-copy', 's2'], 'test-purge');
  assert.equal(purged.purged, 3);
  assert.deepEqual(removedFiles.sort(), ['s1', 's1-copy', 's2']);
  assert.deepEqual((await db.all('SELECT id FROM sessions WHERE id IN (?, ?, ?)', ['s1', 's1-copy', 's2'])), []);
  assert.equal(retention.readTracking(root).retired.length, 0);

  ctx.PROFILE.capabilities.automationRecycleBin = false;
  retention.recordSession(root, { taskId: 'task-b', sessionId: 's4', accountUid: 'one', status: 'success', at: now - 2000 });
  retention.recordSession(root, { taskId: 'task-b', sessionId: 's5', accountUid: 'one', status: 'success', at: now - 1000 });
  const hard = await ctx.pruneAutomationSessionsForTask('task-b', 'test-hard');
  assert.equal(hard.deleted, 1);
  assert.equal(hard.hard, true);
  assert.deepEqual(removedFiles.slice(-1), ['s4']);
  assert.deepEqual(await db.all('SELECT id FROM sessions WHERE id = ?', ['s4']), []);
  assert.equal(retention.readTracking(root).retired.length, 0, 'clients without recycle bin do not record retired entries');
});
