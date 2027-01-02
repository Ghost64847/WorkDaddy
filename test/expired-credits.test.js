'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
  buildExpiredCreditResourceBody,
  normalizeExpiredRetentionDays,
} = require('../scripts/credit-resource-queries.js');
const {
  extractExpiredCreditSegments,
} = require('../scripts/credit-segments.js');
const { createAccountCreditCache } = require('../scripts/account-credit-cache.js');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'inject.js'), 'utf8');
const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'daemon.js'), 'utf8');

const DAY = 86400000;
const NOW = new Date('2027-01-01T12:00:00').getTime();

function sliceBetween(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  const end = src.indexOf(endMarker, start + 1);
  assert.ok(start >= 0 && end > start, `missing slice ${startMarker} .. ${endMarker}`);
  return src.slice(start, end);
}

// 实测脱敏样本形态：Status=2 过期作废记录里 CycleCapacityRemain 已清零，套餐级 CapacityRemain 才是作废前剩余。
function expiredAccount(overrides) {
  return {
    Status: 2,
    PackageCode: 'TCACA_code_007_test',
    PackageName: '运营裂变包',
    CapacityType: 1,
    CapacityRemainPrecise: '50',
    CapacitySizePrecise: '50',
    CycleCapacityRemainPrecise: '0',
    CycleCapacitySizePrecise: '50',
    ActualCycleCapacityUsed: '50',
    DeductionEndTime: NOW - 10 * DAY,
    CycleEndTime: '',
    ExpiredTime: '',
    ...overrides,
  };
}

test('expired query body targets closed packages in the selected 30/90 day window', () => {
  const body30 = buildExpiredCreditResourceBody(30, new Date(NOW));
  assert.deepEqual(body30.Status, [2]);
  assert.equal(body30.OnlyExpiredPeriod, true);
  assert.equal(body30.OnlyValidPeriod, false);
  assert.equal(body30.PageSize, 200);
  assert.equal(body30.ProductCode, 'p_tcaca');
  const pad = (n) => String(n).padStart(2, '0');
  const fmt = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  };
  assert.equal(body30.PackageEndTimeRangeBegin, fmt(NOW - 30 * DAY));
  assert.equal(body30.PackageEndTimeRangeEnd, fmt(NOW));
  assert.equal(buildExpiredCreditResourceBody(90, new Date(NOW)).PackageEndTimeRangeBegin, fmt(NOW - 90 * DAY));

  assert.equal(normalizeExpiredRetentionDays(0), 0);
  assert.equal(normalizeExpiredRetentionDays('90'), 90);
  assert.equal(normalizeExpiredRetentionDays(30), 30);
  assert.equal(normalizeExpiredRetentionDays(45), 30);
  assert.equal(normalizeExpiredRetentionDays(undefined, 0), 0);
});

test('extracts only Status=2 unused expired balances from package-level CapacityRemain', () => {
  const segments = extractExpiredCreditSegments([
    expiredAccount({ CapacityRemainPrecise: '50', CycleCapacityRemainPrecise: '0' }),
    // Status=3 已用完：即使字段残留也不能算成过期作废
    expiredAccount({ Status: 3, CapacityRemainPrecise: '100', CycleCapacityRemainPrecise: '0', CapacityUsedPrecise: '100' }),
    // 生效中的积分不能算进已过期
    expiredAccount({ Status: 0, CapacityRemainPrecise: '999', DeductionEndTime: NOW + 10 * DAY }),
    // 已过期但剩余为 0 不计
    expiredAccount({ CapacityRemainPrecise: '0' }),
  ], { now: NOW, days: 30 });
  assert.equal(segments.length, 1);
  assert.equal(segments[0].remaining, 50);
  assert.equal(segments[0].expiresAt, NOW - 10 * DAY);
  assert.equal(segments[0].source, '运营裂变包');
});

test('expired segments respect the retention window and sort oldest first', () => {
  const accounts = [
    expiredAccount({ PackageCode: 'recent', CapacityRemainPrecise: '30', DeductionEndTime: NOW - 2 * DAY }),
    expiredAccount({ PackageCode: 'old45', CapacityRemainPrecise: '20', DeductionEndTime: NOW - 45 * DAY }),
    expiredAccount({ PackageCode: 'oldest20', CapacityRemainPrecise: '10', DeductionEndTime: NOW - 20 * DAY }),
    expiredAccount({ PackageCode: 'tooOld', CapacityRemainPrecise: '99', DeductionEndTime: NOW - 95 * DAY }),
    expiredAccount({ PackageCode: 'future', CapacityRemainPrecise: '99', DeductionEndTime: NOW + 5 * DAY }),
  ];
  const s30 = extractExpiredCreditSegments(accounts, { now: NOW, days: 30 });
  assert.deepEqual(s30.map((s) => s.remaining), [10, 30]);
  assert.deepEqual(s30.map((s) => s.expiresAt), [NOW - 20 * DAY, NOW - 2 * DAY]);
  const s90 = extractExpiredCreditSegments(accounts, { now: NOW, days: 90 });
  assert.deepEqual(s90.map((s) => s.remaining), [20, 10, 30]);
});

test('expired monthly package prefers the elapsed cycle end over a long-term deduction end', () => {
  const segments = extractExpiredCreditSegments([
    expiredAccount({
      CapacityType: 4,
      CapacityRemainPrecise: '200',
      DeductionEndTime: new Date('2035-01-01T00:00:00').getTime(),
      CycleEndTime: fmtLocal(NOW - 5 * DAY),
    }),
  ], { now: NOW, days: 30 });
  assert.equal(segments.length, 1);
  assert.equal(segments[0].expiresAt, NOW - 5 * DAY);
});

function fmtLocal(ms) {
  const pad = (n) => String(n).padStart(2, '0');
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

test('account credit cache persists only public expired credit fields', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-expired-cache-'));
  try {
    const cache = createAccountCreditCache(root);
    cache.set('u1', {
      credits: 120,
      segments: [{ remaining: 120, total: 120, expiresAt: NOW + DAY, source: '剩余', packageCode: 'a', token: 'secret' }],
      expiredCredits: 50,
      expiredDays: 30,
      expiredSegments: [{ remaining: 50, total: 50, expiresAt: NOW - DAY, source: '过期', packageCode: 'b', accessToken: 'secret' }],
      accessToken: 'secret',
    });
    const restored = createAccountCreditCache(root).get('u1');
    assert.equal(restored.expiredCredits, 50);
    assert.equal(restored.expiredDays, 30);
    assert.deepEqual(restored.expiredSegments, [{ remaining: 50, total: 50, expiresAt: NOW - DAY, source: '过期', packageCode: 'b' }]);
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'account-credit-cache.json'), 'utf8'), /secret|accessToken/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function buildUiContext(retentionValue, now) {
  const sandbox = {
    Date: class extends Date { static now() { return now; } },
    Math, Number, String, Array, Object, JSON, isFinite,
    localStorage: { getItem: (key) => (key === 'workdaddy.account.expiredCreditDays.test' ? retentionValue : null) },
    PROFILE_ID: 'test',
    WBS_EXPIRED_CREDIT_DAYS_KEY: 'workdaddy.account.expiredCreditDays.test',
    CREDIT_ICON: '<i></i>',
    state: { mask: false },
    esc: (value) => String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    fmtDateTime: (ts) => new Date(ts).toISOString().slice(0, 16),
    isIdentityExpired: () => false,
    accountStatusTagsHtml: () => '',
  };
  const code = [
    sliceBetween(injectSource, '  function expiredCreditDays()', '  var WBS_I18N_EN = {'),
    sliceBetween(injectSource, '  function creditOpacity(days)', '  function createAvatarLibrary('),
    sliceBetween(injectSource, '    function fmtCredits(', '    function todayUsageHtml('),
    sliceBetween(injectSource, '    function creditBlockHtml(', '    function nearestCreditExpiry('),
  ].join('\n');
  vm.runInNewContext(code, sandbox);
  return sandbox;
}

test('expired bar uses amount-proportional lengths and age-based shade, never touching unexpired segments', () => {
  const ctx30 = buildUiContext('30', NOW);
  const account = {
    credits: 300,
    creditSegments: [{ remaining: 300, total: 300, expiresAt: NOW + 10 * DAY, source: '有效包' }],
    expiredSegments: [
      { remaining: 75, total: 100, expiresAt: NOW - 2 * DAY, source: '刚过期' },
      { remaining: 25, total: 100, expiresAt: NOW - 25 * DAY, source: '早过期' },
      { remaining: 400, total: 400, expiresAt: NOW - 60 * DAY, source: '60天前过期' },
    ],
  };
  const html = ctx30.creditBlockHtml(300, account.creditSegments, account);
  assert.match(html, /wbs-credit-bar-expired/);
  assert.match(html, /已过期积分/);
  assert.match(html, /<b>100\.00<\/b>/); // 60 天前过期的不计入 30 天窗口
  assert.match(html, /flex:0\.7500 1 0/);
  assert.match(html, /flex:0\.2500 1 0/);
  const alphas = [...html.matchAll(/--wbs-credit-alpha:([0-9.]+);flex:/g)].map((m) => Number(m[1]));
  // 第 1 个色块属于未过期色条；后 2 个属于已过期色条（按时间升序）：过期越久颜色越淡
  assert.equal(alphas.length, 3);
  assert.ok(alphas[1] < alphas[2], `expected older segment lighter: ${alphas}`);
  assert.ok(alphas[2] > 0.8);
  assert.equal(account.creditSegments.length, 1);

  // 切到 90 天后 60 天前过期的 400 分也进入色条与合计
  const ctx90 = buildUiContext('90', NOW);
  const html90 = ctx90.expiredCreditBarHtml(account);
  assert.match(html90, /<b>500\.00<\/b>/);
  assert.match(html90, /flex:0\.8000 1 0/); // 400/500

  // 设为不显示时不渲染已过期色条
  const ctxOff = buildUiContext('0', NOW);
  assert.equal(ctxOff.expiredCreditBarHtml(account), '');

  // 可用余额为 0 时仍然能看到已过期的积分
  const ctxZero = buildUiContext('30', NOW);
  const zeroHtml = ctxZero.creditBlockHtml(0, [], { credits: 0, creditSegments: [], expiredSegments: account.expiredSegments });
  assert.match(zeroHtml, /wbs-credit-bar-expired/);
});

test('daemon and panel wiring pass expiredDays explicitly and isolate expired segments', () => {
  assert.match(daemonSource, /const DAEMON_VERSION = '1\.18\.0';/);
  assert.match(daemonSource, /const DAEMON_BUILD_ID = 'release-1\.18\.0-unified-manager-expired-credits';/);
  assert.match(daemonSource, /Number\(item\.Status\)|extractExpiredCreditSegments\(collected/);
  assert.match(daemonSource, /fetchCredits\(tk, j\.account, \{ expiredDays \}\)/);
  assert.match(daemonSource, /expiredSegments: Array\.isArray\(r\.expiredSegments\) \? r\.expiredSegments : \[\]/);
  assert.match(injectSource, /body: JSON\.stringify\(\{ uid: uid, auto: isAuto === true, expiredDays: expiredCreditDays\(\) \}\)/);
  assert.match(injectSource, /name="wbs-expired-credit-days" value="0">不显示/);
  assert.match(injectSource, /name="wbs-expired-credit-days" value="30">保留 30 天/);
  assert.match(injectSource, /name="wbs-expired-credit-days" value="90">保留 90 天/);
  assert.match(injectSource, /localStorage\.setItem\(WBS_EXPIRED_CREDIT_DAYS_KEY, String\(expiredDaysValue\)\)/);
  // 未过期汇总与账号到期排序只看 creditSegments
  const summaryFn = sliceBetween(injectSource, '  function summarizeCreditDays(', '  function creditOpacity(');
  assert.doesNotMatch(summaryFn, /expiredSegments/);
});

test('new expired-credit copy translates into English without Chinese residue', () => {
  const dictMatch = injectSource.match(/var WBS_I18N_EN = \{([\s\S]*?)\n  \};/);
  const grab = (re) => re.exec(injectSource)[0];
  const sandbox = {};
  vm.runInNewContext([
    'var WBS_I18N_EN = {' + dictMatch[1] + '};',
    'var wbsI18nMatchers = null;',
    grab(/function escapeRegExp\(s\) \{[\s\S]*?\n  \}/),
    grab(/function wbsI18nBuildMatchers\(\) \{[\s\S]*?\n  \}/),
    grab(/function wbsTranslateString\(value, language\) \{[\s\S]*?\n  \}/),
  ].join('\n'), sandbox);
  const t = sandbox.wbsTranslateString;
  for (const text of [
    '已过期积分', '已过期积分分布', '不显示', '保留 30 天', '保留 90 天',
    '近 30 天', '近 90 天', '仅统计过期作废且未用完的积分，不影响可用余额。',
    '到期时间 2026-12-22 12:00（已过期 10 天）', '已过期积分\n50.00 积分\n到期时间 2026-12-22 12:00（已过期 10 天）',
  ]) {
    assert.doesNotMatch(t(text, 'en'), /[\u4e00-\u9fff]/, text + ' -> ' + t(text, 'en'));
  }
});
