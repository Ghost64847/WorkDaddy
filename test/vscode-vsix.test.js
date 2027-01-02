'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('VS Code extension manifest exposes manager-backed commands', () => {
  const pkg = JSON.parse(read('tools/vscode-extension/package.json'));
  assert.equal(pkg.main, './extension.js');
  assert.ok(pkg.engines && pkg.engines.vscode);
  const commands = (pkg.contributes && pkg.contributes.commands || []).map((c) => c.command);
  assert.deepEqual(commands, ['workdaddy.showAccounts', 'workdaddy.switchCliAccount', 'workdaddy.rotateCli']);
  const source = read('tools/vscode-extension/extension.js');
  assert.match(source, /127\.0\.0\.1:47840/);
  assert.match(source, /\.manager-api-token/);
  assert.match(source, /\/api\/credits\/summary/);
  assert.match(source, /\/api\/cli\/accounts\?sourceId=codebuddy-cn/);
  assert.match(source, /\/api\/engines\/codebuddy-cn\/cli-switch/);
  assert.match(source, /\/api\/cli\/rotation\/run/);
});

test('release workflow builds and uploads the vsix alongside deb packages', () => {
  const build = read('.github/workflows/build.yml');
  assert.match(build, /node scripts\/build-vscode-vsix\.js/);
  assert.match(build, /release\/vscode\/\*\.vsix/);
});

test('build-vscode-vsix packages a versioned vsix archive', (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-vsix-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const outFile = path.join(outDir, 'workdaddy-test.vsix');
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'build-vscode-vsix.js')], {
    cwd: root, encoding: 'utf8', env: { ...process.env, WORKDADDY_VSIX_OUT: outFile },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const bytes = fs.readFileSync(outFile);
  assert.ok(bytes.length > 100);
  assert.deepEqual([...bytes.subarray(0, 2)], [0x50, 0x4b], 'vsix 应为 zip (PK)');
  const daemonVersion = read('scripts/daemon.js').match(/const DAEMON_VERSION = '([^']+)'/)[1];
  const python = ['python3', 'python'].find((name) => spawnSync(name, ['-c', 'import zipfile'], { encoding: 'utf8' }).status === 0);
  assert.ok(python, '需要 python 验证 zip 内容');
  const listResult = spawnSync(python, ['-c',
    'import sys, zipfile, json\n' +
    'z = zipfile.ZipFile(sys.argv[1])\n' +
    'names = z.namelist()\n' +
    'print(json.dumps({"names": names, "pkg": json.loads(z.read("extension/package.json"))}))', outFile], { encoding: 'utf8' });
  assert.equal(listResult.status, 0, listResult.stderr);
  const parsed = JSON.parse(listResult.stdout);
  for (const name of ['extension.vsixmanifest', '[Content_Types].xml', 'extension/package.json', 'extension/extension.js', 'extension/README.md']) {
    assert.ok(parsed.names.includes(name), `vsix 缺少 ${name}`);
  }
  assert.equal(parsed.pkg.version, daemonVersion);
});
