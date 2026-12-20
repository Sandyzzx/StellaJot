namespace StellaJot.OcrWorker.Ocr;

/// <summary>
/// Resolves a caller-supplied relative attachment path strictly inside an attachments root.
/// Rejects absolute paths, drive letters, UNC paths, stream separators, ".." traversal and
/// symbolic-link / junction escapes.
/// </summary>
internal static class PathGuard
{
    /// <summary>
    /// Resolves <paramref name="relPath"/> under <paramref name="attachmentsRoot"/>.
    /// Returns null and sets <paramref name="error"/> when the path is rejected.
    /// </summary>
    public static string? Resolve(string attachmentsRoot, string? relPath, out string error)
    {
        error = string.Empty;

        if (string.IsNullOrWhiteSpace(relPath))
        {
            error = "rel_path is empty.";
            return null;
        }

        if (relPath.Contains('\0'))
        {
            error = "rel_path contains a NUL character.";
            return null;
        }

        // Absolute, drive-qualified, UNC or rooted paths are never accepted.
        if (relPath[0] is '/' or '\\' ||
            Path.IsPathRooted(relPath) ||
            !string.IsNullOrEmpty(Path.GetPathRoot(relPath)) ||
            relPath.Contains(':') ||
            Path.IsPathFullyQualified(relPath))
        {
            error = "rel_path must be relative to the attachments root.";
            return null;
        }

        string[] segments = relPath.Split(['/', '\\'], StringSplitOptions.RemoveEmptyEntries);
        if (segments.Length == 0)
        {
            error = "rel_path does not name a file.";
            return null;
        }

        foreach (string segment in segments)
        {
            if (segment == "..")
            {
                error = "rel_path must not contain '..' segments.";
                return null;
            }

            if (segment == ".")
            {
                continue;
            }

            // Reject characters that are invalid in Windows file names outright.
            if (segment.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0)
            {
                error = "rel_path contains invalid file-name characters.";
                return null;
            }
        }

        string rootFull = Path.GetFullPath(attachmentsRoot);
        string rootReal;
        try
        {
            rootReal = ResolveDirectoryRealPath(rootFull);
        }
        catch (Exception ex)
        {
            error = $"attachments root cannot be resolved: {ex.Message}";
            return null;
        }

        // Walk each segment from the real root, resolving reparse points as we go, so that
        // link targets are checked against the same root boundary.
        string current = rootReal;
        foreach (string segment in segments)
        {
            if (segment == ".")
            {
                continue;
            }

            string resolved;
            try
            {
                resolved = ResolveWithinRoot(current, segment);
            }
            catch (Exception ex)
            {
                error = $"path could not be resolved safely: {ex.Message}";
                return null;
            }

            if (!IsWithin(rootReal, resolved))
            {
                error = "rel_path escapes the attachments root.";
                return null;
            }

            current = resolved;
        }

        if (!IsWithin(rootReal, current) || PathsEqual(current, rootReal))
        {
            error = "rel_path escapes the attachments root.";
            return null;
        }

        return current;
    }

    private static string ResolveWithinRoot(string parent, string segment)
    {
        string next = Path.Combine(parent, segment);
        FileSystemInfo? info = null;

        if (Directory.Exists(next))
        {
            info = new DirectoryInfo(next);
        }
        else if (File.Exists(next))
        {
            info = new FileInfo(next);
        }

        if (info is null)
        {
            // Non-existent tail: nothing to follow, return the lexical path.
            return next;
        }

        if (!info.Attributes.HasFlag(FileAttributes.ReparsePoint))
        {
            return info.FullName;
        }

        FileSystemInfo? target = info.ResolveLinkTarget(returnFinalTarget: true);
        if (target is null)
        {
            throw new IOException($"unresolvable reparse point '{next}'.");
        }

        return Path.GetFullPath(target.FullName);
    }

    private static string ResolveDirectoryRealPath(string fullPath)
    {
        if (!Directory.Exists(fullPath))
        {
            return fullPath;
        }

        var info = new DirectoryInfo(fullPath);
        if (!info.Attributes.HasFlag(FileAttributes.ReparsePoint))
        {
            return Path.GetFullPath(fullPath);
        }

        FileSystemInfo? target = info.ResolveLinkTarget(returnFinalTarget: true);
        return target is null ? fullPath : Path.GetFullPath(target.FullName);
    }

    private static bool IsWithin(string root, string candidate)
    {
        string rootNorm = TrimTrailingSeparators(Path.GetFullPath(root));
        string candidateNorm = TrimTrailingSeparators(Path.GetFullPath(candidate));

        if (PathsEqual(rootNorm, candidateNorm))
        {
            return false;
        }

        string prefix = rootNorm + Path.DirectorySeparatorChar;
        return candidateNorm.StartsWith(prefix, PathComparison);
    }

    private static bool PathsEqual(string a, string b) =>
        string.Equals(a, b, PathComparison);

    private static string TrimTrailingSeparators(string path) =>
        path.Length > 1 ? path.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) : path;

    private static StringComparison PathComparison =>
        OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
}
