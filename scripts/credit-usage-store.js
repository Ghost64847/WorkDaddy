'use strict';

const fs = require('fs');
const path = require('path');
const { createSessionDb } = require('./session-db.js');

const INSERT_USAGE_SQL = `
  INSERT INTO credit_usage_records
    (profile_id, uid, request_id, request_time, usage_date, credit, model, client, agent_purpose)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(profile_id, uid, request_id) DO UPDATE SET
    request_time = excluded.request_time,
    usage_date = excluded.usage_date,
    credit = excluded.credit,
    model = excluded.model,
    client = excluded.client,
    agent_purpose = excluded.agent_purpose
`;

function validIdentity(value, label) {
  const text = String(value || '').trim();
  if (!text || text.length > 512 || text.includes('\0')) throw new Error(`${label} 无效`);
  return text;
}

function localDayRange(date) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  if (!match) throw new Error('用量日期无效');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const start = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day) {
    throw new Error('用量日期无效');
  }
  const end = new Date(year, month - 1, day + 1, 0, 0, 0, 0);
  return { start: start.getTime(), end: end.getTime() };
}

function validDate(value) {
  const text = String(value || '');
  localDayRange(text);
  return text;
}

function createCreditUsageStore(options = {}) {
  const dbPath = path.resolve(String(options.dbPath || ''));
  const profileId = validIdentity(options.profileId, 'profile id');
  const db = options.adapter || createSessionDb({ dbPath });
  let initPromise = null;

  function initialize() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
      await db.run(`
        CREATE TABLE IF NOT EXISTS credit_usage_records (
          profile_id TEXT NOT NULL,
          uid TEXT NOT NULL,
          request_id TEXT NOT NULL,
          request_time INTEGER NOT NULL,
          usage_date TEXT NOT NULL,
          credit REAL NOT NULL,
          model TEXT NOT NULL DEFAULT '',
          client TEXT NOT NULL DEFAULT '',
          agent_purpose TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (profile_id, uid, request_id)
        )
      `);
      await db.run(`
        CREATE INDEX IF NOT EXISTS idx_credit_usage_uid_date
        ON credit_usage_records (profile_id, uid, usage_date, request_time)
      `);
      // 额度反推与周期锚点都按 24 小时时间窗查单账号账单，没有这个索引会扫全表。
      await db.run(`
        CREATE INDEX IF NOT EXISTS idx_credit_usage_uid_time
        ON credit_usage_records (profile_id, uid, request_time)
      `);
      await db.run(`
        CREATE TABLE IF NOT EXISTS credit_usage_sync_state (
          profile_id TEXT NOT NULL,
          uid TEXT NOT NULL,
          anchor_request_id TEXT,
          last_success_at INTEGER NOT NULL,
          PRIMARY KEY (profile_id, uid)
        )
      `);
      await db.run(`
        CREATE TABLE IF NOT EXISTS credit_history_days (
          profile_id TEXT NOT NULL, uid TEXT NOT NULL, usage_date TEXT NOT NULL,
          synced_at INTEGER NOT NULL, PRIMARY KEY (profile_id, uid, usage_date)
        )
      `);
      await db.run(`
        CREATE TABLE IF NOT EXISTS daily_checkin_records (
          profile_id TEXT NOT NULL,
          uid TEXT NOT NULL,
          checkin_date TEXT NOT NULL,
          checked_at INTEGER NOT NULL,
          response_code INTEGER,
          message TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (profile_id, uid, checkin_date)
        )
      `);
      await db.run(`
        CREATE INDEX IF NOT EXISTS idx_daily_checkin_uid_date
        ON daily_checkin_records (profile_id, uid, checkin_date)
      `);
      await db.run(`
        CREATE TABLE IF NOT EXISTS model_rate_limit_records (
          profile_id TEXT NOT NULL,
          uid TEXT NOT NULL,
          model_id TEXT NOT NULL,
          model_name TEXT NOT NULL DEFAULT '',
          reset_at INTEGER,
          observed_at INTEGER NOT NULL,
          source TEXT NOT NULL DEFAULT '',
          reason_code INTEGER,
          PRIMARY KEY (profile_id, uid, model_id)
        )
      `);
      await db.run(`
        CREATE INDEX IF NOT EXISTS idx_model_rate_limit_uid_reset
        ON model_rate_limit_records (profile_id, uid, reset_at)
      `);
      // 模型额度估算：官方只对免费行给百分比，其余模型撞到用量限制时，把
      // 触发前 24 小时的积分与 token 消耗记成该模型的额度估值，之后按这个值推算剩余。
      await db.run(`
        CREATE TABLE IF NOT EXISTS model_quota_estimates (
          profile_id TEXT NOT NULL,
          uid TEXT NOT NULL,
          model_id TEXT NOT NULL,
          quota_credit REAL NOT NULL,
          quota_tokens REAL NOT NULL DEFAULT 0,
          tokens_metric INTEGER NOT NULL DEFAULT 0,
          window_start INTEGER NOT NULL,
          window_end INTEGER NOT NULL,
          reset_at INTEGER,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (profile_id, uid, model_id)
        )
      `);
      // 旧库补列：估算额度同时记积分与 token 两份。
      const estimateColumns = await db.all('PRAGMA table_info(model_quota_estimates)');
      if (!estimateColumns.some((column) => String(column && column.name) === 'quota_tokens')) {
        await db.run('ALTER TABLE model_quota_estimates ADD COLUMN quota_tokens REAL NOT NULL DEFAULT 0');
      }
      if (!estimateColumns.some((column) => String(column && column.name) === 'tokens_metric')) {
        await db.run('ALTER TABLE model_quota_estimates ADD COLUMN tokens_metric INTEGER NOT NULL DEFAULT 0');
      }
      // 每个账号每个模型自己的 24 小时额度周期锚点。
      await db.run(`
        CREATE TABLE IF NOT EXISTS model_quota_cycles (
          profile_id TEXT NOT NULL,
          uid TEXT NOT NULL,
          model_id TEXT NOT NULL,
          anchor_at INTEGER NOT NULL,
          PRIMARY KEY (profile_id, uid, model_id)
        )
      `);
      try { fs.chmodSync(dbPath, 0o600); } catch (_) {}
    })().catch((error) => {
      initPromise = null;
      throw error;
    });
    return initPromise;
  }

  async function getSyncState(uid) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const rows = await db.all(
      `SELECT anchor_request_id, last_success_at
       FROM credit_usage_sync_state
       WHERE profile_id = ? AND uid = ?
       LIMIT 1`,
      [profileId, accountUid]
    );
    if (!rows.length) return null;
    return {
      anchorRequestId: rows[0].anchor_request_id || '',
      lastSuccessAt: Number(rows[0].last_success_at),
    };
  }

  async function saveRecords(accountUid, records) {
    await initialize();
    const list = Array.isArray(records) ? records : [];
    for (let offset = 0; offset < list.length; offset += 200) {
      const statements = list.slice(offset, offset + 200).map((record) => ({
        sql: INSERT_USAGE_SQL,
        params: [
          profileId,
          accountUid,
          validIdentity(record.requestId, 'request id'),
          Number(record.requestTime),
          String(record.usageDate || ''),
          Number(record.credit),
          String(record.model || ''),
          String(record.client || ''),
          String(record.agentPurpose || ''),
        ],
      }));
      if (statements.length) await db.transaction(statements);
    }
  }

  async function saveHistoryUsage({ uid, records, from, to, syncedAt }) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const start = localDayRange(validDate(from)).start;
    const end = localDayRange(validDate(to)).start;
    if (start > end || end - start > 90 * 86400000) throw new Error('用量日期范围无效');
    if (!Number.isSafeInteger(syncedAt) || syncedAt < 0) throw new Error('同步时间无效');
    await saveRecords(accountUid, records);
    const days = [];
    for (const date = new Date(start); date.getTime() <= end; date.setDate(date.getDate() + 1)) {
      const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
      days.push({ sql: `INSERT INTO credit_history_days (profile_id, uid, usage_date, synced_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(profile_id, uid, usage_date) DO UPDATE SET synced_at = excluded.synced_at`,
        params: [profileId, accountUid, day, syncedAt] });
    }
    await db.transaction(days);
    try { fs.chmodSync(dbPath, 0o600); } catch (_) {}
  }

  async function saveSuccessfulSync({ uid, records, anchorRequestId, syncedAt }) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const timestamp = Number(syncedAt);
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('同步时间无效');
    await saveRecords(accountUid, records);
    await db.run(
      `INSERT INTO credit_usage_sync_state
         (profile_id, uid, anchor_request_id, last_success_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(profile_id, uid) DO UPDATE SET
         anchor_request_id = excluded.anchor_request_id,
         last_success_at = excluded.last_success_at`,
      [profileId, accountUid, anchorRequestId ? validIdentity(anchorRequestId, 'anchor request id') : null, timestamp]
    );
    try { fs.chmodSync(dbPath, 0o600); } catch (_) {}
  }

  async function listDailyUsage(uids, date) {
    await initialize();
    const accountUids = Array.from(new Set((Array.isArray(uids) ? uids : []).map((uid) => validIdentity(uid, 'uid'))));
    if (!accountUids.length) return {};
    const usageDate = String(date || '');
    const dayRange = localDayRange(usageDate);
    const placeholders = accountUids.map(() => '?').join(',');
    const rows = await db.all(
      `SELECT uid, ROUND(SUM(credit), 2) AS used, COUNT(*) AS count
       FROM credit_usage_records
       WHERE profile_id = ? AND usage_date = ? AND uid IN (${placeholders})
       GROUP BY uid`,
      [profileId, usageDate, ...accountUids]
    );
    const result = {};
    for (const row of rows) {
      const count = Number(row.count);
      const used = Number(row.used);
      if (!accountUids.includes(row.uid) || !Number.isFinite(used) || !Number.isSafeInteger(count) || count <= 0) continue;
      result[row.uid] = { date: usageDate, used, count, synced: true };
    }
    const syncedRows = await db.all(
      `SELECT uid
       FROM credit_usage_sync_state
       WHERE profile_id = ? AND uid IN (${placeholders})
         AND last_success_at >= ? AND last_success_at < ?`,
      [profileId, ...accountUids, dayRange.start, dayRange.end]
    );
    for (const row of syncedRows) {
      if (!accountUids.includes(row.uid) || result[row.uid]) continue;
      result[row.uid] = { date: usageDate, used: 0, count: 0, synced: true };
    }
    return result;
  }

  async function dailyUsageForUid(uid, date) {
    const accountUid = validIdentity(uid, 'uid');
    const summaries = await listDailyUsage([accountUid], date);
    return summaries[accountUid] || null;
  }

  async function listDailyUsageRange(uids, fromDate, toDate) {
    await initialize();
    const accountUids = Array.from(new Set((Array.isArray(uids) ? uids : []).map((uid) => validIdentity(uid, 'uid'))));
    if (!accountUids.length) return [];
    const from = validDate(fromDate);
    const to = validDate(toDate);
    if (from > to) throw new Error('用量日期范围无效');
    const placeholders = accountUids.map(() => '?').join(',');
    const rows = await db.all(
      `SELECT uid, usage_date AS date, ROUND(SUM(credit), 2) AS used, COUNT(*) AS count
       FROM credit_usage_records
       WHERE profile_id = ? AND usage_date >= ? AND usage_date <= ? AND uid IN (${placeholders})
       GROUP BY uid, usage_date ORDER BY usage_date ASC, uid ASC`,
      [profileId, from, to, ...accountUids]
    );
    const result = new Map(rows.map(row => [row.uid + ':' + row.date,
      { uid: String(row.uid), date: String(row.date), used: Number(row.used) || 0, count: Number(row.count) || 0, cached: true, complete: false }]));
    const coverage = await db.all(`SELECT uid, usage_date, synced_at FROM credit_history_days
      WHERE profile_id = ? AND usage_date >= ? AND usage_date <= ? AND uid IN (${placeholders})`,
      [profileId, from, to, ...accountUids]);
    for (const row of coverage) {
      const key = row.uid + ':' + row.usage_date;
      const item = result.get(key) || { uid: row.uid, date: row.usage_date, used: 0, count: 0, cached: true };
      item.complete = true; item.syncedAt = Number(row.synced_at);
      result.set(key, item);
    }
    return Array.from(result.values()).sort((a, b) => a.date.localeCompare(b.date) || a.uid.localeCompare(b.uid));
  }

  async function getDailyCheckin(uid, date) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const checkinDate = validDate(date);
    const rows = await db.all(
      `SELECT checkin_date, checked_at, response_code, message
       FROM daily_checkin_records
       WHERE profile_id = ? AND uid = ? AND checkin_date = ?
       LIMIT 1`,
      [profileId, accountUid, checkinDate]
    );
    if (!rows.length) return null;
    return {
      date: rows[0].checkin_date,
      ok: true,
      already: Number(rows[0].response_code) === 10001,
      code: rows[0].response_code === null ? null : Number(rows[0].response_code),
      message: String(rows[0].message || ''),
      at: Number(rows[0].checked_at),
      verified: true,
    };
  }

  async function listDailyCheckins(uids, date) {
    await initialize();
    const accountUids = Array.from(new Set((Array.isArray(uids) ? uids : []).map((uid) => validIdentity(uid, 'uid'))));
    const checkinDate = validDate(date);
    if (!accountUids.length) return {};
    const placeholders = accountUids.map(() => '?').join(',');
    const rows = await db.all(
      `SELECT uid, checkin_date, checked_at, response_code, message
       FROM daily_checkin_records
       WHERE profile_id = ? AND checkin_date = ? AND uid IN (${placeholders})`,
      [profileId, checkinDate, ...accountUids]
    );
    const result = {};
    for (const row of rows) {
      if (!accountUids.includes(row.uid)) continue;
      result[row.uid] = {
        date: row.checkin_date,
        ok: true,
        already: Number(row.response_code) === 10001,
        code: row.response_code === null ? null : Number(row.response_code),
        message: String(row.message || ''),
        at: Number(row.checked_at),
        verified: true,
      };
    }
    return result;
  }

  async function saveDailyCheckin({ uid, date, checkedAt, code, message }) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const checkinDate = validDate(date);
    const timestamp = Number(checkedAt);
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('签到时间无效');
    const responseCode = code === null || code === undefined ? null : Number(code);
    if (responseCode !== null && !Number.isSafeInteger(responseCode)) throw new Error('签到响应 code 无效');
    await db.run(
      `INSERT INTO daily_checkin_records
         (profile_id, uid, checkin_date, checked_at, response_code, message)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(profile_id, uid, checkin_date) DO UPDATE SET
         checked_at = excluded.checked_at,
         response_code = excluded.response_code,
         message = excluded.message`,
      [profileId, accountUid, checkinDate, timestamp, responseCode, String(message || '')]
    );
    try { fs.chmodSync(dbPath, 0o600); } catch (_) {}
  }

  async function saveModelRateLimit({ uid, modelId, modelName, resetAt, observedAt, source, reasonCode }) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const id = validIdentity(modelId, 'model id');
    const name = String(modelName || '').slice(0, 256);
    const observed = Number(observedAt);
    if (!Number.isSafeInteger(observed) || observed < 0) throw new Error('限流观察时间无效');
    let reset = resetAt === null || resetAt === undefined || resetAt === '' ? null : Number(resetAt);
    if (reset !== null && (!Number.isSafeInteger(reset) || reset < 0)) throw new Error('限流解封时间无效');
    const reason = reasonCode === null || reasonCode === undefined ? null : Number(reasonCode);
    if (reason !== null && !Number.isSafeInteger(reason)) throw new Error('限流 code 无效');
    if (reason !== 6000 && reason !== 6004) throw new Error('不支持的模型限制 code');
    await db.run(
      `INSERT INTO model_rate_limit_records
         (profile_id, uid, model_id, model_name, reset_at, observed_at, source, reason_code)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(profile_id, uid, model_id) DO UPDATE SET
         model_name = excluded.model_name,
         reset_at = excluded.reset_at,
         observed_at = excluded.observed_at,
         source = excluded.source,
         reason_code = excluded.reason_code`,
      [profileId, accountUid, id, name, reset, observed, String(source || '').slice(0, 80), reason]
    );
    try { fs.chmodSync(dbPath, 0o600); } catch (_) {}
  }

  async function hasModelRateLimitElsewhere({ uid, modelId, resetAt, reasonCode, now }) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const id = validIdentity(modelId, 'model id');
    const reset = Number(resetAt);
    if (!Number.isSafeInteger(reset) || reset < 0) throw new Error('限流解封时间无效');
    const reason = reasonCode === null || reasonCode === undefined ? 6004 : Number(reasonCode);
    if (reason !== 6000 && reason !== 6004) throw new Error('限流 code 无效');
    const timestamp = Number(now === undefined ? Date.now() : now);
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('限流查询时间无效');
    const rows = await db.all(
      `SELECT 1
       FROM model_rate_limit_records
       WHERE profile_id = ? AND uid <> ? AND model_id = ? AND reset_at = ? AND reason_code = ? AND reset_at > ?
       LIMIT 1`,
      [profileId, accountUid, id, reset, reason, timestamp]
    );
    return rows.length > 0;
  }

  async function listModelRateLimits(uids, now) {
    await initialize();
    const accountUids = Array.from(new Set((Array.isArray(uids) ? uids : []).map((uid) => validIdentity(uid, 'uid'))));
    if (!accountUids.length) return {};
    const timestamp = Number(now === undefined ? Date.now() : now);
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('限流查询时间无效');
    const placeholders = accountUids.map(() => '?').join(',');
    await db.run(
      `DELETE FROM model_rate_limit_records
       WHERE profile_id = ? AND reset_at IS NOT NULL AND reset_at <= ? AND uid IN (${placeholders})`,
      [profileId, timestamp, ...accountUids]
    );
    const rows = await db.all(
      `SELECT uid, model_id, model_name, reset_at, observed_at, source, reason_code
       FROM model_rate_limit_records
       WHERE profile_id = ? AND uid IN (${placeholders})
       ORDER BY uid ASC, observed_at DESC, model_id ASC`,
      [profileId, ...accountUids]
    );
    const result = {};
    for (const row of rows) {
      if (!accountUids.includes(row.uid)) continue;
      if (!result[row.uid]) result[row.uid] = [];
      result[row.uid].push({
        modelId: String(row.model_id), modelName: String(row.model_name || ''),
        resetAt: row.reset_at === null ? null : Number(row.reset_at),
        observedAt: Number(row.observed_at), source: String(row.source || ''),
        reasonCode: row.reason_code === null ? null : Number(row.reason_code),
      });
    }
    return result;
  }


  async function listModelUsage(uid, date) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const usageDate = validDate(date);
    const rows = await db.all(
      `SELECT model, ROUND(SUM(credit), 2) AS used, COUNT(*) AS count
       FROM credit_usage_records
       WHERE profile_id = ? AND uid = ? AND usage_date = ? AND model <> ''
       GROUP BY model ORDER BY used DESC`,
      [profileId, accountUid, usageDate]
    );
    const result = {};
    for (const row of rows) {
      const used = Number(row.used);
      const count = Number(row.count);
      const model = String(row.model || '');
      if (!model || !Number.isFinite(used) || !Number.isSafeInteger(count) || count <= 0) continue;
      result[model] = { used, count };
    }
    return result;
  }

  // 任意时间窗的模型维度消耗：额度反推用「触发限额前 24 小时」，剩余量用
  // 「本周期开始到现在」，两者都按毫秒时间戳取区间，不依赖 usage_date 的本地日界。
  async function listModelCreditTotals(uid, from, to) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const start = Number(from);
    const end = Number(to);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
      throw new Error('用量时间范围无效');
    }
    const rows = await db.all(
      `SELECT model, ROUND(SUM(credit), 2) AS used, COUNT(*) AS count
       FROM credit_usage_records
       WHERE profile_id = ? AND uid = ? AND model <> '' AND request_time >= ? AND request_time < ?
       GROUP BY model`,
      [profileId, accountUid, start, end]
    );
    const result = {};
    for (const row of rows) {
      const used = Number(row.used);
      const count = Number(row.count);
      const model = String(row.model || '');
      if (!model || !Number.isFinite(used) || !Number.isSafeInteger(count) || count <= 0) continue;
      result[model] = { used, count };
    }
    return result;
  }

  // 额度周期锚点要看到当前 24 小时里这个账号最早一笔有效消耗。
  async function listModelCreditSamples(uid, from, to) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const start = Number(from);
    const end = Number(to);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
      throw new Error('用量时间范围无效');
    }
    const rows = await db.all(
      `SELECT model, request_time
       FROM credit_usage_records
       WHERE profile_id = ? AND uid = ? AND model <> '' AND credit > 0
         AND request_time >= ? AND request_time < ?
       ORDER BY request_time ASC`,
      [profileId, accountUid, start, end]
    );
    const result = [];
    for (const row of rows) {
      const model = String(row.model || '');
      const requestTime = Number(row.request_time);
      if (!model || !Number.isSafeInteger(requestTime) || requestTime <= 0) continue;
      result.push({ model, requestTime });
    }
    return result;
  }

  async function saveModelQuotaEstimate({ uid, modelId, quotaCredit, quotaTokens, tokensMetric, windowStart, windowEnd, resetAt, updatedAt }) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const id = validIdentity(modelId, 'model id');
    const quota = Number(quotaCredit);
    const rawTokens = quotaTokens === undefined || quotaTokens === null ? 0 : Number(quotaTokens);
    const metric = tokensMetric === undefined || tokensMetric === null ? 0 : Number(tokensMetric);
    const start = Number(windowStart);
    const end = Number(windowEnd);
    const reset = resetAt === null || resetAt === undefined ? null : Number(resetAt);
    const at = Number(updatedAt === undefined ? Date.now() : updatedAt);
    if (!Number.isFinite(quota) || quota < 0) throw new Error('估算额度无效');
    if (!Number.isFinite(rawTokens) || rawTokens < 0) throw new Error('估算 token 额度无效');
    if (quota === 0 && !(rawTokens > 0)) throw new Error('估算额度无效');
    if (!Number.isSafeInteger(metric) || metric < 0) throw new Error('估算 token 口径无效');
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) throw new Error('估算时间范围无效');
    if (reset !== null && (!Number.isSafeInteger(reset) || reset < 0)) throw new Error('估算重置时间无效');
    if (!Number.isSafeInteger(at) || at < 0) throw new Error('估算时间无效');
    await db.run(
      `INSERT INTO model_quota_estimates
         (profile_id, uid, model_id, quota_credit, quota_tokens, tokens_metric, window_start, window_end, reset_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(profile_id, uid, model_id) DO UPDATE SET
         quota_credit = CASE
           WHEN excluded.window_end > model_quota_estimates.window_end THEN excluded.quota_credit
           WHEN excluded.window_end = model_quota_estimates.window_end AND excluded.quota_credit > model_quota_estimates.quota_credit THEN excluded.quota_credit
           ELSE model_quota_estimates.quota_credit END,
         quota_tokens = CASE
           WHEN excluded.window_end > model_quota_estimates.window_end THEN excluded.quota_tokens
           WHEN excluded.window_end = model_quota_estimates.window_end AND excluded.tokens_metric > model_quota_estimates.tokens_metric THEN excluded.quota_tokens
           WHEN excluded.window_end = model_quota_estimates.window_end AND excluded.tokens_metric = model_quota_estimates.tokens_metric AND excluded.quota_tokens > model_quota_estimates.quota_tokens THEN excluded.quota_tokens
           ELSE model_quota_estimates.quota_tokens END,
         tokens_metric = CASE
           WHEN excluded.window_end > model_quota_estimates.window_end THEN excluded.tokens_metric
           WHEN excluded.window_end = model_quota_estimates.window_end THEN MAX(model_quota_estimates.tokens_metric, excluded.tokens_metric)
           ELSE model_quota_estimates.tokens_metric END,
         window_start = CASE WHEN excluded.window_end >= model_quota_estimates.window_end THEN excluded.window_start ELSE model_quota_estimates.window_start END,
         window_end = MAX(model_quota_estimates.window_end, excluded.window_end),
         reset_at = CASE WHEN excluded.window_end >= model_quota_estimates.window_end THEN excluded.reset_at ELSE model_quota_estimates.reset_at END,
         updated_at = MAX(model_quota_estimates.updated_at, excluded.updated_at)`,
      [profileId, accountUid, id, quota, rawTokens, metric, start, end, reset, at]
    );
    try { fs.chmodSync(dbPath, 0o600); } catch (_) {}
  }

  async function listModelQuotaEstimates(uid) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const rows = await db.all(
      `SELECT model_id, quota_credit, quota_tokens, tokens_metric, window_start, window_end, reset_at, updated_at
       FROM model_quota_estimates
       WHERE profile_id = ? AND uid = ?`,
      [profileId, accountUid]
    );
    const result = {};
    for (const row of rows) {
      const model = String(row.model_id || '');
      const quota = Number(row.quota_credit);
      const tokens = Number(row.quota_tokens);
      if (!model || !Number.isFinite(quota) || quota < 0) continue;
      if (quota === 0 && !(Number.isFinite(tokens) && tokens > 0)) continue;
      result[model] = {
        quotaCredit: quota,
        quotaTokens: Number.isFinite(tokens) && tokens > 0 ? tokens : 0,
        tokensMetric: Number(row.tokens_metric) || 0,
        windowStart: Number(row.window_start),
        windowEnd: Number(row.window_end),
        resetAt: row.reset_at === null ? 0 : Number(row.reset_at),
        updatedAt: Number(row.updated_at),
      };
    }
    return result;
  }

  async function listAllModelQuotaEstimates() {
    await initialize();
    const rows = await db.all(
      `SELECT uid, model_id, quota_credit, quota_tokens, tokens_metric, window_start, window_end, reset_at, updated_at
       FROM model_quota_estimates
       WHERE profile_id = ?`,
      [profileId]
    );
    const result = {};
    for (const row of rows) {
      const uid = String(row.uid || '');
      const model = String(row.model_id || '');
      const quota = Number(row.quota_credit);
      const tokens = Number(row.quota_tokens);
      if (!uid || !model || !Number.isFinite(quota) || quota < 0) continue;
      if (quota === 0 && !(Number.isFinite(tokens) && tokens > 0)) continue;
      if (!result[uid]) result[uid] = {};
      result[uid][model] = {
        quotaCredit: quota,
        quotaTokens: Number.isFinite(tokens) && tokens > 0 ? tokens : 0,
        tokensMetric: Number(row.tokens_metric) || 0,
        windowStart: Number(row.window_start),
        windowEnd: Number(row.window_end),
        resetAt: row.reset_at === null ? 0 : Number(row.reset_at),
        updatedAt: Number(row.updated_at),
      };
    }
    return result;
  }

  async function saveModelQuotaCycle({ uid, modelId, anchorAt }) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const id = validIdentity(modelId, 'model id');
    const anchor = Number(anchorAt);
    if (!Number.isSafeInteger(anchor) || anchor < 0) throw new Error('周期锚点无效');
    await db.run(
      `INSERT INTO model_quota_cycles (profile_id, uid, model_id, anchor_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(profile_id, uid, model_id) DO UPDATE SET
         anchor_at = MIN(model_quota_cycles.anchor_at, excluded.anchor_at)`,
      [profileId, accountUid, id, anchor]
    );
    try { fs.chmodSync(dbPath, 0o600); } catch (_) {}
  }

  async function listModelQuotaCycles(uid) {
    await initialize();
    const accountUid = validIdentity(uid, 'uid');
    const rows = await db.all(
      `SELECT model_id, anchor_at FROM model_quota_cycles WHERE profile_id = ? AND uid = ?`,
      [profileId, accountUid]
    );
    const result = {};
    for (const row of rows) {
      const model = String(row.model_id || '');
      const anchor = Number(row.anchor_at);
      if (!model || !Number.isSafeInteger(anchor) || anchor <= 0) continue;
      result[model] = { anchorAt: anchor };
    }
    return result;
  }

  return {
    dailyUsageForUid,
    listDailyUsageRange,
    listModelUsage,
    listModelCreditTotals,
    listModelCreditSamples,
    saveModelQuotaEstimate,
    listModelQuotaEstimates,
    listAllModelQuotaEstimates,
    saveModelQuotaCycle,
    listModelQuotaCycles,
    getDailyCheckin,
    listDailyCheckins,
    getSyncState,
    initialize,
    listDailyUsage,
    saveRecords,
    saveSuccessfulSync,
    saveHistoryUsage,
    saveDailyCheckin,
    saveModelRateLimit,
    hasModelRateLimitElsewhere,
    listModelRateLimits,
  };
}

module.exports = { createCreditUsageStore };
