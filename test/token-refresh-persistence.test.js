'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { accountIdentity } = require('../scripts/account-identity');
const test = require('node:test');
const { normalizeTimestamp, shouldRefreshAccessToken, refreshAuthToken } = require('../scripts/token-refresh');
const { PROFILES } = require('../scripts/profiles');
const { replaceNativeSession } = require('../scripts/codebuddy-native');

// Exercise the real crypto helpers without obtaining a user's WorkBuddy key.
const fixtureKey = Buffer.alloc(32, 7);
function cryptoHarness() {
  const source = fs.readFileSync(path.join(__dirname, '../scripts/lib.js'), 'utf8');
  const start = source.indexOf('function isWbEncryptedEnvelope(');
  const end = source.indexOf('// ===================== [wd-compat] 适配层结束', start);
  return vm.runInNewContext(source.slice(start, end) + '\n({wdCompatEncryptAuthJson, wdCompatDecryptAuthJson, wdCompatContainsEncryptedFields, wdCompatAuthToken, wdCompatHasAuthCredential, wdCompatText, isWbEncryptedEnvelope});', {
    crypto, Buffer, WD_COMPAT: { key: fixtureKey, decOk: 0, decFail: 0 },
    wdCompatLog() {},
  });
}

// Independent fixture matching the official field-envelope wire format.
function envelope(value) {
  const lp = (value) => {
    const bytes = Buffer.from(value);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    return Buffer.concat([length, bytes]);
  };
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', fixtureKey, nonce);
  cipher.setAAD(Buffer.concat([
    Buffer.from('WB-AAD\0'), Buffer.from([1]), lp('WBEV1'), lp('sym-v1'),
    Buffer.from([0, 0, 0, 1]), lp('fixture-key'), Buffer.from([2, 0, 0]),
  ]));
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return { $wbEncrypted: 1, envelope: Buffer.from(JSON.stringify({
    suite: 1, keyId: 'fixture-key', nonce: nonce.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64'),
  })).toString('base64') };
}

function fixture() {
  return {
    account: { uid: 'fixture', nickname: envelope('private-nickname') },
    auth: { accessToken: envelope('old-access'), refreshToken: envelope('old-refresh'),
      expiresAt: Date.now() + 7 * 86400000, lastRefreshTime: Date.now() - 86400000 },
  };
}

test('refreshed credentials retain official encrypted envelopes for every protected field', () => {
  const compat = cryptoHarness();
  const stored = fixture();
  const root = compat.wdCompatDecryptAuthJson(structuredClone(stored));
  Object.assign(root.auth, { accessToken: 'new-access', refreshToken: 'new-refresh', idToken: 'new-id' });
  const encrypted = compat.wdCompatEncryptAuthJson(root, stored);
  for (const value of ['new-access', 'new-refresh', 'new-id', 'private-nickname']) {
    assert.equal(JSON.stringify(encrypted).includes(value), false);
  }
  assert.equal(encrypted.auth.idToken.$wbEncrypted, 1);
  const roundtrip = compat.wdCompatDecryptAuthJson(structuredClone(encrypted));
  assert.equal(roundtrip.auth.accessToken, 'new-access');
  assert.equal(roundtrip.auth.refreshToken, 'new-refresh');
  assert.equal(roundtrip.auth.idToken, 'new-id');
  assert.equal(roundtrip.account.nickname, 'private-nickname');
  assert.notEqual(encrypted.auth.accessToken.envelope, stored.auth.accessToken.envelope);
  const tampered = structuredClone(encrypted);
  const inner = JSON.parse(Buffer.from(tampered.auth.accessToken.envelope, 'base64'));
  inner.keyId = 'wrong-key';
  tampered.auth.accessToken.envelope = Buffer.from(JSON.stringify(inner)).toString('base64');
  assert.equal(compat.wdCompatDecryptAuthJson(tampered).auth.accessToken.$wbEncrypted, 1);
});

function daemonHarness(t, options = {}) {
  const compat = cryptoHarness();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-token-persistence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'accounts'));
  const file = path.join(dir, 'accounts/fixture.info');
  const stored = fixture();
  if (options.profile) stored.auth.domain = options.profile.apiHost;
  if (options.authDomain) stored.auth.domain = options.authDomain;
  fs.writeFileSync(file, JSON.stringify(options.plaintext
    ? compat.wdCompatDecryptAuthJson(stored) : stored), { mode: 0o600 });
  let requests = 0;
  let failWrite = false;
  const context = { accountIdentity, captureSessionPins: async () => {},
    ...(options.currentAccount ? { currentAccount: options.currentAccount } : {}),
    ...(options.readLiveAuthSnapshot ? { readLiveAuthSnapshot: options.readLiveAuthSnapshot } : {}),
    ...(options.writeLiveAuthSnapshot ? { writeLiveAuthSnapshot: options.writeLiveAuthSnapshot } : {}),
    ...compat, fs: { ...fs, writeFileSync(...args) {
      if (failWrite && String(args[0]).startsWith(file)) throw new Error('fixture write failure');
      return fs.writeFileSync(...args);
    } }, path, process, DATA_DIR: dir, PROFILE: options.profile || options.profileMeta || { apiHost: 'https://fixture.invalid' },
    normalizeTokenTimestamp: normalizeTimestamp, shouldRefreshAccessToken,
    ...(typeof options.isAccountMultiDevice === 'function' ? { isAccountMultiDevice: options.isAccountMultiDevice } : {}),
    todayStr: (d = new Date()) => d.toISOString().slice(0, 10),
    accountBackupFile: () => file,
    listAccounts: () => {
      const auth = JSON.parse(fs.readFileSync(file)).auth;
      return [{ uid: 'fixture', tokenExpiresAt: auth.expiresAt, lastRefreshTime: auth.lastRefreshTime }];
    },
    redactDiagnosticText: () => 'redacted', log() {},
    pollRendererAccount: async () => 'timeout',
    createOwnershipMigration: () => ({ enqueue: async () => null, cancel: () => false, status: () => null, pendingCount: () => 0 }),
    refreshAuthToken: async (auth, refreshOptions) => {
      requests++;
      await Promise.resolve();
      if (options.onRefresh) options.onRefresh(file);
      if (options.profile) return refreshAuthToken(auth, { ...refreshOptions, fetchImpl: async (url, init) => {
        assert.equal(url, options.profile.apiHost + '/v2/plugin/auth/token/refresh');
        assert.equal(init.headers['X-Refresh-Token'], 'old-refresh');
        return { ok: true, status: 200, json: async () => ({ code: 0, data: {
          accessToken: 'new-access', refreshToken: 'new-refresh', expiresIn: 3600,
        } }) };
      } });
      return { ok: true, auth: { ...auth, accessToken: 'new-access', refreshToken: 'new-refresh',
        ...(options.nextDomain ? { domain: options.nextDomain } : {}),
        lastRefreshTime: Date.now(), expiresAt: Date.now() + 28 * 86400000 } };
    },
  };
  const source = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');
  const start = source.indexOf('const backupAuthRuntimeCache = new Map()');
  const end = source.indexOf('/**\n * 打开账号面板时按日保活', start);
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context);
  let nativeStored;
  if (options.profile) {
    // Run the real native switch and persistence transaction against isolated
    // official-service storage. No inspector connection or user account I/O.
    const service = {
      currentSession: { account: { uid: 'other' }, auth: { accessToken: 'other-access', domain: options.profile.apiHost } },
      async storeSession(session) { nativeStored = structuredClone(session); },
      _onDidChangeSession: { fire() {} }, scheduleRefresh() {},
    };
    Object.assign(context, {
      URL, Buffer, ACTIVE_PROFILE: options.profile, DYNAMIC_AUTH_DISCOVERY: false,
      AUTH_FILE: path.join(dir, 'native-current.info'),
      codeBuddyNative: {
        read: async () => structuredClone(service.currentSession),
        replace: session => replaceNativeSession.call(service, session),
      },
      backupCurrent() {
        const current = JSON.parse(fs.readFileSync(context.AUTH_FILE, 'utf8'));
        fs.copyFileSync(context.AUTH_FILE, path.join(dir, 'accounts', current.account.uid + '.info'));
      },
    });
    const lib = fs.readFileSync(path.join(__dirname, '../scripts/lib.js'), 'utf8');
    vm.runInContext(lib.slice(lib.indexOf('function normalizeAuthDomain('), lib.indexOf('/**\n * Normalize a user-supplied account JSON')), context);
    vm.runInContext(source.slice(source.indexOf('let nativeAuthSyncTail = Promise.resolve();'), source.indexOf('\nfunction scheduleBackup(')), context);
  }
  return {
    dir, file, refresh: context.refreshAccountBackupToken,
    list: context.listAccountsWithRuntimeTokenCache,
    read: () => compat.wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(file))),
    restart() { vm.runInContext('backupAuthRuntimeCache.clear(); tokenRefreshState = null;', context); },
    counts: () => requests,
    failWrite(value) { failWrite = value; },
    signature: context.accountBackupSignature,
    nativeSwitch: uid => context.switchAccountForProfile(uid),
    nativeStored: () => nativeStored,
  };
}

test('encrypted refresh survives cache loss and same-day daily keepalive reads the saved credentials', async t => {
  const h = daemonHarness(t);
  const result = await h.refresh('fixture', { dailyKeepalive: true, force: true });
  assert.equal(result.persisted, true);
  assert.equal(h.read().auth.accessToken, 'new-access');
  assert.equal(fs.readFileSync(h.file, 'utf8').includes('new-access'), false);
  if (process.platform !== 'win32') assert.equal(fs.statSync(h.file).mode & 0o777, 0o600);
  h.restart();
  const next = await h.refresh('fixture', { dailyKeepalive: true, force: true });
  assert.equal(next.skipped, true);
  assert.equal(next.root.auth.refreshToken, 'new-refresh');
  assert.equal(h.counts(), 1);
});

for (const profileId of ['codebuddy-cn', 'codebuddy-intl']) {
  for (const plaintext of [true, false]) {
    test(`${profileId} ${plaintext ? 'plaintext' : 'encrypted'} refresh survives cache loss and reaches native switch storage`, async t => {
      const h = daemonHarness(t, { profile: PROFILES[profileId], plaintext });
      assert.equal((await h.refresh('fixture', { force: true })).persisted, true);
      h.restart();
      const result = await h.nativeSwitch('fixture');
      assert.equal(result.nativeSwitched, true);
      assert.equal(h.nativeStored().auth.accessToken, 'new-access');
      assert.equal(h.nativeStored().auth.refreshToken, 'new-refresh');
      assert.equal(h.nativeStored().auth.domain, new URL(PROFILES[profileId].apiHost).hostname);
      assert.equal(h.read().auth.refreshToken, 'new-refresh');
      assert.equal(h.counts(), 1);
    });
  }
}

test('legacy public refresh dates never suppress refresh or replace durable token expiry', async t => {
  const h = daemonHarness(t);
  const storedExpiry = h.read().auth.expiresAt;
  fs.writeFileSync(path.join(h.dir, 'token-refresh-state.json'), JSON.stringify({ accounts: { fixture: {
    signature: h.signature(h.file), lastRefreshTime: Date.now(), expiresAt: Date.now() + 28 * 86400000,
  } } }));
  assert.equal(h.list()[0].tokenExpiresAt, storedExpiry);
  assert.equal((await h.refresh('fixture', { dailyKeepalive: true, force: true })).persisted, true);
  assert.equal(h.counts(), 1);
});

test('overlapping panel and other refresh callers exchange a refresh token only once', async t => {
  const h = daemonHarness(t);
  await Promise.all([h.refresh('fixture', { force: true }), h.refresh('fixture', { dailyKeepalive: true })]);
  assert.equal(h.counts(), 1);
  assert.equal(h.read().auth.refreshToken, 'new-refresh');
});

test('failed persistence retains refreshed credentials and retries saving before another exchange', async t => {
  const h = daemonHarness(t);
  const original = fs.readFileSync(h.file, 'utf8');
  h.failWrite(true);
  const failed = await h.refresh('fixture', { force: true });
  assert.equal(failed.persisted, false);
  assert.ok(failed.error);
  assert.equal(fs.readFileSync(h.file, 'utf8'), original);
  h.failWrite(false);
  const retried = await h.refresh('fixture', { dailyKeepalive: true });
  assert.equal(retried.persisted, true);
  assert.equal(h.read().auth.refreshToken, 'new-refresh');
  assert.equal(h.counts(), 1);
});

test('a concurrent official login backup is preserved when refresh completes', async t => {
  let replacement;
  const h = daemonHarness(t, { onRefresh(file) {
    replacement = JSON.stringify({ account: { uid: 'fixture' }, auth: { accessToken: 'official-login', refreshToken: 'official-refresh' } });
    fs.writeFileSync(file, replacement);
  } });
  const result = await h.refresh('fixture', { force: true });
  assert.ok(result.error);
  assert.equal(fs.readFileSync(h.file, 'utf8'), replacement);
});

test('legacy plaintext backups still persist refreshed credentials', async t => {
  const h = daemonHarness(t, { plaintext: true });
  assert.equal((await h.refresh('fixture', { force: true })).persisted, true);
  assert.equal(h.read().auth.refreshToken, 'new-refresh');
});

test('unusable encryption templates stop before requesting a rotating refresh', async t => {
  const h = daemonHarness(t);
  const stored = JSON.parse(fs.readFileSync(h.file));
  const env = JSON.parse(Buffer.from(stored.auth.refreshToken.envelope, 'base64'));
  env.keyId = 'tampered-key';
  stored.auth.refreshToken.envelope = Buffer.from(JSON.stringify(env)).toString('base64');
  const source = JSON.stringify(stored);
  fs.writeFileSync(h.file, source);
  assert.ok((await h.refresh('fixture', { force: true })).error);
  assert.equal(h.counts(), 0);
  assert.equal(fs.readFileSync(h.file, 'utf8'), source);
});

test('current account refresh preserves live token when fresh and writes rotated credentials back when due', async t => {
  const liveFresh = () => ({
    file: '/live/workbuddy-desktop.info',
    text: 'live-text',
    stored: { account: { uid: 'fixture' }, auth: { accessToken: 'live-access', refreshToken: 'live-refresh', expiresAt: Date.now() + 7 * 86400000 } },
    root: { account: { uid: 'fixture' }, auth: { accessToken: 'live-access', refreshToken: 'live-refresh', expiresAt: Date.now() + 7 * 86400000 } },
  });
  const skippedLive = daemonHarness(t, {
    currentAccount: () => ({ uid: 'fixture' }),
    readLiveAuthSnapshot: liveFresh,
    writeLiveAuthSnapshot: () => { throw new Error('must not write live auth when token is fresh'); },
  });
  const skipped = await skippedLive.refresh('fixture', { dailyKeepalive: true, force: true });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.root.auth.accessToken, 'live-access');
  assert.equal(skippedLive.counts(), 0, 'fresh current account must not rotate the official refresh token');

  const liveWrites = [];
  const nearExpiry = () => {
    const expiresAt = Date.now() + 60 * 1000;
    return {
      file: '/live/workbuddy-desktop.info',
      text: 'live-text',
      stored: { account: { uid: 'fixture' }, auth: { accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt } },
      root: { account: { uid: 'fixture' }, auth: { accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt, lastRefreshTime: Date.now() - 86400000 } },
    };
  };
  const due = daemonHarness(t, {
    currentAccount: () => ({ uid: 'fixture' }),
    readLiveAuthSnapshot: nearExpiry,
    writeLiveAuthSnapshot: (_dir, uid, snapshot, root) => { liveWrites.push({ uid, snapshot, root }); return { written: true, files: 2 }; },
  });
  const refreshed = await due.refresh('fixture', { dailyKeepalive: true, force: true });
  assert.equal(refreshed.persisted, true);
  assert.equal(refreshed.liveUpdated, true);
  assert.equal(due.counts(), 1);
  assert.equal(due.read().auth.refreshToken, 'new-refresh');
  assert.equal(liveWrites.length, 1);
  assert.equal(liveWrites[0].uid, 'fixture');
  assert.equal(liveWrites[0].root.auth.refreshToken, 'new-refresh', 'rotated credentials must reach the official live login file');
});

test('lib live auth snapshot helpers update the official file and never overwrite concurrent official changes', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-live-auth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const authFile = path.join(dir, 'workbuddy-desktop.info');
  const initial = { account: { uid: 'fixture', nickname: 'Fixture' }, auth: { accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: Date.now() + 1000 } };
  fs.writeFileSync(authFile, JSON.stringify(initial), { mode: 0o600 });
  const libPath = path.join(__dirname, '../scripts/lib.js');
  const script = `
    const fs = require('node:fs');
    const lib = require(${JSON.stringify(libPath)});
    const authFile = process.env.WBSWITCH_AUTH_FILE;
    const snapshot = lib.readLiveAuthSnapshot('', 'fixture');
    if (!snapshot || snapshot.root.auth.accessToken !== 'old-access') process.exit(2);
    const root = { ...snapshot.root, auth: { ...snapshot.root.auth, accessToken: 'new-access', refreshToken: 'new-refresh' } };
    const written = lib.writeLiveAuthSnapshot('', 'fixture', snapshot, root);
    const afterFirst = JSON.parse(fs.readFileSync(authFile, 'utf8'));
    const stale = lib.readLiveAuthSnapshot('', 'fixture');
    fs.writeFileSync(authFile, JSON.stringify({ ...stale.stored, auth: { ...stale.stored.auth, accessToken: 'official-access', refreshToken: 'official-refresh' } }));
    const skipped = lib.writeLiveAuthSnapshot('', 'fixture', stale, root);
    const final = JSON.parse(fs.readFileSync(authFile, 'utf8'));
    process.stdout.write(JSON.stringify({ written, afterFirst: afterFirst.auth, skipped, final: final.auth }));
  `;
  const output = JSON.parse(execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, WBSWITCH_PROFILE: 'workbuddy-cn', WBSWITCH_AUTH_FILE: authFile },
    encoding: 'utf8',
  }));
  assert.equal(output.written.written, true);
  assert.equal(output.afterFirst.accessToken, 'new-access');
  assert.equal(output.afterFirst.refreshToken, 'new-refresh');
  assert.equal(output.skipped.changed, true);
  assert.equal(output.final.accessToken, 'official-access', 'concurrent official token rotation must not be overwritten');
  assert.equal(output.final.refreshToken, 'official-refresh');
});

test('multi-device accounts never rotate refresh tokens in the background', async t => {
  let currentUid = 'other';
  const liveWrites = [];
  const h = daemonHarness(t, {
    currentAccount: () => ({ uid: currentUid }),
    isAccountMultiDevice: () => true,
    readLiveAuthSnapshot: () => currentUid === 'fixture' ? {
      file: '/live/workbuddy-desktop.info',
      text: 'live-text',
      stored: { account: { uid: 'fixture' }, auth: { accessToken: 'live-access', refreshToken: 'live-refresh', expiresAt: Date.now() - 1000 } },
      root: { account: { uid: 'fixture' }, auth: { accessToken: 'live-access', refreshToken: 'live-refresh', expiresAt: Date.now() - 1000 } },
    } : null,
    writeLiveAuthSnapshot: (...args) => { liveWrites.push(args); return { written: true, files: 2 }; },
  });
  const background = await h.refresh('fixture', { dailyKeepalive: true, force: true });
  assert.equal(background.skipped, true);
  assert.equal(background.multiDevice, true);
  assert.equal(h.counts(), 0);
  assert.equal(h.read().auth.refreshToken, 'old-refresh');
  currentUid = 'fixture';
  const current = await h.refresh('fixture', { dailyKeepalive: true, force: true });
  assert.equal(current.skipped, true);
  assert.equal(current.multiDevice, true);
  assert.equal(current.root.auth.refreshToken, 'live-refresh');
  assert.equal(h.counts(), 0, 'multi-device accounts rely on the official client for token refresh');
  assert.equal(liveWrites.length, 0);
});

test('legacy codebuddy.cn tokens migrate through the official workbuddy.cn endpoint even when still fresh', async t => {
  const h = daemonHarness(t, {
    profileMeta: { id: 'workbuddy-cn', apiHost: 'https://www.workbuddy.cn' },
    authDomain: 'www.codebuddy.cn',
    nextDomain: 'www.workbuddy.cn',
  });
  const result = await h.refresh('fixture', { dailyKeepalive: true, force: true });
  assert.equal(result.persisted, true);
  assert.equal(h.counts(), 1, 'fresh legacy-domain tokens must be refreshed to migrate the domain');
  assert.equal(h.read().auth.domain, 'www.workbuddy.cn');
});

test('refresh that becomes current while in flight writes rotated credentials to live auth', async t => {
  let currentUid = 'other';
  const liveWrites = [];
  const h = daemonHarness(t, {
    currentAccount: () => ({ uid: currentUid }),
    readLiveAuthSnapshot: () => null,
    writeLiveAuthSnapshot: (_dir, uid, _snapshot, root) => {
      liveWrites.push({ uid, root });
      return { written: true, files: 2 };
    },
    onRefresh: () => { currentUid = 'fixture'; },
  });
  const result = await h.refresh('fixture', { force: true });
  assert.equal(result.persisted, true);
  assert.equal(result.liveUpdated, true);
  assert.equal(liveWrites.length, 1);
  assert.equal(liveWrites[0].uid, 'fixture');
  assert.equal(liveWrites[0].root.auth.refreshToken, 'new-refresh');
});

test('switch waits for in-flight refreshes and snapshots live auth before replacing the login file', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');
  const seam = source.slice(source.indexOf('async function switchAccountForProfile('), source.indexOf('\nfunction scheduleBackup('));
  let resolveSource;
  let resolveTarget;
  const sourceRefresh = new Promise((resolve) => { resolveSource = resolve; });
  const targetRefresh = new Promise((resolve) => { resolveTarget = resolve; });
  const events = [];
  let liveToken = 'old-source';
  let targetBackupToken = 'old-target';
  const context = vm.createContext({
    captureSessionPins: async () => {},
    codeBuddyNative: null,
    PROFILE: { kind: 'workbuddy', dataRoot: '/tmp/persona' },
    DATA_DIR: '/tmp/data',
    AUTH_FILE: '/tmp/auth/workbuddy-desktop.info',
    fs: { existsSync: () => true },
    log() {},
    listAccounts: () => [],
    currentAccount: () => ({ uid: 'source' }),
    syncSharedPersonaForSwitch: () => null,
    accountTokenRefreshes: new Map([['source', sourceRefresh], ['target', targetRefresh]]),
    backupCurrent: () => { events.push('backup:' + liveToken); },
    switchTo: async (_dir, uid) => {
      events.push('switch:' + uid + ':' + targetBackupToken);
      return { uid };
    },
  });
  vm.runInContext(seam, context);
  const pending = context.switchAccountForProfile('target');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, [], 'switch must wait for the outgoing refresh to settle');
  liveToken = 'rotated-source';
  resolveSource();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, [], 'switch must wait for the incoming refresh to settle');
  targetBackupToken = 'rotated-target';
  resolveTarget();
  const result = await pending;
  assert.equal(result.uid, 'target');
  assert.deepEqual(events, [
    'backup:rotated-source',
    'switch:target:rotated-target',
  ]);
});
