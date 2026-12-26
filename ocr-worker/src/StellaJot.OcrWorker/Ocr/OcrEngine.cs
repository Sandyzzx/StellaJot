using RapidOcrNet;
using SkiaSharp;
using StellaJot.OcrWorker.Models;

namespace StellaJot.OcrWorker.Ocr;

internal sealed class OcrRequestOptions
{
    public const int DefaultMaxPixels = 16_000_000;
    public const int DefaultTimeoutMs = 15_000;
    public const int MaxTimeoutMs = 120_000;

    public bool LongImageSplit { get; init; } = true;
    public int MaxPixels { get; init; } = DefaultMaxPixels;
    public int TimeoutMs { get; init; } = DefaultTimeoutMs;
}

internal sealed class OcrRunResult
{
    public required List<OcrLine> Lines { get; init; }
    public required string ModelVersion { get; init; }
    public required int ChunkCount { get; init; }
    public required int DuplicateLinesRemoved { get; init; }
    public required int ChunksWithCutLinesStripped { get; init; }
}

/// <summary>
/// Owns the RapidOcrNet engine instance and the loaded model sessions.
/// Thread-safe: OCR requests are serialized, and the idle reaper can release the engine between requests.
/// </summary>
internal sealed class OcrEngine : IDisposable
{
    private readonly string _modelsDir;
    private readonly object _gate = new();
    private readonly Action<string> _log;

    private RapidOcr? _ocr;
    private string _modelVersion = "pp-ocrv6-tiny";
    private DateTime _lastActivityUtc = DateTime.UtcNow;

    public OcrEngine(string modelsDir, Action<string> log)
    {
        _modelsDir = Path.GetFullPath(modelsDir);
        _log = log;
    }

    public bool IsLoaded
    {
        get
        {
            lock (_gate)
            {
                return _ocr is not null;
            }
        }
    }

    public string ModelVersion
    {
        get
        {
            lock (_gate)
            {
                return _modelVersion;
            }
        }
    }

    public DateTime LastActivityUtc
    {
        get
        {
            lock (_gate)
            {
                return _lastActivityUtc;
            }
        }
    }

    public ModelVerificationResult VerifyModels() => ModelVerifier.Verify(_modelsDir);

    /// <summary>Verifies the offline manifest and loads the RapidOcrNet PP-OCRv6 Tiny sessions.</summary>
    public void EnsureLoaded()
    {
        lock (_gate)
        {
            if (_ocr is not null)
            {
                return;
            }

            ModelVerificationResult verification = ModelVerifier.Verify(_modelsDir);
            if (!verification.ModelsOk || verification.Manifest is null)
            {
                throw new OcrException(OcrErrorCodes.ModelMissing, DescribeVerificationFailure(verification));
            }

            ModelManifest manifest = verification.Manifest;
            string ResolveRole(string role)
            {
                ModelManifest.ModelFileEntry? entry = manifest.Files.FirstOrDefault(f => f.Role == role);
                if (entry is null)
                {
                    throw new OcrException(OcrErrorCodes.ModelMissing, $"Model manifest does not declare role '{role}'.");
                }

                return Path.GetFullPath(Path.Combine(_modelsDir, entry.Path.Replace('/', Path.DirectorySeparatorChar)));
            }

            RapidOcrModelSet set = RapidOcrModelSet.PPOCRv6Tiny with
            {
                DetModelPath = ResolveRole("det"),
                ClsModelPath = ResolveRole("cls"),
                RecModelPath = ResolveRole("rec"),
                KeysPath = ResolveRole("dict"),
            };

            RapidOcr? candidate = null;
            try
            {
                candidate = new RapidOcr();
                // Detection and recognition run sequentially. Avoid a default pool
                // per model and retaining the largest screenshot's scratch buffers.
                using var session = new Microsoft.ML.OnnxRuntime.SessionOptions
                {
                    IntraOpNumThreads = 4,
                    InterOpNumThreads = 1,
                    EnableCpuMemArena = false,
                    EnableMemoryPattern = false
                };
                session.AddSessionConfigEntry("session.intra_op.allow_spinning", "0");
                candidate.InitModels(set, session);
            }
            catch (Exception ex)
            {
                candidate?.Dispose();
                throw new OcrException(
                    OcrErrorCodes.ModelMissing,
                    $"Failed to initialize RapidOcrNet models from '{_modelsDir}': {ex.Message}",
                    ex);
            }

            _ocr = candidate;
            _modelVersion = string.IsNullOrWhiteSpace(manifest.ModelVersion) ? "pp-ocrv6-tiny" : manifest.ModelVersion;
            _lastActivityUtc = DateTime.UtcNow;
            _log($"ocr engine loaded (model={manifest.ModelSet}, version={_modelVersion})");
        }
    }

    /// <summary>Disposes the loaded sessions. Returns true when an engine was actually released.</summary>
    public bool Unload()
    {
        lock (_gate)
        {
            return UnloadCore();
        }
    }

    private bool UnloadCore()
    {
        if (_ocr is null)
        {
            return false;
        }

        try
        {
            _ocr.Dispose();
        }
        finally
        {
            _ocr = null;
        }

        GC.Collect();
        GC.WaitForPendingFinalizers();
        GC.Collect();
        return true;
    }

    /// <summary>Releases the engine if it has been idle for at least <paramref name="idleTimeout"/>.</summary>
    public bool TryUnloadIfIdle(TimeSpan idleTimeout)
    {
        if (!Monitor.TryEnter(_gate))
        {
            return false;
        }

        try
        {
            if (_ocr is null)
            {
                return false;
            }

            if (DateTime.UtcNow - _lastActivityUtc < idleTimeout)
            {
                return false;
            }

            UnloadCore();
            _log($"ocr engine unloaded after {(int)idleTimeout.TotalSeconds}s idle");
            return true;
        }
        finally
        {
            Monitor.Exit(_gate);
        }
    }

    public OcrRunResult Recognize(SKBitmap bitmap, OcrRequestOptions options, CancellationToken cancellationToken)
    {
        lock (_gate)
        {
            if (_ocr is null)
            {
                throw new InvalidOperationException("Engine must be loaded before Recognize.");
            }

            _lastActivityUtc = DateTime.UtcNow;
            try
            {
                if (LongImagePlanner.ShouldSplit(bitmap.Width, bitmap.Height, options.LongImageSplit))
                {
                    return RecognizeSplit(bitmap, options, cancellationToken);
                }

                List<OcrLine> lines = Detect(bitmap, cancellationToken, offsetX: 0, offsetY: 0);
                List<OcrLine> sorted = LineDeduplicator.Merge([lines], out int dup);
                return new OcrRunResult
                {
                    Lines = sorted,
                    ModelVersion = _modelVersion,
                    ChunkCount = 1,
                    DuplicateLinesRemoved = dup,
                    ChunksWithCutLinesStripped = 0,
                };
            }
            finally
            {
                _lastActivityUtc = DateTime.UtcNow;
            }
        }
    }

    private OcrRunResult RecognizeSplit(SKBitmap bitmap, OcrRequestOptions options, CancellationToken cancellationToken)
    {
        IReadOnlyList<ChunkRange> ranges = LongImagePlanner.Plan(bitmap.Width, bitmap.Height);
        var perChunk = new List<IReadOnlyList<OcrLine>>(ranges.Count);
        int strippedChunks = 0;

        foreach (ChunkRange range in ranges)
        {
            cancellationToken.ThrowIfCancellationRequested();
            using SKBitmap band = ImageLoader.CropBand(bitmap, range.Top, range.Height);
            List<OcrLine> raw = Detect(band, cancellationToken, offsetX: 0, offsetY: range.Top);
            List<OcrLine> filtered = LineDeduplicator.StripCutLines(raw, range, bitmap.Height);
            if (filtered.Count != raw.Count)
            {
                strippedChunks++;
            }

            perChunk.Add(filtered);
        }

        List<OcrLine> merged = LineDeduplicator.Merge(perChunk, out int duplicates);
        return new OcrRunResult
        {
            Lines = merged,
            ModelVersion = _modelVersion,
            ChunkCount = ranges.Count,
            DuplicateLinesRemoved = duplicates,
            ChunksWithCutLinesStripped = strippedChunks,
        };
    }

    private List<OcrLine> Detect(SKBitmap bitmap, CancellationToken cancellationToken, int offsetX, int offsetY)
    {
        RapidOcr ocr = _ocr ?? throw new InvalidOperationException("Engine not loaded.");
        OcrResult result = ocr.Detect(bitmap, RapidOcrOptions.PPOCRv6, cancellationToken);
        var lines = new List<OcrLine>(result.TextBlocks.Length);

        foreach (TextBlock block in result.TextBlocks)
        {
            if (string.IsNullOrWhiteSpace(block.Text) || block.BoxPoints is null || block.BoxPoints.Length == 0)
            {
                continue;
            }

            SKPointI[] pts = block.BoxPoints;
            PointI[] box = NormalizeBox(pts, offsetX, offsetY);
            double score = double.IsFinite(block.BoxScore) ? Math.Round(block.BoxScore, 4) : 0.0;
            lines.Add(new OcrLine
            {
                Text = block.Text,
                Score = score,
                Box = box,
            });
        }

        return lines;
    }

    private static PointI[] NormalizeBox(SKPointI[] pts, int offsetX, int offsetY)
    {
        // RapidOcrNet returns 4 corners clockwise. Keep the polygon as returned; pad defensively.
        var box = new PointI[4];
        for (int i = 0; i < 4; i++)
        {
            SKPointI p = i < pts.Length ? pts[i] : pts[^1];
            box[i] = new PointI(p.X + offsetX, p.Y + offsetY);
        }

        return box;
    }

    private static string DescribeVerificationFailure(ModelVerificationResult verification)
    {
        if (verification.Issues.Count == 0)
        {
            return $"Models in '{verification.ModelDir}' are missing or failed verification.";
        }

        IEnumerable<string> parts = verification.Issues.Take(6).Select(i =>
            string.IsNullOrEmpty(i.Expected) ? $"{i.Path}: {i.Reason}" : $"{i.Path}: {i.Reason} (expected {i.Expected}, actual {i.Actual})");
        return $"Offline model verification failed in '{verification.ModelDir}': " + string.Join("; ", parts);
    }

    public void Dispose()
    {
        lock (_gate)
        {
            UnloadCore();
        }
    }
}
