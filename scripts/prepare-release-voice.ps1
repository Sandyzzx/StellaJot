#requires -Version 5.1
<#
.SYNOPSIS
    Prepare bundled offline voice pack (SenseVoice-Small INT8 + sherpa-onnx v1.13.8 runtime) for StellaJot builds.
.DESCRIPTION
    Validates or downloads model.int8.onnx, tokens.txt and Windows x64 sherpa-onnx shared DLLs into
    src-tauri/resources/voice-pack/ using src-tauri/voice-pack-manifest.json and writes deterministic pack_meta.json.
#>
[CmdletBinding()]
param(
    [ValidateSet("github", "hf-mirror", "huggingface")][string]$Mirror = "github",
    [string]$SourceDir = "",
    [switch]$VerifyOnly
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$manifestPath = Join-Path $RepoRoot "src-tauri\voice-pack-manifest.json"
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    throw "缺少语音模型清单：$manifestPath"
}
$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$packBase = Join-Path $RepoRoot "src-tauri\resources\voice-pack"
$modelDir = Join-Path $packBase $manifest.packSubdir
$runtimeDir = Join-Path $packBase $manifest.runtimeSubdir
New-Item -ItemType Directory -Path $modelDir, $runtimeDir -Force | Out-Null

function Test-FileMatch([string]$Path, [int64]$ExpectedBytes, [string]$ExpectedSha) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    $len = (Get-Item -LiteralPath $Path).Length
    if ($len -ne $ExpectedBytes) { return $false }
    $hash = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
    return $hash -eq $ExpectedSha.ToUpperInvariant()
}

# 1) 检查或拉取 SenseVoice 模型文件
$missingModels = @()
foreach ($file in $manifest.modelFiles) {
    $dest = Join-Path $modelDir $file.name
    if (-not (Test-FileMatch $dest ([int64]$file.bytes) ([string]$file.sha256))) {
        $missingModels += $file
    }
}
if ($missingModels.Count -gt 0) {
    if ($VerifyOnly) {
        throw "离线语音模型缺失或校验不匹配：$($missingModels[0].name)（请先运行 scripts\prepare-release-voice.ps1）"
    }
    if (-not [string]::IsNullOrWhiteSpace($SourceDir)) {
        foreach ($file in $missingModels) {
            $src = Join-Path $SourceDir $file.name
            if (-not (Test-Path -LiteralPath $src -PathType Leaf)) { throw "源目录缺少文件：$src" }
            Copy-Item -LiteralPath $src -Destination (Join-Path $modelDir $file.name) -Force
        }
    } elseif ($Mirror -eq "github") {
        $tmpDir = Join-Path $env:TEMP ("stellajot-voice-model-" + [guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
        try {
            $arc = Join-Path $tmpDir "sensevoice.tar.bz2"
            Write-Host "[prepare-release-voice] 下载 $($manifest.modelArchiveUrl)"
            & curl.exe -fsSL -o $arc $manifest.modelArchiveUrl
            if ($LASTEXITCODE -ne 0) { throw "下载 SenseVoice 归档失败" }
            $arcSha = (Get-FileHash -LiteralPath $arc -Algorithm SHA256).Hash
            if ($arcSha -ne ([string]$manifest.modelArchiveSha256).ToUpperInvariant()) {
                throw "SenseVoice 归档 SHA-256 校验失败（实际 $arcSha）"
            }
            & tar.exe -xjf $arc -C $tmpDir
            if ($LASTEXITCODE -ne 0) { throw "解压 SenseVoice 归档失败" }
            foreach ($file in $manifest.modelFiles) {
                $found = Get-ChildItem -LiteralPath $tmpDir -Recurse -File -Filter $file.name | Select-Object -First 1
                if (-not $found) { throw "归档中未找到 $($file.name)" }
                Copy-Item -LiteralPath $found.FullName -Destination (Join-Path $modelDir $file.name) -Force
            }
        } finally {
            Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    } else {
        $baseUrl = if ($Mirror -eq "huggingface") { $manifest.huggingFaceBase } else { $manifest.hfMirrorBase }
        foreach ($file in $missingModels) {
            $url = $baseUrl + $file.remotePath
            $dest = Join-Path $modelDir $file.name
            Write-Host "[prepare-release-voice] 下载 $url -> $dest"
            & curl.exe -fsSL -A "Mozilla/5.0" -o $dest $url
            if ($LASTEXITCODE -ne 0) { throw "下载失败：$url" }
        }
    }
    foreach ($file in $manifest.modelFiles) {
        $dest = Join-Path $modelDir $file.name
        if (-not (Test-FileMatch $dest ([int64]$file.bytes) ([string]$file.sha256))) {
            throw "语音模型校验失败：$dest"
        }
    }
}

# 2) 检查或拉取 sherpa-onnx Windows x64 运行库 DLL
$missingRuntime = @()
foreach ($file in $manifest.runtimeFiles) {
    $dest = Join-Path $runtimeDir $file.name
    if (-not (Test-FileMatch $dest ([int64]$file.bytes) ([string]$file.sha256))) {
        $missingRuntime += $file
    }
}
if ($missingRuntime.Count -gt 0) {
    if ($VerifyOnly) {
        throw "离线语音运行库缺失或校验不匹配：$($missingRuntime[0].name)（请先运行 scripts\prepare-release-voice.ps1）"
    }
    $tmpDir = Join-Path $env:TEMP ("stellajot-voice-rt-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
    try {
        $arc = Join-Path $tmpDir "sherpa-runtime.tar.bz2"
        Write-Host "[prepare-release-voice] 下载 $($manifest.runtimeArchiveUrl)"
        & curl.exe -fsSL -o $arc $manifest.runtimeArchiveUrl
        if ($LASTEXITCODE -ne 0) { throw "下载 sherpa-onnx 运行库失败" }
        $arcSha = (Get-FileHash -LiteralPath $arc -Algorithm SHA256).Hash
        if ($arcSha -ne ([string]$manifest.runtimeArchiveSha256).ToUpperInvariant()) {
            throw "sherpa-onnx 运行库归档 SHA-256 校验失败（实际 $arcSha）"
        }
        & tar.exe -xjf $arc -C $tmpDir
        if ($LASTEXITCODE -ne 0) { throw "解压 sherpa-onnx 运行库失败" }
        foreach ($file in $manifest.runtimeFiles) {
            $found = Get-ChildItem -LiteralPath $tmpDir -Recurse -File -Filter $file.name | Select-Object -First 1
            if (-not $found) { throw "运行库归档中未找到 $($file.name)" }
            Copy-Item -LiteralPath $found.FullName -Destination (Join-Path $runtimeDir $file.name) -Force
        }
    } finally {
        Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    foreach ($file in $manifest.runtimeFiles) {
        $dest = Join-Path $runtimeDir $file.name
        if (-not (Test-FileMatch $dest ([int64]$file.bytes) ([string]$file.sha256))) {
            throw "语音运行库校验失败：$dest"
        }
    }
}

# 3) 写入确定性 pack_meta.json（installedAt=0 保证跨版本哈希稳定）
$totalBytes = [int64]0
$metaFiles = @()
foreach ($file in $manifest.modelFiles) {
    $totalBytes += [int64]$file.bytes
    $metaFiles += [ordered]@{
        name = $file.name
        bytes = [int64]$file.bytes
        sha256 = ([string]$file.sha256).ToLowerInvariant()
    }
}
foreach ($file in $manifest.runtimeFiles) {
    $totalBytes += [int64]$file.bytes
    $metaFiles += [ordered]@{
        name = "runtime/" + $file.name
        bytes = [int64]$file.bytes
        sha256 = ([string]$file.sha256).ToLowerInvariant()
    }
}
$packMeta = [ordered]@{
    modelId = $manifest.modelId
    modelName = $manifest.modelName
    runtimeVersion = $manifest.runtimeVersion
    totalBytes = $totalBytes
    files = $metaFiles
    installedAt = 0
    source = "bundled"
}
$metaPath = Join-Path $modelDir "pack_meta.json"
$packMeta | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $metaPath -Encoding UTF8

$mib = [Math]::Round($totalBytes / 1MB, 2)
Write-Host "[prepare-release-voice] OK: verified $($manifest.modelName) + sherpa-onnx $($manifest.runtimeVersion) ($mib MiB) at $packBase"
