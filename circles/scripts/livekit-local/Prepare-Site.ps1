param([switch]$SiteTest, [switch]$Offline)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot/../..").Path
$local = [IO.Path]::GetFullPath("$PSScriptRoot/../../../../kamooni-local")
$folder = if ($SiteTest) { 'site-test' } else { 'site' }
$target = "$local\livekit\$folder\circles"
$nodePath = "$local\livekit\node_modules\node-win-x64\bin"
$bun = "$local\tools\node_modules\@oven\bun-windows-x64\bin\bun.exe"
if (Test-Path "$local\livekit\$folder\meeting.json") { throw 'Stop the target site before updating.' }
if (!(Test-Path "$nodePath\node.exe")) { $nodePath = Split-Path (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source }
if (!(Test-Path $bun)) { $bun = (Get-Command bun.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source }
New-Item -ItemType Directory -Force -Path $target | Out-Null
foreach ($file in @('package.json','bun.lock','next.config.mjs','tsconfig.json','postcss.config.mjs','tailwind.config.ts','.eslintrc.json','.prettierrc')) {
    Copy-Item -LiteralPath "$root\$file" -Destination $target
}
# Preserve the app's uploads route (source code). Never copy user files from public/uploads.
robocopy "$root\src" "$target\src" /E /XJ /R:1 /W:1 /NFL /NDL /NJH /NJS
if ($LASTEXITCODE -ge 8) { throw 'Unable to copy site code' }
robocopy "$root\public" "$target\public" /E /XJ /XD uploads /R:1 /W:1 /NFL /NDL /NJH /NJS
if ($LASTEXITCODE -ge 8) { throw 'Unable to copy static assets' }
$oldPath = $env:PATH
Push-Location $PSScriptRoot
try {
    $env:PATH = "$nodePath;$oldPath"
    if (!(Test-Path "$target\.env.local")) {
        & "$nodePath\node.exe" site-env.mjs $folder
        if ($LASTEXITCODE) { throw 'Unable to initialize the site environment' }
    }
    Set-Location $target
    $installArgs = @('install','--frozen-lockfile')
    if ($Offline) { $installArgs += '--offline' }
    & $bun @installArgs
    if ($LASTEXITCODE) { throw 'Check the local Bun package cache.' }
} finally {
    $env:PATH = $oldPath
    Pop-Location
}
