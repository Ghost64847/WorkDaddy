'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const lib = require('../scripts/lib.js');
const { auditAutoCopyConfig, validateDuplicateMergeMembers } = require('../scripts/auto-copy-audit.js');
const { createSessionExportJobs } = require('../scripts/session-transfer.js');
const daemonSource = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');
const injectSource = fs.readFileSync(path.join(__dirname, '../scripts/inject.js'), 'utf8');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-extra-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('duplicate audit reports live duplicates, stale members and missing mappings without touching data', (t) => {
  const dir = tempDir(t);
  lib.writeMetaForTest ? null : null;
  // meta is internal to lib; write it directly in the same shape used by the app
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    accounts: {},
    autoCopy: {
      version: 2, allSessions: false,
      sessions: {
        lin: { enabled: true, members: [{ uid: 'one', id: 'a' }, { uid: 'one', id: 'b' }, { uid: 'two', id: 'gone' }] },
      },
      sessionIndex: { one: { a: 'lin', b: 'lin' }, two: { gone: 'lin' } },
      workspaces: {},
      copies: { '["lin","two"]': { targetId: 'missing-target' } },
    },
  }));
  const config = lib.readAutoCopyConfig(dir);
  const audit = auditAutoCopyConfig(config, [
    { id: 'a', user_id: 'one', title: 'A', deleted_at: null },
    { id: 'b', user_id: 'one', title: 'B', deleted_at: null },
  ]);
  assert.equal(audit.counts.duplicateMembers, 1);
  assert.equal(audit.counts.staleMembers, 1);
  assert.equal(audit.counts.missingTargets, 1);
  assert.deepEqual(audit.duplicateMembers[0].ids, ['a', 'b']);
  assert.equal(validateDuplicateMergeMembers(config.sessions.lin, 'one', 'a', 'b').ok, true);
  assert.equal(validateDuplicateMergeMembers(config.sessions.lin, 'one', 'a', 'a').ok, false);
});

test('stale sync records can be previewed and pruned without deleting sessions', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    accounts: {},
    autoCopy: {
      version: 2,
      sessions: {
        lin: { enabled: true, members: [{ uid: 'one', id: 'a' }, { uid: 'two', id: 'gone' }] },
        dead: { enabled: true, members: [{ uid: 'one', id: 'also-gone' }] },
      },
      sessionIndex: { one: { a: 'lin', 'also-gone': 'dead' }, two: { gone: 'lin' } },
      workspaces: {},
      copies: { '["lin","two"]': { targetId: 'gone' }, '["lin","one"]': { targetId: 'a' } },
    },
  }));
  const existing = new Set(['a']);
  const preview = lib.pruneAutoCopyStaleEntries(dir, existing, { dryRun: true });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.removedMembers, 2);
  assert.equal(preview.removedCopies, 1);
  assert.ok(lib.readAutoCopyConfig(dir).sessions.dead, 'dry run must not modify meta');
  const result = lib.pruneAutoCopyStaleEntries(dir, existing);
  assert.equal(result.changed, true);
  const config = lib.readAutoCopyConfig(dir);
  assert.deepEqual(config.sessions.lin.members, [{ uid: 'one', id: 'a' }]);
  assert.equal(config.sessions.dead, undefined);
  assert.equal(config.sessionIndex.two, undefined);
  assert.equal(config.copies['["lin","one"]'].targetId, 'a');
  assert.equal(config.copies['["lin","two"]'], undefined);
});

test('restoring a deleted copy clears the lineage deletion exclusion for that account only', (t) => {
  const dir = tempDir(t);
  lib.setAutoCopyRule(dir, { uid: 'one', kind: 'session', key: 'a', enabled: true });
  const lineageId = lib.getAutoCopySession(dir, 'one', 'a').lineageId;
  lib.addAutoCopySessionMember(dir, lineageId, 'two', 'b');
  lib.recordSessionDeletion(dir, [{ id: 'b', user_id: 'two' }], { preserveMembers: true });
  assert.equal(lib.isAutoCopyTargetExcluded(dir, lineageId, 'two'), true);
  assert.equal(lib.clearAutoCopyDeletionExclusions(dir, [{ id: 'b', user_id: 'two' }]), 1);
  assert.equal(lib.isAutoCopyTargetExcluded(dir, lineageId, 'two'), false);
  assert.equal(lib.clearAutoCopyDeletionExclusions(dir, [{ id: 'b', user_id: 'two' }]), 0);
});

test('session export jobs forward the attachment option to the exporter', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const jobs = createSessionExportJobs({
    prepare: async (ids, options) => { calls.push({ ids, options }); return [{ record: { id: ids[0] }, files: [{ path: 'projects/p/a.jsonl', source: path.join(dir, 'transcript.jsonl'), size: 2 }] }]; },
    directory: async () => dir,
    brand: 'WorkDaddy',
    write: async (file) => { fs.writeFileSync(file, 'archive'); },
  });
  jobs.start(['a'], 'password', { includeAttachments: false });
  const done = await jobs.wait();
  assert.equal(done.status, 'completed');
  assert.deepEqual(calls[0].options, { includeAttachments: false });
  assert.match(daemonSource, /isSessionTranscriptArchivePath\(entry\.path, id\)/);
  assert.match(daemonSource, /includeAttachments: body\.includeAttachments !== false/);
});

function searchHarness(t) {
  const root = tempDir(t);
  fs.mkdirSync(path.join(root, 'projects', 'p'), { recursive: true });
  fs.writeFileSync(path.join(root, 'projects', 'p', 's1.jsonl'), JSON.stringify({ type: 'message', role: 'user', content: [{ text: '这是关于猫猫旅行的对话内容' }] }) + '\n');
  const rows = [
    { id: 's1', user_id: 'one', title: '普通标题', custom_title: '', cwd: '/repo', updated_at: 10, last_activity_at: 10 },
    { id: 's2', user_id: 'two', title: '重要会议记录', custom_title: '', cwd: '/repo', updated_at: 20, last_activity_at: 20 },
  ];
  const start = daemonSource.indexOf('function extractSessionSearchText(');
  const end = daemonSource.indexOf('function accountPoolSourceProfiles(', start);
  const ctx = vm.createContext({
    PROFILE: { kind: 'workbuddy', dataRoot: root },
    sqliteQuery: async () => rows,
    fs, path, Buffer,
  });
  vm.runInContext(daemonSource.slice(start, end), ctx);
  return { ctx, root };
}

test('local session search matches titles and transcript content across accounts', async (t) => {
  const h = searchHarness(t);
  const title = await h.ctx.searchLocalSessions('会议');
  assert.equal(title.results.length, 1);
  assert.equal(title.results[0].id, 's2');
  assert.equal(title.results[0].matched, 'title');
  const body = await h.ctx.searchLocalSessions('猫猫旅行');
  assert.equal(body.results.length, 1);
  assert.equal(body.results[0].id, 's1');
  assert.equal(body.results[0].matched, 'content');
  assert.match(body.results[0].snippet, /猫猫旅行/);
});

test('account bridge lists same-region other product accounts and refuses to overwrite existing backups', (t) => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'current');
  const otherDir = path.join(root, 'other');
  fs.mkdirSync(path.join(dataDir, 'accounts'), { recursive: true });
  fs.mkdirSync(path.join(otherDir, 'accounts'), { recursive: true });
  fs.writeFileSync(path.join(otherDir, 'accounts', 'new-uid.info'), JSON.stringify({ account: { uid: 'new-uid', nickname: '小号' }, auth: { accessToken: 't' } }));
  fs.writeFileSync(path.join(dataDir, 'accounts', 'old-uid.info'), JSON.stringify({ account: { uid: 'old-uid', nickname: '已有' }, auth: { accessToken: 't' } }));
  const start = daemonSource.indexOf('function accountPoolSourceProfiles(');
  const end = daemonSource.indexOf('// ===== 共享会话池', start);
  const ctx = vm.createContext({
    PROFILE: { id: 'workbuddy-cn', region: 'cn' }, DATA_DIR: dataDir, fs, path,
    listProfiles: () => [
      { id: 'workbuddy-cn', region: 'cn', capabilities: { accounts: true } },
      { id: 'workbuddy-ai', region: 'intl', capabilities: { accounts: true } },
      { id: 'codebuddy-cn', name: 'CodeBuddy CN', region: 'cn', capabilities: { accounts: true } },
    ],
    profileDataDir: (profile) => profile.id === 'codebuddy-cn' ? otherDir : path.join(root, profile.id),
    wdCompatDecryptAuthJson: (x) => x,
    wdCompatText: (x) => String(x || ''),
    parseAuthJson: (x) => !!(x && x.account && x.auth && x.auth.accessToken),
  });
  vm.runInContext(daemonSource.slice(start, end), ctx);
  const products = ctx.listAccountPoolCandidates();
  assert.equal(products.length, 1);
  assert.equal(products[0].profileId, 'codebuddy-cn');
  assert.equal(products[0].accounts.length, 1);
  assert.equal(products[0].accounts[0].nickname, '小号');
  assert.equal(products[0].accounts[0].existing, false);
  assert.equal(ctx.accountPoolFileFor('codebuddy-cn', 'new-uid').uid, 'new-uid');
  assert.throws(() => ctx.accountPoolFileFor('workbuddy-ai', 'x'), /来源账号库不可用/);
});

test('new session/account UI surfaces are wired and translated', () => {
  for (const id of ['wbs-sess-search']) {
    assert.match(injectSource, new RegExp('id="' + id + '"'));
  }
  for (const id of ['wbs-sess-refresh', 'wbs-sess-duplicates', 'wbs-sess-connections', 'wbs-sess-purge']) {
    assert.doesNotMatch(injectSource, new RegExp('id="' + id + '"'), 'toolbar cleanup should remove ' + id);
  }
  assert.match(injectSource, /data-act="account-pool"/);
  assert.match(injectSource, /showAttachmentOption: true/);
  assert.match(injectSource, /includeAttachments: !transferOptions \|\| transferOptions\.includeAttachments !== false/);
  assert.match(daemonSource, /p === '\/api\/sessions\/purge-deleted'/);
  assert.match(daemonSource, /p === '\/api\/sessions\/duplicates\/prune'/);
  assert.match(daemonSource, /p === '\/api\/accounts\/pool\/import'/);
});

test('official scheduled task scope controls and pool backup restore are surfaced', () => {
  assert.match(injectSource, /id="wbs-sess-official-scope-select"/);
  assert.doesNotMatch(injectSource, /id="wbs-sess-official-list"/);
  assert.match(injectSource, /id="wbs-shared-pool-restore"/);
  assert.match(daemonSource, /p === '\/api\/official-automations\/scope'/);
  assert.match(daemonSource, /p === '\/api\/official-automations\/delete'/);
  assert.match(daemonSource, /action === 'restore-backup'/);
  assert.match(daemonSource, /function dedupeSharedPoolSpaces/);
  assert.match(daemonSource, /function migrateCodeBuddyPoolOwnership/);
});

test('three sync modes switch off/session/pool and preserve auto-sync rules', (t) => {
  const dir = tempDir(t);
  lib.setAutoCopyAllSessions(dir, true);
  lib.setAutoCopyRule(dir, { uid: 'one', kind: 'session', key: 'a', enabled: true });
  lib.setAutoCopyRule(dir, { uid: 'one', kind: 'workspace', key: '/repo', enabled: true });
  assert.equal(lib.readSessionSyncMode(dir), 'session');
  assert.equal(lib.writeSessionSyncMode(dir, 'off'), 'off');
  // 不同步期间规则被屏蔽（列表标记与规划不生效）
  assert.equal(lib.getAutoCopyRules(dir, 'one').allSessions, false);
  assert.deepEqual(lib.getAutoCopyRules(dir, 'one').sessionIds, []);
  assert.deepEqual(lib.getAutoCopyRules(dir, 'one').workspaces, []);
  // 切回同步会话后原规则完整恢复
  assert.equal(lib.writeSessionSyncMode(dir, 'session'), 'session');
  assert.equal(lib.getAutoCopyRules(dir, 'one').allSessions, true);
  assert.deepEqual(lib.getAutoCopyRules(dir, 'one').sessionIds, ['a']);
  assert.deepEqual(lib.getAutoCopyRules(dir, 'one').workspaces, ['/repo']);
  // 切到共享会话池再切回同步会话，原规则仍然存在
  lib.writeSharedSessionPool(dir, { enabled: true });
  assert.equal(lib.readSessionSyncMode(dir), 'pool');
  lib.writeSharedSessionPool(dir, { enabled: false });
  lib.writeSessionSyncMode(dir, 'session');
  assert.equal(lib.readSessionSyncMode(dir), 'session');
  assert.equal(lib.getAutoCopyRules(dir, 'one').allSessions, true);
  assert.deepEqual(lib.getAutoCopyRules(dir, 'one').sessionIds, ['a']);
  assert.deepEqual(lib.getAutoCopyRules(dir, 'one').workspaces, ['/repo']);
  assert.match(injectSource, /id="wbs-sess-sync-mode-select"/);
  assert.match(daemonSource, /p === '\/api\/sessions\/sync-mode'/);
  assert.match(daemonSource, /p === '\/api\/sessions\/connections'/);
});

test('low-load mode and sync mode UI controls are present', () => {
  assert.match(injectSource, /id="wbs-low-load"/);
  assert.match(injectSource, /LOW_LOAD_KEY = 'workdaddy\.low-load\.' \+ PROFILE_ID/);
  assert.match(injectSource, /wbs-low-load/);
  assert.match(injectSource, /id="wbs-sess-sync-mode-select"/);
  assert.match(injectSource, /function updateHy4QuotaChip\(\)/);
  assert.match(injectSource, /\.wbs-hy4-quota\{/);
});
