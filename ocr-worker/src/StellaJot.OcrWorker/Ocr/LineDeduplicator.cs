using System.Text;

namespace StellaJot.OcrWorker.Ocr;

/// <summary>
/// Pure merge logic for recognizing a tall image in overlapping vertical chunks.
/// Lines are normalized into original-image coordinates before this step.
/// </summary>
internal static class LineDeduplicator
{
    public const double SimilarityThreshold = 0.75;
    private const double ReplacementScoreMargin = 0.005;

    /// <summary>
    /// Removes lines that touch an artificial chunk cut, because the overlapping neighbour chunk
    /// contains the complete line. The first chunk's top and the last chunk's bottom are real
    /// image edges and are preserved.
    /// </summary>
    public static List<OcrLine> StripCutLines(
        IReadOnlyList<OcrLine> lines,
        ChunkRange chunk,
        int imageHeight,
        int tolerancePx = 2)
    {
        bool hasChunkAbove = chunk.Top > 0;
        bool hasChunkBelow = chunk.Bottom < imageHeight;
        var kept = new List<OcrLine>(lines.Count);

        foreach (OcrLine line in lines)
        {
            if (hasChunkAbove && line.MinY <= chunk.Top + tolerancePx)
            {
                // Touching the top cut: line is clipped and will be found intact in the chunk above.
                continue;
            }

            if (hasChunkBelow && line.MaxY >= chunk.Bottom - tolerancePx)
            {
                // Touching the bottom cut: line is clipped and will be found intact in the chunk below.
                continue;
            }

            if (string.IsNullOrWhiteSpace(line.Text))
            {
                continue;
            }

            kept.Add(line);
        }

        return kept;
    }

    /// <summary>
    /// Merges per-chunk lines in top-to-bottom order, dropping duplicate detections of the same
    /// visual line in overlap bands. When two lines duplicate each other, the higher-scoring one
    /// wins. Returns lines sorted in reading order (top-to-bottom, then left-to-right).
    /// </summary>
    public static List<OcrLine> Merge(IReadOnlyList<IReadOnlyList<OcrLine>> chunksInOrder, out int duplicateCount)
    {
        var accepted = new List<OcrLine>();
        duplicateCount = 0;

        foreach (IReadOnlyList<OcrLine> chunkLines in chunksInOrder)
        {
            foreach (OcrLine line in chunkLines)
            {
                if (string.IsNullOrWhiteSpace(line.Text))
                {
                    continue;
                }

                int duplicateIndex = -1;
                for (int i = 0; i < accepted.Count; i++)
                {
                    if (AreDuplicates(accepted[i], line))
                    {
                        duplicateIndex = i;
                        break;
                    }
                }

                if (duplicateIndex < 0)
                {
                    accepted.Add(line);
                    continue;
                }

                duplicateCount++;
                if (line.Score > accepted[duplicateIndex].Score + ReplacementScoreMargin)
                {
                    accepted[duplicateIndex] = line;
                }
            }
        }

        return OrderReadingOrder(accepted);
    }

    /// <summary>
    /// Sorts lines into visual rows (top-to-bottom) and left-to-right within each row.
    /// Cells of a table row rarely share an exact vertical center because detection boxes hug
    /// glyphs of different heights, so lines whose centers differ by less than half of the
    /// taller line's height are treated as one visual row before sorting by x.
    /// </summary>
    public static List<OcrLine> OrderReadingOrder(IEnumerable<OcrLine> lines)
    {
        List<OcrLine> byY = lines
            .OrderBy(l => l.CenterY)
            .ThenBy(l => l.MinX)
            .ToList();
        var ordered = new List<OcrLine>(byY.Count);
        int i = 0;
        while (i < byY.Count)
        {
            OcrLine anchor = byY[i];
            int j = i + 1;
            while (j < byY.Count)
            {
                OcrLine candidate = byY[j];
                double tolerance = Math.Max(8.0, 0.5 * Math.Max(anchor.Height, candidate.Height));
                if (candidate.CenterY - anchor.CenterY > tolerance)
                {
                    break;
                }

                j++;
            }

            ordered.AddRange(byY
                .Skip(i)
                .Take(j - i)
                .OrderBy(l => l.MinX)
                .ThenBy(l => l.CenterY));
            i = j;
        }

        return ordered;
    }

    public static bool AreDuplicates(OcrLine a, OcrLine b)
    {
        // 1. Vertical proximity: the two boxes must describe the same text row.
        double maxHeight = Math.Max(a.Height, b.Height);
        double verticalTolerance = Math.Max(10.0, 0.5 * maxHeight);
        if (Math.Abs(a.CenterY - b.CenterY) > verticalTolerance)
        {
            return false;
        }

        // 2. Horizontal overlap (or near-identical centers for zero-width boxes).
        int overlapX = Math.Min(a.MaxX, b.MaxX) - Math.Max(a.MinX, b.MinX);
        if (overlapX <= 0)
        {
            double centerTolerance = 0.5 * Math.Max(a.MaxX - a.MinX, b.MaxX - b.MinX);
            if (Math.Abs(a.CenterX - b.CenterX) > centerTolerance)
            {
                return false;
            }
        }

        // 3. Text similarity on whitespace-stripped, case-folded text.
        string na = Normalize(a.Text);
        string nb = Normalize(b.Text);
        if (na.Length == 0 || nb.Length == 0)
        {
            return false;
        }

        if (na == nb)
        {
            return true;
        }

        // Short tokens (e.g. "6%", "16:00") must match exactly to avoid merging adjacent values.
        if (na.Length < 4 || nb.Length < 4)
        {
            return false;
        }

        return Similarity(na, nb) >= SimilarityThreshold;
    }

    public static string Normalize(string text)
    {
        var sb = new StringBuilder(text.Length);
        foreach (char c in text)
        {
            if (!char.IsWhiteSpace(c))
            {
                sb.Append(char.ToLowerInvariant(c));
            }
        }

        return sb.ToString();
    }

    /// <summary>1 - normalized Levenshtein distance, in [0, 1].</summary>
    public static double Similarity(string a, string b)
    {
        if (a.Length == 0 && b.Length == 0)
        {
            return 1.0;
        }

        int maxLen = Math.Max(a.Length, b.Length);
        if (maxLen == 0)
        {
            return 1.0;
        }

        int distance = Levenshtein(a, b);
        return 1.0 - (double)distance / maxLen;
    }

    public static int Levenshtein(string a, string b)
    {
        if (a.Length == 0)
        {
            return b.Length;
        }

        if (b.Length == 0)
        {
            return a.Length;
        }

        int[] previous = new int[b.Length + 1];
        int[] current = new int[b.Length + 1];
        for (int j = 0; j <= b.Length; j++)
        {
            previous[j] = j;
        }

        for (int i = 1; i <= a.Length; i++)
        {
            current[0] = i;
            for (int j = 1; j <= b.Length; j++)
            {
                int cost = a[i - 1] == b[j - 1] ? 0 : 1;
                current[j] = Math.Min(
                    Math.Min(current[j - 1] + 1, previous[j] + 1),
                    previous[j - 1] + cost);
            }

            (previous, current) = (current, previous);
        }

        return previous[b.Length];
    }
}
