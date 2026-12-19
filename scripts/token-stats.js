'use strict';

const fs = require('fs');
const path = require('path');
const { createHash } = require('node:crypto');

const TOKEN_FIELDS = {
  input: ['input_tokens', 'prompt_tokens', 'inputTokens', 'promptTokens'],
  output: ['output_tokens', 'completion_tokens', 'outputTokens', 'completionTokens'],
  cacheRead: ['cache_read_input_tokens', 'cache_read_tokens', 'cacheReadTokens', 'cached_tokens', 'cacheTokens'],
  cacheWrite: ['cache_write_input_tokens', 'cacheWriteInputTokens', 'cache_creation_input_tokens', 'cache_write_tokens', 'prompt_cache_write_tokens', 'cacheWriteTokens', 'cachedWriteTokens'],
};

// 快速预筛：不含任何 token 用量字段名的行不可能产出用量记录，跳过昂贵的 JSON.parse。
const USAGE_FIELD_HINT = new RegExp('"(?:' + Array.from(new Set(Object.values(TOKEN_FIELDS).flat())).join('|') + ')"\\s*:');

function numberField(value, fields) {
  for (const field of fields) {
    const number = Number(value && value[field]);
    if (Number.isFinite(number) && number >= 0) return number;
  }
  return 0;
}

function positiveNumberField(value, fields) {
  for (const field of fields) {
    const number = Number(value && value[field]);
    if (Number.isFinite(number) && number > 0) return number;
  }
  return 0;
}

function cacheReadField(value) {
  const flat = positiveNumberField(value, TOKEN_FIELDS.cacheRead);
  if (flat) return flat;
  const promptDetails = value && value.prompt_tokens_details;
  const promptCached = promptDetails && typeof promptDetails === 'object'
    ? positiveNumberField(promptDetails, ['cached_tokens']) : 0;
  if (promptCached) return promptCached;
  const inputDetails = value && value.inputTokensDetails;
  if (Array.isArray(inputDetails)) {
    for (const detail of inputDetails) {
      const cached = positiveNumberField(detail, ['cached_tokens']);
      if (cached) return cached;
    }
  }
  return 0;
}

function cacheWriteField(value) {
  return positiveNumberField(value, TOKEN_FIELDS.cacheWrite);
}

function cacheWriteForRecord(record, selectedUsage) {
  const selected = cacheWriteField(selectedUsage);
  if (selected) return selected;
  const candidates = [
    record && record.message && record.message.usage,
    record && record.providerData && record.providerData.usage,
    record && record.usage,
    record && record.providerData && record.providerData.rawUsage,
  ];
  for (const candidate of candidates) {
    const value = cacheWriteField(candidate);
    if (value) return value;
  }
  return 0;
}

function tokenTotal(input, output, cacheWrite) {
  return (Number(input) || 0) + (Number(output) || 0) + (Number(cacheWrite) || 0);
}

function findUsage(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 4) return null;
  const hasUsage = Object.values(TOKEN_FIELDS).some((fields) => fields.some((field) => value[field] !== undefined));
  if (hasUsage) return value;
  for (const child of Object.values(value)) {
    const found = findUsage(child, depth + 1);
    if (found) return found;
  }
  return null;
}

function findText(value, fields, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 4) return '';
  for (const field of fields) {
    if (typeof value[field] === 'string' && value[field].trim()) return value[field].trim();
  }
  for (const child of Object.values(value)) {
    const found = findText(child, fields, depth + 1);
    if (found) return found;
  }
  return '';
}

function walkJsonl(root, maxFiles = 5000) {
  const out = [];
  function walk(dir) {
    if (out.length >= maxFiles) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      if (out.length >= maxFiles) return;
      if (entry.name === 'subagents' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
    }
  }
  // Official session files live under projects; logs contain duplicate usage snapshots.
  const projects = path.join(root, 'projects');
  walk(fs.existsSync(projects) ? projects : root);
  return out;
}

// 默认扫描 root/projects 下的原生 JSONL。旧版 CodeBuddy 的请求日志在扩展
// history 树里，位置在 dataRoot 之外，walkJsonl 覆盖不到；extraFiles 让这类
// 「额外来源」并入同一次扫描，而不再用一个 files 数组把默认扫描整个替换掉
// （那会让 5.x 的原生 JSONL 永远不参与统计）。
function scanFileList(root, options = {}) {
  // skipFile 让调用方按会话归属排除文件（CN 与国际版 CodeBuddy 共用同一数据根，
  // 旧 history 树按 owner 目录排除，原生转录只能按文件粒度排除）。
  const skip = typeof options.skipFile === 'function' ? options.skipFile : null;
  const keep = (file) => !skip || !skip(file);
  const base = (Array.isArray(options.files) ? options.files : walkJsonl(root, options.maxFiles || 5000)).filter(keep);
  const extra = (Array.isArray(options.extraFiles) ? options.extraFiles : []).filter(keep);
  if (!extra.length) return base;
  const seen = new Set(base.map((file) => path.resolve(file)));
  const merged = base.slice();
  for (const file of extra) {
    const key = path.resolve(file);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(file);
  }
  return merged;
}

function dayString(timestamp) {
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}

function localDayString(timestamp) {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return null;
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function timestampValue(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric < 1e12 ? numeric * 1000 : numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

const CACHE_VERSION = 9;
const MAX_CACHE_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

function dateBounds(now, options = {}) {
  const days = Math.max(1, Math.min(MAX_CACHE_DAYS, Number(options.days) || 7));
  const localStart = new Date(now); localStart.setHours(0, 0, 0, 0);
  localStart.setDate(localStart.getDate() - (days - 1));
  const defaultSince = localStart.getTime();
  const parsedFrom = options.from ? Date.parse(options.from) : NaN;
  const parsedUntil = options.until ? Date.parse(options.until) + DAY_MS - 1 : now;
  if (options.from && !Number.isFinite(parsedFrom)) throw new Error('开始日期无效');
  if (options.until && !Number.isFinite(parsedUntil)) throw new Error('结束日期无效');
  const from = Number.isFinite(parsedFrom) ? parsedFrom : defaultSince;
  const until = Number.isFinite(parsedUntil) ? Math.min(parsedUntil, now) : now;
  if (from > until) throw new Error('开始日期不能晚于结束日期');
  if (until - from > MAX_CACHE_DAYS * DAY_MS) throw new Error('日期范围不能超过 90 天');
  return { from, until, days };
}

function parseRecords(root, options = {}) {
  const now = Number(options.now) || Date.now();
  const lowerBound = Number.isFinite(options.lowerBound) ? options.lowerBound : now - MAX_CACHE_DAYS * DAY_MS;
  const upperBound = Number.isFinite(options.upperBound) ? options.upperBound : now + 60 * 1000;
  const files = scanFileList(root, options);
  const records = [];
  let parseErrors = 0;
  let parsedLines = 0;
  const parseErrorFiles = new Set();
  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    if (options.skipUnchanged && options.knownFileState && options.knownFileState[relative]) {
      try {
        const stat = fs.statSync(file);
        const known = options.knownFileState[relative];
        if (Number(known.mtimeMs) === Number(stat.mtimeMs) && Number(known.size) === Number(stat.size)) continue;
      } catch (_) { continue; }
    }
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (_) { continue; }
    const occurrences = new Map();
    let lines;
    // readRecords 需要按文件类型分派：旧树是单个 index.json（对象），
    // 5.x 原生转录是逐行 JSONL。允许返回字符串或对象，便于混合来源共存。
    try {
      lines = typeof options.readRecords === 'function'
        ? options.readRecords(text, file).map(record => (typeof record === 'string' ? record : JSON.stringify(record)))
        : text.split(/\r?\n/);
    }
    catch (_) { parseErrors++; parseErrorFiles.add(relative); continue; }
    for (const line of lines) {
      if (!line.trim()) continue;
      if (!USAGE_FIELD_HINT.test(line)) {
        // 快速跳过不含用量字段的行，同时保持原有 parseErrors 统计口径。
        const candidate = options.legacyParseErrors
          ? /^\s*[\[{]/.test(line)
          : /^\s*\{/.test(line) && /"(?:usage|input_tokens|output_tokens|model)"/i.test(line);
        if (candidate) {
          try { JSON.parse(line); } catch (_) { parseErrors++; parseErrorFiles.add(relative); }
        }
        continue;
      }
      let record;
      try { record = JSON.parse(line); } catch (_) {
        // Only object-like lines are likely structured records. WorkBuddy may
        // place plain text, stack traces, or array annotations in the same file.
        if (options.legacyParseErrors ? /^\s*[\[{]/.test(line) :
          /^\s*\{/.test(line) && /"(?:usage|input_tokens|output_tokens|model)"/i.test(line)) {
          parseErrors++;
          parseErrorFiles.add(relative);
        }
        continue;
      }
      if (!record || typeof record !== 'object' || record.isSnapshotUpdate) continue;
      const usage = findUsage(record.message && record.message.usage) || findUsage(record.providerData && record.providerData.usage) || findUsage(record);
      if (!usage) continue;
      const timestamp = timestampValue(record.timestamp || record.created_at || record.createdAt || record.startedAt || usage.timestamp, now);
      if (!Number.isFinite(timestamp) || timestamp < lowerBound || timestamp > upperBound) continue;
      const input = numberField(usage, TOKEN_FIELDS.input);
      const output = numberField(usage, TOKEN_FIELDS.output);
      const cacheRead = cacheReadField(usage);
      const cacheWrite = cacheWriteForRecord(record, usage);
      if (!(input || output || cacheRead || cacheWrite)) continue;
      const model = findText(record, ['model', 'modelName', 'model_id', 'modelId']) || findText(usage, ['model', 'modelName', 'model_id', 'modelId']);
      const account = findText(record, ['accountUid', 'accountId', 'uid', 'userId']) || findText(usage, ['accountUid', 'accountId', 'uid', 'userId']);
      // Imports/copies preserve the entire JSONL row. Hash the whole record,
      // not just requestId or token totals: a request can have multiple usage
      // rows, and different calls can have identical token counts. Only the
      // digest and usage metadata enter the cache; never persist message text.
      const digest = createHash('sha256').update(JSON.stringify(record)).digest('hex');
      const occurrence = (occurrences.get(digest) || 0) + 1;
      occurrences.set(digest, occurrence);
      records.push({
        key: digest + ':' + occurrence,
        file: relative,
        sourceSession: (['sessionId', 'conversationId', 'session_id', 'conversation_id']
          .map(field => record[field]).find(value => typeof value === 'string' && value.trim()) || (options.sourceSession && options.sourceSession(file)) || '').trim(),
        timestamp,
        model: model || '',
        account: account || '',
        input,
        output,
        cacheRead,
        cacheWrite,
        calls: 1,
      });
      parsedLines++;
    }
  }
  return { records, files: files.length, parsedLines, parseErrors, parseErrorFiles: Array.from(parseErrorFiles) };
}

function sessionAccount(options, id) {
  const accounts = options.sessionAccounts;
  return String((accounts instanceof Map ? accounts.get(id) : accounts && accounts[id]) || '').trim();
}

function distinctRecords(records, options = {}) {
  const accountIds = new Set((options.accountOptions || [])
    .map(item => String(item && (item.uid || item.account) || '').trim()).filter(Boolean));
  const distinct = new Map();
  for (const record of records) {
    // Resolve owners on every scan, including cache hits. An imported row's
    // session ID still refers to its source, whereas newly appended rows refer
    // to the destination. Missing/ambiguous provenance must not invent usage
    // for whichever account happens to own the first copy in directory order.
    let account = record.account;
    if (!account && record.sourceSession) account = sessionAccount(options, record.sourceSession);
    if (!account && !record.sourceSession) {
      account = sessionAccount(options, path.posix.basename(record.file, '.jsonl'));
      if (!account) account = record.file.split('/').map(part => part.replace(/\.jsonl$/i, ''))
        .find(part => accountIds.has(part)) || '';
    }
    let item = distinct.get(record.key);
    if (!item) {
      item = { record, accounts: new Set() };
      distinct.set(record.key, item);
    }
    // Undated legacy rows use scan time as a fallback. Prefer the earliest
    // cached observation so importing them later does not move usage to today.
    if (record.timestamp < item.record.timestamp) item.record = record;
    if (account) item.accounts.add(account);
  }
  // Occurrence indices preserve multiple equal rows in one original file;
  // matching occurrences in other files are copies, not extra model calls.
  return Array.from(distinct.values(), ({ record, accounts }) => ({
    ...record, account: accounts.size === 1 ? accounts.values().next().value : '',
  }));
}

function cacheFile(root, options = {}) {
  return options.cacheFile || path.join(root, '.workdaddy-token-stats-cache.json');
}

// 缓存文件可达数百 MB：按 mtime/size 记住最近一次解析结果，避免每次请求都同步
// 重读并 JSON.parse 整个缓存（期间阻塞 daemon 事件循环）。
let statsCacheMemo = { file: '', mtimeMs: 0, size: 0, value: null };

function readCache(file) {
  try {
    const st = fs.statSync(file);
    if (statsCacheMemo.file === file && statsCacheMemo.mtimeMs === st.mtimeMs && statsCacheMemo.size === st.size && statsCacheMemo.value) {
      return statsCacheMemo.value;
    }
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || value.version !== CACHE_VERSION || !Array.isArray(value.historicalBuckets) || !value.todayFiles || typeof value.todayFiles !== 'object') return null;
    if (Object.values(value.todayFiles).some(item => !item || !Array.isArray(item.entries))) return null;
    statsCacheMemo = { file, mtimeMs: st.mtimeMs, size: st.size, value };
    return value;
  } catch (_) { return null; }
}

function usableCache(cache, now) {
  return !!cache && Number.isFinite(cache.generatedAt) && cache.generatedAt <= now &&
    Number.isFinite(cache.cutoff) && cache.cutoff <= dateBounds(now, { days: MAX_CACHE_DAYS }).from &&
    cache.timezone === Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function tokenStatsCacheReady(root, options = {}) {
  return usableCache(readCache(cacheFile(root, options)), Number(options.now) || Date.now());
}

function writeCache(file, payload) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    fs.renameSync(tmp, file);
    try {
      const st = fs.statSync(file);
      statsCacheMemo = { file, mtimeMs: st.mtimeMs, size: st.size, value: payload };
    } catch (_) {}
    return true;
  } catch (_) { return false; /* cache failure must not break statistics */ }
}

function aggregateRecords(records, options = {}) {
  const now = Number(options.now) || Date.now();
  const bounds = dateBounds(now, options);
  const accountFilter = String(options.account || '').trim();
  const modelFilter = String(options.model || '').trim();
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
  const byDay = new Map();
  const byModel = new Map();
  const byAccount = new Map();
  for (const record of records) {
    if (!record || record.timestamp < bounds.from || record.timestamp > bounds.until) continue;
    if (accountFilter && record.account !== accountFilter) continue;
    if (modelFilter && record.model !== modelFilter) continue;
    const values = { input: Number(record.input) || 0, output: Number(record.output) || 0, cacheRead: Number(record.cacheRead) || 0, cacheWrite: Number(record.cacheWrite) || 0, total: tokenTotal(record.input, record.output, record.cacheWrite), calls: Number(record.calls) || 1 };
    for (const key of Object.keys(totals)) totals[key] += values[key];
    const day = localDayString(record.timestamp);
    if (day) {
      const row = byDay.get(day) || { day, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
      for (const key of Object.keys(values)) row[key] += values[key];
      byDay.set(day, row);
    }
    if (record.model) {
      const row = byModel.get(record.model) || { model: record.model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
      for (const key of Object.keys(values)) row[key] += values[key];
      byModel.set(record.model, row);
    }
    if (record.account) {
      const row = byAccount.get(record.account) || { account: record.account, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
      for (const key of Object.keys(values)) row[key] += values[key];
      byAccount.set(record.account, row);
    }
  }
  const accountOptions = Array.isArray(options.accountOptions) ? options.accountOptions : [];
  for (const account of accountOptions) {
    const uid = String(account && (account.uid || account.account) || '').trim();
    if (!uid) continue;
    if (!byAccount.has(uid)) byAccount.set(uid, { account: uid, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0, nickname: account.nickname || '' });
    else if (account.nickname) byAccount.get(uid).nickname = account.nickname;
  }
  return {
    source: options.source || 'local-workbuddy-jsonl',
    since: bounds.from,
    until: bounds.until,
    totals,
    daily: Array.from(byDay.values()).sort((a, b) => a.day.localeCompare(b.day)),
    models: Array.from(byModel.values()).sort((a, b) => b.total - a.total),
    accounts: Array.from(byAccount.values()).sort((a, b) => b.total - a.total),
  };
}

function aggregateBuckets(records) {
  const buckets = new Map();
  for (const record of records || []) {
    const day = localDayString(record.timestamp);
    if (!day) continue;
    const account = String(record.account || '');
    const model = String(record.model || '');
    const key = day + '\u0000' + account + '\u0000' + model;
    const bucket = buckets.get(key) || { day, account, model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 };
    bucket.input += Number(record.input) || 0;
    bucket.output += Number(record.output) || 0;
    bucket.cacheRead += Number(record.cacheRead) || 0;
    bucket.cacheWrite += Number(record.cacheWrite) || 0;
    bucket.calls += Number(record.calls) || 1;
    buckets.set(key, bucket);
  }
  return Array.from(buckets.values());
}

function aggregateCachedBuckets(buckets, options = {}) {
  const now = Number(options.now) || Date.now();
  const bounds = dateBounds(now, options);
  const accountFilter = String(options.account || '').trim();
  const modelFilter = String(options.model || '').trim();
  const firstDay = localDayString(bounds.from);
  const lastDay = localDayString(bounds.until);
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
  const byDay = new Map();
  const byModel = new Map();
  const byAccount = new Map();
  const dailyBreakdown = [];
  for (const bucket of buckets || []) {
    if (!bucket || !bucket.day) continue;
    if (bucket.day < firstDay || bucket.day > lastDay) continue;
    if (accountFilter && String(bucket.account || '') !== accountFilter) continue;
    if (modelFilter && String(bucket.model || '') !== modelFilter) continue;
    const values = {
      input: Number(bucket.input) || 0,
      output: Number(bucket.output) || 0,
      cacheRead: Number(bucket.cacheRead) || 0,
      cacheWrite: Number(bucket.cacheWrite) || 0,
      total: tokenTotal(bucket.input, bucket.output, bucket.cacheWrite),
      calls: Number(bucket.calls) || 0,
    };
    for (const key of Object.keys(totals)) totals[key] += values[key];
    const day = String(bucket.day);
    dailyBreakdown.push({ day, account: String(bucket.account || ''), model: String(bucket.model || ''), ...values });
    const dayRow = byDay.get(day) || { day, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
    for (const key of Object.keys(values)) dayRow[key] += values[key];
    byDay.set(day, dayRow);
    if (bucket.model) {
      const modelRow = byModel.get(bucket.model) || { model: bucket.model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
      for (const key of Object.keys(values)) modelRow[key] += values[key];
      byModel.set(bucket.model, modelRow);
    }
    if (bucket.account) {
      const accountRow = byAccount.get(bucket.account) || { account: bucket.account, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
      for (const key of Object.keys(values)) accountRow[key] += values[key];
      byAccount.set(bucket.account, accountRow);
    }
  }
  const accountOptions = Array.isArray(options.accountOptions) ? options.accountOptions : [];
  for (const account of accountOptions) {
    const uid = String(account && (account.uid || account.account) || '').trim();
    if (!uid) continue;
    if (!byAccount.has(uid)) byAccount.set(uid, { account: uid, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0, nickname: account.nickname || '' });
    else if (account.nickname) byAccount.get(uid).nickname = account.nickname;
  }
  return {
    source: options.source || 'local-workbuddy-jsonl', since: bounds.from, until: bounds.until, totals,
    daily: Array.from(byDay.values()).sort((a, b) => a.day.localeCompare(b.day)),
    dailyBreakdown: dailyBreakdown.sort((a, b) => a.day.localeCompare(b.day) || a.account.localeCompare(b.account) || a.model.localeCompare(b.model)),
    models: Array.from(byModel.values()).sort((a, b) => b.total - a.total),
    accounts: Array.from(byAccount.values()).sort((a, b) => b.total - a.total),
  };
}

function scanTokenStatsCached(root, options = {}) {
  const now = Number(options.now) || Date.now();
  // Always cache the complete retained range, independent of the UI filter.
  // Keep per-file usage metadata until cross-file deduplication. Daily buckets
  // alone discard identity and cannot distinguish imported historical copies.
  const cutoff = dateBounds(now, { days: MAX_CACHE_DAYS }).from;
  const file = cacheFile(root, options);
  const cache = readCache(file);
  const hadValidCache = usableCache(cache, now);
  const currentFiles = scanFileList(root, options);
  const todayFiles = {};
  // A scan that reuses every cached file changes nothing on disk, so rewriting
  // the (often multi-megabyte) cache only costs time. Skip it then: the cutoff
  // may stay older than today's, which is still within the retained range.
  let changed = !hadValidCache;
  let parsedLines = 0, parseErrors = 0;
  const parseErrorFiles = new Set();
  for (const currentFile of currentFiles) {
    const relative = path.relative(root, currentFile).split(path.sep).join('/');
    let stat;
    try { stat = fs.statSync(currentFile); } catch (_) { continue; }
    const known = hadValidCache && cache.todayFiles[relative];
    let item;
    if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size) {
      item = known;
    } else {
      const parsed = parseRecords(root, { ...options, now, lowerBound: cutoff, upperBound: now,
        files: [currentFile] });
      item = { mtimeMs: stat.mtimeMs, size: stat.size, entries: parsed.records,
        parsedLines: parsed.parsedLines, parseErrors: parsed.parseErrors, parseErrorFiles: parsed.parseErrorFiles };
      changed = true;
    }
    item.entries = item.entries.filter(entry => entry.timestamp >= cutoff);
    todayFiles[relative] = item;
    parsedLines += item.parsedLines || 0;
    parseErrors += item.parseErrors || 0;
    for (const errorFile of item.parseErrorFiles || []) parseErrorFiles.add(errorFile);
  }
  if (hadValidCache) {
    // A file may also appear or disappear while the scan runs.
    const previousKeys = Object.keys(cache.todayFiles);
    if (previousKeys.length !== Object.keys(todayFiles).length ||
        previousKeys.some((key) => !todayFiles[key])) changed = true;
  }
  const records = Object.values(todayFiles).flatMap(item => item.entries);
  const buckets = aggregateBuckets(distinctRecords(records, options));
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const cacheReady = !changed && cache.cutoff === cutoff && cache.timezone === timezone
    ? true : writeCache(file, { version: CACHE_VERSION, generatedAt: now, cutoff,
      timezone, historicalBuckets: [], todayFiles });
  const stats = aggregateCachedBuckets(buckets, { ...options, now });
  return { ...stats, files: currentFiles.length, parsedLines, parseErrors,
    parseErrorFiles: Array.from(parseErrorFiles), cached: hadValidCache, cacheHit: hadValidCache,
    cacheReady, cacheGeneratedAt: hadValidCache ? cache.generatedAt : now };
}

function allJsonlFiles(root, maxFiles = 5000) {
  const out = [];
  function walk(dir) {
    if (out.length >= maxFiles) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      if (out.length >= maxFiles) return;
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
    }
  }
  const projects = path.join(root, 'projects');
  walk(fs.existsSync(projects) ? projects : root);
  return out;
}

function subagentParent(relativePath) {
  const rel = String(relativePath || '').split(path.sep).join('/');
  const match = /^projects\/[^/]+\/([^/]+)\/subagents\/[^/]+\.jsonl$/.exec(rel);
  return match ? match[1] : '';
}

// 任意毫秒时间窗的模型维度 token 消耗：额度反推按「触发限额前 24 小时」和
// 本账号周期窗口精确取区间（含缓存未命中输入 + 输出 + 缓存写入，计入子智能体）。
// 按文件缓存解析出的用量记录（仅 usage 元数据，不含消息正文）。窗口查询会按 mtime
// 跳过窗口起点之前就不再写入的文件；同一文件未变化时复用解析结果，避免每次打开
// 面板都对几十 GB 的转录做同步全量 JSON.parse，阻塞 daemon 事件循环。
const windowParseCache = new Map();
const WINDOW_PARSE_CACHE_LIMIT = 6000;
const WINDOW_MTIME_SLACK_MS = 10 * 60 * 1000;

function parseWindowFileRecords(root, file, options, now) {
  let stat;
  try { stat = fs.statSync(file); } catch (_) { return null; }
  const cacheable = typeof options.readRecords !== 'function';
  const cached = cacheable ? windowParseCache.get(file) : null;
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    windowParseCache.delete(file);
    windowParseCache.set(file, cached);
    return cached.records;
  }
  const parsed = parseRecords(root, {
    ...options,
    now,
    lowerBound: 0,
    upperBound: Number.MAX_SAFE_INTEGER,
    files: [file],
    sourceSession: (f) => subagentParent(path.relative(root, f)) || path.posix.basename(String(f || '').split(path.sep).join('/'), '.jsonl'),
  });
  const records = parsed.records;
  if (cacheable) {
    if (windowParseCache.size >= WINDOW_PARSE_CACHE_LIMIT) {
      windowParseCache.delete(windowParseCache.keys().next().value);
    }
    windowParseCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, records });
  }
  return records;
}

function scanTokenWindow(root, options = {}) {
  const from = Number(options.from);
  const to = Number(options.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
    return { models: [], total: 0, totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 } };
  }
  const now = Number(options.now) || Date.now();
  const allFiles = Array.isArray(options.files) ? options.files : allJsonlFiles(root, options.maxFiles || 5000);
  // 文件最后写入时间早于窗口起点的，不可能含窗口内的记录：跳过整文件读取。
  const files = allFiles.filter((file) => {
    try { return fs.statSync(file).mtimeMs >= from - WINDOW_MTIME_SLACK_MS; } catch (_) { return false; }
  });
  const records = [];
  for (const file of files) {
    const list = parseWindowFileRecords(root, file, options, now);
    if (!list || !list.length) continue;
    for (const item of list) records.push(item);
  }
  for (const entry of records) {
    const parent = subagentParent(entry.file);
    if (parent) {
      entry.sourceSession = parent;
      entry.account = '';
    }
  }
  const inWindow = records.filter((record) => record.timestamp >= from && record.timestamp < to);
  const deduped = distinctRecords(inWindow, options);
  const accountFilter = String(options.account || '').trim();
  const byModel = new Map();
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
  for (const record of deduped) {
    if (accountFilter && record.account !== accountFilter) continue;
    const total = tokenTotal(record.input, record.output, record.cacheWrite);
    if (!(total > 0)) continue;
    totals.input += Number(record.input) || 0;
    totals.output += Number(record.output) || 0;
    totals.cacheRead += Number(record.cacheRead) || 0;
    totals.cacheWrite += Number(record.cacheWrite) || 0;
    totals.total += total;
    totals.calls += 1;
    const model = String(record.model || '');
    if (!model) continue;
    const row = byModel.get(model) || { model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
    row.input += Number(record.input) || 0;
    row.output += Number(record.output) || 0;
    row.cacheRead += Number(record.cacheRead) || 0;
    row.cacheWrite += Number(record.cacheWrite) || 0;
    row.total += total;
    row.calls += 1;
    byModel.set(model, row);
  }
  return {
    models: Array.from(byModel.values()).sort((a, b) => b.total - a.total),
    total: totals.total,
    totals,
  };
}

function scanTokenStats(root, options = {}) {
  const now = Number(options.now) || Date.now();
  const bounds = dateBounds(now, options);
  const parsed = parseRecords(root, { ...options, now, lowerBound: bounds.from,
    upperBound: bounds.until, legacyParseErrors: true });
  const stats = aggregateRecords(distinctRecords(parsed.records, options), { ...options, now });
  return { ...stats, files: parsed.files, parsedLines: parsed.parsedLines, parseErrors: parsed.parseErrors };
}

module.exports = { tokenStatsCacheReady, scanTokenStats, scanTokenStatsCached, scanTokenWindow, findUsage, walkJsonl, scanFileList, dateBounds };
