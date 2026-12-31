import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  getPlatformCapabilities,
  ohosTransport,
  resolveOhosMediaUrl,
  type OhosHostProxy,
} from "../platform/bridge";
import { AttachmentStrip } from "../components/AttachmentStrip";
import { resolveThemePalette } from "../App";
import { MainDock } from "../windows/MainDock";
import { SettingsDrawer } from "../windows/SettingsDrawer";
import { resetRuntime, setRuntimeApi } from "../ipc/client";
import { todayIso } from "../lib/format";
import type { Attachment, Note } from "../ipc/types";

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
      expect(screen.getByText("00:12")).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: /播放 语音附件/ })).toBeInTheDocument();
    expect(screen.getByText("已转写")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "展开" }));
    expect(screen.getByDisplayValue("明天下午三点提交鸿蒙架构方案")).toBeInTheDocument();
  });

  it("hides desktop collapse button, opens in-app full-screen note sheet and closes on ohos:back-press", async () => {
    const sentCommands: string[] = [];
    const host: OhosHostProxy = {
      platform: "harmonyos-mobile",
      immediateReady: true,
      postRequest: (raw) => {
        const msg = JSON.parse(raw) as { requestId?: number; cmd?: string };
        if (msg.cmd) sentCommands.push(msg.cmd);
        if (typeof msg.requestId === "number") {
          window.__STELLAJOT_OHOS_CALLBACK__?.(
            JSON.stringify({ type: "rpc:response", requestId: msg.requestId, ok: true, data: null }),
          );
        }
      },
    };
    window.__STELLAJOT_OHOS__ = host;

    const today = todayIso();
    const note: Note = {
      id: "ohos-note-1",
      title: "折叠屏便签",
      body: "支持外屏单栏与展开双栏",
      day: today,
      color: "none",
      coverId: null,
      localOnly: false,
      searchable: true,
      pinnedToLibrary: false,
      tags: [],
      completedAt: null,
      deletedAt: null,
      version: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const openNoteWindow = vi.fn().mockResolvedValue("win-should-not-open");
    setRuntimeApi({
      getSettings: vi.fn().mockResolvedValue([]),
      getDockCollapsed: vi.fn().mockResolvedValue(false),
      getDockEdge: vi.fn().mockResolvedValue("right"),
      listNotes: vi.fn().mockResolvedValue([note]),
      listDayNotes: vi.fn().mockResolvedValue([note]),
      getNote: vi.fn().mockResolvedValue(note),
      listItems: vi.fn().mockResolvedValue([]),
      listDrafts: vi.fn().mockResolvedValue([]),
      listMarkedDays: vi.fn().mockResolvedValue([]),
      listAttachments: vi.fn().mockResolvedValue([]),
      listTags: vi.fn().mockResolvedValue([]),
      listDerivedNotes: vi.fn().mockResolvedValue([]),
      getRelatedRecords: vi.fn().mockResolvedValue({ enabled: false, items: [] }),
      todayView: vi.fn().mockResolvedValue({
        today,
        nowMs: Date.now(),
        tz: "Asia/Shanghai",
        rolloverHour: 4,
        carryOverEnabled: false,
        isAfterRollover: true,
        events: [],
        planned: [],
        dueToday: [],
        prep: [],
        pastIncomplete: [],
        completedToday: [],
      }),
      reminderUnhandled: vi.fn().mockResolvedValue([]),
      getMemoryStatus: vi.fn().mockResolvedValue({
        installed: false,
        enabled: false,
        modelId: "",
        modelName: "",
        dim: 0,
        packDir: "",
        packBytes: 0,
        packSource: "",
        installedAt: null,
        indexed: 0,
        total: 0,
        pending: 0,
        indexing: false,
        loaded: false,
        state: "uninstalled",
        lastError: null,
        ocrBusy: false,
        recommendEnabled: false,
        inputHintEnabled: false,
      }),
      getShortcutStatus: vi.fn().mockResolvedValue({
        accelerator: "",
        registered: false,
        error: null,
        hint: "",
      }),
      getDraft: vi.fn().mockResolvedValue(null),
      getExternalContentRevision: vi.fn().mockResolvedValue({ dbGeneration: 1, revision: 0 }),
      openNoteWindow,
    });

    render(<MainDock />);
    await screen.findByText("折叠屏便签");
    // 鸿蒙移动端隐藏桌面收边按钮，呈现方案 B 底部悬浮录入胶囊（随手记 + 直开相机 + 按住说话）
    expect(screen.queryByRole("button", { name: "收起到右侧" })).toBeNull();
    expect(screen.getByRole("button", { name: "随手记..." })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "拍照或选择图片" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "按住说话流式识别" })).toBeInTheDocument();
    expect(screen.queryByText(/导入本地音频/)).toBeNull();
    // 移动端默认主题为白瓷（porcelain）
    expect(resolveThemePalette([], false, true)).toBe("porcelain");
    expect(resolveThemePalette([], true, true)).toBe("porcelain");

    // 点击卡片 ⋯ 弹出移动端底部 ActionSheet 而非桌面下拉菜单
    fireEvent.click(screen.getByRole("button", { name: /更多 支持外屏单栏与展开双栏/ }));
    expect(await screen.findByRole("dialog", { name: "便签操作" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));

    // 模拟桌面万能卡片/小艺意图打开指定便签 -> 以应用内全屏详情层呈现而非调用桌面多窗
    window.__STELLAJOT_OHOS_CALLBACK__?.(
      JSON.stringify({
        type: "event",
        name: "ohos:launch-action",
        payload: { action: "open_note", targetId: "ohos-note-1" },
      }),
    );
    expect(await screen.findByRole("dialog", { name: "便签与笔记详情" })).toBeInTheDocument();
    expect(openNoteWindow).not.toHaveBeenCalled();
    await waitFor(() => expect(sentCommands).toContain("set_back_intercept"));

    // 模拟系统侧滑返回手势 -> 逐层关闭全屏详情层
    window.__STELLAJOT_OHOS_CALLBACK__?.(
      JSON.stringify({ type: "event", name: "ohos:back-press", payload: null }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "便签与笔记详情" })).toBeNull());
  });

  it("exposes Drafts and Trash as top-level 1-tap cards inside mobile SettingsDrawer", async () => {
    window.__STELLAJOT_PLATFORM_OVERRIDE__ = "harmonyos-mobile";
    setRuntimeApi({
      getSettings: vi.fn().mockResolvedValue([]),
      listBackups: vi.fn().mockResolvedValue([]),
      getMemoryStatus: vi.fn().mockResolvedValue(null),
      getShortcutStatus: vi.fn().mockResolvedValue(null),
      getAutostartStatus: vi.fn().mockResolvedValue(null),
      getMcpStatus: vi.fn().mockResolvedValue(null),
      getAppVersion: vi.fn().mockResolvedValue({ version: "0.5.0", baseVersion: "0.5.0", commit: "ohos", commitCount: 1, dirty: false, display: "v0.5.0" }),
      updaterGetStatus: vi.fn().mockResolvedValue({ state: "unsupported", currentVersion: "0.5.0", detail: "" }),
      dataLocation: vi.fn().mockResolvedValue("/data/stellajot"),
      packsGetStatus: vi.fn().mockResolvedValue([]),
    });
    const onOpenDrafts = vi.fn();
    const onOpenTrash = vi.fn();
    render(
      <SettingsDrawer
        open
        onClose={() => {}}
        draftCount={3}
        onOpenDrafts={onOpenDrafts}
        onOpenTrash={onOpenTrash}
      />,
    );
    const draftsBtn = await screen.findByRole("button", { name: /草稿箱/ });
    const trashBtn = screen.getByRole("button", { name: /回收站/ });
    expect(draftsBtn).toHaveTextContent("3 条未发送");
    fireEvent.click(draftsBtn);
    expect(onOpenDrafts).toHaveBeenCalledTimes(1);
    fireEvent.click(trashBtn);
    expect(onOpenTrash).toHaveBeenCalledTimes(1);
  });
});
