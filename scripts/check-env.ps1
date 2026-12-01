# dsh-deepseek-pro 一键环境自检脚本（只读，不修改任何文件）
# 用法（直接复制，两种都行）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File "<本项目>\scripts\check-env.ps1"
#   pwsh -NoProfile -ExecutionPolicy Bypass -File "<本项目>\scripts\check-env.ps1"
param()

$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$Passes = 0
$Fails = 0
$Warns = 0

function Write-Check([string]$Kind, [string]$Label, [string]$Detail) {
    switch ($Kind) {
        'pass' { $script:Passes++; Write-Host ("[通过] " + $Label + "  " + $Detail) -ForegroundColor Green }
        'fail' { $script:Fails++; Write-Host ("[失败] " + $Label + "  " + $Detail) -ForegroundColor Red }
        'warn' { $script:Warns++; Write-Host ("[注意] " + $Label + "  " + $Detail) -ForegroundColor Yellow }
    }
}

function Test-Check([string]$Label, [bool]$Ok, [string]$Detail) {
    if ($Ok) { Write-Check 'pass' $Label $Detail } else { Write-Check 'fail' $Label $Detail }
}

# 通过 Electron 可执行文件以 Node 模式运行一段命令（ASAR 感知）
function Invoke-ElectronNode([string[]]$Arguments) {
    if (-not (Test-Path $env:DSH_NODE_EXECUTABLE)) { return $null }
    $start = [System.Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $env:DSH_NODE_EXECUTABLE
    $start.Arguments = ($Arguments | ForEach-Object { '"' + $_ + '"' }) -join ' '
    $start.Environment['ELECTRON_RUN_AS_NODE'] = '1'
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $start.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    try {
        $process = [System.Diagnostics.Process]::Start($start)
    } catch {
        return $null
    }
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $stdout = $process.StandardOutput.ReadToEnd()
    $process.WaitForExit()
    return [pscustomobject]@{ ExitCode = $process.ExitCode; Stdout = $stdout; Stderr = $stderrTask.Result }
}

Write-Host ""
Write-Host "=== DSH DeepSeek Pro 环境自检 ===" -ForegroundColor Cyan
Write-Host ""

# ── 1. DSH 环境变量 ────────────────────────────────────────────
Write-Host "── 1. DSH 环境变量" -ForegroundColor DarkGray
foreach ($name in @('DSH_HOME', 'DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_INSTALL_DIR', 'DSH_NODE_EXECUTABLE')) {
    $value = [System.Environment]::GetEnvironmentVariable($name)
    Test-Check $name (-not [string]::IsNullOrEmpty($value)) $value
}
# 注意：DSH_INSTALL_DIR 位于 app.asar 压缩包内，普通 PowerShell 的 Test-Path
# 看不到它；可访问性由下面第 2 步经 Electron（ASAR 感知）验证。

# ── 2. DSH 安装版本（经 Electron 读取 ASAR 内清单） ─────────────────
Write-Host ""
Write-Host "── 2. DSH 安装版本" -ForegroundColor DarkGray
$manifestScript = 'const fs=require(''node:fs'');const p=require(''node:path'');const m=JSON.parse(fs.readFileSync(p.join(process.argv[1],''package.json''),''utf8''));console.log(JSON.stringify({name:m.name,version:m.version}))'
$manifestProbe = Invoke-ElectronNode @('-e', $manifestScript, '--', $env:DSH_INSTALL_DIR)
if ($null -eq $manifestProbe) {
    Write-Check 'fail' "读取 DSH 安装清单" "无法启动 $env:DSH_NODE_EXECUTABLE"
} elseif ($manifestProbe.ExitCode -eq 0) {
    $cli = $manifestProbe.Stdout.Trim() | ConvertFrom-Json
    Test-Check "安装包名称" ($cli.name -eq '@deepseek-ai/dsh') $cli.name
    Test-Check "安装版本" ($null -ne $cli.version) $cli.version
} else {
    Write-Check 'fail' "读取 DSH 安装清单" $manifestProbe.Stderr
}

# ── 3. 插件安装器 pnpm 运行时 ───────────────────────────────────
Write-Host ""
Write-Host "── 3. 插件安装器 pnpm 运行时" -ForegroundColor DarkGray
$appAsarAt = $env:DSH_INSTALL_DIR.IndexOf('\app.asar')
$resPath = if ($appAsarAt -ge 0) { $env:DSH_INSTALL_DIR.Substring(0, $appAsarAt) } else { $env:DSH_INSTALL_DIR }
$pnpmEntry = Join-Path $resPath 'runtime\primary-runtime\dependencies\pnpm\bin\pnpm.mjs'
if (Test-Path $pnpmEntry) {
    Write-Check 'pass' "DSH 自带 pnpm" $pnpmEntry
} else {
    Write-Check 'fail' "DSH 自带 pnpm" "缺失：$pnpmEntry（插件安装将失败；修复：把全局 pnpm 复制到该目录）"
}
$nodeEntry = Join-Path $resPath 'runtime\primary-runtime\dependencies\node\bin\node.exe'
if (-not (Test-Path $nodeEntry)) {
    Write-Check 'warn' "DSH 自带 node" "缺失：$nodeEntry（部分插件安装流程可能改用 Electron 内嵌 Node）"
}

# ── 4. Electron / Node 运行探测 ─────────────────────────────────
Write-Host ""
Write-Host "── 4. Electron / Node 运行探测" -ForegroundColor DarkGray
$probe = Invoke-ElectronNode @('-e', 'console.log(JSON.stringify({electron:process.versions.electron||null,node:process.versions.node}))')
if ($null -eq $probe) {
    Write-Check 'fail' "Electron 运行探测" "无法启动 $env:DSH_NODE_EXECUTABLE"
} elseif ($probe.ExitCode -eq 0) {
    Test-Check "Electron 运行探测" $true ($probe.Stdout.Trim())
} else {
    Write-Check 'fail' "Electron 运行探测" $probe.Stderr
}

# ── 5. Profile 已装插件 ─────────────────────────────────────────
Write-Host ""
Write-Host "── 5. Profile 已装插件（$env:DSH_PROFILE_DIR）" -ForegroundColor DarkGray
$profileModules = Join-Path $env:DSH_PROFILE_DIR 'node_modules'
if (Test-Path $profileModules) {
    $plugins = Get-ChildItem $profileModules -Directory | Where-Object { $_.Name -notin @('.bin', '.pnpm') } | Select-Object -ExpandProperty Name
    Test-Check "Profile 插件目录" $true (($plugins | Measure-Object).Count.ToString() + " 个插件")
    $plugins | ForEach-Object { Write-Host ("       · " + $_) -ForegroundColor DarkGray }
    if ($plugins -contains '@jaychang1989') {
        Write-Check 'warn' "旧 Chat DeepSeek 存在" "新插件与其完全独立，本自检不会改动它"
    }
    if ($plugins -contains 'dsh-deepseek-pro') {
        Write-Check 'pass' "新插件已安装" "dsh-deepseek-pro"
    }
} else {
    Write-Check 'fail' "Profile 插件目录" "不存在：$profileModules"
}

# ── 6. 本项目文件 ───────────────────────────────────────────────
Write-Host ""
Write-Host "── 6. 本项目文件" -ForegroundColor DarkGray
$ProjectDir = Split-Path -Parent $PSScriptRoot
Test-Check "项目目录" (Test-Path $ProjectDir) $ProjectDir
foreach ($file in @('package.json', 'cordis.patch.yml', 'lib\index.js', 'lib\client.js', 'lib\sync\fingerprint.js', 'lib\sync\normalize.js', 'lib\sync\mapping-store.js', 'lib\sync\queue.js', 'lib\sync\engine.js', 'locale\en.json', 'locale\zh.json', 'icon.svg', 'NOTICE', 'scripts\dsp-manage.ps1')) {
    $path = Join-Path $ProjectDir $file
    Test-Check $file (Test-Path $path) $path
}
try {
    $pkg = Get-Content (Join-Path $ProjectDir 'package.json') -Raw | ConvertFrom-Json
    $patch = $pkg.dsh.bundle.patch
    $client = $pkg.dsh.client
    Test-Check "bundle 声明" ($null -ne $patch -and $null -ne $client -and $client.platform -eq 'web') "patch=$patch"
} catch {
    Write-Check 'fail' "解析 package.json" $_.Exception.Message
}

# ── 7. JavaScript 语法检查 ──────────────────────────────────────
Write-Host ""
Write-Host "── 7. JavaScript 语法检查" -ForegroundColor DarkGray
foreach ($file in @('lib\index.js', 'lib\client.js', 'lib\sync\fingerprint.js', 'lib\sync\normalize.js', 'lib\sync\mapping-store.js', 'lib\sync\queue.js', 'lib\sync\engine.js')) {
    $path = Join-Path $ProjectDir $file
    $result = Invoke-ElectronNode @('--check', $path)
    if ($null -eq $result) {
        Write-Check 'fail' $file "无法运行语法检查"
    } elseif ($result.ExitCode -eq 0) {
        Write-Check 'pass' $file "语法正确"
    } else {
        Write-Check 'fail' $file ($result.Stderr.Trim())
    }
}

# ── 8. 汇总 ─────────────────────────────────────────────────────
Write-Host ""
Write-Host "=== 自检结果：通过 $Passes 项，失败 $Fails 项，注意 $Warns 项 ===" -ForegroundColor Cyan
if ($Fails -eq 0) {
    Write-Host "环境就绪，可以进行安装与阶段 3 开发。" -ForegroundColor Green
} else {
    Write-Host "存在失败项，请先解决后再继续。" -ForegroundColor Red
}
Write-Host ""
exit $Fails
