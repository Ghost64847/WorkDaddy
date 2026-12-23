'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { readWorkBuddyTarget } = require('./workbuddy-target.js');

// 注意：此处用 plat 而非 platform，避免与 getProfile 内部的 platform 字符串参数混淆
const plat = require('./platform.js');

const home = plat.home;
const IS_WIN = plat.IS_WIN;
const IS_LINUX = plat.IS_LINUX;
// 应用支持根：macOS ~/Library/Application Support / Windows %APPDATA% / Linux $XDG_CONFIG_HOME(~/.config)
const appSupport = plat.appSupport;
// 扩展数据根：登录凭据就落在 <localSupport>/CodeBuddyExtension/Data/Public/auth 下，
// 三平台同构，仅根不同（macOS 与 appSupport 相同；Windows 用 %LOCALAPPDATA%；Linux 用 $XDG_DATA_HOME）
const localSupport = plat.localSupport;
const extensionAuth = plat.extensionAuth;

// Linux 没有 .app 包，官方包把 Electron 主程序直接铺在安装目录（实测 5.5.4：
// /opt/WorkBuddy/workbuddy）。海外版常见做法是复制应用副本到 XDG 数据目录。
const LINUX_APP_KIND = {
  'WorkBuddy': 'workbuddy',
  'WorkBuddy AI': 'workbuddy-ai',
  'CodeBuddy CN': 'codebuddy-cn',
  'CodeBuddy': 'codebuddy',
};

// Windows 可执行名与安装目录名不完全一致（AI 国际版 exe 为 WorkBuddyAI.exe，无空格；
// win-launcher 进程枚举与 PR#8 实机已确认）。winExec 缺省时用安装目录同名 .exe，找不到时
// win-launcher 仍有进程/注册表兜底。
const appPath = (name, winExec, winDir) =>
  IS_WIN
    ? path.join(localSupport, 'Programs', winDir || name, winExec || `${winDir || name}.exe`)
    : IS_LINUX
      ? plat.linuxAppBinary(LINUX_APP_KIND[name] || 'workbuddy')
      : `/Applications/${name}.app`;

// Current CN builds use "CodeBuddy CN.exe" while international builds use
// "CodeBuddy.exe". WorkBuddy Code 5.1+ renamed the binaries to
// "WorkBuddy Code CN.exe" / "WorkBuddy Code.exe" and the macOS bundles to
// "WorkBuddy Code CN.app" / "WorkBuddy Code.app"; older names remain accepted.
// Product metadata (applicationName) remains the final identity check.
const CODE_BUDDY_BINARY_NAMES = {
  'codebuddy-cn': ['WorkBuddy Code CN.exe', 'CodeBuddy CN.exe', 'CodeBuddy.exe'],
  'codebuddy-intl': ['WorkBuddy Code.exe', 'CodeBuddy.exe'],
};

function isCodeBuddyBinary(binary, profileId) {
  if (!['codebuddy-cn','codebuddy-intl'].includes(profileId)) return false;
  try {
    const name = path.basename(binary).toLowerCase();
    const validName = CODE_BUDDY_BINARY_NAMES[profileId].some((candidate) => candidate.toLowerCase() === name);
    if (!validName) return false;
    const product = JSON.parse(fs.readFileSync(path.join(path.dirname(binary),'resources','app','product.json'),'utf8'));
    return product.applicationName === (profileId === 'codebuddy-cn' ? 'buddycn' : 'buddy');
  } catch (_) { return false; }
}

function firstExistingPath(candidates) {
  for (const candidate of candidates) {
    try { if (candidate && fs.existsSync(candidate)) return candidate; } catch (_) {}
  }
  return candidates[0] || '';
}

function codeBuddyAppCandidates(profileId) {
  if (profileId === 'codebuddy-cn') {
    if (IS_WIN) {
      return [
        path.join(localSupport, 'Programs', 'WorkBuddy Code CN', 'WorkBuddy Code CN.exe'),
        path.join(localSupport, 'Programs', 'CodeBuddy CN', 'WorkBuddy Code CN.exe'),
        path.join(localSupport, 'Programs', 'CodeBuddy CN', 'CodeBuddy CN.exe'),
        path.join(localSupport, 'Programs', 'CodeBuddy CN', 'CodeBuddy.exe'),
        path.join(localSupport, 'Programs', 'WorkBuddy Code CN', 'CodeBuddy CN.exe'),
      ];
    }
    if (IS_LINUX) {
      return [
        '/opt/WorkBuddy Code CN/codebuddy',
        '/opt/CodeBuddy CN/codebuddy',
        '/usr/bin/codebuddy-cn',
        path.join(localSupport, 'workbuddy-code-cn', 'codebuddy'),
        path.join(localSupport, 'codebuddy-cn', 'codebuddy'),
      ];
    }
    return ['/Applications/WorkBuddy Code CN.app', '/Applications/CodeBuddy CN.app'];
  }
  if (IS_WIN) {
    return [
      path.join(localSupport, 'Programs', 'WorkBuddy Code', 'WorkBuddy Code.exe'),
      path.join(localSupport, 'Programs', 'CodeBuddy', 'WorkBuddy Code.exe'),
      path.join(localSupport, 'Programs', 'CodeBuddy', 'CodeBuddy.exe'),
      path.join(localSupport, 'Programs', 'WorkBuddy Code', 'CodeBuddy.exe'),
    ];
  }
  if (IS_LINUX) {
    return [
      '/opt/WorkBuddy Code/codebuddy',
      '/opt/CodeBuddy/codebuddy',
      '/usr/bin/codebuddy',
      path.join(localSupport, 'workbuddy-code', 'codebuddy'),
      path.join(localSupport, 'codebuddy', 'codebuddy'),
    ];
  }
  return ['/Applications/WorkBuddy Code.app', '/Applications/CodeBuddy.app'];
}

function resolveProfileAppPath(profile) {
  if (!profile) return '';
  if (profile.kind === 'codebuddy') return firstExistingPath(codeBuddyAppCandidates(profile.id));
  return profile.appPath || '';
}

function sharedDataDir() {
  return path.join(appSupport, 'WorkDaddy');
}

const PROFILES = {
  'workbuddy-cn': {
    id: 'workbuddy-cn', name: 'WorkBuddy', appName: 'WorkDaddy', packageName: 'WorkDaddy', region: 'cn', kind: 'workbuddy', mode: 'agents',
    appPath: appPath('WorkBuddy'),
    dataRoot: path.join(home, '.workbuddy'),
    authFile: path.join(extensionAuth, 'workbuddy-desktop.info'),
    sessionDb: path.join(home, '.workbuddy', 'workbuddy.db'),
    modelsFile: path.join(home, '.workbuddy', 'models.json'),
    // billing/积分/签到/无感登录 API host（与 auth.domain 一致；国际版为 www.workbuddy.ai）
    apiHost: 'https://www.workbuddy.cn',
    capabilities: { accounts: true, sessions: true, models: true, stashPrompt: true, theme: true, checkin: true, growthDaily: true, sharedPool: true },
    targetHints: ['workbuddy'],
  },
  'workbuddy-ai': {
    id: 'workbuddy-ai', name: 'WorkBuddy AI', appName: 'WorkDaddy AI', packageName: 'WorkDaddy-AI', region: 'intl', kind: 'workbuddy', mode: 'agents',
    // Windows 安装目录无空格：%LOCALAPPDATA%\Programs\WorkBuddyAI\WorkBuddyAI.exe（PR#8 实机确认）
    appPath: appPath('WorkBuddy AI', 'WorkBuddyAI.exe', 'WorkBuddyAI'),
    dataRoot: path.join(home, '.workbuddy-ai'),
    authFile: path.join(extensionAuth, 'workbuddy-desktop-ai.info'),
    sessionDb: path.join(home, '.workbuddy-ai', 'workbuddy.db'),
    // 模型配置文件：国际版用 ~/.workbuddy-ai/models.json，国内版用 ~/.workbuddy/models.json，
    // 两者独立（勿改共用）。“从 XX 导入”即把另一端文件中的模型合并进本端文件。
    modelsFile: path.join(home, '.workbuddy-ai', 'models.json'),
    apiHost: 'https://www.workbuddy.ai',
    capabilities: { accounts: true, sessions: true, models: true, stashPrompt: true, theme: true, checkin: true, growthDaily: false, builtinAutomations: false, sharedPool: true },
    targetHints: ['workbuddy ai', 'workbuddy'],
  },
  'codebuddy-cn': {
    id: 'codebuddy-cn', name: 'CodeBuddy CN', appName: 'WorkDaddy Code CN', packageName: 'WorkDaddy-Code-CN', nativeDebugPort: 9244, oauthPlatform:'ide', authApiHost:'https://copilot.tencent.com', region: 'cn', kind: 'codebuddy', mode: 'auto',
    appPath: codeBuddyAppCandidates('codebuddy-cn')[0],
    binaryNames: [...CODE_BUDDY_BINARY_NAMES['codebuddy-cn']],
    historyRoot: path.dirname(path.dirname(extensionAuth)),
    // WorkBuddy Code 5.1+ calls app.setName(product.nameLong), so Electron
    // stores userData under "WorkBuddy Code CN" instead of "CodeBuddy CN".
    userDataRoot: path.join(appSupport, 'WorkBuddy Code CN'),
    legacyUserDataRoots: [path.join(appSupport, 'CodeBuddy CN')],
    dataRoot: path.join(home, '.codebuddy'),
    authFile: path.join(sharedDataDir(), 'profiles', 'codebuddy-cn', 'native-current.info'),
    // CodeBuddy 5.x 把会话目录迁到 <~/.codebuddy>/codebuddy.db（conversations 表）；
    // 旧的 codebuddy-sessions.vscdb 仅保留历史数据，不再写入。
    sessionDb: path.join(home, '.codebuddy', 'codebuddy.db'),
    // CodeBuddy 的自定义模型配置由 Electron 主进程写入用户目录；
    // User/globalStorage/state.vscdb 只保存 VS Code 状态，不是模型配置。
    modelsFile: path.join(home, '.codebuddy', 'models.json'),
    apiHost: 'https://www.codebuddy.cn',
    capabilities: { accounts: true, sessions: true, models: true, stashPrompt: false, nativeComposer: true, theme: true, themeTakeover: false, enhance: false, panelAppearance: 'native', robotStyle: 'black', apiTransport: 'cdp', checkin: true, growthDaily: true, sharedPool: true, automationRecycleBin: false },
    targetHints: ['codebuddy cn'],
  },
  'codebuddy-intl': {
    id: 'codebuddy-intl', name: 'CodeBuddy', appName: 'WorkDaddy Code', packageName: 'WorkDaddy-Code', nativeDebugPort: 9245, oauthPlatform:'ide', authApiHost:'https://www.codebuddy.ai', region: 'intl', kind: 'codebuddy', mode: 'auto',
    appPath: codeBuddyAppCandidates('codebuddy-intl')[0],
    binaryNames: [...CODE_BUDDY_BINARY_NAMES['codebuddy-intl']],
    historyRoot: path.dirname(path.dirname(extensionAuth)),
    userDataRoot: path.join(appSupport, 'WorkBuddy Code'),
    legacyUserDataRoots: [path.join(appSupport, 'CodeBuddy')],
    dataRoot: path.join(home, '.codebuddy'),
    authFile: path.join(sharedDataDir(), 'profiles', 'codebuddy-intl', 'native-current.info'),
    sessionDb: path.join(home, '.codebuddy', 'codebuddy.db'),
    modelsFile: path.join(home, '.codebuddy', 'models.json'),
    apiHost: 'https://www.codebuddy.ai',
    capabilities: { accounts: true, sessions: true, models: true, stashPrompt: false, nativeComposer: true, theme: true, themeTakeover: false, enhance: false, panelAppearance: 'native', robotStyle: 'black', apiTransport: 'cdp', checkin: false, builtinAutomations: false, sharedPool: true, automationRecycleBin: false },
    targetHints: ['codebuddy'],
  },
};

function isForeignWorkBuddyConfigName(value, isAi) {
  const raw = String(value || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const base = raw.slice(raw.lastIndexOf('/') + 1).toLowerCase();
  if (!base) return true;
  if (base === '.codebuddy' || base === 'codebuddy' || base === '.codebuddy-cn' || base === 'codebuddy-cn') return true;
  if (isAi) return base === '.workbuddy' || base === 'workbuddy';
  return base === '.workbuddy-ai' || base === 'workbuddy-ai' || base === 'workbuddyai';
}

function readBundledWorkBuddyProductConfig(profile) {
  const appPath = String(profile && profile.appPath || '');
  if (!appPath) return null;
  const dir = path.dirname(appPath);
  const candidates = /[\\/]Contents[\\/]MacOS[\\/][^\\/]+$/i.test(appPath) || /\.app$/i.test(appPath)
    ? [path.join(appPath, 'Contents', 'Resources', 'app.asar.unpacked', 'cli', 'product.json'),
       path.join(appPath, 'Contents', 'Resources', 'app.asar', 'cli', 'product.json')]
    : [path.join(dir, 'resources', 'app.asar.unpacked', 'cli', 'product.json'),
       path.join(dir, '..', 'resources', 'app.asar.unpacked', 'cli', 'product.json'),
       path.join(dir, '..', '..', 'resources', 'app.asar.unpacked', 'cli', 'product.json')];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch (_) {}
  }
  return null;
}

// WorkBuddy resolves its cache/data root from WORKBUDDY_CONFIG_DIR or from the
// bundled product config (config.customUserDataDir / dataFolderName). Mirror
// that choice so WorkDaddy and WorkBuddy keep reading the same directory, while
// ignoring stale variables inherited from CodeBuddy/sibling terminals (#17).
function resolveWorkBuddyDataRoot(base, options = {}) {
  if (!base || base.kind !== 'workbuddy') return base && base.dataRoot;
  const env = options.env || process.env;
  const homeDir = options.home || os.homedir();
  const isAi = base.id === 'workbuddy-ai';
  const accept = (value, { requireDatabase = false } = {}) => {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const expanded = raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\') ? path.join(homeDir, raw.slice(1)) : raw;
    if (!path.isAbsolute(expanded)) return '';
    const resolved = path.resolve(expanded);
    if (isForeignWorkBuddyConfigName(path.basename(resolved), isAi)) return '';
    if (requireDatabase) {
      try { if (!fs.statSync(path.join(resolved, 'workbuddy.db')).isFile()) return ''; } catch (_) { return ''; }
    }
    return resolved;
  };
  for (const key of ['WORKBUDDY_CONFIG_DIR', 'CODEBUDDY_CONFIG_DIR']) {
    const resolved = accept(env[key], { requireDatabase: true });
    if (resolved) return resolved;
  }
  const folder = String(env.WORKBUDDY_DATA_FOLDER_NAME || '').trim();
  if (folder && !/[\\/]/.test(folder) && folder !== '.' && folder !== '..' && !isForeignWorkBuddyConfigName(folder, isAi)) {
    const candidate = path.resolve(homeDir, folder);
    try { if (fs.statSync(path.join(candidate, 'workbuddy.db')).isFile()) return candidate; } catch (_) {}
  }
  const product = readBundledWorkBuddyProductConfig(base);
  if (product) {
    const custom = product.config && typeof product.config.customUserDataDir === 'string'
      ? product.config.customUserDataDir.trim() : '';
    if (custom) {
      const resolved = path.isAbsolute(custom) ? accept(custom) : accept(path.join(homeDir, custom));
      if (resolved) return resolved;
    }
    const folderName = typeof product.dataFolderName === 'string' ? product.dataFolderName.trim() : '';
    if (folderName && !/[\\/]/.test(folderName) && folderName !== '.' && folderName !== '..' &&
        !isForeignWorkBuddyConfigName(folderName, isAi)) {
      return path.resolve(homeDir, folderName);
    }
  }
  return base.dataRoot;
}

function applyWorkBuddyTarget(profile, target) {
  if (!target || !target.configured || !target.binary) return profile;
  if (target.clientType === 'official') {
    return {
      ...profile,
      appPath: target.binary,
      binaryNames: target.processNames || [path.basename(target.binary)],
      cdp: target.cdp || { mode: 'argument' },
      configuredTarget: true,
      customTarget: false,
      targetVersion: target.version || '',
      lockTargetVersion: false,
    };
  }
  return {
    ...profile,
    appPath: target.binary,
    ...(target.dataRoot ? { dataRoot: target.dataRoot } : {}),
    authFile: target.authFile || null,
    ...(target.sessionDb ? { sessionDb: target.sessionDb } : {}),
    ...(target.modelsFile ? { modelsFile: target.modelsFile } : {}),
    apiHost: target.apiHost || '',
    capabilities: { ...profile.capabilities, ...(target.capabilities || {}) },
    targetHints: [...(target.targetHints || [])],
    binaryNames: target.processNames || [target.processName || path.basename(target.binary)],
    cdp: target.cdp || { mode: 'argument' },
    configuredTarget: true,
    customTarget: true,
    targetVersion: target.version || '',
    lockTargetVersion: false,
  };
}

function getProfile(id = process.env.WBSWITCH_PROFILE || 'workbuddy-cn', options = {}) {
  const key = String(id || '').trim().toLowerCase();
  if (PROFILES[key]) {
    let base = PROFILES[key];
    if (base.kind !== 'workbuddy') return base;
    const platform = options.platform || process.platform;
    const env = options.env || process.env;
    const dataDir = options.dataDir || env.WBSWITCH_DATA_DIR || profileDataDir(base);
    const dataRoot = resolveWorkBuddyDataRoot(base, { ...options, env });
    if (dataRoot && dataRoot !== base.dataRoot) {
      base = {
        ...base,
        dataRoot,
        sessionDb: path.join(dataRoot, 'workbuddy.db'),
        modelsFile: path.join(dataRoot, 'models.json'),
      };
    }
    const target = readWorkBuddyTarget({ dataDir, profileId: key, env, platform });
    return applyWorkBuddyTarget(base, target);
  }
  throw new Error(`未知客户端 profile: ${id}`);
}

function listProfiles() { return Object.values(PROFILES).map((p) => ({ ...p, capabilities: { ...p.capabilities }, targetHints: [...p.targetHints] })); }

function listInstalledModelSources(activeId) {
  const active = PROFILES[activeId];
  return Object.keys(PROFILES)
    .filter((id) => id !== activeId)
    .map((id) => PROFILES[id])
    .map((profile) => {
      const installed = fs.existsSync(resolveProfileAppPath(profile));
      const available = fs.existsSync(profile.modelsFile);
      // 防御：仅当两端模型文件实际指向同一路径时才视为共享（正常情况
      // CN/AI 各用各的 models.json，可互相导入；若未来某端路径缺失需容错）
      const shared = !!(active && active.modelsFile && profile.modelsFile &&
        path.resolve(active.modelsFile) === path.resolve(profile.modelsFile));
      return {
        profileId: profile.id,
        name: profile.name,
        modelsFile: profile.modelsFile,
        installed,
        available,
        shared,
      };
    });
}

function profileDataDir(profile, configured) {
  if (configured) return configured;
  if (profile.id === 'workbuddy-cn') return sharedDataDir();
  return path.join(sharedDataDir(), 'profiles', profile.id);
}

module.exports = { isCodeBuddyBinary, PROFILES, applyWorkBuddyTarget, getProfile, listProfiles, listInstalledModelSources, profileDataDir, resolveProfileAppPath, sharedDataDir, resolveWorkBuddyDataRoot };
