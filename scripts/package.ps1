# dsh-deepseek-pro —— 打包为可分发 tgz（与 link 安装并行，互不影响）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package.ps1
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$root = Split-Path -Parent $PSScriptRoot
$pkg = Get-Content (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$version = $pkg.version
$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Force -Path $dist | Out-Null
$name = "dsh-deepseek-pro-$version"
$stage = Join-Path $env:TEMP $name
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Force -Path $stage | Out-Null
$include = @('package.json','cordis.patch.yml','lib','locale','icon.svg','NOTICE','README.md','CHANGELOG.md','SHA256SUMS.txt','docs','scripts')
foreach ($item in $include) {
  $src = Join-Path $root $item
  if (Test-Path $src) { Copy-Item $src (Join-Path $stage $item) -Recurse -Force }
}
$tgz = Join-Path $dist "$name.tgz"
if (Test-Path $tgz) { Remove-Item $tgz -Force }
& tar -czf $tgz -C $stage .
if ($LASTEXITCODE -ne 0) { Write-Host "[失败] tar 打包失败" -ForegroundColor Red; exit 1 }
$hash = (Get-FileHash $tgz -Algorithm SHA256).Hash
Write-Host "[成功] 已生成: $tgz"
Write-Host "[信息] SHA256: $hash"
Write-Host "[提示] 安装: pnpm add <tgz 路径> 或 dsp-manage.ps1 install"
