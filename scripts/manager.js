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

function postEngineJson(port, requestPath, body, options = {}) {
  const timeoutMs = options.timeoutMs || 20000;
  return new Promise((resolve) => {
    const payload = JSON.stringify(body || {});
    const req = http.request({
      host: HOST, port, path: requestPath, method: 'POST', timeout: timeoutMs,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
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

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch (_) { resolve({}); }
    });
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
<script>
const TOKEN = ${JSON.stringify(token)};
const $ = (id) => document.getElementById(id);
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
    const client = e.installed ? (e.clientRunning ? badge('运行中', 'ok') : badge('未运行', 'muted')) : badge('未安装', 'err');
    const cdp = !e.installed ? '—' : (e.cdpConnected ? badge('已连接', 'ok') : (e.needsDebugRelaunch ? badge('需恢复', 'warn') : badge('未连接', 'muted')));
    const launch = e.installed && e.mode !== 'unmanaged'
      ? '<button data-launch="' + e.id + '"' + (e.clientRunning ? ' title="客户端已在运行"' : '') + '>启动客户端</button>' : '';
    const action = e.installed
      ? (e.supervised ? '<button data-stop="' + e.id + '">停止引擎</button>' : '<button data-start="' + e.id + '">启动引擎</button>') : '—';
    const modeLabel = { enhanced: '增强', normal: '普通', unmanaged: '不托管' };
    const modes = ['enhanced', 'normal', 'unmanaged'].map((m) =>
      '<label class="mode"><input type="radio" name="mode-' + e.id + '" value="' + m + '"' + (e.mode === m ? ' checked' : '') + '>' + modeLabel[m] + '</label>').join('');
    return '<tr><td>' + e.name + '</td><td>' + state + '</td><td>' + (e.supervised ? e.uiPort : '—') + '</td><td>' + client + '</td><td>' + cdp + '</td><td class="muted">' + (e.version || '—') + '</td><td>' + action + ' ' + launch + '</td><td>' + modes + '</td></tr>';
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
async function loadCredits() {
  $('refreshCredits').disabled = true;
  try {
    const data = await api('/api/credits/summary');
    const t = data.totals;
    $('totals').textContent = '可用积分合计 ' + t.credits.toLocaleString() + ' · 账号 ' + t.accounts + '（不可用 ' + t.unavailable + ' · 不限量 ' + t.unlimited + '）';
    const rows = [];
    for (const p of data.profiles) {
      if (p.error && !p.accounts.length) rows.push('<tr><td>' + p.profileName + '</td><td colspan="4" class="err nowrap">' + p.error + '</td></tr>');
      for (const a of p.accounts) {
        const credits = a.unlimited ? badge('不限量', 'ok') : (a.unavailable ? badge('不可用', 'err') : (a.credits == null ? '—' : a.credits.toLocaleString()));
        const exp = a.expiringSoon.length ? '<span class="warn">' + a.expiringSoon.map((s) => Math.round(s.remaining).toLocaleString() + '（' + String(s.expiresAt).slice(0, 10) + '）').join('、') + '</span>' : '—';
        const usage = a.todayUsage && a.todayUsage.credit != null ? a.todayUsage.credit : '—';
        rows.push('<tr><td>' + p.profileName + '</td><td>' + (a.name || a.uid) + '</td><td>' + credits + '</td><td>' + exp + '</td><td>' + usage + '</td></tr>');
      }
    }
    $('creditRows').innerHTML = rows.join('') || '<tr><td colspan="5" class="muted">暂无账号数据</td></tr>';
  } catch (e) { $('totals').textContent = '刷新失败：' + e.message; }
  $('refreshCredits').disabled = false;
}
$('refreshCredits').onclick = loadCredits;
loadOverview().catch((e) => { $('engineRows').innerHTML = '<tr><td colspan="8" class="err">' + e.message + '</td></tr>'; });
loadCredits().catch(() => {});
setInterval(loadOverview, 5000);
</script></body></html>`;
}

async function createManagerServer(options = {}) {
  const sharedDir = options.sharedDir || SHARED_DIR;
  // 传入的 engines 既可以是纯配置（包装成 supervisor），也可以是现成的 supervisor。
  const engines = (options.engines || engineConfigs())
    .map((item) => item && typeof item.start === 'function' ? item : createEngineSupervisor(item, options));
  const engineModes = () => readEngineModes(sharedDir);
  const token = options.token || managerToken();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${HOST}:${defaultManagerPort()}`);
    const p = url.pathname;
    try {
      if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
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
        return readBody(req).then(async (body) => {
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
      if (req.method === 'GET' && p === '/api/overview') {
        const record = readInstallMode(sharedDir);
        const modes = engineModes();
        return json(res, 200, {
          ok: true,
          managerVersion: MANAGER_VERSION,
          mode: record && record.mode || null,
          modeVersion: record && record.version || null,
          engines: await Promise.all(engines.map(async (engine) => ({
            ...await engine.status(),
            mode: engineModeFor(modes, engine.id),
          }))),
        });
      }
      if (req.method === 'GET' && p === '/api/credits/summary') {
        const results = await Promise.all(engines.map((engine) => fetchEngineAccounts(engine)));
        return json(res, 200, { ok: true, ...summarizeCredits(results) });
      }
      return json(res, 404, { ok: false, error: '未知路径' });
    } catch (error) {
      return json(res, 500, { ok: false, error: error && error.message || '内部错误' });
    }
  });
  return { server, engines, token };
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
  createManagerServer(supervisorState).then(({ server, engines }) => {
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
    const shutdown = async () => {
      for (const engine of engines) await engine.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    if (process.argv.includes('--open')) openManagerWindow(defaultManagerPort());
  }).catch((error) => {
    console.error('[manager] 启动失败: ' + (error && error.message || error));
    process.exit(1);
  });
}

function openManagerWindow(port) {
  const url = `http://${HOST}:${port}/`;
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
  if (!browser) return log('未找到 Edge/Chrome，请手动打开 ' + url);
  spawn(browser, ['--app=' + url], { detached: true, stdio: 'ignore' }).unref();
  log('已在应用窗口打开 ' + url);
}

module.exports = {
  MANAGER_VERSION,
  ENGINE_IDS,
  ENGINE_MODES,
  defaultManagerPort,
  engineConfigs,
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
};
