namespace StellaJot.OcrWorker;

internal sealed class CliOptions
{
    public const int DefaultIdleTimeoutSec = 90;

    public string? AttachmentsRoot { get; private set; }
    public string? ModelsDir { get; private set; }
    public int IdleTimeoutSec { get; private set; } = DefaultIdleTimeoutSec;
    public bool ShowHelp { get; private set; }

    public const string UsageText = """
        stellajot-ocr — StellaJot offline OCR sidecar (RapidOcrNet + PP-OCRv6 Tiny)

        Usage:
          stellajot-ocr --attachments-root <dir> [--models-dir <dir>] [--idle-timeout-sec <n>]

        Options:
          --attachments-root <dir>   Required. Controlled attachments root directory. OCR requests
                                     only accept relative paths that resolve inside this directory.
          --models-dir <dir>         Optional. Directory containing manifest.json and model files.
                                     Defaults to "<executable dir>/models".
          --idle-timeout-sec <n>     Optional. Release the OCR engine after <n> seconds without
                                     activity; the process stays alive and reloads on demand.
                                     Default: 90. Values <= 0 disable idle release.
          --help, -h                 Show this help on stderr and exit.

        Protocol: one UTF-8 JSON request per line on stdin, one JSON response per line on stdout.
                  See PROTOCOL.md for the complete specification.
        """;

    public static CliOptions Parse(string[] args)
    {
        var options = new CliOptions();

        for (int i = 0; i < args.Length; i++)
        {
            string arg = args[i];
            if (arg is "--help" or "-h" or "/?")
            {
                options.ShowHelp = true;
                return options;
            }

            string name = arg;
            string? value = null;
            int eq = arg.IndexOf('=');
            if (arg.StartsWith("--", StringComparison.Ordinal) && eq > 2)
            {
                name = arg[..eq];
                value = arg[(eq + 1)..];
            }

            switch (name)
            {
                case "--attachments-root":
                    if (!TryTakeValue(args, ref i, ref value, name, out string? error))
                    {
                        throw new CliParseException(error!);
                    }

                    options.AttachmentsRoot = value;
                    break;

                case "--models-dir":
                    if (!TryTakeValue(args, ref i, ref value, name, out error))
                    {
                        throw new CliParseException(error!);
                    }

                    options.ModelsDir = value;
                    break;

                case "--idle-timeout-sec":
                    if (!TryTakeValue(args, ref i, ref value, name, out error))
                    {
                        throw new CliParseException(error!);
                    }

                    if (!int.TryParse(value, System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out int idle) ||
                        idle > 86_400 * 7)
                    {
                        throw new CliParseException($"invalid value '{value}' for --idle-timeout-sec (expected an integer <= 604800).");
                    }

                    options.IdleTimeoutSec = idle;
                    break;

                default:
                    throw new CliParseException($"unknown argument '{arg}'.");
            }
        }

        return options;
    }

    private static bool TryTakeValue(string[] args, ref int index, ref string? value, string name, out string? error)
    {
        error = null;
        if (value is not null)
        {
            if (value.Length == 0)
            {
                error = $"missing value for {name}.";
                return false;
            }

            return true;
        }

        if (index + 1 >= args.Length)
        {
            error = $"missing value for {name}.";
            return false;
        }

        value = args[++index];
        if (value.Length == 0)
        {
            error = $"missing value for {name}.";
            return false;
        }

        return true;
    }
}

internal sealed class CliParseException : Exception
{
    public CliParseException(string message)
        : base(message)
    {
    }
}
