using StellaJot.OcrWorker.Ocr;

namespace StellaJot.OcrWorker.Tests;

public sealed class LongImagePlannerTests
{
    [Theory]
    [InlineData(1080, 3400, true, true)]
    [InlineData(1080, 3200, true, true)]
    [InlineData(900, 2201, true, true)]
    [InlineData(1500, 3000, true, false)]   // height 3000 but aspect ratio 2.0 <= 2.2
    [InlineData(1080, 2200, true, false)]   // height must be strictly greater than 2200
    [InlineData(1080, 3400, false, false)]  // disabled by switch
    [InlineData(1080, 1600, true, false)]
    [InlineData(0, 3400, true, false)]
    public void ShouldSplit_FollowsHeightAndAspectThresholds(int width, int height, bool enabled, bool expected)
    {
        Assert.Equal(expected, LongImagePlanner.ShouldSplit(width, height, enabled));
    }

    [Fact]
    public void Plan_ShortImage_ReturnsSingleFullRange()
    {
        IReadOnlyList<ChunkRange> ranges = LongImagePlanner.Plan(800, 1200);

        ChunkRange only = Assert.Single(ranges);
        Assert.Equal(0, only.Top);
        Assert.Equal(1200, only.Bottom);
    }

    [Theory]
    [InlineData(3000)]
    [InlineData(3200)]
    [InlineData(3400)]
    [InlineData(3600)]
    [InlineData(4000)]
    [InlineData(4200)]
    [InlineData(9000)]
    public void Plan_LongImage_CoversFullHeightWithOverlapAndNoGaps(int height)
    {
        IReadOnlyList<ChunkRange> ranges = LongImagePlanner.Plan(1080, height);

        Assert.True(ranges.Count >= 2);
        Assert.Equal(0, ranges[0].Top);
        Assert.Equal(height, ranges[^1].Bottom);

        for (int i = 0; i < ranges.Count; i++)
        {
            Assert.Equal(i, ranges[i].Index);
            Assert.True(ranges[i].Height > 0);
            Assert.True(ranges[i].Height <= LongImagePlanner.DefaultChunkHeight);
            Assert.True(ranges[i].Top >= 0);
            Assert.True(ranges[i].Bottom <= height);

            if (i > 0)
            {
                ChunkRange previous = ranges[i - 1];
                int overlap = previous.Bottom - ranges[i].Top;
                Assert.True(overlap >= LongImagePlanner.DefaultOverlap, $"chunk {i} overlap {overlap} < {LongImagePlanner.DefaultOverlap}");
                Assert.True(ranges[i].Top > previous.Top, "chunk starts must strictly increase");
            }
        }
    }

    [Fact]
    public void Plan_TallRowCount_IsEnoughForMaxTestHeight()
    {
        IReadOnlyList<ChunkRange> ranges = LongImagePlanner.Plan(1080, 3400);

        Assert.Equal(3, ranges.Count);
    }

    [Fact]
    public void Plan_RejectsInvalidArguments()
    {
        Assert.Throws<ArgumentOutOfRangeException>(() => LongImagePlanner.Plan(0, 100));
        Assert.Throws<ArgumentOutOfRangeException>(() => LongImagePlanner.Plan(100, 0));
        Assert.Throws<ArgumentOutOfRangeException>(() => LongImagePlanner.Plan(100, 500, chunkHeight: 0));
        Assert.Throws<ArgumentOutOfRangeException>(() => LongImagePlanner.Plan(100, 500, chunkHeight: 200, overlap: 200));
        Assert.Throws<ArgumentOutOfRangeException>(() => LongImagePlanner.Plan(100, 500, chunkHeight: 200, overlap: -1));
    }
}
