# Run after leaving any current call. Keep the existing site .env.local, database and media.
param([switch]$Offline)
$ErrorActionPreference = 'Stop'
$start = Join-Path $PSScriptRoot 'Meeting.ps1'
$prepare = Join-Path $PSScriptRoot 'Prepare-Site.ps1'
$runtime = [IO.Path]::GetFullPath("$PSScriptRoot/../../../../kamooni-local/livekit/site")
if (!(Test-Path "$runtime/circles/.env.local")) { throw 'Run Prepare-Site.ps1 first.' }
if (Test-Path "$runtime/meeting.json") {
    $status = Invoke-RestMethod 'http://localhost:3213/status' -TimeoutSec 10
    if ($status.active -ne $false) { throw 'Meeting active. Leave before updating.' }
    & $start -Site -Stop
}
& $prepare -Offline:$Offline
& $start -Site
