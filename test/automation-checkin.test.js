'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const os = require('node:os');
const automation = require('../scripts/automation');
const source = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');
const checkinTask = automation.normalizeTask({
  id: 'community-checkin',
  enabled: false,
  trigger: { type: 'manual' },
  steps: [{ op: 'account.forEach', accounts: 'all', switch: false, steps: [
    { op: 'logic.catch', steps: [{ op: 'account.checkin', saveAs: 'checkin' }], onError: [] },
  ] }],
});

test('multiple event triggers survive validation and match independently', () => {
  const task = automation.validateTask({id:'multi', trigger:{type:'manual',types:['clientLoaded','panelOpened']}, schedule:{type:'interval',minutes:60},steps:[]});
  assert.deepEqual(task.trigger.types,['clientLoaded','panelOpened']);
  for(const event of ['pageReady','panelOpened']) assert.equal(automation.taskMatchesEvent(task,event,{source:"connect"}),true);
  assert.equal(automation.taskMatchesEvent(task,'accountSwitched'),false);
  assert.equal(automation.taskMatchesEvent({...task,enabled:false},'panelOpened'),false);
  assert.throws(()=>automation.validateTask({...task,schedule:{type:'interval',minutes:0}}));
});

test('interval scheduler handles edits, disabled tasks and overlapping runs without catch-up storms', () => {
  const tick = automation.createScheduleTicker(); const calls=[];
  const task=automation.normalizeTask({id:'hourly',schedule:{type:'interval',minutes:60},steps:[]});
  const run=t=>calls.push(t.id);
  tick([task],run,()=>false,0);tick([task],run,()=>false,3599999);assert.equal(calls.length,0);
  tick([task],run,()=>false,3600000);assert.equal(calls.length,1);
  tick([task],run,()=>true,7200000);assert.equal(calls.length,1);
  tick([task],run,()=>false,7200001);assert.equal(calls.length,1);
  tick([{...task,enabled:false}],run,()=>false,10800000);
  tick([task],run,()=>false,10800001);assert.equal(calls.length,1);
  tick([task],run,()=>false,14400001);assert.equal(calls.length,2);
  tick([{...task,schedule:{type:'interval',minutes:5}}],run,()=>false,14400002);
  tick([{...task,schedule:{type:'interval',minutes:5}}],run,()=>false,14700002);assert.equal(calls.length,3);
});

test('built-in task installation respects edits, disabling and deletion', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wd-checkin-'));
  const presetPath = path.join(__dirname, '../scripts/builtin/automations/close-buddy-popups.json');
  try {
    automation.installBuiltinTask(dir,presetPath);
    const tasks=automation.readAutomations(dir);assert.equal(tasks.length,1);
    tasks[0].enabled=false;automation.writeAutomations(dir,tasks);
    automation.installBuiltinTask(dir,presetPath);assert.equal(automation.readAutomations(dir)[0].enabled,false);
    automation.writeAutomations(dir,[]);automation.installBuiltinTask(dir,presetPath);assert.equal(automation.readAutomations(dir).length,0);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('an imported task can silently iterate accounts, continue after failures and leave the panel open', async () => {
  const preset=checkinTask;
  assert.equal(automation.taskNeedsPanelClosed(preset),false);
  assert.equal(automation.taskNeedsPanelClosed({...preset,onFailure:[{op:'session.sendCurrent',message:'test'}]}),true);
  const calls=[];
  await automation.executeTask(preset,{
    listAccounts:async()=>[{uid:'a'},{uid:'b'},{uid:'c'}],
    accountCheckin:async a=>{calls.push(a.uid);if(a.uid==='b')throw Error('offline');return {ok:true,skipped:true};},
    accountSwitch:()=>assert.fail('must not switch accounts'),
  });
  assert.deepEqual(calls,['a','b','c']);
});

test('account.activate validates and runs per account without switching accounts', async () => {
  assert.equal(automation.SUPPORTED_OPS.has('account.activate'), true);
  const task = automation.validateTask({
    schemaVersion: 2, id: 'activate-accounts', enabled: false, trigger: { type: 'manual' },
    steps: [{ op: 'account.forEach', accounts: 'all', switch: false, steps: [
      { op: 'logic.catch', steps: [{ op: 'account.activate', saveAs: 'activation' }], onError: [
        { op: 'log.write', message: '账号 {account} 激活失败：{reason}', params: { account: '{{account.uid}}', reason: '{{vars.error.message}}' } },
      ] },
    ] }],
  });
  const calls = [];
  const logs = [];
  await automation.executeTask(task, {
    listAccounts: async () => [{ uid: 'a' }, { uid: 'b' }],
    accountActivate: async (account) => {
      calls.push(account.uid);
      if (account.uid === 'b') throw new Error('offline');
      return { ok: true, uid: account.uid, activated: true, alreadyActive: false };
    },
    accountSwitch: () => assert.fail('must not switch accounts'),
    log: line => logs.push(line),
  });
  assert.deepEqual(calls, ['a', 'b']);
  assert.ok(logs.some(line => /账号 \*\*\*b|账号 b 激活失败：offline/.test(line) || /激活失败：offline/.test(line)));
  const missing = automation.validateTask({ id: 'activate-no-dep', steps: [
    { op: 'account.forEach', accounts: 'all', switch: false, steps: [{ op: 'account.activate' }] },
  ] });
  await assert.rejects(() => automation.executeTask(missing, { listAccounts: async () => [{ uid: 'a' }] }), /账号活跃激活能力不可用/);
});

test('built-in Buddy travel activates each account without switching before travel logic', () => {
  const file = path.join(__dirname, '../scripts/builtin/automations/buddy-travel.json');
  const preset = JSON.parse(fs.readFileSync(file, 'utf8'));
  const task = automation.validateTask(preset);
  const loop = task.steps[0];
  assert.equal(loop.op, 'account.forEach');
  assert.equal(loop.switch, false);
  assert.equal(task.schedule.minutes, 10);
  const activateIndex = loop.steps.findIndex(step => step.op === 'logic.catch' && step.steps.some(inner => inner.op === 'account.activate'));
  const buddyIndex = loop.steps.findIndex(step => JSON.stringify(step).includes('activity/growth/buddy/info'));
  assert.ok(activateIndex > 0, 'per-account activation step must exist');
  assert.ok(activateIndex < buddyIndex, 'activation must run before Buddy travel checks');
  assert.ok(!JSON.stringify(task).includes('"switch": true'));
  assert.equal(preset.revision, 2);
  assert.ok(preset.upgradeFromContentHashes.includes('e330c49b5221fdd8b0390d8d85820d3ae6e9d382aa45afa2039863fcd4785223'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-buddy-upgrade-'));
  try {
    const legacy = JSON.parse(JSON.stringify(preset));
    delete legacy.revision;
    delete legacy.upgradeFromContentHashes;
    legacy.description = '自动选择已拥有的 Buddy，派出旅行并领取旅行礼物。未领养 Buddy 的账号需先在官网同意协议并解锁，此任务会跳过。需要 WorkDaddy 1.2.66 或更新版本。';
    legacy.steps[0].steps = legacy.steps[0].steps.filter(step => !(step.op === 'logic.catch' && step.steps.some(inner => inner.op === 'account.activate')));
    const legacyFile = path.join(dir, 'legacy-buddy.json');
    fs.writeFileSync(legacyFile, JSON.stringify(legacy));
    assert.equal(automation.installBuiltinTask(dir, legacyFile).status, 'installed');
    const before = automation.readAutomations(dir);
    before[0].enabled = true;
    automation.writeAutomations(dir, before);
    assert.equal(automation.installBuiltinTask(dir, file).status, 'upgraded');
    const updated = automation.readAutomations(dir)[0];
    assert.equal(updated.enabled, true, 'user enabled state survives the preset upgrade');
    assert.ok(JSON.stringify(updated.steps).includes('"account.activate"'));
    assert.equal(updated.description, preset.description);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('built-in Buddy travel executes activation per account before Buddy API calls', async () => {
  const file = path.join(__dirname, '../scripts/builtin/automations/buddy-travel.json');
  const task = automation.validateTask(JSON.parse(fs.readFileSync(file, 'utf8')));
  const calls = [];
  const result = await automation.executeTask(task, {
    listAccounts: async () => [{ uid: 'a' }, { uid: 'b' }],
    accountActivate: async (account) => {
      calls.push(`activate:${account.uid}`);
      return { ok: true, uid: account.uid, activated: true, alreadyActive: false };
    },
    httpRequest: async (request, account) => {
      if (request.url.endsWith('/activity/growth/buddy/info')) {
        calls.push(`buddy-info:${account.uid}`);
        return { ok: true, status: 200, headers: {}, text: '', json: { code: 0, data: { buddy: null } } };
      }
      if (request.url.endsWith('/activity/growth/buddy/list')) {
        calls.push(`buddy-list:${account.uid}`);
        return { ok: true, status: 200, headers: {}, text: '', json: { code: 0, data: { buddies: [] } } };
      }
      throw new Error('unexpected request: ' + request.url);
    },
    accountSwitch: () => assert.fail('must not switch accounts'),
    log: () => {},
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ['activate:a', 'buddy-info:a', 'buddy-list:a', 'activate:b', 'buddy-info:b', 'buddy-list:b']);
});

function activateHarness(options = {}) {
  const start = source.indexOf('async function activateGrowthForUid(uid) {');
  const end = source.indexOf('\nasync function automationAccountStatus', start);
  assert.ok(start > 0 && end > start);
  let reads = 0, activationCalls = 0, exists = options.exists !== false, token = options.token === undefined ? 'account-token' : options.token;
  const beforeActive = options.beforeActive === true;
  const afterActive = options.afterActive !== false;
  const ctx = {
    Promise, Date, setTimeout,
    fs: { existsSync: () => exists, readFileSync: () => '{}' },
    accountBackupFile: uid => `/fake/${uid}.json`,
    wdCompatDecryptAuthJson: value => value,
    wdCompatAuthToken: () => token,
    PROFILE: { apiHost: 'https://api.test' },
    fetchGrowthTodayActive: async () => {
      reads++;
      const active = beforeActive || (reads > 1 && afterActive);
      return { date: '2026-12-15', score: active ? 100 : 0, status_text: active ? '今日已活跃' : '', is_active: active };
    },
    activateGrowthAccount: async () => { activationCalls++; return { conversationId: 'conv-test' }; },
    log: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(source.slice(start, end), ctx);
  return {
    run: uid => ctx.activateGrowthForUid(uid),
    counts: () => ({ reads, activationCalls }),
  };
}

test('standalone activity activation skips active accounts and reuses the same flow for automation', async () => {
  const active = activateHarness({ beforeActive: true });
  const activeResult = await active.run('a');
  assert.deepEqual(JSON.parse(JSON.stringify(activeResult)), { ok: true, uid: 'a', activated: false, alreadyActive: true, date: '2026-12-15', score: 100, status_text: '今日已活跃', is_active: true });
  assert.deepEqual(active.counts(), { reads: 1, activationCalls: 0 });

  const inactive = activateHarness();
  const result = await inactive.run('b');
  assert.equal(result.ok, true);
  assert.equal(result.activated, true);
  assert.equal(result.alreadyActive, false);
  assert.equal(result.conversationId, 'conv-test');
  assert.deepEqual(inactive.counts(), { reads: 2, activationCalls: 1 });

  await assert.rejects(() => activateHarness({ exists: false }).run('c'), error => error.statusCode === 404 && /账号备份不存在/.test(error.message));
  await assert.rejects(() => activateHarness({ token: '' }).run('d'), error => error.statusCode === 400 && /备份中无 accessToken/.test(error.message));
  const routeStart = source.indexOf("p === '/api/growth/activate'");
  const routeBlock = source.slice(routeStart, routeStart + 1200);
  assert.match(source, /accountActivate: async \(account\) => \{[\s\S]{0,260}activateGrowthForUid\(account\.uid\)/);
  assert.match(routeBlock, /activateGrowthForUid\(uid\)/);
});

function claimHarness({stored=null,cached=null}={}) {
  const start=source.indexOf('const checkinClaims = new Map()');
  const end=source.indexOf('/** 通过 CDP 把右下角组件',start);
  assert.ok(start>0 && end>start);
  let requests=0,refreshes=0;const records={};
  const ctx={Map,Promise,Date,PROFILE:{capabilities:{accounts:true,checkin:true}},todayStr:()=> '2026-09-08',
    CREDIT_USAGE_STORE:{getDailyCheckin:async()=>stored,saveDailyCheckin:async()=>{}},
    loadCheckinCache:()=>cached?{a:cached}:records,saveCheckinCache:()=>{},
    wdCompatAuthToken:(auth)=>auth && typeof auth.accessToken==='string' ? auth.accessToken : '',
    classifyCheckinResult:require('../scripts/checkin-result').classifyCheckinResult,
    refreshAccountBackupToken:async()=>{refreshes++;return {root:{auth:{accessToken:'test-token'}}};},
    dailyCheckin:async()=>{requests++;await Promise.resolve();return {ok:true,code:0,message:'ok'};},log:()=>{},
  };
  vm.createContext(ctx);vm.runInContext(source.slice(start,end),ctx);
  return {claim:ctx.claimDailyForUid,counts:()=>({requests,refreshes})};
}
test('confirmed daily check-in skips even token refresh; concurrent claims share one request',async()=>{
  for(const record of [{date:'2026-09-08',ok:true,verified:true},null]){
    const h=claimHarness({stored:record,cached:record?null:{date:'2026-09-08',ok:true,code:0,message:'ok'}});
    assert.equal((await h.claim('a')).skipped,true);assert.deepEqual(h.counts(),{requests:0,refreshes:0});
  }
  const h=claimHarness();await Promise.all([h.claim('a'),h.claim('a')]);assert.deepEqual(h.counts(),{requests:1,refreshes:1});
  await h.claim('a');assert.deepEqual(h.counts(),{requests:1,refreshes:1});
});

test('legacy implicit triggers and pending UI are removed; panel event is explicit',()=>{
  assert.doesNotMatch(source,/claimDailyForAll|CHECKIN_STARTUP_DELAY_MS|CHECKIN_INTERVAL_MS|checkinSnapshot/);
  const route=source.slice(source.indexOf("if (req.method === 'GET' && p === '/api/accounts')"),source.indexOf('// 查询指定账号的剩余积分'));
  assert.doesNotMatch(route,/claimDailyForUid|refreshAccountBackupToken/);
  const ui=fs.readFileSync(path.join(__dirname,'../scripts/inject.js'),'utf8');
  assert.doesNotMatch(ui,/签到中|watchCheckin|stopCheckinPolling/);
  assert.match(ui,/\/api\/automations\/events/);
  const html=ui.slice(ui.indexOf('function checkinHtml'),ui.indexOf('function el(tag'));
  const ctx={WBS_PROFILE_IS_AI:false,CAPS:{checkin:true}};vm.createContext(ctx);vm.runInContext(html,ctx);
  assert.match(ctx.checkinHtml({}),/pending.*今日未签到/);
  assert.match(ctx.checkinHtml({checkin:{ok:true}}),/tag ok.*今日已签到/);
  assert.doesNotMatch(ctx.checkinHtml({checkin:{ok:false,message:'bad'}}),/bad/);
});

test('panel refresh exposes an explicit current-account check-in reconciliation route', () => {
  assert.match(source, /p === '\/api\/accounts\/checkin-sync'/);
  const route = source.slice(source.indexOf("p === '/api/accounts/checkin-sync'"), source.indexOf("if (req.method === 'GET' && p === '/api/accounts')"));
  assert.match(route, /claimDailyForUid\(uid\)/);
  assert.match(route, /仅支持当前账号/);
  const ui = fs.readFileSync(path.join(__dirname, '../scripts/inject.js'), 'utf8');
  assert.match(ui, /api\('\/api\/accounts\/checkin-sync'/);
  assert.match(ui, /current\.checkin = \{ ok: !!result\.ok/);
});

test('model rate limit route accepts only supported structured business codes', () => {
  assert.match(source, /p === '\/api\/model-rate-limit'/);
  const route = source.slice(source.indexOf("p === '/api/model-rate-limit'"), source.indexOf("if (req.method === 'GET' && p === '/api/accounts')"));
  assert.match(route, /\[6000, 6004\]\.includes\(reasonCode\)/);
  assert.match(route, /\[model-rate-limit\] WARN/);
  assert.match(route, /modelName/);
  assert.doesNotMatch(route, /body\.message|body\.response|body\.raw/);
  const accounts = source.slice(source.indexOf("if (req.method === 'GET' && p === '/api/accounts')"), source.indexOf('// 查询指定账号的剩余积分'));
  assert.match(accounts, /listModelRateLimits/);
  assert.match(accounts, /modelRateLimits/);
});

test('model rate limit reports are deduplicated across accounts by model and reset time', () => {
  const route = source.slice(source.indexOf("p === '/api/model-rate-limit'"), source.indexOf("if (req.method === 'GET' && p === '/api/accounts')"));
  assert.match(route, /hasModelRateLimitElsewhere\(\{ uid, modelId, resetAt, reasonCode, now \}\)/);
  assert.match(route, /skipped: 'duplicate-across-accounts'/);
  assert.match(route, /resetAt !== null/);
});

test('failed or stale cache records never suppress today\'s check-in request', async () => {
  for (const cached of [
    {date:'2026-09-08',ok:false,verified:false,code:0,message:'HTTP 500'},
    {date:'2026-09-07',ok:true,verified:true,code:0,message:'ok'},
    {date:'2026-09-08',ok:true,code:10001,message:'活动未开启'},
  ]) {
    const h=claimHarness({cached}); await h.claim('a');
    assert.deepEqual(h.counts(),{requests:1,refreshes:1});
  }
});

test('panel-open emits once per user opening and excludes automation restoration', () => {
  const ui=fs.readFileSync(path.join(__dirname,'../scripts/inject.js'),'utf8');
  const start=ui.indexOf('    function setOpen(open, options)');
  const end=ui.indexOf('    function setupFabDrag()',start);
  const calls=[];const noop=()=>{};
  const ctx={window:{},state:{open:false,creditRunId:0},panel:{classList:{toggle:noop}},fab:{classList:{toggle:noop}},
    api:(route,options)=>{if(route==='/api/automations/discovery')return Promise.resolve({tasks:[]});calls.push([route,JSON.parse(options.body).type]);return Promise.resolve();},
    preloadAutomationDiscovery:()=>Promise.resolve({tasks:[]}),CAPS:{accounts:false},refresh:noop,refreshSessionsSilently:noop,checkForUpdate:noop,acCheckPromptOnOpen:noop,syncSessionModule:noop,closeSessionCopyNotice:noop,fabQuietMode:{wake:noop}};
  vm.createContext(ctx);vm.runInContext(ui.slice(start,end),ctx);
  ctx.setOpen(true);ctx.setOpen(true);assert.equal(calls.length,1);
  ctx.setOpen(false);ctx.setOpen(true,{automation:true});assert.equal(calls.length,1);
  ctx.setOpen(false);ctx.setOpen(true);assert.deepEqual(calls,[['/api/automations/events','panelOpened'],['/api/automations/events','panelOpened']]);
});

test('automation editor assigns remaining height to the code field without an outer scroll area', () => {
  const ui=fs.readFileSync(path.join(__dirname,'../scripts/inject.js'),'utf8');
  const rules=ui.slice(ui.indexOf("'.wbs-modal.wbs-auto-editor-modal"),ui.indexOf("'.wbs-modal.wbs-auto-log-modal"));
  assert.match(rules,/\.wbs-auto-editor-body\{[^}]*display:flex[^}]*min-height:0[^}]*overflow:hidden/);
  assert.match(rules,/\.wbs-auto-steps-field\{[^}]*flex:1 1 0;min-height:0/);
  assert.match(rules,/textarea\[data-auto-field="steps"\]\{[^}]*height:0;min-height:0;resize:none;overflow:auto/);
  assert.doesNotMatch(rules,/height:calc\(100% - 164px\)|min-height:190px/);
});

test('international profiles retire old desktop builtins; WorkBuddy AI keeps only the check-in task while domestic profiles keep theirs', () => {
  const start = source.indexOf('if (PROFILE.capabilities.builtinAutomations === false) {');
  assert.ok(start >= 0);
  const init = source.slice(start, source.indexOf('\nrestoreSleepMode();'));
  const { PROFILES } = require('../scripts/profiles');
  for (const id of ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-presets-'));
    try {
      if (PROFILES[id].region === 'intl') {
        for (const preset of ['close-buddy-popups.json', 'keep-accounts-active.json', 'buddy-travel.json', 'daily-account-checkin.json']) automation.installBuiltinTask(dir, path.join(__dirname, '../scripts/builtin/automations', preset), PROFILES[id]);
      }
      const context = { PROFILE: PROFILES[id], DATA_DIR: dir, path, __dirname: path.join(__dirname, '../scripts'), installBuiltinTask: automation.installBuiltinTask, removeBuiltinTasks: automation.removeBuiltinTasks, log() {} };
      vm.runInNewContext(init, context);
      const domestic = id === 'workbuddy-cn' || id === 'codebuddy-cn';
      assert.deepEqual(automation.readAutomations(dir).map(t => t.id).sort(), domestic
        ? ['buddy-fuel-station-close-on-account-switch', 'daily-account-checkin', 'daily-growth-and-buddy', 'keep-accounts-active-1-plus-1']
        : (id === 'workbuddy-ai' ? ['daily-account-checkin'] : []));
      if (domestic || id === 'workbuddy-ai') for (const taskId of ['daily-growth-and-buddy', 'daily-account-checkin']) {
        const task = automation.readAutomations(dir).find(t => t.id === taskId);
        if (task) assert.equal(task.enabled, false);
      }
      const travel = automation.readAutomations(dir).find(t => t.id === 'daily-growth-and-buddy');
      if (travel) {
        const urls = [];
        const walk = value => {
          if (!value || typeof value !== 'object') return;
          if (value.op === 'http.requestAsAccount') urls.push(new URL(value.url).origin);
          Object.values(value).forEach(walk);
        };
        walk(travel.steps);
        assert.ok(urls.length > 0);
        const expectedOrigin = PROFILES[id].kind === 'codebuddy' ? PROFILES[id].apiHost : 'https://www.workbuddy.cn';
        assert.ok(urls.every(origin => origin === expectedOrigin), id + ': preserve WorkBuddy endpoints and isolate CodeBuddy origins');
      }
      automation.writeAutomations(dir, []);
      vm.runInNewContext(init, context);
      assert.equal(automation.readAutomations(dir).length, 0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('retiring unsupported builtins preserves imported tasks and unrelated automation settings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-retire-'));
  try {
    const file = path.join(__dirname, '../scripts/builtin/automations/daily-account-checkin.json');
    automation.writeAutomations(dir, [automation.validateTask(JSON.parse(fs.readFileSync(file, 'utf8')))]);
    automation.installBuiltinTask(dir, file); // Existing imported id is unmanaged.
    const before = automation.readAutomations(dir);
    automation.removeBuiltinTasks(dir);
    assert.deepEqual(automation.readAutomations(dir), before);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('CodeBuddy international has no check-in badge; profiles with check-in capability keep theirs', () => {
  const ui = fs.readFileSync(path.join(__dirname, '../scripts/inject.js'), 'utf8');
  const start = ui.indexOf('  function checkinHtml(a) {');
  const badge = ui.slice(start, ui.indexOf('\n  function activityStreakHtml', start));
  const { PROFILES } = require('../scripts/profiles');
  for (const id of Object.keys(PROFILES)) {
    const ctx = { WBS_PROFILE_IS_AI: id === 'workbuddy-ai', CAPS: PROFILES[id].capabilities };
    vm.runInNewContext(badge, ctx);
    if (id === 'codebuddy-intl') {
      assert.equal(ctx.checkinHtml({}), '');
      assert.equal(ctx.checkinHtml({ checkin: { ok: true } }), '');
    } else {
      assert.match(ctx.checkinHtml({}), /今日未签到/);
      assert.match(ctx.checkinHtml({ checkin: { ok: true } }), /今日已签到/);
    }
  }
  const syncStart = ui.indexOf('          if (CAPS.checkin !== false && !data.checkinAutomationEnabled');
  assert.ok(syncStart > 0, 'check-in reconciliation must not be gated off for WorkBuddy AI');
  assert.match(ui.slice(syncStart, syncStart + 200), /api\('\/api\/accounts\/checkin-sync'/);
  assert.doesNotMatch(ui, /!WBS_PROFILE_IS_AI && CAPS\.checkin/);
});
