'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, '../scripts/inject.js'), 'utf8');
const ctx = { isIdentityExpired: a => !!a.expired };
vm.runInNewContext(source.slice(source.indexOf('  function summarizeCreditDays('), source.indexOf('  function checkinHtml(')), ctx);
test('summary counts credit segments once, grouping exact remaining days across accounts', () => {
  const now = 100000, day = 86400000;
  const result = ctx.summarizeCreditDays([
    { credits: 100, creditSegments: [{ remaining: 30, expiresAt: now + day }, { remaining: 70, expiresAt: now + 7 * day }] },
    { credits: 55, creditSegments: [{ remaining: 20, expiresAt: now + day }, { remaining: 5, expiresAt: null }] },
    { credits: null }, { credits: 100, creditUnlimited: true }, { credits: 30, expired: true },
  ], now);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { rows: [{ days: 1, credits: 50 }, { days: 7, credits: 70 }], accountCount: 5, unavailable: 2, unlimited: 1 });
});
test('zero, expired, malformed and stale oversized segments cannot inflate the total', () => {
  const result = ctx.summarizeCreditDays([{ credits: 12, creditSegments: [null, { remaining: 'bad' }, { remaining: -5 }, { remaining: 5, expiresAt: 1 }, { remaining: 100, expiresAt: 86400001 }] }], 2);
  assert.deepEqual(JSON.parse(JSON.stringify(result.rows)), [{ days: 0, credits: 5 }, { days: 1, credits: 7 }]);
  assert.equal(ctx.summarizeCreditDays([], 1).rows.length, 0);
});

test('expired unlimited accounts are excluded from the summary counters', () => {
  const result = ctx.summarizeCreditDays([
    { credits: 0, creditUnlimited: true, expired: true },
    { credits: 0, creditUnlimited: true },
  ], 1);
  assert.equal(result.unlimited, 1);
  assert.equal(result.unavailable, 1);
});

test('credit totals exclude expired identities even when they have cached balances', () => {
  const start = source.indexOf('    function updateCreditSummaryFromAccounts()');
  const end = source.indexOf('    function refreshCreditForAccount(', start);
  const context = {
    state: { accounts: [
      { uid: 'expired', credits: 100, identityExpired: true },
      { uid: 'valid', credits: 20 },
    ], creditSummaryValue: null },
    isIdentityExpired: account => !!account.identityExpired,
    updateAccountSummary() {},
  };
  vm.runInNewContext(source.slice(start, end), context);
  context.updateCreditSummaryFromAccounts();
  assert.equal(context.state.creditSummaryValue, 20);
});

test('summary scrollbars appear only while scrolling and reset on close or reinjection', () => {
  const listeners = new Map(), timers = new Map(); let serial = 0;
  const element = () => { const classes = new Set(); return { hidden: true, classes,
    classList: { add: x => classes.add(x), remove: x => classes.delete(x) },
    setAttribute() {}, contains: () => false, remove() {} }; };
  const button = element(), popup = element(), chart = element(); let dispose;
  const context = { accountsPane: { querySelector: () => button }, el: () => popup,
    mountPersistentOverlay() {}, clearTimeout: id => timers.delete(id),
    setBuildTimeout(fn) { timers.set(++serial, fn); return serial; },
    listen(node, type, fn) { listeners.set((node === popup ? 'popup:' : node === button ? 'button:' : 'other:') + type, fn); },
    window: {}, document: {}, root: {}, hideCreditTooltip() {}, registerDisposer: fn => { dispose = fn; } };
  const start = source.indexOf('    function setupCreditSummary()');
  vm.runInNewContext(source.slice(start, source.indexOf('    function openOfficialGrowthCenter()', start)), context);
  context.setupCreditSummary();
  assert.equal(chart.classes.has('is-scrolling'), false);
  listeners.get('popup:scroll')({ target: chart });
  assert.equal(chart.classes.has('is-scrolling'), true);
  listeners.get('popup:scroll')({ target: chart });
  assert.equal(timers.size, 1);
  timers.values().next().value();
  assert.equal(chart.classes.has('is-scrolling'), false);
  listeners.get('popup:scroll')({ target: chart });
  listeners.get('button:keydown')({ key: 'Escape', stopPropagation() {} });
  assert.equal(chart.classes.has('is-scrolling'), false);
  assert.equal(timers.size, 0);
  listeners.get('popup:scroll')({ target: chart });
  dispose();
  assert.equal(chart.classes.has('is-scrolling'), false);
  assert.equal(timers.size, 0);
  assert.match(source, /\.wbs-credit-summary-chart\{[^}]*scrollbar-color:transparent transparent/);
});

test('credit summary popover keeps an opaque themed surface in WorkDaddy Code light and dark modes', () => {
  assert.match(source, /\.wbs-credit-summary-popover\{[^}]*background:var\(--wb-bg-primary,#fff\)/);
  assert.doesNotMatch(source, /\.wbs-credit-summary-popover\{[^}]*background:var\(--wb-bg-popover/);
  assert.match(source, /\.wbs-credit-summary-popover\{[^}]*color:var\(--wb-color-text-primary,#1f1f1f\)/);
  assert.match(source, /\.wbs-credit-summary-popover\{[^}]*border:1px solid var\(--wb-border-default,#e5e5e5\)/);
  assert.match(source, /\.wbs-credit-summary-popover\[data-wbs-profile\^="codebuddy-"\][^']*--wb-bg-popover:#fff/);
  assert.match(source, /\.wbs-credit-summary-popover\[data-wbs-profile\^="codebuddy-"\][^']*--wb-color-text-primary:#e6e6e9/);
  assert.match(source, /\.wbs-credit-summary-row>span\{[^}]*color:var\(--wb-color-text-secondary,#666\)/);
  assert.match(source, /\.wbs-credit-summary-track\{[^}]*background:var\(--wb-bg-tertiary,#f0f1f3\)/);
});


test('credit summary popover groups distant buckets, normalizes bar width and offers a per-account view', () => {
  const start = source.indexOf('    function setupCreditSummary()');
  const end = source.indexOf('    var OFFICIAL_GROWTH_TARGET = ', start);
  assert.ok(start > 0 && end > start);
  const block = source.slice(start, end);
  // 8 天以后聚合成三组（点开看逐日），≤7 天仍逐日
  assert.match(block, /csGroupHtml\('8-30 天', g1, maxAmount, totalAmount\)/);
  assert.match(block, /csGroupHtml\('31-90 天', g2, maxAmount, totalAmount\)/);
  assert.match(block, /csGroupHtml\('90 天以上', g3, maxAmount, totalAmount\)/);
  // 条长按最大值归一，而不是每行等宽
  assert.match(block, /\(Number\(credits\) \|\| 0\) \/ \(maxAmount \|\| 1\) \* 100/);
  // 顶部概览 + 按天/按账号切换
  assert.match(block, /wbs-cs-overview/);
  assert.match(block, /data-cs-view="days"/);
  assert.match(block, /data-cs-view="accounts"/);
  assert.match(block, /function csAccountViewHtml\(now\)/);
});

test('credit summary new copy ships with English translations', () => {
  const start = source.indexOf('var WBS_I18N_EN = {');
  const dict = source.slice(start, source.indexOf('\n  };', start));
  for (const key of ['按天', '按账号', '到期积分合计', '3 天内到期', '最近到期', '1 天内', '2-3 天', '4-7 天', '8-30 天', '31-90 天', '90 天以上', '31 天以上', '最早到期', '余额未获取']) {
    assert.ok(dict.includes("'" + key + "': '"), 'missing translation: ' + key);
  }
  assert.match(dict, /'占 \{n\}%': 'Share \{n\}%'/);
});

test('credit summary popover stays on solid opaque theme surface across light, dark and glass themes', () => {
  assert.match(source, /html\.cb-dark \.wbs-credit-summary-popover,html\[data-theme="dark"\] \.wbs-credit-summary-popover,body\[data-vscode-theme-name\*="night" i\] \.wbs-credit-summary-popover\{background:var\(--wb-bg-primary,#131316\)/);
  assert.match(source, /html\[data-wbs-theme-id="nebula"\] \.wbs-credit-summary-popover\{background:var\(--wb-bg-primary,#131316\) !important;color:var\(--wb-color-text-primary,#e6e6e9\) !important/);
  assert.doesNotMatch(source, /:is\(\.wbs-status-popover,\.wbs-credit-summary-popover,\.wbs-modal\)\{background/);
});

test('credit summary placement stays inside viewport and flips above anchor when bottom space is tight', () => {
  const ctx = {};
  vm.runInNewContext(source.slice(source.indexOf('  function computeCreditSummaryPlacement('), source.indexOf('  function checkinHtml(')), ctx);
  // plenty of space below: anchors under button (bottom + 6), clamped left/right
  const below = ctx.computeCreditSummaryPlacement({ left: 260, right: 300, top: 100, bottom: 130 }, 348, 300, 680, 800);
  assert.equal(below.left, 260);
  assert.equal(below.top, 136);
  assert.ok(below.maxHeight >= 300);
  assert.ok(below.left + 348 <= 680 - 8);
  // near right edge: left clamped inside viewport
  const rightEdge = ctx.computeCreditSummaryPlacement({ left: 600, right: 640, top: 100, bottom: 130 }, 348, 300, 680, 800);
  assert.equal(rightEdge.left, 680 - 348 - 8);
  // near bottom of window: flips above the button, fully inside viewport
  const flipUp = ctx.computeCreditSummaryPlacement({ left: 40, right: 80, top: 700, bottom: 730 }, 348, 280, 680, 760);
  assert.ok(flipUp.top + Math.min(280, flipUp.maxHeight) <= 700 - 6);
  assert.ok(flipUp.top >= 8 && flipUp.maxHeight >= 80);
  // short window: never pushes top below 8 or maxHeight below 80
  const tiny = ctx.computeCreditSummaryPlacement({ left: 0, right: 20, top: 150, bottom: 180 }, 348, 400, 360, 200);
  assert.ok(tiny.left >= 8);
  assert.ok(tiny.maxHeight >= 80);
});

test('credit summary show path moves popover to end of body so panel siblings never paint over it', () => {
  const block = source.slice(source.indexOf('    function setupCreditSummary()'), source.indexOf('    var OFFICIAL_GROWTH_TARGET = '));
  assert.match(block, /if \(document\.body && popup\.parentNode === document\.body && document\.body\.lastElementChild !== popup\) document\.body\.appendChild\(popup\);/);
});

test('status tooltip moves to end of body on show so the credit summary popover cannot cover it', () => {
  const start = source.indexOf('    function ensureStatusPopover()');
  const end = source.indexOf('    function creditPopoverHtml(', start);
  assert.ok(start > 0 && end > start);
  const body = {
    children: [],
    appendChild(node) {
      if (node.parentNode === body) body.children.splice(body.children.indexOf(node), 1);
      node.parentNode = body;
      body.children.push(node);
      return node;
    },
    get lastElementChild() { return body.children[body.children.length - 1] || null; },
  };
  const document = {
    body,
    createElement() {
      return { hidden: true, style: {}, setAttribute() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 40 }) };
    },
  };
  const context = {
    document,
    window: { innerWidth: 800, innerHeight: 600 },
    statusPopover: null,
    statusPopoverOwner: null,
    mountPersistentOverlay(node) { body.appendChild(node); },
    applyI18n() {},
  };
  vm.runInNewContext(source.slice(start, end), context);
  const anchor = { getBoundingClientRect: () => ({ left: 300, top: 400, right: 320, bottom: 420, width: 20, height: 20 }) };
  // 首次显示：提示层先挂到 body 末尾
  const tip = context.showStatusPopover(anchor, '<b>x</b>', 'credit', 'above');
  assert.deepEqual(body.children, [tip]);
  // 之后打开积分到期分布：render() 把弹层移到 body 末尾，弹层暂时排在提示层后面
  const summaryPopup = document.createElement();
  body.appendChild(summaryPopup);
  assert.deepEqual(body.children, [tip, summaryPopup]);
  // 再次显示提示层：必须重新置顶，不能被同 z-index 的弹层压住
  context.showStatusPopover(anchor, '<b>y</b>', 'credit', 'above');
  assert.deepEqual(body.children, [summaryPopup, tip]);
});
