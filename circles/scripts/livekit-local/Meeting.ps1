param([switch]$Stop, [switch]$Globe, [switch]$App, [switch]$Site, [switch]$SiteTest)
$ErrorActionPreference = 'Stop'
$runtime = [IO.Path]::GetFullPath("$PSScriptRoot/../../../../kamooni-local/livekit")
$node = "$runtime\node_modules\node-win-x64\bin\node.exe"
if (!(Test-Path $node)) { $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source }
$container = 'kamooni-livekit-local'
$webPort, $signalPort, $mediaPort = 3210, 7880, 7881
$serverArgs = @('server.mjs')
$config = "$PSScriptRoot\livekit.yaml"
if (([int]$App.IsPresent + [int]$Globe.IsPresent + [int]$Site.IsPresent + [int]$SiteTest.IsPresent) -gt 1) { throw 'Choose one instance.' }
if ($SiteTest) {
    $Site = $true
    $runtime = Join-Path $runtime 'site-test'
    $container = 'kamooni-livekit-site-test'
    $webPort, $signalPort, $mediaPort = 3214, 7920, 7921
    $serverArgs += '--site-test'
} elseif ($Site) {
    $runtime = Join-Path $runtime 'site'
    $container = 'kamooni-livekit-site'
    $webPort, $signalPort, $mediaPort = 3213, 7910, 7911
    $serverArgs += '--site'
} elseif ($App) {
    $runtime = Join-Path $runtime 'app'
    New-Item -ItemType Directory -Force -Path $runtime | Out-Null
    $container = 'kamooni-livekit-app'
    $webPort, $signalPort, $mediaPort = 3212, 7900, 7901
    $serverArgs += '--app'
} elseif ($Globe) {
    $runtime = Join-Path $runtime 'globe'
    New-Item -ItemType Directory -Force -Path $runtime | Out-Null
    $container = 'kamooni-livekit-globe'
    $webPort, $signalPort, $mediaPort = 3211, 7890, 7891
    $serverArgs += '--globe'
}
$url = "http://127.0.0.1:$webPort/"
if ($Site) { $url = "http://localhost:$webPort/" }
$state = "$runtime\meeting.json"

function Get-MeetingProcess($number, $path, $argument) {
    $item = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$number)"
    if ($item -and $item.ExecutablePath -eq $path -and $item.CommandLine.TrimEnd().EndsWith($argument)) {
        return Get-Process -Id $number
    }
}

if (Test-Path $state) {
    $ids = Get-Content $state -Raw | ConvertFrom-Json
    $web = Get-MeetingProcess $ids.web $node ($serverArgs -join ' ')
    $rtc = docker ps --filter "id=$($ids.rtc)" --filter "name=^/$container$" -q
    if (!$Stop -and $web -and $rtc) { if ($Site -or $App) { Write-Output ($url + 'dev/meeting') } else { Write-Output $url }; return }
    if ($Site -and $web -and $rtc) {
        $headers = @{}
        if ($ids.stopGuard) { $headers['X-Site-Stop'] = $ids.stopGuard }
        $status = Invoke-RestMethod ($url + 'status') -Headers $headers -TimeoutSec 10
        if ($status.active -ne $false -or ($ids.stopGuard -and !$status.checkedAll)) { throw 'Meeting active or unknown. Leave before stopping the site.' }
    }
    if ($web) { $web | Stop-Process }
    if ($rtc) { docker stop $rtc | Out-Null }
    Remove-Item -LiteralPath $state
}
if ($Stop) { return }
if (!(Test-Path $node)) { throw 'See README.md for local setup.' }
if (Get-NetTCPConnection -LocalPort $webPort,$signalPort,$mediaPort -State Listen -ErrorAction SilentlyContinue) { throw 'TCP port in use' }
if ($Site) {
    if (!(Test-Path "$runtime\circles\node_modules\next")) { throw 'Prepare the separate site first.' }
    if (!(Get-NetTCPConnection -LocalPort 27027 -LocalAddress 127.0.0.1 -State Listen -ErrorAction SilentlyContinue)) { throw 'Start the local Kamooni MongoDB container first.' }
    if (!(Get-NetTCPConnection -LocalPort 9000 -LocalAddress 127.0.0.1 -State Listen -ErrorAction SilentlyContinue)) { throw 'Start the local development MinIO container first.' }
}
if ($Globe -or $App -or $Site) {
    $yaml = (Get-Content $config -Raw).Replace('tcp_port: 7881', "tcp_port: $mediaPort")
    $config = "$runtime\globe.yaml"
    Set-Content -Path $config -Value $yaml -Encoding Ascii
}

function Start-MeetingProcess($path, $arguments, $name) {
    Start-Process -FilePath $path -WorkingDirectory $PSScriptRoot -ArgumentList $arguments -WindowStyle Hidden -PassThru -RedirectStandardOutput "$runtime\$name.log" -RedirectStandardError "$runtime\$name-error.log"
}
function Wait-MeetingProcess($process, $uri) {
    for ($i=0; $i -lt 180; $i++) {
        if ($process.HasExited) { break }
        try {
            Invoke-WebRequest -UseBasicParsing -Uri $uri -TimeoutSec 6 | Out-Null
            return
        } catch { Start-Sleep -Milliseconds 200 }
    }
    throw "Failed to start $uri. See logs in $runtime"
}

$oldKeys = $env:LIVEKIT_KEYS
$oldSecret = $env:KAMOONI_MEETING_SECRET
$oldGuard = $env:KAMOONI_STOP_GUARD
$secret = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
try {
    $env:LIVEKIT_KEYS = "demo: $secret"
    $rtc = docker run -d --rm --name $container -e LIVEKIT_KEYS `
        -p "127.0.0.1:${signalPort}:7880" -p "127.0.0.1:${mediaPort}:$mediaPort" `
        --mount "type=bind,source=$config,target=/local.yaml,readonly" `
        livekit/livekit-server:v1.14.1 --config /local.yaml
    if ($LASTEXITCODE) { throw 'Start Docker Desktop and try again.' }
    Wait-MeetingProcess $null "http://127.0.0.1:$signalPort/"
    $env:LIVEKIT_KEYS = $oldKeys
    $env:KAMOONI_MEETING_SECRET = $secret
    if ($Site) { $env:KAMOONI_STOP_GUARD = [guid]::NewGuid().ToString('N') }
    $web = Start-MeetingProcess $node $serverArgs 'web'
    Wait-MeetingProcess $web ($url + 'status')
    $runtimeState = @{web=$web.Id;rtc=$rtc}
    if ($Site) { $runtimeState.stopGuard = $env:KAMOONI_STOP_GUARD }
    $runtimeState | ConvertTo-Json | Set-Content $state
    if ($App -or $Site) { Write-Output ($url + 'dev/meeting') } else { Write-Output $url }
} catch {
    if ($web -and !$web.HasExited) { $web | Stop-Process }
    if ($rtc) { docker stop $rtc | Out-Null }
    throw
} finally {
    $env:LIVEKIT_KEYS = $oldKeys
    $env:KAMOONI_MEETING_SECRET = $oldSecret
    $env:KAMOONI_STOP_GUARD = $oldGuard
}
