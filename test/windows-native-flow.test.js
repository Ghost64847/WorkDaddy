'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const { launchWindowsUpdate } = require('../scripts/windows-update-launch.js');
const { nativeLaunchFailed, strictPowerShellLines } = require('../scripts/win-launcher.js');

const root = path.join(__dirname, '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

test('installer extracts the temporary native helper only once', () => {
  const installer = read('scripts/win/workdaddy.iss');
  assert.match(installer, /NativeHelperExtracted: Boolean/);
  assert.match(installer, /function EnsureNativeHelperExtracted\(\): Boolean;[\s\S]*if not NativeHelperExtracted then[\s\S]*ExtractTemporaryFile\('WorkDaddyLauncher\.exe'\);[\s\S]*NativeHelperExtracted := True/);
  assert.equal((installer.match(/ExtractTemporaryFile\('WorkDaddyLauncher\.exe'\)/g) || []).length, 1);
  assert.equal((installer.match(/EnsureNativeHelperExtracted\(\);/g) || []).length, 2);
});

test('Windows native launcher is the packaged user-level entry point', () => {
  const installer = read('scripts/win/workdaddy.iss');
  const build = read('scripts/build-win-zip.sh');
  const source = read('scripts/windows-native/main.go');

  assert.match(installer, /Filename: "\{app\}\\WorkDaddyLauncher\.exe"/);
  assert.doesNotMatch(installer, /launcher-hidden\.vbs|wscript\.exe/i);
  assert.match(build, /WorkDaddyLauncher\.exe/);
  assert.match(source, /TokenElevation/);
  assert.match(source, /CreateMutexW/);
  assert.match(source, /WBSWITCH_NATIVE_LAUNCHER/);
  assert.match(source, /mbRetryCancel/);
});

test('Windows shortcuts use a versioned icon path to invalidate the shell icon cache', () => {
  const installer = read('scripts/win/workdaddy.iss');
  assert.match(installer, /DestName: "\{#PackageName\}-\{#AppVersion\}\.ico"/);
  assert.match(installer, /IconFilename: "\{app\}\\scripts\\\{#PackageName\}-\{#AppVersion\}\.ico"/);
  assert.match(installer, /\[InstallDelete\][\s\S]*WorkDaddy-\*\.ico/);
  assert.doesNotMatch(installer, /IconFilename: "\{app\}\\scripts\\WorkDaddy\.ico"/);
});

test('normal Windows startup does not use PowerShell de-elevation or CIM', () => {
  const launcher = read('scripts/win-launcher.js');
  const watchdog = read('scripts/watchdog.js');

  assert.match(launcher, /async function nativeStartupMain/);
  assert.match(launcher, /WBSWITCH_NATIVE_LAUNCHER/);
  const nativeStart = launcher.slice(
    launcher.indexOf('async function nativeStartupMain'),
    launcher.indexOf('// ---------- legacy script entry ----------')
  );
  assert.doesNotMatch(nativeStart, /Get-CimInstance|windows-relaunch-standard|quitWorkBuddy/);
  assert.doesNotMatch(watchdog, /Get-CimInstance|windows-process-boundary|pending\.json/);
});

test('native launcher retries inherited elevation with the verified desktop Explorer token', () => {
  const source = read('scripts/windows-native/main.go');
  const main = source.slice(source.indexOf('func main()'));

  assert.match(source, /GetShellWindow/);
  assert.match(source, /GetWindowThreadProcessId/);
  assert.match(source, /CreateProcessWithTokenW/);
  assert.match(source, /CreateEnvironmentBlock/);
  assert.match(source, /DestroyEnvironmentBlock/);
  assert.match(source, /createUnicodeEnvironment, environment/);
  assert.match(source, /queryProcessPath\(shellPID\)/);
  assert.match(source, /explorer\.exe/);
  assert.match(source, /tokenIsElevated\(shellToken\)/);
  assert.match(main, /--desktop-shell-relaunch/);
  assert.ok(
    main.indexOf('relaunchWithDesktopToken') < main.indexOf('runNodeLauncher'),
    'native privilege normalization must happen before starting Node lifecycle processes'
  );
  assert.doesNotMatch(main, /powershell|windows-relaunch-standard/i);
});

test('WorkBuddy GUI startup stays visible while the watchdog stays hidden', () => {
  const launcher = read('scripts/win-launcher.js');
  const watchdog = read('scripts/watchdog.js');
  const start = launcher.indexOf('function launchWorkBuddy(wb)');
  const end = launcher.indexOf('\nasync function waitForWorkBuddyCdp', start);
  assert.ok(start >= 0 && end > start);

  const launchBlock = launcher.slice(start, end);
  assert.match(launchBlock, /stdio: 'ignore', windowsHide: false, env/);
  assert.doesNotMatch(launchBlock, /stdio: 'ignore', windowsHide: true, env/);
  assert.match(watchdog, /spawn\(process\.execPath, args, \{ stdio: 'ignore', windowsHide: true/);
});

test('installer keeps default lifecycle standard-only and gates the elevated session exception', () => {
  const installer = read('scripts/win/workdaddy.iss');

  assert.match(installer, /function EnsureWorkBuddyClosed/);
  assert.match(installer, /function KeepClientRunningDuringUpdate/);
  assert.match(installer, /--check-workbuddy/);
  assert.match(installer, /Caption := '\u91cd\u65b0\u68c0\u6d4b'/);
  assert.match(installer, /Caption := '\u7ed3\u675f\u8fdb\u7a0b'/);
  assert.match(installer, /Caption := '\u53d6\u6d88'/);
  assert.match(installer, /--terminate-workbuddy/);
  assert.match(installer, /--stop-lifecycle/);
  assert.match(installer, /function ConfirmElevatedInstall/);
  assert.match(installer, /if IsAdmin and not ConfirmElevatedInstall/);
  assert.match(installer, /MB_YESNO/);
  assert.match(installer, /IDYES/);
  assert.match(installer, /if IsAdmin and not ElevatedSessionConfirmed then\s+exit;/);
  assert.doesNotMatch(installer, /if IsAdminInstallMode then/);
  assert.match(installer, /当前安装程序是以管理员权限运行的/);
  assert.match(installer, /ExecAsOriginalUser\(/);
  assert.match(installer, /runasoriginaluser[^\r\n]*Check: ShouldAutoLaunch/);
  assert.match(installer, /function ShouldAutoLaunch[\s\S]*Result := not IsAdmin/);
  assert.match(installer, /PrivilegesRequired=lowest/);
  assert.match(installer, /CloseApplications=no/);
});

test('installer does not expand the app directory while initializing the client page', () => {
  const installer = read('scripts/win/workdaddy.iss');
  const helperStart = installer.indexOf('function RunNativeHelper');
  const helperEnd = installer.indexOf('\nfunction ', helperStart + 1);
  const initializeStart = installer.indexOf('procedure InitializeWizard');
  const initializeEnd = installer.indexOf('\nfunction ', initializeStart + 1);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  assert.ok(initializeStart >= 0 && initializeEnd > initializeStart);
  assert.doesNotMatch(installer.slice(helperStart, helperEnd), /ExpandConstant\('\{app\}'\)/);
  assert.doesNotMatch(installer.slice(initializeStart, initializeEnd), /ExpandConstant\('\{app\}'\)/);
  assert.match(installer, /--stop-lifecycle --app-dir "' \+ ExpandConstant\('\{app\}'\) \+ '"/);
});

test('installer prefers the newest registered official client without replacing enterprise targets', () => {
  const installer = read('scripts/win/workdaddy.iss');
  const native = read('scripts/windows-native/main.go');
  assert.match(installer, /CurrentVersion\\Uninstall/);
  assert.match(installer, /DisplayIcon/);
  assert.match(installer, /InstallLocation/);
  assert.match(installer, /for Index := Length\(Value\) downto 1 do/);
  assert.match(installer, /ExtractFileExt\(Copy\(Value, 1, Marker - 1\)\)/);
  assert.match(installer, /CompareClientFileVersions\(Candidate, BestCandidate\) > 0/);
  assert.match(installer, /PreferDetectedOfficialClient/);
  assert.match(installer, /CompareText\(SavedClientType, 'enterprise'\) = 0/);
  assert.match(native, /ClientType\s+string\s+`json:"clientType"`/);
  assert.match(native, /target\.Binary\+"\\r\\n"\+version\+"\\r\\n"\+clientType/);
});

test('WorkDaddy Code installer page targets CodeBuddy instead of WorkBuddy', () => {
  const installer = read('scripts/win/workdaddy.iss');
  assert.match(installer, /function ExpectedClientDisplayName\(\)/);
  assert.match(installer, /if '\{#ProfileId\}' = 'codebuddy-cn' then[\s\S]*Result := 'CodeBuddy CN'/);
  assert.match(installer, /function ExpectedClientExecutableName\(\)/);
  assert.match(installer, /Result := ClientExecutableNameAt\(0\)/);
  assert.match(installer, /if '\{#ProfileId\}' = 'codebuddy-cn' then[\s\S]*Result := 'WorkBuddy Code CN\.exe'[\s\S]*Result := 'CodeBuddy CN\.exe'[\s\S]*Result := 'CodeBuddy\.exe'/);
  assert.match(installer, /else if '\{#ProfileId\}' = 'codebuddy-intl' then[\s\S]*Result := 'WorkBuddy Code\.exe'[\s\S]*Result := 'CodeBuddy\.exe'/);
  assert.match(installer, /ClientPage := CreateInputFilePage\([\s\S]*ExpectedClientDisplayName\(\)/);
  assert.match(installer, /ClientPage\.Add\(ExpectedClientDisplayName\(\) \+ ' 主程序：'/);
  assert.match(installer, /Programs\\WorkBuddy Code CN/);
  assert.match(installer, /Programs\\CodeBuddy CN/);
  assert.match(installer, /Programs\\WorkBuddy Code/);
  assert.match(installer, /Programs\\CodeBuddy/);
  assert.match(installer, /Dialog\.Caption := '请先退出 ' \+ ExpectedClientDisplayName\(\)/);
  assert.match(installer, /MessageLabel\.Caption := '安装前需要完全退出当前的 ' \+ ExpectedClientDisplayName\(\)/);
  assert.doesNotMatch(installer, /Dialog\.Caption := '请先退出 WorkBuddy'/);
  assert.doesNotMatch(installer, /MessageLabel\.Caption := '安装前需要完全退出当前的 WorkBuddy'/);
  assert.doesNotMatch(installer, /function ExpectedWorkBuddyName\(\)/);
});

test('the current CodeBuddy CN installer path uses exact-path checks without requiring product metadata', () => {
  const native = read('scripts/windows-native/main.go');
  const targetStart = native.indexOf('func targetForBinary(');
  const targetEnd = native.indexOf('\nfunc enumerateProcesses(', targetStart);
  const targetSource = native.slice(targetStart, targetEnd);
  assert.match(targetSource, /profile == profileCodeCN \|\| profile == profileCodeIntl/);
  assert.match(targetSource, /codeBuddyExplicitBinaryMatches\(profile, binary\)/);
  assert.doesNotMatch(targetSource, /codeBuddyBinaryMatches/);

  const explicitStart = native.indexOf('func codeBuddyExplicitBinaryMatches(');
  const explicitEnd = native.indexOf('\nfunc workBuddyImage(', explicitStart);
  const explicitSource = native.slice(explicitStart, explicitEnd);
  assert.match(explicitSource, /profile == profileCodeCN[\s\S]*"CodeBuddy CN\.exe"/);
  assert.match(explicitSource, /return codeBuddyBinaryMatches\(profile, binary\)/);

  const matchStart = native.indexOf('func matchingWorkBuddyProcessesForTarget(');
  const matchEnd = native.indexOf('\nfunc matchingWorkBuddyProcesses(', matchStart);
  const matchSource = native.slice(matchStart, matchEnd);
  assert.match(matchSource, /target\.Binary != "" \|\| codeBuddyBinaryMatches\(profile, record\.Path\)/);
});

test('native lifecycle matching keeps WorkBuddy CN separate from CodeBuddy CN', () => {
  const native = read('scripts/windows-native/main.go');
  const start = native.indexOf('func workBuddyImageNames(');
  const end = native.indexOf('\nfunc processNamesForBinary(', start);
  assert.ok(start >= 0 && end > start);
  const source = native.slice(start, end);
  assert.match(source, /if profile == profileCodeCN \{\s*return \[\]string\{"WorkBuddy Code CN\.exe", "CodeBuddy CN\.exe", "CodeBuddy\.exe"\}/);
  assert.match(source, /if profile == profileCodeIntl \{\s*return \[\]string\{"WorkBuddy Code\.exe", "CodeBuddy\.exe"\}/);
  assert.match(source, /if profile == profileAI \{\s*return \[\]string\{"WorkBuddyAI\.exe"\}/);
  assert.match(source, /if profile == profileCN \{\s*return \[\]string\{"WorkBuddy\.exe"\}/);
  assert.match(source, /return \[\]string\{"WorkBuddy\.exe"\}/);
});

test('installer recognizes versioned official -app.exe candidates', () => {
  const installer = read('scripts/win/workdaddy.iss');
  assert.match(installer, /WorkBuddy-app\.exe/);
  assert.match(installer, /WorkBuddyAI-app\.exe/);
  const start = installer.indexOf('function ClientExecutableNameAt');
  const end = installer.indexOf('\nfunction ', start + 1);
  const block = installer.slice(start, end);
  assert.match(block, /'WorkBuddy-app\.exe'/);
  assert.match(block, /'WorkBuddyAI-app\.exe'/);
  assert.match(block, /'WorkBuddy Code CN\.exe'/);
  assert.match(block, /'WorkBuddy Code\.exe'/);
});

test('WorkBuddy Code 5.1 renamed executables stay accepted across installer and runtime', () => {
  const installer = read('scripts/win/workdaddy.iss');
  const launcher = read('scripts/win-launcher.js');
  const daemon = read('scripts/daemon.js');
  const native = read('scripts/windows-native/main.go');
  assert.match(installer, /function ClientExecutableNameCount\(\): Integer/);
  assert.match(installer, /procedure ConsiderClientDirectory\(/);
  assert.match(installer, /Programs\\WorkBuddy Code CN/);
  assert.match(installer, /Programs\\WorkBuddy Code'/);
  assert.match(launcher, /'WorkBuddy Code CN', 'WorkBuddy Code CN\.exe'/);
  assert.match(launcher, /'CodeBuddy CN', 'WorkBuddy Code CN\.exe'/);
  assert.match(daemon, /'WorkBuddy Code CN', 'WorkBuddy Code CN\.exe'/);
  assert.match(native, /"WorkBuddy Code CN\.exe"/);
  assert.match(native, /"WorkBuddy Code\.exe"/);
});

test('JS process boundary allows official versioned -app.exe process names', () => {
  const { filterVerifiedWindowsProcesses } = require('../scripts/windows-process-boundary.js');
  for (const [profileExe, processName] of [
    ['C:\\Apps\\WorkBuddy\\versions\\5.13.1\\WorkBuddy-app.exe', 'WorkBuddy-app.exe'],
    ['C:\\Apps\\WorkBuddyAI\\versions\\5.13.1\\WorkBuddyAI-app.exe', 'WorkBuddyAI-app.exe'],
    ['C:\\Apps\\WorkBuddy Code CN\\WorkBuddy Code CN.exe', 'WorkBuddy Code CN.exe'],
    ['C:\\Apps\\WorkBuddy Code\\WorkBuddy Code.exe', 'WorkBuddy Code.exe'],
    ['C:\\Apps\\CodeBuddy CN\\CodeBuddy CN.exe', 'CodeBuddy CN.exe'],
  ]) {
    const process = {
      ProcessId: 910,
      Name: processName,
      ExecutablePath: profileExe,
      CommandLine: profileExe,
      Owner: 'DESKTOP\\alice',
      OwnerIsCurrent: true,
    };
    const verified = filterVerifiedWindowsProcesses(profileExe, [process], (value) => path.win32.normalize(value));
    assert.equal(verified.length, 1);
    assert.equal(verified[0].Name, processName);
  }
});

test('native helper resolves versioned official WorkBuddy and matches its install root', () => {
  const source = read('scripts/windows-native/main.go');
  assert.match(source, /func officialWorkBuddyInstallRoot\(/);
  assert.match(source, /func resolveOfficialWorkBuddyBinary\(/);
  assert.match(source, /func isVersionedOfficialWorkBuddyBinary\(/);
  assert.match(source, /WorkBuddy-app\.exe/);
  assert.match(source, /WorkBuddyAI-app\.exe/);

  const configuredStart = source.indexOf('func configuredTarget(');
  const configuredEnd = source.indexOf('\nfunc codeBuddyFileNameMatches(', configuredStart);
  assert.ok(configuredStart >= 0 && configuredEnd > configuredStart);
  const configured = source.slice(configuredStart, configuredEnd);
  assert.match(configured, /resolveOfficialWorkBuddyBinary\(profile, target\.Binary\)/);
  assert.match(configured, /target\.ProcessNames = \[\]string\{filepath\.Base\(resolved\)\}/);

  const forBinaryStart = source.indexOf('func targetForBinary(');
  const forBinaryEnd = source.indexOf('\nfunc enumerateProcesses(', forBinaryStart);
  assert.ok(forBinaryStart >= 0 && forBinaryEnd > forBinaryStart);
  const forBinary = source.slice(forBinaryStart, forBinaryEnd);
  assert.match(forBinary, /resolveOfficialWorkBuddyBinary\(profile, binary\)/);
  assert.match(forBinary, /ClientType: "official"/);

  const matchStart = source.indexOf('func matchingWorkBuddyProcessesForTarget(');
  const matchEnd = source.indexOf('\nfunc matchingWorkBuddyProcesses(', matchStart);
  const match = source.slice(matchStart, matchEnd);
  assert.match(match, /officialRoot = officialWorkBuddyInstallRoot\(profile, effective\)/);
  assert.match(match, /samePath\(processRoot, officialRoot\)/);
  assert.match(match, /expectedNames = \[\]string\{officialWorkBuddyAppName\(profile\)\}/);
});

test('WorkDaddy Code installer rejects a wrong executable before native process inspection', () => {
  const installer = read('scripts/win/workdaddy.iss');
  assert.match(installer, /function SelectedClientFile\(const Candidate: String\): Boolean/);
  assert.match(installer, /Pos\('codebuddy', Lowercase\('\{#ProfileId\}'\)\) = 1/);
  assert.match(installer, /function ClientExecutableNameMatches\(const Candidate: String\): Boolean/);
  assert.match(installer, /ClientExecutableNameMatches\(Candidate\)/);
  assert.match(installer, /Result := SelectedClientFile\(SelectedWorkBuddyPath\)/);
  assert.match(installer, /if ResultCode = 20 then[\s\S]*所选路径不适用于当前安装包/);
});

test('Windows update runs apply-update.ps1 through the detached wscript helper', () => {
  const daemon = read('scripts/daemon.js');
  const inject = read('scripts/inject.js');
  const windowsBranchStart = daemon.indexOf('if (IS_WIN) {', daemon.indexOf('function applyUpdateOnce()'));
  const macBranchStart = daemon.indexOf("const scriptPath = path.join(__dirname, 'apply-update.sh')", windowsBranchStart);
  const windowsBranch = daemon.slice(windowsBranchStart, macBranchStart);

  assert.match(windowsBranch, /launchWindowsUpdate\(/);
  assert.match(windowsBranch, /resolveApplyUpdateVbs\(/);
  assert.match(windowsBranch, /script-started/);
  assert.doesNotMatch(windowsBranch, /launchWindowsInstaller|installer-opened|Stop-WorkBuddyForUpdate/i);
  assert.match(inject, /st === 'idle' && s\.downloaded[\s\S]*fireApply\(\)/);
  assert.match(inject, /st === 'installing'[\s\S]*fireApply\(\)/);
  assert.doesNotMatch(inject, /openWindowsInstallerAfterDownload|showWindowsInstallerReady/);
});

test('Windows update deduplicates apply requests and records the helper pid', () => {
  const daemon = read('scripts/daemon.js');
  const applyStart = daemon.indexOf('function applyUpdate()');
  const applyEnd = daemon.indexOf('\n  const scriptPath = path.join(__dirname, \'apply-update.sh\')', applyStart);
  const applyBlock = daemon.slice(applyStart, applyEnd);
  assert.match(applyBlock, /updateApplyPromise/);
  assert.match(applyBlock, /launchWindowsUpdate\(/);
  assert.match(applyBlock, /attempt\.scriptPid = child\.pid/);
  assert.match(applyBlock, /apply-script-spawned/);
});

test('Windows update helper launches wscript detached with the update arguments', async () => {
  let call = null;
  let unreferenced = false;
  const fakeSpawn = (file, args, options) => {
    call = { file, args, options };
    const child = new EventEmitter();
    child.pid = 424242;
    child.unref = () => { unreferenced = true; };
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  const options = {
    vbsPath: 'C:\\Apps\\WorkDaddy\\scripts\\apply-update.vbs',
    scriptPath: 'C:\\Apps\\WorkDaddy\\scripts\\apply-update.ps1',
    packagePath: 'C:\\Users\\Gray\\AppData\\Roaming\\WorkDaddy\\update\\WorkDaddy-1.9.1.exe',
    appDir: 'C:\\Users\\Gray\\AppData\\Local\\Programs\\WorkDaddy',
    port: 47832,
    logPath: 'C:\\Users\\Gray\\AppData\\Roaming\\WorkDaddy\\update\\apply.log',
    attemptId: 'attempt-1',
    profile: 'workbuddy-cn',
  };
  const child = launchWindowsUpdate(options, fakeSpawn);
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
  assert.deepEqual(call, {
    file: 'wscript.exe',
    args: [
      '//nologo',
      options.vbsPath,
      options.scriptPath,
      options.packagePath,
      options.appDir,
      '47832',
      options.logPath,
      options.attemptId,
      options.profile,
    ],
    options: { detached: true, stdio: 'ignore', windowsHide: true },
  });
  assert.equal(unreferenced, true);
  assert.throws(() => launchWindowsUpdate({ ...options, packagePath: 'C:\\Updates\\legacy.txt' }, fakeSpawn), /Setup\.exe/);
  assert.throws(() => launchWindowsUpdate({ ...options, profile: 'workbuddy cn' }, fakeSpawn), /profile/);
});

test('macOS update still uses the existing apply-update shell script', () => {
  const daemon = read('scripts/daemon.js');
  const applyStart = daemon.indexOf('function applyUpdate()');
  const branch = daemon.slice(applyStart, daemon.indexOf('// ================', applyStart));
  assert.match(branch, /apply-update\.sh/);
  assert.match(branch, /extractAppFromDmg/);
  assert.match(branch, /spawn\('bash'/);
});

test('Windows startup EPERM category and error dialog release the single-instance mutex', () => {
  const source = read('scripts/windows-native/main.go');
  assert.match(source, /exitChildSpawnBlocked\s*=\s*16/);
  assert.match(source, /case exitChildSpawnBlocked:[\s\S]*安全软件/);
  assert.match(source, /func resolveInstallDir\(/);
  assert.match(source, /func resolveInstallPath\(/);
  const runStart = source.indexOf('func runNodeLauncher(');
  const runEnd = source.indexOf('\nfunc helperMain(', runStart);
  assert.ok(runStart >= 0 && runEnd > runStart);
  const run = source.slice(runStart, runEnd);
  assert.match(run, /func runNodeLauncher\(appDir, profile string, releaseMutex func\(\)\) int/);
  assert.doesNotMatch(run, /filepath\.Join\(appDir,/);
  assert.match(run, /resolveInstallPath\(installDir, "scripts", "runtime", "node", "node\.exe"\)/);
  assert.match(run, /resolveInstallPath\(installDir, "scripts", "win-launcher\.js"\)/);
  assert.match(run, /cmd\.Dir = scriptsDir/);
  const errorDialog = run.indexOf('startupFailureMessage(code)');
  const releaseBefore = run.lastIndexOf('release()', errorDialog);
  assert.ok(releaseBefore > 0, 'must release the launcher mutex before showing the error dialog');
  const main = source.slice(source.indexOf('func main()'));
  assert.doesNotMatch(main, /defer syscall\.CloseHandle\(mutex\)/);
  assert.match(main, /runNodeLauncher\(appDir, profile, releaseMutex\)/);
  assert.match(main, /releaseMutex\(\)/);
  assert.match(source, /--running-workbuddy-exe/);
  assert.match(source, /--keep-awake/);
  assert.match(source, /SetThreadExecutionState/);
  const lib = read('scripts/lib.js');
  const runningStart = lib.indexOf('function wdCompatRunningExe()');
  const runningEnd = lib.indexOf('\nfunction wdCompatWindowsExeCandidates', runningStart);
  const running = lib.slice(runningStart, runningEnd);
  assert.ok(running.indexOf('--running-workbuddy-exe') > 0);
  assert.ok(running.indexOf('--running-workbuddy-exe') < running.indexOf("execFileSync('powershell.exe'"));
});

test('native helper keeps WorkBuddy CN and AI process detection isolated', () => {
  const source = read('scripts/windows-native/main.go');
  const launcher = read('scripts/win-launcher.js');
  assert.match(source, /workbuddy-cn[\s\S]*WorkBuddy\.exe/);
  assert.match(source, /workbuddy-ai[\s\S]*WorkBuddyAI\.exe/);
  assert.match(source, /QueryFullProcessImageNameW/);
  assert.match(source, /func terminateWorkBuddy\(profile string\)/);
  assert.match(source, /uniqueRunningWorkBuddyPath/);
  assert.match(source, /terminateExactProcess\(int\(match\.PID\), expectedPath, "WorkBuddy"\)/);
  assert.match(source, /lifecycle stop requires standard user privilege/);
  assert.match(launcher, /path\.join\(programFiles, 'WorkBuddy', 'WorkBuddy\.exe'\)/);
  assert.match(launcher, /path\.join\(programFilesX86, 'WorkBuddy', 'WorkBuddy\.exe'\)/);
});

test('native lifecycle cleanup accepts a PID that exits during exact inspection', () => {
  const source = read('scripts/windows-native/main.go');
  const missingPath = source.indexOf('if actual == ""');
  const exitedCheck = source.indexOf('procWaitForSingleObject.Call(uintptr(handle), 2000)', missingPath);
  const mismatch = source.indexOf('return false, exitIdentityMismatch', missingPath);
  assert.ok(missingPath >= 0 && exitedCheck > missingPath && mismatch > exitedCheck);
  assert.match(source.slice(exitedCheck, mismatch), /waitResult == waitObject0[\s\S]*return false, 0, nil/);
});

test('native lifecycle cleanup clears an access-denied PID that is absent from the process snapshot', () => {
  const source = read('scripts/windows-native/main.go');
  const inspectStart = source.indexOf('func inspectExactProcess(');
  const inspectEnd = source.indexOf('\nfunc terminateExactProcess(', inspectStart);
  assert.ok(inspectStart >= 0 && inspectEnd > inspectStart);
  const inspect = source.slice(inspectStart, inspectEnd);
  const denied = inspect.indexOf('errors.Is(err, syscall.ERROR_ACCESS_DENIED)');
  const snapshot = inspect.indexOf('enumerateProcesses()', denied);
  const absent = inspect.indexOf('if !present', snapshot);
  const deniedResult = inspect.indexOf('return false, exitAccessDenied', absent);
  assert.ok(denied >= 0, 'access-denied inspection must stay fail-closed');
  assert.ok(snapshot > denied, 'access-denied inspection must refresh the process snapshot');
  assert.ok(absent > snapshot && deniedResult > absent, 'absent PIDs must be treated as stale while uncertain identities remain fail-closed');
  assert.match(inspect.slice(snapshot, deniedResult), /record\.PID == uint32\(pid\)[\s\S]*if !present[\s\S]*return false, 0, nil/);
  assert.match(inspect.slice(snapshot, deniedResult), /processNameDiffers\(record\.Name, expectedPath\)[\s\S]*return false, 0, nil/);
  assert.match(inspect, /if !samePath\(actual, expectedPath\)[\s\S]*processNameDiffers\(filepath\.Base\(actual\), expectedPath\)[\s\S]*return false, 0, nil/);
});

test('elevated lifecycle cleanup inspects exact state before refusing active termination', () => {
  const source = read('scripts/windows-native/main.go');
  const stopStart = source.indexOf('func stopLifecycle(');
  const stopEnd = source.indexOf('\nfunc appendLog(', stopStart);
  assert.ok(stopStart >= 0 && stopEnd > stopStart);
  const stop = source.slice(stopStart, stopEnd);
  assert.match(stop, /inspectExactProcess\(/);
  assert.match(stop, /elevated[\s\S]*active[\s\S]*exitAccessDenied/);
  assert.match(stop, /os\.Remove\(candidate\.path\)/);
  const helperStart = source.indexOf('if hasArgument("--stop-lifecycle")');
  const helperEnd = source.indexOf('\n\tif hasArgument("--self-test")', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  assert.match(source.slice(helperStart, helperEnd), /stopLifecycle\(profile, targetApp, elevated\)/);
  assert.doesNotMatch(source.slice(helperStart, helperEnd), /if elevated \{[\s\S]*return true, exitAccessDenied/);
});

test('native lifecycle can recover a missing watchdog PID only from a unique daemon parent', () => {
  const source = read('scripts/windows-native/main.go');
  assert.match(source, /ParentPID\s+uint32/);
  assert.match(source, /ParentPID:\s*entry\.ParentProcessID/);
  assert.match(source, /func recoverWatchdogPID\(/);
  assert.match(source, /daemonPID\s*int/);
  assert.match(source, /len\(candidates\) != 1/);
  assert.match(source, /candidate\.Path/);
  const stopStart = source.indexOf('func stopLifecycle(');
  const stopEnd = source.indexOf('\nfunc appendLog(', stopStart);
  assert.ok(stopStart >= 0 && stopEnd > stopStart);
  const stop = source.slice(stopStart, stopEnd);
  assert.match(stop, /recoverWatchdogPID\(/);
  assert.match(stop, /readLockPID\(/);
  assert.match(stop, /watchdog\.pid[\s\S]*无法证明当前 daemon 的唯一 watchdog[\s\S]*return exitIdentityMismatch/);
});

test('native lifecycle can stop a verified same-profile portable daemon during install', () => {
  const source = read('scripts/windows-native/main.go');
  assert.match(source, /func authenticatedDaemonStatus\(profile string\)/);
  assert.match(source, /status\.Profile\.ID != profile/);
  assert.match(source, /status\.DataDir/);
  assert.match(source, /listenerPID != status\.PID/);
  assert.match(source, /func adoptVerifiedLifecycleNode\(/);
  assert.match(source, /statusNode := filepath\.Join\(status\.AppDir, "scripts", "runtime", "node", "node\.exe"\)/);
  const stopStart = source.indexOf('func stopLifecycle(');
  const stopEnd = source.indexOf('\nfunc appendLog(', stopStart);
  assert.ok(stopStart >= 0 && stopEnd > stopStart);
  assert.match(source.slice(stopStart, stopEnd), /adoptVerifiedLifecycleNode\(profile, appDir, daemonPID, watchdogPID\)/);
});

test('installer lifecycle cleanup releases only the exact installed native launcher', () => {
  const source = read('scripts/windows-native/main.go');
  const stopStart = source.indexOf('func stopInstalledLauncher(');
  const stopEnd = source.indexOf('\nfunc uniqueRunningWorkBuddyPath(', stopStart);
  assert.ok(stopStart >= 0 && stopEnd > stopStart);
  const stop = source.slice(stopStart, stopEnd);
  assert.match(stop, /filepath\.Join\(appDir, "WorkDaddyLauncher\.exe"\)/);
  assert.match(stop, /enumerateProcesses\(\)/);
  assert.match(stop, /record\.PID == uint32\(os\.Getpid\(\)\)[\s\S]*continue/);
  assert.match(stop, /samePath\(record\.Path, expectedLauncher\)/);
  assert.match(stop, /len\(matches\) > 1[\s\S]*exitIdentityMismatch/);
  assert.match(stop, /terminateExactProcess\(int\(matches\[0\]\.PID\), expectedLauncher, "launcher"\)/);
});

test('native startup retains portable and registered WorkBuddy discovery without CIM', () => {
  const launcher = read('scripts/win-launcher.js');
  const nativeFinderStart = launcher.indexOf('function findWorkBuddyNative()');
  const nativeFinderEnd = launcher.indexOf('\nfunction nativeDaemonStatusMatches', nativeFinderStart);
  assert.ok(nativeFinderStart >= 0 && nativeFinderEnd > nativeFinderStart);
  const nativeFinder = launcher.slice(nativeFinderStart, nativeFinderEnd);
  assert.match(nativeFinder, /--list-workbuddy/);
  assert.match(nativeFinder, /WBSWITCH_WORKBUDDY_DIR/);
  assert.match(nativeFinder, /App Paths/);
  assert.match(nativeFinder, /CurrentVersion\\\\Uninstall/);
  assert.match(nativeFinder, /Get-ChildItem[\s\S]*-Depth 5/);
  assert.doesNotMatch(nativeFinder, /Get-CimInstance/);
  assert.ok(nativeFinder.indexOf('explicitMatch = validatePending()') > 0);
  assert.ok(nativeFinder.indexOf('explicitMatch = validatePending()') < nativeFinder.indexOf('App Paths'));
});

test('native discovery validates explicit candidates before invoking PowerShell', () => {
  const launcher = read('scripts/win-launcher.js');
  const start = launcher.indexOf('function findWorkBuddyNative()');
  const end = launcher.indexOf('\nfunction nativeDaemonStatusMatches', start);
  const fn = launcher.slice(start, end);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-discovery-'));
  try {
    const binary = path.join(root, 'WorkBuddy.exe');
    const run = (withBinary) => {
      if (withBinary) fs.writeFileSync(binary, 'fixture'); else { try { fs.unlinkSync(binary); } catch (_) {} }
      const calls = [];
      const context = {
        fs, path, log: () => {},
        process: { env: { LOCALAPPDATA: root, ProgramFiles: '', 'ProgramFiles(x86)': '', APPDATA: '' } },
        PROFILE: { id: 'workbuddy-cn', kind: 'workbuddy', appPath: binary, customTarget: false, configuredTarget: false },
        PROFILE_BINARY_NAMES: new Set(['workbuddy.exe']),
        runNativeHelper: () => ({ status: 0, stdout: '[]' }),
        sameWindowsPath: (a, b) => path.win32.resolve(a).toLowerCase() === path.win32.resolve(b).toLowerCase(),
        isCodeBuddyBinary: () => true,
        officialInstallRoot: () => '',
        sameOfficialInstallRootPath: () => false,
        powershellLiteral: value => "'" + String(value).replace(/'/g, "''") + "'",
        bestEffortPowerShellLines: (command, label) => { calls.push(label); return []; },
        nativeDiscoveryState: null,
      };
      vm.runInNewContext(fn + '\nthis.findWorkBuddyNative = findWorkBuddyNative;', context);
      const found = context.findWorkBuddyNative();
      return { found, calls, summary: context.nativeDiscoveryState };
    };
    const hit = run(true);
    assert.ok(hit.found && hit.found.toLowerCase().endsWith('workbuddy.exe'));
    assert.deepEqual(hit.calls, [], 'valid explicit candidate must skip PowerShell discovery');
    assert.equal(hit.summary.selectedSource, 'explicit');
    const miss = run(false);
    assert.equal(miss.found, null);
    assert.ok(miss.calls.includes('App Paths'));
    assert.ok(miss.calls.includes('安装目录扫描'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('PowerShell discovery preserves non-ASCII installation paths', { skip: process.platform !== 'win32' }, () => {
  const expected = 'D:\\沃克巴迪\\WorkBuddyAI\\WorkBuddyAI.exe';
  assert.deepEqual(strictPowerShellLines(`Write-Output '${expected}'`), [expected]);
});

test('native upgrade stops a managed-Node lifecycle only through the verified JS boundary', () => {
  const launcher = read('scripts/win-launcher.js');
  assert.match(launcher, /async function stopVerifiedLegacyManagedLifecycle\(bundledNode\)/);
  const cleanupStart = launcher.indexOf('async function stopVerifiedLegacyManagedLifecycle(bundledNode)');
  const cleanupEnd = launcher.indexOf('\nfunction nativeDaemonStatusMatches', cleanupStart);
  const cleanup = launcher.slice(cleanupStart, cleanupEnd);
  assert.match(cleanup, /findNode\(\)/);
  assert.match(cleanup, /sameWindowsPath\(legacyNode, bundledNode\)/);
  assert.match(cleanup, /await stopDaemonByPort\(legacyNode\)/);
  assert.doesNotMatch(cleanup, /taskkill|terminateExactNode/);
  const ensureStart = launcher.indexOf('async function ensureDaemonNative(nodeBin)');
  const ensureEnd = launcher.indexOf('\nasync function waitForWorkBuddyCdpNative', ensureStart);
  const ensure = launcher.slice(ensureStart, ensureEnd);
  assert.ok(
    ensure.indexOf('stopVerifiedLegacyManagedLifecycle(nodeBin)') < ensure.indexOf('stopNativeLifecycle()'),
    'verified legacy cleanup must run before the bundled-node-only native helper'
  );
});

test('native startup failures keep local diagnostics without remote reporting', () => {
  const launcher = read('scripts/win-launcher.js');
  const nativeMainStart = launcher.indexOf('async function nativeStartupMain()');
  const nativeMainEnd = launcher.indexOf('\n// ---------- legacy script entry', nativeMainStart);
  const nativeMain = launcher.slice(nativeMainStart, nativeMainEnd);
  assert.doesNotMatch(nativeMain, /captureMessage\('未找到 WorkBuddy\.exe'/);
  assert.doesNotMatch(launcher, /error\.sentryStage/);
  assert.doesNotMatch(launcher, /error\.sentryExtra/);
  assert.doesNotMatch(launcher, /sentry-report/);
});

test('native startup precisely restarts a verified WorkBuddy without CDP', () => {
  const launcher = read('scripts/win-launcher.js');
  const stopStart = launcher.indexOf('function stopNativeWorkBuddy()');
  const stopEnd = launcher.indexOf('\nfunction ', stopStart + 1);
  assert.ok(stopStart >= 0 && stopEnd > stopStart);
  const stop = launcher.slice(stopStart, stopEnd);
  assert.match(stop, /--terminate-workbuddy/);
  assert.match(stop, /--profile[\s\S]*PROFILE\.id/);
  assert.match(stop, /result\.status !== 0[\s\S]*error\.exitCode = result\.status[\s\S]*throw error/);

  const nativeMainStart = launcher.indexOf('async function nativeStartupMain()');
  const nativeMainEnd = launcher.indexOf('\n// ---------- legacy script entry', nativeMainStart);
  const nativeMain = launcher.slice(nativeMainStart, nativeMainEnd);
  assert.match(nativeMain, /nativeWorkBuddyRunning\(\)[\s\S]*stopNativeWorkBuddy\(\)[\s\S]*waitForWorkBuddyCdpNative/);
  assert.doesNotMatch(nativeMain, /return 10/);
});

test('native WorkBuddy restart preserves helper diagnostics for permission failures', () => {
  const launcher = read('scripts/win-launcher.js');
  const start = launcher.indexOf('function stopNativeWorkBuddy()');
  const end = launcher.indexOf('\nfunction ', start + 1);
  assert.ok(start >= 0 && end > start);
  const stop = launcher.slice(start, end);
  assert.match(stop, /result\.stderr/);
  assert.match(stop, /无法精确重启当前 WorkBuddy[\s\S]*detail/);
});

test('native CDP startup detects failed child launches instead of waiting for the full timeout', () => {
  assert.equal(nativeLaunchFailed(null), false);
  assert.equal(nativeLaunchFailed({ errorCode: null, exitCode: null }), false);
  assert.equal(nativeLaunchFailed({ errorCode: null, exitCode: 0 }), false);
  assert.equal(nativeLaunchFailed({ errorCode: 'ENOENT', exitCode: null }), true);
  assert.equal(nativeLaunchFailed({ errorCode: null, exitCode: 9 }), true);

  const launcher = read('scripts/win-launcher.js');
  const waitStart = launcher.indexOf('async function waitForWorkBuddyCdpNative(binary)');
  const waitEnd = launcher.indexOf('\nasync function nativeStartupMain()', waitStart);
  const wait = launcher.slice(waitStart, waitEnd);
  assert.match(wait, /nativeLaunchFailed\(nativeLaunchState\)/);
  assert.match(wait, /error\.exitCode = 14/);
  assert.match(wait, /stopNativeWorkBuddy\(\)[\s\S]*start\(\)/);
});

test('denied elevated lifecycle is preserved after an authenticated status proof', () => {
  const source = read('scripts/windows-native/main.go');
  assert.match(source, /exitPreserveLifecycle\s*=\s*13/);
  assert.match(source, /func authenticatedElevatedDaemonStatus\(profile string\)/);
  assert.match(source, /\.api-token/);
  assert.match(source, /len\(token\) != 64/);
  assert.match(source, /api\/status/);
  assert.match(source, /X-WorkDaddy-Token/);
  assert.match(source, /privil[e]ge\s*!=\s*"elevated"|Privilege\s*!=\s*"elevated"/);
  assert.match(source, /status\.Profile\.ID != profile/);
  assert.match(source, /listenerPidOnPort\(port\)/);
  assert.match(source, /netstat/);

  const helperStart = source.indexOf('if hasArgument("--stop-lifecycle")');
  const helperEnd = source.indexOf('\n\tif hasArgument("--self-test")', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const block = source.slice(helperStart, helperEnd);
  assert.match(block, /code == exitAccessDenied && !elevated/);
  assert.match(block, /authenticatedElevatedDaemonStatus\(profile\)/);
  assert.match(block, /exitPreserveLifecycle/);
  assert.doesNotMatch(block, /if elevated \{[\s\S]*return true, exitAccessDenied/);
});

test('installer continues with a preserved lifecycle instead of blocking', () => {
  const installer = read('scripts/win/workdaddy.iss');
  assert.match(installer, /PreserveExistingLifecycle: Boolean/);
  assert.match(installer, /function ShouldReplaceRuntime/);
  assert.match(installer, /Result := not PreserveExistingLifecycle/);
  assert.match(installer, /Check: ShouldReplaceRuntime/);
  assert.match(installer, /if ResultCode = 13 then[\s\S]*PreserveExistingLifecycle := True/);
});
