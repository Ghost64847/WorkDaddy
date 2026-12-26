'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const compat = require('../scripts/workbuddy-compat.js');
const lib = require('../scripts/lib.js');

function visibleElement(className) {
  return {
    className: className || '',
    children: [],
    getBoundingClientRect() { return { width: 120, height: 32, left: 20 }; },
  };
}

test('composer toolbar selection prefers the modern DOM and falls back to legacy DOM', () => {
  const modern = visibleElement('cr-input-toolbar__right');
  const legacy = visibleElement('_item_hash _gapLarge_hash');
  const modernDocument = {
    querySelector(selector) { return selector === 'div.cr-input-toolbar__right' ? modern : null; },
    querySelectorAll() { return [legacy]; },
  };
  assert.deepEqual(compat.findComposerToolbar(modernDocument), { kind: 'modern', element: modern });

  const legacyDocument = {
    querySelector() { return null; },
    querySelectorAll() { return [legacy]; },
  };
  assert.deepEqual(compat.findComposerToolbar(legacyDocument), { kind: 'legacy', element: legacy });
});

test('queue adapter selection prefers prototype-capable modern adapter and retains legacy fallback', () => {
  const modernAdapter = Object.create({
    enqueueConversationMessageQueueItem() {},
    pauseConversationMessageQueue() {},
  });
  const modernRoot = visibleElement();
  modernRoot.__reactFiber$test = { memoizedProps: { adapter: modernAdapter }, return: null };
  const modernDocument = {
    querySelector(selector) { return selector === '#root > div' ? modernRoot : null; },
  };
  assert.deepEqual(compat.findQueueAdapter(modernDocument), { kind: 'modern', adapter: modernAdapter });

  const legacyAdapter = {
    enqueueConversationMessageQueueItem() {},
    pauseConversationMessageQueue() {},
  };
  const legacyRoot = visibleElement();
  legacyRoot.__reactFiber$test = { memoizedProps: { value: legacyAdapter }, return: null };
  const legacyDocument = {
    querySelector(selector) { return selector === '.voice-mic-wrap' ? legacyRoot : null; },
  };
  assert.deepEqual(compat.findQueueAdapter(legacyDocument), { kind: 'legacy', adapter: legacyAdapter });
});

test('conversation activation exposes the official session lookup and jump event', async () => {
  const emitted = [];
  const modernAdapter = Object.create({
    enqueueConversationMessageQueueItem() {},
    pauseConversationMessageQueue() {},
    emit(name, payload) { emitted.push({ name, payload }); },
  });
  modernAdapter.sessionsResource = {
    on() {}, off() {},
    getByIds(ids) { return Promise.resolve({ conversations: ids.map(id => ({ id })), missingIds: [] }); },
  };
  const modernRoot = visibleElement();
  modernRoot.__reactFiber$test = { memoizedProps: { adapter: modernAdapter }, return: null };
  const documentLike = { querySelector(selector) { return selector === '#root > div' ? modernRoot : null; } };

  const activation = compat.findConversationActivationApi(documentLike);
  assert.ok(activation);
  assert.equal(await activation.hasSession('copied-session'), true);
  activation.activate('copied-session');
  assert.deepEqual(emitted, [{
    name: 'jump-to-conversation',
    payload: { source: 'tencent-docs', sessionId: 'copied-session', reason: 'already-active' },
  }]);
});

test('conversation activation prefers the WorkBuddy 5.7 conversation-list handler', async () => {
  const calls = [];
  const navigate = async function loadConversationFromList(id, cwd = '', skipLocalCheck = false, preserveListView = false, options = {}) {
    // Markers mirror WorkBuddy >= 5.7. Its loader dedupes on loadSession, reads
    // options.conversationEngineRouteTarget and honours preserveListView.
    if (preserveListView) calls.push('preserve');
    if (options.conversationEngineRouteTarget === 'localAssistant') return;
    console.debug('[ConversationList] loadSession deduped:', id);
    calls.push([id, cwd, skipLocalCheck, preserveListView, options]);
  };
  const adapter = {
    enqueueConversationMessageQueueItem() {},
    pauseConversationMessageQueue() {},
    emit() { throw new Error('legacy activation must not be used'); },
  };
  const root = visibleElement();
  root.__reactFiber$test = {
    memoizedProps: {},
    memoizedState: { memoizedState: { current: navigate }, next: null },
    return: null,
  };
  const documentLike = {
    querySelector(selector) { return selector === '.conversation-list' ? root : null; },
  };
  const activation = compat.findConversationActivationApi(documentLike);
  assert.ok(activation);
  assert.equal(activation.authoritative, true);
  assert.equal(activation.activate('official-session'), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [['official-session', '', false, false, {}]]);
});

test('conversation activation still matches the pre-5.7 navigation handler', async () => {
  const calls = [];
  const navigate = async function handleConversationClick(id, cwd, skipLocalCheck, preserveListView, options) {
    // Markers mirror WorkBuddy <= 5.6, which used these private symbols. Both
    // were removed in 5.7, so they must stay supported for older clients.
    function dismissHoverPeek() {}
    function syncTaskRouteFromClick() {}
    dismissHoverPeek();
    syncTaskRouteFromClick();
    calls.push([id, cwd, skipLocalCheck, preserveListView, options]);
  };
  const adapter = {
    enqueueConversationMessageQueueItem() {},
    pauseConversationMessageQueue() {},
    emit() { throw new Error('legacy activation must not be used'); },
  };
  const root = visibleElement();
  root.__reactFiber$test = {
    memoizedProps: {},
    memoizedState: { memoizedState: { current: navigate }, next: null },
    return: null,
  };
  const documentLike = {
    querySelector(selector) { return selector === '.conversation-list' ? root : null; },
  };
  const activation = compat.findConversationActivationApi(documentLike);
  assert.ok(activation);
  assert.equal(activation.authoritative, true);
  assert.equal(activation.activate('legacy-session'), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [['legacy-session', '', false, false, {}]]);
});

test('conversation activation ignores the non-navigating setCurrentConversation SDK method', () => {
  // setCurrentConversation only reports the active conversation to the main
  // process. Treating it as an authoritative route transition produced
  // "official-dispatched" without a page change, then retried until timeout.
  const calls = [];
  const previousWindow = global.window;
  global.window = {
    wb: { conversations: { setCurrentConversation(id) { calls.push(id); } } },
  };
  try {
    const documentLike = { querySelector() { return null; } };
    assert.equal(compat.findConversationActivationApi(documentLike), null);
    assert.deepEqual(calls, []);
  } finally {
    if (previousWindow === undefined) delete global.window;
    else global.window = previousWindow;
  }
});

test('conversation activation uses the session navigation SDK when it is exposed', async () => {
  const calls = [];
  const previousWindow = global.window;
  global.window = {
    wb: {
      conversations: {
        navigateToSession(id, options) { calls.push([this && typeof this.navigateToSession, id, options]); return Promise.resolve(); },
      },
    },
  };
  try {
    const documentLike = { querySelector() { return null; } };
    const activation = compat.findConversationActivationApi(documentLike);
    assert.ok(activation);
    assert.equal(activation.authoritative, true);
    assert.equal(activation.activate('sdk-session'), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1], 'sdk-session');
    assert.deepEqual(calls[0][2], { ensureLoaded: true });
  } finally {
    if (previousWindow === undefined) delete global.window;
    else global.window = previousWindow;
  }
});

test('selected conversation lookup is capability based rather than profile based', () => {
  const selected = {
    className: 'conversation-item',
    firstElementChild: { className: '_card_hash _selected_hash' },
    getAttribute(name) { return name === 'data-conversation-id' ? 'conversation-modern' : null; },
  };
  const documentLike = {
    querySelectorAll(selector) {
      return selector === '.conversation-item[data-conversation-id]' ? [selected] : [];
    },
    querySelector() { return null; },
  };
  assert.equal(compat.getSelectedConversationId(documentLike), 'conversation-modern');
});

test('account import accepts legacy plaintext and preserves encrypted token envelopes', () => {
  const envelope = { $wbEncrypted: 1, envelope: 'opaque-envelope' };
  const plaintext = {
    account: { uid: 'legacy-user', nickname: 'Legacy' },
    auth: { accessToken: 'legacy-access', refreshToken: 'legacy-refresh', domain: 'https://www.workbuddy.cn' },
  };
  const encrypted = {
    account: { uid: 'encrypted-user', nickname: envelope },
    auth: { accessToken: envelope, refreshToken: envelope, domain: 'https://www.workbuddy.cn' },
  };

  const plainResult = lib.normalizeAccountImportJson(plaintext);
  assert.equal(plainResult.uid, 'legacy-user');
  assert.equal(plainResult.normalized.auth.accessToken, 'legacy-access');

  const encryptedResult = lib.normalizeAccountImportJson(encrypted);
  assert.equal(encryptedResult.uid, 'encrypted-user');
  assert.deepEqual(encryptedResult.normalized.auth.accessToken, envelope);
  assert.deepEqual(encryptedResult.normalized.auth.refreshToken, envelope);
  assert.deepEqual(encryptedResult.normalized.account.nickname, envelope);
  assert.equal(lib.wdCompatAuthToken(encryptedResult.normalized.auth), '');
  assert.equal(lib.wdCompatText(envelope), '(已加密)');
});

test('token phone claim fills an officially redacted phone field without exposing other claims', () => {
  const payload = Buffer.from(JSON.stringify({ preferred_username: '13592246735', email: 'private@example.com' })).toString('base64url');
  const token = `header.${payload}.signature`;
  assert.equal(lib.wdCompatTokenPhone(token), '13592246735');
  assert.equal(lib.wdCompatTokenPhone('header.invalid.signature'), '');
  assert.equal(lib.wdCompatTokenPhone(''), '');
});

test('Windows encrypted-field key lookup honors the configured WorkBuddy target path', { skip: process.platform !== 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-compat-target-'));
  const previousProfile = process.env.WBSWITCH_PROFILE;
  const previousDataDir = process.env.WBSWITCH_DATA_DIR;
  const target = 'Z:\\custom-workbuddy\\WorkBuddy.exe';
  try {
    fs.writeFileSync(path.join(root, 'workbuddy-target.json'), JSON.stringify({
      schemaVersion: 1,
      clientType: 'official',
      profileId: 'workbuddy-cn',
      binary: target,
      processNames: ['WorkBuddy.exe'],
      cdp: { mode: 'argument', port: 9222 },
    }));
    process.env.WBSWITCH_PROFILE = 'workbuddy-cn';
    process.env.WBSWITCH_DATA_DIR = root;
    assert.equal(lib.wdCompatExeCandidates()[0], target);
  } finally {
    if (previousProfile === undefined) delete process.env.WBSWITCH_PROFILE;
    else process.env.WBSWITCH_PROFILE = previousProfile;
    if (previousDataDir === undefined) delete process.env.WBSWITCH_DATA_DIR;
    else process.env.WBSWITCH_DATA_DIR = previousDataDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Windows encrypted-field lookup keeps WorkBuddy key providers available for CodeBuddy imports', () => {
  const candidates = lib.wdCompatWindowsExeCandidates({
    localAppData: 'C:\\Users\\tester\\AppData\\Local',
    profileId: 'codebuddy-cn',
    configured: 'C:\\Users\\tester\\AppData\\Local\\Programs\\CodeBuddy CN\\CodeBuddy CN.exe',
    runningExe: '',
  });
  assert.deepEqual(candidates.slice(0, 2), [
    'C:\\Users\\tester\\AppData\\Local\\Programs\\WorkBuddy\\WorkBuddy.exe',
    'C:\\Users\\tester\\AppData\\Local\\Programs\\WorkBuddyAI\\WorkBuddyAI.exe',
  ]);
  assert.equal(candidates.includes('C:\\Users\\tester\\AppData\\Local\\Programs\\CodeBuddy CN\\CodeBuddy CN.exe'), false);
});

/** 独立子进程里加载 lib.js（HOME/APPDATA 指向临时目录），返回 JSON 结果。 */
function runLibInChild(root, expression, envExtra = {}) {
  const script = `const lib=require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'lib.js'))}); process.stdout.write(JSON.stringify(${expression}))`;
  const env = {
    ...process.env,
    HOME: root,
    LOCALAPPDATA: path.join(root, 'AppData', 'Local'),
    APPDATA: path.join(root, 'AppData', 'Roaming'),
    XDG_DATA_HOME: path.join(root, '.local', 'share'),
    XDG_CONFIG_HOME: path.join(root, '.config'),
  };
  // 宿主 WorkBuddy 进程注入的 WORKBUDDY_CONFIG_DIR / CODEBUDDY_CONFIG_DIR 会被
  // profiles.resolveWorkBuddyDataRoot 采信，把 dataRoot 拉回真实 ~/.workbuddy，
  // 让隔离失效并可能写到真实登录文件（issue #23）。子进程隔离先清掉这些宿主变量，
  // 再套用调用方显式传入的 envExtra（例如用例特意构造的 WBSWITCH_AUTH_FILE）。
  delete env.WORKBUDDY_CONFIG_DIR;
  delete env.CODEBUDDY_CONFIG_DIR;
  delete env.WORKBUDDY_DATA_FOLDER_NAME;
  delete env.WBSWITCH_AUTH_FILE;
  Object.assign(env, envExtra);
  const result = spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    env,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout || 'null');
}

test('WORKDADDY_WB_EXE pointing at a missing install falls back to auto discovery', () => {
  // 独立子进程 + 隔离的数据目录：忽略变量时的取钥留痕只允许落进临时 daemon.log。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-compat-exe-'));
  const platformLogDir = process.platform === 'win32'
    ? path.join(root, 'AppData', 'Roaming', 'WorkDaddy')
    : process.platform === 'darwin'
      ? path.join(root, 'Library', 'Application Support', 'WorkDaddy')
      : path.join(root, '.config', 'WorkDaddy');
  fs.mkdirSync(platformLogDir, { recursive: true });
  try {
    // 历史遗留变量指向已删除的 versions 目录时不得短路候选发现（issue #5）。
    const missing = path.join(root, 'versions', '9.9.9', 'WorkBuddy.exe');
    const fallback = runLibInChild(root, 'lib.wdCompatExeCandidates()', { WORKDADDY_WB_EXE: missing });
    assert.ok(Array.isArray(fallback) && fallback.length > 0, '回退自动探测后候选不得为空');
    assert.ok(!fallback.includes(missing));
    assert.match(
      fs.readFileSync(path.join(platformLogDir, 'daemon.log'), 'utf8'),
      /WORKDADDY_WB_EXE 指向的路径不存在/
    );
    // 仍存在的显式路径保持最高优先，行为不变。
    const existing = path.join(root, 'WorkBuddy.exe');
    fs.writeFileSync(existing, '');
    assert.deepEqual(runLibInChild(root, 'lib.wdCompatExeCandidates()', { WORKDADDY_WB_EXE: existing }), [existing]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stale WBSWITCH_AUTH_FILE override is surfaced for the daemon startup banner', () => {
  // issue #4：覆盖指向客户端不读的旧路径时，启动日志必须暴露覆盖值与路径分歧。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-auth-notice-'));
  try {
    assert.equal(runLibInChild(root, 'lib.authFileOverrideNotice()', { WBSWITCH_PROFILE: 'workbuddy-cn' }), '');
    const stale = path.join(root, '.workbuddy', 'auth', 'workbuddy-desktop.info');
    const notice = runLibInChild(root, 'lib.authFileOverrideNotice()', {
      WBSWITCH_PROFILE: 'workbuddy-cn',
      WBSWITCH_AUTH_FILE: stale,
    });
    assert.ok(notice.includes(stale));
    assert.match(notice, /profile 默认/);
    assert.match(notice, /不一致/);
    // 覆盖与 profile 默认一致时只披露来源，不制造额外警示。
    const profileDefault = path.join(
      runLibInChild(root, 'lib.authDir()', { WBSWITCH_PROFILE: 'workbuddy-cn' }),
      'workbuddy-desktop.info'
    );
    const consistent = runLibInChild(root, 'lib.authFileOverrideNotice()', {
      WBSWITCH_PROFILE: 'workbuddy-cn',
      WBSWITCH_AUTH_FILE: profileDefault,
    });
    assert.ok(consistent.includes(profileDefault));
    assert.doesNotMatch(consistent, /不一致/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('account backup keeps both legacy plaintext and encrypted source bytes unchanged', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-compat-'));
  try {
    const dataDir = path.join(root, 'WorkDaddy');
    const authDir = path.join(root, 'auth');
    fs.mkdirSync(authDir, { recursive: true });
    lib.ensureDirs(dataDir);
    const envelope = { $wbEncrypted: 1, envelope: 'opaque-envelope' };
    const fixtures = [
      {
        uid: 'legacy-user',
        value: { account: { uid: 'legacy-user', nickname: 'Legacy' }, auth: { accessToken: 'legacy-access', domain: 'https://www.workbuddy.cn' } },
      },
      {
        uid: 'encrypted-user',
        value: { account: { uid: 'encrypted-user', nickname: envelope }, auth: { accessToken: envelope, domain: 'https://www.workbuddy.cn' } },
      },
    ];
    for (const fixture of fixtures) {
      const source = path.join(authDir, fixture.uid + '.info');
      const raw = JSON.stringify(fixture.value, null, 2);
      fs.writeFileSync(source, raw);
      lib.backupAuthFile(dataDir, source);
      assert.equal(fs.readFileSync(lib.backupPath(dataDir, fixture.uid), 'utf8'), raw);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('injected compatibility is packaged and AI theme access is no longer profile-gated', () => {
  const root = path.join(__dirname, '..');
  const daemon = fs.readFileSync(path.join(root, 'scripts', 'daemon.js'), 'utf8');
  const inject = fs.readFileSync(path.join(root, 'scripts', 'inject.js'), 'utf8');
  const macBuild = fs.readFileSync(path.join(root, 'scripts', 'build-mac-dmg.sh'), 'utf8');
  const winVerify = fs.readFileSync(path.join(root, 'scripts', 'verify-win.cmd'), 'utf8');

  assert.match(daemon, /workbuddy-compat\.js/);
  assert.match(macBuild, /workbuddy-compat\.js/);
  assert.match(winVerify, /workbuddy-compat\.js/);
  assert.match(inject, /WBS_COMPAT\.findComposerToolbar\(document\)/);
  assert.match(inject, /WBS_COMPAT\.findQueueAdapter\(document\)/);
  assert.match(inject, /if \(!CAPS\.theme\)/);
  assert.doesNotMatch(inject, /if \(!CAPS\.theme \|\| WBS_PROFILE_IS_AI\)/);
  assert.doesNotMatch(inject, /migrateWorkBuddyAiThemeOnce/);
});

test('CodeBuddy activation uses its official guarded navigation handler with the native signature', async()=>{
  const calls=[];
  const navigate=async function(id,cwd,skip,preserve,title){
    const SessionLoadCancelledError='SessionLoadCancelledError';
    function getPendingMessageTracker(){} function getInitialMessages(){}
    calls.push([id,cwd,skip,preserve,title]);
  };
  const root=visibleElement();
  root.__reactFiber$native={memoizedState:{memoizedState:{current:navigate}},return:null};
  const doc={querySelector:s=>s==='[data-conversation-id]'?root:null};
  assert.equal(compat.findConversationActivationApi(doc),null);
  const api=compat.findConversationActivationApi(doc,{profileId:'codebuddy-cn'});
  assert.equal(api.authoritative,true);assert.equal(api.activate('native-session'),true);
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(calls,[['native-session','',false,false,undefined]]);
});


test('CodeBuddy send lookup selects official submit handler and excludes plugin buttons', () => {
  const compat = require('../scripts/workbuddy-compat');
  const plugin={className:'wbs-explore-inline',closest:()=>({})};
  const enhance={className:'_icon_hash',closest:()=>null,__reactProps$x:{onClick:()=>{}}};
  const send={className:'_icon_hash _active_hash',closest:()=>null,
    __reactProps$x:{onClick:function(){ editor.prepareBeforeSubmit?.(); editor.flushPendingContentChange(); }}};
  const box={querySelectorAll:()=>[plugin,enhance,send]};
  const doc={activeElement:{closest:()=>box},querySelectorAll:()=>[box]};
  assert.equal(compat.findCodeBuddySendButton(doc),send);
  box.querySelectorAll=()=>[plugin,enhance];
  assert.equal(compat.findCodeBuddySendButton(doc),null);
  doc.activeElement=null;doc.querySelectorAll=()=>[box,box];
  assert.equal(compat.findCodeBuddySendButton(doc),null);
});

test('Windows key lookup scans per-user, x86 and running-process installs', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'lib.js'), 'utf8');
  assert.match(source, /function wdCompatRunningExe\(\)/);
  // 5.12+ 主进程名是 WorkBuddy-app，只枚举 WorkBuddy/WorkBuddyAI 会漏掉自定义安装目录（issue #6）。
  assert.match(source, /Get-Process -Name 'WorkBuddy\*','WorkBuddyAI\*'/);
  assert.match(source, /-app\\\\\.exe\$/);
  assert.match(source, /'WorkBuddy-app\.exe', 'WorkBuddyAI-app\.exe'/);
  // 配置路径旁的 versions\*\*-app.exe 必须先于顶层启动器被选中。
  assert.match(source, /const cfgDir = pathApi\.dirname\(configured\);/);
  assert.match(source, /for \(const base of \[cfgDir, pathApi\.dirname\(cfgDir\)\]\)/);
  assert.match(source, /pathApi\.join\(localAppData, 'Programs'\), localAppData, programFiles, programFilesX86/);
  const candidates = lib.wdCompatWindowsExeCandidates({
    localAppData: 'C:\\Users\\tester\\AppData\\Local',
    programFiles: 'C:\\Program Files',
    programFilesX86: 'C:\\Program Files (x86)',
    profileId: 'workbuddy-cn',
    runningExe: 'D:\\Apps\\WorkBuddy\\versions\\5.12.3\\WorkBuddy-app.exe',
  });
  assert.equal(candidates[0], 'D:\\Apps\\WorkBuddy\\versions\\5.12.3\\WorkBuddy-app.exe');
  assert.ok(candidates.includes('C:\\Program Files (x86)\\WorkBuddy\\WorkBuddy.exe'));
});

test('auth parsing falls back to allAccounts when account is absent', () => {
  const record = lib.parseAuthJson({
    allAccounts: [{ uid: 'all-accounts-user', nickname: 'Backup', phoneNumber: '13800000000' }],
    auth: { accessToken: 'plain-access-token', domain: 'https://www.workbuddy.cn' },
  }, { strict: false });
  assert.ok(record, 'allAccounts-only auth file must still be readable');
  assert.equal(record.uid, 'all-accounts-user');
});

test('auth parsing ignores an empty account placeholder before allAccounts', () => {
  const record = lib.parseAuthJson({
    account: {},
    accounts: [],
    allAccounts: [{ uid: 'real-account', nickname: 'Real' }],
    auth: { accessToken: 'plain-access-token', domain: 'https://www.workbuddy.cn' },
  }, { strict: false });
  assert.ok(record, 'empty account placeholder must not hide allAccounts');
  assert.equal(record.uid, 'real-account');
});

test('Windows key lookup finds the versioned -app.exe when the client lives on a custom drive',
  { skip: process.platform !== 'win32' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-compat-drive-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installRoot = path.win32.join(root, 'Program Files', 'WorkBuddy');
  const launcher = path.win32.join(installRoot, 'WorkBuddy.exe');
  const appExe = path.win32.join(installRoot, 'versions', '5.12.3', 'WorkBuddy-app.exe');
  fs.mkdirSync(path.dirname(appExe), { recursive: true });
  fs.writeFileSync(launcher, '');
  fs.writeFileSync(appExe, '');

  const candidates = lib.wdCompatWindowsExeCandidates({
    localAppData: 'C://Users//tester//AppData//Local',
    programFiles: 'C://Program Files',
    programFilesX86: 'C://Program Files (x86)',
    profileId: 'workbuddy-cn',
    configured: launcher,
    runningExe: '',
  });
  assert.ok(candidates.includes(appExe),
    'a client installed outside the C: roots must still expose its versioned -app.exe');
  // 顶层启动器不转发 --wd-compat-print-key，真正的 *-app.exe 必须排在它前面。
  assert.equal(candidates[0], appExe, 'versioned -app.exe precedes the launcher');
});

test('background key prefetch warms the in-memory cache without a synchronous request-path lookup',
  { skip: process.platform === 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-prefetch-'));
  try {
    const helper = path.join(root, 'fake-workbuddy');
    fs.writeFileSync(helper, '#!/bin/sh\nprintf "WD_COMPAT_KEY AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\\n"\n');
    fs.chmodSync(helper, 0o755);
    const script = `const lib=require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'lib.js'))});`
      + ` lib.prefetchWdCompatKey().then((ok)=>{ process.stdout.write(JSON.stringify({ ok })); });`
      + ` process.stdout.write('started');`;
    const scriptFile = path.join(root, 'prefetch.js');
    fs.writeFileSync(scriptFile, script);
    const result = spawnSync(process.execPath, [scriptFile], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: root,
        LOCALAPPDATA: path.join(root, 'AppData', 'Local'),
        APPDATA: path.join(root, 'AppData', 'Roaming'),
        WORKDADDY_WB_EXE: helper,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^started/);
    assert.match(result.stdout, /\{"ok":true/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
