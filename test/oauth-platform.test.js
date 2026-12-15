'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { PROFILES } = require('../scripts/profiles');
const source = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');
const route = source.slice(source.indexOf("  if (req.method === 'POST' && p === '/api/oauth/start')"), source.indexOf('  // 「无感登录」第二步'));

async function start(profile, returnedUrl) {
  let request;
  const context = {
    PROFILE: profile, WB_API_ENDPOINT: profile.apiHost, WB_API_PREFIX: '/v2/plugin',
    req: { method: 'POST' }, p: '/api/oauth/start', res: {},
    httpJson: async (url, method, body) => { request = { url, method, body }; return { data: { state: 'fixture+state', ...(returnedUrl ? { authUrl: returnedUrl } : {}) } }; },
    crypto: { randomUUID: () => 'fixture-login' }, oauthStates: new Map(),
    OAUTH_TIMEOUT_SECONDS: 600, OAUTH_RESULT_RETENTION_SECONDS: 300,
    setTimeout: () => ({ unref() {} }), log() {},
    json: (_res, status, data) => ({ status, ...data }),
  };
  const result = await vm.runInNewContext('(async()=>{' + route + '})()', context);
  return { result, request, context };
}
for (const [profile, platform] of [['workbuddy-ai', 'workbuddy-ai'], ['workbuddy-cn', 'workbuddy']]) {
  test(`${profile} requests OAuth state for its own app and preserves official authorization URL`, async () => {
    const official = PROFILES[profile].apiHost + '/login/started?platform=' + platform + '&state=fixture';
    const { request, result, context } = await start(PROFILES[profile], official);
    const url = new URL(request.url);
    assert.equal(url.origin, PROFILES[profile].apiHost);
    assert.equal(url.searchParams.get('platform'), platform);
    assert.equal(request.method, 'POST');
    assert.equal(result.status, 200);
    assert.equal(result.verificationUri, official);
    assert.equal(context.oauthStates.get(result.loginId).state, 'fixture+state');
  });
  test(`${profile} fallback authorization URL preserves platform and encodes state`, async () => {
    const { result } = await start(PROFILES[profile]);
    const url = new URL(result.verificationUri);
    assert.equal(url.origin, PROFILES[profile].apiHost);
    assert.equal(url.pathname, '/login/started');
    assert.equal(url.searchParams.get('platform'), platform);
    assert.equal(url.searchParams.get('state'), 'fixture+state');
  });
}

test('seamless login auth file keeps the official accounts snapshot and account detail merge', () => {
  const start = source.indexOf('function buildSeamlessAuthFile(');
  const end = source.indexOf('function scheduleOAuthStateCleanup(', start);
  const context = {
    Date, String, Number, Math, Object, Array, JSON, Promise,
    currentAuthFile: () => null, wdCompatDecryptAuthJson: value => value,
    normTs: value => (typeof value === 'number' && value > 0 ? value : null),
    tokenIssuerOrigin: () => 'https://www.workbuddy.cn',
  };
  vm.runInNewContext(source.slice(start, end) + '\nthis.build = buildSeamlessAuthFile;', context);
  const result = context.build(
    { accessToken: 'header.payload.sig', refreshToken: 'refresh', expiresIn: 3600, refreshExpiresIn: 86400 },
    { uid: 'new-account', nickname: 'New Name', type: 'personal' },
    [{ uid: 'other-account', nickname: 'Other', pluginEnabled: true },
      { uid: 'new-account', nickname: 'Old Name', pluginEnabled: true }]
  );
  assert.equal(result.auth.domain, 'www.workbuddy.cn');
  assert.ok(result.auth.expiresAt > Date.now());
  assert.ok(result.auth.refreshExpiresAt >= result.auth.expiresAt);
  assert.equal(result.account.uid, 'new-account');
  assert.equal(result.account.nickname, 'New Name');
  assert.equal(result.account.lastLogin, true);
  assert.equal(result.accounts.map(item => item.uid).join(','), 'other-account,new-account');
  assert.equal(result.allAccounts.map(item => item.uid).join(','), 'other-account,new-account');
  assert.equal(result.accounts.find(item => item.uid === 'new-account').nickname, 'New Name');
  assert.equal(result.allAccounts.length, 2);
});

test('oauth poll fetches the full accounts snapshot before storing the new account', async () => {
  const start = source.indexOf('async function oauthPollOnce(');
  const end = source.indexOf('// 从 dmg 中解出', start);
  const calls = [];
  const saved = [];
  const oauthStates = new Map([['login-1', {
    state: 'state-1', expiresAt: Date.now() + 60000, done: false, result: null, error: null,
  }]]);
  const context = {
    Date, encodeURIComponent, String, Array,
    WB_API_ENDPOINT: PROFILES['workbuddy-cn'].apiHost, WB_API_PREFIX: '/v2/plugin',
    oauthStates, scheduleOAuthStateCleanup() {},
    httpJson: async (url, method, body, headers) => {
      calls.push({ url, method, headers });
      if (url.includes('/auth/token')) {
        return { code: 0, data: { accessToken: 'token-1', refreshToken: 'refresh-1', domain: 'www.workbuddy.cn', expiresIn: 3600 } };
      }
      if (url.includes('/login/account')) {
        return { code: 0, data: { uid: 'new-account', nickname: 'New', type: 'personal' } };
      }
      if (url.includes('/accounts')) {
        return { code: 0, data: { accounts: [{ uid: 'new-account', nickname: 'New', pluginEnabled: true }, { uid: 'other', pluginEnabled: true }] } };
      }
      throw new Error('unexpected url ' + url);
    },
    saveSeamlessAccount: (tokenData, accData, snapshot) => {
      saved.push({ tokenData, accData, snapshot });
      return { uid: 'new-account', nickname: 'New' };
    },
  };
  const result = await vm.runInNewContext('(async()=>{' + source.slice(start, end) + '\nreturn await oauthPollOnce("login-1");})()', context);
  assert.equal(result.done, true);
  assert.equal(result.result.uid, 'new-account');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].snapshot.length, 2);
  assert.equal(calls.some(call => call.url.endsWith('/v2/plugin/accounts')), true);
  const accountCall = calls.find(call => call.url.includes('/login/account'));
  assert.equal(accountCall.headers.Authorization, 'Bearer token-1');
  assert.equal(accountCall.headers['X-Domain'], 'www.workbuddy.cn');
  assert.equal(accountCall.headers['X-No-User-Id'], 'true');
});

test('oauth poll keeps polling on official pending codes and reports account fetch errors', async () => {
  const start = source.indexOf('async function oauthPollOnce(');
  const end = source.indexOf('// 从 dmg 中解出', start);
  const make = (accountResponse) => {
    const oauthStates = new Map([['login-1', {
      state: 'state-1', expiresAt: Date.now() + 60000, done: false, result: null, error: null,
    }]]);
    let saved = 0;
    const context = {
      Date, encodeURIComponent, String, Array, oauthStates, scheduleOAuthStateCleanup() {},
      WB_API_ENDPOINT: PROFILES['workbuddy-cn'].apiHost, WB_API_PREFIX: '/v2/plugin',
      httpJson: async (url) => {
        if (url.includes('/auth/token')) return { code: 0, data: { accessToken: 'token-1', domain: 'www.workbuddy.cn' } };
        return accountResponse;
      },
      saveSeamlessAccount: () => { saved++; return { uid: 'x' }; },
      savedCount: () => saved,
    };
    return vm.runInNewContext('(async()=>{' + source.slice(start, end) + '\nreturn await oauthPollOnce("login-1");})()', context);
  };
  const pending = await make({ code: 12151, msg: 'pending' });
  assert.equal(pending.done, false);
  const failed = await make({ code: 11218, msg: 'account unavailable' });
  assert.equal(failed.done, true);
  assert.equal(failed.error, 'account unavailable');
});
