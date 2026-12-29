#requires -Version 5.1
<#
.SYNOPSIS
    Build and package a StellaJot Windows x64 portable release under the unified tag/dev version rule.
.DESCRIPTION
    - Official release (`-ReleaseTag vX.Y.Z`): strict `vX.Y.Z` tag resolving to HEAD on a clean tree -> version `X.Y.Z`.
    - Dev build (no `-ReleaseTag`): `<Cargo.toml version>-dev.<short-sha>`.
    - Validates OCR models + bundled BGE memory pack SHA-256, verifies exe ProductVersion and clean contents
      (strictly `stellajot.exe`, `ocr/`, `memory-pack/`, `version.json`; no `data/`, logs or backups).
    - Outputs `portable/StellaJot-v<version>-Windows-x64.zip`, `.SHA256SUMS.txt` and
      `portable/stellajot-core-v<version>-Windows-x64.zip` (core: only `stellajot.exe` + `version.json`);
      refuses to overwrite existing files.
#>
[CmdletBinding()]
param(
    [ValidateSet("Release")][string]$Configuration = "Release",
    [string]$ReleaseTag = "",
    [string]$BuildDir = "src-tauri\target\portable-build"
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $RepoRoot
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
if (-not $env:CARGO_BUILD_JOBS -and -not $env:CI) { $env:CARGO_BUILD_JOBS = "2" }

function Invoke-Git([string[]]$GitArgs) {
    $out = & git -C $RepoRoot @GitArgs 2>$null
    if ($LASTEXITCODE -ne 0) { throw "git $($GitArgs -join ' ') 失败" }
    return ($out | Out-String).Trim()
}

$shallow = Invoke-Git @("rev-parse", "--is-shallow-repository")
if ($shallow -eq "true") {
    throw "当前仓库为浅克隆，无法取得完整提交历史。请先执行 git fetch --unshallow 再打包。"
}
$count = [int64](Invoke-Git @("rev-list", "--count", "HEAD"))
$commit = Invoke-Git @("rev-parse", "--short=7", "HEAD")
$fullCommit = Invoke-Git @("rev-parse", "HEAD")
$dirty = -not [string]::IsNullOrWhiteSpace((Invoke-Git @("status", "--porcelain")))

$cargoToml = Get-Content -LiteralPath (Join-Path $RepoRoot "src-tauri\Cargo.toml") -Raw -Encoding UTF8
$pkgMatch = [regex]::Match($cargoToml, '(?m)^version\s*=\s*"([^"]+)"')
if (-not $pkgMatch.Success) { throw "无法从 src-tauri\Cargo.toml 解析基准版本号" }
$cargoBaseVersion = $pkgMatch.Groups[1].Value

$trimmedTag = $ReleaseTag.Trim()
if (-not [string]::IsNullOrWhiteSpace($trimmedTag)) {
    if ($trimmedTag -notmatch '^v\d+\.\d+\.\d+$') {
        throw "正式发版标签必须为严格的 vX.Y.Z 格式，收到：$trimmedTag"
    }
    if ($dirty) {
        throw "正式发版要求工作区完全干净，检测到未提交改动，终止打包。"
    }
    $tagSha = Invoke-Git @("rev-parse", "--verify", "refs/tags/$trimmedTag^{commit}")
    if ($tagSha -ne $fullCommit) {
        throw "标签 $trimmedTag 指向提交 $tagSha 与当前 HEAD ($fullCommit) 不一致。"
    }
    $baseVersion = $trimmedTag.Substring(1)
    $version = $baseVersion
    $env:STELLAJOT_RELEASE_TAG = $trimmedTag
} else {
    $env:STELLAJOT_RELEASE_TAG = ""
    $exactTag = ""
    if (-not $dirty) {
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        $probe = & git -C $RepoRoot describe --tags --exact-match HEAD 2>$null
        $probeExit = $LASTEXITCODE
        $ErrorActionPreference = $prevEap
        if ($probeExit -eq 0) {
            $candidate = ($probe | Out-String).Trim()
            if ($candidate -match '^v\d+\.\d+\.\d+$') { $exactTag = $candidate }
        }
    }
    if (-not [string]::IsNullOrWhiteSpace($exactTag)) {
        $trimmedTag = $exactTag
        $baseVersion = $exactTag.Substring(1)
        $version = $baseVersion
        $env:STELLAJOT_RELEASE_TAG = $exactTag
    } else {
        $baseVersion = $cargoBaseVersion
        $version = "$baseVersion-dev.$commit"
    }
}

$folderName = "StellaJot-v$version-Windows-x64"
$coreFolderName = "stellajot-core-v$version-Windows-x64"
$portableRoot = Join-Path $RepoRoot "portable"
$targetDir = Join-Path $portableRoot $folderName
$zipPath = Join-Path $portableRoot "$folderName.zip"
$coreDir = Join-Path $portableRoot $coreFolderName
$coreZipPath = Join-Path $portableRoot "$coreFolderName.zip"
$sumsPath = Join-Path $portableRoot "$folderName.SHA256SUMS.txt"
if ((Test-Path -LiteralPath $targetDir) -or (Test-Path -LiteralPath $zipPath) -or (Test-Path -LiteralPath $coreDir) -or (Test-Path -LiteralPath $coreZipPath)) {
    throw "目标发布包已存在：$folderName / $coreFolderName。为保护已有发布物，脚本拒绝覆盖；请先人工确认并移走旧包。"
}

Write-Host "[version] base=$baseVersion tag='$trimmedTag' commit=$commit dirty=$dirty => $version"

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
if ($actualVersion -ne $version) { throw "可执行文件 ProductVersion 不匹配：$actualVersion / $version" }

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

& (Join-Path $PSScriptRoot "prepare-release-voice.ps1") -VerifyOnly
if ($LASTEXITCODE -ne 0) { throw "离线语音引擎包校验失败，请先运行 scripts\prepare-release-voice.ps1" }
$voiceSource = Join-Path $RepoRoot "src-tauri\resources\voice-pack"

New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
Copy-Item -LiteralPath $exe -Destination (Join-Path $targetDir "stellajot.exe")
Copy-Item -LiteralPath $ocrSource -Destination (Join-Path $targetDir "ocr") -Recurse
Copy-Item -LiteralPath $memorySource -Destination (Join-Path $targetDir "memory-pack") -Recurse
Copy-Item -LiteralPath $voiceSource -Destination (Join-Path $targetDir "voice-pack") -Recurse
$manifest = [ordered]@{
    version = $version
    baseVersion = $baseVersion
    releaseTag = $trimmedTag
    commit = $commit
    fullCommit = $fullCommit
    commitCount = $count
    dirty = $dirty
    builtAt = (Get-Date).ToString("o")
}
$manifest | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath (Join-Path $targetDir "version.json") -Encoding UTF8

# 白名单核验：打包目录顶层仅允许 stellajot.exe、ocr、memory-pack、voice-pack、version.json，禁止任何用户数据或日志混入。
$allowedTop = @("stellajot.exe", "ocr", "memory-pack", "voice-pack", "version.json")
$actualTop = @(Get-ChildItem -LiteralPath $targetDir -Force | Select-Object -ExpandProperty Name)
foreach ($entry in $actualTop) {
    if ($allowedTop -notcontains $entry) {
        throw "发布目录包含未授权项：$entry"
    }
}
$forbiddenFiles = @(Get-ChildItem -LiteralPath $targetDir -Recurse -File -Force | Where-Object {
    $_.Extension -in @(".db", ".db-wal", ".db-shm", ".log")
})
if ($forbiddenFiles.Count -gt 0) {
    throw "发布目录包含禁止的运行数据/日志：$($forbiddenFiles[0].FullName)"
}

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

function New-PosixZipFromDirectory {
    param(
        [Parameter(Mandatory = $true)][string]$SourceDir,
        [Parameter(Mandatory = $true)][string]$DestinationZip
    )
    if (Test-Path -LiteralPath $DestinationZip) {
        Remove-Item -LiteralPath $DestinationZip -Force
    }
    $rootFull = (Get-Item -LiteralPath $SourceDir).FullName.TrimEnd('\', '/')
    $rootPrefix = $rootFull + [System.IO.Path]::DirectorySeparatorChar
    $files = @(Get-ChildItem -LiteralPath $rootFull -Recurse -File -Force | Sort-Object FullName)
    $fs = [System.IO.File]::Open($DestinationZip, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::ReadWrite)
    try {
        $archive = New-Object System.IO.Compression.ZipArchive(
            $fs,
            [System.IO.Compression.ZipArchiveMode]::Create,
            $false,
            [System.Text.Encoding]::UTF8
        )
        try {
            foreach ($file in $files) {
                if (-not $file.FullName.StartsWith($rootPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
                    throw "打包文件路径异常：$($file.FullName)"
                }
                $rel = $file.FullName.Substring($rootPrefix.Length).Replace('\', '/')
                if ([string]::IsNullOrWhiteSpace($rel) -or $rel.Contains('\') -or $rel.StartsWith('/')) {
                    throw "非法 ZIP 条目路径：$rel"
                }
                [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
                    $archive,
                    $file.FullName,
                    $rel,
                    [System.IO.Compression.CompressionLevel]::Optimal
                ) | Out-Null
            }
        } finally {
            $archive.Dispose()
        }
    } finally {
        $fs.Dispose()
    }

    # 打包后复核：强制确认所有条目均使用 POSIX `/` 分隔符且无越界或 data 目录。
    $verify = [System.IO.Compression.ZipFile]::OpenRead($DestinationZip)
    try {
        foreach ($entry in $verify.Entries) {
            $n = $entry.FullName
            if ($n.Contains('\') -or $n.StartsWith('/') -or $n.Contains('..') -or $n -match '(?i)^data(/|$)') {
                throw "生成的更新包包含非法 ZIP 条目：$n"
            }
        }
    } finally {
        $verify.Dispose()
    }
}

New-PosixZipFromDirectory -SourceDir $targetDir -DestinationZip $zipPath
$hash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash
$size = (Get-Item -LiteralPath $zipPath).Length
$zipName = Split-Path -Leaf $zipPath
"$($hash.ToLowerInvariant())  $zipName" | Set-Content -LiteralPath $sumsPath -Encoding ASCII

# v0.2.2：增量主程序包（仅 stellajot.exe + version.json），供便携版自动更新按本地清单匹配时选用。
New-Item -ItemType Directory -Path $coreDir -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $targetDir "stellajot.exe") -Destination (Join-Path $coreDir "stellajot.exe")
Copy-Item -LiteralPath (Join-Path $targetDir "version.json") -Destination (Join-Path $coreDir "version.json")
$coreAllowedTop = @("stellajot.exe", "version.json")
$actualCoreTop = @(Get-ChildItem -LiteralPath $coreDir -Force | Select-Object -ExpandProperty Name)
foreach ($entry in $actualCoreTop) {
    if ($coreAllowedTop -notcontains $entry) {
        throw "增量主程序包包含未授权项：$entry"
    }
}
New-PosixZipFromDirectory -SourceDir $coreDir -DestinationZip $coreZipPath
$coreHash = (Get-FileHash -LiteralPath $coreZipPath -Algorithm SHA256).Hash
$coreSize = (Get-Item -LiteralPath $coreZipPath).Length
Remove-Item -LiteralPath $coreDir -Recurse -Force

# v0.5.0：同步生成 3 个独立离线引擎包 ZIP（供精简主程序包用户从更新站点按需单独下载）
$packSpecs = @(
    @{ SubDir = "ocr"; ZipName = "stellajot-pack-ocr-win-x64.zip" },
    @{ SubDir = "memory-pack"; ZipName = "stellajot-pack-memory-bge-small-zh-v1.5.zip" },
    @{ SubDir = "voice-pack"; ZipName = "stellajot-pack-voice-sensevoice-win-x64.zip" }
)
foreach ($spec in $packSpecs) {
    $packZip = Join-Path $portableRoot $spec.ZipName
    New-PosixZipFromDirectory -SourceDir (Join-Path $targetDir $spec.SubDir) -DestinationZip $packZip
    $packHash = (Get-FileHash -LiteralPath $packZip -Algorithm SHA256).Hash
    $packSize = (Get-Item -LiteralPath $packZip).Length
    Write-Host "[package-module] $packZip ($packSize bytes) sha256=$packHash"
}

Write-Host "[package] $zipPath ($size bytes) sha256=$hash"
Write-Host "[package-core] $coreZipPath ($coreSize bytes) sha256=$coreHash"
Write-Host "[sums]    $sumsPath"
