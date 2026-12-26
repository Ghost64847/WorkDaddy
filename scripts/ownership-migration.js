'use strict';

// 切号后的共享池归属迁移编排。
//
// 登录凭据写入成功后，renderer 里的账号可能还没跟上；此时直接迁移会把会话归属
// 交给一个尚未生效的账号，迁移一旦失败会话就会在客户端里变成空列表。这里先轮询
// wb.account.profile() 确认 uid，确认后再迁移。切号接口不因此阻塞：确认在后台
// 进行，超时或失败按递增间隔重试；CDP 未连接时账号无法确认，只延后重试，绝不
// 直接迁移。队列状态通过 onChange 落盘，daemon 重启后可以继续未完成的迁移。

const DEFAULT_INTERVAL_MS = 250;
// 确认窗口需覆盖切号后页面 reload 与 wb.account 挂载，避免每次切号先撞短超时再退避。
const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_RETRY_DELAYS_MS = [5000, 15000, 30000, 60000];
// CDP 断开时使用更长的退避间隔；固定退避用尽后转入低频兜底，不永久丢弃待迁移归属。
const DEFAULT_UNAVAILABLE_RETRY_DELAYS_MS = [15000, 30000, 60000, 120000, 300000];
const EXHAUSTED_RETRY_INTERVAL_MS = 60000;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 轮询 renderer 当前账号，返回 confirmed / timeout / unavailable。
 * CDP 未连接时返回 unavailable：没有任何证据可确认账号，调用方不得迁移。
 */
async function pollRendererAccount(options = {}) {
  const expectedUid = String(options.expectedUid || '').trim();
  const read = options.read;
  const isConnected = typeof options.isConnected === 'function' ? options.isConnected : () => true;
  const sleep = typeof options.sleep === 'function' ? options.sleep : defaultSleep;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : DEFAULT_INTERVAL_MS;
  const timeoutMs = Number(options.timeoutMs) >= 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  if (!expectedUid || typeof read !== 'function') return 'timeout';
  if (!isConnected()) return 'unavailable';
  const deadline = now() + timeoutMs;
  for (;;) {
    let uid = '';
    try { uid = String(await read() || '').trim(); } catch (_) {}
    if (uid === expectedUid) return 'confirmed';
    const remaining = deadline - now();
    if (remaining <= 0) return 'timeout';
    await sleep(Math.min(intervalMs, remaining));
    if (!isConnected()) return 'unavailable';
  }
}

/**
 * 归属迁移队列。按 uid 入队，确认 renderer 账号后才迁移；确认超时或迁移抛错时
 * 按 retryDelaysMs 依次延后重试，confirm 返回 unavailable（CDP 未连接）时按
 * unavailableRetryDelaysMs 重试，两组间隔都有明确上限。只有迁移成功或确定性
 * 失效（error.fatal / 会话已不存在）才出队。队列跨账号切换保留：确认按 uid
 * 进行，旧项在 renderer 给出该 uid 之前不会迁移，切回原账号时继续处理。
 */
function createOwnershipMigration(options = {}) {
  const confirm = options.confirm;
  const migrate = options.migrate;
  if (typeof confirm !== 'function' || typeof migrate !== 'function') {
    throw new TypeError('归属迁移队列缺少 confirm 或 migrate 实现');
  }
  const log = typeof options.log === 'function' ? options.log : () => {};
  const onChange = typeof options.onChange === 'function' ? options.onChange : null;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const setTimer = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
  const clearTimer = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;
  const delays = Array.isArray(options.retryDelaysMs) && options.retryDelaysMs.length
    ? options.retryDelaysMs.slice()
    : DEFAULT_RETRY_DELAYS_MS;
  const unavailableDelays = Array.isArray(options.unavailableRetryDelaysMs) && options.unavailableRetryDelaysMs.length
    ? options.unavailableRetryDelaysMs.slice()
    : DEFAULT_UNAVAILABLE_RETRY_DELAYS_MS;
  const pending = new Map();
  let lastFailure = null;
  let tail = Promise.resolve();
  const serial = (fn) => {
    const task = tail.then(fn);
    tail = task.catch(() => {});
    return task;
  };

  function shortUid(uid) {
    return String(uid || '').slice(0, 8);
  }

  function status() {
    const entries = Array.from(pending.values()).map((entry) => ({ uid: entry.uid, startedAt: entry.startedAt }));
    if (entries.length) {
      const snapshot = { uid: entries[0].uid, startedAt: entries[0].startedAt };
      if (entries.length > 1) snapshot.pending = entries;
      return snapshot;
    }
    if (lastFailure) {
      return { uid: lastFailure.uid, startedAt: lastFailure.startedAt, failed: true, lastError: lastFailure.lastError };
    }
    return null;
  }

  function notify() {
    if (!onChange) return;
    try { onChange(status()); } catch (_) {}
  }

  function drop(entry) {
    if (pending.get(entry.uid) !== entry) return false;
    pending.delete(entry.uid);
    if (entry.timer) {
      try { clearTimer(entry.timer); } catch (_) {}
      entry.timer = null;
    }
    return true;
  }

  function finish(entry) {
    drop(entry);
    notify();
  }

  function isDefinitiveFailure(error) {
    if (!error || typeof error !== 'object') return false;
    if (error.fatal === true || error.definitive === true) return true;
    return /会话(已)?不存在/.test(String(error.message || ''));
  }

  function scheduleAttempt(entry, delayMs) {
    if (entry.timer) { try { clearTimer(entry.timer); } catch (_) {} }
    entry.timer = setTimer(() => {
      entry.timer = null;
      if (pending.get(entry.uid) !== entry) return;
      serial(() => runAttempt(entry));
    }, delayMs);
    if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref();
  }

  async function runAttempt(entry) {
    if (entry.running) return null;
    entry.running = true;
    try { return await attempt(entry); }
    finally { entry.running = false; }
  }

  function retryLater(entry, reason, kind) {
    if (pending.get(entry.uid) !== entry) return null;
    const unavailable = kind === 'unavailable';
    const plan = unavailable ? unavailableDelays : delays;
    const index = unavailable ? entry.unavailableAttempts : entry.attempts;
    const delay = plan[index];
    if (unavailable) entry.unavailableAttempts += 1;
    else entry.attempts += 1;
    if (delay == null) {
      // 慢加载、后台节流或临时未就绪不能让归属永久停在旧账号：绑定在原本地空间上的
      // 会话会在新账号侧栏不可见。保留 pending（继续落盘）、低频兜底重试；再次切到
      // 该账号时 enqueue 会立即唤醒确认，只有成功或确定性失败才出队。
      const fallbackMs = Number(options.exhaustedRetryMs) > 0 ? Number(options.exhaustedRetryMs) : EXHAUSTED_RETRY_INTERVAL_MS;
      scheduleAttempt(entry, fallbackMs);
      log('[shared-pool-switch] 账号暂未确认，保留待迁移归属并低频重试 uid=' + shortUid(entry.uid)
        + ' retryIn=' + fallbackMs + 'ms' + (reason ? ' ' + reason : ''));
      notify();
      return null;
    }
    scheduleAttempt(entry, delay);
    log('[shared-pool-switch] 归属迁移延后重试 uid=' + shortUid(entry.uid)
      + (unavailable ? ' kind=unavailable' : '') + ' retryIn=' + delay + 'ms'
      + (reason ? ' ' + reason : ''));
    notify();
    return null;
  }

  async function migrateNow(entry) {
    if (pending.get(entry.uid) !== entry) return null;
    try {
      const result = await migrate(entry.uid);
      lastFailure = null;
      finish(entry);
      log('[shared-pool-switch] 账号已确认，会话归属迁移完成 uid=' + shortUid(entry.uid));
      return result;
    } catch (error) {
      const message = error && error.message ? error.message : String(error || '未知错误');
      if (isDefinitiveFailure(error)) {
        lastFailure = { uid: entry.uid, startedAt: entry.startedAt, lastError: message };
        finish(entry);
        log('[shared-pool-switch] 归属迁移确定性失败，停止重试 uid=' + shortUid(entry.uid) + ' ' + message);
        return null;
      }
      log('[shared-pool-switch] 会话归属迁移失败: ' + message);
      return retryLater(entry, message);
    }
  }

  async function attempt(entry) {
    if (pending.get(entry.uid) !== entry) return null;
    let outcome = 'timeout';
    try { outcome = await confirm(entry.uid); }
    catch (_) { outcome = 'unavailable'; }
    if (outcome === 'confirmed') return migrateNow(entry);
    if (outcome === 'unavailable') {
      return retryLater(entry, 'CDP 未连接，渲染进程账号不可确认', 'unavailable');
    }
    return retryLater(entry);
  }

  function enqueue(uidValue) {
    const uid = String(uidValue || '').trim();
    if (!uid) return Promise.resolve(null);
    const existing = pending.get(uid);
    if (existing) {
      // 再次切到该账号时，若正挂在退避定时器上且不在执行中，立即唤醒确认而不干等。
      if (existing.timer && !existing.running) {
        try { clearTimer(existing.timer); } catch (_) {}
        existing.timer = null;
        existing.done = serial(() => runAttempt(existing));
      }
      notify();
      return existing.done;
    }
    const entry = {
      uid,
      startedAt: now(),
      attempts: 0,
      unavailableAttempts: 0,
      running: false,
      timer: null,
      done: null,
    };
    pending.set(uid, entry);
    entry.done = serial(() => runAttempt(entry));
    notify();
    return entry.done;
  }

  function cancel(uidValue) {
    const uid = String(uidValue || '').trim();
    if (!uid) return false;
    const entry = pending.get(uid);
    if (!entry) return false;
    const dropped = drop(entry);
    if (dropped) notify();
    return dropped;
  }

  return {
    enqueue,
    cancel,
    status,
    pendingCount: () => pending.size,
  };
}

module.exports = {
  DEFAULT_INTERVAL_MS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_RETRY_DELAYS_MS,
  DEFAULT_UNAVAILABLE_RETRY_DELAYS_MS,
  pollRendererAccount,
  createOwnershipMigration,
};
