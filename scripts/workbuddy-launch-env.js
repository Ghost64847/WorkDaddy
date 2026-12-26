'use strict';

const fs = require('fs');
const path = require('path');

// Update origins differ from the billing/API host (CN uses codebuddy.cn there).
const UPDATE_ORIGINS = Object.freeze({
  'workbuddy-cn': 'https://www.workbuddy.cn',
  'workbuddy-ai': 'https://www.workbuddy.ai',
});

const CONFIG_DIR_KEYS = ['WORKBUDDY_CONFIG_DIR', 'CODEBUDDY_CONFIG_DIR', 'WORKBUDDY_DATA_FOLDER_NAME'];

// WorkBuddy resolves its own cache/data directory from its product config or a
// user-provided WORKBUDDY_CONFIG_DIR. Only strip inherited values that clearly
// belong to the sibling client (for example a terminal opened from the other
// WorkBuddy), never a user's custom directory.
function isForeignConfigValue(value, profileId) {
  const raw = String(value || '').trim();
  if (!raw) return false;
  const normalized = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase();
  if (!base) return false;
  if (base === '.codebuddy' || base === 'codebuddy' || base === '.codebuddy-cn' || base === 'codebuddy-cn') return true;
  if (profileId === 'workbuddy-ai') return base === '.workbuddy' || base === 'workbuddy';
  return base === '.workbuddy-ai' || base === 'workbuddy-ai' || base === 'workbuddyai';
}

// Use the binary being launched, since an update can leave profile.targetVersion stale.
function needsWorkBuddyCdpEnv(profileId, binary, cdpPort) {
  if (!Number.isInteger(cdpPort) || cdpPort < 1 || cdpPort > 65535) return false;
  const match = /[\\/]versions[\\/](\d+\.\d+\.\d+)(?:\.\d+)?[\\/]([^\\/]+)$/i.exec(binary);
  const exe = profileId === 'workbuddy-ai' ? 'workbuddyai-app.exe' : 'workbuddy-app.exe';
  if (!match || match[2].toLowerCase() !== exe) return false;
  const [major, minor, patch] = match[1].split('.').map(Number);
  return major > 5 || (major === 5 && (minor > 14 || (minor === 14 && patch >= 1)));
}

function getWorkBuddyLaunchEnv(profile, dataDir, platform = process.platform, env = process.env, { binary, cdpPort } = {}) {
  const childEnv = { ...env };
  if (platform !== 'win32' || profile.customTarget || !Object.hasOwn(UPDATE_ORIGINS, profile.id)) return childEnv;
  if (!profile.dataRoot || !path.isAbsolute(profile.dataRoot) || !dataDir || !path.isAbsolute(dataDir)) {
    throw new Error('无法隔离 WorkBuddy 更新：客户端或 WorkDaddy 数据目录不是绝对路径');
  }

  // #424: the official Windows updater restores cached Setup.exe files before
  // checking its feed. Pinning the URL alone cannot exclude a sibling installer.
  // A stable profile-specific TEMP isolates the cache without deleting any files.
  // Use DATA_DIR rather than inherited TEMP so child restarts cannot nest paths.
  const tempDir = path.join(dataDir, 'client-tmp', profile.id);
  try {
    fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new Error('无法创建 WorkBuddy 独立临时目录，请检查 WorkDaddy 数据目录的写入权限', { cause: error });
  }
  const overrides = {
    WORKBUDDY_UPDATE_URL: UPDATE_ORIGINS[profile.id],
    TEMP: tempDir,
    TMP: tempDir,
  };
  // WorkBuddy 5.14.1+ may ignore the CDP switch in production. Scope this to the child.
  if (needsWorkBuddyCdpEnv(profile.id, binary, cdpPort)) overrides.NODE_ENV = 'development';
  // Windows keys are case-insensitive. Remove aliases before adding canonical
  // names; Node otherwise passes only the first case variant to the child.
  for (const key of Object.keys(childEnv)) {
    if (Object.hasOwn(overrides, key.toUpperCase())) delete childEnv[key];
  }
  // #17: never force WORKBUDDY_CONFIG_DIR/CODEBUDDY_CONFIG_DIR back to the
  // default folder. WorkBuddy applies its own configured cache directory when
  // these variables are absent; only drop stale sibling-profile values.
  for (const key of Object.keys(childEnv)) {
    const upper = key.toUpperCase();
    if (!CONFIG_DIR_KEYS.includes(upper)) continue;
    if (isForeignConfigValue(childEnv[key], profile.id)) delete childEnv[key];
  }
  return Object.assign(childEnv, overrides);
}

module.exports = { getWorkBuddyLaunchEnv, isForeignConfigValue };
