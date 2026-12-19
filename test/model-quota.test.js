'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCreditUsageStore } = require('../scripts/credit-usage-store.js');
const { scanTokenWindow } = require('../scripts/token-stats.js');
const quota = require('../scripts/model-quota.js');

const daemonSource = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');
const injectSource = fs.readFileSync(path.join(__dirname, '../scripts/inject.js'), 'utf8');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-model-quota-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function localDay(timestamp) {
  const date = new Date(timestamp);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

test('quota catalogue normalisation keeps free lines, credit rates, aliases, badges and promotions', () => {
  const payload = {
    productFeaturesConfig: {
      ModelRateLimitCap: {
        lines: [
          { freeId: 'hy4flash-free', paidId: 'hy4flash', displayName: 'Hy4 Flash' },
          { freeId: '' },
        ],
      },
    },
    models: [
      {
        id: 'hy4flash-free', name: 'Hy4 Flash', credits: 'x0.00 credits', aliases: ['hy4flash'],
        tags: ['badge:限时免费:#FF0000'], descriptionZh: '<p>免费模型 <a href="https://x">去使用</a><br>每日限额</p>',
      },
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', credits: 'x0.69 credits / 次' },
      { id: '', name: 'missing id' },
    ],
    modelPromotions: [
      { enabled: true, modelIds: ['hy4flash-free'], hover: { textZh: '限时活动 <a href="x">立即使用</a>' } },
      { enabled: false, modelIds: ['deepseek-v4.1-flash'], hover: { textZh: '停用活动' } },
    ],
  };
  const lines = quota.normalizeModelQuotaLines(payload);
  assert.deepEqual(lines, [{ freeId: 'hy4flash-free', paidId: 'hy4flash', displayName: 'Hy4 Flash' }]);
  const models = quota.normalizeModelQuotaModels(payload, 1000);
  assert.equal(models.length, 2);
  assert.equal(models[0].creditRate, 0);
  assert.deepEqual(models[0].aliases, ['hy4flash']);
  assert.deepEqual(models[0].badges, [{ label: '限时免费', color: '#FF0000' }]);
  assert.equal(models[0].descriptionZh, '免费模型\n每日限额');
  assert.equal(models[0].promotions[0].zh, '限时活动');
  assert.equal(models[1].creditRate, 0.69);
  assert.equal(models[1].promotions.length, 0, 'disabled promotions are ignored');
  assert.equal(quota.modelQuotaMatchKey('DeepSeek-V4.1 Flash'), 'deepseekv41flash');
  assert.equal(quota.modelQuotaCreditRate('not a rate'), null);
});

test('quota estimation window, periodic reset and remaining percent helpers', () => {
  const observed = 10 * 86400000;
  const reset = observed + 3600000;
  assert.deepEqual(quota.modelQuotaEstimateWindow(observed, reset), { start: reset - 86400000, end: observed });
  assert.deepEqual(quota.modelQuotaEstimateWindow(observed, null), { start: observed - 86400000, end: observed });
  assert.equal(quota.modelQuotaEstimateWindow(0, reset), null);
  assert.deepEqual(quota.modelQuotaEstimatePeriod(reset, observed), { start: observed - 86400000 + 3600000, end: reset, waiting: true });
  assert.deepEqual(quota.modelQuotaEstimatePeriod(reset, reset + 86400000 + 5000), { start: reset + 86400000, end: reset + 2 * 86400000, waiting: false });
  assert.equal(quota.modelQuotaEstimatePercent(60, 15), 75);
  assert.equal(quota.modelQuotaEstimatePercent(60, 90), 0);
  assert.equal(quota.modelQuotaEstimatePercent(0, 1), null);
  assert.equal(quota.modelQuotaBillableTokens({ input: 1000, cacheRead: 400, output: 200, cacheWrite: 50 }), 850);
  const keys = quota.modelQuotaKeysFor([{ id: 'deepseek-v4.1-flash', aliases: ['dsv4'] }], 'DeepSeek-V4.1 Flash');
  assert.deepEqual(keys, ['deepseekv41flash', 'dsv4']);
  assert.equal(quota.modelQuotaSumKeys({ dsv4: { used: 2.5 }, other: { used: 9 } }, keys), 2.5);
  const record = quota.normalizeModelQuotaRecord({ model: 'hy4flash-free', shared_models: ['alias'], percent: 85, reset_at: 100 });
  assert.deepEqual(record, { models: ['hy4flash-free', 'alias'], remainPercent: 15, resetAt: 100000, status: 'low' });
});

test('credit usage store persists model quota estimates, cycles and window totals', async (t) => {
  const dir = tempDir(t);
  const store = createCreditUsageStore({ dbPath: path.join(dir, 'credit-usage.db'), profileId: 'workbuddy-cn' });
  const day = localDay(1000000000000);
  await store.saveRecords('u1', [
    { requestId: 'r1', requestTime: 1000000000000, usageDate: day, credit: 1.5, model: 'deepseek-v4.1-flash' },
    { requestId: 'r2', requestTime: 1000000000200, usageDate: day, credit: 2.5, model: 'deepseek-v4.1-flash' },
    { requestId: 'r3', requestTime: 1000000000300, usageDate: day, credit: 9, model: 'other-model' },
  ]);
  assert.deepEqual(await store.listModelCreditTotals('u1', 0, 1000000000250), {
    'deepseek-v4.1-flash': { used: 4, count: 2 },
  });
  assert.deepEqual(await store.listModelCreditSamples('u1', 0, 1000000000250), [
    { model: 'deepseek-v4.1-flash', requestTime: 1000000000000 },
    { model: 'deepseek-v4.1-flash', requestTime: 1000000000200 },
  ]);
  const usage = await store.listModelUsage('u1', day);
  assert.equal(usage['deepseek-v4.1-flash'].used, 4);
  assert.equal(usage['other-model'].used, 9);

  await store.saveModelQuotaEstimate({
    uid: 'u1', modelId: 'deepseek-v4.1-flash', quotaCredit: 10, quotaTokens: 1000, tokensMetric: 2,
    windowStart: 0, windowEnd: 500, resetAt: null, updatedAt: 500,
  });
  // 同一窗口只能涨不能跌；新窗口整体替换。
  await store.saveModelQuotaEstimate({
    uid: 'u1', modelId: 'deepseek-v4.1-flash', quotaCredit: 8, quotaTokens: 900, tokensMetric: 2,
    windowStart: 0, windowEnd: 500, resetAt: null, updatedAt: 600,
  });
  let estimates = await store.listModelQuotaEstimates('u1');
  assert.equal(estimates['deepseek-v4.1-flash'].quotaCredit, 10);
  await store.saveModelQuotaEstimate({
    uid: 'u1', modelId: 'deepseek-v4.1-flash', quotaCredit: 12, quotaTokens: 2000, tokensMetric: 2,
    windowStart: 100, windowEnd: 600, resetAt: 900, updatedAt: 700,
  });
  estimates = await store.listModelQuotaEstimates('u1');
  assert.equal(estimates['deepseek-v4.1-flash'].quotaCredit, 12);
  assert.equal(estimates['deepseek-v4.1-flash'].quotaTokens, 2000);
  assert.equal(estimates['deepseek-v4.1-flash'].resetAt, 900);
  assert.equal(estimates['deepseek-v4.1-flash'].windowEnd, 600);
  await store.saveModelQuotaEstimate({
    uid: 'u2', modelId: 'other-model', quotaCredit: 0, quotaTokens: 300, tokensMetric: 2,
    windowStart: 0, windowEnd: 500, resetAt: null, updatedAt: 500,
  });
  const all = await store.listAllModelQuotaEstimates();
  assert.equal(all.u2['other-model'].quotaTokens, 300);
  await store.saveModelQuotaCycle({ uid: 'u1', modelId: 'deepseek-v4.1-flash', anchorAt: 500 });
  await store.saveModelQuotaCycle({ uid: 'u1', modelId: 'deepseek-v4.1-flash', anchorAt: 300 });
  assert.deepEqual(await store.listModelQuotaCycles('u1'), { 'deepseek-v4.1-flash': { anchorAt: 300 } });
});

test('scanTokenWindow aggregates a precise window including subagent transcripts', (t) => {
  const root = tempDir(t);
  const project = path.join(root, 'projects', 'workspace');
  fs.mkdirSync(path.join(project, 's1', 'subagents'), { recursive: true });
  const now = 1797485000000;
  fs.writeFileSync(path.join(project, 's1.jsonl'), [
    { timestamp: now - 1000, sessionId: 's1', model: 'deepseek-v4.1-flash', message: { usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 400, cache_creation_input_tokens: 50 } } },
    { timestamp: now - 5000, sessionId: 's1', model: 'deepseek-v4.1-flash', message: { usage: { input_tokens: 999, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
  ].map((line) => JSON.stringify(line)).join('\n') + '\n');
  fs.writeFileSync(path.join(project, 's1', 'subagents', 'agent-1.jsonl'),
    JSON.stringify({ timestamp: now - 500, sessionId: 'agent-1', model: 'deepseek-v4.1-flash', message: { usage: { input_tokens: 100, output_tokens: 50 } } }) + '\n');
  const stats = scanTokenWindow(root, {
    account: 'u1', from: now - 2000, to: now,
    accountOptions: [{ uid: 'u1' }], sessionAccounts: { s1: 'u1' },
  });
  assert.equal(stats.models.length, 1);
  assert.equal(stats.models[0].model, 'deepseek-v4.1-flash');
  assert.equal(stats.models[0].calls, 2, 'the row outside the window is excluded');
  assert.equal(stats.models[0].input, 1100);
  assert.equal(stats.models[0].output, 250);
  assert.equal(stats.models[0].cacheRead, 400);
  assert.equal(stats.models[0].cacheWrite, 50);
  assert.equal(quota.modelQuotaBillableTokens(stats.models[0]), 1000);
});

test('model quota service combines official progress, usage limits and shared estimates', async (t) => {
  const dir = tempDir(t);
  const store = createCreditUsageStore({ dbPath: path.join(dir, 'credit-usage.db'), profileId: 'workbuddy-cn' });
  const fixedNow = Date.now();
  const resetAt = fixedNow + 3600000;
  const day = localDay(fixedNow);
  await store.saveRecords('u1', [
    { requestId: 'r1', requestTime: fixedNow - 3600000, usageDate: day, credit: 6, model: 'big-model' },
    { requestId: 'r2', requestTime: fixedNow - 1800000, usageDate: day, credit: 4, model: 'big-model' },
  ]);
  await store.saveModelRateLimit({ uid: 'u1', modelId: 'big-model', modelName: 'Big Model', resetAt, observedAt: fixedNow, reasonCode: 6000, source: 'renderer-error' });

  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });
  global.fetch = async (url) => {
    const target = String(url);
    if (target.endsWith('/v2/enterprises/personal/models')) {
      return {
        ok: true, status: 200,
        json: async () => ({
          code: 0,
          data: {
            productFeaturesConfig: { ModelRateLimitCap: { lines: [{ freeId: 'hy4flash-free', paidId: '', displayName: 'Hy4 Flash' }] } },
            models: [
              { id: 'hy4flash-free', name: 'Hy4 Flash', credits: 'x0.00 credits', aliases: ['hy4flash'], tags: ['badge:限时免费:#FF0000'] },
              { id: 'big-model', name: 'Big Model', credits: 'x0.5 credits' },
            ],
          },
        }),
      };
    }
    if (target.endsWith('/v2/chat/rate-limit/progress')) {
      return {
        ok: true, status: 200,
        json: async () => ({ code: 0, data: { models: [{ model: 'hy4flash-free', percent: 30, reset_at: Math.floor(resetAt / 1000) }] } }),
      };
    }
    throw new Error('unexpected url ' + target);
  };

  let uid = 'u1';
  const service = quota.createModelQuotaService({
    PROFILE: { apiHost: 'https://www.codebuddy.cn' },
    CREDIT_USAGE_STORE: store,
    log: () => {},
    now: () => fixedNow,
    todayStr: () => day,
    currentUid: () => uid,
    currentAccount: () => ({ uid }),
    readAccountToken: async () => 'token',
    getCachedAccount: () => ({ credits: 88, creditUnlimited: false }),
    listDailyUsage: async () => ({ [uid]: { used: 10, count: 2 } }),
    syncCurrentUsage: async () => {},
    refreshBilling: async () => false,
    scanDayTokens: async () => [{ model: 'big-model', input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, calls: 2 }],
    scanWindowTokens: async () => [{ model: 'big-model', input: 2000, output: 500, cacheRead: 0, cacheWrite: 0, calls: 3 }],
  });

  const result = await service.resolve();
  assert.equal(result.uid, 'u1');
  assert.equal(result.account.credits, 88);
  assert.equal(result.account.todayCredits, 10);
  const free = result.models.find((item) => item.id === 'hy4flash-free');
  assert.equal(free.remainPercent, 70);
  assert.equal(free.status, 'normal');
  assert.equal(free.creditRate, 0);
  assert.deepEqual(free.badges, [{ label: '限时免费', color: '#FF0000' }]);
  const big = result.models.find((item) => item.id === 'big-model');
  assert.equal(big.limitReason, 6000);
  assert.equal(big.limitResetAt, resetAt);
  assert.equal(big.estimateQuota, 10);
  assert.equal(big.estimateQuotaTokens, 2500);
  assert.equal(big.estimatePercent, 0, 'the exhausted cycle stays at zero until reset');
  assert.equal(big.estimateShared, false);
  assert.equal(big.todayCredits, 10);
  const stored = await store.listModelQuotaEstimates('u1');
  assert.equal(stored['big-model'].quotaCredit, 10);

  // 另一个账号没有自己的估值时共享最新估值，并各自计算剩余周期。
  uid = 'u3';
  await store.saveModelQuotaEstimate({
    uid: 'u2', modelId: 'big-model', quotaCredit: 40, quotaTokens: 8000, tokensMetric: 2,
    windowStart: fixedNow - 3600000, windowEnd: fixedNow + 1, resetAt: null, updatedAt: fixedNow + 1,
  });
  const shared = await service.resolve();
  const sharedRow = shared.models.find((item) => item.id === 'big-model');
  assert.equal(sharedRow.estimateShared, true);
  assert.equal(sharedRow.estimateQuota, 40);
  assert.equal(sharedRow.estimatePercent, 100);
});

test('daemon and panel expose the model quota endpoint, lamp and modal', () => {
  assert.match(daemonSource, /require\('\.\/model-quota\.js'\)/);
  assert.match(daemonSource, /p === '\/api\/model-quota'/);
  assert.match(daemonSource, /modelQuotaService\.resolve\(\)/);
  assert.match(daemonSource, /modelQuotaService\.saveEstimateForLimit\(\{ uid, modelId, observedAt, resetAt, stamp: observedAt \}\)/);
  assert.match(daemonSource, /scheduleModelQuotaInference\(uid, item\.model, item\.observedAt, item\.resetAt\)/);
  assert.match(injectSource, /id="wbs-model-quota"/);
  assert.match(injectSource, /openModelQuotaModal/);
  assert.match(injectSource, /wbs-session-usage-quota/);
  assert.match(injectSource, /wbs-quota-lamp is-/);
  assert.match(injectSource, /api\('\/api\/model-quota'\)/);
});

test('international quota service reads the console catalogue and queries Hy4 Flash and DeepSeek free quotas', async (t) => {
  assert.deepEqual(quota.modelQuotaCatalogPaths({ id: 'workbuddy-ai', apiHost: 'https://www.workbuddy.ai' }),
    ['/console/enterprises/personal/models', '/v2/enterprises/personal/models']);
  assert.deepEqual(quota.modelQuotaCatalogPaths({ id: 'workbuddy-cn', apiHost: 'https://www.codebuddy.cn' }),
    ['/v2/enterprises/personal/models', '/console/enterprises/personal/models']);
  const catalog = {
    productFeaturesConfig: {
      ModelRateLimitCap: {
        lines: [{ displayName: 'DeepSeek-V4.1-Flash', freeId: 'deepseek-v4.1-flash', paidId: 'deepseek-v4.1-flash-sg' }],
      },
    },
    models: [
      { id: 'hy4flash', name: 'Hy4 flash', credits: 'x0.03' },
      { id: 'hy4flash-free', name: 'Hy4 flash', credits: 'x0.00' },
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', credits: 'x0.00' },
      { id: 'deepseek-v4.1-flash-sg', name: 'DeepSeek-V4.1-Flash', credits: 'x0.11' },
      { id: 'quick-answer', name: 'quick-answer', credits: 'x0.00' },
    ],
  };
  assert.deepEqual(quota.modelQuotaProgressIds({
    lines: quota.normalizeModelQuotaLines(catalog),
    models: quota.normalizeModelQuotaModels(catalog),
  }), ['deepseek-v4.1-flash', 'hy4flash-free', 'quick-answer']);
  const requests = [];
  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });
  global.fetch = async (url, options = {}) => {
    const target = String(url);
    requests.push({ target, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
    if (target === 'https://www.workbuddy.ai/console/enterprises/personal/models') {
      return { ok: true, status: 200, json: async () => ({ code: 0, data: catalog }) };
    }
    if (target === 'https://www.workbuddy.ai/v2/chat/rate-limit/progress') {
      return {
        ok: true, status: 200,
        json: async () => ({
          code: 0,
          data: {
            models: [
              { model: 'deepseek-v4.1-flash', percent: 25, reset_at: 200 },
              { model: 'hy4flash-free', percent: 60, reset_at: 0, status: 'normal' },
            ],
          },
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({ error_msg: '404 Route Not Found' }) };
  };
  const store = createCreditUsageStore({ dbPath: path.join(tempDir(t), 'credit-usage.db'), profileId: 'workbuddy-ai' });
  const service = quota.createModelQuotaService({
    PROFILE: { id: 'workbuddy-ai', apiHost: 'https://www.workbuddy.ai' },
    CREDIT_USAGE_STORE: store,
    log: () => {},
    currentUid: () => 'u1',
    currentAccount: () => ({ uid: 'u1' }),
    readAccountToken: async () => 'token',
    getCachedAccount: () => ({ credits: 10 }),
    listDailyUsage: async () => ({}),
    syncCurrentUsage: async () => {},
    refreshBilling: async () => false,
    scanDayTokens: async () => [],
    scanWindowTokens: async () => [],
  });
  const result = await service.resolve();
  assert.ok(!requests.some((item) => item.target.includes('/v2/enterprises/personal/models')), 'AI must use the console catalogue endpoint');
  const progress = requests.find((item) => item.method === 'POST');
  assert.deepEqual(progress.body.models, ['deepseek-v4.1-flash', 'hy4flash-free', 'quick-answer']);
  const deepseek = result.models.find((item) => item.id === 'deepseek-v4.1-flash');
  assert.equal(deepseek.freeId, 'deepseek-v4.1-flash');
  assert.equal(deepseek.paidId, 'deepseek-v4.1-flash-sg');
  assert.equal(deepseek.remainPercent, 75);
  assert.equal(deepseek.creditRate, 0);
  const hy4Free = result.models.find((item) => item.id === 'hy4flash-free');
  assert.equal(hy4Free.freeId, '');
  assert.equal(hy4Free.remainPercent, 40);
  assert.equal(hy4Free.creditRate, 0);
  const hy4Paid = result.models.find((item) => item.id === 'hy4flash');
  assert.equal(hy4Paid.remainPercent, null);
  assert.equal(hy4Paid.creditRate, 0.03);
});

test('quota catalogue falls back to the alternate endpoint after a 404', async (t) => {
  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });
  const paths = [];
  global.fetch = async (url) => {
    const target = String(url);
    paths.push(target);
    if (target.endsWith('/v2/enterprises/personal/models')) return { ok: false, status: 404, json: async () => ({}) };
    if (target.endsWith('/console/enterprises/personal/models')) {
      return {
        ok: true, status: 200,
        json: async () => ({ code: 0, data: {
          productFeaturesConfig: { ModelRateLimitCap: { lines: [{ freeId: 'hy4flash-free', paidId: 'hy4flash', displayName: 'Hy4 Flash' }] } },
          models: [{ id: 'hy4flash-free', name: 'Hy4 flash', credits: 'x0.00' }],
        } }),
      };
    }
    if (target.endsWith('/v2/chat/rate-limit/progress')) {
      return { ok: true, status: 200, json: async () => ({ code: 0, data: { models: [{ model: 'hy4flash-free', percent: 10 }] } }) };
    }
    throw new Error('unexpected url ' + target);
  };
  const store = createCreditUsageStore({ dbPath: path.join(tempDir(t), 'credit-usage.db'), profileId: 'workbuddy-cn' });
  const service = quota.createModelQuotaService({
    PROFILE: { id: 'workbuddy-cn', apiHost: 'https://www.codebuddy.cn' },
    CREDIT_USAGE_STORE: store,
    log: () => {},
    currentUid: () => 'u1',
    currentAccount: () => ({ uid: 'u1' }),
    readAccountToken: async () => 'token',
    getCachedAccount: () => null,
    listDailyUsage: async () => ({}),
    syncCurrentUsage: async () => {},
    refreshBilling: async () => false,
  });
  const result = await service.resolve();
  assert.deepEqual(paths.slice(0, 2).map((url) => url.replace('https://www.codebuddy.cn', '')),
    ['/v2/enterprises/personal/models', '/console/enterprises/personal/models']);
  assert.equal(result.models.find((item) => item.id === 'hy4flash-free').remainPercent, 90);
});
