param(
    [switch]$ForceRestart
)

$ErrorActionPreference = "Continue"
$tunnelDir = "C:\IT-ELKHAWGA-Mobile\tunnel"
$repoDir   = "C:\IT-ELKHAWGA-Mobile"
New-Item -ItemType Directory -Force -Path $tunnelDir | Out-Null

$cfExe = Join-Path $tunnelDir "cloudflared.exe"
$srcCf = "c:\Users\IT APP\Desktop\blockwebsite\relay\bin\cloudflared.exe"
if (-not (Test-Path -LiteralPath $cfExe) -and (Test-Path -LiteralPath $srcCf)) {
    Copy-Item -LiteralPath $srcCf -Destination $cfExe -Force
}

$endpointFile = Join-Path $tunnelDir "live-endpoint.json"
$logFile      = Join-Path $tunnelDir "tunnel.log"

# If existing cloudflared tunnel is already healthy, keep it running unless -ForceRestart
if (-not $ForceRestart -and (Test-Path -LiteralPath $endpointFile)) {
    try {
        $cur = Get-Content -LiteralPath $endpointFile -Raw | ConvertFrom-Json
        if ($cur.cloudUrl) {
            $chk = Invoke-WebRequest -Uri "$($cur.cloudUrl)/healthz" -UseBasicParsing -TimeoutSec 5 -ErrorAction Stop
            if ($chk.StatusCode -eq 200) {
                Write-Host "Tunnel already healthy: $($cur.cloudUrl)"
                exit 0
            }
        }
    } catch {}
}

# Stop any stale cloudflared process launched from this tunnel folder
Get-CimInstance Win32_Process -Filter "Name = 'cloudflared.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.CommandLine -match 'IT-ELKHAWGA-Mobile') {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }
}
Start-Sleep -Milliseconds 600
if (Test-Path -LiteralPath $logFile) { Remove-Item -LiteralPath $logFile -Force -ErrorAction SilentlyContinue }

# Prefer dedicated Secondary Wi-Fi Internet Line for Mobile Upload if connected (up to 8s wait on boot)
$wifiIp = $null
for ($w = 0; $w -lt 8; $w++) {
    $cand = Get-NetIPAddress -InterfaceAlias "Wi-Fi*" -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -and $_.IPAddress -notmatch '^(169\.254\.|127\.)' } |
        Select-Object -First 1 -ExpandProperty IPAddress
    if ($cand) {
        $wifiIp = $cand
        break
    }
    $wifiAdapter = Get-NetAdapter -Name "Wi-Fi*" -ErrorAction SilentlyContinue
    if (-not $wifiAdapter) { break }
    Start-Sleep -Seconds 1
}

$bindArg = if ($wifiIp) { "--edge-bind-address $wifiIp " } else { "" }

# Launch detached via Win32_Process so it survives session exit
$cmdLine = "`"$cfExe`" tunnel --no-autoupdate --protocol http2 $bindArg--url http://127.0.0.1:8790 --logfile `"$logFile`""
$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
$null = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = $cmdLine
    CurrentDirectory = $tunnelDir
    ProcessStartupInformation = $startup
}

$publicUrl = $null
for ($i = 0; $i -lt 36; $i++) {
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
    git add "tunnel/live-endpoint.json"
    git commit -m "tunnel: auto-publish live Cloudflare endpoint" 2>$null | Out-Null
    git push origin main 2>$null
    if ($LASTEXITCODE -eq 0) { break }
    Start-Sleep -Seconds 5
}

Write-Host "LIVE_CLOUDFLARE_URL=$publicUrl"
