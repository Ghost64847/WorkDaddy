'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const identityKeys = new Set(['conversationId','sessionId','conversation_id','session_id','ownerConversationId']);
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);
// CodeBuddy 5.x keeps the live transcript at
// <dataRoot>/projects/<workspace>/<id>.jsonl plus <id>/tool-results.
// Share the layout lookup with the daemon's model-limit scanner.
function nativeProjectEntriesAt(dataRoot, id) {
  if (!dataRoot || !validId(id)) return [];
  let projects;
  try { projects = fs.readdirSync(path.join(dataRoot, 'projects'), { withFileTypes: true }); }
  catch (_) { return []; }
  const entries = [];
  for (const entry of projects.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !validId(entry.name)) continue;
    const workspace = path.join(dataRoot, 'projects', entry.name);
    const jsonl = path.join(workspace, id + '.jsonl');
    const sessionDir = path.join(workspace, id);
    let jsonlStat = null, dirStat = null;
    try { jsonlStat = fs.lstatSync(jsonl); } catch (_) {}
    if (jsonlStat && (!jsonlStat.isFile() || jsonlStat.isSymbolicLink())) jsonlStat = null;
    try { dirStat = fs.lstatSync(sessionDir); } catch (_) {}
    if (dirStat && (!dirStat.isDirectory() || dirStat.isSymbolicLink())) dirStat = null;
    if (!jsonlStat && !dirStat) continue;
    entries.push({
      workspace: entry.name,
      jsonl: jsonlStat ? jsonl : '',
      jsonlSize: jsonlStat ? jsonlStat.size : 0,
      sessionDir: dirStat ? sessionDir : '',
    });
  }
  return entries;
}
function findNativeTranscripts(dataRoot, id) {
  return nativeProjectEntriesAt(dataRoot, id)
    .filter(entry => entry.jsonl && entry.jsonlSize > 0)
    .map(entry => entry.jsonl);
}

// CodeBuddy's extension owns per-account history trees. Expose their files in
// the existing archive/snapshot vocabulary so panel and sync transactions stay
// shared; never synthesize an empty WorkBuddy transcript for a native session.
function createCodeBuddyFiles({root, sync, nativeRoot: nativeDataRoot = '', resolveAccountUid = uid => uid, indexLockTimeoutMs, indexLockStaleMs}) {
  const rows = new Map();
  nativeDataRoot = nativeDataRoot ? path.resolve(nativeDataRoot) : '';
  // 工作区 index.json 与 WorkDaddy Code 官方 HistoryManager 共用 proper-lockfile
  // 目录锁：短暂占用要等待，异常退出遗留的陈旧锁允许回收；等待和回收阈值
  // 都保持有界，避免一次锁冲突让切号/启动迁移卡住几十秒。
  const INDEX_LOCK_TIMEOUT_MS = Number.isFinite(indexLockTimeoutMs) ? Math.max(0, indexLockTimeoutMs) : 5000;
  const INDEX_LOCK_STALE_MS = Number.isFinite(indexLockStaleMs) ? Math.max(1, indexLockStaleMs) : 15000;
  function parseIndex(text) {
    try { return JSON.parse(text); } catch (_) { throw Error('CodeBuddy 会话索引格式不兼容'); }
  }
  function register(row) {
    if (row) row = {...row, user_id: resolveAccountUid(row.user_id)};
    if (!row || !validId(row.id) || !validId(row.user_id) || typeof row.cwd !== 'string' || !path.isAbsolute(row.cwd)) throw Error('CodeBuddy 会话归属或工作区无效');
    rows.set(row.id, row);
  }
  // CodeBuddy 5.x keeps the live transcript at
  // <dataRoot>/projects/<workspace>/<id>.jsonl plus <id>/tool-results.
  // The extension history tree above is legacy-only; without these files a
  // 5.x session has no message records and every copy is rejected as missing.
  function nativeProjectEntries(id) {
    return nativeProjectEntriesAt(nativeDataRoot, id);
  }
  function hasNativeTranscript(id) {
    return nativeProjectEntries(id).some(entry => entry.jsonl && entry.jsonlSize > 0);
  }
  function nativeSessionFiles(id) {
    const files = [];
    const walk = (directory, prefix, workspace, sub) => {
      let children;
      try { children = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
      catch (_) { return; }
      for (const child of children) {
        if (child.name.startsWith('.') || /\.(?:lock|tmp|bak)$/.test(child.name)) continue;
        if (child.isSymbolicLink()) continue;
        const absolute = path.join(directory, child.name);
        const next = sub ? sub + '/' + child.name : child.name;
        if (child.isDirectory()) { walk(absolute, prefix, workspace, next); continue; }
        if (!child.isFile()) continue;
        files.push({
          key: prefix + '/__session__/' + next,
          relative: 'projects/' + workspace + '/' + id + '/' + next,
          sourcePath: absolute,
        });
      }
    };
    for (const entry of nativeProjectEntries(id)) {
      const prefix = 'projects/' + entry.workspace;
      if (entry.jsonl) files.push({ key: prefix + '/__session__.jsonl', relative: 'projects/' + entry.workspace + '/' + id + '.jsonl', sourcePath: entry.jsonl });
      if (entry.sessionDir) walk(entry.sessionDir, prefix, entry.workspace, '');
    }
    return files;
  }
  function useNativeSnapshot(id, aliases) {
    if (!nativeDataRoot) return false;
    if (hasNativeTranscript(id)) return true;
    return aliases.some(alias => alias !== id && hasNativeTranscript(alias));
  }
  function nativeRelative(key, id) {
    const parts = key.split('/');
    if (parts[0] !== 'projects' || parts.length < 3) throw Error('CodeBuddy 会话归档格式不兼容');
    const workspace = parts[1];
    const rest = parts.slice(2);
    if (rest.length === 1 && rest[0] === '__session__.jsonl') return 'projects/' + workspace + '/' + id + '.jsonl';
    if (rest[0] === '__session__' && rest.length >= 2) return 'projects/' + workspace + '/' + id + '/' + rest.slice(1).join('/');
    throw Error('CodeBuddy 会话归档格式不兼容');
  }
  function nativeLineSemantic(line, aliases) {
    if (!line.trim()) return '';
    let record;
    try { record = JSON.parse(line); } catch (_) { throw Error('CodeBuddy 会话文件未写完或已损坏'); }
    if (!record || typeof record !== 'object' || Array.isArray(record) || typeof record.type !== 'string') throw Error('CodeBuddy 消息格式不受支持');
    if (aliases.includes(record.sessionId)) record.sessionId = '__session__';
    return JSON.stringify(record);
  }
  function rebindNativeBytes(text, aliases, targetId) {
    return Buffer.from(text.split('\n').map(line => {
      const carriage = line.endsWith('\r');
      const body = carriage ? line.slice(0, -1) : line;
      if (!body.trim()) return line;
      let record;
      try { record = JSON.parse(body); } catch (_) { throw Error('CodeBuddy 会话文件未写完或已损坏'); }
      if (!record || typeof record !== 'object' || Array.isArray(record) || typeof record.type !== 'string') throw Error('CodeBuddy 消息格式不受支持');
      if (record.sessionId === targetId || !aliases.includes(record.sessionId)) return line;
      record.sessionId = targetId;
      return JSON.stringify(record) + (carriage ? '\r' : '');
    }).join('\n'));
  }
  function bases(id) {
    const row=rows.get(id);
    if(!row) throw Error('未找到 CodeBuddy 会话归属');
    const workspace=crypto.createHash('md5').update(path.normalize(row.cwd)).digest('hex');
    const base=[row.user_id,'CodeBuddyIDE',row.user_id];
    return [
      ['workspace/sessions', [...base,'history',workspace,id].join('/')],
      ['tasks', [...base,'plan-task',workspace,id].join('/')],
      ['file-history', [...base,'check-point',workspace,id].join('/')],
      ['codebuddy-file-tree', [...base,'file-tree',workspace,id].join('/')],
    ];
  }
  function safeUnder(base, relative) {
    const parts=relative.split('/');
    if(parts.some(p=>!p || p==='.' || p==='..' || /[\\\x00]/.test(p))) throw Error('无效的会话文件路径');
    let target=path.resolve(base);
    for(const part of parts) {
      target=path.join(target,part);
      try {if(fs.lstatSync(target).isSymbolicLink()) throw Error('会话目录包含符号链接');}
      catch(e){if(e.code!=='ENOENT')throw e;}
    }
    return target;
  }
  function safe(relative) { return safeUnder(root, relative); }
  function nativeSafe(relative) {
    if (!nativeDataRoot) throw Error('CodeBuddy 原生数据目录不可用');
    return safeUnder(nativeDataRoot, relative);
  }
  function relativeFor(key,id) {
    for(const [prefix,relative] of bases(id)) {
      const lead=prefix+'/__session__/';
      if(key.startsWith(lead)) return relative+'/'+key.slice(lead.length);
    }
    throw Error('CodeBuddy 会话归档格式不兼容');
  }
  function normalize(value,aliases) {
    if(Array.isArray(value)) return value.map(v=>normalize(v,aliases));
    if(value && typeof value==='object') return Object.fromEntries(Object.keys(value).sort().map(k=>[k,identityKeys.has(k)&&aliases.includes(value[k])?'__session__':normalize(value[k],aliases)]));
    return value;
  }
  function snapshot(_root,id,aliases=[]) {
    const known=Array.from(new Set([id,...aliases])), files=new Map();let totalBytes=0;
    const nativeMode = useNativeSnapshot(id, known);
    function attach(sourcePath, logicalKey, relative, isTranscript) {
      let stat;
      try{stat=fs.lstatSync(sourcePath);}catch(e){if(e.code==='ENOENT')return;throw e;}
      if(stat.isSymbolicLink())throw Error('会话文件包含符号链接，未同步');
      if(!stat.isFile())throw Error('不支持的会话文件类型');
      const bytes=fs.readFileSync(sourcePath),after=fs.statSync(sourcePath);
      if(bytes.length!==stat.size || stat.mtimeMs!==after.mtimeMs || stat.ctimeMs!==after.ctimeMs)throw Error('会话文件正在变化');
      let semantic=hash(bytes);
      if(isTranscript) semantic=hash(bytes.toString('utf8').split('\n').map(line=>nativeLineSemantic(line,known)).join('\n'));
      files.set(logicalKey,{relative,sourcePath,bytes,hash:hash(bytes),semantic,size:stat.size,mode:stat.mode&0o777,mtimeMs:stat.mtimeMs,ctimeMs:stat.ctimeMs});totalBytes+=stat.size;
    }
    let records=null, transcriptKey=null, snapshotRoot=path.resolve(root);
    if (nativeMode) {
      snapshotRoot = nativeDataRoot;
      for (const item of nativeSessionFiles(id)) {
        const isTranscript = /^projects\/[^/]+\/__session__\.jsonl$/.test(item.key);
        attach(item.sourcePath, item.key, item.relative, isTranscript);
      }
      const transcript = [...files].find(([key]) => /^projects\/[^/]+\/__session__\.jsonl$/.test(key));
      if (transcript) {
        const normalized = transcript[1].bytes.toString('utf8').split('\n')
          .map(line => nativeLineSemantic(line, known)).filter(Boolean);
        if (!normalized.length) throw Error('会话消息文件没有消息，未同步');
        records = normalized.map(value => hash(value));
        transcriptKey = transcript[0];
      } else if (files.size) throw Error('CodeBuddy 会话缺少消息索引');
    } else {
      function visit(relative,key) {
        const file=safe(relative);let stat;
        try{stat=fs.lstatSync(file);}catch(e){if(e.code==='ENOENT')return;throw e;}
        if(stat.isDirectory()) {for(const name of fs.readdirSync(file).sort()) {
          if(name.startsWith('.') || /\.(?:lock|tmp|bak)$/.test(name))continue;
          visit(relative+'/'+name,key+'/'+name);
        }return;}
        if(!stat.isFile())throw Error('不支持的会话文件类型');
        const bytes=fs.readFileSync(file),after=fs.statSync(file);
        if(bytes.length!==stat.size || stat.mtimeMs!==after.mtimeMs || stat.ctimeMs!==after.ctimeMs)throw Error('会话文件正在变化');
        let semantic=hash(bytes);
        if(key.startsWith('workspace/sessions/') && file.endsWith('.json')) {
          let json;try{json=JSON.parse(bytes);}catch{throw Error('CodeBuddy 会话文件未写完或已损坏');}
          semantic=hash(JSON.stringify(normalize(json,known)));
        }
        files.set(key,{relative,sourcePath:file,bytes,hash:hash(bytes),semantic,size:stat.size,mode:stat.mode&0o777,mtimeMs:stat.mtimeMs,ctimeMs:stat.ctimeMs});totalBytes+=stat.size;
      }
      for(const [prefix,relative] of bases(id)) visit(relative,prefix+'/__session__');
      const indexKey='workspace/sessions/__session__/index.json',indexFile=files.get(indexKey);
      if(indexFile) {
        const index=JSON.parse(indexFile.bytes);
        if(!Array.isArray(index.messages))throw Error('CodeBuddy 消息索引格式不兼容');
        records=index.messages.map(entry=>{
          if(!validId(entry.id))throw Error('CodeBuddy 消息标识无效');
          const file=files.get('workspace/sessions/__session__/messages/'+entry.id+'.json');
          if(!file)throw Error('CodeBuddy 会话缺少消息文件');
          return file.semantic;
        });
        if(!records.length)throw Error('会话消息文件没有消息，未同步');
      } else if(files.size) throw Error('CodeBuddy 会话缺少消息索引');
      transcriptKey = indexFile ? indexKey : null;
    }
    const result={root:snapshotRoot,id,aliases:known,files,totalBytes,records,transcriptKey};
    result.reread=()=>snapshot(null,id,known);
    result.resolveRelative=key=>nativeMode?nativeRelative(key,id):relativeFor(key,id);
    result.rewriteBytes=(key,file,target)=>{
      if(nativeMode) {
        if(/^projects\/[^/]+\/__session__\.jsonl$/.test(key)) return rebindNativeBytes(file.bytes.toString('utf8'), known, target.id);
        return null;
      }
      if(!key.startsWith('workspace/sessions/') || !key.endsWith('.json')) return null;
      const rewrite=value=>{
        if(Array.isArray(value))return value.map(rewrite);
        if(value && typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,identityKeys.has(k)&&known.includes(v)?target.id:rewrite(v)]));
        return value;
      };
      return Buffer.from(JSON.stringify(rewrite(JSON.parse(file.bytes))));
    };
    return result;
  }
  async function fileMarkers(id) {
    const markers=[];let totalBytes=0;
    async function visit(relative) {
      const file=safe(relative);let stat;
      try {stat=await fs.promises.lstat(file);}catch(error){if(error.code==='ENOENT')return;throw error;}
      if(stat.isSymbolicLink())throw Error('会话目录包含符号链接');
      markers.push([relative,stat.size,stat.mtimeMs,stat.ctimeMs]);
      if(stat.isDirectory()) {
        for(const name of (await fs.promises.readdir(file)).sort()) {
          if(name.startsWith('.') || /\.(?:lock|tmp|bak)$/.test(name))continue;
          await visit(relative+'/'+name);
        }
      } else if(stat.isFile())totalBytes+=stat.size;
      else throw Error('不支持的会话文件类型');
    }
    for(const [,relative] of bases(id))await visit(relative);
    for(const item of nativeSessionFiles(id)) {
      let stat;
      try {stat=await fs.promises.lstat(item.sourcePath);}catch(error){if(error.code==='ENOENT')continue;throw error;}
      if(stat.isSymbolicLink())throw Error('会话目录包含符号链接');
      if(!stat.isFile())throw Error('不支持的会话文件类型');
      markers.push([item.key,stat.size,stat.mtimeMs,stat.ctimeMs]);
      totalBytes+=stat.size;
    }
    return {totalBytes,fingerprint:hash(JSON.stringify(markers))};
  }
  // WorkDaddy Code keeps each conversation's request log inside the owning account's
  // history tree. Statistics read that tree instead of the live session
  // registry: a conversation deleted in the client keeps its files, and history
  // left by an older install has no session record at all — both still hold real
  // token usage that must not vanish from a day's totals. The owning directory
  // names the account, so an unregistered session stays attributed.
  // Walking a large history costs ~150ms, so the last index is reused briefly:
  // range switches and re-opens within the window stay instant, while the
  // panel's refresh button passes {refresh:true} to re-walk and always sees a
  // session that just finished. File contents are still re-checked by
  // token-stats through mtime/size, this window only caches the file list.
  const TOKEN_INDEX_TTL_MS = 15000;
  let tokenIndex = null;
  function tokenOptions(options={}) {
    const excludedOwners = new Set((Array.isArray(options.excludeOwners) ? options.excludeOwners : [])
      .map(value => String(value || '').trim()).filter(validId));
    const excludedKey = [...excludedOwners].sort().join('\0');
    if (!options.refresh && tokenIndex && tokenIndex.excludedKey === excludedKey &&
        Date.now() - tokenIndex.at < TOKEN_INDEX_TTL_MS) return tokenIndex.value;
    const files=[],owners=new Map(),accounts={};
    function directories(dir) {
      try {return fs.readdirSync(dir,{withFileTypes:true}).filter(entry=>entry.isDirectory()&&!entry.isSymbolicLink());}
      catch(_) {return [];}
    }
    for(const owner of directories(root)) {
      if(!validId(owner.name))continue;
      if(excludedOwners.has(owner.name))continue;
      const history=path.join(root,owner.name,'CodeBuddyIDE',owner.name,'history');
      for(const workspace of directories(history)) {
        const base=path.join(history,workspace.name);
        for(const session of directories(base)) {
          if(!validId(session.name))continue;
          const file=path.join(base,session.name,'index.json');
          if(!fs.existsSync(file))continue;
          files.push(file);owners.set(file,session.name);accounts[session.name]=owner.name;
        }
      }
    }
    // 5.x 的原生转录在 <nativeRoot>/projects/<workspace>/<id>.jsonl，位置就在
    // dataRoot 之内，交给 token-stats 默认的 walkJsonl 扫描即可；这里只把旧
    // history 树作为额外来源传出去（extraFiles）。若仍返回 files 数组，默认扫描
    // 会被整个替换掉，5.x 路径永远统计不到（issue #13）。
    const excludedSessions=new Set();
    try {
      const {listConversationOwners}=require('./codebuddy-session-store.js');
      const nativeOwners=listConversationOwners(nativeDataRoot?path.join(nativeDataRoot,'codebuddy.db'):'');
      for(const [id,uid] of Object.entries(nativeOwners)) {
        if(!validId(id)||!validId(uid))continue;
        // 两个 profile 共用同一数据根，兄弟 profile 的账号既不能计入归属，
        // 其原生转录也不能计入统计（旧树靠目录排除，这里靠会话 ID 排除）。
        if(excludedOwners.has(uid)){excludedSessions.add(id);continue;}
        accounts[id]=uid;
      }
    } catch(_) { /* 原生库缺失或不可读时只保留旧树的归属 */ }
    const value = {extraFiles:files,source:'local-codebuddy-requests',sessionAccounts:accounts,
      skipFile:excludedSessions.size?file=>excludedSessions.has(path.basename(String(file||''),'.jsonl')):null,
      // 旧树的归属写在目录名里；原生转录的归属靠文件名（<会话 ID>.jsonl）反查。
      sourceSession:file=>owners.get(file) || (/\.jsonl$/i.test(String(file||'')) ? path.basename(String(file),'.jsonl') : ''),
      // 两种来源格式不同：旧树是单个 index.json，原生转录是逐行 JSONL。
      readRecords:(text,file)=>/\.jsonl$/i.test(String(file||''))
        ? String(text).split(/\r?\n/)
        : (()=>{const index=parseIndex(text);return Array.isArray(index.requests)?index.requests:[];})()};
    tokenIndex = {at:Date.now(),excludedKey,value};
    return value;
  }
  function archivePath(key,id) {
    return key.startsWith('projects/')
      ? key.replace(/__session__\.jsonl$/, id+'.jsonl').replace('/__session__/','/'+id+'/')
      : key.replace('/__session__/','/'+id+'/');
  }
  function collect(id) {
    return [...snapshot(null,id).files].map(([key,file])=>({path:archivePath(key,id),source:file.sourcePath,size:file.size}));
  }
  async function restore(archive,newId,staged) {
    const oldId=String(archive.record?.id || '');if(!validId(oldId))throw Error('会话归档 ID 无效');
    const escaped=oldId.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    const targets=new Set();const written=[];
    try {
      for(const entry of archive.files || []) {
        if(typeof entry.path!=='string')throw Error('会话归档路径无效');
        const key=entry.path.startsWith('projects/')
          ? entry.path.replace(new RegExp('/'+escaped+'\\.jsonl$'),'/__session__.jsonl').replace(new RegExp('/'+escaped+'/'),'/__session__/')
          : entry.path.replace('/'+oldId+'/','/__session__/');
        const target=key.startsWith('projects/')?nativeSafe(nativeRelative(key,newId)):safe(relativeFor(key,newId));
        if(targets.has(target))throw Error('会话归档路径重复');targets.add(target);
        fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
        if(staged)await fs.promises.copyFile(entry.source,target,fs.constants.COPYFILE_EXCL);
        else {
          if(typeof entry.data!=='string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(entry.data))throw Error('会话归档数据无效');
          await fs.promises.writeFile(target,Buffer.from(entry.data,'base64'),{flag:'wx',mode:0o600});
        }
        written.push(target);await fs.promises.chmod(target,0o600);
        if(key.startsWith('workspace/sessions/') && key.endsWith('.json')) {
          const rewrite=value=>{
            if(Array.isArray(value))return value.map(rewrite);
            if(value && typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,identityKeys.has(k)&&v===oldId?newId:rewrite(v)]));
            return value;
          };
          let json;try{json=JSON.parse(await fs.promises.readFile(target,'utf8'));}catch{throw Error('CodeBuddy 会话归档格式不兼容');}
          await fs.promises.writeFile(target,JSON.stringify(rewrite(json)),{mode:0o600});
        } else if(/^projects\/[^/]+\/__session__\.jsonl$/.test(key)) {
          const text=await fs.promises.readFile(target,'utf8');
          const rebound=rebindNativeBytes(text,[oldId],newId);
          if(!rebound.equals(Buffer.from(text)))await fs.promises.writeFile(target,rebound,{mode:0o600});
        }
      }
      snapshot(null,newId);
    }catch(e){for(const file of written)await fs.promises.unlink(file).catch(()=>{});throw e;}
  }
  function indexLockError() {
    const error = new Error('工作区会话索引正在更新，请稍后重试');
    error.code = 'CODEBUDDY_INDEX_LOCKED';
    return error;
  }
  function indexLockExpired(lock) {
    let stat;
    try { stat = fs.statSync(lock); } catch (error) { return !error || error.code === 'ENOENT'; }
    return Date.now() - stat.mtimeMs > INDEX_LOCK_STALE_MS;
  }
  function tryTakeIndexLock(lock) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { fs.mkdirSync(lock, {mode:0o700}); return true; } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (!indexLockExpired(lock)) return false;
        try { fs.rmdirSync(lock); } catch (_) { return false; }
      }
    }
    return false;
  }
  async function takeIndexLock(lock) {
    const deadline = Date.now() + INDEX_LOCK_TIMEOUT_MS;
    for (;;) {
      if (tryTakeIndexLock(lock)) return;
      if (Date.now() >= deadline) throw indexLockError();
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  function releaseIndexLock(lock) {
    try { fs.rmdirSync(lock); } catch (_) {}
  }
  async function publish(id,sourceId,metadata) {
    if(hasNativeTranscript(id)) return async()=>{};
    const row=rows.get(id);if(!row)throw Error('未找到会话归属');
    const indexFile=safe(path.posix.dirname(bases(id)[0][1])+'/index.json');
    fs.mkdirSync(path.dirname(indexFile),{recursive:true,mode:0o700});
    // Match the official proper-lockfile directory lock; never replace a
    // workspace index while its HistoryManager is updating it.
    const lock=indexFile+'.lock';
    await takeIndexLock(lock);
    let created;
    try {
      let index={conversations:[],current:''};
      if(fs.existsSync(indexFile)) index=parseIndex(fs.readFileSync(indexFile,'utf8'));
      if(!Array.isArray(index.conversations))throw Error('工作区会话索引格式不兼容');
      if(index.conversations.some(c=>c.id===id))return async()=>{};
      let original=metadata;
      if(!original && sourceId && rows.has(sourceId)) {
        const sourceIndex=safe(path.posix.dirname(bases(sourceId)[0][1])+'/index.json');
        if(fs.existsSync(sourceIndex)) original=parseIndex(fs.readFileSync(sourceIndex,'utf8')).conversations?.find(c=>c.id===sourceId);
      }
      const now=new Date().toISOString();
      created={...original,id,type:original?.type || 'craft',name:row.custom_title || row.title || original?.name || '',createdAt:original?.createdAt || now,lastMessageAt:original?.lastMessageAt || now,originalId:id};
      index.conversations.push(created);
      const temp=indexFile+'.codedaddy-'+crypto.randomUUID();
      try{fs.writeFileSync(temp,JSON.stringify(index),{flag:'wx',mode:0o600});fs.renameSync(temp,indexFile);}finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}
    }finally{releaseIndexLock(lock);}
    return async()=>{
      await takeIndexLock(lock);
      try{const index=parseIndex(fs.readFileSync(indexFile,'utf8'));const i=index.conversations.findIndex(c=>c.id===id && JSON.stringify(c)===JSON.stringify(created));
        if(i>=0){index.conversations.splice(i,1);const temp=indexFile+'.codedaddy-'+crypto.randomUUID();fs.writeFileSync(temp,JSON.stringify(index),{flag:'wx',mode:0o600});fs.renameSync(temp,indexFile);}
      }finally{releaseIndexLock(lock);}
    };
  }
  function stripIndexEntry(indexFile,id) {
    const before=fs.readFileSync(indexFile,'utf8');const index=parseIndex(before);
    if(!Array.isArray(index.conversations))throw Error('工作区会话索引格式不兼容');
    index.conversations=index.conversations.filter(c=>c.id!==id);
    if(index.current===id)index.current='';
    const after=JSON.stringify(index);const temp=indexFile+'.codedaddy-'+crypto.randomUUID();
    fs.writeFileSync(temp,after,{flag:'wx',mode:0o600});fs.renameSync(temp,indexFile);
    return {before,after};
  }
  function restoreIndexEntry(indexFile,before,after) {
    if(fs.readFileSync(indexFile,'utf8')!==after)throw Error('会话索引已变化，恢复未确认');
    const temp=indexFile+'.codedaddy-'+crypto.randomUUID();fs.writeFileSync(temp,before,{flag:'wx',mode:0o600});fs.renameSync(temp,indexFile);
  }
  async function removeIndex(id) {
    const indexFile=safe(path.posix.dirname(bases(id)[0][1])+'/index.json');
    if(!fs.existsSync(indexFile))return ()=>{};
    const lock=indexFile+'.lock';
    await takeIndexLock(lock);
    let removed;
    try { removed=stripIndexEntry(indexFile,id); } finally {releaseIndexLock(lock);}
    return async()=>{
      await takeIndexLock(lock);
      try {restoreIndexEntry(indexFile,removed.before,removed.after);} finally {releaseIndexLock(lock);}
    };
  }
  function removeIndexSync(id) {
    const indexFile=safe(path.posix.dirname(bases(id)[0][1])+'/index.json');
    if(!fs.existsSync(indexFile))return;
    const lock=indexFile+'.lock';
    if(!tryTakeIndexLock(lock))throw indexLockError();
    try {stripIndexEntry(indexFile,id);} finally {releaseIndexLock(lock);}
  }
  async function commit(changes,write) {
    const undo=[];
    try {
      for(const change of changes) {
        if(!change.before || !change.after || change.before.userId===change.after.userId)continue;
        const before={...change.before,id:change.id,user_id:change.before.userId,cwd:change.before.cwd};
        const after={...change.after,id:change.id,user_id:change.after.userId,cwd:change.after.cwd};
        register(before);const sourceBases=bases(change.id);
        const sourceIndex=safe(path.posix.dirname(sourceBases[0][1])+'/index.json');
        let metadata;
        if(fs.existsSync(sourceIndex))metadata=parseIndex(fs.readFileSync(sourceIndex,'utf8')).conversations?.find(c=>c.id===change.id);
        const restoreIndex=await removeIndex(change.id);undo.push(restoreIndex);
        register(after);undo.push(()=>register(before));const targets=bases(change.id);
        for(let i=0;i<sourceBases.length;i++) {
          const source=safe(sourceBases[i][1]),target=safe(targets[i][1]);
          if(!fs.existsSync(source))continue;
          if(fs.existsSync(target))throw Error('目标账号已有同名会话文件，未覆盖');
          fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
          fs.renameSync(source,target);undo.push(()=>fs.renameSync(target,source));
        }
        undo.push(await publish(change.id,null,metadata));
      }
      return await write();
    } catch(error) {
      for(const restore of undo.reverse())await restore();
      throw error;
    }
  }
  async function deleteSessions(ids,write) {
    const undo=[],staged=[];
    try {
      for(const id of ids) {
        undo.push(await removeIndex(id));
        for(const [,relative] of bases(id)) {
          const original=safe(relative);
          if(!fs.existsSync(original))continue;
          const temporary=original+'.codedaddy-delete-'+crypto.randomUUID();
          fs.renameSync(original,temporary);staged.push(temporary);
          undo.push(()=>fs.renameSync(temporary,original));
        }
      }
      await write();
    } catch(error) {
      let failed=false;
      for(const restore of undo.reverse()) {try {await restore();}catch(_){failed=true;}}
      if(failed)throw Error('会话删除失败，文件恢复未确认');
      throw error;
    }
    // Metadata has committed. Cleanup failure must not roll back only the files.
    for(const file of staged)await fs.promises.rm(file,{recursive:true,force:true}).catch(()=>{});
    return staged.length;
  }
  function remove(id) {removeIndexSync(id);let count=0;for(const [,relative] of bases(id)){const file=safe(relative);if(fs.existsSync(file)){fs.rmSync(file,{recursive:true});count++;}}return count;}
  const sizeCache=new Map();
  return {register,collect,tokenOptions,restore,remove,snapshot,publish,commit,deleteSessions,
    sync:{...sync,readSnapshot:snapshot,readSnapshotAsync:async(...args)=>snapshot(...args),
      readSessionSizes:async(_root,ids,options={})=>{
        const cacheMs=Math.max(0,Number(options&&options.cacheMs)||0);
        const requested=Array.isArray(ids)?Array.from(new Set(ids)):[];
        const result=new Map();
        const now=Date.now();
        const pending=[];
        if(cacheMs>0){for(const [id,item] of sizeCache){if(!item||item.expiresAt<=now)sizeCache.delete(id);}}
        for(const id of requested){
          const cached=cacheMs>0&&sizeCache.get(id);
          if(cached){result.set(id,cached.size);continue;}
          pending.push(id);
        }
        let next=0;
        // 本地文件元数据扫描以异步 lstat 为主，提高并发缩短首次打开会话列表的等待。
        await Promise.all(Array.from({length:Math.min(8,pending.length)},async()=>{
          while(next<pending.length){
            const id=pending[next++];
            let total=0,known=false;
            try {total+=(await fileMarkers(id)).totalBytes;known=true;}
            catch(_) {}
            const value=known?total:null;
            if(cacheMs>0&&known)sizeCache.set(id,{size:value,expiresAt:Date.now()+cacheMs});
            result.set(id,value);
          }
        }));
        return new Map(requested.map(id=>[id,result.has(id)?result.get(id):null]));
      },
      readSessionFingerprintAsync:async(_root,id)=>(await fileMarkers(id)).fingerprint,
      readSessionQuickFingerprintAsync:async(_root,id)=>(await fileMarkers(id)).fingerprint,
    },
  };
}
module.exports={createCodeBuddyFiles,findNativeTranscripts};
