using System.Security.Cryptography;
using System.Text.Json;
using StellaJot.OcrWorker.Models;

namespace StellaJot.OcrWorker.Tests;

public sealed class ManifestTests
{
    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "ocr-worker", "models", "manifest.json")))
            {
                return dir.FullName;
            }

            dir = dir.Parent;
        }

        throw new InvalidOperationException("Could not locate repository root from " + AppContext.BaseDirectory);
    }

    [Fact]
    public void RepositoryManifest_MatchesActualModelFilesAndHasNoRedundantV5DetOrRec()
    {
        string repoRoot = FindRepoRoot();
        string modelsDir = Path.Combine(repoRoot, "ocr-worker", "models");

        ModelVerificationResult result = ModelVerifier.Verify(modelsDir);
        Assert.True(result.ModelsOk, $"manifest verification failed: {JsonSerializer.Serialize(result.Issues)}");
        Assert.Equal("ok", result.ModelStatusName);

        ModelManifest manifest = result.Manifest!;
        Assert.Equal("PP-OCRv6Tiny", manifest.ModelSet);
        Assert.Equal("pp-ocrv6-tiny", manifest.ModelVersion);
        Assert.Equal("4.2.0", manifest.Engine!.Version);
        Assert.Equal("win-x64", manifest.TargetArch);
        Assert.Equal(["det", "rec", "dict", "cls"], manifest.Files.Select(f => f.Role).ToArray());

        foreach (ModelManifest.ModelFileEntry entry in manifest.Files)
        {
            Assert.StartsWith("https://", entry.SourceUrl, StringComparison.Ordinal);
            Assert.False(string.IsNullOrWhiteSpace(entry.License));
            string full = Path.Combine(modelsDir, entry.Path.Replace('/', Path.DirectorySeparatorChar));
            Assert.True(File.Exists(full), $"listed model file missing: {entry.Path}");
            Assert.Equal(entry.Bytes, new FileInfo(full).Length);
            using FileStream fs = File.OpenRead(full);
            string hash = Convert.ToHexStringLower(SHA256.HashData(fs));
            Assert.Equal(entry.Sha256, hash);
        }

        // The models directory must contain exactly the manifest plus the listed payload files.
        string[] expected = manifest.Files
            .Select(f => Path.GetFullPath(Path.Combine(modelsDir, f.Path.Replace('/', Path.DirectorySeparatorChar))))
            .Append(Path.GetFullPath(Path.Combine(modelsDir, "manifest.json")))
            .OrderBy(p => p, StringComparer.OrdinalIgnoreCase)
            .ToArray();
        string[] actual = Directory.EnumerateFiles(modelsDir, "*", SearchOption.AllDirectories)
            .Select(Path.GetFullPath)
            .OrderBy(p => p, StringComparer.OrdinalIgnoreCase)
            .ToArray();
        Assert.Equal(expected, actual);

        // Guard against the unused bundled PP-OCRv5 detector / Latin recognizer sneaking back in.
        string[] v5Files = Directory.EnumerateFiles(Path.Combine(modelsDir, "v5")).Select(Path.GetFileName).ToArray()!;
        Assert.Equal(["ch_PP-LCNet_x0_25_textline_ori_cls_mobile.onnx"], v5Files);
    }

    [Fact]
    public void RepositoryManifest_ModelFilesAreSmallEnoughForDistribution()
    {
        string repoRoot = FindRepoRoot();
        string modelsDir = Path.Combine(repoRoot, "ocr-worker", "models");
        long total = Directory.EnumerateFiles(modelsDir, "*", SearchOption.AllDirectories).Sum(f => new FileInfo(f).Length);

        // 4 model files total ~7.4 MB + manifest; keep well below the ~23 MB full v5 bundle.
        Assert.InRange(total, 7_000_000, 8_500_000);
    }

    [Fact]
    public void Verify_AcceptsModelsDirWithTrailingSeparator()
    {
        string repoRoot = FindRepoRoot();
        string modelsDirWithSlash = Path.Combine(repoRoot, "ocr-worker", "models") + Path.DirectorySeparatorChar;

        ModelVerificationResult result = ModelVerifier.Verify(modelsDirWithSlash);
        Assert.True(result.ModelsOk, $"manifest verification with trailing separator failed: {JsonSerializer.Serialize(result.Issues)}");
        Assert.Equal("ok", result.ModelStatusName);
    }
}
