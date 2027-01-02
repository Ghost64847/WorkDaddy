#!/usr/bin/env node
/**
 * WorkDaddy 独立版总控（unified manager）。
 *
 * 形态：本进程管理 4 个内置 daemon 引擎（每 profile 一个子进程），引擎复用现有
 * scripts/daemon.js 的全部能力（浮窗注入、切号、积分、会话），总控只做编排与聚合：
 *   - 形态互斥：启动前校验/采纳共享根 installation-mode.json（unified）
 *   - 引擎编排：显式 WBSWITCH_PORT 拉起，健康检查 /api/status，启停与退出清理
 *   - 聚合只读层：四端账号积分汇总（读各引擎 /api/accounts，各自 .api-token）
 *   - 本机界面：127.0.0.1:47840 单页（内嵌 token，与 daemon /panel 同等信任级别）
 *
 * 环境变量：
 *   WBSWITCH_MANAGER_PORT   总控端口（默认 47840）
 *   WBSWITCH_MANAGER_ADOPT  =1 时允许把 split 标记切换为 unified（切换动作）
 *
 * 用法: node scripts/manager.js [--open]
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { getProfile, profileDataDir, sharedDataDir, resolveProfileAppPath } = require('./profiles.js');
const { PROFILE_UI_PORTS } = require('./ui-port.js');
const { MODES, readInstallMode, writeInstallMode, resolveLaunchPermission, launchFormFromEnv } = require('./install-mode.js');
const { replaceFileWithRetry } = require('./atomic-file-write.js');
const platformInfo = require('./platform.js');
const { listCliSwitchableAccounts, switchCliAccount, resolveCliAuthFile } = require('./cli-switch.js');
const { normalizeRotationConfig, decideCliRotation, appendRotationLog } = require('./cli-rotation.js');
const vscodeSwitch = require('./vscode-switch.js');
const managerUpdate = require('./manager-update.js');

const MANAGER_VERSION = '1.18.0';
const ENGINE_IDS = ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl'];
const MANAGER_PORT = parseInt(process.env.WBSWITCH_MANAGER_PORT || '47840', 10);
const HOST = '127.0.0.1';
const SHARED_DIR = sharedDataDir();
const MANAGER_TOKEN_FILE = path.join(SHARED_DIR, '.manager-api-token');
const MANAGER_LOG_FILE = path.join(SHARED_DIR, 'manager.log');
const ENGINE_PROFILE_NAMES = {
  'workbuddy-cn': 'WorkBuddy',
  'workbuddy-ai': 'WorkBuddy AI',
  'codebuddy-cn': 'CodeBuddy CN',
  'codebuddy-intl': 'CodeBuddy',
};
const EXPIRING_SOON_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_MIGRATE_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const SESSIONS_PER_ENGINE_LIMIT = 50;
const CLI_SWITCH_ENGINE_IDS = ['codebuddy-cn'];
const ROTATION_STATE_FILE = 'manager-rotation.json';
// 存储用量缓存（模块级，键 = profile id + dataDir，5 分钟过期）。
const storageCache = new Map();

/* ================= 引擎注入三态（每客户端独立） ================= */

const ENGINE_MODES = Object.freeze({
  ENHANCED: 'enhanced',  // 带调试端口启动：全功能（浮窗/主题/会话/自动化）
  NORMAL: 'normal',      // 不带调试参数：daemon 降级文件监听，仅切号/备份/积分
  UNMANAGED: 'unmanaged', // 不启动该端引擎与客户端，仅发现与状态展示
});
const ENGINE_MODE_FILE = 'manager-state.json';
const DEFAULT_ENGINE_MODE = ENGINE_MODES.ENHANCED;

function normalizeEngineMode(value) {
  return value === ENGINE_MODES.ENHANCED || value === ENGINE_MODES.NORMAL || value === ENGINE_MODES.UNMANAGED
    ? value : null;
}

function readEngineModes(dir, options = {}) {
  const fileSystem = options.fs || fs;
  try {
    const parsed = JSON.parse(fileSystem.readFileSync(path.join(dir, ENGINE_MODE_FILE), 'utf8'));
    const stored = parsed && typeof parsed === 'object' && parsed.engineModes && typeof parsed.engineModes === 'object'
      ? parsed.engineModes : {};
    const modes = {};
    for (const id of ENGINE_IDS) {
      const mode = normalizeEngineMode(stored[id]);
      if (mode) modes[id] = mode;
    }
    return modes;
  } catch (_) {
    return {};
  }
}

function writeEngineModes(dir, modes, options = {}) {
  const fileSystem = options.fs || fs;
  const clean = {};
  for (const id of ENGINE_IDS) {
    const mode = normalizeEngineMode(modes && modes[id]);
    if (mode) clean[id] = mode;
  }
  fileSystem.mkdirSync(dir, { recursive: true, mode: 0o700 });
  replaceFileWithRetry(path.join(dir, ENGINE_MODE_FILE), JSON.stringify({ engineModes: clean }, null, 2) + '\n', 0o600, { fs: fileSystem });
  return clean;
}

function engineModeFor(modes, id) {
  return (modes && normalizeEngineMode(modes[id])) || DEFAULT_ENGINE_MODE;
}

/**
 * 「启动客户端」决策：不托管/未安装拒绝；增强模式带 CDP，普通模式不带。
 * 模式切换影响登录态（5.14.1+ 增强模式用独立 -dev.info 登录文件），由 UI 明示。
 */
function resolveLaunchClient({ mode, installed }) {
  const normalized = normalizeEngineMode(mode) || DEFAULT_ENGINE_MODE;
  if (normalized === ENGINE_MODES.UNMANAGED) return { ok: false, error: '该端为不托管模式，请先切换回增强或普通模式' };
  if (!installed) return { ok: false, error: '未检测到已安装的官方客户端' };
  return { ok: true, cdp: normalized === ENGINE_MODES.ENHANCED, mode: normalized };
}

/* ================= 跨端会话迁移（导出 → 导入链） ================= */

/**
 * 迁移决策：同引擎走面板内复制；WorkBuddy 与 CodeBuddy 会话结构不同，禁止直迁；
 * 不托管/未安装拒绝；ids 与密码必填。
 */
function resolveSessionMigration({ sourceId, targetId, ids, password, sourceEngine, targetEngine }) {
  if (!Array.isArray(ids) || !ids.length) return { ok: false, error: '未选择会话' };
  if (typeof password !== 'string' || password.length < 4) return { ok: false, error: '请输入至少 4 位归档密码' };
  if (!sourceEngine || !targetEngine) return { ok: false, error: '未知的源端或目标端' };
  if (sourceId === targetId) return { ok: false, error: '同端会话请在对应客户端的 WorkDaddy 面板里复制' };
  for (const engine of [sourceEngine, targetEngine]) {
    if (!engine.installed) return { ok: false, error: `「${engine.name}」未安装官方客户端` };
    if (engineModeFor({ [engine.id]: engine.mode }, engine.id) === ENGINE_MODES.UNMANAGED) {
      return { ok: false, error: `「${engine.name}」为不托管模式` };
    }
  }
  if (sourceEngine.kind !== targetEngine.kind) {
    return { ok: false, error: 'WorkBuddy 与 CodeBuddy 的会话结构不同，暂不支持跨产品族直接迁移' };
  }
  return { ok: true };
}

function summarizeSessions(engineResults, { limit = SESSIONS_PER_ENGINE_LIMIT } = {}) {
  const profiles = [];
  for (const result of Array.isArray(engineResults) ? engineResults : []) {
    if (!result || typeof result !== 'object') continue;
    const rows = Array.isArray(result.sessions) ? result.sessions : [];
    profiles.push({
      profileId: result.profileId,
      profileName: result.profileName || ENGINE_PROFILE_NAMES[result.profileId] || result.profileId,
      error: result.error || null,
      count: result.count != null ? result.count : rows.length,
      sessions: rows.slice(0, limit).map((row) => ({
        id: typeof row.id === 'string' ? row.id : '',
        title: typeof row.custom_title === 'string' && row.custom_title ? row.custom_title
          : typeof row.title === 'string' ? row.title : '(未命名)',
        status: typeof row.status === 'string' ? row.status : '',
        lastActivityAt: row.last_activity_at != null ? row.last_activity_at : row.updated_at || null,
        totalBytes: Number.isFinite(Number(row.totalBytes)) ? Number(row.totalBytes) : null,
      })).filter((row) => row.id),
    });
  }
  return { profiles };
}

/** 引擎导入接口的分帧载荷：4 字节大端长度 + JSON 元数据 + 归档字节。 */function buildSessionUploadBody(meta, archive) {
  const data = Buffer.from(JSON.stringify(meta || {}), 'utf8');
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(data.length);
  const body = Buffer.concat([prefix, data, Buffer.isBuffer(archive) ? archive : Buffer.from(archive || '')]);
  return body;
}

/* ================= CLI 轮换状态 ================= */

function readRotationState(dir, options = {}) {
  const fileSystem = options.fs || fs;
  let parsed = {};
  try { parsed = JSON.parse(fileSystem.readFileSync(path.join(dir, ROTATION_STATE_FILE), 'utf8')); } catch (_) {}
  const source = parsed && typeof parsed === 'object' ? parsed : {};
  return {
    config: normalizeRotationConfig(source.config),
    lastSwitchAt: Number.isFinite(Number(source.lastSwitchAt)) ? Number(source.lastSwitchAt) : 0,
    lastRunAt: Number.isFinite(Number(source.lastRunAt)) ? Number(source.lastRunAt) : 0,
    lastTargetUid: typeof source.lastTargetUid === 'string' ? source.lastTargetUid : '',
    log: Array.isArray(source.log) ? source.log.filter((entry) => entry && typeof entry === 'object').slice(-50) : [],
  };
}

function writeRotationState(dir, patch, options = {}) {
  const fileSystem = options.fs || fs;
  const next = { ...readRotationState(dir, options), ...patch };
  fileSystem.mkdirSync(dir, { recursive: true, mode: 0o700 });
  replaceFileWithRetry(path.join(dir, ROTATION_STATE_FILE), JSON.stringify(next, null, 2) + '\n', 0o600, { fs: fileSystem });
  return next;
}

/* ================= 存储占用统计 ================= */

/**
 * 有界目录用量统计：不跟随符号链接、条目与深度受限（防御符号链接与超深目录）。
 * 返回 { bytes, files, breakdown: [{ name, bytes, files }] }（breakdown 按大小降序）。
 */
function computeDirectoryUsage(dir, options = {}) {
  const fileSystem = options.fs || fs;
  const maxDepth = Number.isFinite(options.maxDepth) ? options.maxDepth : 8;
  const maxEntries = Number.isFinite(options.maxEntries) ? options.maxEntries : 200000;
  const root = String(dir || '');
  let visited = 0;
  let truncated = false;
  const walk = (current, depth, bucket) => {
    let entries;
    try { entries = fileSystem.readdirSync(current, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      if (visited >= maxEntries) { truncated = true; return; }
      visited += 1;
      if (entry.isSymbolicLink()) continue;
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (depth >= maxDepth) { truncated = true; continue; }
        const next = { bytes: 0, files: 0 };
        bucket.children.push({ name: entry.name, ...next, children: [] });
        walk(child, depth + 1, bucket.children[bucket.children.length - 1]);
        bucket.bytes += bucket.children[bucket.children.length - 1].bytes;
        bucket.files += bucket.children[bucket.children.length - 1].files;
      } else if (entry.isFile()) {
        let stat;
        try { stat = fileSystem.statSync(child); } catch (_) { continue; }
        bucket.bytes += stat.size;
        bucket.files += 1;
      }
    }
  };
  const rootBucket = { bytes: 0, files: 0, children: [] };
  walk(root, 0, rootBucket);
  const breakdown = rootBucket.children
    .map(({ name, bytes, files }) => ({ name, bytes, files }))
    .sort((a, b) => b.bytes - a.bytes);
  return { bytes: rootBucket.bytes, files: rootBucket.files, breakdown, truncated };
}

function summarizeStorage(engineResults) {
  const profiles = [];
  let totalBytes = 0;
  let totalFiles = 0;
  for (const result of Array.isArray(engineResults) ? engineResults : []) {
    if (!result || typeof result !== 'object') continue;
    totalBytes += result.bytes || 0;
    totalFiles += result.files || 0;
    profiles.push({
      profileId: result.profileId,
      profileName: result.profileName || ENGINE_PROFILE_NAMES[result.profileId] || result.profileId,
      error: result.error || null,
      bytes: result.bytes || 0,
      files: result.files || 0,
      truncated: result.truncated === true,
      cleanupSupported: result.cleanupSupported === true,
      breakdown: Array.isArray(result.breakdown) ? result.breakdown.slice(0, 8) : [],
    });
  }
  return { profiles, totals: { bytes: totalBytes, files: totalFiles } };
}

/* ================= 纯函数（供单测） ================= */

function defaultManagerPort() {
  return Number.isInteger(MANAGER_PORT) && MANAGER_PORT >= 1024 && MANAGER_PORT <= 65535 ? MANAGER_PORT : 47840;
}

function pickDisplayAccountName(account) {
  if (!account || typeof account !== 'object') return '';
  for (const key of ['name', 'nickname', 'email', 'phone', 'mobile', 'accountName']) {
    const value = account[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return typeof account.uid === 'string' ? account.uid : '';
}

function computeExpiringSoon(segments, now) {
  const current = typeof now === 'number' ? now : Date.now();
  const deadline = current + EXPIRING_SOON_DAYS * DAY_MS;
  const list = Array.isArray(segments) ? segments : [];
  return list.filter((segment) => {
    if (!segment || typeof segment !== 'object') return false;
    const expiresAt = Date.parse(segment.expiresAt);
    if (!Number.isFinite(expiresAt)) return false;
    const remaining = Number(segment.remaining);
    if (Number.isFinite(remaining) ? remaining <= 0 : false) return false;
    return expiresAt >= current && expiresAt <= deadline;
  }).map((segment) => ({ remaining: Number(segment.remaining) || 0, expiresAt: segment.expiresAt }));
}

/**
 * 聚合四端积分只读汇总。输入各引擎 /api/accounts 的投影结果：
 *   [{ profileId, profileName, error?, accounts: [{uid, credits, creditUnlimited, creditSegments}] }]
 * 口径与面板一致：401/身份过期账号标「不可用」，不计为 0；不限量单独计数。
 */
function summarizeCredits(engineResults, now) {
  const profiles = [];
  let totalCredits = 0;
  let totalAccounts = 0;
  let unavailableAccounts = 0;
  let unlimitedAccounts = 0;
  const expiringSoon = [];
  for (const result of Array.isArray(engineResults) ? engineResults : []) {
    if (!result || typeof result !== 'object') continue;
    const entry = {
      profileId: result.profileId,
      profileName: result.profileName || ENGINE_PROFILE_NAMES[result.profileId] || result.profileId,
      error: result.error || null,
      accountCount: Array.isArray(result.accounts) ? result.accounts.length : 0,
      accounts: [],
    };
    if (Array.isArray(result.accounts)) {
      for (const account of result.accounts) {
        if (!account || typeof account !== 'object') continue;
        totalAccounts += 1;
        const unlimited = account.creditUnlimited === true;
        const hasCredit = Number.isFinite(Number(account.credits));
        const record = {
          uid: typeof account.uid === 'string' ? account.uid : '',
          name: pickDisplayAccountName(account),
          unlimited,
          credits: hasCredit ? Number(account.credits) : null,
          expiringSoon: unlimited ? [] : computeExpiringSoon(account.creditSegments, now),
          todayUsage: account.todayUsage && typeof account.todayUsage === 'object' ? account.todayUsage : null,
        };
        if (!unlimited && !hasCredit) {
          entry.error = entry.error || (result.error ? result.error : null);
          unavailableAccounts += 1;
          record.unavailable = true;
        } else if (unlimited) {
          unlimitedAccounts += 1;
        } else {
          totalCredits += record.credits;
        }
        entry.accounts.push(record);
        for (const segment of record.expiringSoon) {
          expiringSoon.push({ profileId: entry.profileId, profileName: entry.profileName, uid: record.uid, name: record.name, ...segment });
        }
      }
    }
    profiles.push(entry);
  }
  return {
    profiles,
    totals: { credits: totalCredits, accounts: totalAccounts, unavailable: unavailableAccounts, unlimited: unlimitedAccounts },
    expiringSoon,
  };
}

/**
 * 总控启动模式决策。claim 固定为 unified：
 *   无标记 → adopt（首个运行的总控写入 unified）；unified → ok；
 *   split → 拒绝（除非显式 adopt，即用户确认切换）。
 */
function resolveManagerStartup(record, { adopt = false } = {}) {
  if (!record) return { action: 'adopt', reason: '共享根暂无形态标记，总控将写入 unified' };
  if (record.mode === MODES.UNIFIED) return { action: 'ok', reason: '' };
  if (adopt) return { action: 'adopt', reason: '用户确认切换：split 标记将改为 unified' };
  const permission = resolveLaunchPermission(record, MODES.UNIFIED);
  return {
    action: 'refuse',
    reason: `安装形态冲突：数据根已标记为 ${permission.conflict}，总控以 unified 启动被拒绝。` +
      '请先停止并卸载分立版，或使用切换入口（WBSWITCH_MANAGER_ADOPT=1）。',
  };
}

function engineConfigs(options = {}) {
  const exists = typeof options.exists === 'function' ? options.exists : (file) => {
    try { return fs.existsSync(file); } catch (_) { return false; }
  };
  return ENGINE_IDS.map((id) => {
    const profile = getProfile(id);
    const appPath = resolveProfileAppPath(profile) || profile.appPath || '';
    return {
      id,
      name: profile.name || ENGINE_PROFILE_NAMES[id],
      kind: profile.kind,
      uiPort: PROFILE_UI_PORTS[id][0],
      dataDir: profileDataDir(profile),
      appPath,
      installed: !!appPath && exists(appPath),
    };
  });
}

function managerTokenHeaderValue(req, header) {
  return String((req && req.headers && req.headers[header]) || '');
}

function tokenMatches(supplied, expected) {
  const actual = Buffer.from(String(supplied || ''), 'utf8');
  const wanted = Buffer.from(String(expected || ''), 'utf8');
  return actual.length > 0 && actual.length === wanted.length && crypto.timingSafeEqual(actual, wanted);
}

/** 管理端鉴权：改状态路由必须带 token；跨 Origin 一律拒绝（页面同源部署）。 */
function authorizeManagerMutation(req, expectedToken) {
  const origin = String((req && req.headers && req.headers.origin) || '');
  if (origin) {
    try {
      const parsed = new URL(origin);
      const host = String(parsed.hostname || '').toLowerCase();
      const port = String(parsed.port || (parsed.protocol === 'https:' ? '443' : '80'));
      if (!((host === '127.0.0.1' || host === 'localhost' || host === '[::1]') && port === String(defaultManagerPort()))) return false;
    } catch (_) {
      return false;
    }
  }
  return tokenMatches(managerTokenHeaderValue(req, 'x-manager-token'), expectedToken);
}

/* ================= 引擎编排 ================= */

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}\n`;
  try { fs.appendFileSync(MANAGER_LOG_FILE, line); } catch (_) {}
  try { process.stdout.write(line); } catch (_) {}
}

function readEngineToken(dataDir) {
  try {
    const value = fs.readFileSync(path.join(dataDir, '.api-token'), 'utf8').trim();
    return value || null;
  } catch (_) {
    return null;
  }
}

function createEngineSupervisor(config, options = {}) {
  const spawnFn = options.spawn || spawn;
  const fetchStatus = options.fetchStatus || fetchEngineStatus;
  const childRef = { current: null };
  return {
    id: config.id,
    config,
    isRunning() { return !!childRef.current && childRef.current.exitCode === null && !childRef.current.killed; },
    start() {
      if (this.isRunning()) return { ok: true, already: true };
      fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
      const child = spawnFn(process.execPath, ['--experimental-sqlite', path.join(__dirname, 'daemon.js')], {
        cwd: __dirname,
        stdio: 'ignore',
        windowsHide: true,
        env: Object.assign({}, process.env, {
          WBSWITCH_PROFILE: config.id,
          WBSWITCH_PORT: String(config.uiPort),
          WBSWITCH_LAUNCH_FORM: MODES.UNIFIED,
        }),
      });
      childRef.current = child;
      child.once('exit', () => { childRef.current = null; });
      return { ok: true, pid: child.pid };
    },
    async stop() {
      const child = childRef.current;
      if (!child) return { ok: true, already: true };
      try { child.kill(); } catch (_) {}
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && child.exitCode === null) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      if (child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch (_) {}
      }
      childRef.current = null;
      return { ok: true };
    },
    async status() {
      const running = this.isRunning();
      const remote = await fetchStatus(config.uiPort);
      return {
        id: config.id,
        name: config.name,
        uiPort: config.uiPort,
        dataDir: config.dataDir,
        installed: config.installed,
        appPath: config.appPath,
        supervised: running,
        apiOk: !!(remote && remote.ok),
        version: remote && remote.version || null,
        clientRunning: !!(remote && remote.client && remote.client.running),
        cdpConnected: !!(remote && remote.cdp && remote.cdp.connected),
        needsDebugRelaunch: !!(remote && remote.client && remote.client.needsDebugRelaunch),
        developmentAuth: !!(remote && remote.client && remote.client.developmentAuth),
      };
    },
    /** 通过引擎的 loopback 公开路由启动客户端（引擎已运行）；cdp=false 为普通模式。 */
    launchClient(cdp) {
      return postEngineJson(config.uiPort, '/api/client/launch', { cdp: cdp === true });
    },
    /** 会话列表（range=all 表示不过滤时间）。 */
    fetchSessions(range) {
      return getEngineJson(config.uiPort, '/api/sessions?range=' + encodeURIComponent(range || '30d'), readEngineToken(config.dataDir));
    },
    /** 流式导出会话归档（非后台任务，直接返回归档字节与数量）。 */
    exportSessionsArchive({ ids, password, includeAttachments } = {}, options = {}) {
      const timeoutMs = options.timeoutMs || 10 * 60 * 1000;
      const token = readEngineToken(config.dataDir);
      const payload = JSON.stringify({ ids, password, includeAttachments: includeAttachments !== false });
      return new Promise((resolve) => {
        const req = http.request({
          host: HOST, port: config.uiPort, path: '/api/sessions/export', method: 'POST', timeout: timeoutMs,
          headers: {
            'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
            ...(token ? { 'X-WorkDaddy-Token': token } : {}),
          },
        }, (res) => {
          if (res.statusCode !== 200) {
            let data = '';
            res.on('data', (c) => { data += c; });
            res.on('end', () => {
              let parsed = {}; try { parsed = JSON.parse(data); } catch (_) {}
              resolve({ status: res.statusCode, error: parsed.error || `引擎返回 ${res.statusCode}` });
            });
            return;
          }
          const count = parseInt(res.headers['x-workdaddy-count'] || '0', 10) || 0;
          const chunks = [];
          let bytes = 0;
          res.on('data', (chunk) => {
            bytes += chunk.length;
            if (bytes > MAX_MIGRATE_ARCHIVE_BYTES) { req.destroy(); resolve({ status: 413, error: '归档超出迁移大小上限' }); return; }
            chunks.push(chunk);
          });
          res.on('end', () => resolve({ status: 200, count, archive: Buffer.concat(chunks) }));
        });
        req.on('timeout', () => { req.destroy(); resolve({ status: 0, error: '导出超时' }); });
        req.on('error', (error) => resolve({ status: 0, error: String((error && error.message) || error) }));
        req.end(payload);
      });
    },
    /** 分帧上传归档到目标引擎 /api/sessions/import。 */
    importSessionsArchive(archiveBody, options = {}) {
      const timeoutMs = options.timeoutMs || 10 * 60 * 1000;
      const token = readEngineToken(config.dataDir);
      return new Promise((resolve) => {
        const req = http.request({
          host: HOST, port: config.uiPort, path: '/api/sessions/import', method: 'POST', timeout: timeoutMs,
          headers: {
            'Content-Type': 'application/octet-stream', 'Content-Length': archiveBody.length,
            ...(token ? { 'X-WorkDaddy-Token': token } : {}),
          },
        }, (res) => {
          let data = '';
          res.on('data', (c) => { data += c; });
          res.on('end', () => {
            let parsed = {}; try { parsed = JSON.parse(data); } catch (_) {}
            resolve({ status: res.statusCode, body: parsed });
          });
        });
        req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: { ok: false, error: '导入超时' } }); });
        req.on('error', (error) => resolve({ status: 0, body: { ok: false, error: String((error && error.message) || error) } }));
        req.end(archiveBody);
      });
    },
    /** 数据目录用量统计（带 5 分钟缓存；不跟随符号链接）。 */
    storageUsage() {
      const cacheKey = config.id + '|' + config.dataDir;
      const cached = storageCache.get(cacheKey);
      if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.value;
      const value = computeDirectoryUsage(config.dataDir, { fs: options.fs });
      storageCache.set(cacheKey, { at: Date.now(), value });
      return value;
    },
    /** 引擎侧临时文件清理（仅 Windows WorkBuddy 系支持，返回引擎原响应）。 */
    cleanupTemp() {
      return postEngineJson(config.uiPort, '/api/client-temp', { pending: true }, { timeoutMs: 15000, token: readEngineToken(config.dataDir) });
    },
  };
}

function fetchEngineStatus(port, options = {}) {
  const timeoutMs = options.timeoutMs || 1500;
  return new Promise((resolve) => {
    const req = http.get({ host: HOST, port, path: '/api/status', timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch (_) { resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

function getEngineJson(port, requestPath, token, options = {}) {
  const timeoutMs = options.timeoutMs || 8000;
  return new Promise((resolve) => {
    const req = http.get({
      host: HOST, port, path: requestPath, timeout: timeoutMs,
      headers: token ? { 'X-WorkDaddy-Token': token } : {},
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(null);
        try { resolve(JSON.parse(data)); } catch (_) { resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

function postEngineJson(port, requestPath, body, options = {}) {  const timeoutMs = options.timeoutMs || 20000;
  return new Promise((resolve) => {
    const payload = JSON.stringify(body || {});
    const req = http.request({
      host: HOST, port, path: requestPath, method: 'POST', timeout: timeoutMs,
      headers: {
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
        ...(options.token ? { 'X-WorkDaddy-Token': options.token } : {}),
      },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(data); } catch (_) {}
        resolve({ status: res.statusCode, body: parsed || {} });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: { ok: false, error: '引擎响应超时' } }); });
    req.on('error', (error) => resolve({ status: 0, body: { ok: false, error: String((error && error.message) || error) } }));
    req.end(payload);
  });
}

async function fetchEngineAccounts(engine, options = {}) {
  const token = readEngineToken(engine.config.dataDir);
  if (!token) return { profileId: engine.id, profileName: engine.config.name, error: '引擎尚未运行过（缺少 .api-token）', accounts: [] };
  const timeoutMs = options.timeoutMs || 6000;
  return new Promise((resolve) => {
    const req = http.get({
      host: HOST, port: engine.config.uiPort, path: '/api/accounts', timeout: timeoutMs,
      headers: { 'X-WorkDaddy-Token': token },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve({ profileId: engine.id, profileName: engine.config.name, error: `引擎返回 ${res.statusCode}`, accounts: [] });
        try {
          const parsed = JSON.parse(data);
          resolve({ profileId: engine.id, profileName: engine.config.name, accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [], currentUid: parsed.current && parsed.current.uid || null });
        } catch (_) {
          resolve({ profileId: engine.id, profileName: engine.config.name, error: '引擎响应无法解析', accounts: [] });
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ profileId: engine.id, profileName: engine.config.name, error: '引擎响应超时', accounts: [] }); });
    req.on('error', () => resolve({ profileId: engine.id, profileName: engine.config.name, error: '引擎不可达', accounts: [] }));
  });
}

/* ================= 总控 HTTP 服务 ================= */

function managerToken() {
  try {
    const existing = fs.readFileSync(MANAGER_TOKEN_FILE, 'utf8').trim();
    if (existing) return existing;
  } catch (_) {}
  const token = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(SHARED_DIR, { recursive: true, mode: 0o700 });
  replaceFileWithRetry(MANAGER_TOKEN_FILE, token + '\n', 0o600);
  return token;
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function readBody(req, options = {}) {
  const limit = options.limit || 1024 * 1024;
  return new Promise((resolve, reject) => {
    let data = '';
    let bytes = 0;
    req.on('data', (c) => {
      bytes += c.length;
      if (bytes > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      data += c;
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch (_) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function managerPage(token) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>WorkDaddy 独立版</title>
<style>
:root { color-scheme: light dark; }
body { margin:0; padding:20px; font:13px/1.6 -apple-system,'Segoe UI','Microsoft YaHei',sans-serif; background:transparent; color:#1f2328; }
@media (prefers-color-scheme: dark) { body { background:#14161a; color:#e6e6e6; } }
h1 { font-size:16px; margin:0 0 4px; }
.sub { color:#888; font-size:12px; margin-bottom:16px; }
.card { border:1px solid #8883; border-radius:10px; padding:12px 14px; margin-bottom:14px; background:#8881; }
table { width:100%; border-collapse:collapse; font-size:12px; }
th,td { text-align:left; padding:4px 8px; border-bottom:1px solid #8882; white-space:nowrap; }
th { color:#888; font-weight:600; }
button { font-size:12px; padding:3px 10px; border-radius:7px; border:1px solid #8886; background:transparent; color:inherit; cursor:pointer; }
button:hover { background:#8883; }
button:disabled { opacity:.5; cursor:default; }
.badge { display:inline-block; padding:0 8px; border-radius:99px; font-size:11px; border:1px solid #8886; }
.ok { color:#1a7f37; } .warn { color:#b58118; } .err { color:#cf222e; }
.muted { color:#888; }
.tot { font-size:14px; }
.nowrap { white-space:normal; }
</style></head><body>
<h1>WorkDaddy 独立版</h1>
<div class="sub">总控 v${MANAGER_VERSION} · 引擎与账号数据全部在本机 · 积分汇总为只读展示</div>
<div class="card" id="modeCard"><b>安装形态：</b><span id="modeText" class="muted">加载中…</span>
  <span id="modeActions"></span></div>
<div class="card"><b>引擎</b><table id="engines"><thead><tr>
  <th>客户端</th><th>状态</th><th>端口</th><th>客户端</th><th>CDP</th><th>版本</th><th>操作</th>
</tr></thead><tbody id="engineRows"><tr><td colspan="8" class="muted">加载中…</td></tr></tbody></table></div>
<div class="card"><b>积分汇总</b> <span class="muted">（缓存投影，刷新走各引擎）</span>
  <button id="refreshCredits">刷新</button>
  <div class="tot" id="totals">—</div>
  <table id="credits"><thead><tr><th>端</th><th>账号</th><th>积分</th><th>临期（7 天内）</th><th>今日消耗</th></tr></thead>
  <tbody id="creditRows"><tr><td colspan="5" class="muted">—</td></tr></tbody></table></div>
<div class="card"><b>官方 CLI 切换</b> <span class="muted">（CodeBuddy CN 国内版命令行；免打开客户端切换登录文件）</span>
  <button id="cliRefresh">刷新账号</button>
  <span class="muted" id="cliAuthFile"></span>
  <table id="cliAccounts"><thead><tr><th>账号</th><th>uid</th><th>操作</th></tr></thead>
  <tbody id="cliRows"><tr><td colspan="3" class="muted">—</td></tr></tbody></table>
  <div class="muted">写入官方 CLI 登录文件并保留其原有结构；CLI 已主动退出时不会自动登回。</div>
  <div style="margin-top:8px"><b>自动轮换</b>
    <label class="mode"><input id="rotationEnabled" type="checkbox">启用</label>
    间隔 <input id="rotationInterval" size="4" title="分钟（≥15）"> 分钟
    冷却 <input id="rotationCooldown" size="4" title="分钟"> 分钟
    <button id="rotationSave">保存配置</button>
    <button id="rotationRun">立即轮换</button>
    <button id="rotationPreview">预览决策</button>
    <div id="rotationPreviewText" class="muted"></div>
    <div id="rotationLog" class="muted nowrap"></div>
  </div>
</div>
<div class="card"><b>版本与更新</b> <span class="muted">（独立版统一更新通道：四端引擎不再各自更新）</span>
  <div>当前总控版本：<b id="updateCurrent">—</b></div>
  <button id="updateCheck">检查更新</button>
  <button id="updateDownload" disabled>下载更新</button>
  <button id="updateApply" disabled>安装更新</button>
  <div class="muted" id="updateStatus"></div>
</div>
<div class="card"><b>VS Code 扩展切换</b> <span class="muted">（CodeBuddy CN 国内版账号 → VS Code 插件；写入前需退出 VS Code）</span>
  <button id="vscodeRefresh">刷新状态</button>
  <span class="muted" id="vscodeStatus"></span>
  <table id="vscodeRows"><thead><tr><th>账号</th><th>uid</th><th>操作</th></tr></thead>
  <tbody id="vscodeAccountRows"><tr><td colspan="3" class="muted">—</td></tr></tbody></table>
  <div class="muted">读取 VS Code SafeStorage 密文并合并目标账号凭据后回写；VS Code 运行中时拒绝写入（总控不杀进程）。JetBrains 插件端暂未支持。</div>
</div>
<div class="card"><b>存储占用</b> <span class="muted">（各引擎数据目录，5 分钟缓存）</span>
  <button id="storageRefresh">重新统计</button>
  <div class="tot" id="storageTotals">—</div>
  <table id="storage"><thead><tr><th>端</th><th>占用</th><th>主要目录</th><th>操作</th></tr></thead>
  <tbody id="storageRows"><tr><td colspan="4" class="muted">—</td></tr></tbody></table></div>
<div class="card"><b>会话迁移</b> <span class="muted">（同产品族内导出 → 导入，归档经密码加密）</span>
  <button id="migrateRefresh">刷新列表</button>
  <table id="sessions"><thead><tr><th>端</th><th>会话（点击加入迁移）</th><th>大小</th></tr></thead>
  <tbody id="sessionRows"><tr><td colspan="3" class="muted">—</td></tr></tbody></table>
  <div style="margin-top:8px">
    源端 <select id="migrateSource"></select>
    目标端 <select id="migrateTarget"></select>
    归档密码 <input id="migratePassword" type="password" size="12">
    目标账号 uid（可选） <input id="migrateUid" size="16">
    <label class="mode"><input id="migrateNoAttachments" type="checkbox">不含附件</label>
    <button id="migrateRun">迁移所选</button>
    <span id="migrateStatus" class="muted"></span>
  </div>
  <textarea id="migrateIds" rows="2" style="width:100%;margin-top:6px" placeholder="会话 ID（点击上方会话自动填入，逗号分隔）"></textarea>
  <div class="muted">说明：仅支持同产品族（WorkBuddy ↔ WorkBuddy AI）；CodeBuddy 端暂不参与迁移。目标端会把会话复制为新 ID，不改动源端。</div>
</div>
<script>
const TOKEN = ${JSON.stringify(token)};
const $ = (id) => document.getElementById(id);
const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
async function api(path, options = {}) {
  const res = await fetch(path, { ...options, headers: { 'X-Manager-Token': TOKEN, 'Content-Type': 'application/json', ...(options.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}
const badge = (text, cls) => '<span class="badge ' + (cls || '') + '">' + text + '</span>';
async function loadOverview() {
  const data = await api('/api/overview');
  $('modeText').textContent = data.mode ? (data.mode + '（' + (data.modeVersion || '') + '）') : '未标记';
  const switchBtn = data.mode === 'unified' ? '' : ' <button id="adoptBtn">切换为独立版</button>';
  $('modeActions').innerHTML = switchBtn;
  const adopt = $('adoptBtn');
  if (adopt) adopt.onclick = () => { if (confirm('确认切换为独立版？将停止全部引擎并改写形态标记。')) api('/api/switch-mode', { method: 'POST', body: '{}' }).then(loadOverview).catch(alert); };
  const rows = data.engines.map((e) => {
    const state = e.supervised ? badge('运行中', 'ok') : (e.installed ? badge('已停止', 'muted') : badge('未安装', 'err'));
    const eid = esc(e.id), ename = esc(e.name);
    const client = e.installed ? (e.clientRunning ? badge('运行中', 'ok') : badge('未运行', 'muted')) : badge('未安装', 'err');
    const cdp = !e.installed ? '—' : (e.cdpConnected ? badge('已连接', 'ok') : (e.needsDebugRelaunch ? badge('需恢复', 'warn') : badge('未连接', 'muted')));
    const launch = e.installed && e.mode !== 'unmanaged'
      ? '<button data-launch="' + eid + '"' + (e.clientRunning ? ' title="客户端已在运行"' : '') + '>启动客户端</button>' : '';
    const action = e.installed
      ? (e.supervised ? '<button data-stop="' + eid + '">停止引擎</button>' : '<button data-start="' + eid + '">启动引擎</button>') : '—';
    const modeLabel = { enhanced: '增强', normal: '普通', unmanaged: '不托管' };
    const modes = ['enhanced', 'normal', 'unmanaged'].map((m) =>
      '<label class="mode"><input type="radio" name="mode-' + e.id + '" value="' + m + '"' + (e.mode === m ? ' checked' : '') + '>' + modeLabel[m] + '</label>').join('');
    return '<tr><td>' + ename + '</td><td>' + state + '</td><td>' + (e.supervised ? esc(e.uiPort) : '—') + '</td><td>' + client + '</td><td>' + cdp + '</td><td class="muted">' + esc(e.version || '—') + '</td><td>' + action + ' ' + launch + '</td><td>' + modes + '</td></tr>';
  }).join('');
  $('engineRows').innerHTML = rows || '<tr><td colspan="8" class="muted">无</td></tr>';
  document.querySelectorAll('[data-start]').forEach((b) => { b.onclick = () => { b.disabled = true; api('/api/engines/' + b.dataset.start + '/start', { method: 'POST', body: '{}' }).then(loadOverview).catch(alert); }; });
  document.querySelectorAll('[data-stop]').forEach((b) => { b.onclick = () => { b.disabled = true; api('/api/engines/' + b.dataset.stop + '/stop', { method: 'POST', body: '{}' }).then(loadOverview).catch(alert); }; });
  document.querySelectorAll('[data-launch]').forEach((b) => { b.onclick = () => { b.disabled = true; api('/api/engines/' + b.dataset.launch + '/launch-client', { method: 'POST', body: '{}' }).then(loadOverview).catch(alert); }; });
  document.querySelectorAll('input[name^="mode-"]').forEach((input) => {
    input.onchange = () => {
      const id = input.name.slice('mode-'.length);
      if (input.value === 'unmanaged' && !confirm('不托管后该端引擎与客户端都不会被启动，确认？')) { loadOverview(); return; }
      api('/api/engines/' + id + '/mode', { method: 'POST', body: JSON.stringify({ mode: input.value }) }).then(loadOverview).catch(alert);
    };
  });
}
const fmtBytes = (n) => n >= 1073741824 ? (n / 1073741824).toFixed(2) + ' GB' : n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B';
async function loadStorage() {
  $('storageRefresh').disabled = true;
  try {
    const data = await api('/api/storage/overview');
    $('storageTotals').textContent = '合计 ' + fmtBytes(data.totals.bytes) + '（' + data.totals.files.toLocaleString() + ' 个文件）';
    const rows = data.profiles.map((p) => {
      const main = p.error ? '<span class="err">' + esc(p.error) + '</span>'
        : p.breakdown.slice(0, 3).map((b) => esc(b.name) + ' ' + fmtBytes(b.bytes)).join('、') || '—';
      const cleanup = p.cleanupSupported ? '<button data-cleanup="' + esc(p.profileId) + '">清理临时文件</button>' : '—';
      return '<tr><td>' + esc(p.profileName) + '</td><td>' + fmtBytes(p.bytes) + (p.truncated ? ' <span class="warn">(截断)</span>' : '') + '</td><td class="nowrap">' + main + '</td><td>' + cleanup + '</td></tr>';
    }).join('');
    $('storageRows').innerHTML = rows || '<tr><td colspan="4" class="muted">—</td></tr>';
    document.querySelectorAll('[data-cleanup]').forEach((b) => {
      b.onclick = () => {
        b.disabled = true;
        api('/api/engines/' + b.dataset.cleanup + '/cleanup-temp', { method: 'POST', body: '{}' })
          .then(() => { storageCacheBust(); loadStorage(); })
          .catch(alert);
      };
    });
  } catch (e) { $('storageTotals').textContent = '统计失败：' + e.message; }
  $('storageRefresh').disabled = false;
}
function storageCacheBust() { api('/api/storage/refresh', { method: 'POST', body: '{}' }).catch(() => {}); }
$('storageRefresh').onclick = () => { storageCacheBust(); loadStorage(); };
async function loadCliAccounts() {
  const box = $('cliRows');
  box.innerHTML = '<tr><td colspan="3" class="muted">加载中…</td></tr>';
  try {
    const data = await api('/api/cli/accounts?sourceId=codebuddy-cn');
    $('cliAuthFile').textContent = data.cliAuthFile || '';
    box.innerHTML = data.accounts.map((a) =>
      '<tr><td>' + esc(a.nickname || a.uid) + '</td><td class="muted">' + esc(a.uid) + '</td><td><button data-cli="' + esc(a.uid) + '">切换</button></td></tr>'
    ).join('') || '<tr><td colspan="3" class="muted">暂无可切换账号（需先在 CodeBuddy CN 端备份账号）</td></tr>';
    box.querySelectorAll('[data-cli]').forEach((b) => {
      b.onclick = () => {
        b.disabled = true;
        api('/api/engines/codebuddy-cn/cli-switch', { method: 'POST', body: JSON.stringify({ uid: b.dataset.cli }) })
          .then((data) => { alert(data.switched ? '已切换官方 CLI 账号' : '已是该账号（无需变更）'); })
          .catch(alert)
          .finally(() => { b.disabled = false; });
      };
    });
  } catch (e) { box.innerHTML = '<tr><td colspan="3" class="muted">' + e.message + '</td></tr>'; }
}
$('cliRefresh').onclick = loadCliAccounts;
async function loadRotation() {
  try {
    const data = await api('/api/cli/rotation');
    $('rotationEnabled').checked = data.config.enabled;
    $('rotationInterval').value = data.config.intervalMinutes;
    $('rotationCooldown').value = data.config.cooldownMinutes;
    const decisionText = { switch: '将切换到 ' + (data.preview.targetUid || '?'), skip: '跳过（' + (data.preview.reason || '') + '）' };
    $('rotationPreviewText').textContent = '当前决策: ' + (decisionText[data.preview.action] || data.preview.action);
    $('rotationLog').textContent = (data.log || []).slice(-5).map((e) => new Date(e.at).toLocaleString() + ' ' + e.action + (e.reason ? '（' + e.reason + '）' : '') + (e.targetUid ? ' → ' + e.targetUid : '')).join(' ｜ ');
  } catch (_) { /* CLI 轮换卡片失败静默，主卡片不受影响 */ }
}
$('rotationSave').onclick = () => {
  api('/api/cli/rotation/config', { method: 'POST', body: JSON.stringify({ enabled: $('rotationEnabled').checked, intervalMinutes: Number($('rotationInterval').value) || undefined, cooldownMinutes: Number($('rotationCooldown').value) || undefined }) })
    .then(loadRotation).catch(alert);
};
$('rotationRun').onclick = () => {
  $('rotationRun').disabled = true;
  api('/api/cli/rotation/run', { method: 'POST', body: '{}' }).then((data) => { loadRotation(); loadCliAccounts(); alert(data.decision && data.decision.action === 'switch' ? '已切换到 ' + data.decision.targetUid : '跳过：' + (data.decision && data.decision.reason || data.error || '')); }).catch(alert).finally(() => { $('rotationRun').disabled = false; });
};
$('rotationPreview').onclick = () => { api('/api/cli/rotation/run', { method: 'POST', body: JSON.stringify({ dryRun: true }) }).then(loadRotation).catch(alert); };
async function loadVscodeAccounts() {
  const statusEl = $('vscodeStatus');
  try {
    const status = await api('/api/vscode/status');
    statusEl.textContent = (status.dataDir || '未找到 VS Code 数据目录') + (status.vscodeRunning ? ' · VS Code 运行中（拒绝写入）' : '');
    if (!status.dataDir) { $('vscodeAccountRows').innerHTML = '<tr><td colspan="3" class="muted">未检测到 VS Code</td></tr>'; return; }
    const data = await api('/api/cli/accounts?sourceId=codebuddy-cn');
    $('vscodeAccountRows').innerHTML = data.accounts.map((a) =>
      '<tr><td>' + esc(a.nickname || a.uid) + '</td><td class="muted">' + esc(a.uid) + '</td><td><button data-vsc="' + esc(a.uid) + '">切换</button></td></tr>'
    ).join('') || '<tr><td colspan="3" class="muted">暂无可切换账号</td></tr>';
    $('vscodeAccountRows').querySelectorAll('[data-vsc]').forEach((b) => {
      b.onclick = () => {
        b.disabled = true;
        api('/api/engines/codebuddy-cn/vscode-switch', { method: 'POST', body: JSON.stringify({ uid: b.dataset.vsc }) })
          .then(() => { alert('已切换 VS Code 扩展账号；重新打开 VS Code 生效'); loadVscodeAccounts(); })
          .catch(alert)
          .finally(() => { b.disabled = false; });
      };
    });
  } catch (e) { statusEl.textContent = e.message; }
}
$('vscodeRefresh').onclick = loadVscodeAccounts;
let updateState = null;
async function refreshUpdate(force) {
  const statusEl = $('updateStatus');
  statusEl.textContent = '检查中…';
  try {
    const data = await api('/api/update/check' + (force ? '?force=1' : ''));
    updateState = data;
    $('updateCurrent').textContent = data.current || '';
    if (!data.ok) { statusEl.textContent = '检查失败：' + (data.error || ''); $('updateDownload').disabled = true; $('updateApply').disabled = true; return; }
    if (data.hasUpdate) {
      statusEl.textContent = '发现新版本 ' + data.latest + '（' + (data.asset && data.asset.name) + '，源：' + data.source + '）';
      $('updateDownload').disabled = false;
    } else {
      statusEl.textContent = '已是最新（' + data.latest + '）';
      $('updateDownload').disabled = true; $('updateApply').disabled = true;
    }
  } catch (e) { statusEl.textContent = e.message; }
}
$('updateCheck').onclick = () => refreshUpdate(true);
$('updateDownload').onclick = () => {
  $('updateDownload').disabled = true;
  $('updateStatus').textContent = '下载中（校验 SHA-256）…';
  api('/api/update/download', { method: 'POST', body: '{}' })
    .then((data) => { $('updateStatus').textContent = '已下载并校验：' + data.file + '（' + data.bytes + ' 字节）'; $('updateApply').disabled = false; })
    .catch((e) => { $('updateStatus').textContent = e.message; $('updateDownload').disabled = false; });
};
$('updateApply').onclick = () => {
  $('updateApply').disabled = true;
  api('/api/update/apply', { method: 'POST', body: '{}' })
    .then((data) => { $('updateStatus').textContent = data.kind === 'manual' ? (data.note + '：' + data.command + ' ' + data.args.join(' ')) : (data.note || '已启动更新'); })
    .catch((e) => { $('updateStatus').textContent = e.message; $('updateApply').disabled = false; });
};
setTimeout(() => refreshUpdate(false), 2500);
let sessionData = { profiles: [] };
async function loadSessions() {
  const box = $('sessionRows');
  box.innerHTML = '<tr><td colspan="3" class="muted">加载中…</td></tr>';
  try {
    const data = await api('/api/sessions/overview');
    sessionData = data;
    const rows = [];
    for (const p of data.profiles) {
      if (p.error) rows.push('<tr><td>' + esc(p.profileName) + '</td><td colspan="2" class="err nowrap">' + esc(p.error) + '</td></tr>');
      for (const s of p.sessions) {
        rows.push('<tr><td>' + esc(p.profileName) + '</td><td class="nowrap"><a href="#" data-sid="' + esc(s.id) + '" data-spname="' + esc(p.profileName) + '">' + esc(s.title) + '</a></td><td class="muted">' + (s.totalBytes != null ? (s.totalBytes / 1048576).toFixed(1) + ' MB' : '—') + '</td></tr>');
      }
    }
    box.innerHTML = rows.join('') || '<tr><td colspan="3" class="muted">各端暂无近期会话</td></tr>';
    box.querySelectorAll('[data-sid]').forEach((a) => {
      a.onclick = (ev) => { ev.preventDefault(); $('migrateIds').value = ($('migrateIds').value ? $('migrateIds').value + ', ' : '') + a.dataset.sid; };
    });
    const options = data.profiles.map((p) => '<option value="' + esc(p.profileId) + '">' + esc(p.profileName) + '</option>').join('');
    $('migrateSource').innerHTML = options; $('migrateTarget').innerHTML = options;
    if (!$('migrateSource').value && data.profiles.length) $('migrateSource').value = data.profiles[0].profileId;
    if (data.profiles.length > 1) $('migrateTarget').value = data.profiles[1].profileId;
  } catch (e) { box.innerHTML = '<tr><td colspan="3" class="err">' + e.message + '</td></tr>'; }
}
$('migrateRun').onclick = () => {
  const ids = $('migrateIds').value.split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
  const payload = {
    sourceId: $('migrateSource').value, targetId: $('migrateTarget').value, ids,
    password: $('migratePassword').value, targetUid: $('migrateUid').value || undefined,
    includeAttachments: !$('migrateNoAttachments').checked,
  };
  if (!ids.length) return alert('请先从会话列表点击要迁移的会话');
  if (payload.password && payload.password.length < 4) return alert('归档密码至少 4 位');
  if (payload.sourceId === payload.targetId) return alert('源端与目标端相同；同端复制请在对应面板操作');
  $('migrateRun').disabled = true; $('migrateStatus').textContent = '导出并导入中，请稍候…';
  api('/api/sessions/migrate', { method: 'POST', body: JSON.stringify(payload) })
    .then((data) => { $('migrateStatus').textContent = '完成：导入 ' + data.count + ' 个，失败 ' + (data.failed || 0) + ' 个'; loadSessions(); })
    .catch((e) => { $('migrateStatus').textContent = ''; alert(e.message); })
    .finally(() => { $('migrateRun').disabled = false; });
};
$('migrateRefresh').onclick = loadSessions;
async function loadCredits() {
  $('refreshCredits').disabled = true;
  try {
    const data = await api('/api/credits/summary');
    const t = data.totals;
    $('totals').textContent = '可用积分合计 ' + t.credits.toLocaleString() + ' · 账号 ' + t.accounts + '（不可用 ' + t.unavailable + ' · 不限量 ' + t.unlimited + '）';
    const rows = [];
    for (const p of data.profiles) {
      if (p.error && !p.accounts.length) rows.push('<tr><td>' + esc(p.profileName) + '</td><td colspan="4" class="err nowrap">' + esc(p.error) + '</td></tr>');
      for (const a of p.accounts) {
        const credits = a.unlimited ? badge('不限量', 'ok') : (a.unavailable ? badge('不可用', 'err') : (a.credits == null ? '—' : a.credits.toLocaleString()));
        const exp = a.expiringSoon.length ? '<span class="warn">' + a.expiringSoon.map((s) => Math.round(s.remaining).toLocaleString() + '（' + esc(String(s.expiresAt).slice(0, 10)) + '）').join('、') + '</span>' : '—';
        const usage = a.todayUsage && a.todayUsage.credit != null ? a.todayUsage.credit : '—';
        rows.push('<tr><td>' + esc(p.profileName) + '</td><td>' + esc(a.name || a.uid) + '</td><td>' + credits + '</td><td>' + exp + '</td><td>' + esc(usage) + '</td></tr>');
      }
    }
    $('creditRows').innerHTML = rows.join('') || '<tr><td colspan="5" class="muted">暂无账号数据</td></tr>';
  } catch (e) { $('totals').textContent = '刷新失败：' + e.message; }
  $('refreshCredits').disabled = false;
}
$('refreshCredits').onclick = loadCredits;
loadOverview().catch((e) => { $('engineRows').innerHTML = '<tr><td colspan="8" class="err">' + e.message + '</td></tr>'; });
loadCredits().catch(() => {});
loadSessions().catch(() => {});
loadStorage().catch(() => {});
loadCliAccounts().catch(() => {});
loadRotation().catch(() => {});
loadVscodeAccounts().catch(() => {});
setInterval(loadOverview, 5000);
</script></body></html>`;
}

async function createManagerServer(options = {}) {
  const sharedDir = options.sharedDir || SHARED_DIR;
  // 传入的 engines 既可以是纯配置（包装成 supervisor），也可以是现成的 supervisor。
  const engines = (options.engines || engineConfigs())
    .map((item) => item && typeof item.start === 'function' ? item : createEngineSupervisor(item, options));
  const engineModes = () => readEngineModes(sharedDir);
  // CLI 登录文件路径仅可由宿主（测试/打包）显式注入；生产环境从平台认证目录解析。
  const cliAuthFileOverride = typeof options.cliAuthFile === 'string' ? options.cliAuthFile : null;
  const resolveCliAuth = () => cliAuthFileOverride || resolveCliAuthFile({ extensionAuth: platformInfo.extensionAuth });
  const cliSwitchFn = typeof options.cliSwitch === 'function' ? options.cliSwitch : switchCliAccount;
  const fetchAccountsFn = typeof options.fetchAccounts === 'function' ? options.fetchAccounts : fetchEngineAccounts;
  const token = options.token || managerToken();
  /**
   * CLI 轮换一次：取 codebuddy-cn 引擎账号与积分缓存 → 决策 → 切换。
   * force=true 时忽略冷却期；dryRun=true 时只做决策不落盘切换。
   */
  async function runRotation({ force = false, dryRun = false } = {}) {
    const engine = engines.find((item) => item.id === CLI_SWITCH_ENGINE_IDS[0]);
    if (!engine) return { ok: false, error: '官方 CLI 轮换仅支持 CodeBuddy CN（国内版）' };
    const accountsResult = await fetchAccountsFn(engine);
    if (!Array.isArray(accountsResult.accounts) || !accountsResult.accounts.length) {
      return { ok: false, error: accountsResult.error || '暂无账号数据' };
    }
    const state = readRotationState(sharedDir);
    const decision = decideCliRotation({
      accounts: accountsResult.accounts,
      currentUid: accountsResult.currentUid,
      state: force ? { ...state, lastSwitchAt: 0 } : state,
      config: state.config,
    });
    if (decision.action !== 'switch') {
      const next = dryRun ? state : writeRotationState(sharedDir, { log: appendRotationLog(state.log, { action: 'skip', reason: decision.reason, targetUid: decision.targetUid || '' }) });
      return { ok: true, decision, state: next, dryRun: dryRun || undefined };
    }
    if (dryRun) return { ok: true, decision, dryRun: true, state };
    const result = await cliSwitchFn({ accountsDir: path.join(engine.config.dataDir, 'accounts'), authFile: resolveCliAuth(), uid: decision.targetUid });
    if (!result.ok) {
      const next = writeRotationState(sharedDir, { log: appendRotationLog(state.log, { action: 'error', targetUid: decision.targetUid, error: result.error }) });
      return { ok: false, decision, error: result.error, state: next };
    }
    const next = writeRotationState(sharedDir, { lastSwitchAt: Date.now(), lastTargetUid: decision.targetUid, log: appendRotationLog(state.log, { action: 'switch', targetUid: decision.targetUid }) });
    log(`官方 CLI 轮换: uid=${decision.targetUid}`);
    return { ok: true, decision, result, state: next };
  }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${HOST}:${defaultManagerPort()}`);
    const p = url.pathname;
    try {
      if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
        // 页面内嵌管理 token：只有携带正确令牌的链接才返回完整页面，
        // 防止本机其它进程/页面通过 GET / 直接读取 token（DNS rebinding / drive-by）。
        if (url.searchParams.get('t') !== token) {
          res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
          return res.end('<!doctype html><meta charset="utf-8"><title>WorkDaddy 独立版</title><p>缺少访问令牌。请通过总控快捷方式（或 manager --open）打开。</p>');
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(managerPage(token));
      }
      if (req.method === 'POST' && p === '/api/mode/adopt') {
        if (!authorizeManagerMutation(req, token)) return json(res, 403, { ok: false, error: '需要管理端 token' });
        const record = readInstallMode(sharedDir);
        const decision = resolveManagerStartup(record, { adopt: true });
        if (decision.action === 'refuse') return json(res, 409, { ok: false, error: decision.reason });
        writeInstallMode(sharedDir, { mode: MODES.UNIFIED, version: MANAGER_VERSION });
        return json(res, 200, { ok: true, mode: MODES.UNIFIED });
      }
      if (req.method === 'POST' && p === '/api/switch-mode') {
        if (!authorizeManagerMutation(req, token)) return json(res, 403, { ok: false, error: '需要管理端 token' });
        for (const engine of engines) await engine.stop();
        writeInstallMode(sharedDir, { mode: MODES.UNIFIED, version: MANAGER_VERSION });
        log('已切换为 unified 形态（全部引擎已停止）');
        return json(res, 200, { ok: true, mode: MODES.UNIFIED, note: '引擎已全部停止；如需回到分立版，请安装对应分立包，它会把标记改回 split。' });
      }
      if (req.method === 'POST' && /^\/api\/engines\/[\w-]+\/(start|stop)$/.test(p)) {
        if (!authorizeManagerMutation(req, token)) return json(res, 403, { ok: false, error: '需要管理端 token' });
        const engine = engines.find((item) => item.id === p.split('/')[3]);
        if (!engine) return json(res, 404, { ok: false, error: '未知引擎' });
        const action = p.endsWith('/start') ? 'start' : 'stop';
        const record = readInstallMode(sharedDir);
        const decision = resolveManagerStartup(record, { adopt: options.adopt === true });
        if (decision.action === 'refuse') return json(res, 409, { ok: false, error: decision.reason });
        if (action === 'start') {
          if (engineModeFor(engineModes(), engine.id) === ENGINE_MODES.UNMANAGED) {
            return json(res, 409, { ok: false, error: '该端为不托管模式，请先切换回增强或普通模式' });
          }
          if (decision.action === 'adopt') writeInstallMode(sharedDir, { mode: MODES.UNIFIED, version: MANAGER_VERSION });
        }
        const result = action === 'start' ? engine.start() : await engine.stop();
        log(`引擎 ${engine.id} ${action}: ${JSON.stringify(result)}`);
        return json(res, 200, { ok: true, ...result });
      }
      if (req.method === 'POST' && /^\/api\/engines\/[\w-]+\/mode$/.test(p)) {
        if (!authorizeManagerMutation(req, token)) return json(res, 403, { ok: false, error: '需要管理端 token' });
        const engine = engines.find((item) => item.id === p.split('/')[3]);
        if (!engine) return json(res, 404, { ok: false, error: '未知引擎' });
        return await readBody(req).then(async (body) => {
          const mode = normalizeEngineMode(body && body.mode);
          if (!mode) return json(res, 400, { ok: false, error: 'mode 必须是 enhanced / normal / unmanaged' });
          const next = writeEngineModes(sharedDir, { ...engineModes(), [engine.id]: mode });
          if (mode === ENGINE_MODES.UNMANAGED && engine.isRunning()) await engine.stop();
          log(`引擎 ${engine.id} 注入模式: ${mode}`);
          return json(res, 200, { ok: true, mode, engineModes: next });
        });
      }
      if (req.method === 'POST' && /^\/api\/engines\/[\w-]+\/launch-client$/.test(p)) {
        if (!authorizeManagerMutation(req, token)) return json(res, 403, { ok: false, error: '需要管理端 token' });
        const engine = engines.find((item) => item.id === p.split('/')[3]);
        if (!engine) return json(res, 404, { ok: false, error: '未知引擎' });
        const decision = resolveLaunchClient({ mode: engineModeFor(engineModes(), engine.id), installed: engine.config.installed });
        if (!decision.ok) return json(res, 409, { ok: false, error: decision.error });
        const record = readInstallMode(sharedDir);
        const modeDecision = resolveManagerStartup(record, { adopt: options.adopt === true });
        if (modeDecision.action === 'refuse') return json(res, 409, { ok: false, error: modeDecision.reason });
        if (modeDecision.action === 'adopt') writeInstallMode(sharedDir, { mode: MODES.UNIFIED, version: MANAGER_VERSION });
        if (!engine.isRunning()) engine.start();
        const result = await engine.launchClient(decision.cdp);
        const status = result.status === 202 ? 202 : (result.status === 0 ? 502 : result.status);
        log(`引擎 ${engine.id} 启动客户端（${decision.mode}）: ${result.status}`);
        return json(res, status, { ok: result.body && result.body.ok === true, cdp: decision.cdp, ...result.body });
      }
      if (req.method === 'GET' && p === '/api/sessions/overview') {
        if (!authorizeManagerMutation(req, token)) return json(res, 403, { ok: false, error: '需要管理端 token' });
        const range = url.searchParams.get('range') || '30d';
        const results = await Promise.all(engines.map(async (engine) => {
          const data = await engine.fetchSessions(range);
          if (!data || !data.ok) return { profileId: engine.id, profileName: engine.config.name, error: '引擎不可达或未运行', sessions: [] };
          return { profileId: engine.id, profileName: engine.config.name, count: data.count, sessions: data.sessions };
        }));
        return json(res, 200, { ok: true, ...summarizeSessions(results) });
      }
      if (req.method === 'POST' && p === '/api/sessions/migrate') {
        if (!authorizeManagerMutation(req, token)) return json(res, 403, { ok: false, error: '需要管理端 token' });
        return await readBody(req).then(async (body) => {
          const ids = Array.isArray(body && body.ids) ? body.ids.filter((id) => typeof id === 'string' && id.trim()) : [];
          const sourceEngine = engines.find((item) => body && item.id === body.sourceId);
          const targetEngine = engines.find((item) => body && item.id === body.targetId);
          const modes = engineModes();
          const decision = resolveSessionMigration({
            sourceId: body && body.sourceId, targetId: body && body.targetId, ids, password: body && body.password,
            sourceEngine: sourceEngine && { ...sourceEngine.config, mode: engineModeFor(modes, sourceEngine.id), supervised: sourceEngine.isRunning() },
            targetEngine: targetEngine && { ...targetEngine.config, mode: engineModeFor(modes, targetEngine.id), supervised: targetEngine.isRunning() },
          });
          if (!decision.ok) return json(res, 409, { ok: false, error: decision.error });
          if (!sourceEngine.isRunning()) sourceEngine.start();
          if (!targetEngine.isRunning()) targetEngine.start();
          const exported = await sourceEngine.exportSessionsArchive({ ids, password: body.password, includeAttachments: body.includeAttachments !== false });
          if (exported.status !== 200) return json(res, exported.status === 0 ? 502 : exported.status, { ok: false, error: exported.error || '导出失败' });
          const upload = buildSessionUploadBody({ file: 'workdaddy-migrate.wds', password: body.password, targetUid: typeof body.targetUid === 'string' ? body.targetUid : undefined }, exported.archive);
          const imported = await targetEngine.importSessionsArchive(upload);
          if (imported.status !== 200) return json(res, imported.status === 0 ? 502 : imported.status, { ok: false, error: imported.body && imported.body.error || '导入失败' });
          log(`会话迁移 ${body.sourceId} → ${body.targetId}: 导入 ${imported.body.count || 0} 个`);
          return json(res, 200, { ok: true, sourceCount: exported.count, ...imported.body });
        });
      }
      if (req.method === 'GET' && p === '/api/vscode/status') {
        if (!authorizeManagerMutation(req, token)) return json(res, 403, { ok: false, error: '需要管理端 token' });
        const dataDir = vscodeSwitch.vscodeDataDir(options.vscodeDataDir ? { dataDir: options.vscodeDataDir } : {});
        let stateDbExists = false;
        let hasSecretRow = false;
        if (dataDir) {
          try { stateDbExists = !!vscodeSwitch.findExistingStateDbPath(dataDir); } catch (_) {}
          if (stateDbExists) { try { hasSecretRow = vscodeSwitch.hasSecretRowFor(dataDir, options); } catch (_) {} }
        }
        let vscodeRunning = false;
        try { vscodeRunning = vscodeSwitch.isVscodeRunning(options); } catch (_) {}
        return json(res, 200, { ok: true, dataDir: dataDir || null, stateDbExists, hasSecretRow, vscodeRunning, vscodeRunningRequiredNote: '写入前需完全退出 VS Code（主进程缓存会覆盖外部写入），总控只检测不杀进程' });
      }
      if (req.method === 'POST' && /^\/api\/engines\/[\w-]+\/vscode-switch$/.test(p)) {
        if (!authorizeManagerMutation(req, token)) return json(res, 403, { ok: false, error: '需要管理端 token' });
        const engine = engines.find((item) => item.id === p.split('/')[3]);
        if (!engine || !CLI_SWITCH_ENGINE_IDS.includes(engine.id)) {
          return json(res, 400, { ok: false, error: 'VS Code 扩展切换当前仅支持 CodeBuddy CN（国内版）账号' });
        }
        return await readBody(req).then((body) => {
          const result = vscodeSwitch.switchVscodeAccount({
            accountsDir: path.join(engine.config.dataDir, 'accounts'),
            uid: body && body.uid,
            dataDir: options.vscodeDataDir,
            vscodeRunningProbe: options.vscodeRunningProbe,
            platform: options.vscodePlatform || options.platform,
            vscodeKeyOverride: options.vscodeKeyOverride,
          });
          if (!result.ok) return json(res, 400, { ok: false, error: result.error });
          log(`VS Code 扩展切换: uid=${result.uid} db=${result.dbPath}`);
          return json(res, 200, result);
        });
      }
      if (req.method === 'GET' && p === '/api/cli/accounts') {
        if (!authorizeManagerMutation(req, token)) return json(res, 403, { ok: false, error: '需要管理端 token' });
        const engine = engines.find((item) => item.id === (url.searchParams.get('sourceId') || CLI_SWITCH_ENGINE_IDS[0]));
        if (!engine || !CLI_SWITCH_ENGINE_IDS.includes(engine.id)) {
          return json(res, 400, { ok: false, error: '官方 CLI 切换仅支持 CodeBuddy CN（国内版）' });
        }
        const result = listCliSwitchableAccounts({ accountsDir: path.join(engine.config.dataDir, 'accounts') });
        if (result.error) return json(res, 500, { ok: false, error: result.error });
        return json(res, 200, { ok: true, cliAuthFile: cliAuthFileOverride || resolveCliAuthFile({ extensionAuth: platformInfo.extensionAuth }), accounts: result.accounts });
      }
      if (req.method === 'POST' && /^\/api\/engines\/[\w-]+\/cli-switch$/.test(p)) {
        if (!authorizeManagerMutation(req, token)) return json(res, 403, { ok: false, error: '需要管理端 token' });
        const engine = engines.find((item) => item.id === p.split('/')[3]);
        if (!engine || !CLI_SWITCH_ENGINE_IDS.includes(engine.id)) {
          return json(res, 400, { ok: false, error: '官方 CLI 切换仅支持 CodeBuddy CN（国内版）' });
        }
        return await readBody(req).then((body) => {
          const result = switchCliAccount({
            accountsDir: path.join(engine.config.dataDir, 'accounts'),
            authFile: cliAuthFileOverride || undefined,
            uid: body && body.uid,
            force: body && body.force === true,
            extensionAuth: platformInfo.extensionAuth,
          });
          if (!result.ok) return json(res, 400, { ok: false, error: result.error });
          log(`官方 CLI 切换: uid=${result.uid} switched=${result.switched === true}`);
          return json(res, 200, result);
        });
      }
      if (req.method === 'GET' && p === '/api/cli/rotation') {
        if (!authorizeManagerMutation(req, token)) return json(res, 403, { ok: false, error: '需要管理端 token' });
        const state = readRotationState(sharedDir);
        const preview = await runRotation({ dryRun: true });
        return json(res, 200, {
          ok: true,
          config: state.config,
          lastSwitchAt: state.lastSwitchAt || null,
          lastTargetUid: state.lastTargetUid || '',
          log: state.log.slice(-10),
          preview: preview.ok ? preview.decision : { action: 'skip', reason: preview.error },
        });
      }
      if (req.method === 'POST' && p === '/api/cli/rotation/run') {
        if (!authorizeManagerMutation(req, token)) return json(res, 403, { ok: false, error: '需要管理端 token' });
        return await readBody(req).then(async (body) => {
          const result = await runRotation({ force: body && body.force === true, dryRun: body && body.dryRun === true });
          return json(res, result.ok ? 200 : 400, result);
        });
      }
      if (req.method === 'POST' && p === '/api/cli/rotation/config') {
        if (!authorizeManagerMutation(req, token)) return json(res, 403, { ok: false, error: '需要管理端 token' });
        return await readBody(req).then((body) => {
          const state = readRotationState(sharedDir);
          const config = normalizeRotationConfig({ ...state.config, ...(body && typeof body === 'object' ? body : {}) });
          const next = writeRotationState(sharedDir, { config });
          log(`CLI 轮换配置更新: enabled=${config.enabled} interval=${config.intervalMinutes}min`);
          return json(res, 200, { ok: true, config: next.config });
        });
      }
      if (req.method === 'POST' && p === '/api/storage/refresh') {
        if (!authorizeManagerMutation(req, token)) return json(res, 403, { ok: false, error: '需要管理端 token' });
        storageCache.clear();
        return json(res, 200, { ok: true });
      }
      if (req.method === 'GET' && p === '/api/update/check') {
        if (!authorizeManagerMutation(req, token)) return json(res, 403, { ok: false, error: '需要管理端 token' });
        const force = url.searchParams.get('force') === '1';
        const state = await managerUpdate.checkUnifiedUpdate({
          current: MANAGER_VERSION,
          platform: options.platform || process.platform,
          arch: options.arch || process.arch,
          cacheFile: path.join(sharedDir, managerUpdate.UPDATE_CACHE_FILE),
          force,
        });
        return json(res, 200, state);
      }
      if (req.method === 'POST' && p === '/api/update/download') {
        if (!authorizeManagerMutation(req, token)) return json(res, 403, { ok: false, error: '需要管理端 token' });
        const cacheFile = path.join(sharedDir, managerUpdate.UPDATE_CACHE_FILE);
        let state = null;
        try { state = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch (_) {}
        if (!state || !state.hasUpdate) {
          state = await managerUpdate.checkUnifiedUpdate({ current: MANAGER_VERSION, platform: options.platform || process.platform, arch: options.arch || process.arch, cacheFile, force: true });
        }
        if (!state || !state.hasUpdate) return json(res, 409, { ok: false, error: '当前没有可用更新' });
        try {
          const result = await managerUpdate.downloadUnifiedUpdate(state, path.join(sharedDir, managerUpdate.UPDATE_DIR_NAME), options);
          log(`更新包已下载: ${result.file}（${result.bytes} 字节，sha256=${result.sha256}）`);
          return json(res, 200, result);
        } catch (error) {
          return json(res, 500, { ok: false, error: error && error.message || '下载更新失败' });
        }
      }
      if (req.method === 'POST' && p === '/api/update/apply') {
        if (!authorizeManagerMutation(req, token)) return json(res, 403, { ok: false, error: '需要管理端 token' });
        let state = null;
        try { state = JSON.parse(fs.readFileSync(path.join(sharedDir, managerUpdate.UPDATE_CACHE_FILE), 'utf8')); } catch (_) {}
        if (!state || !state.asset || !state.asset.name) return json(res, 409, { ok: false, error: '尚未检查或下载更新' });
        const file = path.join(sharedDir, managerUpdate.UPDATE_DIR_NAME, state.asset.name);
        try { if (!fs.statSync(file).isFile()) throw new Error('missing'); } catch (_) { return json(res, 409, { ok: false, error: '更新包尚未下载完成' }); }
        const action = managerUpdate.chooseApplyAction(options.platform || process.platform, file);
        if (action.kind === 'manual') {
          return json(res, 200, { ok: true, kind: 'manual', command: action.command, args: action.args, note: action.note, file });
        }
        try {
          const child = spawn(action.command, action.args, { detached: true, stdio: 'ignore', windowsHide: false });
          child.unref();
        } catch (error) {
          return json(res, 500, { ok: false, error: String(error && error.message || error) });
        }
        log(`启动更新安装: ${action.kind} ${file}`);
        return json(res, 200, { ok: true, kind: action.kind, note: action.note, file });
      }
      if (req.method === 'GET' && p === '/api/storage/overview') {
        if (!authorizeManagerMutation(req, token)) return json(res, 403, { ok: false, error: '需要管理端 token' });
        const platform = options.platform || process.platform;
        const cleanupSupportedIds = platform === 'win32' ? ['workbuddy-cn', 'workbuddy-ai'] : [];
        const results = engines.map((engine) => {
          try {
            const usage = engine.storageUsage();
            return { profileId: engine.id, profileName: engine.config.name, cleanupSupported: cleanupSupportedIds.includes(engine.id), ...usage };
          } catch (error) {
            return { profileId: engine.id, profileName: engine.config.name, error: error && error.message || '统计失败', bytes: 0, files: 0, breakdown: [] };
          }
        });
        return json(res, 200, { ok: true, ...summarizeStorage(results) });
      }
      if (req.method === 'POST' && /^\/api\/engines\/[\w-]+\/cleanup-temp$/.test(p)) {
        if (!authorizeManagerMutation(req, token)) return json(res, 403, { ok: false, error: '需要管理端 token' });
        const engine = engines.find((item) => item.id === p.split('/')[3]);
        if (!engine) return json(res, 404, { ok: false, error: '未知引擎' });
        const platform = options.platform || process.platform;
        if (!['workbuddy-cn', 'workbuddy-ai'].includes(engine.id) || platform !== 'win32') {
          return json(res, 400, { ok: false, error: '仅 Windows 的 WorkBuddy / WorkBuddy AI 支持临时文件清理' });
        }
        for (const cacheKey of [...storageCache.keys()]) {
          if (cacheKey.split('|')[0] === engine.id) storageCache.delete(cacheKey);
        }
        const result = await engine.cleanupTemp();
        return json(res, result.status === 200 ? 200 : (result.status === 0 ? 502 : result.status), { ok: result.body && result.body.ok === true, ...result.body });
      }
      if (req.method === 'GET' && p === '/api/overview') {
        const record = readInstallMode(sharedDir);
        const modes = engineModes();
        // 与 daemon /api/status 同一脱敏纪律：未认证请求不含 dataDir/appPath。
        const authenticated = authorizeManagerMutation(req, token) || !req.headers.origin;
        const enginesPayload = await Promise.all(engines.map(async (engine) => {
          const status = await engine.status();
          const next = { ...status, mode: engineModeFor(modes, engine.id) };
          if (!authenticated) { delete next.dataDir; delete next.appPath; }
          return next;
        }));
        return json(res, 200, {
          ok: true,
          managerVersion: MANAGER_VERSION,
          mode: record && record.mode || null,
          modeVersion: record && record.version || null,
          engines: enginesPayload,
        });
      }
      if (req.method === 'GET' && p === '/api/credits/summary') {
        if (!authorizeManagerMutation(req, token)) return json(res, 403, { ok: false, error: '需要管理端 token' });
        const results = await Promise.all(engines.map((engine) => fetchEngineAccounts(engine)));
        return json(res, 200, { ok: true, ...summarizeCredits(results) });
      }
      return json(res, 404, { ok: false, error: '未知路径' });
    } catch (error) {
      return json(res, 500, { ok: false, error: error && error.message || '内部错误' });
    }
  });
  return { server, engines, token, runRotation };
}

/* ================= 启动 ================= */

if (require.main === module) {
  const record = readInstallMode(SHARED_DIR);
  const adopt = process.env.WBSWITCH_MANAGER_ADOPT === '1' || process.argv.includes('--adopt');
  const decision = resolveManagerStartup(record, { adopt });
  if (decision.action === 'refuse') {
    console.error('[manager] ' + decision.reason);
    process.exit(3);
  }
  if (decision.action === 'adopt') {
    writeInstallMode(SHARED_DIR, { mode: MODES.UNIFIED, version: MANAGER_VERSION });
    log('安装形态标记已写入 unified');
  }
  const supervisorState = { adopt };
  createManagerServer(supervisorState).then(({ server, engines, token, runRotation }) => {
    server.on('error', (error) => {
      if (error && error.code === 'EADDRINUSE') {
        console.error(`[manager] 端口 ${defaultManagerPort()} 已被占用（总控可能已在运行）`);
        process.exit(4);
      }
      throw error;
    });
    server.listen(defaultManagerPort(), HOST, () => {
      log(`总控就绪: http://${HOST}:${defaultManagerPort()}  (数据根: ${SHARED_DIR})`);
    });
    // CLI 轮换自动调度：每分钟检查一次配置与上次运行时间，到期才真正执行。
    let rotationTimer = null;
    const rotationTick = async () => {
      try {
        const state = readRotationState(SHARED_DIR);
        if (state.config.enabled && Date.now() - state.lastRunAt >= state.config.intervalMinutes * 60 * 1000) {
          writeRotationState(SHARED_DIR, { lastRunAt: Date.now() });
          await runRotation({});
        }
      } catch (error) {
        log('[rotation] 自动轮换失败: ' + (error && error.message || error));
      } finally {
        rotationTimer = setTimeout(rotationTick, 60 * 1000);
      }
    };
    rotationTimer = setTimeout(rotationTick, 60 * 1000);
    const shutdown = async () => {
      if (rotationTimer) clearTimeout(rotationTimer);
      for (const engine of engines) await engine.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    // 崩溃兜底：尽力回收被托管的引擎，避免孤儿 daemon 占用端口与 CDP。
    process.on('uncaughtException', (error) => {
      log('[manager] 未捕获异常: ' + (error && error.stack || error));
      shutdown();
    });
    if (process.argv.includes('--open')) openManagerWindow(defaultManagerPort(), token);
  }).catch((error) => {
    console.error('[manager] 启动失败: ' + (error && error.message || error));
    process.exit(1);
  });
}

function openManagerWindow(port, token) {
  const url = `http://${HOST}:${port}/?t=${encodeURIComponent(token || '')}`;
  const candidates = process.platform === 'win32'
    ? [process.env['ProgramFiles(x86)'] + '\\Microsoft\\Edge\\Application\\msedge.exe',
       process.env['ProgramFiles'] + '\\Microsoft\\Edge\\Application\\msedge.exe',
       process.env['ProgramFiles'] + '\\Google\\Chrome\\Application\\chrome.exe',
       process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe']
    : process.platform === 'darwin'
      ? ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
         '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
      : ['/usr/bin/microsoft-edge', '/usr/bin/chromium', '/usr/bin/google-chrome'];
  const browser = candidates.find((file) => { try { return fs.existsSync(file); } catch (_) { return false; } });
  if (browser) {
    spawn(browser, ['--app=' + url], { detached: true, stdio: 'ignore' }).unref();
    log('已在应用窗口打开 ' + url);
    return;
  }
  // 无 Edge/Chrome 时退回系统默认浏览器打开（macOS open / Linux xdg-open / Windows start）。
  const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : 'xdg-open';
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', 'start "" "' + url + '"'] : [url];
  try {
    spawn(opener, args, { detached: true, stdio: 'ignore' }).unref();
    log('已在默认浏览器打开 ' + url);
  } catch (_) {
    log('未找到可用浏览器，请手动打开 ' + url);
  }
}

module.exports = {
  MANAGER_VERSION,
  ENGINE_IDS,
  ENGINE_MODES,
  defaultManagerPort,
  engineConfigs,
  createEngineSupervisor,
  resolveManagerStartup,
  summarizeCredits,
  computeExpiringSoon,
  pickDisplayAccountName,
  authorizeManagerMutation,
  tokenMatches,
  createManagerServer,
  fetchEngineStatus,
  launchFormFromEnv,
  normalizeEngineMode,
  readEngineModes,
  writeEngineModes,
  engineModeFor,
  resolveLaunchClient,
  resolveSessionMigration,
  summarizeSessions,
  buildSessionUploadBody,
  computeDirectoryUsage,
  summarizeStorage,
  normalizeRotationConfig,
  decideCliRotation,
  appendRotationLog,
};
