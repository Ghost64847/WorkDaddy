'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ui = fs.readFileSync(path.join(__dirname, '../scripts/inject.js'), 'utf8');

// 1.4.1 删除收藏/送礼相关图形常量时，误删了仍在使用的 LOGOUT_SVG 与 CREDIT_ICON。
// 注入脚本在 build() 阶段就抛 ReferenceError，右下角组件根本创建不出来，
// WorkDaddy 与 WorkDaddy Code 两个客户端同时“打不开”。这里静态守住这一类漏删。
test('every icon constant referenced by the injected panel is declared', () => {
  const declared = new Set();
  const declRe = /\b(?:var|let|const|function)\s+([A-Z][A-Z0-9_]*(?:_SVG|_ICON))\b/g;
  let match;
  while ((match = declRe.exec(ui))) declared.add(match[1]);

  const missing = new Set();
  const useRe = /\b([A-Z][A-Z0-9_]*(?:_SVG|_ICON))\b/g;
  while ((match = useRe.exec(ui))) {
    if (!declared.has(match[1])) missing.add(match[1]);
  }

  assert.deepEqual([...missing], [], `inject.js 引用了未声明的图形常量：${[...missing].join(', ')}`);
});

test('account pane keeps its logout and credit icons', () => {
  assert.match(ui, /var LOGOUT_SVG\s*=/);
  assert.match(ui, /var CREDIT_ICON\s*=/);
});
