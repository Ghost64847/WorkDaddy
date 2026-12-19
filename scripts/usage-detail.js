'use strict';

/**
 * 用量明细：把 transcript 的 token 与 session_usage 的积分按轮次关联起来。
 *
 * 两层模型：
 *   调用级 call —— 每条带 usage 的 jsonl 记录 = 一次真实模型调用，累加计费口径
 *   轮次级 turn —— 同一 providerData.conversationRequestId 下的全部调用。
 *                  credit_json 的积分记在这一级（一轮 = 用户发一次消息）
 *
 * 关联键是 providerData.conversationRequestId，不是 messageId：
 * 同一个请求会拆成 reasoning / message / function_call 多条记录，
 * 只有带 usage 的那条有 token，积分则按轮次写在 session_usage.credit_json 里。
 *
 * 口径：input_tokens 已包含 cache_read_input_tokens（OpenAI 风格），
 *       命中率 = cacheRead / input。cache_write_* 在当前客户端恒为 0，不对外暴露。
 */

const fs = require('fs');
const path = require('path');
const { createHash } = require('node:crypto');

const CACHE_VERSION = 1;
const MAX_CACHE_DAYS = 90;
const DAY_MS = 86400000;

const TOKEN_FIELDS = {
  input: ['input_tokens', 'prompt_tokens', 'inputTokens', 'promptTokens'],
  output: ['output_tokens', 'completion_tokens', 'outputTokens', 'completionTokens'],
  cacheRead: ['cache_read_input_tokens', 'cache_read_tokens', 'cacheReadTokens', 'cached_tokens', 'cacheTokens'],
  cacheWrite: ['cache_write_input_tokens', 'cache_write_tokens', 'prompt_cache_write_tokens', 'cacheWriteTokens'],
};

function numberField(source, fields) {
  for (const field of fields) {
    const parsed = Number(source && source[field]);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return 0;
}

function textOf(value) {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object') {
    for (const key of ['name', 'modelName', 'id', 'modelId', 'slug']) {
      if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim();
    }
  }
  return '';
}

function modelOf(record, usage) {
  return textOf(record.message && record.message.model)
    || textOf(record.providerData && (record.providerData.model || record.providerData.requestModelId))
    || textOf(record.model)
    || textOf(usage && usage.model)
    || '';
}

function requestIdOf(record) {
  const id = record.providerData && record.providerData.conversationRequestId;
  return typeof id === 'string' && /^[0-9a-f]{32}$/i.test(id) ? id.toLowerCase() : '';
}

// 会话 transcript 在 <dataRoot>/projects 下。直接扫整个 dataRoot 会连带扫到
// 缓存、日志等上千个无关目录（实测 5.2s vs 71ms），必须先收敛到 projects。
function sessionRoot(dataRoot) {
  const projects = path.join(dataRoot, 'projects');
  try {
    if (fs.statSync(projects).isDirectory()) return projects;
  } catch (_) { /* 旧版本可能没有 projects 目录 */ }
  return dataRoot;
}

function walkJsonl(root, limit = 20000) {
  const out = [];
  const stack = [root];
  while (stack.length && out.length < limit) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
      if (out.length >= limit) break;
    }
  }
  return out;
}

// 会话被复制或跨账号迁移后，同一轮的积分会出现在多行 session_usage 里且数值相同。
// 必须按最大值去重，累加会把积分算成 2~3 倍。
function loadDb(dbPath) {
  const meta = { sessions: new Map(), credits: new Map(), context: new Map(),
    creditRows: 0, creditDuplicates: 0, available: false, error: '' };
  if (!dbPath || !fs.existsSync(dbPath)) return meta;
  let db;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true });
    meta.available = true;
    for (const row of db.prepare('SELECT id, user_id, title, custom_title, context_window FROM sessions').all()) {
      meta.sessions.set(String(row.id), {
        account: String(row.user_id || ''),
        title: String(row.custom_title || row.title || ''),
        contextWindow: Number(row.context_window) || 0,
      });
    }
    for (const row of db.prepare('SELECT session_id, used, size, credit_json FROM session_usage').all()) {
      const sessionId = String(row.session_id || '');
      meta.context.set(sessionId, { used: Number(row.used) || 0, size: Number(row.size) || 0 });
      let credits;
      try { credits = JSON.parse(row.credit_json || '{}'); } catch (_) { continue; }
      if (!credits || typeof credits !== 'object') continue;
      for (const [requestId, credit] of Object.entries(credits)) {
        const value = Number(credit);
        if (!Number.isFinite(value) || value < 0) continue;
        const key = requestId.toLowerCase();
        const previous = meta.credits.get(key);
        meta.creditRows++;
        if (previous) meta.creditDuplicates++;
        meta.credits.set(key, { credit: previous ? Math.max(previous.credit, value) : value, sessionId });
      }
    }
  } catch (error) {
    meta.error = error.message;
  } finally {
    try { db && db.close(); } catch (_) { /* ignore */ }
  }
  return meta;
}

function parseFile(file, root, options) {
  const relative = path.relative(root, file).split(path.sep).join('/');
  const sessionId = path.basename(file, '.jsonl');
  const calls = [];
  const stats = { lines: 0, usageRows: 0, badJson: 0, cacheFieldMissing: 0, cacheOverInput: 0 };
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return { relative, calls, stats }; }
  const occurrences = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.charCodeAt(0) !== 123) continue;
    stats.lines++;
    // 不含 "usage" 字段的行不可能产出调用记录，跳过昂贵的 JSON.parse。
    if (line.indexOf('"usage"') === -1) continue;
    let record;
    try { record = JSON.parse(line); } catch (_) { stats.badJson++; continue; }
    if (!record || typeof record !== 'object' || record.isSnapshotUpdate) continue;
    const usage = (record.message && record.message.usage) || (record.providerData && record.providerData.usage);
    if (!usage || typeof usage !== 'object') continue;
    stats.usageRows++;

    const input = numberField(usage, TOKEN_FIELDS.input);
    const output = numberField(usage, TOKEN_FIELDS.output);
    const cacheRead = numberField(usage, TOKEN_FIELDS.cacheRead);
    const cacheWrite = numberField(usage, TOKEN_FIELDS.cacheWrite);
    if (!(input || output || cacheRead || cacheWrite)) continue;
    if (usage.cache_read_input_tokens === undefined) stats.cacheFieldMissing++;
    if (cacheRead > input) stats.cacheOverInput++;

    const digest = createHash('sha256').update(line).digest('hex');
    const occurrence = (occurrences.get(digest) || 0) + 1;
    occurrences.set(digest, occurrence);

    calls.push({
      key: digest + ':' + occurrence,
      sessionId,
      requestId: requestIdOf(record),
      model: modelOf(record, usage),
      timestamp: Number(record.timestamp || record.created_at || record.createdAt || 0) || 0,
      input, output, cacheRead, cacheWrite,
    });
  }
  return { relative, calls, stats };
}

// 缓存文件可达数百 MB：按 mtime/size 记住最近一次解析结果，避免每次请求都同步
// 重读并 JSON.parse 整个缓存（实测 234MB：读 0.5s + 解析 0.75s，期间阻塞事件循环）。
let cacheMemo = { file: '', mtimeMs: 0, size: 0, data: null };

function readCache(file) {
  if (!file) return null;
  try {
    const st = fs.statSync(file);
    if (cacheMemo.file === file && cacheMemo.mtimeMs === st.mtimeMs && cacheMemo.size === st.size && cacheMemo.data) {
      return cacheMemo.data;
    }
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || data.version !== CACHE_VERSION || !data.files) return null;
    cacheMemo = { file, mtimeMs: st.mtimeMs, size: st.size, data };
    return data;
  } catch (_) { return null; }
}

function writeCache(file, data) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = file + '.tmp-' + process.pid;
    fs.writeFileSync(temp, JSON.stringify(data), 'utf8');
    fs.renameSync(temp, file);
    try {
      const st = fs.statSync(file);
      cacheMemo = { file, mtimeMs: st.mtimeMs, size: st.size, data };
    } catch (_) {}
  } catch (_) { /* 缓存写失败不影响查询 */ }
}

/**
 * 扫描并聚合。返回 { calls, turns, meta, diagnostics }。
 * options: { dataRoot, dbPath, cacheFile, now, maxFiles }
 */
function scanUsage(options = {}) {
  const dataRoot = options.dataRoot;
  if (!dataRoot) throw new Error('缺少数据目录');
  const now = Number(options.now) || Date.now();
  const root = sessionRoot(dataRoot);
  const files = walkJsonl(root, options.maxFiles || 20000);
  const cache = readCache(options.cacheFile);
  const previousFiles = (cache && cache.files) || {};
  const filesNext = {};
  let reused = 0;
  let changed = false;

  const diagnostics = {
    files: files.length, lines: 0, usageRows: 0, badJson: 0,
    duplicates: 0, noRequestId: 0, cacheFieldMissing: 0, cacheOverInput: 0,
    reusedFiles: 0, parsedFiles: 0,
  };

  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    let stat;
    try { stat = fs.statSync(file); } catch (_) { continue; }
    const known = previousFiles[relative];
    let entry;
    if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size && Array.isArray(known.calls)) {
      entry = known;
      reused++;
    } else {
      entry = parseFile(file, root, options);
      entry.mtimeMs = stat.mtimeMs;
      entry.size = stat.size;
      changed = true;
    }
    filesNext[relative] = entry;
    diagnostics.lines += (entry.stats && entry.stats.lines) || 0;
    diagnostics.usageRows += (entry.stats && entry.stats.usageRows) || 0;
    diagnostics.badJson += (entry.stats && entry.stats.badJson) || 0;
    diagnostics.cacheFieldMissing += (entry.stats && entry.stats.cacheFieldMissing) || 0;
    diagnostics.cacheOverInput += (entry.stats && entry.stats.cacheOverInput) || 0;
  }
  diagnostics.reusedFiles = reused;
  diagnostics.parsedFiles = files.length - reused;

  const meta = loadDb(options.dbPath);

  // 缓存只保留保留期内的调用，避免缓存文件随时间无限膨胀。
  const cutoff = now - MAX_CACHE_DAYS * DAY_MS;
  for (const entry of Object.values(filesNext)) {
    if (Array.isArray(entry.calls)) entry.calls = entry.calls.filter((call) => call.timestamp >= cutoff);
  }

  const distinct = new Map();
  for (const entry of Object.values(filesNext)) {
    for (const call of entry.calls || []) {
      const existing = distinct.get(call.key);
      if (!existing) { distinct.set(call.key, call); continue; }
      diagnostics.duplicates++;
      // 副本可能落在没有会话记录的目录里；优先保留能对应真实会话的那份。
      if (!meta.sessions.has(existing.sessionId) && meta.sessions.has(call.sessionId)) {
        distinct.set(call.key, call);
      }
    }
  }

  const calls = [];
  for (const call of distinct.values()) {
    const session = meta.sessions.get(call.sessionId);
    calls.push({ ...call, account: (session && session.account) || '' });
    if (!call.requestId) diagnostics.noRequestId++;
  }
  calls.sort((a, b) => a.timestamp - b.timestamp);

  const turns = new Map();
  for (const call of calls) {
    if (!call.requestId) continue;
    let turn = turns.get(call.requestId);
    if (!turn) {
      turn = { requestId: call.requestId, sessionId: call.sessionId, account: call.account,
        model: call.model, credit: 0, calls: 0, input: 0, output: 0, cacheRead: 0,
        firstTs: call.timestamp, lastTs: call.timestamp };
      turns.set(call.requestId, turn);
    }
    turn.calls += 1;
    turn.input += call.input;
    turn.output += call.output;
    turn.cacheRead += call.cacheRead;
    if (call.timestamp) {
      turn.firstTs = turn.firstTs ? Math.min(turn.firstTs, call.timestamp) : call.timestamp;
      turn.lastTs = Math.max(turn.lastTs, call.timestamp);
    }
    if (!turn.model && call.model) turn.model = call.model;
  }

  diagnostics.turnsWithCredit = 0;
  diagnostics.turnsWithoutCredit = 0;
  for (const [requestId, turn] of turns) {
    const credit = meta.credits.get(requestId);
    if (credit) {
      turn.credit = credit.credit;
      if (!turn.sessionId && credit.sessionId) turn.sessionId = credit.sessionId;
      diagnostics.turnsWithCredit++;
    } else {
      diagnostics.turnsWithoutCredit++;
    }
  }
  const turnIds = new Set(turns.keys());
  diagnostics.orphanCredits = 0;
  for (const requestId of meta.credits.keys()) if (!turnIds.has(requestId)) diagnostics.orphanCredits++;
  diagnostics.creditKeys = meta.credits.size;
  diagnostics.creditDuplicateRows = meta.creditDuplicates;
  diagnostics.dbAvailable = meta.available;
  diagnostics.dbError = meta.error;

  // 全部命中缓存且文件集合未变时不必重写（缓存可达数 MB，无谓序列化会拖慢响应）。
  const fileSetChanged = Object.keys(filesNext).length !== Object.keys(previousFiles).length
    || Object.keys(filesNext).some((key) => !previousFiles[key]);
  if (changed || fileSetChanged) {
    writeCache(options.cacheFile, { version: CACHE_VERSION, generatedAt: now, files: filesNext });
  }
  diagnostics.cacheWritten = changed || fileSetChanged;

  return { calls, turns: Array.from(turns.values()), meta, diagnostics, now, root };
}

function hitRate(cacheRead, input) {
  return input ? Math.round((cacheRead / input) * 10000) / 100 : 0;
}

function blank() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, credit: 0, calls: 0, turns: 0 };
}

function addCall(row, call) {
  row.input += call.input;
  row.output += call.output;
  row.cacheRead += call.cacheRead;
  row.cacheWrite += call.cacheWrite;
  row.calls += 1;
}

function finish(row) {
  return {
    ...row,
    hitRate: hitRate(row.cacheRead, row.input),
    creditPerMillion: row.input ? Math.round((row.credit / (row.input / 1e6)) * 100) / 100 : 0,
  };
}

function localDay(timestamp) {
  const date = new Date(timestamp);
  return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
}

/**
 * 按查询条件过滤并聚合。
 * filters: { days, account, model, session }
 */
function aggregate(scanned, filters = {}) {
  const now = scanned.now;
  const days = Math.max(1, Math.min(MAX_CACHE_DAYS, Number(filters.days) || 30));
  const since = now - days * DAY_MS;
  const account = String(filters.account || '').trim();
  const model = String(filters.model || '').trim();
  const session = String(filters.session || '').trim();
  const keep = (row) => row.timestamp >= since
    && (!account || row.account === account)
    && (!model || row.model === model)
    && (!session || row.sessionId === session);

  const totals = blank();
  const byModel = new Map();
  const byDay = new Map();
  const bySession = new Map();

  for (const call of scanned.calls) {
    if (!keep(call)) continue;
    addCall(totals, call);

    const modelKey = call.model || '(未知)';
    if (!byModel.has(modelKey)) byModel.set(modelKey, { model: modelKey, ...blank() });
    addCall(byModel.get(modelKey), call);

    const day = localDay(call.timestamp);
    if (!byDay.has(day)) byDay.set(day, { day, ...blank() });
    addCall(byDay.get(day), call);

    if (!bySession.has(call.sessionId)) {
      const info = scanned.meta.sessions.get(call.sessionId) || {};
      bySession.set(call.sessionId, { sessionId: call.sessionId, title: info.title || '',
        account: info.account || call.account, ...blank() });
    }
    addCall(bySession.get(call.sessionId), call);
  }

  const turnRows = [];
  for (const turn of scanned.turns) {
    const inRange = turn.lastTs >= since
      && (!account || turn.account === account)
      && (!model || turn.model === model)
      && (!session || turn.sessionId === session);
    if (!inRange) continue;
    totals.credit += turn.credit;
    totals.turns += 1;

    const modelKey = turn.model || '(未知)';
    if (!byModel.has(modelKey)) byModel.set(modelKey, { model: modelKey, ...blank() });
    byModel.get(modelKey).credit += turn.credit;
    byModel.get(modelKey).turns += 1;

    const day = localDay(turn.firstTs || turn.lastTs);
    if (!byDay.has(day)) byDay.set(day, { day, ...blank() });
    byDay.get(day).credit += turn.credit;
    byDay.get(day).turns += 1;

    if (!bySession.has(turn.sessionId)) {
      const info = scanned.meta.sessions.get(turn.sessionId) || {};
      bySession.set(turn.sessionId, { sessionId: turn.sessionId, title: info.title || '',
        account: info.account || turn.account, ...blank() });
    }
    bySession.get(turn.sessionId).credit += turn.credit;
    bySession.get(turn.sessionId).turns += 1;

    turnRows.push({ ...turn, hitRate: hitRate(turn.cacheRead, turn.input) });
  }

  for (const row of bySession.values()) {
    const context = scanned.meta.context.get(row.sessionId);
    if (context && context.size) {
      row.contextUsed = context.used;
      row.contextSize = context.size;
      row.contextPct = Math.round((context.used / context.size) * 1000) / 10;
    }
    const info = scanned.meta.sessions.get(row.sessionId);
    if (info && info.title && !row.title) row.title = info.title;
  }

  turnRows.sort((a, b) => b.lastTs - a.lastTs);
  const sortByInput = (a, b) => b.input - a.input;
  return {
    since,
    until: now,
    days,
    totals: finish(totals),
    byDay: Array.from(byDay.values()).map(finish).sort((a, b) => a.day.localeCompare(b.day)),
    byModel: Array.from(byModel.values()).map(finish).sort(sortByInput),
    bySession: Array.from(bySession.values()).map(finish).sort(sortByInput).slice(0, 50),
    turns: turnRows.slice(0, 200).map((turn) => ({
      requestId: turn.requestId,
      sessionId: turn.sessionId,
      session: (scanned.meta.sessions.get(turn.sessionId) || {}).title || '',
      model: turn.model,
      credit: Math.round(turn.credit * 100) / 100,
      calls: turn.calls,
      input: turn.input,
      output: turn.output,
      cacheRead: turn.cacheRead,
      hitRate: turn.hitRate,
      firstTs: turn.firstTs,
      lastTs: turn.lastTs,
    })),
  };
}

/**
 * 供 /api/usage/detail 使用的入口。
 * options: { dataRoot, dbPath, cacheFile, days, account, model, session, now }
 */
function queryUsageDetail(options = {}) {
  const scanned = scanUsage(options);
  const stats = aggregate(scanned, options);
  // 单轮下钻：传 turn=<conversationRequestId> 时，返回这一轮里每一次模型调用。
  // 一轮可能包含几十次调用（每次工具调用都会重发整个上下文），这里按时间正序。
  const turn = String(options.turn || '').trim();
  if (turn) {
    stats.turnCalls = scanned.calls
      .filter((call) => call.requestId === turn)
      .sort((a, b) => a.timestamp - b.timestamp)
      .slice(0, 500)
      .map((call) => ({
        timestamp: call.timestamp,
        model: call.model,
        input: call.input,
        output: call.output,
        cacheRead: call.cacheRead,
        cacheWrite: call.cacheWrite,
        hitRate: hitRate(call.cacheRead, call.input),
      }));
  }
  return { stats, diagnostics: scanned.diagnostics };
}

module.exports = { scanUsage, aggregate, queryUsageDetail, hitRate, walkJsonl, loadDb, TOKEN_FIELDS, MAX_CACHE_DAYS };
