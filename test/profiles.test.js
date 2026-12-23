'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { PROFILES, getProfile, profileDataDir, listInstalledModelSources, resolveWorkBuddyDataRoot } = require('../scripts/profiles.js');

test('模型导入始终列出其他三个客户端，未安装的来源保留为不可用选项', (t) => {
  t.mock.method(require('node:fs'), 'existsSync', () => false);
  for (const id of Object.keys(PROFILES)) {
    const sources = listInstalledModelSources(id);
    assert.deepEqual(sources.map(source => source.profileId).sort(), Object.keys(PROFILES).filter(other => other !== id).sort());
    assert.ok(sources.every(source => !source.available && !source.installed));
  }
});

test('四个客户端 profile 使用独立数据源和能力开关', () => {
  assert.deepEqual(Object.keys(PROFILES).sort(), ['codebuddy-cn', 'codebuddy-intl', 'workbuddy-ai', 'workbuddy-cn']);
  assert.equal(getProfile('workbuddy-ai').sessionDb.endsWith(path.join('.workbuddy-ai', 'workbuddy.db')), true);
  assert.equal(getProfile('codebuddy-cn').sessionDb.endsWith(path.join('.codebuddy', 'codebuddy.db')), true);
  assert.equal(getProfile('codebuddy-intl').sessionDb.endsWith(path.join('.codebuddy', 'codebuddy.db')), true);
  assert.equal(getProfile('codebuddy-cn').modelsFile.endsWith(path.join('.codebuddy', 'models.json')), true);
  assert.equal(getProfile('codebuddy-intl').modelsFile.endsWith(path.join('.codebuddy', 'models.json')), true);
  assert.equal(getProfile('workbuddy-cn').capabilities.theme, true);
  assert.equal(getProfile('workbuddy-ai').capabilities.theme, true);
  assert.equal(getProfile('codebuddy-cn').capabilities.stashPrompt, false);
  assert.match(getProfile('codebuddy-cn').authFile, /native-current\.info$/);
  assert.equal(getProfile('codebuddy-cn').capabilities.accounts, true);
  assert.equal(getProfile('codebuddy-cn').capabilities.models, true);
  assert.equal(getProfile('codebuddy-cn').capabilities.enhance, false);
});

test('WorkBuddy Code 5.1 profile accepts renamed binaries, app bundles and userData roots', () => {
  assert.deepEqual(PROFILES['codebuddy-cn'].binaryNames, ['WorkBuddy Code CN.exe', 'CodeBuddy CN.exe', 'CodeBuddy.exe']);
  assert.deepEqual(PROFILES['codebuddy-intl'].binaryNames, ['WorkBuddy Code.exe', 'CodeBuddy.exe']);
  assert.equal(path.basename(PROFILES['codebuddy-cn'].userDataRoot), 'WorkBuddy Code CN');
  assert.deepEqual(PROFILES['codebuddy-cn'].legacyUserDataRoots.map((root) => path.basename(root)), ['CodeBuddy CN']);
  assert.equal(path.basename(PROFILES['codebuddy-intl'].userDataRoot), 'WorkBuddy Code');
  assert.deepEqual(PROFILES['codebuddy-intl'].legacyUserDataRoots.map((root) => path.basename(root)), ['CodeBuddy']);
});

test('CodeBuddy 增强包品牌已统一为 WorkDaddy Code CN / WorkDaddy Code', () => {
  assert.equal(PROFILES['codebuddy-cn'].appName, 'WorkDaddy Code CN');
  assert.equal(PROFILES['codebuddy-cn'].packageName, 'WorkDaddy-Code-CN');
  assert.equal(PROFILES['codebuddy-intl'].appName, 'WorkDaddy Code');
  assert.equal(PROFILES['codebuddy-intl'].packageName, 'WorkDaddy-Code');
  const root = path.join(__dirname, '..');
  const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
  for (const file of ['scripts/build-mac-dmg.sh', 'scripts/build-win-zip.sh', 'scripts/build-win-installer.ps1', 'scripts/build-win-release.ps1', 'scripts/build-linux-deb.sh', 'scripts/install-win.ps1', 'scripts/uninstall-win.ps1', 'scripts/apply-update.ps1', 'scripts/windows-native/main.go', '.github/workflows/build.yml', '.github/ISSUE_TEMPLATE/feedback.yml', 'README.md', 'README_en.md', 'README_ja.md', 'AGENTS.md']) {
    assert.doesNotMatch(read(file), /CodeDaddy/i, `${file} 仍包含旧品牌名`);
  }
  assert.match(read('scripts/build-mac-dmg.sh'), /PACKAGE_APP_NAME="WorkDaddy Code CN"; OUT="release\/macos\/WorkDaddy-Code-CN-/);
  assert.match(read('scripts/build-mac-dmg.sh'), /PACKAGE_APP_NAME="WorkDaddy Code"; OUT="release\/macos\/WorkDaddy-Code-/);
  assert.match(read('scripts/build-win-zip.sh'), /PACKAGE_NAME="WorkDaddy Code CN"; OUT="release\/windows\/WorkDaddy-Code-CN-/);
  assert.match(read('scripts/build-win-zip.sh'), /PACKAGE_NAME="WorkDaddy Code"; OUT="release\/windows\/WorkDaddy-Code-/);
  assert.match(read('scripts/build-linux-deb.sh'), /build_package codebuddy-cn workdaddy-code-cn \/opt\/workdaddy-code-cn 'WorkDaddy Code CN'/);
  assert.match(read('scripts/build-linux-deb.sh'), /build_package codebuddy-intl workdaddy-code \/opt\/workdaddy-code 'WorkDaddy Code'/);
  assert.match(read('.github/workflows/build.yml'), /WorkDaddy-Code-CN-Setup-\$version\.exe/);
  assert.match(read('.github/workflows/build.yml'), /WorkDaddy-Code-Setup-\$version\.exe/);
});

test('WorkBuddy AI enables the theme capability alongside domestic WorkBuddy', () => {
  assert.equal(PROFILES['workbuddy-cn'].capabilities.theme, true);
  assert.equal(PROFILES['workbuddy-ai'].capabilities.theme, true);
  assert.equal(PROFILES['codebuddy-cn'].capabilities.theme, true);
  assert.equal(PROFILES['codebuddy-intl'].capabilities.theme, true);
});

test('各 profile 的 API host 与 auth.domain 一致（签到/积分/无感登录）', () => {
  assert.equal(getProfile('workbuddy-cn').apiHost, 'https://www.workbuddy.cn');
  assert.equal(getProfile('workbuddy-ai').apiHost, 'https://www.workbuddy.ai');
  assert.equal(getProfile('codebuddy-cn').apiHost, 'https://www.codebuddy.cn');
  assert.equal(getProfile('codebuddy-intl').apiHost, 'https://www.codebuddy.ai');
});

test('默认 WorkBuddy 数据目录保持兼容，其他 profile 隔离到子目录', () => {
  const cn = getProfile('workbuddy-cn');
  const ai = getProfile('workbuddy-ai');
  const cnDataDir = profileDataDir(cn);
  const aiDataDir = profileDataDir(ai);
  assert.equal(path.basename(cnDataDir), 'WorkDaddy');
  assert.equal(path.relative(cnDataDir, aiDataDir), path.join('profiles', 'workbuddy-ai'));
});


test('#17 WorkBuddy profile follows a verified custom cache directory and ignores stale CodeBuddy variables', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-custom-root-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const custom = path.join(dir, 'WorkBuddyData');
  fs.mkdirSync(custom);
  fs.writeFileSync(path.join(custom, 'workbuddy.db'), '');
  const profile = getProfile('workbuddy-cn', {
    dataDir: path.join(dir, 'data'),
    env: { WORKBUDDY_CONFIG_DIR: custom, CODEBUDDY_CONFIG_DIR: custom },
  });
  assert.equal(profile.dataRoot, custom);
  assert.equal(profile.sessionDb, path.join(custom, 'workbuddy.db'));
  assert.equal(profile.modelsFile, path.join(custom, 'models.json'));

  const stale = path.join(dir, '.codebuddy');
  fs.mkdirSync(stale);
  fs.writeFileSync(path.join(stale, 'workbuddy.db'), '');
  const fallback = resolveWorkBuddyDataRoot(
    { id: 'workbuddy-cn', kind: 'workbuddy', dataRoot: path.join(dir, '.workbuddy'), appPath: path.join(dir, 'missing.exe') },
    { env: { WORKBUDDY_CONFIG_DIR: stale }, home: dir }
  );
  assert.equal(fallback, path.join(dir, '.workbuddy'));

  const sibling = path.join(dir, '.workbuddy-ai');
  fs.mkdirSync(sibling);
  fs.writeFileSync(path.join(sibling, 'workbuddy.db'), '');
  assert.equal(resolveWorkBuddyDataRoot(
    { id: 'workbuddy-cn', kind: 'workbuddy', dataRoot: path.join(dir, '.workbuddy'), appPath: path.join(dir, 'missing.exe') },
    { env: { WORKBUDDY_CONFIG_DIR: sibling }, home: dir }
  ), path.join(dir, '.workbuddy'));
});

test('#17 WorkBuddy bundled product config customUserDataDir is mirrored', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-product-root-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const appDir = path.join(dir, 'App');
  const cliDir = path.join(appDir, 'resources', 'app.asar.unpacked', 'cli');
  fs.mkdirSync(cliDir, { recursive: true });
  fs.writeFileSync(path.join(cliDir, 'product.json'), JSON.stringify({
    productName: 'WorkBuddy', dataFolderName: '.workbuddy', config: { customUserDataDir: '.workbuddy-custom' },
  }));
  const resolved = resolveWorkBuddyDataRoot(
    { id: 'workbuddy-cn', kind: 'workbuddy', dataRoot: path.join(dir, '.workbuddy'), appPath: path.join(appDir, 'WorkBuddy.exe') },
    { env: {}, home: dir }
  );
  assert.equal(resolved, path.join(dir, '.workbuddy-custom'));
});
