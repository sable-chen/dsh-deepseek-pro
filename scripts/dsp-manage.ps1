# dsh-deepseek-pro 一键安装管理工具（独立于旧 Chat DeepSeek）
#
# 用法（直接复制到 PowerShell）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File "<项目>\scripts\dsp-manage.ps1" check
#   powershell -NoProfile -ExecutionPolicy Bypass -File "<项目>\scripts\dsp-manage.ps1" status
#   powershell -NoProfile -ExecutionPolicy Bypass -File "<项目>\scripts\dsp-manage.ps1" verify
#   powershell -NoProfile -ExecutionPolicy Bypass -File "<项目>\scripts\dsp-manage.ps1" backup
#   powershell -NoProfile -ExecutionPolicy Bypass -File "<项目>\scripts\dsp-manage.ps1" install
#   powershell -NoProfile -ExecutionPolicy Bypass -File "<项目>\scripts\dsp-manage.ps1" update
#   powershell -NoProfile -ExecutionPolicy Bypass -File "<项目>\scripts\dsp-manage.ps1" repair
#   powershell -NoProfile -ExecutionPolicy Bypass -File "<项目>\scripts\dsp-manage.ps1" uninstall
#   powershell -NoProfile -ExecutionPolicy Bypass -File "<项目>\scripts\dsp-manage.ps1" list-backups
#   powershell -NoProfile -ExecutionPolicy Bypass -File "<项目>\scripts\dsp-manage.ps1" rollback -BackupName <备份目录名>
#
# 安全约定：
#   - 任何会改动的操作（install/update/uninstall/repair/rollback）都先自动备份；
#   - 绝不修改 cordis.patch.yml、绝不修改其他插件的任何文件；
#   - 卸载永远保留数据目录（登录快照、映射、媒体、备份），并提示可手动删除；
#   - bundle 注册（插件出现在 DSH 插件列表）由 DSH 插件页/插件管理器负责，
#     本工具只管理包依赖与文件级备份回滚。

param(
    [Parameter(Position = 0)]
    [ValidateSet('check', 'status', 'verify', 'backup', 'install', 'update', 'repair', 'rollback', 'uninstall', 'list-backups', 'reset-sync')]
    [string]$Action = 'status',

    [Parameter()]
    [string]$BackupName = '',

    [Parameter()]
    [string]$Title = '',

    [Parameter()]
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

# ── 路径 ─────────────────────────────────────────────────────────
$ProjectDir = Split-Path -Parent $PSScriptRoot
$DshHome = $env:DSH_HOME
if ([string]::IsNullOrEmpty($DshHome)) { $DshHome = Join-Path $env:USERPROFILE '.dsh' }
$DataDir = Join-Path $DshHome 'dsh-deepseek-pro'
$BackupsRoot = Join-Path $DataDir 'backups'
$ProfileDir = $env:DSH_PROFILE_DIR
if ([string]::IsNullOrEmpty($ProfileDir)) { $ProfileDir = Join-Path $DshHome 'profiles\desktop' }
$ProfilePkg = Join-Path $ProfileDir 'package.json'
$NodeExec = $env:DSH_NODE_EXECUTABLE

function Write-Ok([string]$Text) { Write-Host ("[成功] " + $Text) -ForegroundColor Green }
function Write-Fail([string]$Text) { Write-Host ("[失败] " + $Text) -ForegroundColor Red }
function Write-Info([string]$Text) { Write-Host ("[信息] " + $Text) -ForegroundColor Cyan }
function Write-Step([string]$Text) { Write-Host ("── " + $Text) -ForegroundColor DarkGray }

# 通过 Electron 可执行文件以 Node 模式运行一段命令
function Invoke-ElectronNode([string[]]$Arguments) {
    if ([string]::IsNullOrEmpty($NodeExec) -or -not (Test-Path $NodeExec)) { return $null }
    $start = [System.Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $NodeExec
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

function Get-SourceVersion {
    try {
        return (Get-Content (Join-Path $ProjectDir 'package.json') -Raw | ConvertFrom-Json).version
    } catch {
        return 'unknown'
    }
}

function Get-InstalledInfo {
    if (-not (Test-Path $ProfilePkg)) { return $null }
    try {
        $pkg = Get-Content $ProfilePkg -Raw | ConvertFrom-Json
        $spec = $pkg.dependencies.'dsh-deepseek-pro'
        $linkTarget = $null
        if ($spec -match '^link:(.*)$') { $linkTarget = $Matches[1].Replace('/', '\') }
        return [pscustomobject]@{ Spec = $spec; LinkTarget = $linkTarget }
    } catch {
        return $null
    }
}

# ── 校验：SHA256 清单 + 语法 ────────────────────────────────────
function Invoke-Verify {
    Write-Step "1. 校验 SHA256 清单"
    $sums = Join-Path $ProjectDir 'SHA256SUMS.txt'
    if (-not (Test-Path $sums)) { Write-Fail "缺少 SHA256SUMS.txt"; return 1 }
    $bad = 0
    foreach ($line in (Get-Content $sums)) {
        if ($line.Trim() -eq '') { continue }
        $parts = $line.Trim() -split '  '
        if ($parts.Count -lt 2) { $bad++; Write-Fail ("清单行格式错误: " + $line); continue }
        $expected = $parts[0].Trim()
        $rel = $parts[1].Trim()
        $file = Join-Path $ProjectDir $rel
        if (-not (Test-Path $file)) { $bad++; Write-Fail ("文件缺失: " + $rel); continue }
        $actual = (Get-FileHash $file -Algorithm SHA256).Hash
        if ($actual -ne $expected) { $bad++; Write-Fail ("校验不符: " + $rel) } else { Write-Ok ("校验通过: " + $rel) }
    }
    Write-Step "2. JavaScript 语法检查"
    $jsFiles = @('lib\index.js', 'lib\client.js', 'lib\sync\fingerprint.js', 'lib\sync\normalize.js', 'lib\sync\mapping-store.js', 'lib\sync\queue.js', 'lib\sync\engine.js')
    foreach ($rel in $jsFiles) {
        $file = Join-Path $ProjectDir $rel
        $result = Invoke-ElectronNode @('--check', $file)
        if ($null -eq $result) { $bad++; Write-Fail ("无法运行语法检查: " + $rel) }
        elseif ($result.ExitCode -ne 0) { $bad++; Write-Fail ("语法错误: " + $rel); Write-Host $result.Stderr }
        else { Write-Ok ("语法正确: " + $rel) }
    }
    if ($bad -eq 0) { Write-Ok "校验全部通过"; return 0 } else { Write-Fail ("共 $bad 项未通过"); return 1 }
}

# ── 备份：项目目录 + 数据目录 ────────────────────────────────────
function Invoke-Backup {
    $ts = Get-Date -Format 'yyyyMMdd-HHmmss'
    $dest = Join-Path $BackupsRoot $ts
    $projDest = Join-Path $dest 'project'
    $dataDest = Join-Path $dest 'data'
    New-Item -ItemType Directory -Force -Path $projDest | Out-Null
    Copy-Item (Join-Path $ProjectDir '*') $projDest -Recurse -Force -ErrorAction SilentlyContinue
    if (Test-Path $DataDir) {
        New-Item -ItemType Directory -Force -Path $dataDest | Out-Null
        # 排除 backups 子目录：备份自包含会导致体积指数膨胀
        Get-ChildItem $DataDir -Force | Where-Object { $_.Name -ne 'backups' } | ForEach-Object {
            Copy-Item $_.FullName $dataDest -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    $manifest = @{
        at = (Get-Date).ToString('o')
        sourceVersion = Get-SourceVersion
        project = $ProjectDir
        dataDir = $DataDir
        dataBackedUp = (Test-Path $DataDir)
    }
    $manifest | ConvertTo-Json | Set-Content (Join-Path $dest 'manifest.json') -Encoding UTF8
    Write-Ok ("备份完成: " + $dest)
    return $dest
}

# ── 状态 ─────────────────────────────────────────────────────────
function Invoke-Status {
    Write-Step "插件状态"
    Write-Info ("项目目录: " + $ProjectDir)
    Write-Info ("源版本:   " + (Get-SourceVersion))
    $installed = Get-InstalledInfo
    if ($null -eq $installed) {
        Write-Info "安装状态: 未安装（profile package.json 无依赖记录）"
    } else {
        Write-Info ("安装状态: 已安装（依赖: " + $installed.Spec + "）")
        if ($null -ne $installed.LinkTarget) {
            if ($installed.LinkTarget -eq $ProjectDir) { Write-Ok "链接目标与项目目录一致（改代码即改插件，重启 DSH 生效）" }
            else { Write-Fail ("链接目标不一致: " + $installed.LinkTarget) }
        }
    }
    Write-Step "数据目录"
    if (Test-Path $DataDir) {
        $files = Get-ChildItem $DataDir -File -ErrorAction SilentlyContinue
        Write-Info ("数据目录存在: " + $DataDir)
        Write-Info ("文件: " + (($files | ForEach-Object { $_.Name }) -join '、'))
    } else {
        Write-Info ("数据目录尚未创建（首次同步/登录后生成）: " + $DataDir)
    }
    Write-Step "备份"
    if (Test-Path $BackupsRoot) {
        $backups = Get-ChildItem $BackupsRoot -Directory | Sort-Object Name -Descending
        Write-Info ("备份数量: " + $backups.Count)
        $backups | Select-Object -First 5 | ForEach-Object { Write-Info ("  " + $_.Name) }
    } else {
        Write-Info "尚无备份"
    }
    return 0
}

# ── 备份列表 ─────────────────────────────────────────────────────
function Invoke-ListBackups {
    if (-not (Test-Path $BackupsRoot)) { Write-Info "尚无备份"; return 0 }
    Get-ChildItem $BackupsRoot -Directory | Sort-Object Name -Descending | ForEach-Object {
        $manifest = Join-Path $_.FullName 'manifest.json'
        $version = ''
        if (Test-Path $manifest) {
            try { $version = ' v' + ((Get-Content $manifest -Raw | ConvertFrom-Json).sourceVersion) } catch {}
        }
        Write-Info ($_.Name + $version)
    }
    return 0
}

# ── 恢复项目文件（rollback / repair 共用） ──────────────────────
function Restore-ProjectFrom([string]$backupDir) {
    $projBackup = Join-Path $backupDir 'project'
    if (-not (Test-Path $projBackup)) { throw "备份中没有项目目录: $projBackup" }
    # 先备份现状，再覆盖（回滚也能回滚）
    $guard = Invoke-Backup
    Copy-Item (Join-Path $projBackup '*') $ProjectDir -Recurse -Force
    Write-Ok ("项目文件已从备份恢复: " + $projBackup)
    Write-Info ("恢复前的状态保存在: " + $guard)
    return 0
}

# ── 安装 / 更新（pnpm 链接 + 自动回滚） ─────────────────────────
function Invoke-InstallOrUpdate([bool]$IsUpdate) {
    $label = if ($IsUpdate) { 'update' } else { 'install' }
    Write-Step "1. 校验"
    if (-not $Force) {
        $ok = Invoke-Verify
        if ($ok -ne 0) { Write-Fail "校验未通过，中止。可用 -Force 跳过（不推荐）。"; return 1 }
    } else {
        Write-Info "已使用 -Force，跳过校验"
    }
    Write-Step "2. 自动备份"
    Invoke-Backup | Out-Null
    Write-Step "3. pnpm 安装/更新依赖"
    $pnpm = Get-Command pnpm -ErrorAction SilentlyContinue
    if ($null -eq $pnpm) {
        Write-Fail "未找到 pnpm（PATH 中没有）。请先安装 Node.js 与 pnpm，或改用 DSH 内插件页安装。"
        return 1
    }
    $guardPkg = Join-Path $env:TEMP ('dsp-profile-package-' + (Get-Date -Format 'HHmmss') + '.json')
    $guardLock = Join-Path $env:TEMP ('dsp-pnpm-lock-' + (Get-Date -Format 'HHmmss') + '.yaml')
    Copy-Item $ProfilePkg $guardPkg -Force -ErrorAction SilentlyContinue
    $lockFile = Join-Path $ProfileDir 'pnpm-lock.yaml'
    Copy-Item $lockFile $guardLock -Force -ErrorAction SilentlyContinue
    Push-Location $ProfileDir
    try {
        & pnpm add ($ProjectDir) --silent 2>&1 | Out-String | Write-Host
        if ($LASTEXITCODE -ne 0) { throw "pnpm 退出码 $LASTEXITCODE" }
    } catch {
        Pop-Location
        Write-Fail ("$label 失败，自动回滚中… " + $_.Exception.Message)
        try { & pnpm remove dsh-deepseek-pro --silent 2>&1 | Out-Null } catch {}
        if (Test-Path $guardPkg) { Copy-Item $guardPkg $ProfilePkg -Force }
        if (Test-Path $guardLock) { Copy-Item $guardLock $lockFile -Force }
        Write-Ok "已回滚到操作前状态"
        return 1
    }
    Pop-Location
    Write-Ok ($label + " 完成")
    Write-Info "注意：bundle 注册由 DSH 插件页/插件管理器负责；若已注册（插件列表中可见），本步只需重启 DSH 生效。"
    return 0
}

# ── 卸载（保留数据） ────────────────────────────────────────────
function Invoke-Uninstall {
    Write-Step "1. 自动备份"
    Invoke-Backup | Out-Null
    Write-Step "2. 移除依赖"
    $pnpm = Get-Command pnpm -ErrorAction SilentlyContinue
    if ($null -eq $pnpm) {
        Write-Fail "未找到 pnpm，无法自动移除依赖。请手动删除 profile package.json 中的 dsh-deepseek-pro 依赖项。"
        return 1
    }
    Push-Location $ProfileDir
    try {
        & pnpm remove dsh-deepseek-pro --silent 2>&1 | Out-String | Write-Host
        if ($LASTEXITCODE -ne 0) { throw "pnpm 退出码 $LASTEXITCODE" }
    } catch {
        Pop-Location
        Write-Fail ("卸载失败: " + $_.Exception.Message)
        return 1
    }
    Pop-Location
    Write-Ok "卸载完成（bundle 注册请在 DSH 插件页一并移除）"
    Write-Info ("用户数据已保留: " + $DataDir)
    Write-Info "如确认不再需要，可手动删除该目录；备份在其 backups 子目录内。"
    return 0
}

# ── 主流程 ───────────────────────────────────────────────────────
switch ($Action) {
    'check' {
        $checkScript = Join-Path $PSScriptRoot 'check-env.ps1'
        if (Test-Path $checkScript) { & $checkScript; exit $LASTEXITCODE }
        else { Write-Fail "缺少 check-env.ps1"; exit 1 }
    }
    'status' { exit (Invoke-Status) }
    'verify' { exit (Invoke-Verify) }
    'backup' { $null = Invoke-Backup; exit 0 }
    'list-backups' { exit (Invoke-ListBackups) }
    'install' { exit (Invoke-InstallOrUpdate $false) }
    'update' { exit (Invoke-InstallOrUpdate $true) }
    'uninstall' { exit (Invoke-Uninstall) }
    'repair' {
        Write-Step "1. 校验"
        $ok = Invoke-Verify
        if ($ok -eq 0) { Write-Ok "文件完好，无需修复"; exit 0 }
        Write-Step "2. 从最新备份恢复"
        if (-not (Test-Path $BackupsRoot)) { Write-Fail "没有备份可用来修复"; exit 1 }
        $latest = Get-ChildItem $BackupsRoot -Directory | Sort-Object Name -Descending | Select-Object -First 1
        if ($null -eq $latest) { Write-Fail "没有备份可用来修复"; exit 1 }
        try {
            Restore-ProjectFrom $latest.FullName | Out-Null
            $again = Invoke-Verify
            if ($again -eq 0) { Write-Ok "修复完成，校验通过"; exit 0 }
            else { Write-Fail "修复后校验仍未通过，请检查备份完整性"; exit 1 }
        } catch {
            Write-Fail ("修复失败: " + $_.Exception.Message)
            exit 1
        }
    }
    'rollback' {
        if ([string]::IsNullOrEmpty($BackupName)) {
            Write-Fail "请用 -BackupName <备份目录名> 指定备份（先运行 list-backups 查看）。"
            exit 1
        }
        $target = Join-Path $BackupsRoot $BackupName
        if (-not (Test-Path $target)) { Write-Fail ("备份不存在: " + $target); exit 1 }
        try {
            Restore-ProjectFrom $target | Out-Null
            Write-Ok "回滚完成，重启 DSH 后生效"
            exit 0
        } catch {
            Write-Fail ("回滚失败: " + $_.Exception.Message)
            exit 1
        }
    }
    'reset-sync' {
        if ([string]::IsNullOrEmpty($Title)) {
            Write-Fail "请用 -Title <会话标题> 指定要重导的会话（先运行 status 查看已同步会话）。"
            exit 1
        }
        $mapFile = Join-Path $env:DSH_HOME 'dsh-deepseek-pro\mappings.json'
        if (-not (Test-Path $mapFile)) { Write-Fail "没有同步映射文件：$mapFile"; exit 1 }
        $json = Get-Content $mapFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $target = $null
        foreach ($prop in $json.entries.PSObject.Properties) {
            if ($prop.Value.title -eq $Title) { $target = $prop; break }
        }
        if ($null -eq $target) { Write-Fail "映射里没有标题为「$Title」的会话"; exit 1 }
        $ts = Get-Date -Format 'yyyyMMdd-HHmmss'
        $dst = Join-Path $env:DSH_HOME ("dsh-deepseek-pro\backups\reset-$ts")
        New-Item -ItemType Directory -Force -Path $dst | Out-Null
        $sid = $target.Value.sessionId
        if ($sid) {
            $dir = Get-ChildItem (Join-Path $env:DSH_HOME 'sessions') -Recurse -Directory -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -eq $sid } | Select-Object -First 1
            if ($dir) {
                Move-Item $dir.FullName (Join-Path $dst $sid) -Force
                Write-Ok ("旧会话已移出: " + $dir.FullName + " -> " + $dst)
            }
        }
        $target.Value.sessionId = $null
        $target.Value.synced = @()
        $target.Value.syncedCount = 0
        $target.Value.turns = 0
        $target.Value.status = 'new'
        $target.Value.error = ''
        $json | ConvertTo-Json -Depth 10 | Set-Content $mapFile -Encoding UTF8
        Write-Ok ("已重置「$Title」的同步映射；重启 DSH 后在同步面板重新同步该会话即可完整重导（不产生重复）。")
        exit 0
    }
}