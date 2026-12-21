using System.Text.Json.Serialization;

namespace StellaJot.OcrWorker.Protocol;

internal static class ProtocolConstants
{
    public const int Version = 1;
    public const string EngineName = "RapidOcrNet";
    public const string EngineVersion = "4.2.0";
    public const string ModelSet = "PP-OCRv6Tiny";
}

internal sealed class OcrLineDto
{
    [JsonPropertyName("text")]
    public required string Text { get; init; }

    [JsonPropertyName("score")]
    public required double Score { get; init; }

    /// <summary>Four corners [x, y] in source-image pixels, clockwise from top-left.</summary>
    [JsonPropertyName("box")]
    public required int[][] Box { get; init; }
}

internal sealed class OcrSuccessResponse
{
    [JsonPropertyName("v")]
    public int V { get; init; } = ProtocolConstants.Version;

    [JsonPropertyName("id")]
    public required string Id { get; init; }

    [JsonPropertyName("ok")]
    public bool Ok { get; init; } = true;

    [JsonPropertyName("status")]
    public required string Status { get; init; }

    [JsonPropertyName("text")]
    public required string Text { get; init; }

    [JsonPropertyName("lines")]
    public required List<OcrLineDto> Lines { get; init; }

    [JsonPropertyName("elapsed_ms")]
    public required long ElapsedMs { get; init; }

    [JsonPropertyName("model_version")]
    public required string ModelVersion { get; init; }
}

internal sealed class FailureResponse
{
    [JsonPropertyName("v")]
    public int V { get; init; } = ProtocolConstants.Version;

    [JsonPropertyName("id")]
    public required string Id { get; init; }

    [JsonPropertyName("ok")]
    public bool Ok { get; init; }

    [JsonPropertyName("status")]
    public string Status { get; init; } = "failed";

    [JsonPropertyName("error_code")]
    public required string ErrorCode { get; init; }

    [JsonPropertyName("message")]
    public required string Message { get; init; }

    [JsonPropertyName("elapsed_ms")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public long? ElapsedMs { get; init; }
}

internal sealed class HealthResponse
{
    [JsonPropertyName("v")]
    public int V { get; init; } = ProtocolConstants.Version;

    [JsonPropertyName("id")]
    public required string Id { get; init; }

    [JsonPropertyName("ok")]
    public bool Ok { get; init; } = true;

    [JsonPropertyName("status")]
    public string Status { get; init; } = "done";

    [JsonPropertyName("protocol_version")]
    public int ProtocolVersion { get; init; } = ProtocolConstants.Version;

    [JsonPropertyName("engine")]
    public string Engine { get; init; } = ProtocolConstants.EngineName;

    [JsonPropertyName("engine_version")]
    public string EngineVersion { get; init; } = ProtocolConstants.EngineVersion;

    [JsonPropertyName("model_set")]
    public string ModelSet { get; init; } = ProtocolConstants.ModelSet;

    [JsonPropertyName("model_version")]
    public required string ModelVersion { get; init; }

    [JsonPropertyName("loaded")]
    public required bool Loaded { get; init; }

    [JsonPropertyName("models_ok")]
    public required bool ModelsOk { get; init; }

    [JsonPropertyName("model_status")]
    public required string ModelStatus { get; init; }

    [JsonPropertyName("model_errors")]
    public required List<string> ModelErrors { get; init; }

    [JsonPropertyName("idle_timeout_sec")]
    public required int IdleTimeoutSec { get; init; }
}

internal sealed class UnloadResponse
{
    [JsonPropertyName("v")]
    public int V { get; init; } = ProtocolConstants.Version;

    [JsonPropertyName("id")]
    public required string Id { get; init; }

    [JsonPropertyName("ok")]
    public bool Ok { get; init; } = true;

    [JsonPropertyName("status")]
    public string Status { get; init; } = "done";

    [JsonPropertyName("was_loaded")]
    public required bool WasLoaded { get; init; }

    [JsonPropertyName("unloaded")]
    public required bool Unloaded { get; init; }

    [JsonPropertyName("loaded")]
    public bool Loaded { get; init; }

    [JsonPropertyName("elapsed_ms")]
    public required long ElapsedMs { get; init; }
}

internal sealed class ShutdownResponse
{
    [JsonPropertyName("v")]
    public int V { get; init; } = ProtocolConstants.Version;

    [JsonPropertyName("id")]
    public required string Id { get; init; }

    [JsonPropertyName("ok")]
    public bool Ok { get; init; } = true;

    [JsonPropertyName("status")]
    public string Status { get; init; } = "done";

    [JsonPropertyName("shutting_down")]
    public bool ShuttingDown { get; init; } = true;
}

/// <summary>System.Text.Json source-generation context for all protocol messages (trim/AOT safe).</summary>
[JsonSourceGenerationOptions(WriteIndented = false)]
[JsonSerializable(typeof(OcrSuccessResponse))]
[JsonSerializable(typeof(FailureResponse))]
[JsonSerializable(typeof(HealthResponse))]
[JsonSerializable(typeof(UnloadResponse))]
[JsonSerializable(typeof(ShutdownResponse))]
internal sealed partial class ProtocolJsonContext : JsonSerializerContext
{
}
