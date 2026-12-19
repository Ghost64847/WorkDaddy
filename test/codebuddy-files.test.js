'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const sync=require('../scripts/session-sync');
const {createCodeBuddyFiles}=require('../scripts/codebuddy-files');
function fixture(t,options={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'codedaddy-files-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const files=createCodeBuddyFiles({root,sync,...options}),cwd='/fixture';
  files.register({id:'source',user_id:'user-a',cwd,title:'Fixture'});
  files.register({id:'target',user_id:'user-b',cwd,title:'Fixture'});
  const base=path.join(root,'user-a','CodeBuddyIDE','user-a','history',crypto.createHash('md5').update(path.normalize(cwd)).digest('hex'));
  fs.mkdirSync(path.join(base,'source','messages'),{recursive:true});
  fs.writeFileSync(path.join(base,'index.json'),JSON.stringify({conversations:[{id:'source',type:'craft',name:'Fixture',createdAt:'2026-01-01',lastMessageAt:'2026-01-01'}],current:'source'}));
  fs.writeFileSync(path.join(base,'source','index.json'),JSON.stringify({messages:[{id:'message',role:'user'}],requests:[]}));
  fs.writeFileSync(path.join(base,'source','messages','message.json'),JSON.stringify({id:'message',role:'user',message:'fixture',extra:{conversationId:'source'}}));
  return {root,files,base};
}
test('backup aliases resolve to official owners before native history paths are constructed',t=>{
  const {root,base}=fixture(t);
  const files=createCodeBuddyFiles({root,sync,resolveAccountUid:uid=>uid==='enterprise-backup'?'user-a':uid});
  files.register({id:'source',user_id:'enterprise-backup',cwd:'/fixture'});
  assert.equal(files.snapshot(null,'source').records.length,1);
  assert.ok(files.collect('source').every(file=>file.source.startsWith(base)));
  assert.equal(fs.existsSync(path.join(root,'enterprise-backup')),false);
});
test('native history copy uses the shared guarded transaction and publishes a complete workspace index',async t=>{
  const {root,files}=fixture(t);
  const source=files.snapshot(null,'source',['target']),target=files.snapshot(null,'target',['source']);
  assert.equal(source.records.length,1);assert.equal(target.records,null);
  const result=await sync.applySnapshotAsync(source,target,{backupRoot:path.join(root,'backups'),commit:async verify=>{await verify();await files.publish('target','source');}});
  assert.ok(result.copiedBytes>0);
  assert.equal(sync.compareSnapshots(files.snapshot(null,'source',['target']),files.snapshot(null,'target',['source'])).kind,'equal');
  const copied=files.collect('target');assert.equal(copied.length,2);
  const message=JSON.parse(fs.readFileSync(copied.find(f=>f.path.includes('/messages/')).source));assert.equal(message.extra.conversationId,'target');assert.equal(message.message,'fixture');
  const index=JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(copied[0].source)),'index.json')));assert.equal(index.conversations[0].id,'target');
});
test('native history copy rolls files back when metadata commit fails',async t=>{
  const {root,files}=fixture(t);
  await assert.rejects(sync.applySnapshotAsync(files.snapshot(null,'source'),files.snapshot(null,'target'),{backupRoot:path.join(root,'backups'),commit:async()=>{throw Error('fixture failure');}}),/fixture failure/);
  assert.equal(files.snapshot(null,'target').files.size,0);
});
test('native history rejects partial messages, unknown owners, traversal and symlink paths',async t=>{
  const {files,base}=fixture(t);
  assert.throws(()=>files.snapshot(null,'unknown'),/归属/);
  assert.throws(()=>files.register({id:'x',user_id:'../escape',cwd:'/fixture'}),/无效/);
  fs.unlinkSync(path.join(base,'source','messages','message.json'));
  assert.throws(()=>files.snapshot(null,'source'),/缺少消息/);
  await assert.rejects(files.restore({record:{id:'source'},files:[{path:'workspace/sessions/source/../../escape',data:'eA=='}]},'target',false),/路径/);
});

test('ownership migration moves all native paths and rolls back on a failed native commit',async t=>{
  const {files}=fixture(t);
  const before={conversationId:'source',userId:'user-a',cwd:'/fixture'},after={...before,userId:'user-b'};
  const original=files.collect('source').map(f=>f.source);
  await assert.rejects(files.commit([{id:'source',before,after}],async()=>{throw Error('denied');}),/denied/);
  assert.deepEqual(files.collect('source').map(f=>f.source),original);
  await files.commit([{id:'source',before,after}],async()=>({changed:1}));
  assert.ok(files.collect('source').every(f=>f.source.includes(path.join('user-b','CodeBuddyIDE','user-b'))));
});

test('stale workspace index lock is reclaimed before ownership migration',async t=>{
  const {files,base}=fixture(t,{indexLockTimeoutMs:500,indexLockStaleMs:1000});
  const lock=path.join(base,'index.json.lock');
  fs.mkdirSync(lock);
  const old=new Date(Date.now()-60000);
  fs.utimesSync(lock,old,old);
  const before={conversationId:'source',userId:'user-a',cwd:'/fixture'},after={...before,userId:'user-b'};
  await files.commit([{id:'source',before,after}],async()=>({changed:1}));
  assert.ok(files.collect('source').every(file=>file.source.includes(path.join('user-b','CodeBuddyIDE','user-b'))));
  assert.equal(fs.existsSync(lock),false);
});

test('fresh workspace index lock is waited for and a persisted lock fails without partial moves',async t=>{
  const {files,base}=fixture(t,{indexLockTimeoutMs:200,indexLockStaleMs:60000});
  const lock=path.join(base,'index.json.lock');
  fs.mkdirSync(lock);
  const before={conversationId:'source',userId:'user-a',cwd:'/fixture'},after={...before,userId:'user-b'};
  const original=files.collect('source').map(file=>file.source);
  await assert.rejects(files.commit([{id:'source',before,after}],async()=>({changed:1})),/工作区会话索引正在更新/);
  assert.deepEqual(files.collect('source').map(file=>file.source),original);
  fs.rmdirSync(lock);

  fs.mkdirSync(lock);
  const release=setTimeout(()=>fs.rmdirSync(lock),60);
  t.after(()=>clearTimeout(release));
  await files.commit([{id:'source',before,after}],async()=>({changed:1}));
  assert.ok(files.collect('source').every(file=>file.source.includes(path.join('user-b','CodeBuddyIDE','user-b'))));
});

test('encrypted-transfer file mapping restores messages under a new owner and session identity',async t=>{
  const {files}=fixture(t);
  const archive={record:{id:'source'},files:files.collect('source').map(f=>({path:f.path,data:fs.readFileSync(f.source).toString('base64')}))};
  await files.restore(archive,'target',false);
  const copy=files.collect('target');const message=JSON.parse(fs.readFileSync(copy.find(f=>f.path.includes('/messages/')).source));
  assert.equal(message.extra.conversationId,'target');assert.equal(message.message,'fixture');
});

test('native deletion rolls files and workspace index back when the service rejects a running session',async t=>{
  const {files,base}=fixture(t);
  const index=fs.readFileSync(path.join(base,'index.json'),'utf8');
  await assert.rejects(files.deleteSessions(['source'],async()=>{throw Error('busy');}),/busy/);
  assert.equal(files.snapshot(null,'source').records.length,1);
  assert.equal(fs.readFileSync(path.join(base,'index.json'),'utf8'),index);
  await files.deleteSessions(['source'],async()=>({changed:1}));
  assert.equal(files.snapshot(null,'source').files.size,0);
});

test('workspace parse failures do not disclose stored text',async t=>{
  const {files,base}=fixture(t);
  fs.writeFileSync(path.join(base,'index.json'),'{private fixture');
  await assert.rejects(files.publish('target','source'),e=>!e.message.includes('private fixture') && /索引/.test(e.message));
});

test('native file-tree attachments survive the real encrypted archive codec',async t=>{
  const {root,files,base}=fixture(t);
  const tree=path.join(path.dirname(path.dirname(base)),'file-tree',path.basename(base),'source');
  fs.mkdirSync(tree,{recursive:true});fs.writeFileSync(path.join(tree,'snapshot.bin'),Buffer.from([0,1,255]));
  const {writeSessionTransfer,readSessionTransfer}=require('../scripts/session-transfer');
  const archive=path.join(root,'export.wds');
  await writeSessionTransfer(archive,[{record:{id:'source'},files:files.collect('source')}],'fixture-password');
  const decoded=await readSessionTransfer(archive,'fixture-password',path.join(root,'decoded'));
  await files.restore(decoded.sessions[0],'target',true);
  const copied=files.collect('target').find(f=>f.path.startsWith('codebuddy-file-tree/'));
  assert.ok(copied);assert.deepEqual(fs.readFileSync(copied.source),Buffer.from([0,1,255]));
});

test('size and invalidation probes use metadata without reading conversation bodies',async t=>{
  const {files}=fixture(t);
  const read=fs.readFileSync;fs.readFileSync=()=>{throw Error('content read forbidden');};
  try {
    const sizes=await files.sync.readSessionSizes(null,['source']);assert.ok(sizes.get('source')>0);
    assert.match(await files.sync.readSessionQuickFingerprintAsync(null,'source'),/^[a-f0-9]{64}$/);
  }finally{fs.readFileSync=read;}
});

// CodeBuddy 5.x stores the live transcript under <dataRoot>/projects instead
// of the extension history tree. The list must count those files too, otherwise
// every real conversation renders as 0 B.
test('session sizes include native CodeBuddy 5.x project transcripts and attachments',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'codedaddy-native-size-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const files=createCodeBuddyFiles({root:path.join(root,'ext'),nativeRoot:root,sync});
  files.register({id:'native-1',user_id:'user-a',cwd:'/fixture'});
  const project=path.join(root,'projects','Users-fixture');
  fs.mkdirSync(path.join(project,'native-1','tool-results'),{recursive:true});
  fs.writeFileSync(path.join(project,'native-1.jsonl'),Buffer.alloc(257));
  fs.writeFileSync(path.join(project,'native-1','tool-results','output.txt'),Buffer.alloc(1024));
  const sizes=await files.sync.readSessionSizes(null,['native-1']);
  assert.equal(sizes.get('native-1'),1281);
});

// CodeBuddy 5.x transcripts live outside the extension history tree. Copying a
// 5.x session must carry the jsonl transcript and its tool-results, rebind the
// destination sessionId, and compare equal without touching the legacy index.
test('native CodeBuddy 5.x transcripts participate in guarded session copies', async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'codedaddy-native-sync-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const extensionRoot=path.join(root,'ext');
  const nativeRoot=path.join(root,'native');
  const files=createCodeBuddyFiles({root:extensionRoot,nativeRoot,sync});
  files.register({id:'source',user_id:'user-a',cwd:'/fixture',title:'Fixture'});
  files.register({id:'target',user_id:'user-b',cwd:'/fixture',title:'Fixture'});
  const project=path.join(nativeRoot,'projects','Users-fixture');
  fs.mkdirSync(path.join(project,'source','tool-results'),{recursive:true});
  const lines=[
    {type:'message',role:'user',content:[{type:'input_text',text:'question'}],sessionId:'source',cwd:'/fixture'},
    {type:'message',role:'assistant',content:[{type:'text',text:'answer'}],sessionId:'source',cwd:'/fixture'},
  ];
  fs.writeFileSync(path.join(project,'source.jsonl'),lines.map(line=>JSON.stringify(line)).join('\n')+'\n');
  fs.writeFileSync(path.join(project,'source','tool-results','out.txt'),'tool output');

  const source=files.snapshot(null,'source',['target']);
  assert.equal(source.root,path.resolve(nativeRoot));
  assert.equal(source.records.length,2);
  assert.equal(source.transcriptKey,'projects/Users-fixture/__session__.jsonl');
  const target=files.snapshot(null,'target',['source']);
  assert.equal(sync.compareSnapshots(source,target).kind,'left-extends');

  const result=await sync.applySnapshotAsync(source,target,{backupRoot:path.join(root,'backups'),commit:async verify=>{await verify();}});
  assert.equal(result.copied,2);
  const targetJsonl=path.join(project,'target.jsonl');
  const copied=fs.readFileSync(targetJsonl,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.ok(copied.every(line=>line.sessionId==='target'));
  assert.equal(fs.readFileSync(path.join(project,'target','tool-results','out.txt'),'utf8'),'tool output');
  assert.equal(sync.compareSnapshots(files.snapshot(null,'source',['target']),files.snapshot(null,'target',['source'])).kind,'equal');
  assert.equal(fs.existsSync(path.join(extensionRoot,'user-b')),false,'native copies must not create a legacy history entry');
});

test('usage collection reads account history trees including deleted or unregistered sessions',async t=>{
  const {root,files,base}=fixture(t);
  const cwd='/fixture';
  const gone=path.join(root,'user-b','CodeBuddyIDE','user-b','history',crypto.createHash('md5').update(path.normalize(cwd)).digest('hex'),'gone');
  fs.mkdirSync(path.join(gone,'messages'),{recursive:true});
  fs.writeFileSync(path.join(gone,'index.json'),JSON.stringify({messages:[],requests:[{
    id:'request-1',type:'craft',state:'complete',startedAt:Date.parse('2026-09-20T10:00:00+08:00'),
    usage:{inputTokens:10,outputTokens:2},
  }]}));
  const options=files.tokenOptions();
  assert.deepEqual(options.extraFiles.map(file=>path.relative(root,file)).sort(),[
    path.join('user-a','CodeBuddyIDE','user-a','history',path.basename(base),'source','index.json'),
    path.join('user-b','CodeBuddyIDE','user-b','history',crypto.createHash('md5').update(path.normalize(cwd)).digest('hex'),'gone','index.json'),
  ]);
  assert.equal(options.sourceSession(path.join(base,'source','index.json')),'source');
  assert.equal(options.sessionAccounts.gone,'user-b');
  const {scanTokenStatsCached}=require('../scripts/token-stats.js');
  const stats=scanTokenStatsCached(root,{...options,days:7,now:Date.parse('2026-09-21T12:00:00+08:00'),accountOptions:[{uid:'user-b'}]});
  assert.deepEqual(stats.totals,{input:10,output:2,cacheRead:0,cacheWrite:0,total:12,calls:1});
  assert.equal(stats.accounts[0].account,'user-b');
});

// 枚举整棵历史树约 150ms；窗口内复用结果，刷新（refresh）必须重新扫描，
// 否则刚刚结束的会话在点击刷新后仍然看不到。
test('history index is reused inside the window and re-walked on refresh',async t=>{
  const {root,files}=fixture(t);
  assert.equal(files.tokenOptions({refresh:true}).extraFiles.length,1);
  const late=path.join(root,'user-b','CodeBuddyIDE','user-b','history',crypto.createHash('md5').update('/fixture').digest('hex'),'late');
  fs.mkdirSync(path.join(late,'messages'),{recursive:true});
  fs.writeFileSync(path.join(late,'index.json'),JSON.stringify({messages:[],requests:[]}));
  assert.equal(files.tokenOptions().extraFiles.length,1,'the cached index must be reused inside the window');
  assert.equal(files.tokenOptions({refresh:true}).extraFiles.length,2,'refresh must re-walk the history tree');
  assert.equal(files.tokenOptions().extraFiles.length,2,'the refreshed index becomes the cached one');
});

test('token history excludes owners belonging to the other CodeBuddy profile',async t=>{
  const {root,files,base}=fixture(t);
  const foreign=path.join(root,'user-b','CodeBuddyIDE','user-b','history',path.basename(path.dirname(base)),'foreign');
  fs.mkdirSync(foreign,{recursive:true});
  fs.writeFileSync(path.join(foreign,'index.json'),JSON.stringify({messages:[],requests:[]}));
  const all=files.tokenOptions({refresh:true});
  assert.equal(all.extraFiles.length,2);
  const filtered=files.tokenOptions({excludeOwners:['user-b']});
  assert.equal(filtered.extraFiles.length,1);
  assert.equal(filtered.sessionAccounts.foreign,undefined);
  assert.equal(filtered.sourceSession(path.join(foreign,'index.json')),'');
});

test('native CodeBuddy 5.x transcripts survive encrypted archive export and restore', async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'codedaddy-native-archive-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const extensionRoot=path.join(root,'ext'),nativeRoot=path.join(root,'native');
  const files=createCodeBuddyFiles({root:extensionRoot,nativeRoot,sync});
  files.register({id:'source',user_id:'user-a',cwd:'/fixture',title:'Fixture'});
  files.register({id:'target',user_id:'user-b',cwd:'/fixture',title:'Fixture'});
  const project=path.join(nativeRoot,'projects','Users-fixture');
  fs.mkdirSync(path.join(project,'source','tool-results'),{recursive:true});
  fs.writeFileSync(path.join(project,'source.jsonl'),JSON.stringify({type:'message',role:'user',content:[{type:'input_text',text:'hi'}],sessionId:'source'})+'\n');
  fs.writeFileSync(path.join(project,'source','tool-results','out.txt'),'tool output');
  const collected=files.collect('source');
  assert.deepEqual(collected.map(entry=>entry.path).sort(),['projects/Users-fixture/source.jsonl','projects/Users-fixture/source/tool-results/out.txt']);
  const archive={record:{id:'source'},files:collected.map(entry=>({path:entry.path,data:fs.readFileSync(entry.source).toString('base64')}))};
  await files.restore(archive,'target',false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(project,'target.jsonl'),'utf8')).sessionId,'target');
  assert.equal(fs.readFileSync(path.join(project,'target','tool-results','out.txt'),'utf8'),'tool output');
});
