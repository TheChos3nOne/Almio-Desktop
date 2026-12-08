param(
    [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$workspaceRoot = Split-Path -Parent $root
$webBuildDir = Join-Path $workspaceRoot 'stremio-web\build'
$distRoot = Join-Path $root 'dist'
$stageDir = Join-Path $distRoot 'Almio'
$webuiDest = Join-Path $stageDir 'webui'
$zipPath = Join-Path $distRoot 'Almio-Desktop-win-x64.zip'
$releaseExe = Join-Path $root 'target\x86_64-pc-windows-msvc\release\Almio.exe'
$cargoTomlPath = Join-Path $root 'Cargo.toml'
$issPath = Join-Path $root 'setup\Almio.iss'

$appVersion = '1.0.1'
if (Test-Path $cargoTomlPath) {
    $verLine = Select-String -Path $cargoTomlPath -Pattern '^\s*version\s*=\s*"([^"]+)"' | Select-Object -First 1
    if ($verLine) {
        $appVersion = $verLine.Matches[0].Groups[1].Value
    }
}
$setupExePath = Join-Path $distRoot "Almio-Desktop-Setup-v$appVersion-win-x64.exe"

function Import-VsDevEnv {
    $hasRc = Get-Command rc.exe -ErrorAction SilentlyContinue
    $hasLink = Get-Command link.exe -ErrorAction SilentlyContinue
    if ($hasRc -and $hasLink) {
        return
    }

    $candidates = @(
        'C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat',
        'C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat',
        'C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\VC\Auxiliary\Build\vcvars64.bat'
    )
    $vcvars = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
    if (-not $vcvars) {
        throw "Could not find rc.exe/link.exe or vcvars64.bat. Install Visual Studio C++ Build Tools + Windows 10/11 SDK."
    }

    Write-Host "Loading MSVC environment from $vcvars..." -ForegroundColor Cyan
    $envLines = cmd /c "`"$vcvars`" >nul && set"
    if ($LASTEXITCODE -ne 0) {
        throw "vcvars64.bat failed with exit code $LASTEXITCODE"
    }
    foreach ($line in $envLines) {
        $eq = $line.IndexOf('=')
        if ($eq -gt 0) {
            $name = $line.Substring(0, $eq)
            $val = $line.Substring($eq + 1)
            [System.Environment]::SetEnvironmentVariable($name, $val, 'Process')
        }
    }
}

if (-not (Test-Path (Join-Path $webBuildDir 'index.html'))) {
    throw "Missing built WebUI at $webBuildDir. Run 'corepack pnpm run build' in stremio-web first."
}

Push-Location $root
try {
    if (-not $SkipBuild) {
        Import-VsDevEnv
        Write-Host "[1/5] Building Almio.exe (release x86_64-pc-windows-msvc)..." -ForegroundColor Cyan
        cargo build --release --target x86_64-pc-windows-msvc
        if ($LASTEXITCODE -ne 0) {
            throw "cargo build failed with exit code $LASTEXITCODE"
        }
    }

    if (-not (Test-Path $releaseExe)) {
        throw "Release binary not found at $releaseExe"
    }

    Write-Host "[2/5] Preparing clean portable folder at $stageDir..." -ForegroundColor Cyan
    if (Test-Path $stageDir) {
        Remove-Item -Recurse -Force $stageDir
    }
    if (Test-Path $zipPath) {
        Remove-Item -Force $zipPath
    }
    if (Test-Path $setupExePath) {
        Remove-Item -Force $setupExePath
    }
    New-Item -ItemType Directory -Path $stageDir -Force | Out-Null
    New-Item -ItemType Directory -Path $webuiDest -Force | Out-Null

    Copy-Item -Path $releaseExe -Destination (Join-Path $stageDir 'Almio.exe') -Force

    $libmpvPath = Join-Path $root 'libmpv-2.dll'
    if (-not (Test-Path $libmpvPath)) {
        Expand-Archive -Path (Join-Path $root 'libmpv-2_x64.zip') -DestinationPath $root -Force
    }
    Copy-Item -Path $libmpvPath -Destination (Join-Path $stageDir 'libmpv-2.dll') -Force
    Copy-Item -Path (Join-Path $root 'server.js') -Destination (Join-Path $stageDir 'server.js') -Force
    Copy-Item -Path (Join-Path $root 'bin\*') -Destination $stageDir -Recurse -Force

    Write-Host "[3/5] Bundling PartySync WebUI assets (excluding service worker & sourcemaps)..." -ForegroundColor Cyan
    $sourceRootLen = $webBuildDir.TrimEnd('\').Length + 1
    Get-ChildItem -Path $webBuildDir -Recurse -File | ForEach-Object {
        $name = $_.Name
        if ($name -eq 'service-worker.js' -or $name -like 'workbox-*.js' -or $name -like '*.map') {
            return
        }
        $rel = $_.FullName.Substring($sourceRootLen)
        $destFile = Join-Path $webuiDest $rel
        $destParent = Split-Path -Parent $destFile
        if (-not (Test-Path $destParent)) {
            New-Item -ItemType Directory -Path $destParent -Force | Out-Null
        }
        Copy-Item -Path $_.FullName -Destination $destFile -Force
    }

    $shortcutScript = @'
$ErrorActionPreference = 'Stop'
$appDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$exePath = Join-Path $appDir 'Almio.exe'
if (-not (Test-Path $exePath)) {
    throw "Almio.exe not found in $appDir"
}

$wsh = New-Object -ComObject WScript.Shell
$targets = @(
    (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Almio.lnk'),
    (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Almio.lnk')
)

foreach ($lnkPath in $targets) {
    $parent = Split-Path -Parent $lnkPath
    if (-not (Test-Path $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $sc = $wsh.CreateShortcut($lnkPath)
    $sc.TargetPath = $exePath
    $sc.WorkingDirectory = $appDir
    $sc.Description = 'Almio Desktop - Watch Together'
    $sc.IconLocation = "$exePath,0"
    $sc.Save()
    Write-Host "Created shortcut: $lnkPath" -ForegroundColor Green
}
'@
    Set-Content -Path (Join-Path $stageDir 'Create-Desktop-Shortcut.ps1') -Value $shortcutScript -Encoding UTF8

    if (-not (Test-Path (Join-Path $stageDir 'Almio.exe'))) {
        throw "Staging missing Almio.exe at $stageDir"
    }
    if (-not (Test-Path (Join-Path $webuiDest 'index.html'))) {
        throw "Staging missing webui/index.html at $webuiDest"
    }

    Write-Host "[4/5] Creating portable archive $zipPath..." -ForegroundColor Cyan
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::CreateFromDirectory(
        $stageDir,
        $zipPath,
        [System.IO.Compression.CompressionLevel]::Optimal,
        $true
    )

    Write-Host "[5/5] Building Windows installer..." -ForegroundColor Cyan
    $isccCandidates = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe'),
        'C:\Program Files (x86)\Inno Setup 6\ISCC.exe',
        'C:\Program Files\Inno Setup 6\ISCC.exe'
    )
    $isccExe = $isccCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
    if (-not $isccExe) {
        $isccCmd = Get-Command iscc -ErrorAction SilentlyContinue
        if ($isccCmd) { $isccExe = $isccCmd.Source }
    }

    if ($isccExe -and (Test-Path $issPath)) {
        & $isccExe "/DMyAppVersion=$appVersion" $issPath
        if ($LASTEXITCODE -ne 0) {
            throw "Inno Setup compiler failed with exit code $LASTEXITCODE"
        }
    } else {
        Write-Warning "Inno Setup 6 (ISCC.exe) not found; skipped installer build."
    }

    Write-Host ""
    Write-Host "Packaged Almio Desktop successfully!" -ForegroundColor Green
    Write-Host "  Portable folder : $stageDir"
    Write-Host "  Portable zip    : $zipPath"
    if (Test-Path $setupExePath) {
        Write-Host "  Installer       : $setupExePath"
    }
}
finally {
    Pop-Location
}
