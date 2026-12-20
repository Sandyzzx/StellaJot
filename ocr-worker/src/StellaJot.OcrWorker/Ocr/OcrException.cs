namespace StellaJot.OcrWorker.Ocr;

/// <summary>Protocol error codes shared with the Rust host (see PROTOCOL.md).</summary>
internal static class OcrErrorCodes
{
    public const string InvalidRequest = "INVALID_REQUEST";
    public const string PathOutOfBounds = "PATH_OUT_OF_BOUNDS";
    public const string FileNotFound = "FILE_NOT_FOUND";
    public const string InvalidImage = "INVALID_IMAGE";
    public const string ImageTooLarge = "IMAGE_TOO_LARGE";
    public const string ModelMissing = "MODEL_MISSING";
    public const string OcrTimeout = "OCR_TIMEOUT";
    public const string InternalError = "INTERNAL_ERROR";
}

/// <summary>Error raised by the OCR worker that maps directly to a protocol error code.</summary>
internal sealed class OcrException : Exception
{
    public OcrException(string code, string message, Exception? inner = null)
        : base(message, inner)
    {
        Code = code;
    }

    public string Code { get; }
}
