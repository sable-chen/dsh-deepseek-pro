# dsh-deepseek-pro ---- install from a tgz package on another machine
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-package.ps1 -Tgz "D:\download\dsh-deepseek-pro-1.1.1.tgz"
#   add -DryRun to preview without changing anything
param(
    [Parameter(Mandatory = $true)][string]$Tgz,
    [string]$Profile = 'desktop',
    [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Write-Step($text) { Write-Host "`n== $text" -ForegroundColor Cyan }
function Write-Ok($text) { Write-Host "[OK] $text" -ForegroundColor Green }
function Write-InfoMsg($text) { Write-Host "[INFO] $text" -ForegroundColor Gray }
function Write-Fail($text) { Write-Host "[FAIL] $text" -ForegroundColor Red }

Write-Step "1/5 check the package"
if (-not (Test-Path $Tgz)) { Write-Fail "package not found: $Tgz"; exit 1 }
$Tgz = (Resolve-Path $Tgz).Path
$hash = (Get-FileHash $Tgz -Algorithm SHA256).Hash
$size = [math]::Round((Get-Item $Tgz).Length / 1KB, 1)
Write-Ok "package: $Tgz ($size KB)"
Write-InfoMsg "SHA256: $hash"

Write-Step "2/5 locate DSH"
$dshHome = $env:DSH_HOME
if ([string]::IsNullOrEmpty($dshHome)) { $dshHome = Join-Path $env:USERPROFILE '.dsh' }
$profileDir = Join-Path $dshHome ("profiles\" + $Profile)
if (-not (Test-Path $profileDir)) { Write-Fail "DSH profile not found: $profileDir (start DSH Desktop once first)"; exit 1 }
$nodeExe = $env:DSH_NODE_EXECUTABLE
if ([string]::IsNullOrEmpty($nodeExe)) {
    $candidate = 'D:\DSH\DeepSeek Harness.exe'
    if (Test-Path $candidate) { $nodeExe = $candidate }
}
if ([string]::IsNullOrEmpty($nodeExe) -or -not (Test-Path $nodeExe)) { Write-Fail "DSH executable not found (set DSH_NODE_EXECUTABLE or install to D:\DSH)"; exit 1 }
$dshRoot = Split-Path -Parent $nodeExe
$pnpm = Join-Path $dshRoot 'resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.mjs'
if (-not (Test-Path $pnpm)) { Write-Fail "bundled pnpm not found: $pnpm"; exit 1 }
Write-Ok "profile: $profileDir"
Write-InfoMsg "pnpm: $pnpm"

Write-Step "3/5 install dependency"
if ($DryRun) {
    Write-InfoMsg "[DryRun] would run: pnpm add `"$Tgz`" (cwd $profileDir)"
} else {
    $start = [System.Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $nodeExe
    $start.Arguments = '"' + $pnpm.Replace('\', '/') + '" add "' + $Tgz + '"'
    $start.WorkingDirectory = $profileDir
    $start.Environment['ELECTRON_RUN_AS_NODE'] = '1'
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $start.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    $proc = [System.Diagnostics.Process]::Start($start)
    $errTask = $proc.StandardError.ReadToEndAsync()
    $out = $proc.StandardOutput.ReadToEnd()
    $proc.WaitForExit()
    if ($proc.ExitCode -ne 0) { Write-Fail "pnpm add failed:"; Write-Host ($out + $errTask.Result); exit 1 }
    Write-Ok "dependency installed"
}

Write-Step "4/5 register the bundle"
$pkgFile = Join-Path $profileDir 'package.json'
$json = Get-Content $pkgFile -Raw -Encoding UTF8 | ConvertFrom-Json
if ($json.dsh -eq $null -or $json.dsh.profile -eq $null) { Write-Fail "unexpected profile package.json: $pkgFile"; exit 1 }
$bundles = @($json.dsh.profile.bundles)
if ($bundles -contains 'dsh-deepseek-pro') {
    Write-InfoMsg "bundle already registered"
} elseif ($DryRun) {
    Write-InfoMsg "[DryRun] would add dsh-deepseek-pro to dsh.profile.bundles"
} else {
    $bundles += 'dsh-deepseek-pro'
    $json.dsh.profile.bundles = $bundles
    $json | ConvertTo-Json -Depth 10 | Set-Content $pkgFile -Encoding UTF8
    Write-Ok "bundle registered"
}

Write-Step "5/5 done"
Write-Ok "restart DSH Desktop to activate"
Write-InfoMsg "After restart: sidebar shows 'DeepSeek Pro' and 'DeepSeek Sync'; log in to chat.deepseek.com once (the login snapshot survives upgrades)"
