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

function getWorkBuddyLaunchEnv(profile, dataDir, platform = process.platform, env = process.env) {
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

// WorkBuddy 5.14.x's packaged Windows build strips CDP switches unless its
// own devtools gate sees NODE_ENV=development. Only add that marker to an
// official WorkBuddy child that is actually being launched with a valid CDP
// port. Never persist it in WorkDaddy's or the user's environment.
function enableWindowsWorkBuddyCdpEnvironment(profile, childEnv, platform = process.platform, cdpPort) {
  const port = Number(cdpPort);
  if (platform !== 'win32' || profile?.customTarget || profile?.kind !== 'workbuddy' ||
      !Number.isInteger(port) || port < 1 || port > 65535) return childEnv;
  return { ...childEnv, NODE_ENV: 'development' };
}

module.exports = { getWorkBuddyLaunchEnv, isForeignConfigValue, enableWindowsWorkBuddyCdpEnvironment };
