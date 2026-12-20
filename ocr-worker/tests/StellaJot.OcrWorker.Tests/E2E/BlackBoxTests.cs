using System.Text.Json;

namespace StellaJot.OcrWorker.Tests.E2E;

public sealed class BlackBoxTests
{
    private static string Compact(string text) =>
        string.Concat(text.Where(c => !char.IsWhiteSpace(c)));

    private static void AssertFailure(JsonElement response, string expectedId, string expectedCode)
    {
        Assert.Equal(1, response.GetProperty("v").GetInt32());
        Assert.Equal(expectedId, response.GetProperty("id").GetString());
        Assert.False(response.GetProperty("ok").GetBoolean());
        Assert.Equal("failed", response.GetProperty("status").GetString());
        Assert.Equal(expectedCode, response.GetProperty("error_code").GetString());
        Assert.False(string.IsNullOrWhiteSpace(response.GetProperty("message").GetString()));
        Assert.True(response.GetProperty("elapsed_ms").GetInt64() >= 0);
    }

    private static string[] Texts(JsonElement response) =>
        response.GetProperty("lines").EnumerateArray().Select(l => l.GetProperty("text").GetString()!).ToArray();

    [Fact]
    public void Health_WithDefaultModelsDir_ReportsProtocolEngineAndVerifiedModels()
    {
        using TempDir dir = TempDir.Create();
        using WorkerProcess worker = WorkerProcess.Start(dir.Path);

        JsonElement r = worker.Send(new { v = 1, id = "req-1", op = "health" });

        Assert.Equal(1, r.GetProperty("v").GetInt32());
        Assert.Equal("req-1", r.GetProperty("id").GetString());
        Assert.True(r.GetProperty("ok").GetBoolean());
        Assert.Equal("done", r.GetProperty("status").GetString());
        Assert.Equal(1, r.GetProperty("protocol_version").GetInt32());
        Assert.Equal("RapidOcrNet", r.GetProperty("engine").GetString());
        Assert.Equal("4.2.0", r.GetProperty("engine_version").GetString());
        Assert.Equal("PP-OCRv6Tiny", r.GetProperty("model_set").GetString());
        Assert.Equal("pp-ocrv6-tiny", r.GetProperty("model_version").GetString());
        Assert.False(r.GetProperty("loaded").GetBoolean());
        Assert.True(r.GetProperty("models_ok").GetBoolean());
        Assert.Equal("ok", r.GetProperty("model_status").GetString());
        Assert.Empty(r.GetProperty("model_errors").EnumerateArray());
        Assert.Equal(90, r.GetProperty("idle_timeout_sec").GetInt32());
    }

    [Fact]
    public void Ocr_ChineseAndMixedImage_HitsKeyBusinessTermsAndReturnsBoxes()
    {
        using TempDir dir = TempDir.Create();
        TestImages.SaveChatImage(dir.Combine("chat.png"));
        using WorkerProcess worker = WorkerProcess.Start(dir.Path, WorkerProcess.ModelsDir);

        JsonElement r = worker.Send(new
        {
            v = 1,
            id = "req-2",
            op = "ocr",
            rel_path = "chat.png",
            options = new { long_image_split = true, max_pixels = 16_000_000, timeout_ms = 15_000 },
        });

        Assert.True(r.GetProperty("ok").GetBoolean(), r.ToString());
        Assert.Equal("req-2", r.GetProperty("id").GetString());
        Assert.Equal("done", r.GetProperty("status").GetString());
        Assert.Equal("pp-ocrv6-tiny", r.GetProperty("model_version").GetString());
        Assert.True(r.GetProperty("elapsed_ms").GetInt64() >= 0);

        string text = r.GetProperty("text").GetString()!;
        string normalized = Compact(text);
        foreach (string keyword in new[] { "老王", "报价单", "6%", "16:00", "暂按" })
        {
            Assert.Contains(keyword, normalized);
        }

        JsonElement.ArrayEnumerator lines = r.GetProperty("lines").EnumerateArray();
        int lineCount = 0;
        var boxes = new List<int[]>();
        foreach (JsonElement line in lines)
        {
            lineCount++;
            Assert.False(string.IsNullOrWhiteSpace(line.GetProperty("text").GetString()));
            double score = line.GetProperty("score").GetDouble();
            Assert.InRange(score, 0.0, 1.0);

            JsonElement[] points = line.GetProperty("box").EnumerateArray().ToArray();
            Assert.Equal(4, points.Length);
            foreach (JsonElement point in points)
            {
                int x = point[0].GetInt32();
                int y = point[1].GetInt32();
                Assert.InRange(x, -2, 982);
                Assert.InRange(y, -2, 472);
                boxes.Add([x, y]);
            }
        }

        Assert.True(lineCount >= 4, $"expected at least 4 lines, got {lineCount}: {text}");
    }

    [Fact]
    public void Ocr_PlainWhiteImage_ReturnsEmptyStatus()
    {
        using TempDir dir = TempDir.Create();
        TestImages.SaveWhiteImage(dir.Combine("blank.png"), 640, 480);
        using WorkerProcess worker = WorkerProcess.Start(dir.Path, WorkerProcess.ModelsDir);

        JsonElement r = worker.Send(new { v = 1, id = "blank-1", op = "ocr", rel_path = "blank.png" });

        Assert.True(r.GetProperty("ok").GetBoolean(), r.ToString());
        Assert.Equal("empty", r.GetProperty("status").GetString());
        Assert.Equal(string.Empty, r.GetProperty("text").GetString());
        Assert.Empty(r.GetProperty("lines").EnumerateArray());
        Assert.Equal("pp-ocrv6-tiny", r.GetProperty("model_version").GetString());
    }

    [Fact]
    public void Ocr_CorruptBytes_ReturnsInvalidImage()
    {
        using TempDir dir = TempDir.Create();
        byte[] garbage = new byte[256];
        new Random(42).NextBytes(garbage);
        File.WriteAllBytes(dir.Combine("broken.png"), garbage);
        using WorkerProcess worker = WorkerProcess.Start(dir.Path, WorkerProcess.ModelsDir);

        JsonElement r = worker.Send(new { v = 1, id = "bad-1", op = "ocr", rel_path = "broken.png" });

        AssertFailure(r, "bad-1", "INVALID_IMAGE");
    }

    [Fact]
    public void Ocr_PathTraversalAndAbsolutePaths_ReturnPathOutOfBounds()
    {
        using TempDir sandbox = TempDir.Create();
        string root = sandbox.Combine("attachments");
        Directory.CreateDirectory(Path.Combine(root, "sub"));
        TestImages.SaveChatImage(Path.Combine(root, "sub", "inside.png"));
        TestImages.SaveChatImage(sandbox.Combine("outside.png"));
        using WorkerProcess worker = WorkerProcess.Start(root, WorkerProcess.ModelsDir);

        string[] hostilePaths =
        [
            "../outside.png",
            "..\\outside.png",
            "sub/../../outside.png",
            "sub/../sub/inside.png",
            "sub\\..\\..\\outside.png",
            Path.Combine(sandbox.Path, "outside.png"),
            "C:\\Windows\\win.ini",
            "/etc/passwd",
            "\\\\server\\share\\image.png",
            "//server/share/image.png",
            "",
        ];

        int i = 0;
        foreach (string relPath in hostilePaths)
        {
            JsonElement r = worker.Send(new { v = 1, id = $"escape-{i++}", op = "ocr", rel_path = relPath });
            AssertFailure(r, $"escape-{i - 1}", "PATH_OUT_OF_BOUNDS");
        }

        // The process is still healthy after hostile requests.
        JsonElement health = worker.Send(new { v = 1, id = "h", op = "health" });
        Assert.True(health.GetProperty("ok").GetBoolean());
        Assert.False(health.GetProperty("loaded").GetBoolean());
    }

    [Fact]
    public void Ocr_MissingFileAndOversizedPixels_ReturnExpectedErrors()
    {
        using TempDir dir = TempDir.Create();
        TestImages.SaveWhiteImage(dir.Combine("small.png"), 400, 300);
        using WorkerProcess worker = WorkerProcess.Start(dir.Path, WorkerProcess.ModelsDir);

        JsonElement notFound = worker.Send(new { v = 1, id = "nf-1", op = "ocr", rel_path = "nope/missing.png" });
        AssertFailure(notFound, "nf-1", "FILE_NOT_FOUND");

        JsonElement tooLarge = worker.Send(new
        {
            v = 1,
            id = "big-1",
            op = "ocr",
            rel_path = "small.png",
            options = new { max_pixels = 100 },
        });
        AssertFailure(tooLarge, "big-1", "IMAGE_TOO_LARGE");
    }

    [Fact]
    public void Requests_MalformedOrUnknown_ReturnInvalidRequest()
    {
        using TempDir dir = TempDir.Create();
        using WorkerProcess worker = WorkerProcess.Start(dir.Path, WorkerProcess.ModelsDir);

        JsonElement unknownOp = worker.Send(new { v = 1, id = "u-1", op = "detect" });
        AssertFailure(unknownOp, "u-1", "INVALID_REQUEST");

        JsonElement wrongVersion = worker.Send(new { v = 2, id = "u-2", op = "health" });
        AssertFailure(wrongVersion, "u-2", "INVALID_REQUEST");

        JsonElement badJson = worker.Send("{not valid json");
        AssertFailure(badJson, "", "INVALID_REQUEST");

        JsonElement badOptions = worker.Send(new
        {
            v = 1,
            id = "u-3",
            op = "ocr",
            rel_path = "x.png",
            options = new { timeout_ms = 0 },
        });
        AssertFailure(badOptions, "u-3", "INVALID_REQUEST");

        JsonElement missingRelPath = worker.Send(new { v = 1, id = "u-4", op = "ocr" });
        AssertFailure(missingRelPath, "u-4", "INVALID_REQUEST");

        // Protocol loop survived all invalid requests.
        JsonElement health = worker.Send(new { v = 1, id = "u-5", op = "health" });
        Assert.True(health.GetProperty("ok").GetBoolean());
    }

    [Fact]
    public void Ocr_EmptyModelsDirectory_ReturnsModelMissing()
    {
        using TempDir dir = TempDir.Create();
        TestImages.SaveChatImage(dir.Combine("chat.png"));
        string emptyModels = dir.Combine("empty-models");
        Directory.CreateDirectory(emptyModels);
        using WorkerProcess worker = WorkerProcess.Start(dir.Path, emptyModels);

        JsonElement health = worker.Send(new { v = 1, id = "h-1", op = "health" });
        Assert.True(health.GetProperty("ok").GetBoolean());
        Assert.False(health.GetProperty("models_ok").GetBoolean());
        Assert.Equal("missing", health.GetProperty("model_status").GetString());
        Assert.False(health.GetProperty("loaded").GetBoolean());
        Assert.NotEmpty(health.GetProperty("model_errors").EnumerateArray());

        JsonElement r = worker.Send(new { v = 1, id = "mm-1", op = "ocr", rel_path = "chat.png" });
        AssertFailure(r, "mm-1", "MODEL_MISSING");
        Assert.Contains("manifest", r.GetProperty("message").GetString()!, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void Ocr_TamperedModelFile_ReturnsModelMissing()
    {
        using TempDir dir = TempDir.Create();
        TestImages.SaveChatImage(dir.Combine("chat.png"));
        string tamperedModels = dir.Combine("models");
        CopyDirectory(WorkerProcess.ModelsDir, tamperedModels);

        // Flip one byte in the recognizer; manifest SHA-256 no longer matches.
        string recPath = Path.Combine(tamperedModels, "v6", "PP-OCRv6_rec_tiny.onnx");
        byte[] bytes = File.ReadAllBytes(recPath);
        bytes[bytes.Length / 2] ^= 0xFF;
        File.WriteAllBytes(recPath, bytes);

        using WorkerProcess worker = WorkerProcess.Start(dir.Path, tamperedModels);

        JsonElement health = worker.Send(new { v = 1, id = "h-2", op = "health" });
        Assert.False(health.GetProperty("models_ok").GetBoolean());
        Assert.Equal("mismatch", health.GetProperty("model_status").GetString());

        JsonElement r = worker.Send(new { v = 1, id = "mm-2", op = "ocr", rel_path = "chat.png" });
        AssertFailure(r, "mm-2", "MODEL_MISSING");
        Assert.Contains("sha256_mismatch", r.GetProperty("message").GetString()!);
    }

    [Fact]
    public void Ocr_LongScreenshot_KeepsFirstAndLastLinesWithoutBoundaryDuplicates()
    {
        using TempDir dir = TempDir.Create();
        List<string> expected = TestImages.SaveLongScreenshot(dir.Combine("long.png"));
        using WorkerProcess worker = WorkerProcess.Start(dir.Path, WorkerProcess.ModelsDir);

        JsonElement r = worker.Send(new
        {
            v = 1,
            id = "long-1",
            op = "ocr",
            rel_path = "long.png",
            options = new { long_image_split = true, timeout_ms = 30_000 },
        });

        Assert.True(r.GetProperty("ok").GetBoolean(), r.ToString());
        Assert.Equal("done", r.GetProperty("status").GetString());

        string[] texts = Texts(r);
        string[] normalized = texts.Select(Compact).ToArray();

        Assert.Contains("长图首行", normalized[0]);
        Assert.Contains("老王报价单", normalized[0]);
        Assert.Contains("长图末行", normalized[^1]);
        Assert.Contains("16:00", normalized[^1]);

        // No line may repeat: every source row is unique, so any repeated normalized text is a
        // duplicate produced by chunk merging.
        Assert.Equal(normalized.Length, normalized.Distinct().Count());
        Assert.Equal(expected.Count, texts.Length);

        // Reading order: vertical centers must be strictly increasing.
        int previousCenter = int.MinValue;
        foreach (JsonElement line in r.GetProperty("lines").EnumerateArray())
        {
            int minY = int.MaxValue;
            int maxY = int.MinValue;
            foreach (JsonElement point in line.GetProperty("box").EnumerateArray())
            {
                minY = Math.Min(minY, point[1].GetInt32());
                maxY = Math.Max(maxY, point[1].GetInt32());
            }

            int center = (minY + maxY) / 2;
            Assert.True(center > previousCenter, $"line centers out of order: {center} <= {previousCenter}");
            previousCenter = center;
        }
    }

    [Fact]
    public void Ocr_WithSplitDisabled_ProcessesAsSingleChunk()
    {
        using TempDir dir = TempDir.Create();
        TestImages.SaveLongScreenshot(dir.Combine("long.png"));
        using WorkerProcess worker = WorkerProcess.Start(dir.Path, WorkerProcess.ModelsDir);

        JsonElement r = worker.Send(new
        {
            v = 1,
            id = "long-nosplit",
            op = "ocr",
            rel_path = "long.png",
            options = new { long_image_split = false, timeout_ms = 30_000 },
        });

        Assert.True(r.GetProperty("ok").GetBoolean(), r.ToString());
        string[] texts = Texts(r).Select(Compact).ToArray();
        Assert.Contains("长图首行", texts[0]);
        Assert.Contains("长图末行", texts[^1]);
        Assert.Equal(texts.Length, texts.Distinct().Count());
    }

    [Fact]
    public void Ocr_ThenUnload_HealthReportsUnloaded_AndNextOcrReloads()
    {
        using TempDir dir = TempDir.Create();
        TestImages.SaveChatImage(dir.Combine("chat.png"));
        using WorkerProcess worker = WorkerProcess.Start(dir.Path, WorkerProcess.ModelsDir);

        JsonElement first = worker.Send(new { v = 1, id = "o-1", op = "ocr", rel_path = "chat.png" });
        Assert.True(first.GetProperty("ok").GetBoolean(), first.ToString());
        Assert.Contains("老王", Compact(first.GetProperty("text").GetString()!));

        JsonElement loadedHealth = worker.Send(new { v = 1, id = "h-1", op = "health" });
        Assert.True(loadedHealth.GetProperty("loaded").GetBoolean());

        JsonElement unload = worker.Send(new { v = 1, id = "ul-1", op = "unload" });
        Assert.True(unload.GetProperty("ok").GetBoolean());
        Assert.Equal("done", unload.GetProperty("status").GetString());
        Assert.True(unload.GetProperty("was_loaded").GetBoolean());
        Assert.True(unload.GetProperty("unloaded").GetBoolean());
        Assert.False(unload.GetProperty("loaded").GetBoolean());
        Assert.True(unload.GetProperty("elapsed_ms").GetInt64() >= 0);

        JsonElement unloadedHealth = worker.Send(new { v = 1, id = "h-2", op = "health" });
        Assert.False(unloadedHealth.GetProperty("loaded").GetBoolean());
        Assert.True(unloadedHealth.GetProperty("models_ok").GetBoolean());

        // Process stays alive; next OCR reloads on demand.
        JsonElement second = worker.Send(new { v = 1, id = "o-2", op = "ocr", rel_path = "chat.png" });
        Assert.True(second.GetProperty("ok").GetBoolean(), second.ToString());
        Assert.Contains("报价单", Compact(second.GetProperty("text").GetString()!));

        JsonElement reloadedHealth = worker.Send(new { v = 1, id = "h-3", op = "health" });
        Assert.True(reloadedHealth.GetProperty("loaded").GetBoolean());

        JsonElement unloadAgain = worker.Send(new { v = 1, id = "ul-2", op = "unload" });
        Assert.True(unloadAgain.GetProperty("was_loaded").GetBoolean());
        Assert.True(unloadAgain.GetProperty("unloaded").GetBoolean());
        Assert.False(unloadAgain.GetProperty("loaded").GetBoolean());

        JsonElement unloadWhenIdle = worker.Send(new { v = 1, id = "ul-3", op = "unload" });
        Assert.False(unloadWhenIdle.GetProperty("was_loaded").GetBoolean());
        Assert.False(unloadWhenIdle.GetProperty("unloaded").GetBoolean());
        Assert.False(unloadWhenIdle.GetProperty("loaded").GetBoolean());
    }

    [Fact]
    public void Ocr_Timeout_ReturnsOcrTimeout_AndProcessRecovers()
    {
        using TempDir dir = TempDir.Create();
        TestImages.SaveChatImage(dir.Combine("chat.png"));
        using WorkerProcess worker = WorkerProcess.Start(dir.Path, WorkerProcess.ModelsDir);

        JsonElement timedOut = worker.Send(new
        {
            v = 1,
            id = "t-1",
            op = "ocr",
            rel_path = "chat.png",
            options = new { timeout_ms = 1 },
        });
        AssertFailure(timedOut, "t-1", "OCR_TIMEOUT");

        JsonElement recovered = worker.Send(new
        {
            v = 1,
            id = "t-2",
            op = "ocr",
            rel_path = "chat.png",
            options = new { timeout_ms = 15_000 },
        });
        Assert.True(recovered.GetProperty("ok").GetBoolean(), recovered.ToString());
        Assert.Contains("老王", Compact(recovered.GetProperty("text").GetString()!));
    }

    [Fact]
    public void IdleTimeout_ReleasesEngine_AndReloadsOnNextRequest()
    {
        using TempDir dir = TempDir.Create();
        TestImages.SaveChatImage(dir.Combine("chat.png"));
        using WorkerProcess worker = WorkerProcess.Start(dir.Path, WorkerProcess.ModelsDir, idleTimeoutSec: 1);

        JsonElement first = worker.Send(new { v = 1, id = "i-1", op = "ocr", rel_path = "chat.png" });
        Assert.True(first.GetProperty("ok").GetBoolean(), first.ToString());

        JsonElement loaded = worker.Send(new { v = 1, id = "i-2", op = "health" });
        Assert.True(loaded.GetProperty("loaded").GetBoolean());

        bool unloaded = false;
        var deadline = DateTime.UtcNow.AddSeconds(8);
        while (DateTime.UtcNow < deadline)
        {
            Thread.Sleep(300);
            JsonElement health = worker.Send(new { v = 1, id = "i-3", op = "health" });
            if (!health.GetProperty("loaded").GetBoolean())
            {
                unloaded = true;
                Assert.Equal(1, health.GetProperty("idle_timeout_sec").GetInt32());
                break;
            }
        }

        Assert.True(unloaded, "engine was not released by the idle timer");

        JsonElement second = worker.Send(new { v = 1, id = "i-4", op = "ocr", rel_path = "chat.png" });
        Assert.True(second.GetProperty("ok").GetBoolean(), second.ToString());
    }

    [Fact]
    public void Shutdown_ReturnsAck_AndExitsWithCodeZero()
    {
        using TempDir dir = TempDir.Create();
        using WorkerProcess worker = WorkerProcess.Start(dir.Path, WorkerProcess.ModelsDir);

        JsonElement r = worker.Send(new { v = 1, id = "bye-1", op = "shutdown" });

        Assert.Equal(1, r.GetProperty("v").GetInt32());
        Assert.Equal("bye-1", r.GetProperty("id").GetString());
        Assert.True(r.GetProperty("ok").GetBoolean());
        Assert.True(r.GetProperty("shutting_down").GetBoolean());
        Assert.Equal(0, worker.WaitForExit());
    }

    [Fact]
    public void StdinEof_ExitsGracefullyWithCodeZero()
    {
        using TempDir dir = TempDir.Create();
        using WorkerProcess worker = WorkerProcess.Start(dir.Path, WorkerProcess.ModelsDir);
        worker.CloseStdin();

        Assert.Equal(0, worker.WaitForExit());
        Assert.Equal(string.Empty, worker.ReadToEndStdout());
    }

    [Fact]
    public void Cli_MissingOrInvalidAttachmentsRoot_FailsFastWithStderr()
    {
        using (WorkerProcess noArgs = WorkerProcess.StartRaw([], redirectStdin: false))
        {
            Assert.Equal(2, noArgs.WaitForExit());
            Assert.Equal(string.Empty, noArgs.ReadToEndStdout());
            Assert.Contains("--attachments-root", noArgs.Stderr);
        }

        using TempDir dir = TempDir.Create();
        string missing = dir.Combine("does-not-exist");
        using (WorkerProcess badRoot = WorkerProcess.StartRaw(["--attachments-root", missing], redirectStdin: false))
        {
            Assert.Equal(3, badRoot.WaitForExit());
            Assert.Equal(string.Empty, badRoot.ReadToEndStdout());
            Assert.Contains("does not exist", badRoot.Stderr);
        }

        using (WorkerProcess badFlag = WorkerProcess.StartRaw(["--attachments-root", dir.Path, "--bogus", "1"], redirectStdin: false))
        {
            Assert.Equal(2, badFlag.WaitForExit());
            Assert.Equal(string.Empty, badFlag.ReadToEndStdout());
            Assert.Contains("unknown argument", badFlag.Stderr);
        }
    }

    private static void CopyDirectory(string sourceDir, string destinationDir)
    {
        Directory.CreateDirectory(destinationDir);
        foreach (string file in Directory.EnumerateFiles(sourceDir, "*", SearchOption.AllDirectories))
        {
            string rel = Path.GetRelativePath(sourceDir, file);
            string dest = Path.Combine(destinationDir, rel);
            Directory.CreateDirectory(Path.GetDirectoryName(dest)!);
            File.Copy(file, dest, overwrite: true);
        }
    }
}
