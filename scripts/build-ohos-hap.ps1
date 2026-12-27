#requires -Version 5.1
<#
.SYNOPSIS
    一键构建星便签 StellaJot 鸿蒙客户端（离线前端包 + ARM64 Rust N-API 核心 + CMake libstellajot_core.so + .hap）。
.DESCRIPTION
    自动定位本机 DevEco Studio（含内置 JBR / Node / ohpm / hvigor / HarmonyOS NDK），
    默认产出：
      ohos-app/entry/build/default/outputs/default/entry-default-unsigned.hap
#>
[CmdletBinding()]
param(
    [ValidateSet("debug", "release")]
    [string]$BuildMode = "debug",
    [string]$DevEcoHome = $env:DEVECO_STUDIO_HOME,
    [switch]$SkipCore
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $RepoRoot

if ([string]::IsNullOrWhiteSpace($DevEcoHome) -or -not (Test-Path -LiteralPath $DevEcoHome)) {
    $candidates = @(
        "D:\Huawei\DevEco Studio",
        "C:\Program Files\Huawei\DevEco Studio",
        "D:\Program Files\Huawei\DevEco Studio"
    )
    foreach ($c in $candidates) {
        if (Test-Path -LiteralPath $c) {
            $DevEcoHome = $c
            break
        }
    }
}
if ([string]::IsNullOrWhiteSpace($DevEcoHome) -or -not (Test-Path -LiteralPath $DevEcoHome)) {
    throw "未找到 DevEco Studio 安装目录，请通过 -DevEcoHome 或 DEVECO_STUDIO_HOME 指定。"
}

$sdkHome = Join-Path $DevEcoHome "sdk"
$ndkHome = Join-Path $sdkHome "default\openharmony\native"
$jbrHome = Join-Path $DevEcoHome "jbr"
$nodeDir = Join-Path $DevEcoHome "tools\node"
$ohpmBin = Join-Path $DevEcoHome "tools\ohpm\bin"
$hvigorBin = Join-Path $DevEcoHome "tools\hvigor\bin"

if (-not $SkipCore) {
    & powershell -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "build-ohos-core.ps1") -OhosNdkHome $ndkHome
    if ($LASTEXITCODE -ne 0) { throw "Rust ARM64 核心与离线前端构建失败" }
}

$env:DEVECO_SDK_HOME = $sdkHome
$env:JAVA_HOME = $jbrHome
$env:PATH = "$jbrHome\bin;$nodeDir;$ohpmBin;$hvigorBin;$env:PATH"

Push-Location (Join-Path $RepoRoot "ohos-app")
try {
    Write-Host "[ohpm] 安装/同步鸿蒙依赖..."
    & (Join-Path $ohpmBin "ohpm.bat") install --all
    if ($LASTEXITCODE -ne 0) { throw "ohpm install 失败" }

    Write-Host "[hvigor] 编译并打包 HarmonyOS HAP (buildMode=$BuildMode)..."
    & (Join-Path $hvigorBin "hvigorw.bat") assembleHap --mode module -p product=default -p "buildMode=$BuildMode" --no-daemon
    if ($LASTEXITCODE -ne 0) { throw "hvigorw assembleHap 失败" }
} finally {
    Pop-Location
}

$outDir = Join-Path $RepoRoot "ohos-app\entry\build\default\outputs\default"
$haps = @(Get-ChildItem -LiteralPath $outDir -Filter "*.hap" -ErrorAction SilentlyContinue)
if ($haps.Count -eq 0) {
    throw "未在 $outDir 找到输出的 .hap 文件"
}
foreach ($hap in $haps) {
    $sha = (Get-FileHash -LiteralPath $hap.FullName -Algorithm SHA256).Hash
    $mb = [math]::Round($hap.Length / 1MB, 2)
    Write-Host "HAP_READY: $($hap.FullName) ($mb MB) SHA256=$sha"
}
