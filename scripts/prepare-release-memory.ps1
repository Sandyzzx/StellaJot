#requires -Version 5.1
<#
.SYNOPSIS
    Prepare bundled local memory pack (BGE-small-zh-v1.5 INT8) for StellaJot builds.
.DESCRIPTION
    Validates or downloads model_quantized.onnx and vocab.txt into
    src-tauri/resources/memory-pack/bge-small-zh-v1.5/ using src-tauri/memory-pack-manifest.json
    and writes pack_meta.json with source="bundled".
#>
[CmdletBinding()]
param(
    [ValidateSet("hf-mirror", "huggingface")][string]$Mirror = "hf-mirror",
    [string]$SourceDir = "",
    [switch]$VerifyOnly
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$manifestPath = Join-Path $RepoRoot "src-tauri\memory-pack-manifest.json"
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    throw "缺少模型清单：$manifestPath"
}
$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$targetDir = Join-Path $RepoRoot ("src-tauri\resources\memory-pack\" + $manifest.packSubdir)
New-Item -ItemType Directory -Path $targetDir -Force | Out-Null

$baseUrl = if ($Mirror -eq "huggingface") { $manifest.huggingFaceBase } else { $manifest.hfMirrorBase }

foreach ($file in $manifest.files) {
    $dest = Join-Path $targetDir $file.name
    $needsFetch = $true
    if (Test-Path -LiteralPath $dest -PathType Leaf) {
        $len = (Get-Item -LiteralPath $dest).Length
        $hash = (Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash
        if ($len -eq [int64]$file.bytes -and $hash -eq ([string]$file.sha256).ToUpperInvariant()) {
            $needsFetch = $false
        }
    }
    if ($needsFetch) {
        if ($VerifyOnly) {
            throw "本地记忆模型缺失或校验不匹配：$dest（请先运行 scripts\prepare-release-memory.ps1）"
        }
        if (-not [string]::IsNullOrWhiteSpace($SourceDir)) {
            $src = Join-Path $SourceDir $file.name
            if (-not (Test-Path -LiteralPath $src -PathType Leaf)) {
                throw "源目录缺少文件：$src"
            }
            Copy-Item -LiteralPath $src -Destination $dest -Force
        } else {
            $url = $baseUrl + $file.remotePath
            Write-Host "[prepare-release-memory] 下载 $url -> $dest"
            Invoke-WebRequest -Uri $url -OutFile $dest -UseBasicParsing
        }
        $len = (Get-Item -LiteralPath $dest).Length
        $hash = (Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash
        if ($len -ne [int64]$file.bytes) {
            throw "文件大小不匹配：$dest（期望 $($file.bytes)，实际 $len）"
        }
        if ($hash -ne ([string]$file.sha256).ToUpperInvariant()) {
            throw "文件 SHA-256 校验失败：$dest（期望 $($file.sha256)，实际 $hash）"
        }
    }
}

$totalBytes = [int64]0
$metaFiles = @()
foreach ($file in $manifest.files) {
    $totalBytes += [int64]$file.bytes
    $metaFiles += [ordered]@{
        name = $file.name
        bytes = [int64]$file.bytes
        sha256 = ([string]$file.sha256).ToLowerInvariant()
    }
}
$packMeta = [ordered]@{
    modelId = $manifest.modelId
    modelName = $manifest.modelName
    dim = [int]$manifest.dim
    totalBytes = $totalBytes
    files = $metaFiles
    # 随包产物固定为 0，确保相同模型在跨版本构建时 pack_meta.json 哈希确定一致，
    # 从而让便携版自动更新能命中 5 MB 级 core 增量包而非重复下载全量模型。
    installedAt = 0
    source = "bundled"
}
$metaPath = Join-Path $targetDir "pack_meta.json"
$packMeta | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $metaPath -Encoding UTF8

$mib = [Math]::Round($totalBytes / 1MB, 2)
Write-Host "[prepare-release-memory] OK: verified $($manifest.modelName) ($mib MiB) at $targetDir"
