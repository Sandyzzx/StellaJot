import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IpcError } from "../ipc/client";
import type {
  AssistantActionView,
  AssistantChatInput,
  AssistantChatResult,
  AssistantClarify,
  AssistantEvidence,
  OutboundPreview,
} from "../ipc/types";
import { QuickBar } from "../windows/QuickBar";
import { todayIso } from "../lib/format";
import { defaultSettings, installApi, makeDraft, makeItem, makeNote, makeParseResult, makeTodayView } from "./helpers";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeChatResult(overrides: Partial<AssistantChatResult> = {}): AssistantChatResult {
  return {
    requestId: "req-1",
    conversationId: "conv-1",
    status: "ok",
    kind: "chat",
    answer: "这是回答。",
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
    ...overrides,
  };
}

function makeEvidence(overrides: Partial<AssistantEvidence> = {}): AssistantEvidence {
  return {
    sourceKind: "note",
    sourceId: "note-quote",
    sourceVersion: 1,
    title: "老王报价记录",
    date: "2026-12-18",
    quote: "周五前请老王确认报价单，税率暂按 6%。",
    localOnly: false,
    noteId: "note-quote",
    summary: null,
    ...overrides,
  };
}

function makeAction(overrides: Partial<AssistantActionView> = {}): AssistantActionView {
  return {
    actionId: "act-1",
    actionKind: "create_item",
    status: "pending",
    summary: "将新建待办「交报价」· 2026-12-22（周二）15:00",
    baseVersion: 0,
    title: "交报价",
    body: null,
    itemKind: "todo",
    day: "2026-12-22",
    time: "15:00",
    fullDateLabel: "2026-12-22（周二）15:00",
    remind: false,
    localOnly: false,
    targets: [],
    changes: [
      { field: "新建待办", before: "—", after: "交报价" },
      { field: "日期与时间", before: "—", after: "2026-12-22（周二）15:00" },
    ],
    previewLines: ["完整日期与时间：2026-12-22（周二）15:00"],
    note: "请核对完整日期与时间；确认后写入一次，可撤销。",
    ...overrides,
  };
}

function makePreview(overrides: Partial<OutboundPreview> = {}): OutboundPreview {
  return {
    task: "chat",
    trigger: "explicit",
    mode: "ondemand",
    scopeSummary: "将发送 2 条已勾选的记录片段用于写回复",
    items: [
      {
        kind: "note",
        id: "note-quote",
        version: 1,
        label: "便签 · 老王报价记录",
        excerpt: "周五前请老王确认报价单，税率暂按 6%。",
        chars: 18,
        removable: true,
        reason: "仅发送用户勾选的非仅本地记录片段",
      },
      {
        kind: "note",
        id: "note-other",
        version: 1,
        label: "便签 · 备选报价",
        excerpt: "下周一面谈。",
        chars: 6,
        removable: true,
        reason: "仅发送用户勾选的非仅本地记录片段",
      },
    ],
    totalChars: 24,
    requiresConfirmation: true,
    usesHistory: true,
    usesOcrText: false,
    usesBackgroundPrep: false,
    ...overrides,
  };
}

const clipboardWrite = vi.fn().mockResolvedValue(undefined);

function installClipboardSpy() {
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: clipboardWrite },
    configurable: true,
  });
}

beforeEach(() => {
  clipboardWrite.mockClear();
  installClipboardSpy();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function baseMocks(overrides: Record<string, unknown> = {}) {
  const draft = makeDraft({ body: "" });
  const savedNote = makeNote({ id: "note-new", day: "2026-12-21" });
  const mocks = {
    getDraft: vi.fn().mockResolvedValue(null),
    saveDraft: vi.fn().mockResolvedValue(draft),
    deleteDraft: vi.fn().mockResolvedValue(undefined),
    commitDraftToNote: vi.fn().mockResolvedValue(savedNote),
    createNote: vi.fn().mockResolvedValue(savedNote),
    createItem: vi.fn().mockResolvedValue(makeItem()),
    addAttachmentBytes: vi.fn().mockResolvedValue(null),
    listAttachments: vi.fn().mockResolvedValue([]),
    readAttachmentPreview: vi.fn().mockResolvedValue({
      mimeType: "image/png",
      dataUrl: "data:image/png;base64,QUJD",
      relPath: "2026/12/shot.png",
    }),
    runOcrJobs: vi.fn().mockResolvedValue([]),
    getBatchForOperation: vi.fn().mockResolvedValue("batch-1"),
    undoBatch: vi.fn().mockResolvedValue({
      sourceBatchId: "batch-1",
      undoBatchId: "batch-2",
      restored: [],
    }),
    parseTime: vi.fn().mockResolvedValue(makeParseResult()),
    exportToday: vi.fn().mockResolvedValue({ path: "D:/data/exports/today.md", count: 2, skipped: 0 }),
    hideQuickBar: vi.fn().mockResolvedValue(undefined),
    resizeQuickBar: vi.fn().mockResolvedValue(236),
    getSettings: vi.fn().mockResolvedValue(defaultSettings),
    todayView: vi.fn().mockResolvedValue(makeTodayView()),
    previewOutboundScope: vi.fn().mockResolvedValue(makePreview({ requiresConfirmation: false })),
    agentRunCommand: vi.fn().mockResolvedValue(makeChatResult()),
    agentTriage: vi.fn().mockResolvedValue(makeChatResult()),
    agentChat: vi.fn().mockResolvedValue(makeChatResult()),
    confirmAssistantAction: vi.fn().mockResolvedValue({
      actionId: "act-1",
      actionKind: "create_item",
      operationId: "op-1",
      note: null,
      item: makeItem({ id: "item-new", title: "交报价（华东）" }),
      items: [makeItem({ id: "item-new", title: "交报价（华东）" })],
      deleted: [],
      summary: "将新建待办「交报价（华东）」· 2026-12-22（周二）16:30",
    }),
    cancelAssistantAction: vi.fn().mockResolvedValue(true),
    refreshAssistantAction: vi.fn().mockResolvedValue(makeAction()),
    cancelAgentRequest: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
  installApi(mocks);
  return mocks;
}

async function typeAndSubmit(input: HTMLTextAreaElement, text: string) {
  const user = userEvent.setup();
  await user.type(input, text);
  await user.keyboard("{Enter}");
}

describe("助手临时多轮对话（QuickBar 浮窗与首页）", () => {
  it("浮窗点「助手」进入临时对话：多轮追问带历史、复制/记为便签仅点击落库、对话不入库不分拣、Esc 恢复原草稿", async () => {
    const draft = makeDraft({
      body: "原有草稿：记得带合同",
      contextJson: JSON.stringify({ commandActive: false, todo: false }),
      version: 1,
    });
    const mocks = baseMocks({
      getDraft: vi.fn().mockResolvedValue(draft),
      agentChat: vi
        .fn()
        .mockResolvedValueOnce(makeChatResult({ answer: "Markdown 是一种轻量级标记语言。" }))
        .mockResolvedValueOnce(makeChatResult({ answer: "它用 #、* 等符号排版文本。" })),
    });
    const user = userEvent.setup();
    render(<QuickBar aiMode="smart" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(input.value).toBe("原有草稿：记得带合同"));

    const assistantBtn = screen.getByRole("button", { name: /助手/ });
    await user.click(assistantBtn);
    // 进入助手：输入框清空，原草稿暂存，亮起靛紫边框；不自动调用任何模型。
    expect(input.value).toBe("");
    expect(document.querySelector(".entry")?.getAttribute("data-ai-active")).toBe("true");
    expect(document.querySelector(".orbit-rim")).toHaveClass("is-ai");
    expect(mocks.agentChat).not.toHaveBeenCalled();

    await typeAndSubmit(input, "什么是 Markdown？");
    await waitFor(() => expect(mocks.agentChat).toHaveBeenCalledTimes(1));
    const firstInput = mocks.agentChat.mock.calls[0]?.[0] as AssistantChatInput;
    expect(firstInput.message).toBe("什么是 Markdown？");
    expect(firstInput.origin).toBe("quick_bar");
    expect(typeof firstInput.conversationId).toBe("string");
    expect(typeof firstInput.requestId).toBe("string");
    expect(await screen.findByTestId("assistant-answer")).toHaveTextContent(
      "Markdown 是一种轻量级标记语言。",
    );
    // 回答下方保留 复制 / 记为便签 / 继续追问。
    expect(screen.getByRole("button", { name: "复制" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "记为便签" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "继续追问" })).toBeInTheDocument();

    // 对话默认不入库：没有创建便签、没有后台分拣、没有把对话文字保存为草稿。
    expect(mocks.createNote).not.toHaveBeenCalled();
    expect(mocks.commitDraftToNote).not.toHaveBeenCalled();
    expect(mocks.agentTriage).not.toHaveBeenCalled();
    expect(
      mocks.saveDraft.mock.calls.some((call) => JSON.stringify(call[1] ?? "").includes("Markdown")),
    ).toBe(false);

    // 复制只写剪贴板。
    installClipboardSpy();
    await user.click(screen.getByRole("button", { name: "复制" }));
    await waitFor(() =>
      expect(clipboardWrite).toHaveBeenCalledWith("Markdown 是一种轻量级标记语言。"),
    );
    expect(mocks.createNote).not.toHaveBeenCalled();

    // 继续追问：第二轮请求携带普通对话历史（user + assistant）。
    await user.click(screen.getByRole("button", { name: "继续追问" }));
    expect(document.activeElement).toBe(input);
    await typeAndSubmit(input, "能举个例子吗？");
    await waitFor(() => expect(mocks.agentChat).toHaveBeenCalledTimes(2));
    const secondInput = mocks.agentChat.mock.calls[1]?.[0] as AssistantChatInput;
    expect(secondInput.message).toBe("能举个例子吗？");
    expect(secondInput.history).toEqual([
      { role: "user", content: "什么是 Markdown？" },
      { role: "assistant", content: "Markdown 是一种轻量级标记语言。" },
    ]);
    await waitFor(() =>
      expect(screen.getAllByTestId("assistant-answer").at(-1)).toHaveTextContent(
        "它用 #、* 等符号排版文本。",
      ),
    );

    // 记为便签：仅用户点击时才落库；4 秒内可撤销。
    const saveButtons = screen.getAllByRole("button", { name: "记为便签" });
    await user.click(saveButtons.at(-1)!);
    await waitFor(() => expect(mocks.createNote).toHaveBeenCalledTimes(1));
    expect(mocks.createNote.mock.calls[0]?.[1]).toMatchObject({
      body: "它用 #、* 等符号排版文本。",
      day: todayIso(),
    });
    expect((await screen.findAllByText("已记为便签")).length).toBeGreaterThan(0);
    // 显式保存也不触发后台分拣。
    expect(mocks.agentTriage).not.toHaveBeenCalled();

    // Esc 返回普通输入并恢复进入前的草稿；对话内容不残留。
    await user.keyboard("{Escape}");
    expect(input.value).toBe("原有草稿：记得带合同");
    expect(document.querySelector(".entry")?.getAttribute("data-ai-active")).toBe("false");
    expect(document.querySelector(".orbit-rim")).toHaveClass("is-idle");
    expect(screen.queryByTestId("assistant-answer")).toBeNull();
  });

  it("首页嵌入 QuickBar 同样可点「助手」进入对话，Esc 恢复首页原草稿", async () => {
    const draft = makeDraft({
      ownerKey: "new:dock:2026-12-21",
      body: "首页原有草稿",
      contextJson: JSON.stringify({ commandActive: false, todo: false }),
      version: 1,
    });
    const mocks = baseMocks({
      getDraft: vi.fn().mockResolvedValue(draft),
      agentChat: vi.fn().mockResolvedValue(makeChatResult({ answer: "这是首页助手的回答。" })),
    });
    const user = userEvent.setup();
    render(<QuickBar embedded aiMode="ondemand" defaultDay="2026-12-21" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(input.value).toBe("首页原有草稿"));

    await user.click(screen.getByRole("button", { name: "✦ 助手" }));
    expect(input.value).toBe("");
    expect(mocks.getDraft).toHaveBeenCalledWith("new:dock:2026-12-21");
    await typeAndSubmit(input, "什么是 Markdown？");
    await waitFor(() => expect(mocks.agentChat).toHaveBeenCalledTimes(1));
    expect((mocks.agentChat.mock.calls[0]?.[0] as AssistantChatInput).origin).toBe("dock_home");
    expect(await screen.findByTestId("assistant-answer")).toHaveTextContent("这是首页助手的回答。");
    expect(mocks.createNote).not.toHaveBeenCalled();

    await user.keyboard("{Escape}");
    expect(input.value).toBe("首页原有草稿");
    expect(mocks.createNote).not.toHaveBeenCalled();
  });

  it("手输 // 进入对话：处理中 Esc/取消调用 cancelAgentRequest、忽略迟到结果并恢复输入", async () => {
    const first = deferred<AssistantChatResult>();
    const second = deferred<AssistantChatResult>();
    const mocks = baseMocks({
      agentChat: vi
        .fn()
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(() => second.promise),
    });
    const user = userEvent.setup();
    render(<QuickBar aiMode="ondemand" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());

    await user.type(input, "//");
    expect(input.value).toBe("");
    await user.type(input, "什么是 Markdown？{Enter}");
    await waitFor(() =>
      expect(document.querySelector(".agent-processing-text")).toHaveTextContent(
        "正在处理 · Esc 取消",
      ),
    );
    const firstRequestId = (mocks.agentChat.mock.calls[0]?.[0] as AssistantChatInput).requestId;
    expect(typeof firstRequestId).toBe("string");
    expect(input).toHaveAttribute("readonly");

    // Esc 在处理中只取消当前请求，不退出助手。
    await user.keyboard("{Escape}");
    await waitFor(() => expect(mocks.cancelAgentRequest).toHaveBeenCalledWith(firstRequestId));
    expect(input.value).toBe("什么是 Markdown？");
    expect(screen.queryByText("正在处理 · Esc 取消")).toBeNull();
    // 迟到的回答被忽略。
    await act(async () => {
      first.resolve(makeChatResult({ answer: "迟到回答不应显示" }));
      await Promise.resolve();
    });
    expect(screen.queryByText("迟到回答不应显示")).toBeNull();
    expect(document.querySelector(".entry")?.getAttribute("data-ai-active")).toBe("true");

    // 再问一次并用「取消」按钮。
    await user.clear(input);
    await user.type(input, "再试一次{Enter}");
    await waitFor(() => expect(mocks.agentChat).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole("button", { name: "取消" })).toBeInTheDocument());
    const secondRequestId = (mocks.agentChat.mock.calls[1]?.[0] as AssistantChatInput).requestId;
    await user.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(mocks.cancelAgentRequest).toHaveBeenCalledWith(secondRequestId));
    await act(async () => {
      second.resolve(makeChatResult({ answer: "第二次迟到回答" }));
      await Promise.resolve();
    });
    expect(screen.queryByText("第二次迟到回答")).toBeNull();
    expect(input.value).toBe("再试一次");
  });

  it("模型超时/断网：静态展示错误与原因，可重试；对话失败时可显式存为便签", async () => {
    const timeout = new IpcError({
      code: "AGENT_TIMEOUT",
      message: "模型服务响应超时，已停止等待并保留原文",
      currentVersion: null,
      details: null,
    });
    const mocks = baseMocks({
      agentChat: vi
        .fn()
        .mockRejectedValueOnce(timeout)
        .mockRejectedValueOnce(timeout)
        .mockResolvedValueOnce(makeChatResult({ answer: "重试后的回答" })),
    });
    const user = userEvent.setup();
    render(<QuickBar aiMode="ondemand" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());
    await user.type(input, "//");
    await user.type(input, "什么是 Markdown？{Enter}");

    await waitFor(() =>
      expect(screen.getByText("原文已保留，暂时无法处理")).toBeInTheDocument(),
    );
    expect(screen.getByText(/模型服务响应超时/)).toBeInTheDocument();
    expect(input.value).toBe("什么是 Markdown？");
    expect(mocks.createNote).not.toHaveBeenCalled();

    // 重试仍失败：保持原文与失败态。
    await user.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(mocks.agentChat).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByText("原文已保留，暂时无法处理")).toBeInTheDocument(),
    );
    expect(input.value).toBe("什么是 Markdown？");

    // 存为便签：仅用户点击才落盘原文。
    await user.click(screen.getByRole("button", { name: "存为便签" }));
    await waitFor(() => expect(mocks.createNote).toHaveBeenCalledTimes(1));
    expect(mocks.createNote.mock.calls[0]?.[1]).toMatchObject({ body: "什么是 Markdown？" });
    expect(input.value).toBe("");

    // 再失败一次后重试成功。
    await user.type(input, "再问一次{Enter}");
    await waitFor(() => expect(mocks.agentChat).toHaveBeenCalledTimes(3));
    expect(await screen.findByTestId("assistant-answer")).toHaveTextContent("重试后的回答");
  });
});

describe("本地工具结果与范围核对（第一阶段）", () => {
  it("本地检索结果展示日期、原句、来源和仅本地标记；「查看来源」可点击", async () => {
    const evidence = [
      makeEvidence(),
      makeEvidence({
        sourceKind: "item",
        sourceId: "item-local",
        sourceVersion: 3,
        title: "仅本地待办",
        date: "2026-12-19",
        quote: "仅本地待办内容",
        localOnly: true,
        noteId: null,
      }),
    ];
    const mocks = baseMocks({
      agentChat: vi.fn().mockResolvedValue(
        makeChatResult({
          kind: "search",
          answer: "找到 2 条相关记录（本地检索，未发送给模型）",
          evidence,
          usedModel: false,
        }),
      ),
    });
    const onOpenSource = vi.fn();
    const user = userEvent.setup();
    render(<QuickBar aiMode="ondemand" onOpenSource={onOpenSource} />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());
    await user.type(input, "//");
    await typeAndSubmit(input, "查我上周记的老王报价");

    await waitFor(() => expect(mocks.agentChat).toHaveBeenCalledTimes(1));
    expect(mocks.previewOutboundScope).not.toHaveBeenCalled();
    const results = await screen.findByLabelText("本地检索结果");
    expect(within(results).getByText("2026-12-18")).toBeInTheDocument();
    expect(within(results).getByText("「周五前请老王确认报价单，税率暂按 6%。」")).toBeInTheDocument();
    expect(within(results).getByText("仅本地 · 不外发")).toBeInTheDocument();
    await user.click(within(results).getAllByRole("button", { name: "查看来源" })[0]!);
    expect(onOpenSource).toHaveBeenCalledWith(
      expect.objectContaining({ sourceKind: "note", sourceId: "note-quote" }),
    );
    // 本地结果下的复制/记为便签/继续追问可用；默认不落库。
    expect(screen.getByRole("button", { name: "复制" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "记为便签" })).toBeInTheDocument();
    expect(mocks.createNote).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "记为便签" }));
    expect(mocks.createNote).toHaveBeenCalledWith(expect.any(String),expect.objectContaining({localOnly:true}));
  });

  it("「根据刚才那条记录帮我写回复」先展示范围核对条，取消勾选后确认才发送选中片段", async () => {
    const preview = makePreview();
    const mocks = baseMocks({
      agentChat: vi
        .fn()
        .mockResolvedValueOnce(
          makeChatResult({
            kind: "search",
            answer: "找到 2 条相关记录（本地检索，未发送给模型）",
            evidence: [
              makeEvidence(),
              makeEvidence({
                sourceKind: "note",
                sourceId: "note-other",
                title: "备选报价",
                date: "2026-12-19",
                quote: "下周一面谈。",
              }),
            ],
            usedModel: false,
          }),
        )
        .mockResolvedValueOnce(
          makeChatResult({
            kind: "scope",
            status: "needs_scope_confirm",
            answer: null,
            message: "将发送以下片段，请核对并勾选后再确认发送；未确认前不会调用模型。",
            preview,
            usedModel: false,
          }),
        )
        .mockResolvedValueOnce(
          makeChatResult({ answer: "王总，报价周五前确认，税率暂按 6%。", preview }),
        ),
    });
    const user = userEvent.setup();
    render(<QuickBar aiMode="ondemand" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());
    await user.type(input, "//");
    await typeAndSubmit(input, "查我上周记的老王报价");
    await screen.findByLabelText("本地检索结果");

    await typeAndSubmit(input, "根据刚才那条记录帮我写回复");
    await waitFor(() => expect(mocks.agentChat).toHaveBeenCalledTimes(2));
    const scopeRequest = mocks.agentChat.mock.calls[1]?.[0] as AssistantChatInput;
    expect(scopeRequest.message).toBe("根据刚才那条记录帮我写回复");
    expect(scopeRequest.contextRefs).toEqual([
      { kind: "note", id: "note-quote", version: 1 },
      { kind: "note", id: "note-other", version: 1 },
    ]);
    expect(scopeRequest.confirmContext).toBeUndefined();

    const checklist = await screen.findByLabelText("外发范围核对");
    expect(checklist).toHaveTextContent("将发送 2 条已勾选的记录片段用于写回复");
    // 未确认前只调用了本地检索与生成预览的聊天请求，没有带 confirmContext 的模型请求。
    expect(
      mocks.agentChat.mock.calls.some((call) => (call[0] as AssistantChatInput).confirmContext === true),
    ).toBe(false);

    // 取消勾选第二条（备选报价），只发送第一条。
    const otherCheckbox = within(checklist).getByRole("checkbox", {
      name: "发送来源：便签 · 备选报价",
    }) as HTMLInputElement;
    fireEvent.click(otherCheckbox);
    expect(otherCheckbox.checked).toBe(false);
    await user.click(within(checklist).getByRole("button", { name: "确认发送" }));
    await waitFor(() => expect(mocks.agentChat).toHaveBeenCalledTimes(3));
    const confirmedRequest = mocks.agentChat.mock.calls[2]?.[0] as AssistantChatInput;
    expect(confirmedRequest.message).toBe("根据刚才那条记录帮我写回复");
    expect(confirmedRequest.confirmContext).toBe(true);
    expect(confirmedRequest.excludeSourceIds).toEqual(["note-other"]);
    expect(confirmedRequest.contextRefs).toEqual(scopeRequest.contextRefs);
    expect(await screen.findByTestId("assistant-answer")).toHaveTextContent(
      "王总，报价周五前确认，税率暂按 6%。",
    );
  });

  it("本地导出结果展示条数与文件位置；本地日程/读取结果直接渲染", async () => {
    const mocks = baseMocks({
      agentChat: vi.fn().mockResolvedValue(
        makeChatResult({
          kind: "schedule",
          answer: null,
          usedModel: false,
          schedule: {
            day: "2026-12-22",
            weekday: "周二",
            items: [
              {
                kind: "todo",
                id: "item-1",
                title: "交报价",
                status: "open",
                time: "15:00",
                planDay: "2026-12-22",
                dueDay: null,
                startsAt: null,
                dueAt: null,
                remindAt: null,
                localOnly: false,
                version: 1,
                noteId: null,
              },
            ],
          },
        }),
      ),
    });
    const user = userEvent.setup();
    render(<QuickBar aiMode="ondemand" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());
    await user.type(input, "//");
    await typeAndSubmit(input, "导出今日便签 md");
    // 「导出今日便签 md」是即时本地命令：不调用模型也不走聊天。
    await waitFor(() => expect(mocks.exportToday).toHaveBeenCalledTimes(1));
    expect(mocks.agentChat).not.toHaveBeenCalled();

    await typeAndSubmit(input, "明天有什么安排");
    await waitFor(() => expect(mocks.agentChat).toHaveBeenCalledTimes(1));
    const schedule = await screen.findByLabelText("按日日程");
    expect(within(schedule).getByText("2026-12-22（周二）")).toBeInTheDocument();
    expect(within(schedule).getByText("交报价")).toBeInTheDocument();
    expect(within(schedule).getByText("15:00")).toBeInTheDocument();
  });
});

describe("写入提案：预览、单独确认、幂等、版本冲突与撤销（第一阶段）", () => {
  it("新建待办卡片：可编辑标题与时间、展示完整日期与改动，确认才执行，撤销走真实 undoBatch", async () => {
    const action = makeAction();
    const mocks = baseMocks({
      agentChat: vi.fn().mockResolvedValue(
        makeChatResult({
          kind: "action",
          answer: null,
          usedModel: false,
          message: "已生成待确认卡片：请核对完整日期与改动后点击「确认执行」。",
          action,
        }),
      ),
    });
    const user = userEvent.setup();
    render(<QuickBar aiMode="ondemand" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());
    await user.type(input, "//");
    await typeAndSubmit(input, "帮我记下明天三点交报价");
    await waitFor(() => expect(mocks.agentChat).toHaveBeenCalledTimes(1));
    expect((mocks.agentChat.mock.calls[0]?.[0] as AssistantChatInput).message).toBe(
      "帮我记下明天三点交报价",
    );
    expect(mocks.previewOutboundScope).not.toHaveBeenCalled();

    const card = await screen.findByLabelText("待确认操作");
    expect(within(card).getByTestId("action-full-date")).toHaveTextContent("2026-12-22（周二）15:00");
    expect(within(card).getByLabelText("改动预览")).toHaveTextContent("2026-12-22（周二）15:00");
    // 未确认前不直接写库。
    expect(mocks.confirmAssistantAction).not.toHaveBeenCalled();
    expect(mocks.createItem).not.toHaveBeenCalled();
    expect(mocks.createNote).not.toHaveBeenCalled();

    // 用户编辑标题与时间。
    const titleInput = within(card).getByLabelText("待办标题") as HTMLInputElement;
    const timeInput = within(card).getByLabelText("时间") as HTMLInputElement;
    await user.clear(titleInput);
    await user.type(titleInput, "交报价（华东）");
    fireEvent.change(timeInput, { target: { value: "16:30" } });
    expect(within(card).getByTestId("action-full-date")).toHaveTextContent("16:30");
    expect(within(card).queryByLabelText("改动预览")).toBeNull();
    await user.click(within(card).getByRole("button", { name: "确认执行" }));

    await waitFor(() => expect(mocks.confirmAssistantAction).toHaveBeenCalledTimes(1));
    const [opId, actionId, baseVersion, edits] = mocks.confirmAssistantAction.mock.calls[0] ?? [];
    expect(typeof opId).toBe("string");
    expect(actionId).toBe("act-1");
    expect(baseVersion).toBe(0);
    expect(edits).toMatchObject({ title: "交报价（华东）", time: "16:30" });
    expect((edits as Record<string, unknown>).day).toBeUndefined();

    await waitFor(() => expect(screen.getByText("已执行")).toBeInTheDocument());
    // 撤销：真实调用 getBatchForOperation + undoBatch。
    await user.click(screen.getByRole("button", { name: "撤销" }));
    await waitFor(() => expect(mocks.getBatchForOperation).toHaveBeenCalledWith(opId));
    await waitFor(() => expect(mocks.undoBatch).toHaveBeenCalledWith("batch-1"));
    // 已确认后按钮禁用，不会重复写入。
    expect(within(card).queryByRole("button", { name: "确认执行" })).toBeNull();
  });

  it("版本冲突：不静默覆盖，显示「重新预览」；重新预览后复用同一 operationId 确认成功（不重复写入）", async () => {
    const action = makeAction({
      actionKind: "update_item",
      summary: "将修改「交报价」· 2026-12-25（周五）",
      baseVersion: 1,
      day: "2026-12-25",
      time: null,
      fullDateLabel: "2026-12-25（周五）",
      title: null,
      itemKind: null,
      targets: [
        {
          kind: "item",
          id: "item-1",
          title: "交报价",
          date: "2026-12-22",
          time: "15:00",
          version: 1,
          localOnly: false,
          excerpt: "待办 · 未完成",
        },
      ],
      changes: [{ field: "日期与时间", before: "2026-12-22（周二）15:00", after: "2026-12-25（周五）15:00" }],
      previewLines: ["目标：交报价（当前 2026-12-22（周二）15:00 · v1）"],
    });
    const refreshed = {
      ...action,
      baseVersion: 2,
      targets: [{ ...action.targets[0]!, title: "交报价（已改）", version: 2 }],
      previewLines: ["目标：交报价（已改）（当前 2026-12-22（周二）15:00 · v2）"],
    };
    const conflict = new IpcError({
      code: "VERSION_CONFLICT",
      message: "对象已被其他操作修改，当前版本为 2",
      currentVersion: 2,
      details: null,
    });
    const mocks = baseMocks({
      agentChat: vi.fn().mockResolvedValue(
        makeChatResult({
          kind: "action",
          answer: null,
          usedModel: false,
          message: "已生成待确认卡片",
          action,
        }),
      ),
      confirmAssistantAction: vi
        .fn()
        .mockRejectedValueOnce(conflict)
        .mockResolvedValueOnce({
          actionId: "act-1",
          actionKind: "update_item",
          operationId: "op-retry",
          note: null,
          item: makeItem({ id: "item-1", title: "交报价（已改）", version: 3, planDay: "2026-12-25" }),
          items: [],
          deleted: [],
          summary: "将修改「交报价（已改）」· 2026-12-25（周五）",
        }),
      refreshAssistantAction: vi.fn().mockResolvedValue(refreshed),
    });
    const user = userEvent.setup();
    render(<QuickBar aiMode="ondemand" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());
    await user.type(input, "//");
    await typeAndSubmit(input, "把交报价改到周五");
    const card = await screen.findByLabelText("待确认操作");
    expect(within(card).getByText("交报价")).toBeInTheDocument();

    await user.click(within(card).getByRole("button", { name: "确认执行" }));
    await waitFor(() => expect(mocks.confirmAssistantAction).toHaveBeenCalledTimes(1));
    const firstOpId = mocks.confirmAssistantAction.mock.calls[0]?.[0];
    expect(await within(card).findByText(/目标版本已变化/)).toBeInTheDocument();
    expect(within(card).getByText("交报价")).toBeInTheDocument();
    // 冲突后不会再次用旧版本自动提交。
    expect(mocks.confirmAssistantAction).toHaveBeenCalledTimes(1);

    // 用户点击重新预览：按最新版本（v2）刷新卡片，再确认时复用同一 operationId 与新的 baseVersion。
    await user.click(within(card).getByRole("button", { name: "重新预览" }));
    await waitFor(() => expect(mocks.refreshAssistantAction).toHaveBeenCalledTimes(1));
    expect(mocks.refreshAssistantAction.mock.calls[0]?.[0]).toBe("act-1");
    expect(await within(card).findByText(/已按最新版本重新生成预览/)).toBeInTheDocument();
    expect(within(card).getByText("交报价（已改）")).toBeInTheDocument();
    expect(card).toHaveTextContent("v2");

    await user.click(within(card).getByRole("button", { name: "确认执行" }));
    await waitFor(() => expect(mocks.confirmAssistantAction).toHaveBeenCalledTimes(2));
    const [retryOpId, retryActionId, retryBaseVersion] =
      mocks.confirmAssistantAction.mock.calls[1] ?? [];
    expect(retryOpId).toBe(firstOpId);
    expect(retryActionId).toBe("act-1");
    expect(retryBaseVersion).toBe(2);
    await waitFor(() => expect(screen.getByText("已执行")).toBeInTheDocument());
  });

  it("「把那几个删掉」先多选澄清目标，再展示可预览清单；单独确认才移入回收站，可取消", async () => {
    const clarify: AssistantClarify = {
      reason: "请先选择要移入回收站的目标（可多选）；确认前会展示可预览清单，不会永久删除。",
      multiSelect: true,
      actionKind: "delete_records",
      options: [
        {
          kind: "note",
          id: "note-1",
          title: "周五前确认报价",
          date: "2026-12-21",
          time: null,
          version: 1,
          localOnly: false,
          excerpt: "周五前确认报价",
        },
        {
          kind: "item",
          id: "item-1",
          title: "交报价",
          date: "2026-12-22",
          time: "15:00",
          version: 2,
          localOnly: false,
          excerpt: "待办",
        },
      ],
    };
    const deleteAction = makeAction({
      actionId: "act-delete",
      actionKind: "delete_records",
      summary: "将把 2 项移入回收站（30 天内可恢复）：「周五前确认报价」、「交报价」",
      baseVersion: 0,
      title: null,
      itemKind: null,
      day: null,
      time: null,
      fullDateLabel: null,
      targets: [
        {
          kind: "note",
          id: "note-1",
          title: "周五前确认报价",
          date: "2026-12-21",
          time: null,
          version: 1,
          localOnly: false,
          excerpt: null,
        },
        {
          kind: "item",
          id: "item-1",
          title: "交报价",
          date: "2026-12-22",
          time: "15:00",
          version: 2,
          localOnly: false,
          excerpt: null,
        },
      ],
      changes: [
        { field: "便签 → 回收站", before: "周五前确认报价 · v1", after: "移入回收站（可恢复）" },
        { field: "待办 → 回收站", before: "交报价 · v2", after: "移入回收站（可恢复）" },
      ],
      previewLines: [
        "以下记录将移入回收站（不会永久删除）：",
        "便签 · 周五前确认报价 · v1 → 回收站",
        "待办 · 交报价 · v2 → 回收站",
      ],
    });
    const mocks = baseMocks({
      agentChat: vi
        .fn()
        .mockResolvedValueOnce(
          makeChatResult({
            kind: "clarify",
            status: "needs_clarification",
            answer: null,
            usedModel: false,
            message: clarify.reason,
            clarify,
          }),
        )
        .mockResolvedValueOnce(
          makeChatResult({
            kind: "action",
            answer: null,
            usedModel: false,
            message: "已生成待确认卡片：请核对清单后点击「确认执行」。",
            action: deleteAction,
          }),
        ),
    });
    const user = userEvent.setup();
    render(<QuickBar aiMode="ondemand" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());
    await user.type(input, "//");
    await typeAndSubmit(input, "把那几个删掉");

    await waitFor(() => expect(mocks.agentChat).toHaveBeenCalledTimes(1));
    const clarifyCard = await screen.findByLabelText("需要选择目标");
    expect(clarifyCard).toHaveTextContent("不会永久删除");
    // 未选择时不能提交。
    expect(within(clarifyCard).getByRole("button", { name: "预览删除清单" })).toBeDisabled();
    await user.click(within(clarifyCard).getByRole("checkbox", { name: "选择目标：周五前确认报价" }));
    await user.click(within(clarifyCard).getByRole("checkbox", { name: "选择目标：交报价" }));
    await user.click(within(clarifyCard).getByRole("button", { name: "预览删除清单" }));
    await waitFor(() => expect(mocks.agentChat).toHaveBeenCalledTimes(2));
    const secondArg = mocks.agentChat.mock.calls[1]?.[0] as AssistantChatInput;
    expect(secondArg.message).toBe("把那几个删掉");
    expect(secondArg.selectedTargets).toEqual([
      { kind: "note", id: "note-1" },
      { kind: "item", id: "item-1" },
    ]);
    expect(secondArg.confirmContext).toBeUndefined();

    const actionCard = await screen.findByLabelText("待确认操作");
    expect(actionCard).toHaveTextContent("以下记录将移入回收站（不会永久删除）");
    expect(actionCard).toHaveTextContent("交报价 · v2 → 回收站");
    expect(mocks.confirmAssistantAction).not.toHaveBeenCalled();
    expect(mocks.cancelAssistantAction).not.toHaveBeenCalled();

    // 取消提案：不写入任何数据。
    await user.click(within(actionCard).getByRole("button", { name: "取消" }));
    await waitFor(() =>
      expect(mocks.cancelAssistantAction).toHaveBeenCalledWith(expect.any(String), "act-delete"),
    );
    await waitFor(() => expect(screen.getByText("已取消，未更改便签或日程。")).toBeInTheDocument());
  });
});
