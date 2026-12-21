import { fireEvent, render, screen, waitFor, within, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setEventSubscriber } from "../ipc/client";
import type { Item, ItemPatch, Note, TodayView } from "../ipc/types";
import {
  addDays,
  localDateTimeMs,
  parseIsoDate,
  todayIso,
} from "../lib/format";
import {
  carryoverDateBadge,
  carryoverDescription,
  quickReminderAt,
  quickReminderPastHint,
} from "../lib/reminders";
import { MainDock } from "../windows/MainDock";
import { QuickBar } from "../windows/QuickBar";
import { SettingsDrawer } from "../windows/SettingsDrawer";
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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function baseMocks(overrides: Record<string, unknown> = {}) {
  const drafts = new Map<string, ReturnType<typeof makeDraft>>();
  const mocks = {
    getDraft: vi.fn(async (ownerKey: string) => drafts.get(ownerKey) ?? null),
    saveDraft: vi.fn(
      async (
        _op: string,
        input: { ownerKey: string; body: string; contextJson: string; baseVersion?: number | null },
      ) => {
        const existing = drafts.get(input.ownerKey);
        const saved = makeDraft({
          id: existing?.id ?? `draft-${input.ownerKey}`,
          ownerKey: input.ownerKey,
          body: input.body,
          contextJson: input.contextJson,
          version: (input.baseVersion ?? 0) + 1,
        });
        drafts.set(input.ownerKey, saved);
        return saved;
      },
    ),
    deleteDraft: vi.fn(async (_op: string, id: string) => {
      for (const [key, value] of drafts) if (value.id === id) drafts.delete(key);
    }),
    listDrafts: vi.fn(async () => Array.from(drafts.values())),
    listAttachments: vi.fn().mockResolvedValue([]),
    addAttachmentBytes: vi.fn(),
    deleteAttachment: vi.fn().mockResolvedValue(undefined),
    updateOcrText: vi.fn().mockResolvedValue({ applied: true, reason: null, attachment: null }),
    triggerOcr: vi.fn().mockResolvedValue({}),
    runOcrJobs: vi.fn().mockResolvedValue([]),
    parseTime: vi.fn().mockResolvedValue(makeParseResult()),
    createNote: vi.fn(async (_op: string, input: { body: string; day: string; color?: string }) =>
      makeNote({ id: "note-saved", body: input.body, day: input.day, color: input.color ?? "none" }),
    ),
    commitDraftToNote: vi.fn(
      async (_op: string, _id: string, _v: number, input: { body: string; day: string; color?: string }) =>
        makeNote({ id: "note-saved", body: input.body, day: input.day, color: input.color ?? "none" }),
    ),
    createItem: vi.fn(async (_op: string, input: Record<string, unknown>) =>
      makeItem({ id: "item-saved", title: String(input.title ?? "") }),
    ),
    updateItem: vi.fn().mockResolvedValue(makeItem()),
    completeItem: vi.fn().mockResolvedValue(makeItem()),
    deleteItem: vi.fn().mockResolvedValue(undefined),
    updateNote: vi.fn(async (_op: string, id: string, _v: number, patch: { done?: boolean }) =>
      makeNote({ id, version: 2, completedAt: patch.done ? Date.now() : null }),
    ),
    deleteNote: vi.fn().mockResolvedValue(undefined),
    getNote: vi.fn().mockResolvedValue(makeNote()),
    listNotes: vi.fn().mockResolvedValue([]),
    listItems: vi.fn().mockResolvedValue([]),
    listDayNotes: vi.fn().mockResolvedValue(null),
    todayView: vi.fn().mockResolvedValue(makeTodayView({ today: todayIso() })),
    getSettings: vi.fn().mockResolvedValue(defaultSettings),
    setSetting: vi.fn(async (_op: string, key: string, valueJson: string) => ({ key, valueJson })),
    listBackups: vi.fn().mockResolvedValue([]),
    getShortcutStatus: vi.fn().mockResolvedValue({
      accelerator: "Alt+Space",
      registered: true,
      error: null,
      hint: "Alt+Space",
    }),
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
      version: "0.1.3",
      baseVersion: "0.1.3",
      dirty: false,
      commit: "abc1234",
      commitCount: 16,
      display: "0.1.3",
    }),
    getAiConfigStatus: vi.fn().mockRejectedValue(new Error("未配置")),
    listAiModels: vi.fn().mockResolvedValue({ models: [], endpoint: "", latencyMs: 1 }),
    checkDueReminders: vi.fn().mockResolvedValue([]),
    reminderUnhandled: vi.fn().mockResolvedValue([]),
    reminderPending: vi.fn().mockResolvedValue([]),
    reminderActive: vi.fn().mockResolvedValue([]),
    reminderAckDisplay: vi.fn().mockResolvedValue([]),
    reminderResolve: vi.fn().mockResolvedValue(true),
    reminderLocate: vi.fn().mockResolvedValue(true),
    reminderHide: vi.fn().mockResolvedValue(undefined),
    openNoteWindow: vi.fn().mockResolvedValue("note-win-1"),
    hideQuickBar: vi.fn().mockResolvedValue(undefined),
    toggleQuickBar: vi.fn().mockResolvedValue(true),
    quickBarTransformStart: vi.fn().mockResolvedValue(undefined),
    setQuickBarAutoHeight: vi.fn().mockResolvedValue(true),
    resizeQuickBar: vi.fn().mockResolvedValue(96),
    getDockCollapsed: vi.fn().mockResolvedValue(false),
    dockCollapseRight: vi.fn().mockResolvedValue(undefined),
    dockExpandRight: vi.fn().mockResolvedValue(undefined),
    dockMoveHandle: vi.fn().mockResolvedValue(undefined),
    dockCancelHandleMove: vi.fn().mockResolvedValue(undefined),
    dockDeferBegin: vi.fn().mockResolvedValue(undefined),
    dockDeferEnd: vi.fn().mockResolvedValue(undefined),
    dockCollapseAck: vi.fn().mockResolvedValue(false),
    resetDockHandlePosition: vi.fn().mockResolvedValue(undefined),
    resetDockWidth: vi.fn().mockResolvedValue(320),
    playReminderSound: vi.fn().mockResolvedValue(true),
    playCompletionSound: vi.fn().mockResolvedValue(true),
    previewOutboundScope: vi.fn().mockResolvedValue({
      task: "triage",
      trigger: "explicit",
      mode: "local",
      scopeSummary: "仅本机",
      items: [],
      totalChars: 0,
      requiresConfirmation: false,
      usesHistory: false,
      usesOcrText: false,
      usesBackgroundPrep: false,
    }),
    agentRunCommand: vi.fn(),
    agentChat: vi.fn().mockResolvedValue({
      requestId: "req-chat",
      conversationId: "conv-1",
      status: "ok",
      kind: "chat",
      answer: "收到",
      message: null,
      evidence: [],
      action: null,
      clarify: null,
      preview: null,
      export: null,
      record: null,
      schedule: null,
      usedModel: true,
      policyVersion: 1,
      dailyAutoUsed: 0,
      dailyAutoLimit: 20,
    }),
    agentPolish: vi.fn(),
    agentTriage: vi.fn(),
    agentPrep: vi.fn(),
    cancelAgentRequest: vi.fn().mockResolvedValue(true),
    acceptProposal: vi.fn().mockResolvedValue({}),
    ignoreProposal: vi.fn().mockResolvedValue({}),
    adoptTriageCandidates: vi.fn().mockResolvedValue({ proposal: {}, items: [], skippedDuplicates: 0 }),
    getAssistantPauses: vi.fn().mockResolvedValue([]),
    resumeAssistantSuggestions: vi.fn().mockResolvedValue([]),
    exportToday: vi.fn().mockResolvedValue({ path: "today.md", count: 1, skipped: 0 }),
    exportDay: vi.fn().mockResolvedValue({ path: "day.md", count: 1, skipped: 0 }),
    getBatchForOperation: vi.fn().mockResolvedValue("batch-1"),
    undoBatch: vi.fn().mockResolvedValue({
      sourceBatchId: "batch-1",
      undoBatchId: "batch-2",
      restored: [],
    }),
    ...overrides,
  };
  setEventSubscriber(async () => () => undefined);
  installApi(mocks);
  return mocks;
}

function localTimeIso(day: string, clock: string): number {
  const value = localDateTimeMs(day, clock);
  if (value === null) throw new Error(`invalid time ${day} ${clock}`);
  return value;
}

async function waitForHeaderCount(pattern: RegExp): Promise<HTMLElement> {
  return waitFor(() => {
    const node = document.querySelector(".notes-head .count") as HTMLElement | null;
    expect(node).not.toBeNull();
    expect(node?.textContent ?? "").toMatch(pattern);
    return node as HTMLElement;
  });
}

describe("A.3a 待办与普通便签共用卡片、顺延标签和快捷提醒", () => {
  it("普通卡与待办卡使用同一 a3-card 结构，隐藏操作不占正文；顺延用创建日实色标签且不表示逾期", async () => {
    const today = todayIso();
    const prevDay = addDays(today, -1);
    const createdDay = addDays(today, -2);
    const createdDate = parseIsoDate(createdDay);
    createdDate.setHours(21, 29, 0, 0);
    const createdAt = createdDate.getTime();
    const expectedBadge = `${createdDate.getMonth() + 1}/${createdDate.getDate()}`;
    const expectedDescription = `创建于 ${createdDate.getMonth() + 1} 月 ${createdDate.getDate()} 日 21:29，原计划 ${
      parseIsoDate(prevDay).getMonth() + 1
    } 月 ${parseIsoDate(prevDay).getDate()} 日`;

    const sourceNote = makeNote({ id: "source-note", day: today, body: "来源", color: "blue" });
    const note = makeNote({ id: "normal-note", day: today, body: "普通便签正文", color: "coral" });
    const carried = makeItem({
      id: "carry-todo",
      noteId: "source-note",
      title: "顺延到今天的待办",
      planDay: prevDay,
      originalDay: prevDay,
      createdAt,
      dueAt: null,
      dueDay: null,
      remindAt: null,
    });
    const overdue = makeItem({
      id: "overdue-todo",
      noteId: null,
      title: "明确期限已过的待办",
      planDay: today,
      originalDay: today,
      dueAt: Date.now() - 3_600_000,
      remindAt: null,
    });
    const completed = makeItem({
      id: "done-todo",
      title: "已完成的待办",
      planDay: today,
      originalDay: today,
      status: "done",
      completedAt: Date.now() - 10_000,
      remindAt: null,
    });
    const view = makeTodayView({
      today,
      planned: [makeTodayItem(carried, { isCarryover: true, originalPlanDay: prevDay, overdueDays: 1 })],
      dueToday: [makeTodayItem(overdue)],
      completedToday: [makeTodayItem(completed)],
    });
    const mocks = baseMocks({
      listNotes: vi.fn().mockResolvedValue([sourceNote, note]),
      listItems: vi.fn().mockResolvedValue([carried, overdue, completed]),
      todayView: vi.fn().mockResolvedValue(view),
    });
    const user = userEvent.setup();
    render(<MainDock aiMode="local" />);
    await waitFor(() => expect(mocks.todayView).toHaveBeenCalled());
    const noteCard = (await screen.findByText("普通便签正文")).closest("li.a3-card") as HTMLElement;
    const taskCard = screen.getByText("顺延到今天的待办").closest("li.a3-card") as HTMLElement;
    expect(noteCard).not.toBeNull();
    expect(taskCard).not.toBeNull();
    for (const card of [noteCard, taskCard]) {
      expect(card.querySelector(".a3-card-head")).not.toBeNull();
      expect(card.querySelector(".a3-card-main .a3-card-body")).not.toBeNull();
      expect(card.querySelector(".a3-card-more")).not.toBeNull();
      expect(card.querySelector(".a3-card-foot")).not.toBeNull();
      expect(card.querySelector(".item-actions")).toBeNull();
    }
    // 顺延项：主题实色底创建日标签，保留来源标签色点；无明确过期期限时不标逾期。
    const badge = taskCard.querySelector(".carryover-badge") as HTMLElement;
    expect(badge).not.toBeNull();
    expect(badge).toHaveTextContent(expectedBadge);
    expect(badge).toHaveAttribute("title", expectedDescription);
    expect(badge.getAttribute("aria-label")).toBe(expectedDescription);
    expect(taskCard.querySelector(".color-dot")).not.toBeNull();
    expect(taskCard).not.toHaveTextContent("逾期");
    // 明确截止且已过期才标逾期并保留截止时刻。
    const overdueCard = screen.getByText("明确期限已过的待办").closest("li.a3-card") as HTMLElement;
    expect(overdueCard).toHaveTextContent("逾期");
    expect(overdueCard.querySelector(".a3-deadline")).not.toBeNull();
    expect(overdueCard.querySelector(".a3-deadline")?.getAttribute("title")).toContain("截止");
    // 完成卡保留重开入口并隐藏待处理操作。
    const doneCard = screen.getByText("已完成的待办").closest("li.a3-card") as HTMLElement;
    expect(within(doneCard).getByRole("checkbox", { name: "重新打开 已完成的待办" })).toBeChecked();
    expect(within(doneCard).queryByRole("button", { name: /修改提醒/ })).toBeNull();
    expect(within(doneCard).queryByRole("button", { name: /改期/ })).toBeNull();
    // 铃铛只打开提醒编辑，不进入普通便签编辑；未设置时为空心和「添加提醒」。
    const bell = within(taskCard).getByRole("button", { name: "修改提醒 顺延到今天的待办" });
    expect(bell.querySelector(".a3-bell-glyph.is-hollow")).not.toBeNull();
    expect(bell).toHaveTextContent("添加提醒");
    await user.click(bell);
    expect(screen.getByRole("dialog", { name: "选择提醒" })).toBeInTheDocument();
    expect(document.querySelector(".inline-editor")).toBeNull();
    // 更多菜单（纯本地不出现 AI 操作）。
    await user.click(within(overdueCard).getByRole("button", { name: "更多 明确期限已过的待办" }));
    expect(screen.getByRole("menuitem", { name: "改期" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "删除" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "帮我准备" })).toBeNull();
  });

  it("非纯本地模式更多菜单含帮我准备，AI 开启或键盘聚焦都不增加正文右侧固定列", async () => {
    const today = todayIso();
    const task = makeItem({ id: "ai-task", title: "可准备的待办", planDay: today, originalDay: today });
    const mocks = baseMocks({
      listItems: vi.fn().mockResolvedValue([task]),
      todayView: vi.fn().mockResolvedValue(
        makeTodayView({ today, planned: [makeTodayItem(task)] }),
      ),
    });
    const user = userEvent.setup();
    render(<MainDock aiMode="ondemand" />);
    await waitFor(() => expect(mocks.todayView).toHaveBeenCalled());
    const card = (await screen.findByText("可准备的待办")).closest("li.a3-card") as HTMLElement;
    expect(card.querySelector(".item-actions")).toBeNull();
    const more = within(card).getByRole("button", { name: "更多 可准备的待办" });
    more.focus();
    expect(card.querySelector(".item-actions")).toBeNull();
    expect(card.querySelectorAll(".a3-card-head > .a3-card-more")).toHaveLength(1);
    await user.click(more);
    await user.click(screen.getByRole("menuitem", { name: "帮我准备" }));
    await waitFor(() => expect(mocks.agentPrep).toHaveBeenCalledTimes(1));
    expect(mocks.agentPrep.mock.calls[0]?.[0]).toMatchObject({
      task: "prep",
      itemId: "ai-task",
      origin: "main_dock",
    });
  });

  it("顺延日期跨年显示 YYYY/M/D；快捷提醒纯函数覆盖 11:59 / 12:00 / 17:59 / 18:00 与跨日", () => {
    const created = new Date(2025, 11, 31, 23, 30, 0, 0).getTime();
    expect(carryoverDateBadge(created, "2026-01-01")).toBe("2025/12/31");
    expect(carryoverDateBadge(new Date(2026, 11, 20, 21, 29).getTime(), "2026-12-21")).toBe("12/20");
    expect(carryoverDescription(created, "2026-01-01")).toBe(
      "创建于 12 月 31 日 23:30，原计划 1 月 1 日",
    );
    const day = "2026-12-21";
    expect(quickReminderAt(day, "morning")).toBe(localTimeIso(day, "12:00"));
    expect(quickReminderAt(day, "afternoon")).toBe(localTimeIso(day, "18:00"));
    expect(quickReminderAt(addDays(day, 1), "morning")).toBe(localTimeIso("2026-12-22", "12:00"));
    const at = (clock: string) => localTimeIso(day, clock);
    expect(quickReminderPastHint(day, "morning", day, at("11:59"))).toBeNull();
    expect(quickReminderPastHint(day, "morning", day, at("12:00"))).toBe(
      "今天 12:00 已过，可改日期",
    );
    expect(quickReminderPastHint(day, "afternoon", day, at("17:59"))).toBeNull();
    expect(quickReminderPastHint(day, "afternoon", day, at("18:00"))).toBe(
      "今天 18:00 已过，可改日期",
    );
  });

  it("快捷选择初始未选，再点同一项取消；未保存时刻跟随计划日改期；直接保存无提醒", async () => {
    const today = todayIso();
    const tomorrow = addDays(today, 1);
    const now = localTimeIso(today, "09:00");
    vi.spyOn(Date, "now").mockReturnValue(now);
    const mocks = baseMocks({
      createItem: vi.fn(async (_op: string, input: Record<string, unknown>) =>
        makeItem({ id: `saved-${mocks.createItem.mock.calls.length}`, title: String(input.title ?? "") }),
      ),
    });
    const user = userEvent.setup();
    render(<QuickBar aiMode="local" defaultDay={today} />);
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    await user.click(screen.getByRole("button", { name: "加待办" }));
    const morning = screen.getByRole("button", { name: "上午 12:00" });
    const afternoon = screen.getByRole("button", { name: "下午 18:00" });
    expect(morning).toHaveAttribute("aria-pressed", "false");
    expect(afternoon).toHaveAttribute("aria-pressed", "false");
    await user.click(morning);
    expect(morning).toHaveAttribute("aria-pressed", "true");
    expect(morning.querySelector(".reminder-check")).not.toBeNull();
    await user.click(afternoon);
    expect(morning).toHaveAttribute("aria-pressed", "false");
    expect(afternoon).toHaveAttribute("aria-pressed", "true");
    await user.click(afternoon);
    expect(afternoon).toHaveAttribute("aria-pressed", "false");
    // 选择上午后改计划日到明天：未保存快捷时刻跟随新日期。
    await user.click(morning);
    await user.click(screen.getByRole("button", { name: "计划日期" }));
    fireEvent.change(screen.getByLabelText("选择计划日期"), { target: { value: tomorrow } });
    expect(morning).toHaveAttribute("aria-pressed", "true");
    fireEvent.change(input, { target: { value: "跟随改期" } });
    await user.click(screen.getByRole("button", { name: "添加待办" }));
    await waitFor(() => expect(mocks.createItem).toHaveBeenCalledTimes(1));
    expect(mocks.createItem.mock.calls[0]?.[1]).toMatchObject({
      title: "跟随改期",
      planDay: tomorrow,
      dueAt: null,
      remindOffsetMin: null,
      remindAt: localTimeIso(tomorrow, "12:00"),
    });

    // 下一条不选提醒直接保存：无提醒、无截止。
    await waitFor(() => expect(screen.getByLabelText("快捷输入")).not.toHaveAttribute("readonly"));
    await user.click(screen.getByRole("button", { name: "加待办" }));
    const input2 = screen.getByLabelText("独立待办标题") as HTMLTextAreaElement;
    fireEvent.change(input2, { target: { value: "无提醒" } });
    await user.click(screen.getByRole("button", { name: "添加待办" }));
    await waitFor(() => expect(mocks.createItem).toHaveBeenCalledTimes(2));
    expect(mocks.createItem.mock.calls[1]?.[1]).toMatchObject({
      title: "无提醒",
      dueAt: null,
      remindAt: null,
      remindOffsetMin: null,
    });
  });

  it.each(["仅截止", "自定义正午", "现在提醒"])("新建待办自定义时间 · %s", async (scenario) => {
    const today = todayIso();
    const tomorrow = addDays(today, 1);
    let now = localTimeIso(today, "09:00");
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const mocks = baseMocks();
    const user = userEvent.setup();
    render(<QuickBar aiMode="local" defaultDay={today} />);
    const input = await screen.findByLabelText("快捷输入");
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    await user.click(screen.getByRole("button", { name: "加待办" }));
    fireEvent.change(input, { target: { value: scenario } });
    await user.click(screen.getByRole("button", { name: "自定义" }));
    const picker = within(screen.getByRole("dialog", { name: "选择提醒" }));
    if (scenario === "仅截止") {
      await user.click(picker.getByRole("button", { name: "更多" }));
      fireEvent.change(picker.getByLabelText("可选截止时间"), { target: { value: today + "T16:00" } });
    } else {
      fireEvent.change(picker.getByLabelText("自定义提醒时间"), {
        target: { value: scenario === "自定义正午" ? "12:00" : "08:00" },
      });
    }
    await user.click(picker.getByRole("button", { name: "完成" }));
    if (scenario === "现在提醒") {
      await user.click(picker.getByRole("button", { name: "现在提醒" }));
      now += 120_000;
    }
    expect(screen.queryByRole("dialog", { name: "选择提醒" })).toBeNull();
    if (scenario === "自定义正午") {
      await user.click(screen.getByRole("button", { name: "计划日期" }));
      fireEvent.change(screen.getByLabelText("选择计划日期"), { target: { value: tomorrow } });
    }
    await user.click(screen.getByRole("button", { name: "添加待办" }));
    await waitFor(() => expect(mocks.createItem).toHaveBeenCalledTimes(1));
    expect(mocks.createItem.mock.calls[0]?.[1]).toMatchObject({
      planDay: scenario === "自定义正午" ? tomorrow : today,
      dueAt: scenario === "仅截止" ? localTimeIso(today, "16:00") : null,
      remindAt: scenario === "仅截止" ? null : scenario === "现在提醒" ? now : localTimeIso(today, "12:00"),
    });
  });

  it("已过快捷时刻置灰并提示；自定义取消恢复原值，清除提醒后保存为不提醒", async () => {
    const today = todayIso();
    const now = localTimeIso(today, "12:30");
    vi.spyOn(Date, "now").mockReturnValue(now);
    const mocks = baseMocks();
    const user = userEvent.setup();
    render(<QuickBar aiMode="local" defaultDay={today} />);
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    await user.click(screen.getByRole("button", { name: "加待办" }));
    const morning = screen.getByRole("button", { name: "上午 12:00" });
    expect(morning).toBeDisabled();
    expect(screen.getByText("今天 12:00 已过，可改日期")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "下午 18:00" })).not.toBeDisabled();
    // 先选择下午，再打开自定义并清除，然后取消：应保留下午选择。
    await user.click(screen.getByRole("button", { name: "下午 18:00" }));
    await user.click(screen.getByRole("button", { name: "自定义" }));
    const dialog = screen.getByRole("dialog", { name: "选择提醒" });
    await user.click(within(dialog).getByRole("button", { name: "清除提醒" }));
    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(screen.getByRole("button", { name: "下午 18:00" })).toHaveAttribute("aria-pressed", "true");
    // 再次打开自定义，清除并完成，再取消则不保留原快捷提醒。
    await user.click(screen.getByRole("button", { name: "自定义" }));
    const dialog2 = screen.getByRole("dialog", { name: "选择提醒" });
    await user.click(within(dialog2).getByRole("button", { name: "清除提醒" }));
    await user.click(within(dialog2).getByRole("button", { name: "完成" }));
    expect(screen.getByRole("button", { name: "下午 18:00" })).toHaveAttribute("aria-pressed", "false");
    fireEvent.change(input, { target: { value: "取消提醒" } });
    await user.click(screen.getByRole("button", { name: "添加待办" }));
    await waitFor(() => expect(mocks.createItem).toHaveBeenCalledTimes(1));
    expect(mocks.createItem.mock.calls[0]?.[1]).toMatchObject({
      title: "取消提醒",
      remindAt: null,
      dueAt: null,
    });
  });

  it("11:59 选上午、12:01 才保存：保留正文并给出 现在提醒 / 重新选择 / 不提醒，现在提醒只提交一次", async () => {
    const today = todayIso();
    let now = localTimeIso(today, "11:59");
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const mocks = baseMocks();
    const user = userEvent.setup();
    render(<QuickBar aiMode="local" defaultDay={today} />);
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    await user.click(screen.getByRole("button", { name: "加待办" }));
    await user.click(screen.getByRole("button", { name: "上午 12:00" }));
    fireEvent.change(input, { target: { value: "边界提醒待办" } });
    now = localTimeIso(today, "12:01");
    await user.click(screen.getByRole("button", { name: "添加待办" }));
    expect(mocks.createItem).not.toHaveBeenCalled();
    expect(input.value).toBe("边界提醒待办");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("已过去");
    expect(within(alert).getByRole("button", { name: "现在提醒" })).toBeInTheDocument();
    expect(within(alert).getByRole("button", { name: "重新选择" })).toBeInTheDocument();
    expect(within(alert).getByRole("button", { name: "不提醒" })).toBeInTheDocument();
    await user.click(within(alert).getByRole("button", { name: "现在提醒" }));
    await waitFor(() => expect(mocks.createItem).toHaveBeenCalledTimes(1));
    expect(mocks.createItem.mock.calls[0]?.[1]).toMatchObject({
      title: "边界提醒待办",
      remindAt: now,
      dueAt: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.createItem).toHaveBeenCalledTimes(1);
  });

  it("边界提示选择不提醒会保留正文并立即保存无提醒；选择重新选择会打开自定义", async () => {
    const today = todayIso();
    let now = localTimeIso(today, "11:59");
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const mocks = baseMocks();
    const user = userEvent.setup();
    const first = render(<QuickBar aiMode="local" defaultDay={today} />);
    let input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    await user.click(screen.getByRole("button", { name: "加待办" }));
    await user.click(screen.getByRole("button", { name: "上午 12:00" }));
    fireEvent.change(input, { target: { value: "不提醒仍保存" } });
    now = localTimeIso(today, "12:02");
    await user.click(screen.getByRole("button", { name: "添加待办" }));
    const alert = await screen.findByRole("alert");
    await user.click(within(alert).getByRole("button", { name: "不提醒" }));
    await waitFor(() => expect(mocks.createItem).toHaveBeenCalledTimes(1));
    expect(mocks.createItem.mock.calls[0]?.[1]).toMatchObject({
      title: "不提醒仍保存",
      remindAt: null,
    });
    first.unmount();

    now = localTimeIso(today, "11:59");
    render(<QuickBar aiMode="local" defaultDay={today} />);
    input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    await user.click(screen.getByRole("button", { name: "加待办" }));
    await user.click(screen.getByRole("button", { name: "上午 12:00" }));
    fireEvent.change(input, { target: { value: "重新选择" } });
    now = localTimeIso(today, "12:03");
    await user.click(screen.getByRole("button", { name: "添加待办" }));
    const alert2 = await screen.findByRole("alert");
    await user.click(within(alert2).getByRole("button", { name: "重新选择" }));
    expect(screen.getByRole("dialog", { name: "选择提醒" })).toBeInTheDocument();
    expect(input.value).toBe("重新选择");
    expect(mocks.createItem).toHaveBeenCalledTimes(1);
  });

  it("旧草稿的旧截止时间、相对提醒与绝对提醒不会被新版打开时清空", async () => {
    const today = todayIso();
    const future = addDays(today, 2);
    const relativeDraft = makeDraft({
      ownerKey: `new:quick:${today}`,
      body: "旧草稿相对提醒",
      contextJson: JSON.stringify({
        todo: true,
        todoDay: future,
        todoTime: "15:30",
        todoRemind: true,
        todoRemindAt: null,
        todoRemindOffsetMin: -10,
      }),
    });
    const mocks = baseMocks({ getDraft: vi.fn().mockResolvedValue(relativeDraft) });
    const user = userEvent.setup();
    render(<QuickBar aiMode="local" defaultDay={today} />);
    let input = (await screen.findByLabelText("独立待办标题")) as HTMLTextAreaElement;
    await waitFor(() => expect(input.value).toBe("旧草稿相对提醒"));
    await user.click(screen.getByRole("button", { name: "添加待办" }));
    await waitFor(() => expect(mocks.createItem).toHaveBeenCalledTimes(1));
    const dueAt = localTimeIso(future, "15:30");
    expect(mocks.createItem.mock.calls[0]?.[1]).toMatchObject({
      planDay: future,
      dueAt,
      remindOffsetMin: -10,
      remindAt: dueAt - 10 * 60_000,
    });
    cleanup();

    const absoluteAt = localTimeIso(future, "17:45");
    const absoluteDraft = makeDraft({
      ownerKey: `new:quick:${today}`,
      body: "旧草稿绝对提醒",
      contextJson: JSON.stringify({
        todo: true,
        todoDay: future,
        todoDueAt: dueAt,
        todoRemind: true,
        todoRemindAt: absoluteAt,
        todoRemindOffsetMin: null,
      }),
    });
    const mocks2 = baseMocks({ getDraft: vi.fn().mockResolvedValue(absoluteDraft) });
    render(<QuickBar aiMode="local" defaultDay={today} />);
    input = (await screen.findByLabelText("独立待办标题")) as HTMLTextAreaElement;
    await waitFor(() => expect(input.value).toBe("旧草稿绝对提醒"));
    await user.click(screen.getByRole("button", { name: "添加待办" }));
    await waitFor(() => expect(mocks2.createItem).toHaveBeenCalledTimes(1));
    expect(mocks2.createItem.mock.calls[0]?.[1]).toMatchObject({
      planDay: future,
      dueAt,
      remindAt: absoluteAt,
      remindOffsetMin: null,
    });
  });

  it("已有待办点铃铛：顺延项以今天为候选日且不改原计划日；快捷项晚于截止先确认", async () => {
    const today = todayIso();
    const prevDay = addDays(today, -1);
    const now = localTimeIso(today, "09:00");
    vi.spyOn(Date, "now").mockReturnValue(now);
    const carried = makeItem({
      id: "carried-edit",
      title: "顺延可改提醒",
      planDay: prevDay,
      originalDay: prevDay,
      dueAt: localTimeIso(today, "15:00"),
      remindAt: null,
    });
    const mocks = baseMocks({
      listItems: vi.fn().mockResolvedValue([carried]),
      todayView: vi.fn().mockResolvedValue(
        makeTodayView({
          today,
          planned: [makeTodayItem(carried, { isCarryover: true, originalPlanDay: prevDay, overdueDays: 1 })],
        }),
      ),
      updateItem: vi.fn(async (_op: string, id: string, _v: number, patch: ItemPatch) => ({
        ...carried,
        id,
        version: 2,
        remindAt: patch.remindAt ?? null,
        remindOffsetMin: patch.remindOffsetMin ?? null,
      })),
    });
    const user = userEvent.setup();
    render(<MainDock aiMode="local" />);
    await waitFor(() => expect(mocks.todayView).toHaveBeenCalled());
    await user.click(await screen.findByRole("button", { name: "修改提醒 顺延可改提醒" }));
    const dialog = await screen.findByRole("dialog", { name: "选择提醒" });
    const candidate = dialog.querySelector(".reminder-candidate-day") as HTMLElement;
    expect(candidate).toHaveAttribute("data-candidate-day", today);
    expect(candidate).toHaveTextContent("今天");
    expect(dialog).toHaveTextContent("原计划");
    expect(dialog).toHaveTextContent("不改原计划日");
    await user.click(within(dialog).getByRole("button", { name: "下午 18:00" }));
    // 18:00 晚于已有 15:00 截止：先明确确认，不立即写回。
    expect(mocks.updateItem).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("alert")).toHaveTextContent("晚于已有截止时间");
    await user.click(within(dialog).getByRole("button", { name: "仍要设置" }));
    await waitFor(() => expect(mocks.updateItem).toHaveBeenCalledTimes(1));
    expect(mocks.updateItem.mock.calls[0]?.[3]).toMatchObject({
      remindAt: localTimeIso(today, "18:00"),
      clearRemindOffset: true,
    });
    expect(mocks.updateItem.mock.calls[0]?.[3]).not.toHaveProperty("planDay");
  });

  it("设置页提供恢复默认位置与独立完成音效开关", async () => {
    const settings = makeSettingsMap({
      ...Object.fromEntries(defaultSettings.map((entry) => [entry.key, JSON.parse(entry.valueJson)])),
      "reminders.sound_enabled": false,
      "reminders.complete_sound_enabled": false,
    });
    const mocks = baseMocks({ getSettings: vi.fn().mockResolvedValue(settings) });
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} settings={settings} />);
    await user.click(screen.getByRole("button", { name: "恢复默认位置" }));
    await waitFor(() => expect(mocks.resetDockHandlePosition).toHaveBeenCalledTimes(1));
    const toggle = screen.getByLabelText("完成音效");
    expect(toggle).not.toBeChecked();
    await user.click(toggle);
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "reminders.complete_sound_enabled",
        "true",
      ),
    );
    await user.click(screen.getByRole("button", { name: "试听完成音" }));
    await waitFor(() => expect(mocks.playCompletionSound).toHaveBeenCalledTimes(1));
  });
});

describe("A.3a 回车键与唯一提交入口、退出语义", () => {
  it("普通/助手模式提交按钮位于工具栏最右且共用同一图形与类；助手窄窗仅留润色/翻译/更多", async () => {
    const mocks = baseMocks();
    const user = userEvent.setup();
    const first = render(<QuickBar aiMode="local" defaultDay="2026-12-22" />);
    const normalInput = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(normalInput).not.toHaveAttribute("readonly"));
    expect(document.querySelectorAll(".composer-tools .save-btn.quickbar-submit")).toHaveLength(1);
    expect(document.querySelector(".entry .control.quickbar-send")).toBeNull();
    const normalHtml = document.querySelector(".quickbar-submit")?.innerHTML;
    first.unmount();

    render(<QuickBar aiMode="ondemand" defaultDay="2026-12-22" />);
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    await user.click(screen.getByRole("button", { name: "✦ 助手" }));
    expect(document.querySelectorAll(".composer-tools .save-btn.quickbar-submit")).toHaveLength(1);
    expect(document.querySelector(".entry .control.quickbar-send")).toBeNull();
    const assistantButton = screen.getByRole("button", { name: "发送" });
    expect(assistantButton.className).toContain("save-btn");
    expect(assistantButton.className).toContain("quickbar-submit");
    expect(assistantButton.innerHTML).toBe(normalHtml);
    expect(screen.getByRole("button", { name: "润色" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "翻译" })).toBeInTheDocument();
    expect(mocks.getDraft).toHaveBeenCalled();
  });

  it("助手窄窗只露润色/翻译/更多，提交按钮固定最右且不被挤走", async () => {
    const mocks = baseMocks();
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return this.isConnected && this.classList?.contains("composer-tools") ? 280 : 0;
      },
    });
    try {
      const user = userEvent.setup();
      render(<QuickBar aiMode="ondemand" defaultDay="2026-12-22" />);
      const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
      await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
      const measured = screen.getByRole("toolbar", { name: "输入工具" });
      await user.click(screen.getByRole("button", { name: "✦ 助手" }));
      expect(screen.getByRole("toolbar", { name: "助手工具栏" })).toBe(measured);
      fireEvent(window, new Event("resize"));
      await waitFor(() =>
        expect(document.querySelectorAll(".assistant-suggestion")).toHaveLength(2),
      );
      expect(screen.getByRole("button", { name: "润色" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "翻译" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "分拣" })).toBeNull();
      expect(screen.getByRole("button", { name: "更多" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "发送" })).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "更多" }));
      expect(screen.getByRole("menuitem", { name: "分拣" })).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "退出 AI" }));
      await user.click(screen.getByRole("button", { name: "加待办" }));
      fireEvent(window, new Event("resize"));
      expect(screen.getByRole("toolbar", { name: "输入工具" })).toBe(measured);
      expect(measured).toHaveClass("density-tight");
      expect(measured.lastElementChild?.lastElementChild).toBe(
        screen.getByRole("button", { name: "添加待办" }),
      );
      expect(mocks.getDraft).toHaveBeenCalled();
    } finally {
      if (original) Object.defineProperty(HTMLElement.prototype, "clientWidth", original);
      else delete (HTMLElement.prototype as unknown as { clientWidth?: number }).clientWidth;
    }
  });

  it("普通保存、待办添加、助手发送共用提交入口；Shift+Enter、IME、长按和空输入不提交", async () => {
    const mocks = baseMocks();
    const user = userEvent.setup();
    const view = render(<QuickBar aiMode="ondemand" defaultDay="2026-12-22" />);
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    // 助手：空输入、长按、Shift+Enter、IME 组合均不提交。
    await user.click(screen.getByRole("button", { name: "✦ 助手" }));
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    expect(mocks.agentChat).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "第一问" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter", shiftKey: true });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter", repeat: true });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter", isComposing: true, keyCode: 229 });
    expect(mocks.agentChat).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(mocks.agentChat).toHaveBeenCalledTimes(1));
    expect(mocks.agentChat.mock.calls[0]?.[0]).toMatchObject({ message: "第一问", origin: "quick_bar" });
    await screen.findByText("收到");
    // 按钮点击走同一入口。
    fireEvent.change(input, { target: { value: "第二问" } });
    await user.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(mocks.agentChat).toHaveBeenCalledTimes(2));
    expect(mocks.agentChat.mock.calls[1]?.[0]).toMatchObject({ message: "第二问" });
    view.unmount();

    render(<QuickBar aiMode="local" defaultDay="2026-12-22" />);
    const plain = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(plain).not.toHaveAttribute("readonly"));
    fireEvent.change(plain, { target: { value: "Enter 保存" } });
    fireEvent.keyDown(plain, { key: "Enter", code: "Enter", shiftKey: true });
    expect(mocks.createNote).not.toHaveBeenCalled();
    fireEvent.keyDown(plain, { key: "Enter", code: "Enter", isComposing: true, keyCode: 229 });
    expect(mocks.createNote).not.toHaveBeenCalled();
    fireEvent.keyDown(plain, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(mocks.createNote).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByLabelText("快捷输入")).not.toHaveAttribute("readonly"));
    await user.click(screen.getByRole("button", { name: "加待办" }));
    const todoInput = screen.getByLabelText("独立待办标题") as HTMLTextAreaElement;
    fireEvent.change(todoInput, { target: { value: "按钮添加待办" } });
    await user.click(screen.getByRole("button", { name: "添加待办" }));
    await waitFor(() => expect(mocks.createItem).toHaveBeenCalledTimes(1));
    expect(mocks.createItem.mock.calls[0]?.[1]).toMatchObject({ title: "按钮添加待办" });
  });

  it("保留 // 带回前缀与当前文字，退出 AI 只去前缀带回当前文字，两者都不保存正式便签；Esc 恢复进入前草稿", async () => {
    const mocks = baseMocks();
    const user = userEvent.setup();
    render(<QuickBar aiMode="ondemand" defaultDay="2026-12-22" />);
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    fireEvent.change(input, { target: { value: "进入前草稿" } });
    await user.click(screen.getByRole("button", { name: "✦ 助手" }));
    fireEvent.change(input, { target: { value: "当前回答" } });
    await user.click(screen.getByRole("button", { name: "保留 //" }));
    expect(input.value).toBe("//当前回答");
    expect(document.querySelector(".entry")).toHaveAttribute("data-ai-active", "false");
    expect(mocks.createNote).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "✦ 助手" }));
    fireEvent.change(input, { target: { value: "//退出文字" } });
    await user.click(screen.getByRole("button", { name: "退出 AI" }));
    expect(input.value).toBe("退出文字");
    expect(document.querySelector(".entry")).toHaveAttribute("data-ai-active", "false");
    expect(mocks.createNote).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "✦ 助手" }));
    await user.keyboard("{Escape}");
    expect(input.value).toBe("退出文字");
    expect(document.querySelector(".entry")).toHaveAttribute("data-ai-active", "false");
    expect(mocks.createNote).not.toHaveBeenCalled();
  });
});

describe("A.3b 拉手默认位置入口与恢复默认位置", () => {
  it("拉手不再带长悬停 title，右键直接恢复默认位置，设置页也可恢复", async () => {
    const mocks = baseMocks();
    const user = userEvent.setup();
    render(<MainDock aiMode="local" />);
    await waitFor(() => expect(mocks.getDockCollapsed).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "收起到右侧" }));
    const handle = await screen.findByRole("button", { name: "展开主面板" });
    expect(handle).not.toHaveAttribute("title");
    expect(handle).toHaveAttribute("aria-describedby", "dock-handle-help");
    fireEvent.contextMenu(handle);
    await waitFor(() => expect(mocks.resetDockHandlePosition).toHaveBeenCalledTimes(1));
    expect(mocks.dockExpandRight).not.toHaveBeenCalled();
  });
});

describe("A.3c 完成反馈、全部完成、撤销与独立音效", () => {
  function completionSetup(initialItems: Item[], initialNotes: Note[] = []) {
    const today = todayIso();
    let itemState = initialItems.map((item) => ({ ...item }));
    const completedAtById = new Map<string, number>();
    const makeView = (): TodayView => {
      const open = itemState.filter((item) => item.status === "open");
      const done = itemState.filter((item) => item.status === "done");
      return makeTodayView({
        today,
        planned: open.map((item) => makeTodayItem(item)),
        completedToday: done.map((item) => makeTodayItem(item)),
      });
    };
    const mocks = baseMocks({
      listItems: vi.fn(async () => itemState.map((item) => ({ ...item }))),
      listNotes: vi.fn(async () => initialNotes.map((note) => ({ ...note }))),
      todayView: vi.fn(async () => makeView()),
      completeItem: vi.fn(async (_op: string, id: string, version: number) => {
        itemState = itemState.map((item) =>
          item.id === id
            ? {
                ...item,
                version: version + 1,
                status: "done" as const,
                completedAt: completedAtById.get(id) ?? Date.now(),
              }
            : item,
        );
        return itemState.find((item) => item.id === id)!;
      }),
      updateItem: vi.fn(async (_op: string, id: string, version: number, patch: ItemPatch) => {
        itemState = itemState.map((item) =>
          item.id === id
            ? { ...item, ...(patch.status ? { status: patch.status } : {}), version: version + 1 }
            : item,
        );
        return itemState.find((item) => item.id === id)!;
      }),
      deleteItem: vi.fn(async (_op: string, id: string) => {
        itemState = itemState.filter((item) => item.id !== id);
      }),
    });
    const restoreAllOpen = () => {
      itemState = initialItems.map((item) => ({ ...item }));
    };
    mocks.undoBatch.mockImplementation(async () => {
      restoreAllOpen();
      return { sourceBatchId: "batch-1", undoBatchId: "batch-2", restored: [] };
    });
    return { mocks, today, itemState: () => itemState, restoreAllOpen };
  }

  it("完成最后一条：计数实色反白、8 片纸屑约 500ms、160ms 划线再 160ms 收拢，完成后进入已完成盒", async () => {
    const task = makeItem({ id: "single", title: "唯一任务", planDay: todayIso() });
    const { mocks } = completionSetup([task]);
    const user = userEvent.setup();
    render(<MainDock aiMode="local" completionSoundEnabled />);
    await waitFor(() => expect(mocks.todayView).toHaveBeenCalled());
    const check = await screen.findByRole("checkbox", { name: "完成 唯一任务" });
    await user.click(check);
    await waitFor(() => expect(mocks.completeItem).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.playCompletionSound).toHaveBeenCalledTimes(1));
    const allDoneCount = await waitForHeaderCount(/已完成 1 \/ 1/);
    expect(allDoneCount).toHaveClass("is-all-done");
    expect(allDoneCount).toHaveAttribute("data-all-done", "true");
    const confetti = screen.getByTestId("completion-confetti");
    expect(confetti.querySelectorAll("i")).toHaveLength(8);
    // 完成后保留短暂只读离场卡（划线 → 收拢），随后移除。
    const departing = document.querySelector(".a3-card.is-completing") as HTMLElement;
    expect(departing).not.toBeNull();
    expect(departing.dataset.completing).toMatch(/strike|collapse/);
    await waitFor(
      () => expect(departing).toHaveClass("phase-collapse"),
      { timeout: 1000 },
    );
    await waitFor(
      () => expect(document.querySelector(".a3-card.is-completing")).toBeNull(),
      { timeout: 1000 },
    );
    // 已完成盒保留条目与重开入口；纸屑约 500ms 消失。
    const completedBox = screen.getByLabelText("已完成盒子");
    expect(completedBox).toHaveTextContent("唯一任务");
    expect(within(completedBox).getByRole("checkbox", { name: "重新打开 唯一任务" })).toBeChecked();
    await waitFor(() => expect(screen.queryByTestId("completion-confetti")).toBeNull(), {
      timeout: 1200,
    });
  });

  it("撤销立即取消未完成动画与纸屑并恢复原卡；失败不响铃不庆祝且保留原卡正文", async () => {
    const firstTask = makeItem({ id: "undo-task", title: "可撤销任务", planDay: todayIso() });
    const setup = completionSetup([firstTask]);
    const user = userEvent.setup();
    const first = render(<MainDock aiMode="local" completionSoundEnabled />);
    await waitFor(() => expect(setup.mocks.todayView).toHaveBeenCalled());
    await user.click(await screen.findByRole("checkbox", { name: "完成 可撤销任务" }));
    await waitFor(() => expect(document.querySelector(".a3-card.is-completing")).not.toBeNull());
    const undo = await screen.findByRole("button", { name: "撤销" });
    await user.click(undo);
    expect(document.querySelector(".a3-card.is-completing")).toBeNull();
    expect(screen.queryByTestId("completion-confetti")).toBeNull();
    await waitFor(() => expect(setup.mocks.undoBatch).toHaveBeenCalledWith("batch-1"));
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "完成 可撤销任务" })).not.toBeChecked(),
    );
    first.unmount();

    const failTask = makeItem({ id: "fail-task", title: "失败任务", planDay: todayIso() });
    const failMocks = baseMocks({
      listItems: vi.fn().mockResolvedValue([failTask]),
      todayView: vi.fn().mockResolvedValue(
        makeTodayView({ today: todayIso(), planned: [makeTodayItem(failTask)] }),
      ),
      completeItem: vi.fn().mockRejectedValue(new Error("磁盘暂时不可写")),
    });
    render(<MainDock aiMode="local" completionSoundEnabled />);
    await waitFor(() => expect(failMocks.todayView).toHaveBeenCalled());
    const failCheck = await screen.findByRole("checkbox", { name: "完成 失败任务" });
    await user.click(failCheck);
    await waitFor(() => expect(failMocks.completeItem).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/完成失败/)).toBeInTheDocument();
    expect(screen.getByText("失败任务")).toBeInTheDocument();
    expect(failCheck).not.toBeChecked();
    expect(document.querySelector(".a3-card.is-completing")).toBeNull();
    expect(screen.queryByTestId("completion-confetti")).toBeNull();
    expect(failMocks.playCompletionSound).not.toHaveBeenCalled();
  });

  it("连续勾选三条不互相阻塞、按条目去重并合并轻音；重开/切换日期/删除剩余项目都不庆祝", async () => {
    const now = localTimeIso(todayIso(), "10:00");
    vi.spyOn(Date, "now").mockReturnValue(now);
    const tasks = [1, 2, 3].map((index) =>
      makeItem({ id: `multi-${index}`, title: `连续任务${index}`, planDay: todayIso() }),
    );
    const setup = completionSetup(tasks);
    render(<MainDock aiMode="local" completionSoundEnabled />);
    await waitFor(() => expect(setup.mocks.todayView).toHaveBeenCalled());
    const checks = await screen.findAllByRole("checkbox", { name: /完成 连续任务/ });
    expect(checks).toHaveLength(3);
    // 同一个同步批次连续勾选三条：都应立刻进入各自写入，而不是全局锁住其他卡片。
    checks.forEach((check) => fireEvent.click(check));
    await waitFor(() => expect(setup.mocks.completeItem).toHaveBeenCalledTimes(3));
    expect(await waitForHeaderCount(/已完成 3 \/ 3/)).toHaveClass("is-all-done");
    await waitFor(() => expect(screen.getByTestId("completion-confetti")).toBeInTheDocument());
    expect(setup.mocks.playCompletionSound).toHaveBeenCalledTimes(1);
    // 同一批连续操作只有一组庆祝；重开任一已完成条目会立即取消纸屑。
    const completedBox = screen.getByLabelText("已完成盒子");
    const reopen = within(completedBox).getAllByRole("checkbox", { name: /重新打开 连续任务/ })[0]!;
    await userEvent.setup().click(reopen);
    expect(screen.queryByTestId("completion-confetti")).toBeNull();
    cleanup();

    // 删除剩余未完成项后即使计数变为 1/1 也不庆祝。
    const doneTask = makeItem({
      id: "done-rest",
      title: "已完成项",
      planDay: todayIso(),
      status: "done",
      completedAt: now - 1000,
    });
    const openLeft = makeItem({ id: "open-left", title: "待删除项", planDay: todayIso() });
    const deleteSetup = completionSetup([doneTask, openLeft]);
    const user = userEvent.setup();
    render(<MainDock aiMode="local" completionSoundEnabled />);
    await waitFor(() => expect(deleteSetup.mocks.todayView).toHaveBeenCalled());
    const card = (await screen.findByText("待删除项")).closest("li.a3-card") as HTMLElement;
    await user.click(within(card).getByRole("button", { name: "更多 待删除项" }));
    await user.click(screen.getByRole("menuitem", { name: "删除" }));
    await waitFor(() => expect(deleteSetup.mocks.deleteItem).toHaveBeenCalledTimes(1));
    expect(await waitForHeaderCount(/已完成 1 \/ 1/)).toHaveClass("is-all-done");
    expect(screen.queryByTestId("completion-confetti")).toBeNull();
    expect(deleteSetup.mocks.playCompletionSound).not.toHaveBeenCalled();
  });

  it("减少动效直接静态切换且禁用纸屑，但完成音效仍按独立开关播放", async () => {
    const task = makeItem({ id: "reduce-task", title: "减少动效任务", planDay: todayIso() });
    const { mocks } = completionSetup([task]);
    const user = userEvent.setup();
    render(<MainDock aiMode="local" reduceMotion completionSoundEnabled />);
    await waitFor(() => expect(mocks.todayView).toHaveBeenCalled());
    await user.click(await screen.findByRole("checkbox", { name: "完成 减少动效任务" }));
    await waitFor(() => expect(mocks.completeItem).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.playCompletionSound).toHaveBeenCalledTimes(1));
    expect(await waitForHeaderCount(/已完成 1 \/ 1/)).toHaveClass("is-all-done");
    expect(document.querySelector(".a3-card.is-completing")).toBeNull();
    expect(screen.queryByTestId("completion-confetti")).toBeNull();
    expect(screen.getByLabelText("已完成盒子")).toHaveTextContent("减少动效任务");
  });

  it("普通便签完成仍走 updateNote 与 5 秒撤销，显示只读离场卡并进入已完成盒", async () => {
    const today = todayIso();
    const activeNote = makeNote({
      id: "note-complete",
      day: today,
      body: "普通便签划掉正文",
      color: "coral",
      version: 1,
      createdAt: localTimeIso(today, "08:30"),
    });
    let noteState = [{ ...activeNote }];
    const completedAtById = new Map<string, number>();
    const mocks = baseMocks({
      listNotes: vi.fn(async () => noteState.map((note) => ({ ...note }))),
      updateNote: vi.fn(async (_op: string, id: string, version: number, patch: { done?: boolean }) => {
        const stamp = patch.done ? Date.now() : null;
        if (stamp !== null) completedAtById.set(id, stamp);
        noteState = noteState.map((note) =>
          note.id === id
            ? { ...note, version: version + 1, completedAt: stamp }
            : note,
        );
        return noteState.find((note) => note.id === id)!;
      }),
    });
    const user = userEvent.setup();
    render(<MainDock aiMode="local" completionSoundEnabled />);
    await waitFor(() => expect(mocks.listNotes).toHaveBeenCalled());
    await user.click(await screen.findByRole("checkbox", { name: "完成便签 普通便签划掉正文" }));
    await waitFor(() =>
      expect(mocks.updateNote).toHaveBeenCalledWith(expect.any(String), "note-complete", 1, {
        done: true,
      }),
    );
    await waitFor(() => expect(mocks.playCompletionSound).toHaveBeenCalledTimes(1));
    const count = await waitForHeaderCount(/已完成 1 \/ 1/);
    expect(count).toHaveClass("is-all-done");
    expect(document.querySelector(".a3-card.is-completing")).not.toBeNull();
    const completedBox = await screen.findByLabelText("已完成盒子");
    expect(completedBox).toHaveTextContent("普通便签划掉正文");
    await waitFor(
      () => expect(document.querySelector(".a3-card.is-completing")).toBeNull(),
      { timeout: 1000 },
    );
    // 完成音效默认关闭：未传 completionSoundEnabled 时不调用。
    cleanup();
    noteState = [{ ...activeNote, version: 1, completedAt: null }];
    const silentMocks = baseMocks({
      listNotes: vi.fn(async () => noteState.map((note) => ({ ...note }))),
      updateNote: vi.fn(async (_op: string, id: string, version: number) => {
        noteState = noteState.map((note) =>
          note.id === id ? { ...note, version: version + 1, completedAt: Date.now() } : note,
        );
        return noteState.find((note) => note.id === id)!;
      }),
    });
    render(<MainDock aiMode="local" />);
    await waitFor(() => expect(silentMocks.listNotes).toHaveBeenCalled());
    await user.click(await screen.findByRole("checkbox", { name: "完成便签 普通便签划掉正文" }));
    await waitFor(() => expect(silentMocks.updateNote).toHaveBeenCalledTimes(1));
    expect(silentMocks.playCompletionSound).not.toHaveBeenCalled();
  });

  it("应用启动时已是全部完成只显示静态状态，不触发纸屑或完成音效", async () => {
    const doneTask = makeItem({
      id: "already-done",
      title: "启动前已完成",
      planDay: todayIso(),
      status: "done",
      completedAt: Date.now() - 5000,
    });
    const { mocks } = completionSetup([doneTask]);
    render(<MainDock aiMode="local" completionSoundEnabled />);
    await waitFor(() => expect(mocks.todayView).toHaveBeenCalled());
    expect(await waitForHeaderCount(/已完成 1 \/ 1/)).toHaveClass("is-all-done");
    expect(screen.queryByTestId("completion-confetti")).toBeNull();
    expect(mocks.playCompletionSound).not.toHaveBeenCalled();
  });
});
