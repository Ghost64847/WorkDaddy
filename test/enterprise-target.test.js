'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  buildOfficialTargetFromBinary,
  buildTargetFromBinary,
  inferredProcessNames,
  readWorkBuddyTarget,
  removeWorkBuddyTarget,
  writeWorkBuddyTarget,
} = require('../scripts/workbuddy-target.js');
const { PROFILES, getProfile } = require('../scripts/profiles.js');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-enterprise-'));
}

test('official profiles remain byte-for-byte equivalent when no custom target exists', () => {
  const dataDir = tempDir();
  try {
    for (const id of Object.keys(PROFILES)) {
      assert.deepEqual(getProfile(id, { dataDir, env: {} }), PROFILES[id]);
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('selecting an enterprise executable derives its local data and CDP settings', () => {
  const root = tempDir();
  try {
    const home = path.join(root, 'Users', 'tester');
    const local = path.join(home, 'AppData', 'Local');
    const binary = path.join(local, 'Programs', 'workbuddy-ent', 'workbuddy-ent.exe');
    const dataRoot = path.join(home, '.workbuddy-ent');
    const authDir = path.join(local, 'CodeBuddyExtension', 'Data', 'Public', 'auth');
    const authFile = path.join(authDir, 'workbuddy-desktop-workbuddy-ent.info');
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.mkdirSync(dataRoot, { recursive: true });
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(binary, 'fixture');
    fs.writeFileSync(authFile, JSON.stringify({
      account: { uid: 'redacted', type: 'exclusive' },
      realm: { iss: 'https://api.ent.example.com/oauth' },
    }));

    const target = buildTargetFromBinary({
      binary,
      profileId: 'workbuddy-cn',
      version: '5.4.4.0',
      home,
      localAppData: local,
      platform: process.platform,
    });

    assert.equal(target.binary, binary);
    assert.equal(target.clientType, 'enterprise');
    assert.equal(target.version, '5.4.4.0');
    assert.deepEqual(target.processNames, ['workbuddy-ent.exe', 'WorkBuddyEnt.exe']);
    assert.equal(target.dataRoot, dataRoot);
    assert.equal(target.authFile, authFile);
    assert.equal(target.sessionDb, path.join(dataRoot, 'workbuddy.db'));
    assert.equal(target.modelsFile, path.join(dataRoot, 'models.json'));
    assert.equal(target.apiHost, 'https://api.ent.example.com');
    assert.deepEqual(target.cdp, { mode: 'environment', port: 9226 });
    assert.equal(target.capabilities.checkin, true, '找到 auth 文件的企业目标应保留签到能力');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('versioned -app.exe main program is the official client, not an enterprise client', () => {
  const dataDir = tempDir();
  try {
    const binary = 'E:\\Program Files\\com.tencent.pcgame.workbuddy\\versions\\5.12.3\\WorkBuddy-app.exe';
    const target = buildTargetFromBinary({
      binary,
      profileId: 'workbuddy-cn',
      version: '5.12.3.0',
      platform: 'win32',
    });

    assert.equal(target.clientType, 'official');
    assert.equal(target.binary, binary);
    assert.equal(target.version, '5.12.3.0');
    assert.deepEqual(target.processNames, ['WorkBuddy-app.exe']);
    assert.deepEqual(target.cdp, { mode: 'argument', port: 9222 });
    assert.deepEqual(target.capabilities, {});

    writeWorkBuddyTarget({ dataDir, profileId: 'workbuddy-cn', target, platform: 'win32' });
    const profile = getProfile('workbuddy-cn', { dataDir, env: {}, platform: 'win32' });
    assert.equal(profile.appPath, binary);
    assert.equal(profile.dataRoot, PROFILES['workbuddy-cn'].dataRoot);
    assert.equal(profile.authFile, PROFILES['workbuddy-cn'].authFile);
    assert.equal(profile.capabilities.accounts, true);
    assert.equal(profile.capabilities.checkin, true);
    assert.equal(profile.customTarget, false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('official targets resolve the newest versioned -app.exe after launcher or version changes', () => {
  const root = tempDir();
  try {
    const versions = path.join(root, 'versions');
    for (const ver of ['5.12.3', '5.13.1', '5.13.10']) {
      const dir = path.join(versions, ver);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'WorkBuddy-app.exe'), 'fixture');
    }
    const newest = path.join(versions, '5.13.10', 'WorkBuddy-app.exe');
    const launcher = path.join(root, 'WorkBuddy.exe');
    fs.writeFileSync(launcher, 'fixture');
    const aiDir = path.join(versions, '5.13.1');
    fs.writeFileSync(path.join(aiDir, 'WorkBuddyAI-app.exe'), 'fixture');

    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir);
    const write = (profileId, binary, version, processNames) => fs.writeFileSync(
      path.join(dataDir, 'workbuddy-target.json'),
      JSON.stringify({
        schemaVersion: 1,
        clientType: 'official',
        profileId,
        binary,
        version,
        processNames,
        cdp: { mode: 'argument', port: profileId === 'workbuddy-ai' ? 9223 : 9222 },
        capabilities: {},
      })
    );

    write('workbuddy-cn', launcher, '5.12.3.0', ['WorkBuddy.exe']);
    const fromLauncher = readWorkBuddyTarget({
      dataDir, profileId: 'workbuddy-cn', env: {}, platform: 'win32',
    });
    assert.equal(fromLauncher.binary, newest);
    assert.equal(fromLauncher.version, '5.13.10');
    assert.deepEqual(fromLauncher.processNames, ['WorkBuddy-app.exe']);
    const launcherProfile = getProfile('workbuddy-cn', { dataDir, env: {}, platform: 'win32' });
    assert.equal(launcherProfile.appPath, newest);
    assert.deepEqual(launcherProfile.binaryNames, ['WorkBuddy-app.exe']);
    assert.equal(launcherProfile.configuredTarget, true);
    assert.equal(launcherProfile.customTarget, false);
    assert.equal(launcherProfile.capabilities.accounts, true);
    assert.equal(launcherProfile.dataRoot, PROFILES['workbuddy-cn'].dataRoot);

    write('workbuddy-cn', path.join(versions, '5.12.3', 'WorkBuddy-app.exe'), '5.12.3.0', ['WorkBuddy-app.exe']);
    const fromOldVersion = readWorkBuddyTarget({
      dataDir, profileId: 'workbuddy-cn', env: {}, platform: 'win32',
    });
    assert.equal(fromOldVersion.binary, newest);
    assert.equal(fromOldVersion.version, '5.13.10');
    assert.deepEqual(fromOldVersion.processNames, ['WorkBuddy-app.exe']);

    write('workbuddy-ai', path.join(root, 'WorkBuddyAI.exe'), '5.12.3.0', ['WorkBuddyAI.exe']);
    const aiTarget = readWorkBuddyTarget({
      dataDir, profileId: 'workbuddy-ai', env: {}, platform: 'win32',
    });
    assert.equal(aiTarget.binary, path.join(aiDir, 'WorkBuddyAI-app.exe'));
    assert.equal(aiTarget.version, '5.13.1');
    assert.deepEqual(aiTarget.processNames, ['WorkBuddyAI-app.exe']);

    const configured = spawnSync(process.execPath, [
      path.join(__dirname, '..', 'scripts', 'workbuddy-target.js'),
      '--configure', '--profile', 'workbuddy-cn',
      '--binary', launcher, '--version', '5.12.3.0', '--data-dir', dataDir,
    ], { encoding: 'utf8' });
    assert.equal(configured.status, 0, configured.stderr);
    const saved = readWorkBuddyTarget({ dataDir, profileId: 'workbuddy-cn', env: {}, platform: 'win32' });
    assert.equal(saved.binary, newest);
    assert.equal(saved.version, '5.13.10');
    assert.deepEqual(saved.processNames, ['WorkBuddy-app.exe']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('official top-level target stays unchanged when no versioned layout exists', () => {
  const root = tempDir();
  try {
    const launcher = path.join(root, 'WorkBuddy.exe');
    fs.writeFileSync(launcher, 'fixture');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir);
    fs.writeFileSync(path.join(dataDir, 'workbuddy-target.json'), JSON.stringify({
      schemaVersion: 1,
      clientType: 'official',
      profileId: 'workbuddy-cn',
      binary: launcher,
      version: '5.4.4.0',
      processNames: ['WorkBuddy.exe'],
      cdp: { mode: 'argument', port: 9222 },
      capabilities: {},
    }));
    const target = readWorkBuddyTarget({
      dataDir, profileId: 'workbuddy-cn', env: {}, platform: 'win32',
    });
    assert.equal(target.binary, launcher);
    assert.equal(target.version, '5.4.4.0');
    assert.deepEqual(target.processNames, ['WorkBuddy.exe']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('AI versioned -app.exe main program keeps the AI profile defaults', () => {
  const target = buildTargetFromBinary({
    binary: 'C:\\Users\\tester\\AppData\\Local\\Programs\\WorkBuddyAI\\versions\\5.12.3\\WorkBuddyAI-app.exe',
    profileId: 'workbuddy-ai',
    version: '5.12.3.0',
    platform: 'win32',
  });
  assert.equal(target.clientType, 'official');
  assert.deepEqual(target.processNames, ['WorkBuddyAI-app.exe']);
  assert.deepEqual(target.cdp, { mode: 'argument', port: 9223 });
  assert.deepEqual(target.capabilities, {});
});

test('persisted 1.5.2 enterprise target for WorkBuddy-app.exe is healed on read', () => {
  const dataDir = tempDir();
  try {
    const binary = 'E:\\Program Files\\com.tencent.pcgame.workbuddy\\versions\\5.12.3\\WorkBuddy-app.exe';
    fs.writeFileSync(path.join(dataDir, 'workbuddy-target.json'), JSON.stringify({
      schemaVersion: 1,
      clientType: 'enterprise',
      profileId: 'workbuddy-cn',
      binary,
      processNames: ['WorkBuddy-app.exe', 'WorkBuddyApp.exe'],
      dataRoot: 'C:\\Users\\tester\\.workbuddy-app',
      authFile: 'C:\\Users\\tester\\AppData\\Local\\CodeBuddyExtension\\Data\\Public\\auth\\workbuddy-desktop.info',
      sessionDb: 'C:\\Users\\tester\\.workbuddy-app\\workbuddy.db',
      modelsFile: 'C:\\Users\\tester\\.workbuddy-app\\models.json',
      apiHost: 'https://www.codebuddy.cn',
      cdp: { mode: 'environment', port: 9226 },
      capabilities: { accounts: false, sessions: true, models: true, stashPrompt: true, theme: true, checkin: false },
    }));

    const healed = readWorkBuddyTarget({ dataDir, profileId: 'workbuddy-cn', env: {}, platform: 'win32' });
    assert.equal(healed.clientType, 'official');
    assert.equal(healed.binary, binary);
    assert.equal(healed.dataRoot, undefined);
    assert.equal(healed.authFile, undefined);
    assert.deepEqual(healed.cdp, { mode: 'argument', port: 9222 });
    assert.deepEqual(healed.capabilities, {});

    const profile = getProfile('workbuddy-cn', { dataDir, env: {}, platform: 'win32' });
    assert.equal(profile.dataRoot, PROFILES['workbuddy-cn'].dataRoot);
    assert.equal(profile.authFile, PROFILES['workbuddy-cn'].authFile);
    assert.equal(profile.capabilities.accounts, true);
    assert.equal(profile.capabilities.checkin, true);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('custom target persists outside the install and overlays only its base profile', () => {
  const dataDir = tempDir();
  try {
    const target = {
      schemaVersion: 1,
      profileId: 'workbuddy-cn',
      binary: 'C:\\Company\\workbuddy-ent.exe',
      version: '5.4.4.0',
      lockVersion: true,
      processName: 'workbuddy-ent.exe',
      dataRoot: 'C:\\Users\\tester\\.workbuddy-ent',
      authFile: 'C:\\Auth\\workbuddy-desktop-workbuddy-ent.info',
      sessionDb: 'C:\\Users\\tester\\.workbuddy-ent\\workbuddy.db',
      modelsFile: 'C:\\Users\\tester\\.workbuddy-ent\\models.json',
      apiHost: 'https://api.ent.example.com',
      targetHints: ['workbuddy-ent', 'api.ent.example.com'],
      cdp: { mode: 'environment', port: 9226 },
      capabilities: { checkin: false },
    };
    writeWorkBuddyTarget({ dataDir, profileId: 'workbuddy-cn', target, platform: 'win32' });
    const persisted = readWorkBuddyTarget({ dataDir, profileId: 'workbuddy-cn', env: {}, platform: 'win32' });
    const { processName, ...targetWithoutLegacyName } = target;
    assert.deepEqual(persisted, {
      ...targetWithoutLegacyName,
      lockVersion: false,
      clientType: 'enterprise',
      processNames: ['workbuddy-ent.exe'],
      configured: true,
      source: 'file',
    });

    const profile = getProfile('workbuddy-cn', { dataDir, env: {}, platform: 'win32' });
    assert.equal(profile.id, 'workbuddy-cn');
    assert.equal(profile.appPath, target.binary);
    assert.equal(profile.dataRoot, target.dataRoot);
    assert.equal(profile.authFile, target.authFile);
    assert.equal(profile.apiHost, target.apiHost);
    assert.deepEqual(profile.binaryNames, ['workbuddy-ent.exe']);
    assert.equal(profile.cdp.mode, 'environment');
    assert.equal(profile.capabilities.accounts, true);
    assert.equal(profile.capabilities.checkin, false);
    assert.equal(profile.customTarget, true);
    assert.equal(profile.lockTargetVersion, false);

    assert.deepEqual(getProfile('workbuddy-ai', { dataDir, env: {}, platform: 'win32' }), PROFILES['workbuddy-ai']);
    removeWorkBuddyTarget({ dataDir });
    assert.deepEqual(getProfile('workbuddy-cn', { dataDir, env: {}, platform: 'win32' }), PROFILES['workbuddy-cn']);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('enterprise profile overrides support a macOS Electron binary', () => {
  const dataDir = tempDir();
  try {
    writeWorkBuddyTarget({
      dataDir,
      profileId: 'workbuddy-cn',
      platform: 'darwin',
      target: {
        schemaVersion: 1,
        profileId: 'workbuddy-cn',
        binary: '/Applications/WorkBuddy企业定制版.app/Contents/MacOS/Electron',
        processNames: ['Electron'],
        cdp: { mode: 'argument', port: 9222 },
      },
    });

    const profile = getProfile('workbuddy-cn', { dataDir, env: {}, platform: 'darwin' });
    assert.equal(profile.appPath, '/Applications/WorkBuddy企业定制版.app/Contents/MacOS/Electron');
    assert.deepEqual(profile.binaryNames, ['Electron']);
    assert.equal(profile.cdp.mode, 'argument');
    assert.equal(profile.customTarget, true);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('macOS target configuration accepts non-exe process names', () => {
  const target = buildTargetFromBinary({
    binary: '/Applications/WorkBuddy企业定制版.app/Contents/MacOS/Electron',
    profileId: 'workbuddy-cn',
    platform: 'darwin',
    // macOS 上 os.homedir() 返回 posix 路径；Windows 上跑本用例须注入
    // posix home，否则推导出的 authFile 无法通过 darwin 绝对路径校验。
    home: '/Users/workdaddy',
  });
  assert.equal(target.clientType, 'enterprise');
  assert.deepEqual(target.processNames, ['Electron']);
  assert.deepEqual(target.cdp, { mode: 'argument', port: 9222 });
});

test('macOS enterprise targets discover the client-specific auth file and API host', () => {
  const root = tempDir();
  try {
    const home = path.join(root, 'Users', 'tester');
    const authDir = path.join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(path.join(authDir, 'workbuddy-desktop.info'), JSON.stringify({
      account: { uid: 'old' }, auth: { domain: 'https://www.codebuddy.cn' },
    }));
    const enterpriseAuth = path.join(authDir, 'workbuddy-desktop-acme.info');
    fs.writeFileSync(enterpriseAuth, JSON.stringify({
      account: { uid: 'current' }, auth: { domain: 'https://acme.copilot.qq.com' },
    }));

    const target = buildTargetFromBinary({
      binary: '/Applications/WorkBuddy Acme.app/Contents/MacOS/Electron',
      profileId: 'workbuddy-cn',
      platform: 'darwin',
      home,
    });
    assert.equal(target.authFile, enterpriseAuth);
    assert.equal(target.apiHost, 'https://acme.copilot.qq.com');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('macOS enterprise auth discovery matches the app suffix when multiple files exist', () => {
  const root = tempDir();
  try {
    const home = path.join(root, 'Users', 'tester');
    const authDir = path.join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(path.join(authDir, 'workbuddy-desktop-acme.info'), JSON.stringify({
      account: { uid: 'acme' }, auth: { domain: 'https://acme.example.com' },
    }));
    fs.writeFileSync(path.join(authDir, 'workbuddy-desktop-other.info'), JSON.stringify({
      account: { uid: 'other' }, auth: { domain: 'https://other.example.com' },
    }));
    const target = buildTargetFromBinary({
      binary: '/Applications/WorkBuddy Acme.app/Contents/MacOS/Electron',
      profileId: 'workbuddy-cn', platform: 'darwin', home,
    });
    assert.equal(target.authFile, path.join(authDir, 'workbuddy-desktop-acme.info'));
    assert.equal(target.apiHost, 'https://acme.example.com');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('macOS official app keeps the canonical auth filename', () => {
  const root = tempDir();
  try {
    const home = path.join(root, 'Users', 'tester');
    const authDir = path.join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
    fs.mkdirSync(authDir, { recursive: true });
    const canonical = path.join(authDir, 'workbuddy-desktop.info');
    fs.writeFileSync(canonical, '{}');
    fs.writeFileSync(path.join(authDir, 'workbuddy-desktop-acme.info'), '{}');
    const target = buildTargetFromBinary({
      binary: '/Applications/WorkBuddy.app/Contents/MacOS/Electron',
      profileId: 'workbuddy-cn', platform: 'darwin', home,
    });
    assert.equal(target.authFile, canonical);
    assert.equal(target.apiHost, 'https://www.codebuddy.cn');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('target resolver accepts launcher-style equals arguments', () => {
  const dataDir = tempDir();
  const script = path.join(__dirname, '..', 'scripts', 'workbuddy-target.js');
  try {
    writeWorkBuddyTarget({
      dataDir,
      profileId: 'workbuddy-cn',
      platform: 'darwin',
      target: {
        profileId: 'workbuddy-cn',
        binary: '/Applications/WorkBuddy企业定制版.app/Contents/MacOS/Electron',
        processNames: ['Electron'],
        cdp: { mode: 'argument', port: 9222 },
      },
    });
    const result = spawnSync(process.execPath, [
      script, '--resolve', '--profile=workbuddy-cn', `--data-dir=${dataDir}`,
    ], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '/Applications/WorkBuddy企业定制版.app/Contents/MacOS/Electron');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('selecting the official executable pins its path without changing official behavior', () => {
  const dataDir = tempDir();
  try {
    const target = buildOfficialTargetFromBinary({
      binary: 'D:\\Portable\\WorkBuddy.exe',
      profileId: 'workbuddy-cn',
      version: '5.4.4.0',
      platform: 'win32',
    });
    writeWorkBuddyTarget({ dataDir, profileId: 'workbuddy-cn', target, platform: 'win32' });
    const profile = getProfile('workbuddy-cn', { dataDir, env: {}, platform: 'win32' });

    assert.equal(target.clientType, 'official');
    assert.equal(profile.appPath, 'D:\\Portable\\WorkBuddy.exe');
    assert.equal(profile.configuredTarget, true);
    assert.equal(profile.customTarget, false);
    assert.equal(profile.lockTargetVersion, false);
    assert.equal(profile.cdp.mode, 'argument');
    assert.equal(profile.apiHost, PROFILES['workbuddy-cn'].apiHost);
    assert.equal(profile.authFile, PROFILES['workbuddy-cn'].authFile);
    assert.deepEqual(profile.capabilities, PROFILES['workbuddy-cn'].capabilities);
    assert.deepEqual(profile.targetHints, PROFILES['workbuddy-cn'].targetHints);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('installer configuration command persists exactly one selected client', () => {
  const dataDir = tempDir();
  const script = path.join(__dirname, '..', 'scripts', 'workbuddy-target.js');
  try {
    const official = spawnSync(process.execPath, [
      script, '--configure', '--profile', 'workbuddy-cn',
      '--binary', 'C:\\Apps\\WorkBuddy.exe', '--version', '5.4.4.0', '--data-dir', dataDir,
    ], { encoding: 'utf8' });
    assert.equal(official.status, 0, official.stderr);
    assert.equal(readWorkBuddyTarget({ dataDir, profileId: 'workbuddy-cn', env: {}, platform: 'win32' }).clientType, 'official');

    const versioned = spawnSync(process.execPath, [
      script, '--configure', '--profile', 'workbuddy-cn',
      '--binary', 'C:\\Apps\\versions\\5.12.3\\WorkBuddy-app.exe', '--version', '5.12.3.0', '--data-dir', dataDir,
    ], { encoding: 'utf8' });
    assert.equal(versioned.status, 0, versioned.stderr);
    const versionedTarget = readWorkBuddyTarget({ dataDir, profileId: 'workbuddy-cn', env: {}, platform: 'win32' });
    assert.equal(versionedTarget.clientType, 'official');
    assert.equal(versionedTarget.binary, 'C:\\Apps\\versions\\5.12.3\\WorkBuddy-app.exe');

    const enterprise = spawnSync(process.execPath, [
      script, '--configure', '--profile', 'workbuddy-cn',
      '--binary', 'C:\\Apps\\workbuddy-ent.exe', '--version', '5.4.5.0', '--data-dir', dataDir,
    ], { encoding: 'utf8' });
    assert.equal(enterprise.status, 0, enterprise.stderr);
    const selected = readWorkBuddyTarget({ dataDir, profileId: 'workbuddy-cn', env: {}, platform: 'win32' });
    assert.equal(selected.clientType, 'enterprise');
    assert.equal(selected.binary, 'C:\\Apps\\workbuddy-ent.exe');
    assert.equal(selected.version, '5.4.5.0');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('macOS launcher target probe remains a no-op outside Windows installer configuration', () => {
  const dataDir = tempDir();
  const script = path.join(__dirname, '..', 'scripts', 'workbuddy-target.js');
  try {
    const result = spawnSync(process.execPath, [
      script, '--profile', 'workbuddy-cn', '--data-dir', dataDir,
    ], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(fs.existsSync(path.join(dataDir, 'workbuddy-target.json')), false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('unsafe enterprise target values fail closed', () => {
  const dataDir = tempDir();
  try {
    const base = {
      schemaVersion: 1,
      profileId: 'workbuddy-cn',
      binary: 'C:\\Company\\workbuddy-ent.exe',
      processName: 'workbuddy-ent.exe',
      dataRoot: 'C:\\Users\\tester\\.workbuddy-ent',
      authFile: 'C:\\Auth\\workbuddy.info',
      apiHost: 'https://api.ent.example.com',
      cdp: { mode: 'environment', port: 9226 },
    };
    for (const override of [
      { profileId: 'workbuddy-ai' },
      { binary: 'relative\\workbuddy-ent.exe' },
      { processName: '..\\not-safe.exe' },
      { processNames: ['workbuddy-ent.exe', '..\\not-safe.exe'] },
      { processNames: ['WorkBuddyEnt.exe'] },
      { apiHost: 'http://api.ent.example.com' },
      { apiHost: 'https://user:pass@api.ent.example.com' },
      { cdp: { mode: 'unknown', port: 9226 } },
      { cdp: { mode: 'environment', port: 80 } },
    ]) {
      assert.throws(
        () => writeWorkBuddyTarget({ dataDir, profileId: 'workbuddy-cn', target: { ...base, ...override }, platform: 'win32' }),
        /profile|absolute|进程名|HTTPS|CDP|port/i
      );
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('enterprise process candidates are narrow and keep the selected executable first', () => {
  assert.deepEqual(
    inferredProcessNames('C:\\Company\\workbuddy-ent.exe', 'win32'),
    ['workbuddy-ent.exe', 'WorkBuddyEnt.exe']
  );
  assert.deepEqual(
    inferredProcessNames('C:\\Company\\AcmeBuddy.exe', 'win32'),
    ['AcmeBuddy.exe']
  );
});

test('the existing Windows installer owns the single client selection flow', () => {
  const root = path.join(__dirname, '..');
  const launcher = fs.readFileSync(path.join(root, 'scripts', 'win-launcher.js'), 'utf8');
  const native = fs.readFileSync(path.join(root, 'scripts', 'windows-native', 'main.go'), 'utf8');
  const daemon = fs.readFileSync(path.join(root, 'scripts', 'daemon.js'), 'utf8');
  const inject = fs.readFileSync(path.join(root, 'scripts', 'inject.js'), 'utf8');
  const installer = fs.readFileSync(path.join(root, 'scripts', 'win', 'workdaddy.iss'), 'utf8');

  assert.match(launcher, /PROFILE\.cdp\.mode === 'environment'/);
  assert.match(launcher, /WORKBUDDY_REMOTE_DEBUGGING_PORT/);
  assert.doesNotMatch(launcher + native, /--select-workbuddy|GetOpenFileNameW/);
  assert.match(native, /workbuddy-target\.json/);
  assert.match(native, /ProcessNames/);
  assert.match(native, /--target-info/);
  assert.match(native, /ClientType\s+string\s+`json:"clientType"`/);
  assert.match(installer, /CreateInputFilePage/);
  assert.match(installer, /DetectOfficialClient/);
  assert.match(installer, /CurrentVersion\\Uninstall/);
  assert.match(installer, /CompareClientFileVersions/);
  assert.match(installer, /ReadSavedClient/);
  assert.match(installer, /使用自动识别路径/);
  assert.match(installer, /SaveSelectedClient/);
  assert.match(installer, /--configure --profile/);
  assert.match(installer, /--check-workbuddy --binary/);
  assert.doesNotMatch(daemon, /\/api\/workbuddy-target\/(?:select|reset)/);
  assert.doesNotMatch(inject, /wbs-client-target|选择其他 WorkBuddy 客户端|恢复自动识别/);
  assert.match(daemon, /u\.origin === PROFILE\.apiHost/);
  assert.doesNotMatch(launcher + daemon + native, /\bsetx(?:\.exe)?\b/i);
  assert.doesNotMatch(launcher, /verifyConfiguredWorkBuddyVersion|所选 WorkBuddy 版本已变化/);
  assert.match(launcher, /PROFILE\.configuredTarget[\s\S]*sameWindowsPath\(path\.win32\.dirname\(item\.path\), path\.win32\.dirname\(PROFILE\.appPath\)\)/);
});
