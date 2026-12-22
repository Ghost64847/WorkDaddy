'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const daemon = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'daemon.js'), 'utf8');

// issue #23：WorkDaddy 后台批量刷新当前正在使用的账号，与官方客户端交替轮换
// refresh token，把对方顶成 revoked，WorkBuddy 判 authentication.storage_changed
// 掉登录。修复要求：后台批量刷新跳过活跃账号 + 切号前等待进行中的刷新 + 备份实时登录态。

test('panel batch refresh skips the active (current) account', () => {
  const start = daemon.indexOf('async function refreshAllAccountTokensOnPanelOpen()');
  const end = daemon.indexOf('async function dailyCheckin(', start);
  assert.ok(start >= 0 && end > start, 'refreshAllAccountTokensOnPanelOpen block not found');
  const body = daemon.slice(start, end);
  // 活跃账号判定与跳过分支
  assert.match(body, /if \(isCurrentAccountUid\(uid\)\) \{/);
  assert.match(body, /reason: 'active-account'/);
  // 跳过必须发生在发起 force 刷新之前
  const skipAt = body.indexOf("reason: 'active-account'");
  const forceAt = body.indexOf('refreshAccountBackupToken(uid, { dailyKeepalive: true, force: true })');
  assert.ok(skipAt >= 0 && forceAt > skipAt, 'active-account skip must precede forced refresh');
});

test('switch waits for in-flight token refreshes before writing logins', () => {
  const start = daemon.indexOf('async function switchAccountForProfile(uid, options = {})');
  const end = daemon.indexOf('function scheduleBackup(', start);
  assert.ok(start >= 0 && end > start, 'switchAccountForProfile block not found');
  const body = daemon.slice(start, end);
  assert.match(body, /typeof accountTokenRefreshes !== 'undefined' && accountTokenRefreshes\.size/);
  assert.match(body, /await Promise\.allSettled\(Array\.from\(accountTokenRefreshes\.values\(\)\)\)/);
  const waitAt = body.indexOf('Promise.allSettled');
  const switchAt = body.indexOf('switchTo(DATA_DIR, uid, log)');
  assert.ok(waitAt >= 0 && switchAt > waitAt, 'wait must precede switchTo');
});

test('workbuddy switch backs up live auth state before switching', () => {
  const start = daemon.indexOf('async function switchAccountForProfile(uid, options = {})');
  const end = daemon.indexOf('function scheduleBackup(', start);
  const body = daemon.slice(start, end);
  // workbuddy 分支也必须先备份实时登录态（此前只有 codeBuddyNative 分支有）
  assert.match(body, /fs\.existsSync\(AUTH_FILE\)\)[\s\S]{0,120}backupCurrent\(DATA_DIR, log\);/);
  const backupAt = body.indexOf('backupCurrent(DATA_DIR, log);');
  const switchAt = body.indexOf('switchTo(DATA_DIR, uid, log)');
  assert.ok(backupAt >= 0 && switchAt > backupAt, 'backup must precede switchTo in workbuddy branch');
});

test('patch version bumped and build id reflects the fix', () => {
  assert.match(daemon, /const DAEMON_VERSION = '1\.13\.3';/);
  assert.match(daemon, /release-1\.13\.3-account-switch-lock-cdp-timeout-fix/);
});
