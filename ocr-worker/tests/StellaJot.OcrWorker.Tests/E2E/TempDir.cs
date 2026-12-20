namespace StellaJot.OcrWorker.Tests.E2E;

/// <summary>Temporary working directory for E2E tests; deleted on dispose (including junctions).</summary>
internal sealed class TempDir : IDisposable
{
    private TempDir(string path)
    {
        Path = path;
        Directory.CreateDirectory(path);
    }

    public string Path { get; }

    public static TempDir Create(string prefix = "stellajot-e2e-")
    {
        string path = System.IO.Path.Combine(System.IO.Path.GetTempPath(), prefix + Guid.NewGuid().ToString("N"));
        return new TempDir(path);
    }

    public string Combine(params string[] parts) => System.IO.Path.Combine([Path, .. parts]);

    public void Dispose()
    {
        try
        {
            foreach (string dir in Directory.EnumerateDirectories(Path, "*", SearchOption.AllDirectories))
            {
                var info = new DirectoryInfo(dir);
                if (info.Attributes.HasFlag(FileAttributes.ReparsePoint))
                {
                    info.Delete();
                }
            }

            Directory.Delete(Path, recursive: true);
        }
        catch
        {
            // Best-effort cleanup of temp files.
        }
    }
}
