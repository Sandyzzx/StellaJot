import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { setEventSubscriber } from "../ipc/client";
import type { DomainEventName } from "../ipc/types";
import { OrbitRim } from "../components/OrbitRim";
import { Tip, computeTooltipPosition } from "../components/Tooltip";
import { todayIso, weekdayLabel } from "../lib/format";
import { MainDock } from "../windows/MainDock";
import { QuickBar } from "../windows/QuickBar";
import { SettingsDrawer } from "../windows/SettingsDrawer";
import {
  defaultSettings,
  installApi,
  makeAttachment,
  makeDraft,
  makeNote,
  makeParseResult,
  makeSettingsMap,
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

function baseApi(overrides: Record<string, unknown> = {}) {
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
    deleteDraft: vi.fn(async (_op: string, draftId: string) => {
      for (const [key, value] of drafts) if (value.id === draftId) drafts.delete(key);
    }),
    listDrafts: vi.fn(async () => Array.from(drafts.values())),
    listAttachments: vi.fn().mockResolvedValue([]),
    addAttachmentBytes: vi.fn().mockResolvedValue(
      makeAttachment({ id: "att-new", draftId: "draft-1", noteId: null }),
    ),
    deleteAttachment: vi.fn().mockResolvedValue(undefined),
    updateOcrText: vi.fn().mockResolvedValue({ applied: true, reason: null, attachment: null }),
    triggerOcr: vi.fn().mockResolvedValue({}),
    runOcrJobs: vi.fn().mockResolvedValue([]),
    parseTime: vi.fn().mockResolvedValue(makeParseResult()),
    createNote: vi.fn(async (_op: string, input: { body: string; day: string; color?: string }) =>
      makeNote({ id: "note-saved", body: input.body, day: input.day, color: input.color ?? "none" }),
    ),
    commitDraftToNote: vi.fn(
      async (_op: string, _id: string, _v: number, input: { body: string; day: string }) =>
        makeNote({ id: "note-saved", body: input.body, day: input.day }),
    ),
    commitDraftToNoteUpdate: vi.fn(
      async (_op: string, _draftId: string, _dv: number, noteId: string, _nv: number, patch: { body: string }) =>
        makeNote({ id: noteId, body: patch.body, version: 2 }),
    ),
    createItem: vi.fn().mockResolvedValue(makeNote()),
    updateNote: vi.fn().mockResolvedValue(makeNote({ version: 2 })),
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
      version: "0.1.2-dev",
      baseVersion: "0.1.2",
      dirty: true,
      commit: "abc1234",
      commitCount: 9,
      display: "0.1.2（开发版 · abc1234）",
    }),
    getAiConfigStatus: vi.fn().mockRejectedValue(new Error("未配置")),
    listAiModels: vi.fn().mockResolvedValue({
      models: ["deepseek-chat", "a-very-long-custom-model-name-that-needs-full-width"],
      endpoint: "https://api.deepseek.com/models",
      latencyMs: 12,
    }),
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
    getBatchForOperation: vi.fn().mockResolvedValue("batch-1"),
    undoBatch: vi.fn().mockResolvedValue({ sourceBatchId: "batch-1", undoBatchId: "batch-2", restored: [] }),
    exportToday: vi.fn().mockResolvedValue({ path: "today.md", count: 1, skipped: 0 }),
    exportDay: vi.fn().mockResolvedValue({ path: "day.md", count: 2, skipped: 0 }),
    ...overrides,
  };
  installApi(mocks);
  return mocks as Record<string, ReturnType<typeof vi.fn>> & typeof mocks;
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

function pointerEvent(type: string, init: { screenY: number; buttons?: number; button?: number }) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: init.button ?? 0,
    buttons: init.buttons ?? 0,
    clientY: 12,
    screenY: init.screenY,
  });
  Object.defineProperties(event, {
    pointerId: { value: 7 },
    isPrimary: { value: true },
    pointerType: { value: "mouse" },
  });
  return event;
}

async function renderReadyQuickBar(props: Record<string, unknown> = {}) {
  const view = render(<QuickBar aiMode="ondemand" defaultDay="2026-12-21" {...props} />);
  const input = (await screen.findByLabelText(
    props.todo ? "独立待办标题" : "快捷输入",
  )) as HTMLTextAreaElement;
  await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
  return { ...view, input };
}

describe("A.2 悬停提示只显示一条且可避让", () => {
  it("computeTooltipPosition 上方优先、贴边水平夹紧、96 高浮窗不裁切也不盖住按钮", () => {
    const top = computeTooltipPosition(
      { left: 100, top: 200, right: 140, bottom: 226, width: 40, height: 26 },
      { width: 80, height: 24 },
      { width: 440, height: 600 },
    );
    expect(top.placement).toBe("top");
    expect(top.left).toBe(80);
    expect(top.top).toBe(170);
    expect(top.top + 24).toBeLessThanOrEqual(200 - 6);

    const leftEdge = computeTooltipPosition(
      { left: 2, top: 60, right: 24, bottom: 86, width: 22, height: 26 },
      { width: 120, height: 24 },
      { width: 320, height: 96 },
    );
    expect(leftEdge.placement).toBe("top");
    expect(leftEdge.left).toBeGreaterThanOrEqual(4);
    expect(leftEdge.top).toBeGreaterThanOrEqual(4);
    expect(leftEdge.top + 24).toBeLessThanOrEqual(96 - 4);
    expect(leftEdge.top + 24).toBeLessThanOrEqual(60 - 6);

    const bottom = computeTooltipPosition(
      { left: 200, top: 4, right: 230, bottom: 30, width: 30, height: 26 },
      { width: 100, height: 24 },
      { width: 320, height: 96 },
    );
    expect(bottom.placement).toBe("bottom");
    expect(bottom.top).toBe(36);
    expect(bottom.top + 24).toBeLessThanOrEqual(96 - 4);
    expect(bottom.left + 100).toBeLessThanOrEqual(320 - 4);
  });

  it("Tip 悬停 400ms 后显示、键盘聚焦立即显示、全窗口只留一条，移走/点击/Esc/输入即消失", () => {
    vi.useFakeTimers();
    try {
      render(
        <div>
          <Tip text="第一个提示">
            <button type="button">甲</button>
          </Tip>
          <Tip text="第二个提示">
            <button type="button">乙</button>
          </Tip>
          <input aria-label="输入区" />
        </div>,
      );
      const first = screen.getByRole("button", { name: "甲" });
      const second = screen.getByRole("button", { name: "乙" });
      fireEvent.pointerEnter(first);
      act(() => {
        vi.advanceTimersByTime(399);
      });
      expect(screen.queryByRole("tooltip")).toBeNull();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(screen.getAllByRole("tooltip")).toHaveLength(1);
      expect(screen.getByRole("tooltip")).toHaveTextContent("第一个提示");
      expect(first).toHaveAttribute("aria-describedby", screen.getByRole("tooltip").id);
      fireEvent.pointerLeave(first);
      expect(screen.queryByRole("tooltip")).toBeNull();

      fireEvent.focus(first);
      expect(screen.getByRole("tooltip")).toHaveTextContent("第一个提示");
      fireEvent.focus(second);
      expect(screen.getAllByRole("tooltip")).toHaveLength(1);
      expect(screen.getByRole("tooltip")).toHaveTextContent("第二个提示");

      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByRole("tooltip")).toBeNull();
      fireEvent.focus(second);
      expect(screen.getByRole("tooltip")).toBeInTheDocument();
      fireEvent.pointerDown(document.body);
      expect(screen.queryByRole("tooltip")).toBeNull();
      fireEvent.focus(second);
      fireEvent.keyDown(screen.getByLabelText("输入区"), { key: "a" });
      expect(screen.queryByRole("tooltip")).toBeNull();
      fireEvent.focus(second);
      fireEvent.blur(second);
      expect(screen.queryByRole("tooltip")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("宽窗有文字时不重复说明，只有图标时给出对应提示；日期与色点补充完整名称/日期", async () => {
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList?.contains("composer-tools") ? 420 : 0;
      },
    });
    try {
      baseApi();
      const { input } = await renderReadyQuickBar({ aiMode: "ondemand", colorConfig });
      const fullDate = `保存到 2026-12-21（${weekdayLabel("2026-12-21")}）`;
      const todo = screen.getByRole("button", { name: "加待办" });
      const shot = screen.getByRole("button", { name: "截图" });
      const caret = screen.getByRole("button", { name: "选择本地图片" });
      const star = screen.getByRole("button", { name: "✦ 助手" });
      const date = screen.getByRole("button", { name: "保存日期" });
      const save = screen.getByRole("button", { name: "保存便签" });
      for (const button of [todo, shot, caret, star, date, save]) {
        expect(button).not.toHaveAttribute("title");
        expect(button).not.toHaveAttribute("data-tip");
      }
      expect(todo).toHaveTextContent("待办");
      fireEvent.focus(todo);
      expect(screen.queryByRole("tooltip")).toBeNull();
      fireEvent.blur(todo);

      fireEvent.focus(shot);
      expect(screen.getAllByRole("tooltip")).toHaveLength(1);
      expect(screen.getByRole("tooltip")).toHaveTextContent("输入 /.");
      fireEvent.focus(star);
      expect(screen.getAllByRole("tooltip")).toHaveLength(1);
      expect(screen.getByRole("tooltip")).toHaveTextContent("输入 //");
      fireEvent.focus(save);
      expect(screen.getByRole("tooltip")).toHaveTextContent("保存便签 · Enter");
      fireEvent.focus(date);
      expect(screen.getByRole("tooltip")).toHaveTextContent(fullDate);
      fireEvent.focus(screen.getByRole("button", { name: "无色" }));
      expect(screen.getByRole("tooltip")).toHaveTextContent("无色");
      fireEvent.focus(screen.getByRole("button", { name: "颜色 珊瑚红" }));
      expect(screen.getByRole("tooltip")).toHaveTextContent("珊瑚红");
      fireEvent.blur(screen.getByRole("button", { name: "颜色 珊瑚红" }));
      // 保持输入值不变，避免未使用变量告警
      expect(input.value).toBe("");
    } finally {
      if (original) Object.defineProperty(HTMLElement.prototype, "clientWidth", original);
      else delete (HTMLElement.prototype as unknown as { clientWidth?: number }).clientWidth;
    }
  });

  it("窄窗只精简文字：待办/截图/助手/保存提供图标态提示，色点规则不变", async () => {
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList?.contains("composer-tools") ? 280 : 0;
      },
    });
    try {
      baseApi();
      await renderReadyQuickBar({ aiMode: "ondemand", colorConfig });
      await waitFor(() => expect(document.querySelectorAll(".tool-label")).toHaveLength(0));
      const todo = screen.getByRole("button", { name: "加待办" });
      fireEvent.focus(todo);
      expect(screen.getByRole("tooltip")).toHaveTextContent("加待办");
      fireEvent.focus(screen.getByRole("button", { name: "截图" }));
      expect(screen.getByRole("tooltip")).toHaveTextContent("截图 · /.");
      fireEvent.focus(screen.getByRole("button", { name: "选择本地图片" }));
      expect(screen.getByRole("tooltip")).toHaveTextContent("选择本地图片");
      fireEvent.focus(screen.getByRole("button", { name: "✦ 助手" }));
      expect(screen.getByRole("tooltip")).toHaveTextContent("唤醒助手 · //");
      fireEvent.focus(screen.getByRole("button", { name: "保存便签" }));
      expect(screen.getByRole("tooltip")).toHaveTextContent("保存便签 · Enter");
      fireEvent.focus(screen.getByRole("button", { name: "保存日期" }));
      expect(screen.getByRole("tooltip")).toHaveTextContent(
        `保存到 2026-12-21（${weekdayLabel("2026-12-21")}）`,
      );
      // 切到待办后图标态提示随状态变化
      fireEvent.click(todo);
      const todoActive = screen.getByRole("button", { name: "记便签" });
      fireEvent.focus(todoActive);
      expect(screen.getAllByRole("tooltip")).toHaveLength(1);
      expect(screen.getByRole("tooltip")).toHaveTextContent("切回便签");
      fireEvent.focus(screen.getByRole("button", { name: "添加待办" }));
      expect(screen.getByRole("tooltip")).toHaveTextContent("添加待办 · Enter");
    } finally {
      if (original) Object.defineProperty(HTMLElement.prototype, "clientWidth", original);
      else delete (HTMLElement.prototype as unknown as { clientWidth?: number }).clientWidth;
    }
  });
});

describe("A.2 输入框单一外轮廓与助手流光", () => {
  it("空闲不渲染内框；助手保留靛紫边线，减少动效时只有静态边线而无流光", () => {
    const idle = render(<OrbitRim active={false} />);
    expect(idle.container.querySelector(".orbit-edge")).toBeNull();
    expect(idle.container.querySelector(".orbit-arc")).toBeNull();
    idle.unmount();

    const active = render(<OrbitRim active />);
    expect(active.container.querySelector(".orbit-edge")).not.toBeNull();
    expect(active.container.querySelector(".orbit-arc")).not.toBeNull();
    active.unmount();

    const reduced = render(<OrbitRim active reduceMotion />);
    expect(reduced.container.querySelector(".orbit-edge")).not.toBeNull();
    expect(reduced.container.querySelector(".orbit-arc")).toBeNull();
  });
});

describe("A.2 输入框反馈与连续输入优先", () => {
  it("保存后光标留在起点、占位隐去、只保留一行「已保存 撤销」；组词/输入/助手立即让位", async () => {
    baseApi();
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 1;
    });
    try {
      const { input } = await renderReadyQuickBar({ aiMode: "ondemand" });
      fireEvent.change(input, { target: { value: "第一条" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      expect(await screen.findByText("已保存")).toBeInTheDocument();
      const feedback = document.querySelector(".entry .saved-feedback.in-place") as HTMLElement;
      expect(feedback).not.toBeNull();
      expect(feedback.textContent).toContain("已保存");
      expect(within(feedback).getByRole("button", { name: "撤销" })).toBeInTheDocument();
      expect(document.querySelector(".entry")).toHaveClass("has-saved-feedback");
      expect(input.value).toBe("");
      await waitFor(() => expect(document.activeElement).toBe(input));
      expect(input.selectionStart).toBe(0);
      expect(input.selectionEnd).toBe(0);

      fireEvent.compositionStart(input);
      expect(screen.queryByText("已保存")).toBeNull();
      expect(document.querySelector(".entry")).not.toHaveClass("has-saved-feedback");
      fireEvent.compositionEnd(input);

      fireEvent.change(input, { target: { value: "第二条" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      expect(await screen.findByText("已保存")).toBeInTheDocument();
      await userEvent.setup().click(screen.getByRole("button", { name: "✦ 助手" }));
      expect(screen.queryByText("已保存")).toBeNull();
      expect(input).toHaveAttribute("placeholder", "想让我帮你做什么？");
    } finally {
      raf.mockRestore();
    }
  });

  it("粘贴图片/添加附件立即让位；保存失败保留原文并显示原因与重试", async () => {
    const mocks = baseApi();
    const first = await renderReadyQuickBar({ aiMode: "local" });
    fireEvent.change(first.input, { target: { value: "待粘贴前保存" } });
    fireEvent.keyDown(first.input, { key: "Enter", code: "Enter" });
    expect(await screen.findByText("已保存")).toBeInTheDocument();
    const file = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
    fireEvent.paste(first.input, {
      clipboardData: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
        files: [file],
      },
    });
    expect(screen.queryByText("已保存")).toBeNull();
    await waitFor(() => expect(mocks.addAttachmentBytes).toHaveBeenCalled());
    first.unmount();

    baseApi({
      createNote: vi.fn().mockRejectedValue(new Error("数据库锁定")),
      commitDraftToNote: vi.fn().mockRejectedValue(new Error("数据库锁定")),
    });
    const second = await renderReadyQuickBar({ aiMode: "local" });
    fireEvent.change(second.input, { target: { value: "失败也要保留原文" } });
    fireEvent.keyDown(second.input, { key: "Enter", code: "Enter" });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("保存失败，原文已保留");
    expect(alert).toHaveTextContent("数据库锁定");
    expect(within(alert).getByRole("button", { name: "重试" })).toBeInTheDocument();
    expect(second.input.value).toBe("失败也要保留原文");
  });

  it("插入识别文字反馈也在正文行内靠右显示，开始输入立即让位", async () => {
    const draft = makeDraft({ id: "draft-ocr", ownerKey: "new:quick:2026-12-21" });
    const attachment = makeAttachment({
      id: "att-ocr",
      draftId: draft.id,
      noteId: null,
      ocrStatus: "done",
      ocrRaw: "识别出的原文",
    });
    baseApi({
      getDraft: vi.fn().mockResolvedValue(draft),
      listAttachments: vi.fn().mockResolvedValue([attachment]),
      saveDraft: vi.fn().mockResolvedValue(draft),
    });
    const { input } = await renderReadyQuickBar({ aiMode: "local" });
    await waitFor(() => expect(input.value).toBe(""));
    await userEvent.setup().click(await screen.findByRole("button", { name: "提取文字" }));
    const editor = await screen.findByLabelText(/识别文字校对/) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "识别出的原文" } });
    editor.setSelectionRange(0, 6);
    fireEvent.select(editor);
    await userEvent.setup().click(screen.getByRole("button", { name: "插入选中内容" }));
    await waitFor(() => expect(input.value).toBe("识别出的原文"));
    const feedback = document.querySelector(".entry .saved-feedback.insert-feedback-inline");
    expect(feedback).not.toBeNull();
    expect(feedback).toHaveTextContent("已插入识别文字");
    expect(within(feedback as HTMLElement).getByRole("button", { name: "撤销插入" })).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "识别出的原文继续写" } });
    const entry = document.querySelector(".entry") as HTMLElement;
    expect(within(entry).queryByText("已插入识别文字")).toBeNull();
    expect(within(entry).queryByRole("button", { name: "撤销插入" })).toBeNull();
    expect(input.value).toBe("识别出的原文继续写");
  });
});

describe("A.2 侧栏手与异步收边保护", () => {
  async function renderDock(overrides: Record<string, unknown> = {}) {
    const mocks = baseApi(overrides);
    const events = captureEvents();
    render(<MainDock aiMode="local" />);
    await waitFor(() => expect(mocks.todayView).toHaveBeenCalled());
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    return { mocks, events, input };
  }

  function installHandleCapture(handle: HTMLElement) {
    (handle as HTMLElement & { setPointerCapture: (id: number) => void }).setPointerCapture = vi.fn();
    (handle as HTMLElement & { hasPointerCapture: (id: number) => boolean }).hasPointerCapture = vi.fn(() => false);
    (handle as HTMLElement & { releasePointerCapture: (id: number) => void }).releasePointerCapture = vi.fn();
  }

  it("拉手只认从拉手开始的主键手势；悬停/无按压/移出/取消/丢捕获/失焦都会归位并释放保护", async () => {
    const { mocks } = await renderDock();
    await userEvent.setup().click(screen.getByRole("button", { name: "收起到右侧" }));
    await waitFor(() => expect(mocks.dockCollapseRight).toHaveBeenCalledTimes(1));
    const handle = await screen.findByRole("button", { name: "展开主面板" });
    expect(handle).not.toHaveAttribute("title");
    expect(handle).not.toHaveAttribute("data-tip");
    expect(handle).toHaveAttribute("aria-describedby", "dock-handle-help");
    expect(document.getElementById("dock-handle-help")?.textContent).toContain("拖动");
    installHandleCapture(handle);

    // 仅悬停/移动、右键、未达阈值：不移动、不创建保护
    fireEvent(handle, pointerEvent("pointermove", { screenY: 260, buttons: 1 }));
    fireEvent(handle, pointerEvent("pointerdown", { screenY: 200, button: 2, buttons: 2 }));
    expect(mocks.dockDeferBegin).not.toHaveBeenCalled();
    expect(mocks.dockMoveHandle).not.toHaveBeenCalled();

    fireEvent(handle, pointerEvent("pointerdown", { screenY: 200, buttons: 1 }));
    expect(mocks.dockDeferBegin).toHaveBeenCalledWith("dragging", expect.any(String));
    const firstToken = mocks.dockDeferBegin.mock.calls[0]?.[1];
    fireEvent(handle, pointerEvent("pointermove", { screenY: 204, buttons: 1 }));
    expect(mocks.dockMoveHandle).not.toHaveBeenCalled();
    fireEvent(handle, pointerEvent("pointermove", { screenY: 220, buttons: 1 }));
    await waitFor(() =>
      expect(mocks.dockMoveHandle).toHaveBeenCalledWith(12, false, 220, expect.any(String)),
    );
    const firstGesture = mocks.dockMoveHandle.mock.calls[0]?.[3];
    expect(firstGesture).toBe(firstToken);
    // 取消：回到原位，不保存最终位置，随后 click 不展开
    fireEvent(handle, pointerEvent("pointercancel", { screenY: 220, buttons: 0 }));
    expect(mocks.dockCancelHandleMove).toHaveBeenCalledWith(firstGesture);
    expect(mocks.dockMoveHandle.mock.calls.some((call) => call[1] === true)).toBe(false);
    expect(mocks.dockDeferEnd).toHaveBeenCalledWith(firstToken);
    fireEvent.click(handle);
    expect(mocks.dockExpandRight).not.toHaveBeenCalled();

    // 丢失指针捕获 = 取消，不保存最终位置
    fireEvent(handle, pointerEvent("pointerdown", { screenY: 200, buttons: 1 }));
    fireEvent(handle, pointerEvent("pointermove", { screenY: 220, buttons: 1 }));
    const secondGesture = mocks.dockMoveHandle.mock.calls.at(-1)?.[3];
    fireEvent(handle, pointerEvent("lostpointercapture", { screenY: 220, buttons: 0 }));
    expect(mocks.dockCancelHandleMove).toHaveBeenCalledWith(secondGesture);
    expect(mocks.dockMoveHandle.mock.calls.some((call) => call[1] === true)).toBe(false);

    // 拖动中左键已松开（buttons=0）→ 立即取消，不跟随
    fireEvent(handle, pointerEvent("pointerdown", { screenY: 200, buttons: 1 }));
    fireEvent(handle, pointerEvent("pointermove", { screenY: 220, buttons: 1 }));
    const moveCount = mocks.dockMoveHandle.mock.calls.length;
    fireEvent(handle, pointerEvent("pointermove", { screenY: 260, buttons: 0 }));
    expect(mocks.dockMoveHandle.mock.calls.length).toBe(moveCount);
    expect(mocks.dockCancelHandleMove).toHaveBeenCalledTimes(3);

    // 窗口失焦 → 取消手势并释放保护
    fireEvent(handle, pointerEvent("pointerdown", { screenY: 200, buttons: 1 }));
    fireEvent(handle, pointerEvent("pointermove", { screenY: 220, buttons: 1 }));
    fireEvent(window, new Event("blur"));
    expect(mocks.dockCancelHandleMove).toHaveBeenCalledTimes(4);
    expect(mocks.dockMoveHandle.mock.calls.some((call) => call[1] === true)).toBe(false);

    // 正常拖动松手：仅保存一次最终快照，丢失捕获/点击不会重复保存或展开
    const beforeBegin = mocks.dockDeferBegin.mock.calls.length;
    fireEvent(handle, pointerEvent("pointerdown", { screenY: 200, buttons: 1 }));
    expect(mocks.dockDeferBegin.mock.calls.length).toBe(beforeBegin + 1);
    const lastToken = mocks.dockDeferBegin.mock.calls.at(-1)?.[1];
    fireEvent(handle, pointerEvent("pointermove", { screenY: 222, buttons: 1 }));
    const gesture = mocks.dockMoveHandle.mock.calls.at(-1)?.[3];
    fireEvent(handle, pointerEvent("pointerup", { screenY: 230, buttons: 0 }));
    await waitFor(() =>
      expect(mocks.dockMoveHandle).toHaveBeenLastCalledWith(12, true, 230, gesture),
    );
    expect(mocks.dockDeferEnd).toHaveBeenCalledWith(lastToken);
    fireEvent(handle, pointerEvent("lostpointercapture", { screenY: 220, buttons: 0 }));
    await Promise.resolve();
    expect(mocks.dockMoveHandle.mock.calls.filter((call) => call[1] === true)).toHaveLength(1);
    expect(mocks.dockCancelHandleMove).toHaveBeenCalledTimes(4);
    fireEvent.click(handle);
    expect(mocks.dockExpandRight).not.toHaveBeenCalled();

    // 单击展开（无移动）
    fireEvent(handle, pointerEvent("pointerdown", { screenY: 200, buttons: 1 }));
    fireEvent(handle, pointerEvent("pointerup", { screenY: 200, buttons: 0 }));
    fireEvent.click(handle);
    await waitFor(() => expect(mocks.dockExpandRight).toHaveBeenCalledTimes(1));
  });

  it("自动收边先刷盘再确认；写入失败保留窗口与输入并显示「草稿未保存 重试」，重试成功后收起", async () => {
    let failDraft = false;
    const drafts = new Map<string, ReturnType<typeof makeDraft>>();
    const saveDraft = vi.fn(
      async (
        _op: string,
        input: { ownerKey: string; body: string; contextJson: string; baseVersion?: number | null },
      ) => {
        if (failDraft) throw new Error("磁盘暂时不可写");
        const existing = drafts.get(input.ownerKey);
        const saved = makeDraft({
          id: existing?.id ?? `draft-${input.ownerKey}`,
          ownerKey: input.ownerKey,
          body: input.body,
          contextJson: input.contextJson,
          version: (existing?.version ?? 0) + 1,
        });
        drafts.set(input.ownerKey, saved);
        return saved;
      },
    );
    const { mocks, events, input } = await renderDock({
      saveDraft,
      getDraft: vi.fn(async (key: string) => drafts.get(key) ?? null),
    });
    fireEvent.change(input, { target: { value: "半句草稿" } });
    await act(async () => {
      events.emit("dock:collapse-prepare", { requestId: 21 });
    });
    await waitFor(() => expect(mocks.dockCollapseAck).toHaveBeenCalledWith(21, true));
    expect(saveDraft).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ body: "半句草稿" }),
    );

    failDraft = true;
    fireEvent.change(input, { target: { value: "失败也要保留的半句" } });
    await act(async () => {
      events.emit("dock:collapse-prepare", { requestId: 22 });
    });
    await waitFor(() => expect(mocks.dockCollapseAck).toHaveBeenCalledWith(22, false));
    const notice = (await screen.findByText("草稿未保存")).closest("[role='alert']") as HTMLElement;
    expect(notice).not.toBeNull();
    const retry = within(notice).getByRole("button", { name: "重试" });
    expect(document.activeElement).not.toBe(retry);
    expect(input.value).toBe("失败也要保留的半句");
    expect(mocks.dockCollapseRight).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "主面板已收起" })).toBeNull();

    failDraft = false;
    await userEvent.setup().click(retry);
    await waitFor(() => expect(mocks.dockCollapseRight).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("region", { name: "主面板已收起" })).toBeInTheDocument();
    expect(
      saveDraft.mock.calls.some(
        (call) => (call[1] as { body?: string }).body === "失败也要保留的半句",
      ),
    ).toBe(true);
  });

  it("写入过程中用户返回：旧请求失效且不弹失败提示；下一次离开重新请求", async () => {
    let releaseSlowWrite: ((draft: ReturnType<typeof makeDraft>) => void) | null = null;
    const slowSave = vi.fn(
      (_op: string, input: { ownerKey: string; body: string; contextJson: string }) =>
        new Promise<ReturnType<typeof makeDraft>>((resolve) => {
          releaseSlowWrite = () =>
            resolve(
              makeDraft({
                id: "draft-slow",
                ownerKey: input.ownerKey,
                body: input.body,
                contextJson: input.contextJson,
                version: 1,
              }),
            );
        }),
    );
    const { mocks, events, input } = await renderDock({ saveDraft: slowSave });
    fireEvent.change(input, { target: { value: "慢写入内容" } });
    await act(async () => {
      events.emit("dock:collapse-prepare", { requestId: 31 });
    });
    await waitFor(() => expect(slowSave).toHaveBeenCalled());
    act(() => {
      events.emit("dock:collapse-cancelled", { requestId: 31 });
    });
    await act(async () => {
      releaseSlowWrite?.(
        makeDraft({ id: "draft-slow", ownerKey: "new:dock:x", body: "慢写入内容" }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.dockCollapseAck).not.toHaveBeenCalledWith(31, expect.anything());
    expect(mocks.dockCollapseRight).not.toHaveBeenCalled();
    expect(screen.queryByText("草稿未保存")).toBeNull();

    slowSave.mockResolvedValueOnce(makeDraft({ id: "draft-fast", version: 2 }));
    await act(async () => {
      events.emit("dock:collapse-prepare", { requestId: 32 });
    });
    await waitFor(() => expect(mocks.dockCollapseAck).toHaveBeenCalledWith(32, true));
  });

  it("收边后返回保留日期、滚动位置、设置页与正在编辑的内容；临时菜单收起", async () => {
    const today = todayIso();
    const note = makeNote({ id: "note-edit", day: today, body: "原正文", color: "none", version: 1 });
    const drafts = new Map<string, ReturnType<typeof makeDraft>>();
    const saveDraft = vi.fn(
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
          version: (existing?.version ?? 0) + 1,
        });
        drafts.set(input.ownerKey, saved);
        return saved;
      },
    );
    const { mocks, events } = await renderDock({
      listNotes: vi.fn().mockResolvedValue([note]),
      getNote: vi.fn().mockResolvedValue(note),
      saveDraft,
      getDraft: vi.fn(async (key: string) => drafts.get(key) ?? null),
    });
    await screen.findByText("原正文");
    const headerBefore = document.querySelector(".month-label")?.textContent;
    fireEvent.click(screen.getByRole("button", { name: "编辑便签 原正文" }));
    const editor = (await screen.findByLabelText("编辑便签正文")) as HTMLTextAreaElement;
    await waitFor(() => expect(editor).not.toBeDisabled());
    fireEvent.change(editor, { target: { value: "未提交也要保留的修改" } });
    // 打开设置页（不再阻止离开收边，但返回后应保持打开）
    const toolbar = document.querySelector(".dock-toolbar") as HTMLElement;
    fireEvent.click(within(toolbar).getByRole("button", { name: "设置" }));
    expect(await screen.findByRole("dialog", { name: "设置" })).toBeInTheDocument();
    const body = document.querySelector(".dock-body") as HTMLElement;
    body.scrollTop = 148;
    fireEvent.scroll(body);

    await act(async () => {
      events.emit("dock:collapse-prepare", { requestId: 41 });
    });
    await waitFor(() => expect(mocks.dockCollapseAck).toHaveBeenCalledWith(41, true));
    expect(
      saveDraft.mock.calls.some(
        (call) =>
          (call[1] as { ownerKey?: string; body?: string }).ownerKey === "edit:note-edit" &&
          (call[1] as { body?: string }).body === "未提交也要保留的修改",
      ),
    ).toBe(true);
    act(() => {
      events.emit("dock:collapsed", true);
    });
    const collapsed = await screen.findByRole("region", { name: "主面板已收起" });
    expect(collapsed).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull();

    const handle = screen.getByRole("button", { name: "展开主面板" });
    installHandleCapture(handle);
    fireEvent.click(handle);
    await waitFor(() => expect(mocks.dockExpandRight).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("region", { name: "主面板已收起" })).toBeNull());
    const restoredEditor = (await screen.findByLabelText("编辑便签正文")) as HTMLTextAreaElement;
    expect(restoredEditor.value).toBe("未提交也要保留的修改");
    expect(await screen.findByRole("dialog", { name: "设置" })).toBeInTheDocument();
    expect(document.querySelector(".month-label")?.textContent).toBe(headerBefore);
    await waitFor(() => expect((document.querySelector(".dock-body") as HTMLElement).scrollTop).toBe(148));
  });

  it("临时菜单随收边收起；仅手动模式下 Esc 逐层退出并收起侧栏", async () => {
    const today = todayIso();
    const note = makeNote({ id: "note-menu", day: today, body: "原正文", color: "none", version: 1 });
    const { mocks, events } = await renderDock({
      listNotes: vi.fn().mockResolvedValue([note]),
      getNote: vi.fn().mockResolvedValue(note),
    });
    await screen.findByText("原正文");
    fireEvent.click(screen.getByRole("button", { name: "更多 原正文" }));
    expect(screen.getByRole("menu", { name: "便签操作 原正文" })).toBeInTheDocument();
    act(() => {
      events.emit("dock:collapsed", true);
    });
    await screen.findByRole("region", { name: "主面板已收起" });
    const handle = screen.getByRole("button", { name: "展开主面板" });
    installHandleCapture(handle);
    fireEvent.click(handle);
    await waitFor(() => expect(screen.queryByRole("region", { name: "主面板已收起" })).toBeNull());
    expect(screen.queryByRole("menu", { name: "便签操作 原正文" })).toBeNull();
    const restoredInput = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(restoredInput).not.toHaveAttribute("readonly"));

    // 日期面板先收起，再按 Esc 才收起侧栏
    fireEvent.click(screen.getByRole("button", { name: "保存日期" }));
    expect(screen.getByRole("dialog", { name: "保存日期面板" })).toBeInTheDocument();
    fireEvent.keyDown(restoredInput, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "保存日期面板" })).toBeNull();
    expect(mocks.dockCollapseRight).not.toHaveBeenCalled();
    fireEvent.keyDown(restoredInput, { key: "Escape" });
    await waitFor(() => expect(mocks.dockCollapseRight).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("region", { name: "主面板已收起" })).toBeInTheDocument();
  });

  it("正文已有内容时其他卡片反馈留在来源处；输入框为空时反馈由正文行承接并在输入时让位", async () => {
    const today = todayIso();
    const note = makeNote({ id: "note-toast", day: today, body: "原正文", color: "none", version: 1 });
    const mocks = baseApi({
      listNotes: vi.fn().mockResolvedValue([note]),
      updateNote: vi.fn().mockResolvedValue({ ...note, completedAt: Date.now(), version: 2 }),
      todayView: vi.fn().mockResolvedValue(makeTodayView({ today })),
    });
    captureEvents();
    const first = render(<MainDock aiMode="local" />);
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    await screen.findByText("原正文");
    fireEvent.change(input, { target: { value: "新草稿" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "完成便签 原正文" }));
    const toast = await screen.findByText("已完成");
    expect(toast.closest(".toast-wrap")).not.toBeNull();
    expect(document.querySelector(".entry .saved-feedback")).toBeNull();
    expect(input.value).toBe("新草稿");
    expect(mocks.updateNote).toHaveBeenCalled();
    first.unmount();

    // 输入框为空：反馈进入正文行右侧，用户开始输入时立即消失且不跳回 Toast
    render(<MainDock aiMode="local" />);
    const secondInput = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(secondInput).not.toHaveAttribute("readonly"));
    fireEvent.click(await screen.findByRole("checkbox", { name: "完成便签 原正文" }));
    const feedback = await waitFor(() => {
      const node = document.querySelector(".entry .saved-feedback.in-place");
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    expect(feedback).toHaveTextContent("已完成");
    expect(within(feedback).getByRole("button", { name: "撤销" })).toBeInTheDocument();
    expect(document.querySelector(".toast-wrap")).toBeNull();
    fireEvent.change(secondInput, { target: { value: "开始下一条" } });
    expect(screen.queryByText("已完成")).toBeNull();
    expect(document.querySelector(".toast-wrap")).toBeNull();
  });
});

describe("A.2 设置页按内容宽度排版", () => {
  it("「离开星便签后收起」五个选项各自只显示一句随选择变化的说明", async () => {
    settingsApi();
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    const select = await screen.findByLabelText("离开星便签后收起");
    expect(select).toHaveValue("30");
    expect(screen.getByText("离开星便签 30 秒后收起，期间回来会取消计时。")).toBeInTheDocument();
    await user.selectOptions(select, "60");
    expect(
      await screen.findByText("离开星便签 1 分钟后收起，期间回来会取消计时。"),
    ).toBeInTheDocument();
    await user.selectOptions(select, "10");
    expect(screen.getByText("离开星便签 10 秒后收起，期间回来会取消计时。")).toBeInTheDocument();
    await user.selectOptions(select, "instant");
    expect(
      screen.getByText("点到其他应用或桌面就收起，未写完的内容会留在草稿中。"),
    ).toBeInTheDocument();
    await user.selectOptions(select, "manual");
    expect(screen.getByText("点击右上角收起按钮，或按 Esc 逐层退出。")).toBeInTheDocument();
  });

  function settingsApi(overrides: Record<string, unknown> = {}) {
    const mocks = baseApi({
      getSettings: vi.fn().mockResolvedValue(
        makeSettingsMap({
          "ai.mode": "ondemand",
          "app.idle_collapse_sec": 30,
          "colors.list": [],
          ...Object.fromEntries(
            defaultSettings.map((entry) => [entry.key, JSON.parse(entry.valueJson)]),
          ),
        }),
      ),
      ...overrides,
    });
    return mocks;
  }

  it("颜色行只保留拖动柄/色点/名称/上下移，移除重复 #名称 预览，只有拖动柄可拖", async () => {
    settingsApi();
    render(<SettingsDrawer open onClose={() => undefined} />);
    const list = await screen.findByRole("list", { name: "颜色列表" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(row).not.toHaveAttribute("draggable");
      expect(row.querySelector(".color-id-hint")).toBeNull();
      const handle = row.querySelector(".color-drag-handle") as HTMLElement;
      expect(handle).toHaveAttribute("draggable", "true");
      const expectedChildren = [
        "color-drag-handle",
        "color-dot",
        null,
        "color-order-buttons",
      ];
      const children = Array.from(row.children);
      expect(children).toHaveLength(4);
      expectedChildren.forEach((className, index) => {
        if (className) expect(children[index]).toHaveClass(className);
        else expect(children[index]?.tagName).toBe("INPUT");
      });
    }
    expect(within(rows[0]!).getByRole("button", { name: "上移颜色 珊瑚红" })).toBeDisabled();
    expect(within(rows[0]!).getByRole("button", { name: "下移颜色 珊瑚红" })).toBeEnabled();
    expect(within(rows[3]!).getByRole("button", { name: "下移颜色 杏黄" })).toBeDisabled();
  });

  it("模型名标题行含获取模型列表、下方整行输入；Base URL/API Key/可选模型整行，长值可编辑复制", async () => {
    const mocks = settingsApi();
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(mocks.getSettings).toHaveBeenCalled());
    const modelInput = screen.getByLabelText("模型名") as HTMLInputElement;
    const modelField = modelInput.closest(".model-field") as HTMLElement;
    expect(modelField).not.toBeNull();
    const head = modelField.querySelector(".model-field-head") as HTMLElement;
    expect(within(head).getByText("模型名")).toBeInTheDocument();
    const listButton = within(head).getByRole("button", { name: "获取模型列表" });
    expect(listButton).toBeInTheDocument();
    expect(head.contains(modelInput)).toBe(false);
    expect(modelField.contains(modelInput)).toBe(true);

    const longUrl = `https://example.com/${"very-long-path-segment/".repeat(12)}v1`;
    const longModel = `custom-model-${"long-name-".repeat(10)}`;
    const longKey = `sk-${"x".repeat(96)}`;
    const baseUrlInput = screen.getByLabelText("Base URL") as HTMLInputElement;
    expect(baseUrlInput.closest("label")).toHaveClass("field-row-stack");
    fireEvent.change(baseUrlInput, { target: { value: longUrl } });
    expect(baseUrlInput.value).toBe(longUrl);
    expect(baseUrlInput.readOnly).toBe(false);
    expect(baseUrlInput.disabled).toBe(false);
    fireEvent.change(modelInput, { target: { value: longModel } });
    expect(modelInput.value).toBe(longModel);
    expect(modelInput.readOnly).toBe(false);
    const keyInput = screen.getByLabelText("API Key") as HTMLInputElement;
    expect(keyInput).toHaveAttribute("type", "password");
    expect(keyInput.closest("label")).toHaveClass("field-row-stack");
    await user.type(keyInput, longKey);
    expect(keyInput.value).toBe(longKey);

    await user.click(listButton);
    await waitFor(() => expect(mocks.listAiModels).toHaveBeenCalledWith(longUrl, longKey));
    const modelSelect = (await screen.findByLabelText("可用模型")) as HTMLSelectElement;
    expect(modelSelect.closest("label")).toHaveClass("field-row-stack");
    fireEvent.change(modelSelect, { target: { value: "deepseek-chat" } });
    expect(modelInput.value).toBe("deepseek-chat");
  });
});
