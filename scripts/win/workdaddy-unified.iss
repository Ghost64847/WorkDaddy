; WorkDaddy Unified（独立版）Windows 安装器。
; 与分立版 workdaddy.iss 不同：独立版入口是总控 manager（无 per-profile 原生启动器），
; 安装时写入 <APPDATA>\WorkDaddy\installation-mode.json = unified，拒绝与分立版并存，
; 卸载只移除程序与形态标记，绝不删除账号/会话数据（共享数据根保留）。

#ifndef AppVersion
  #error AppVersion must be supplied by build-win-installer.ps1
#endif
#ifndef ProductName
  #error ProductName must be supplied by build-win-installer.ps1
#endif
#ifndef PackageName
  #error PackageName must be supplied by build-win-installer.ps1
#endif
#ifndef AppGuid
  #error AppGuid must be supplied by build-win-installer.ps1
#endif
#ifndef StageRoot
  #error StageRoot must be supplied by build-win-installer.ps1
#endif
#ifndef OutputDir
  #error OutputDir must be supplied by build-win-installer.ps1
#endif
#ifndef StartDescription
  #error StartDescription must be supplied by build-win-installer.ps1
#endif

#define AppUrl "https://github.com/Ghost64847/WorkDaddy"

[Setup]
AppId={#AppGuid}
AppName={#ProductName}
AppVersion={#AppVersion}
AppVerName={#ProductName} {#AppVersion}
AppPublisher={#ProductName} 团队
AppPublisherURL={#AppUrl}
AppSupportURL={#AppUrl}
AppUpdatesURL=https://github.com/Ghost64847/WorkDaddy/releases
DefaultDirName={localappdata}\Programs\{#ProductName}
DefaultGroupName={#ProductName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
WizardStyle=modern
Compression=lzma2/ultra64
SolidCompression=yes
OutputDir={#OutputDir}
OutputBaseFilename={#PackageName}-Setup-{#AppVersion}
SetupLogging=yes
CloseApplications=no
RestartApplications=no
RestartIfNeededByRun=no
MinVersion=10.0
UninstallDisplayName={#ProductName} {#AppVersion}

[Languages]
Name: "chinesesimplified"; MessagesFile: "ChineseSimplified.isl"

[Files]
Source: "{#StageRoot}\Start-WorkDaddy.cmd"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageRoot}\Stop-WorkDaddy.cmd"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageRoot}\scripts\*"; DestDir: "{app}\scripts"; Excludes: "runtime\node\*"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#StageRoot}\scripts\runtime\node\*"; DestDir: "{app}\scripts\runtime\node"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{#ProductName}"; Filename: "{app}\Start-WorkDaddy.cmd"; WorkingDir: "{app}"; IconFilename: "{app}\scripts\WorkDaddy.ico"
Name: "{userdesktop}\{#ProductName}"; Filename: "{app}\Start-WorkDaddy.cmd"; WorkingDir: "{app}"; IconFilename: "{app}\scripts\WorkDaddy.ico"

[Run]
Filename: "{app}\Start-WorkDaddy.cmd"; Description: "{#StartDescription}"; WorkingDir: "{app}"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "{app}\Stop-WorkDaddy.cmd"; WorkingDir: "{app}"; Flags: runhidden waituntilterminated; RunOnceId: "StopUnifiedManager"

[UninstallDelete]
Type: filesandordirs; Name: "{app}"

[Code]
function MarkerPath(): String;
begin
  Result := ExpandConstant('{userappdata}\WorkDaddy\installation-mode.json');
end;

function FileContains(const FileName, Needle: String): Boolean;
var
  Text: AnsiString;
begin
  Result := False;
  if LoadStringFromFile(FileName, Text) then
    Result := Pos(Needle, String(Text)) > 0;
end;

function SplitAppDirExists(): Boolean;
var
  Base: String;
begin
  Base := ExpandConstant('{localappdata}\Programs\');
  Result := DirExists(Base + 'WorkDaddy') or DirExists(Base + 'WorkDaddy AI') or
    DirExists(Base + 'WorkDaddy Code CN') or DirExists(Base + 'WorkDaddy Code');
end;

function InitializeSetup(): Boolean;
begin
  Result := True;
  if FileContains(MarkerPath(), '"mode": "split"') or FileContains(MarkerPath(), '"mode":"split"') then begin
    MsgBox('检测到已安装分立版 WorkDaddy（形态标记为 split）。独立版与分立版不能并存，请先卸载分立版后再安装独立版。', mbError, MB_OK);
    Result := False;
    Exit;
  end;
  if SplitAppDirExists() then begin
    MsgBox('检测到已安装分立版 WorkDaddy（Programs 目录存在）。独立版与分立版不能并存，请先卸载分立版后再安装独立版。', mbError, MB_OK);
    Result := False;
    Exit;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
  StopCmd: String;
begin
  Result := '';
  NeedsRestart := False;
  StopCmd := ExpandConstant('{app}\Stop-WorkDaddy.cmd');
  if FileExists(StopCmd) then
    Exec(StopCmd, '', ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Marker: String;
  InstallPath: String;
  Content: String;
begin
  if CurStep = ssPostInstall then begin
    Marker := MarkerPath();
    ForceDirectories(ExtractFileDir(Marker));
    InstallPath := ExpandConstant('{app}');
    StringChangeEx(InstallPath, '\', '\\', True);
    Content := '{"mode": "unified", "version": "' + '{#AppVersion}' + '", "installPath": "' + InstallPath + '"}';
    SaveStringToFile(Marker, Content, False);
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usPostUninstall then begin
    if FileContains(MarkerPath(), '"mode": "unified"') then
      DeleteFile(MarkerPath());
  end;
end;
