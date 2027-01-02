'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  semverCompare,
  parseReleaseVersion,
  unifiedAssetName,
  selectUnifiedAsset,
  parseSha256,
  checkUnifiedUpdate,
  downloadUnifiedUpdate,
  chooseApplyAction,
} = require('../scripts/manager-update.js');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-mgr-update-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const RELEASE = (version, extraAssets = []) => ({
  tag_name: 'v' + version,
  body: `更新说明\nSHA256: ${'a'.repeat(64)}`,
  html_url: 'https://github.com/Ghost64847/WorkDaddy/releases/tag/v' + version,
  assets: [
    { name: `WorkDaddy-Unified-Setup-${version}.exe`, browser_download_url: `https://github.com/Ghost64847/WorkDaddy/releases/download/v${version}/WorkDaddy-Unified-Setup-${version}.exe`, size: 1000 },
    { name: `WorkDaddy-Unified-${version}.dmg`, browser_download_url: `https://github.com/Ghost64847/WorkDaddy/releases/download/v${version}/WorkDaddy-Unified-${version}.dmg`, size: 2000 },
    { name: `WorkDaddy-Unified_${version}_amd64.deb`, browser_download_url: `https://github.com/Ghost64847/WorkDaddy/releases/download/v${version}/WorkDaddy-Unified_${version}_amd64.deb`, size: 3000 },
    { name: `WorkDaddy-Unified_${version}_arm64.deb`, browser_download_url: `https://github.com/Ghost64847/WorkDaddy/releases/download/v${version}/WorkDaddy-Unified_${version}_arm64.deb`, size: 3000 },
    ...extraAssets,
  ],
});

test('semver and release tag parsing', () => {
  assert.equal(semverCompare('1.19.0', '1.18.0'), 1);
  assert.equal(semverCompare('v1.18.0', '1.18.0'), 0);
  assert.equal(semverCompare('1.17.9', '1.18.0'), -1);
  assert.equal(parseReleaseVersion('v1.19.0'), '1.19.0');
  assert.equal(parseReleaseVersion('1.19.0'), '1.19.0');
  assert.equal(parseReleaseVersion('latest'), null);
  assert.equal(parseReleaseVersion('v1.19.0-beta.1'), null);
});

test('per-platform unified asset names and strict asset selection', () => {
  assert.equal(unifiedAssetName('win32', 'x64', '1.19.0'), 'WorkDaddy-Unified-Setup-1.19.0.exe');
  assert.equal(unifiedAssetName('darwin', 'arm64', '1.19.0'), 'WorkDaddy-Unified-1.19.0.dmg');
  assert.equal(unifiedAssetName('linux', 'x64', '1.19.0'), 'WorkDaddy-Unified_1.19.0_amd64.deb');
  assert.equal(unifiedAssetName('linux', 'arm64', '1.19.0'), 'WorkDaddy-Unified_1.19.0_arm64.deb');
  const release = RELEASE('1.19.0');
  assert.equal(selectUnifiedAsset(release, 'win32', 'x64').name, 'WorkDaddy-Unified-Setup-1.19.0.exe');
  assert.equal(selectUnifiedAsset(release, 'darwin', 'arm64').name, 'WorkDaddy-Unified-1.19.0.dmg');
  assert.equal(selectUnifiedAsset(release, 'linux', 'arm64').name, 'WorkDaddy-Unified_1.19.0_arm64.deb');
  // 分立版资产名绝不匹配（防止更新通道误下载分立包）。
  assert.equal(selectUnifiedAsset({ ...release, assets: [{ name: 'WorkDaddy-Setup-1.19.0.exe', browser_download_url: 'https://x/y' }] }, 'win32', 'x64'), null);
  // 非 https 下载链接拒绝。
  assert.equal(selectUnifiedAsset({ ...release, assets: [{ name: 'WorkDaddy-Unified-Setup-1.19.0.exe', browser_download_url: 'http://x/y' }] }, 'win32', 'x64'), null);
});

test('check detects update, caches for TTL, and fails over github to gitee', async t => {
  const dir = fixture(t);
  const cacheFile = path.join(dir, 'manager-update-cache.json');
  const calls = [];
  const sources = [{ id: 'github', api: 'https://api.github.com/x' }, { id: 'gitee', api: 'https://gitee.com/x' }];
  const fetchOk = async (url) => { calls.push(url); return RELEASE('1.19.0'); };
  const first = await checkUnifiedUpdate({ current: '1.18.0', platform: 'win32', arch: 'x64', sources, fetchJson: fetchOk, cacheFile, now: 1000 });
  assert.equal(first.ok, true);
  assert.equal(first.hasUpdate, true);
  assert.equal(first.latest, '1.19.0');
  assert.equal(first.source, 'github');
  assert.equal(first.sha256, 'a'.repeat(64));
  assert.equal(calls.length, 1);
  // TTL 内命中缓存，不再请求。
  const cached = await checkUnifiedUpdate({ current: '1.18.0', platform: 'win32', arch: 'x64', sources, fetchJson: fetchOk, cacheFile, now: 1000 + 1000 });
  assert.equal(cached.fromCache, true);
  assert.equal(calls.length, 1);
  // force 绕过缓存；首源失败后自动切换 Gitee。
  const failGithub = async (url) => { calls.push(url); if (url.includes('github.com')) throw new Error('HTTP 502'); return RELEASE('1.19.0'); };
  const failedOver = await checkUnifiedUpdate({ current: '1.18.0', platform: 'darwin', arch: 'arm64', sources, fetchJson: failGithub, cacheFile, now: 1000 + 10 * 3600 * 1000, force: true });
  assert.equal(failedOver.ok, true);
  assert.equal(failedOver.source, 'gitee');
  assert.equal(failedOver.asset.name, 'WorkDaddy-Unified-1.19.0.dmg');
  // 已是最新。
  const upToDate = await checkUnifiedUpdate({ current: '1.19.0', platform: 'win32', arch: 'x64', sources, fetchJson: fetchOk, force: true });
  assert.equal(upToDate.hasUpdate, false);
});

test('download verifies SHA-256 and deletes mismatched files', async t => {
  const dir = fixture(t);
  const destDir = path.join(dir, 'update');
  const state = { asset: { name: 'WorkDaddy-Unified-Setup-1.19.0.exe', url: 'https://example.com/a' }, sha256: null };
  const goodDownload = async (_url, dest) => { fs.writeFileSync(dest, 'payload-bytes'); return { bytes: 13 }; };
  const okResult = await downloadUnifiedUpdate(state, destDir, { downloadToFile: goodDownload });
  assert.equal(okResult.ok, true);
  assert.equal(okResult.verified, false);
  assert.equal(fs.readFileSync(okResult.file, 'utf8'), 'payload-bytes');
  // 提供预期 sha256 且不匹配 → 删除文件并抛错。
  const badState = { asset: state.asset, sha256: 'b'.repeat(64) };
  await assert.rejects(() => downloadUnifiedUpdate(badState, destDir, { downloadToFile: goodDownload }), /SHA-256 校验失败/);
  assert.equal(fs.existsSync(path.join(destDir, state.asset.name)), false);
});

test('apply action is platform-specific and never auto-elevates on linux', () => {
  assert.deepEqual(chooseApplyAction('win32', 'C:\\u\\setup.exe').kind, 'run');
  assert.equal(chooseApplyAction('darwin', '/u/app.dmg').kind, 'open');
  const linux = chooseApplyAction('linux', '/u/app.deb');
  assert.equal(linux.kind, 'manual');
  assert.equal(linux.command, 'sudo dpkg -i');
});

test('daemon disables its own update routes in unified form; manager owns the channel', () => {
  const daemon = read('scripts/daemon.js');
  assert.match(daemon, /const UNIFIED_UPDATE_MANAGED = installModeLaunchForm === 'unified';/);
  assert.match(daemon, /if \(UNIFIED_UPDATE_MANAGED\) \{\s+return json\(res, 200, \{[\s\S]*?disabled: true[\s\S]*?更新由独立版总控统一管理/);
  assert.match(daemon, /if \(UNIFIED_UPDATE_MANAGED\) return json\(res, 409, \{ ok: false, error: '独立版更新由独立版总控统一管理' \}\);/);
  assert.match(daemon, /if \(!IS_PORTABLE_WIN && !UNIFIED_UPDATE_MANAGED\) \{/);
  const manager = read('scripts/manager.js');
  assert.match(manager, /require\('\.\/manager-update\.js'\)/);
  assert.match(manager, /p === '\/api\/update\/check'/);
  assert.match(manager, /p === '\/api\/update\/download'/);
  assert.match(manager, /p === '\/api\/update\/apply'/);
  assert.match(manager, /managerUpdate\.checkUnifiedUpdate\(/);
  assert.match(manager, /checkUnifiedUpdate\(\{ current: MANAGER_VERSION/);
  const inject = read('scripts/inject.js');
  assert.match(inject, /'更新由独立版总控统一管理'/);
  assert.match(inject, /'独立版更新由独立版总控统一管理'/);
});
