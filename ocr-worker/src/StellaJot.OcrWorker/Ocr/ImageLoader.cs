using SkiaSharp;

namespace StellaJot.OcrWorker.Ocr;

internal sealed class ImageLoader
{
    /// <summary>Hard cap on encoded input file size (64 MiB).</summary>
    public const long MaxFileBytes = 64L * 1024 * 1024;

    /// <summary>
    /// Decodes an image file after validating encoded size, header dimensions and a pixel budget.
    /// Transparent pixels are composited over white so the OCR pipeline always sees a solid page.
    /// </summary>
    public static SKBitmap Load(string fullPath, long maxPixels)
    {
        var info = new FileInfo(fullPath);
        if (!info.Exists || (info.Attributes & FileAttributes.Directory) != 0)
        {
            throw new OcrException(OcrErrorCodes.FileNotFound, "File does not exist.");
        }

        if (info.Length > MaxFileBytes)
        {
            throw new OcrException(
                OcrErrorCodes.ImageTooLarge,
                $"Encoded file is {info.Length} bytes, exceeding the {MaxFileBytes} byte limit.");
        }

        byte[] bytes;
        try
        {
            bytes = File.ReadAllBytes(fullPath);
        }
        catch (FileNotFoundException)
        {
            throw new OcrException(OcrErrorCodes.FileNotFound, "File does not exist.");
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            throw new OcrException(OcrErrorCodes.InternalError, $"Unable to read image file: {ex.Message}", ex);
        }

        if (bytes.Length == 0)
        {
            throw new OcrException(OcrErrorCodes.InvalidImage, "Image file is empty.");
        }

        using SKData data = SKData.CreateCopy(bytes);
        using SKCodec? codec = SKCodec.Create(data);
        if (codec is null)
        {
            throw new OcrException(OcrErrorCodes.InvalidImage, "File is not a recognized image or is corrupted.");
        }

        SKImageInfo header = codec.Info;
        if (header.Width <= 0 || header.Height <= 0)
        {
            throw new OcrException(OcrErrorCodes.InvalidImage, "Image header has invalid dimensions.");
        }

        long pixels = (long)header.Width * header.Height;
        if (pixels > maxPixels)
        {
            throw new OcrException(
                OcrErrorCodes.ImageTooLarge,
                $"Image is {header.Width}x{header.Height} ({pixels} pixels), exceeding the {maxPixels} pixel limit.");
        }

        SKBitmap? decoded;
        try
        {
            decoded = SKBitmap.Decode(codec);
        }
        catch (Exception ex)
        {
            throw new OcrException(OcrErrorCodes.InvalidImage, $"Image decoding failed: {ex.Message}", ex);
        }

        if (decoded is null || decoded.Width <= 0 || decoded.Height <= 0)
        {
            decoded?.Dispose();
            throw new OcrException(OcrErrorCodes.InvalidImage, "Image could not be decoded.");
        }

        try
        {
            using (decoded)
            {
                // Normalize: opaque BGRA premultiplied bitmap composited over white.
                var normalized = new SKBitmap(decoded.Width, decoded.Height, SKColorType.Bgra8888, SKAlphaType.Premul);
                using (var canvas = new SKCanvas(normalized))
                {
                    canvas.Clear(SKColors.White);
                    canvas.DrawBitmap(decoded, 0, 0);
                    canvas.Flush();
                }

                return normalized;
            }
        }
        catch (Exception ex) when (ex is not OcrException)
        {
            throw new OcrException(OcrErrorCodes.InvalidImage, $"Image normalization failed: {ex.Message}", ex);
        }
    }

    /// <summary>Creates an opaque copy of the vertical band [top, top+height) of <paramref name="source"/>.</summary>
    public static SKBitmap CropBand(SKBitmap source, int top, int height)
    {
        var band = new SKBitmap(source.Width, height, SKColorType.Bgra8888, SKAlphaType.Premul);
        using var canvas = new SKCanvas(band);
        canvas.Clear(SKColors.White);
        var src = SKRect.Create(0, top, source.Width, height);
        var dst = SKRect.Create(0, 0, source.Width, height);
        canvas.DrawBitmap(source, src, dst);
        canvas.Flush();
        return band;
    }
}
