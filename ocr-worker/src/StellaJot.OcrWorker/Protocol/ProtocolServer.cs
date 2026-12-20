using System.Diagnostics;
using System.Text.Encodings.Web;
using System.Text.Json;
using StellaJot.OcrWorker.Ocr;
using SkiaSharp;

namespace StellaJot.OcrWorker.Protocol;

/// <summary>
/// Line-delimited JSON protocol loop (one request per stdin line, one response per stdout line).
/// Every failure is converted into a structured response; nothing is ever written to stdout
/// except protocol lines.
/// </summary>
internal sealed class ProtocolServer : IDisposable
{
    public const int MaxPixelsLimit = 100_000_000;
    public const int MaxTimeoutMs = 120_000;

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        WriteIndented = false,
    };

    private readonly string _attachmentsRoot;
    private readonly int _idleTimeoutSec;
    private readonly OcrEngine _engine;
    private readonly TextReader _input;
    private readonly TextWriter _output;
    private readonly Action<string> _log;
    private readonly Timer? _idleTimer;
    private bool _disposed;

    public ProtocolServer(
        string attachmentsRoot,
        string modelsDir,
        int idleTimeoutSec,
        TextReader input,
        TextWriter output,
        Action<string> log)
    {
        _attachmentsRoot = attachmentsRoot;
        _idleTimeoutSec = idleTimeoutSec;
        _input = input;
        _output = output;
        _log = log;
        _engine = new OcrEngine(modelsDir, log);

        if (idleTimeoutSec > 0)
        {
            int intervalMs = Math.Clamp(idleTimeoutSec * 1000 / 4, 100, 1000);
            _idleTimer = new Timer(_ => OnIdleTimer(), null, intervalMs, intervalMs);
        }
    }

    public int Run()
    {
        _log($"protocol loop started (attachments_root={_attachmentsRoot}, idle_timeout_sec={_idleTimeoutSec})");

        while (true)
        {
            string? line;
            try
            {
                line = _input.ReadLine();
            }
            catch (Exception ex) when (ex is IOException or ObjectDisposedException)
            {
                _log($"stdin read failed: {ex.Message}");
                return 1;
            }

            if (line is null)
            {
                _log("stdin closed; exiting");
                return 0;
            }

            if (string.IsNullOrWhiteSpace(line))
            {
                // Blank keep-alive lines are ignored and never answered.
                continue;
            }

            (string response, bool shouldExit) = HandleLine(line);
            try
            {
                _output.WriteLine(response);
            }
            catch (Exception ex) when (ex is IOException or ObjectDisposedException)
            {
                _log($"stdout write failed: {ex.Message}");
                return 1;
            }

            if (shouldExit)
            {
                _log("shutdown requested");
                return 0;
            }
        }
    }

    private (string Response, bool ShouldExit) HandleLine(string line)
    {
        var sw = Stopwatch.StartNew();
        string id = string.Empty;
        try
        {
            using JsonDocument document = JsonDocument.Parse(line);
            JsonElement root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                return (SerializeFailure(id, OcrErrorCodes.InvalidRequest, "Request must be a JSON object.", sw.ElapsedMilliseconds), false);
            }

            if (root.TryGetProperty("id", out JsonElement idEl) && idEl.ValueKind == JsonValueKind.String)
            {
                id = idEl.GetString() ?? string.Empty;
            }

            if (string.IsNullOrEmpty(id))
            {
                return (SerializeFailure(id, OcrErrorCodes.InvalidRequest, "Field 'id' must be a non-empty string.", sw.ElapsedMilliseconds), false);
            }

            if (!root.TryGetProperty("v", out JsonElement vEl) ||
                vEl.ValueKind != JsonValueKind.Number ||
                !vEl.TryGetInt32(out int version) ||
                version != ProtocolConstants.Version)
            {
                return (SerializeFailure(id, OcrErrorCodes.InvalidRequest, "Field 'v' must be the integer 1.", sw.ElapsedMilliseconds), false);
            }

            if (!root.TryGetProperty("op", out JsonElement opEl) || opEl.ValueKind != JsonValueKind.String)
            {
                return (SerializeFailure(id, OcrErrorCodes.InvalidRequest, "Field 'op' must be a string.", sw.ElapsedMilliseconds), false);
            }

            string op = opEl.GetString() ?? string.Empty;
            return op switch
            {
                "health" => (HandleHealth(id), false),
                "ocr" => (HandleOcr(id, root), false),
                "unload" => (HandleUnload(id), false),
                "shutdown" => (HandleShutdown(id), true),
                _ => (SerializeFailure(id, OcrErrorCodes.InvalidRequest, $"Unknown op '{op}'.", sw.ElapsedMilliseconds), false),
            };
        }
        catch (JsonException ex)
        {
            return (SerializeFailure(id, OcrErrorCodes.InvalidRequest, $"Malformed JSON: {ex.Message}", sw.ElapsedMilliseconds), false);
        }
        catch (Exception ex)
        {
            _log($"unhandled error while processing request: {ex}");
            return (SerializeFailure(id, OcrErrorCodes.InternalError, $"Unhandled error: {ex.Message}", sw.ElapsedMilliseconds), false);
        }
    }

    private string HandleHealth(string id)
    {
        Models.ModelVerificationResult verification = _engine.VerifyModels();
        var errors = verification.Issues
            .Select(i => string.IsNullOrEmpty(i.Expected) ? $"{i.Path}: {i.Reason}" : $"{i.Path}: {i.Reason}")
            .ToList();

        var response = new HealthResponse
        {
            Id = id,
            ModelVersion = verification.ManifestVersion ?? "pp-ocrv6-tiny",
            Loaded = _engine.IsLoaded,
            ModelsOk = verification.ModelsOk,
            ModelStatus = verification.ModelStatusName,
            ModelErrors = errors,
            IdleTimeoutSec = _idleTimeoutSec,
        };
        return JsonSerializer.Serialize(response, JsonOptions);
    }

    private string HandleOcr(string id, JsonElement root)
    {
        var sw = Stopwatch.StartNew();
        try
        {
            if (!root.TryGetProperty("rel_path", out JsonElement relEl) || relEl.ValueKind != JsonValueKind.String)
            {
                throw new OcrException(OcrErrorCodes.InvalidRequest, "Field 'rel_path' must be a string.");
            }

            string? relPath = relEl.GetString();
            OcrRequestOptions options = ParseOptions(root);

            string? fullPath = PathGuard.Resolve(_attachmentsRoot, relPath, out string guardError);
            if (fullPath is null)
            {
                throw new OcrException(OcrErrorCodes.PathOutOfBounds, guardError);
            }

            if (!File.Exists(fullPath))
            {
                throw new OcrException(OcrErrorCodes.FileNotFound, $"Attachment not found: '{relPath}'.");
            }

            using var timeoutCts = new CancellationTokenSource(options.TimeoutMs);
            using SKBitmap bitmap = ImageLoader.Load(fullPath, options.MaxPixels);

            _engine.EnsureLoaded();

            OcrRunResult run;
            try
            {
                run = _engine.Recognize(bitmap, options, timeoutCts.Token);
            }
            catch (OperationCanceledException) when (timeoutCts.IsCancellationRequested)
            {
                throw new OcrException(OcrErrorCodes.OcrTimeout, $"OCR exceeded the {options.TimeoutMs} ms timeout.");
            }

            sw.Stop();
            List<OcrLineDto> lines = run.Lines
                .Select(line => new OcrLineDto
                {
                    Text = line.Text,
                    Score = line.Score,
                    Box = line.Box.Select(p => new[] { p.X, p.Y }).ToArray(),
                })
                .ToList();

            string text = string.Join("\n", run.Lines.Select(l => l.Text));
            var response = new OcrSuccessResponse
            {
                Id = id,
                Status = lines.Count == 0 ? "empty" : "done",
                Text = text,
                Lines = lines,
                ElapsedMs = sw.ElapsedMilliseconds,
                ModelVersion = run.ModelVersion,
            };
            return JsonSerializer.Serialize(response, JsonOptions);
        }
        catch (OcrException ex)
        {
            sw.Stop();
            _log($"ocr {id} failed: {ex.Code}: {ex.Message}");
            return SerializeFailure(id, ex.Code, ex.Message, sw.ElapsedMilliseconds);
        }
        catch (Exception ex)
        {
            sw.Stop();
            _log($"ocr {id} internal error: {ex}");
            return SerializeFailure(id, OcrErrorCodes.InternalError, $"Internal error: {ex.Message}", sw.ElapsedMilliseconds);
        }
    }

    private string HandleUnload(string id)
    {
        var sw = Stopwatch.StartNew();
        bool wasLoaded = _engine.IsLoaded;
        bool unloaded = _engine.Unload();
        sw.Stop();
        _log($"unload request: was_loaded={wasLoaded}, unloaded={unloaded}");

        var response = new UnloadResponse
        {
            Id = id,
            WasLoaded = wasLoaded,
            Unloaded = unloaded,
            Loaded = _engine.IsLoaded,
            ElapsedMs = sw.ElapsedMilliseconds,
        };
        return JsonSerializer.Serialize(response, JsonOptions);
    }

    private static string HandleShutdown(string id)
    {
        var response = new ShutdownResponse { Id = id };
        return JsonSerializer.Serialize(response, JsonOptions);
    }

    private static OcrRequestOptions ParseOptions(JsonElement root)
    {
        bool longImageSplit = true;
        int maxPixels = OcrRequestOptions.DefaultMaxPixels;
        int timeoutMs = OcrRequestOptions.DefaultTimeoutMs;

        if (root.TryGetProperty("options", out JsonElement optionsEl) && optionsEl.ValueKind != JsonValueKind.Null)
        {
            if (optionsEl.ValueKind != JsonValueKind.Object)
            {
                throw new OcrException(OcrErrorCodes.InvalidRequest, "Field 'options' must be an object.");
            }

            if (optionsEl.TryGetProperty("long_image_split", out JsonElement splitEl) && splitEl.ValueKind != JsonValueKind.Null)
            {
                if (splitEl.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                {
                    throw new OcrException(OcrErrorCodes.InvalidRequest, "Option 'long_image_split' must be a boolean.");
                }

                longImageSplit = splitEl.GetBoolean();
            }

            if (optionsEl.TryGetProperty("max_pixels", out JsonElement pixelsEl) && pixelsEl.ValueKind != JsonValueKind.Null)
            {
                if (pixelsEl.ValueKind != JsonValueKind.Number ||
                    !pixelsEl.TryGetInt64(out long pixels) ||
                    pixels < 1 ||
                    pixels > MaxPixelsLimit)
                {
                    throw new OcrException(
                        OcrErrorCodes.InvalidRequest,
                        $"Option 'max_pixels' must be an integer between 1 and {MaxPixelsLimit}.");
                }

                maxPixels = (int)pixels;
            }

            if (optionsEl.TryGetProperty("timeout_ms", out JsonElement timeoutEl) && timeoutEl.ValueKind != JsonValueKind.Null)
            {
                if (timeoutEl.ValueKind != JsonValueKind.Number ||
                    !timeoutEl.TryGetInt32(out int timeout) ||
                    timeout < 1 ||
                    timeout > MaxTimeoutMs)
                {
                    throw new OcrException(
                        OcrErrorCodes.InvalidRequest,
                        $"Option 'timeout_ms' must be an integer between 1 and {MaxTimeoutMs}.");
                }

                timeoutMs = timeout;
            }
        }

        return new OcrRequestOptions
        {
            LongImageSplit = longImageSplit,
            MaxPixels = maxPixels,
            TimeoutMs = timeoutMs,
        };
    }

    private static string SerializeFailure(string id, string errorCode, string message, long? elapsedMs)
    {
        var response = new FailureResponse
        {
            Id = id,
            Ok = false,
            ErrorCode = errorCode,
            Message = message,
            ElapsedMs = elapsedMs,
        };
        return JsonSerializer.Serialize(response, JsonOptions);
    }

    private void OnIdleTimer()
    {
        try
        {
            if (_idleTimeoutSec > 0)
            {
                _engine.TryUnloadIfIdle(TimeSpan.FromSeconds(_idleTimeoutSec));
            }
        }
        catch (Exception ex)
        {
            _log($"idle reaper error: {ex.Message}");
        }
    }

    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }

        _disposed = true;
        _idleTimer?.Dispose();
        _engine.Dispose();
    }
}
