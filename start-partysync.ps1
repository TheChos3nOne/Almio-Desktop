param(
    [int]$SyncPort = 8787,
    [int]$WebPort = 8080,
    [switch]$DevServer
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$syncDir = Join-Path $root 'party-sync-server'
$webDir = Join-Path $root 'stremio-web'
$buildDir = Join-Path $webDir 'build'
$stremioExe = Join-Path $env:LOCALAPPDATA 'Programs\Stremio\stremio-shell-ng.exe'

function Stop-ListenersOnPort([int]$Port) {
    $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    if ($conns) {
        $pids = $conns | Select-Object -ExpandProperty OwningProcess -Unique
        foreach ($procId in $pids) {
            if ($procId -gt 0) {
                Write-Host "Stopping previous listener on port $Port (PID $procId)..." -ForegroundColor Yellow
                Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
            }
        }
        Start-Sleep -Milliseconds 300
    }
}

function Wait-HttpOk([string]$Url, [int]$TimeoutSeconds = 15) {
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        try {
            $resp = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 2
            if ($resp.StatusCode -ge 200 -and $resp.StatusCode -lt 400) {
                return $true
            }
        } catch {
            Start-Sleep -Milliseconds 400
        }
    }
    return $false
}

if (-not (Test-Path $stremioExe)) {
    Write-Warning "Stremio Desktop v5 not found at $stremioExe. We'll still start the servers so you can open http://localhost:$WebPort in a browser."
}

Stop-ListenersOnPort -Port $SyncPort
Stop-ListenersOnPort -Port $WebPort

$syncProc = $null
$webProc = $null

try {
    Write-Host "[1/3] Starting PartySync WebSocket server on port $SyncPort..." -ForegroundColor Cyan
    $prevPort = $env:PORT
    $env:PORT = "$SyncPort"
    $syncProc = Start-Process -FilePath 'node' -ArgumentList 'src/server.js' -WorkingDirectory $syncDir -PassThru -WindowStyle Minimized
    if ($null -eq $prevPort) { Remove-Item Env:\PORT -ErrorAction SilentlyContinue } else { $env:PORT = $prevPort }

    Write-Host "[2/3] Starting Stremio-Web PartySync UI on http://localhost:$WebPort..." -ForegroundColor Cyan
    if ($DevServer -or -not (Test-Path (Join-Path $buildDir 'index.html'))) {
        $prevSw = $env:SERVICE_WORKER_DISABLED
        $env:SERVICE_WORKER_DISABLED = 'true'
        $webProc = Start-Process -FilePath 'cmd.exe' -ArgumentList "/c corepack pnpm start -- --port $WebPort --server-type http" -WorkingDirectory $webDir -PassThru -WindowStyle Minimized
        if ($null -eq $prevSw) { Remove-Item Env:\SERVICE_WORKER_DISABLED -ErrorAction SilentlyContinue } else { $env:SERVICE_WORKER_DISABLED = $prevSw }
    } else {
        $webProc = Start-Process -FilePath 'node' -ArgumentList @('static-server.mjs', '--port', "$WebPort") -WorkingDirectory $root -PassThru -WindowStyle Minimized
    }

    if (-not (Wait-HttpOk -Url "http://127.0.0.1:$SyncPort/health" -TimeoutSeconds 15)) {
        throw "PartySync WebSocket server failed to start on port $SyncPort."
    }
    if (-not (Wait-HttpOk -Url "http://localhost:$WebPort/" -TimeoutSeconds 15)) {
        throw "PartySync Web UI server failed to start on port $WebPort."
    }

    if (Test-Path $stremioExe) {
        $existingStremio = Get-Process -Name 'stremio-shell-ng', 'stremio-runtime' -ErrorAction SilentlyContinue
        if ($existingStremio) {
            Write-Host "Restarting existing Stremio Desktop and streaming server processes..." -ForegroundColor Yellow
            $existingStremio | Stop-Process -Force -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 500
        }
        Write-Host "[3/3] Launching Stremio Desktop v5 with PartySync UI..." -ForegroundColor Green
        $prevNoCors = $env:NO_CORS
        $env:NO_CORS = '1'
        Start-Process -FilePath $stremioExe -ArgumentList "--webui-url=http://localhost:$WebPort/"
        if ($null -eq $prevNoCors) { Remove-Item Env:\NO_CORS -ErrorAction SilentlyContinue } else { $env:NO_CORS = $prevNoCors }
    } else {
        Write-Host "[3/3] Open http://localhost:$WebPort/ in your browser." -ForegroundColor Green
    }

    Write-Host ""
    Write-Host "PartySync is running!" -ForegroundColor Green
    Write-Host "  WebSocket Sync Server : ws://localhost:$SyncPort  (PID $($syncProc.Id))"
    Write-Host "  Stremio Web UI        : http://localhost:$WebPort/ (PID $($webProc.Id))"
    Write-Host "Press Enter to stop both background servers..."
    [void][System.Console]::ReadLine()
}
finally {
    if ($syncProc -and -not $syncProc.HasExited) {
        Stop-Process -Id $syncProc.Id -Force -ErrorAction SilentlyContinue
    }
    if ($webProc -and -not $webProc.HasExited) {
        Stop-Process -Id $webProc.Id -Force -ErrorAction SilentlyContinue
    }
}
