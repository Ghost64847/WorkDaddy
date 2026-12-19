'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {replaceNativeSession}=require('../scripts/codebuddy-native.js');
const original={account:{uid:'old'},auth:{accessToken:'fixture-old'}};
const next={account:{uid:'new'},auth:{accessToken:'fixture-new'}};
function service(){const events=[];return {events,currentSession:original,initialized:Promise.resolve(),storeSession:async function(s){events.push('store:'+s.account.uid);},_onDidChangeSession:{fire:s=>events.push('notify:'+s.account.uid)},scheduleRefresh:()=>events.push('schedule')};}
test('native operations share the inspector socket and release it only after the last one', async () => {
  const { createNativeLease } = require('../scripts/codebuddy-native');
  let closes = 0;
  const lease = createNativeLease({ close: () => { closes++; }, idleMs: 5 });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const first = lease.run(async () => { await gate; });
  const second = lease.run(async () => {});
  await second;
  assert.equal(closes, 0, 'a finishing worker must not close the socket under another worker');
  release();
  await first;
  assert.equal(closes, 0, 'the idle close is delayed so queued work can reuse the socket');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(closes, 1);
  lease.run(async () => {});
  await new Promise(resolve => setTimeout(resolve, 0));
  lease.closeNow();
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(closes, 2, 'closeNow must cancel the delayed close and close exactly once');
});

test('native call paths never close the socket from inside a single operation', () => {
  const source=require('node:fs').readFileSync(require('node:path').join(__dirname,'..','scripts','codebuddy-native.js'),'utf8');
  const block=source.slice(source.indexOf('async function call('),source.indexOf('async function callSession('));
  assert.match(block,/lease\.run\(/);
  assert.doesNotMatch(block,/close\(\)/);
});

test('native switch persists, publishes and schedules without quitting or relaunching',async()=>{
  const s=service();assert.deepEqual(await replaceNativeSession.call(s,next),{uid:'new'});
  assert.deepEqual(s.events,['store:new','notify:new','schedule']);assert.equal(s.currentSession,next);
});
test('native switch rolls back a failed publish and refuses refresh races',async()=>{
  const s=service();s._onDidChangeSession.fire=x=>{if(x===next)throw Error('fail');s.events.push('notify:old');};
  await assert.rejects(replaceNativeSession.call(s,next),/原登录态/);
  assert.equal(s.currentSession,original);assert.deepEqual(s.events,['store:new','store:old','notify:old','schedule']);
  s.refreshInFlight=true;await assert.rejects(replaceNativeSession.call(s,next),/正在更新/);
});
test('invalid backups never reach native storage',async()=>{
  const s=service();await assert.rejects(replaceNativeSession.call(s,{account:{uid:'x'}}),/无效/);assert.deepEqual(s.events,[]);
});

test('a failed native write never deletes the previous encrypted session', async () => {
  const s = service();
  s.storeSession = async session => { if (session === next) throw new Error('storage unavailable'); s.events.push('store:'+session.account.uid); };
  s.storageService = { remove: async () => s.events.push('remove') };
  await assert.rejects(replaceNativeSession.call(s, next), /原登录态/);
  assert.deepEqual(s.events, ['store:old','notify:old','schedule']);
  assert.equal(s.currentSession, original);
});

test('a failed switch from logged-out state removes the new encrypted identity', async () => {
  const s = service(); s.currentSession = undefined;
  s.storageService = {remove:async () => s.events.push('remove')};
  s.getStorageKey = () => 'fixture';
  s._onDidChangeSession.fire = value => { if(value) throw Error('fail'); };
  await assert.rejects(replaceNativeSession.call(s,next), /已恢复/);
  assert.equal(s.currentSession, undefined);
  assert.deepEqual(s.events, ['store:new','remove','schedule']);
  assert.equal(s.refreshInFlight, false);
});
test('native switching excludes a concurrent transaction and fake logout never revokes tokens', async () => {
  const s = service(); let finish;
  s.storeSession = () => new Promise(resolve => { finish = resolve; });
  const first = replaceNativeSession.call(s, next);
  await Promise.resolve();
  await assert.rejects(replaceNativeSession.call(s, original), /正在更新/);
  finish(); await first;
  s.storageService = {remove:async () => s.events.push('remove')};
  s.getStorageKey = () => 'fixture';
  s._onDidChangeSession.fire = value => s.events.push(value ? 'login' : 'logout');
  await replaceNativeSession.call(s, null);
  assert.equal(s.currentSession, undefined);
  assert.ok(s.events.includes('remove'));
});

test('native session changes persist before notifying both renderer generations, reject stale/running sessions',async()=>{
  const {writeNativeSessions}=require('../scripts/codebuddy-native');
  const before={conversationId:'fixture',userId:'u1',updatedAt:1,deletedAt:2};
  const events=[];
  const s={_sessions:new Map([['fixture',before]]),_newSessions:new Set(),enqueueV2Write:fn=>fn(),
    _db:{updateItems:async()=>events.push('persist')},nextV2Revision:()=>3,
    broadcastV2:()=>events.push('v2'),notifyAgentManager:()=>events.push('legacy')};
  const next={...before,deletedAt:null,updatedAt:4};
  await writeNativeSessions.call(s,[{id:'fixture',before,after:next}]);
  assert.equal(s._sessions.get('fixture').deletedAt,undefined);
  assert.deepEqual(events,['persist','v2','legacy']);
  await assert.rejects(writeNativeSessions.call(s,[{id:'fixture',before,after:next}]),/已变化/);
  s._sessions.set('fixture',{...next,status:'Working'});
  await assert.rejects(writeNativeSessions.call(s,[{id:'fixture',before:s._sessions.get('fixture'),after:null}]),/正在运行/);
});

/* CodeBuddy 5.x: auth service sits in a 26-binding closure, and sessions live in
   the v2 catalog behind codebuddy:sessionBus:v2:*. These tests pin both seams. */

function fakeAuthTransport(memberCount, matchName) {
  const tree = {
    root: { internalProperties: [{ name: '[[Scopes]]', value: { objectId: 'scopeList' } }], result: [] },
    scopeList: { result: [
      { name: '0', value: { type: 'object', description: 'Closure (handle)', objectId: 'outer' } },
      { name: '1', value: { type: 'object', description: 'Module', objectId: 'module' } },
    ] },
    outer: { result: [
      { name: 't', value: { type: 'function', objectId: 'inner' } },
      { name: 'e', value: { type: 'string' } },
    ] },
    inner: { internalProperties: [{ name: '[[Scopes]]', value: { objectId: 'innerScopes' } }], result: [] },
    innerScopes: { result: [{ name: '0', value: { type: 'object', description: 'Closure', objectId: 'bigClosure' } }] },
    bigClosure: { result: Array.from({ length: memberCount }, (_, i) => ({ name: 'v' + i, value: { type: 'object', objectId: 'obj' + i } })) },
  };
  return async (method, params) => {
    if (method === 'Runtime.evaluate') return { result: { type: 'function', objectId: 'root' } };
    if (method === 'Runtime.getProperties') return tree[params.objectId];
    if (method === 'Runtime.callFunctionOn') return { result: { value: params.objectId === matchName } };
    throw new Error('unexpected ' + method);
  };
}

test('auth discovery accepts the wider closure used by CodeBuddy 5.x but still bounds the scan', async () => {
  const { findNativeService } = require('../scripts/codebuddy-native');
  const predicate = function () { return typeof this.getCurrentSessionAsync === 'function'; };
  assert.equal(await findNativeService(fakeAuthTransport(26, 'obj5'), 'vscode:genie:auth:getSession', predicate), 'obj5');
  await assert.rejects(findNativeService(fakeAuthTransport(120, 'obj100'), 'vscode:genie:auth:getSession', predicate), /结构不兼容/);
});

test('v2 session kind prefers the session bus over the removed legacy channel', async () => {
  const { detectSessionKind } = require('../scripts/codebuddy-native');
  assert.equal(await detectSessionKind(async () => ({ result: { value: { v2: true, legacy: true } } })), 'v2');
  assert.equal(await detectSessionKind(async () => ({ result: { value: { v2: false, legacy: true } } })), 'legacy');
  assert.equal(await detectSessionKind(async () => ({ result: { value: { v2: false, legacy: false } } })), null);
});

function v2Service(rows) {
  const calls = [];
  const catalog = {
    db: { all: async () => [...new Set([...rows.values()].map(row => row.userId))].map(userId => ({ user_id: userId })) },
    listAll: async userId => [...rows.values()].filter(row => row.userId === userId),
    readOwned: async (_tx, id, userId, includeDeleted) => {
      const row = rows.get(id);
      if (!row || row.userId !== userId) return undefined;
      if (!includeDeleted && row.deletedAt != null) return undefined;
      return row;
    },
    nextRevision: async () => 9,
    softDelete: async ({ conversationId }) => {
      const row = rows.get(conversationId);
      if (!row) return undefined;
      const next = { ...row, deletedAt: 123, revision: 9 };
      rows.set(conversationId, next);
      return next;
    },
    createPending: async input => {
      const session = {
        conversationId: input.conversationId, userId: input.userId, cwd: input.workspace,
        title: input.title, status: input.status, isPlayground: !!input.isPlayground,
        createdAt: input.createdAt, updatedAt: input.createdAt, revision: 9,
      };
      rows.set(session.conversationId, session);
      calls.push(['createPending', input]);
      return session;
    },
    rename: async input => {
      const row = rows.get(input.conversationId);
      const next = { ...row, customTitle: input.title, revision: 10 };
      rows.set(input.conversationId, next);
      calls.push(['rename', input]);
      return next;
    },
    withImmediateTransaction: async fn => fn({
      run: async (sql, params) => { calls.push(['run', sql.replace(/\s+/g, ' ').trim(), params]); return { changes: 1 }; },
    }),
  };
  const service = {
    catalog: async () => catalog,
    enqueueV2Write: fn => fn(),
    broadcastV2: (...args) => calls.push(['broadcast', ...args]),
    _runtimeOverlay: { clear: (...args) => calls.push(['clear', ...args]) },
  };
  return { service, calls, rows };
}

test('v2 session writes update official columns under revision guard and broadcast', async () => {
  const { writeNativeSessionsV2 } = require('../scripts/codebuddy-native');
  const before = { conversationId: 's1', userId: 'u1', title: 'a', status: 'Pending', cwd: '/w', pinned: false, updatedAt: 1, revision: 5 };
  const after = { ...before, title: 'b', pinned: true, pinnedAt: 7, updatedAt: 3 };
  const { service, calls, rows } = v2Service(new Map([['s1', before]]));
  await writeNativeSessionsV2.call(service, [{ id: 's1', before, after }]);
  const run = calls.find(call => call[0] === 'run');
  assert.match(run[1], /UPDATE conversations SET title = \?, pinned = \?, pinned_at = \?, last_message_at = \?, revision = \?, updated_by = \?/);
  assert.deepEqual(run[2].slice(0, 4), ['b', 1, 7, 3]);
  assert.equal(calls.some(call => call[0] === 'broadcast' && call[1] === 'upsert'), true);
  rows.set('s1', { ...before, revision: 6 });
  await assert.rejects(writeNativeSessionsV2.call(service, [{ id: 's1', before, after }]), /已变化/);
  rows.set('s1', { ...before, status: 'Working' });
  await assert.rejects(writeNativeSessionsV2.call(service, [{ id: 's1', before: { ...before, status: 'Working' }, after }]), /正在运行/);
});

test('v2 session writes create, rename and soft-delete through the catalog', async () => {
  const { writeNativeSessionsV2 } = require('../scripts/codebuddy-native');
  const created = { userId: 'u1', cwd: '/w', title: 'copied', customTitle: '我的会话', status: 'Pending', createdAt: 42 };
  const { service, calls, rows } = v2Service(new Map());
  await writeNativeSessionsV2.call(service, [{ id: 'new-id', before: null, after: created }]);
  assert.equal(calls.some(call => call[0] === 'createPending' && call[1].conversationId === 'new-id'), true);
  assert.equal(calls.some(call => call[0] === 'rename' && call[1].title === '我的会话'), true);
  assert.equal(rows.get('new-id').customTitle, '我的会话');
  const before = { ...rows.get('new-id'), revision: 10 };
  await writeNativeSessionsV2.call(service, [{ id: 'new-id', before, after: null }]);
  assert.equal(rows.get('new-id').deletedAt, 123);
  assert.equal(calls.some(call => call[0] === 'broadcast' && call[1] === 'delete'), true);
  assert.equal(calls.some(call => call[0] === 'clear'), true);
});

test('v2 session writes move ownership and reject unsupported workspace edits', async () => {
  const { writeNativeSessionsV2 } = require('../scripts/codebuddy-native');
  const before = { conversationId: 's1', userId: 'u1', cwd: '/w', title: 'a', status: 'Pending', revision: 5, updatedAt: 1 };
  const moved = { ...before, userId: 'u2', updatedAt: 2 };
  const { service, calls } = v2Service(new Map([['s1', before]]));
  await writeNativeSessionsV2.call(service, [{ id: 's1', before, after: moved }]);
  const run = calls.find(call => call[0] === 'run');
  assert.match(run[1], /user_id = \?/);
  assert.equal(run[2].includes('u2'), true);
  await assert.rejects(writeNativeSessionsV2.call(service, [{ id: 's1', before, after: { ...before, cwd: '/other' } }]), /不支持修改会话工作区/);
});

test('v2 ownership-only batches commit in a single transaction and broadcast every session', async () => {
  const { writeNativeSessionsV2 } = require('../scripts/codebuddy-native');
  const rows = new Map([
    ['s1', { conversationId: 's1', userId: 'u1', cwd: '/w', title: 'a', status: 'Completed', revision: 5, updatedAt: 1 }],
    ['s2', { conversationId: 's2', userId: 'u1', cwd: '/w', title: 'b', status: 'Completed', revision: 6, updatedAt: 2 }],
  ]);
  const calls = [];
  let revision = 10;
  const catalog = {
    readOwned: async (_tx, id, userId) => (rows.get(id)?.userId === userId ? rows.get(id) : undefined),
    nextRevision: async () => ++revision,
    withImmediateTransaction: async fn => {
      calls.push(['tx']);
      return fn({
        run: async (sql, params) => {
          calls.push(['run', sql, params]);
          const row = rows.get(params[3]);
          if (!row) return { changes: 0 };
          rows.set(row.conversationId, { ...row, userId: params[0], revision: params[1] });
          return { changes: 1 };
        },
      });
    },
  };
  const service = {
    catalog: async () => catalog,
    enqueueV2Write: fn => fn(),
    broadcastV2: (...args) => calls.push(['broadcast', ...args]),
  };
  const changes = [...rows.values()].map(row => ({ id: row.conversationId, before: { ...row }, after: { ...row, userId: 'u2' } }));
  const result = await writeNativeSessionsV2.call(service, changes);
  assert.deepEqual(result, { changed: 2 });
  assert.equal(calls.filter(call => call[0] === 'tx').length, 1, 'a large ownership migration must not start one transaction per session');
  assert.equal(calls.filter(call => call[0] === 'run').length, 2);
  assert.equal(calls.filter(call => call[0] === 'broadcast' && call[1] === 'upsert').length, 2);
  assert.equal(rows.get('s1').userId, 'u2');
  assert.equal(rows.get('s2').userId, 'u2');
});

test('v2 session items expose every account from the catalog', async () => {
  const { readSessionItemsV2 } = require('../scripts/codebuddy-native');
  const rows = new Map([
    ['s1', { conversationId: 's1', userId: 'u1', title: 'a' }],
    ['s2', { conversationId: 's2', userId: 'u2', title: 'b', deletedAt: 5 }],
  ]);
  const { service } = v2Service(rows);
  const items = await readSessionItemsV2.call(service);
  assert.deepEqual(items.map(item => item.key).sort(), ['session:s1', 'session:s2']);
  assert.equal(JSON.parse(items.find(item => item.key === 'session:s2').value).userId, 'u2');
});
