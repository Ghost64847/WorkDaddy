'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { pollRendererAccount, createOwnershipMigration } = require('../scripts/ownership-migration.js');

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function createTimers() {
  let nextId = 0;
  const timers = new Map();
  return {
    setTimeout(fn, ms) {
      const timer = { id: ++nextId, fn, ms, cleared: false, unref() {} };
      timers.set(timer.id, timer);
      return timer;
    },
    clearTimeout(timer) {
      if (!timer) return;
      timer.cleared = true;
      timers.delete(timer.id);
    },
    delays() {
      return Array.from(timers.values()).map((timer) => timer.ms);
    },
    count() {
      return timers.size;
    },
    runNext() {
      const timer = timers.values().next().value;
      if (!timer) return false;
      timers.delete(timer.id);
      timer.fn();
      return true;
    },
  };
}

test('pollRendererAccount confirms the expected account, times out on mismatch and reports unavailable without CDP', async () => {
  let clock = 0;
  let reads = 0;
  const confirmed = await pollRendererAccount({
    expectedUid: 'two',
    read: async () => (++reads >= 3 ? 'two' : 'one'),
    isConnected: () => true,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    intervalMs: 10,
    timeoutMs: 50,
  });
  assert.equal(confirmed, 'confirmed');
  assert.equal(reads, 3);

  clock = 0;
  const timedOut = await pollRendererAccount({
    expectedUid: 'two',
    read: async () => 'one',
    isConnected: () => true,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    intervalMs: 10,
    timeoutMs: 35,
  });
  assert.equal(timedOut, 'timeout');
  assert.ok(clock >= 35, 'poll must stop once the timeout deadline is reached');

  let disconnectedReads = 0;
  const unavailable = await pollRendererAccount({
    expectedUid: 'two',
    read: async () => { disconnectedReads += 1; return 'two'; },
    isConnected: () => false,
    now: () => 0,
    sleep: async () => {},
  });
  assert.equal(unavailable, 'unavailable');
  assert.equal(disconnectedReads, 0, 'an unavailable renderer must not be treated as confirmed');
});

test('ownership migration waits for confirmation, migrates once and clears persisted state', async () => {
  const timers = createTimers();
  const states = [];
  const migrated = [];
  const queue = createOwnershipMigration({
    confirm: async () => 'confirmed',
    migrate: async (uid) => { migrated.push(uid); return { sessions: 2 }; },
    onChange: (state) => states.push(state),
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    log() {},
  });
  const result = await queue.enqueue('two');
  await flush();
  assert.deepEqual(migrated, ['two']);
  assert.deepEqual(result, { sessions: 2 });
  assert.equal(queue.pendingCount(), 0);
  assert.equal(queue.status(), null);
  assert.equal(states[0].uid, 'two');
  assert.equal(states[states.length - 1], null);
});

test('ownership migration retries a timed out confirmation with the configured backoff', async () => {
  const timers = createTimers();
  const migrated = [];
  let confirmations = 0;
  const queue = createOwnershipMigration({
    confirm: async () => (++confirmations === 1 ? 'timeout' : 'confirmed'),
    migrate: async (uid) => { migrated.push(uid); return { sessions: 1 }; },
    retryDelaysMs: [100, 200],
    unavailableRetryDelaysMs: [300],
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    log() {},
  });
  queue.enqueue('two');
  await flush();
  assert.deepEqual(migrated, [], 'migration must not run before the renderer confirms the account');
  assert.deepEqual(timers.delays(), [100]);
  assert.equal(queue.status().uid, 'two');

  assert.equal(timers.runNext(), true);
  await flush();
  assert.deepEqual(migrated, ['two']);
  assert.equal(queue.pendingCount(), 0);
  assert.equal(timers.count(), 0);
});

test('ownership migration never migrates while CDP is unavailable and uses the unavailable backoff', async () => {
  const timers = createTimers();
  const migrated = [];
  let confirmations = 0;
  const queue = createOwnershipMigration({
    confirm: async () => { confirmations += 1; return 'unavailable'; },
    migrate: async (uid) => { migrated.push(uid); return {}; },
    retryDelaysMs: [100],
    unavailableRetryDelaysMs: [300, 600],
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    log() {},
  });
  queue.enqueue('two');
  await flush();
  assert.deepEqual(migrated, []);
  assert.deepEqual(timers.delays(), [300]);
  assert.equal(confirmations, 1);

  timers.runNext();
  await flush();
  assert.deepEqual(migrated, []);
  assert.deepEqual(timers.delays(), [600]);
});

test('ownership migration retries migration failures and drops definitive failures', async () => {
  const timers = createTimers();
  let attempts = 0;
  const queue = createOwnershipMigration({
    confirm: async () => 'confirmed',
    migrate: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('database busy');
      return { sessions: 1 };
    },
    retryDelaysMs: [100],
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    log() {},
  });
  queue.enqueue('two');
  await flush();
  assert.equal(attempts, 1);
  assert.deepEqual(timers.delays(), [100]);
  timers.runNext();
  await flush();
  assert.equal(attempts, 2);
  assert.equal(queue.pendingCount(), 0);
  assert.equal(queue.status(), null);

  const fatalQueue = createOwnershipMigration({
    confirm: async () => 'confirmed',
    migrate: async () => {
      const error = new Error('会话已不存在');
      error.fatal = true;
      throw error;
    },
    retryDelaysMs: [100],
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    log() {},
  });
  fatalQueue.enqueue('three');
  await flush();
  assert.equal(fatalQueue.pendingCount(), 0);
  assert.equal(timers.count(), 0, 'definitive failures must not schedule another retry');
  const failed = fatalQueue.status();
  assert.equal(failed.uid, 'three');
  assert.equal(failed.failed, true);
  assert.match(failed.lastError, /会话已不存在/);
});

test('ownership migration serializes attempts, keeps other pending uids and supports cancel', async () => {
  const timers = createTimers();
  const order = [];
  let releaseFirst = null;
  const queue = createOwnershipMigration({
    confirm: async () => 'confirmed',
    migrate: async (uid) => {
      order.push('start:' + uid);
      if (uid === 'one') await new Promise((resolve) => { releaseFirst = resolve; });
      order.push('end:' + uid);
      return {};
    },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    log() {},
  });
  queue.enqueue('one');
  await flush();
  queue.enqueue('two');
  await flush();
  assert.deepEqual(order, ['start:one'], 'second migration must wait for the first');
  releaseFirst();
  await flush();
  assert.deepEqual(order, ['start:one', 'end:one', 'start:two', 'end:two']);
  assert.equal(queue.pendingCount(), 0);

  const cancelled = createOwnershipMigration({
    confirm: async () => 'timeout',
    migrate: async () => { throw new Error('must not run'); },
    retryDelaysMs: [100],
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    log() {},
  });
  cancelled.enqueue('four');
  await flush();
  assert.equal(cancelled.pendingCount(), 1);
  assert.equal(cancelled.cancel('four'), true);
  assert.equal(cancelled.pendingCount(), 0);
  assert.equal(timers.count(), 0);
});

test('pollRendererAccount default timeout spans a normal renderer reload window', async () => {
  let clock = 0;
  const outcome = await pollRendererAccount({
    expectedUid: 'two',
    read: async () => (clock < 8000 ? '' : 'two'),
    isConnected: () => true,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
  });
  assert.equal(outcome, 'confirmed', 'default timeout must not expire before a normal page reload finishes (old 5s default failed at 5s)');
});

test('unconfirmed ownership stays pending after fixed backoff and keeps low-frequency retries', async () => {
  const timers = createTimers();
  const migrated = [];
  let confirmations = 0;
  const queue = createOwnershipMigration({
    confirm: async () => (++confirmations <= 3 ? 'timeout' : 'confirmed'),
    migrate: async (uid) => { migrated.push(uid); return { sessions: 3 }; },
    retryDelaysMs: [100, 200],
    exhaustedRetryMs: 30000,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    log() {},
  });
  queue.enqueue('two');
  await flush();
  assert.equal(confirmations, 1);
  assert.deepEqual(timers.delays(), [100]);

  timers.runNext();
  await flush();
  assert.equal(confirmations, 2);
  assert.deepEqual(timers.delays(), [200]);

  timers.runNext();
  await flush();
  assert.equal(confirmations, 3);
  assert.equal(queue.pendingCount(), 1, 'exhausting fixed backoff must not drop an unconfirmed ownership migration');
  assert.deepEqual(timers.delays(), [30000], 'falls back to steady low-frequency retry interval');

  timers.runNext();
  await flush();
  assert.equal(confirmations, 4);
  assert.deepEqual(migrated, ['two']);
  assert.equal(queue.pendingCount(), 0);
  assert.equal(queue.status(), null);
});

test('re-enqueue wakes a pending migration that is waiting on a backoff timer', async () => {
  const timers = createTimers();
  const migrated = [];
  let confirmations = 0;
  const queue = createOwnershipMigration({
    confirm: async () => (++confirmations === 1 ? 'timeout' : 'confirmed'),
    migrate: async (uid) => { migrated.push(uid); return { sessions: 1 }; },
    retryDelaysMs: [60000],
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    log() {},
  });
  const firstDone = queue.enqueue('two');
  await flush();
  assert.equal(confirmations, 1);
  assert.equal(timers.delays().length, 1);
  assert.deepEqual(migrated, []);

  const wakeDone = queue.enqueue('two');
  await flush();
  assert.equal(confirmations, 2, 'second enqueue must not sit idle behind a long backoff timer');
  assert.deepEqual(migrated, ['two']);
  assert.equal(timers.count(), 0, 'stale backoff timer cleared');
  assert.equal(queue.pendingCount(), 0);
  await Promise.all([firstDone, wakeDone]);
});
