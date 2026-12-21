#requires -Version 5.1
<#
.SYNOPSIS
    Prepare offline OCR resources for StellaJot release builds.
.DESCRIPTION
    Validates ocr-worker/publish/win-x64/stellajot-ocr.exe and models/manifest.json
    (file presence, byte length and SHA-256 for every manifest entry), then copies the
    whole self-contained publish directory to src-tauri/resources/ocr so that
    `tauri build` / `cargo build` packaging can bundle it as the `ocr` resource folder.
#>
[CmdletBinding()]
param(
    [string]$RepoRoot = ""
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
    $RepoRoot = Split-Path -Parent $PSScriptRoot
}
$RepoRoot = [IO.Path]::GetFullPath($RepoRoot)
$sourceDir = Join-Path $RepoRoot "ocr-worker\publish\win-x64"
$sourceExe = Join-Path $sourceDir "stellajot-ocr.exe"
$sourceModels = Join-Path $sourceDir "models"
$sourceManifest = Join-Path $sourceModels "manifest.json"
$targetDir = Join-Path $RepoRoot "src-tauri\resources\ocr"

function Fail([string]$Message) {
    Write-Host "[prepare-release-ocr] FAILED: $Message"
    exit 1
}

function Assert-Models([string]$Dir) {
    $manifestPath = Join-Path $Dir "models\manifest.json"
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
        Fail "missing manifest: $manifestPath"
    }
    $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($null -eq $manifest.files -or @($manifest.files).Count -lt 4) {
        Fail "manifest does not list the expected 4 model files: $manifestPath"
    }
    foreach ($file in $manifest.files) {
        $rel = ([string]$file.path) -replace '/', '\'
        $full = Join-Path (Join-Path $Dir "models") $rel
        if (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
            Fail "missing model file: $full"
        }
        $length = (Get-Item -LiteralPath $full).Length
        if ($length -ne [int64]$file.bytes) {
            Fail "size mismatch for $rel (expected $($file.bytes), got $length)"
        }
        $hash = (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash
        $expected = ([string]$file.sha256).ToUpperInvariant()
        if ($hash -ne $expected) {
            Fail "sha256 mismatch for $rel (expected $expected, got $hash)"
        }
    }
    return @($manifest.files).Count
}

if (-not (Test-Path -LiteralPath $sourceExe -PathType Leaf)) {
    Fail "missing OCR sidecar executable: $sourceExe (publish ocr-worker first)"
}
$modelCount = Assert-Models $sourceDir

if (Test-Path -LiteralPath $targetDir) {
    Remove-Item -LiteralPath $targetDir -Recurse -Force
}
New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
Copy-Item -Path (Join-Path $sourceDir "*") -Destination $targetDir -Recurse -Force

$targetExe = Join-Path $targetDir "stellajot-ocr.exe"
if (-not (Test-Path -LiteralPath $targetExe -PathType Leaf)) {
    Fail "copy failed: $targetExe missing"
}
$sourceHash = (Get-FileHash -LiteralPath $sourceExe -Algorithm SHA256).Hash
$targetHash = (Get-FileHash -LiteralPath $targetExe -Algorithm SHA256).Hash
if ($sourceHash -ne $targetHash) {
    Fail "copied stellajot-ocr.exe hash differs from source"
}
$null = Assert-Models $targetDir

$files = @(Get-ChildItem -LiteralPath $targetDir -Recurse -File)
$totalBytes = [int64]0
foreach ($item in $files) { $totalBytes += $item.Length }
$mib = [Math]::Round($totalBytes / 1MB, 2)
Write-Host ("[prepare-release-ocr] OK: verified {0} model files; copied {1} files ({2} MiB) to {3}" -f $modelCount, $files.Count, $mib, $targetDir)
exit 0
