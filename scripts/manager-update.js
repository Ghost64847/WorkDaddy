'use strict';

/**
 * WorkDaddy 独立版（unified）统一更新通道。
 *
 * unified 形态下 4 个内置引擎的 daemon 禁用各自的分立版更新；由总控 manager
 * 以 WorkDaddy-Unified-* 资产为唯一目标检查/下载/校验/应用更新：
 *   Windows: WorkDaddy-Unified-Setup-<ver>.exe
 *   macOS:   WorkDaddy-Unified-<ver>.dmg
 *   Linux:   WorkDaddy-Unified_<ver>_<arch>.deb
 * 复用仓库既有的发布约定：同 tag Release、Release notes 含 `SHA256: <hex>`。
 * 检查结果缓存 6 小时（共享根 manager-update-cache.json），force 可绕过。
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const crypto = require('crypto');

const UPDATE_REPO = process.env.WBSWITCH_UPDATE_REPO || 'Ghost64847/WorkDaddy';
const GITEE_REPO = process.env.WBSWITCH_GITEE_REPO || 'Ghost47/WorkDaddy';
const UPDATE_SOURCES = [
  { id: 'github', api: `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, downloadRoot: `https://github.com/${UPDATE_REPO}/releases/download` },
  { id: 'gitee', api: `https://gitee.com/api/v5/repos/${GITEE_REPO}/releases/latest`, downloadRoot: `https://gitee.com/${GITEE_REPO}/releases/download` },
];
const UPDATE_CHECK_TTL_MS = 6 * 3600 * 1000;
const UPDATE_REQ_TIMEOUT_MS = 10000;
const UPDATE_CACHE_FILE = 'manager-update-cache.json';
const UPDATE_DIR_NAME = 'update';

function semverCompare(a, b) {
  const pa = String(a || '').replace(/^v/, '').split(/[-+]/)[0].split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/, '').split(/[-+]/)[0].split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function parseReleaseVersion(tagName) {
  const match = String(tagName || '').trim().match(/^v?(\d+\.\d+\.\d+)$/);
  return match ? match[1] : null;
}

/** 按平台/架构的 unified 产物文件名。 */
function unifiedAssetName(platform, arch, version) {
  if (platform === 'win32') return `WorkDaddy-Unified-Setup-${version}.exe`;
  if (platform === 'darwin') return `WorkDaddy-Unified-${version}.dmg`;
  const debArch = arch === 'arm64' ? 'arm64' : 'amd64';
  return `WorkDaddy-Unified_${version}_${debArch}.deb`;
}

/** 从 Release 资产列表选出 unified 资产；只精确匹配期望文件名（不接受任意名字的资产）。 */
function selectUnifiedAsset(release, platform, arch) {
  const assets = Array.isArray(release && release.assets) ? release.assets : [];
  const version = parseReleaseVersion(release && (release.tag_name || release.tagName));
  if (!version) return null;
  const expected = unifiedAssetName(platform, arch, version);
  const asset = assets.find((item) => item && item.name === expected);
  if (!asset) return null;
  const url = String(asset.browser_download_url || asset.url || '');
  if (!/^https:\/\//i.test(url)) return null;
  return { name: expected, url, size: Number(asset.size) || 0, version, digest: typeof asset.digest === 'string' ? asset.digest : '' };
}

/** 从 Release notes 解析发布时写入的 `SHA256: <hex>`。 */
function parseSha256(text) {
  if (!text) return null;
  const match = String(text).match(/SHA-?256[:：]\s*([a-fA-F0-9]{64})/);
  return match ? match[1].toLowerCase() : null;
}

function httpsGetJson(url, options = {}) {
  const timeout = options.timeoutMs || UPDATE_REQ_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? https : http;
    const req = mod.get(url, {
      headers: { 'User-Agent': 'WorkDaddy/' + (options.userAgent || ''), Accept: 'application/vnd.github+json' },
      timeout,
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`HTTP ${res.statusCode}`));
        try { resolve(JSON.parse(body)); } catch (error) { reject(new Error('响应不是有效 JSON')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
  });
}

/**
 * 检查 unified 更新（纯逻辑部分可注入 fetchJson/cache 供测试）。
 * 返回 { ok, current, latest, hasUpdate, asset, source, notesUrl, checkedAt, error? }。
 */
async function checkUnifiedUpdate(options = {}) {
  const current = String(options.current || '');
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const sources = Array.isArray(options.sources) && options.sources.length ? options.sources : UPDATE_SOURCES;
  const fetchJson = options.fetchJson || ((url) => httpsGetJson(url, { userAgent: current }));
  const cacheFile = options.cacheFile || '';
  const fileSystem = options.fs || fs;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const ttl = Number.isFinite(options.ttlMs) ? options.ttlMs : UPDATE_CHECK_TTL_MS;
  const force = options.force === true;

  if (!force && cacheFile) {
    try {
      const cached = JSON.parse(fileSystem.readFileSync(cacheFile, 'utf8'));
      if (cached && cached.latest && Array.isArray(cached.sources) && now - Number(cached.checkedAt || 0) < ttl) {
        return { ...cached, fromCache: true };
      }
    } catch (_) { /* 无缓存或损坏时忽略 */ }
  }

  let lastError = null;
  for (const source of sources) {
    try {
      const release = await fetchJson(source.api);
      const version = parseReleaseVersion(release && (release.tag_name || release.tagName));
      if (!version) throw new Error('Release 缺少有效版本标签');
      const asset = selectUnifiedAsset(release, platform, arch);
      if (!asset) throw new Error(`该 Release 缺少 ${unifiedAssetName(platform, arch, version)}`);
      const state = {
        ok: true,
        current,
        latest: version,
        hasUpdate: semverCompare(version, current) > 0,
        asset,
        sha256: parseSha256(release.body) || (asset.digest && asset.digest.startsWith('sha256:') ? asset.digest.slice(7) : null),
        source: source.id,
        sources: sources.map((item) => item.id),
        notesUrl: String(release.html_url || ''),
        checkedAt: now,
        error: null,
      };
      if (cacheFile) {
        try {
          fileSystem.mkdirSync(path.dirname(cacheFile), { recursive: true });
          fileSystem.writeFileSync(cacheFile, JSON.stringify(state, null, 2));
        } catch (_) {}
      }
      return state;
    } catch (error) {
      lastError = error;
    }
  }
  return { ok: false, current, latest: null, hasUpdate: false, asset: null, source: null, checkedAt: now, error: String((lastError && lastError.message) || lastError || '检查更新失败') };
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function downloadToFile(url, destFile, options = {}) {
  const timeout = options.timeoutMs || 30 * 1000;
  const maxRedirects = Number.isFinite(options.maxRedirects) ? options.maxRedirects : 4;
  return new Promise((resolve, reject) => {
    const attempt = (target, remaining) => {
      const mod = target.startsWith('https:') ? https : http;
      const req = mod.get(target, { headers: { 'User-Agent': 'WorkDaddy/' + (options.userAgent || '') }, timeout }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && remaining > 0) {
          res.resume();
          attempt(new URL(res.headers.location, target).toString(), remaining - 1);
          return;
        }
        if (res.statusCode !== 200) { res.resume(); reject(new Error(`下载失败: HTTP ${res.statusCode}`)); return; }
        const out = fs.createWriteStream(destFile, { mode: 0o600 });
        res.pipe(out);
        out.on('finish', () => out.close(() => resolve({ bytes: fs.statSync(destFile).size })));
        out.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('下载超时')));
      req.on('error', reject);
    };
    attempt(url, maxRedirects);
  });
}

/**
 * 下载并校验更新包。sha256 提供时必须一致，否则删除文件并失败。
 */
async function downloadUnifiedUpdate(state, updateDir, options = {}) {
  if (!state || !state.asset || !state.asset.url) throw new Error('没有可下载的更新资产');
  const fsImpl = options.fs || fs;
  fsImpl.mkdirSync(updateDir, { recursive: true, mode: 0o700 });
  const dest = path.join(updateDir, state.asset.name);
  const downloader = options.downloadToFile || downloadToFile;
  const { bytes } = await downloader(state.asset.url, dest, options);
  const expected = state.sha256 ? String(state.sha256).toLowerCase() : '';
  let actual = '';
  if (expected) {
    actual = sha256File(dest);
    if (actual !== expected) {
      try { fsImpl.unlinkSync(dest); } catch (_) {}
      throw new Error('更新包 SHA-256 校验失败，已删除下载文件');
    }
  } else {
    actual = sha256File(dest);
  }
  return { ok: true, file: dest, bytes, sha256: actual, verified: !!expected };
}

/** 平台化的应用动作：win 启动 Setup，mac 打开 dmg，linux 给出人工命令。 */
function chooseApplyAction(platform, filePath) {
  if (platform === 'win32') return { kind: 'run', command: filePath, args: [], note: '安装程序已启动，按提示完成更新（会自动停总控并重启）' };
  if (platform === 'darwin') return { kind: 'open', command: 'open', args: [filePath], note: '已打开 dmg，请将 WorkDaddy Unified 拖入应用程序覆盖更新' };
  return { kind: 'manual', command: 'sudo dpkg -i', args: [filePath], note: '请手动执行安装命令完成更新' };
}

module.exports = {
  UPDATE_SOURCES,
  UPDATE_CHECK_TTL_MS,
  UPDATE_CACHE_FILE,
  UPDATE_DIR_NAME,
  semverCompare,
  parseReleaseVersion,
  unifiedAssetName,
  selectUnifiedAsset,
  parseSha256,
  checkUnifiedUpdate,
  downloadUnifiedUpdate,
  chooseApplyAction,
  sha256File,
};
