'use strict';
const path = require('node:path');
const fs = require('node:fs');
const {isCodeBuddyBinary,resolveProfileAppPath} = require('./profiles');

// Run on the official authentication service. Persist using Electron's own
// encryption service before publishing to windows; never patch app.asar or
// pretend that renderer-only state changes switch the account.
async function replaceNativeSession(session) {
  await this.initialized;
  if (this.refreshInFlight || this.loginInProgress || this.logoutInProgress) throw new Error('登录状态正在更新，请稍后重试');
  if (session !== null && (!session || !session.account || !session.account.uid || !session.auth || typeof session.auth.accessToken !== 'string' || !session.auth.accessToken)) throw new Error('账号备份无效');
  const previous = this.currentSession;
  // Reserve the official guards before the first await. A refresh or logout
  // must not overwrite this transaction while encrypted storage is pending.
  let unlock;
  this.loginInProgress = new Promise(resolve => { unlock = resolve; });
  this.refreshInFlight = true;
  this.logoutInProgress = true;
  if (this.refreshTimer) { clearTimeout(this.refreshTimer); this.refreshTimer = undefined; }
  const persist = async value => {
    if (value) await this.storeSession(value);
    else await this.storageService.remove(this.getStorageKey(), -1);
  };
  let succeeded = false;
  let persistedNewSession = false;
  try {
    await persist(session);
    persistedNewSession = session !== null;
    this.currentSession = session || undefined;
    this.refreshFailureRetryCount = 0;
    this._onDidChangeSession.fire(this.currentSession);
    this.scheduleRefresh();
    succeeded = true;
    return {uid:session ? String(session.account.uid) : null};
  } catch (_) {
    try {
      // A failed store may have touched an unknown encrypted record. Only
      // remove a newly written session after the write itself completed and
      // the later publish failed; never turn an uncertain write failure into
      // deletion of the native login state.
      if (previous) await persist(previous);
      else if (persistedNewSession) await persist(null);
      this.currentSession = previous;
      this._onDidChangeSession.fire(previous);
      this.scheduleRefresh();
    } catch (_) {
      throw new Error('账号切换失败，原登录态恢复未确认');
    }
    throw new Error('账号切换失败，已恢复原登录态');
  } finally {
    this.refreshInFlight = false;
    this.logoutInProgress = false;
    this.loginInProgress = undefined;
    unlock(succeeded);
  }
}

async function findNativeService(send, channel, predicate) {
  const root = await send('Runtime.evaluate', {
    expression:"process.getBuiltinModule('module').createRequire(process.execPath)('electron').ipcMain._invokeHandlers.get(" + JSON.stringify(channel) + ")",
    objectGroup:'codedaddy-auth',
  });
  if (root.exceptionDetails || root.result?.type !== 'function') throw new Error('当前 CodeBuddy 版本未找到原生认证入口');
  const seen = new Set();
  // Minified bundles put the auth service in an ordinary closure. CodeBuddy 5.x
  // keeps 26 bindings there (the previous 24 limit made every account operation
  // report an "incompatible" service). Module and Global scopes stay excluded by
  // the /Closure/ filter below, so this only widens normal closure traversal.
  const MAX_CLOSURE_MEMBERS = 64;
  const MAX_VISITED_FUNCTIONS = 96;
  async function visit(objectId, depth) {
    if (!objectId || depth > 4 || seen.has(objectId) || seen.size > MAX_VISITED_FUNCTIONS) return null;
    seen.add(objectId);
    const props = await send('Runtime.getProperties', {objectId,ownProperties:true});
    const scopes = props.internalProperties?.find(p=>p.name==='[[Scopes]]');
    if (!scopes?.value?.objectId) return null;
    const list = await send('Runtime.getProperties',{objectId:scopes.value.objectId,ownProperties:true});
    for (const scope of list.result.filter(p=>/^\d+$/.test(p.name) && /Closure/.test(p.value?.description || ''))) {
      const members = await send('Runtime.getProperties',{objectId:scope.value.objectId,ownProperties:true});
      // Do not scan the whole main-process module, global object or heap.
      if (members.result.length > MAX_CLOSURE_MEMBERS) continue;
      for (const member of members.result.filter(p=>p.value?.type==='object' && p.value.objectId)) {
        const check = await send('Runtime.callFunctionOn',{objectId:member.value.objectId,
          functionDeclaration:predicate.toString(),returnByValue:true});
        if (check.result?.value===true) return member.value.objectId;
      }
      for (const member of members.result.filter(p=>p.value?.type==='function')) {
        const found=await visit(member.value.objectId,depth+1); if(found)return found;
      }
    }
    return null;
  }
  const objectId=await visit(root.result.objectId,0);
  if(!objectId) throw new Error('当前 CodeBuddy 版本的认证服务结构不兼容');
  return objectId;
}

function findAuthService(send) {
  return findNativeService(send, 'vscode:genie:auth:getSession', function () {
    return typeof this.getCurrentSessionAsync === 'function' && typeof this.storeSession === 'function' &&
      typeof this.scheduleRefresh === 'function' && typeof this._onDidChangeSession?.fire === 'function';
  });
}

// The public upsert drops metadata and cannot restore tombstones. Execute the
// shared SQL diff through the owning main service, with a revision check, its
// write queue, encrypted-client-independent storage and official notifications.
// This also keeps pending sessions and v2 subscribers in sync (no DB file edits).
async function writeNativeSessions(changes) {
  return this.enqueueV2Write(async () => {
    if (!this._db || !(this._sessions instanceof Map)) throw new Error('会话存储尚未就绪');
    const updates = new Map();
    for (const change of changes) {
      const current = this._sessions.get(change.id);
      if (current && ['Working','Planning'].includes(current.status)) throw new Error('会话正在运行，请完成后重试');
      if (JSON.stringify(current || null) !== JSON.stringify(change.before || null)) throw new Error('会话已变化，请刷新后重试');
      const value = change.after ? {...current, ...change.after} : {...current, deletedAt:Date.now(), updatedAt:Date.now()};
      if (change.after && change.after.deletedAt == null) delete value.deletedAt;
      value.conversationId = change.id;
      if (typeof this.nextV2Revision === 'function') value.revision = this.nextV2Revision();
      updates.set('session:' + change.id, JSON.stringify(value));
    }
    await this._db.updateItems({insert:updates});
    for (const change of changes) {
      const value = JSON.parse(updates.get('session:' + change.id));
      this._sessions.set(change.id,value);
      this._newSessions.delete(change.id);
      // Persisted data is authoritative. A closed window must not make callers
      // roll back files after the metadata transaction has already committed.
      try { if (typeof this.broadcastV2 === 'function') this.broadcastV2(value.deletedAt == null ? 'upsert' : 'delete', value, 'codedaddy', value.revision); } catch (_) {}
      try { this.notifyAgentManager(value.deletedAt == null ? 'upsert' : 'delete', value.deletedAt == null ? value : {conversationId:change.id}); } catch (_) {}
    }
    return {changed:changes.length};
  });
}

// CodeBuddy 5.x replaced the single-session store behind `codebuddy:getSession`
// with the v2 session bus (`codebuddy:sessionBus:v2:*`) and its catalog. Both
// expose the store only through the `this` receiver of an arrow handler, so the
// probe is the same; only the channel and the verified shape differ.
const SESSION_SERVICE_CHANNELS = {
  v2: {
    channel: 'codebuddy:sessionBus:v2:list',
    check: "function(){return typeof this.catalog==='function' && typeof this.enqueueV2Write==='function' && typeof this.getV2ReconcileData==='function';}",
    probe: 'function(){return this(null,{});}',
  },
  legacy: {
    channel: 'codebuddy:getSession',
    check: "function(){return this._sessions instanceof Map && this._newSessions instanceof Set && typeof this.enqueueV2Write==='function' && typeof this.notifyAgentManager==='function';}",
    probe: "function(){return this(null,'__codedaddy_readonly_probe__');}",
  },
};

async function detectSessionKind(send) {
  const found = await send('Runtime.evaluate', {
    expression: "(()=>{const h=process.getBuiltinModule('module').createRequire(process.execPath)('electron').ipcMain._invokeHandlers;return {v2:h.has('codebuddy:sessionBus:v2:list'),legacy:h.has('codebuddy:getSession')};})()",
    returnByValue: true,
  });
  const value = found.result?.value || {};
  if (value.v2) return 'v2';
  if (value.legacy) return 'legacy';
  return null;
}

async function findSessionService(send, onPause, kind = 'legacy') {
  const spec = SESSION_SERVICE_CHANNELS[kind] || SESSION_SERVICE_CHANNELS.legacy;
  const handler=await send('Runtime.evaluate',{expression:"process.getBuiltinModule('module').createRequire(process.execPath)('electron').ipcMain._invokeHandlers.get(" + JSON.stringify(spec.channel) + ")"});
  if(handler.result?.type !== 'function') throw new Error('未找到会话服务入口');
  const props=await send('Runtime.getProperties',{objectId:handler.result.objectId,ownProperties:true});
  const scopes=props.internalProperties?.find(p=>p.name==='[[Scopes]]');
  if(!scopes?.value?.objectId) throw new Error('会话服务入口不兼容');
  const list=await send('Runtime.getProperties',{objectId:scopes.value.objectId,ownProperties:true});
  let callback;
  for(const scope of list.result.filter(p=>/Closure/.test(p.value?.description || ''))) {
    const members=await send('Runtime.getProperties',{objectId:scope.value.objectId,ownProperties:true});
    if(members.result.length > 8) continue;
    const functions=members.result.filter(p=>p.value?.type==='function');
    if(functions.length===1) {callback=functions[0].value.objectId;break;}
  }
  if(!callback) throw new Error('会话服务回调不兼容');
  // V8 omits lexical `this` from arrow-function scopes. Briefly stop only our
  // harmless read-only probe to retain that receiver, then resume immediately.
  // Never pause arbitrary application code, scan the heap or patch a prototype.
  let breakpoint, timer;
  await send('Debugger.enable');
  try {
    breakpoint=await send('Debugger.setBreakpointOnFunctionCall',{objectId:callback});
    const paused=new Promise((resolve,reject)=>{
      onPause(event=>{if(event.hitBreakpoints?.includes(breakpoint.breakpointId))resolve(event);});
      timer=setTimeout(()=>{send('Debugger.resume').catch(()=>{});reject(new Error('会话服务发现超时'));},1000);
    });
    const invocation=send('Runtime.callFunctionOn',{objectId:callback,functionDeclaration:spec.probe,awaitPromise:true});
    invocation.catch(()=>{}); // Timeout cleanup may run before the invocation settles.
    const event=await paused;
    const owner=await send('Debugger.evaluateOnCallFrame',{callFrameId:event.callFrames[0].callFrameId,expression:'this',objectGroup:'codedaddy-sessions'});
    await send('Debugger.resume');
    clearTimeout(timer);
    await invocation;
    const objectId=owner.result?.objectId;
    if(!objectId) throw new Error('会话服务对象不可用');
    const check=await send('Runtime.callFunctionOn',{objectId,functionDeclaration:spec.check,returnByValue:true});
    if(check.result?.value!==true) throw new Error('会话服务版本不兼容');
    return objectId;
  } finally {
    clearTimeout(timer);onPause(null);
    await send('Debugger.resume').catch(()=>{});
    if(breakpoint?.breakpointId) await send('Debugger.removeBreakpoint',{breakpointId:breakpoint.breakpointId}).catch(()=>{});
    await send('Debugger.disable').catch(()=>{});
  }
}

// The v2 catalog keeps every account's conversations in ~/.codebuddy/codebuddy.db.
// listAll() returns the same camelCase session shape the legacy Map exposed, so the
// shared session view keeps working without reading the live catalog directly.
async function readSessionItemsV2() {
  const catalog = await this.catalog();
  const users = await catalog.db.all('SELECT DISTINCT user_id FROM conversations');
  const items = [];
  for (const row of users) {
    const userId = String(row.user_id || '').trim();
    if (!userId) continue;
    for (const session of await catalog.listAll(userId, true)) {
      items.push({key: 'session:' + session.conversationId, value: JSON.stringify(session)});
    }
  }
  return items;
}

function readSessionItemsLegacy() {
  return Array.from(this._sessions, ([id, value]) => ({key: 'session:' + id, value: JSON.stringify(value)}));
}

// Write through the official v2 catalog under its own write chain: revision
// guards, account ownership, tombstones and renderer broadcasts stay official.
async function writeNativeSessionsV2(changes) {
  const catalog = await this.catalog();
  const origin = 'codedaddy';
  const allowed = new Set(['Completed', 'Working', 'Pending', 'Planning', 'Failed', 'Terminated']);
  const broadcast = (type, session, revision) => {
    if (typeof this.broadcastV2 === 'function') this.broadcastV2(type, session, origin, Number(revision) || 0);
  };
  return this.enqueueV2Write(async () => {
    if (!changes.length) return { changed: 0 };
    // 共享会话池切号会把大量会话的归属从旧账号迁到新账号：只改 user_id 的批次
    // 合并到一个事务里提交，避免每条会话各开一次事务（上百条会话时需要十几秒，
    // 期间 WorkDaddy Code 面板的会话列表会一直停在加载中）。其它修改仍逐条走完整的
    // 校验路径。
    const ownershipKeys = ['title', 'customTitle', 'pinned', 'pinnedAt', 'archivedAt', 'deletedAt',
      'status', 'type', 'displayCwd', 'isPlayground', 'updatedAt', 'cwd', 'workspaceKey',
      'workspaceUri', 'workspaceAuthority', 'workspaceDisplayName', 'createdAt'];
    const valueKey = value => JSON.stringify(value === undefined ? null : value);
    const ownershipOnly = changes.every(change => {
      const before = change && change.before;
      const after = change && change.after;
      if (!before || !after) return false;
      const oldOwner = String(before.userId || '').trim();
      const nextOwner = String(after.userId || '').trim();
      if (!oldOwner || !nextOwner || oldOwner === nextOwner) return false;
      return ownershipKeys.every(key => valueKey(before[key]) === valueKey(after[key]));
    });
    if (ownershipOnly) {
      const moved = await catalog.withImmediateTransaction(async tx => {
        const updatedList = [];
        for (const change of changes) {
          const before = change.before;
          const nextOwner = String(change.after.userId || '').trim();
          const current = await catalog.readOwned(tx, change.id, before.userId, true);
          if (!current) throw new Error('未找到 CodeBuddy 会话');
          if (before.revision != null && Number(current.revision) !== Number(before.revision)) throw new Error('会话已变化，请刷新后重试');
          if (current.status === 'Working' || current.status === 'Planning') throw new Error('会话正在运行，请完成后重试');
          const revision = await catalog.nextRevision(tx);
          const result = await tx.run(
            'UPDATE conversations SET user_id = ?, revision = ?, updated_by = ? WHERE id = ? AND user_id = ? AND revision = ?',
            [nextOwner, revision, origin, change.id, before.userId, Number(current.revision)]
          );
          if (result.changes !== 1) throw new Error('会话已变化，请刷新后重试');
          const row = await catalog.readOwned(tx, change.id, nextOwner, true);
          if (row) updatedList.push(row);
        }
        return updatedList;
      });
      for (const row of moved) broadcast('upsert', row, row.revision);
      return { changed: changes.length };
    }
    for (const change of changes) {
      const before = change.before || null;
      const after = change.after || null;
      if (!after) {
        const owner = String((before || {}).userId || '').trim();
        if (!owner) throw new Error('会话归属无效');
        const deleted = await catalog.softDelete({
          conversationId: change.id,
          userId: owner,
          origin,
          expectedRevision: before && before.revision != null ? Number(before.revision) : undefined,
        });
        if (deleted) {
          broadcast('delete', deleted, deleted.revision);
          try { this._runtimeOverlay?.clear?.(owner, change.id); } catch (_) {}
        }
        continue;
      }
      if (!before) {
        const owner = String(after.userId || '').trim();
        if (!owner || !after.cwd) throw new Error('CodeBuddy 会话缺少归属或工作区');
        let session = await catalog.createPending({
          conversationId: change.id,
          userId: owner,
          workspace: String(after.cwd),
          displayCwd: after.displayCwd == null || after.displayCwd === '' ? undefined : String(after.displayCwd),
          workspaceUri: after.workspaceUri,
          workspaceDisplayName: after.workspaceDisplayName,
          workspaceAuthority: after.workspaceAuthority,
          type: after.type || 'craft',
          title: after.title == null ? '' : String(after.title),
          status: after.status == null ? 'Pending' : String(after.status),
          isPlayground: !!after.isPlayground,
          runtimeProvider: after.runtimeProvider,
          runtimeSessionId: after.runtimeSessionId,
          forkSourceId: after.forkSourceId,
          forkSourceRequestId: after.forkSourceRequestId,
          createdAt: after.createdAt == null ? undefined : Number(after.createdAt),
          origin,
        });
        const customTitle = after.customTitle == null ? '' : String(after.customTitle).trim();
        if (customTitle) {
          session = await catalog.rename({conversationId: change.id, userId: owner, origin, title: customTitle, expectedRevision: session.revision});
        }
        broadcast('upsert', session, session.revision);
        continue;
      }
      const updated = await catalog.withImmediateTransaction(async tx => {
        const current = await catalog.readOwned(tx, change.id, before.userId, true);
        if (!current) throw new Error('未找到 CodeBuddy 会话');
        if (before.revision != null && Number(current.revision) !== Number(before.revision)) throw new Error('会话已变化，请刷新后重试');
        if (current.status === 'Working' || current.status === 'Planning') throw new Error('会话正在运行，请完成后重试');
        const sets = [];
        const params = [];
        const add = (column, value) => { sets.push(column + ' = ?'); params.push(value); };
        const changed = key => JSON.stringify(before[key] === undefined ? null : before[key]) !== JSON.stringify(after[key] === undefined ? null : after[key]);
        if (changed('title')) add('title', after.title == null ? '' : String(after.title));
        if (changed('customTitle')) {
          add('custom_title', after.customTitle == null || after.customTitle === '' ? null : String(after.customTitle));
          add('discovery_empty', 0);
        }
        if (changed('pinned') || changed('pinnedAt')) {
          add('pinned', after.pinned ? 1 : 0);
          add('pinned_at', after.pinned ? Number(after.pinnedAt || Date.now()) : null);
        }
        if (changed('archivedAt')) add('archived_at', after.archivedAt == null ? null : Number(after.archivedAt));
        if (changed('deletedAt')) add('deleted_at', after.deletedAt == null ? null : Number(after.deletedAt));
        if (changed('status')) {
          if (!allowed.has(after.status)) throw new Error('会话状态不受当前 CodeBuddy 版本支持');
          add('status', String(after.status));
        }
        if (changed('type')) add('type', String(after.type == null ? 'craft' : after.type));
        if (changed('displayCwd')) add('display_cwd', after.displayCwd == null || after.displayCwd === '' ? null : String(after.displayCwd));
        if (changed('isPlayground')) add('is_playground', after.isPlayground ? 1 : 0);
        if (changed('updatedAt')) add('last_message_at', Number(after.updatedAt == null ? 0 : after.updatedAt));
        const nextOwner = changed('userId') ? String(after.userId || '').trim() : before.userId;
        if (changed('userId')) {
          if (!nextOwner) throw new Error('会话归属无效');
          add('user_id', nextOwner);
        }
        if (changed('cwd') || changed('workspaceKey') || changed('workspaceUri') || changed('workspaceAuthority') || changed('workspaceDisplayName')) {
          throw new Error('当前 CodeBuddy 版本不支持修改会话工作区');
        }
        if (changed('createdAt')) throw new Error('当前 CodeBuddy 版本不支持修改会话创建时间');
        if (!sets.length) return current;
        const revision = await catalog.nextRevision(tx);
        add('revision', revision);
        add('updated_by', origin);
        const result = await tx.run('UPDATE conversations SET ' + sets.join(', ') + ' WHERE id = ? AND user_id = ? AND revision = ?', [...params, change.id, before.userId, Number(current.revision)]);
        if (result.changes !== 1) throw new Error('会话已变化，请刷新后重试');
        return catalog.readOwned(tx, change.id, nextOwner, true);
      });
      if (updated) broadcast('upsert', updated, updated.revision);
    }
    return { changed: changes.length };
  });
}

// A single inspector socket is shared by every native operation. Closing it
// after each individual call made concurrent session workers reject each
// other with "CodeBuddy 主进程连接已关闭" (the 4-worker auto-copy path lost
// 34/35 sessions). Keep the socket only while operations are in flight, then
// release it shortly after the last one so a normal Quit is never held open.
function createNativeLease({close, idleMs = 1200}) {
  let active = 0, timer = null;
  function cancel() {
    if (timer) { clearTimeout(timer); timer = null; }
  }
  function schedule() {
    cancel();
    if (active) return;
    timer = setTimeout(() => {
      timer = null;
      if (!active) close();
    }, idleMs);
    if (timer.unref) timer.unref();
  }
  return {
    run(task) {
      active++;
      cancel();
      return Promise.resolve().then(task).finally(() => {
        active--;
        if (!active) schedule();
      });
    },
    get active() { return active; },
    cancel,
    closeNow() { cancel(); close(); },
  };
}

function createCodeBuddyNative({profile,WebSocketCtor}) {
  let ws, service, sessionService, sessionKind, sessionConnecting, connecting, pauseListener, serial=0;
  const pending=new Map();
  let lease = null;
  function send(method,params={}) {
    return new Promise((resolve,reject)=>{
      if(!ws || ws.readyState!==1) return reject(new Error('CodeBuddy 主进程尚未连接'));
      const id=++serial;
      const timer=setTimeout(()=>{pending.delete(id);reject(new Error('CodeBuddy 主进程请求超时'));},15000);
      pending.set(id,{resolve,reject,timer});
      ws.send(JSON.stringify({id,method,params}));
    });
  }
  function close() {
    if (lease) lease.cancel();
    const old=ws; ws=null; service=null; sessionService=null; sessionKind=null;
    for(const p of pending.values()){clearTimeout(p.timer);p.reject(new Error('CodeBuddy 主进程连接已关闭'));}
    pending.clear(); if(old) old.close();
  }
  lease = createNativeLease({close, idleMs: 1200});
  async function connect() {
    if(ws?.readyState===1 && service) return;
    if(connecting) return connecting;
    connecting=(async()=>{
      const list=await (await fetch('http://127.0.0.1:'+profile.nativeDebugPort+'/json/list',{signal:AbortSignal.timeout(3000)})).json();
      const target=list.find(p=>p.type==='node');
      if(!target) throw new Error('未发现 CodeBuddy 主进程调试入口');
      const url=new URL(target.webSocketDebuggerUrl);
      if(url.protocol!=='ws:' || url.hostname!=='127.0.0.1' || Number(url.port)!==profile.nativeDebugPort) throw new Error('主进程调试地址无效');
      ws=new WebSocketCtor(url.href);
      await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(new Error('主进程连接超时')),3000);
        ws.onopen=()=>{clearTimeout(timer);resolve();};
        ws.onerror=()=>{clearTimeout(timer);reject(new Error('主进程连接失败'));};
      });
      const socket = ws;
      ws.onclose=()=>{if(ws !== socket)return; ws=null; service=null; sessionService=null; sessionKind=null; for(const p of pending.values()){clearTimeout(p.timer);p.reject(new Error('CodeBuddy 已关闭'));}pending.clear();};
      ws.onmessage=event=>{
        let msg; try{msg=JSON.parse(event.data);}catch(_){return;}
        if(msg.method==='Debugger.paused' && pauseListener) pauseListener(msg.params);
        const p=pending.get(msg.id);if(!p)return;
        pending.delete(msg.id);clearTimeout(p.timer);
        msg.error?p.reject(new Error('CodeBuddy 调试请求失败')):p.resolve(msg.result);
      };
      const identity=await send('Runtime.evaluate',{expression:"(()=>{const e=process.getBuiltinModule('module').createRequire(process.execPath)('electron');return {exe:process.execPath,userData:e.app.getPath('userData')};})()",returnByValue:true});
      const found=identity.result?.value;
      const normalize=p=>{
        let resolved=path.resolve(p || '');
        try { resolved=fs.realpathSync(resolved); } catch (_) {}
        return process.platform==='win32' ? resolved.toLowerCase() : resolved;
      };
      const expectedExe=process.platform==='darwin'?path.join(resolveProfileAppPath(profile),'Contents/MacOS/Electron'):profile.appPath;
      const allowedUserDataRoots=[profile.userDataRoot,...(profile.legacyUserDataRoots||[])].filter(Boolean);
      if(!found || !(process.platform==='win32' ? isCodeBuddyBinary(found.exe,profile.id) : normalize(found.exe)===normalize(expectedExe)) || !allowedUserDataRoots.some(root=>normalize(found.userData)===normalize(root))) throw new Error('主进程不属于当前 CodeBuddy 安装或用户目录');
      service=await findAuthService(send);
    })().catch(error=>{close();throw new Error('无法连接 CodeBuddy 认证服务：'+error.message);}).finally(()=>{connecting=null;});
    return connecting;
  }
  async function ensureSessionService() {
    if (sessionService) return;
    if (!sessionConnecting) sessionConnecting = (async () => {
      const kind = await detectSessionKind(send);
      if (!kind) throw new Error('未找到会话服务入口');
      sessionService = await findSessionService(send, listener=>{pauseListener=listener;}, kind);
      sessionKind = kind;
    })().finally(()=>{sessionConnecting=null;});
    await sessionConnecting;
  }
  async function call(fn,args=[],kind='auth') {
    return lease.run(async () => {
      await connect();
      if (kind === 'sessions') await ensureSessionService();
      const result=await send('Runtime.callFunctionOn',{objectId:kind==='sessions'?sessionService:service,functionDeclaration:fn.toString(),arguments:args.map(value=>({value})),awaitPromise:true,returnByValue:true});
      // Never include exception descriptions: official errors can embed auth data.
      if(result.exceptionDetails) throw new Error('CodeBuddy 认证操作失败，原生服务未确认成功');
      return result.result?.value;
    });
  }
  async function callSession(fnV2, fnLegacy, args=[]) {
    return lease.run(async () => {
      await connect();
      await ensureSessionService();
      return call(sessionKind === 'v2' ? fnV2 : fnLegacy, args, 'sessions');
    });
  }
  return {
    connect,close,
    sessionItems:()=>callSession(readSessionItemsV2, readSessionItemsLegacy),
    writeSessions:changes=>callSession(writeNativeSessionsV2, writeNativeSessions, [changes]),
    read:()=>call(async function(){return (await this.getCurrentSessionAsync()) || null;}),
    replace:session=>call(replaceNativeSession,[session]),
    // Fake logout preserves the backed-up token; official logout may revoke it.
    logout:async()=>{await call(replaceNativeSession,[null]);return true;},
  };
}
module.exports={createCodeBuddyNative,createNativeLease,detectSessionKind,findAuthService,findNativeService,findSessionService,readSessionItemsLegacy,readSessionItemsV2,replaceNativeSession,writeNativeSessions,writeNativeSessionsV2};
