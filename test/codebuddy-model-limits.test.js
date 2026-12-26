'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');

function loadScanner() {
  const start = source.indexOf('const CODEBUDDY_LIMIT_RECENT_MS');
  const end = source.indexOf('function readCurrentAutomations(', start);
  assert.ok(start >= 0 && end > start);
  return source.slice(start, end);
}

function writeTranscript(root, records) {
  const file = path.join(root, 'transcript.jsonl');
  fs.writeFileSync(file, records.map(record => JSON.stringify(record)).join('\n') + '\n');
  return file;
}

test('a CodeBuddy 6004 transcript error yields its model and reset time', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codedaddy-limit-'));
  const reset = new Date(Date.now() + 3600000);
  const pad = value => String(value).padStart(2, '0');
  const utc8 = new Date(reset.getTime() + 8 * 3600000);
  const label = `${utc8.getUTCFullYear()}-${pad(utc8.getUTCMonth() + 1)}-${pad(utc8.getUTCDate())} ${pad(utc8.getUTCHours())}:${pad(utc8.getUTCMinutes())}:${pad(utc8.getUTCSeconds())} UTC+8`;
  const file = writeTranscript(root, [
    { type: 'function_call', timestamp: Date.now() - 1000, providerData: { model: 'glm-5.4', conversationRequestId: 'req-1' } },
    { type: 'message', role: 'assistant', timestamp: Date.now(), providerData: { conversationRequestId: 'req-1', error: { code: 6004, message: `429 您的使用量已超出频率限制，将在 ${label} 重置` } } },
    { type: 'message', role: 'assistant', timestamp: Date.now(), providerData: { conversationRequestId: 'req-2', model: 'kimi-k3.1-pro', error: { code: 14018, message: '429 额度已用尽' } } },
  ]);
  const context = { fs, Date, Map, Buffer };
  vm.runInNewContext(loadScanner(), context);
  const errors = JSON.parse(JSON.stringify(context.readCodeBuddyRateLimitTail(file)));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].model, 'glm-5.4');
  assert.equal(new Date(errors[0].resetAt).toISOString(), new Date(Math.floor(reset.getTime() / 1000) * 1000).toISOString());
  assert.deepEqual(JSON.parse(JSON.stringify(context.readCodeBuddyRateLimitTail(file))), [], 'an unchanged transcript is not rescanned');
  assert.equal(new Date(context.parseCodeBuddyResetAt('Your usage will reset at 2026-12-10 01:00:00 UTC+8')).toISOString(), '2026-12-09T17:00:00.000Z');
  assert.equal(context.parseCodeBuddyResetAt('no reset time here'), null);
});

test('the scanner attributes recent limits to the current CodeBuddy account only', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codedaddy-limit-scan-'));
  const reset = new Date(Date.now() + 1800000);
  const pad = value => String(value).padStart(2, '0');
  const utc8 = new Date(reset.getTime() + 8 * 3600000);
  const label = `${utc8.getUTCFullYear()}-${pad(utc8.getUTCMonth() + 1)}-${pad(utc8.getUTCDate())} ${pad(utc8.getUTCHours())}:${pad(utc8.getUTCMinutes())}:${pad(utc8.getUTCSeconds())} UTC+8`;
  const file = writeTranscript(root, [
    { type: 'function_call', timestamp: Date.now() - 500, providerData: { model: 'deepseek-v4.1', conversationRequestId: 'req-9' } },
    { type: 'message', role: 'assistant', timestamp: Date.now(), providerData: { conversationRequestId: 'req-9', error: { code: 6004, message: `将在 ${label} 重置` } } },
  ]);
  const saved = [];
  const context = {
    fs, Date, Map, Buffer, log: () => {},
    PROFILE: { kind: 'codebuddy', dataRoot: root, sessionDb: path.join(root, 'db') },
    codeBuddyFiles: {},
    currentAccount: () => ({ uid: 'user-a' }),
    listRecentConversations: () => [{ id: 'session-1' }],
    findNativeTranscripts: () => [file],
    CREDIT_USAGE_STORE: {
      hasModelRateLimitElsewhere: async () => false,
      saveModelRateLimit: async value => { saved.push(value); },
    },
  };
  vm.runInNewContext(loadScanner(), context);
  await context.scanCodeBuddyModelLimits({ force: true });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].uid, 'user-a');
  assert.equal(saved[0].modelId, 'deepseek-v4.1');
  assert.equal(saved[0].reasonCode, 6004);
  assert.equal(saved[0].source, 'codebuddy-transcript');
});

test('a WorkBuddy 6004 transcript error backfills its model and reset time', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbuddy-limit-'));
  const reset = new Date(Date.now() + 3600000);
  const pad = value => String(value).padStart(2, '0');
  const utc8 = new Date(reset.getTime() + 8 * 3600000);
  const label = `${utc8.getUTCFullYear()}-${pad(utc8.getUTCMonth() + 1)}-${pad(utc8.getUTCDate())} ${pad(utc8.getUTCHours())}:${pad(utc8.getUTCMinutes())}:${pad(utc8.getUTCSeconds())} UTC+8`;
  const file = writeTranscript(root, [
    { type: 'function_call', timestamp: Date.now() - 1000, providerData: { model: 'deepseek-v4.1-flash', requestModelId: 'deepseek-v4.1-flash', requestModelName: 'DeepSeek-V4.1-Flash', conversationRequestId: 'req-1' } },
    { type: 'message', role: 'assistant', timestamp: Date.now(), providerData: { conversationRequestId: 'req-1', error: { code: 6004, message: `429 您的使用量已超出频率限制，将在 ${label} 重置，您也可以切换其他模型继续使用。` } } },
    { type: 'message', role: 'assistant', timestamp: Date.now(), providerData: { conversationRequestId: 'req-2', error: { code: 14018, message: '429 额度已用尽' } } },
  ]);
  const context = { fs, Date, Map, Buffer, Set };
  vm.runInNewContext(loadScanner(), context);
  const errors = JSON.parse(JSON.stringify(context.readWorkBuddyRateLimitTail(file)));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].model, 'deepseek-v4.1-flash');
  assert.equal(errors[0].modelName, 'DeepSeek-V4.1-Flash');
  assert.equal(errors[0].reasonCode, 6004);
  assert.equal(new Date(errors[0].resetAt).toISOString(), new Date(Math.floor(reset.getTime() / 1000) * 1000).toISOString());
  assert.deepEqual(JSON.parse(JSON.stringify(context.readWorkBuddyRateLimitTail(file))), [], 'an unchanged transcript is not rescanned');
  assert.equal(new Date(context.parseCodeBuddyResetAt('Reset at 2026-10-16 17:21:48 (UTC+8)')).toISOString(), '2026-10-16T09:21:48.000Z');
});

test('the WorkBuddy transcript scanner backfills recent limits for the current account', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbuddy-limit-scan-'));
  const reset = new Date(Date.now() + 1800000);
  const pad = value => String(value).padStart(2, '0');
  const utc8 = new Date(reset.getTime() + 8 * 3600000);
  const label = `${utc8.getUTCFullYear()}-${pad(utc8.getUTCMonth() + 1)}-${pad(utc8.getUTCDate())} ${pad(utc8.getUTCHours())}:${pad(utc8.getUTCMinutes())}:${pad(utc8.getUTCSeconds())} UTC+8`;
  const file = writeTranscript(root, [
    { type: 'function_call', timestamp: Date.now() - 500, providerData: { model: 'hy4flash-free', conversationRequestId: 'req-9' } },
    { type: 'message', role: 'assistant', timestamp: Date.now(), providerData: { conversationRequestId: 'req-9', error: { code: 6004, message: `将在 ${label} 重置` } } },
  ]);
  const saved = [];
  const context = {
    fs, path, Date, Map, Buffer, Set, log: () => {},
    PROFILE: { kind: 'workbuddy', dataRoot: root },
    DATA_DIR: root,
    listAccounts: () => [{ uid: 'user-a' }],
    currentAccount: () => ({ uid: 'user-a' }),
    sqliteQuery: async () => [{ id: 'session-1', model: 'hy4flash-free' }],
    findNativeTranscripts: () => [file],
    CREDIT_USAGE_STORE: {
      hasModelRateLimitElsewhere: async () => false,
      saveModelRateLimit: async value => { saved.push(value); },
    },
  };
  vm.runInNewContext(loadScanner(), context);
  await context.scanWorkBuddyModelLimits({ force: true });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].uid, 'user-a');
  assert.equal(saved[0].modelId, 'hy4flash-free');
  assert.equal(saved[0].reasonCode, 6004);
  assert.equal(saved[0].source, 'workbuddy-transcript');
});

test('the WorkBuddy transcript scanner backfills verified limits for every local account and skips synced copies', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbuddy-limit-multi-'));
  const reset = new Date(Date.now() + 1800000);
  const pad = value => String(value).padStart(2, '0');
  const utc8 = new Date(reset.getTime() + 8 * 3600000);
  const label = `${utc8.getUTCFullYear()}-${pad(utc8.getUTCMonth() + 1)}-${pad(utc8.getUTCDate())} ${pad(utc8.getUTCHours())}:${pad(utc8.getUTCMinutes())}:${pad(utc8.getUTCSeconds())} UTC+8`;
  const ownSession = 'aaaaaaaa-1111-4111-8111-111111111111';
  const copiedSession = 'bbbbbbbb-2222-4222-8222-222222222222';
  const originalSession = 'cccccccc-3333-4333-8333-333333333333';
  function errorRecords(sessionId, model, originSessionId) {
    return [
      { type: 'function_call', timestamp: Date.now() - 500, providerData: { model, conversationRequestId: 'req-' + sessionId } },
      { type: 'message', role: 'assistant', timestamp: Date.now(), providerData: {
        conversationRequestId: 'req-' + sessionId,
        error: { code: 6004, message: `429 您的使用量已超出频率限制，将在 ${label} 重置。 (0123456789abcdef0123456789abcdef/${originSessionId})` },
      } },
    ];
  }
  const ownFile = path.join(root, ownSession + '.jsonl');
  const copiedFile = path.join(root, copiedSession + '.jsonl');
  const unverifiedFile = path.join(root, originalSession + '.jsonl');
  fs.writeFileSync(ownFile, errorRecords(ownSession, 'deepseek-v4.1-flash', ownSession).map(r => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(copiedFile, errorRecords(copiedSession, 'hy4.1-flash-paid', originalSession).map(r => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(unverifiedFile, [
    { type: 'function_call', timestamp: Date.now() - 500, providerData: { model: 'kimi-k3.2-flash', conversationRequestId: 'req-legacy' } },
    { type: 'message', role: 'assistant', timestamp: Date.now(), providerData: { conversationRequestId: 'req-legacy', error: { code: 6004, message: `将在 ${label} 重置` } } },
  ].map(r => JSON.stringify(r)).join('\n') + '\n');
  const rows = {
    'user-a': [{ id: 'session-a', model: null }],
    'user-b': [{ id: ownSession, model: null }, { id: copiedSession, model: null }, { id: originalSession, model: null }],
  };
  const transcripts = { 'session-a': [], [ownSession]: [ownFile], [copiedSession]: [copiedFile], [originalSession]: [unverifiedFile] };
  const saved = [];
  let dedupeCalls = 0;
  const context = {
    fs, path, Date, Map, Buffer, Set, log: () => {},
    PROFILE: { kind: 'workbuddy', dataRoot: root },
    DATA_DIR: root,
    listAccounts: () => [{ uid: 'user-a' }, { uid: 'user-b' }],
    currentAccount: () => ({ uid: 'user-a' }),
    sqliteQuery: async (sql, params) => rows[params[0]] || [],
    findNativeTranscripts: (dataRoot, id) => transcripts[id] || [],
    CREDIT_USAGE_STORE: {
      hasModelRateLimitElsewhere: async () => { dedupeCalls++; return true; },
      saveModelRateLimit: async value => { saved.push(value); },
    },
  };
  vm.runInNewContext(loadScanner(), context);
  await context.scanWorkBuddyModelLimits({ force: true });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].uid, 'user-b');
  assert.equal(saved[0].modelId, 'deepseek-v4.1-flash');
  assert.equal(saved[0].reasonCode, 6004);
  assert.equal(dedupeCalls, 0, 'verified account-owned errors are not dropped by cross-account dedupe');
});
