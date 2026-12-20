using StellaJot.OcrWorker.Ocr;

namespace StellaJot.OcrWorker.Tests;

public sealed class LineDeduplicatorTests
{
    private static OcrLine MakeLine(string text, double score, int x, int y, int width = 400, int height = 40)
    {
        return new OcrLine
        {
            Text = text,
            Score = score,
            Box =
            [
                new PointI(x, y),
                new PointI(x + width, y),
                new PointI(x + width, y + height),
                new PointI(x, y + height),
            ],
        };
    }

    [Fact]
    public void Merge_SameLineFromTwoOverlappingChunks_IsDeduplicatedKeepingHigherScore()
    {
        OcrLine fromTop = MakeLine("税率暂按6%，不要对外承诺", 0.91, 40, 1500);
        OcrLine fromBottom = MakeLine("税率暂按 6%，不要对外承诺", 0.95, 42, 1503);

        List<OcrLine> merged = LineDeduplicator.Merge([[fromTop], [fromBottom]], out int duplicates);

        OcrLine kept = Assert.Single(merged);
        Assert.Equal(0.95, kept.Score);
        Assert.Equal(1, duplicates);
    }

    [Fact]
    public void Merge_DuplicateWithLowerScore_KeepsExistingHigherScore()
    {
        OcrLine first = MakeLine("周五16:00前请老王确认报价单", 0.96, 40, 1580);
        OcrLine second = MakeLine("周五16:00前请老王确认报价单", 0.90, 40, 1581);

        List<OcrLine> merged = LineDeduplicator.Merge([[first], [second]], out int duplicates);

        OcrLine kept = Assert.Single(merged);
        Assert.Equal(0.96, kept.Score);
        Assert.Equal(1, duplicates);
    }

    [Fact]
    public void Merge_DifferentTextOnSameRow_AreBothKept()
    {
        OcrLine a = MakeLine("税率暂按6%", 0.95, 40, 1500);
        OcrLine b = MakeLine("报价单金额12,800.50元", 0.94, 40, 1502);

        List<OcrLine> merged = LineDeduplicator.Merge([[a], [b]], out int duplicates);

        Assert.Equal(2, merged.Count);
        Assert.Equal(0, duplicates);
    }

    [Fact]
    public void Merge_SimilarTextOnDifferentRows_AreBothKept()
    {
        OcrLine a = MakeLine("第10条 老王报价单 16:00 税率暂按6%", 0.95, 40, 900);
        OcrLine b = MakeLine("第11条 老王报价单 16:00 税率暂按6%", 0.95, 40, 995);

        List<OcrLine> merged = LineDeduplicator.Merge([[a], [b]], out int duplicates);

        Assert.Equal(2, merged.Count);
        Assert.Equal(0, duplicates);
    }

    [Fact]
    public void Merge_ShortNumericTokensOnSameRow_AreNotMerged()
    {
        OcrLine six = MakeLine("6%", 0.95, 100, 500, width: 50);
        OcrLine eight = MakeLine("8%", 0.95, 100, 500, width: 50);

        List<OcrLine> merged = LineDeduplicator.Merge([[six], [eight]], out int duplicates);

        Assert.Equal(2, merged.Count);
        Assert.Equal(0, duplicates);
    }

    [Fact]
    public void Merge_OrdersLinesInReadingOrder()
    {
        OcrLine bottom = MakeLine("第二行", 0.9, 40, 300);
        OcrLine topRight = MakeLine("第一行右", 0.9, 500, 100);
        OcrLine topLeft = MakeLine("第一行左", 0.9, 40, 100);

        List<OcrLine> merged = LineDeduplicator.Merge([[bottom, topRight, topLeft]], out _);

        Assert.Equal(["第一行左", "第一行右", "第二行"], merged.Select(l => l.Text));
    }

    /// <summary>
    /// Orders reading order cell-wise: y-jittered columns in the same visual row stay grouped
    /// and are sorted left-to-right instead of being interleaved by sub-pixel baseline noise.
    /// </summary>
    [Fact]
    public void Merge_GroupsJitteredTableRowColumnsBeforeSortingLeftToRight()
    {
        OcrLine amount = MakeLine("金额", 0.9, 440, 218);
        OcrLine qtyPrice = MakeLine("数量单价", 0.9, 220, 219);
        OcrLine item = MakeLine("项目", 0.9, 40, 220);
        OcrLine note = MakeLine("备注", 0.9, 600, 219);
        OcrLine nextRowLeft = MakeLine("云端存储服务", 0.9, 40, 284, width: 160, height: 39);
        OcrLine nextRowMid = MakeLine("12,800.00", 0.9, 440, 283, width: 130, height: 43);

        List<OcrLine> merged = LineDeduplicator.Merge([[amount, qtyPrice, note, nextRowMid, item, nextRowLeft]], out _);

        Assert.Equal(["项目", "数量单价", "金额", "备注", "云端存储服务", "12,800.00"], merged.Select(l => l.Text));
    }

    [Fact]
    public void Merge_SkipsBlankLines()
    {
        OcrLine blank = MakeLine("   ", 0.5, 10, 10);
        OcrLine real = MakeLine("老王", 0.9, 10, 100);

        List<OcrLine> merged = LineDeduplicator.Merge([[blank, real]], out _);

        Assert.Equal("老王", Assert.Single(merged).Text);
    }

    [Fact]
    public void StripCutLines_RemovesLinesTouchingInternalCutsOnly()
    {
        const int imageHeight = 3400;
        var middle = new ChunkRange(1, 900, 2500);

        OcrLine cutAtTop = MakeLine("被上边界截断", 0.8, 40, 899);
        OcrLine insideTop = MakeLine("完整行1", 0.9, 40, 905);
        OcrLine complete = MakeLine("完整行2", 0.9, 40, 1300);
        OcrLine insideBottom = MakeLine("完整行3", 0.9, 40, 2450);
        OcrLine cutAtBottom = MakeLine("被下边界截断", 0.8, 40, 2465);

        List<OcrLine> kept = LineDeduplicator.StripCutLines([cutAtTop, insideTop, complete, insideBottom, cutAtBottom], middle, imageHeight);

        Assert.Equal(["完整行1", "完整行2", "完整行3"], kept.Select(l => l.Text));
    }

    [Fact]
    public void StripCutLines_FirstChunkKeepsTopEdgeAndLastChunkKeepsBottomEdge()
    {
        const int imageHeight = 3400;
        var first = new ChunkRange(0, 0, 1600);
        var last = new ChunkRange(2, 1800, 3400);

        OcrLine topEdge = MakeLine("首行", 0.9, 40, 0);
        OcrLine lastEdge = MakeLine("末行", 0.9, 40, 3399, height: 1); // bottom == chunk.Bottom - 1 (within tolerance)
        OcrLine lowerCutInFirstChunk = MakeLine("底部截断", 0.8, 40, 1598, height: 20);
        OcrLine upperCutInLastChunk = MakeLine("顶部截断", 0.8, 40, 1801, height: 20);

        List<OcrLine> firstKept = LineDeduplicator.StripCutLines([topEdge, lowerCutInFirstChunk], first, imageHeight);
        List<OcrLine> lastKept = LineDeduplicator.StripCutLines([upperCutInLastChunk, lastEdge], last, imageHeight);

        Assert.Equal(["首行"], firstKept.Select(l => l.Text));
        Assert.Equal(["末行"], lastKept.Select(l => l.Text));
    }

    [Fact]
    public void Similarity_AndLevenshtein_AreConsistent()
    {
        Assert.Equal(0, LineDeduplicator.Levenshtein("abc", "abc"));
        Assert.Equal(1, LineDeduplicator.Levenshtein("abc", "abd"));
        Assert.Equal(1.0, LineDeduplicator.Similarity("报价单", "报价单"));
        Assert.True(LineDeduplicator.Similarity("税率暂按6%，不要对外承诺", "税率暂按 6%，不要对外承诺") >= LineDeduplicator.SimilarityThreshold);
        Assert.True(LineDeduplicator.Similarity("周三截止", "下月再议") < LineDeduplicator.SimilarityThreshold);
        Assert.Equal("税率暂按6%", LineDeduplicator.Normalize(" 税率 暂按 6% "));
    }
}
