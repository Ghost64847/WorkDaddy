'use strict';

/**
 * 安装形态标记（独立版 unified / 分立版 split）。
 *
 * 两条产品线共用同一个数据根 <appSupport>/WorkDaddy（workbuddy-cn 占根，其余
 * profiles/<id>），因此形态标记放在共享根 `installation-mode.json`，供两种形态的
 * 启动器、daemon 与 watchdog 做互斥校验：同一台机器同一时刻只允许一种形态的
 * 生命周期存在，避免两边同时切号、抢同一 authFile 或互相覆盖账号备份。
 *
 * 标记缺失或启动方未声明 WBSWITCH_LAUNCH_FORM 时保持旧行为（单形态机器、
 * 手动 node daemon.js、测试环境），守卫不生效——保证对现有安装零影响。
 */

const fs = require('fs');
const path = require('path');
const { replaceFileWithRetry } = require('./atomic-file-write.js');

const MODES = Object.freeze({ SPLIT: 'split', UNIFIED: 'unified' });
const LAUNCH_FORMS = Object.freeze({ SPLIT: 'split', UNIFIED: 'unified' });
const FILE_NAME = 'installation-mode.json';

function modeFilePath(dir) {
  return path.join(dir, FILE_NAME);
}

function readInstallMode(dir, options = {}) {
  const fileSystem = options.fs || fs;
  try {
    const parsed = JSON.parse(fileSystem.readFileSync(modeFilePath(dir), 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.mode !== MODES.SPLIT && parsed.mode !== MODES.UNIFIED) return null;
    return {
      mode: parsed.mode,
      version: typeof parsed.version === 'string' ? parsed.version.slice(0, 64) : '',
      installPath: typeof parsed.installPath === 'string' ? parsed.installPath : '',
      updatedAt: Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : null,
    };
  } catch (_) {
    return null;
  }
}

function writeInstallMode(dir, body, options = {}) {
  const fileSystem = options.fs || fs;
  if (!body || (body.mode !== MODES.SPLIT && body.mode !== MODES.UNIFIED)) {
    throw new Error(`未知安装形态: ${body && body.mode}`);
  }
  const record = {
    mode: body.mode,
    version: typeof body.version === 'string' ? body.version.slice(0, 64) : '',
    installPath: typeof body.installPath === 'string' ? body.installPath.slice(0, 512) : '',
    updatedAt: Date.now(),
  };
  fileSystem.mkdirSync(dir, { recursive: true, mode: 0o700 });
  replaceFileWithRetry(modeFilePath(dir), JSON.stringify(record, null, 2) + '\n', 0o600, { fs: fileSystem });
  return record;
}

/**
 * 纯函数：声明为 launchForm 的启动方是否允许在该数据根上启动生命周期。
 * 标记缺失 / 未声明启动形态 → 放行（旧行为）；声明与标记一致 → 放行；
 * 其余（split 对 unified、unified 对 split）→ 拒绝并返回冲突形态。
 */
function resolveLaunchPermission(record, launchForm) {
  if (!record || !launchForm) return { allowed: true, conflict: null };
  if (record.mode === launchForm) return { allowed: true, conflict: null };
  return { allowed: false, conflict: record.mode };
}

function launchFormFromEnv(env) {
  const raw = (env || process.env).WBSWITCH_LAUNCH_FORM;
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  return value === LAUNCH_FORMS.SPLIT || value === LAUNCH_FORMS.UNIFIED ? value : null;
}

module.exports = { MODES, LAUNCH_FORMS, FILE_NAME, modeFilePath, readInstallMode, writeInstallMode, resolveLaunchPermission, launchFormFromEnv };
