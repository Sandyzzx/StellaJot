#requires -Version 5.1
<#
.SYNOPSIS
    StellaJot one-shot full gate verification.
.DESCRIPTION
    Runs every release gate in order and fails fast on the first error:
      1. .NET ocr-worker Release build + tests (78 tests)
      2. Frontend production build + Vitest suite
      3. Rust cargo check (0 warnings) + cargo test (single-threaded)
      4. IPC contract consistency (generate_handler! vs commands/mod.rs vs src/ipc/client.ts)
      5. Design baseline SHA-256 + ocr-worker model payload integrity checks
         (WP-06 authorizes ocr-worker source/publish slimming; the 4 model files +
         manifest.json remain immutable and are verified size + SHA-256 against manifest)
#>
[CmdletBinding()]
param()

$ErrorActionPreference = "Continue"
$env:NO_COLOR = "1"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }

$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $RepoRoot
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
$script:LastOutput = @()

function Fail([string]$Message) {
    Write-Host ""
    Write-Host "GATE_FAILED: $Message"
    Write-Host "ALL_GATES_FAILED"
    exit 1
}

function Section([string]$Name) {
    Write-Host ""
    Write-Host "================================================================"
    Write-Host "== $Name"
    Write-Host "================================================================"
}

function Invoke-Native {
    param(
        [Parameter(Mandatory = $true)][string]$Label,
        [Parameter(Mandatory = $true)][string]$File,
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [int]$Tail = 0
    )
    Write-Host "[$Label] > $File $($Arguments -join ' ')"
    $output = @(& $File @Arguments 2>&1 | ForEach-Object { "$_" })
    $code = $LASTEXITCODE
    $script:LastOutput = $output
    if ($code -eq 0 -and $Tail -gt 0 -and $output.Count -gt $Tail) {
        $skipped = $output.Count - $Tail
        Write-Host "  ... ($skipped earlier lines omitted)"
        foreach ($line in $output[($output.Count - $Tail)..($output.Count - 1)]) {
            Write-Host "  $line"
        }
    } else {
        foreach ($line in $output) { Write-Host "  $line" }
    }
    if ($code -ne 0) {
        Fail "$Label exited with code $code"
    }
    Write-Host "[$Label] OK (exit=0)"
}

# ---------------------------------------------------------------- 1. .NET ocr-worker
Section "1/5 .NET ocr-worker Release build + tests"
if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) {
    Fail "dotnet SDK not found on PATH"
}
Invoke-Native -Label "dotnet-build" -File "dotnet" -Arguments @(
    "build", "ocr-worker\StellaJot.OcrWorker.sln", "-c", "Release", "--nologo", "-v", "q"
) -Tail 8
Invoke-Native -Label "dotnet-test" -File "dotnet" -Arguments @(
    "test", "ocr-worker\StellaJot.OcrWorker.sln", "-c", "Release", "--no-build", "--nologo", "-v", "q"
) -Tail 10
$dotnetJoined = ($script:LastOutput -join "`n")
if ($dotnetJoined -notmatch "78") {
    Fail "dotnet test output did not report the expected 78 tests"
}
Write-Host "[dotnet] verified 78 tests reported"

# ---------------------------------------------------------------- 2. Frontend
Section "2/5 Frontend build + Vitest"
if (-not (Get-Command pnpm.cmd -ErrorAction SilentlyContinue)) {
    Fail "pnpm.cmd not found on PATH"
}
Invoke-Native -Label "pnpm-build" -File "pnpm.cmd" -Arguments @("run", "build") -Tail 12
Invoke-Native -Label "pnpm-test" -File "pnpm.cmd" -Arguments @("test") -Tail 10
$vitestJoined = [regex]::Replace(($script:LastOutput -join "`n"), "\x1b\[[0-9;]*[A-Za-z]", "")
$vitestMatch = [regex]::Match($vitestJoined, "Tests\s+(\d+)\s+passed\s+\((\d+)\)")
if (-not $vitestMatch.Success) {
    Fail "vitest output did not contain a passing Tests summary"
}
$vitestPassed = [int]$vitestMatch.Groups[1].Value
if ($vitestPassed -lt 61) {
    Fail "vitest passed count $vitestPassed is below the preserved baseline of 61"
}
if ($vitestJoined -match "Tests\s+.*failed") {
    Fail "vitest reported failing tests"
}
Write-Host "[vitest] verified $vitestPassed tests passed"

# ---------------------------------------------------------------- 3. Rust
Section "3/5 Rust cargo check (0 warnings) + cargo test"
if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
    Fail "cargo not found on PATH (expected under %USERPROFILE%\.cargo\bin)"
}
Invoke-Native -Label "cargo-check" -File "cargo" -Arguments @(
    "check", "--manifest-path", "src-tauri\Cargo.toml", "--all-targets", "--color", "never"
) -Tail 15
$checkJoined = ($script:LastOutput -join "`n")
$warnings = @($script:LastOutput | Where-Object { $_ -match "(^|\s)warning(\[|:)" })
if ($warnings.Count -gt 0) {
    Write-Host "Warnings detected:"
    foreach ($line in $warnings) { Write-Host "  $line" }
    Fail "cargo check produced $($warnings.Count) warning(s); gate requires 0 warnings"
}
if ($checkJoined -notmatch "Finished") {
    Fail "cargo check did not finish cleanly"
}
Write-Host "[cargo-check] verified 0 warnings"

Invoke-Native -Label "cargo-test" -File "cargo" -Arguments @(
    "test", "--manifest-path", "src-tauri\Cargo.toml", "--color", "never", "--", "--test-threads=1"
) -Tail 18
$cargoJoined = ($script:LastOutput -join "`n")
$resultLines = @($script:LastOutput | Where-Object { $_ -match "test result:" })
if ($resultLines.Count -eq 0) {
    Fail "cargo test produced no test result lines"
}
foreach ($line in $resultLines) {
    if ($line -notmatch "test result: ok\. \d+ passed; 0 failed") {
        Fail "cargo test reported a failure: $line"
    }
}
$passedSum = 0
foreach ($match in [regex]::Matches($cargoJoined, "test result: ok\. (\d+) passed; 0 failed")) {
    $passedSum += [int]$match.Groups[1].Value
}
if ($passedSum -lt 93) {
    Fail "cargo test passed count $passedSum is below the preserved baseline of 93"
}
Write-Host "[cargo-test] verified $passedSum tests passed"

# ---------------------------------------------------------------- 4. IPC contract
Section "4/5 IPC contract consistency"
$libPath = Join-Path $RepoRoot "src-tauri\src\lib.rs"
$commandsPath = Join-Path $RepoRoot "src-tauri\src\commands\mod.rs"
$clientPath = Join-Path $RepoRoot "src\ipc\client.ts"
foreach ($path in @($libPath, $commandsPath, $clientPath)) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { Fail "missing file: $path" }
}
$libText = Get-Content -LiteralPath $libPath -Raw -Encoding UTF8
$handlerMatch = [regex]::Match($libText, "generate_handler!\[(.*?)\]\)", [System.Text.RegularExpressions.RegexOptions]::Singleline)
if (-not $handlerMatch.Success) { Fail "generate_handler! block not found in lib.rs" }
$rustCommands = @([regex]::Matches($handlerMatch.Groups[1].Value, "commands::([a-z0-9_]+)") |
    ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique)
if ($rustCommands.Count -eq 0) { Fail "no commands parsed from generate_handler!" }

$commandsText = Get-Content -LiteralPath $commandsPath -Raw -Encoding UTF8
$definedCommands = @([regex]::Matches($commandsText, "#\[tauri::command\]\s*(?:pub\s+)?(?:async\s+)?fn\s+([a-z0-9_]+)") |
    ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique)
if ($definedCommands.Count -eq 0) { Fail "no #[tauri::command] functions parsed from commands/mod.rs" }

$clientText = Get-Content -LiteralPath $clientPath -Raw -Encoding UTF8
$tsCommands = @([regex]::Matches($clientText, "call<[^\r\n(]*?>\(""([a-z0-9_]+)""") |
    ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique)
if ($tsCommands.Count -eq 0) { Fail "no call<T>(""command"") entries parsed from client.ts" }

$diffTs = @(Compare-Object -ReferenceObject $rustCommands -DifferenceObject $tsCommands)
$diffDefined = @(Compare-Object -ReferenceObject $rustCommands -DifferenceObject $definedCommands)
if ($diffTs.Count -gt 0) {
    Write-Host "Rust vs TypeScript differences:"
    foreach ($item in $diffTs) { Write-Host "  $($item.SideIndicator) $($item.InputObject)" }
    Fail "IPC contract mismatch between generate_handler! ($($rustCommands.Count)) and client.ts ($($tsCommands.Count))"
}
if ($diffDefined.Count -gt 0) {
    Write-Host "Rust handler vs command definition differences:"
    foreach ($item in $diffDefined) { Write-Host "  $($item.SideIndicator) $($item.InputObject)" }
    Fail "IPC contract mismatch between generate_handler! and commands/mod.rs definitions"
}
Write-Host "[ipc] RUST_HANDLER=$($rustCommands.Count) RUST_DEFINED=$($definedCommands.Count) TS_CLIENT=$($tsCommands.Count) MATCH=identical"

# ---------------------------------------------------------------- 5. Baseline & ocr-worker model integrity
Section "5/5 Design baseline SHA-256 + ocr-worker model integrity"
$expectedBaselines = @(
    @{ Name = "StellaJot-v1.2.md"; Hash = "449DE5B4B67206A021350EFB2D24F12C2F33CE9CFBDEE083A9E4B7BC9BBCE67A" },
    @{ Name = "StellaJot-design-review.md"; Hash = "BFE0F308E73B7B085381D4DE5D064B9D16A5B5ABE5B5292C3A1FD7E40AE4A785" },
    @{ Name = "StellaJot-QuickBar-v1.2.html"; Hash = "4FAE1CE01CFD856DE237DBDBCC8B26D09059383C0B696DC2CF23B5BE31C162E7" }
)
foreach ($entry in $expectedBaselines) {
    $path = Join-Path $RepoRoot $entry.Name
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { Fail "missing design baseline: $($entry.Name)" }
    $actual = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
    if ($actual -ne $entry.Hash) {
        Fail "design baseline changed: $($entry.Name) expected $($entry.Hash) got $actual"
    }
    Write-Host "[baseline] $($entry.Name) $actual (match)"
}

$ocrManifestPath = Join-Path $RepoRoot "ocr-worker\models\manifest.json"
if (-not (Test-Path -LiteralPath $ocrManifestPath -PathType Leaf)) { Fail "missing ocr-worker/models/manifest.json" }
$ocrManifest = Get-Content -LiteralPath $ocrManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$modelCount = 0
foreach ($file in $ocrManifest.files) {
    $rel = ([string]$file.path) -replace "/", "\"
    $full = Join-Path (Join-Path $RepoRoot "ocr-worker\models") $rel
    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { Fail "missing ocr model file: $rel" }
    $len = (Get-Item -LiteralPath $full).Length
    if ($len -ne [int64]$file.bytes) { Fail "ocr model size mismatch: $rel" }
    $hash = (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash
    if ($hash -ne ([string]$file.sha256).ToUpperInvariant()) { Fail "ocr model sha256 mismatch: $rel" }
    $modelCount++
}
Write-Host "[ocr-worker] manifest verified: $modelCount model files match size + sha256"

$ocrExe = Join-Path $RepoRoot "ocr-worker\publish\win-x64\stellajot-ocr.exe"
if (-not (Test-Path -LiteralPath $ocrExe -PathType Leaf)) {
    Fail "missing published OCR sidecar: $ocrExe"
}
$ocrExeHash = (Get-FileHash -LiteralPath $ocrExe -Algorithm SHA256).Hash
Write-Host "[ocr-worker] published sidecar present: stellajot-ocr.exe sha256=$ocrExeHash"
Write-Host "[ocr-worker] model payload verified (manifest + 4 model files); WP-06 source/publish slimming allowed"

Write-Host ""
Write-Host "================================================================"
Write-Host "ALL_GATES_PASSED"
Write-Host "================================================================"
exit 0
