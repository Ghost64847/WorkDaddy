'use strict';

const { spawn } = require('node:child_process');

function requireSafeArgument(value, label) {
  if (typeof value !== 'string' || !value.trim() || /[\r\n\0"]/.test(value)) {
    throw new Error(`Windows update ${label} is invalid`);
  }
  return value;
}

function launchWindowsUpdate(options, spawnImpl = spawn) {
  const vbsPath = requireSafeArgument(options && options.vbsPath, 'VBS path');
  const scriptPath = requireSafeArgument(options && options.scriptPath, 'PowerShell script path');
  const packagePath = requireSafeArgument(options && options.packagePath, 'package path');
  const appDir = requireSafeArgument(options && options.appDir, 'app directory');
  const port = Number(options && options.port);
  const logPath = requireSafeArgument(options && options.logPath, 'log path');
  const attemptId = requireSafeArgument(options && options.attemptId, 'attempt id');
  const profile = requireSafeArgument(options && options.profile, 'profile');
  if (!/\.vbs$/i.test(vbsPath)) throw new Error('Windows update helper must be a VBS script');
  if (!/\.ps1$/i.test(scriptPath)) throw new Error('Windows update helper must target apply-update.ps1');
  if (!/\.(exe|zip)$/i.test(packagePath)) throw new Error('Windows update package must be Setup.exe or a legacy ZIP');
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('Windows update port is invalid');
  if (!/^[A-Za-z0-9._-]+$/.test(profile)) throw new Error('Windows update profile is invalid');
  const args = [
    '//nologo',
    vbsPath,
    scriptPath,
    packagePath,
    appDir,
    String(port),
    logPath,
    attemptId,
    profile,
  ];
  return spawnImpl('wscript.exe', args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
}

module.exports = { launchWindowsUpdate };
