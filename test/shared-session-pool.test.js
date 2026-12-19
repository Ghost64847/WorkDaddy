'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const lib = require('../scripts/lib.js');
const sessionSync = require('../scripts/session-sync.js');
const { createSessionDb } = require('../scripts/session-db.js');
const pool = require('../scripts/shared-session-pool.js');
const daemonSource = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');
const injectSource = fs.readFileSync(path.join(__dirname, '../scripts/inject.js'), 'utf8');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-shared-pool-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('shared pool settings persist while auto-sync connections are preserved', (t) => {
  const dir = tempDir(t);
  lib.setAutoCopyRule(dir, { uid: 'one', kind: 'session', key: 'a', enabled: true });
  lib.setAutoCopyRule(dir, { uid: 'one', kind: 'workspace', key: '/repo', enabled: true });
  lib.setAutoCopyAllSessions(dir, true);
  assert.equal(lib.readSharedSessionPool(dir).enabled, false);
  const settings = lib.writeSharedSessionPool(dir, { enabled: true, enabledAt: 123 });
  assert.equal(settings.enabled, true);
  assert.equal(lib.readSharedSessionPool(dir).enabled, true);
  assert.deepEqual(lib.getAutoCopyRules(dir, 'one').sessionIds, ['a']);
  assert.deepEqual(lib.getAutoCopyRules(dir, 'one').workspaces, ['/repo']);
  assert.equal(lib.getAutoCopyRules(dir, 'one').allSessions, true);
  assert.ok(Object.keys(lib.readAutoCopyLineages(dir)).length > 0);
  lib.writeSharedSessionPool(dir, { enabled: false, disabledAt: 456 });
  assert.equal(lib.readSharedSessionPool(dir).enabled, false);
  assert.deepEqual(lib.getAutoCopyRules(dir, 'one').sessionIds, ['a']);
  assert.deepEqual(lib.getAutoCopyRules(dir, 'one').workspaces, ['/repo']);
  assert.equal(lib.getAutoCopyRules(dir, 'one').allSessions, true);
});

test('dedupe removes only copies with identical semantic fingerprints and keeps conflicts and branches', () => {
  const rows = [
    { id: 'a', user_id: 'one', updated_at: 10, deleted_at: null },
    { id: 'b', user_id: 'two', updated_at: 20, deleted_at: null },
    { id: 'c', user_id: 'one', updated_at: 30, deleted_at: null },
    { id: 'd', user_id: 'two', updated_at: 40, deleted_at: null },
  ];
  const sessions = {
    same: { members: [{ uid: 'one', id: 'a' }, { uid: 'two', id: 'b' }] },
    conflict: { members: [{ uid: 'one', id: 'c' }, { uid: 'two', id: 'd' }] },
  };
  const fingerprints = new Map([['a', 'fp1'], ['b', 'fp1'], ['c', 'fp1'], ['d', 'fp2']]);
  const plan = pool.planSharedPoolDedupe({ sessions, rows, fingerprintById: fingerprints, currentUid: 'one' });
  assert.deepEqual(plan.keep.map((item) => item.id), ['a']);
  assert.deepEqual(plan.remove.map((item) => item.id), ['b']);
  assert.deepEqual(plan.conflicts.map((item) => item.lineageId), ['conflict']);
  const missing = pool.planSharedPoolDedupe({ sessions, rows, fingerprintById: new Map([['a', 'fp1']]), currentUid: 'one' });
  assert.equal(missing.remove.length, 0, 'missing fingerprints must never delete a copy');
  const branch = pool.planSharedPoolDedupe({
    sessions: { one: { members: [{ uid: 'one', id: 'a' }, { uid: 'two', id: 'b', branchCopy: true }] } },
    rows, fingerprintById: new Map([['a', 'fp1'], ['b', 'fp1']]), currentUid: 'one',
  });
  assert.equal(branch.remove.length, 0);
  assert.deepEqual(branch.branches.map((item) => item.id), ['b']);
});

test('shared pool backup stores the session database and meta under one disposable directory', (t) => {
  const dir = tempDir(t);
  const dbPath = path.join(dir, 'workbuddy.db');
  const metaPath = path.join(dir, 'meta.json');
  const db = createSessionDb({ dbPath });
  return db.run('CREATE TABLE sessions (id TEXT PRIMARY KEY);').then(async () => {
    fs.writeFileSync(metaPath, JSON.stringify({ accounts: {} }));
    const backup = pool.backupSharedPoolState({ appDataDir: dir, sessionDbPath: dbPath, metaPath, dbFileName: 'workbuddy.db', now: new Date('2026-12-17T00:00:00Z') });
    assert.ok(fs.existsSync(path.join(backup.dir, 'workbuddy.db')));
    assert.ok(fs.existsSync(path.join(backup.dir, 'meta.json')));
    assert.ok(fs.existsSync(path.join(backup.dir, 'manifest.json')));
    assert.equal(pool.readSharedPoolBackupInfo(dir, 'workbuddy.db').exists, true);
  });
});

function gatewayHarness(t) {
  const root = tempDir(t);
  const db = createSessionDb({ dbPath: path.join(root, 'workbuddy.db') });
  const file = (id) => path.join(root, 'projects', 'p', id + '.jsonl');
  const write = (id, text) => {
    fs.mkdirSync(path.dirname(file(id)), { recursive: true });
    fs.writeFileSync(file(id), text);
  };
  const start = daemonSource.indexOf('// ===== 共享会话池：单份会话 + 切换账号时转移归属 =====');
  const end = daemonSource.indexOf('async function copySessionRecord(', start);
  assert.ok(start > 0 && end > start);
  const ctx = {
    PROFILE: { kind: 'workbuddy', dataRoot: root, sessionDb: path.join(root, 'workbuddy.db'), capabilities: { sharedPool: true } },
    DATA_DIR: root, path, crypto: require('node:crypto'), fs,
    ...lib, sessionSync, SESSION_DB: db,
    sessionSnapshotFingerprint: pool.sessionSnapshotFingerprint,
    planSharedPoolDedupe: pool.planSharedPoolDedupe,
    sharedPoolFingerprintTargets: pool.sharedPoolFingerprintTargets,
    backupSharedPoolState: pool.backupSharedPoolState,
    readSharedPoolBackupInfo: pool.readSharedPoolBackupInfo,
    assertSessionAccountIdentity: (uid) => String(uid),
    currentAccount: () => ({ uid: 'one' }),
    isValidSessionId: (id) => /^[A-Za-z0-9_-]{1,64}$/.test(String(id)),
    sqlPlaceholders: (ids) => ids.map(() => '?').join(','),
    yieldAutoCopyToRenderer: async () => {},
    getSessionSyncCache: () => null,
    log: () => {},
    sqliteQuery: async (sql, params = []) => db.all(sql, params),
    deleteSessionFiles: (home, id) => { try { fs.rmSync(file(id), { force: true }); return 1; } catch (_) { return 0; } },
  };
  vm.createContext(ctx);
  vm.runInContext(daemonSource.slice(start, end), ctx);
  return { root, db, write, file, ctx };
}

test('enabling the shared pool backs up, merges identical copies and moves ownership to the active account', async (t) => {
  const h = gatewayHarness(t);
  const messages = [{ type: 'message', role: 'user', content: [{ text: 'hello' }] }, { type: 'message', role: 'assistant', content: [{ text: 'world' }] }];
  h.write('a', messages.map((m) => JSON.stringify(m)).join('\n') + '\n');
  h.write('b', messages.map((m) => JSON.stringify(m)).join('\n') + '\n');
  fs.writeFileSync(path.join(h.root, 'meta.json'), JSON.stringify({
    accounts: {},
    autoCopy: {
      version: 2, allSessions: true,
      sessions: { lineage: { enabled: true, members: [{ uid: 'one', id: 'a' }, { uid: 'two', id: 'b' }] } },
      sessionIndex: { one: { a: 'lineage' }, two: { b: 'lineage' } },
      workspaces: { '/repo': '/repo' },
      copies: { '["lineage","two"]': { targetId: 'b' } },
    },
  }));
  await h.db.run('CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, updated_at INTEGER, deleted_at INTEGER, title TEXT, custom_title TEXT, created_at INTEGER, cwd TEXT);');
  await h.db.run('CREATE TABLE spaces (id TEXT PRIMARY KEY, user_id TEXT);');
  await h.db.run('CREATE TABLE session_model_switch_events (id TEXT PRIMARY KEY, session_id TEXT, user_id TEXT);');
  await h.db.run("INSERT INTO sessions VALUES ('a','one',10,NULL,NULL,NULL,NULL,NULL),('b','two',20,NULL,NULL,NULL,NULL,NULL);");
  await h.db.run("INSERT INTO spaces VALUES ('space-b','two');");
  await h.db.run("INSERT INTO session_model_switch_events VALUES ('event-1','a','two');");
  const result = await h.ctx.enableSharedSessionPool();
  assert.equal(h.ctx.sharedSessionPoolEnabled(), true);
  assert.equal(result.deduped.removed, 1, JSON.stringify({ deduped: result.deduped, warning: result.warning, migrated: result.migrated }));
  assert.ok(fs.existsSync(path.join(result.backupDir, 'workbuddy.db')));
  assert.ok(fs.existsSync(path.join(result.backupDir, 'meta.json')));
  const rows = await h.db.all('SELECT id, user_id FROM sessions ORDER BY id');
  assert.deepEqual(rows.map((row) => [row.id, row.user_id]), [['a', 'one']], 'duplicate copy removed and remaining session owned by current account');
  assert.deepEqual(await h.db.all('SELECT id, user_id FROM spaces'), [{ id: 'space-b', user_id: 'one' }]);
  assert.deepEqual(await h.db.all('SELECT id, user_id FROM session_model_switch_events'), [{ id: 'event-1', user_id: 'one' }]);
  assert.equal(fs.existsSync(h.file('b')), false);
  assert.ok(lib.readAutoCopyLineages(h.root).lineage, 'auto-sync lineage settings survive enabling the pool');
  assert.equal(lib.readSharedSessionPool(h.root).enabled, true);
});

test('enabling the pool merges duplicate workspaces by canonical path', async (t) => {
  const h = gatewayHarness(t);
  fs.writeFileSync(path.join(h.root, 'meta.json'), JSON.stringify({ accounts: {}, sharedSessionPool: { enabled: true } }));
  await h.db.run('CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, space_id TEXT);');
  await h.db.run('CREATE TABLE spaces (id TEXT PRIMARY KEY, user_id TEXT, primary_folder_path TEXT, create_folder_path TEXT, pinned INTEGER, sort_order INTEGER, status TEXT, deleted_at INTEGER, created_at INTEGER, updated_at INTEGER, last_activity_at INTEGER);');
  await h.db.run('CREATE TABLE space_folders (space_id TEXT, path TEXT, sort_order INTEGER, PRIMARY KEY (space_id, path));');
  await h.db.run("INSERT INTO spaces VALUES ('space-1','one','/repo/','',1,1,'active',-1,1,10,10),('space-2','one','/repo','',0,2,'active',-1,2,20,20);");
  await h.db.run("INSERT INTO sessions VALUES ('a','one','space-1'),('b','one','space-2');");
  await h.db.run("INSERT INTO space_folders VALUES ('space-2','/repo/docs',0);");
  const result = await h.ctx.dedupeSharedPoolSpaces('test');
  assert.equal(result.removed, 1);
  assert.deepEqual(await h.db.all('SELECT id FROM spaces'), [{ id: 'space-1' }]);
  assert.deepEqual(await h.db.all('SELECT id, space_id FROM sessions ORDER BY id'), [{ id: 'a', space_id: 'space-1' }, { id: 'b', space_id: 'space-1' }]);
  assert.deepEqual(await h.db.all('SELECT space_id, path FROM space_folders'), [{ space_id: 'space-1', path: '/repo/docs' }]);
});

test('switching accounts moves every pooled session, workspace and event row to the new account', async (t) => {
  const h = gatewayHarness(t);
  fs.writeFileSync(path.join(h.root, 'meta.json'), JSON.stringify({ accounts: {}, sharedSessionPool: { enabled: true } }));
  await h.db.run('CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT);');
  await h.db.run('CREATE TABLE spaces (id TEXT PRIMARY KEY, user_id TEXT);');
  await h.db.run('CREATE TABLE session_model_switch_events (id TEXT PRIMARY KEY, session_id TEXT, user_id TEXT);');
  await h.db.run("INSERT INTO sessions VALUES ('a','one'),('b','one');");
  await h.db.run("INSERT INTO spaces VALUES ('space','one');");
  await h.db.run("INSERT INTO session_model_switch_events VALUES ('event','a','one');");
  const result = await h.ctx.migrateSharedPoolOwnership('two', 'test-switch');
  assert.deepEqual({ sessions: result.sessions, spaces: result.spaces, events: result.events }, { sessions: 2, spaces: 1, events: 1 });
  assert.deepEqual(await h.db.all('SELECT DISTINCT user_id FROM sessions'), [{ user_id: 'two' }]);
  assert.deepEqual(await h.db.all('SELECT DISTINCT user_id FROM spaces'), [{ user_id: 'two' }]);
  assert.deepEqual(await h.db.all('SELECT DISTINCT user_id FROM session_model_switch_events'), [{ user_id: 'two' }]);
});

test('pool mode rejects copy/auto-copy routes and skips auto-copy jobs in the switch hot path', () => {
  assert.match(daemonSource, /async function buildAutoCopyPlan\([^)]*\) \{\n  if \(\(typeof sharedSessionPoolEnabled === 'function' && sharedSessionPoolEnabled\(\)\)\) return \[\];/);
  const copy = daemonSource.slice(daemonSource.indexOf("p === '/api/sessions/copy'"), daemonSource.indexOf("p === '/api/sessions/migrate'"));
  assert.match(copy, /if \(\(typeof sharedSessionPoolEnabled === 'function' && sharedSessionPoolEnabled\(\)\)\) return json\(res, 409/);
  for (const marker of ["p === '/api/sessions/auto-copy'", "p === '/api/sessions/auto-copy-all'"]) {
    const start = daemonSource.indexOf(marker);
    assert.match(daemonSource.slice(start, start + 380), /if \(\(typeof sharedSessionPoolEnabled === 'function' && sharedSessionPoolEnabled\(\)\)\) return json\(res, 409/);
  }
  assert.match(daemonSource, /!\(typeof sharedSessionPoolEnabled === 'function' && sharedSessionPoolEnabled\(\)\) && shouldStartAutoCopyJob/);
  assert.match(daemonSource, /ownershipMigration\.enqueue\(uid\)/);
  assert.match(daemonSource, /sharedPoolMigration = await migrateSharedPoolOwnership\(uid, 'shared-pool-switch'\)/);
  assert.match(daemonSource, /sharedPool: poolOn\s*\n\s*\? \{ enabled: true, migrated: acct\.sharedPoolMigration \|\| null, error: acct\.sharedPoolMigrationError \|\| '' \}/);
});

test('shared pool UI uses the sync mode select, confirms before enabling, and hides sync controls while active', () => {
  assert.match(injectSource, /id="wbs-sess-sync-mode-select"[\s\S]*<option value="off">不同步<\/option><option value="session">同步会话<\/option><option value="pool">共享会话池<\/option>/);
  assert.doesNotMatch(injectSource, /id="wbs-sess-shared-pool"/);
  assert.match(injectSource, /openSharedPoolConfirm\(true\)/);
  assert.match(injectSource, /body: JSON\.stringify\(\{ enabled: !!enabled, confirm: enabled === true \}\)/);
  assert.match(injectSource, /function sessSyncButton\(s\) \{\n        if \(sessionsState\.sharedPool && sessionsState\.sharedPool\.enabled\) return '';/);
  assert.match(injectSource, /if \(sessionsState\.sharedPool && sessionsState\.sharedPool\.enabled\) return '';\n        if \(sessionsState\.syncMode === 'off'\) return '';\n        if \(sessionsState\.autoCopyAll \|\| !canEditAutoCopy\(uid\)\) return '';/);
});

test('restoring a shared pool backup quits, restores and relaunches a running client automatically', () => {
  assert.match(daemonSource, /function restoreSharedPoolBackupFiles\(\)/);
  assert.match(daemonSource, /if \(body\.confirm !== true\) return json\(res, 400, \{ ok: false, error: '恢复备份需要确认' \}\)/);
  assert.match(daemonSource, /if \(safeClientRunning\(\) === false\) \{[\s\S]{0,200}restoreSharedPoolBackupFiles\(\)/);
  const scheduleStart = daemonSource.indexOf('function scheduleSharedPoolBackupRestore()');
  const schedule = daemonSource.slice(scheduleStart, scheduleStart + 1200);
  assert.ok(scheduleStart > 0);
  assert.match(schedule, /await quitWorkBuddy\(\)/);
  assert.match(schedule, /restoreSharedPoolBackupFiles\(\)/);
  assert.match(schedule, /await relaunchWorkBuddy\(\)/);
  assert.match(daemonSource, /action === 'restore-backup'[\s\S]{0,700}restarting: true/);
  assert.match(injectSource, /恢复备份需要退出并重启客户端。/);
  assert.match(injectSource, /正在退出客户端并恢复备份…/);
});


test('shared pool merges unlinked identical copies by exact copy metadata even without lineage records', async (t) => {
  const h = gatewayHarness(t);
  fs.writeFileSync(path.join(h.root, 'meta.json'), JSON.stringify({ accounts: {}, autoCopy: { version: 2, allSessions: false, sessions: {}, sessionIndex: {}, workspaces: {}, copies: {} } }));
  await h.db.run('CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, updated_at INTEGER, deleted_at INTEGER, title TEXT, custom_title TEXT, created_at INTEGER, cwd TEXT);');
  await h.db.run('CREATE TABLE spaces (id TEXT PRIMARY KEY, user_id TEXT);');
  await h.db.run("INSERT INTO sessions VALUES ('a','one',10,NULL,'same title','',100,'/repo'),('b','two',20,NULL,'same title','',100,'/repo'),('c','three',30,NULL,'same title','',100,'/repo'),('d','one',40,NULL,'other','',200,'/repo'),('e','two',50,NULL,'other','',200,'/repo');");
  const writeSession = (id, text, artifactStamp) => {
    const message = JSON.stringify({ type: 'message', sessionId: id, text });
    fs.mkdirSync(path.join(h.root, 'projects', 'p'), { recursive: true });
    fs.writeFileSync(path.join(h.root, 'projects', 'p', id + '.jsonl'), message + '\n');
    fs.mkdirSync(path.join(h.root, 'artifact-index'), { recursive: true });
    fs.writeFileSync(path.join(h.root, 'artifact-index', id + '.json'), JSON.stringify({ version: 1, lastUpdated: artifactStamp, artifacts: [] }));
  };
  writeSession('a', 'hello', 1);
  writeSession('b', 'hello', 2);
  writeSession('c', 'hello', 3);
  writeSession('d', 'other content', 4);
  writeSession('e', 'different content', 5);
  const result = await h.ctx.enableSharedSessionPool();
  assert.equal(result.deduped.removed, 2, JSON.stringify(result.deduped));
  assert.equal(result.conflicts, 1, 'different content with same metadata must stay as conflict');
  assert.deepEqual((await h.db.all('SELECT id FROM sessions ORDER BY id')).map((row) => row.id), ['a', 'd', 'e']);
  assert.equal(fs.existsSync(h.file('b')), false);
  assert.equal(fs.existsSync(h.file('c')), false);
  assert.ok(fs.existsSync(h.file('d')) && fs.existsSync(h.file('e')));
  assert.equal(h.ctx.sharedSessionPoolEnabled(), true);
});

test('one-time shared pool startup healing removes unlinked copies, backs up and is idempotent', async (t) => {
  const h = gatewayHarness(t);
  fs.writeFileSync(path.join(h.root, 'meta.json'), JSON.stringify({ accounts: {}, sharedSessionPool: { enabled: true, enabledAt: 10 } }));
  await h.db.run('CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, updated_at INTEGER, deleted_at INTEGER, title TEXT, custom_title TEXT, created_at INTEGER, cwd TEXT);');
  await h.db.run("INSERT INTO sessions VALUES ('a','one',10,NULL,'same','',100,'/repo'),('b','one',20,NULL,'same','',100,'/repo');");
  fs.mkdirSync(path.join(h.root, 'projects', 'p'), { recursive: true });
  for (const id of ['a', 'b']) fs.writeFileSync(path.join(h.root, 'projects', 'p', id + '.jsonl'), JSON.stringify({ type: 'message', sessionId: id, text: 'hello' }) + '\n');
  const first = await h.ctx.healSharedPoolDuplicatesOnce('test');
  assert.equal(first.removed, 1);
  assert.deepEqual((await h.db.all('SELECT id FROM sessions')).map((row) => row.id), ['b'], 'newest updated copy is kept');
  assert.ok(fs.existsSync(path.join(h.root, 'shared-pool-dedupe-backup', 'workbuddy.db')), 'healing must keep its own database snapshot');
  assert.equal(lib.readSharedSessionPool(h.root).dedupeRevision, 2);
  const second = await h.ctx.healSharedPoolDuplicatesOnce('test');
  assert.equal(second, null, 'revision marker must prevent repeat scans on every startup');
});

test('pool mode allows manual switch requests and automated account switching', () => {
  const routeStart = daemonSource.indexOf("  if (req.method === 'POST' && p === '/api/switch')");
  const routeEnd = daemonSource.indexOf('\n  return json(res, 404', routeStart);
  assert.ok(routeStart > 0 && routeEnd > routeStart);
  const route = daemonSource.slice(routeStart, routeEnd);
  assert.doesNotMatch(route, /共享会话池已开启.*不能切换账号/);
  assert.doesNotMatch(route, /sharedSessionPoolEnabled\(\)\) \{\s*\n\s*return json\(res, 409/);
  assert.match(route, /sharedPool: poolOn/);

  const autoStart = daemonSource.indexOf('function automationSwitchAccount(');
  const autoEnd = daemonSource.indexOf('function automationNotificationNamespace(', autoStart);
  assert.ok(autoStart > 0 && autoEnd > autoStart);
  const automation = daemonSource.slice(autoStart, autoEnd);
  assert.doesNotMatch(automation, /不能切换账号/);
  assert.match(automation, /const acct = await switchAccountForProfile\(uid\)/);

  const creditStart = daemonSource.indexOf("if (req.method === 'POST' && p === '/api/credit-rotation')");
  const creditEnd = daemonSource.indexOf('// ', daemonSource.indexOf('shouldSuggest: true', creditStart));
  assert.ok(creditStart > 0);
  const creditRoute = daemonSource.slice(creditStart, creditStart + 1200);
  assert.doesNotMatch(creditRoute, /sharedSessionPoolEnabled/);
});

test('pool mode always lists sessions from all accounts while normal mode still filters by uid', async () => {
  const start = daemonSource.indexOf("  if (req.method === 'GET' && p === '/api/sessions')");
  const end = daemonSource.indexOf('  // Lightweight sidebar index', start);
  assert.ok(start > 0 && end > start);
  const rows = [
    { id: 'a', user_id: 'one', title: 'A', cwd: '/repo', created_at: 1, updated_at: 1, last_activity_at: 1 },
    { id: 'b', user_id: 'two', title: 'B', cwd: '/repo', created_at: 2, updated_at: 2, last_activity_at: 2 },
  ];
  const build = (poolOn) => {
    const queries = [];
    const ctx = vm.createContext({
      req: { method: 'GET' }, p: '/api/sessions', res: {},
      PROFILE: { kind: 'workbuddy', dataRoot: '/tmp' },
      DATA_DIR: '/tmp/workdaddy',
      normalizeAutoCopyLineages: () => {},
      canonicalWorkspace: lib.canonicalWorkspace,
      currentAccount: () => ({ uid: 'one' }),
      sharedSessionPoolEnabled: () => poolOn,
      sessionRangeMs: () => 0,
      sqliteQuery: async (sql, params = []) => { queries.push(params); return rows; },
      getAutoCopyRules: () => ({ allSessions: false, sessionIds: [], workspaces: [], allLineages: {}, branchSessionIds: [] }),
      dedupeAutoCopySessionRows: list => list,
      readSessionArchiveMap: () => ({}),
      sessionSync: { readSessionSizes: async () => new Map() },
      isEmptyPendingDraftRow: () => false,
      json: (_, status, body) => ({ status, body }),
      queries,
    });
    vm.runInContext('async function sessionsRoute(req, res, url) {\n' + daemonSource.slice(start, end) + '\n}', ctx);
    return ctx;
  };
  const pool = build(true);
  const pooled = await pool.sessionsRoute(pool.req, pool.res, new URL('http://localhost/api/sessions?uid=one&range=all'));
  assert.equal(pooled.status, 200);
  assert.deepEqual(pooled.body.sessions.map(row => row.id), ['a', 'b']);
  assert.equal(pooled.body.uid, '');
  assert.deepEqual(Array.from(pool.queries[0]), [], 'pool mode must not add a user_id clause');

  const normal = build(false);
  const currentOnly = await normal.sessionsRoute(normal.req, normal.res, new URL('http://localhost/api/sessions?range=all'));
  assert.equal(currentOnly.status, 200);
  assert.deepEqual(Array.from(normal.queries[0]), ['one'], 'normal mode keeps filtering by the current account');
});

test('shared pool UI allows account switching, forces the all-accounts session filter and offers ownership repair', () => {
  const accountsRenderStart = injectSource.indexOf('    function render(data)');
  const accountsRender = injectSource.slice(accountsRenderStart, injectSource.indexOf('    function updateAccountSummary(', accountsRenderStart));
  assert.doesNotMatch(accountsRender, /不能切换账号/);
  assert.doesNotMatch(accountsRender, /disabled aria-disabled="true"/);
  assert.match(injectSource, /function syncAccountSwitchButtons\(\)/);
  const syncStart = injectSource.indexOf('    function syncAccountSwitchButtons()');
  const syncBody = injectSource.slice(syncStart, injectSource.indexOf('    // 账号 pane 初始化', syncStart));
  assert.match(syncBody, /btn\.disabled = false;/);
  assert.doesNotMatch(syncBody, /sharedPoolEnabledNow/);
  assert.doesNotMatch(injectSource, /共享会话池已开启，所有账号共用同一份会话，不能切换账号/);
  assert.match(daemonSource, /sharedPool: poolOn/);

  const filterStart = injectSource.indexOf('    function updateSessionAccountSelect()');
  const filterEnd = injectSource.indexOf('    // 加载账号下拉（当前账号', filterStart);
  assert.ok(filterStart > 0 && filterEnd > filterStart);
  const select = { value: '', disabled: false, title: '' };
  const ctx = vm.createContext({
    sessionsPane: { querySelector: selector => selector === '#wbs-sess-account-select' ? select : null },
    sessionsState: { uid: 'other-account', sharedPool: { enabled: true } },
  });
  vm.runInContext(injectSource.slice(filterStart, filterEnd), ctx);
  ctx.updateSessionAccountSelect();
  assert.equal(ctx.sessionsState.uid, '', 'shared pool forces the all-accounts view');
  assert.equal(select.value, '*');
  assert.equal(select.disabled, true);
  assert.match(select.title, /共享会话池已开启，直接显示全部账号会话/);
  ctx.sessionsState.sharedPool = { enabled: false };
  ctx.updateSessionAccountSelect();
  assert.equal(ctx.sessionsState.uid, undefined, 'disabling the pool restores the current-account view');
  assert.equal(select.value, '');
  assert.equal(select.disabled, false);

  const seamless = injectSource.slice(injectSource.indexOf('    function startSeamlessLogin('), injectSource.indexOf('    // ===== 主题系统'));
  assert.doesNotMatch(seamless, /不能切换账号/);
  assert.ok(seamless.indexOf('requestAccountSwitch({ uid: uid, reload: true })') > 0);
  const rotation = injectSource.slice(injectSource.indexOf('    function showRotationNotice(candidate)'), injectSource.indexOf('    function formatRotationEta('));
  assert.doesNotMatch(rotation, /sharedPoolEnabledNow/);
  assert.match(rotation, /if \(!candidate \|\| !candidate\.uid\) return;/);
  const rotationCheck = injectSource.slice(injectSource.indexOf('    function checkCreditRotationAfterSession()'), injectSource.indexOf('    function showRotationNotice(candidate)'));
  assert.doesNotMatch(rotationCheck, /sharedPoolEnabledNow/);

  // 归属错位时提供一键修复：空列表检测、修复按钮与 reclaim 调用都在面板内。
  assert.match(injectSource, /function reclaimSharedPoolOwnership\(\)/);
  assert.match(injectSource, /id="wbs-sess-reclaim"/);
  assert.match(injectSource, /action: 'reclaim'/);
  assert.match(injectSource, /ownership: null/);
  assert.match(daemonSource, /async function sharedPoolOwnershipSummary\(\)/);
  assert.match(daemonSource, /ownership = poolOn && sessions\.length === 0/);
});

test('adoptAutoCopySessions moves lineage index and members to the pool owner', (t) => {
  const dir = tempDir(t);
  lib.setAutoCopyRule(dir, { uid: 'one', kind: 'session', key: 'a', enabled: true });
  lib.setAutoCopyMapping(dir, { lineageId: lib.getAutoCopySession(dir, 'one', 'a').lineageId, targetUid: 'two', targetId: 'b' });
  assert.deepEqual(lib.getAutoCopyRules(dir, 'one').sessionIds, ['a']);
  const moved = lib.adoptAutoCopySessions(dir, 'two', null);
  assert.equal(moved, 1);
  assert.deepEqual(lib.getAutoCopyRules(dir, 'one').sessionIds, []);
  assert.deepEqual(lib.getAutoCopyRules(dir, 'two').sessionIds, ['a']);
  const members = lib.getAutoCopySessionMemberRecords(dir, lib.getAutoCopySession(dir, 'two', 'a').lineageId);
  assert.deepEqual(members.map((m) => [m.uid, m.id]), [['two', 'a']]);
});

test('sharedPoolOwnershipSummary reports mismatch only when the current account sees no sessions', async (t) => {
  const h = gatewayHarness(t);
  await h.db.run('CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, deleted_at INTEGER, is_background_automation INTEGER);');
  await h.db.run("INSERT INTO sessions VALUES ('a','two',NULL,0),('b','two',NULL,0);");
  const mismatch = await h.ctx.sharedPoolOwnershipSummary();
  assert.equal(mismatch.available, true);
  assert.equal(mismatch.total, 2);
  assert.equal(mismatch.currentCount, 0);
  assert.equal(mismatch.otherTotal, 2);
  assert.equal(mismatch.mismatch, true);
  await h.db.run("INSERT INTO sessions VALUES ('c','one',NULL,0);");
  const healthy = await h.ctx.sharedPoolOwnershipSummary();
  assert.equal(healthy.currentCount, 1);
  assert.equal(healthy.mismatch, false);
});
