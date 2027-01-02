#requires -Version 5.1
<#
.SYNOPSIS
    Build and package a Microsoft Store compliant MSIX / MSIXUPLOAD bundle for StellaJot (Windows x64).
.DESCRIPTION
    - Builds StellaJot with `--features custom-protocol,msix-store` (in-app self-updater disabled per Store Policy 10.2.7).
    - Official release (`-ReleaseTag vX.Y.Z`): strict `vX.Y.Z` tag resolving to HEAD on a clean tree -> version `X.Y.Z`.
    - Validates OCR, bundled BGE memory-pack and SenseVoice voice-pack hashes plus required Store visual tiles.
    - Renders `packaging/msix/AppxManifest.xml.template` and packs via Windows SDK `MakeAppx.exe`.
    - Emits `StellaJot-v<version>-Windows-x64.msix` + `StellaJot-v<version>-Windows-x64.msixupload`
      (upload container accepted by Partner Center) + `*.msix.SHA256SUMS.txt`.
    - Optionally self-signs the MSIX package (`-SelfSign`) for local sideload testing.
#>
[CmdletBinding()]
param(
    [string]$PackageName = "Sandyzzx.45256D48ED829",
    [string]$Publisher = "CN=A7D28F08-C2D3-40EF-A9F5-A8952C5A6063",
    [string]$PublisherDisplayName = "Sandyzzx",
    [string]$DisplayName = "星便签",
    [string]$ShortName = "星便签",
    [string]$ReleaseTag = "",
    [string]$BuildDir = "src-tauri\target\msix-build",
    [switch]$SelfSign,
    [switch]$StageOnly,
    [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $RepoRoot
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
if (-not $env:CARGO_BUILD_JOBS -and -not $env:CI) { $env:CARGO_BUILD_JOBS = "2" }

function Find-WindowsKitTool([string]$ToolName) {
    $cmd = Get-Command $ToolName -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $kitsRoot = "${env:ProgramFiles(x86)}\Windows Kits\10\bin"
    if (Test-Path -LiteralPath $kitsRoot) {
        $found = Get-ChildItem -LiteralPath $kitsRoot -Directory |
            Sort-Object Name -Descending |
            ForEach-Object { Join-Path $_.FullName "x64\$ToolName" } |
            Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
            Select-Object -First 1
        if ($found) { return $found }
    }
    return $null
}

function Invoke-Git([string[]]$GitArgs) {
    $out = & git -C $RepoRoot @GitArgs 2>$null
    if ($LASTEXITCODE -ne 0) { throw "git $($GitArgs -join ' ') 失败" }
    return ($out | Out-String).Trim()
}

function Escape-Xml([string]$Value) {
    return [System.Security.SecurityElement]::Escape($Value)
}

$cargoToml = Get-Content -LiteralPath (Join-Path $RepoRoot "src-tauri\Cargo.toml") -Raw -Encoding UTF8
$pkgMatch = [regex]::Match($cargoToml, '(?m)^version\s*=\s*"(\d+\.\d+\.\d+)"')
if (-not $pkgMatch.Success) { throw "无法从 src-tauri\Cargo.toml 解析 X.Y.Z 版本号" }
$cargoBaseVersion = $pkgMatch.Groups[1].Value

$dirty = -not [string]::IsNullOrWhiteSpace((Invoke-Git @("status", "--porcelain")))
$commit = Invoke-Git @("rev-parse", "--short=7", "HEAD")
$fullCommit = Invoke-Git @("rev-parse", "HEAD")
$trimmedTag = $ReleaseTag.Trim()
$isRelease = $false
$baseVersion = $cargoBaseVersion

if (-not [string]::IsNullOrWhiteSpace($trimmedTag)) {
    if ($trimmedTag -notmatch '^v\d+\.\d+\.\d+$') {
        throw "正式发版标签必须为严格的 vX.Y.Z 格式，收到：$trimmedTag"
    }
    if ($dirty) {
        throw "正式发版要求工作区完全干净，检测到未提交改动，终止 MSIX 打包。"
    }
    $tagSha = Invoke-Git @("rev-parse", "--verify", "refs/tags/$trimmedTag^{commit}")
    if ($tagSha -ne $fullCommit) {
        throw "标签 $trimmedTag 指向提交 $tagSha 与当前 HEAD ($fullCommit) 不一致。"
    }
    $baseVersion = $trimmedTag.Substring(1)
    $env:STELLAJOT_RELEASE_TAG = $trimmedTag
    $isRelease = $true
} else {
    $env:STELLAJOT_RELEASE_TAG = ""
    if (-not $dirty) {
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        $probe = & git -C $RepoRoot describe --tags --exact-match HEAD 2>$null
        $probeExit = $LASTEXITCODE
        $ErrorActionPreference = $prevEap
        if ($probeExit -eq 0) {
            $candidate = ($probe | Out-String).Trim()
            if ($candidate -match '^v\d+\.\d+\.\d+$') {
                $trimmedTag = $candidate
                $baseVersion = $candidate.Substring(1)
                $env:STELLAJOT_RELEASE_TAG = $candidate
                $isRelease = $true
            }
        }
    }
}

$version = if ($isRelease) { $baseVersion } else { "$baseVersion-dev.$commit" }
$msixVersion = "$baseVersion.0"
if (-not $isRelease) {
    Write-Host "[msix] 警告：当前为开发构建（$version），manifest 版本仍为 $msixVersion；正式上架请使用干净的 vX.Y.Z 标签或 -ReleaseTag。"
}

$makeAppx = Find-WindowsKitTool "MakeAppx.exe"
if (-not $StageOnly -and -not $makeAppx) {
    throw "未找到 Windows SDK MakeAppx.exe。请安装 Windows 10/11 SDK，或使用 -StageOnly 先校验清单与目录布局。"
}

$buildRoot = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($BuildDir)
if (-not $SkipBuild) {
    if (Get-Command pnpm.cmd -ErrorAction SilentlyContinue) {
        & pnpm.cmd run build
    } else {
        & npm.cmd run build
    }
    if ($LASTEXITCODE -ne 0) { throw "前端构建失败" }
    & cargo build --manifest-path src-tauri/Cargo.toml --target-dir $buildRoot --release --features "custom-protocol,msix-store" --locked
    if ($LASTEXITCODE -ne 0) { throw "Tauri MSIX Store Release 构建失败" }
}

$exe = Join-Path $buildRoot "release\stellajot.exe"
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    throw "未找到 MSIX 构建产物：$exe"
}
$actualVersion = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
if ($isRelease -and $actualVersion -ne $version) {
    throw "MSIX 可执行文件 ProductVersion 不匹配：$actualVersion / $version"
}

$ocrSource = Join-Path $RepoRoot "src-tauri\resources\ocr"
$memorySource = Join-Path $RepoRoot "src-tauri\resources\memory-pack"
$voiceSource = Join-Path $RepoRoot "src-tauri\resources\voice-pack"
$iconsSource = Join-Path $RepoRoot "src-tauri\icons"

# 1) OCR：逐项核对 models/manifest.json 中每个模型文件的大小与 SHA-256。
foreach ($file in @("stellajot-ocr.exe", "libSkiaSharp.dll", "onnxruntime.dll", "onnxruntime_providers_shared.dll", "models\manifest.json")) {
    if (-not (Test-Path -LiteralPath (Join-Path $ocrSource $file) -PathType Leaf)) {
        throw "缺少 OCR 文件：$file"
    }
}
$ocrManifest = Get-Content -LiteralPath (Join-Path $ocrSource "models\manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json
if ($null -eq $ocrManifest.files -or @($ocrManifest.files).Count -lt 4) {
    throw "OCR models/manifest.json 未列出预期模型文件"
}
foreach ($model in $ocrManifest.files) {
    $modelFile = Join-Path (Join-Path $ocrSource "models") (([string]$model.path) -replace '/', '\')
    if (-not (Test-Path -LiteralPath $modelFile -PathType Leaf)) {
        throw "缺少 OCR 模型文件：$modelFile"
    }
    if ((Get-Item -LiteralPath $modelFile).Length -ne [int64]$model.bytes) {
        throw "OCR 模型大小校验失败：$modelFile"
    }
    if ((Get-FileHash -LiteralPath $modelFile -Algorithm SHA256).Hash -ne ([string]$model.sha256).ToUpperInvariant()) {
        throw "OCR 模型 SHA-256 校验失败：$modelFile"
    }
}

# 2) 本地语义模型与离线语音包（模型 + 运行库）完整性。
$global:LASTEXITCODE = 0
& (Join-Path $PSScriptRoot "prepare-release-memory.ps1") -VerifyOnly
if ($LASTEXITCODE -ne 0) { throw "本地记忆模型校验失败" }
$global:LASTEXITCODE = 0
& (Join-Path $PSScriptRoot "prepare-release-voice.ps1") -VerifyOnly
if ($LASTEXITCODE -ne 0) { throw "离线语音引擎包校验失败" }
foreach ($file in @(
    "runtime\sherpa-onnx-c-api.dll",
    "runtime\onnxruntime.dll",
    "sensevoice-small-int8\model.int8.onnx",
    "sensevoice-small-int8\tokens.txt"
)) {
    if (-not (Test-Path -LiteralPath (Join-Path $voiceSource $file) -PathType Leaf)) {
        throw "缺少随包内置的离线语音文件：voice-pack\$file"
    }
}

$requiredAssets = @(
    "StoreLogo.png",
    "Square44x44Logo.png",
    "Square71x71Logo.png",
    "Square150x150Logo.png",
    "Wide310x150Logo.png"
)
foreach ($asset in $requiredAssets) {
    if (-not (Test-Path -LiteralPath (Join-Path $iconsSource $asset) -PathType Leaf)) {
        throw "缺少 MSIX 图标资产：$asset（请先运行 python scripts\generate-icons.py）"
    }
}

$outRoot = Join-Path $RepoRoot "portable"
New-Item -ItemType Directory -Path $outRoot -Force | Out-Null
$stageDir = Join-Path $outRoot "msix-stage-v$baseVersion"
$msixPath = Join-Path $outRoot "StellaJot-v$baseVersion-Windows-x64.msix"
$uploadPath = Join-Path $outRoot "StellaJot-v$baseVersion-Windows-x64.msixupload"
$sumsPath = Join-Path $outRoot "StellaJot-v$baseVersion-Windows-x64.msix.SHA256SUMS.txt"

if (Test-Path -LiteralPath $stageDir) {
    Remove-Item -LiteralPath $stageDir -Recurse -Force
}
New-Item -ItemType Directory -Path (Join-Path $stageDir "Assets") -Force | Out-Null

Copy-Item -LiteralPath $exe -Destination (Join-Path $stageDir "stellajot.exe")
Copy-Item -LiteralPath $ocrSource -Destination (Join-Path $stageDir "ocr") -Recurse
Copy-Item -LiteralPath $memorySource -Destination (Join-Path $stageDir "memory-pack") -Recurse
Copy-Item -LiteralPath $voiceSource -Destination (Join-Path $stageDir "voice-pack") -Recurse
foreach ($asset in $requiredAssets) {
    Copy-Item -LiteralPath (Join-Path $iconsSource $asset) -Destination (Join-Path $stageDir "Assets\$asset")
}

# 白名单核验：仅允许运行文件、三类离线引擎与 Store 视觉资源；禁止混入本地运行数据或日志。
$allowedTop = @("stellajot.exe", "ocr", "memory-pack", "voice-pack", "Assets", "AppxManifest.xml", "version.json")
$forbiddenFiles = @(Get-ChildItem -LiteralPath $stageDir -Recurse -File -Force | Where-Object {
    $_.Extension -in @(".db", ".db-wal", ".db-shm", ".log")
})
if ($forbiddenFiles.Count -gt 0) {
    throw "MSIX 暂存目录包含禁止的运行数据/日志：$($forbiddenFiles[0].FullName)"
}

$versionInfo = [ordered]@{
    version = $version
    baseVersion = $baseVersion
    msixVersion = $msixVersion
    channel = "msix-store"
    packageName = $PackageName
    publisher = $Publisher
    commit = $commit
    builtAt = (Get-Date).ToString("o")
}
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$versionInfo | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath (Join-Path $stageDir "version.json") -Encoding UTF8

$templatePath = Join-Path $RepoRoot "packaging\msix\AppxManifest.xml.template"
$manifestXml = Get-Content -LiteralPath $templatePath -Raw -Encoding UTF8
$manifestXml = $manifestXml.Replace("{{PACKAGE_NAME}}", (Escape-Xml $PackageName))
$manifestXml = $manifestXml.Replace("{{PUBLISHER}}", (Escape-Xml $Publisher))
$manifestXml = $manifestXml.Replace("{{PUBLISHER_DISPLAY_NAME}}", (Escape-Xml $PublisherDisplayName))
$manifestXml = $manifestXml.Replace("{{DISPLAY_NAME}}", (Escape-Xml $DisplayName))
$manifestXml = $manifestXml.Replace("{{SHORT_NAME}}", (Escape-Xml $ShortName))
$manifestXml = $manifestXml.Replace("{{MSIX_VERSION}}", $msixVersion)
[System.IO.File]::WriteAllText((Join-Path $stageDir "AppxManifest.xml"), $manifestXml, $utf8NoBom)

$actualTop = @(Get-ChildItem -LiteralPath $stageDir -Force | Select-Object -ExpandProperty Name)
foreach ($entry in $actualTop) {
    if ($allowedTop -notcontains $entry) {
        throw "MSIX 暂存目录包含未授权项：$entry"
    }
}

Write-Host "[msix] staged -> $stageDir (package=$PackageName publisher=$Publisher version=$msixVersion)"
if ($StageOnly) {
    Write-Host "[msix] StageOnly 模式完成，跳过 MakeAppx 打包。"
    exit 0
}

if (Test-Path -LiteralPath $msixPath) {
    Remove-Item -LiteralPath $msixPath -Force
}
& $makeAppx pack /d $stageDir /p $msixPath /o
if ($LASTEXITCODE -ne 0) { throw "MakeAppx 打包失败" }

if ($SelfSign) {
    $signTool = Find-WindowsKitTool "SignTool.exe"
    if (-not $signTool) { throw "未找到 SignTool.exe，无法执行本地自签名" }
    $cert = Get-ChildItem Cert:\CurrentUser\My | Where-Object { $_.Subject -eq $Publisher } | Select-Object -First 1
    if (-not $cert) {
        $cert = New-SelfSignedCertificate `
            -Type Custom `
            -Subject $Publisher `
            -KeyUsage DigitalSignature `
            -FriendlyName "StellaJot Local MSIX Dev Cert" `
            -CertStoreLocation "Cert:\CurrentUser\My" `
            -TextExtension @("2.5.29.37={text}1.3.6.1.5.5.7.3.3", "2.5.29.19={text}")
        Write-Host "[msix] 已创建本地测试自签证书：$($cert.Thumbprint)"
    }
    & $signTool sign /fd SHA256 /sha1 $cert.Thumbprint $msixPath
    if ($LASTEXITCODE -ne 0) { throw "SignTool 签名失败" }
}

# 生成 Partner Center 可上传的 .msixupload（ZIP 容器，根目录仅包含 .msix 包）。
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
if (Test-Path -LiteralPath $uploadPath) {
    Remove-Item -LiteralPath $uploadPath -Force
}
$msixFileName = Split-Path -Leaf $msixPath
$fs = [System.IO.File]::Open($uploadPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::ReadWrite)
try {
    $archive = New-Object System.IO.Compression.ZipArchive(
        $fs,
        [System.IO.Compression.ZipArchiveMode]::Create,
        $false,
        [System.Text.Encoding]::UTF8
    )
    try {
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $archive,
            $msixPath,
            $msixFileName,
            [System.IO.Compression.CompressionLevel]::Optimal
        ) | Out-Null
    } finally {
        $archive.Dispose()
    }
} finally {
    $fs.Dispose()
}
$verifyUpload = [System.IO.Compression.ZipFile]::OpenRead($uploadPath)
try {
    $entries = @($verifyUpload.Entries | ForEach-Object { $_.FullName })
    if ($entries.Count -ne 1 -or $entries[0] -ne $msixFileName) {
        throw "MSIXUPLOAD 结构异常：$($entries -join ', ')"
    }
} finally {
    $verifyUpload.Dispose()
}

$msixHash = (Get-FileHash -LiteralPath $msixPath -Algorithm SHA256).Hash.ToLowerInvariant()
$uploadHash = (Get-FileHash -LiteralPath $uploadPath -Algorithm SHA256).Hash.ToLowerInvariant()
$msixBytes = (Get-Item -LiteralPath $msixPath).Length
$uploadBytes = (Get-Item -LiteralPath $uploadPath).Length
@(
    "$msixHash  $msixFileName",
    "$uploadHash  $(Split-Path -Leaf $uploadPath)"
) | Set-Content -LiteralPath $sumsPath -Encoding ASCII

Write-Host "[msix] OK -> $msixPath ($msixBytes bytes, SHA256: $msixHash)"
Write-Host "[msixupload] OK -> $uploadPath ($uploadBytes bytes, SHA256: $uploadHash)"
Write-Host "[msix-sums] OK -> $sumsPath"
