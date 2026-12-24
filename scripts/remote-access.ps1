# 开启/关闭 StockAssistant 的外网访问（Tailscale Funnel）
#
# 用法：
#   .\scripts\remote-access.ps1            # 开启（默认）
#   .\scripts\remote-access.ps1 status     # 查看状态
#   .\scripts\remote-access.ps1 stop       # 关闭
#   .\scripts\remote-access.ps1 -Port 8015
#
# 未安装 Tailscale 时，交互式终端会询问是否通过 winget 自动安装；
# 设置 $env:INVEST_TAILSCALE_AUTO_INSTALL = "1" 可自动同意，
# 设置为 "0" 可跳过询问。安装后需要登录 Tailscale 账号。
#
# 手机端无需安装 Tailscale，直接在 App「服务器连接」中填写输出的
# HTTPS 地址和配对令牌即可。

param(
    [ValidateSet('start', 'stop', 'status')]
    [string]$Action = 'start',
    [int]$Port = 8015
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$DataDir = Join-Path $Root 'stock-server\data'
$UrlFile = Join-Path $DataDir 'public-url.txt'

function Resolve-Tailscale {
    $cmd = Get-Command tailscale -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $candidates = @()
    if ($env:ProgramFiles) {
        $candidates += (Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe')
    }
    if (${env:ProgramFiles(x86)}) {
        $candidates += (Join-Path ${env:ProgramFiles(x86)} 'Tailscale\tailscale.exe')
    }
    if ($env:LOCALAPPDATA) {
        $candidates += (Join-Path $env:LOCALAPPDATA 'Tailscale\tailscale.exe')
    }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path $candidate)) { return $candidate }
    }
    return $null
}

function Confirm-AutoInstall {
    $flag = ''
    if ($env:INVEST_TAILSCALE_AUTO_INSTALL) {
        $flag = $env:INVEST_TAILSCALE_AUTO_INSTALL.Trim().ToLower()
    }
    if ($flag -in @('0', 'false', 'no')) { return $false }
    if ($flag -in @('1', 'true', 'yes')) { return $true }
    $interactive = $true
    try {
        if ([Console]::IsInputRedirected) { $interactive = $false }
    }
    catch { }
    if (-not $interactive) { return $false }
    $answer = Read-Host '未检测到 Tailscale，是否通过 winget 自动安装？[Y/n]'
    if (-not $answer) { return $true }
    return ($answer.Trim().ToLower() -in @('y', 'yes', '是', '1'))
}

function Install-Tailscale {
    if (-not (Confirm-AutoInstall)) { return $null }
    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if (-not $winget) {
        Write-Host '未找到 winget，请手动安装：https://tailscale.com/download/windows' -ForegroundColor Yellow
        return $null
    }
    Write-Host '📦 正在通过 winget 安装 Tailscale（可能弹出管理员授权）...' -ForegroundColor Cyan
    & winget install --id Tailscale.Tailscale -e --accept-source-agreements --accept-package-agreements | Out-Host
    if ($LASTEXITCODE -ne 0) {
        Write-Host "❌ winget 安装失败（退出码 $LASTEXITCODE），请手动安装：https://tailscale.com/download/windows" -ForegroundColor Red
        return $null
    }
    for ($i = 0; $i -lt 30; $i++) {
        $found = Resolve-Tailscale
        if ($found) { return $found }
        Start-Sleep -Seconds 1
    }
    Write-Host '⚠️  Tailscale 已安装但尚未找到 CLI，请完成客户端安装/登录后重新运行本脚本。' -ForegroundColor Yellow
    return $null
}

function Show-InstallHelp {
    Write-Host '未找到 Tailscale CLI。' -ForegroundColor Yellow
    Write-Host '请先安装并登录 Tailscale：'
    Write-Host '  winget install Tailscale.Tailscale'
    Write-Host '  或下载：https://tailscale.com/download/windows'
    Write-Host '登录后重新运行本脚本。'
}

$ts = Resolve-Tailscale
if (-not $ts -and $Action -eq 'start') {
    $ts = Install-Tailscale
}
if (-not $ts) {
    Show-InstallHelp
    exit 1
}

if ($Action -eq 'status') {
    Write-Host "Tailscale: $ts"
    & $ts funnel status
    if (Test-Path $UrlFile) {
        Write-Host "已记录外网地址：$((Get-Content -Raw $UrlFile).Trim())"
    } else {
        Write-Host '尚未记录外网地址。'
    }
    exit $LASTEXITCODE
}

if ($Action -eq 'stop') {
    & $ts funnel reset
    Remove-Item -LiteralPath $UrlFile -ErrorAction SilentlyContinue
    Write-Host '✅ 已关闭 Tailscale Funnel（外网访问）'
    exit 0
}

# 确认 Tailscale 已登录运行
$status = $null
try {
    $status = (& $ts status --json 2>$null) | ConvertFrom-Json
} catch { }
if (-not $status -or $status.BackendState -ne 'Running') {
    Write-Host '⚠️  Tailscale 尚未登录/运行，正在执行 tailscale up ...' -ForegroundColor Yellow
    & $ts up
    if ($LASTEXITCODE -ne 0) {
        Write-Host '❌ tailscale up 失败，请先登录 Tailscale 客户端后重试。' -ForegroundColor Red
        exit 1
    }
    $status = (& $ts status --json 2>$null) | ConvertFrom-Json
}

Write-Host "▶️  开启 Tailscale Funnel -> http://127.0.0.1:$Port ..." -ForegroundColor Cyan
& $ts funnel --bg $Port
if ($LASTEXITCODE -ne 0) {
    Write-Host '❌ 开启 Funnel 失败。请确认：' -ForegroundColor Red
    Write-Host '   1) Tailscale 客户端已登录（tailscale up）'
    Write-Host '   2) 管理后台已启用 HTTPS 与 Funnel（命令行会给出启用链接）'
    Write-Host '   3) 后端已在本机运行（默认端口 8015）'
    exit 1
}

# 读取节点 DNSName 拼出 Funnel 地址
$url = $null
$dnsName = $status.Self.DNSName
if (-not $dnsName) {
    $funnelOut = (& $ts funnel status 2>$null | Out-String)
    $match = [regex]::Match($funnelOut, 'https://[^\s]+')
    if ($match.Success) {
        $url = $match.Value.TrimEnd('/')
    }
}
if (-not $url) {
    if (-not $dnsName) {
        Write-Host '❌ 无法获取 Tailscale 外网地址，请运行 tailscale status 查看状态。' -ForegroundColor Red
        exit 1
    }
    $url = "https://$($dnsName.TrimEnd('.'))"
}

New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($UrlFile, "$url`n", $utf8NoBom)

Write-Host ""
Write-Host "✅ 外网访问已开启：$url" -ForegroundColor Green
Write-Host "   电脑浏览器顶部「连接」中会显示该外网地址。"
Write-Host "   手机 App「服务器连接」填写该地址 + 配对令牌即可（手机无需安装 Tailscale）。"
Write-Host "   配对令牌：stock-server\data\terminal-token.txt"
Write-Host "   关闭外网访问：.\scripts\remote-access.ps1 stop"
