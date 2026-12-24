# StockAssistant 一键启动：Bun 后端 + Angular 前端（Windows）
# 后端在后台运行，前端占用当前终端；Ctrl+C 会同时停止两者。
$ErrorActionPreference = "Stop"

# 控制台统一为 UTF-8，防止中文乱码
chcp 65001 > $null
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$ROOT = $PSScriptRoot
$InitialLocation = (Get-Location).Path
. (Join-Path $ROOT "scripts\network-mode.ps1")
Resolve-AccessMode
$ServerHost = $script:AccessBackendHost
$ProbeHost = if ($ServerHost -in @('0.0.0.0', '::')) { '127.0.0.1' } else { $ServerHost }
$ServerPort = 8015
# 首次运行可能需要自动安装 Bun + 安装依赖，放宽等待时间到 5 分钟
$WaitSeconds = 300
$serverProc = $null

function Stop-Backend {
    if ($null -eq $script:serverProc) { return }
    $proc = $script:serverProc
    $script:serverProc = $null
    if (-not $proc.HasExited) {
        Write-Host ""
        Write-Host "🛑 正在停止后端服务 (PID: $($proc.Id))..." -ForegroundColor Yellow
        # /T 一并结束后端及其 CLI 子进程，/F 强制结束
        & taskkill /PID $proc.Id /T /F *> $null
        Start-Sleep -Milliseconds 500
    }
}

function Test-PortOpen {
    param(
        [string]$TargetHost,
        [int]$Port,
        [int]$TimeoutMs = 500
    )
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $iar = $client.BeginConnect($TargetHost, $Port, $null, $null)
        if (-not $iar.AsyncWaitHandle.WaitOne($TimeoutMs, $false)) { return $false }
        $client.EndConnect($iar)
        return $true
    }
    catch {
        return $false
    }
    finally {
        $client.Close()
    }
}

# Ctrl+C 等终止情况也尽量清理后端进程
trap {
    Stop-Backend
    Set-Location -LiteralPath $InitialLocation
    exit 1
}

try {
    $shellPath = (Get-Process -Id $PID).Path
    if (-not $shellPath) { $shellPath = "powershell.exe" }

    Write-Host "▶️  启动后端..." -ForegroundColor Cyan
    $serverScript = Join-Path $ROOT "stock-server\start_server.ps1"
    $serverProc = Start-Process -FilePath $shellPath `
        -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$serverScript`"") `
        -NoNewWindow -PassThru

    Write-Host "⏳ 等待后端监听 ${ProbeHost}:$ServerPort ..." -ForegroundColor Gray
    $ready = $false
    for ($i = 0; $i -lt $WaitSeconds; $i++) {
        if ($serverProc.HasExited) {
            throw "后端启动失败（退出码 $($serverProc.ExitCode)），请查看上方日志"
        }
        if (Test-PortOpen $ProbeHost $ServerPort) {
            $ready = $true
            break
        }
        if ($i -gt 0 -and $i % 30 -eq 0) {
            Write-Host "   …仍在等待（${i}s / ${WaitSeconds}s），首次启动可能在安装 Bun 与依赖" -ForegroundColor DarkGray
        }
        Start-Sleep -Seconds 1
    }
    if (-not $ready) {
        throw "等待后端启动超时（${WaitSeconds}s）"
    }
    Write-Host "✅ 后端已就绪" -ForegroundColor Green

    $remoteAccess = ''
    if ($env:INVEST_REMOTE_ACCESS) { $remoteAccess = $env:INVEST_REMOTE_ACCESS.Trim().ToLower() }
    $enableRemote = $remoteAccess -in @('1', 'true', 'yes', 'tailscale', 'funnel')
    $skipRemote = $remoteAccess -in @('0', 'false', 'no', 'off')
    if (-not $enableRemote -and -not $skipRemote) {
        $interactive = $true
        try {
            if ([Console]::IsInputRedirected) { $interactive = $false }
        }
        catch { }
        if ($interactive) {
            $answer = Read-Host '是否开启外网访问（Tailscale Funnel）？[y/N]'
            if ($answer -and $answer.Trim().ToLower() -in @('y', 'yes', '是', '1')) {
                $enableRemote = $true
            }
        }
    }
    if ($enableRemote) {
        Write-Host "🌍 开启外网访问（Tailscale Funnel）..." -ForegroundColor Cyan
        try {
            & (Join-Path $ROOT "scripts\remote-access.ps1") start
            if ($LASTEXITCODE -ne 0) {
                Write-Host "⚠️  外网访问未开启，可稍后手动运行 scripts\remote-access.ps1" -ForegroundColor Yellow
            }
        }
        catch {
            Write-Host "⚠️  外网访问未开启：$_" -ForegroundColor Yellow
        }
    }

    Write-Host "🌐 当前访问方式：$($script:AccessMode)" -ForegroundColor Cyan
    Write-Host "▶️  启动前端..." -ForegroundColor Cyan
    & (Join-Path $ROOT "stock-ui\start_ui.ps1")
}
catch {
    Write-Host "❌ $_" -ForegroundColor Red
    Stop-Backend
    exit 1
}
finally {
    Stop-Backend
    Set-Location -LiteralPath $InitialLocation
}
