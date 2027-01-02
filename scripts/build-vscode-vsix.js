'use strict';

/**
 * 打包 WorkDaddy VS Code 扩展为 .vsix（零依赖：只用 node + 系统 python3 的 zipfile）。
 * 输出：release/vscode/workdaddy-vscode-<DAEMON_VERSION>.vsix
 * 环境变量 WORKDADDY_VSIX_OUT 可覆盖输出路径（测试用）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const extensionDir = path.join(root, 'tools', 'vscode-extension');

function daemonVersion() {
  const source = fs.readFileSync(path.join(root, 'scripts', 'daemon.js'), 'utf8');
  const match = source.match(/const DAEMON_VERSION = '([^']+)'/);
  if (!match) throw new Error('无法从 scripts/daemon.js 读取 DAEMON_VERSION');
  return match[1];
}

function pythonBin() {
  const candidate = process.env.WORKDADDY_PYTHON || '';
  if (candidate) return candidate;
  for (const name of ['python3', 'python']) {
    const probe = spawnSync(name, ['-c', 'import sys, zipfile'], { encoding: 'utf8' });
    if (probe.status === 0) return name;
  }
  throw new Error('缺少可用的 Python（需要 zipfile 模块；可设置 WORKDADDY_PYTHON）');
}

function escapeXml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function buildVsix() {
  const version = daemonVersion();
  const manifestSource = JSON.parse(fs.readFileSync(path.join(extensionDir, 'package.json'), 'utf8'));
  const manifest = { ...manifestSource, version };
  const outDir = process.env.WORKDADDY_VSIX_OUT
    ? path.dirname(path.resolve(process.env.WORKDADDY_VSIX_OUT))
    : path.join(root, 'release', 'vscode');
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = process.env.WORKDADDY_VSIX_OUT
    ? path.resolve(process.env.WORKDADDY_VSIX_OUT)
    : path.join(outDir, `workdaddy-vscode-${version}.vsix`);

  const stamp = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-vsix-'));
  try {
    const extensionDirStage = path.join(stamp, 'extension');
    fs.mkdirSync(extensionDirStage, { recursive: true });
    fs.writeFileSync(path.join(extensionDirStage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
    fs.copyFileSync(path.join(extensionDir, 'extension.js'), path.join(extensionDirStage, 'extension.js'));
    fs.writeFileSync(path.join(extensionDirStage, 'README.md'),
      '# WorkDaddy VS Code 扩展\n\nWorkDaddy 独立版总控的 VS Code 薄客户端：查看四端账号与积分、切换/轮换 CodeBuddy CLI 账号。需要本机运行 WorkDaddy Unified 总控（scripts/manager.js，127.0.0.1:47840）。\n');
    const vsixManifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${escapeXml(manifest.name)}" Version="${escapeXml(version)}" Publisher="${escapeXml(manifest.publisher || 'workdaddy')}"/>
    <DisplayName>${escapeXml(manifest.displayName || manifest.name)}</DisplayName>
    <Description xml:space="preserve">${escapeXml(manifest.description || '')}</Description>
    <Tags>workdaddy,codebuddy,cli</Tags>
    <Categories>Other</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${escapeXml(manifest.engines && manifest.engines.vscode || '^1.90.0')}" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
  </Assets>
</PackageManifest>
`;
    fs.writeFileSync(path.join(stamp, 'extension.vsixmanifest'), vsixManifest);
    fs.writeFileSync(path.join(stamp, '[Content_Types].xml'), `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json"/>
  <Default Extension=".js" ContentType="application/javascript"/>
  <Default Extension=".md" ContentType="text/markdown"/>
  <Default Extension=".vsixmanifest" ContentType="text/xml"/>
</Types>
`);
    const zipScript = [
      'import os, sys, zipfile',
      'root, output = sys.argv[1], sys.argv[2]',
      'with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:',
      '    for dirpath, _, names in os.walk(root):',
      '        for name in sorted(names):',
      '            full = os.path.join(dirpath, name)',
      '            arcname = os.path.relpath(full, root).replace(os.sep, "/")',
      '            archive.write(full, arcname)',
    ].join('\n');
    const python = pythonBin();
    const zipResult = spawnSync(python, ['-c', zipScript, stamp, outFile], { encoding: 'utf8' });
    if (zipResult.status !== 0) throw new Error('打包 vsix 失败: ' + (zipResult.stderr || zipResult.stdout));
    const stat = fs.statSync(outFile);
    if (!stat.isFile() || stat.size <= 0) throw new Error('vsix 输出为空: ' + outFile);
    console.log(`==> 已生成 ${path.relative(root, outFile)}（${stat.size} 字节，版本 ${version}）`);
    return outFile;
  } finally {
    fs.rmSync(stamp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  buildVsix();
}

module.exports = { buildVsix, daemonVersion };
