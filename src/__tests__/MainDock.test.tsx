import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { IpcError, setEventSubscriber } from "../ipc/client";
import { MainDock } from "../windows/MainDock";
import { addDays, todayIso, weekDays } from "../lib/format";
import {
  defaultSettings,
  installApi,
  makeAttachment,
  makeDraft,
  makeItem,
  makeNote,
  makeParseResult,
  makeSearchResponse,
  makeSettingsMap,
  makeTodayItem,
  makeTodayView,
} from "./helpers";

function setupMocks(overrides: Record<string, unknown> = {}) {
  const notesMap = new Map<string, ReturnType<typeof makeDraft>>();
  const mocks = {
    listNotes: vi.fn().mockResolvedValue([]),
    listItems: vi.fn().mockResolvedValue([]),
    todayView: vi.fn().mockResolvedValue(makeTodayView({ today: todayIso() })),
    completeItem: vi.fn().mockResolvedValue(makeItem({ status: "done" })),
    updateItem: vi.fn().mockResolvedValue(makeItem({ status: "open" })),
    deferItem: vi.fn().mockResolvedValue(makeItem()),
    deleteItem: vi.fn().mockResolvedValue(undefined),
    createItem: vi.fn().mockResolvedValue(makeItem({ id: "new-item" })),
    createNote: vi.fn().mockResolvedValue(makeNote({ id: "note-new", day: todayIso(), color: "none" })),
    updateNote: vi.fn().mockResolvedValue(makeNote({ version: 2 })),
    deleteNote: vi.fn().mockResolvedValue(undefined),
    commitDraftToNote: vi.fn().mockResolvedValue(makeNote({ id: "note-new" })),
    commitDraftToNoteUpdate: vi.fn().mockResolvedValue(makeNote({ version: 2, body: "编辑中的新正文" })),
    getNote: vi.fn().mockResolvedValue(makeNote()),
    getItem: vi.fn().mockResolvedValue(makeItem()),
    listAttachments: vi.fn().mockResolvedValue([]),
    readAttachmentPreview: vi.fn().mockResolvedValue({
      mimeType: "image/png",
      dataUrl: "data:image/png;base64,QUJD",
      relPath: "2026/12/shot.png",
    }),
    addAttachmentBytes: vi.fn().mockResolvedValue(makeAttachment({ id: "att-new", noteId: null })),
    deleteAttachment: vi.fn().mockResolvedValue(undefined),
    updateOcrText: vi.fn().mockResolvedValue({ applied: true, reason: null, attachment: null }),
    triggerOcr: vi.fn().mockResolvedValue({}),
    runOcrJobs: vi.fn().mockResolvedValue([]),
    captureRegion: vi.fn().mockResolvedValue("data:image/png;base64,QUJD"),
    getBatchForOperation: vi.fn().mockResolvedValue("batch-1"),
    undoBatch: vi.fn().mockResolvedValue({ sourceBatchId: "batch-1", undoBatchId: "batch-2", restored: [] }),
    openNoteWindow: vi.fn().mockResolvedValue("note-win-note-1"),
    toggleQuickBar: vi.fn().mockResolvedValue(true),
    hideQuickBar: vi.fn().mockResolvedValue(undefined),
    search: vi.fn().mockResolvedValue(makeSearchResponse()),
    getSettings: vi.fn().mockResolvedValue(defaultSettings),
    setSetting: vi.fn().mockResolvedValue({ key: "", valueJson: "null" }),
    updaterCheck: vi.fn().mockResolvedValue(null),
    listBackups: vi.fn().mockResolvedValue([]),
    getShortcutStatus: vi.fn().mockResolvedValue({
      accelerator: "Alt+Space",
      registered: true,
      error: null,
      hint: "默认 Alt+Space 唤起快捷输入",
    }),
    listTrash: vi.fn().mockResolvedValue([]),
    checkDueReminders: vi.fn().mockResolvedValue([]),
    getDraft: vi.fn(async (key: string) => notesMap.get(key) ?? null),
    saveDraft: vi.fn(async (_op: string, input: { ownerKey: string; body: string; contextJson: string }) => {
      const existing = notesMap.get(input.ownerKey);
      const saved = makeDraft({
        id: existing?.id ?? `draft-${input.ownerKey}`,
        ownerKey: input.ownerKey,
        body: input.body,
        contextJson: input.contextJson,
        version: (existing?.version ?? 0) + 1,
      });
      notesMap.set(input.ownerKey, saved);
      return saved;
    }),
    deleteDraft: vi.fn(async (_op: string, draftId: string) => {
      for (const [key, draft] of notesMap) {
        if (draft.id === draftId) notesMap.delete(key);
      }
    }),
    listDrafts: vi.fn(async () => Array.from(notesMap.values())),
    parseTime: vi.fn().mockResolvedValue(makeParseResult()),
    getDockCollapsed: vi.fn().mockResolvedValue(false),
    dockCollapseRight: vi.fn().mockResolvedValue(undefined),
    dockMoveHandle: vi.fn().mockResolvedValue(undefined),
    dockCancelHandleMove: vi.fn().mockResolvedValue(undefined),
    dockExpandRight: vi.fn().mockResolvedValue(undefined),
    dockDeferBegin: vi.fn().mockResolvedValue(undefined),
    dockDeferEnd: vi.fn().mockResolvedValue(undefined),
    dockCollapseAck: vi.fn().mockResolvedValue(false),
    dockReportActivity: vi.fn().mockResolvedValue({}),
    hideMainDock: vi.fn().mockResolvedValue(undefined),
    exportToday: vi.fn().mockResolvedValue({ path: "today.md", count: 1, skipped: 0 }),
    exportDay: vi.fn().mockResolvedValue({ path: "day.md", count: 2, skipped: 0 }),
    resizeQuickBar: vi.fn().mockResolvedValue(112),
    quickBarTransformStart: vi.fn().mockResolvedValue(undefined),
    setQuickBarAutoHeight: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
  installApi(mocks);
  return { mocks, notesMap };
}

function noteCardBodies(scope: ParentNode = document) {
  return Array.from(scope.querySelectorAll(".day-notes .note-card .note-body-text")).map(
    (node) => node.textContent?.trim() ?? "",
  );
}

describe("MainDock v1.3 阶段 A", () => {
  it("图片移出预加载区释放原图，滚回时重新读取", async () => {
    const note = makeNote({ day: todayIso(), body: "", coverId: "cover" });
    const { mocks } = setupMocks({ listDayNotes: vi.fn().mockResolvedValue([note]) });
    let observed = false;
    let notify: (visible: boolean) => void = () => {};
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private callback: (rows: { isIntersecting: boolean }[]) => void) {}
      observe(element: Element) {
        if (element.matches(".note-cover")) {
          observed = true;
          notify = (visible) => this.callback([{ isIntersecting: visible }]);
        }
      }
      disconnect() {}
    });
    try {
      render(<MainDock />);
      await screen.findByRole("button", { name: "查看便签原图" });
      await waitFor(() => expect(observed).toBe(true));
      expect(mocks.readAttachmentPreview).not.toHaveBeenCalled();
      act(() => notify(true));
      await screen.findByAltText("便签图片", undefined, { timeout: 3000 });
      act(() => notify(false));
      expect(screen.queryByAltText("便签图片")).toBeNull();
      act(() => notify(true));
      await screen.findByAltText("便签图片", undefined, { timeout: 3000 });
      expect(mocks.readAttachmentPreview).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("纯图片便签可从卡片直接预览，点击图片不展开编辑", async () => {
    const note = makeNote({ day: todayIso(), body: "", coverId: "cover" });
    const { mocks } = setupMocks({ listDayNotes: vi.fn().mockResolvedValue([note]) });
    render(<MainDock />);
    await screen.findByAltText("便签图片", undefined, { timeout: 3000 });
    expect(mocks.readAttachmentPreview).toHaveBeenCalledWith("cover");
    fireEvent.click(screen.getByRole("button", { name: "查看便签原图" }));
    expect(await screen.findByAltText("命中截图原图")).toBeInTheDocument();
    expect(document.querySelector(".note-card.is-editing")).toBeNull();
  });

  it("渲染 7 天周日历，切日显示当日便签、回今天并标记今天", async () => {
    const today = todayIso();
    const week = weekDays(today);
    const otherDay = week.find((day) => day !== today) ?? addDays(today, 1);
    const noteToday = makeNote({ id: "note-today", title: "忽略旧标题", body: "今天的记录", day: today });
    const noteOther = makeNote({ id: "note-other", title: "另一天旧标题", body: "另一天的便签", day: otherDay });
    const allNotes = [noteToday, noteOther];
    const { mocks } = setupMocks({
      listNotes: vi.fn().mockResolvedValue(allNotes),
      listDayNotes: vi.fn(async (day: string) => allNotes.filter((note) => note.day === day)),
    });
    const user = userEvent.setup();
    render(<MainDock />);
    await waitFor(() => expect(mocks.todayView).toHaveBeenCalled());
    await screen.findByText("今日便签");
    expect(screen.getByTestId(`day-dot-${today}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`day-dot-${addDays(today, 30)}`)).toBeNull();

    const grid = screen.getByRole("group", { name: "七天日期" });
    expect(within(grid).getAllByRole("button")).toHaveLength(7);

    await user.click(screen.getByRole("button", { name: new RegExp(`^${otherDay}`) }));
    expect(screen.getByText("当日便签")).toBeInTheDocument();
    expect(await screen.findByText("另一天的便签")).toBeInTheDocument();
    expect(screen.queryByText("今天的记录")).toBeNull();
    // 去标题：只显示正文，旧标题不单独显示
    expect(screen.queryByText("另一天旧标题")).toBeNull();

    const todayButton = screen.getByRole("button", { name: "回今天" });
    expect(todayButton).toHaveTextContent("回今天");
    await user.click(todayButton);
    expect(await screen.findByText("今天的记录")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "回今天" })).toBeNull();
  });

  it("今日日程分组保留、往日未完成提示、完成盒默认折叠且全部完成时保留展开入口", async () => {
    const today = todayIso();
    const event = makeItem({ id: "evt", kind: "event", title: "周会", startsAt: todayIso().length ? 1_795_000_000_000 : 0 });
    const due = makeItem({ id: "due", title: "交报价", dueAt: 1_795_010_000_000, dueDay: null });
    const planned = makeItem({ id: "plan", title: "写周报", planDay: today });
    const overdue = makeItem({
      id: "overdue",
      title: "补交发票",
      planDay: "2026-12-18",
      originalDay: "2026-12-18",
      dueAt: null,
      createdAt: new Date(2026, 10, 18, 19, 6).getTime(),
    });
    const completed = makeItem({
      id: "done-task",
      title: "已发邮件",
      status: "done",
      completedAt: 1_795_020_000_000,
      planDay: today,
    });
    const activeNote = makeNote({ id: "n-active", day: today, body: "今天待写正文", createdAt: 1_795_000_100_000 });
    const doneNote = makeNote({
      id: "n-done",
      day: today,
      body: "今天已完成正文",
      completedAt: 1_795_030_000_000,
      createdAt: 1_795_000_200_000,
    });
    const view = makeTodayView({
      today,
      events: [makeTodayItem(event)],
      dueToday: [makeTodayItem(due)],
      planned: [makeTodayItem(planned)],
      pastIncomplete: [
        makeTodayItem(overdue, { isCarryover: true, originalPlanDay: "2026-12-18", overdueDays: 3 }),
      ],
      completedToday: [makeTodayItem(completed)],
    });
    const { mocks } = setupMocks({
      todayView: vi.fn().mockResolvedValue(view),
      listNotes: vi.fn().mockResolvedValue([activeNote, doneNote]),
    });
    render(<MainDock />);
    await waitFor(() => expect(mocks.todayView).toHaveBeenCalled());
    await screen.findByText("周会");

    expect(screen.getByRole("region", { name: "固定事件" })).toHaveTextContent("周会");
    expect(screen.getByRole("region", { name: "今日截止" })).toHaveTextContent("交报价");
    expect(screen.getByRole("region", { name: "今日计划" })).toHaveTextContent("写周报");
    expect(screen.queryByRole("region", { name: "提前准备" })).toBeNull();
    const past = screen.getByRole("region", { name: "往日未完成" });
    const carryBadge = past.querySelector(".carryover-badge") as HTMLElement;
    expect(carryBadge).not.toBeNull();
    expect(carryBadge).toHaveTextContent("11/18");
    expect(carryBadge).toHaveAttribute(
      "title",
      "创建于 11 月 18 日 19:06，原计划 12 月 18 日",
    );
    expect(past).not.toHaveTextContent("逾期 3 天");

    // 记录量与待办完成分开：2 条便签；4 个当日事项（往日未完成不计入当天有效待办），已完成 1 项。
    expect(screen.getByText(/便签 2 条/)).toBeInTheDocument();
    expect(screen.getByText(/待办 1\/4/)).toHaveClass("task-count");
    expect(screen.queryByText(/已完成 1 \/ 4/)).toBeNull();
    const summary = screen.getByLabelText("已完成盒子").querySelector("summary")!;
    expect(summary).toHaveTextContent("2 条");
    const details = summary.closest("details");
    expect(details).not.toBeNull();
    expect(details).not.toHaveAttribute("open");
    expect(details).toHaveTextContent("今天已完成正文");
    expect(details).toHaveTextContent("已发邮件");

    // 底部入口可展开完成盒
    await userEvent.setup().click(summary);
    expect(details).toHaveAttribute("open");
  });

  it("只有普通便签时只显示记录量，不显示无待办的比例或全部完成状态", async () => {
    const today = todayIso();
    const notes = Array.from({ length: 5 }, (_, index) =>
      makeNote({
        id: `n-${index}`,
        day: today,
        body: `完成条目 ${index}`,
        completedAt: 1_795_000_000_000 + index * 1000,
        createdAt: 1_794_000_000_000 + index,
      }),
    );
    const { mocks } = setupMocks({
      listNotes: vi.fn().mockResolvedValue(notes),
      listItems: vi.fn().mockResolvedValue([]),
    });
    render(<MainDock />);
    await waitFor(() => expect(mocks.todayView).toHaveBeenCalled());
    expect(await screen.findByText("便签 5 条")).toBeInTheDocument();
    expect(document.querySelector(".notes-head .task-count")).toBeNull();
    expect(document.querySelector(".notes-head .is-all-done")).toBeNull();
    expect(screen.queryByText(/待办 \d+\/\d+/)).toBeNull();
    expect(screen.queryByText(/已完成 5 \/ 5/)).toBeNull();
    const summary = screen.getByLabelText("已完成盒子").querySelector("summary")!;
    expect(summary).toHaveTextContent("已完成");
    expect(summary).toHaveTextContent("5 条");
    expect(summary).not.toHaveTextContent("待办全部完成");
    expect(screen.queryByText("这一天还没有便签")).toBeNull();
  });

  it("便签勾选完成后更新，取消勾选可重新打开，撤销走真实批次", async () => {
    const today = todayIso();
    const active = makeNote({ id: "n1", day: today, body: "可完成正文", version: 3, createdAt: 1000 });
    const done = makeNote({
      id: "n2",
      day: today,
      body: "已完成正文",
      version: 4,
      completedAt: 5000,
      createdAt: 2000,
    });
    const { mocks } = setupMocks({
      listNotes: vi.fn().mockResolvedValue([active, done]),
      updateNote: vi.fn(async (_op, id, _ver, patch) =>
        makeNote({ id, day: today, body: id === "n1" ? "可完成正文" : "已完成正文", completedAt: patch.done ? Date.now() : null }),
      ),
    });
    const user = userEvent.setup();
    render(<MainDock />);
    await waitFor(() => expect(mocks.listNotes).toHaveBeenCalled());
    const check = await screen.findByRole("checkbox", { name: "完成便签 可完成正文" });
    await user.click(check);
    await waitFor(() =>
      expect(mocks.updateNote).toHaveBeenCalledWith(expect.any(String), "n1", 3, { done: true }),
    );
    const undoButton = await screen.findByRole("button", { name: "撤销" });
    await user.click(undoButton);
    await waitFor(() => expect(mocks.undoBatch).toHaveBeenCalledWith("batch-1"));

    const reopen = screen.getByRole("checkbox", { name: "重新打开便签 已完成正文" });
    await user.click(reopen);
    await waitFor(() =>
      expect(mocks.updateNote).toHaveBeenCalledWith(expect.any(String), "n2", 4, { done: false }),
    );
  });

  it("默认按记录时间倒序；按颜色按设置顺序（同色时间倒序、无色最后）并显示单色标签", async () => {
    const today = todayIso();
    const settings = makeSettingsMap({
      ...Object.fromEntries(defaultSettings.map((entry) => [entry.key, JSON.parse(entry.valueJson)])),
      "notes.colors": [
        { id: "mint", name: "工作" },
        { id: "coral", name: "生活" },
      ],
      "notes.color_display": "tag",
      "notes.sort": "time",
    });
    const notes = [
      makeNote({ id: "none", day: today, body: "无色最早", color: "none", createdAt: 100 }),
      makeNote({ id: "coral", day: today, body: "珊瑚", color: "coral", createdAt: 300 }),
      makeNote({ id: "mint-old", day: today, body: "薄荷旧", color: "mint", createdAt: 200 }),
      makeNote({ id: "mint-new", day: today, body: "薄荷新", color: "mint", createdAt: 250 }),
    ];
    const { mocks } = setupMocks({
      getSettings: vi.fn().mockResolvedValue(settings),
      setSetting: vi.fn().mockResolvedValue({ key: "notes.sort", valueJson: "\"color\"" }),
      listNotes: vi.fn().mockResolvedValue(notes),
    });
    const user = userEvent.setup();
    render(<MainDock />);
    await waitFor(() => expect(mocks.listNotes).toHaveBeenCalled());
    await waitFor(() => expect(noteCardBodies()).toEqual(["珊瑚", "薄荷新", "薄荷旧", "无色最早"]));
    expect(screen.getAllByText("#工作")).toHaveLength(2);
    expect(screen.getByText("#生活")).toBeInTheDocument();
    expect(screen.queryByText("#珊瑚红")).toBeNull();

    await user.click(screen.getByRole("button", { name: "列表更多操作" }));
    const sortMenuItem = screen.getByRole("menuitem", { name: "切换排序方式" });
    expect(sortMenuItem).toHaveTextContent("按时间");
    await user.click(sortMenuItem);
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(expect.any(String), "notes.sort", "\"color\""),
    );
    await waitFor(() => expect(noteCardBodies()).toEqual(["薄荷新", "薄荷旧", "珊瑚", "无色最早"]));
    await user.click(screen.getByRole("button", { name: "列表更多操作" }));
    expect(screen.getByRole("menuitem", { name: "切换排序方式" })).toHaveTextContent("按颜色");
  });

  it("默认仅显示色点但保留颜色名称的无障碍标签；旧色保持原映射", async () => {
    const today = todayIso();
    const notes = [
      makeNote({ id: "legacy", day: today, body: "旧色便签", color: "sage", createdAt: 100 }),
      makeNote({ id: "new", day: today, body: "新色便签", color: "coral", createdAt: 200 }),
    ];
    setupMocks({ listNotes: vi.fn().mockResolvedValue(notes) });
    render(<MainDock />);
    await screen.findByText("旧色便签");
    expect(screen.getByRole("img", { name: "颜色 珊瑚红" })).toBeInTheDocument();
    const legacyDot = screen.getByRole("img", { name: "颜色 旧·鼠尾草" });
    expect(legacyDot).toHaveAttribute("tabindex", "0");
  });

  it("点击卡片正文原位展开编辑，草稿按记录 ID 归属；Esc 收起保留草稿，保存提交更新并可撤销", async () => {
    const today = todayIso();
    const note = makeNote({ id: "note-edit", day: today, body: "旧正文", color: "none", version: 3 });
    const updated = makeNote({ id: "note-edit", day: today, body: "编辑中的新正文", color: "mint", version: 4 });
    const { mocks } = setupMocks({
      listNotes: vi.fn().mockResolvedValue([note]),
      commitDraftToNoteUpdate: vi.fn().mockResolvedValue(updated),
      getNote: vi.fn().mockResolvedValue(note),
    });
    const user = userEvent.setup();
    render(<MainDock />);
    await screen.findByText("旧正文");
    await user.click(screen.getByRole("button", { name: "编辑便签 旧正文" }));
    const editor = (await screen.findByLabelText("编辑便签正文")) as HTMLTextAreaElement;
    expect(editor.value).toBe("旧正文");
    expect(screen.queryByLabelText("便签标题")).toBeNull();

    fireEvent.change(editor, { target: { value: "编辑中的新正文" } });
    await waitFor(
      () => {
        const calls = mocks.saveDraft.mock.calls.filter((call) => call[1]?.ownerKey === "edit:note-edit");
        expect(calls.length).toBeGreaterThan(0);
        expect(calls.at(-1)?.[1]).toMatchObject({ body: "编辑中的新正文" });
      },
      { timeout: 1500 },
    );
    // Esc 收起并保留草稿
    fireEvent.keyDown(editor, { key: "Escape" });
    await waitFor(() => expect(screen.queryByLabelText("编辑便签正文")).toBeNull());
    expect(mocks.deleteDraft).not.toHaveBeenCalled();

    // 再次打开原位恢复草稿
    await user.click(screen.getByRole("button", { name: "编辑便签 旧正文" }));
    const restored = (await screen.findByLabelText("编辑便签正文")) as HTMLTextAreaElement;
    expect(restored.value).toBe("编辑中的新正文");
    const editorScope = document.querySelector(".inline-editor") as HTMLElement;
    await user.click(within(editorScope).getByRole("button", { name: "颜色 薄荷绿" }));
    fireEvent.change(restored, { target: { value: "编辑中的新正文2" } });
    await user.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(mocks.commitDraftToNoteUpdate).toHaveBeenCalled());
    const call = mocks.commitDraftToNoteUpdate.mock.calls[0]!;
    expect(call[3]).toBe("note-edit");
    expect(call[4]).toBe(3);
    expect(call[5]).toMatchObject({ body: "编辑中的新正文2", color: "mint" });
    await waitFor(() => expect(screen.queryByLabelText("编辑便签正文")).toBeNull());
    const undoButtons = await screen.findAllByRole("button", { name: "撤销" });
    expect(undoButtons.some((btn) => btn.closest(".note-card"))).toBe(true);
  });

  it("「放弃修改」清除编辑草稿；编辑冲突显示两份并提供保留/采用/另存", async () => {
    const today = todayIso();
    const note = makeNote({ id: "note-conflict", day: today, body: "原正文", version: 2 });
    const latest = makeNote({ id: "note-conflict", day: today, body: "另一窗口新正文", version: 5 });
    const { mocks } = setupMocks({
      listNotes: vi.fn().mockResolvedValue([note]),
      getNote: vi.fn().mockResolvedValue(latest),
      commitDraftToNoteUpdate: vi
        .fn()
        .mockRejectedValueOnce(
          new IpcError({
            code: "VERSION_CONFLICT",
            message: "对象已被其他操作修改，当前版本为 5",
            currentVersion: 5,
            details: null,
          }),
        )
        .mockResolvedValue(latest),
    });
    const user = userEvent.setup();
    render(<MainDock />);
    await screen.findByText("原正文");
    await user.click(screen.getByRole("button", { name: "编辑便签 原正文" }));
    const editor = (await screen.findByLabelText("编辑便签正文")) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "我的本地草稿" } });
    fireEvent.blur(editor);
    await user.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(mocks.commitDraftToNoteUpdate).toHaveBeenCalledTimes(1));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("版本冲突");
    expect(alert).toHaveTextContent("最新 v5");
    expect(screen.getByRole("button", { name: "保留我的修改" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "采用最新版本" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "另存为新便签" })).toBeInTheDocument();
    // 本地输入仍保留
    expect((screen.getByLabelText("编辑便签正文") as HTMLTextAreaElement).value).toBe("我的本地草稿");

    // 采用最新版本：清除冲突编辑草稿并退出编辑
    await user.click(screen.getByRole("button", { name: "采用最新版本" }));
    await waitFor(() => expect(screen.queryByLabelText("编辑便签正文")).toBeNull());
    expect(mocks.deleteDraft).toHaveBeenCalled();

    // 工具栏直接删除按钮可一步将正在编辑的便签移入回收站
    await user.click(screen.getByRole("button", { name: "编辑便签 原正文" }));
    expect(await screen.findByLabelText("编辑便签正文")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "删除便签" }));
    await waitFor(() => expect(mocks.deleteNote).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByLabelText("编辑便签正文")).toBeNull());
  });

  it("卡片更多菜单支持在独立窗口打开与删除到回收站；删除同步关闭当前编辑", async () => {
    const today = todayIso();
    const note = makeNote({ id: "note-menu", day: today, body: "菜单便签", version: 2 });
    const { mocks } = setupMocks({ listNotes: vi.fn().mockResolvedValue([note]) });
    const user = userEvent.setup();
    render(<MainDock />);
    await screen.findByText("菜单便签");
    await user.click(screen.getByRole("button", { name: "更多 菜单便签" }));
    await user.click(screen.getByRole("menuitem", { name: "在独立窗口打开" }));
    await waitFor(() => expect(mocks.openNoteWindow).toHaveBeenCalledWith("note-menu", false));

    await user.click(screen.getByRole("button", { name: "更多 菜单便签" }));
    await user.click(screen.getByRole("menuitem", { name: "删除" }));
    await waitFor(() => expect(mocks.deleteNote).toHaveBeenCalledWith(expect.any(String), "note-menu", 2));
    const undo = await screen.findByRole("button", { name: "撤销" });
    await user.click(undo);
    await waitFor(() => expect(mocks.undoBatch).toHaveBeenCalled());
  });

  it("旧常驻通过「找回原常驻便签」筛选按日期分组，日期不可判定进入未定日期", async () => {
    const notes = [
      makeNote({
        id: "legacy-dated",
        day: "2026-12-01",
        body: "原创建日便签",
        legacyResident: true,
        legacyResidentAt: 1_796_000_000_000,
      }),
      makeNote({ id: "legacy-unknown", day: null, body: "未定日期便签", legacyResident: true }),
    ];
    setupMocks({ listNotes: vi.fn().mockResolvedValue(notes) });
    const user = userEvent.setup();
    render(<MainDock />);
    const filter = await screen.findByRole("button", { name: "找回原常驻便签（2）" });
    expect(filter).toHaveAttribute("aria-pressed", "false");
    await user.click(filter);
    expect(filter).toHaveAttribute("aria-pressed", "true");
    const panel = screen.getByRole("region", { name: "找回原常驻便签" });
    expect(within(panel).getByText("2026-12-01")).toBeInTheDocument();
    expect(within(panel).getByText("未定日期")).toBeInTheDocument();
    expect(within(panel).getByText("原创建日便签")).toBeInTheDocument();
    expect(within(panel).getByText("未定日期便签")).toBeInTheDocument();
    expect(panel.querySelector('[data-legacy-day="unknown"]')).not.toBeNull();
  });

  it("草稿入口只在有草稿时显示数量，可按日期/入口找回草稿并恢复到输入框", async () => {
    const oldDay = "2026-12-18";
    const oldDraft = makeDraft({
      id: "d-old",
      ownerKey: `new:dock:${oldDay}`,
      body: "旧日期草稿内容",
      contextJson: JSON.stringify({ day: oldDay, color: "coral" }),
      updatedAt: 1_795_000_000_000,
    });
    const { mocks, notesMap } = setupMocks({
      listDrafts: vi.fn().mockResolvedValue([oldDraft]),
      getDraft: vi.fn(async (key: string) => {
        if (key === `new:dock:${oldDay}`) return oldDraft;
        return notesMap.get(key) ?? null;
      }),
    });
    const user = userEvent.setup();
    render(<MainDock />);
    await waitFor(() => expect(mocks.listDrafts).toHaveBeenCalled());
    const draftButton = await screen.findByRole("button", { name: /草稿 \(1\)/ });
    await user.click(draftButton);
    const draftPanel = await screen.findByRole("region", { name: "草稿" });
    expect(within(draftPanel).getByText("旧日期草稿内容")).toBeInTheDocument();
    await user.click(within(draftPanel).getByRole("button", { name: "继续编辑" }));
    await waitFor(() => expect(screen.getByLabelText("快捷输入")).toHaveValue("旧日期草稿内容"));
    expect(screen.getByRole("button", { name: new RegExp(`^${oldDay}`) })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    // 草稿为空时不显示数量
    expect(screen.queryByRole("button", { name: /草稿 \(2\)/ })).toBeNull();
  });

  it("列表头导出取当前选中日，快捷键 Ctrl+Shift+E 优先生成本地文件", async () => {
    const today = todayIso();
    // 周历条按周一至周日展示，周日当天 +1 天会跨到下周，因此周日改选前一天（仍在同周内）。
    const isSunday = new Date(`${today}T12:00:00`).getDay() === 0;
    const otherDay = addDays(today, isSunday ? -1 : 1);
    const { mocks } = setupMocks();
    const user = userEvent.setup();
    render(<MainDock />);
    await waitFor(() => expect(mocks.todayView).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "列表更多操作" }));
    await user.click(screen.getByRole("menuitem", { name: "导出当前选中日" }));
    await waitFor(() => expect(mocks.exportToday).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole("button", { name: new RegExp(`^${otherDay}`) }));
    await user.click(screen.getByRole("button", { name: "列表更多操作" }));
    await user.click(screen.getByRole("menuitem", { name: "导出当前选中日" }));
    await waitFor(() => expect(mocks.exportDay).toHaveBeenCalledWith(otherDay));

    fireEvent.keyDown(window, { key: "e", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(mocks.exportDay).toHaveBeenCalledTimes(2));
  });

  it("主面板单一输入框：可选颜色与待办日期/时间/提醒；普通输入保存到选中日", async () => {
    const today = todayIso();
    const { mocks } = setupMocks();
    const user = userEvent.setup();
    render(<MainDock />);
    await waitFor(() => expect(mocks.todayView).toHaveBeenCalled());
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));

    await user.click(screen.getByRole("button", { name: "颜色 珊瑚红" }));
    await user.type(input, "带颜色的便签");
    await user.click(screen.getByRole("button", { name: "保存便签" }));
    await waitFor(() =>
      expect(
        mocks.createNote.mock.calls.length + mocks.commitDraftToNote.mock.calls.length,
      ).toBe(1),
    );
    const savedInput =
      (mocks.createNote.mock.calls[0]?.[1] as Record<string, unknown> | undefined) ??
      (mocks.commitDraftToNote.mock.calls[0]?.[3] as Record<string, unknown> | undefined);
    expect(savedInput).toMatchObject({
      body: "带颜色的便签",
      day: today,
      color: "coral",
      title: "",
    });

    await user.click(screen.getByRole("button", { name: "加待办" }));
    const todoInput = screen.getByLabelText("独立待办标题");
    await user.type(todoInput, "提醒交报价");
    // 待办态只保留一行快捷提醒：上午 12:00 / 下午 18:00 / 自定义。
    expect(screen.getByRole("button", { name: "上午 12:00" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "下午 18:00" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "自定义" })).toBeInTheDocument();
    const futureDay = addDays(today, 1);
    await user.click(screen.getByRole("button", { name: "计划日期" }));
    fireEvent.change(screen.getByLabelText("选择计划日期"), { target: { value: futureDay } });
    await user.click(screen.getByRole("button", { name: "自定义" }));
    const reminderDialog = screen.getByRole("dialog", { name: "选择提醒" });
    await user.click(within(reminderDialog).getByRole("button", { name: "更多" }));
    fireEvent.change(within(reminderDialog).getByLabelText("可选截止时间"), {
      target: { value: `${futureDay}T16:00` },
    });
    await user.click(within(reminderDialog).getByRole("button", { name: "提前 10 分钟" }));
    await user.click(within(reminderDialog).getByRole("button", { name: "完成" }));
    await user.click(screen.getByRole("button", { name: "添加待办" }));
    await waitFor(() => expect(mocks.createItem).toHaveBeenCalledTimes(1));
    const itemInput = mocks.createItem.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(itemInput).toMatchObject({
      kind: "todo",
      title: "提醒交报价",
      planDay: futureDay,
      remindOffsetMin: -10,
    });
    expect(typeof itemInput.dueAt).toBe("number");
    expect(typeof itemInput.remindAt).toBe("number");
    expect((itemInput.remindAt as number)).toBe((itemInput.dueAt as number) - 10 * 60_000);
    expect(await screen.findByLabelText("快捷输入")).toBeInTheDocument();
  });

  it("缩边拉手点击展开；超过 5px 且左键仍按下才拖动，松手保存一次并释放保护", async () => {
    const { mocks } = setupMocks();
    const user = userEvent.setup();
    render(<MainDock />);
    await waitFor(() => expect(mocks.todayView).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "收起到右侧" }));
    await waitFor(() => expect(mocks.dockCollapseRight).toHaveBeenCalledTimes(1));
    const collapsed = await screen.findByRole("region", { name: "主面板已收起" });
    expect(collapsed).toHaveAttribute("data-collapsed", "true");
    expect(document.documentElement).toHaveAttribute("data-dock-collapsed", "true");
    const handle = screen.getByRole("button", { name: "展开主面板" });
    (handle as HTMLElement & { setPointerCapture: (id: number) => void }).setPointerCapture = vi.fn();
    (handle as HTMLElement & { hasPointerCapture: (id: number) => boolean }).hasPointerCapture = vi.fn(() => false);
    (handle as HTMLElement & { releasePointerCapture: (id: number) => void }).releasePointerCapture = vi.fn();
    const pointer = (type: string, screenY: number, buttons = 1) => {
      const event = new MouseEvent(type, { bubbles: true, button: 0, buttons, clientY: 12, screenY });
      Object.defineProperties(event, {
        pointerId: { value: 7 },
        isPrimary: { value: true },
      });
      fireEvent(handle, event);
    };
    // 未按下左键仅移动：绝不移动窗口
    pointer("pointermove", 260, 0);
    expect(mocks.dockMoveHandle).not.toHaveBeenCalled();
    pointer("pointerdown", 200);
    expect(mocks.dockDeferBegin).toHaveBeenCalledWith("dragging", expect.any(String));
    pointer("pointermove", 203);
    expect(mocks.dockMoveHandle).not.toHaveBeenCalled();
    pointer("pointermove", 220);
    await waitFor(() =>
      expect(mocks.dockMoveHandle).toHaveBeenCalledWith(12, false, 220, expect.any(String)),
    );
    const gestureId = mocks.dockMoveHandle.mock.calls[0]?.[3];
    pointer("pointerup", 226, 0);
    await waitFor(() =>
      expect(mocks.dockMoveHandle).toHaveBeenLastCalledWith(12, true, 226, gestureId),
    );
    expect(mocks.dockDeferEnd).toHaveBeenCalledWith(expect.any(String));
    // 松手后的丢失捕获/迟到事件不得再次保存
    pointer("lostpointercapture", 220, 0);
    await Promise.resolve();
    expect(
      mocks.dockMoveHandle.mock.calls.filter((call) => call[1] === true),
    ).toHaveLength(1);
    fireEvent.click(handle, { detail: 1 });
    expect(mocks.dockExpandRight).not.toHaveBeenCalled();

    await user.click(handle);
    await waitFor(() => expect(mocks.dockExpandRight).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("region", { name: "主面板已收起" })).toBeNull());
    expect(document.documentElement).not.toHaveAttribute("data-dock-collapsed");
  });

  it("订阅领域事件与收起确认事件，普通点击不再上报阻塞守卫", async () => {
    const { mocks } = setupMocks();
    const handlers = new Map<string, Array<(payload: unknown) => void>>();
    setEventSubscriber(async (event, handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler as (payload: unknown) => void);
      handlers.set(event, list);
      return () => undefined;
    });
    render(<MainDock />);
    await waitFor(() => expect(mocks.todayView).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(Array.from(handlers.keys()).sort()).toEqual([
        "dock:collapse-cancelled",
        "dock:collapse-prepare",
        "dock:collapsed",
        "dock:edge",
        "external:db-changed",
        "item:changed",
        "note:changed",
        "ocr:done",
        "policy:changed",
        "reminder:changed",
        "reminder:locate",
      ]);
    });
    await act(async () => {
      for (const handler of handlers.get("dock:collapsed") ?? []) handler(true);
    });
    expect(await screen.findByRole("region", { name: "主面板已收起" })).toBeInTheDocument();
    await act(async () => {
      for (const handler of handlers.get("dock:collapsed") ?? []) handler(false);
    });
    await waitFor(() => expect(screen.queryByRole("region", { name: "主面板已收起" })).toBeNull());
    const before = mocks.todayView.mock.calls.length;
    await act(async () => {
      for (const handler of handlers.get("note:changed") ?? []) {
        handler({ id: "note-x", version: 2, kind: "note" });
      }
    });
    await waitFor(() => expect(mocks.todayView.mock.calls.length).toBeGreaterThan(before));
    fireEvent.pointerDown(document.body);
    await Promise.resolve();
    expect(mocks.dockReportActivity).not.toHaveBeenCalled();
  });

  it("中文搜索点击便签命中直接原位打开编辑，不再弹出旧详情页", async () => {
    const today = todayIso();
    const note = makeNote({ id: "note-hit", title: "旧标题", body: "老王确认报价", day: today });
    const { mocks } = setupMocks({
      search: vi.fn().mockResolvedValue(
        makeSearchResponse({
          hits: [
            {
              sourceKind: "note",
              sourceId: "note-hit",
              title: "旧标题",
              snippet: "老王确认报价",
              date: today,
              score: 1,
              sourceVersion: 2,
              exact: true,
            },
          ],
        }),
      ),
      getNote: vi.fn().mockResolvedValue(note),
      listNotes: vi.fn().mockResolvedValue([note]),
    });
    const user = userEvent.setup();
    render(<MainDock />);
    await waitFor(() => expect(mocks.todayView).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "中文搜索" }));
    expect(screen.getByRole("region", { name: "中文混合搜索" })).toBeInTheDocument();
    await user.type(screen.getByLabelText("搜索便签、待办与截图文字"), "老王");
    await user.click(screen.getByRole("button", { name: "搜索" }));
    await waitFor(() => expect(mocks.search).toHaveBeenCalled());
    await user.click(await screen.findByRole("button", { name: /老王确认报价/ }));
    await waitFor(() => expect(mocks.getNote).toHaveBeenCalledWith("note-hit"));
    expect(await screen.findByLabelText("编辑便签正文")).toHaveValue("老王确认报价");
  });

  it("截图按钮与本地图片选择均写入当前草稿，可只保存图片不等待 OCR", async () => {
    const { mocks } = setupMocks({ captureRegion: vi.fn().mockResolvedValue("data:image/png;base64,QUJD") });
    const user = userEvent.setup();
    render(<MainDock />);
    await waitFor(() => expect(mocks.todayView).toHaveBeenCalled());
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    await user.click(screen.getByRole("button", { name: "截图" }));
    await waitFor(() => expect(mocks.addAttachmentBytes).toHaveBeenCalledTimes(1));
    const draftId = mocks.addAttachmentBytes.mock.calls[0]?.[1]?.draftId;
    expect(draftId).toBeTruthy();
    // v0.2.4 §2.1：截图旁小三角展开「区域截图 / 选择本地图片」菜单
    const clickSpy = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => undefined);
    await user.click(screen.getByRole("button", { name: "更多截图方式" }));
    await user.click(screen.getByRole("menuitem", { name: "选择本地图片" }));
    expect(clickSpy).toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
    clickSpy.mockRestore();
  });

  it("未完成便签带到今天默认关闭；开启后在今日展示往日未完成便签并标注原记录日期", async () => {
    const today = todayIso();
    const yesterday = addDays(today, -1);
    const todayNote = makeNote({ id: "n-today", day: today, body: "今天的记录", createdAt: 200 });
    const pastOpen = makeNote({ id: "n-past-open", day: yesterday, body: "昨日未完成便签", createdAt: 100 });
    const pastDone = makeNote({
      id: "n-past-done",
      day: yesterday,
      body: "昨日已完成便签",
      createdAt: 50,
      completedAt: Date.now() - 86_400_000,
    });

    // 默认关闭：不带入往日未完成便签
    setupMocks({
      listNotes: vi.fn().mockResolvedValue([todayNote, pastOpen, pastDone]),
      listDayNotes: vi.fn().mockResolvedValue([todayNote]),
      todayView: vi.fn().mockResolvedValue(makeTodayView({ today, isAfterRollover: true })),
    });
    const first = render(<MainDock />);
    await screen.findByText("今天的记录");
    expect(screen.queryByText("昨日未完成便签")).toBeNull();
    expect(screen.queryByText("昨日已完成便签")).toBeNull();
    first.unmount();

    // 开启 schedule.carry_over_notes_enabled：只带入往日未完成便签，并标注原日期，不带入昨日已完成
    setupMocks({
      getSettings: vi.fn().mockResolvedValue([
        { key: "schedule.carry_over_notes_enabled", valueJson: "true" },
      ]),
      listNotes: vi.fn().mockResolvedValue([todayNote, pastOpen, pastDone]),
      listDayNotes: vi.fn().mockResolvedValue([todayNote]),
      todayView: vi.fn().mockResolvedValue(makeTodayView({ today, isAfterRollover: true })),
    });
    render(<MainDock />);
    await screen.findByText("今天的记录");
    const carried = await screen.findByText("昨日未完成便签");
    expect(carried.closest(".note-card")?.querySelector(".carryover-tag")).not.toBeNull();
    expect(screen.queryByText("昨日已完成便签")).toBeNull();
  });
});

describe("MainDock 应用更新静默检查", () => {
  function captureAutoCheckTimer() {
    let scheduled: (() => void) | null = null;
    const originalSetTimeout = window.setTimeout.bind(window);
    const timeoutSpy = vi.spyOn(window, "setTimeout").mockImplementation(((
      handler: TimerHandler,
      timeout?: number,
      ...args: unknown[]
    ) => {
      if (timeout === 8000 && typeof handler === "function") {
        scheduled = () => {
          (handler as (...timerArgs: unknown[]) => void)(...args);
        };
        return 777777 as unknown as number;
      }
      return originalSetTimeout(handler, timeout, ...args) as unknown as number;
    }) as typeof window.setTimeout);
    return {
      timeoutSpy,
      getScheduled: () => scheduled,
    };
  }

  const availableUpdaterStatus = {
    phase: "available",
    currentVersion: "0.2.1",
    available: true,
    version: "0.2.2",
    publishedAt: "2026-12-24T08:00:00.000Z",
    notes: "合成更新说明",
    packageKind: "core",
    packageBytes: 5_347_737,
    downloadedBytes: 0,
    totalBytes: 5_347_737,
    ready: false,
    devBuild: false,
    installDirWritable: true,
    canApply: true,
    message: null,
    releaseUrl: "https://github.com/Sandyzzx/StellaJot/releases/latest",
  };

  it("开启 auto_check 时延迟 8 秒静默检查一次，发现新版在设置按钮旁显示圆点", async () => {
    const { mocks } = setupMocks({
      getSettings: vi.fn().mockResolvedValue([
        ...defaultSettings,
        ...makeSettingsMap({ "updater.auto_check": true }),
      ]),
      updaterCheck: vi.fn().mockResolvedValue(availableUpdaterStatus),
    });
    const { timeoutSpy, getScheduled } = captureAutoCheckTimer();
    try {
      render(<MainDock />);
      await waitFor(() => expect(mocks.getSettings).toHaveBeenCalled());
      await waitFor(() => expect(getScheduled()).not.toBeNull());
      expect(mocks.updaterCheck).not.toHaveBeenCalled();
      await act(async () => {
        getScheduled()?.();
      });
      await waitFor(() => expect(mocks.updaterCheck).toHaveBeenCalledTimes(1));
      expect(await screen.findByLabelText("发现新版本")).toBeInTheDocument();
      const settingsButton = screen.getByRole("button", { name: "设置" });
      expect(settingsButton).toContainElement(screen.getByLabelText("发现新版本"));
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("静默检查失败时不报错不弹窗也不显示圆点", async () => {
    const { mocks } = setupMocks({
      getSettings: vi.fn().mockResolvedValue([
        ...defaultSettings,
        ...makeSettingsMap({ "updater.auto_check": true }),
      ]),
      updaterCheck: vi.fn().mockRejectedValue(new Error("offline")),
    });
    const { timeoutSpy, getScheduled } = captureAutoCheckTimer();
    try {
      render(<MainDock />);
      await waitFor(() => expect(mocks.getSettings).toHaveBeenCalled());
      await waitFor(() => expect(getScheduled()).not.toBeNull());
      await act(async () => {
        getScheduled()?.();
      });
      await waitFor(() => expect(mocks.updaterCheck).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.queryByLabelText("发现新版本")).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("默认关闭 auto_check 时不会调度更新检查", async () => {
    const updaterCheck = vi.fn().mockResolvedValue(availableUpdaterStatus);
    const { mocks } = setupMocks({ updaterCheck });
    const { timeoutSpy, getScheduled } = captureAutoCheckTimer();
    try {
      render(<MainDock />);
      await waitFor(() => expect(mocks.getSettings).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(getScheduled()).toBeNull();
      expect(updaterCheck).not.toHaveBeenCalled();
      expect(screen.queryByLabelText("发现新版本")).toBeNull();
    } finally {
      timeoutSpy.mockRestore();
    }
  });
});
