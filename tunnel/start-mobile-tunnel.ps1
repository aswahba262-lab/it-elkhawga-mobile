param(
    [switch]$ForceRestart
)

$ErrorActionPreference = "Continue"
$tunnelDir = "C:\IT-ELKHAWGA-Mobile\tunnel"
$repoDir   = "C:\IT-ELKHAWGA-Mobile"
New-Item -ItemType Directory -Force -Path $tunnelDir | Out-Null

$serverRootCandidates = @(
    "C:\IT-ELKHAWGA-Server\blockwebsite",
    "$env:USERPROFILE\Desktop\blockwebsite",
    "C:\Users\IT APP\Desktop\blockwebsite"
)
$activeServerRoot = ($serverRootCandidates | Where-Object { Test-Path -LiteralPath (Join-Path $_ "relay\server.js") } | Select-Object -First 1)
if (-not $activeServerRoot) { $activeServerRoot = "C:\IT-ELKHAWGA-Server\blockwebsite" }

# 1. Ensure Relay Server (:8790) is alive first
try {
    $locChk = Invoke-WebRequest -Uri "http://127.0.0.1:8790/healthz" -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
} catch {
    $relayDir = Join-Path $activeServerRoot "relay"
    $relayCmd = "cmd.exe /c `"$relayDir\run-relay.cmd`""
    $stRelay = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
    $null = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine = $relayCmd
        CurrentDirectory = $relayDir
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
$srcCf = Join-Path $activeServerRoot "relay\bin\cloudflared.exe"
if (-not (Test-Path -LiteralPath $cfExe) -and (Test-Path -LiteralPath $srcCf)) {
    Copy-Item -LiteralPath $srcCf -Destination $cfExe -Force
}

$endpointFile = Join-Path $tunnelDir "live-endpoint.json"
$logFile      = Join-Path $tunnelDir "tunnel.log"

function Test-SourceIpReachability([string]$LocalIp) {
    if (-not $LocalIp) { return $false }
    try {
        # Real IPv4 HTTPS end-to-end check (prevents false positives from exhausted 4G SIM captive portals & dead ULA IPv6!)
        $code = (& curl.exe -4 --interface $LocalIp -s -o NUL -w "%{http_code}" --connect-timeout 3 --max-time 4 "https://api.trycloudflare.com" 2>$null)
        if ($code -and $code -ne "000") { return $true }
        $code2 = (& curl.exe -4 --interface $LocalIp -s -o NUL -w "%{http_code}" --connect-timeout 3 --max-time 4 "https://cp.cloudflare.com/generate_204" 2>$null)
        return [bool]($code2 -eq "204" -or $code2 -eq "200")
    } catch {
        return $false
    }
}

# 3. Smart Dual-LAN / Dual-WAN Upload Line Detector:
#    Priority 1: Dedicated Secondary Gigabit LAN Card (any Up Ethernet* adapter NOT on Company 192.168.20.* subnet, e.g. 192.168.1.* Orange router!)
#    Priority 2: Dedicated Wi-Fi Upload Line (Orange_968E) if Up and passes real HTTPS check
#    Priority 3: Company Primary Ethernet (192.168.20.150) automatic fallback
$dedicatedUploadIp = $null

# 3A. Check Secondary Upload LAN Card first (10/100/1000 Gigabit Ethernet connected to Upload Router)
$secLanAdapters = @(Get-NetAdapter -Name "Ethernet*" -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' })
foreach ($lanAdp in $secLanAdapters) {
    $lanCand = Get-NetIPAddress -InterfaceAlias $lanAdp.Name -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -and $_.IPAddress -notmatch '^(169\.254\.|127\.|192\.168\.20\.)' } |
        Select-Object -First 1 -ExpandProperty IPAddress
    if ($lanCand) {
        if (Test-SourceIpReachability $lanCand) {
            Write-Host "Detected active Secondary Upload LAN ($($lanAdp.Name) -> $lanCand) with verified internet!"
            $dedicatedUploadIp = $lanCand
            break
        } else {
            Write-Host "Secondary Upload LAN ($($lanAdp.Name) -> $lanCand) connected to router, waiting for active internet package..."
        }
    }
}

# 3B. If no Secondary Upload LAN is active with internet, check Wi-Fi (if present)
$wifiCooldownFile = Join-Path $tunnelDir "wifi-noquota-until.txt"
$nowEpochSec = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$inNoQuotaCooldown = $false
if (Test-Path -LiteralPath $wifiCooldownFile) {
    $untilSec = [long]((Get-Content -LiteralPath $wifiCooldownFile -Raw -ErrorAction SilentlyContinue) -as [long])
    if ($untilSec -gt $nowEpochSec) { $inNoQuotaCooldown = $true }
}

if (-not $dedicatedUploadIp) {
    $wifiUp = @(Get-NetAdapter -Name "Wi-Fi*" -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' })
    if ($wifiUp.Count -eq 0 -and (-not $inNoQuotaCooldown -or $ForceRestart)) {
        $wifiAny = @(Get-NetAdapter -Name "Wi-Fi*" -ErrorAction SilentlyContinue | Where-Object { $_.Status -ne 'Disabled' })
        if ($wifiAny.Count -gt 0) {
            $ifName = $wifiAny[0].Name
            $profilesRaw = (netsh wlan show profiles interface="$ifName" 2>&1 | Out-String)
            $savedProfiles = @([regex]::Matches($profilesRaw, 'All User Profile\s*:\s*(.+)') | ForEach-Object { $_.Groups[1].Value.Trim() } | Where-Object { $_ })
            if ($savedProfiles.Count -eq 0) { $savedProfiles = @("Orange_968E") }
            foreach ($prof in $savedProfiles) {
                Write-Host "Wi-Fi ($ifName) is disconnected - auto-connecting to profile '$prof'..."
                netsh wlan connect name="$prof" ssid="$prof" interface="$ifName" 2>&1 | Out-Null
                for ($w = 0; $w -lt 14; $w++) {
                    Start-Sleep -Milliseconds 600
                    $chkUp = @(Get-NetAdapter -Name $ifName -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' })
                    if ($chkUp.Count -gt 0) {
                        $ipReady = Get-NetIPAddress -InterfaceAlias $ifName -AddressFamily IPv4 -ErrorAction SilentlyContinue |
                            Where-Object { $_.IPAddress -and $_.IPAddress -notmatch '^(169\.254\.|127\.)' }
                        if ($ipReady) {
                            $wifiUp = $chkUp
                            break
                        }
                    }
                }
                if ($wifiUp.Count -gt 0) { break }
            }
        }
    }

    if ($wifiUp.Count -gt 0) {
        $wIfName = $wifiUp[0].Name
        $cand = Get-NetIPAddress -InterfaceAlias $wIfName -AddressFamily IPv4 -ErrorAction SilentlyContinue |
            Where-Object { $_.IPAddress -and $_.IPAddress -notmatch '^(169\.254\.|127\.)' } |
            Select-Object -First 1 -ExpandProperty IPAddress
        if ($cand -and (Test-SourceIpReachability $cand)) {
            $dedicatedUploadIp = $cand
            if (Test-Path -LiteralPath $wifiCooldownFile) { Remove-Item -LiteralPath $wifiCooldownFile -Force -ErrorAction SilentlyContinue }
        } else {
            Write-Host "WARNING: Wi-Fi ($wIfName / $cand) has ZERO internet data. Disconnecting for 15m to prevent dead IPv6 DNS blackhole..."
            netsh wlan disconnect interface="$wIfName" 2>&1 | Out-Null
            Set-Content -LiteralPath $wifiCooldownFile -Value ([string]($nowEpochSec + 900)) -Encoding ASCII -Force
            ipconfig /flushdns | Out-Null
            Start-Sleep -Seconds 1
        }
    }
}
$wifiIp = $dedicatedUploadIp

# 4. Check if existing cloudflared tunnel is healthy AND already bound to the preferred Wi-Fi upload line (when Wi-Fi is available)
if (-not $ForceRestart -and (Test-Path -LiteralPath $endpointFile)) {
    try {
        $cur = Get-Content -LiteralPath $endpointFile -Raw | ConvertFrom-Json
        $cfAlive = @(Get-CimInstance Win32_Process -Filter "Name = 'cloudflared.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'IT-ELKHAWGA-Mobile' })
        if ($cur.cloudUrl -and ($cfAlive.Count -gt 0 -or $cur.cloudUrl -eq "https://desktop-04jeumk.tail0632e0.ts.net")) {
            $namedQuickChk = Join-Path $tunnelDir "named-tunnel.json"
            $wantNamedUrl = $null
            if (Test-Path -LiteralPath $namedQuickChk) {
                try { $wantNamedUrl = ((Get-Content -LiteralPath $namedQuickChk -Raw | ConvertFrom-Json).publicUrl).Trim().TrimEnd('/') } catch {}
            }
            $needsDomainUpgrade = ($wantNamedUrl -and ($cur.cloudUrl -ne $wantNamedUrl))
            $isTempFallback = ($cur.cloudUrl -eq "https://desktop-04jeumk.tail0632e0.ts.net" -and $cfAlive.Count -eq 0)
            if (-not $isTempFallback -and -not $needsDomainUpgrade) {
                $cmdNow = [string]$cfAlive[0].CommandLine
                $needsWifiUpgrade = ($wifiIp -and ($cmdNow -notmatch [regex]::Escape("--edge-bind-address $wifiIp")))
                if (-not $needsWifiUpgrade) {
                    $chk = Invoke-WebRequest -Uri "$($cur.cloudUrl)/healthz" -UseBasicParsing -TimeoutSec 6 -ErrorAction Stop
                    if ($chk.StatusCode -eq 200) {
                        Write-Host "Tunnel already healthy on optimal line: $($cur.cloudUrl)"
                        exit 0
                    }
                } else {
                    Write-Host "Wi-Fi upload line ($wifiIp) is back online with real internet! Switching tunnel to Wi-Fi..."
                }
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

$ethIp = Get-NetIPAddress -InterfaceAlias "Ethernet*" -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -like '192.168.20.*' } |
    Select-Object -First 1 -ExpandProperty IPAddress
if (-not $ethIp) {
    $ethIp = Get-NetIPAddress -InterfaceAlias "Ethernet*" -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -and $_.IPAddress -notmatch '^(169\.254\.|127\.)' } |
        Select-Object -First 1 -ExpandProperty IPAddress
}

$chosenBindIp = if ($wifiIp) { $wifiIp } else { $ethIp }
$bindArg = if ($chosenBindIp) { "--edge-bind-address $chosenBindIp " } else { "" }

$namedTunnelFile = Join-Path $tunnelDir "named-tunnel.json"
$namedCfg = $null
if (Test-Path -LiteralPath $namedTunnelFile) {
    try {
        $parsedNamed = Get-Content -LiteralPath $namedTunnelFile -Raw | ConvertFrom-Json
        if ($parsedNamed.token -and $parsedNamed.publicUrl) {
            $namedCfg = $parsedNamed
        }
    } catch {}
}

$cfCooldownFile = Join-Path $tunnelDir "cf-ratelimit-until.txt"
$cfRateLimited = $false
if (-not $namedCfg -and (Test-Path -LiteralPath $cfCooldownFile)) {
    $cfUntil = [long]((Get-Content -LiteralPath $cfCooldownFile -Raw -ErrorAction SilentlyContinue) -as [long])
    if ($cfUntil -gt $nowEpochSec) { $cfRateLimited = $true }
}

$publicUrl = $null
if ($namedCfg) {
    $cleanTok = ([string]$namedCfg.token).Trim()
    $cleanDom = ([string]$namedCfg.publicUrl).Trim().TrimEnd('/')
    Write-Host "Starting Permanent Named Cloudflare Tunnel for $cleanDom on $chosenBindIp (QUIC/Auto Zero-Throttle)..."
    $cmdLine = "`"$cfExe`" tunnel --no-autoupdate --edge-ip-version 4 --protocol auto $bindArg--logfile `"$logFile`" run --token $cleanTok"
    $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
    $null = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine = $cmdLine
        CurrentDirectory = $tunnelDir
        ProcessStartupInformation = $startup
    }
    for ($n = 0; $n -lt 18; $n++) {
        Start-Sleep -Milliseconds 800
        try {
            $nChk = Invoke-WebRequest -Uri "$cleanDom/healthz" -UseBasicParsing -TimeoutSec 4 -ErrorAction Stop
            if ($nChk.StatusCode -eq 200) {
                $publicUrl = $cleanDom
                break
            }
        } catch {}
    }
    if (-not $publicUrl) {
        $cfStillAlive = @(Get-CimInstance Win32_Process -Filter "Name = 'cloudflared.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'run --token' })
        if ($cfStillAlive.Count -gt 0) { $publicUrl = $cleanDom }
    }
} elseif (-not $cfRateLimited) {
    # 6. Launch detached via Win32_Process (--edge-ip-version 4 avoids dead ULA IPv6 from 4G Wi-Fi routers!)
    $cmdLine = "`"$cfExe`" tunnel --no-autoupdate --edge-ip-version 4 --protocol http2 $bindArg--url http://127.0.0.1:8790 --logfile `"$logFile`""
    $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
    $null = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine = $cmdLine
        CurrentDirectory = $tunnelDir
        ProcessStartupInformation = $startup
    }

    for ($i = 0; $i -lt 32; $i++) {
        Start-Sleep -Milliseconds 750
        if (Test-Path -LiteralPath $logFile) {
            $raw = Get-Content -LiteralPath $logFile -Raw -ErrorAction SilentlyContinue
            if ($raw -match '(https://[a-z0-9-]+\.trycloudflare\.com)') {
                $publicUrl = $Matches[1]
                if (Test-Path -LiteralPath $cfCooldownFile) { Remove-Item -LiteralPath $cfCooldownFile -Force -ErrorAction SilentlyContinue }
                break
            }
            if ($raw -match '429 Too Many Requests|1015') {
                Set-Content -LiteralPath $cfCooldownFile -Value ([string]($nowEpochSec + 900)) -Encoding ASCII -Force
                break
            }
        }
    }
    if (-not $publicUrl) {
        Set-Content -LiteralPath $cfCooldownFile -Value ([string]($nowEpochSec + 900)) -Encoding ASCII -Force
    }
}

if (-not $publicUrl) {
    Write-Host "WARN: trycloudflare temporarily rate-limited or unreachable; activating permanent HTTPS Tailscale Funnel URL immediately!"
    try {
        $tsChk = Invoke-WebRequest -Uri "https://desktop-04jeumk.tail0632e0.ts.net/healthz" -UseBasicParsing -TimeoutSec 5 -ErrorAction Stop
        if ($tsChk.StatusCode -eq 200) {
            $publicUrl = "https://desktop-04jeumk.tail0632e0.ts.net"
        }
    } catch {}
    if (-not $publicUrl) {
        Write-Host "ERROR: Both trycloudflare and Tailscale Funnel failed."
        exit 1
    }
}

# Wait up to 8s for Cloudflare DNS/edge registration to respond 200
for ($v = 0; $v -lt 8; $v++) {
    try {
        $vr = Invoke-WebRequest -Uri "$publicUrl/healthz" -UseBasicParsing -TimeoutSec 4 -ErrorAction Stop
        if ($vr.StatusCode -eq 200) { break }
    } catch {}
    Start-Sleep -Seconds 1
}

$resolvedLanIp = if ($ethIp) { $ethIp } else { "192.168.20.150" }
$payload = [ordered]@{
    cloudUrl  = $publicUrl
    lanUrl    = "http://${resolvedLanIp}:8790"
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