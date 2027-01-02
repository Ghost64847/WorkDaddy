const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const workflow = (name) => fs.readFileSync(path.join(root, '.github', 'workflows', name), 'utf8');

test('build workflow compiles macOS, Windows and Linux only for tags and manual runs', () => {
  const build = workflow('build.yml');
  assert.match(build, /^\s+- main$/m);
  assert.match(build, /^\s+- dev$/m);
  assert.match(build, /os: macos-15-intel/);
  assert.match(build, /os: ubuntu-latest/);
  assert.match(build, /os: windows-latest/);
  assert.match(build, /scripts\/build-mac-dmg\.sh/);
  assert.match(build, /scripts\/build-linux-deb\.sh/);
  assert.match(build, /build-win-installer\.ps1/);
  assert.match(build, /ci-mac-shell\.sh/);
  // 日常推送与 PR 只验证源码，避免每次推送都跑三平台打包。
  assert.match(build, /if: github\.ref_type == 'tag' \|\| github\.event_name == 'workflow_dispatch'/);
  assert.doesNotMatch(build, /^\s+release:/m);
});

test('workflows avoid deprecated Node 20 action majors', () => {
  const deprecated = [
    'actions/checkout@v4',
    'actions/setup-node@v4',
    'actions/setup-go@v5',
    'actions/upload-artifact@v4',
    'actions/download-artifact@v4',
  ];
  for (const name of ['build.yml', 'lint.yml', 'pr-cleanup.yml']) {
    const source = workflow(name);
    for (const action of deprecated) {
      assert.ok(!source.includes(action), `${name} 仍在使用会告警的 ${action}`);
    }
  }
});

test('CI tests and lints on the bundled Node runtime version', () => {
  for (const name of ['build.yml', 'lint.yml']) {
    assert.match(workflow(name), /node-version: "26\.15\.1"/);
  }
});

test('lint workflow runs the repository static checks', () => {
  const lint = workflow('lint.yml');
  assert.match(lint, /scripts\/ci-lint\.sh/);
  assert.match(lint, /pull_request/);
  assert.match(lint, /tags:/);
});

test('tag push publishes the three-platform artifacts with checksums in the same run', () => {
  const build = workflow('build.yml');
  assert.match(build, /if: github\.ref_type == 'tag'\n/);
  assert.match(build, /gh release create "\$TAG" .*--draft --verify-tag/);
  assert.match(build, /gh release upload/);
  assert.match(build, /sha256sum/);
  // 一次发布只允许一轮三平台构建：不能再监听 release 事件重复打包。
  assert.doesNotMatch(build, /types:\s*\n\s+- released/);
  assert.equal(fs.existsSync(path.join(root, '.github', 'workflows', 'release.yml')), false);
});

test('closed pull requests clean up their build artifacts', () => {
  const cleanup = workflow('pr-cleanup.yml');
  assert.match(cleanup, /- closed/);
  assert.match(cleanup, /actions\/artifacts/);
  assert.match(cleanup, /wd-pr-/);
});

test('the legacy Windows-only workflow is removed', () => {
  assert.equal(fs.existsSync(path.join(root, '.github', 'workflows', 'build-win.yml')), false);
});

test('Windows release builds four split profiles plus the unified package and uploads nine packages', () => {
  const build = workflow('build.yml');
  assert.match(build, /foreach \(\$profile in @\('workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl', 'unified'\)\)/);
  for (const name of [
    'WorkDaddy-Setup', 'WorkDaddy-AI-Setup', 'WorkDaddy-Code-CN-Setup', 'WorkDaddy-Code-Setup',
    'WorkDaddy-Portable', 'WorkDaddy-AI-Portable', 'WorkDaddy-Code-CN-Portable', 'WorkDaddy-Code-Portable',
    'WorkDaddy-Unified-Setup', 'WorkDaddy-Unified-Portable',
  ]) {
    assert.ok(build.includes(name + '-$version'), `Windows 产物清单缺少 ${name}`);
    assert.ok(build.includes('release/windows/' + name + '-*.'),
      `Windows artifacts 上传缺少 ${name}`);
  }
});

test('READMEs state the continuation and carry no sponsor blocks', () => {
  for (const name of ['README.md', 'README_en.md', 'README_ja.md']) {
    const text = fs.readFileSync(path.join(root, name), 'utf8');
    assert.match(text, /babygoton\/WorkDaddy/, `${name} 缺少原仓库说明`);
    assert.match(text, /Ghost64847\/WorkDaddy/, `${name} 缺少新仓库链接`);
    assert.ok(!/赞助商|Sponsors|スポンサー/.test(text), `${name} 仍包含赞助商段落`);
    assert.ok(!/nagora/i.test(text), `${name} 仍包含赞助商内容`);
  }
});
