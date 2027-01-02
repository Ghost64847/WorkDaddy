'use strict';

/**
 * CodeBuddy CLI 账号自动轮换（仅国内版）—— 独立版总控使用。
 *
 * 目标：在临期积分被浪费前，把官方 CLI 登录文件切到「最早到期」的可用账号。
 * 决策链移植自社区分支 rotate.rs 的思路，全部为显式入参的纯函数（可单测）：
 *   1) 无可用候选 → skip
 *   2) 冷却期（上次切换后 cooldownMinutes 内）→ skip
 *   3) 候选剩余积分低于 minRemainingCredits → skip
 *   4) 当前账号积分距到期超过 minUrgencyHours（不够紧迫）→ skip
 *      （当前账号无到期数据视为紧迫：用它消耗最早到期的候选）
 *   5) 防抖动：候选只比当前早不到 minGapHours → skip
 * 切换动作由 cli-switch.js 执行（含退出标记/回退保护等安全守卫）。
 */

const { selectRotationCandidate } = require('./credit-rotation.js');

const DAY_MS = 24 * 3600 * 1000;
const ROTATION_LOG_LIMIT = 50;

const DEFAULT_ROTATION_CONFIG = Object.freeze({
  enabled: false,
  intervalMinutes: 60,
  cooldownMinutes: 120,
  minRemainingCredits: 50,
  minUrgencyHours: 72,
  minGapHours: 24,
});

function normalizeRotationConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const numberInRange = (value, min, max, fallback) => {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(Math.max(number, min), max);
  };
  return {
    enabled: source.enabled === true,
    intervalMinutes: numberInRange(source.intervalMinutes, 15, 24 * 60, DEFAULT_ROTATION_CONFIG.intervalMinutes),
    cooldownMinutes: numberInRange(source.cooldownMinutes, 0, 7 * 24 * 60, DEFAULT_ROTATION_CONFIG.cooldownMinutes),
    minRemainingCredits: numberInRange(source.minRemainingCredits, 0, 10 * 1000 * 10000, DEFAULT_ROTATION_CONFIG.minRemainingCredits),
    minUrgencyHours: numberInRange(source.minUrgencyHours, 0, 365, DEFAULT_ROTATION_CONFIG.minUrgencyHours),
    minGapHours: numberInRange(source.minGapHours, 0, 365, DEFAULT_ROTATION_CONFIG.minGapHours),
  };
}

function usableExpiry(account, now) {
  const list = Array.isArray(account && account.creditSegments) ? account.creditSegments : [];
  const expiries = list
    .filter((segment) => segment && typeof segment === 'object')
    .map((segment) => ({ remaining: Number(segment.remaining), expiresAt: Number(segment.expiresAt) }))
    .filter((segment) => Number.isFinite(segment.remaining) && segment.remaining > 0 && Number.isFinite(segment.expiresAt) && segment.expiresAt > now)
    .sort((a, b) => a.expiresAt - b.expiresAt);
  if (!expiries.length) return Number.isFinite(Number(account.credits)) && Number(account.credits) > 0 ? null : undefined;
  return expiries[0].expiresAt;
}

/**
 * 轮换决策（纯函数）。
 * accounts: [{uid, credits, creditUnlimited, creditSegments}]
 * state: {lastSwitchAt, lastTargetUid}
 */
function decideCliRotation({ accounts, currentUid, state, config, now } = {}) {
  const current = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const cfg = normalizeRotationConfig(config);
  const list = Array.isArray(accounts) ? accounts.filter((a) => a && typeof a === 'object') : [];
  const meta = { currentUid: String(currentUid || ''), candidates: 0 };
  const candidate = selectRotationCandidate(list, currentUid, current);
  if (!candidate || !candidate.account || !candidate.segment) {
    return { action: 'skip', reason: 'no-candidate', ...meta };
  }
  meta.candidates = 1;
  const targetUid = String(candidate.account.uid || '');
  const targetCredits = Number(candidate.account.credits);
  const targetExpiry = candidate.segment.expiresAt;
  const target = list.find((a) => String(a.uid) === targetUid) || candidate.account;
  const targetExpiryResolved = Number.isFinite(targetExpiry) ? targetExpiry : usableExpiry(target, current);
  const lastSwitchAt = Number(state && state.lastSwitchAt) || 0;
  if (lastSwitchAt > 0 && current - lastSwitchAt < cfg.cooldownMinutes * 60 * 1000) {
    return { action: 'skip', reason: 'cooldown', targetUid, ...meta };
  }
  if (Number.isFinite(targetCredits) && targetCredits < cfg.minRemainingCredits) {
    return { action: 'skip', reason: 'below-min-remaining', targetUid, ...meta };
  }
  const currentAccount = list.find((a) => String(a.uid) === String(currentUid || ''));
  const currentExpiry = currentAccount ? usableExpiry(currentAccount, current) : undefined;
  if (currentExpiry !== undefined && currentExpiry !== null && (currentExpiry - current) > cfg.minUrgencyHours * 3600 * 1000) {
    return { action: 'skip', reason: 'not-urgent', targetUid, ...meta };
  }
  if (targetExpiryResolved == null) {
    return { action: 'skip', reason: 'target-without-expiry', targetUid, ...meta };
  }
  if (currentExpiry != null && (currentExpiry - targetExpiryResolved) < cfg.minGapHours * 3600 * 1000) {
    return { action: 'skip', reason: 'marginal-gain', targetUid, ...meta };
  }
  return {
    action: 'switch',
    reason: 'due',
    targetUid,
    meta: {
      ...meta,
      targetCredits: Number.isFinite(targetCredits) ? targetCredits : null,
      targetExpiresAt: targetExpiryResolved,
      currentExpiresAt: currentExpiry == null ? null : currentExpiry,
    },
  };
}

function appendRotationLog(log, entry) {
  const list = Array.isArray(log) ? log : [];
  return [...list, { at: Date.now(), ...entry }].slice(-ROTATION_LOG_LIMIT);
}

module.exports = {
  DEFAULT_ROTATION_CONFIG,
  ROTATION_LOG_LIMIT,
  normalizeRotationConfig,
  decideCliRotation,
  appendRotationLog,
};
