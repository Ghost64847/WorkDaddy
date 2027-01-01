'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const repoRoot = path.join(__dirname, '..');
const daemon = fs.readFileSync(path.join(repoRoot, 'scripts', 'daemon.js'), 'utf8');
const inject = fs.readFileSync(path.join(repoRoot, 'scripts', 'inject.js'), 'utf8');

const EXTRA_FEATURES = [
  ['refreshTokens', 'extraRefreshTokensEnabled'],
  ['checkinSync', 'extraCheckinSyncEnabled'],
  ['automationSchedule', 'extraAutomationScheduleEnabled'],
  ['automationDiscovery', 'extraAutomationDiscoveryEnabled'],
  ['credits', 'extraCreditsEnabled'],
  ['modelQuota', 'extraModelQuotaEnabled'],
  ['creditRotation', 'extraCreditRotationEnabled'],
  ['growth', 'extraGrowthEnabled'],
];

test('daemon exposes per-feature extra-request switches defaulting to enabled', () => {
  for (const [feature, key] of EXTRA_FEATURES) {
    assert.match(daemon, new RegExp(`\\['${feature}', '${key}'\\]`), feature);
  }
  const start = daemon.indexOf('function sessBuild(st, phrases) {');
  const end = daemon.indexOf('\nfunction readSessionState', start);
  assert.ok(start >= 0 && end > start);
  const ctx = { EXTRA_REQUEST_STATE_KEYS: EXTRA_FEATURES.map((item) => item[1]) };
  vm.runInNewContext(daemon.slice(start, end) + '\nthis.sessBuild = sessBuild;', ctx);
  const defaults = ctx.sessBuild({}, []);
  for (const [, key] of EXTRA_FEATURES) assert.equal(defaults[key], true, key);
  const changed = ctx.sessBuild({ extraRefreshTokensEnabled: false }, []);
  assert.equal(changed.extraRefreshTokensEnabled, false);
  assert.equal(changed.extraGrowthEnabled, true);
});

test('daemon routes only guard automatically triggered extra requests', () => {
  const routeBlock = (route, method) => {
    const needle = `p === '${route}'`;
    let idx = -1;
    let from = 0;
    while ((idx = daemon.indexOf(needle, from)) >= 0) {
      const lineStart = daemon.lastIndexOf('\n', idx);
      const line = daemon.slice(lineStart, idx);
      if (!method || line.includes(`req.method === '${method}'`)) break;
      from = idx + needle.length;
    }
    assert.ok(idx >= 0, route);
    return daemon.slice(idx, idx + 300);
  };
  const guarded = {
    '/api/automations/discovery': 'automationDiscovery',
    '/api/accounts/checkin-sync': 'checkinSync',
    '/api/model-quota': 'modelQuota',
    '/api/model-quota/all': 'modelQuota',
    '/api/accounts/refresh-tokens': 'refreshTokens',
    '/api/credit-rotation': 'creditRotation',
    '/api/growth/daily-progress': 'growth',
    '/api/growth/streak': 'growth',
    '/api/growth/today-active': 'growth',
  };
  for (const [route, feature] of Object.entries(guarded)) {
    assert.match(routeBlock(route), new RegExp(`extraRequestEnabled\\('${feature}'\\)`), route);
  }
  for (const route of ['/api/oauth/start', '/api/oauth/poll', '/api/models/test', '/api/growth/streak/claim', '/api/growth/activate', '/api/credit-stats']) {
    assert.doesNotMatch(routeBlock(route), /extraRequestEnabled|EXTRA_REQUESTS_DISABLED/, route);
  }
  const sliceFn = (name, endMarker) => {
    const start = daemon.indexOf(name);
    assert.ok(start >= 0, name);
    const end = daemon.indexOf(endMarker, start);
    return daemon.slice(start, end > start ? end : start + 2000);
  };
  assert.match(sliceFn('async function refreshAccountBilling(', 'const ACCOUNT_BILLING'), /extraRequestEnabled\('modelQuota'\)/);
  // 低层共享助手（缓存加载器 / token 刷新 / 积分拉取 / 当日用量同步）同时服务手动签到、手动积分刷新与自动化手动运行，
  // 不能把开关拦截塞进底层助手，否则关掉「自动请求」会连带禁用手动签到与手动刷新。
  assert.doesNotMatch(sliceFn('const growthStreakCache =', 'const dailyProgressCache ='), /extraRequestEnabled\('growth'\)/);
  assert.doesNotMatch(sliceFn('const dailyProgressCache =', 'const automationStateFile'), /extraRequestEnabled\('growth'\)/);
  assert.doesNotMatch(sliceFn('async function performAccountTokenRefresh(', 'async function syncRefreshedLiveAuth'), /extraRequestEnabled\('refreshTokens'\)/);
  assert.match(sliceFn('async function refreshAllAccountTokensOnPanelOpen(', '// 每日签到'), /extraRequestEnabled\('refreshTokens'\)/);
  assert.doesNotMatch(sliceFn('async function fetchCredits(', 'async function refreshCreditRotationAccounts'), /extraRequestEnabled\('credits'\)/);
  assert.doesNotMatch(sliceFn('async function syncCurrentCreditUsage(', 'function handleApi'), /extraRequestEnabled\('credits'\)/);
  // /api/credits 仅对 body.auto === true 的自动批量请求返回 403，手动单账号刷新（auto !== true）始终放行。
  const creditsIdx = daemon.indexOf("p === '/api/credits'");
  assert.ok(creditsIdx > 0);
  assert.match(daemon.slice(creditsIdx, creditsIdx + 360), /body\.auto === true[^\n]+extraRequestEnabled\('credits'\)/);
  assert.match(sliceFn('function runAutomationSchedules()', 'const automationScheduleTimer'), /extraRequestEnabled\('automationSchedule'\)/);
});

test('update preferences default to auto-check on and auto-install off', () => {
  const start = daemon.indexOf("const UPDATE_PREFS_NS = 'update';");
  const end = daemon.indexOf('\nfunction buildAskRuleBlock', start);
  assert.ok(start >= 0 && end > start);
  let store = {};
  const ctx = {
    readWorkbuddySettings: () => JSON.parse(JSON.stringify(store)),
    writeWorkbuddySettings: (settings) => { store = JSON.parse(JSON.stringify(settings)); },
  };
  vm.runInNewContext(daemon.slice(start, end) + '\nthis.readUpdatePrefs = readUpdatePrefs; this.writeUpdatePrefs = writeUpdatePrefs;', ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.readUpdatePrefs())), { autoCheckEnabled: true, autoInstallEnabled: false });
  ctx.writeUpdatePrefs({ autoCheckEnabled: false, autoInstallEnabled: true });
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.readUpdatePrefs())), { autoCheckEnabled: false, autoInstallEnabled: true });
  assert.equal(store.wbs.update.state.autoCheckEnabled, false);
  assert.equal(store.wbs.update.state.autoInstallEnabled, true);
  ctx.writeUpdatePrefs({ autoCheckEnabled: true, autoInstallEnabled: false });
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.readUpdatePrefs())), { autoCheckEnabled: true, autoInstallEnabled: false });
});

test('daemon update preferences gate auto-check timers, auto-install, and update-settings API', () => {
  assert.match(daemon, /if \(req\.method === 'GET' && p === '\/api\/update-settings'\)/);
  assert.match(daemon, /if \(req\.method === 'POST' && p === '\/api\/update-settings'\)/);
  assert.match(daemon, /setTimeout\(\(\) => \{ if \(readUpdatePrefs\(\)\.autoCheckEnabled\) checkUpdate\(true\)/);
  assert.match(daemon, /updateTimer = setInterval\(\(\) => \{ if \(readUpdatePrefs\(\)\.autoCheckEnabled\) checkUpdate\(false\)/);
  const checkStart = daemon.indexOf('function checkUpdate(force)');
  const autoStart = daemon.indexOf('function maybeAutoInstallUpdate()');
  const downloadStart = daemon.indexOf('\nfunction downloadUpdate()', autoStart);
  assert.ok(checkStart >= 0 && autoStart > checkStart && downloadStart > autoStart);
  assert.match(daemon.slice(checkStart, autoStart), /maybeAutoInstallUpdate\(\)/);
  const auto = daemon.slice(autoStart, downloadStart);
  assert.match(auto, /if \(IS_LINUX \|\| IS_PORTABLE_WIN\) return;/);
  assert.match(auto, /if \(!prefs\.autoInstallEnabled\) return;/);
  assert.match(auto, /if \(updateOperationActive\(\)\) return;/);
  assert.match(auto, /downloadUpdate\(\)/);
  assert.match(auto, /applyUpdate\(\)/);
  assert.match(auto, /readUpdatePrefs\(\)\.autoInstallEnabled/);
});

test('enhance pane shows one switch per automatic extra request and defaults to on', () => {
  assert.match(inject, /id="wbs-extra-requests-card"/);
  assert.match(inject, /EXTRA_REQUEST_OPTIONS\.map\(function \(opt\)/);
  for (const [feature, key] of EXTRA_FEATURES) {
    assert.match(inject, new RegExp(`feature: '${feature}', key: '${key}'`), feature);
  }
  assert.match(inject, /var EXTRA_REQUEST_OPTIONS = \[/);
  assert.match(inject, /extraRequests: \{ refreshTokens: true, checkinSync: true, automationSchedule: true, automationDiscovery: true, credits: true, modelQuota: true, creditRotation: true, growth: true \}/);
  assert.match(inject, /setSessionSwitchWire\(opt\.key, this\)/);
  assert.match(inject, /sessState\.extraRequests\[opt\.feature\] = d\[opt\.key\] !== false/);
});

test('injected UI skips each automatic extra request when its switch is off without gating manual actions', () => {
  assert.match(inject, /function refreshUsageQuota\(force\) \{\s*if \(typeof extraRequestOff === 'function' && extraRequestOff\('modelQuota'\)\) return;/);
  assert.match(inject, /function fetchCreditsForAccounts\(\) \{\s*if \(typeof extraRequestOff === 'function' && extraRequestOff\('credits'\)\) return;/);
  assert.match(inject, /function fetchAllAccountsFreeQuota\(\) \{\s*if \(typeof extraRequestOff === 'function' && extraRequestOff\('modelQuota'\)\) return;/);
  const growthActivity = inject.slice(inject.indexOf('function fetchActivityForAccounts()'), inject.indexOf('function requestCredit('));
  assert.match(growthActivity, /extraRequestOff\('growth'\)/);
  const growthDaily = inject.slice(inject.indexOf('function fetchDailyProgressForAccounts(force)'), inject.indexOf('function accountCardLayoutKey('));
  assert.match(growthDaily, /extraRequestOff\('growth'\)/);
  assert.match(inject, /newlyOpened && CAPS\.accounts && !\(typeof extraRequestOff === 'function' && extraRequestOff\('refreshTokens'\)\)/);
  assert.match(inject, /!data\.checkinAutomationEnabled[^\n]*extraRequestOff\('checkinSync'\)/);
  assert.match(inject, /preloadAutomationDiscovery\(\) \{\s*if \(automationDiscoveryPromise\) return automationDiscoveryPromise;\s*if \(typeof extraRequestOff === 'function' && extraRequestOff\('automationDiscovery'\)\) return Promise\.resolve\(\{ ok: false, disabled: true, tasks: \[\] \}\);/);
  const rotation = inject.slice(inject.indexOf('function checkCreditRotationAfterSession()'), inject.indexOf('function updateCheckinCells('));
  assert.ok((rotation.match(/extraRequestOff\('creditRotation'\)/g) || []).length >= 2);
  const seamless = inject.slice(inject.indexOf('function startSeamlessLogin'), inject.indexOf('// ===== 主题系统'));
  assert.doesNotMatch(seamless, /extraRequestOff/);
  const claim = inject.slice(inject.indexOf('function claimStreakTierReward('), inject.indexOf('function fetchDailyProgressForAccounts('));
  assert.doesNotMatch(claim, /extraRequestOff/);
});

test('about page adds auto-check (default on) and auto-install (default off) switches', () => {
  assert.match(inject, /id="wbs-auto-check-update" checked/);
  assert.match(inject, /id="wbs-auto-install-update"><span class="wbs-switch-slider"><\/span><\/label>/);
  assert.match(inject, /id="wbs-update-check-now"/);
  const about = inject.slice(inject.indexOf('function buildAboutPane()'), inject.indexOf('function wireClientTempCleanup'));
  assert.match(about, /wireUpdateSettings\(\)/);
  assert.match(about, /loadUpdateSettings\(true\)\.then\(function \(\) \{/);
  assert.match(about, /if \(updateSettings\.autoCheckEnabled\) checkForUpdate\(\);/);
  const wire = inject.slice(inject.indexOf('function wireUpdateSettings()'), inject.indexOf('function checkForUpdate('));
  assert.match(wire, /api\('\/api\/update-settings', \{ method: 'POST'/);
  assert.match(wire, /saveUpdatePrefs\(\{ autoCheckEnabled: enabled \}\)/);
  assert.match(wire, /saveUpdatePrefs\(\{ autoInstallEnabled: enabled \}\)/);
  assert.match(wire, /checkForUpdate\(true\)/);
  assert.match(wire, /if \(updateSettings\.autoInstallEnabled && updateSettings\.autoCheckEnabled\) checkForUpdate\(\);/);
  const check = inject.slice(inject.indexOf('function checkForUpdate('), inject.indexOf('function updateLogTimestamp()'));
  assert.match(check, /if \(updateSettings\.autoInstallEnabled\) setUpdatePrefsStatus\('正在自动更新…'\);/);
  assert.doesNotMatch(check, /正在自动更新…'\);\s*startUpdate/); assert.match(check, /btn\.onclick = function \(\) \{ startUpdate\(\); \}/, 'manual update button still works');
  assert.match(inject, /if \(typeof updateSettingsLoaded === 'undefined'\) \{\s*checkForUpdate\(\);/);
  assert.match(inject, /if \(updateSettingsLoaded\) \{\s*if \(updateSettings\.autoCheckEnabled\) checkForUpdate\(\);/);
  assert.match(inject, /try \{ loadUpdateSettings\(\); \} catch \(e\) \{\}/);
});

test('manual credit refresh and /api/credits are not blocked when auto credit queries are off', () => {
  assert.doesNotMatch(inject.slice(inject.indexOf('function refreshCreditForAccount(uid)'), inject.indexOf('// 积分查询按 200ms')), /extraRequestOff/);
  assert.match(inject, /function fetchCreditsForAccounts\(\) \{\s*if \(typeof extraRequestOff === 'function' && extraRequestOff\('credits'\)\) return;/);
  assert.match(inject, /requestCredit\(a\.uid, true\)/);
  assert.match(inject, /body: JSON\.stringify\(\{ uid: uid, auto: isAuto === true, expiredDays: expiredCreditDays\(\) \}\)/);
});

test('titlebar summary hot poll skips cost aggregates and quota ring respects modelQuota switch', () => {
  assert.match(inject, /api\('\/api\/usage\/summary\?includeSubagents=1&includeCost=0'\)/);
  assert.match(daemon, /url\.searchParams\.get\('includeCost'\) !== '0'/);
  assert.match(inject, /if \(typeof extraRequestOff === 'function' && extraRequestOff\('modelQuota'\)\) \{ quotaCapsule\.hidden = true; return; \}/);
});
