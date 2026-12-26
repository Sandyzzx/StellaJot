#requires -Version 5.1
<#
.SYNOPSIS
    交叉编译星便签 Rust 核心至 HarmonyOS ARM64 (`aarch64-unknown-linux-ohos`) 并同步离线前端包。
.DESCRIPTION
    前置条件：
      1. 本机已安装 DevEco Studio / HarmonyOS SDK，并设置环境变量 OHOS_NDK_HOME（指向 native 目录）
      2. 已安装 Rust 目标：rustup target add aarch64-unknown-linux-ohos
    输出：
      - ohos-app/entry/libs/arm64-v8a/libstellajot_core.so
      - ohos-app/entry/src/main/resources/rawfile/webapp/*
#>
[CmdletBinding()]
param(
    [string]$OhosNdkHome = $env:OHOS_NDK_HOME,
    [switch]$SkipWebApp
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $RepoRoot

if (-not $SkipWebApp) {
    Write-Host "[1/3] 构建鸿蒙离线前端包 (npm run build:ohos)..."
    & pnpm.cmd run build:ohos
    if ($LASTEXITCODE -ne 0) { throw "前端离线包构建失败" }
}

if ([string]::IsNullOrWhiteSpace($OhosNdkHome) -or -not (Test-Path -LiteralPath $OhosNdkHome)) {
    throw "未找到 OHOS_NDK_HOME（请设置为 DevEco Studio SDK 的 native 目录，例如 C:\Program Files\Huawei\DevEco Studio\sdk\default\openharmony\native）"
}

$clang = Join-Path $OhosNdkHome "llvm\bin\clang.exe"
$ar = Join-Path $OhosNdkHome "llvm\bin\llvm-ar.exe"
$sysroot = Join-Path $OhosNdkHome "sysroot"
if (-not (Test-Path -LiteralPath $clang)) { throw "缺少 OHOS NDK clang：$clang" }

Write-Host "[2/3] 交叉编译 crates/stellajot-ohos-napi (aarch64-unknown-linux-ohos)..."
$env:CC_aarch64_unknown_linux_ohos = $clang
$env:AR_aarch64_unknown_linux_ohos = $ar
$env:CFLAGS_aarch64_unknown_linux_ohos = "--target=aarch64-linux-ohos --sysroot=$sysroot"
$env:CARGO_TARGET_AARCH64_UNKNOWN_LINUX_OHOS_LINKER = $clang
$env:CARGO_TARGET_AARCH64_UNKNOWN_LINUX_OHOS_RUSTFLAGS = "-C link-arg=--target=aarch64-linux-ohos -C link-arg=--sysroot=$sysroot"

& cargo build -p stellajot-ohos-napi --release --target aarch64-unknown-linux-ohos
if ($LASTEXITCODE -ne 0) { throw "Rust ARM64 OHOS 交叉编译失败" }

Write-Host "[3/3] 同步 libstellajot_core.so 至 ohos-app/entry/libs/arm64-v8a/..."
$soSrc = Join-Path $RepoRoot "target\aarch64-unknown-linux-ohos\release\libstellajot_ohos_napi.so"
$soDstDir = Join-Path $RepoRoot "ohos-app\entry\libs\arm64-v8a"
New-Item -ItemType Directory -Path $soDstDir -Force | Out-Null
Copy-Item -LiteralPath $soSrc -Destination (Join-Path $soDstDir "libstellajot_core.so") -Force
Write-Host "DONE: $(Join-Path $soDstDir 'libstellajot_core.so')"
