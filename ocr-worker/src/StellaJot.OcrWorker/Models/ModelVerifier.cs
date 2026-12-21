using System.Text.Json;
using System.Text.Json.Serialization;

namespace StellaJot.OcrWorker.Models;

internal sealed class ModelManifest
{
    [JsonPropertyName("schema_version")]
    public int SchemaVersion { get; set; }

    [JsonPropertyName("engine")]
    public EngineInfo? Engine { get; set; }

    [JsonPropertyName("model_set")]
    public string ModelSet { get; set; } = string.Empty;

    [JsonPropertyName("model_version")]
    public string ModelVersion { get; set; } = string.Empty;

    [JsonPropertyName("options_preset")]
    public string OptionsPreset { get; set; } = string.Empty;

    [JsonPropertyName("target_arch")]
    public string TargetArch { get; set; } = string.Empty;

    [JsonPropertyName("prepared_at")]
    public string PreparedAt { get; set; } = string.Empty;

    [JsonPropertyName("license_summary")]
    public string LicenseSummary { get; set; } = string.Empty;

    [JsonPropertyName("files")]
    public List<ModelFileEntry> Files { get; set; } = [];

    internal sealed class EngineInfo
    {
        [JsonPropertyName("name")]
        public string Name { get; set; } = string.Empty;

        [JsonPropertyName("version")]
        public string Version { get; set; } = string.Empty;

        [JsonPropertyName("license")]
        public string License { get; set; } = string.Empty;
    }

    internal sealed class ModelFileEntry
    {
        [JsonPropertyName("role")]
        public string Role { get; set; } = string.Empty;

        [JsonPropertyName("path")]
        public string Path { get; set; } = string.Empty;

        [JsonPropertyName("bytes")]
        public long Bytes { get; set; }

        [JsonPropertyName("sha256")]
        public string Sha256 { get; set; } = string.Empty;

        [JsonPropertyName("source_url")]
        public string SourceUrl { get; set; } = string.Empty;

        [JsonPropertyName("license")]
        public string License { get; set; } = string.Empty;
    }
}

internal sealed class ModelIssue
{
    [JsonPropertyName("path")]
    public string Path { get; set; } = string.Empty;

    [JsonPropertyName("reason")]
    public string Reason { get; set; } = string.Empty;

    [JsonPropertyName("expected")]
    public string? Expected { get; set; }

    [JsonPropertyName("actual")]
    public string? Actual { get; set; }
}

internal sealed class ModelVerificationResult
{
    [JsonPropertyName("models_ok")]
    public bool ModelsOk => Status == ModelStatus.Ok;

    /// <summary>ok | mismatch | missing | invalid</summary>
    [JsonPropertyName("model_status")]
    public string ModelStatusName => Status switch
    {
        ModelStatus.Ok => "ok",
        ModelStatus.Mismatch => "mismatch",
        _ => "missing",
    };

    [JsonIgnore]
    public ModelStatus Status { get; set; } = ModelStatus.Missing;

    [JsonIgnore]
    public ModelManifest? Manifest { get; set; }

    [JsonPropertyName("model_dir")]
    public string ModelDir { get; set; } = string.Empty;

    [JsonPropertyName("manifest_version")]
    public string? ManifestVersion { get; set; }

    [JsonPropertyName("issues")]
    public List<ModelIssue> Issues { get; set; } = [];
}

/// <summary>System.Text.Json source-generation context for manifest.json (trim/AOT safe).</summary>
[JsonSourceGenerationOptions(
    PropertyNameCaseInsensitive = true,
    ReadCommentHandling = JsonCommentHandling.Skip,
    AllowTrailingCommas = true)]
[JsonSerializable(typeof(ModelManifest))]
internal sealed partial class ModelManifestJsonContext : JsonSerializerContext
{
}

internal enum ModelStatus
{
    Ok,
    Missing,
    Mismatch,
}

internal static class ModelVerifier
{
    public const string ManifestFileName = "manifest.json";
    public const string ExpectedModelSet = "PP-OCRv6Tiny";
    public static readonly string[] RequiredRoles = ["det", "rec", "dict", "cls"];

    /// <summary>
    /// Loads manifest.json from <paramref name="modelsDir"/> and verifies every listed file's
    /// presence, byte size and SHA-256. Never performs network access.
    /// </summary>
    public static ModelVerificationResult Verify(string modelsDir)
    {
        var result = new ModelVerificationResult
        {
            ModelDir = modelsDir,
            Status = ModelStatus.Missing,
        };

        string manifestPath = Path.Combine(modelsDir, ManifestFileName);
        if (!File.Exists(manifestPath))
        {
            result.Issues.Add(new ModelIssue { Path = ManifestFileName, Reason = "manifest_missing" });
            return result;
        }

        ModelManifest? manifest;
        try
        {
            using FileStream fs = File.OpenRead(manifestPath);
            manifest = JsonSerializer.Deserialize(fs, ModelManifestJsonContext.Default.ModelManifest);
        }
        catch (Exception ex)
        {
            result.Status = ModelStatus.Missing;
            result.Issues.Add(new ModelIssue
            {
                Path = ManifestFileName,
                Reason = "manifest_invalid",
                Actual = ex.Message,
            });
            return result;
        }

        if (manifest is null || manifest.SchemaVersion != 1 || manifest.Files.Count == 0)
        {
            result.Issues.Add(new ModelIssue { Path = ManifestFileName, Reason = "manifest_invalid" });
            return result;
        }

        if (!string.Equals(manifest.ModelSet, ExpectedModelSet, StringComparison.Ordinal))
        {
            result.Status = ModelStatus.Mismatch;
            result.Issues.Add(new ModelIssue
            {
                Path = ManifestFileName,
                Reason = "unexpected_model_set",
                Expected = ExpectedModelSet,
                Actual = manifest.ModelSet,
            });
            return result;
        }

        result.Manifest = manifest;
        result.ManifestVersion = manifest.ModelVersion;

        string baseDir = Path.TrimEndingDirectorySeparator(Path.GetFullPath(modelsDir));
        string basePrefix = baseDir.EndsWith(Path.DirectorySeparatorChar)
            ? baseDir
            : baseDir + Path.DirectorySeparatorChar;
        bool anyMissing = false;
        bool anyMismatch = false;

        var roles = new HashSet<string>(StringComparer.Ordinal);
        foreach (ModelManifest.ModelFileEntry entry in manifest.Files)
        {
            roles.Add(entry.Role);
            string full = Path.GetFullPath(Path.Combine(baseDir, entry.Path.Replace('/', Path.DirectorySeparatorChar)));
            if (!full.StartsWith(basePrefix, StringComparison.OrdinalIgnoreCase))
            {
                anyMismatch = true;
                result.Issues.Add(new ModelIssue { Path = entry.Path, Reason = "manifest_path_outside_models_dir" });
                continue;
            }

            var info = new FileInfo(full);
            if (!info.Exists)
            {
                anyMissing = true;
                result.Issues.Add(new ModelIssue { Path = entry.Path, Reason = "missing" });
                continue;
            }

            if (info.Length != entry.Bytes)
            {
                anyMismatch = true;
                result.Issues.Add(new ModelIssue
                {
                    Path = entry.Path,
                    Reason = "size_mismatch",
                    Expected = entry.Bytes.ToString(),
                    Actual = info.Length.ToString(),
                });
                continue;
            }

            string actualHash;
            try
            {
                using FileStream fs = File.OpenRead(full);
                actualHash = Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(fs));
            }
            catch (Exception ex)
            {
                anyMissing = true;
                result.Issues.Add(new ModelIssue { Path = entry.Path, Reason = "unreadable", Actual = ex.Message });
                continue;
            }

            if (!string.Equals(actualHash, entry.Sha256, StringComparison.OrdinalIgnoreCase))
            {
                anyMismatch = true;
                result.Issues.Add(new ModelIssue
                {
                    Path = entry.Path,
                    Reason = "sha256_mismatch",
                    Expected = entry.Sha256,
                    Actual = actualHash,
                });
            }
        }

        foreach (string role in RequiredRoles)
        {
            if (!roles.Contains(role))
            {
                anyMismatch = true;
                result.Issues.Add(new ModelIssue { Path = ManifestFileName, Reason = $"missing_role:{role}" });
            }
        }

        result.Status = anyMissing ? ModelStatus.Missing : anyMismatch ? ModelStatus.Mismatch : ModelStatus.Ok;
        return result;
    }
}
