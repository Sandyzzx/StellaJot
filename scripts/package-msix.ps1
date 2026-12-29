#requires -Version 5.1
<#
.SYNOPSIS
    Build and package a Microsoft Store compliant MSIX bundle for StellaJot (Windows x64).
.DESCRIPTION
    - Builds StellaJot with `--features custom-protocol,msix-store` (in-app self-updater disabled per Store Policy 10.2.7).
    - Validates OCR & bundled BGE memory-pack hashes and required Store visual tiles.
    - Renders `packaging/msix/AppxManifest.xml.template` and packs via Windows SDK `MakeAppx.exe`.
    - Optionally self-signs the MSIX package (`-SelfSign`) for local sideload testing.
#>
[CmdletBinding()]
param(
    [string]$PackageName = "Sandyzzx.StellaJot",
    [string]$Publisher = "CN=Sandyzzx",
    [string]$PublisherDisplayName = "Sandyzzx",
    [string]$BuildDir = "src-tauri\target\msix-build",
    [switch]$SelfSign,
    [switch]$StageOnly,
    [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $RepoRoot
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
if (-not $env:CARGO_BUILD_JOBS -and -not $env:CI) { $env:CARGO_BUILD_JOBS = "1" }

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

$cargoToml = Get-Content -LiteralPath (Join-Path $RepoRoot "src-tauri\Cargo.toml") -Raw -Encoding UTF8
$pkgMatch = [regex]::Match($cargoToml, '(?m)^version\s*=\s*"(\d+\.\d+\.\d+)"')
if (-not $pkgMatch.Success) { throw "无法从 src-tauri\Cargo.toml 解析 X.Y.Z 版本号" }
$baseVersion = $pkgMatch.Groups[1].Value
$msixVersion = "$baseVersion.0"
$commit = (& git -C $RepoRoot rev-parse --short=7 HEAD).Trim()

$makeAppx = Find-WindowsKitTool "MakeAppx.exe"
if (-not $StageOnly -and -not $makeAppx) {
    throw "未找到 Windows SDK MakeAppx.exe。请安装 Windows 10/11 SDK，或使用 -StageOnly 先校验清单与目录布局。"
}

$buildRoot = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($BuildDir)
if (-not $SkipBuild) {
    & npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw "前端构建失败" }
    & cargo build --manifest-path src-tauri/Cargo.toml --target-dir $buildRoot --release --features "custom-protocol,msix-store" --locked
    if ($LASTEXITCODE -ne 0) { throw "Tauri MSIX Store Release 构建失败" }
}

$exe = Join-Path $buildRoot "release\stellajot.exe"
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    throw "未找到 MSIX 构建产物：$exe"
}

$ocrSource = Join-Path $RepoRoot "src-tauri\resources\ocr"
$memorySource = Join-Path $RepoRoot "src-tauri\resources\memory-pack"
$iconsSource = Join-Path $RepoRoot "src-tauri\icons"

& (Join-Path $PSScriptRoot "prepare-release-memory.ps1") -VerifyOnly
if ($LASTEXITCODE -ne 0) { throw "本地记忆模型校验失败" }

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

if (Test-Path -LiteralPath $stageDir) {
    Remove-Item -LiteralPath $stageDir -Recurse -Force
}
New-Item -ItemType Directory -Path (Join-Path $stageDir "Assets") -Force | Out-Null

Copy-Item -LiteralPath $exe -Destination (Join-Path $stageDir "stellajot.exe")
Copy-Item -LiteralPath $ocrSource -Destination (Join-Path $stageDir "ocr") -Recurse
Copy-Item -LiteralPath $memorySource -Destination (Join-Path $stageDir "memory-pack") -Recurse

foreach ($asset in $requiredAssets) {
    Copy-Item -LiteralPath (Join-Path $iconsSource $asset) -Destination (Join-Path $stageDir "Assets\$asset")
}

# 可选：若工作区已准备 sherpa-onnx-c-api.dll，则随包内置（Policy 10.2.1 禁止运行时下载 DLL）。
$voiceDll = Join-Path $RepoRoot "src-tauri\resources\voice\sherpa-onnx-c-api.dll"
if (Test-Path -LiteralPath $voiceDll -PathType Leaf) {
    New-Item -ItemType Directory -Path (Join-Path $stageDir "voice") -Force | Out-Null
    Copy-Item -LiteralPath $voiceDll -Destination (Join-Path $stageDir "voice\sherpa-onnx-c-api.dll")
}

$versionInfo = [ordered]@{
    version = $baseVersion
    msixVersion = $msixVersion
    channel = "msix-store"
    commit = $commit
    builtAt = (Get-Date).ToString("o")
}
$versionInfo | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath (Join-Path $stageDir "version.json") -Encoding UTF8

$templatePath = Join-Path $RepoRoot "packaging\msix\AppxManifest.xml.template"
$manifestXml = Get-Content -LiteralPath $templatePath -Raw -Encoding UTF8
$manifestXml = $manifestXml.Replace("{{PACKAGE_NAME}}", $PackageName)
$manifestXml = $manifestXml.Replace("{{PUBLISHER}}", $Publisher)
$manifestXml = $manifestXml.Replace("{{PUBLISHER_DISPLAY_NAME}}", $PublisherDisplayName)
$manifestXml = $manifestXml.Replace("{{MSIX_VERSION}}", $msixVersion)
Set-Content -LiteralPath (Join-Path $stageDir "AppxManifest.xml") -Value $manifestXml -Encoding UTF8

Write-Host "[msix] staged -> $stageDir"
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

$hash = (Get-FileHash -LiteralPath $msixPath -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Host "[msix] OK -> $msixPath (SHA256: $hash)"
