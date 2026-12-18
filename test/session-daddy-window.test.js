'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../scripts/inject.js'), 'utf8');

function loadModelDetector(nodes) {
  const start = source.indexOf('    function currentSelectedModelIsHy4Flash()');
  const end = source.indexOf('    function ensureHy4QuotaChip()', start);
  assert.ok(start > 0 && end > start, 'model detector must exist');
  const ctx = vm.createContext({
    document: { querySelectorAll: (selector) => nodes[selector] || [] },
  });
  vm.runInContext(source.slice(start, end), ctx);
  return ctx;
}

test('standalone quota window is removed and Hy4 quota chip is embedded in the composer', () => {
  assert.doesNotMatch(source, /wbs-daddy-window/);
  assert.doesNotMatch(source, /wbs-daddy-open/);
  assert.doesNotMatch(source, /DADDY_THEMES/);
  assert.doesNotMatch(source, /额度小窗/);
  assert.doesNotMatch(source, /id="wbs-sess-official-list"/);
  assert.match(source, /function updateHy4QuotaChip\(\)/);
  assert.match(source, /chip\.id = 'wbs-hy4-quota'/);
  assert.match(source, /document\.querySelector\('\.cr-input-toolbar__right'\)/);
  assert.match(source, /\.wbs-hy4-quota\{/);
  assert.match(source, /\.wbs-hy4-quota\.is-green:before/);
  assert.match(source, /\.wbs-hy4-quota\.is-red:before/);
  assert.match(source, /new MutationObserver\(scheduleHy4ChipUpdate\)/);
  assert.match(source, /characterData: true/);
  assert.match(source, /setBuildTimeout\(scheduleHy4ChipUpdate, 60\)/);
  assert.match(source, /hy4QuotaChip\.remove\(\)/);
  assert.match(source, /hy4ChipObserver\.disconnect\(\)/);
});

test('Hy4 quota chip detector only activates for Hy4 flash', () => {
  const visible = (textContent) => [{ getClientRects: () => [{}], textContent }];
  const empty = { getClientRects: () => [], textContent: 'DeepSeek-V4.1-Flash' };
  const hy4 = loadModelDetector({ '.cr-model-selector__trigger-label': visible('Hy4 flash'), '.cr-model-selector__trigger': [empty] });
  assert.equal(hy4.currentSelectedModelIsHy4Flash(), true);
  const node = loadModelDetector({ '.cr-model-selector__trigger-label': visible('DeepSeek-V4.1-Flash'), '.cr-model-selector__trigger': [empty] });
  assert.equal(node.currentSelectedModelIsHy4Flash(), false);
  const hidden = loadModelDetector({ '.cr-model-selector__trigger-label': [empty], '.cr-model-selector__trigger': [] });
  assert.equal(hidden.currentSelectedModelIsHy4Flash(), false);
});


test('Hy4 quota chip label includes Flash to match the selected model name', () => {
  assert.match(source, /'Hy4 Flash 额度 ':/);
  assert.match(source, /wbsTranslateString\('Hy4 Flash 额度 ', WBS_LANGUAGE\)/);
  assert.doesNotMatch(source, /'Hy4 额度 ':/);
  assert.doesNotMatch(source, /wbsTranslateString\('Hy4 额度 ', WBS_LANGUAGE\)/);
});
