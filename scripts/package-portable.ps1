#requires -Version 5.1
<#
.SYNOPSIS
    Build and package a StellaJot Windows x64 portable release with the unified 0.1.<commit-count> version.
.DESCRIPTION
    - Version source: `git rev-list --count HEAD` (full history; shallow clones must be unshallowed first).
    - Dirty working trees are marked `-dev` (开发版) in the exe metadata, app display and package name.
    - Writes to `portable/StellaJot-v<version>-Windows-x64/` and `.zip`; refuses to overwrite an existing package.
    - Does not commit, push, stop running instances, or touch the user's real data directory / startup entries.
#>
[CmdletBinding()]
param(
    [ValidateSet("Release")][string]$Configuration = "Release",
    [string]$BuildDir = "src-tauri\target\portable-build"
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $RepoRoot
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
if (-not $env:CARGO_BUILD_JOBS) { $env:CARGO_BUILD_JOBS = "2" }

function Invoke-Git([string[]]$GitArgs) {
    $out = & git -C $RepoRoot @GitArgs 2>$null
    if ($LASTEXITCODE -ne 0) { throw "git $($GitArgs -join ' ') 失败" }
    return ($out | Out-String).Trim()
}

$shallow = Invoke-Git @("rev-parse", "--is-shallow-repository")
if ($shallow -eq "true") {
    throw "当前仓库为浅克隆，无法取得完整提交历史。请先执行 git fetch --unshallow 再打包（版本号规则 0.1.<提交总数>）。"
}
$count = [int64](Invoke-Git @("rev-list", "--count", "HEAD"))
$commit = Invoke-Git @("rev-parse", "--short=7", "HEAD")
$dirty = -not [string]::IsNullOrWhiteSpace((Invoke-Git @("status", "--porcelain")))
$baseVersion = "0.1.$count"
$version = if ($dirty) { "$baseVersion-dev" } else { $baseVersion }
$folderName = "StellaJot-v$version-Windows-x64"
$portableRoot = Join-Path $RepoRoot "portable"
$targetDir = Join-Path $portableRoot $folderName
$zipPath = Join-Path $portableRoot "$folderName.zip"
if ((Test-Path -LiteralPath $targetDir) -or (Test-Path -LiteralPath $zipPath)) {
    throw "目标发布包已存在：$folderName。为保护已有发布物，脚本拒绝覆盖；请先人工确认并移走旧包。"
}

Write-Host "[version] base=$baseVersion commit=$commit dirty=$dirty => $version"

& pnpm.cmd run build
if ($LASTEXITCODE -ne 0) { throw "前端构建失败" }

$env:STELLAJOT_COMMIT_COUNT = "$count"
# Keep the portable build isolated from a running target\release\stellajot.exe.
# build.rs supplies the version. custom-protocol embeds dist for offline startup.
$buildRoot = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($BuildDir)
& cargo build --manifest-path src-tauri/Cargo.toml --target-dir $buildRoot --release --features custom-protocol --locked
if ($LASTEXITCODE -ne 0) { throw "Tauri Release 构建失败" }

$exe = Join-Path $buildRoot "release\stellajot.exe"
if (-not (Test-Path -LiteralPath $exe)) { throw "未找到构建产物：$exe" }
$actualVersion = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
if ($actualVersion -ne $version) { throw "版本不匹配：$actualVersion / $version" }
$ocrSource = Join-Path $RepoRoot "src-tauri\resources\ocr"
foreach ($file in @("stellajot-ocr.exe", "libSkiaSharp.dll", "onnxruntime.dll", "onnxruntime_providers_shared.dll", "models\manifest.json")) {
    if (-not (Test-Path -LiteralPath (Join-Path $ocrSource $file) -PathType Leaf)) { throw "缺少 OCR 文件：$file" }
}
$models = Get-Content -LiteralPath (Join-Path $ocrSource "models\manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json
foreach ($model in $models.files) {
    $modelFile = Join-Path (Join-Path $ocrSource "models") $model.path
    if ((Get-FileHash -LiteralPath $modelFile -Algorithm SHA256).Hash -ne $model.sha256) { throw "OCR 模型校验失败：$modelFile" }
}

& (Join-Path $PSScriptRoot "prepare-release-memory.ps1") -VerifyOnly
if ($LASTEXITCODE -ne 0) { throw "本地记忆模型校验失败，请先运行 scripts\prepare-release-memory.ps1" }
$memorySource = Join-Path $RepoRoot "src-tauri\resources\memory-pack"

New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
Copy-Item -LiteralPath $exe -Destination (Join-Path $targetDir "stellajot.exe")
Copy-Item -LiteralPath $ocrSource -Destination (Join-Path $targetDir "ocr") -Recurse
Copy-Item -LiteralPath $memorySource -Destination (Join-Path $targetDir "memory-pack") -Recurse
$manifest = [ordered]@{
    version = $version
    baseVersion = $baseVersion
    commit = $commit
    commitCount = $count
    dirty = $dirty
    builtAt = (Get-Date).ToString("o")
}
$manifest | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath (Join-Path $targetDir "version.json") -Encoding UTF8

Compress-Archive -Path (Join-Path $targetDir "*") -DestinationPath $zipPath -CompressionLevel Optimal
$hash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash
$size = (Get-Item -LiteralPath $zipPath).Length
Write-Host "[package] $zipPath ($size bytes) sha256=$hash"
