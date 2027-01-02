'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { createSessionDb } = require('../scripts/session-db.js');
const { canonicalWorkspace } = require('../scripts/lib.js');

const daemonSource = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');

async function createFixture(t, { withSpaces = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wd34-copy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionDb = createSessionDb({ dbPath: path.join(root, 'workbuddy.db') });

  const context = {
    fs, path, crypto, os, console, Date,
    PROFILE: { kind: 'workbuddy', dataRoot: root },
    DATA_DIR: root,
    IS_WIN: process.platform === 'win32',
    codeBuddyFiles: null,
    canonicalWorkspace,
    log() {},
    SESSION_DB: sessionDb,
    assertSessionAccountIdentity: (uid) => {
      const value = String(uid || '').trim();
      if (!value) throw new Error('missing account identity');
      return value;
    },
  };
  vm.createContext(context);

  const startCols = daemonSource.indexOf('const SESSION_COPY_COLUMNS = [');
  const endCols = daemonSource.indexOf('];', startCols) + 2;
  const cols = (daemonSource.slice(startCols, endCols).match(/'[^']+'/g) || []).map((s) => s.slice(1, -1));
  const colDefs = cols.map((c) => c === 'id' ? 'id TEXT PRIMARY KEY' : `"${c}"`).join(', ');
  await sessionDb.run(`CREATE TABLE sessions (${colDefs}, transport TEXT DEFAULT 'local', deleted_at INTEGER, unread INTEGER DEFAULT 0, pin_order INTEGER DEFAULT 0)`);
  if (withSpaces) {
    await sessionDb.run(`CREATE TABLE spaces (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, device_id TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '',
      primary_folder_path TEXT, create_folder_path TEXT, pinned INTEGER NOT NULL DEFAULT 0, sort_order INTEGER,
      status TEXT NOT NULL DEFAULT 'active', transport TEXT NOT NULL DEFAULT 'local', conversation_origin TEXT,
      deleted_at INTEGER DEFAULT -1, created_at INTEGER, updated_at INTEGER, source_kind TEXT,
      last_activity_at INTEGER, primary_library_node_id TEXT
    )`);
    await sessionDb.run("CREATE TABLE space_folders (space_id TEXT NOT NULL, path TEXT NOT NULL, sort_order INTEGER, type TEXT DEFAULT 'local', display_name TEXT, PRIMARY KEY (space_id, path))");
  }

  context.sqliteQuery = async (sql, params = []) => {
    const rows = await sessionDb.all(sql, params);
    return rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v == null ? '' : String(v)])));
  };
  context.sqliteRun = async (sql, params = []) => sessionDb.run(sql, params);

  const start = daemonSource.indexOf('const SESSION_COPY_COLUMNS = [');
  const end = daemonSource.indexOf('async function createForkSession(', start);
  assert.ok(start >= 0 && end > start, 'insertCopiedSession slice must exist');
  vm.runInNewContext(daemonSource.slice(start, end), context);

  const all = (sql, params = []) => sessionDb.all(sql, params);
  const insertSpace = async (overrides = {}) => {
    const row = {
      id: crypto.randomUUID(), user_id: 'uid-a', device_id: 'dev-1', name: 'Folder',
      primary_folder_path: '/tmp/wd34-folder', create_folder_path: '/tmp/wd34-folder',
      pinned: 0, sort_order: null, status: 'active', transport: 'local', conversation_origin: null,
      deleted_at: -1, created_at: Date.now(), updated_at: Date.now(), source_kind: 'user',
      last_activity_at: Date.now(), primary_library_node_id: null,
      ...overrides,
    };
    const names = Object.keys(row);
    await sessionDb.run(`INSERT INTO spaces (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`, names.map((c) => row[c]));
    return row.id;
  };
  const makeSrc = (overrides = {}) => {
    const row = {};
    for (const c of cols) row[c] = null;
    return Object.assign(row, {
      id: 'src-session', cwd: '/tmp/wd34-folder', user_id: 'uid-a', title: '测试本地文件夹会话',
      custom_title: '测试本地文件夹会话', status: 'completed', created_at: 1000, updated_at: 1000, last_activity_at: 1000,
      is_playground: 0, is_background_automation: 0, transport: 'local',
    }, overrides);
  };
  const officialSidebar = async (userId, deviceId) => {
    const spaceIds = (await all(
      "SELECT id FROM spaces WHERE user_id = ? AND transport = 'local' AND device_id = ? AND (deleted_at IS NULL OR deleted_at < 0) AND status = 'active' AND pinned = 0",
      [userId, deviceId]
    )).map((r) => String(r.id));
    const globallyActive = async (sid) => sid && sid !== '-1' &&
      (await all("SELECT id FROM spaces WHERE id = ? AND deleted_at < 0 AND status = 'active'", [sid])).length > 0;
    const base = [];
    for (const row of await all(
      "SELECT id, space_id FROM sessions WHERE transport = 'local' AND (deleted_at IS NULL OR deleted_at < 0) AND (user_id = ? OR user_id = '') AND status != 'archived'",
      [userId]
    )) {
      const sid = row.space_id == null ? '' : String(row.space_id);
      if (!sid || sid === '-1' || (await globallyActive(sid))) base.push({ id: String(row.id), space_id: sid, vh: await globallyActive(sid) });
    }
    return { spaceIds, recentIds: base.filter((r) => !r.vh).map((r) => r.id) };
  };

  return { ctx: context, all, insertSpace, makeSrc, cols, officialSidebar };
}

test('local-folder session copy creates and binds a visible target space instead of losing space_id', async (t) => {
  const { ctx, all, insertSpace, makeSrc, officialSidebar } = await createFixture(t);
  const spA = await insertSpace({ user_id: 'uid-a' });
  await ctx.sqliteRun("INSERT INTO space_folders (space_id, path, sort_order, type, display_name) VALUES (?, ?, 0, 'local', 'Folder')", [spA, '/tmp/wd34-folder']);
  const src = makeSrc({ space_id: spA });

  const copyId = crypto.randomUUID();
  const returned = await ctx.insertCopiedSession(src, 'uid-b', copyId);

  const row = (await all('SELECT user_id, space_id FROM sessions WHERE id = ?', [copyId]))[0];
  assert.equal(String(row.user_id), 'uid-b');
  assert.ok(row.space_id && row.space_id !== spA, 'copy must point to a target-owned local space, not NULL or source user space');
  assert.equal(returned.space_id, row.space_id);

  const spRow = (await all('SELECT user_id, status, deleted_at, transport, primary_folder_path, device_id FROM spaces WHERE id = ?', [row.space_id]))[0];
  assert.ok(spRow, 'target space row must exist');
  assert.equal(String(spRow.user_id), 'uid-b');
  assert.equal(String(spRow.status), 'active');
  assert.equal(Number(spRow.deleted_at), -1);
  assert.equal(String(spRow.transport), 'local');
  assert.equal(String(spRow.primary_folder_path), '/tmp/wd34-folder');
  assert.equal(String(spRow.device_id), 'dev-1');

  const folderRows = await all('SELECT path FROM space_folders WHERE space_id = ?', [row.space_id]);
  assert.equal(folderRows.length, 1);
  assert.equal(String(folderRows[0].path), '/tmp/wd34-folder');

  const vis = await officialSidebar('uid-b', 'dev-1');
  assert.ok(vis.spaceIds.includes(String(row.space_id)), 'space group visible in target local folder list');
  assert.ok(!vis.spaceIds.includes(spA), 'source account space is not leaked to target list');
  const tasksInSpace = (await all('SELECT id FROM sessions WHERE user_id = ? AND space_id = ? AND (deleted_at IS NULL OR deleted_at < 0)', ['uid-b', row.space_id])).map((r) => String(r.id));
  assert.ok(tasksInSpace.includes(copyId), 'copied session appears inside the target space group');
  assert.ok(!vis.recentIds.includes(copyId), 'space-bound copy must not be dumped into ungrouped recent list');
});

test('copies to the same target reuse an existing matching space and complete space_folders once', async (t) => {
  const { ctx, all, insertSpace, makeSrc } = await createFixture(t);
  const spA = await insertSpace({ user_id: 'uid-a' });
  const spB = await insertSpace({ user_id: 'uid-b', name: 'Existing folder' });

  const copy1 = crypto.randomUUID();
  const copy2 = crypto.randomUUID();
  await ctx.insertCopiedSession(makeSrc({ id: 's1', space_id: spA }), 'uid-b', copy1);
  await ctx.insertCopiedSession(makeSrc({ id: 's2', space_id: spA }), 'uid-b', copy2);

  assert.equal(String((await all('SELECT space_id FROM sessions WHERE id = ?', [copy1]))[0].space_id), spB);
  assert.equal(String((await all('SELECT space_id FROM sessions WHERE id = ?', [copy2]))[0].space_id), spB);
  assert.equal((await all("SELECT id FROM spaces WHERE user_id = 'uid-b' AND deleted_at < 0")).length, 1, 'must not create duplicate spaces for the same folder');
  assert.equal((await all('SELECT path FROM space_folders WHERE space_id = ?', [spB])).length, 1, 'folder binding added once via INSERT OR IGNORE');
});

test('same-account copy and non-local sources preserve prior behavior without creating stray spaces', async (t) => {
  const { ctx, all, insertSpace, makeSrc } = await createFixture(t);
  const spA = await insertSpace({ user_id: 'uid-a' });
  const spCloud = await insertSpace({ user_id: 'uid-a', transport: 'cloud', name: 'Cloud group' });
  const spaceCountBefore = (await all('SELECT id FROM spaces')).length;

  const sameUidCopy = crypto.randomUUID();
  await ctx.insertCopiedSession(makeSrc({ space_id: spA }), 'uid-a', sameUidCopy);
  assert.equal(String((await all('SELECT space_id FROM sessions WHERE id = ?', [sameUidCopy]))[0].space_id), spA, 'same-account fork/copy stays in the original local folder');

  const nullSpaceCopy = crypto.randomUUID();
  await ctx.insertCopiedSession(makeSrc({ space_id: null, cwd: '/tmp/ungrouped' }), 'uid-b', nullSpaceCopy);
  assert.equal((await all('SELECT space_id FROM sessions WHERE id = ?', [nullSpaceCopy]))[0].space_id, null);

  const detachedCopy = crypto.randomUUID();
  await ctx.insertCopiedSession(makeSrc({ space_id: '-1' }), 'uid-b', detachedCopy);
  assert.equal((await all('SELECT space_id FROM sessions WHERE id = ?', [detachedCopy]))[0].space_id, null);

  const cloudCopy = crypto.randomUUID();
  await ctx.insertCopiedSession(makeSrc({ space_id: spCloud }), 'uid-b', cloudCopy);
  assert.equal((await all('SELECT space_id FROM sessions WHERE id = ?', [cloudCopy]))[0].space_id, null, 'cloud group space_id is not mapped to a fabricated local space');

  assert.equal((await all('SELECT id FROM spaces')).length, spaceCountBefore, 'no stray spaces created');
});

test('session copy still succeeds when legacy schema has no spaces table', async (t) => {
  const { ctx, all, makeSrc } = await createFixture(t, { withSpaces: false });
  const copyId = crypto.randomUUID();
  await ctx.insertCopiedSession(makeSrc({ space_id: 'any-space-id' }), 'uid-b', copyId);
  assert.equal(String((await all('SELECT user_id FROM sessions WHERE id = ?', [copyId]))[0].user_id), 'uid-b');
});


test('issue #54: 手动命名多文件夹分组（无 primary/create 路径）完整镜像到目标账号并复用', async (t) => {
  const { ctx, all, insertSpace, makeSrc } = await createFixture(t);
  const groupA = await insertSpace({
    user_id: 'uid-a', name: '做账与报表', primary_folder_path: null, create_folder_path: null,
    pinned: 1, sort_order: 3, source_kind: 'user',
  });
  await ctx.sqliteRun("INSERT INTO space_folders (space_id, path, sort_order, type, display_name) VALUES (?, ?, 0, 'local', '账簿'), (?, ?, 1, 'local', '报表')",
    [groupA, '/tmp/acc-book', groupA, '/tmp/acc-report']);
  const copy1 = crypto.randomUUID();
  const copy2 = crypto.randomUUID();
  await ctx.insertCopiedSession(makeSrc({ id: 's1', cwd: '/tmp/acc-book', space_id: groupA }), 'uid-b', copy1);
  await ctx.insertCopiedSession(makeSrc({ id: 's2', cwd: '/tmp/acc-report', space_id: groupA }), 'uid-b', copy2);

  const targetSpaceId = String((await all('SELECT space_id FROM sessions WHERE id = ?', [copy1]))[0].space_id);
  assert.ok(targetSpaceId && targetSpaceId !== groupA, '目标账号应建立自己的分组空间');
  assert.equal(String((await all('SELECT space_id FROM sessions WHERE id = ?', [copy2]))[0].space_id), targetSpaceId, '同一分组的两条会话复用同一目标分组');
  const spaces = await all("SELECT id, user_id, name, pinned, sort_order, primary_folder_path FROM spaces WHERE user_id = 'uid-b' AND deleted_at < 0");
  assert.equal(spaces.length, 1, '多文件夹分组不能每次复制都新建重复分组');
  assert.equal(String(spaces[0].name), '做账与报表');
  assert.equal(Number(spaces[0].pinned), 1);
  assert.equal(Number(spaces[0].sort_order), 3);
  const folders = (await all('SELECT path, display_name FROM space_folders WHERE space_id = ? ORDER BY sort_order', [targetSpaceId])).map((r) => String(r.path) + ':' + String(r.display_name));
  assert.deepEqual(folders, ['/tmp/acc-book:账簿', '/tmp/acc-report:报表']);
});

test('issue #54: space_id 为空但 cwd 属于命名分组文件夹时也会归入目标分组', async (t) => {
  const { ctx, all, insertSpace, makeSrc } = await createFixture(t);
  const groupA = await insertSpace({ user_id: 'uid-a', name: '财税情报与知识库', primary_folder_path: null, create_folder_path: null });
  await ctx.sqliteRun("INSERT INTO space_folders (space_id, path, sort_order, type, display_name) VALUES (?, ?, 0, 'local', '资料')", [groupA, '/tmp/tax-docs']);
  const copyId = crypto.randomUUID();
  await ctx.insertCopiedSession(makeSrc({ space_id: null, cwd: '/tmp/tax-docs/sub' }), 'uid-b', copyId);
  const targetSpaceId = String((await all('SELECT space_id FROM sessions WHERE id = ?', [copyId]))[0].space_id);
  assert.ok(targetSpaceId && targetSpaceId !== groupA);
  assert.equal(String((await all('SELECT name FROM spaces WHERE id = ?', [targetSpaceId]))[0].name), '财税情报与知识库');
  assert.equal(String((await all('SELECT path FROM space_folders WHERE space_id = ?', [targetSpaceId]))[0].path), '/tmp/tax-docs');
});

test('issue #54: 分组改名/排序变化回写到目标账号已有分组', async (t) => {
  const { ctx, all, insertSpace, makeSrc } = await createFixture(t);
  const groupA = await insertSpace({ user_id: 'uid-a', name: '旧名字', primary_folder_path: null, create_folder_path: null, sort_order: 5 });
  await ctx.sqliteRun("INSERT INTO space_folders (space_id, path, sort_order, type, display_name) VALUES (?, ?, 0, 'local', 'd')", [groupA, '/tmp/g1']);
  await ctx.insertCopiedSession(makeSrc({ id: 's1', cwd: '/tmp/g1', space_id: groupA }), 'uid-b', crypto.randomUUID());
  const targetSpaceId = String((await all("SELECT id FROM spaces WHERE user_id = 'uid-b'"))[0].id);
  await ctx.sqliteRun("UPDATE spaces SET name = ?, sort_order = ? WHERE id = ?", ['新名字', 1, groupA]);
  await ctx.insertCopiedSession(makeSrc({ id: 's2', cwd: '/tmp/g1', space_id: groupA }), 'uid-b', crypto.randomUUID());
  const row = (await all('SELECT name, sort_order FROM spaces WHERE id = ?', [targetSpaceId]))[0];
  assert.equal(String(row.name), '新名字');
  assert.equal(Number(row.sort_order), 1);
  assert.equal((await all("SELECT id FROM spaces WHERE user_id = 'uid-b' AND deleted_at < 0")).length, 1);
});

test('issue #54: syncAccountSpaces 把源账号全部分组（含空分组）镜像到新账号', async (t) => {
  const { ctx, all, insertSpace } = await createFixture(t);
  const groupA = await insertSpace({ user_id: 'uid-a', name: '小程序与软件开发', primary_folder_path: null, create_folder_path: null, sort_order: 2 });
  await insertSpace({ user_id: 'uid-a', name: '合同审核', primary_folder_path: '/tmp/contract', create_folder_path: '/tmp/contract', sort_order: 1 });
  await ctx.sqliteRun("INSERT INTO space_folders (space_id, path, sort_order, type, display_name) VALUES (?, ?, 0, 'local', '小程序')", [groupA, '/tmp/miniapp']);
  const mirrored = await ctx.syncAccountSpaces('uid-a', 'uid-b');
  assert.equal(mirrored, 2);
  const names = (await all("SELECT name FROM spaces WHERE user_id = 'uid-b' AND deleted_at < 0 ORDER BY sort_order")).map((r) => String(r.name));
  assert.deepEqual(names, ['合同审核', '小程序与软件开发']);
  await ctx.syncAccountSpaces('uid-a', 'uid-b');
  assert.equal((await all("SELECT id FROM spaces WHERE user_id = 'uid-b' AND deleted_at < 0")).length, 2);
});
