'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {createCodeBuddySessionStore,readConversationStatuses,listRecentConversations}=require('../scripts/codebuddy-session-store.js');
function harness() {
  const rows=new Map([['a',{conversationId:'a',userId:'u1',cwd:'/workspace',title:'title',customTitle:'custom',createdAt:1,updatedAt:10}],['b',{conversationId:'b',userId:'u2',cwd:'/other',updatedAt:20,deletedAt:21}]]);
  const calls=[];
  const store=createCodeBuddySessionStore({readItems:async()=>Array.from(rows,([id,row])=>({key:'session:'+id,value:JSON.stringify(row)})),writeChanges:async changes=>{
    for(const c of changes) {calls.push(c);rows.set(c.id,c.after || {...rows.get(c.id),deletedAt:30});}
    return {changed:changes.length};
  }});
  return {rows,calls,store};
}
test('shared SQL filters, sorting, custom titles and tombstones remain correct',async()=>{
  const {store}=harness();
  assert.deepEqual(await store.all('SELECT id, custom_title FROM sessions WHERE user_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC',['u1']),[{id:'a',custom_title:'custom'}]);
  assert.deepEqual(await store.all('SELECT COUNT(*) AS count FROM sessions WHERE deleted_at IS NULL'),[{count:1}]);
  assert.deepEqual(await store.all('SELECT id FROM sessions WHERE updated_at > ? AND deleted_at IS NULL',[11]),[]);
});
test('copy, migrate and delete update native service instead of writing its database',async()=>{
  const {store,rows,calls}=harness();
  await store.run('INSERT INTO sessions (id,user_id,cwd,title) VALUES (?,?,?,?)',['new','u2','/workspace','copy']);
  assert.equal(rows.get('new').userId,'u2');
  assert.equal(calls[0].before,null);
  await store.run('UPDATE sessions SET user_id = ? WHERE id IN (?)',['u3','a']);
  assert.equal(rows.get('a').userId,'u3');
  await store.run('DELETE FROM sessions WHERE id IN (?)',['a']);
  assert.equal(rows.get('a').deletedAt,30);
  assert.deepEqual(await store.all('SELECT id FROM sessions WHERE deleted_at IS NULL'),[{id:'new'}]);
});
test('native write failures are reported and later requests can retry',async()=>{
  const store=createCodeBuddySessionStore({readItems:async()=>[],writeChanges:async()=>{throw Error('offline');}});
  await assert.rejects(store.run('INSERT INTO sessions (id) VALUES (?)',['new']),/offline/);
  assert.deepEqual(await store.all('SELECT * FROM sessions'),[]);
});

test('restoring a tombstone preserves exact metadata and timestamps',async()=>{
  const {store,rows}=harness();
  await store.run('UPDATE sessions SET deleted_at = NULL, updated_at = ? WHERE id = ?',[25,'b']);
  assert.equal(rows.get('b').deletedAt,undefined);
  assert.equal(rows.get('b').updatedAt,25);
  assert.deepEqual(await store.all('SELECT id FROM sessions WHERE deleted_at IS NULL ORDER BY updated_at DESC'),[{id:'b'},{id:'a'}]);
});

test('background migration writes do not block panel session reads',async()=>{
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const rows=new Map([['a',{conversationId:'a',userId:'u1',cwd:'/w',updatedAt:1}]]);
  const store=createCodeBuddySessionStore({
    readItems:async()=>Array.from(rows,([id,row])=>({key:'session:'+id,value:JSON.stringify(row)})),
    writeChanges:async changes=>{
      await gate;
      for(const change of changes) rows.set(change.id,change.after || {...rows.get(change.id),deletedAt:30});
      return {changed:changes.length};
    },
  });
  const pending=store.run('UPDATE sessions SET user_id = ? WHERE id = ?',['u2','a'],{background:true});
  const quick=await Promise.race([
    store.all('SELECT id, user_id FROM sessions'),
    new Promise(resolve=>setTimeout(()=>resolve('timeout'),60)),
  ]);
  assert.deepEqual(quick,[{id:'a',user_id:'u1'}],'reads must not wait for a long background ownership migration');
  release();
  await pending;
  assert.equal(rows.get('a').userId,'u2');
  assert.deepEqual(await store.all('SELECT id, user_id FROM sessions'),[{id:'a',user_id:'u2'}]);
});

test('conversation status lookup reads the native database without the inspector socket', t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'codedaddy-status-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file=path.join(root,'codebuddy.db');
  const db=new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE conversations (id TEXT PRIMARY KEY, user_id TEXT, status TEXT, deleted_at NUMERIC)');
    db.prepare('INSERT INTO conversations VALUES (?,?,?,?)').run('s1','u1','Working',null);
    db.prepare('INSERT INTO conversations VALUES (?,?,?,?)').run('s2','u1','Completed',null);
    db.prepare('INSERT INTO conversations VALUES (?,?,?,?)').run('s3','u1','Planning',7);
  } finally { db.close(); }
  assert.deepEqual(readConversationStatuses(file,['s1','s2']),[
    {id:'s1',status:'Working'},
    {id:'s2',status:'Completed'},
  ]);
  assert.deepEqual(readConversationStatuses(file,['s3']),[],'deleted rows must never block a copy');
  assert.deepEqual(readConversationStatuses(file,[]).map(row=>row.id),['s1','s2']);
});

test('recent conversation lookup is account-scoped and bounded for the limit scanner', t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'codedaddy-recent-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file=path.join(root,'codebuddy.db');
  const db=new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE conversations (id TEXT PRIMARY KEY, user_id TEXT, last_message_at NUMERIC, deleted_at NUMERIC)');
    const insert=db.prepare('INSERT INTO conversations VALUES (?,?,?,?)');
    insert.run('old','u1',100,null);
    insert.run('recent','u1',900,null);
    insert.run('foreign','u2',950,null);
    insert.run('gone','u1',960,1);
  } finally { db.close(); }
  assert.deepEqual(listRecentConversations(file,'u1',500,10),[{id:'recent',lastMessageAt:900}]);
  assert.deepEqual(listRecentConversations(file,'u1',0,1),[{id:'recent',lastMessageAt:900}]);
});
