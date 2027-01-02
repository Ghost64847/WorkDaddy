'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('Job Object host kills the engine tree on manager crash (static contract)', () => {
  const source = read('scripts/windows-native/jobhost/main.go');
  assert.match(source, /^\/\/go:build windows/);
  assert.match(source, /NewProc\("CreateJobObjectW"\)/);
  assert.match(source, /NewProc\("SetInformationJobObject"\)/);
  assert.match(source, /NewProc\("AssignProcessToJobObject"\)/);
  assert.match(source, /jobObjectLimitKillOnJobClose\s*=\s*0x00002000/);
  assert.match(source, /exec\.Command\(os\.Args\[1\], os\.Args\[2:\]\.\.\.\)/);
  assert.match(source, /os\.Exit\(2\)/);
});

test('Windows build compiles and stages the Job Object host for unified only', () => {
  const zip = read('scripts/build-win-zip.sh');
  assert.match(zip, /build -trimpath[\s\S]{0,240}jobhost\/main\.go/);
  assert.match(zip, /WorkDaddyJobHost\.exe/);
  assert.match(zip, /runtime\/win\/WorkDaddyJobHost\.exe/);
  assert.match(zip, /WorkDaddyJobHost\.exe" "%HERE%scripts\\runtime\\node\\node\.exe" "%HERE%scripts\\manager\.js" --open/);
  assert.match(zip, /unified\) PACKAGE_NAME="WorkDaddy Unified"/);
});

test('unified installer writes the unified marker, refuses split installs and keeps account data', () => {
  const iss = read('scripts/win/workdaddy-unified.iss');
  assert.match(iss, /AppId=\{#AppGuid\}/);
  assert.match(iss, /DefaultDirName=\{localappdata\}\\Programs\\\{#ProductName\}/);
  assert.match(iss, /installation-mode\.json/);
  assert.match(iss, /"mode": "unified"/);
  assert.match(iss, /"mode": "split"/);
  assert.match(iss, /DirExists\(Base \+ 'WorkDaddy'\)/);
  assert.match(iss, /StringChangeEx\(InstallPath, '\\', '\\\\', True\)/);
  assert.match(iss, /CurUninstallStepChanged[\s\S]*?DeleteFile\(MarkerPath\(\)\)/);
  assert.match(iss, /Stop-WorkDaddy\.cmd/);
  assert.doesNotMatch(iss, /WorkDaddyLauncher\.exe/);
});

test('build-win-installer compiles the unified iss and requires the Job Object host in the ZIP', () => {
  const installer = read('scripts/build-win-installer.ps1');
  assert.match(installer, /win\\workdaddy-unified\.iss/);
  assert.match(installer, /runtime\\win\\WorkDaddyJobHost\.exe/);
  assert.match(installer, /workdaddy\.iss/);
  assert.match(installer, /Inno Setup 6 ISCC\.exe was not found/);
});

test('build-win-release expects Setup and Portable for unified like the split profiles', () => {
  const release = read('scripts/build-win-release.ps1');
  assert.match(release, /'unified'='WorkDaddy-Unified'/);
  assert.match(release, /foreach \(\$profile in @\('workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl', 'unified'\)\)/);
  assert.match(release, /未找到生成的安装包/);
});

test('macOS dmg builds a self-contained unified launcher that starts the manager', () => {
  const script = read('scripts/build-mac-dmg.sh');
  assert.match(script, /for profile in workbuddy-cn workbuddy-ai codebuddy-cn codebuddy-intl unified; do/);
  assert.match(script, /unified\) PACKAGE_APP_NAME="WorkDaddy Unified"; OUT="release\/macos\/WorkDaddy-Unified-\$\{VERSION\}\.dmg"/);
  assert.match(script, /if \[ "\$PROFILE" = "unified" \]; then/);
  assert.match(script, /"\$NODE_BIN" "\$SCRIPTS_DIR\/manager\.js" --open/);
  assert.match(script, /127\.0\.0\.1:47840/);
  assert.match(script, /CFBundleIdentifier com\.workdaddy\.unified/);
  // 独立版分支外的 per-profile 补丁段必须以 else 保护，避免给 manager launcher 套用 daemon 补丁。
  assert.match(script, /\nelse\nsed -i\.bak "s\|\^PROFILE=/);
  assert.match(script, /\nfi\nfi\nln -s \/Applications/);
});

test('CI expects the unified Setup/Portable/dmg artifacts and verifies the Job host', () => {
  const build = read('.github/workflows/build.yml');
  assert.ok(build.includes('WorkDaddy-Unified-Setup-$version.exe'));
  assert.ok(build.includes('WorkDaddy-Unified-Portable-$version.zip'));
  assert.ok(build.includes('WorkDaddy-Unified-${version}.dmg'));
  assert.match(build, /scripts\\runtime\\win\\WorkDaddyJobHost\.exe/);
  assert.match(build, /release\/windows\/WorkDaddy-Unified-Setup-\*\.exe/);
});
