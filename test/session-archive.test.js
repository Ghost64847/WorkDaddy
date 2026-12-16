'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const daemon = fs.readFileSync(path.join(root, 'scripts', 'daemon.js'), 'utf8');
const inject = fs.readFileSync(path.join(root, 'scripts', 'inject.js'), 'utf8');
const { isEmptyPendingDraftRow } = require('../scripts/session-db.js');
const { replaceFileWithRetry } = require('../scripts/atomic-file-write.js');

function archiveHelpers(dataDir) {
  const start = daemon.indexOf('// 会话归档：WorkDaddy 自身维护的隐藏标记');
  const end = daemon.indexOf('// 复制会话的消息文件', start);
  assert.ok(start > 0 && end > start, 'archive helpers must exist');
  const context = {
    fs, path, DATA_DIR: dataDir, replaceFileWithRetry,
    isValidSessionId: id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(id),
  };
  vm.runInNewContext(daemon.slice(start, end) + '\nthis.api = { readSessionArchiveMap, writeSessionArchiveMap, archiveSessionRows, unarchiveSessionIds };', context);
  return context.api;
}

test('archive metadata persists only valid session ids and supports restore', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-session-archive-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const api = archiveHelpers(dataDir);
  assert.equal(api.archiveSessionRows([
    { id: 'session-a', user_id: 'u1' },
    { id: '../escape', user_id: 'u1' },
    { id: 'session-b', user_id: 'u2' },
  ]), 2);
  const saved = api.readSessionArchiveMap();
  assert.deepEqual(Object.keys(saved).sort(), ['session-a', 'session-b']);
  assert.equal(saved['session-a'].uid, 'u1');
  assert.equal(api.archiveSessionRows([{ id: 'session-a', user_id: 'u1' }]), 0, 'already archived rows are not counted twice');
  assert.equal(api.unarchiveSessionIds(['session-a', 'missing', '../escape']), 1);
  assert.deepEqual(Object.keys(api.readSessionArchiveMap()), ['session-b']);
  fs.writeFileSync(path.join(dataDir, 'session-archive.json'), '{broken');
  assert.deepEqual(Object.keys(api.readSessionArchiveMap()), []);
});

function sessionsRouteContext({ rows, archive, sizes, url }) {
  const context = {
    req: { method: 'GET' }, p: '/api/sessions', url: new URL(url), res: {}, DATA_DIR: '',
    PROFILE: { dataRoot: '' }, normalizeAutoCopyLineages() {}, currentAccount: () => ({ uid: 'owner' }),
    sessionRangeMs: range => range === 'all' ? 0 : 100,
    isEmptyPendingDraftRow,
    sqliteQuery: async (sql, params) => { assert.ok(params.includes('owner')); return rows; },
    getAutoCopyRules: () => ({ sessionIds: [], workspaces: [], allLineages: {} }),
    canonicalWorkspace: String, dedupeAutoCopySessionRows: list => list,
    readSessionArchiveMap: () => archive,
    sessionSync: { readSessionSizes: async (rootPath, ids) => new Map(sizes.filter(item => ids.includes(item[0]))) },
    json: (_, status, body) => { assert.equal(status, 200, body && body.error); return body; },
  };
  const start = daemon.indexOf("  if (req.method === 'GET' && p === '/api/sessions')");
  const end = daemon.indexOf('  // 会话空间列表', start);
  return vm.runInNewContext('(async () => {' + daemon.slice(start, end) + '})()', context);
}

test('session listing hides archived rows by default and returns them in the archived view', async () => {
  const rows = [
    { id: 'active-new', user_id: 'owner', cwd: '/repo', title: 'New', created_at: 200 },
    { id: 'archived-old', user_id: 'owner', cwd: '/repo', title: 'Old', created_at: 10 },
  ];
  const archive = { 'archived-old': { uid: 'owner', archivedAt: 1234 } };
  const sizes = [['active-new', 2000], ['archived-old', 9000]];
  const active = await sessionsRouteContext({ rows, archive, sizes, url: 'http://localhost/api/sessions?range=all' });
  assert.deepEqual(Array.from(active.sessions, row => row.id), ['active-new']);
  assert.equal(active.totalBytes, 2000);
  assert.equal(active.archivedCount, 1);
  assert.equal(active.archivedBytes, 9000);
  const archived = await sessionsRouteContext({ rows, archive, sizes, url: 'http://localhost/api/sessions?range=today&archived=1' });
  assert.deepEqual(Array.from(archived.sessions, row => row.id), ['archived-old']);
  assert.equal(archived.sessions[0].archivedAt, 1234);
  assert.equal(archived.totalBytes, 9000);
  assert.equal(archived.archivedView, true);
});

test('one-click archive counts and archives only inactive sessions and validates days', async () => {
  const rows = [
    { id: 'old', user_id: 'owner', title: 'Old', status: 'Sent', last_activity_at: 1 },
    { id: 'recent', user_id: 'owner', title: 'Recent', status: 'Sent', last_activity_at: Date.now() },
    { id: 'draft', user_id: 'owner', title: '', status: 'Pending', last_activity_at: 1 },
  ];
  const archived = [];
  const context = {
    req: { method: 'POST' }, p: '/api/sessions/archive-inactive', res: {},
    DATA_DIR: '', PROFILE: { dataRoot: '' }, SESSION_ARCHIVE_DAYS_MAX: 3650,
    currentAccount: () => ({ uid: 'owner' }),
    isEmptyPendingDraftRow,
    readBody: req => Promise.resolve(req.body),
    sqliteQuery: async (sql, params) => { assert.match(sql, /last_activity_at/); return rows; },
    readSessionArchiveMap: () => ({}),
    sessionSync: { readSessionSizes: async () => new Map([['old', 100], ['recent', 200]]) },
    archiveSessionRows: candidates => { archived.push(...candidates.map(row => row.id)); return candidates.length; },
    log() {},
    json: (_, status, body) => { assert.ok(status === 200 || status === 400); return { status, body }; },
  };
  const start = daemon.indexOf("  if (req.method === 'POST' && p === '/api/sessions/archive-inactive')");
  const end = daemon.indexOf('  // 真实鼠标点击', start);
  const serve = vm.runInNewContext('(async function serve(req, res) {' + daemon.slice(start, end) + '})', context);
  const bad = await serve({ method: 'POST', body: { days: 0 } }, {});
  assert.equal(bad.status, 400);
  const preview = await serve({ method: 'POST', body: { days: 30, preview: true } }, {});
  assert.equal(preview.status, 200);
  assert.equal(preview.body.count, 1, 'recent and empty draft sessions are excluded');
  assert.equal(preview.body.bytes, 100);
  assert.equal(archived.length, 0, 'preview must not archive anything');
  const applied = await serve({ method: 'POST', body: { days: 30 } }, {});
  assert.equal(applied.body.archived, 1);
  assert.deepEqual(archived, ['old']);
});

test('archive controls use existing segmented/button/modal patterns', () => {
  assert.match(inject, /id="wbs-sess-view-seg"/);
  assert.match(inject, /data-view="time" title="按最近活动时间倒序显示">时间倒序/);
  assert.match(inject, /id="wbs-sess-archive-idle"/);
  assert.match(inject, /id="wbs-sess-archived-toggle"/);
  assert.match(inject, /id="wbs-sess-archive-selected"/);
  assert.match(inject, /id="wbs-sess-unarchive-selected"/);
  assert.match(inject, /\/api\/sessions\/archive-inactive/);
  assert.match(inject, /type="radio" name="wbs-archive-days"/);
  assert.match(daemon, /sessions\/archive-inactive/);
});
