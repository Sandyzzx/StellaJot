import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NoteCard } from "../windows/NoteCard";
import { QuickBar } from "../windows/QuickBar";
import { MainDock } from "../windows/MainDock";
import { SettingsDrawer } from "../windows/SettingsDrawer";
import type {
  MemoryCluster,
  RelatedRecord,
} from "../ipc/types";
import { todayIso } from "../lib/format";
import {
  installApi,
  makeMemoryStatus,
  makeNote,
  makeParseResult,
  makeSettingsMap,
  makeTodayView,
} from "./helpers";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function relatedRecord(overrides: Partial<RelatedRecord> = {}): RelatedRecord {
  return {
    sourceKind: "note",
    sourceId: "note-related-1",
    noteId: "note-related-1",
    title: "汇总各部门年度数据",
    snippet: "汇总各部门年度数据并梳理激励机制",
    date: "2026-12-10",
    sourceVersion: 2,
    similarity: 0.78,
    reason: "共享关键词「年度数据」",
    ...overrides,
  };
}

const TEST_YEAR = new Date().getFullYear();

function memoryCluster(overrides: Partial<MemoryCluster> = {}): MemoryCluster {
  const timeline: MemoryCluster["timeline"] = [
    {
      sourceKind: "note",
      sourceId: "note-target",
      noteId: "note-target",
      title: "各部门年度数据",
      snippet: "各部门年度数据与激励机制",
      date: `${TEST_YEAR}-12-03`,
      createdAt: 1_795_000_000_000,
      status: null,
    },
    {
      sourceKind: "item",
      sourceId: "item-target",
      noteId: "note-target",
      title: "整理年度总结",
      snippet: "整理年度总结",
      date: `${TEST_YEAR}-12-05`,
      createdAt: 1_795_100_000_000,
      status: "open",
    },
  ];
  return {
    clusterKey: "topic-annual",
    title: "年度人才工作总结",
    recordCount: 2,
    todoCount: 1,
    firstDate: `${TEST_YEAR}-12-03`,
    latestDate: `${TEST_YEAR}-12-05`,
    latestUpdatedAt: 1_795_100_000_000,
    timeline,
    ...overrides,
  };
}

function setupNoteMocks(overrides: Record<string, unknown> = {}) {
  const note = makeNote({
    id: "note-1",
    body: "准备年度人才工作总结",
    version: 1,
  });
  const mocks = {
    getNote: vi.fn().mockResolvedValue(note),
    updateNote: vi.fn().mockResolvedValue({ ...note, version: 2 }),
    getDraft: vi.fn().mockResolvedValue(null),
    saveDraft: vi.fn().mockResolvedValue({
      id: "edit-draft",
      ownerKey: "edit:note-1",
      body: "准备年度人才工作总结",
      contextJson: "{}",
      localOnly: false,
      version: 1,
      updatedAt: 1_795_000_000_000,
    }),
    deleteDraft: vi.fn().mockResolvedValue(undefined),
    listAttachments: vi.fn().mockResolvedValue([]),
    readAttachmentPreview: vi.fn().mockResolvedValue({
      mimeType: "image/png",
      dataUrl: "data:image/png;base64,QUJD",
      relPath: "2026/12/shot.png",
    }),
    openNoteWindow: vi.fn().mockResolvedValue("note-win"),
    getRelatedRecords: vi.fn().mockResolvedValue({
      enabled: true,
      items: [
        relatedRecord(),
        relatedRecord({
          sourceKind: "item",
          sourceId: "item-related",
          noteId: "note-host",
          title: "整理年度人才工作总结述职安排",
          snippet: "整理年度人才工作总结述职安排",
          date: "2026-12-03",
          reason: "语义相近",
        }),
      ],
    }),
    dismissRelatedRecord: vi.fn().mockResolvedValue(true),
    restoreRelatedRecord: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
  installApi(mocks);
  return { mocks, note };
}

describe("第三阶段验收：NoteCard 查看便签时回捞相关记录", () => {
  it("默认折叠展示原文时间线，点击回跳原文，忽略后可撤销恢复", async () => {
    const { mocks } = setupNoteMocks();
    const user = userEvent.setup();
    render(<NoteCard noteId="note-1" />);
    await screen.findByLabelText("便签正文");
    await waitFor(() =>
      expect(mocks.getRelatedRecords).toHaveBeenCalledWith("note", "note-1", 5),
    );

    // 默认折叠：只出现一行克制入口，不自动展开、不渲染片段。
    const toggle = await screen.findByRole("button", { name: /相关记录 2 条/ });
    expect(toggle).toHaveTextContent("◇");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("汇总各部门年度数据并梳理激励机制")).toBeNull();
    expect(document.activeElement).not.toBe(toggle);

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("汇总各部门年度数据并梳理激励机制")).toBeInTheDocument();
    expect(screen.getByText("整理年度人才工作总结述职安排")).toBeInTheDocument();
    expect(screen.getAllByText("便签").length).toBeGreaterThan(0);
    expect(screen.getByText("提醒")).toBeInTheDocument();
    expect(screen.getByText("共享关键词「年度数据」")).toBeInTheDocument();
    expect(screen.getByText("语义相近")).toBeInTheDocument();
    expect(screen.getByText("2026-12-10")).toBeInTheDocument();

    // 按时间线升序：12-03 待办在 12-10 便签之前。
    const relatedItems = Array.from(document.querySelectorAll(".related-item"));
    expect(relatedItems).toHaveLength(2);
    expect(relatedItems[0]).toHaveAttribute("data-source-id", "item-related");
    expect(relatedItems[1]).toHaveAttribute("data-source-id", "note-related-1");

    // 点击回跳原文：便签打开自身，待办/附件回跳宿主便签。
    await user.click(screen.getByRole("button", { name: /汇总各部门年度数据并梳理激励机制/ }));
    await waitFor(() =>
      expect(mocks.openNoteWindow).toHaveBeenCalledWith("note-related-1", false),
    );
    await user.click(screen.getByRole("button", { name: /整理年度人才工作总结述职安排/ }));
    await waitFor(() => expect(mocks.openNoteWindow).toHaveBeenCalledWith("note-host", false));

    // 忽略错误关联：即时移除并给出可撤销 Toast。
    const dismissButtons = screen.getAllByRole("button", { name: "不相关" });
    const itemDismiss = dismissButtons[0];
    expect(itemDismiss).toBeDefined();
    await user.click(itemDismiss as HTMLElement);
    await waitFor(() =>
      expect(mocks.dismissRelatedRecord).toHaveBeenCalledWith(
        expect.any(String),
        "note",
        "note-1",
        "item",
        "item-related",
      ),
    );
    await waitFor(() =>
      expect(screen.queryByText("整理年度人才工作总结述职安排")).toBeNull(),
    );
    expect(await screen.findByText("已忽略该关联")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "撤销" }));
    await waitFor(() =>
      expect(mocks.restoreRelatedRecord).toHaveBeenCalledWith(
        expect.any(String),
        "note",
        "note-1",
        "item",
        "item-related",
      ),
    );
    expect(await screen.findByText("整理年度人才工作总结述职安排")).toBeInTheDocument();
  });

  it("无结果或功能关闭时完全留白，不渲染入口", async () => {
    const { mocks } = setupNoteMocks({
      getRelatedRecords: vi.fn().mockResolvedValue({ enabled: true, items: [] }),
    });
    render(<NoteCard noteId="note-1" />);
    await screen.findByLabelText("便签正文");
    await waitFor(() => expect(mocks.getRelatedRecords).toHaveBeenCalled());
    expect(screen.queryByText(/相关记录/)).toBeNull();
    expect(screen.queryByRole("button", { name: /相关记录/ })).toBeNull();

    cleanup();
    const disabledMocks = setupNoteMocks({
      getRelatedRecords: vi
        .fn()
        .mockResolvedValue({ enabled: false, items: [relatedRecord()] }),
    });
    render(<NoteCard noteId="note-1" />);
    await screen.findByLabelText("便签正文");
    await waitFor(() => expect(disabledMocks.mocks.getRelatedRecords).toHaveBeenCalled());
    expect(screen.queryByText(/相关记录/)).toBeNull();
  });
});

function setupQuickBarMocks(overrides: Record<string, unknown> = {}) {
  const note = makeNote({ id: "note-new", day: "2026-12-21" });
  const mocks = {
    getDraft: vi.fn().mockResolvedValue(null),
    saveDraft: vi.fn().mockResolvedValue({
      id: "draft-1",
      ownerKey: "new:quick:2026-12-21",
      body: "",
      contextJson: "{}",
      localOnly: false,
      version: 1,
      updatedAt: 1_795_000_000_000,
    }),
    deleteDraft: vi.fn().mockResolvedValue(undefined),
    createNote: vi.fn().mockResolvedValue(note),
    commitDraftToNote: vi.fn().mockResolvedValue(note),
    createItem: vi.fn().mockResolvedValue(makeNote()),
    parseTime: vi.fn().mockResolvedValue(makeParseResult()),
    getInputRelatedHints: vi.fn().mockResolvedValue([
      relatedRecord({
        sourceId: "note-hit-1",
        noteId: "note-hit-1",
        snippet: "汇总各部门年度数据并梳理激励机制",
      }),
      relatedRecord({
        sourceKind: "item",
        sourceId: "item-hit-1",
        noteId: "note-host",
        title: "整理年度人才工作总结述职安排",
        snippet: "整理年度人才工作总结述职安排",
        date: "2026-12-03",
        reason: "语义相近",
      }),
    ]),
    openNoteWindow: vi.fn().mockResolvedValue("note-win"),
    ...overrides,
  };
  installApi(mocks);
  return mocks as typeof mocks & Record<string, ReturnType<typeof vi.fn>>;
}

function sleep(ms: number) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

describe("第三阶段验收：QuickBar 停笔 600ms 输入轻提示（试用）", () => {
  it("停笔后静默出现单行提示，可展开查看原文/关闭，清空或保存立即消失且不改变 Enter 保存", async () => {
    const mocks = setupQuickBarMocks();
    render(<QuickBar inputHintEnabled />);
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input.readOnly).toBe(false));

    // 短文本（去空白不足 4 字）不请求。
    fireEvent.change(input, { target: { value: "  年度  " } });
    await act(async () => {
      await sleep(700);
    });
    expect(mocks.getInputRelatedHints).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "年度人才工作总结" } });
    expect(mocks.getInputRelatedHints).not.toHaveBeenCalled();
    await waitFor(
      () =>
        expect(mocks.getInputRelatedHints).toHaveBeenCalledWith(
          "年度人才工作总结",
          undefined,
          3,
        ),
      { timeout: 1800 },
    );
    expect(mocks.getInputRelatedHints).toHaveBeenCalledTimes(1);

    // 单行可忽略提示出现在工具行下方，不抢焦点、不改正文。
    const toggle = await screen.findByRole("button", {
      name: /◇ 找到 2 条相关记录 展开/,
    });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(input.value).toBe("年度人才工作总结");
    expect(document.activeElement).not.toBe(toggle);
    expect(screen.queryByText("汇总各部门年度数据并梳理激励机制")).toBeNull();

    // 展开后可点击查看原文。
    fireEvent.click(toggle);
    expect(toggle).toHaveTextContent(/收起/);
    const itemButton = await screen.findByRole("button", {
      name: /汇总各部门年度数据并梳理激励机制/,
    });
    fireEvent.click(itemButton);
    await waitFor(() =>
      expect(mocks.openNoteWindow).toHaveBeenCalledWith("note-hit-1", false),
    );

    // 可关闭提示；关闭后保持安静直到正文变化。
    fireEvent.click(screen.getByRole("button", { name: "关闭相关记录提示" }));
    expect(screen.queryByText(/找到 .* 条相关记录/)).toBeNull();
    await act(async () => {
      await sleep(700);
    });
    expect(mocks.getInputRelatedHints).toHaveBeenCalledTimes(1);

    // 修改正文后重新停笔出现提示；Enter 保存行为不变且保存后提示立即消失。
    fireEvent.change(input, { target: { value: "年度人才总结会议" } });
    await waitFor(
      () =>
        expect(mocks.getInputRelatedHints).toHaveBeenCalledWith(
          "年度人才总结会议",
          undefined,
          3,
        ),
      { timeout: 1800 },
    );
    expect(await screen.findByRole("button", { name: /找到 2 条相关记录/ })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    // 有自动草稿时走草稿原子提交，没有草稿时直接创建；两者都必须保持 Enter 保存原义。
    await waitFor(() =>
      expect(
        mocks.createNote.mock.calls.length + mocks.commitDraftToNote.mock.calls.length,
      ).toBeGreaterThan(0),
    );
    const savedBody =
      mocks.commitDraftToNote.mock.calls[0]?.[3]?.body ??
      mocks.createNote.mock.calls[0]?.[1]?.body;
    expect(savedBody).toBe("年度人才总结会议");
    await waitFor(() => expect(screen.queryByText(/找到 .* 条相关记录/)).toBeNull());
  });

  it("未开启试用、输入法组合态与短文本均不请求，不打扰输入", async () => {
    const disabledMocks = setupQuickBarMocks();
    render(<QuickBar />);
    const disabledInput = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(disabledInput.readOnly).toBe(false));
    fireEvent.change(disabledInput, { target: { value: "年度人才工作总结" } });
    await act(async () => {
      await sleep(700);
    });
    expect(disabledMocks.getInputRelatedHints).not.toHaveBeenCalled();
    expect(screen.queryByText(/相关记录/)).toBeNull();

    cleanup();
    const mocks = setupQuickBarMocks();
    render(<QuickBar inputHintEnabled />);
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input.readOnly).toBe(false));

    // 中文输入法组合态期间即使停笔超过 600ms 也不请求。
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "年度人才工作总结" } });
    await act(async () => {
      await sleep(700);
    });
    expect(mocks.getInputRelatedHints).not.toHaveBeenCalled();
    expect(screen.queryByText(/找到 .* 条相关记录/)).toBeNull();

    // 组合结束后才允许停笔请求。
    fireEvent.compositionEnd(input);
    await waitFor(
      () =>
        expect(mocks.getInputRelatedHints).toHaveBeenCalledWith(
          "年度人才工作总结",
          undefined,
          3,
        ),
      { timeout: 1800 },
    );
    expect(await screen.findByRole("button", { name: /找到 2 条相关记录/ })).toBeInTheDocument();
  });
});

function setupMainDockMocks(overrides: Record<string, unknown> = {}) {
  const today = todayIso();
  const note = makeNote({
    id: "note-1",
    body: "准备年度人才工作总结",
    day: today,
    color: "none",
  });
  const targetNote = makeNote({
    id: "note-target",
    body: "各部门年度数据与激励机制",
    day: `${TEST_YEAR}-12-03`,
    color: "none",
  });
  const settings = makeSettingsMap({
    "window.theme": "starry",
    "window.reduce_motion": "system",
    "schedule.rollover_hour": 4,
    "schedule.carry_over_enabled": true,
    "schedule.prep_enabled": false,
    "memory.enabled": true,
    "memory.recommend_enabled": true,
    "memory.input_hint_enabled": true,
  });
  const mocks = {
    listNotes: vi.fn().mockResolvedValue([note]),
    listDayNotes: vi.fn().mockResolvedValue([note]),
    listItems: vi.fn().mockResolvedValue([]),
    todayView: vi.fn().mockResolvedValue(makeTodayView({ today })),
    getSettings: vi.fn().mockResolvedValue(settings),
    setSetting: vi.fn().mockResolvedValue({ key: "", valueJson: "null" }),
    listDrafts: vi.fn().mockResolvedValue([]),
    getDraft: vi.fn().mockResolvedValue(null),
    saveDraft: vi.fn().mockResolvedValue({
      id: "draft-1",
      ownerKey: `new:dock:${today}`,
      body: "",
      contextJson: "{}",
      localOnly: false,
      version: 1,
      updatedAt: 1_795_000_000_000,
    }),
    deleteDraft: vi.fn().mockResolvedValue(undefined),
    parseTime: vi.fn().mockResolvedValue(makeParseResult()),
    createNote: vi.fn().mockResolvedValue(makeNote({ id: "note-new", day: today })),
    createItem: vi.fn().mockResolvedValue(makeNote()),
    updateNote: vi.fn().mockResolvedValue(makeNote({ version: 2 })),
    deleteNote: vi.fn().mockResolvedValue(undefined),
    getNote: vi.fn().mockResolvedValue(targetNote),
    getItem: vi.fn().mockResolvedValue(makeNote()),
    listAttachments: vi.fn().mockResolvedValue([]),
    getMemoryStatus: vi.fn().mockResolvedValue(
      makeMemoryStatus({
        installed: true,
        enabled: true,
        recommendEnabled: true,
        inputHintEnabled: true,
        state: "idle",
      }),
    ),
    listMemoryClusters: vi.fn().mockResolvedValue({
      enabled: true,
      mutedCount: 0,
      clusters: [memoryCluster()],
    }),
    updateMemoryCluster: vi.fn().mockResolvedValue(true),
    openNoteWindow: vi.fn().mockResolvedValue("note-win"),
    getDockCollapsed: vi.fn().mockResolvedValue(false),
    checkDueReminders: vi.fn().mockResolvedValue([]),
    reminderUnhandled: vi.fn().mockResolvedValue([]),
    ...overrides,
  };
  installApi(mocks);
  return mocks as typeof mocks & Record<string, ReturnType<typeof vi.fn>>;
}

describe("第三阶段验收：MainDock 轻量「脉络」视图（整合于笔记 → 专题下方）", () => {
  it("默认保持便签视图；启用推荐时在「笔记 → 专题」下方展示智能脉络，支持展开时间线、点击跳回原便签与整理为笔记", async () => {
    const mocks = setupMainDockMocks({
      listLibraryNotes: vi.fn().mockResolvedValue([]),
      listTags: vi.fn().mockResolvedValue([]),
      draftNoteFromSelection: vi.fn().mockResolvedValue(
        makeNote({ id: "drafted-topic-1", title: "年度人才工作总结 · 整理笔记", pinnedToLibrary: true }),
      ),
    });
    const user = userEvent.setup();
    render(<MainDock />);
    expect(await screen.findByText("今日便签")).toBeInTheDocument();
    const scheduleTab = await screen.findByRole("tab", { name: "便签" });
    const notesTab = screen.getByRole("tab", { name: "笔记" });
    expect(scheduleTab).toHaveAttribute("aria-selected", "true");
    expect(notesTab).toHaveAttribute("aria-selected", "false");
    expect(screen.queryByRole("tab", { name: "脉络" })).toBeNull();
    expect(mocks.listMemoryClusters).not.toHaveBeenCalled();

    await user.click(notesTab);
    await user.click(await screen.findByRole("tab", { name: "✦ 脉络" }));
    await waitFor(() => expect(mocks.listMemoryClusters).toHaveBeenCalled());
    const title = await screen.findByText("年度人才工作总结");
    const card = title.closest(".topic-card") as HTMLElement;
    expect(card).not.toBeNull();
    expect(within(card).getByText("2 条")).toBeInTheDocument();
    expect(within(card).getByText("12月3日–5日")).toBeInTheDocument();
    expect(within(card).getByText("提醒 1")).toBeInTheDocument();
    // 标题主视觉单行、副标单行浅灰，改名/忽略/整理收纳进 ⋯ 更多菜单。
    expect(card.querySelector(".topic-title")).toHaveTextContent("年度人才工作总结");
    expect(card.querySelector(".topic-meta")).not.toBeNull();
    expect(within(card).queryByText("改名")).toBeNull();
    expect(within(card).queryByText("忽略此主题")).toBeNull();
    expect(within(card).getByRole("button", { name: "更多操作 年度人才工作总结" })).toBeInTheDocument();

    // 默认折叠时间线；展开后按时间线显示日期、原文片段、待办状态与整理操作条。
    expect(within(card).queryByText("各部门年度数据与激励机制")).toBeNull();
    await user.click(within(card).getByRole("button", { name: /12月3日–5日/ }));
    expect(within(card).getByText("各部门年度数据")).toBeInTheDocument();
    expect(within(card).getByText("各部门年度数据与激励机制")).toBeInTheDocument();
    expect(within(card).getByText("整理年度总结")).toBeInTheDocument();
    expect(within(card).getByText("12月3日")).toHaveAttribute("title", `${TEST_YEAR}-12-03`);
    expect(within(card).getByText("未完成")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "整理为笔记" })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "转为 #标签" })).toBeInTheDocument();

    // 点击时间线条目跳回原便签与日期。
    await user.click(within(card).getByRole("button", { name: /各部门年度数据与激励机制/ }));
    await waitFor(() => expect(mocks.getNote).toHaveBeenCalledWith("note-target"));
    await screen.findByText(/当日便签|今日便签/);
    expect(screen.queryByText(/智能脉络/)).toBeNull();
  });

  it("支持内联改名、忽略此主题，并可一键将智能脉络整理为笔记或转为 #标签", async () => {
    const mocks = setupMainDockMocks({
      listLibraryNotes: vi.fn().mockResolvedValue([]),
      listTags: vi.fn().mockResolvedValue([]),
      draftNoteFromSelection: vi.fn().mockResolvedValue(
        makeNote({ id: "drafted-topic-2", title: "年度人才工作总结 · 整理笔记", pinnedToLibrary: true }),
      ),
      openNoteWindow: vi.fn().mockResolvedValue("note-win-drafted-topic-2"),
    });
    const user = userEvent.setup();
    render(<MainDock />);
    await screen.findByText("今日便签");
    await user.click(await screen.findByRole("tab", { name: "笔记" }));
    await user.click(await screen.findByRole("tab", { name: "✦ 脉络" }));
    const title = await screen.findByText("年度人才工作总结");
    const card = title.closest(".topic-card") as HTMLElement;

    // 整理为笔记
    await user.click(within(card).getByRole("button", { name: "更多操作 年度人才工作总结" }));
    expect(within(card).getByRole("menu", { name: "主题操作 年度人才工作总结" })).toBeInTheDocument();
    await user.click(within(card).getByRole("menuitem", { name: "整理为笔记 年度人才工作总结" }));
    await waitFor(() =>
      expect(mocks.draftNoteFromSelection).toHaveBeenCalledWith(
        expect.any(String),
        ["note-target"],
        "年度人才工作总结 · 整理笔记",
      ),
    );

    // 切回 ✦ 脉络测试改名与忽略
    await user.click(await screen.findByRole("tab", { name: "✦ 脉络" }));
    const card2 = (await screen.findByText("年度人才工作总结")).closest(".topic-card") as HTMLElement;
    await user.click(within(card2).getByRole("button", { name: "更多操作 年度人才工作总结" }));
    await user.click(within(card2).getByRole("menuitem", { name: "重命名主题 年度人才工作总结" }));
    const renameInput = within(card2).getByLabelText("主题名称") as HTMLInputElement;
    expect(renameInput.value).toBe("年度人才工作总结");
    fireEvent.change(renameInput, { target: { value: "我的年度总结" } });
    await user.click(within(card2).getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(mocks.updateMemoryCluster).toHaveBeenCalledWith(
        expect.any(String),
        "topic-annual",
        "我的年度总结",
        undefined,
      ),
    );
    expect(await within(card2).findByText("我的年度总结")).toBeInTheDocument();

    await user.click(within(card2).getByRole("button", { name: "更多操作 我的年度总结" }));
    await user.click(within(card2).getByRole("menuitem", { name: "忽略主题 我的年度总结" }));
    await waitFor(() =>
      expect(mocks.updateMemoryCluster).toHaveBeenCalledWith(
        expect.any(String),
        "topic-annual",
        undefined,
        true,
      ),
    );
    await waitFor(() => expect(screen.queryByText("我的年度总结")).toBeNull());
    expect(await screen.findByText("已忽略 1 个主题")).toBeInTheDocument();
    expect(screen.getByText(/还没有形成主题脉络/)).toBeInTheDocument();
  });

  it("脉络卡片更多菜单可用 Esc 收起且不挤压标题", async () => {
    setupMainDockMocks({
      listLibraryNotes: vi.fn().mockResolvedValue([]),
      listTags: vi.fn().mockResolvedValue([]),
    });
    const user = userEvent.setup();
    render(<MainDock />);
    await screen.findByText("今日便签");
    await user.click(await screen.findByRole("tab", { name: "笔记" }));
    await user.click(await screen.findByRole("tab", { name: "✦ 脉络" }));
    const title = await screen.findByText("年度人才工作总结");
    const card = title.closest(".topic-card") as HTMLElement;
    const moreBtn = within(card).getByRole("button", { name: "更多操作 年度人才工作总结" });
    await user.click(moreBtn);
    expect(moreBtn).toHaveAttribute("aria-expanded", "true");
    expect(within(card).getByRole("menu")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(within(card).queryByRole("menu")).toBeNull());
    expect(moreBtn).toHaveAttribute("aria-expanded", "false");
  });

  it("未安装增强包或关闭推荐开关时不渲染「智能脉络」分区", async () => {
    setupMainDockMocks({
      listLibraryNotes: vi.fn().mockResolvedValue([]),
      listTags: vi.fn().mockResolvedValue([]),
      getMemoryStatus: vi.fn().mockResolvedValue(
        makeMemoryStatus({
          installed: true,
          enabled: true,
          recommendEnabled: false,
          inputHintEnabled: false,
          state: "disabled",
        }),
      ),
      getSettings: vi.fn().mockResolvedValue(
        makeSettingsMap({
          "window.theme": "starry",
          "window.reduce_motion": "system",
          "memory.enabled": true,
          "memory.recommend_enabled": false,
          "memory.input_hint_enabled": true,
        }),
      ),
    });
    const user = userEvent.setup();
    render(<MainDock />);
    await screen.findByText("今日便签");
    expect(screen.queryByRole("tab", { name: "脉络" })).toBeNull();
    await user.click(screen.getByRole("tab", { name: "笔记" }));
    expect(await screen.findByRole("tab", { name: "# 标签" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "✦ 脉络" })).toBeNull();

    cleanup();
    setupMainDockMocks({
      listLibraryNotes: vi.fn().mockResolvedValue([]),
      listTags: vi.fn().mockResolvedValue([]),
      getMemoryStatus: vi.fn().mockResolvedValue(
        makeMemoryStatus({
          installed: false,
          enabled: true,
          recommendEnabled: true,
          inputHintEnabled: true,
          state: "unavailable",
        }),
      ),
    });
    render(<MainDock />);
    await screen.findByText("今日便签");
    expect(screen.queryByRole("tab", { name: "脉络" })).toBeNull();
    await user.click(screen.getByRole("tab", { name: "笔记" }));
    expect(await screen.findByRole("tab", { name: "# 标签" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "✦ 脉络" })).toBeNull();
  });

  it("搜索命中正式笔记后点击直接切至笔记库并打开独立长文窗口", async () => {
    const formal = makeNote({
      id: "formal-hit-1",
      title: "蓝鹭项目计划",
      body: "跨端架构设计文档",
      day: null,
      pinnedToLibrary: true,
    });
    const mocks = setupMainDockMocks({
      getNote: vi.fn().mockResolvedValue(formal),
      listLibraryNotes: vi.fn().mockResolvedValue([formal]),
      listTags: vi.fn().mockResolvedValue([]),
      openNoteWindow: vi.fn().mockResolvedValue("win-formal-hit-1"),
      search: vi.fn().mockResolvedValue({
        query: "蓝鹭",
        normalizedTerms: ["蓝鹭"],
        tookMs: 3,
        hits: [
          {
            sourceKind: "note",
            sourceId: formal.id,
            noteId: formal.id,
            title: formal.title,
            snippet: "跨端架构设计文档",
            date: null,
            rank: 1,
            matchOrigin: "lexical",
          },
        ],
        mode: "lexical",
        notice: null,
        total: 1,
      }),
    });
    const user = userEvent.setup();
    render(<MainDock />);
    await screen.findByText("今日便签");
    await user.click(screen.getByRole("button", { name: "中文搜索" }));
    const input = await screen.findByLabelText("搜索便签、提醒与截图文字");
    await user.type(input, "蓝鹭{Enter}");
    const hitBtn = await screen.findByRole("button", { name: /蓝鹭项目计划/ });
    await user.click(hitBtn);
    await waitFor(() => expect(mocks.openNoteWindow).toHaveBeenCalledWith(formal.id, false, true));
    expect(await screen.findByRole("tab", { name: "全部笔记" })).toBeInTheDocument();
  });
});

function setupSettingsMocks(overrides: Record<string, unknown> = {}) {
  const mocks = {
    getSettings: vi.fn().mockResolvedValue(
      makeSettingsMap({
        "memory.enabled": true,
        "memory.model_id": "bge-small-zh-v1.5-int8",
        "memory.recommend_enabled": true,
        "memory.input_hint_enabled": false,
      }),
    ),
    setSetting: vi.fn(async (_op: string, key: string, valueJson: string) => ({
      key,
      valueJson,
    })),
    listBackups: vi.fn().mockResolvedValue([]),
    getShortcutStatus: vi.fn().mockResolvedValue({
      accelerator: "Alt+Space",
      registered: true,
      error: null,
      hint: "默认 Alt+Space",
    }),
    getAutostartStatus: vi.fn().mockResolvedValue({
      enabled: false,
      supported: true,
      currentExe: "C:\\StellaJot\\StellaJot.exe",
      registeredCommand: null,
      registeredExe: null,
      pathMismatch: false,
      message: "未开启登录启动",
    }),
    getAppVersion: vi.fn().mockResolvedValue({
      version: "0.1.2",
      baseVersion: "0.1.2",
      dirty: false,
      commit: "abcdef1",
      commitCount: 2,
      display: "v0.1.2 · abcdef1",
    }),
    getMemoryStatus: vi.fn().mockResolvedValue(
      makeMemoryStatus({
        installed: true,
        enabled: true,
        recommendEnabled: true,
        inputHintEnabled: false,
        indexed: 4,
        total: 4,
        state: "idle",
      }),
    ),
    packsGetStatus: vi.fn().mockResolvedValue([
      {
        id: "memory",
        name: "本地语义记忆（BGE-small-zh INT8）",
        description: "离线语义检索",
        installed: true,
        enabled: true,
        bundled: true,
        runtimeReady: true,
        modelReady: true,
        approxSizeLabel: "约 23 MB",
        installedBytes: 24_000_000,
        installDir: "D:\\StellaJot\\memory-pack",
        source: "bundled",
        canRemove: false,
      },
    ]),
    ...overrides,
  };
  installApi(mocks);
  return mocks as typeof mocks & Record<string, ReturnType<typeof vi.fn>>;
}

describe("第三阶段验收：SettingsDrawer 两个独立开关", () => {
  it("记忆引擎启用后展示推荐与停笔轻提示独立开关并分别持久化，关闭推荐后轻提示开关禁用", async () => {
    const mocks = setupSettingsMocks();
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    await user.click(screen.getByRole("tab", { name: "高级" }));
    const section = await screen.findByRole("region", { name: "离线引擎管理" });
    const recommendBox = (await within(section).findByLabelText(
      "查看便签时显示相关记录与脉络",
    )) as HTMLInputElement;
    const hintBox = within(section).getByLabelText(
      "停笔时在输入框下方轻提示相关记录（试用）",
    ) as HTMLInputElement;
    expect(recommendBox.checked).toBe(true);
    expect(hintBox.checked).toBe(false);
    expect(hintBox).not.toBeDisabled();

    await user.click(hintBox);
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "memory.input_hint_enabled",
        "true",
      ),
    );
    await waitFor(() => expect(hintBox.checked).toBe(true));

    await user.click(recommendBox);
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "memory.recommend_enabled",
        "false",
      ),
    );
    await waitFor(() => expect(recommendBox.checked).toBe(false));
    await waitFor(() => expect(hintBox).toBeDisabled());
  });
});
