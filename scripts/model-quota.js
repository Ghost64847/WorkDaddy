'use strict';

// 模型额度估算、用量反推与剩余百分比计算。
//
// 分散在两个官方接口：模型目录给出免费额度行（productFeaturesConfig.ModelRateLimitCap.lines）
// 与每个模型的积分倍率（credits），rate-limit/progress 只给「已用百分比 + 重置秒」。
// WorkBuddy 的模型目录没有 freeQuota 字段，守护进程用当前账号的 token 代查一次，把
// 「免费额度 + 全部模型倍率 + 本人今日消耗 + 限流状态 + 撞限反推估值」拼成一张表；
// 面板只认这一种数据结构，不按产品分支，也不替官方编百分比。

const MODEL_QUOTA_CATALOG_TTL_MS = 10 * 60 * 1000;
const MODEL_QUOTA_PROGRESS_TTL_MS = 30 * 1000;
const MODEL_QUOTA_RETRY_TTL_MS = 60 * 1000;
const MODEL_QUOTA_PROGRESS_PATH = '/v2/chat/rate-limit/progress';
const MODEL_QUOTA_PROGRESS_BATCH_SIZE = 20;
const MODEL_QUOTA_LOW_PERCENT = 20;
const MODEL_QUOTA_TIMEOUT_MS = 8000;
const MODEL_QUOTA_CATALOG_PATH = '/v2/enterprises/personal/models';
const MODEL_QUOTA_AI_CATALOG_PATH = '/console/enterprises/personal/models';

function modelQuotaCatalogPaths(profile) {
  const id = String(profile && (profile.id || profile.profileId) || '').trim().toLowerCase();
  return id === 'workbuddy-ai'
    ? [MODEL_QUOTA_AI_CATALOG_PATH, MODEL_QUOTA_CATALOG_PATH]
    : [MODEL_QUOTA_CATALOG_PATH, MODEL_QUOTA_AI_CATALOG_PATH];
}

// 本仓库约定的错误码语义：6000 是「今日用量已达上限」（模型用量限制），
// 6004 只是「频率限制」（短时限流），不能拿它反推额度。
const MODEL_QUOTA_EXHAUST_REASON = 6000;
const MODEL_QUOTA_ESTIMATE_WINDOW_MS = 24 * 60 * 60 * 1000;
const MODEL_QUOTA_PERIOD_MS = 24 * 60 * 60 * 1000;
// token 额度口径版本 2：只计非缓存命中的输入 + 输出 + 缓存写入。
const MODEL_QUOTA_TOKEN_METRIC = 2;
const MODEL_QUOTA_DAY_TOKENS_TTL_MS = 30 * 1000;
const MODEL_QUOTA_TOKEN_BACKFILL_RETRY_MS = 5 * 60 * 1000;

function modelQuotaHeaders(token, json) {
  const headers = {
    accept: 'application/json',
    authorization: `Bearer ${token}`,
    'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36',
  };
  if (json) headers['content-type'] = 'application/json';
  return headers;
}

/** 模型目录里的免费额度行：只保留有 freeId 的条目，缺字段不猜。 */
function normalizeModelQuotaLines(payload) {
  const config = payload && typeof payload === 'object' ? payload.productFeaturesConfig : null;
  const cap = config && (config.ModelRateLimitCap || config.modelRateLimitCap);
  const source = cap && Array.isArray(cap.lines) ? cap.lines : [];
  const lines = [];
  for (const item of source) {
    if (!item || typeof item !== 'object') continue;
    const freeId = String(item.freeId || '').trim();
    if (!freeId) continue;
    lines.push({
      freeId,
      paidId: String(item.paidId || '').trim(),
      displayName: String(item.displayName || '').trim(),
    });
  }
  return lines;
}

/** 模型目录里的积分倍率文案是 x0.69 credits / x0.00，只取数字，缺字段不给默认值。 */
function modelQuotaCreditRate(value) {
  const text = String(value === undefined || value === null ? '' : value).trim();
  const match = /^x\s*([0-9]+(?:\.[0-9]+)?)/i.exec(text);
  if (!match) return null;
  const rate = Number(match[1]);
  return Number.isFinite(rate) && rate >= 0 ? Math.round(rate * 100) / 100 : null;
}

/** 模型说明只当纯文本展示：去掉链接整段、标签与裸链接。 */
function modelInfoCleanText(value) {
  let text = String(value === undefined || value === null ? '' : value);
  if (!text) return '';
  text = text.replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, ' ');
  text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, (match, label) => (/去使用|立即使用|查看详情|了解更多|use now|try now/i.test(label) ? ' ' : label));
  text = text.replace(/https?:\/\/[^\s<>"']+/gi, ' ');
  text = text.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(?:p|div|li)>/gi, '\n').replace(/<[^>]*>/g, '');
  text = text.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'");
  text = text.replace(/去使用/g, ' ');
  return text.split(/\r?\n/).map((line) => line.replace(/[ \t\u3000]+/g, ' ').trim()).filter(Boolean).join('\n');
}

function modelPromotionActive(promo, now) {
  if (!promo || typeof promo !== 'object' || promo.enabled === false) return false;
  const schedule = promo.schedule && typeof promo.schedule === 'object' ? promo.schedule : null;
  if (!schedule) return true;
  const from = schedule.validFrom ? Date.parse(schedule.validFrom) : NaN;
  const until = schedule.validUntil ? Date.parse(schedule.validUntil) : NaN;
  if (Number.isFinite(from) && now < from) return false;
  if (Number.isFinite(until) && now >= until) return false;
  return true;
}

function modelPromotionTexts(promo) {
  const hover = promo && typeof promo.hover === 'string' ? { text: promo.hover }
    : (promo && promo.hover && typeof promo.hover === 'object' ? promo.hover : {});
  const pick = (...values) => {
    for (const value of values) {
      const text = modelInfoCleanText(value);
      if (text) return text;
    }
    return '';
  };
  return {
    zh: pick(hover.textZh, hover.text, hover.descriptionZh, promo && promo.textZh, promo && promo.descriptionZh),
    en: pick(hover.textEn, hover.text, hover.descriptionEn, promo && promo.textEn, promo && promo.descriptionEn),
  };
}

function modelPromotionTextsByModel(payload, now = Date.now()) {
  const list = payload && Array.isArray(payload.modelPromotions) ? payload.modelPromotions : [];
  const byModel = new Map();
  const keyOf = (value) => String(value || '').trim().toLowerCase();
  const add = (mapKey, texts) => {
    if (!mapKey) return;
    const bucket = byModel.get(mapKey) || [];
    const exists = bucket.some((item) => item.zh === texts.zh && item.en === texts.en);
    if (!exists) bucket.push(texts);
    byModel.set(mapKey, bucket);
  };
  for (const promo of list) {
    if (!modelPromotionActive(promo, now)) continue;
    const texts = modelPromotionTexts(promo);
    if (!texts.zh && !texts.en) continue;
    const ids = [];
    if (Array.isArray(promo.modelIds)) for (const id of promo.modelIds) ids.push(id);
    if (Array.isArray(promo.models)) for (const id of promo.models) ids.push(id);
    if (promo.modelId) ids.push(promo.modelId);
    for (const id of ids) {
      const raw = keyOf(id);
      add(raw, texts);
      add(raw.replace(/[^a-z0-9]+/g, ''), texts);
    }
  }
  return byModel;
}

/** 官方模型目录 tags 里的活动徽标（badge:限时免费:#FF0000）：按标签去重保留色值。 */
function normalizeModelQuotaBadges(tags) {
  const source = Array.isArray(tags) ? tags : [];
  const badges = [];
  for (const raw of source) {
    const text = String(raw || '').trim();
    const match = /^badge:([^:]+)(?::(.+))?$/.exec(text);
    if (!match) continue;
    const label = modelInfoCleanText(match[1]);
    if (!label) continue;
    if (badges.some((item) => item.label === label)) continue;
    badges.push({ label, color: String(match[2] || '').trim() });
  }
  return badges;
}

/** 模型目录里的全部模型：id、显示名、积分倍率、别名、活动徽标与官方悬浮说明。 */
function normalizeModelQuotaModels(payload, now = Date.now()) {
  const list = payload && Array.isArray(payload.models) ? payload.models : [];
  const promotions = modelPromotionTextsByModel(payload, now);
  const models = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim();
    if (!id) continue;
    const aliases = (Array.isArray(item.aliases) ? item.aliases : [])
      .map((alias) => String(alias || '').trim()).filter(Boolean).slice(0, 8);
    const keys = [id].concat(aliases).map((value) => String(value || '').trim().toLowerCase());
    const modelPromotions = [];
    const seenPromo = new Set();
    for (const key of keys) {
      for (const texts of (promotions.get(key) || []).concat(promotions.get(key.replace(/[^a-z0-9]+/g, '')) || [])) {
        const sig = texts.zh + '|' + texts.en;
        if (seenPromo.has(sig)) continue;
        seenPromo.add(sig);
        modelPromotions.push(texts);
      }
    }
    models.push({
      id,
      name: String(item.name || item.id || '').trim() || id,
      creditRate: modelQuotaCreditRate(item.credits),
      aliases,
      badges: normalizeModelQuotaBadges(item.tags),
      descriptionZh: modelInfoCleanText(item.descriptionZh || item.description_zh || ''),
      descriptionEn: modelInfoCleanText(item.descriptionEn || item.description_en || ''),
      promotions: modelPromotions,
    });
  }
  return models;
}

/** 账单与模型目录对同一个模型的写法可能差在连字符，归一后只比字母数字。 */
function modelQuotaMatchKey(value) {
  return String(value === undefined || value === null ? '' : value).toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** 6000 事件所在窗口的积分总和就是这轮额度；窗口起点按官方解封时刻倒推一天。 */
function modelQuotaEstimateWindow(observedAt, resetAt) {
  const observed = Number(observedAt);
  const reset = Number(resetAt);
  if (!Number.isSafeInteger(observed) || observed <= 0) return null;
  const start = Number.isSafeInteger(reset) && reset > observed
    ? reset - MODEL_QUOTA_ESTIMATE_WINDOW_MS
    : observed - MODEL_QUOTA_ESTIMATE_WINDOW_MS;
  return { start, end: observed };
}

/** 额度按 24 小时一轮：resetAt 是这次限额解除的时刻，往后每 24 小时刷新一次。 */
function modelQuotaEstimatePeriod(resetAt, now) {
  const anchor = Number(resetAt);
  const at = Number(now);
  if (!Number.isSafeInteger(anchor) || anchor <= 0 || !Number.isSafeInteger(at) || at <= 0) return null;
  if (at < anchor) return { start: anchor - MODEL_QUOTA_PERIOD_MS, end: anchor, waiting: true };
  const cycles = Math.floor((at - anchor) / MODEL_QUOTA_PERIOD_MS);
  const start = anchor + cycles * MODEL_QUOTA_PERIOD_MS;
  return { start, end: start + MODEL_QUOTA_PERIOD_MS, waiting: false };
}

function modelQuotaEstimatePercent(quota, used) {
  const total = Number(quota);
  const spent = Number(used);
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(spent)) return null;
  const remain = Math.max(0, total - Math.max(0, spent));
  return Math.max(0, Math.min(100, Math.floor(remain / total * 100)));
}

/** 一个模型在账单里可能出现的全部写法：目录 id 与别名都算同一个模型。 */
function modelQuotaKeysFor(catalogModels, name) {
  const key = modelQuotaMatchKey(name);
  if (!key) return [];
  const model = (catalogModels || []).find((item) => item && item.id && (
    modelQuotaMatchKey(item.id) === key ||
    (item.aliases || []).some((alias) => modelQuotaMatchKey(alias) === key)
  ));
  const keys = model
    ? [modelQuotaMatchKey(model.id)].concat((model.aliases || []).map(modelQuotaMatchKey))
    : [key];
  if (keys.indexOf(key) === -1) keys.push(key);
  return keys.filter(Boolean);
}

/** 归一模型名后把指定 key 集合的积分求和，别名账单合并到同一个模型。 */
function modelQuotaSumKeys(totals, keys) {
  let used = 0;
  for (const name of Object.keys(totals || {})) {
    if (keys.indexOf(modelQuotaMatchKey(name)) === -1) continue;
    used += Number(totals[name].used) || 0;
  }
  return Math.round(used * 100) / 100;
}

/** 进度接口的百分比是「已用」，换算成面板使用的「剩余」百分比；reset_at 是秒。 */
function normalizeModelQuotaRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const model = String(record.model || '').trim();
  if (!model) return null;
  const percent = Number(record.percent);
  if (!Number.isFinite(percent) || percent < 0) return null;
  const usedPercent = Math.min(100, Math.max(0, Math.floor(percent)));
  const remainPercent = 100 - usedPercent;
  const rawReset = record.reset_at === undefined ? record.resetAt : record.reset_at;
  const resetSeconds = Number(rawReset);
  const shared = Array.isArray(record.shared_models) ? record.shared_models
    : Array.isArray(record.sharedModels) ? record.sharedModels : [];
  return {
    models: [model, ...shared.map((value) => String(value || '').trim()).filter(Boolean)],
    remainPercent,
    resetAt: Number.isFinite(resetSeconds) && resetSeconds > 0 ? Math.round(resetSeconds * 1000) : 0,
    status: usedPercent >= 100 ? 'exhausted' : (remainPercent <= MODEL_QUOTA_LOW_PERCENT ? 'low' : 'normal'),
  };
}

function pickModelQuotaRecord(records, freeId) {
  const key = modelQuotaMatchKey(freeId);
  if (!key) return null;
  for (const record of records || []) {
    for (const name of record.models || []) {
      if (modelQuotaMatchKey(name) === key) return record;
    }
  }
  return null;
}

/** 需要向官方进度接口查询额度的模型：免费额度行 + 目录中的免费模型。 */
function modelQuotaProgressIds(catalog) {
  const ids = new Set();
  for (const line of (catalog && catalog.lines) || []) {
    const id = String(line && line.freeId || '').trim();
    if (id) ids.add(id);
  }
  for (const model of (catalog && catalog.models) || []) {
    if (!model || !model.id) continue;
    const id = String(model.id).trim();
    if (!id) continue;
    if (model.creditRate === 0 || /(?:^|-)free$/i.test(id)) ids.add(id);
  }
  return Array.from(ids);
}

function pickModelQuotaRecordForModel(records, model, line) {
  const candidates = [];
  if (line && line.freeId) candidates.push(line.freeId);
  if (model && model.id) candidates.push(model.id);
  if (model && Array.isArray(model.aliases)) {
    for (const alias of model.aliases) candidates.push(alias);
  }
  for (const id of candidates) {
    const record = pickModelQuotaRecord(records, id);
    if (record) return record;
  }
  return null;
}

function modelQuotaBillableTokens(item) {
  if (!item) return 0;
  const input = Math.max(0, Number(item.input) || 0);
  const cached = Math.min(input, Math.max(0, Number(item.cacheRead) || 0));
  const output = Math.max(0, Number(item.output) || 0);
  const cacheWrite = Math.max(0, Number(item.cacheWrite) || 0);
  return Math.max(0, input - cached) + output + cacheWrite;
}

function createModelQuotaService(deps) {
  const PROFILE = deps.PROFILE || {};
  const STORE = deps.CREDIT_USAGE_STORE;
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const todayStr = typeof deps.todayStr === 'function' ? deps.todayStr : () => new Date(now()).toISOString().slice(0, 10);

  let modelQuotaCatalogCache = { at: 0, retryAt: 0, key: '', lines: [], models: [] };
  let modelQuotaCatalogPending = null;
  const modelQuotaProgressCache = new Map();
  const modelQuotaProgressPending = new Map();
  let modelQuotaDayTokensCache = { at: 0, uid: '', day: '', byKey: new Map(), pending: null };
  const modelQuotaTokenBackfills = new Map();

  async function fetchModelQuotaCatalog(token) {
    let lastError = null;
    for (const catalogPath of modelQuotaCatalogPaths(PROFILE)) {
      let res;
      try {
        res = await fetch(`${PROFILE.apiHost}${catalogPath}`, {
          headers: modelQuotaHeaders(token, false),
          signal: AbortSignal.timeout(MODEL_QUOTA_TIMEOUT_MS),
        });
      } catch (error) {
        lastError = error;
        continue;
      }
      if (res.status === 404) {
        lastError = new Error(`模型目录接口 HTTP ${res.status}`);
        continue;
      }
      if (!res.ok) throw new Error(`模型目录接口 HTTP ${res.status}`);
      const payload = await res.json();
      if (!payload || (payload.code !== undefined && payload.code !== 0)) {
        throw new Error((payload && payload.msg) || '模型目录接口返回异常');
      }
      const data = payload.data || payload;
      return { lines: normalizeModelQuotaLines(data), models: normalizeModelQuotaModels(data) };
    }
    throw lastError || new Error('模型目录接口不可用');
  }

  async function loadModelQuotaCatalog(uid, token) {
    const stamp = now();
    const cache = modelQuotaCatalogCache;
    const keep = { lines: cache.key === uid ? cache.lines || [] : [], models: cache.key === uid ? cache.models || [] : [] };
    if (cache.key === uid && cache.at && stamp - cache.at < MODEL_QUOTA_CATALOG_TTL_MS) return { lines: cache.lines || [], models: cache.models || [] };
    if (cache.key === uid && cache.retryAt && stamp < cache.retryAt) return keep;
    if (modelQuotaCatalogPending && modelQuotaCatalogPending.key === uid) return modelQuotaCatalogPending.task.catch(() => keep);
    const task = fetchModelQuotaCatalog(token).then((catalog) => {
      modelQuotaCatalogCache = { at: now(), retryAt: 0, key: uid, lines: catalog.lines, models: catalog.models };
      return catalog;
    }).catch((error) => {
      log(`[quota] 模型目录读取失败: ${error.message}`);
      modelQuotaCatalogCache = {
        at: cache.key === uid ? cache.at : 0,
        retryAt: now() + MODEL_QUOTA_RETRY_TTL_MS,
        key: uid,
        lines: keep.lines,
        models: keep.models,
      };
      throw error;
    }).finally(() => {
      if (modelQuotaCatalogPending && modelQuotaCatalogPending.key === uid) modelQuotaCatalogPending = null;
    });
    modelQuotaCatalogPending = { key: uid, task };
    return task;
  }

  async function fetchModelQuotaProgress(token, freeIds) {
    const records = [];
    for (let i = 0; i < freeIds.length; i += MODEL_QUOTA_PROGRESS_BATCH_SIZE) {
      const batch = freeIds.slice(i, i + MODEL_QUOTA_PROGRESS_BATCH_SIZE);
      const res = await fetch(`${PROFILE.apiHost}${MODEL_QUOTA_PROGRESS_PATH}`, {
        method: 'POST',
        headers: modelQuotaHeaders(token, true),
        body: JSON.stringify({ models: batch }),
        signal: AbortSignal.timeout(MODEL_QUOTA_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`额度进度接口 HTTP ${res.status}`);
      const payload = await res.json();
      if (!payload || (payload.code !== undefined && payload.code !== 0)) {
        throw new Error((payload && payload.msg) || '额度进度接口返回异常');
      }
      const list = payload.data && Array.isArray(payload.data.models) ? payload.data.models : [];
      for (const item of list) {
        const normalized = normalizeModelQuotaRecord(item);
        if (normalized) records.push(normalized);
      }
    }
    return records;
  }

  async function loadModelQuotaProgress(uid, token, freeIds) {
    const stamp = now();
    const cached = modelQuotaProgressCache.get(uid);
    if (cached && cached.at && stamp - cached.at < MODEL_QUOTA_PROGRESS_TTL_MS) return cached.records;
    if (cached && cached.retryAt && stamp < cached.retryAt) return cached.records;
    const pending = modelQuotaProgressPending.get(uid);
    if (pending) return pending.catch(() => []);
    const task = fetchModelQuotaProgress(token, freeIds).then((records) => {
      modelQuotaProgressCache.set(uid, { at: now(), retryAt: 0, records });
      return records;
    }).catch((error) => {
      log(`[quota] 额度进度读取失败: ${error.message}`);
      modelQuotaProgressCache.set(uid, {
        at: (cached && cached.at) || 0,
        retryAt: now() + MODEL_QUOTA_RETRY_TTL_MS,
        records: (cached && cached.records) || [],
      });
      throw error;
    }).finally(() => { modelQuotaProgressPending.delete(uid); });
    modelQuotaProgressPending.set(uid, task);
    return task;
  }

  async function modelQuotaDayTokenTotals(uid, day) {
    const stamp = now();
    const cacheKey = String(uid) + '|' + String(day);
    if (modelQuotaDayTokensCache.uid === uid && modelQuotaDayTokensCache.day === day &&
        stamp - modelQuotaDayTokensCache.at < MODEL_QUOTA_DAY_TOKENS_TTL_MS) {
      return modelQuotaDayTokensCache.byKey;
    }
    const pending = modelQuotaDayTokensCache.pending;
    if (pending && pending.key === cacheKey) return pending.task;
    const task = (async () => {
      const byKey = new Map();
      try {
        const models = typeof deps.scanDayTokens === 'function' ? await deps.scanDayTokens(uid, day) : [];
        for (const item of Array.isArray(models) ? models : []) {
          const key = modelQuotaMatchKey(item && item.model);
          if (!key) continue;
          byKey.set(key, (byKey.get(key) || 0) + modelQuotaBillableTokens(item));
        }
      } catch (error) {
        log('[quota] 当日 token 累加读取失败: ' + String(error && error.message || error).slice(0, 160));
      }
      const current = modelQuotaDayTokensCache;
      if (current.pending && current.pending.key === cacheKey) {
        modelQuotaDayTokensCache = { at: now(), uid, day, byKey, pending: null };
      }
      return byKey;
    })();
    modelQuotaDayTokensCache = { ...modelQuotaDayTokensCache, pending: { key: cacheKey, task } };
    task.then(() => {
      if (modelQuotaDayTokensCache.pending && modelQuotaDayTokensCache.pending.task === task) {
        modelQuotaDayTokensCache = { ...modelQuotaDayTokensCache, pending: null };
      }
    }, () => {
      if (modelQuotaDayTokensCache.pending && modelQuotaDayTokensCache.pending.task === task) {
        modelQuotaDayTokensCache = { ...modelQuotaDayTokensCache, pending: null };
      }
    });
    return task;
  }

  async function modelQuotaWindowTokenTotals(uid, window) {
    const result = {};
    try {
      const models = typeof deps.scanWindowTokens === 'function' ? await deps.scanWindowTokens(uid, window) : [];
      for (const item of Array.isArray(models) ? models : []) {
        const key = modelQuotaMatchKey(item && item.model);
        if (!key) continue;
        const prev = result[key] || { used: 0, count: 0 };
        prev.used += modelQuotaBillableTokens(item);
        prev.count += Number(item.calls) || 0;
        result[key] = prev;
      }
    } catch (error) {
      log('[quota] 周期 token 累加读取失败: ' + String(error && error.message || error).slice(0, 160));
    }
    return result;
  }

  async function modelQuotaCycleAnchor(uid, keys, existingAnchor, stamp) {
    const prev = Number(existingAnchor);
    let anchor = Number.isSafeInteger(prev) && prev > 0 ? prev : 0;
    if (!STORE.listModelCreditSamples) return anchor || stamp;
    let earliest = 0;
    try {
      const samples = await STORE.listModelCreditSamples(uid, stamp - MODEL_QUOTA_PERIOD_MS, stamp + 1);
      for (const row of samples || []) {
        if (!row || keys.indexOf(modelQuotaMatchKey(row.model)) === -1) continue;
        const at = Number(row.requestTime);
        if (Number.isSafeInteger(at) && at > 0 && (!earliest || at < earliest)) earliest = at;
      }
    } catch (_) {}
    if (!anchor) return earliest || stamp;
    if (earliest > 0 && earliest < anchor) return earliest;
    return anchor;
  }

  async function saveModelQuotaEstimateForLimit({ uid, modelId, observedAt, resetAt, catalog, stamp, totalsFor, tokenTotalsFor, stored }) {
    const key = modelQuotaMatchKey(modelId);
    if (!uid || !key) return null;
    const window = modelQuotaEstimateWindow(observedAt, resetAt);
    if (!window) return null;
    if (stored) {
      const prev = stored.get(key);
      if (prev && Number(prev.windowEnd) > window.end) return null;
    }
    const keys = catalog ? modelQuotaKeysFor(catalog.models, modelId) : [key];
    if (keys.indexOf(key) === -1) keys.push(key);
    const totals = typeof totalsFor === 'function'
      ? await totalsFor(window)
      : await STORE.listModelCreditTotals(uid, window.start, window.end).catch(() => ({}));
    const quota = modelQuotaSumKeys(totals, keys);
    const tokenTotals = typeof tokenTotalsFor === 'function'
      ? await tokenTotalsFor(window).catch(() => ({}))
      : await modelQuotaWindowTokenTotals(uid, window);
    const quotaTokens = modelQuotaSumKeys(tokenTotals || {}, keys);
    const estimate = {
      modelId: String(modelId),
      quotaCredit: quota,
      quotaTokens,
      windowStart: window.start,
      windowEnd: window.end,
      resetAt: Number(resetAt) > 0 ? Number(resetAt) : 0,
      updatedAt: stamp,
    };
    if (!(Number(estimate.quotaCredit) > 0 || Number(estimate.quotaTokens) > 0)) {
      log(`[quota] 跳过无效额度估值: model=${estimate.modelId} quota=${estimate.quotaCredit} tokens=${estimate.quotaTokens}`);
      return null;
    }
    try {
      await STORE.saveModelQuotaEstimate({
        uid,
        modelId: estimate.modelId,
        quotaCredit: estimate.quotaCredit,
        quotaTokens: estimate.quotaTokens,
        tokensMetric: MODEL_QUOTA_TOKEN_METRIC,
        windowStart: estimate.windowStart,
        windowEnd: estimate.windowEnd,
        resetAt: estimate.resetAt || null,
        updatedAt: stamp,
      });
    } catch (error) {
      log(`[quota] 保存额度估值失败: model=${estimate.modelId} ${String(error && error.message || error).slice(0, 160)}`);
      return null;
    }
    log(`[quota] 反推额度: model=${estimate.modelId} quota=${estimate.quotaCredit} tokens=${estimate.quotaTokens} reset=${estimate.resetAt}`);
    return estimate;
  }

  async function backfillModelQuotaTokens(estimate, keys, stamp, tokenTotalsFor) {
    if (!estimate) return estimate;
    const ownerUid = String(estimate.uid || '');
    const start = Number(estimate.windowStart);
    const end = Number(estimate.windowEnd);
    if (!ownerUid || !(start > 0) || !(end > start)) return estimate;
    if (Number(estimate.quotaTokens) > 0 && Number(estimate.tokensMetric) === MODEL_QUOTA_TOKEN_METRIC) return estimate;
    const id = ownerUid + '|' + estimate.modelId + '|' + start + '|' + end;
    const attemptedAt = Number(modelQuotaTokenBackfills.get(id)) || 0;
    if (attemptedAt > 0 && stamp - attemptedAt < MODEL_QUOTA_TOKEN_BACKFILL_RETRY_MS) return estimate;
    modelQuotaTokenBackfills.set(id, stamp);
    try {
      const tokenTotals = tokenTotalsFor
        ? await tokenTotalsFor(ownerUid, { start, end })
        : await modelQuotaWindowTokenTotals(ownerUid, { start, end });
      const quotaTokens = modelQuotaSumKeys(tokenTotals || {}, keys);
      if (!(quotaTokens > 0)) return estimate;
      estimate.quotaTokens = quotaTokens;
      estimate.tokensMetric = MODEL_QUOTA_TOKEN_METRIC;
      try {
        await STORE.saveModelQuotaEstimate({
          uid: ownerUid,
          modelId: estimate.modelId,
          quotaCredit: estimate.quotaCredit,
          quotaTokens,
          tokensMetric: MODEL_QUOTA_TOKEN_METRIC,
          windowStart: start,
          windowEnd: end,
          resetAt: Number(estimate.resetAt) > 0 ? Number(estimate.resetAt) : null,
          updatedAt: stamp,
        });
        modelQuotaTokenBackfills.delete(id);
      } catch (error) {
        log('[quota] 回写 token 额度失败: ' + String(error && error.message || error).slice(0, 160));
      }
    } catch (_) {}
    return estimate;
  }

  async function resolveModelQuotaForCurrentAccount() {
    const uid = String((typeof deps.currentUid === 'function' ? deps.currentUid() : deps.currentUid) || '').trim();
    if (!uid) return { uid: '', models: [], account: null, error: '没有可用账号' };
    let token = '';
    try {
      token = String((typeof deps.readAccountToken === 'function' ? await deps.readAccountToken(uid) : '') || '').trim();
    } catch (error) {
      return { uid, models: [], account: null, error: (error && error.message) || '账号凭据不可读' };
    }
    if (!token) return { uid, models: [], account: null, error: '账号凭据不可用' };
    const stamp = now();
    // 先同步当前账号最近账单：官方积分会晚到修订，本地账单不刷新会把已用积分算小。
    try {
      if (typeof deps.syncCurrentUsage === 'function') await deps.syncCurrentUsage(uid, token);
      else if (typeof deps.refreshBilling === 'function') await deps.refreshBilling(uid, { from: stamp - 2 * MODEL_QUOTA_PERIOD_MS, token });
    } catch (_) {}
    const catalog = await loadModelQuotaCatalog(uid, token).catch(() => ({ lines: [], models: [] }));
    const progressIds = modelQuotaProgressIds(catalog);
    const records = progressIds.length ? await loadModelQuotaProgress(uid, token, progressIds).catch(() => []) : [];
    const day = todayStr();
    const limits = await STORE.listModelRateLimits([uid])
      .then((all) => (all && all[uid]) || [])
      .catch(() => []);
    const usage = await STORE.listModelUsage(uid, day).catch(() => ({}));
    const usedByKey = new Map();
    for (const name of Object.keys(usage)) {
      const key = modelQuotaMatchKey(name);
      const item = usage[name];
      if (!key || !item) continue;
      const prev = usedByKey.get(key) || { used: 0, count: 0 };
      usedByKey.set(key, { used: prev.used + item.used, count: prev.count + item.count });
    }
    const dayTokensByKey = await modelQuotaDayTokenTotals(uid, day);
    const stored = await STORE.listModelQuotaEstimates(uid).catch(() => ({}));
    const cycles = STORE.listModelQuotaCycles
      ? await STORE.listModelQuotaCycles(uid).catch(() => ({}))
      : {};
    const estimateByKey = new Map();
    for (const modelId of Object.keys(stored)) {
      const keys = modelQuotaKeysFor(catalog.models, modelId);
      const value = Object.assign({ uid, modelId }, stored[modelId]);
      for (const key of keys) estimateByKey.set(key, value);
    }
    let sharedEstimatesPromise = null;
    const sharedEstimates = () => {
      if (!sharedEstimatesPromise) {
        sharedEstimatesPromise = (async () => {
          const shared = new Map();
          const allEstimates = await STORE.listAllModelQuotaEstimates().catch(() => ({}));
          for (const otherUid of Object.keys(allEstimates || {})) {
            if (otherUid === uid) continue;
            const modelsForAccount = allEstimates[otherUid] || {};
            for (const modelId of Object.keys(modelsForAccount)) {
              const value = Object.assign({ uid: otherUid, modelId }, modelsForAccount[modelId]);
              for (const key of modelQuotaKeysFor(catalog.models, modelId)) {
                const prev = shared.get(key);
                if (!prev || Number(value.windowEnd) > Number(prev.windowEnd)) shared.set(key, value);
              }
            }
          }
          return shared;
        })();
      }
      return sharedEstimatesPromise;
    };
    const windowTotals = new Map();
    const totalsForUid = async (ownerUid, window) => {
      const id = ownerUid + '|' + window.start + ':' + window.end;
      if (!windowTotals.has(id)) {
        windowTotals.set(id, await STORE.listModelCreditTotals(ownerUid, window.start, window.end).catch(() => ({})));
      }
      return windowTotals.get(id);
    };
    const totalsFor = (window) => totalsForUid(uid, window);
    const windowTokenTotals = new Map();
    const tokenTotalsForUid = async (ownerUid, window) => {
      const id = ownerUid + '|' + window.start + '|' + window.end;
      if (!windowTokenTotals.has(id)) {
        try { windowTokenTotals.set(id, await modelQuotaWindowTokenTotals(ownerUid, window)); }
        catch (_) { windowTokenTotals.set(id, {}); }
      }
      return windowTokenTotals.get(id);
    };
    const tokenTotalsFor = (window) => tokenTotalsForUid(uid, window);
    // 用量限制（6000）= 这份额度真的用完了，用触发前 24 小时的消耗当额度估值。
    for (const limit of limits) {
      if (!limit || Number(limit.reasonCode) !== MODEL_QUOTA_EXHAUST_REASON) continue;
      const window = modelQuotaEstimateWindow(limit.observedAt, limit.resetAt);
      if (!window) continue;
      const key = modelQuotaMatchKey(limit.modelId);
      if (!key) continue;
      const keys = modelQuotaKeysFor(catalog.models, limit.modelId);
      const prev = estimateByKey.get(key);
      if (prev && Number(prev.windowEnd) > window.end) continue;
      const estimate = await saveModelQuotaEstimateForLimit({
        uid,
        modelId: limit.modelId,
        observedAt: limit.observedAt,
        resetAt: limit.resetAt,
        catalog,
        stamp,
        totalsFor,
        tokenTotalsFor,
        stored: estimateByKey,
      });
      if (!estimate) continue;
      for (const name of keys) estimateByKey.set(name, estimate);
    }
    const models = [];
    for (const model of catalog.models) {
      const key = modelQuotaMatchKey(model.id);
      const keys = [key].concat((model.aliases || []).map(modelQuotaMatchKey).filter(Boolean));
      const line = catalog.lines.find((item) => modelQuotaMatchKey(item.freeId) === key) || null;
      const record = pickModelQuotaRecordForModel(records, model, line);
      let limit = null;
      for (const item of limits) {
        if (!item || keys.indexOf(modelQuotaMatchKey(item.modelId)) === -1) continue;
        if (!limit) { limit = item; continue; }
        const itemExhausted = Number(item.reasonCode) === MODEL_QUOTA_EXHAUST_REASON;
        const limitExhausted = Number(limit.reasonCode) === MODEL_QUOTA_EXHAUST_REASON;
        if (itemExhausted !== limitExhausted) {
          if (itemExhausted) limit = item;
          continue;
        }
        if ((Number(item.resetAt) || 0) > (Number(limit.resetAt) || 0)) limit = item;
      }
      let used = null;
      for (const name of keys) {
        const item = usedByKey.get(name);
        if (!item) continue;
        used = used || { used: 0, count: 0 };
        used.used += item.used;
        used.count += item.count;
      }
      const ownEstimate = estimateByKey.get(key) || null;
      let estimate = ownEstimate;
      if (!estimate) estimate = (await sharedEstimates()).get(key) || null;
      if (estimate) {
        const ownerUid = String(estimate.uid || uid);
        if (ownerUid !== uid && typeof deps.refreshBilling === 'function') {
          try {
            await deps.refreshBilling(ownerUid, {
              from: Number(estimate.windowStart) > 0 ? Number(estimate.windowStart) : stamp - MODEL_QUOTA_PERIOD_MS,
            });
          } catch (_) {}
        }
        const windowStart = Number(estimate.windowStart);
        const windowEnd = Number(estimate.windowEnd);
        const ownerKeys = modelQuotaKeysFor(catalog.models, estimate.modelId);
        if (ownerKeys.indexOf(modelQuotaMatchKey(estimate.modelId)) === -1) ownerKeys.push(modelQuotaMatchKey(estimate.modelId));
        if (estimate.modelId && windowStart > 0 && windowEnd > windowStart) {
          const latestCredit = modelQuotaSumKeys(
            await totalsForUid(ownerUid, { start: windowStart, end: windowEnd }),
            ownerKeys
          );
          if (latestCredit > Number(estimate.quotaCredit) + 0.005) {
            estimate.quotaCredit = latestCredit;
            if (STORE.saveModelQuotaEstimate) {
              try {
                await STORE.saveModelQuotaEstimate({
                  uid: ownerUid,
                  modelId: estimate.modelId,
                  quotaCredit: estimate.quotaCredit,
                  quotaTokens: Number(estimate.quotaTokens) || 0,
                  tokensMetric: Number(estimate.tokensMetric) || 0,
                  windowStart,
                  windowEnd,
                  resetAt: Number(estimate.resetAt) > 0 ? Number(estimate.resetAt) : null,
                  updatedAt: stamp,
                });
              } catch (error) {
                log(`[quota] 更新借用额度估值失败: model=${estimate.modelId} ${String(error && error.message || error).slice(0, 160)}`);
              }
            }
          }
        }
      }
      if (estimate) estimate = await backfillModelQuotaTokens(estimate, keys, stamp, tokenTotalsForUid);
      if (estimate && !(Number(estimate.quotaCredit) > 0 || Number(estimate.quotaTokens) > 0)) estimate = null;
      let estimatePercent = null;
      let estimateUsed = 0;
      let estimateUsedTokens = null;
      let estimateResetAt = 0;
      if (estimate) {
        let anchor = 0;
        if (ownEstimate) {
          anchor = Number(ownEstimate.resetAt) > 0
            ? Number(ownEstimate.resetAt)
            : Number(ownEstimate.windowEnd) + MODEL_QUOTA_PERIOD_MS;
        } else if (limit && Number(limit.reasonCode) === MODEL_QUOTA_EXHAUST_REASON && Number(limit.resetAt) > 0) {
          anchor = Number(limit.resetAt);
        } else {
          const cycle = cycles[model.id];
          const prevAnchor = cycle && Number(cycle.anchorAt) > 0 ? Number(cycle.anchorAt) : 0;
          anchor = await modelQuotaCycleAnchor(uid, keys, prevAnchor, stamp);
          if (!(anchor > 0)) anchor = stamp;
          if (anchor !== prevAnchor) {
            cycles[model.id] = { anchorAt: anchor };
            if (STORE.saveModelQuotaCycle) {
              await STORE.saveModelQuotaCycle({ uid, modelId: model.id, anchorAt: anchor }).catch(() => {});
            }
          }
        }
        if (!(anchor > 0)) {
          anchor = stamp;
          if (!cycles[model.id]) {
            cycles[model.id] = { anchorAt: anchor };
            if (STORE.saveModelQuotaCycle) {
              await STORE.saveModelQuotaCycle({ uid, modelId: model.id, anchorAt: anchor }).catch(() => {});
            }
          }
        }
        const period = modelQuotaEstimatePeriod(anchor, stamp);
        if (period && period.waiting) {
          estimatePercent = 0;
          estimateUsed = estimate.quotaCredit;
          estimateResetAt = period.end;
        } else if (period) {
          const periodWindow = { start: period.start, end: Math.min(period.end, stamp) };
          estimateUsed = modelQuotaSumKeys(await totalsFor(periodWindow), keys);
          estimatePercent = modelQuotaEstimatePercent(estimate.quotaCredit, estimateUsed);
          // 免费模型账单积分恒为 0，积分口径算不出百分比；有 token 额度时按本账号
          // 同周期 token 消耗折算剩余比例。
          if (estimatePercent === null && Number(estimate.quotaTokens) > 0) {
            estimateUsedTokens = modelQuotaSumKeys(await tokenTotalsForUid(uid, periodWindow), keys);
            estimatePercent = modelQuotaEstimatePercent(estimate.quotaTokens, estimateUsedTokens);
          }
          estimateResetAt = period.end;
        } else {
          estimatePercent = 0;
          estimateUsed = estimate.quotaCredit;
          estimateResetAt = anchor + MODEL_QUOTA_PERIOD_MS;
        }
      }
      models.push({
        id: model.id,
        name: model.name,
        freeId: line ? line.freeId : '',
        paidId: line ? line.paidId : '',
        creditRate: model.creditRate,
        descriptionZh: model.descriptionZh || '',
        descriptionEn: model.descriptionEn || '',
        badges: Array.isArray(model.badges) ? model.badges : [],
        promotions: Array.isArray(model.promotions) ? model.promotions : [],
        remainPercent: record ? record.remainPercent : null,
        resetAt: record ? record.resetAt : 0,
        status: record ? record.status : '',
        todayCredits: used ? Math.round(used.used * 100) / 100 : 0,
        todayCalls: used ? used.count : 0,
        dayTokens: Math.round(dayTokensByKey.get(key) || 0),
        limitResetAt: limit && Number(limit.resetAt) > 0 ? Number(limit.resetAt) : 0,
        limitReason: limit && Number(limit.reasonCode) ? Number(limit.reasonCode) : 0,
        estimateQuota: estimate ? estimate.quotaCredit : null,
        estimateQuotaTokens: estimate && Number(estimate.quotaTokens) > 0 ? Number(estimate.quotaTokens) : null,
        estimateUsed: estimate ? estimateUsed : null,
        estimateUsedTokens: estimate && estimateUsedTokens !== null ? estimateUsedTokens : null,
        estimatePercent: estimate ? estimatePercent : null,
        estimateResetAt: estimate ? estimateResetAt : 0,
        estimateShared: !!(estimate && !ownEstimate),
      });
    }
    // 先能用的，再限流中的，再估得出剩余的，最后按倍率从低到高：关键行不滚动就能看到。
    const rank = (row) => (row.freeId || (row.creditRate === 0 && typeof row.remainPercent === 'number') ? 0 : (row.limitResetAt ? 1 : (row.estimatePercent !== null ? 2 : 3)));
    models.sort((a, b) => {
      const diff = rank(a) - rank(b);
      if (diff) return diff;
      if (rank(a) === 1) return (a.limitResetAt || 0) - (b.limitResetAt || 0);
      if (rank(a) === 2) {
        const pa = a.estimatePercent === null ? Infinity : a.estimatePercent;
        const pb = b.estimatePercent === null ? Infinity : b.estimatePercent;
        if (pa !== pb) return pa - pb;
      }
      if (rank(a) === 3) {
        const ra = a.creditRate === null ? Infinity : a.creditRate;
        const rb = b.creditRate === null ? Infinity : b.creditRate;
        if (ra !== rb) return ra - rb;
      }
      return a.name.localeCompare(b.name);
    });
    const cachedCredit = (typeof deps.getCachedAccount === 'function' ? deps.getCachedAccount(uid) : null) || {};
    const account = (typeof deps.currentAccount === 'function' ? deps.currentAccount() : null) || { uid };
    const daily = typeof deps.listDailyUsage === 'function'
      ? await deps.listDailyUsage([account], day).then((all) => (all && all[uid]) || null).catch(() => null)
      : null;
    return {
      uid,
      models,
      account: {
        credits: typeof cachedCredit.credits === 'number' ? cachedCredit.credits : null,
        unlimited: cachedCredit.creditUnlimited === true,
        creditsStale: cachedCredit.creditsStale === true,
        todayCredits: daily ? daily.used : null,
        todayCalls: daily ? daily.count : null,
      },
      error: '',
    };
  }

  return {
    resolve: resolveModelQuotaForCurrentAccount,
    saveEstimateForLimit: saveModelQuotaEstimateForLimit,
    modelQuotaWindowTokenTotals,
    resetCaches() {
      modelQuotaCatalogCache = { at: 0, retryAt: 0, key: '', lines: [], models: [] };
      modelQuotaCatalogPending = null;
      modelQuotaProgressCache.clear();
      modelQuotaProgressPending.clear();
      modelQuotaDayTokensCache = { at: 0, uid: '', day: '', byKey: new Map(), pending: null };
      modelQuotaTokenBackfills.clear();
    },
  };
}

module.exports = {
  createModelQuotaService,
  MODEL_QUOTA_EXHAUST_REASON,
  MODEL_QUOTA_TOKEN_METRIC,
  modelQuotaCatalogPaths,
  modelQuotaProgressIds,
  pickModelQuotaRecordForModel,
  normalizeModelQuotaLines,
  normalizeModelQuotaModels,
  normalizeModelQuotaBadges,
  normalizeModelQuotaRecord,
  modelQuotaMatchKey,
  modelQuotaCreditRate,
  modelInfoCleanText,
  modelQuotaEstimateWindow,
  modelQuotaEstimatePeriod,
  modelQuotaEstimatePercent,
  modelQuotaKeysFor,
  modelQuotaSumKeys,
  modelQuotaBillableTokens,
};
