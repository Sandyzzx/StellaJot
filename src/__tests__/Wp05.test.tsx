import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { setEventSubscriber } from "../ipc/client";
import type {
  AgentResult,
  DomainEventName,
  PrepResult,
  ReminderView,
} from "../ipc/types";
import { MainDock } from "../windows/MainDock";
import { QuickBar, computeQuickBarHeight } from "../windows/QuickBar";
import {
  defaultSettings,
  installApi,
  makeDraft,
  makeItem,
  makeNote,
  makeParseResult,
  makeSettingsMap,
  makeTodayItem,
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
    agentPrep: vi.fn(),
    ...overrides,
  };
  installApi(mocks);
  return mocks;
}

function makePrepResult(overrides: Partial<PrepResult> = {}): PrepResult {
  return {
    itemId: "item-prep",
    proposalId: "prop-prep-1",
    proposalBaseVersion: 1,
    whyNow: "明天 16:00 截止 · 提前准备",
    steps: ["确认报价单最新版本"],
    draftMessage: "老王，麻烦确认一下报价单。",
    related: [],
    deduplicated: false,
    ...overrides,
  };
}

function makePrepAgentResult(prep: PrepResult): AgentResult {
  return {
    requestId: "req-prep-auto",
    task: "prep",
    trigger: "auto",
    status: "ok",
    message: null,
    preview: null,
    policyVersion: 1,
    triage: null,
    recall: null,
    prep,
    polish: null,
    proposalId: prep.proposalId,
    proposalBaseVersion: prep.proposalBaseVersion,
    usedAuto: true,
    dailyAutoUsed: 1,
    dailyAutoLimit: 20,
  };
}

describe("WP-05/A.1 未处理提醒入口（独立提醒窗为主，主面板仅保留入口与拉手圆点）", () => {
  it("未处理提醒入口默认折叠，展开后可「10 分钟后提醒」「完成」并逐条移除", async () => {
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
    render(<MainDock aiMode="local" />);

    const toggle = await screen.findByRole("button", { name: /未处理提醒 \(2\)/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(mocks.checkDueReminders).toHaveBeenCalledTimes(1);
    expect(mocks.reminderUnhandled).toHaveBeenCalled();
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("给老王回电话")).toBeInTheDocument();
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
    await waitFor(() => expect(screen.queryByRole("region", { name: "未处理提醒" })).toBeNull());
  });

  it("reminder:locate 定位便签或独立待办；reminder:changed 刷新未处理入口", async () => {
    const noteItem = makeReminder(makeItem({ id: "item-note-src", noteId: "note-42", title: "确认报价单" }), { missed: true });
    const standalone = makeReminder(makeItem({ id: "item-alone", noteId: null, title: "整理发票" }));
    const mocks = mainDockMocks({
      getItem: vi.fn().mockResolvedValue(makeItem({ id: "item-alone", noteId: null, title: "整理发票" })),
    });
    const events = captureEvents();
    const user = userEvent.setup();
    render(<MainDock aiMode="local" />);
    await waitFor(() => expect(events.count("reminder:changed")).toBe(1));
    await waitFor(() => expect(events.count("reminder:locate")).toBe(1));

    act(() => {
      events.emit("reminder:locate", { itemId: "item-note-src", noteId: "note-42", day: null });
    });
    await waitFor(() => expect(mocks.getNote).toHaveBeenCalledWith("note-42"));

    // reminder:changed 后重新拉取未处理列表
    mocks.reminderUnhandled.mockResolvedValue([standalone, noteItem]);
    act(() => {
      events.emit("reminder:changed", {});
    });
    const toggle = await screen.findByRole("button", { name: /未处理提醒 \(2\)/ });
    await user.click(toggle);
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

    const { container, rerender, unmount } = render(<QuickBar aiMode="local" />);
    await waitFor(() => expect(screen.getByLabelText("快捷输入")).toBeInTheDocument());
    const screenEl = container.querySelector(".quickbar-screen") as HTMLElement;
    expect(screenEl).not.toBeNull();
    expect(resizeQuickBar).not.toHaveBeenCalled();

    // 模拟范围核对条/结果卡片把内容容器撑高到 420px。
    Object.defineProperty(screenEl, "scrollHeight", { configurable: true, value: 420 });
    rerender(<QuickBar aiMode="local" />);
    await waitFor(() => expect(resizeQuickBar).toHaveBeenCalledWith(420));

    // 超过上限时按 900 调用。
    resizeQuickBar.mockClear();
    Object.defineProperty(screenEl, "scrollHeight", { configurable: true, value: 1000 });
    rerender(<QuickBar aiMode="local" />);
    await waitFor(() => expect(resizeQuickBar).toHaveBeenCalledWith(900));

    // 嵌入主面板：即便内容很高也不调用 resizeQuickBar。
    resizeQuickBar.mockClear();
    unmount();
    const embedded = render(<QuickBar aiMode="local" embedded />);
    const embeddedScreen = embedded.container.querySelector(".quickbar-screen") as HTMLElement;
    Object.defineProperty(embeddedScreen, "scrollHeight", { configurable: true, value: 480 });
    embedded.rerender(<QuickBar aiMode="local" embedded />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(resizeQuickBar).not.toHaveBeenCalled();
  });
});

describe("WP-05 智能模式细粒度自动后台准备", () => {
  it("智能模式 + background_prep 开启：查看今日卡时异步为 1 条临期待办生成准备提案并默认折叠", async () => {
    const today = todayIso();
    const prepItem = makeItem({
      id: "item-prep",
      title: "准备周五评审",
      kind: "todo",
      status: "open",
      planDay: today,
      dueDay: null,
    });
    const dueItem = makeItem({
      id: "item-due",
      title: "今天截止的事",
      kind: "todo",
      status: "open",
      planDay: today,
    });
    const prep = makePrepResult();
    const settings = makeSettingsMap({
      "ai.mode": "smart",
      "ai.auto_scope.background_prep": true,
    });
    const mocks = mainDockMocks({
      getSettings: vi.fn().mockResolvedValue(settings),
      todayView: vi.fn().mockResolvedValue(
        makeTodayView({
          today,
          prep: [makeTodayItem(prepItem)],
          dueToday: [makeTodayItem(dueItem)],
        }),
      ),
      agentPrep: vi.fn().mockResolvedValue(makePrepAgentResult(prep)),
    });
    render(<MainDock aiMode="smart" />);

    await waitFor(() =>
      expect(mocks.agentPrep).toHaveBeenCalledWith(
        expect.objectContaining({
          trigger: "auto",
          task: "prep",
          itemId: "item-prep",
          origin: "today_view_auto",
        }),
      ),
    );
    // 只自动尝试 1 条临期待办，不连续为其它待办发起调用。
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.agentPrep).toHaveBeenCalledTimes(1);
    // 后台准备卡片默认折叠展示（保持安静），可在待办下展开。
    const card = await screen.findByRole("region", { name: "准备建议 · 准备周五评审" });
    expect(card).toHaveTextContent("明天 16:00 截止 · 提前准备");
    expect(card).not.toHaveTextContent("确认报价单最新版本");
  });

  it("按需/纯本地模式或 background_prep 关闭时 0 次自动准备调用", async () => {
    const today = todayIso();
    const prepItem = makeItem({ id: "item-prep", title: "准备评审", kind: "todo", status: "open" });
    const view = makeTodayView({ today, prep: [makeTodayItem(prepItem)] });

    const smartOff = mainDockMocks({
      getSettings: vi.fn().mockResolvedValue(
        makeSettingsMap({ "ai.mode": "smart", "ai.auto_scope.background_prep": false }),
      ),
      todayView: vi.fn().mockResolvedValue(view),
    });
    const first = render(<MainDock aiMode="smart" />);
    await waitFor(() => expect(smartOff.todayView).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(smartOff.agentPrep).not.toHaveBeenCalled();
    first.unmount();

    const localOn = mainDockMocks({
      getSettings: vi.fn().mockResolvedValue(
        makeSettingsMap({ "ai.mode": "local", "ai.auto_scope.background_prep": true }),
      ),
      todayView: vi.fn().mockResolvedValue(view),
    });
    const second = render(<MainDock aiMode="local" />);
    await waitFor(() => expect(localOn.todayView).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(localOn.agentPrep).not.toHaveBeenCalled();
    second.unmount();

    const ondemandOn = mainDockMocks({
      getSettings: vi.fn().mockResolvedValue(
        makeSettingsMap({ "ai.mode": "ondemand", "ai.auto_scope.background_prep": true }),
      ),
      todayView: vi.fn().mockResolvedValue(view),
    });
    render(<MainDock aiMode="ondemand" />);
    await waitFor(() => expect(ondemandOn.todayView).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(ondemandOn.agentPrep).not.toHaveBeenCalled();
  });
});
