import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { setEventSubscriber } from "../ipc/client";
import type { DomainEventName, VoiceStatus } from "../ipc/types";
import { todayIso } from "../lib/format";
import { AttachmentStrip } from "../components/AttachmentStrip";
import { QuickBar } from "../windows/QuickBar";
import { NoteCard } from "../windows/NoteCard";
import { SettingsDrawer } from "../windows/SettingsDrawer";
import { defaultSettings, installApi, makeAttachment, makeDraft, makeNote } from "./helpers";

function makeVoiceStatus(overrides: Partial<VoiceStatus> = {}): VoiceStatus {
  return {
    supported: true,
    packInstalled: false,
    runtimeAvailable: false,
    modelId: "sensevoice-small-int8",
    packDir: "D:/data/voice-pack",
    recording: false,
    paused: false,
    mode: null,
    isPrivate: false,
    durationMs: 0,
    maxDurationMs: 120 * 60 * 1000,
    message: null,
    ...overrides,
  };
}

function setupVoiceMocks(overrides: Record<string, unknown> = {}) {
  setEventSubscriber(async <T,>(_event: DomainEventName, _handler: (payload: T) => void) => () => {});
  const mocks = {
    getDraft: vi.fn().mockResolvedValue(null),
    saveDraft: vi.fn().mockResolvedValue(makeDraft({ id: "draft-v1" })),
    deleteDraft: vi.fn().mockResolvedValue(undefined),
    listDrafts: vi.fn().mockResolvedValue([]),
    listTags: vi.fn().mockResolvedValue([]),
    parseTime: vi.fn().mockResolvedValue({ candidates: [], text: "" }),
    resizeQuickBar: vi.fn().mockResolvedValue(96),
    hideQuickBar: vi.fn().mockResolvedValue(undefined),
    quickBarTransformStart: vi.fn().mockResolvedValue(undefined),
    setQuickBarAutoHeight: vi.fn().mockResolvedValue(true),
    dockReportActivity: vi.fn().mockResolvedValue({}),
    captureRegion: vi.fn().mockResolvedValue(null),
    listAttachments: vi.fn().mockResolvedValue([]),
    readAttachmentPreview: vi.fn().mockResolvedValue({ mimeType: "audio/wav", dataUrl: "", relPath: "a.wav" }),
    createNote: vi.fn().mockResolvedValue(makeNote({ day: todayIso() })),
    getSettings: vi.fn().mockResolvedValue(defaultSettings),
    setSetting: vi.fn(async (_op: string, key: string, valueJson: string) => ({ key, valueJson })),
    dataLocation: vi.fn().mockResolvedValue("D:/data"),
    listBackups: vi.fn().mockResolvedValue([]),
    getShortcutStatus: vi.fn().mockResolvedValue({ accelerator: "Alt+Space", registered: true, error: null, hint: "Alt+Space" }),
    getAutostartStatus: vi.fn().mockResolvedValue({
      enabled: false,
      supported: true,
      currentExe: "D:/StellaJot/stellajot.exe",
      registeredCommand: null,
      registeredExe: null,
      pathMismatch: false,
      message: "默认关闭",
    }),
    getAppVersion: vi.fn().mockResolvedValue({
      version: "0.5.0",
      baseVersion: "0.5.0",
      dirty: false,
      commit: "abc1234",
      commitCount: 1,
      display: "0.5.0",
      isPackagedStore: false,
    }),
    updaterGetStatus: vi.fn().mockResolvedValue({
      phase: "idle",
      currentVersion: "0.5.0",
      canApply: true,
      activeSource: "atomgit",
    }),
    getMemoryStatus: vi.fn().mockResolvedValue(null),
    getMcpStatus: vi.fn().mockResolvedValue({
      policy: { readEnabled: false, writeEnabled: false },
      clients: [],
      pendingProposals: 0,
    }),
    voiceGetStatus: vi.fn().mockResolvedValue(makeVoiceStatus()),
    voiceStartRecording: vi.fn().mockResolvedValue(makeVoiceStatus({ recording: true })),
    voicePauseRecording: vi.fn().mockResolvedValue(makeVoiceStatus({ recording: true, paused: true })),
    voiceResumeRecording: vi.fn().mockResolvedValue(makeVoiceStatus({ recording: true, paused: false })),
    voiceStopRecording: vi.fn().mockResolvedValue({
      durationMs: 12_500,
      transcript: "明天上午十点同步评审",
      offlineEngineUsed: true,
      savedAudio: true,
      attachment: makeAttachment({
        id: "att-voice-1",
        relPath: "2026/12/voice.wav",
        mediaKind: "audio",
        durationMs: 12_500,
        ocrStatus: "done",
        ocrRaw: "明天上午十点同步评审",
      }),
      tempFilePath: null,
      message: null,
    }),
    voiceCancelRecording: vi.fn().mockResolvedValue(makeVoiceStatus()),
    voiceStartTest: vi.fn().mockResolvedValue(
      makeVoiceStatus({ recording: true, mode: "test", maxDurationMs: 10_000 }),
    ),
    voiceStopTest: vi.fn().mockResolvedValue({
      durationMs: 3200,
      peakLevel: 0.42,
      hasSignal: true,
      inputSource: "mic",
      dataUrl: "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA=",
      message: "已检测到有效声音，点击下方即可试听回放",
    }),
    voiceImportAudioFile: vi.fn().mockResolvedValue(
      makeAttachment({
        id: "att-import-1",
        relPath: "2026/12/meeting.m4a",
        mediaKind: "audio",
        ocrStatus: "skipped",
      }),
    ),
    voiceTranscribeAttachment: vi.fn().mockResolvedValue(
      makeAttachment({
        id: "att-import-1",
        relPath: "2026/12/meeting.m4a",
        mediaKind: "audio",
        ocrStatus: "done",
        ocrRaw: "会议纪要转写完成",
      }),
    ),
    voiceImportPackDir: vi.fn().mockResolvedValue(
      makeVoiceStatus({ packInstalled: true, runtimeAvailable: true }),
    ),
    voiceUninstallPack: vi.fn().mockResolvedValue(makeVoiceStatus({ packInstalled: false })),
    packsGetStatus: vi.fn().mockResolvedValue([
      {
        id: "ocr",
        name: "离线截图 OCR（PP-OCRv6 Tiny）",
        description: "本地截图文字识别与搜索建索引",
        installed: true,
        enabled: true,
        bundled: true,
        runtimeReady: true,
        modelReady: true,
        approxSizeLabel: "约 16 MB",
        installedBytes: 16_000_000,
        installDir: "D:/StellaJot/ocr",
        source: "bundled",
        canRemove: false,
      },
      {
        id: "memory",
        name: "本地语义记忆（BGE-small-zh INT8）",
        description: "离线语义检索与相关记录回捞",
        installed: false,
        enabled: false,
        bundled: false,
        runtimeReady: true,
        modelReady: false,
        approxSizeLabel: "约 23 MB",
        installedBytes: 0,
        installDir: null,
        source: null,
        canRemove: false,
      },
      {
        id: "voice",
        name: "离线语音转文字（SenseVoice-Small INT8）",
        description: "120 分钟本地录音与多语种纯离线转写",
        installed: false,
        enabled: false,
        bundled: false,
        runtimeReady: false,
        modelReady: false,
        approxSizeLabel: "约 235 MB",
        installedBytes: 0,
        installDir: null,
        source: null,
        canRemove: false,
      },
    ]),
    packsDownload: vi.fn().mockResolvedValue([
      {
        id: "ocr",
        name: "离线截图 OCR（PP-OCRv6 Tiny）",
        description: "本地截图文字识别与搜索建索引",
        installed: true,
        enabled: true,
        bundled: true,
        runtimeReady: true,
        modelReady: true,
        approxSizeLabel: "约 16 MB",
        installedBytes: 16_000_000,
        installDir: "D:/StellaJot/ocr",
        source: "bundled",
        canRemove: false,
      },
      {
        id: "memory",
        name: "本地语义记忆（BGE-small-zh INT8）",
        description: "离线语义检索与相关记录回捞",
        installed: true,
        enabled: true,
        bundled: false,
        runtimeReady: true,
        modelReady: true,
        approxSizeLabel: "约 23 MB",
        installedBytes: 24_120_382,
        installDir: "D:/data/memory-pack",
        source: "hf-mirror",
        canRemove: true,
      },
      {
        id: "voice",
        name: "离线语音转文字（SenseVoice-Small INT8）",
        description: "120 分钟本地录音与多语种纯离线转写",
        installed: true,
        enabled: true,
        bundled: false,
        runtimeReady: true,
        modelReady: true,
        approxSizeLabel: "约 235 MB",
        installedBytes: 245_000_000,
        installDir: "D:/data/voice-pack",
        source: "downloaded",
        canRemove: true,
      },
    ]),
    packsRemove: vi.fn().mockResolvedValue([]),
    packsCancelDownload: vi.fn().mockResolvedValue(true),
    packsSetEnabled: vi.fn().mockResolvedValue([
      {
        id: "ocr",
        name: "离线截图 OCR（PP-OCRv6 Tiny）",
        description: "本地截图文字识别与搜索建索引",
        installed: true,
        enabled: false,
        bundled: true,
        runtimeReady: true,
        modelReady: true,
        approxSizeLabel: "约 16 MB",
        installedBytes: 16_000_000,
        installDir: "D:/StellaJot/ocr",
        source: "bundled",
        canRemove: false,
      },
      {
        id: "memory",
        name: "本地语义记忆（BGE-small-zh INT8）",
        description: "离线语义检索与相关记录回捞",
        installed: false,
        enabled: false,
        bundled: false,
        runtimeReady: true,
        modelReady: false,
        approxSizeLabel: "约 23 MB",
        installedBytes: 0,
        installDir: null,
        source: null,
        canRemove: false,
      },
      {
        id: "voice",
        name: "离线语音转文字（SenseVoice-Small INT8）",
        description: "120 分钟本地录音与多语种纯离线转写",
        installed: false,
        enabled: false,
        bundled: false,
        runtimeReady: false,
        modelReady: false,
        approxSizeLabel: "约 235 MB",
        installedBytes: 0,
        installDir: null,
        source: null,
        canRemove: false,
      },
    ]),
    packsSelectDir: vi.fn().mockResolvedValue([
      {
        id: "ocr",
        name: "离线截图 OCR（PP-OCRv6 Tiny）",
        description: "本地截图文字识别与搜索建索引",
        installed: true,
        enabled: true,
        bundled: true,
        runtimeReady: true,
        modelReady: true,
        approxSizeLabel: "约 16 MB",
        installedBytes: 16_000_000,
        installDir: "D:/StellaJot/ocr",
        source: "bundled",
        canRemove: false,
      },
      {
        id: "memory",
        name: "本地语义记忆（BGE-small-zh INT8）",
        description: "离线语义检索与相关记录回捞",
        installed: false,
        enabled: false,
        bundled: false,
        runtimeReady: true,
        modelReady: false,
        approxSizeLabel: "约 23 MB",
        installedBytes: 0,
        installDir: null,
        source: null,
        canRemove: false,
      },
      {
        id: "voice",
        name: "离线语音转文字（SenseVoice-Small INT8）",
        description: "120 分钟本地录音与多语种纯离线转写",
        installed: true,
        enabled: true,
        bundled: false,
        runtimeReady: true,
        modelReady: true,
        approxSizeLabel: "约 235 MB",
        installedBytes: 245_000_000,
        installDir: "D:/data/voice-pack",
        source: "local-import",
        canRemove: true,
      },
    ]),
    ...overrides,
  };
  installApi(mocks);
  return mocks;
}

describe("v0.5 离线语音输入与 MSIX 商店合规 UI", () => {
  it("QuickBar 支持开始录音、暂停/继续、完成并插入转写文字，以及语音拆分菜单导入本地音频", async () => {
    const mocks = setupVoiceMocks();
    const user = userEvent.setup();
    render(<QuickBar embedded voiceEnabled ocrEnabled />);
    await waitFor(() => expect(screen.getByLabelText("快捷输入")).not.toHaveAttribute("readonly"));

    // 启动录音
    await user.click(screen.getByRole("button", { name: "语音输入" }));
    await waitFor(() => expect(mocks.voiceStartRecording).toHaveBeenCalledWith("long", false));
    expect(screen.getByRole("region", { name: "语音录音控制条" })).toBeInTheDocument();
    expect(screen.getByText("00:00 / 120:00")).toBeInTheDocument();

    // 暂停与继续
    await user.click(screen.getByRole("button", { name: "暂停" }));
    await waitFor(() => expect(mocks.voicePauseRecording).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("button", { name: "继续" }));
    await waitFor(() => expect(mocks.voiceResumeRecording).toHaveBeenCalledTimes(1));

    // 完成录音：自动插入转写文字
    await user.click(screen.getByRole("button", { name: "完成" }));
    await waitFor(() => expect(mocks.voiceStopRecording).toHaveBeenCalledTimes(1));
    expect((screen.getByLabelText("快捷输入") as HTMLTextAreaElement).value).toContain(
      "明天上午十点同步评审",
    );

    // 语音拆分菜单中支持「导入本地音频」
    await user.click(screen.getByRole("button", { name: "更多语音方式" }));
    await user.click(screen.getByRole("menuitem", { name: "导入本地音频" }));
    await waitFor(() => expect(mocks.voiceImportAudioFile).toHaveBeenCalledTimes(1));
  });

  it("引擎未启用时自动隐藏语音按钮及附件 OCR/转写操作条", async () => {
    setupVoiceMocks();
    render(<QuickBar embedded voiceEnabled={false} ocrEnabled={false} />);
    await waitFor(() => expect(screen.getByLabelText("快捷输入")).not.toHaveAttribute("readonly"));
    expect(screen.queryByRole("button", { name: "语音输入" })).toBeNull();
    expect(screen.queryByRole("button", { name: "更多语音方式" })).toBeNull();

    render(
      <AttachmentStrip
        attachments={[
          makeAttachment({ id: "img-1", relPath: "shot.png", ocrStatus: "done", ocrRaw: "截图文字" }),
          makeAttachment({ id: "aud-1", relPath: "voice.wav", mediaKind: "audio", ocrStatus: "skipped" }),
        ]}
        onRefresh={() => undefined}
        ocrEnabled={false}
        voiceEnabled={false}
      />,
    );
    expect(screen.queryByText("已提取文字")).toBeNull();
    expect(screen.queryByRole("button", { name: "重新识别" })).toBeNull();
    expect(screen.queryByRole("button", { name: "离线转文字" })).toBeNull();
  });

  it("SettingsDrawer 高级页统一离线引擎卡片，展示三态（未安装/未启用/已启用）、开关、三源下载、选目录与进度取消", async () => {
    const holder: {
      progressHandler: ((ev: unknown) => void) | null;
      resolveDownload: ((value: unknown) => void) | null;
      resolveSelectDir: ((value: unknown) => void) | null;
    } = { progressHandler: null, resolveDownload: null, resolveSelectDir: null };
    const mocks = setupVoiceMocks({
      packsSelectDir: vi.fn(
        () =>
          new Promise((resolve) => {
            holder.resolveSelectDir = resolve;
          }),
      ),
      packsDownload: vi.fn(
        () =>
          new Promise((resolve) => {
            holder.resolveDownload = resolve;
          }),
      ),
    });
    setEventSubscriber(async <T,>(event: DomainEventName, handler: (payload: T) => void) => {
      if (event === "packs:progress") {
        holder.progressHandler = handler as (ev: unknown) => void;
      }
      return () => {};
    });

    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} settings={defaultSettings} />);

    await user.click(screen.getByRole("tab", { name: "高级" }));
    expect(screen.queryByRole("region", { name: "离线语音转文字" })).toBeNull();
    expect(screen.queryByRole("region", { name: "本地记忆增强" })).toBeNull();

    expect(await screen.findByRole("list", { name: "离线引擎列表" })).toBeInTheDocument();
    // 统一状态文案为「已启用 / 未启用 / 未安装」
    expect(screen.getByText("已启用")).toBeInTheDocument();
    expect(screen.getAllByText("未安装").length).toBe(2);
    expect(screen.queryByText("随包内置")).toBeNull();

    // 停用 OCR 切换为「未启用」
    await user.click(screen.getByLabelText("启用 离线截图 OCR（PP-OCRv6 Tiny）"));
    await waitFor(() => expect(mocks.packsSetEnabled).toHaveBeenCalledWith("ocr", false));
    expect(await screen.findByText("未启用")).toBeInTheDocument();

    // 手动选择本地目录导入语音模型：期间只显示「选择中…」，绝不误入「下载中…」或展示下载进度条
    const selectVoiceBtn = screen.getByRole("button", {
      name: "为 离线语音转文字（SenseVoice-Small INT8） 选择本地目录",
    });
    const downloadVoiceBtn = screen.getByRole("button", {
      name: "下载 离线语音转文字（SenseVoice-Small INT8）",
    });
    await user.click(selectVoiceBtn);
    await waitFor(() => expect(mocks.packsSelectDir).toHaveBeenCalledWith("voice"));
    expect(selectVoiceBtn).toHaveTextContent("选择中…");
    expect(downloadVoiceBtn).not.toHaveTextContent("下载中");
    expect(screen.queryByRole("progressbar")).toBeNull();
    holder.resolveSelectDir?.([
      {
        id: "ocr",
        name: "离线截图 OCR（PP-OCRv6 Tiny）",
        description: "本地截图文字识别与搜索建索引",
        installed: true,
        enabled: false,
        bundled: true,
        runtimeReady: true,
        modelReady: true,
        approxSizeLabel: "约 16 MB",
        installedBytes: 16_000_000,
        installDir: "D:/StellaJot/ocr",
        source: "bundled",
        canRemove: false,
      },
      {
        id: "memory",
        name: "本地语义记忆（BGE-small-zh INT8）",
        description: "离线语义检索与相关记录回捞",
        installed: false,
        enabled: false,
        bundled: false,
        runtimeReady: true,
        modelReady: false,
        approxSizeLabel: "约 23 MB",
        installedBytes: 0,
        installDir: null,
        source: null,
        canRemove: false,
      },
      {
        id: "voice",
        name: "离线语音转文字（SenseVoice-Small INT8）",
        description: "120 分钟本地录音与多语种纯离线转写",
        installed: true,
        enabled: true,
        bundled: false,
        runtimeReady: true,
        modelReady: true,
        approxSizeLabel: "约 235 MB",
        installedBytes: 245_000_000,
        installDir: "D:/custom/voice-pack",
        source: "downloaded",
        canRemove: true,
      },
    ]);
    await waitFor(() => expect(selectVoiceBtn).toHaveTextContent("选目录"));

    // 语音引擎已安装且启用时显示「录音来源」设置，支持仅麦克风 / 麦克风 + 系统声音 / 仅系统声音切换
    const voiceSourceSelect = (await screen.findByLabelText("录音来源")) as HTMLSelectElement;
    expect(voiceSourceSelect.value).toBe("mic");
    await user.selectOptions(voiceSourceSelect, "mic_and_system");
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "voice.input_source",
        "\"mic_and_system\"",
      ),
    );
    await user.selectOptions(voiceSourceSelect, "system");
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "voice.input_source",
        "\"system\"",
      ),
    );

    // 麦克风与录音测试：点击「测试麦克风」进入实时音量条，点击「停止试听」返回试听播放器
    const testBtn = screen.getByRole("button", { name: "测试麦克风" });
    await user.click(testBtn);
    await waitFor(() => expect(mocks.voiceStartTest).toHaveBeenCalledWith("system"));
    expect(await screen.findByRole("status", { name: "麦克风实时音量测试" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "停止并试听测试录音" }));
    await waitFor(() => expect(mocks.voiceStopTest).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("status", { name: "麦克风测试结果" })).toHaveTextContent(
      "已检测到有效声音",
    );
    expect(screen.getByLabelText("麦克风测试回放")).toBeInTheDocument();

    // 切换镜像源并开始下载记忆包，展示实时进度条与取消按钮
    const memSource = screen.getByLabelText("本地语义记忆（BGE-small-zh INT8） 下载源");
    await user.selectOptions(memSource, "mirror_site");
    await user.click(
      screen.getByRole("button", { name: "下载 本地语义记忆（BGE-small-zh INT8）" }),
    );
    await waitFor(() =>
      expect(mocks.packsDownload).toHaveBeenCalledWith("memory", "mirror_site"),
    );

    holder.progressHandler?.({
      packId: "memory",
      phase: "downloading",
      fileName: "model_quantized.onnx",
      downloadedBytes: 12_000_000,
      totalBytes: 24_000_000,
      percent: 50,
      message: "正在下载 model_quantized.onnx…",
    });

    const bar = await screen.findByRole("progressbar", {
      name: "本地语义记忆（BGE-small-zh INT8） 下载进度",
    });
    expect(bar).toHaveAttribute("aria-valuenow", "50");

    await user.click(
      screen.getByRole("button", { name: "取消下载 本地语义记忆（BGE-small-zh INT8）" }),
    );
    await waitFor(() => expect(mocks.packsCancelDownload).toHaveBeenCalledTimes(1));

    holder.resolveDownload?.([]);
  });

  it("MSIX 商店打包态自动隐藏应用内更新器并提示由 Microsoft Store 管理", async () => {
    setupVoiceMocks({
      getAppVersion: vi.fn().mockResolvedValue({
        version: "0.5.0",
        baseVersion: "0.5.0",
        dirty: false,
        commit: "abc1234",
        commitCount: 1,
        display: "0.5.0",
        isPackagedStore: true,
      }),
    });
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} settings={defaultSettings} />);

    await user.click(screen.getByRole("tab", { name: "数据" }));
    await waitFor(() =>
      expect(screen.getByText("由 Microsoft Store 自动管理")).toBeInTheDocument(),
    );
    expect(screen.queryByRole("button", { name: "检查更新" })).toBeNull();
  });

  it("笔记大窗 NoteCard 接入语音输入、导入音频、转写插入正文与删除语音附件", async () => {
    const note = {
      id: "note-studio-voice",
      title: "产品例会笔记",
      body: "议题一：语音输入对齐。",
      day: "2026-12-30",
      color: "none",
      localOnly: false,
      searchable: true,
      pinnedToLibrary: true,
      tags: ["产品"],
      version: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      deletedAt: null,
    };
    const voiceAtt = makeAttachment({
      id: "att-note-voice-1",
      noteId: note.id,
      draftId: null,
      relPath: "2026/12/note-rec.wav",
      mediaKind: "audio",
      durationMs: 11_000,
      ocrStatus: "done",
      ocrRaw: "补充：笔记和便签保持一致体验。",
      version: 1,
    });
    let currentAttachments: ReturnType<typeof makeAttachment>[] = [];
    const deleteAttachment = vi.fn(async () => {
      currentAttachments = [];
    });
    const mocks = setupVoiceMocks({
      getNote: vi.fn().mockResolvedValue(note),
      listAttachments: vi.fn(async () => currentAttachments),
      listNoteSources: vi.fn().mockResolvedValue([]),
      listTags: vi.fn().mockResolvedValue([]),
      getRelatedRecords: vi.fn().mockResolvedValue({ items: [], status: "disabled", reason: "" }),
      listDrafts: vi.fn().mockResolvedValue([]),
      readAttachmentPreview: vi.fn().mockResolvedValue({
        mimeType: "audio/wav",
        dataUrl: "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA=",
        relPath: voiceAtt.relPath,
        version: 1,
      }),
      deleteAttachment,
      voiceStopRecording: vi.fn(async () => {
        currentAttachments = [voiceAtt];
        return {
          durationMs: 11_000,
          transcript: "补充：笔记和便签保持一致体验。",
          offlineEngineUsed: true,
          savedAudio: true,
          attachment: voiceAtt,
          tempFilePath: null,
          message: null,
        };
      }),
      packsGetStatus: vi.fn().mockResolvedValue([
        {
          id: "ocr",
          name: "离线截图 OCR",
          description: "",
          installed: true,
          enabled: true,
          bundled: true,
          runtimeReady: true,
          modelReady: true,
          approxSizeLabel: "16 MB",
          installedBytes: 16_000_000,
          installDir: "D:/ocr",
          source: "bundled",
          canRemove: false,
        },
        {
          id: "voice",
          name: "离线语音转文字",
          description: "",
          installed: true,
          enabled: true,
          bundled: true,
          runtimeReady: true,
          modelReady: true,
          approxSizeLabel: "244 MB",
          installedBytes: 244_000_000,
          installDir: "D:/voice",
          source: "bundled",
          canRemove: false,
        },
      ]),
    });

    const user = userEvent.setup();
    render(<NoteCard noteId={note.id} standalone />);

    const voiceBtn = await screen.findByRole("button", { name: "语音输入" });
    await user.click(voiceBtn);
    await waitFor(() => expect(mocks.voiceStartRecording).toHaveBeenCalledWith("long", false));
    expect(screen.getByRole("region", { name: "语音录音控制条" })).toBeInTheDocument();

    // 完成录音：转写文字自动插入笔记正文，音频附件可删除并支持一键插入正文
    await user.click(screen.getByRole("button", { name: "完成" }));
    await waitFor(() =>
      expect(mocks.voiceStopRecording).toHaveBeenCalledWith(
        expect.any(String),
        { noteId: note.id },
        true,
      ),
    );
    const bodyInput = screen.getByLabelText("便签正文") as HTMLTextAreaElement;
    expect(bodyInput.value).toContain("补充：笔记和便签保持一致体验。");
    expect(screen.getByRole("button", { name: "撤销插入" })).toBeInTheDocument();

    const delVoiceBtn = await screen.findByRole("button", {
      name: `删除语音 ${voiceAtt.relPath}`,
    });
    await user.click(delVoiceBtn);
    await waitFor(() => expect(deleteAttachment).toHaveBeenCalledTimes(1));
  });
});
