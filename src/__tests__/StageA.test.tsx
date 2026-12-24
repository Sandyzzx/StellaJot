import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { detectTypedCommand, SCREENSHOT_COMMAND_VARIANTS } from "../lib/commands";
import {
  defaultColorConfig,
  LEGACY_COLORS,
  parseColorConfig,
  resolveColorDef,
  serializeColors,
  sortNotesForDisplay,
} from "../lib/colors";
import { InlineNoteEditor } from "../components/InlineNoteEditor";
import { QuickBar } from "../windows/QuickBar";
import { SettingsDrawer } from "../windows/SettingsDrawer";
import { IpcError } from "../ipc/client";
import {
  defaultSettings,
  installApi,
  makeAttachment,
  makeDraft,
  makeNote,
  makeParseResult,
} from "./helpers";

describe("v0.2 统一输入：斜杠指令已全部退役", () => {
  it("六种全半角 /. 与 /。 变体不再触发截图，按普通文本保留", () => {
    for (const command of SCREENSHOT_COMMAND_VARIANTS) {
      const previous = command.charAt(0);
      expect(detectTypedCommand(previous, command, "local")).toBeNull();
      expect(detectTypedCommand("", command, "local")).toBeNull();
      expect(detectTypedCommand(`第一行\n${previous}`, `第一行\n${command}后文`, "local")).toBeNull();
    }
  });

  it("双斜线全半角变体不再触发助手，恢复为普通文本", () => {
    for (const command of ["//", "／/", "/／", "／／"]) {
      const previous = command.charAt(0);
      expect(detectTypedCommand(previous, command)).toBeNull();
      expect(detectTypedCommand("", command)).toBeNull();
      expect(detectTypedCommand("前文", "前文" + command)).toBeNull();
    }
  });

  it("网址、路径、行中字符与已消费文本不误触发", () => {
    expect(detectTypedCommand("https:/", "https://example.com/path", "smart")).toBeNull();
    expect(detectTypedCommand("https://example.com/a/", "https://example.com/a/.b", "smart")).toBeNull();
    expect(detectTypedCommand("~", "~/.config", "smart")).toBeNull();
    expect(detectTypedCommand("前文 /", "前文 /.", "smart")).toBeNull();
    expect(detectTypedCommand("/.", "/..", "smart")).toBeNull();
    expect(detectTypedCommand("记录\n/.config", "记录一\n/.config", "smart")).toBeNull();
    expect(detectTypedCommand("记录\n//备注", "记录一\n//备注", "smart")).toBeNull();
    expect(detectTypedCommand("//", "//注释", "smart")).toBeNull();
  });
});

describe("v1.3 阶段 A：颜色设置与排序", () => {
  it("旧色保留独立映射，新色不重解释历史记录", () => {
    const colors = defaultColorConfig().colors;
    expect(resolveColorDef("sage", colors)?.legacy).toBe(true);
    expect(resolveColorDef("sage", colors)?.hex).toBe(
      LEGACY_COLORS.find((item) => item.id === "sage")?.hex,
    );
    expect(resolveColorDef("apricot", colors)?.name).toContain("旧");
    expect(resolveColorDef("coral", colors)?.hex).toBe("#DF7767");
    expect(resolveColorDef("none", colors)).toBeNull();
  });

  it("按颜色排序遵循设置顺序、同色时间倒序、无色最后；改名只改显示不改正文", () => {
    const entries = [
      ...defaultSettings,
      { key: "notes.colors", valueJson: JSON.stringify([{ id: "amber", name: "重要" }, { id: "coral", name: "工作" }]) },
      { key: "notes.color_display", valueJson: JSON.stringify("tag") },
    ];
    const config = parseColorConfig(entries);
    expect(config.colors.map((item) => item.id).slice(0, 2)).toEqual(["amber", "coral"]);
    expect(config.colors.find((item) => item.id === "amber")?.name).toBe("重要");
    expect(config.display).toBe("tag");
    const notes = [
      makeNote({ id: "a", color: "none", body: "无色最新", createdAt: 500 }),
      makeNote({ id: "b", color: "coral", body: "珊瑚", createdAt: 400 }),
      makeNote({ id: "c", color: "amber", body: "重要旧", createdAt: 100 }),
      makeNote({ id: "d", color: "amber", body: "重要新", createdAt: 300 }),
    ];
    expect(sortNotesForDisplay(notes, "time", config.colors).map((note) => note.id)).toEqual([
      "a",
      "b",
      "d",
      "c",
    ]);
    expect(sortNotesForDisplay(notes, "color", config.colors).map((note) => note.id)).toEqual([
      "d",
      "c",
      "b",
      "a",
    ]);
    const serialized = serializeColors(config.colors);
    expect(serialized).not.toContain("body");
    expect(JSON.parse(serialized)).toEqual(
      config.colors.map((item) => ({ id: item.id, name: item.name })),
    );
  });
});

function drawerMocks(overrides: Record<string, unknown> = {}) {
  const settings = [
    ...defaultSettings,
    { key: "app.autostart", valueJson: "false" },
    { key: "app.idle_collapse_sec", valueJson: "30" },
    { key: "notes.color_display", valueJson: "\"dot\"" },
    {
      key: "notes.colors",
      valueJson: JSON.stringify([
        { id: "coral", name: "珊瑚红" },
        { id: "mint", name: "薄荷绿" },
        { id: "blue", name: "雾蓝" },
        { id: "amber", name: "杏黄" },
      ]),
    },
  ];
  const mocks = {
    getSettings: vi.fn().mockResolvedValue(settings),
    setSetting: vi.fn().mockResolvedValue({ key: "", valueJson: "null" }),
    listBackups: vi.fn().mockResolvedValue([]),
    getShortcutStatus: vi.fn().mockResolvedValue({
      accelerator: "Alt+Space",
      registered: true,
      error: null,
      hint: "Alt+Space",
    }),
    getAiConfigStatus: vi.fn().mockRejectedValue(new Error("not configured")),
    dataLocation: vi.fn().mockResolvedValue("D:/StellaJot-data"),
    getAutostartStatus: vi.fn().mockResolvedValue({
      enabled: false,
      supported: true,
      currentExe: "D:/StellaJot/stellajot.exe",
      registeredCommand: null,
      registeredExe: null,
      pathMismatch: false,
      message: "默认关闭",
    }),
    setAutostart: vi.fn().mockResolvedValue({
      enabled: true,
      supported: true,
      currentExe: "D:/StellaJot/stellajot.exe",
      registeredCommand: "\"D:/StellaJot/stellajot.exe\" --autostart",
      registeredExe: "D:/StellaJot/stellajot.exe",
      pathMismatch: false,
      message: "已开启",
    }),
    listProposals: vi.fn().mockResolvedValue([]),
    ...overrides,
  };
  installApi(mocks);
  return mocks;
}

describe("v1.3 阶段 A：设置（登录启动 / 空闲收边 / 颜色）", () => {
  it("登录 Windows 时启动默认关闭，开启调用 setAutostart；路径失效时显示失效并可重新绑定", async () => {
    const user = userEvent.setup();
    const mocks = drawerMocks();
    const { unmount } = render(<SettingsDrawer open onClose={() => undefined} />);
    const checkbox = (await screen.findByLabelText("登录 Windows 时启动")) as HTMLInputElement;
    await waitFor(() => expect(mocks.getAutostartStatus).toHaveBeenCalled());
    expect(checkbox.checked).toBe(false);
    await user.click(checkbox);
    await waitFor(() => expect(mocks.setAutostart).toHaveBeenCalledTimes(1));
    expect(mocks.setAutostart.mock.calls[0]?.[1]).toBe(true);
    expect(await screen.findByText(/已开启登录启动/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "窗口与行为" })).toBeInTheDocument();
    unmount();

    const mismatch = drawerMocks({
      getAutostartStatus: vi.fn().mockResolvedValue({
        enabled: true,
        supported: true,
        currentExe: "E:/New/stellajot.exe",
        registeredCommand: "\"D:/Old/stellajot.exe\" --autostart",
        registeredExe: "D:/Old/stellajot.exe",
        pathMismatch: true,
        message: "启动项指向旧程序路径，已失效；请点击重新绑定",
      }),
    });
    render(<SettingsDrawer open onClose={() => undefined} />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("启动项指向旧程序路径，已失效");
    await user.click(within(alert).getByRole("button", { name: "重新绑定当前程序路径" }));
    await waitFor(() => expect(mismatch.setAutostart).toHaveBeenCalledTimes(1));
    expect(mismatch.setAutostart.mock.calls[0]?.[1]).toBe(true);
  });

  it("离开星便签后收起提供 立即（0 秒）/ 10 秒 / 30 秒 / 1 分钟 / 仅手动并持久化（旧 0 仅手动兼容）", async () => {
    const user = userEvent.setup();
    const mocks = drawerMocks();
    render(<SettingsDrawer open onClose={() => undefined} />);
    const select = await screen.findByLabelText("离开星便签后收起");
    expect(select).toHaveValue("30");
    expect(screen.getByText("离开星便签 30 秒后收起，期间回来会取消计时。")).toBeInTheDocument();
    expect(within(select).getAllByRole("option").map((option) => option.textContent)).toEqual([
      "立即（0 秒）",
      "10 秒",
      "30 秒",
      "1 分钟",
      "仅手动",
    ]);
    await user.selectOptions(select, "manual");
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "app.idle_collapse_sec",
        "\"manual\"",
      ),
    );
    expect(screen.getByText("点击右上角收起按钮，或按 Esc 逐层退出。")).toBeInTheDocument();
    await user.selectOptions(select, "instant");
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "app.idle_collapse_sec",
        "\"instant\"",
      ),
    );
    expect(
      screen.getByText("点到其他应用或桌面就收起，未写完的内容会留在草稿中。"),
    ).toBeInTheDocument();
    await user.selectOptions(select, "10");
    expect(screen.getByText("离开星便签 10 秒后收起，期间回来会取消计时。")).toBeInTheDocument();
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(expect.any(String), "app.idle_collapse_sec", "10"),
    );
  });

  it("颜色可改名、拖动排序与切换「颜色 + #标签」显示方式", async () => {
    const user = userEvent.setup();
    const mocks = drawerMocks();
    render(<SettingsDrawer open onClose={() => undefined} />);
    const list = await screen.findByRole("list", { name: "颜色列表" });
    const firstInput = within(list).getByLabelText("颜色名称 coral") as HTMLInputElement;
    expect(firstInput.value).toBe("珊瑚红");
    await user.clear(firstInput);
    await user.type(firstInput, "工作");
    fireEvent.blur(firstInput);
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "notes.colors",
        expect.stringContaining("\"name\":\"工作\""),
      ),
    );
    const displaySelect = screen.getByLabelText("颜色标签显示方式");
    expect(displaySelect).toHaveValue("dot");
    await user.selectOptions(displaySelect, "tag");
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "notes.color_display",
        "\"tag\"",
      ),
    );
    // 拖动排序只从拖动柄开始，避免在名称输入框选文字时误排序
    const rows = within(list).getAllByRole("listitem");
    expect(rows[0]).not.toHaveAttribute("draggable");
    expect(rows[0]!.querySelector(".color-id-hint")).toBeNull();
    const handles = within(list).getAllByTitle("拖动排序");
    expect(handles).toHaveLength(4);
    fireEvent.dragStart(handles[0]!);
    fireEvent.dragOver(rows[1]!);
    fireEvent.drop(rows[1]!);
    await waitFor(() => {
      const calls = mocks.setSetting.mock.calls.filter((call) => call[1] === "notes.colors");
      const latest = String(calls.at(-1)?.[2] ?? "");
      expect(latest).toContain("\"id\":\"mint\"");
      expect(latest.indexOf("\"id\":\"mint\"")).toBeLessThan(latest.indexOf("\"id\":\"coral\""));
    });
  });
});

function quickMocks(overrides: Record<string, unknown> = {}) {
  const draftMap = new Map<string, ReturnType<typeof makeDraft>>();
  const mocks = {
    getDraft: vi.fn(async (key: string) => draftMap.get(key) ?? null),
    saveDraft: vi.fn(async (_op: string, input: { ownerKey: string; body: string; contextJson: string }) => {
      const existing = draftMap.get(input.ownerKey);
      const saved = makeDraft({
        id: existing?.id ?? `draft-${input.ownerKey}`,
        ownerKey: input.ownerKey,
        body: input.body,
        contextJson: input.contextJson,
        version: (existing?.version ?? 0) + 1,
      });
      draftMap.set(input.ownerKey, saved);
      return saved;
    }),
    deleteDraft: vi.fn(async (_op: string, id: string) => {
      for (const [key, draft] of draftMap) {
        if (draft.id === id) draftMap.delete(key);
      }
    }),
    createNote: vi.fn(async (_op: string, input: { body: string; day: string }) =>
      makeNote({ id: "note-saved", body: input.body, day: input.day }),
    ),
    commitDraftToNote: vi.fn(async (_op: string, _id: string, _ver: number, input: { body: string; day: string }) =>
      makeNote({ id: "note-saved", body: input.body, day: input.day }),
    ),
    createItem: vi.fn().mockResolvedValue({}),
    addAttachmentBytes: vi.fn().mockResolvedValue(makeAttachment({ id: "att-1", noteId: null, draftId: "d" })),
    listAttachments: vi.fn().mockResolvedValue([]),
    readAttachmentPreview: vi.fn().mockResolvedValue({ mimeType: "image/png", dataUrl: "data:image/png;base64,QUJD", relPath: "x.png" }),
    updateOcrText: vi.fn().mockResolvedValue({ applied: true, reason: null, attachment: null }),
    deleteAttachment: vi.fn().mockResolvedValue(undefined),
    triggerOcr: vi.fn().mockResolvedValue({}),
    runOcrJobs: vi.fn().mockResolvedValue([]),
    captureRegion: vi.fn().mockResolvedValue(null),
    parseTime: vi.fn().mockResolvedValue(makeParseResult()),
    getSettings: vi.fn().mockResolvedValue(defaultSettings),
    resizeQuickBar: vi.fn().mockResolvedValue(112),
    hideQuickBar: vi.fn().mockResolvedValue(undefined),
    quickBarTransformStart: vi.fn().mockResolvedValue(undefined),
    setQuickBarAutoHeight: vi.fn().mockResolvedValue(true),
    getBatchForOperation: vi.fn().mockResolvedValue("batch-save"),
    undoBatch: vi.fn().mockResolvedValue({ sourceBatchId: "batch-save", undoBatchId: "batch-undo", restored: [] }),
    dockReportActivity: vi.fn().mockResolvedValue({}),
    ...overrides,
  };
  installApi(mocks);
  return { mocks, draftMap };
}

describe("v1.3 阶段 A：快捷浮窗保存、撤销、自动收起与拖动缩放", () => {
  it("仅本地草稿恢复后自动保存和提交都保留仅本地标记", async () => {
    const ownerKey = "new:quick:2026-12-21";
    const draft = makeDraft({ ownerKey, localOnly: true, body: "离线原文" });
    const { mocks } = quickMocks({
      getDraft: vi.fn().mockResolvedValue(draft),
      saveDraft: vi.fn().mockResolvedValue({ ...draft, version: 2, body: "离线新内容" }),
    });
    render(<QuickBar defaultDay="2026-12-21" />);
    const input = await screen.findByDisplayValue("离线原文");
    fireEvent.change(input, { target: { value: "离线新内容" } });
    await waitFor(() => expect(mocks.saveDraft).toHaveBeenCalledWith(expect.anything(),
      expect.objectContaining({ body: "离线新内容", localOnly: true })), { timeout: 2500 });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(mocks.commitDraftToNote).toHaveBeenCalledWith(
      expect.anything(), draft.id, 2, expect.objectContaining({ localOnly: true })));
  });

  it("保存后框内显示「已保存 撤销」；撤销新建恢复原稿，已有新文字时原稿退回草稿箱", async () => {
    const user = userEvent.setup();
    const { mocks, draftMap } = quickMocks();
    const restoredDraft = makeDraft({
      id: "draft-restored",
      ownerKey: "new:quick:2026-12-21",
      body: "原稿文字",
      contextJson: JSON.stringify({ day: "2026-12-21", color: "coral" }),
    });
    let undoReady = false;
    mocks.getDraft.mockImplementation(async (key: string) => {
      if (undoReady && key === "new:quick:2026-12-21") return restoredDraft;
      return draftMap.get(key) ?? null;
    });
    mocks.undoBatch.mockImplementation(async () => {
      undoReady = true;
      return { sourceBatchId: "batch-save", undoBatchId: "batch-undo", restored: [] };
    });

    const { unmount } = render(<QuickBar defaultDay="2026-12-21" />);
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    fireEvent.change(input, { target: { value: "原稿文字" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(mocks.createNote.mock.calls.length + mocks.commitDraftToNote.mock.calls.length).toBe(1));
    expect(await screen.findByText("已保存")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "撤销" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "撤销" }));
    await waitFor(() => expect(mocks.undoBatch).toHaveBeenCalledWith("batch-save"));
    await waitFor(() => expect(input.value).toBe("原稿文字"));
    unmount();

    // 有新的输入时让位：保存反馈隐藏，新文字保留
    const second = quickMocks();
    render(<QuickBar defaultDay="2026-12-21" />);
    const input2 = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input2).not.toHaveAttribute("readonly"));
    fireEvent.change(input2, { target: { value: "第一版原稿" } });
    fireEvent.keyDown(input2, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(second.mocks.createNote.mock.calls.length + second.mocks.commitDraftToNote.mock.calls.length).toBe(1));
    expect(screen.getByRole("button", { name: "撤销" })).toBeInTheDocument();
    fireEvent.change(input2, { target: { value: "第二版新文字" } });
    expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
    expect(input2.value).toBe("第二版新文字");
  });

  it("浮动浮窗保存后 5 秒无新输入自动收起；继续输入会取消收起", async () => {
    const { mocks } = quickMocks();
    render(<QuickBar defaultDay="2026-12-21" />);
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    vi.useFakeTimers();
    try {
      fireEvent.change(input, { target: { value: "保存并收起" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await act(async () => {
        for (let i = 0; i < 12; i += 1) await Promise.resolve();
      });
      expect(mocks.createNote.mock.calls.length + mocks.commitDraftToNote.mock.calls.length).toBe(1);
      await act(async () => {
        vi.advanceTimersByTime(4000);
      });
      // 继续输入取消自动收起
      fireEvent.change(input, { target: { value: "继续写" } });
      await act(async () => {
        vi.advanceTimersByTime(6000);
      });
      expect(mocks.hideQuickBar).not.toHaveBeenCalled();
      // 再次保存后 5 秒无输入自动收起
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await act(async () => {
        for (let i = 0; i < 12; i += 1) await Promise.resolve();
      });
      await act(async () => {
        vi.advanceTimersByTime(5000);
        for (let i = 0; i < 12; i += 1) await Promise.resolve();
      });
      expect(mocks.hideQuickBar).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("快捷浮窗日期可改，切换日期先落盘旧草稿并恢复另一天草稿", async () => {
    const oldDraft = makeDraft({
      id: "draft-old-day",
      ownerKey: "new:quick:2026-12-20",
      body: "昨天的草稿",
      contextJson: JSON.stringify({ day: "2026-12-20" }),
    });
    const { mocks } = quickMocks({
      getDraft: vi.fn(async (key: string) => (key === "new:quick:2026-12-20" ? oldDraft : null)),
    });
    render(<QuickBar defaultDay="2026-12-21" />);
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    fireEvent.change(input, { target: { value: "今天写的内容" } });
    fireEvent.click(screen.getByRole("button", { name: "保存日期" }));
    fireEvent.change(screen.getByLabelText("选择保存日期"), { target: { value: "2026-12-20" } });
    await waitFor(() => expect(input.value).toBe("昨天的草稿"));
    expect(mocks.saveDraft.mock.calls.some((call) => call[1]?.ownerKey === "new:quick:2026-12-21" && call[1]?.body === "今天写的内容")).toBe(true);
    expect(screen.queryByText(/输入 \/\. 截图/)).toBeNull();
  });

  it("浮窗拖柄/边缘触发原生移动缩放，双击恢复自适应高度", async () => {
    const { mocks } = quickMocks();
    const { container } = render(<QuickBar defaultDay="2026-12-21" />);
    await screen.findByLabelText("快捷输入");
    const dragbar = container.querySelector(".quickbar-dragbar") as HTMLElement;
    expect(dragbar).not.toBeNull();
    const pointerDown = (element: Element) => {
      const event = new MouseEvent("pointerdown", { bubbles: true, button: 0 });
      Object.defineProperties(event, { isPrimary: { value: true }, pointerId: { value: 1 } });
      fireEvent(element, event);
    };
    pointerDown(dragbar);
    await waitFor(() => expect(mocks.quickBarTransformStart).toHaveBeenCalledWith("move", ""));
    const corner = container.querySelector(".quickbar-resize-handle.dir-se") as HTMLElement;
    pointerDown(corner);
    await waitFor(() => expect(mocks.quickBarTransformStart).toHaveBeenCalledWith("resize", "se"));
    fireEvent.doubleClick(corner);
    await waitFor(() => expect(mocks.setQuickBarAutoHeight).toHaveBeenCalledWith(true));
    mocks.setQuickBarAutoHeight.mockClear();
    fireEvent.doubleClick(dragbar);
    await waitFor(() => expect(mocks.setQuickBarAutoHeight).toHaveBeenCalledWith(true));
    // 四边与四角共 8 个缩放命中区，右下角保留斜纹握把
    expect(container.querySelectorAll(".quickbar-resize-handle")).toHaveLength(8);
    expect(container.querySelector(".quickbar-grip")).not.toBeNull();
  });

  it("保存失败保留原文与待保存图片并可在原地重试", async () => {
    const user = userEvent.setup();
    const { mocks } = quickMocks({
      createNote: vi.fn().mockResolvedValue(makeNote({ id: "note-retry", body: "失败后重试" })),
      commitDraftToNote: vi
        .fn()
        .mockRejectedValueOnce(new Error("磁盘已满"))
        .mockResolvedValue(makeNote({ id: "note-retry", body: "失败后重试" })),
      captureRegion: vi.fn().mockResolvedValue("data:image/png;base64,QUJD"),
    });
    render(<QuickBar embedded defaultDay="2026-12-21" />);
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    await user.click(screen.getByRole("button", { name: "截图" }));
    await waitFor(() => expect(mocks.addAttachmentBytes).toHaveBeenCalled());
    fireEvent.change(input, { target: { value: "失败后重试" } });
    await user.click(screen.getByRole("button", { name: "保存便签" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("保存失败，原文已保留"));
    expect(input.value).toBe("失败后重试");
    await user.click(within(screen.getByRole("alert")).getByRole("button", { name: "重试" }));
    await waitFor(() =>
      expect(mocks.createNote.mock.calls.length + mocks.commitDraftToNote.mock.calls.length).toBe(2),
    );
    expect(input.value).toBe("");
  });
});

describe("v1.3 阶段 A：原位编辑冲突处理", () => {
  it("版本冲突保留两份；保留我的修改会重新读取最新版并覆盖提交", async () => {
    const note = makeNote({ id: "note-inline", body: "原正文", color: "none", version: 1 });
    const latest = makeNote({ id: "note-inline", body: "其他窗口的最新正文", version: 4 });
    const updated = makeNote({ id: "note-inline", body: "我的本地修改", version: 5 });
    const savedDrafts = new Map<string, ReturnType<typeof makeDraft>>();
    const mocks = {
      getNote: vi.fn().mockResolvedValue(latest),
      saveDraft: vi.fn(async (_op: string, input: { ownerKey: string; body: string; contextJson: string }) => {
        const drafted = makeDraft({
          id: "edit-draft",
          ownerKey: input.ownerKey,
          body: input.body,
          contextJson: input.contextJson,
          version: (savedDrafts.get(input.ownerKey)?.version ?? 0) + 1,
        });
        savedDrafts.set(input.ownerKey, drafted);
        return drafted;
      }),
      deleteDraft: vi.fn().mockResolvedValue(undefined),
      listAttachments: vi.fn().mockResolvedValue([]),
      readAttachmentPreview: vi.fn().mockResolvedValue({ mimeType: "image/png", dataUrl: "", relPath: "" }),
      commitDraftToNoteUpdate: vi
        .fn()
        .mockRejectedValueOnce(
          new IpcError({
            code: "VERSION_CONFLICT",
            message: "对象已被其他操作修改，当前版本为 4",
            currentVersion: 4,
            details: null,
          }),
        )
        .mockResolvedValue(updated),
      createNote: vi.fn(),
      deleteNote: vi.fn(),
      getDraft: vi.fn(async (key: string) => savedDrafts.get(key) ?? null),
      captureRegion: vi.fn().mockResolvedValue(null),
      dockReportActivity: vi.fn().mockResolvedValue({}),
    };
    installApi(mocks);
    const onSaved = vi.fn();
    const user = userEvent.setup();
    render(
      <InlineNoteEditor
        note={note}
        colors={defaultColorConfig().colors}
        colorDisplay="dot"
        onClose={() => undefined}
        onChanged={() => undefined}
        onSaved={onSaved}
      />,
    );
    const editor = (await screen.findByLabelText("编辑便签正文")) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "我的本地修改" } });
    await user.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(mocks.commitDraftToNoteUpdate).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("alert")).toHaveTextContent("版本冲突");
    expect(editor.value).toBe("我的本地修改");
    await user.click(screen.getByRole("button", { name: "保留我的修改" }));
    await waitFor(() => expect(mocks.commitDraftToNoteUpdate).toHaveBeenCalledTimes(2));
    const second = mocks.commitDraftToNoteUpdate.mock.calls[1]!;
    expect(second[4]).toBe(4);
    expect(second[5]).toMatchObject({ body: "我的本地修改" });
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(updated, expect.any(String), { overwrite: true }));
  });

  it("冲突后「另存为新便签」继承 searchable 与 localOnly，不再写死 searchable=true", async () => {
    const note = makeNote({
      id: "note-inline",
      body: "原正文",
      color: "none",
      localOnly: true,
      searchable: false,
      version: 1,
    });
    const latest = makeNote({ id: "note-inline", body: "其他窗口的最新正文", version: 4 });
    const savedDrafts = new Map<string, ReturnType<typeof makeDraft>>();
    const mocks = {
      getNote: vi.fn().mockResolvedValue(latest),
      saveDraft: vi.fn(async (_op: string, input: { ownerKey: string; body: string; contextJson: string }) => {
        const drafted = makeDraft({
          id: "edit-draft",
          ownerKey: input.ownerKey,
          body: input.body,
          contextJson: input.contextJson,
          version: (savedDrafts.get(input.ownerKey)?.version ?? 0) + 1,
        });
        savedDrafts.set(input.ownerKey, drafted);
        return drafted;
      }),
      deleteDraft: vi.fn().mockResolvedValue(undefined),
      listAttachments: vi.fn().mockResolvedValue([]),
      readAttachmentPreview: vi.fn().mockResolvedValue({ mimeType: "image/png", dataUrl: "", relPath: "" }),
      commitDraftToNoteUpdate: vi.fn().mockRejectedValueOnce(
        new IpcError({
          code: "VERSION_CONFLICT",
          message: "对象已被其他操作修改，当前版本为 4",
          currentVersion: 4,
          details: null,
        }),
      ),
      commitDraftToNote: vi.fn().mockResolvedValue(makeNote({ id: "note-copy" })),
      createNote: vi.fn().mockResolvedValue(makeNote({ id: "note-copy-2" })),
      deleteNote: vi.fn(),
      getDraft: vi.fn(async (key: string) => savedDrafts.get(key) ?? null),
      captureRegion: vi.fn().mockResolvedValue(null),
      dockReportActivity: vi.fn().mockResolvedValue({}),
    };
    installApi(mocks);
    const user = userEvent.setup();
    render(
      <InlineNoteEditor
        note={note}
        colors={defaultColorConfig().colors}
        colorDisplay="dot"
        onClose={() => undefined}
        onChanged={() => undefined}
        onSaved={() => undefined}
      />,
    );
    const editor = (await screen.findByLabelText("编辑便签正文")) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "我的本地修改" } });
    await user.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByRole("alert");
    await user.click(screen.getByRole("button", { name: "另存为新便签" }));
    await waitFor(() => expect(mocks.commitDraftToNote).toHaveBeenCalledTimes(1));
    expect(mocks.commitDraftToNote.mock.calls[0]?.[3]).toMatchObject({
      body: "我的本地修改",
      localOnly: true,
      searchable: false,
    });
    expect(mocks.createNote).not.toHaveBeenCalled();
  });

  it("提交保存前先刷盘未插入的 OCR 校对修订；失败时阻断提交并保留本地修订", async () => {
    const note = makeNote({ id: "note-ocr", body: "原正文", color: "none", version: 1 });
    const attachment = makeAttachment({
      id: "att-note",
      noteId: "note-ocr",
      draftId: null,
      ocrStatus: "done",
      ocrRaw: "原始识别",
      ocrEdited: null,
      relPath: "shot.png",
    });
    const savedDrafts = new Map<string, ReturnType<typeof makeDraft>>();
    const updateOcrText = vi.fn().mockResolvedValue({
      applied: true,
      reason: null,
      attachment: { ...attachment, version: 2, ocrEdited: "修订后的 OCR 内容" },
    });
    const mocks = {
      getNote: vi.fn(),
      saveDraft: vi.fn(async (_op: string, input: { ownerKey: string; body: string; contextJson: string }) => {
        const drafted = makeDraft({
          id: "edit-draft",
          ownerKey: input.ownerKey,
          body: input.body,
          contextJson: input.contextJson,
          version: (savedDrafts.get(input.ownerKey)?.version ?? 0) + 1,
        });
        savedDrafts.set(input.ownerKey, drafted);
        return drafted;
      }),
      deleteDraft: vi.fn().mockResolvedValue(undefined),
      listAttachments: vi.fn().mockResolvedValue([attachment]),
      readAttachmentPreview: vi.fn().mockResolvedValue({ mimeType: "image/png", dataUrl: "data:image/png;base64,QUJD", relPath: "shot.png" }),
      updateOcrText,
      commitDraftToNoteUpdate: vi.fn().mockResolvedValue(makeNote({ id: "note-ocr", body: "新正文", version: 2 })),
      createNote: vi.fn(),
      deleteNote: vi.fn(),
      getDraft: vi.fn(async (key: string) => savedDrafts.get(key) ?? null),
      captureRegion: vi.fn().mockResolvedValue(null),
      dockReportActivity: vi.fn().mockResolvedValue({}),
    };
    installApi(mocks);
    const onSaved = vi.fn();
    const user = userEvent.setup();
    const first = render(
      <InlineNoteEditor
        note={note}
        colors={defaultColorConfig().colors}
        colorDisplay="dot"
        onClose={() => undefined}
        onChanged={() => undefined}
        onSaved={onSaved}
      />,
    );
    const editor = (await screen.findByLabelText("编辑便签正文")) as HTMLTextAreaElement;
    await user.click(await screen.findByRole("button", { name: "提取文字" }));
    const ocrBox = (await screen.findByLabelText(/识别文字校对/)) as HTMLTextAreaElement;
    fireEvent.change(ocrBox, { target: { value: "修订后的 OCR 内容" } });
    fireEvent.change(editor, { target: { value: "新正文" } });
    await user.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(updateOcrText).toHaveBeenCalledWith(
        expect.any(String),
        "att-note",
        1,
        "修订后的 OCR 内容",
      ),
    );
    await waitFor(() => expect(mocks.commitDraftToNoteUpdate).toHaveBeenCalled());
    expect(updateOcrText.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.commitDraftToNoteUpdate.mock.invocationCallOrder[0]!,
    );
    expect(onSaved).toHaveBeenCalled();
    first.unmount();

    // 落盘失败：阻断提交、保留本地 OCR 修订并原地提示。
    const failingUpdate = vi.fn().mockRejectedValue(new Error("磁盘只读"));
    const failing = {
      ...mocks,
      saveDraft: vi.fn(async (_op: string, input: { ownerKey: string; body: string; contextJson: string }) =>
        makeDraft({
          id: "edit-draft-fail",
          ownerKey: input.ownerKey,
          body: input.body,
          contextJson: input.contextJson,
          version: 1,
        }),
      ),
      commitDraftToNoteUpdate: vi.fn().mockResolvedValue(makeNote({ id: "note-ocr", version: 2 })),
      updateOcrText: failingUpdate,
      readAttachmentPreview: vi.fn().mockResolvedValue({ mimeType: "image/png", dataUrl: "data:image/png;base64,QUJD", relPath: "shot.png" }),
    };
    installApi(failing);
    render(
      <InlineNoteEditor
        note={note}
        colors={defaultColorConfig().colors}
        colorDisplay="dot"
        onClose={() => undefined}
        onChanged={() => undefined}
        onSaved={() => undefined}
      />,
    );
    const editor2 = (await screen.findByLabelText("编辑便签正文")) as HTMLTextAreaElement;
    await user.click(await screen.findByRole("button", { name: "提取文字" }));
    const ocrBox2 = (await screen.findByLabelText(/识别文字校对/)) as HTMLTextAreaElement;
    fireEvent.change(ocrBox2, { target: { value: "失败保留的修订" } });
    fireEvent.change(editor2, { target: { value: "新正文" } });
    await user.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      const alerts = screen.getAllByRole("alert").map((element) => element.textContent ?? "");
      expect(alerts.some((text) => text.includes("OCR 校对文字保存失败"))).toBe(true);
    });
    expect(ocrBox2.value).toBe("失败保留的修订");
    expect(failing.commitDraftToNoteUpdate).not.toHaveBeenCalled();
  });
});
