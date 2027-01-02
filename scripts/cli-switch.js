'use strict';

/**
 * CodeBuddy CLI（仅国内版）登录文件切换 —— 独立版总控使用。
 *
 * 官方 CLI 登录文件：<extensionAuth>/<CODEBUDDY_AUTH_ID>.info（默认
 * Tencent-Cloud.coding-copilot.info），可用 CODEBUDDY_AUTH_FILE_PATH 显式指定；
 * 结构与桌面端会话文件同构（{ account, auth } + 顶层遗留字段）。逻辑与安全守卫
 * 移植自社区分支验证过的实现：
 *   - 「.logged-out」退出标记未清理时拒绝写入（不得把用户主动退出的 CLI 重新登回）
 *   - 同账号同凭据跳过；同账号但 CLI 手里是更新的凭据时不回退（防止 refresh 链
 *     被双认证源抢跑换发触发复用检测整链吊销）
 *   - 写盘前刷新 auth.lastRefreshTime（宿主/CLI 恢复后有 30s success-cooldown）
 *   - 以 CLI 原文件为骨架（保留 id/converted 等字段），只替换 account/auth
 * 仅支持明文模板；加密信封模板明确拒绝，避免错误封装。
 */

const path = require('path');
const { accountIdentity } = require('./account-identity.js');
const { wdCompatContainsEncryptedFields, wdCompatDecryptAuthJson } = require('./lib.js');

const CLI_DEFAULT_AUTH_ID = 'Tencent-Cloud.coding-copilot';
const CLI_UID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const CODEBUDDY_CN_HOSTS = new Set(['www.codebuddy.cn', 'codebuddy.cn']);

function resolveCliAuthFile(options = {}) {
  const env = options.env || process.env;
  const extensionAuth = options.extensionAuth;
  const explicit = String(env.CODEBUDDY_AUTH_FILE_PATH || '').trim().replace(/^"(.*)"$/, '$1').trim();
  if (explicit && path.isAbsolute(explicit)) return path.resolve(explicit);
  if (!extensionAuth) return '';
  const rawId = String(env.CODEBUDDY_AUTH_ID || CLI_DEFAULT_AUTH_ID).trim() || CLI_DEFAULT_AUTH_ID;
  return path.join(extensionAuth, /\.info$/i.test(rawId) ? rawId : rawId + '.info');
}

function isLogoutMarkerActive(file, fileSystem) {
  const fs = fileSystem || require('fs');
  if (!file) return false;
  try {
    if (!fs.existsSync(file + '.logged-out')) return false;
    if (!fs.existsSync(file)) return true;
    return fs.statSync(file + '.logged-out').mtimeMs >= fs.statSync(file).mtimeMs;
  } catch (_) {
    return false;
  }
}

function tokenTimestamp(value) {
  if (value == null) return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function sessionTimestamps(auth) {
  return {
    lastRefresh: tokenTimestamp(auth && auth.lastRefreshTime),
    expiresAt: tokenTimestamp(auth && auth.expiresAt),
  };
}

function credentialText(value) {
  return typeof value === 'string' ? value : '';
}

function sameSessionCredential(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  // 只接受明文字段；解密失败时字段还是信封对象，String(obj) 会得到常量
  // "[object Object]"，把两份不相关的密文凭据误判成同一条。
  const tokenText = (value) => (typeof value === 'string' ? value : '');
  const ra = tokenText(a.refreshToken) || tokenText(a.refresh_token);
  const rb = tokenText(b.refreshToken) || tokenText(b.refresh_token);
  // 任一方持有 refresh token 时只比 refresh：同链不同 access 是同一条凭据的新旧副本。
  if (ra || rb) return ra === rb;
  const aa = tokenText(a.accessToken) || tokenText(a.access_token);
  const ab = tokenText(b.accessToken) || tokenText(b.access_token);
  // 两份都取不到明文字段（解密失败/空凭据）时不能判成同一条链。
  if (!aa || !ab) return false;
  return aa === ab;
}

function sessionCredentialNewer(nextAuth, baseAuth) {
  const next = sessionTimestamps(nextAuth || {});
  const base = sessionTimestamps(baseAuth || {});
  return next.lastRefresh > base.lastRefresh
    || (next.lastRefresh === base.lastRefresh && next.lastRefresh > 0 && next.expiresAt > base.expiresAt);
}

function codeBuddyCliSessionEquals(currentSession, nextSession) {
  if (!currentSession || !nextSession) return false;
  if (accountIdentity(currentSession.account || {}) !== accountIdentity(nextSession.account || {})) return false;
  return sameSessionCredential(currentSession.auth || {}, nextSession.auth || {});
}

/** 只接受明文字段；信封对象解密失败时字段仍是对象，不能误判成已设置。 */
function sessionDomainMatchesCodeBuddyCn(session) {
  try {
    const auth = session && session.auth && typeof session.auth === 'object' ? session.auth : {};
    const domainValue = auth.domain != null ? auth.domain : (session ? session.domain : '');
    const raw = typeof domainValue === 'string' ? domainValue.toLowerCase() : '';
    if (!raw) return true;
    const host = raw.replace(/^https?:\/\//i, '').split('/')[0].split(':')[0].replace(/\.+$/, '');
    return host === 'www.codebuddy.cn' || host === 'codebuddy.cn' || host.endsWith('.codebuddy.cn');
  } catch (_) {
    return true;
  }
}

/** 明文会话写盘前刷新 lastRefreshTime（token 一律不动），规避双认证源抢跑换发。 */
function freshenSessionRefreshTimestamp(session, nowMs) {
  const auth = session && session.auth && typeof session.auth === 'object' ? session.auth : null;
  if (!auth) return false;
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const expiresAt = Number(auth.expiresAt || 0);
  const lastRefresh = Number(auth.lastRefreshTime || 0);
  if (!(expiresAt - now > 24 * 3600 * 1000)) return false;
  if (lastRefresh > 0 && now - lastRefresh < 10000) return false;
  if (lastRefresh > now) return false;
  auth.lastRefreshTime = now;
  return true;
}

const FLAT_CREDENTIAL_KEYS = ['token', 'accessToken', 'refreshToken', 'expiresAt', 'domain'];

/** 移除顶层扁平凭据副本（加密信封模板用；本工具拒绝加密模板，保留以对齐参考实现）。 */
function stripFlatCredentialFields(output) {
  if (!output || typeof output !== 'object') return output;
  for (const key of FLAT_CREDENTIAL_KEYS) {
    if (Object.prototype.hasOwnProperty.call(output, key)) delete output[key];
  }
  if (Object.prototype.hasOwnProperty.call(output, 'converted')) delete output.converted;
  return output;
}

/** 把顶层扁平凭据副本对齐到 auth（明文扁平格式的 CLI 登录文件）。
 * 官方 CLI 读登录文件时扁平副本与 auth 都会生效：只更新 auth 会留下刷新前的
 * 旧 refresh token，CLI 拿它换发会与宿主抢跑触发复用检测整链吊销。
 * wrapped 格式（accessToken = uid+'+'+token）按模板既有形态对齐。 */
function syncFlatCredentialFields(output, template, auth, account) {
  if (!output || !template || !auth || typeof auth !== 'object') return output;
  if (wdCompatContainsEncryptedFields(template)) return stripFlatCredentialFields(output);
  const hasFlat = FLAT_CREDENTIAL_KEYS.some((key) => Object.prototype.hasOwnProperty.call(template, key))
    || template.converted !== undefined;
  if (!hasFlat) return output;
  const access = typeof auth.accessToken === 'string' ? auth.accessToken
    : (typeof auth.access_token === 'string' ? auth.access_token : '');
  const refresh = typeof auth.refreshToken === 'string' ? auth.refreshToken
    : (typeof auth.refresh_token === 'string' ? auth.refresh_token : '');
  const uid = account ? accountIdentity(account) : '';
  if (access) {
    output.token = access;
    const prevToken = typeof template.token === 'string' ? template.token : '';
    const prevAccess = typeof template.accessToken === 'string' ? template.accessToken : '';
    const prevUid = template.account ? accountIdentity(template.account) : '';
    const wrapped = !!(prevUid && prevToken && prevAccess === prevUid + '+' + prevToken);
    output.accessToken = wrapped && uid ? uid + '+' + access : access;
  }
  if (refresh) output.refreshToken = refresh;
  if (auth.expiresAt != null) output.expiresAt = auth.expiresAt;
  if (auth.domain) output.domain = auth.domain;
  return output;
}

/** 以 CLI 原文件为骨架生成输出；加密信封模板拒绝（返回 null）。 */
function buildCliAuthOutput(templateRaw, session) {
  const auth = session && session.auth && typeof session.auth === 'object' ? session.auth : {};
  const template = templateRaw && typeof templateRaw === 'object' && !Array.isArray(templateRaw) ? templateRaw : {};
  const account = session && session.account && typeof session.account === 'object' ? session.account : template.account;
  const output = Object.assign({}, template, { account, auth });
  if (Array.isArray(template.accounts)) output.accounts = [account];
  if (Array.isArray(template.allAccounts)) output.allAccounts = [account];
  syncFlatCredentialFields(output, template, auth, account);
  return output;
}

function readJsonFile(file, fileSystem) {
  const fs = fileSystem || require('fs');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

/** 读取账号备份并解密信封；返回 { session, nickname } 或 { error }。 */
function readAccountBackupSession(file, fileSystem) {
  const fs = fileSystem || require('fs');
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
    return { error: `账号备份读取失败: ${error && error.message || file}` };
  }
  if (!raw || typeof raw !== 'object') return { error: '账号备份格式无效' };
  let session = raw;
  try {
    if (wdCompatContainsEncryptedFields(raw)) session = wdCompatDecryptAuthJson(raw);
  } catch (error) {
    return { error: `账号备份解密失败: ${error && error.message || ''}` };
  }
  if (!session || !session.account || !session.auth || typeof session.auth !== 'object') {
    return { error: '账号备份缺少 account/auth 会话结构' };
  }
  return { session, nickname: typeof session.account.nickname === 'string' ? session.account.nickname : '' };
}

/**
 * 切换官方 CLI 登录文件到指定账号。
 * options: { accountsDir, uid, authFile?, force?, fs?, now?, extensionAuth?, env? }
 */
function switchCliAccount(options = {}) {
  const fs = options.fs || require('fs');
  const uid = String(options.uid || '').trim();
  if (!CLI_UID_PATTERN.test(uid)) return { ok: false, error: 'uid 格式无效' };
  const accountsDir = String(options.accountsDir || '');
  if (!accountsDir) return { ok: false, error: '缺少引擎账号目录' };
  const authFile = options.authFile || resolveCliAuthFile({ fs, env: options.env, extensionAuth: options.extensionAuth });
  if (!authFile) return { ok: false, error: '无法定位官方 CLI 登录文件（缺少 CodeBuddyExtension 认证目录）' };

  const source = readAccountBackupSession(path.join(accountsDir, uid + '.info'), fs);
  if (source.error) return { ok: false, error: source.error };
  const session = source.session;
  if (accountIdentity(session.account) !== uid) return { ok: false, error: '账号备份身份与 uid 不一致' };
  if (!sessionDomainMatchesCodeBuddyCn(session)) return { ok: false, error: '该账号不属于国内版（www.codebuddy.cn）' };

  if (isLogoutMarkerActive(authFile, fs) && options.force !== true) {
    return { ok: false, error: '官方 CLI 已由用户退出（存在退出标记）；如确需切换请使用 force' };
  }

  const templateRaw = readJsonFile(authFile, fs);
  if (templateRaw && wdCompatContainsEncryptedFields(templateRaw)) {
    return { ok: false, error: '官方 CLI 登录文件为加密信封格式，本工具不支持直接改写' };
  }
  const currentSession = templateRaw && templateRaw.account && templateRaw.auth && typeof templateRaw.auth === 'object'
    ? templateRaw : null;
  if (currentSession && !options.force && codeBuddyCliSessionEquals(currentSession, session)) {
    return { ok: true, switched: false, skipped: true, reason: 'already-synced', uid, file: authFile };
  }
  if (currentSession) {
    // 同账号且 CLI 手里是更新的另一份凭据：即使 force 也不回退——CLI 的旧 refresh
    // token 已轮换、覆盖后会与宿主/官方服务抢跑吊销整链（与参考实现一致）。
    if (accountIdentity(currentSession.account) === accountIdentity(session.account)
        && sessionCredentialNewer(currentSession.auth, session.auth)
        && !sameSessionCredential(currentSession.auth, session.auth)) {
      return { ok: true, switched: false, skipped: true, reason: 'current-newer', uid, file: authFile };
    }
  }

  freshenSessionRefreshTimestamp(session, options.now);
  const output = buildCliAuthOutput(templateRaw, session);
  try {
    fs.mkdirSync(path.dirname(authFile), { recursive: true, mode: 0o700 });
    if (options.force === true) { try { fs.unlinkSync(authFile + '.logged-out'); } catch (_) {} }
    const tmp = authFile + '.wdd-cli.' + process.pid + '.' + Math.random().toString(36).slice(2);
    fs.writeFileSync(tmp, JSON.stringify(output, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, authFile);
    try { fs.chmodSync(authFile, 0o600); } catch (_) {}
    return { ok: true, switched: true, uid, nickname: source.nickname, file: authFile };
  } catch (error) {
    return { ok: false, error: `写入官方 CLI 登录文件失败: ${error && error.message || error}` };
  }
}

/** 列出引擎账号目录里属于国内版、可切换到 CLI 的账号。 */
function listCliSwitchableAccounts(options = {}) {
  const fs = options.fs || require('fs');
  const accountsDir = String(options.accountsDir || '');
  if (!accountsDir) return { error: '缺少引擎账号目录' };
  let names = [];
  try { names = fs.readdirSync(accountsDir); } catch (error) {
    return { accounts: [] };
  }
  const accounts = [];
  for (const name of names) {
    if (!/^[A-Za-z0-9_-]{1,128}\.info$/.test(name)) continue;
    const uid = name.slice(0, -5);
    const source = readAccountBackupSession(path.join(accountsDir, name), fs);
    if (source.error) continue;
    if (!sessionDomainMatchesCodeBuddyCn(source.session)) continue;
    accounts.push({ uid, nickname: source.nickname || uid });
  }
  return { accounts };
}

module.exports = {
  CLI_DEFAULT_AUTH_ID,
  CLI_UID_PATTERN,
  CODEBUDDY_CN_HOSTS,
  resolveCliAuthFile,
  isLogoutMarkerActive,
  sessionDomainMatchesCodeBuddyCn,
  freshenSessionRefreshTimestamp,
  buildCliAuthOutput,
  syncFlatCredentialFields,
  readAccountBackupSession,
  switchCliAccount,
  listCliSwitchableAccounts,
};
