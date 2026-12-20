using System.Diagnostics;
using System.Text;
using System.Text.Json;

namespace StellaJot.OcrWorker.Tests.E2E;

/// <summary>Drives a real stellajot-ocr.exe child process over stdin/stdout.</summary>
internal sealed class WorkerProcess : IDisposable
{
    private readonly Process _process;
    private readonly StringBuilder _stderr = new();
    private readonly object _stderrGate = new();
    private bool _disposed;

    private WorkerProcess(Process process)
    {
        _process = process;
    }

    public static string ExePath => Path.Combine(AppContext.BaseDirectory, "stellajot-ocr.exe");

    public static string ModelsDir => Path.Combine(AppContext.BaseDirectory, "models");

    public string Stderr
    {
        get
        {
            lock (_stderrGate)
            {
                return _stderr.ToString();
            }
        }
    }

    public bool HasExited => _process.HasExited;

    public int ExitCode => _process.ExitCode;

    public static WorkerProcess Start(string attachmentsRoot, string? modelsDir = null, int? idleTimeoutSec = null)
    {
        var args = new List<string> { "--attachments-root", attachmentsRoot };
        if (modelsDir is not null)
        {
            args.Add("--models-dir");
            args.Add(modelsDir);
        }

        if (idleTimeoutSec is not null)
        {
            args.Add("--idle-timeout-sec");
            args.Add(idleTimeoutSec.Value.ToString(System.Globalization.CultureInfo.InvariantCulture));
        }

        return StartRaw(args.ToArray(), redirectStdin: true);
    }

    public static WorkerProcess StartRaw(IReadOnlyList<string> args, bool redirectStdin)
    {
        var psi = new ProcessStartInfo
        {
            FileName = ExePath,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = redirectStdin,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = new UTF8Encoding(false),
            StandardErrorEncoding = new UTF8Encoding(false),
        };
        if (redirectStdin)
        {
            psi.StandardInputEncoding = new UTF8Encoding(false);
        }

        foreach (string arg in args)
        {
            psi.ArgumentList.Add(arg);
        }

        var process = new Process { StartInfo = psi };
        var wrapper = new WorkerProcess(process);
        process.ErrorDataReceived += (_, e) =>
        {
            if (e.Data is not null)
            {
                lock (wrapper._stderrGate)
                {
                    wrapper._stderr.AppendLine(e.Data);
                }
            }
        };

        if (!process.Start())
        {
            throw new InvalidOperationException("Failed to start stellajot-ocr.exe");
        }

        process.BeginErrorReadLine();
        return wrapper;
    }

    public JsonElement Send(string jsonLine)
    {
        string response = SendRaw(jsonLine);
        using JsonDocument doc = JsonDocument.Parse(response);
        return doc.RootElement.Clone();
    }

    public JsonElement Send(object payload)
    {
        string json = JsonSerializer.Serialize(payload);
        return Send(json);
    }

    public string SendRaw(string jsonLine)
    {
        try
        {
            _process.StandardInput.WriteLine(jsonLine);
            _process.StandardInput.Flush();
        }
        catch (IOException ex)
        {
            throw new InvalidOperationException($"Failed to write to stdin. stderr: {Stderr}", ex);
        }

        return ReadStdoutLine(TimeSpan.FromSeconds(60));
    }

    public string ReadStdoutLine(TimeSpan timeout)
    {
        Task<string?> readTask = _process.StandardOutput.ReadLineAsync();
        if (!readTask.Wait(timeout))
        {
            throw new TimeoutException($"Timed out waiting for stdout line after {timeout.TotalSeconds:F0}s. stderr: {Stderr}");
        }

        string? line = readTask.Result;
        if (line is null)
        {
            throw new InvalidOperationException($"stdout closed unexpectedly (exit code {(HasExited ? ExitCode : -1)}). stderr: {Stderr}");
        }

        return line;
    }

    public int WaitForExit(int timeoutMs = 10_000)
    {
        if (!_process.WaitForExit(timeoutMs))
        {
            throw new TimeoutException($"Process did not exit within {timeoutMs} ms. stderr: {Stderr}");
        }

        // Flush remaining async stderr.
        _process.WaitForExit();
        return _process.ExitCode;
    }

    public string ReadToEndStdout() => _process.StandardOutput.ReadToEnd();

    public void CloseStdin()
    {
        try
        {
            _process.StandardInput.Close();
        }
        catch
        {
            // Already closed.
        }
    }

    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }

        _disposed = true;
        try
        {
            if (!_process.HasExited)
            {
                _process.Kill(entireProcessTree: true);
                _process.WaitForExit(5000);
            }
        }
        catch
        {
            // Best-effort cleanup.
        }
        finally
        {
            _process.Dispose();
        }
    }
}
