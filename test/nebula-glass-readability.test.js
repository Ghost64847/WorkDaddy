'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const inject = read('scripts/inject.js');
const daemon = read('scripts/daemon.js');
const patches = require('../scripts/theme-patches.js');
const nebula = JSON.parse(read('scripts/builtin/nebula/theme.json'));
const patch = (id) => patches.find((p) => p && p.id === id);

// Collect assertions in helpers so each contract stays a compact single check.
const expectAll = (source, patterns, label) => {
  const missing = patterns.filter((p) => !p.test(source));
  assert.deepEqual(missing, [], label + ' missing: ' + missing.join(' | '));
};
const expectNone = (source, patterns, label) => {
  const unexpected = patterns.filter((p) => p.test(source));
  assert.deepEqual(unexpected, [], label + ' unexpected: ' + unexpected.join(' | '));
};
const expectEqual = (actual, expected, label) => {
  assert.deepEqual(actual, expected, label);
};

test('custom wallpaper upload preserves high-resolution source detail', () => {
  expectEqual((inject.match(/3840 \/ Math\.max\(img\.width, img\.height\)/g) || []).length, 2,
    'both replaceThemeBg and imageToTheme must use the 3840px long-edge cap');
  expectEqual((inject.match(/toDataURL\('image\/webp', 0\.9\)/g) || []).length, 2,
    'both upload paths must encode WebP at quality 0.9');
  expectNone(inject, [/1600 \/ Math\.max\(img\.width, img\.height\)/], 'no legacy 1600px downsampling');
});

test('wallpaper upload validates real image magic bytes', () => {
  expectAll(daemon, [
    /function imageMimeFromMagic\(buf\)/,
    /if \(imageMimeFromMagic\(buf\) !== 'image\/webp'\)/,
    /const actualExt = actualMime === 'image\/jpeg' \? 'jpg' : actualMime\.slice\(6\);/,
  ], 'magic-byte validation');
});

test('daemon version and build id reflect the nebula glass fix', () => {
  expectAll(daemon, [
    /const DAEMON_VERSION = '1\.18\.0';/,
    /const DAEMON_BUILD_ID = 'release-1\.18\.0-[a-z0-9-]+';/,
    /async function applyThemeWithNotReadyRetry\(\)/,
    /if \(!notReady \|\| attempt === 3\) throw e;/,
  ], 'daemon version');
});

test('nebula defines shared glass tokens with a readability floor', () => {
  const c = nebula.colors;
  const keys = ['--wbs-glass-base', '--wbs-glass-sidebar', '--wbs-glass-reading',
    '--wbs-glass-card', '--wbs-glass-popover', '--wbs-glass-blur'];
  expectEqual(keys.filter((k) => !c[k]), [], 'missing shared glass token');
  expectEqual(['--wbs-glass-reading', '--wbs-glass-card', '--wbs-glass-popover']
    .filter((k) => !/59%|62%|72%/.test(c[k])), [], 'readability floor');
  expectEqual(['--wb-color-text-tertiary', '--wb-text-muted', '--wb-color-text-hint', '--wb-text-faded']
    .filter((k) => parseFloat(/,\s*([0-9.]+)\s*\)$/.exec(c[k] || '')?.[1] || '0') < 0.68), [],
  'faded text alpha');
});

test('nebula glass patches are registered, ordered and shared by CN and Intl', () => {
  const p109 = patch('patch-109');
  const p110 = patch('patch-110');
  expectEqual([p109 && p109.themeId, p110 && p110.themeId, p110 && p110.setting],
    ['nebula', 'nebula', 'textShadow'], 'patch registration');
  expectEqual(patches.indexOf(p109) > patches.findIndex((p) => p.id === 'patch-100'), true,
    'glass floor must win over the legacy transparent sidebar rule');
  expectNone([p109, p110, patch('patch-111'), patch('patch-112')].map((p) => p.css).join('\n'),
    [/WBS_PROFILE/, /workbuddy-ai/, /data-wbs-profile/], 'profile branching');
});

test('patch-109 covers sidebar, cards, tables and faded text with shared tokens', () => {
  const css = patch('patch-109').css;
  const required = ['.conversation-sidebar', '.artifact-slot-panel__card', '.wbs-sg-chip.active',
    '.cr-table-block__scroller', '.wbs-session-usage-summary', '._time_1ufy3_283', '.cr-collapse__title'];
  expectEqual(required.filter((cls) => !css.includes(cls)), [], 'patch-109 coverage');
  expectAll(css, [/var\(--wbs-glass-sidebar\)/, /var\(--wbs-glass-card\)/, /var\(--wbs-glass-reading\)/],
    'patch-109 tokens');
});

test('patch-110 applies text shadow to faded labels', () => {
  expectAll(patch('patch-110').css, [
    /text-shadow:0 1px 2px rgba\(0,0,0,\.65\)/,
    /\.conversation-sidebar :is\(span,div,button\)\{text-shadow:0 1px 3px rgba\(0,0,0,\.8\)/,
  ], 'text shadow');
});

test('WorkDaddy usage popover and quota cards consume the shared glass tokens', () => {
  expectAll(inject, [
    /html\[data-wbs-theme-id="nebula"\] \.wbs-session-usage-popover\{background:var\(--wbs-glass-popover,/,
    /html\[data-wbs-theme-id="nebula"\] \.wbs-session-usage-summary\{background:var\(--wbs-glass-reading,/,
    /html\[data-wbs-theme-id="nebula"\] \.wbs-model-quota-card\{background:var\(--wbs-glass-card,/,
  ], 'usage surfaces');
});

test('WorkDaddy panel and popover surfaces follow the dark glass theme', () => {
  expectAll(inject, [
    /html\[data-wbs-theme-id="nebula"\] \.wbs-panel\{background:transparent !important;color-scheme:dark !important\}/,
    /html\[data-wbs-theme-id="nebula"\] \.wbs-panel::before\{background:color-mix\(in srgb,#0a0a0a 60%,transparent\) !important/,
    /html\[data-wbs-theme-id="nebula"\] :is\(\.wbs-status-popover,\.wbs-modal\)\{background:var\(--wbs-glass-popover,/,
    /html\[data-wbs-theme-id="nebula"\] \.wbs-pcard\{background:color-mix\(in srgb,#0a0a0a 18%,transparent\) !important;backdrop-filter:none !important/,
  ], 'panel surfaces');
});

test('usage summary is compact and dropdown surfaces consume glass tokens', () => {
  expectAll(inject, [
    /html\[data-wbs-theme-id="nebula"\] \.wbs-session-usage-summary\{background:var\(--wbs-glass-reading,[^}]*padding:1px 8px !important;min-height:26px !important;[^}]*border-radius:13px !important;font-size:12px;line-height:16px\}html\[data-wbs-theme-id="nebula"\] \.wbs-session-usage-copy\{height:24px !important/,
    /html\[data-wbs-theme-id="nebula"\] \.wbs-select-trigger\{background:var\(--wbs-glass-card,/,
    /html\[data-wbs-theme-id="nebula"\] \.wbs-select-menu\{background:var\(--wbs-glass-popover,/,
  ], 'summary and dropdown surfaces');
});

test('native selects are upgraded to a rounded custom dropdown without changing business APIs', () => {
  expectAll(inject, [
    /function createWbsSelectEnhancer\(\)/,
    /selectEnhancer\.attach\(document\);/,
    /'\.wbs-native-select\{display:none!important\}'/,
    /'\.wbs-select-menu\{position:fixed;z-index:2147483647;[^']*border-radius:11px;/,
    /'\.wbs-select-option\{[^']*border-radius:7px;/,
    /var SCOPE = '\.wbs-panel,\.wbs-modal,\.wbs-root,/,
    /mirrorSelectProperty\(select, 'value', valueDesc, up\)/,
    /mirrorSelectProperty\(select, 'selectedIndex', indexDesc, up\)/,
    /select\.dispatchEvent\(new Event\('change', \{ bubbles: true \}\)\)/,
    /bodyObserver\.observe\(document\.body, \{ childList: true, subtree: true \}\)/,
    /var width = Math\.min\(280, Math\.max\(168, r\.width\)\);/,
    /max-width:280px/,
    /\.wbs-select-option\.is-selected\{color:var\(--wb-color-accent-brand,/,
    /\.wbs-select-trigger\{[^']*border-radius:8px/,
  ], 'custom dropdown contract');
  expectNone(inject, [
    /:is\(select,option\):disabled/,
    /\.wbs-select-option\.is-selected\{color:var\(--wb-button-primary-bg/,
  ], 'legacy transparent primary token');
});

test('theme wallpaper is served by a local readonly route instead of a multi-MB data URL', () => {
  expectAll(daemon, [
    /'\/api\/theme-wallpaper'/,
    /if \(req\.method === 'GET' && p === '\/api\/theme-wallpaper'\)/,
    /function resolveThemeImagePath\(theme, id\)/,
    /var\(--wbs-wallpaper-image,url\(' \+ wallpaperUrl \+ '\)\)/,
  ], 'local wallpaper route');
  expectNone(daemon, [/'data:' \+ mime \+ ';base64,' \+ buf\.toString\('base64'\)/], 'inline base64');
});

test('nebula glass covers upload zones and popovers with rounded corners', () => {
  expectAll(inject, [
    /html\[data-wbs-theme-id="nebula"\] :is\(\.wbs-bg-upload,\.wbs-video-upload,\.wbs-wp-thumb,\.wbs-telemetry-tooltip\)\{background-color:var\(--wbs-glass-card,/,
    /html\[data-wbs-theme-id="nebula"\] \.wbs-session-usage-popover\{background-color:color-mix\(in srgb,#0a0a0a 72%,transparent\) !important/,
    /html\[data-wbs-theme-id="nebula"\] :is\(\.wbs-status-popover,\.wbs-modal\)\{background-color:var\(--wbs-glass-popover,/,
    /html\[data-wbs-theme-id="nebula"\] :is\(\.wbs-wp-thumb,\.wbs-bg-upload,\.wbs-video-upload\)\{border-radius:12px !important;overflow:hidden\}/,
  ], 'upload and popover corners');
});

test('session controls share one light frosted surface instead of opaque blocks', () => {
  expectAll(inject, [
    /html\[data-wbs-theme-id="nebula"\] \.wbs-panel\{--wbs-sess-surface:color-mix\(in srgb,#ffffff 9%,transparent\)/,
    /:is\(\.wbs-sess-bbtn,\.wbs-sess-search-input,\.wbs-usage-segment,\.wbs-theme-seg,\.wbs-model-tabs,\.wbs-sess-seg-btn\.active,[^}]*background:var\(--wbs-sess-surface\) !important;background-color:var\(--wbs-sess-surface\) !important;border-color:rgba\(255,255,255,\.14\) !important;backdrop-filter:none !important/,
    /html\[data-wbs-theme-id="nebula"\] \.wbs-sess-group\{background:var\(--wbs-sess-group-surface\) !important/,
    /:is\(\.wbs-sess-bbtn:hover,[^}]*background:var\(--wbs-sess-surface-hover\) !important/,
  ], 'unified light frosted controls');
});

test('wallpaper mask defaults to 27% and summary uses compact type', () => {
  expectAll(daemon, [
    /fs\.writeFileSync\(maskFile, JSON\.stringify\(\{ opacity: 0\.27 \}, null, 2\)\);/,
    /let mask = 0\.27;/,
    /let opacity = 0\.27;/,
  ], 'mask default 0.27');
  expectAll(inject, [
    /id="wbs-mask-range" min="0" max="100" step="1" value="27"/,
    /\.wbs-session-usage-quota-body\{[^}]*padding:0 2px 0 2px;margin-left:-2px\}/,
  ], 'slider default 27 and quota lamp gutter');
  expectAll(patch('patch-109').css, [/\.wbs-session-usage-summary\{[^}]*border-radius:13px !important;font-size:12px;line-height:16px/],
    'compact summary');
});

test('sidebar blur is independently adjustable and defaults to off', () => {
  expectAll(daemon, [
    /const SIDEBAR_BLUR_FILE = path\.join\(DATA_DIR, 'sidebar-blur\.json'\);/,
    /function readSidebarBlur\(\)/,
    /p === '\/api\/sidebar-blur'/,
    /const sidebarBlurFilter = sidebarBlurPx > 0 \? 'blur\(' \+ sidebarBlurPx \+ 'px\) saturate\(1\.15\)' : 'none';/,
  ], 'sidebar blur daemon API');
  expectAll(patch('patch-109').css,
    [/\.conversation-sidebar\{[^}]*backdrop-filter:var\(--wbs-sidebar-blur-filter,none\) !important/],
  'sidebar blur variable');
  expectAll(nebula.colors['--wbs-glass-sidebar'], [/66%/], 'sidebar readability floor');
  expectAll(inject, [
    /bindBlurSlider\('#wbs-bg-blur-range', '#wbs-bg-blur-val', '\/api\/blur',/,
  ], 'main blur slider remains in simplified theme pane');
  expectNone(inject, [/id="wbs-sidebar-blur-range"/], 'sidebar blur advanced slider removed from UI while backend stays');
});

test('popovers, file workbench and context menus share glass without blurring the page', () => {
  const p111 = patch('patch-111');
  const p112 = patch('patch-112');
  expectEqual([!!p111, !!p112], [true, true], 'glass patches registered');
  expectAll(p111.css, [/\.notifications-panel,\.user-menu-popover/, /backdrop-filter:blur\(12px\) saturate\(1\.15\)/],
    'outer popover shell glass only');
  expectNone(p111.css, [/\.user-menu-section/, /\.user-menu-overseas-plan/],
    'no nested user-menu glass layers');
  expectNone(JSON.stringify(patches), [/body:has\(:is\(\.user-menu-popover,\.notifications-panel\)\) #root/],
    'no global backdrop blur');
  expectAll(p112.css, [
    /\.browser-workbench,\[class\*="context-menu"\]/,
    /\[class\*="context-menu"\]/,
    /\.layout-window-frame__body\{border-radius:0 !important\}/,
    /\.titlebar-row\.workbuddy-topbar\{backdrop-filter:none !important/,
    /\.conversation-section-label\{background:color-mix\(in srgb,var\(--wbs-glass-base,#0a0a0a\) 52%,transparent\) !important;background-color:[^;]*52%,transparent\) !important;backdrop-filter:blur\(10px\) saturate\(1\.2\) !important/,
    /\.cr-tool-head__primary-tooltip-anchor[^}]*background:transparent !important/,
    /\.browser-workbench-pane[^}]*backdrop-filter:none !important/,
    /\.artifacts-workbench-panel>div:not\(\.browser-workbench\)/,
    /\.browser-workbench-panes\{background:color-mix\(in srgb,var\(--wbs-glass-base,#0a0a0a\) 35%,transparent\) !important/,
    /._mediaPreviewContent_1t6uw_146>div/,
    /:is\(\.browser-workbench-header,\.browser-workbench-tab-strip\)\{background:color-mix\(in srgb,var\(--wbs-glass-base,#0a0a0a\) 55%,transparent\) !important/,
    /:is\(\.cr-markdown \.cr-table-block table,\.cr-markdown \.cr-table-block \.cr-table-block__inner table,\.cr-self-bubble[^}]*backdrop-filter:none !important/,
    /:is\(\.cr-collapse:not\(\.cr-collapse--collapsed\):not\(:has\(\.cr-collapse\)\)\)\{background:color-mix\(in srgb,var\(--wbs-glass-base,#0a0a0a\) 55%,transparent\) !important/,
    /:not\(\[class\*="popover-head"\]\):not\(\[class\*="wb-dropdown__"\]\):not\(\.user-menu-popover\):not\(\.cr-context-usage-popover__bar\)/,
    /:not\(\[class\*="_dropdownRoot_"\]\)\{background:var\(--wbs-glass-popover/,
    /\.wbs-status-popover \.wbs-daily-popover-head\{background:transparent !important;background-color:transparent !important;backdrop-filter:none !important/,
    /:is\(\.credits-insufficient-bar,\.rate-limit-info-banner:not\(:has\(\.credits-insufficient-bar\)\)\)\{background:var\(--wbs-glass-popover/,
    /\.credits-insufficient-bar-btn:not\(\.credits-insufficient-bar-btn-primary\)\{background:color-mix\(in srgb,#ffffff 9%,transparent\) !important/,
  ], 'workbench single-layer glass, titlebar, group header and inline tooltip exclusions');
  expectNone(p112.css, [/\[class\*="tooltip"\]/], 'no broad tooltip rule');
  const p113 = patch('patch-113');
  expectEqual(!!p113, true, 'shimmer contrast patch registered');
  expectAll(p113.css, [
    /background-image:linear-gradient\(90deg,rgba\(255,255,255,\.75\) 0%,#ffffff 45%,rgba\(255,255,255,\.75\) 100%\) !important/,
    /\.cr-collapse--streaming>\.cr-collapse__header>\.cr-collapse__title/,
    /text-shadow:0 1px 3px rgba\(0,0,0,\.85\)/,
  ], 'shimmer text contrast');
  const p114 = patch('patch-114');
  expectEqual(!!p114, true, 'unified single-layer popover patch registered');
  expectAll(p114.css, [
    /:is\(\.notifications-panel,\.user-menu-popover,\.wb-popover[^}]*\*:not\(\[class\*="wbs-"\]\):not\(\.user-menu-section\):not\(\.user-menu-overseas-plan\)\{background:transparent !important;background-color:transparent !important;backdrop-filter:none !important/,
    /\.user-menu-popover\{background:color-mix\(in srgb,var\(--wbs-glass-base,#0a0a0a\) 62%,transparent\) !important/,
    /\.user-menu-popover :is\(\.user-menu-section,\.user-menu-overseas-plan\)\{background:color-mix\(in srgb,var\(--wbs-glass-base,#0a0a0a\) 45%,transparent\) !important;background-color:[^;]*45%,transparent\) !important;backdrop-filter:none !important/,
    /\.wb-dropdown__item,\.user-menu-item[^}]*:is\(:hover,:focus-visible[^}]*background:color-mix\(in srgb,#ffffff 10%,transparent\) !important/,
    /\.wb-dropdown__input,\.wb-dropdown__search\)\{background:color-mix\(in srgb,#ffffff 6%,transparent\)/,
    /\.wb-dropdown__divider[^}]*rgba\(255,255,255,\.08\)/,
  ], 'single glass surface with transparent inner rows and subtle hover highlight');
  const p115 = patch('patch-115');
  expectEqual(!!p115, true, 'background task glass patch registered');
  expectAll(p115.css, [
    /\[class\*="_capsule_nxm3p_"\][^{]*\{background:var\(--wbs-glass-reading,/,
    /\[class\*="_panel_"\]:has\(\[class\*="_panelHeader_"\],\[class\*="_panelList_"\]\)/,
  ], 'background task capsule and panel glass');
  const p116 = patch('patch-116');
  expectEqual(!!p116, true, 'expanded edit diff glass patch registered');
  expectAll(p116.css, [
    /\.cr-tool-exp__content-shell--expanded>\.cr-tool-exp__content\{background:var\(--wbs-glass-reading,/,
    /\.cr-tool-write__content\{--cr-bg-code:transparent !important;--cr-tool-write-panel-bg:transparent !important/,
    /--cr-tool-write-add-bg:color-mix\(in srgb,#91e8b8 12%,transparent\) !important/,
    /--cr-tool-write-remove-bg:color-mix\(in srgb,#f78d8e 10%,transparent\) !important/,
    /\.cr-tool-write__content \.cr-tool-diff::before,[^}]*\.cr-tool-diff::after\{background:transparent !important[^}]*display:none !important/,
    /\.cr-tool-write__content \.cr-tool-diff__line--add\{background:color-mix\(in srgb,#91e8b8 12%,transparent\) !important/,
    /\.cr-collapse\.cr-collapse:not\(\.cr-collapse--collapsed\),\.cr-code-like-box__header/,
  ], 'expanded edit content gets the only scrim; other expandable components stay transparent');
  const p117 = patch('patch-117');
  expectEqual(!!p117, true, 'light glass scheme patch registered');
  expectAll(p117.css, [/html\[data-wbs-glass-scheme="light"\]/, /color-scheme:light !important/], 'light scheme adaptation');
  const p118 = patch('patch-118');
  const p119 = patch('patch-119');
  expectEqual([!!p118, !!p119], [true, true], 'official cr-* popover glass patches registered');
  expectAll(p118.css + p119.css, [
    /--wb-bg-popover:var\(--wbs-glass-popover,/,
    /\.cr-context-usage-popover__surface/,
    /\.cr-model-selector__menu\.cr-menu/,
    /_subMenu_10ow6_110/,
    /border-radius:14px !important/,
  ], 'unified single-layer glass with blur and rounded corners');
  const p120 = patch('patch-120');
  expectEqual(!!p120, true, 'framed tool detail and quote band patch registered');
  expectAll(p120.css, [
    /\.cr-tool-display-list__detail\{background:var\(--wbs-glass-reading,/,
    /border:1px solid var\(--wbs-glass-border,/,
    /\.cr-blockquote[^{]*\{border-left:4px solid var\(--wbs-glass-border,/,
    /\.cr-reasoning \.cr-collapse__content-inner[^{]*\{background:color-mix\(in srgb,var\(--wbs-glass-base,#0a0a0a\) 28%,transparent\)/,
  ], 'original framed content and leading quote band kept in theme color');
});
