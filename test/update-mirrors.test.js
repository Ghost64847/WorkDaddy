'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const daemon = fs.readFileSync(path.join(root, 'scripts', 'daemon.js'), 'utf8');

function extractFunction(name) {
  const start = daemon.indexOf('function ' + name + '(');
  assert.ok(start >= 0, 'missing function ' + name);
  let depth = 0;
  for (let i = daemon.indexOf('{', start); i < daemon.length; i++) {
    if (daemon[i] === '{') depth++;
    else if (daemon[i] === '}' && --depth === 0) return daemon.slice(start, i + 1);
  }
  throw new Error('unterminated function ' + name);
}
function extractAsync(name) {
  const start = daemon.indexOf('async function ' + name + '(');
  assert.ok(start >= 0, 'missing async function ' + name);
  let depth = 0;
  for (let i = daemon.indexOf('{', start); i < daemon.length; i++) {
    if (daemon[i] === '{') depth++;
    else if (daemon[i] === '}' && --depth === 0) return daemon.slice(start, i + 1);
  }
  throw new Error('unterminated function ' + name);
}

function mirrorContext(updateState = {}) {
  const mirrors = [];
  const context = {
    URL,
    require,
    setTimeout,
    clearTimeout,
    semverCompare: (a, b) => (a === b ? 0 : a > b ? 1 : -1),
    UPDATE_SOURCE_LIST: undefined,
    UPDATE_SOURCES: [
      { id: 'github', downloadRoot: 'https://github.com/Ghost64847/WorkDaddy/releases/download' },
      { id: 'gitee', downloadRoot: 'https://gitee.com/Ghost47/WorkDaddy/releases/download' },
    ],
    UPDATE_GITHUB_PROXY_ROOTS: ['https://gh-proxy.com', 'https://ghfast.top'],
    UPDATE_MIRROR_PROBE_TIMEOUT_MS: 4500,
    UPDATE_MIRROR_PROBE_BYTES: 64 * 1024,
    UPDATE_DOWNLOAD_MAX_REDIRECTS: 5,
    DAEMON_VERSION: '1.8.0',
    updateState,
    updateDebug: (stage, details) => { mirrors.push({ stage, details }); },
  };
  vm.runInNewContext([
    extractFunction('normalizeUpdateMirrorRoot'),
    extractFunction('buildUpdateMirrors'),
    extractFunction('resolveUpdateMirrors'),
    extractFunction('probeUpdateMirror'),
    extractAsync('orderUpdateMirrors'),
    'this.mirrorApi = { normalizeUpdateMirrorRoot, buildUpdateMirrors, resolveUpdateMirrors, probeUpdateMirror, orderUpdateMirrors };',
  ].join('\n'), context);
  return { api: context.mirrorApi, debug: mirrors };
}

test('download mirrors derive Gitee, GitHub direct and GitHub proxies from the release asset', () => {
  const { api } = mirrorContext({ source: 'github', tagName: 'v2.0.0' });
  const github = {
    source: { id: 'github' }, latest: '2.0.0', asset: { name: 'WorkDaddy-2.0.0.dmg' },
    rel: { tag_name: 'v2.0.0' },
    dmgUrl: 'https://github.com/Ghost64847/WorkDaddy/releases/download/v2.0.0/WorkDaddy-2.0.0.dmg',
  };
  const gitee = {
    source: { id: 'gitee' }, latest: '2.0.0', asset: null, rel: { tag_name: 'v2.0.0' },
  };
  const mirrors = api.buildUpdateMirrors(github, [github, gitee]);
  const ids = mirrors.map(mirror => mirror.id);
  assert.deepEqual(Array.from(ids), ['gitee', 'github', 'github-proxy:gh-proxy.com', 'github-proxy:ghfast.top']);
  assert.equal(mirrors[0].url, 'https://gitee.com/Ghost47/WorkDaddy/releases/download/v2.0.0/WorkDaddy-2.0.0.dmg');
  assert.equal(mirrors[1].url, github.dmgUrl);
  assert.equal(mirrors[2].url, 'https://gh-proxy.com/' + github.dmgUrl);
  assert.equal(api.normalizeUpdateMirrorRoot('ftp://bad'), '');
  assert.equal(api.normalizeUpdateMirrorRoot('https://example.test/proxy/'), 'https://example.test/proxy');
});

test('cached single-URL state still offers proxy and Gitee fallbacks', () => {
  const updateState = {
    source: 'github', latest: '2.0.0', assetName: 'WorkDaddy-2.0.0.dmg', tagName: 'v2.0.0',
    dmgUrl: 'https://github.com/Ghost64847/WorkDaddy/releases/download/v2.0.0/WorkDaddy-2.0.0.dmg',
    mirrors: [],
  };
  const { api } = mirrorContext(updateState);
  const mirrors = api.resolveUpdateMirrors();
  assert.ok(mirrors.some(mirror => mirror.id === 'gitee'));
  assert.ok(mirrors.some(mirror => mirror.id.startsWith('github-proxy:')));
});

test('speed probe prefers the fastest route and keeps failed routes as fallback', async t => {
  const payload = Buffer.alloc(32 * 1024, 1);
  const fast = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': payload.length }); res.end(payload); });
  const slow = http.createServer((req, res) => { setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': payload.length }); res.end(payload); }, 120); });
  const broken = http.createServer((req, res) => { res.writeHead(503); res.end('busy'); });
  await Promise.all([fast, slow, broken].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
  t.after(() => { fast.close(); slow.close(); broken.close(); });
  const url = server => 'http://127.0.0.1:' + server.address().port + '/asset';
  const updateState = { message: '' };
  const { api, debug } = mirrorContext(updateState);
  const mirrors = [
    { id: 'broken', label: 'broken', url: url(broken) },
    { id: 'slow', label: 'slow', url: url(slow) },
    { id: 'fast', label: 'fast', url: url(fast) },
  ];
  const ordered = await api.orderUpdateMirrors(mirrors);
  assert.equal(ordered[0].id, 'fast');
  assert.equal(ordered[1].id, 'slow');
  assert.equal(ordered[2].id, 'broken');
  assert.ok(debug.some(entry => entry.stage === 'mirror-probe-result'));
  const empty = await api.orderUpdateMirrors([]);
  assert.deepEqual(Array.from(empty), []);
});

test('update status exposes selected mirror and download logs keep routes traceable', () => {
  assert.match(daemon, /mirror-probe-start/);
  assert.match(daemon, /mirror-probe-result/);
  assert.match(daemon, /download-mirror/);
  assert.match(daemon, /mirror: updateState\.mirror \|\| null/);
  assert.match(daemon, /mirrorLabel: updateState\.mirrorLabel \|\| null/);
  assert.match(daemon, /WBSWITCH_UPDATE_PROXIES/);
  assert.match(daemon, /gh-proxy\.com,https:\/\/gh-proxy\.org,https:\/\/ghfast\.top/);
  assert.match(daemon, /check-cached-newer/);
  const inject = fs.readFileSync(path.join(root, 'scripts', 'inject.js'), 'utf8');
  assert.match(inject, /下载线路：/);
});

test('download falls back across mirrors in speed order and stops on global preflight errors', async () => {
  const tried = [];
  const updateState = {};
  const context = {
    IS_PORTABLE_WIN: false,
    UPDATE_DOWNLOAD_ATTEMPTS: 2,
    updateState,
    updateDownloadPromise: null,
    resolveUpdateMirrors: () => [
      { id: 'fast', label: 'fast', url: 'https://fast.test/file' },
      { id: 'gitee', label: 'Gitee 镜像', url: 'https://gitee.test/file' },
      { id: 'proxy', label: 'GitHub 代理', url: 'https://proxy.test/file' },
    ],
    expectedUpdateSha256: () => 'a'.repeat(64),
    findReadyUpdateArtifact: () => null,
    orderUpdateMirrors: async mirrors => mirrors,
    downloadUpdateInternal: async (depth, url) => {
      tried.push(url);
      if (url.includes('fast')) throw Object.assign(new Error('HTTP 403'), { retryable: true });
      if (url.includes('gitee')) throw Object.assign(new Error('HTTP 404'), { retryable: false });
      updateState.status = 'idle';
      updateState.downloaded = true;
      return '/tmp/package.dmg';
    },
    updateDebug: () => {},
    setUpdateError: () => { updateState.status = 'error'; },
    setTimeout: (callback) => { callback(); return 0; },
    path: { basename: value => String(value).split('/').pop() },
    updateDownloadTargetPath: () => '/tmp/update.pkg',
    Promise,
  };
  context.globalThis = context;
  const downloadUpdate = vm.runInNewContext('(function(){ ' + extractFunction('downloadUpdate') + '\nreturn downloadUpdate; })()', context);
  const result = await downloadUpdate();
  assert.equal(result, '/tmp/package.dmg');
  assert.deepEqual(tried, ['https://fast.test/file', 'https://gitee.test/file', 'https://proxy.test/file']);
  assert.equal(updateState.mirrorLabel, 'GitHub 代理');
  assert.equal(updateState.downloaded, true);

  let called = 0;
  context.updateState = { mirrors: [{ id: 'fast', label: 'fast', url: 'https://fast.test/file' }] };
  context.expectedUpdateSha256 = () => null;
  context.downloadUpdateInternal = async () => { called++; throw new Error('should not download'); };
  const noShaUpdate = vm.runInNewContext('(function(){ ' + extractFunction('downloadUpdate') + '\nreturn downloadUpdate; })()', context);
  await assert.rejects(noShaUpdate(), /发布未提供可信的 SHA-256/);
  assert.equal(called, 0);
});
