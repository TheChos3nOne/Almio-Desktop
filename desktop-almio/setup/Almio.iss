#ifndef MyAppVersion
  #define MyAppVersion "1.0.1"
#endif

#define MyAppName "Almio"
#define MyAppExeName "Almio.exe"
#define MyAppPublisher "Almio"
#define MyAppURL "https://github.com/TheChos3nOne/Almio-Desktop"

[Setup]
AppId={{7B4E2D91-4A18-4C3F-9E62-8D1A5F3B2041}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}/issues
AppUpdatesURL={#MyAppURL}/releases
DefaultDirName={autopf}\{#MyAppName}
DefaultGroupName={#MyAppName}
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
SetupMutex=AlmioDesktopSetupMutex,Global\AlmioDesktopSetupMutex
OutputDir=..\dist
OutputBaseFilename=Almio-Desktop-Setup-v{#MyAppVersion}-win-x64
SetupIconFile={#SourcePath}..\images\almio.ico
UninstallDisplayIcon={app}\{#MyAppExeName},0
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
DisableProgramGroupPage=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "runapp"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "{#SourcePath}..\dist\Almio\*"; DestDir: "{app}"; Excludes: "Create-Desktop-Shortcut.ps1"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"; Flags: nowait postinstall; Tasks: runapp
