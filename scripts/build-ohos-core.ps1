#requires -Version 5.1
<#
.SYNOPSIS
    交叉编译星便签 Rust 核心静态库至 HarmonyOS ARM64 (`aarch64-unknown-linux-ohos`) 并同步离线前端包。
.DESCRIPTION
    自动探测 DevEco Studio（含 D:\Huawei\DevEco Studio 与 C:\Program Files\Huawei\DevEco Studio）中的
    HarmonyOS NDK，产出：
      - ohos-app/entry/src/main/cpp/prebuilt/arm64-v8a/libstellajot_ohos_napi.a
      - ohos-app/entry/src/main/resources/rawfile/webapp/*
    随后由 ohos-app 的 CMake + hvigorw 链接生成原生 N-API 模块 libstellajot_core.so 并打入 .hap。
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
    Write-Host "[1/3] 构建鸿蒙离线前端包 (pnpm run build:ohos)..."
    & pnpm.cmd run build:ohos
    if ($LASTEXITCODE -ne 0) { throw "前端离线包构建失败" }
}

if ([string]::IsNullOrWhiteSpace($OhosNdkHome) -or -not (Test-Path -LiteralPath $OhosNdkHome)) {
    $autoCandidates = @(
        "D:\Huawei\DevEco Studio\sdk\default\openharmony\native",
        "C:\Program Files\Huawei\DevEco Studio\sdk\default\openharmony\native",
        "D:\Program Files\Huawei\DevEco Studio\sdk\default\openharmony\native"
    )
    foreach ($cand in $autoCandidates) {
        if (Test-Path -LiteralPath $cand) {
            $OhosNdkHome = $cand
            break
        }
    }
}
if ([string]::IsNullOrWhiteSpace($OhosNdkHome) -or -not (Test-Path -LiteralPath $OhosNdkHome)) {
    throw "未找到 OHOS_NDK_HOME（请设置为 DevEco Studio SDK 的 openharmony/native 目录）"
}

$clang = Join-Path $OhosNdkHome "llvm\bin\clang.exe"
$ar = Join-Path $OhosNdkHome "llvm\bin\llvm-ar.exe"
$sysroot = Join-Path $OhosNdkHome "sysroot"
if (-not (Test-Path -LiteralPath $clang)) { throw "缺少 OHOS NDK clang：$clang" }

# 在 target/ohos-toolchain 生成无空格包装脚本，规避 DevEco Studio 路径空格导致 cc-rs / rustc 拆分参数。
$wrapperDir = Join-Path $RepoRoot "target\ohos-toolchain"
New-Item -ItemType Directory -Path $wrapperDir -Force | Out-Null
$clangWrap = Join-Path $wrapperDir "ohos-clang.cmd"
$arWrap = Join-Path $wrapperDir "ohos-ar.cmd"
Set-Content -LiteralPath $clangWrap -Encoding Ascii -Value "@echo off`r`n`"$clang`" --target=aarch64-linux-ohos --sysroot=`"$sysroot`" %*"
Set-Content -LiteralPath $arWrap -Encoding Ascii -Value "@echo off`r`n`"$ar`" %*"

Write-Host "[2/3] 交叉编译 crates/stellajot-ohos-napi (aarch64-unknown-linux-ohos, staticlib)..."
Write-Host "      NDK: $OhosNdkHome"
$env:CC_aarch64_unknown_linux_ohos = $clangWrap
$env:AR_aarch64_unknown_linux_ohos = $arWrap
$env:CARGO_TARGET_AARCH64_UNKNOWN_LINUX_OHOS_LINKER = $clangWrap
$env:CARGO_TARGET_AARCH64_UNKNOWN_LINUX_OHOS_AR = $arWrap
Remove-Item Env:CFLAGS_aarch64_unknown_linux_ohos -ErrorAction SilentlyContinue
Remove-Item Env:CARGO_TARGET_AARCH64_UNKNOWN_LINUX_OHOS_RUSTFLAGS -ErrorAction SilentlyContinue

& cargo build -p stellajot-ohos-napi --release --target aarch64-unknown-linux-ohos
if ($LASTEXITCODE -ne 0) { throw "Rust ARM64 OHOS 交叉编译失败" }

Write-Host "[3/3] 同步 libstellajot_ohos_napi.a 至 ohos-app/entry/src/main/cpp/prebuilt/arm64-v8a/..."
$libSrc = Join-Path $RepoRoot "target\aarch64-unknown-linux-ohos\release\libstellajot_ohos_napi.a"
if (-not (Test-Path -LiteralPath $libSrc)) {
    throw "未找到交叉编译产物：$libSrc"
}
$libDstDir = Join-Path $RepoRoot "ohos-app\entry\src\main\cpp\prebuilt\arm64-v8a"
New-Item -ItemType Directory -Path $libDstDir -Force | Out-Null
$libDst = Join-Path $libDstDir "libstellajot_ohos_napi.a"
Copy-Item -LiteralPath $libSrc -Destination $libDst -Force
$sizeMb = [math]::Round((Get-Item -LiteralPath $libDst).Length / 1MB, 2)
Write-Host "DONE: $libDst ($sizeMb MB)"
