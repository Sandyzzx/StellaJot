using System.Text;
using StellaJot.OcrWorker.Protocol;

namespace StellaJot.OcrWorker;

public static class Program
{
    public static int Main(string[] args)
    {
        // Capture raw stdout for the protocol before any library can write to Console.Out.
        Stream stdout = Console.OpenStandardOutput();
        var protocolWriter = new StreamWriter(stdout, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false), 64 * 1024)
        {
            AutoFlush = true,
            NewLine = "\n",
        };

        // From here on, Console.Out (and anything that logs through it) goes to stderr.
        Console.SetOut(Console.Error);

        try
        {
            CliOptions cli;
            try
            {
                cli = CliOptions.Parse(args);
            }
            catch (CliParseException ex)
            {
                Console.Error.WriteLine($"error: {ex.Message}");
                Console.Error.WriteLine(CliOptions.UsageText);
                return 2;
            }

            if (cli.ShowHelp)
            {
                Console.Error.WriteLine(CliOptions.UsageText);
                return 0;
            }

            if (string.IsNullOrWhiteSpace(cli.AttachmentsRoot))
            {
                Console.Error.WriteLine("error: --attachments-root <dir> is required.");
                Console.Error.WriteLine(CliOptions.UsageText);
                return 2;
            }

            string attachmentsRoot;
            try
            {
                attachmentsRoot = Path.GetFullPath(cli.AttachmentsRoot);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"error: --attachments-root '{cli.AttachmentsRoot}' is not a valid path: {ex.Message}");
                return 3;
            }

            if (!Directory.Exists(attachmentsRoot))
            {
                Console.Error.WriteLine($"error: --attachments-root '{cli.AttachmentsRoot}' does not exist or is not a directory.");
                return 3;
            }

            string modelsDir = string.IsNullOrWhiteSpace(cli.ModelsDir)
                ? Path.Combine(AppContext.BaseDirectory, "models")
                : Path.GetFullPath(cli.ModelsDir);

            Stream stdin = Console.OpenStandardInput();
            using var input = new StreamReader(stdin, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false), detectEncodingFromByteOrderMarks: true, bufferSize: 64 * 1024);

            using var server = new ProtocolServer(
                attachmentsRoot,
                modelsDir,
                cli.IdleTimeoutSec,
                input,
                protocolWriter,
                StderrLog.Info);

            return server.Run();
        }
        catch (Exception ex)
        {
            StderrLog.Error($"fatal: {ex}");
            return 1;
        }
        finally
        {
            try
            {
                protocolWriter.Flush();
            }
            catch
            {
                // Ignore broken pipe on exit.
            }
        }
    }
}

internal static class StderrLog
{
    private static readonly object Gate = new();

    public static void Info(string message)
    {
        lock (Gate)
        {
            Console.Error.WriteLine($"[{DateTime.UtcNow:yyyy-MM-ddTHH:mm:ss.fffZ}] [info] {message}");
        }
    }

    public static void Error(string message)
    {
        lock (Gate)
        {
            Console.Error.WriteLine($"[{DateTime.UtcNow:yyyy-MM-ddTHH:mm:ss.fffZ}] [error] {message}");
        }
    }
}
