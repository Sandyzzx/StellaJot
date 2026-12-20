using StellaJot.OcrWorker.Ocr;

namespace StellaJot.OcrWorker.Tests;

public sealed class PathGuardTests : IDisposable
{
    private readonly string _sandbox;
    private readonly string _root;

    public PathGuardTests()
    {
        _sandbox = Path.Combine(Path.GetTempPath(), "stellajot-pathguard-" + Guid.NewGuid().ToString("N"));
        _root = Path.Combine(_sandbox, "attachments");
        Directory.CreateDirectory(Path.Combine(_root, "2026", "12"));
        File.WriteAllBytes(Path.Combine(_root, "2026", "12", "sample.png"), [1, 2, 3]);
        File.WriteAllText(Path.Combine(_sandbox, "secret.txt"), "outside");
    }

    public void Dispose()
    {
        try
        {
            // Remove junctions before recursive delete so the outside target is not touched.
            foreach (string dir in Directory.EnumerateDirectories(_root, "*", SearchOption.AllDirectories))
            {
                var info = new DirectoryInfo(dir);
                if (info.Attributes.HasFlag(FileAttributes.ReparsePoint))
                {
                    info.Delete();
                }
            }

            Directory.Delete(_sandbox, recursive: true);
        }
        catch
        {
            // Best-effort temp cleanup.
        }
    }

    [Fact]
    public void Resolve_NormalRelativePath_ReturnsFullPathInsideRoot()
    {
        string? resolved = PathGuard.Resolve(_root, "2026/12/sample.png", out string error);

        Assert.NotNull(resolved);
        Assert.Equal(string.Empty, error);
        Assert.Equal(Path.GetFullPath(Path.Combine(_root, "2026", "12", "sample.png")), resolved);
    }

    [Fact]
    public void Resolve_BackslashSeparators_AreAccepted()
    {
        string? resolved = PathGuard.Resolve(_root, @"2026\12\sample.png", out string error);

        Assert.NotNull(resolved);
        Assert.Equal(string.Empty, error);
    }

    [Fact]
    public void Resolve_LeadingDotSlash_IsAccepted()
    {
        string? resolved = PathGuard.Resolve(_root, "./2026/12/sample.png", out _);

        Assert.NotNull(resolved);
    }

    [Fact]
    public void Resolve_NonExistentFileInsideRoot_IsStillResolvedForLaterNotFoundCheck()
    {
        string? resolved = PathGuard.Resolve(_root, "2026/12/missing.png", out _);

        Assert.NotNull(resolved);
        Assert.StartsWith(Path.GetFullPath(_root), resolved!, StringComparison.OrdinalIgnoreCase);
    }

    [Theory]
    [InlineData("../secret.txt")]
    [InlineData("..\\secret.txt")]
    [InlineData("2026/../../secret.txt")]
    [InlineData("2026/12/../../../secret.txt")]
    [InlineData("2026\\..\\12\\..\\..\\secret.txt")]
    [InlineData("..")]
    [InlineData("2026/../2026/12/sample.png")]
    public void Resolve_ParentTraversal_IsRejected(string relPath)
    {
        string? resolved = PathGuard.Resolve(_root, relPath, out string error);

        Assert.Null(resolved);
        Assert.NotEqual(string.Empty, error);
    }

    [Theory]
    [InlineData(@"C:\Windows\win.ini")]
    [InlineData("C:/Windows/win.ini")]
    [InlineData("/etc/passwd")]
    [InlineData(@"\\server\share\file.png")]
    [InlineData("//server/share/file.png")]
    [InlineData(@"\2026\12\sample.png")]
    [InlineData("C:2026/12/sample.png")]
    [InlineData("D:")]
    public void Resolve_AbsoluteDriveOrUncPath_IsRejected(string relPath)
    {
        string? resolved = PathGuard.Resolve(_root, relPath, out _);

        Assert.Null(resolved);
    }

    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData(".")]
    [InlineData("./")]
    [InlineData("2026/12/sample.png\0.png")]
    [InlineData("2026/12/sample.png:stream")]
    [InlineData("2026/12/bad<name>.png")]
    public void Resolve_EmptyMalformedOrStreamPath_IsRejected(string relPath)
    {
        string? resolved = PathGuard.Resolve(_root, relPath, out _);

        Assert.Null(resolved);
    }

    [Fact]
    public void Resolve_NullPath_IsRejected()
    {
        Assert.Null(PathGuard.Resolve(_root, null, out _));
    }

    [Fact]
    public void Resolve_DirectoryJunctionEscapingRoot_IsRejected()
    {
        string outsideDir = Path.Combine(_sandbox, "outside-dir");
        Directory.CreateDirectory(outsideDir);
        File.WriteAllText(Path.Combine(outsideDir, "leak.txt"), "outside");

        string link = Path.Combine(_root, "escape");
        if (!TryCreateJunction(link, outsideDir))
        {
            // Creating junctions can be blocked by policy; nothing to assert in that case.
            return;
        }

        string? resolved = PathGuard.Resolve(_root, "escape/leak.txt", out string error);

        Assert.Null(resolved);
        Assert.NotEqual(string.Empty, error);
    }

    [Fact]
    public void Resolve_FileSymlinkEscapingRoot_IsRejected()
    {
        string outsideFile = Path.Combine(_sandbox, "secret.txt");
        string link = Path.Combine(_root, "link.txt");
        if (!TryCreateFileSymlink(link, outsideFile))
        {
            return;
        }

        string? resolved = PathGuard.Resolve(_root, "link.txt", out _);

        Assert.Null(resolved);
    }

    internal static bool TryCreateJunction(string linkPath, string targetPath)
    {
        try
        {
            var psi = new System.Diagnostics.ProcessStartInfo
            {
                FileName = "cmd.exe",
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            psi.ArgumentList.Add("/c");
            psi.ArgumentList.Add("mklink");
            psi.ArgumentList.Add("/J");
            psi.ArgumentList.Add(linkPath);
            psi.ArgumentList.Add(targetPath);
            using var process = System.Diagnostics.Process.Start(psi)!;
            process.WaitForExit(10_000);
            return process.ExitCode == 0 && Directory.Exists(linkPath);
        }
        catch
        {
            return false;
        }
    }

    private static bool TryCreateFileSymlink(string linkPath, string targetPath)
    {
        try
        {
            File.CreateSymbolicLink(linkPath, targetPath);
            return File.Exists(linkPath);
        }
        catch
        {
            return false;
        }
    }
}
