# Shared access-mode selection for StockAssistant Windows start scripts.
# Dot-source this file, then call Resolve-AccessMode.
#
# Sets:
#   $script:AccessMode        local | lan | both
#   $script:AccessLanIp       detected LAN IPv4 (may be empty)
#   $script:AccessBackendHost 127.0.0.1 | <lan-ip> | 0.0.0.0
#   $script:AccessUiHost      127.0.0.1 | <lan-ip> | 0.0.0.0
#
# Non-interactive override:
#   $env:INVEST_CONNECTION_MODE = local|lan|both (or 1|2|3)

function Get-LanIp {
    if ($env:INVEST_LAN_IP) { return $env:INVEST_LAN_IP.Trim() }
    try {
        $ip = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |
            Where-Object {
                $_.IPAddress -notlike '127.*' -and
                $_.IPAddress -notlike '169.254.*' -and
                $_.PrefixOrigin -ne 'WellKnown'
            } |
            Sort-Object InterfaceMetric |
            Select-Object -First 1 -ExpandProperty IPAddress
        if ($ip) { return $ip }
    }
    catch { }
    try {
        $ip = [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() |
            Where-Object {
                $_.OperationalStatus -eq 'Up' -and
                $_.NetworkInterfaceType -ne [System.Net.NetworkInformation.NetworkInterfaceType]::Loopback
            } |
            ForEach-Object { $_.GetIPProperties().UnicastAddresses } |
            Where-Object { $_.Address.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork } |
            ForEach-Object { $_.Address.IPAddressToString } |
            Where-Object { $_ -notlike '127.*' -and $_ -notlike '169.254.*' } |
            Select-Object -First 1
        if ($ip) { return $ip }
    }
    catch { }
    return ''
}

function Normalize-AccessMode {
    param([string]$Value)
    if (-not $Value) { return '' }
    $v = ($Value.Trim().ToLower() -replace '\s+', '')
    switch -Regex ($v) {
        '^(1|local|localhost|pc|desktop|computer|本机|电脑)$' { return 'local' }
        '^(2|lan|mobile|phone|wifi|局域网|手机)$' { return 'lan' }
        '^(3|both|all|any|0\.0\.0\.0|都|全部|两者)$' { return 'both' }
        default { return '' }
    }
}

function Resolve-AccessMode {
    $requested = if ($env:INVEST_CONNECTION_MODE) { $env:INVEST_CONNECTION_MODE.Trim() } else { '' }
    $explicitHost = ''
    if ($env:INVEST_TERMINAL_HOST) { $explicitHost = $env:INVEST_TERMINAL_HOST.Trim() }
    elseif ($env:INVEST_SERVER_HOST) { $explicitHost = $env:INVEST_SERVER_HOST.Trim() }

    if (-not $requested -and $explicitHost) {
        if ($explicitHost -in @('127.0.0.1', 'localhost', '::1')) { $requested = 'local' }
        elseif ($explicitHost -in @('0.0.0.0', '::', '*')) { $requested = 'both' }
        else { $requested = 'lan' }
    }

    $mode = Normalize-AccessMode $requested
    if (-not $mode) {
        $interactive = $true
        try {
            if ([Console]::IsInputRedirected) { $interactive = $false }
        }
        catch { }
        if ($interactive) {
            Write-Host '请选择访问方式：'
            Write-Host '  1) 仅电脑本机访问（127.0.0.1，最安全）'
            Write-Host '  2) 仅手机/局域网访问（绑定当前局域网 IP）'
            Write-Host '  3) 电脑和手机都可访问（0.0.0.0，推荐手机使用）'
            $choice = Read-Host '请输入 1/2/3（直接回车默认 3）'
            if (-not $choice) { $choice = '3' }
            $mode = Normalize-AccessMode $choice
            if (-not $mode) {
                Write-Host '⚠️  无效选择，使用默认选项 3（两者都可访问）' -ForegroundColor Yellow
                $mode = 'both'
            }
        }
        else {
            $mode = 'local'
        }
    }

    $lanIp = Get-LanIp
    $script:AccessMode = $mode
    $script:AccessLanIp = $lanIp
    switch ($mode) {
        'local' {
            $script:AccessBackendHost = '127.0.0.1'
            $script:AccessUiHost = '127.0.0.1'
        }
        'lan' {
            if ($explicitHost -and $explicitHost -notin @('127.0.0.1', 'localhost', '0.0.0.0', '::')) {
                $script:AccessBackendHost = $explicitHost
            }
            elseif ($lanIp) {
                $script:AccessBackendHost = $lanIp
            }
            else {
                Write-Host '⚠️  未检测到局域网 IP，改用 0.0.0.0（电脑和手机都可访问）' -ForegroundColor Yellow
                $script:AccessMode = 'both'
                $script:AccessLanIp = ''
                $script:AccessBackendHost = '0.0.0.0'
                $script:AccessUiHost = '0.0.0.0'
            }
            if ($script:AccessMode -eq 'lan') {
                if ($env:INVEST_UI_HOST) { $script:AccessUiHost = $env:INVEST_UI_HOST.Trim() }
                elseif ($lanIp) { $script:AccessUiHost = $lanIp }
                else { $script:AccessUiHost = $script:AccessBackendHost }
            }
        }
        default {
            $script:AccessMode = 'both'
            $script:AccessBackendHost = '0.0.0.0'
            $script:AccessUiHost = '0.0.0.0'
        }
    }

    $env:INVEST_CONNECTION_MODE = $script:AccessMode
    $env:INVEST_LAN_IP = $script:AccessLanIp
    $env:INVEST_TERMINAL_HOST = $script:AccessBackendHost
    $env:INVEST_UI_HOST = $script:AccessUiHost
}
