import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { setEventSubscriber } from "../ipc/client";
import type { DomainEventName, ReminderView } from "../ipc/types";
import { MainDock } from "../windows/MainDock";
import { QuickBar, computeQuickBarHeight } from "../windows/QuickBar";
import {
  defaultSettings,
  installApi,
  makeDraft,
  makeItem,
  makeNote,
  makeParseResult,
  makeTodayView,
} from "./helpers";
import { todayIso } from "../lib/format";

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

function makeReminder(
  item: ReturnType<typeof makeItem>,
  overrides: Partial<ReminderView> = {},
): ReminderView {
  const remindAt = item.remindAt ?? 1_795_000_000_000;
  return {
    key: `${item.id}:${remindAt}`,
    item,
    remindAt,
    overdueMs: 0,
    missed: false,
    state: "displayed",
    displayCount: 1,
    displayedAt: 1_795_000_000_000,
    ...overrides,
  };
}

function mainDockMocks(overrides: Record<string, unknown> = {}) {
  const today = todayIso();
  const mocks = {
    listNotes: vi.fn().mockResolvedValue([]),
    listItems: vi.fn().mockResolvedValue([]),
    todayView: vi.fn().mockResolvedValue(makeTodayView({ today })),
    completeItem: vi.fn().mockResolvedValue(makeItem({ status: "done" })),
    deferItem: vi.fn().mockResolvedValue(makeItem()),
    deleteItem: vi.fn().mockResolvedValue(undefined),
    createItem: vi.fn().mockResolvedValue(makeItem({ id: "new-item" })),
    createNote: vi.fn().mockResolvedValue(makeNote({ id: "note-new", day: null })),
    getNote: vi.fn().mockResolvedValue(makeNote()),
    getItem: vi.fn().mockResolvedValue(makeItem()),
    listAttachments: vi.fn().mockResolvedValue([]),
    getBatchForOperation: vi.fn().mockResolvedValue("batch-1"),
    undoBatch: vi.fn().mockResolvedValue({ sourceBatchId: "batch-1", undoBatchId: "batch-2", restored: [] }),
    openNoteWindow: vi.fn().mockResolvedValue("note-win-note-1"),
    toggleQuickBar: vi.fn().mockResolvedValue(true),
    search: vi.fn().mockResolvedValue({ query: "", normalizedTerms: [], hits: [], elapsedMs: 0 }),
    getSettings: vi.fn().mockResolvedValue(defaultSettings),
    listBackups: vi.fn().mockResolvedValue([]),
    listTrash: vi.fn().mockResolvedValue([]),
    getShortcutStatus: vi.fn().mockResolvedValue({
      accelerator: "Alt+Space",
      registered: true,
      error: null,
      hint: "默认 Alt+Space 唤起快捷输入",
    }),
    checkDueReminders: vi.fn().mockResolvedValue([]),
    reminderUnhandled: vi.fn().mockResolvedValue([]),
    reminderChanged: vi.fn().mockResolvedValue(undefined),
    reminderResolve: vi.fn().mockResolvedValue(true),
    reminderLocate: vi.fn().mockResolvedValue(true),
    reminderHide: vi.fn().mockResolvedValue(undefined),
    snoozeReminder: vi.fn().mockResolvedValue(makeItem({ remindAt: 1_795_000_900_000, version: 2 })),
    ...overrides,
  };
  installApi(mocks);
  return mocks;
}

describe("WP-05/v0.5.1 未处理提醒归口到提醒中心（顶栏红点角标与拉手圆点）", () => {
  it("顶栏提醒页签展示未处理角标，切入提醒中心可直接「10 分钟后提醒」「完成」并逐条移除", async () => {
    const itemSnooze = makeItem({ id: "item-remind-a", title: "给老王回电话", version: 3 });
    const itemDone = makeItem({ id: "item-remind-b", title: "交报价单", version: 5 });
    const reminders = [
      makeReminder(itemSnooze, { overdueMs: 120_000, missed: true }),
      makeReminder(itemDone, { overdueMs: 0, missed: false }),
    ];
    const mocks = mainDockMocks({
      reminderUnhandled: vi
        .fn()
        .mockResolvedValueOnce(reminders)
        .mockResolvedValueOnce([reminders[1]])
        .mockResolvedValue([]),
    });
    const user = userEvent.setup();
    render(<MainDock />);

    const badge = await screen.findByTestId("nav-unhandled-badge");
    expect(badge).toHaveTextContent("2");
    expect(mocks.checkDueReminders).toHaveBeenCalledTimes(1);
    expect(mocks.reminderUnhandled).toHaveBeenCalled();

    await user.click(screen.getByRole("tab", { name: /提醒/ }));
    expect(await screen.findByText("给老王回电话")).toBeInTheDocument();
    expect(screen.getByText("交报价单")).toBeInTheDocument();
    expect(screen.getByText(/错过的提醒/)).toBeInTheDocument();

    const rowA = screen.getByTestId("reminder-item-remind-a");
    await user.click(within(rowA).getByRole("button", { name: "10 分钟后提醒" }));
    await waitFor(() =>
      expect(mocks.snoozeReminder).toHaveBeenCalledWith(
        expect.any(String),
        "item-remind-a",
        3,
        10,
      ),
    );
    await waitFor(() => expect(screen.queryByTestId("reminder-item-remind-a")).toBeNull());

    const rowB = screen.getByTestId("reminder-item-remind-b");
    await user.click(within(rowB).getByRole("button", { name: "完成" }));
    await waitFor(() =>
      expect(mocks.completeItem).toHaveBeenCalledWith(
        expect.any(String),
        "item-remind-b",
        5,
      ),
    );
    await waitFor(() => expect(screen.queryByTestId("nav-unhandled-badge")).toBeNull());
  });

  it("reminder:locate 定位便签或独立待办；reminder:changed 刷新提醒中心待处理区", async () => {
    const noteItem = makeReminder(makeItem({ id: "item-note-src", noteId: "note-42", title: "确认报价单" }), { missed: true });
    const standalone = makeReminder(makeItem({ id: "item-alone", noteId: null, title: "整理发票" }));
    const mocks = mainDockMocks({
      getItem: vi.fn().mockResolvedValue(makeItem({ id: "item-alone", noteId: null, title: "整理发票" })),
    });
    const events = captureEvents();
    const user = userEvent.setup();
    render(<MainDock />);
    await waitFor(() => expect(events.count("reminder:changed")).toBe(1));
    await waitFor(() => expect(events.count("reminder:locate")).toBe(1));

    act(() => {
      events.emit("reminder:locate", { itemId: "item-note-src", noteId: "note-42", day: null });
    });
    await waitFor(() => expect(mocks.getNote).toHaveBeenCalledWith("note-42"));

    // reminder:changed 后重新拉取未处理列表，顶栏红点角标即时更新
    mocks.reminderUnhandled.mockResolvedValue([standalone, noteItem]);
    act(() => {
      events.emit("reminder:changed", {});
    });
    expect(await screen.findByTestId("nav-unhandled-badge")).toHaveTextContent("2");
    await user.click(screen.getByRole("tab", { name: /提醒/ }));
    const row = await screen.findByTestId("reminder-item-alone");
    await user.click(within(row).getByRole("button", { name: "查看来源" }));
    await waitFor(() => expect(mocks.getItem).toHaveBeenCalledWith("item-alone"));
    expect(await screen.findByRole("dialog", { name: "定位待办" })).toHaveTextContent("整理发票");
  });
});

describe("WP-05 QuickBar 自适应高度", () => {
  it("computeQuickBarHeight 限幅到 96..=900 逻辑像素，非有限值回退默认 96", () => {
    expect(computeQuickBarHeight(10)).toBe(96);
    expect(computeQuickBarHeight(96)).toBe(96);
    expect(computeQuickBarHeight(420.2)).toBe(421);
    expect(computeQuickBarHeight(900)).toBe(900);
    expect(computeQuickBarHeight(1400)).toBe(900);
    expect(computeQuickBarHeight(Number.NaN)).toBe(96);
    expect(computeQuickBarHeight(Number.POSITIVE_INFINITY)).toBe(96);
  });

  it("浮动窗口态按内容容器高度调用 resizeQuickBar；嵌入主面板时不调用窗口命令", async () => {
    const draft = makeDraft();
    const resizeQuickBar = vi.fn().mockResolvedValue(420);
    installApi({
      getDraft: vi.fn().mockResolvedValue(null),
      saveDraft: vi.fn().mockResolvedValue(draft),
      parseTime: vi.fn().mockResolvedValue(makeParseResult()),
      hideQuickBar: vi.fn().mockResolvedValue(undefined),
      getSettings: vi.fn().mockResolvedValue(defaultSettings),
      resizeQuickBar,
    });

    const { container, rerender, unmount } = render(<QuickBar />);
    await waitFor(() => expect(screen.getByLabelText("快捷输入")).toBeInTheDocument());
    const screenEl = container.querySelector(".quickbar-screen") as HTMLElement;
    expect(screenEl).not.toBeNull();
    expect(resizeQuickBar).not.toHaveBeenCalled();

    // 模拟候选条/附件等把内容容器撑高到 420px。
    Object.defineProperty(screenEl, "scrollHeight", { configurable: true, value: 420 });
    rerender(<QuickBar />);
    await waitFor(() => expect(resizeQuickBar).toHaveBeenCalledWith(420));

    // 超过上限时按 900 调用。
    resizeQuickBar.mockClear();
    Object.defineProperty(screenEl, "scrollHeight", { configurable: true, value: 1000 });
    rerender(<QuickBar />);
    await waitFor(() => expect(resizeQuickBar).toHaveBeenCalledWith(900));

    // 模拟卡片内容展开（如点击待办 -> 自定义提醒）后伸长，收起后自动回缩。
    resizeQuickBar.mockClear();
    const cardEl = container.querySelector(".quickbar-card") as HTMLElement;
    expect(cardEl).not.toBeNull();
    Object.defineProperty(cardEl, "scrollHeight", { configurable: true, value: 460 });
    rerender(<QuickBar />);
    await waitFor(() => expect(resizeQuickBar).toHaveBeenCalledWith(462));

    resizeQuickBar.mockClear();
    Object.defineProperty(cardEl, "scrollHeight", { configurable: true, value: 120 });
    rerender(<QuickBar />);
    await waitFor(() => expect(resizeQuickBar).toHaveBeenCalledWith(122));

    // 嵌入主面板：即便内容很高也不调用 resizeQuickBar。
    resizeQuickBar.mockClear();
    unmount();
    const embedded = render(<QuickBar embedded />);
    const embeddedScreen = embedded.container.querySelector(".quickbar-screen") as HTMLElement;
    Object.defineProperty(embeddedScreen, "scrollHeight", { configurable: true, value: 480 });
    embedded.rerender(<QuickBar embedded />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(resizeQuickBar).not.toHaveBeenCalled();
  });
});
