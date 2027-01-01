'use strict';

/**
 * VS Code CodeBuddy 扩展（tencent-cloud.coding-copilot）账号切换 —— 独立版总控使用。
 *
 * 登录态存放：<VS Code 数据目录>/User/globalStorage/state.vscdb 的 ItemTable 行
 *   secret://{"extensionId":"tencent-cloud.coding-copilot","key":"Tencent-Cloud.coding-copilot.new.accessToken"}
 * 值为 {type:'Buffer', data:[...]} 形式的 Chromium SafeStorage 密文。
 *
 * SafeStorage 模型（与社区分支验证过的实现一致）：
 *   - Windows: <数据目录>/Local State 的 os_crypt.encrypted_key（DPAPI 前缀）解出
 *     AES-256-GCM 密钥；密文 'v10' + nonce(12) + ciphertext。DPAPI 经 PowerShell
 *     CurrentUser 范围调用（一次解钥后全程纯 Node crypto）。
 *   - macOS: `security find-generic-password -w -s "Code Safe Storage"` →
 *     PBKDF2-SHA1(saltysalt, 1003) → AES-128-CBC（IV = 16 空格），'v10' 前缀。
 *   - Linux: v11 密钥环（secret-tool）或固定 v10/空密钥回退，AES-128-CBC。
 *
 * 安全边界：写入前 VS Code 必须完全退出（主进程把 ItemTable 全量缓存在内存，
 * 运行中写入会被覆盖回去）——本模块只检测不杀进程，运行中拒绝写入。
 */

const path = require('path');
const crypto = require('crypto');
const { wdCompatContainsEncryptedFields, wdCompatDecryptAuthJson } = require('./lib.js');

const SECRET_EXTENSION_ID = 'tencent-cloud.coding-copilot';
const SECRET_KEY = 'Tencent-Cloud.coding-copilot.new.accessToken';
const PAYLOAD_ID = 'Tencent-Cloud.coding-copilot';
const V10_PREFIX = Buffer.from('v10');
const V11_PREFIX = Buffer.from('v11');
const CBC_IV = Buffer.alloc(16, 0x20);
const PBKDF2_SALT = Buffer.from('saltysalt');
const PBKDF2_ITERATIONS = 1003;
const LINUX_V10_KEY = Buffer.from([0xfd, 0x62, 0x1f, 0xe5, 0xa2, 0xb4, 0x02, 0x53, 0x9d, 0xfa, 0x14, 0x7c, 0xa9, 0x27, 0x27, 0x78]);
const LINUX_EMPTY_KEY = Buffer.from([0xd0, 0xd0, 0xec, 0x9c, 0x7d, 0x77, 0xd4, 0x3a, 0xc5, 0x41, 0x87, 0xfa, 0x48, 0x18, 0xd1, 0x7f]);
const CODEBUDDY_CN_DOMAIN = 'www.codebuddy.cn';


function vscodeDataDir(options = {}) {
  if (options.dataDir) return options.dataDir;
  const platform = options.platform || process.platform;
  const home = options.home || require('os').homedir();
  if (platform === 'win32') {
    const appData = (options.env || process.env).APPDATA;
    return appData ? path.join(appData, 'Code') : null;
  }
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Code');
  const xdg = (options.env || process.env).XDG_CONFIG_HOME;
  return xdg ? path.join(xdg, 'Code') : path.join(home, '.config', 'Code');
}

function stateDbCandidates(dataDir) {
  const root = String(dataDir || '');
  if (!root) return [];
  return [
    path.join(root, 'User', 'globalStorage', 'state.vscdb'),
    path.join(root, 'globalStorage', 'state.vscdb'),
    path.join(root, 'state.vscdb'),
  ];
}

function findExistingStateDbPath(dataDir, fileSystem) {
  const fs = fileSystem || require('fs');
  for (const candidate of stateDbCandidates(dataDir)) {
    try { if (fs.existsSync(candidate)) return candidate; } catch (_) {}
  }
  return null;
}

/** 写入用：首选路径（必要时创建父目录）；只读探测用 findExistingStateDbPath。 */
function resolveStateDbPath(dataDir, options = {}) {
  const fs = options.fs || require('fs');
  const candidates = stateDbCandidates(dataDir);
  const existing = candidates.find((candidate) => { try { return fs.existsSync(candidate); } catch (_) { return false; } });
  if (existing) return existing;
  const preferred = candidates[0];
  if (!preferred) throw new Error('无法定位 VS Code 数据目录');
  fs.mkdirSync(path.dirname(preferred), { recursive: true });
  return preferred;
}

function secretItemKey() {
  return `secret://{"extensionId":"${SECRET_EXTENSION_ID}","key":"${SECRET_KEY}"}`;
}

function decodeBufferData(value) {
  if (!value || typeof value !== 'object' || value.type !== 'Buffer' || !Array.isArray(value.data)) {
    throw new Error('secret 值不是 Buffer 结构');
  }
  for (const byte of value.data) {
    if (!Number.isInteger(byte) || byte < 0 || byte > 255) throw new Error('secret Buffer 含非法字节');
  }
  return Buffer.from(value.data);
}

function encodeSecretBuffer(encrypted) {
  return JSON.stringify({ type: 'Buffer', data: Array.from(encrypted) });
}

/* ================= SafeStorage 加解密 ================= */

function pbkdf2Sha1Key(password, iterations) {
  return crypto.pbkdf2Sync(String(password), PBKDF2_SALT, iterations, 16, 'sha1');
}

function decryptCbcPrefixed(encrypted, prefix, key) {
  if (!encrypted.subarray(0, prefix.length).equals(prefix)) {
    throw new Error(`意外的密文前缀: ${encrypted.subarray(0, 3).toString('latin1')}`);
  }
  const raw = encrypted.subarray(prefix.length);
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, CBC_IV);
  decipher.setAutoPadding(true);
  return Buffer.concat([decipher.update(raw), decipher.final()]);
}

function encryptCbcPrefixed(prefix, key, plaintext) {
  const cipher = crypto.createCipheriv('aes-128-cbc', key, CBC_IV);
  cipher.setAutoPadding(true);
  return Buffer.concat([prefix, cipher.update(plaintext), cipher.final()]);
}

function decryptWindowsGcmV10(key, encrypted) {
  if (encrypted.length < 31) throw new Error('密文太短，不是 AES-GCM');
  if (!encrypted.subarray(0, 3).equals(V10_PREFIX)) throw new Error(`意外的密文前缀: ${encrypted.subarray(0, 3).toString('latin1')}`);
  const nonce = encrypted.subarray(3, 15);
  const ciphertext = encrypted.subarray(15);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const plain = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]);
  return plain;
}

function encryptWindowsGcmV10(key, plaintext) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return Buffer.concat([V10_PREFIX, nonce, ciphertext]);
}

function detectPrefix(encrypted) {
  if (encrypted.subarray(0, 3).equals(V10_PREFIX)) return 'v10';
  if (encrypted.subarray(0, 3).equals(V11_PREFIX)) return 'v11';
  return null;
}

/** DPAPI CurrentUser 解密：PowerShell 单次调用（base64 进出）。 */
function dpapiUnprotectBase64(base64, options = {}) {
  const runner = options.dpapiUnprotect;
  if (typeof runner === 'function') return runner(base64);
  const { execFileSync } = require('child_process');
  const script = 'Add-Type -AssemblyName System.Security; ' +
    '$in = [Convert]::FromBase64String([Console]::In.ReadToEnd()); ' +
    '$out = [System.Security.Cryptography.ProtectedData]::Unprotect($in, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
    '[Console]::Out.Write([Convert]::ToBase64String($out))';
  const result = execFileSync(process.env.ComSpec || 'powershell.exe',
    process.env.ComSpec ? ['/d', '/s', '/c', 'powershell', '-NoProfile', '-NonInteractive', '-Command', script] : ['-NoProfile', '-NonInteractive', '-Command', script],
    { input: base64, encoding: 'utf8', timeout: 15000, windowsHide: true });
  const decoded = String(result || '').trim();
  if (!decoded) throw new Error('DPAPI 解密返回空数据');
  return decoded;
}

function getWindowsEncryptionKey(dataDir, options = {}) {
  // 测试钩子：显式提供密钥时跳过 Local State + DPAPI。
  if (Buffer.isBuffer(options.vscodeKeyOverride)) return options.vscodeKeyOverride;
  const fs = options.fs || require('fs');
  const localStatePath = path.join(dataDir, 'Local State');
  let json;
  try { json = JSON.parse(fs.readFileSync(localStatePath, 'utf8')); } catch (error) {
    throw new Error(`读取 Local State 失败: ${error && error.message || localStatePath}`);
  }
  const encryptedKeyB64 = json && json.os_crypt && typeof json.os_crypt.encrypted_key === 'string'
    ? json.os_crypt.encrypted_key : null;
  if (!encryptedKeyB64) throw new Error('Local State 缺少 os_crypt.encrypted_key');
  const encryptedKey = Buffer.from(encryptedKeyB64, 'base64');
  if (encryptedKey.length < 6) throw new Error('encrypted_key 数据过短');
  if (encryptedKey.subarray(0, 5).toString('latin1') !== 'DPAPI') throw new Error('encrypted_key 前缀不是 DPAPI');
  const decrypted = Buffer.from(dpapiUnprotectBase64(encryptedKey.subarray(5).toString('base64'), options), 'base64');
  if (decrypted.length !== 32) throw new Error('DPAPI 解出的 AES 密钥长度异常');
  return decrypted;
}

function getMacOsSafeStoragePassword(service, options = {}) {
  const runner = options.macosKeychainPassword;
  if (typeof runner === 'function') return runner(service);
  const { execFileSync } = require('child_process');
  const result = execFileSync('security', ['find-generic-password', '-w', '-s', service],
    { encoding: 'utf8', timeout: 10000 });
  const value = String(result || '').trim();
  if (!value) throw new Error(`无法从钥匙串读取「${service}」密码；请先打开 VS Code 并登录一次`);
  return value;
}

function getLinuxV11Key(target, options = {}) {
  const apps = (target && Array.isArray(target.linuxSecretToolAppNames)) ? target.linuxSecretToolAppNames : [];
  const runner = options.linuxKeyringPassword;
  if (typeof runner === 'function') {
    const password = runner(apps);
    if (password) return pbkdf2Sha1Key(password, 1);
    return null;
  }
  const { execFileSync } = require('child_process');
  for (const app of apps) {
    try {
      const password = String(execFileSync('secret-tool', ['lookup', 'application', app], { encoding: 'utf8', timeout: 10000 }) || '').trim();
      if (password) return pbkdf2Sha1Key(password, 1);
    } catch (_) { /* 未安装 secret-tool 或无该条目 */ }
  }
  return null;
}

function decryptSecretPayload(encrypted, dataDir, options = {}) {
  const platform = options.platform || process.platform;
  const prefix = detectPrefix(encrypted);
  if (platform === 'win32') {
    const key = getWindowsEncryptionKey(dataDir, options);
    return decryptWindowsGcmV10(key, encrypted);
  }
  if (platform === 'darwin') {
    if (prefix !== 'v10') throw new Error(`意外的密文前缀: ${encrypted.subarray(0, 3).toString('latin1')}`);
    const key = pbkdf2Sha1Key(getMacOsSafeStoragePassword(options.keychainService || 'Code Safe Storage', options), PBKDF2_ITERATIONS);
    return decryptCbcPrefixed(encrypted, V10_PREFIX, key);
  }
  if (prefix === 'v11') {
    const key = getLinuxV11Key({ linuxSecretToolAppNames: options.linuxSecretToolAppNames || ['Code', 'code'] }, options);
    if (key) {
      try { return decryptCbcPrefixed(encrypted, V11_PREFIX, key); } catch (_) { /* 回退空密钥 */ }
    }
    return decryptCbcPrefixed(encrypted, V11_PREFIX, LINUX_EMPTY_KEY);
  }
  if (prefix === 'v10') {
    try { return decryptCbcPrefixed(encrypted, V10_PREFIX, LINUX_V10_KEY); } catch (_) { /* 回退空密钥 */ }
    return decryptCbcPrefixed(encrypted, V10_PREFIX, LINUX_EMPTY_KEY);
  }
  throw new Error(`不支持的 Linux 密文前缀: ${encrypted.subarray(0, 3).toString('latin1')}`);
}

function encryptSecretPayload(plaintext, existingPrefix, dataDir, options = {}) {
  const platform = options.platform || process.platform;
  if (platform === 'win32') {
    const key = getWindowsEncryptionKey(dataDir, options);
    return encryptWindowsGcmV10(key, plaintext);
  }
  if (platform === 'darwin') {
    const key = pbkdf2Sha1Key(getMacOsSafeStoragePassword(options.keychainService || 'Code Safe Storage', options), PBKDF2_ITERATIONS);
    return encryptCbcPrefixed(V10_PREFIX, key, plaintext);
  }
  if (existingPrefix === 'v11') {
    const key = getLinuxV11Key({ linuxSecretToolAppNames: options.linuxSecretToolAppNames || ['Code', 'code'] }, options);
    if (!key) throw new Error('无法从系统密钥环读取 VS Code 的 v11 密钥；请确认 gnome-keyring/KWallet 已解锁并先用 VS Code 手动登录一次');
    return encryptCbcPrefixed(V11_PREFIX, key, plaintext);
  }
  return encryptCbcPrefixed(V10_PREFIX, LINUX_V10_KEY, plaintext);
}

/* ================= state.vscdb 读写 ================= */

function openDb(dbPath, options = {}) {
  const sqlite = options.sqliteModule || require('node:sqlite');
  return new sqlite.DatabaseSync(dbPath);
}

function readSecretFor(dataDir, options = {}) {
  const fs = options.fs || require('fs');
  const dbPath = findExistingStateDbPath(dataDir, fs);
  if (!dbPath) return null;
  const db = openDb(dbPath, options);
  try {
    const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(secretItemKey());
    if (!row || typeof row.value !== 'string') return null;
    let parsed;
    try { parsed = JSON.parse(row.value); } catch (_) { return row.value; }
    if (parsed && parsed.data) {
      const decrypted = decryptSecretPayload(decodeBufferData(parsed), dbPath && path.dirname(path.dirname(path.dirname(dbPath))), options);
      return decrypted.toString('utf8');
    }
    if (typeof parsed === 'string') return parsed;
    return row.value;
  } finally {
    try { db.close(); } catch (_) {}
  }
}

function hasSecretRowFor(dataDir, options = {}) {
  const fs = options.fs || require('fs');
  const dbPath = findExistingStateDbPath(dataDir, fs);
  if (!dbPath) return false;
  const db = openDb(dbPath, options);
  try {
    const row = db.prepare('SELECT 1 FROM ItemTable WHERE key = ? LIMIT 1').get(secretItemKey());
    return !!row;
  } catch (error) {
    if (String(error && error.message || '').toLowerCase().includes('no such table')) return false;
    throw error;
  } finally {
    try { db.close(); } catch (_) {}
  }
}

function injectSecretFor(dataDir, plaintext, options = {}) {
  const fs = options.fs || require('fs');
  const dbPath = resolveStateDbPath(dataDir, options);
  const db = openDb(dbPath, options);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT PRIMARY KEY, value TEXT)');
    let existingPrefix = null;
    const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(secretItemKey());
    if (row && typeof row.value === 'string') {
      try { existingPrefix = detectPrefix(decodeBufferData(JSON.parse(row.value))); } catch (_) {}
    }
    const encrypted = encryptSecretPayload(Buffer.from(plaintext, 'utf8'), existingPrefix, dbPath && path.dirname(path.dirname(path.dirname(dbPath))), options);
    const bufferStr = encodeSecretBuffer(encrypted);
    db.prepare('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)').run(secretItemKey(), bufferStr);
    const written = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(secretItemKey());
    const parsed = JSON.parse(written.value);
    if (parsed.type !== 'Buffer') throw new Error('写后校验失败：value 不是 Buffer');
    return dbPath;
  } finally {
    try { db.close(); } catch (_) {}
  }
}

/* ================= 会话载荷合并 ================= */

function codebuddyDomainFor(domain) {
  const trimmed = String(domain || '').trim().toLowerCase();
  if (!trimmed) return CODEBUDDY_CN_DOMAIN;
  if (trimmed === 'www.workbuddy.cn' || trimmed === 'workbuddy.cn') return CODEBUDDY_CN_DOMAIN;
  return trimmed;
}

function epochMs(value) {
  if (value == null) return 0;
  const number = Number(value);
  if (Number.isFinite(number)) return number;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function buildExtSessionJson(acc, existing) {
  const uid = String((acc && acc.uid) || '');
  const domain = codebuddyDomainFor(acc && acc.domain);
  const refreshToken = String((acc && acc.refresh_token) || '');
  const accessToken = String((acc && acc.access_token) || '');
  const tokenType = String((acc && acc.token_type) || 'Bearer');
  const expiresAt = epochMs(acc && acc.expiresAt);
  const refreshExpiresAt = acc && Object.prototype.hasOwnProperty.call(acc, 'refreshExpiresAt') ? acc.refreshExpiresAt : undefined;
  let root = {};
  try {
    const parsed = JSON.parse(existing || '');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) root = parsed;
  } catch (_) {}
  // 账号对象以备份的完整 account 为底（保留 avatar/邮箱等官方字段），标准默认值只补缺不覆盖。
  const accountObj = Object.assign({}, (acc && acc.profile_raw) || (acc && acc.account) || {});
  accountObj.uid = uid;
  accountObj.nickname = String((acc && acc.nickname) || '');
  const setdefault = (key, value) => {
    if (!Object.prototype.hasOwnProperty.call(accountObj, key)) accountObj[key] = value;
  };
  setdefault('type', 'personal');
  setdefault('accountType', '');
  setdefault('idp', '');
  setdefault('oneidAccountId', '');
  setdefault('areaInfoComplete', false);
  setdefault('isCurrentOneIdEnterprise', false);
  setdefault('isCurrentOneIdPersonal', false);
  setdefault('isFirstLogin', false);
  setdefault('isCreator', false);
  setdefault('isAdmin', false);
  setdefault('uin', '');
  setdefault('phoneNumber', '');
  setdefault('pluginEnabled', true);
  setdefault('enterpriseId', String((acc && acc.enterpriseId) || ''));
  setdefault('enterpriseName', String((acc && acc.enterpriseName) || ''));
  accountObj.lastLogin = true;
  const auth = Object.assign({}, root.auth && typeof root.auth === 'object' ? root.auth : {});
  auth.accessToken = accessToken;
  auth.refreshToken = refreshToken;
  auth.tokenType = tokenType;
  auth.domain = domain;
  // 类型与参考实现（json!(i64)）一致：时间为数字而非字符串。
  auth.expiresAt = expiresAt;
  auth.expiresIn = expiresAt;
  auth.refreshExpiresIn = 0;
  if (typeof refreshExpiresAt === 'number' && Number.isFinite(refreshExpiresAt)) {
    auth.refreshExpiresAt = refreshExpiresAt;
  } else if (refreshExpiresAt === undefined && !Object.prototype.hasOwnProperty.call(auth, 'refreshExpiresAt')) {
    auth.refreshExpiresAt = 0;
  }
  // refreshExpiresAt === null：账号库解析失败，保留既有值（与参考实现一致）。
  auth.lastRefreshTime = Date.now();
  root.id = PAYLOAD_ID;
  root.token = accessToken;
  root.refreshToken = refreshToken;
  root.expiresAt = expiresAt;
  root.domain = domain;
  root.accessToken = `${uid}+${accessToken}`;
  root.converted = true;
  root.account = accountObj;
  root.auth = auth;
  const entries = Array.isArray(root.accounts) ? root.accounts : null;
  if (entries) {
    for (const entry of entries) {
      if (entry && typeof entry === 'object') entry.lastLogin = false;
    }
    const index = entries.findIndex((entry) => entry && typeof entry === 'object' && (String(entry.uid || '') === uid || (!entry.uid && String(entry.id || '') === uid)));
    if (index >= 0) entries[index] = accountObj;
    else entries.push(accountObj);
  } else {
    root.accounts = [accountObj];
  }
  return JSON.stringify(root);
}

/** 时间戳：数字或 ISO 字符串 → epoch ms；键存在但解析失败 → null（保留既有值）；键缺失 → undefined。 */
function accEpoch(value) {
  if (value == null) return null;
  const number = Number(value);
  if (Number.isFinite(number)) return number;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

/** 引擎账号备份会话 → buildExtSessionJson 所需的 acc 结构（含信封解密）。 */
function accFromBackupSession(session) {
  const account = session && session.account && typeof session.account === 'object' ? session.account : {};
  const auth = session && session.auth && typeof session.auth === 'object' ? session.auth : {};
  return {
    uid: String(account.uid || ''),
    nickname: String(account.nickname || ''),
    enterpriseId: String(account.enterpriseId || ''),
    enterpriseName: String(account.enterpriseName || ''),
    domain: auth.domain != null ? String(auth.domain) : '',
    refresh_token: String(auth.refreshToken || auth.refresh_token || ''),
    access_token: String(auth.accessToken || auth.access_token || ''),
    token_type: String(auth.tokenType || 'Bearer'),
    expiresAt: accEpoch(auth.expiresAt) || 0,
    refreshExpiresAt: Object.prototype.hasOwnProperty.call(auth, 'refreshExpiresAt') ? accEpoch(auth.refreshExpiresAt) : undefined,
  };
}

/** macOS 主进程可执行名是 Electron（.app/Contents/MacOS/Electron），按应用路径匹配。 */
function isVscodeRunning(options = {}) {
  const runner = options.vscodeRunningProbe;
  if (typeof runner === 'function') return runner() === true;
  const platform = options.platform || process.platform;
  const { execFileSync } = require('child_process');
  try {
    if (platform === 'win32') {
      const result = execFileSync('tasklist', ['/FI', 'IMAGENAME eq Code.exe', '/NH'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
      return /Code\.exe/i.test(String(result || ''));
    }
    if (platform === 'darwin') {
      const result = execFileSync('pgrep', ['-f', 'Visual Studio Code\\.app/Contents/MacOS'], { encoding: 'utf8', timeout: 10000 });
      return String(result || '').trim().length > 0;
    }
    execFileSync('pgrep', ['-x', 'code'], { encoding: 'utf8', timeout: 10000 });
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * 切换 VS Code 扩展账号。
 * options: { accountsDir, uid, dataDir?, fs?, sqliteModule?, force?, vscodeRunningProbe?, platform?, ... }
 */
function switchVscodeAccount(options = {}) {
  const fs = options.fs || require('fs');
  const uid = String(options.uid || '').trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return { ok: false, error: 'uid 格式无效' };
  const accountsDir = String(options.accountsDir || '');
  if (!accountsDir) return { ok: false, error: '缺少引擎账号目录' };
  const dataDir = vscodeDataDir(options);
  if (!dataDir) return { ok: false, error: '无法定位 VS Code 数据目录' };
  if (isVscodeRunning(options) && options.force !== true) {
    return { ok: false, error: 'VS Code 正在运行；请先完全退出 VS Code 再切换（运行中写入会被主进程缓存覆盖）' };
  }
  let session;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(accountsDir, uid + '.info'), 'utf8'));
    session = wdCompatContainsEncryptedFields(raw) ? wdCompatDecryptAuthJson(raw) : raw;
  } catch (error) {
    return { ok: false, error: `账号备份读取失败: ${error && error.message || uid}` };
  }
  if (!session || !session.account || !session.auth || typeof session.auth !== 'object') {
    return { ok: false, error: '账号备份缺少 account/auth 会话结构' };
  }
  const acc = accFromBackupSession(session);
  if (acc.uid !== uid) return { ok: false, error: '账号备份身份与 uid 不一致' };
  const existing = (() => {
    try { return readSecretFor(dataDir, options); } catch (error) {
      if (!options.allowDecryptFailure) throw error;
      return null;
    }
  })();
  const plaintext = buildExtSessionJson(acc, existing);
  const dbPath = injectSecretFor(dataDir, plaintext, options);
  return { ok: true, switched: true, uid, dbPath };
}

module.exports = {
  SECRET_KEY,
  PAYLOAD_ID,
  vscodeDataDir,
  findExistingStateDbPath,
  resolveStateDbPath,
  secretItemKey,
  hasSecretRowFor,
  readSecretFor,
  injectSecretFor,
  buildExtSessionJson,
  accFromBackupSession,
  codebuddyDomainFor,
  decryptSecretPayload,
  encryptSecretPayload,
  isVscodeRunning,
  switchVscodeAccount,
};
