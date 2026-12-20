namespace StellaJot.OcrWorker.Ocr;

/// <summary>
/// Pure planning logic for vertical chunking of tall screenshots.
/// A tall screenshot is cut into full-width bands of <see cref="DefaultChunkHeight"/> pixels
/// whose consecutive bands overlap by at least <see cref="DefaultOverlap"/> pixels.
/// </summary>
internal static class LongImagePlanner
{
    public const int DefaultChunkHeight = 1600;
    public const int DefaultOverlap = 200;
    public const int SplitMinHeight = 2200;
    public const double SplitMinAspectRatio = 2.2;

    /// <summary>
    /// Splits when height &gt; 2200 px and height / width &gt; 2.2 (the ratio test guards
    /// ordinary tall pages such as A4 scans that are not long screenshots).
    /// </summary>
    public static bool ShouldSplit(int width, int height, bool longImageSplit)
    {
        if (!longImageSplit || width <= 0 || height <= 0)
        {
            return false;
        }

        return height > SplitMinHeight && (double)height / width > SplitMinAspectRatio;
    }

    public static IReadOnlyList<ChunkRange> Plan(
        int width,
        int height,
        int chunkHeight = DefaultChunkHeight,
        int overlap = DefaultOverlap)
    {
        if (width <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(width));
        }

        if (height <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(height));
        }

        if (chunkHeight <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(chunkHeight));
        }

        if (overlap < 0 || overlap >= chunkHeight)
        {
            throw new ArgumentOutOfRangeException(nameof(overlap));
        }

        if (height <= chunkHeight)
        {
            return [new ChunkRange(0, 0, height)];
        }

        int step = chunkHeight - overlap;
        int count = (int)Math.Ceiling((height - overlap) / (double)step);
        if (count < 2)
        {
            count = 2;
        }

        int maxStart = height - chunkHeight;
        var ranges = new List<ChunkRange>(count);
        int previousTop = -1;
        for (int i = 0; i < count; i++)
        {
            int top = (int)Math.Round(i * (double)maxStart / (count - 1), MidpointRounding.AwayFromZero);
            int bottom = Math.Min(height, top + chunkHeight);
            if (top == previousTop)
            {
                continue;
            }

            ranges.Add(new ChunkRange(ranges.Count, top, bottom));
            previousTop = top;
        }

        // Guarantee full coverage even if rounding produced an edge gap.
        if (ranges[^1].Bottom < height)
        {
            ranges.Add(new ChunkRange(ranges.Count, maxStart, height));
        }

        return ranges;
    }
}
