import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  getPlatformCapabilities,
  ohosTransport,
  resolveOhosMediaUrl,
  type OhosHostProxy,
} from "../platform/bridge";
import { AttachmentStrip } from "../components/AttachmentStrip";
import { SettingsDrawer } from "../windows/SettingsDrawer";
import { resetRuntime, setRuntimeApi } from "../ipc/client";
import type { Attachment } from "../ipc/types";

afterEach(() => {
  cleanup();
  ohosTransport.resetForTests();
  delete window.__STELLAJOT_OHOS__;
  delete window.__STELLAJOT_OHOS_CALLBACK__;
  delete window.__STELLAJOT_PLATFORM_OVERRIDE__;
  resetRuntime();
});

describe("HarmonyOS ArkWeb Bridge & Capabilities", () => {
  it("queues requests before bridge:ack and resolves out-of-order requestIds accurately", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const host: OhosHostProxy = {
      platform: "harmonyos-mobile",
      postRequest: (raw) => {
        sent.push(JSON.parse(raw) as Record<string, unknown>);
      },
    };
    window.__STELLAJOT_OHOS__ = host;

    const p1 = ohosTransport.invoke<{ id: string }>("get_note", { id: "n1" });
    const p2 = ohosTransport.invoke<{ id: string }>("get_note", { id: "n2" });

    // 握手完成前只发出 bridge:ready，业务请求缓冲在内存队列中。
    expect(sent).toHaveLength(1);
    expect(sent[0]?.type).toBe("bridge:ready");

    // 宿主确认就绪后自动按序冲刷缓冲请求。
    window.__STELLAJOT_OHOS_CALLBACK__?.(JSON.stringify({ type: "bridge:ack" }));
    expect(sent).toHaveLength(3);
    const req1Id = sent[1]?.requestId as number;
    const req2Id = sent[2]?.requestId as number;
    expect(req2Id).toBeGreaterThan(req1Id);

    // 乱序回传响应（先回 req2，再回 req1），校验不串响应。
    window.__STELLAJOT_OHOS_CALLBACK__?.(
      JSON.stringify({ type: "rpc:response", requestId: req2Id, ok: true, data: { id: "n2" } }),
    );
    window.__STELLAJOT_OHOS_CALLBACK__?.(
      JSON.stringify({ type: "rpc:response", requestId: req1Id, ok: true, data: { id: "n1" } }),
    );

    await expect(p1).resolves.toEqual({ id: "n1" });
    await expect(p2).resolves.toEqual({ id: "n2" });
  });

  it("delivers native events to subscribers and builds zero-Base64 __media URLs", async () => {
    const host: OhosHostProxy = {
      platform: "harmonyos-mobile",
      immediateReady: true,
      mediaOrigin: "https://stellajot.local",
      postRequest: () => {},
    };
    window.__STELLAJOT_OHOS__ = host;

    const received: unknown[] = [];
    const unlisten = await ohosTransport.subscribe("vault:locked", (payload) => {
      received.push(payload);
    });
    window.__STELLAJOT_OHOS_CALLBACK__?.(
      JSON.stringify({ type: "event", name: "vault:locked", payload: { reason: "background" } }),
    );
    expect(received).toEqual([{ reason: "background" }]);
    unlisten();

    expect(
      resolveOhosMediaUrl("vault", "att-1", { preferOriginal: true, sessionToken: "9988" }),
    ).toBe("https://stellajot.local/__media/vault/att-1?orig=1&token=9988");
    expect(resolveOhosMediaUrl("normal", "att-2")).toBe(
      "https://stellajot.local/__media/normal/att-2?orig=0",
    );
  });

  it("hides Windows-only settings and renders HarmonyOS native capabilities on harmonyos-mobile", async () => {
    window.__STELLAJOT_PLATFORM_OVERRIDE__ = "harmonyos-mobile";
    const caps = getPlatformCapabilities();
    expect(caps.supportsCameraCapture).toBe(true);
    expect(caps.supportsVoiceInput).toBe(true);
    expect(caps.supportsWidgets).toBe(true);
    expect(caps.supportsLiveWindow).toBe(true);
    expect(caps.supportsXiaoyiIntents).toBe(true);
    expect(caps.supportsEdgeDock).toBe(false);
    expect(caps.supportsAutostart).toBe(false);
    expect(caps.supportsInAppUpdater).toBe(false);

    setRuntimeApi({
      getSettings: vi.fn().mockResolvedValue([]),
      dataLocation: vi.fn().mockResolvedValue("/data/storage/el2/base/haps/entry/files"),
      getAppVersion: vi.fn().mockResolvedValue({
        version: "0.3.1",
        baseVersion: "0.3.1",
        commit: "ohos",
        commitCount: 1,
        dirty: false,
        display: "星便签 v0.3.1 (HarmonyOS)",
      }),
      listBackups: vi.fn().mockResolvedValue([]),
      getAutostartStatus: vi.fn().mockResolvedValue({ supported: false, enabled: false }),
      getLegacyCredentialStatus: vi.fn().mockResolvedValue({ present: false }),
      getShortcutStatus: vi.fn().mockResolvedValue({ registered: false, accelerator: "" }),
      ocrHealth: vi.fn().mockResolvedValue({ ready: true }),
      getMemoryStatus: vi.fn().mockResolvedValue({
        installed: false,
        enabled: false,
        modelId: "bge-small-zh-v1.5-int8",
        modelName: "BGE",
        dim: 512,
        packDir: "",
        packBytes: 0,
        indexed: 0,
        total: 0,
        pending: 0,
        indexing: false,
        loaded: false,
        state: "unavailable",
        ocrBusy: false,
        recommendEnabled: true,
        inputHintEnabled: false,
      }),
      getMcpStatus: vi.fn().mockResolvedValue({
        enabled: false,
        readEnabled: false,
        writeEnabled: false,
        consentAckedAt: 0,
        clients: [],
        pendingWriteCount: 0,
      }),
      updaterGetStatus: vi.fn().mockResolvedValue({ state: "unsupported", currentVersion: "0.3.1" }),
      vaultStatus: vi.fn().mockResolvedValue({
        initialized: false,
        unlocked: false,
        idleTimeoutMin: 3,
      }),
    });

    render(
      <SettingsDrawer
        open
        onClose={() => {}}
        settings={[]}
        onSettingsChanged={() => {}}
        onOpenTrash={() => {}}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("鸿蒙原生能力")).toBeInTheDocument();
    });
    expect(screen.getByText("桌面万能卡片")).toBeInTheDocument();
    expect(screen.getByText("实况窗与小艺意图")).toBeInTheDocument();
    expect(screen.queryByLabelText("登录 Windows 时启动")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("离开星便签后收起")).not.toBeInTheDocument();
  });

  it("renders Schema v13 audio attachment with duration badge and offline transcript", async () => {
    const audioAttachment: Attachment = {
      id: "att-audio-1",
      noteId: "note-1",
      draftId: null,
      relPath: "2026/12/voice_demo.wav",
      digest: "0".repeat(64),
      ocrStatus: "done",
      ocrRaw: "明天下午三点提交鸿蒙架构方案",
      ocrEdited: null,
      linesJson: null,
      modelVersion: "core-speech-offline",
      version: 2,
      createdAt: Date.now(),
      deletedAt: null,
      mediaKind: "audio",
      durationMs: 12000,
    };

    setRuntimeApi({
      readAttachmentPreview: vi.fn().mockResolvedValue({
        mimeType: "audio/wav",
        dataUrl: "data:audio/wav;base64,UklGRg==",
        relPath: audioAttachment.relPath,
        version: 2,
        mediaKind: "audio",
        durationMs: 12000,
      }),
    });

    render(<AttachmentStrip attachments={[audioAttachment]} onRefresh={() => {}} />);

    await waitFor(() => {
      expect(screen.getByText("🎙 语音 · 00:12")).toBeInTheDocument();
    });
    expect(screen.getByText("已转写")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "展开" }));
    expect(screen.getByDisplayValue("明天下午三点提交鸿蒙架构方案")).toBeInTheDocument();
  });
});
