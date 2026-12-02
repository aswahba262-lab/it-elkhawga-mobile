param(
    [switch]$ForceRestart
)

$ErrorActionPreference = "Continue"
$tunnelDir = "C:\IT-ELKHAWGA-Mobile\tunnel"
$repoDir   = "C:\IT-ELKHAWGA-Mobile"
New-Item -ItemType Directory -Force -Path $tunnelDir | Out-Null

# 1. Ensure Relay Server (:8790) is alive first
try {
    $locChk = Invoke-WebRequest -Uri "http://127.0.0.1:8790/healthz" -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
} catch {
    $relayCmd = 'cmd.exe /c "c:\Users\IT APP\Desktop\blockwebsite\relay\run-relay.cmd"'
    $stRelay = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
    $null = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine = $relayCmd
        CurrentDirectory = "c:\Users\IT APP\Desktop\blockwebsite\relay"
        ProcessStartupInformation = $stRelay
    }
    Start-Sleep -Seconds 3
}

# 2. Ensure Tailscale permanent URL (https://desktop-04jeumk.tail0632e0.ts.net) is online
if (Test-Path 'C:\Program Files\Tailscale\tailscale.exe') {
    try {
        $tsOut = (& 'C:\Program Files\Tailscale\tailscale.exe' status 2>&1 | Out-String)
        if ($tsOut -match 'Unable to connect to the Tailscale coordination server|desktop-04jeumk\s+\S+\s+\S+\s+offline') {
            Restart-Service -Name 'Tailscale' -Force -ErrorAction SilentlyContinue
            Start-Sleep -Seconds 4
        }
    } catch {}
}

$cfExe = Join-Path $tunnelDir "cloudflared.exe"
$srcCf = "c:\Users\IT APP\Desktop\blockwebsite\relay\bin\cloudflared.exe"
if (-not (Test-Path -LiteralPath $cfExe) -and (Test-Path -LiteralPath $srcCf)) {
    Copy-Item -LiteralPath $srcCf -Destination $cfExe -Force
}

$endpointFile = Join-Path $tunnelDir "live-endpoint.json"
$logFile      = Join-Path $tunnelDir "tunnel.log"

function Test-SourceIpReachability([string]$LocalIp) {
    if (-not $LocalIp) { return $false }
    try {
        $ep = New-Object System.Net.IPEndPoint ([System.Net.IPAddress]::Parse($LocalIp), 0)
        $client = New-Object System.Net.Sockets.TcpClient($ep)
        $ar = $client.BeginConnect("1.1.1.1", 443, $null, $null)
        $ok = $ar.AsyncWaitHandle.WaitOne(1500, $false) -and $client.Connected
        $client.Close()
        return [bool]$ok
    } catch {
        return $false
    }
}

# 3. Detect dedicated Wi-Fi Upload Line first (if Up AND reaches internet)
$wifiIp = $null
$wifiUp = Get-NetAdapter -Name "Wi-Fi*" -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' }
if ($wifiUp) {
    $cand = Get-NetIPAddress -InterfaceAlias $wifiUp[0].Name -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -and $_.IPAddress -notmatch '^(169\.254\.|127\.)' } |
        Select-Object -First 1 -ExpandProperty IPAddress
    if ($cand -and (Test-SourceIpReachability $cand)) {
        $wifiIp = $cand
    }
}

# 4. Check if existing cloudflared tunnel is healthy AND already bound to the preferred Wi-Fi upload line (when Wi-Fi is available)
if (-not $ForceRestart -and (Test-Path -LiteralPath $endpointFile)) {
    try {
        $cur = Get-Content -LiteralPath $endpointFile -Raw | ConvertFrom-Json
        $cfAlive = @(Get-CimInstance Win32_Process -Filter "Name = 'cloudflared.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'IT-ELKHAWGA-Mobile' })
        if ($cur.cloudUrl -and $cfAlive.Count -gt 0) {
            $cmdNow = [string]$cfAlive[0].CommandLine
            $needsWifiUpgrade = ($wifiIp -and ($cmdNow -notmatch [regex]::Escape("--edge-bind-address $wifiIp")))
            if (-not $needsWifiUpgrade) {
                $chk = Invoke-WebRequest -Uri "$($cur.cloudUrl)/healthz" -UseBasicParsing -TimeoutSec 6 -ErrorAction Stop
                if ($chk.StatusCode -eq 200) {
                    Write-Host "Tunnel already healthy on optimal line: $($cur.cloudUrl)"
                    exit 0
                }
            } else {
                Write-Host "Wi-Fi upload line ($wifiIp) is back online! Switching tunnel from Ethernet fallback back to Wi-Fi..."
            }
        }
    } catch {}
}

# 5. Stop any stale cloudflared process launched from this tunnel folder
Get-CimInstance Win32_Process -Filter "Name = 'cloudflared.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.CommandLine -match 'IT-ELKHAWGA-Mobile') {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }
}
Start-Sleep -Milliseconds 600
if (Test-Path -LiteralPath $logFile) { Remove-Item -LiteralPath $logFile -Force -ErrorAction SilentlyContinue }

$bindArg = if ($wifiIp) { "--edge-bind-address $wifiIp " } else { "" }

# 6. Launch detached via Win32_Process so it survives session exit
$cmdLine = "`"$cfExe`" tunnel --no-autoupdate --protocol http2 $bindArg--url http://127.0.0.1:8790 --logfile `"$logFile`""
$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
$null = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = $cmdLine
    CurrentDirectory = $tunnelDir
    ProcessStartupInformation = $startup
}

$publicUrl = $null
for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 750
    if (Test-Path -LiteralPath $logFile) {
        $raw = Get-Content -LiteralPath $logFile -Raw -ErrorAction SilentlyContinue
        if ($raw -match '(https://[a-z0-9-]+\.trycloudflare\.com)') {
            $publicUrl = $Matches[1]
            break
        }
    }
}

if (-not $publicUrl) {
    Write-Host "ERROR: Timed out waiting for trycloudflare URL."
    exit 1
}

# Wait up to 8s for Cloudflare DNS/edge registration to respond 200
for ($v = 0; $v -lt 8; $v++) {
    try {
        $vr = Invoke-WebRequest -Uri "$publicUrl/healthz" -UseBasicParsing -TimeoutSec 4 -ErrorAction Stop
        if ($vr.StatusCode -eq 200) { break }
    } catch {}
    Start-Sleep -Seconds 1
}

$payload = [ordered]@{
    cloudUrl  = $publicUrl
    lanUrl    = "http://192.168.20.164:8790"
    backupUrl = "https://desktop-04jeumk.tail0632e0.ts.net"
    updatedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
} | ConvertTo-Json
[System.IO.File]::WriteAllText($endpointFile, $payload, (New-Object System.Text.UTF8Encoding($false)))

Set-Location $repoDir
$env:GIT_TERMINAL_PROMPT = "0"
$env:GCM_INTERACTIVE = "never"
for ($attempt = 1; $attempt -le 4; $attempt++) {
    git pull --rebase --autostash origin main 2>$null | Out-Null
    git add "tunnel/live-endpoint.json" "tunnel/start-mobile-tunnel.ps1"
    git commit -m "tunnel: auto-heal failover between Wi-Fi and Ethernet + publish live endpoint" 2>$null | Out-Null
    git push origin main 2>$null
    if ($LASTEXITCODE -eq 0) { break }
    Start-Sleep -Seconds 3
}

Write-Host "LIVE_CLOUDFLARE_URL=$publicUrl"