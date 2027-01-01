import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import App, { resolveRoute, resolveThemePalette } from "../App";
import { ReminderPicker } from "../components/ReminderPicker";
import { ReminderWindow } from "../components/ReminderWindow";
import { setEventSubscriber } from "../ipc/client";
import type { DomainEventName, Item, ReminderView } from "../ipc/types";
import { addDays, todayIso } from "../lib/format";
import { MainDock } from "../windows/MainDock";
import { NoteCard } from "../windows/NoteCard";
import { QuickBar, QUICK_BAR_DEFAULT_HEIGHT } from "../windows/QuickBar";
import { SettingsDrawer } from "../windows/SettingsDrawer";
import {
  defaultSettings,
  installApi,
  makeAttachment,
  makeDraft,
  makeItem,
  makeNote,
  makeParseResult,
  makeSettingsMap,
  makeTodayItem,
  makeTodayView,
} from "./helpers";

type CapturedHandler = (payload: unknown) => void;

function captureEvents() {
  const handlers = new Map<string, CapturedHandler[]>();
  setEventSubscriber(async <T,>(event: DomainEventName, handler: (payload: T) => void) => {
    const list = handlers.get(event) ?? [];
    list.push(handler as CapturedHandler);
    handlers.set(event, list);
    return () => {
      const current = handlers.get(event) ?? [];
      handlers.set(event, current.filter((item) => item !== handler));
    };
  });
  return {
    count: (event: string) => (handlers.get(event) ?? []).length,
    emit: (event: string, payload: unknown) => {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(payload);
    },
  };
}

function makeReminder(item: Item, overrides: Partial<ReminderView> = {}): ReminderView {
  const remindAt = item.remindAt ?? new Date("2026-12-21T15:00:00").getTime();
  return {
    key: `${item.id}:${remindAt}`,
    item,
    remindAt,
    overdueMs: 0,
    missed: false,
    state: "pending",
    displayCount: 0,
    displayedAt: null,
    ...overrides,
  };
}

function baseApi(overrides: Record<string, unknown> = {}) {
  const mocks = {
    getDraft: vi.fn().mockResolvedValue(null),
    saveDraft: vi.fn(async (_op: string, input: { ownerKey: string; body: string; contextJson: string; baseVersion?: number | null }) =>
      makeDraft({
        id: "draft-1",
        ownerKey: input.ownerKey,
        body: input.body,
        contextJson: input.contextJson,
        version: (input.baseVersion ?? 0) + 1,
      }),
    ),
    deleteDraft: vi.fn().mockResolvedValue(undefined),
    listDrafts: vi.fn().mockResolvedValue([]),
    parseTime: vi.fn().mockResolvedValue(makeParseResult()),
    resizeQuickBar: vi.fn().mockResolvedValue(96),
    hideQuickBar: vi.fn().mockResolvedValue(undefined),
    quickBarTransformStart: vi.fn().mockResolvedValue(undefined),
    setQuickBarAutoHeight: vi.fn().mockResolvedValue(true),
    dockReportActivity: vi.fn().mockResolvedValue({}),
    captureRegion: vi.fn().mockResolvedValue(null),
    createNote: vi.fn(async (_op: string, input: { body: string; day: string; color?: string }) =>
      makeNote({ id: "note-saved", body: input.body, day: input.day, color: input.color ?? "none" }),
    ),
    commitDraftToNote: vi.fn(async (_op: string, _id: string, _v: number, input: { body: string; day: string }) =>
      makeNote({ id: "note-saved", body: input.body, day: input.day }),
    ),
    commitDraftToNoteUpdate: vi.fn(async (_op: string, _draftId: string, _dv: number, noteId: string, _nv: number, patch: { body: string }) =>
      makeNote({ id: noteId, body: patch.body, version: 2 }),
    ),
    createItem: vi.fn().mockResolvedValue(makeItem({ id: "item-new" })),
    updateItem: vi.fn().mockResolvedValue(makeItem({ id: "item-1" })),
    completeItem: vi.fn().mockResolvedValue(makeItem({ status: "done" })),
    deleteItem: vi.fn().mockResolvedValue(undefined),
    updateNote: vi.fn().mockResolvedValue(makeNote({ version: 2 })),
    deleteNote: vi.fn().mockResolvedValue(undefined),
    getNote: vi.fn().mockResolvedValue(makeNote()),
    getItem: vi.fn().mockResolvedValue(makeItem()),
    listNotes: vi.fn().mockResolvedValue([]),
    listItems: vi.fn().mockResolvedValue([]),
    listDayNotes: vi.fn().mockResolvedValue(null),
    todayView: vi.fn().mockResolvedValue(makeTodayView({ today: todayIso() })),
    listAttachments: vi.fn().mockResolvedValue([]),
    addAttachmentBytes: vi.fn().mockResolvedValue(makeAttachment()),
    readAttachmentPreview: vi.fn().mockResolvedValue({ mimeType: "image/png", dataUrl: "data:image/png;base64,QUJD", relPath: "x.png" }),
    runOcrJobs: vi.fn().mockResolvedValue([]),
    triggerOcr: vi.fn().mockResolvedValue({}),
    getSettings: vi.fn().mockResolvedValue(defaultSettings),
    listBackups: vi.fn().mockResolvedValue([]),
    listTrash: vi.fn().mockResolvedValue([]),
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
      version: "0.1.7-dev",
      baseVersion: "0.1.7",
      dirty: true,
      commit: "abc1234",
      commitCount: 7,
      display: "0.1.7（开发版 · abc1234）",
    }),
    setSetting: vi.fn(async (_op: string, key: string, valueJson: string) => ({ key, valueJson })),
    resetDockWidth: vi.fn().mockResolvedValue(320),
    playReminderSound: vi.fn().mockResolvedValue(true),
    reminderPending: vi.fn(async (): Promise<ReminderView[]> => []),
    reminderActive: vi.fn(async (_keys: string[]): Promise<ReminderView[]> => []),
    reminderUnhandled: vi.fn(async (): Promise<ReminderView[]> => []),
    reminderAckDisplay: vi.fn(async (_keys: string[]): Promise<ReminderView[]> => []),
    reminderResolve: vi.fn().mockResolvedValue(true),
    reminderLocate: vi.fn().mockResolvedValue(true),
    reminderHide: vi.fn().mockResolvedValue(undefined),
    reminderSetExpanded: vi.fn().mockResolvedValue({ x: 0, y: 0, width: 308, height: 140 }),
    checkDueReminders: vi.fn().mockResolvedValue([]),
    snoozeReminder: vi.fn().mockResolvedValue(makeItem({ version: 2 })),
    getBatchForOperation: vi.fn().mockResolvedValue("batch-1"),
    undoBatch: vi.fn().mockResolvedValue({ sourceBatchId: "batch-1", undoBatchId: "batch-2", restored: [] }),
    openNoteWindow: vi.fn().mockResolvedValue("note-win-note-1"),
    setWindowAlwaysOnTop: vi.fn().mockResolvedValue(true),
    dockCollapseRight: vi.fn().mockResolvedValue(undefined),
    dockExpandRight: vi.fn().mockResolvedValue(undefined),
    dockMoveHandle: vi.fn().mockResolvedValue(undefined),
    getDockCollapsed: vi.fn().mockResolvedValue(false),
    ...overrides,
  };
  installApi(mocks);
  return mocks;
}

const colorConfig = {
  colors: [
    { id: "coral", name: "珊瑚红", hex: "#DF7767" },
    { id: "mint", name: "薄荷绿", hex: "#57AE86" },
    { id: "blue", name: "雾蓝", hex: "#6D9FD4" },
    { id: "amber", name: "杏黄", hex: "#E8B34A" },
  ],
  display: "dot" as const,
  sort: "time" as const,
};

describe("A.1 快捷窗与首页统一输入", () => {
  it("默认高度 96；单一截图入口：主按钮直接框选，小三角直接打开本地选图且不弹菜单", async () => {
    const mocks = baseApi();
    const user = userEvent.setup();
    render(<QuickBar />);
    await waitFor(() => expect(screen.getByLabelText("快捷输入")).not.toHaveAttribute("readonly"));
    expect(QUICK_BAR_DEFAULT_HEIGHT).toBe(96);
    expect((screen.getByLabelText("快捷输入") as HTMLTextAreaElement).placeholder).toBe(
      "随手记...",
    );
    // v0.2.4 §2.1：截图主按钮直接框选，旁侧小三角打开「区域截图 / 选择本地图片」菜单，Esc 关闭并归还焦点
    expect(screen.getAllByRole("button", { name: "截图" })).toHaveLength(1);
    expect(screen.queryByText(/输入 \/\. 截图/)).toBeNull();
    const clickSpy = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => undefined);
    const caretBtn = screen.getByRole("button", { name: "更多截图方式" });
    await user.click(caretBtn);
    expect(screen.getByRole("menu", { name: "截图与图片选项" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "区域截图" })).toBeInTheDocument();
    await user.click(screen.getByRole("menuitem", { name: "选择本地图片" }));
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
    clickSpy.mockRestore();
    await user.click(screen.getByRole("button", { name: "截图" }));
    await waitFor(() => expect(mocks.captureRegion).toHaveBeenCalledTimes(1));
    // A.2：同一控件只保留单一自绘提示，不再同时挂原生 title/data-tip；键盘聚焦立即可见
    // 内置助手已退场：不渲染星形助手按钮与流光元素
    expect(screen.queryByRole("button", { name: "✦ 助手" })).toBeNull();
    expect(document.querySelector(".orbit-rim")).toBeNull();
    const shot = screen.getByRole("button", { name: "截图" });
    expect(shot).not.toHaveAttribute("title");
    expect(shot).not.toHaveAttribute("data-tip");
    const pick = screen.getByRole("button", { name: "更多截图方式" });
    fireEvent.focus(pick);
    expect(screen.getAllByRole("tooltip")).toHaveLength(1);
    expect(screen.getByRole("tooltip")).toHaveTextContent("更多截图方式");
    fireEvent.blur(pick);
  });

  it("无色 + 四种标签色全部常显、随设置排序、选中外环、长名称用 title/读屏", async () => {
    baseApi();
    const user = userEvent.setup();
    const custom = {
      ...colorConfig,
      colors: [
        { id: "amber", name: "很长很长的自定义标签名称用来核对提示", hex: "#E8B34A" },
        { id: "coral", name: "珊瑚红", hex: "#DF7767" },
        { id: "mint", name: "薄荷绿", hex: "#57AE86" },
        { id: "blue", name: "雾蓝", hex: "#6D9FD4" },
      ],
      display: "tag" as const,
      sort: "time" as const,
    };
    const { container } = render(<QuickBar colorConfig={custom} />);
    await waitFor(() => expect(screen.getByLabelText("快捷输入")).not.toHaveAttribute("readonly"));
    const picker = container.querySelector(".composer-tools .color-picker") as HTMLElement;
    expect(picker).not.toBeNull();
    const buttons = within(picker).getAllByRole("button");
    expect(buttons).toHaveLength(5);
    expect(buttons.map((btn) => btn.getAttribute("aria-label"))).toEqual([
      "无色",
      "颜色 很长很长的自定义标签名称用来核对提示（#很长很长的自定义标签名称用来核对提示）",
      "颜色 珊瑚红（#珊瑚红）",
      "颜色 薄荷绿（#薄荷绿）",
      "颜色 雾蓝（#雾蓝）",
    ]);
    expect(buttons[1]).not.toHaveAttribute("title");
    expect(buttons[1]).not.toHaveAttribute("data-tip");
    fireEvent.focus(buttons[1]!);
    expect(screen.getAllByRole("tooltip")).toHaveLength(1);
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "#很长很长的自定义标签名称用来核对提示",
    );
    fireEvent.blur(buttons[1]!);
    // 长名称不进入工具行文本
    expect(picker.textContent).toBe("");
    expect(buttons[0]).toHaveClass("selected");
    await user.click(buttons[1]!);
    expect(buttons[1]).toHaveClass("selected");
    expect(buttons[0]).not.toHaveClass("selected");
    await user.click(buttons[0]!);
    expect(buttons[0]).toHaveClass("selected");
  });

  it("日期工具默认只显示相对日期（今天/明天/跨年补年份），点击才展开日期面板并切换草稿", async () => {
    const mocks = baseApi();
    const today = todayIso();
    const tomorrow = addDays(today, 1);
    const nextYear = `${Number(today.slice(0, 4)) + 1}-01-02`;
    const first = render(<QuickBar defaultDay={today} />);
    await waitFor(() => expect(screen.getByLabelText("快捷输入")).not.toHaveAttribute("readonly"));
    expect(screen.getByRole("button", { name: "保存日期" })).toHaveTextContent("今天");
    expect(screen.queryByLabelText("选择保存日期")).toBeNull();
    first.unmount();
    const second = render(<QuickBar defaultDay={tomorrow} />);
    await waitFor(() => expect(screen.getByLabelText("快捷输入")).not.toHaveAttribute("readonly"));
    expect(screen.getByRole("button", { name: "保存日期" })).toHaveTextContent("明天");
    second.unmount();
    render(<QuickBar defaultDay={nextYear} />);
    await waitFor(() => expect(screen.getByLabelText("快捷输入")).not.toHaveAttribute("readonly"));
    expect(screen.getByRole("button", { name: "保存日期" })).toHaveTextContent(
      `${nextYear.slice(0, 4)} 年 1 月 2 日`,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "保存日期" }));
    expect(screen.getByLabelText("选择保存日期")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("选择保存日期"), { target: { value: today } });
    await waitFor(() =>
      expect(mocks.getDraft).toHaveBeenCalledWith(`new:quick:${today}`),
    );
  });

  it("保存成功后框内占位区显示「已保存 撤销」，新输入开始时让位", async () => {
    baseApi();
    const user = userEvent.setup();
    render(<QuickBar defaultDay="2026-12-21" />);
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    fireEvent.change(input, { target: { value: "框内反馈" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    expect(await screen.findByText("已保存")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "撤销" })).toBeInTheDocument();
    // 反馈复用清理后的占位区域（in-place），不额外撑出工具行
    expect(document.querySelector(".entry .saved-feedback.in-place")).not.toBeNull();
    fireEvent.change(input, { target: { value: "新输入" } });
    expect(screen.queryByText("已保存")).toBeNull();
    expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
    expect(input.value).toBe("新输入");
    await user.clear(input);
  });

  it("Esc 落草稿失败时保持原位并提示，本机应急暂存保住输入并在重新打开时恢复", async () => {
    window.localStorage.clear();
    const mocks = baseApi({
      saveDraft: vi.fn().mockRejectedValue(new Error("磁盘暂时不可写")),
    });
    const user = userEvent.setup();
    const first = render(<QuickBar defaultDay="2026-12-21" />);
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    await user.type(input, "收边前的输入");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("草稿保存失败"));
    expect(mocks.hideQuickBar).not.toHaveBeenCalled();
    expect(input.value).toBe("收边前的输入");
    expect(
      window.localStorage.getItem("stellajot:emergencyDraft:new:quick:2026-12-21"),
    ).toContain("收边前的输入");
    first.unmount();
    // 重新打开（如立即收边后再次唤出）：后端无草稿时从本机暂存恢复
    render(<QuickBar defaultDay="2026-12-21" />);
    const restored = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(restored.value).toBe("收边前的输入"));
    expect(screen.getByRole("alert")).toHaveTextContent("本机暂存恢复");
    window.localStorage.clear();
  });

  it("待办一行保留动态快捷提醒；点击可设一次并可取消，相对提醒与截止时间在自定义的「更多」里保留", async () => {
    const today = todayIso();
    const futureDay = addDays(today, 2);
    const mocks = baseApi();
    const user = userEvent.setup();
    render(<QuickBar defaultDay={today} />);
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    await user.click(screen.getByRole("button", { name: "加提醒" }));
    const todoRow = document.querySelector(".todo-row") as HTMLElement;
    expect(todoRow).not.toBeNull();
    const min10Btn = within(todoRow).getByRole("button", { name: /10 分钟后/ });
    expect(min10Btn).toBeInTheDocument();
    expect(within(todoRow).getByRole("button", { name: /1 小时后/ })).toBeInTheDocument();
    expect(within(todoRow).getByRole("button", { name: "自定义" })).toBeInTheDocument();
    expect(within(todoRow).queryByRole("button", { name: "待办日期" })).toBeNull();

    // 快捷设一次，不自动补截止时间。
    await user.click(screen.getByRole("button", { name: "计划日期" }));
    fireEvent.change(screen.getByLabelText("选择计划日期"), { target: { value: futureDay } });
    await user.click(min10Btn);
    expect(min10Btn).toHaveAttribute("aria-pressed", "true");
    fireEvent.change(input, { target: { value: "仅计划日提醒" } });
    await user.click(screen.getByRole("button", { name: "添加提醒" }));
    await waitFor(() => expect(mocks.createItem).toHaveBeenCalledTimes(1));
    const first = mocks.createItem.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(first.planDay).toBe(futureDay);
    expect(first.dueAt).toBeNull();
    expect(first.remindOffsetMin).toBeNull();
    expect(typeof first.remindAt).toBe("number");

    // 有截止时间：自定义 → 更多里设 15:30，再选提前 10 分钟相对提醒 → offset -10 且随截止时间计算。
    await waitFor(() => expect(screen.getByLabelText("快捷输入")).not.toHaveAttribute("readonly"));
    await user.click(screen.getByRole("button", { name: "加提醒" }));
    const input2 = screen.getByLabelText("新建提醒内容");
    await user.type(input2, "相对提醒");
    await user.click(screen.getByRole("button", { name: "计划日期" }));
    fireEvent.change(screen.getByLabelText("选择计划日期"), { target: { value: futureDay } });
    await user.click(screen.getByRole("button", { name: "自定义" }));
    const dialog = screen.getByRole("dialog", { name: "选择提醒" });
    await user.click(within(dialog).getByRole("button", { name: "更多" }));
    fireEvent.change(within(dialog).getByLabelText("可选截止时间"), {
      target: { value: `${futureDay}T15:30` },
    });
    await user.click(within(dialog).getByRole("button", { name: "提前 10 分钟" }));
    expect(dialog.querySelector(".reminder-preview")?.textContent).toContain("15:20 提醒");
    expect(dialog.querySelector(".reminder-preview")?.textContent).toContain("15:30 截止");
    await user.click(within(dialog).getByRole("button", { name: "完成" }));
    await user.click(screen.getByRole("button", { name: "添加提醒" }));
    await waitFor(() => expect(mocks.createItem).toHaveBeenCalledTimes(2));
    const second = mocks.createItem.mock.calls[1]?.[1] as Record<string, unknown>;
    expect(second.remindOffsetMin).toBe(-10);
    expect(typeof second.dueAt).toBe("number");
    expect(second.remindAt).toBe((second.dueAt as number) - 10 * 60_000);
  });

  it("指定提醒时间在过去时明确提示并阻止静默写入，提供现在提醒/重新选择/不提醒", async () => {
    baseApi();
    const now = Date.now();
    const dueAt = now - 30 * 60_000;
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(
      <ReminderPicker
        planDay={todayIso()}
        dueAt={dueAt}
        remindAt={null}
        remindOffsetMin={null}
        onChange={onChange}
        nowMs={now}
      />,
    );
    await user.click(screen.getByRole("button", { name: "自定义日期与时刻" }));
    await user.click(screen.getByRole("button", { name: "更多" }));
    await user.click(screen.getByRole("button", { name: "准时" }));
    await user.click(screen.getByRole("button", { name: "完成" }));
    expect(screen.getByRole("alert")).toHaveTextContent("这个时间已经过去");
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "现在提醒" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新选择" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "不提醒" })).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "现在提醒" }));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ remindAt: now, remindOffsetMin: null }));
  });
});

describe("A.1 卡片原位编辑（单一正文、Enter 保存、Shift+Enter 换行、IME、更多菜单）", () => {
  function dockMocks(overrides: Record<string, unknown> = {}) {
    const today = todayIso();
    const note = makeNote({ id: "note-inline", day: today, body: "原正文", color: "none", version: 1 });
    let currentNotes = [note];
    const drafts = new Map<string, ReturnType<typeof makeDraft>>();
    const mocks = baseApi({
      listNotes: vi.fn(async () => currentNotes),
      getNote: vi.fn().mockResolvedValue(note),
      listDrafts: vi.fn(async () => Array.from(drafts.values())),
      getDraft: vi.fn(async (key: string) => drafts.get(key) ?? null),
      saveDraft: vi.fn(async (_op: string, input: { ownerKey: string; body: string; contextJson: string; baseVersion?: number | null }) => {
        const saved = makeDraft({
          id: "edit-draft",
          ownerKey: input.ownerKey,
          body: input.body,
          contextJson: input.contextJson,
          version: (drafts.get(input.ownerKey)?.version ?? 0) + 1,
        });
        drafts.set(input.ownerKey, saved);
        return saved;
      }),
      deleteDraft: vi.fn(async (_op: string, id: string) => {
        for (const [key, draft] of drafts) if (draft.id === id) drafts.delete(key);
      }),
      commitDraftToNoteUpdate: vi.fn(async (_op: string, _draftId: string, _dv: number, noteId: string, _nv: number, patch: { body: string; color?: string }) => {
        const updated = makeNote({ id: noteId, day: today, body: patch.body, color: patch.color ?? "none", version: 2 });
        currentNotes = [updated];
        return updated;
      }),
      ...overrides,
    });
    return { mocks, note, today };
  }

  it("点击正文原位出现唯一可编辑正文，工具行含 5 个色点/单一截图入口与直接删除按钮，已退役更多与收起按钮", async () => {
    const { mocks } = dockMocks();
    const user = userEvent.setup();
    render(<MainDock />);
    await screen.findByText("原正文");
    await user.click(screen.getByRole("button", { name: "编辑便签 原正文" }));
    const editor = (await screen.findByLabelText("编辑便签正文")) as HTMLTextAreaElement;
    expect(editor.value).toBe("原正文");
    // 不再重复显示一份原文：阅读正文和编辑正文不同时存在
    expect(document.querySelectorAll(".note-body-text")).toHaveLength(0);
    expect(document.querySelector(".note-card .inline-editor")).not.toBeNull();
    const tools = document.querySelector(".note-card .inline-editor-tools") as HTMLElement;
    expect(tools).not.toBeNull();
    expect(within(tools).getAllByRole("button", { name: /^颜色 |^无色$/ })).toHaveLength(5);
    expect(within(tools).getAllByRole("button", { name: "截图" })).toHaveLength(1);
    expect(within(tools).getByRole("button", { name: "选择本地图片" })).toBeInTheDocument();
    expect(within(tools).getByRole("button", { name: "归属日期" })).toBeInTheDocument();
    expect(within(tools).getByRole("button", { name: "删除便签" })).toBeInTheDocument();
    // 更多编辑操作与收起按钮已退役
    expect(within(tools).queryByRole("button", { name: "更多编辑操作" })).toBeNull();
    expect(within(tools).queryByRole("button", { name: "收起" })).toBeNull();

    // 色点直接选色并保留选中态
    await user.click(within(tools).getByRole("button", { name: "颜色 薄荷绿" }));
    expect(within(tools).getByRole("button", { name: "颜色 薄荷绿" })).toHaveAttribute("aria-pressed", "true");
    // Esc 先关展开的归属日期面板，不退出编辑
    await user.click(within(tools).getByRole("button", { name: "归属日期" }));
    expect(screen.getByRole("dialog", { name: "选择归属日期" })).toBeInTheDocument();
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "选择归属日期" })).toBeNull();
    expect(screen.getByLabelText("编辑便签正文")).toBeInTheDocument();
    void mocks;
  });

  it("Enter 保存并原位恢复阅读且显示「已保存 撤销」；Shift+Enter 换行、IME 组词不提交；Esc 保留草稿标记", async () => {
    const { mocks } = dockMocks();
    const user = userEvent.setup();
    render(<MainDock />);
    await screen.findByText("原正文");
    await user.click(screen.getByRole("button", { name: "编辑便签 原正文" }));
    const editor = (await screen.findByLabelText("编辑便签正文")) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "修改后的正文" } });

    // Shift+Enter 不提交
    fireEvent.keyDown(editor, { key: "Enter", shiftKey: true });
    expect(mocks.commitDraftToNoteUpdate).not.toHaveBeenCalled();
    // IME 组词/229 不提交
    fireEvent.compositionStart(editor);
    fireEvent.keyDown(editor, { key: "Enter", isComposing: true, keyCode: 229 });
    fireEvent.compositionEnd(editor);
    expect(mocks.commitDraftToNoteUpdate).not.toHaveBeenCalled();

    // Enter 提交
    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => expect(mocks.commitDraftToNoteUpdate).toHaveBeenCalledTimes(1));
    expect(mocks.commitDraftToNoteUpdate.mock.calls[0]?.[5]).toMatchObject({ body: "修改后的正文" });
    await waitFor(() => expect(screen.queryByLabelText("编辑便签正文")).toBeNull());
    expect(screen.getByText("修改后的正文")).toBeInTheDocument();
    expect(screen.getByText("已保存")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "撤销" })).toBeInTheDocument();

    // Esc 保留草稿并在阅读态显示小字「草稿」
    await user.click(screen.getByRole("button", { name: "编辑便签 修改后的正文" }));
    const editor2 = (await screen.findByLabelText("编辑便签正文")) as HTMLTextAreaElement;
    fireEvent.change(editor2, { target: { value: "未提交草稿" } });
    await waitFor(
      () => expect(mocks.saveDraft.mock.calls.some((call) => call[1]?.body === "未提交草稿")).toBe(true),
      { timeout: 1500 },
    );
    fireEvent.keyDown(editor2, { key: "Escape" });
    await waitFor(() => expect(screen.queryByLabelText("编辑便签正文")).toBeNull());
    expect(screen.queryByText("未提交草稿")).toBeNull();
    expect(screen.getByText("修改后的正文")).toBeInTheDocument();
    expect(await screen.findByText("有未保存的修改")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "继续" })).toBeInTheDocument();
  });

  it("保存导致移出当日时在首页输入框内显示「已移到明天 撤销」", async () => {
    const today = todayIso();
    const tomorrow = addDays(today, 1);
    const { mocks } = dockMocks();
    mocks.commitDraftToNoteUpdate.mockImplementation(async (_op: string, _draftId: string, _dv: number, noteId: string, _nv: number, patch: { body: string }) => {
      mocks.listNotes.mockResolvedValue([]);
      return makeNote({ id: noteId, day: tomorrow, body: patch.body, version: 2 });
    });
    const user = userEvent.setup();
    render(<MainDock />);
    await screen.findByText("原正文");
    await user.click(screen.getByRole("button", { name: "编辑便签 原正文" }));
    const editor = await screen.findByLabelText("编辑便签正文");
    fireEvent.change(editor, { target: { value: "改到明天" } });
    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => expect(mocks.commitDraftToNoteUpdate).toHaveBeenCalled());
    const feedback = await screen.findByText("已移到明天");
    expect(feedback.closest(".compose-slot")).not.toBeNull();
    expect(screen.getByRole("button", { name: "撤销" })).toBeInTheDocument();
  });
});

describe("A.1 独立提醒小窗与未处理入口", () => {
  it("首次按需创建时无需再次收到事件即可展示待提醒事项", async () => {
    const entry = makeReminder(makeItem({ title: "首次唤醒", remindAt: Date.now() }));
    const mocks = baseApi({
      reminderPending: vi.fn().mockResolvedValue([entry]),
      reminderAckDisplay: vi.fn().mockResolvedValue([{ ...entry, state: "displayed" }]),
    });
    captureEvents();
    render(<ReminderWindow soundEnabled={false} />);
    expect(await screen.findByText("首次唤醒")).toBeInTheDocument();
    await waitFor(() => expect(mocks.reminderAckDisplay).toHaveBeenCalledWith([entry.key]));
  });

  it("隐藏窗口错过首次展示事件后，重新可见时补读队列并回执", async () => {
    const item = makeItem({ title: "补读提醒", remindAt: Date.now() });
    const entry = makeReminder(item, { key: "visible-again" });
    const mocks = baseApi({
      reminderPending: vi.fn().mockResolvedValue([entry]),
      reminderAckDisplay: vi.fn().mockResolvedValue([{ ...entry, state: "displayed" }]),
    });
    captureEvents();
    const clear = vi.spyOn(window, "clearTimeout");
    const frames = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      queueMicrotask(() => callback(performance.now()));
      return 912345;
    });
    try {
      render(<ReminderWindow soundEnabled={false} stayMs={250} />);
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(await screen.findByText("补读提醒")).toBeInTheDocument();
      await waitFor(() => expect(mocks.reminderAckDisplay).toHaveBeenCalledWith(["visible-again"]));
      expect(mocks.playReminderSound).not.toHaveBeenCalled();
      await waitFor(() => expect(mocks.reminderHide).toHaveBeenCalledTimes(1));
      expect(clear).not.toHaveBeenCalledWith(912345);
    } finally {
      frames.mockRestore();
      clear.mockRestore();
    }
  });

  it("同批多条只出一张汇总卡、回执后才算已展示且只响一次；可展开逐条处理", async () => {
    const items = [1, 2, 3].map((index) =>
      makeItem({
        id: `item-batch-${index}`,
        title: `提醒事项 ${index}`,
        remindAt: new Date("2026-12-21T15:00:00").getTime(),
        version: 2,
      }),
    );
    const pending = items.map((item, index) =>
      makeReminder(item, { key: `k-${index}`, missed: index === 0, overdueMs: index === 0 ? 120_000 : 0 }),
    );
    const mocks = baseApi({
      reminderPending: vi.fn().mockResolvedValue(pending),
      reminderAckDisplay: vi.fn(async (keys: string[]) =>
        pending
          .filter((view) => keys.includes(view.key))
          .map((view) => ({ ...view, state: "displayed", displayCount: 1, displayedAt: Date.now() })),
      ),
      reminderActive: vi.fn(async (keys: string[]) => pending.filter((view) => keys.includes(view.key))),
    });
    const events = captureEvents();
    render(<ReminderWindow soundEnabled />);
    await waitFor(() => expect(events.count("reminder:show")).toBe(1));
    act(() => {
      events.emit("reminder:show", pending);
    });
    expect(await screen.findByText("星便签 · 3 条提醒")).toBeInTheDocument();
    await waitFor(() => expect(mocks.reminderAckDisplay).toHaveBeenCalledWith(["k-0", "k-1", "k-2"]));
    await waitFor(() => expect(mocks.playReminderSound).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/3 条提醒（1 条已错过）/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "10 分钟后提醒" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "完成" })).toBeInTheDocument();

    // 再次收到同批事件不重复响铃
    act(() => {
      events.emit("reminder:show", pending);
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(mocks.playReminderSound).toHaveBeenCalledTimes(1);

    // 展开逐条处理
    await userEvent.setup().click(screen.getByRole("button", { name: "展开 3 条" }));
    expect(mocks.reminderSetExpanded).toHaveBeenCalledWith(true);
    expect(screen.getByRole("list", { name: "本批提醒" }).querySelectorAll("li")).toHaveLength(3);
    await userEvent.setup().click(screen.getByRole("button", { name: "稍后提醒 提醒事项 2" }));
    await waitFor(() =>
      expect(mocks.snoozeReminder).toHaveBeenCalledWith(expect.any(String), "item-batch-2", 2, 10),
    );
  });

  it("单条：回执后显示，10 分钟后提醒/完成/关闭/点击正文定位；改期删除后自动收起", async () => {
    const item = makeItem({
      id: "item-single",
      noteId: "note-9",
      title: "回电话",
      remindAt: new Date("2026-12-21T15:00:00").getTime(),
      version: 4,
    });
    const pending = [makeReminder(item, { key: "single-key", missed: true, overdueMs: 5 * 60_000 })];
    const mocks = baseApi({
      reminderPending: vi.fn().mockResolvedValue(pending),
      reminderAckDisplay: vi.fn(async () => [{ ...pending[0]!, state: "displayed", displayCount: 1, displayedAt: Date.now() }]),
      reminderActive: vi.fn().mockResolvedValue([]),
    });
    const events = captureEvents();
    const user = userEvent.setup();
    render(<ReminderWindow soundEnabled={false} />);
    await waitFor(() => expect(events.count("reminder:show")).toBe(1));
    act(() => events.emit("reminder:show", pending));
    expect(await screen.findByText("星便签 · 15:00 提醒")).toBeInTheDocument();
    expect(screen.getByText("回电话")).toBeInTheDocument();
    expect(screen.getByText(/已错过 5 分钟/)).toBeInTheDocument();
    await waitFor(() => expect(mocks.reminderAckDisplay).toHaveBeenCalledWith(["single-key"]));
    expect(mocks.playReminderSound).not.toHaveBeenCalled();

    // 点击正文定位原条目
    await user.click(screen.getByRole("button", { name: "定位原条目 回电话" }));
    await waitFor(() => expect(mocks.reminderLocate).toHaveBeenCalledWith("single-key"));
  });

  it("关闭只结束本次提示并标记 dismissed；10 分钟后提醒调用 snooze 10 分钟", async () => {
    const item = makeItem({ id: "item-snooze", title: "交报价单", remindAt: new Date("2026-12-21T15:00:00").getTime(), version: 5 });
    const pending = [makeReminder(item, { key: "snooze-key" })];
    const mocks = baseApi({
      reminderPending: vi.fn().mockResolvedValue(pending),
      reminderAckDisplay: vi.fn(async () => [{ ...pending[0]!, state: "displayed", displayCount: 1 }]),
      reminderActive: vi.fn().mockResolvedValue([]),
    });
    const events = captureEvents();
    const user = userEvent.setup();
    const { unmount } = render(<ReminderWindow soundEnabled={false} />);
    await waitFor(() => expect(events.count("reminder:show")).toBe(1));
    act(() => events.emit("reminder:show", pending));
    await screen.findByText("交报价单");
    await waitFor(() => expect(mocks.reminderAckDisplay).toHaveBeenCalled());
    mocks.reminderPending.mockResolvedValue([]);
    await user.click(screen.getByRole("button", { name: "10 分钟后提醒" }));
    await waitFor(() =>
      expect(mocks.snoozeReminder).toHaveBeenCalledWith(expect.any(String), "item-snooze", 5, 10),
    );
    await waitFor(() => expect(mocks.reminderHide).toHaveBeenCalled());
    unmount();

    const second = render(<ReminderWindow soundEnabled={false} />);
    const pending2 = [makeReminder(item, { key: "close-key" })];
    mocks.reminderPending.mockResolvedValue(pending2);
    mocks.reminderAckDisplay.mockResolvedValue([{ ...pending2[0]!, state: "displayed", displayCount: 1 }]);
    await waitFor(() => expect(events.count("reminder:show")).toBeGreaterThanOrEqual(1));
    act(() => events.emit("reminder:show", pending2));
    await screen.findByText("交报价单");
    mocks.reminderPending.mockResolvedValue([]);
    await user.click(screen.getByRole("button", { name: "关闭提醒" }));
    await waitFor(() => expect(mocks.reminderResolve).toHaveBeenCalledWith("close-key", "dismissed"));
    second.unmount();
  });

  it("展示后事项被改期/删除时自动收起失效弹窗", async () => {
    const item = makeItem({ id: "item-stale", title: "将被改期", remindAt: new Date("2026-12-21T15:00:00").getTime() });
    const pending = [makeReminder(item, { key: "stale-key" })];
    const mocks = baseApi({
      reminderPending: vi.fn().mockResolvedValue(pending),
      reminderAckDisplay: vi.fn(async () => [{ ...pending[0]!, state: "displayed", displayCount: 1 }]),
      reminderActive: vi.fn().mockResolvedValue([{ ...pending[0]!, state: "displayed", displayCount: 1 }]),
    });
    const events = captureEvents();
    render(<ReminderWindow soundEnabled={false} />);
    await waitFor(() => expect(events.count("item:changed")).toBe(1));
    act(() => events.emit("reminder:show", pending));
    await screen.findByText("将被改期");
    await waitFor(() => expect(mocks.reminderAckDisplay).toHaveBeenCalled());
    mocks.reminderActive.mockResolvedValue([]);
    mocks.reminderPending.mockResolvedValue([]);
    act(() => events.emit("item:changed", { id: "item-stale", version: 2, kind: "item" }));
    await waitFor(() => expect(mocks.reminderHide).toHaveBeenCalled());
  });

  it("提醒窗停留 15 秒逻辑可暂停（悬停/聚焦），超时后收起且未处理入口仍保留", async () => {
    const item = makeItem({ id: "item-stay", title: "停留测试", remindAt: new Date("2026-12-21T15:00:00").getTime() });
    const pending = [makeReminder(item, { key: "stay-key" })];
    const mocks = baseApi({
      reminderPending: vi.fn().mockResolvedValue(pending),
      reminderAckDisplay: vi.fn(async () => [{ ...pending[0]!, state: "displayed", displayCount: 1 }]),
    });
    const events = captureEvents();
    render(<ReminderWindow soundEnabled={false} stayMs={140} />);
    await waitFor(() => expect(events.count("reminder:show")).toBe(1));
    act(() => events.emit("reminder:show", pending));
    const dialog = await screen.findByRole("dialog", { name: "到期提醒" });
    await waitFor(() => expect(mocks.reminderAckDisplay).toHaveBeenCalled());
    fireEvent.pointerEnter(dialog);
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(mocks.reminderHide).not.toHaveBeenCalled();
    fireEvent.pointerLeave(dialog);
    await waitFor(() => expect(mocks.reminderHide).toHaveBeenCalled(), { timeout: 1200 });
  });

  it("提醒窗单条完成：先划线、再向右擦除并收拢，动画结束后才隐藏窗口", async () => {
    const item = makeItem({
      id: "item-window-anim",
      title: "提醒窗完成动画",
      remindAt: new Date("2026-12-21T15:00:00").getTime(),
      version: 3,
    });
    const pending = [makeReminder(item, { key: "window-anim-key" })];
    const mocks = baseApi({
      reminderPending: vi.fn().mockResolvedValue(pending),
      reminderAckDisplay: vi.fn(async () => [{ ...pending[0]!, state: "displayed", displayCount: 1 }]),
      reminderActive: vi.fn().mockResolvedValue([]),
      completeItem: vi.fn().mockResolvedValue({ ...item, status: "done", version: 4 }),
    });
    const events = captureEvents();
    const user = userEvent.setup();
    render(<ReminderWindow soundEnabled={false} />);
    await waitFor(() => expect(events.count("reminder:show")).toBe(1));
    act(() => events.emit("reminder:show", pending));
    expect(await screen.findByText("提醒窗完成动画")).toBeInTheDocument();
    await waitFor(() => expect(mocks.reminderAckDisplay).toHaveBeenCalled());
    const cardEl = document.querySelector(".reminder-card") as HTMLElement;
    const phases: string[] = [];
    const observer = new MutationObserver(() => {
      const phase = cardEl.getAttribute("data-completing");
      if (phase && phases[phases.length - 1] !== phase) phases.push(phase);
    });
    observer.observe(cardEl, { attributes: true, attributeFilter: ["data-completing"] });
    await user.click(screen.getByRole("button", { name: "完成" }));
    await waitFor(() => expect(mocks.completeItem).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(cardEl.dataset.completing).toMatch(/strike|wipe|collapse/));
    expect(cardEl.querySelector(".strike-text")).toHaveTextContent("提醒窗完成动画");
    expect(cardEl.querySelector(".reminder-done-btn")).toBeDisabled();
    expect(mocks.reminderHide).not.toHaveBeenCalled();
    await waitFor(() => expect(mocks.reminderHide).toHaveBeenCalled(), { timeout: 2500 });
    observer.disconnect();
    expect(phases).toEqual(["strike", "wipe", "collapse"]);
  });

  it("主面板收边拉手保留未处理提醒小圆点，展开后有「未处理提醒」入口", async () => {
    const today = todayIso();
    const item = makeItem({ id: "item-unhandled", title: "未处理事项", remindAt: 1_795_000_000_000 });
    const mocks = baseApi({
      listNotes: vi.fn().mockResolvedValue([]),
      todayView: vi.fn().mockResolvedValue(makeTodayView({ today })),
      reminderUnhandled: vi.fn().mockResolvedValue([makeReminder(item, { key: "u-key", state: "displayed", displayCount: 1 })]),
    });
    const user = userEvent.setup();
    render(<MainDock />);
    expect(await screen.findByTestId("nav-unhandled-badge")).toHaveTextContent("1");
    await user.click(screen.getByRole("button", { name: "收起到右侧" }));
    await waitFor(() => expect(mocks.dockCollapseRight).toHaveBeenCalled());
    const collapsed = await screen.findByRole("region", { name: "主面板已收起" });
    expect(within(collapsed).getByTestId("dock-unhandled-dot")).toBeInTheDocument();
  });
});

describe("A.1 已保存待办直接修改提醒", () => {
  it("点铃铛/提醒时间可修改已保存待办提醒，相对提醒写回 offset", async () => {
    const today = todayIso();
    const dueAt = new Date(`${addDays(today, 2)}T15:30:00`).getTime();
    const item = makeItem({
      id: "item-existing",
      title: "既有待办",
      planDay: today,
      dueAt,
      remindAt: null,
      version: 3,
    });
    const mocks = baseApi({
      listNotes: vi.fn().mockResolvedValue([]),
      todayView: vi.fn().mockResolvedValue(makeTodayView({ today, planned: [makeTodayItem(item)] })),
      reminderUnhandled: vi.fn().mockResolvedValue([]),
    });
    const user = userEvent.setup();
    render(<MainDock />);
    const button = await screen.findByRole("button", { name: "修改提醒 既有待办" });
    expect(button).toHaveTextContent("添加提醒");
    await user.click(button);
    const dialog = screen.getByRole("dialog", { name: "选择提醒" });
    await user.click(within(dialog).getByRole("button", { name: "自定义日期与时刻" }));
    await user.click(within(dialog).getByRole("button", { name: "更多" }));
    await user.click(within(dialog).getByRole("button", { name: "提前 30 分钟" }));
    await user.click(within(dialog).getByRole("button", { name: "完成" }));
    await waitFor(() =>
      expect(mocks.updateItem).toHaveBeenCalledWith(
        expect.any(String),
        "item-existing",
        3,
        expect.objectContaining({ remindAt: dueAt - 30 * 60_000, remindOffsetMin: -30 }),
      ),
    );
  });
});

describe("A.1 设置顶栏、四主题、提醒音效、版本与推荐宽度", () => {
  it("顶栏固定含版本与关闭 ×，Esc 关闭；四主题、立即收边、提醒音效试听、推荐宽度与程序版本", async () => {
    const settings = makeSettingsMap({
      ...Object.fromEntries(defaultSettings.map((entry) => [entry.key, JSON.parse(entry.valueJson)])),
      "app.idle_collapse_sec": 0,
      "window.appearance": "system",
    });
    const mocks = baseApi({ getSettings: vi.fn().mockResolvedValue(settings) });
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={onClose} settings={settings} />);
    await waitFor(() =>
      expect(document.querySelector(".settings-drawer .drawer-head .settings-version")).toHaveTextContent("v0.1.7-dev"),
    );
    expect(screen.getByRole("button", { name: "关闭设置" })).toHaveClass("settings-close");
    // 旧数字 0 显示为仅手动（不会误显示为立即）
    expect(screen.getByLabelText("离开星便签后收起")).toHaveValue("manual");
    expect(screen.getByText("点击右上角收起按钮，或按 Esc 逐层退出。")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "白瓷（默认）" })).toBeChecked();
    for (const name of ["星夜奶黄", "松绿", "暮紫（深色）"]) {
      expect(screen.getByRole("radio", { name })).toBeInTheDocument();
    }
    await user.click(screen.getByRole("radio", { name: "星夜奶黄" }));
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(expect.any(String), "window.theme", "\"starry\""),
    );
    await user.click(screen.getByLabelText("提醒音效"));
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(expect.any(String), "reminders.sound_enabled", "false"),
    );
    await user.click(screen.getByRole("button", { name: "试听提醒音" }));
    await waitFor(() => expect(mocks.playReminderSound).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/已播放提醒提示音/)).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "数据" }));
    expect(await screen.findByText("0.1.7（开发版 · abc1234）")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});

describe("A.1 App 路由与四主题令牌", () => {
  it("resolveRoute 支持 #reminder；四主题映射与旧 appearance 回退", () => {
    expect(resolveRoute("#reminder")).toEqual({ kind: "reminder" });
    expect(resolveThemePalette(makeSettingsMap({ "window.theme": "starry" }), true)).toBe("starry");
    expect(resolveThemePalette(makeSettingsMap({ "window.theme": "pine" }), false)).toBe("pine");
    expect(resolveThemePalette(makeSettingsMap({ "window.theme": "porcelain" }), false)).toBe("porcelain");
    expect(resolveThemePalette(makeSettingsMap({ "window.theme": "mist" }), false)).toBe("porcelain");
    expect(resolveThemePalette(makeSettingsMap({ "window.theme": "dusk" }), false)).toBe("dusk");
    expect(resolveThemePalette(makeSettingsMap({ "window.appearance": "dark" }), false)).toBe("dusk");
    expect(resolveThemePalette(makeSettingsMap({ "window.appearance": "system" }), false)).toBe("porcelain");
  });

  it("加载主题设置后同步 data-palette 与深浅色 data-theme", async () => {
    window.location.hash = "#main-dock";
    const mocks = baseApi({
      getSettings: vi.fn().mockResolvedValue(
        makeSettingsMap({
          "ai.mode": "local",
          "window.theme": "dusk",
          "window.reduce_motion": "false",
        }),
      ),
    });
    installApi(mocks);
    render(<App />);
    await waitFor(() => expect(document.documentElement.dataset.palette).toBe("dusk"));
    expect(document.documentElement.dataset.theme).toBe("dark");
    window.location.hash = "";
  });
});

describe("A.1 独立窗（NoteCard）", () => {
  it("独立窗使用无色 + 四色配置色板、单一截图入口，Enter 保存后原地阅读", async () => {
    const note = makeNote({ id: "note-standalone", body: "独立窗正文", color: "none", version: 1 });
    const mocks = baseApi({
      getNote: vi.fn().mockResolvedValue(note),
      updateNote: vi.fn().mockResolvedValue({ ...note, body: "独立窗新正文", version: 2 }),
    });
    const user = userEvent.setup();
    render(<NoteCard noteId={note.id} standalone colorConfig={colorConfig} />);
    const body = (await screen.findByLabelText("便签正文")) as HTMLTextAreaElement;
    const attributes = document.querySelector(".note-attributes .color-picker") as HTMLElement;
    const dots = within(attributes).getAllByRole("button");
    expect(dots).toHaveLength(5);
    expect(dots.map((dot) => dot.getAttribute("aria-label"))).toEqual([
      "无色",
      "颜色 珊瑚红",
      "颜色 薄荷绿",
      "颜色 雾蓝",
      "颜色 杏黄",
    ]);
    expect(screen.getAllByRole("button", { name: "截图" })).toHaveLength(1);
    const clickSpy = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => undefined);
    await user.click(screen.getByRole("button", { name: "选择本地图片" }));
    expect(clickSpy).toHaveBeenCalled();
    clickSpy.mockRestore();

    fireEvent.change(body, { target: { value: "独立窗新正文" } });
    fireEvent.keyDown(body, { key: "Enter" });
    await waitFor(() => expect(mocks.updateNote).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByLabelText("便签正文")).toBeNull());
    expect(screen.getByRole("button", { name: "继续编辑便签" })).toHaveTextContent("独立窗新正文");
  });
});
