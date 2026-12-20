using SkiaSharp;

namespace StellaJot.OcrWorker.Tests.E2E;

internal readonly record struct TextRow(string Text, float X, float BaselineY, float FontSize = 34f);

internal static class TestImages
{
    public static SKBitmap Render(int width, int height, SKColor background, SKColor foreground, IReadOnlyList<TextRow> rows)
    {
        var bitmap = new SKBitmap(width, height, SKColorType.Bgra8888, SKAlphaType.Premul);
        using var canvas = new SKCanvas(bitmap);
        canvas.Clear(background);

        using SKTypeface? typeface = SKTypeface.FromFamilyName("Microsoft YaHei", SKFontStyle.Normal);
        if (typeface is null)
        {
            throw new InvalidOperationException("Microsoft YaHei typeface is not available on this machine.");
        }

        using var paint = new SKPaint { Color = foreground, IsAntialias = true };
        foreach (TextRow row in rows)
        {
            using var font = new SKFont(typeface, row.FontSize);
            canvas.DrawText(row.Text, row.X, row.BaselineY, font, paint);
        }

        canvas.Flush();
        return bitmap;
    }

    public static void SavePng(SKBitmap bitmap, string path)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        using FileStream fs = File.Create(path);
        if (!bitmap.Encode(fs, SKEncodedImageFormat.Png, 100))
        {
            throw new IOException($"Failed to encode PNG to {path}");
        }
    }

    public static void SaveWhiteImage(string path, int width, int height)
    {
        using SKBitmap bitmap = Render(width, height, SKColors.White, SKColors.Black, []);
        SavePng(bitmap, path);
    }

    public static void SaveChatImage(string path)
    {
        var rows = new List<TextRow>
        {
            new("周五 16:00 前请老王确认报价单", 40, 70),
            new("税率暂按 6%，不要先对外承诺", 40, 150),
            new("报价单金额 12,800.50 元，未确认", 40, 230),
            new("Meeting with Wang at 16:00 tomorrow", 40, 310, 32),
            new("请回复：OK / 确认", 40, 390),
        };
        using SKBitmap bitmap = Render(980, 470, new SKColor(255, 255, 255), new SKColor(28, 28, 30), rows);
        SavePng(bitmap, path);
    }

    public static List<string> SaveLongScreenshot(string path, int width = 1080, int height = 3400)
    {
        const int rowCount = 36;
        const float firstBaseline = 40f;
        float spacing = (height - 120f - firstBaseline) / (rowCount - 1);

        var rows = new List<TextRow>(rowCount);
        var expected = new List<string>(rowCount);
        for (int i = 0; i < rowCount; i++)
        {
            string text = i switch
            {
                0 => "长图首行：老王报价单确认",
                rowCount - 1 => "长图末行：16:00 完成确认",
                _ => $"第{i:00}条 老王报价单 16:00 税率暂按6%",
            };
            expected.Add(text);
            rows.Add(new TextRow(text, 48, firstBaseline + i * spacing, 30f));
        }

        using SKBitmap bitmap = Render(width, height, new SKColor(245, 245, 247), new SKColor(28, 28, 30), rows);
        SavePng(bitmap, path);
        return expected;
    }
}
