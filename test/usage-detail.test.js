'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { queryUsageDetail, scanUsage, aggregate } = require('../scripts/usage-detail.js');

const NOW = Date.parse('2026-12-10T12:00:00Z');
const REQ_A = 'a'.repeat(32);
const REQ_B = 'b'.repeat(32);

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-usage-detail-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function usageLine({ requestId, model = 'model-x', timestamp = NOW, input = 100, output = 10, cacheRead = 80, session = 's1' }) {
  return JSON.stringify({
    type: 'function_call',
    timestamp,
    sessionId: session,
    providerData: { conversationRequestId: requestId, model },
    message: { model, usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: cacheRead } },
  });
}

function makeDb(file, { sessions = [], usageRows = [] } = {}) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, title TEXT, custom_title TEXT, context_window INTEGER)');
  db.exec('CREATE TABLE session_usage (session_id TEXT, used INTEGER, size INTEGER, credit_json TEXT)');
  const insertSession = db.prepare('INSERT INTO sessions (id, user_id, title, context_window) VALUES (?, ?, ?, ?)');
  for (const row of sessions) insertSession.run(row.id, row.user_id || 'u1', row.title || '', row.context_window || 0);
  const insertUsage = db.prepare('INSERT INTO session_usage (session_id, used, size, credit_json) VALUES (?, ?, ?, ?)');
  for (const row of usageRows) insertUsage.run(row.session_id, row.used || 0, row.size || 0, JSON.stringify(row.credits || {}));
  db.close();
}

test('按轮次聚合调用，并把积分只计一次', (t) => {
  const root = workspace(t);
  const db = path.join(root, 'workbuddy.db');
  fs.mkdirSync(path.join(root, 'projects', 'p1'), { recursive: true });
  fs.writeFileSync(path.join(root, 'projects', 'p1', 's1.jsonl'), [
    usageLine({ requestId: REQ_A, input: 100, output: 10, cacheRead: 80 }),
    usageLine({ requestId: REQ_A, input: 300, output: 20, cacheRead: 270 }),
  ].join('\n'));
  makeDb(db, { sessions: [{ id: 's1', user_id: 'u1', title: '会话一' }], usageRows: [{ session_id: 's1', credits: { [REQ_A]: 5.5 } }] });

  const { stats, diagnostics } = queryUsageDetail({ dataRoot: path.join(root, 'projects'), dbPath: db, days: 7, now: NOW });

  assert.equal(diagnostics.usageRows, 2);
  assert.equal(stats.totals.calls, 2, '两次模型调用');
  assert.equal(stats.totals.turns, 1, '同一 requestId 只算一轮');
  assert.equal(stats.totals.input, 400);
  assert.equal(stats.totals.output, 30);
  assert.equal(stats.totals.cacheRead, 350);
  assert.equal(stats.totals.credit, 5.5, '积分是轮次级，不能按调用数翻倍');
  assert.equal(stats.totals.hitRate, 87.5);
  assert.equal(stats.bySession[0].title, '会话一');
});

test('会话副本按整条记录去重，不重复计费', (t) => {
  const root = workspace(t);
  const line = usageLine({ requestId: REQ_A, input: 100, output: 10, cacheRead: 80 });
  for (const dir of ['p1', 'p2']) {
    fs.mkdirSync(path.join(root, 'projects', dir), { recursive: true });
    fs.writeFileSync(path.join(root, 'projects', dir, 's1.jsonl'), line);
  }
  const { stats, diagnostics } = queryUsageDetail({ dataRoot: path.join(root, 'projects'), days: 7, now: NOW });
  assert.equal(diagnostics.duplicates, 1);
  assert.equal(stats.totals.calls, 1);
  assert.equal(stats.totals.input, 100);
});

test('同一轮积分出现在多行 session_usage 时取最大值而不是累加', (t) => {
  const root = workspace(t);
  const db = path.join(root, 'workbuddy.db');
  fs.mkdirSync(path.join(root, 'projects', 'p1'), { recursive: true });
  fs.writeFileSync(path.join(root, 'projects', 'p1', 's1.jsonl'), usageLine({ requestId: REQ_A }));
  makeDb(db, {
    sessions: [{ id: 's1' }, { id: 's2' }],
    usageRows: [
      { session_id: 's1', credits: { [REQ_A]: 5 } },
      { session_id: 's2', credits: { [REQ_A]: 7 } },
    ],
  });
  const { stats, diagnostics } = queryUsageDetail({ dataRoot: path.join(root, 'projects'), dbPath: db, days: 7, now: NOW });
  assert.equal(diagnostics.creditDuplicateRows, 1);
  assert.equal(stats.totals.credit, 7, '累加会得到 12，正确结果是 7');
});

test('未关联到积分的轮次保持 0，token 统计不受影响', (t) => {
  const root = workspace(t);
  fs.mkdirSync(path.join(root, 'projects', 'p1'), { recursive: true });
  fs.writeFileSync(path.join(root, 'projects', 'p1', 's1.jsonl'), [
    usageLine({ requestId: REQ_A, input: 50, cacheRead: 10 }),
    usageLine({ requestId: REQ_B, input: 70, cacheRead: 60 }),
  ].join('\n'));
  const { stats, diagnostics } = queryUsageDetail({ dataRoot: path.join(root, 'projects'), days: 7, now: NOW });
  assert.equal(stats.totals.turns, 2);
  assert.equal(stats.totals.credit, 0);
  assert.equal(diagnostics.turnsWithoutCredit, 2);
  assert.equal(stats.totals.calls, 2);
});

test('按天数过滤，超出窗口的记录不计入', (t) => {
  const root = workspace(t);
  fs.mkdirSync(path.join(root, 'projects', 'p1'), { recursive: true });
  fs.writeFileSync(path.join(root, 'projects', 'p1', 's1.jsonl'), [
    usageLine({ requestId: REQ_A, timestamp: NOW - 2 * 86400000, input: 100 }),
    usageLine({ requestId: REQ_B, timestamp: NOW - 40 * 86400000, input: 900 }),
  ].join('\n'));
  const scanned = scanUsage({ dataRoot: path.join(root, 'projects'), now: NOW });
  const week = aggregate(scanned, { days: 7, now: NOW });
  assert.equal(week.totals.input, 100);
  const quarter = aggregate(scanned, { days: 60, now: NOW });
  assert.equal(quarter.totals.input, 1000);
});

test('缓存文件让二次扫描只解析变化的文件', (t) => {
  const root = workspace(t);
  const cacheFile = path.join(root, 'cache.json');
  const projects = path.join(root, 'projects');
  fs.mkdirSync(path.join(projects, 'p1'), { recursive: true });
  fs.mkdirSync(path.join(projects, 'p2'), { recursive: true });
  fs.writeFileSync(path.join(projects, 'p1', 's1.jsonl'), usageLine({ requestId: REQ_A }));
  fs.writeFileSync(path.join(projects, 'p2', 's2.jsonl'), usageLine({ requestId: REQ_B }));

  const first = scanUsage({ dataRoot: projects, cacheFile, now: NOW });
  assert.equal(first.diagnostics.parsedFiles, 2);
  assert.equal(first.diagnostics.reusedFiles, 0);

  const second = scanUsage({ dataRoot: projects, cacheFile, now: NOW });
  assert.equal(second.diagnostics.parsedFiles, 0);
  assert.equal(second.diagnostics.reusedFiles, 2);
  assert.equal(second.calls.length, 2);

  fs.writeFileSync(path.join(projects, 'p2', 's2.jsonl'), usageLine({ requestId: REQ_B, input: 999 }));
  const third = scanUsage({ dataRoot: projects, cacheFile, now: NOW });
  assert.equal(third.diagnostics.parsedFiles, 1);
  assert.equal(third.diagnostics.reusedFiles, 1);
});

test('传 turn 时返回该轮每一次模型调用，按时间正序', (t) => {
  const root = workspace(t);
  fs.mkdirSync(path.join(root, 'projects', 'p1'), { recursive: true });
  fs.writeFileSync(path.join(root, 'projects', 'p1', 's1.jsonl'), [
    usageLine({ requestId: REQ_A, timestamp: NOW - 3000, input: 100, output: 1, cacheRead: 90 }),
    usageLine({ requestId: REQ_A, timestamp: NOW - 2000, input: 200, output: 2, cacheRead: 180 }),
    usageLine({ requestId: REQ_A, timestamp: NOW - 1000, input: 300, output: 3, cacheRead: 270 }),
    usageLine({ requestId: REQ_B, timestamp: NOW - 500, input: 999, output: 9, cacheRead: 900 }),
  ].join('\n'));
  const projects = path.join(root, 'projects');

  const all = queryUsageDetail({ dataRoot: projects, days: 7, now: NOW });
  assert.equal(all.stats.turnCalls, undefined, '不传 turn 时不返回调用明细');

  const detail = queryUsageDetail({ dataRoot: projects, days: 7, now: NOW, turn: REQ_A });
  assert.equal(detail.stats.turnCalls.length, 3);
  assert.deepEqual(detail.stats.turnCalls.map((call) => call.input), [100, 200, 300]);
  assert.equal(detail.stats.turnCalls[0].hitRate, 90);
  assert.equal(detail.stats.turnCalls[2].hitRate, 90);
});

test('缓存写入字段恒为 0 时不计入命中率分母之外的口径', (t) => {
  const root = workspace(t);
  fs.mkdirSync(path.join(root, 'projects', 'p1'), { recursive: true });
  fs.writeFileSync(path.join(root, 'projects', 'p1', 's1.jsonl'), JSON.stringify({
    type: 'message',
    timestamp: NOW,
    providerData: { conversationRequestId: REQ_A, model: 'm' },
    message: { usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 900, cache_write_input_tokens: 0 } },
  }));
  const { stats } = queryUsageDetail({ dataRoot: path.join(root, 'projects'), days: 7, now: NOW });
  assert.equal(stats.totals.hitRate, 90);
  assert.equal(stats.totals.cacheWrite, 0);
  assert.equal(stats.byModel[0].creditPerMillion, 0);
});
