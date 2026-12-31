import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { resetRuntime, setEventSubscriber, setRuntimeApi } from "../ipc/client";
import type { Item, Note, TodayView, TrashEntry } from "../ipc/types";
import { addDays, todayIso } from "../lib/format";
import { TrashPanel } from "../components/TrashModal";
import { NoteCard } from "../windows/NoteCard";
import { MainDock } from "../windows/MainDock";

afterEach(() => {
  cleanup();
  resetRuntime();
  vi.restoreAllMocks();
});

function makeEmptyToday(today: string): TodayView {
  return {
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
  };
}

function makeItem(overrides: Partial<Item> = {}): Item {
  const today = todayIso();
  return {
    id: overrides.id ?? "it-1",
    noteId: null,
    kind: "todo",
    title: overrides.title ?? "测试待办",
    originalDay: overrides.planDay ?? today,
    planDay: overrides.planDay ?? today,
    startsAt: null,
    endsAt: null,
    dueDay: null,
    dueAt: null,
    remindAt: null,
    remindOffsetMin: null,
    tz: "Asia/Shanghai",
    status: "open",
    completedAt: null,
    manualDefers: 0,
    seriesId: null,
    occurrenceKey: null,
    repeatRule: null,
    previousMissed: false,
    localOnly: false,
    searchable: true,
    version: 1,
    createdAt: Date.now() - 1000,
    updatedAt: Date.now() - 1000,
    deletedAt: null,
    ...overrides,
  };
}

describe("v0.3.1 用户体验增强回归", () => {
  it("日程页支持「近 7 天」视图汇总过期与未来待办，并可一键跳转到目标日期", async () => {
    const today = todayIso();
    const tomorrow = addDays(today, 1);
    const day3 = addDays(today, 3);
    const yesterday = addDays(today, -1);

    const openItems = [
      makeItem({ id: "it-over", title: "过期报销单", planDay: yesterday }),
      makeItem({ id: "it-tom", title: "明天演示材料", planDay: tomorrow }),
      makeItem({ id: "it-d3", title: "三天后客户拜访", planDay: day3 }),
      makeItem({ id: "it-far", title: "十天后远期事项", planDay: addDays(today, 10) }),
    ];

    setRuntimeApi({
      getSettings: vi.fn().mockResolvedValue([]),
      listNotes: vi.fn().mockResolvedValue([]),
      listDayNotes: vi.fn().mockResolvedValue([]),
      listItems: vi.fn().mockResolvedValue(openItems),
      listDrafts: vi.fn().mockResolvedValue([]),
      listMarkedDays: vi.fn().mockResolvedValue([]),
      todayView: vi.fn().mockResolvedValue(makeEmptyToday(today)),
      reminderUnhandled: vi.fn().mockResolvedValue([]),
      getDockCollapsed: vi.fn().mockResolvedValue(false),
      getDockEdge: vi.fn().mockResolvedValue("right"),
      getShortcutStatus: vi.fn().mockResolvedValue({
        accelerator: "Ctrl+Alt+N",
        registered: true,
        error: null,
        hint: "",
      }),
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
      updaterGetStatus: vi.fn().mockResolvedValue({
        phase: "idle",
        currentVersion: "0.2.3",
        available: false,
        version: null,
        publishedAt: null,
        notes: null,
        packageKind: null,
        packageBytes: null,
        downloadedBytes: 0,
        totalBytes: null,
        ready: false,
        devBuild: true,
        installDirWritable: true,
        canApply: false,
        message: null,
        releaseUrl: null,
      }),
      getExternalContentRevision: vi.fn().mockResolvedValue({ dbGeneration: 1, revision: 0 }),
    });

    const user = userEvent.setup();
    render(<MainDock />);
    const weekTab = await screen.findByRole("tab", { name: "提醒" });
    await user.click(weekTab);

    expect(await screen.findByText("过期报销单")).toBeInTheDocument();
    expect(screen.getByText("明天演示材料")).toBeInTheDocument();
    expect(screen.getByText("三天后客户拜访")).toBeInTheDocument();
    // 超过 7 天的事项折叠收纳在「更远计划」里，不再丢弃
    expect(screen.getByText("更远计划")).toBeInTheDocument();
    expect(screen.getByText("十天后远期事项")).toBeInTheDocument();

    // 通过「⋯」更多菜单跳转到明天
    await user.click(screen.getByRole("button", { name: "更多 明天演示材料" }));
    await user.click(screen.getByRole("menuitem", { name: "跳至所属日期" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "便签" })).toHaveAttribute("aria-selected", "true"));
  });

  it("回收站支持单条直接彻底删除（无需二次确认）", async () => {
    const deletedAt = Date.now() - 86400000;
    const entries: TrashEntry[] = [
      {
        targetKind: "note",
        id: "n-trash-1",
        title: "待单条删除便签",
        deletedAt,
        expiresAt: deletedAt + 30 * 86400000,
      },
    ];
    const purgeTrashEntry = vi.fn().mockResolvedValue({
      notes: 1,
      items: 0,
      attachments: 0,
      protectedItems: 0,
      filesPendingCleanup: 0,
    });
    const listTrashPage = vi
      .fn()
      .mockResolvedValueOnce({ entries, total: 1, nextCursor: null, listVersion: "v1" })
      .mockResolvedValue({ entries: [], total: 0, nextCursor: null, listVersion: "v2" });

    setRuntimeApi({
      listTrashPage,
      purgeTrashEntry,
    });

    const user = userEvent.setup();
    render(<TrashPanel active />);
    await screen.findByText("待单条删除便签");
    await user.click(screen.getByRole("button", { name: /彻底删除/ }));
    await waitFor(() =>
      expect(purgeTrashEntry).toHaveBeenCalledWith(expect.any(String), "note", "n-trash-1", deletedAt),
    );
  });

  it("独立便签窗采用选用颜色底色，且已保存置顶时仅展示置顶与关闭两个按钮，点击正文恢复编辑", async () => {
    const note: Note = {
      id: "n-sticker",
      title: "",
      body: "桌面贴纸内容",
      day: todayIso(),
      color: "amber",
      localOnly: false,
      searchable: true,
      version: 1,
      createdAt: Date.now() - 1000,
      updatedAt: Date.now() - 1000,
      deletedAt: null,
    };
    setRuntimeApi({
      getNote: vi.fn().mockResolvedValue(note),
      getDraft: vi.fn().mockResolvedValue(null),
      listAttachments: vi.fn().mockResolvedValue([]),
      getRelatedRecords: vi.fn().mockResolvedValue({ enabled: false, items: [] }),
      setWindowAlwaysOnTop: vi.fn().mockResolvedValue(true),
    });

    const user = userEvent.setup();
    render(<NoteCard noteId="n-sticker" standalone />);
    await screen.findByDisplayValue("桌面贴纸内容");

    const article = document.querySelector(".note-card") as HTMLElement;
    expect(article).toHaveClass("has-color-tint");
    expect(article.style.getPropertyValue("--note-paper-tint")).not.toBe("");

    // 点击置顶：已保存便签立即进入极简贴纸模式，顶栏保留置顶 + 更多（含 20%-100% 透明度滑块） + 关闭三个微按钮，不再冗余展示展开为长文笔记按钮
    await user.click(screen.getByRole("button", { name: "置顶" }));
    await waitFor(() => expect(article).toHaveAttribute("data-minimal-pinned", "true"));
    const actions = article.querySelector(".note-topbar-actions") as HTMLElement;
    const buttons = within(actions).getAllByRole("button");
    expect(buttons).toHaveLength(3);
    expect(within(actions).getByRole("button", { name: "置顶" })).toBeInTheDocument();
    expect(within(actions).getByRole("button", { name: "更多操作" })).toBeInTheDocument();
    expect(within(actions).queryByRole("button", { name: "展开为长文笔记" })).toBeNull();
    expect(within(actions).getByRole("button", { name: "关闭便签" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "删除到回收站" })).toBeNull();

    // 点击正文恢复完整编辑态（透明度与删除收纳于更多菜单，防止窄窗挤压左上角状态）
    await user.click(screen.getByRole("button", { name: "继续编辑便签" }));
    await waitFor(() => expect(article).toHaveAttribute("data-minimal-pinned", "false"));
    await user.click(screen.getByRole("button", { name: "更多操作" }));
    expect(screen.getByRole("menuitem", { name: "删除到回收站" })).toBeInTheDocument();
  });

  it("日历标记采用圆形点，未完成待办使用温润星光琥珀金圆点与柔光环区分（移除菱形旋转）", () => {
    const a1css = readFileSync("src/styles/a1.css", "utf8");
    expect(a1css).toMatch(
      /\.cal-mark-dot\.is-open-todo,\s*\n\.week-day \.day-dot\.is-open-todo\s*\{[^}]*border-radius:\s*50%[^}]*background:\s*#e08a1e/,
    );
    expect(a1css).not.toMatch(/\.cal-mark-dot\.is-open-todo[\s\S]*?rotate\(45deg\)/);
  });

  it("草稿页点击「继续编辑」：跨日 edit 草稿直接展开原位编辑，快捷窗 new:quick 草稿在输入框恢复并聚焦", async () => {
    const today = todayIso();
    const otherDay = addDays(today, -2);
    const otherNote: Note = {
      id: "n-other-day",
      title: "",
      body: "跨日原正文",
      day: otherDay,
      color: "blue",
      localOnly: false,
      searchable: true,
      version: 2,
      createdAt: Date.now() - 200000,
      updatedAt: Date.now() - 100000,
      deletedAt: null,
    };
    const editDraft = {
      id: "d-edit-cross",
      ownerKey: `edit:${otherNote.id}`,
      body: "跨日修改后的草稿正文",
      contextJson: JSON.stringify({ day: otherDay, color: "blue" }),
      localOnly: false,
      version: 1,
      updatedAt: Date.now() - 50000,
    };
    const quickDraft = {
      id: "d-quick-restore",
      ownerKey: `new:quick:${today}`,
      body: "从快捷窗留下的灵感草稿",
      contextJson: JSON.stringify({ day: today, color: "amber" }),
      localOnly: false,
      version: 1,
      updatedAt: Date.now() - 30000,
    };

    setRuntimeApi({
      getSettings: vi.fn().mockResolvedValue([]),
      listNotes: vi.fn().mockResolvedValue([otherNote]),
      listDayNotes: vi.fn(async (day: string) => (day === otherDay ? [otherNote] : [])),
      listItems: vi.fn().mockResolvedValue([]),
      listDrafts: vi.fn().mockResolvedValue([editDraft, quickDraft]),
      getDraft: vi.fn(async (key: string) => {
        if (key === editDraft.ownerKey) return editDraft;
        if (key === quickDraft.ownerKey) return quickDraft;
        return null;
      }),
      getNote: vi.fn(async (id: string) => {
        if (id === otherNote.id) return otherNote;
        throw new Error("not found");
      }),
      listAttachments: vi.fn().mockResolvedValue([]),
      listMarkedDays: vi.fn().mockResolvedValue([]),
      todayView: vi.fn().mockResolvedValue(makeEmptyToday(today)),
      reminderUnhandled: vi.fn().mockResolvedValue([]),
      getDockCollapsed: vi.fn().mockResolvedValue(false),
      getDockEdge: vi.fn().mockResolvedValue("right"),
      getShortcutStatus: vi.fn().mockResolvedValue({
        accelerator: "Ctrl+Alt+N",
        registered: true,
        error: null,
        hint: "",
      }),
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
      updaterGetStatus: vi.fn().mockResolvedValue({
        phase: "idle",
        currentVersion: "0.2.3",
        available: false,
        version: null,
        publishedAt: null,
        notes: null,
        packageKind: null,
        packageBytes: null,
        downloadedBytes: 0,
        totalBytes: null,
        ready: false,
        devBuild: true,
        installDirWritable: true,
        canApply: false,
        message: null,
        releaseUrl: null,
      }),
      getExternalContentRevision: vi.fn().mockResolvedValue({ dbGeneration: 1, revision: 0 }),
    });

    const user = userEvent.setup();
    render(<MainDock />);

    // 1) 打开草稿页，点击跨日 edit 草稿的「继续编辑」
    const draftTab = await screen.findByRole("button", { name: /草稿 \(2\)/ });
    await user.click(draftTab);
    const draftRegion = await screen.findByRole("region", { name: "草稿" });
    const continueButtons = within(draftRegion).getAllByRole("button", { name: "继续编辑" });
    await user.click(continueButtons[0]!);

    // 应切换到 otherDay 并保持原位编辑器打开且加载草稿正文
    const inlineEditor = (await screen.findByLabelText("编辑便签正文")) as HTMLTextAreaElement;
    await waitFor(() => expect(inlineEditor.value).toBe("跨日修改后的草稿正文"));

    // 2) 再次打开草稿页，点击快捷窗新建草稿的「继续编辑」
    await user.click(screen.getByRole("button", { name: /草稿 \(2\)/ }));
    const draftRegion2 = await screen.findByRole("region", { name: "草稿" });
    const continueButtons2 = within(draftRegion2).getAllByRole("button", { name: "继续编辑" });
    await user.click(continueButtons2[1]!);

    // 应恢复到主面板底部输入框并保留草稿正文
    await waitFor(() =>
      expect(screen.getByLabelText("快捷输入")).toHaveValue("从快捷窗留下的灵感草稿"),
    );
  });

  it("便签页卡片展示显式标题，且收到 draft:changed 后立即清除「有未保存的修改」", async () => {
    const today = todayIso();
    const titledSticky: Note = {
      id: "n-titled-1",
      title: "独立窗编辑的便签标题",
      body: "test",
      day: today,
      color: "none",
      coverId: null,
      localOnly: false,
      searchable: true,
      completedAt: null,
      deletedAt: null,
      version: 2,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const editDraft = {
      id: "d-edit-titled",
      ownerKey: `edit:${titledSticky.id}`,
      body: "test",
      contextJson: JSON.stringify({ day: today, color: "none" }),
      localOnly: false,
      version: 1,
      updatedAt: Date.now(),
    };
    let draftsNow = [editDraft];
    const draftHandlers: Array<() => void> = [];
    setEventSubscriber(async (event, handler) => {
      if (event === "draft:changed") {
        draftHandlers.push(() => (handler as (payload: unknown) => void)({}));
      }
      return () => undefined;
    });

    setRuntimeApi({
      getSettings: vi.fn().mockResolvedValue([]),
      getDockCollapsed: vi.fn().mockResolvedValue(false),
      listNotes: vi.fn().mockResolvedValue([titledSticky]),
      listDayNotes: vi.fn().mockResolvedValue([titledSticky]),
      listItems: vi.fn().mockResolvedValue([]),
      todayView: vi.fn().mockResolvedValue(makeEmptyToday(today)),
      reminderUnhandled: vi.fn().mockResolvedValue([]),
      listDrafts: vi.fn(async () => draftsNow),
      listMarkedDays: vi.fn().mockResolvedValue([]),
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
        accelerator: "Alt+Space",
        registered: true,
        error: null,
        hint: "",
      }),
      getDraft: vi.fn().mockResolvedValue(null),
      getExternalContentRevision: vi.fn().mockResolvedValue({ dbGeneration: 1, revision: 0 }),
    });

    render(<MainDock />);
    expect(await screen.findByRole("heading", { name: "独立窗编辑的便签标题" })).toBeInTheDocument();
    expect(await screen.findByText("有未保存的修改")).toBeInTheDocument();

    // 独立窗口完成保存并删除 edit 草稿后，后端广播 draft:changed，主面板立即清除残留提示
    draftsNow = [];
    await act(async () => {
      for (const fn of draftHandlers) fn();
    });
    await waitFor(() => expect(screen.queryByText("有未保存的修改")).toBeNull());
  });

  it("窄窗移除底部 dock-foot 并将设置收入顶栏，设置抽屉顶部直达草稿箱与回收站；宽窗（≥760px）启用 62px 左侧导航栏", async () => {
    const today = todayIso();
    const originalWidth = window.innerWidth;
    setRuntimeApi({
      getSettings: vi.fn().mockResolvedValue([]),
      getDockCollapsed: vi.fn().mockResolvedValue(false),
      todayView: vi.fn().mockResolvedValue(makeEmptyToday(today)),
      listNotes: vi.fn().mockResolvedValue([]),
      listDayNotes: vi.fn().mockResolvedValue([]),
      listItems: vi.fn().mockResolvedValue([]),
      reminderUnhandled: vi.fn().mockResolvedValue([]),
      listDrafts: vi.fn().mockResolvedValue([
        {
          id: "d-narrow-1",
          ownerKey: "new:quick-bar:" + today,
          body: "未发送的合成草稿",
          contextJson: "{}",
          localOnly: false,
          version: 1,
          updatedAt: Date.now(),
        },
      ]),
      listMarkedDays: vi.fn().mockResolvedValue([]),
      getDraft: vi.fn().mockResolvedValue(null),
      getExternalContentRevision: vi.fn().mockResolvedValue({ dbGeneration: 1, revision: 0 }),
    });

    try {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 320 });
      const user = userEvent.setup();
      render(<MainDock />);

      // 1) 窄窗（320px）：无底部 dock-foot、无左侧 rail、设置按钮在顶栏工具栏、输入框提示为「随手记...」且回车为 SVG
      expect(document.querySelector(".dock-foot")).toBeNull();
      expect(document.querySelector(".desktop-nav-rail")).toBeNull();
      const toolbar = document.querySelector(".dock-toolbar") as HTMLElement;
      expect(within(toolbar).getByRole("button", { name: "设置" })).toBeInTheDocument();
      const quickInput = await screen.findByPlaceholderText("随手记...");
      expect(quickInput).toBeInTheDocument();
      const saveBtn = screen.getByRole("button", { name: "保存便签" });
      expect(saveBtn.querySelector("svg")).not.toBeNull();

      // 点击顶栏设置 -> 抽屉顶部一级直达草稿箱与回收站
      await user.click(within(toolbar).getByRole("button", { name: "设置" }));
      const settingsDialog = await screen.findByRole("dialog", { name: "设置" });
      expect(within(settingsDialog).getByText("草稿箱")).toBeInTheDocument();
      expect(within(settingsDialog).getByText("回收站")).toBeInTheDocument();
      await user.click(within(settingsDialog).getByText("草稿箱"));
      expect(await screen.findByRole("region", { name: "草稿" })).toBeInTheDocument();

      // 2) 切到宽窗（960px）：启用左侧 62px Navigation Rail，隐藏顶部重复胶囊页签
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 960 });
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      await waitFor(() => expect(document.querySelector(".desktop-nav-rail")).not.toBeNull());
      expect(document.querySelector(".home-view-switch")).toBeNull();
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
    }
  });
});
