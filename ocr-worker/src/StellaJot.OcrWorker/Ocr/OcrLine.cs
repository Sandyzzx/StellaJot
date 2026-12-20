namespace StellaJot.OcrWorker.Ocr;

internal readonly record struct PointI(int X, int Y);

/// <summary>One recognized text line, with its 4-corner polygon in source-image pixel coordinates.</summary>
internal sealed class OcrLine
{
    public required string Text { get; init; }
    public required double Score { get; init; }

    /// <summary>Four corners in clockwise order, starting top-left: TL, TR, BR, BL.</summary>
    public required PointI[] Box { get; init; }

    public int MinX => Box.Min(p => p.X);
    public int MaxX => Box.Max(p => p.X);
    public int MinY => Box.Min(p => p.Y);
    public int MaxY => Box.Max(p => p.Y);
    public int CenterX => (int)Math.Round((MinX + MaxX) / 2.0);
    public int CenterY => (int)Math.Round((MinY + MaxY) / 2.0);
    public int Height => Math.Max(1, MaxY - MinY);

    public OcrLine Translate(int dx, int dy) => new()
    {
        Text = Text,
        Score = Score,
        Box = Box.Select(p => new PointI(p.X + dx, p.Y + dy)).ToArray(),
    };
}

internal readonly record struct ChunkRange(int Index, int Top, int Bottom)
{
    public int Height => Bottom - Top;
}
