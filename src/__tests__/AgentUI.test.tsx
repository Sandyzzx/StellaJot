import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IpcError } from "../ipc/client";
import type {
  AgentResult,
  AiConfigStatus,
  AssistantChatResult,
  OutboundPreview,
  Proposal,
  TriageCandidate,
} from "../ipc/types";
import { MainDock } from "../windows/MainDock";
import { NoteCard } from "../windows/NoteCard";
import { QuickBar } from "../windows/QuickBar";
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

// ---------------------------------------------------------------- 测试夹具

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePreview(overrides: Partial<OutboundPreview> = {}): OutboundPreview {
  return {
    task: "triage",
    trigger: "explicit",
    mode: "ondemand",
    scopeSummary: "将发送输入文字",
    items: [
      {
        kind: "input",
        id: "req-1",
        version: 0,
        label: "输入文字",
        excerpt: "明天下午三点开会，提前半小时提醒我",
        chars: 17,
        removable: true,
        reason: null,
      },
    ],
    totalChars: 17,
    requiresConfirmation: false,
    usesHistory: false,
    usesOcrText: false,
    usesBackgroundPrep: false,
    ...overrides,
  };
}

function makeAgentResult(overrides: Partial<AgentResult> = {}): AgentResult {
  return {
    requestId: "req-1",
    task: "polish",
    trigger: "explicit",
    status: "ok",
    message: null,
    preview: null,
    policyVersion: 1,
    triage: null,
    recall: null,
    prep: null,
    polish: null,
    proposalId: null,
    proposalBaseVersion: null,
    usedAuto: false,
    dailyAutoUsed: 0,
    dailyAutoLimit: 20,
    ...overrides,
  };
}

function makePolishResult(overrides: Partial<AgentResult> = {}): AgentResult {
  return makeAgentResult({
    task: "polish",
    polish: {
      original: "今天能把报价发我吗",
      polished: "今天能把报价单发给我吗？",
      style: "natural",
      factWarnings: [],
      target: null,
      notes: null,
    },
    ...overrides,
  });
}

function makeTriageCandidate(overrides: Partial<TriageCandidate> = {}): TriageCandidate {
  return {
    kind: "todo",
    title: "确认报价单",
    detail: null,
    date: "2026-12-25",
    time: "16:00",
    dueDay: null,
    remind: false,
    category: "工作",
    confidence: 0.9,
    reason: "原文提到周五 16 点前",
    dedupeKey: "todo|确认报价单|2026-12-25|16:00",
    selected: true,
    ...overrides,
  };
}

const clipboardWrite = vi.fn().mockResolvedValue(undefined);

/** userEvent.setup() 会安装自己的剪贴板 stub；点击「复制」前重新绑定测试用 spy。 */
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

function quickBarMocks(overrides: Record<string, unknown> = {}) {
  const draft = makeDraft({ body: "" });
  const note = makeNote({ id: "note-new", day: "2026-12-21" });
  return {
    mocks: {
      getDraft: vi.fn().mockResolvedValue(null),
      saveDraft: vi.fn().mockResolvedValue(draft),
      deleteDraft: vi.fn().mockResolvedValue(undefined),
      commitDraftToNote: vi.fn().mockResolvedValue(note),
      createNote: vi.fn().mockResolvedValue(note),
      createItem: vi.fn().mockResolvedValue(makeItem()),
      addAttachmentBytes: vi.fn().mockResolvedValue(makeAttachment()),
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
      hideQuickBar: vi.fn().mockResolvedValue(undefined),
      getSettings: vi.fn().mockResolvedValue(defaultSettings),
      todayView: vi.fn().mockResolvedValue(makeTodayView()),
      previewOutboundScope: vi.fn().mockResolvedValue(makePreview()),
      agentRunCommand: vi.fn().mockResolvedValue(makePolishResult()),
      agentChat: vi.fn().mockResolvedValue({
        requestId: "req-chat",
        conversationId: "conv-1",
        status: "ok",
        kind: "chat",
        answer: "回答",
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
      agentPolish: vi.fn().mockResolvedValue(makePolishResult()),
      agentTriage: vi.fn().mockResolvedValue(makeAgentResult({ task: "triage" })),
      cancelAgentRequest: vi.fn().mockResolvedValue(true),
      acceptProposal: vi.fn().mockResolvedValue({}),
      ignoreProposal: vi.fn().mockResolvedValue({}),
      adoptTriageCandidates: vi.fn().mockResolvedValue({
        proposal: { id: "prop-1", status: "accepted" },
        items: [makeItem({ id: "item-new", title: "确认报价单" })],
        skippedDuplicates: 0,
      }),
      getAssistantPauses: vi.fn().mockResolvedValue([]),
      resumeAssistantSuggestions: vi.fn().mockResolvedValue([]),
      ...overrides,
    },
  };
}

async function enterAiCommand(input: HTMLTextAreaElement, text: string) {
  const user = userEvent.setup();
  await user.type(input, "//");
  await user.type(input, text);
  await user.keyboard("{Enter}");
}

// ================================================================ QuickBar

describe("QuickBar 真实 // 指令闭环", () => {
  it("真实 // 指令提交：先本地预览范围再执行，结果区展示润色稿并默认复制（复制不写入正文）", async () => {
    const { mocks } = quickBarMocks({
      agentRunCommand: vi.fn().mockResolvedValue(
        makePolishResult({
          polish: {
            original: "今天能把报价发我吗",
            polished: "今天能把报价单发给我吗？",
            style: "natural",
            factWarnings: [],
            target: null,
            notes: null,
          },
        }),
      ),
    });
    installApi(mocks);
    render(<QuickBar aiMode="ondemand" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());

    await enterAiCommand(input, "润色：今天能把报价发我吗");
    await waitFor(() => expect(mocks.agentRunCommand).toHaveBeenCalledTimes(1));
    expect(mocks.previewOutboundScope).toHaveBeenCalledTimes(1);
    const previewArg = mocks.previewOutboundScope.mock.calls[0]?.[0];
    expect(previewArg).toMatchObject({
      trigger: "explicit",
      command: "润色：今天能把报价发我吗",
      origin: "quick_bar",
    });
    expect(typeof previewArg.requestId).toBe("string");
    const runArg = mocks.agentRunCommand.mock.calls[0]?.[0];
    expect(runArg.command).toBe("润色：今天能把报价发我吗");
    expect(runArg.requestId).toBe(previewArg.requestId);

    expect(await screen.findByTestId("polish-text")).toHaveTextContent("今天能把报价单发给我吗？");
    // 收到结果后流光停止（仅保留静态边线与星标），不自动创建任何便签。
    expect(document.querySelector(".orbit-arc")).toBeNull();
    expect(document.querySelector(".orbit-rim")).toHaveAttribute("data-orbit-paused", "true");
    expect(document.querySelector(".entry")?.getAttribute("data-ai-active")).toBe("true");
    expect(mocks.createNote).not.toHaveBeenCalled();
    expect(input.value).toBe("润色：今天能把报价发我吗");

    // 默认「复制」只写剪贴板，不产生任何数据库写入。
    installClipboardSpy();
    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    await waitFor(() => expect(clipboardWrite).toHaveBeenCalledWith("今天能把报价单发给我吗？"));
    expect(mocks.createNote).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "已复制" })).toBeInTheDocument();
  });

  it("范围核对：涉及 OCR 文本/多条来源时展示「将发送…」核对条，可删减来源后确认发送；未确认前 0 模型请求", async () => {
    const preview = makePreview({
      task: "triage",
      scopeSummary: "将发送 2 条来源文本",
      requiresConfirmation: true,
      usesOcrText: true,
      items: [
        {
          kind: "attachment",
          id: "att-ocr-1",
          version: 2,
          label: "截图 OCR 文本",
          excerpt: "周五 16:00 前请老王确认报价单",
          chars: 16,
          removable: true,
          reason: "仅发送识别文字，绝不上传原图",
        },
        {
          kind: "input",
          id: "req-1",
          version: 0,
          label: "输入文字",
          excerpt: "明天提醒我确认报价",
          chars: 8,
          removable: true,
          reason: null,
        },
      ],
      totalChars: 24,
    });
    const { mocks } = quickBarMocks({
      previewOutboundScope: vi.fn().mockResolvedValue(preview),
      agentRunCommand: vi.fn().mockResolvedValue(
        makeAgentResult({
          task: "triage",
          triage: {
            summary: "识别到 1 项候选",
            categories: ["工作"],
            candidates: [makeTriageCandidate()],
            deduplicated: 0,
            proposalId: "prop-1",
          },
          proposalId: "prop-1",
          proposalBaseVersion: 1,
        }),
      ),
    });
    installApi(mocks);
    render(<QuickBar aiMode="ondemand" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());

    await enterAiCommand(input, "分拣：明天提醒我确认报价");
    const checklist = await screen.findByLabelText("外发范围核对");
    expect(checklist).toHaveTextContent("将发送 2 条来源文本");
    expect(within(checklist).getByText("截图 OCR 文本")).toBeInTheDocument();
    expect(within(checklist).getByText(/绝不上传原图/)).toBeInTheDocument();
    expect(mocks.agentRunCommand).not.toHaveBeenCalled();

    const ocrCheckbox = within(checklist).getByRole("checkbox", {
      name: "发送来源：截图 OCR 文本",
    }) as HTMLInputElement;
    const inputCheckbox = within(checklist).getByRole("checkbox", {
      name: "发送来源：输入文字",
    }) as HTMLInputElement;
    expect(ocrCheckbox.checked).toBe(true);
    expect(inputCheckbox.checked).toBe(true);
    const confirm = within(checklist).getByRole("button", { name: "确认发送" });

    // 全部取消勾选：禁止确认发送（没有可发送内容）。
    fireEvent.click(ocrCheckbox);
    fireEvent.click(inputCheckbox);
    expect(confirm).toBeDisabled();
    expect(mocks.agentRunCommand).not.toHaveBeenCalled();

    // 只保留 OCR 文本 → 确认发送：excludeSourceIds 携带被剔除的输入文字来源。
    fireEvent.click(ocrCheckbox);
    expect(inputCheckbox.checked).toBe(false);
    expect(ocrCheckbox.checked).toBe(true);
    expect(confirm).not.toBeDisabled();
    await userEvent.setup().click(confirm);
    await waitFor(() => expect(mocks.agentRunCommand).toHaveBeenCalledTimes(1));
    const runArg = mocks.agentRunCommand.mock.calls[0]?.[0];
    expect(runArg.excludeSourceIds).toEqual([preview.items[1]?.id]);
    expect(mocks.agentRunCommand.mock.calls[0]?.[0].attachmentId).toBeUndefined();

    // 分拣结果：逐项勾选 + 采纳所选 / 忽略。
    const candidates = await screen.findByLabelText("分拣候选");
    expect(within(candidates).getByText("确认报价单")).toBeInTheDocument();
    expect(within(candidates).getByText(/2026-12-25 · 16:00/)).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "采纳所选" }));
    await waitFor(() => expect(mocks.adoptTriageCandidates).toHaveBeenCalledTimes(1));
    expect(mocks.adoptTriageCandidates.mock.calls[0]?.slice(1)).toEqual(["prop-1", 1, [0]]);
    expect(await screen.findByText(/已采纳所选候选并创建对应待办/)).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "撤销" })).toBeInTheDocument();
  });

  it("范围核对「退回编辑」不发送任何模型请求并保留原文", async () => {
    const { mocks } = quickBarMocks({
      previewOutboundScope: vi.fn().mockResolvedValue(
        makePreview({ requiresConfirmation: true, scopeSummary: "将发送 1 条 OCR 文本" }),
      ),
    });
    installApi(mocks);
    render(<QuickBar aiMode="ondemand" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());
    await enterAiCommand(input, "分拣：明天提醒我确认报价");
    await screen.findByLabelText("外发范围核对");
    await userEvent.setup().click(screen.getByRole("button", { name: "退回编辑" }));
    expect(screen.queryByLabelText("外发范围核对")).toBeNull();
    expect(mocks.agentRunCommand).not.toHaveBeenCalled();
    expect(input.value).toBe("分拣：明天提醒我确认报价");
    expect(document.querySelector(".orbit-rim")).toHaveClass("is-ai");
  });

  it("处理中展示「正在处理 · Esc 取消」与取消按钮；Esc/按钮取消调用 cancelAgentRequest，保留原文并忽略迟到结果", async () => {
    const first = deferred<AgentResult>();
    const second = deferred<AgentResult>();
    const { mocks } = quickBarMocks({
      agentRunCommand: vi
        .fn()
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(() => second.promise),
    });
    installApi(mocks);
    render(<QuickBar aiMode="ondemand" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());

    await enterAiCommand(input, "润色：今天能把报价发我吗");
    await waitFor(() =>
      expect(document.querySelector(".agent-processing-text")).toHaveTextContent(
        "正在处理 · Esc 取消",
      ),
    );
    expect(document.querySelector(".orbit-rim")).toHaveClass("is-busy");
    // 处理中保持匀速流光（弧光存在，is-busy 仅用文字与控件区分状态）。
    expect(document.querySelector(".orbit-arc")).not.toBeNull();
    expect(document.querySelector(".orbit-rim")).toHaveAttribute("data-orbit-paused", "false");
    expect(input).toHaveAttribute("readonly");
    const firstRequestId = mocks.agentRunCommand.mock.calls[0]?.[0].requestId as string;

    // Esc 取消：立即调用 cancelAgentRequest 并静态展示失败态，原文保留。
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(mocks.cancelAgentRequest).toHaveBeenCalledWith(firstRequestId));
    expect(screen.getByText("原文已保留，暂时无法处理")).toBeInTheDocument();
    expect(screen.getByText("请求已取消，原文已保留。")).toBeInTheDocument();
    expect(input.value).toBe("润色：今天能把报价发我吗");
    expect(document.querySelector(".agent-processing-text")).toBeNull();

    // 迟到的模型结果被前端忽略：绝不显示结果。
    await act(async () => {
      first.resolve(makePolishResult());
      await Promise.resolve();
    });
    expect(screen.queryByTestId("polish-text")).toBeNull();

    // 重试后改用「取消」按钮；成功后原文仍在，不自动落盘。
    await userEvent.setup().click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(mocks.agentRunCommand).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole("button", { name: "取消" })).toBeInTheDocument());
    const secondRequestId = mocks.agentRunCommand.mock.calls[1]?.[0].requestId as string;
    expect(secondRequestId).not.toBe(firstRequestId);
    await userEvent.setup().click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(mocks.cancelAgentRequest).toHaveBeenCalledWith(secondRequestId));
    expect(screen.getByText("原文已保留，暂时无法处理")).toBeInTheDocument();
    expect(input.value).toBe("润色：今天能把报价发我吗");
    expect(mocks.createNote).not.toHaveBeenCalled();
    expect(mocks.commitDraftToNote).not.toHaveBeenCalled();
  });

  it("超时/断网失败：静态展示错误原因 + 重试 + 存为便签；存为便签只保存原文", async () => {
    const timeoutError = new IpcError({
      code: "AGENT_TIMEOUT",
      message: "模型服务响应超时，已停止等待并保留原文",
      currentVersion: null,
      details: null,
    });
    const { mocks } = quickBarMocks({
      agentRunCommand: vi.fn().mockRejectedValue(timeoutError),
    });
    installApi(mocks);
    render(<QuickBar aiMode="ondemand" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());

    await enterAiCommand(input, "润色：明天找老王确认报价单");
    await waitFor(() =>
      expect(screen.getByText("原文已保留，暂时无法处理")).toBeInTheDocument(),
    );
    expect(screen.getByText(/模型服务响应超时/)).toBeInTheDocument();
    expect(mocks.createNote).not.toHaveBeenCalled();
    expect(input.value).toBe("润色：明天找老王确认报价单");

    // 重试再次失败仍保留原文。
    await userEvent.setup().click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(mocks.agentRunCommand).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByText("原文已保留，暂时无法处理")).toBeInTheDocument());
    expect(input.value).toBe("润色：明天找老王确认报价单");

    // 存为便签：落盘原文，不包含 // 前缀。
    await userEvent.setup().click(screen.getByRole("button", { name: "存为便签" }));
    await waitFor(() => {
      const total = mocks.createNote.mock.calls.length + mocks.commitDraftToNote.mock.calls.length;
      expect(total).toBe(1);
    });
    const noteInput =
      mocks.createNote.mock.calls[0]?.[1] ?? mocks.commitDraftToNote.mock.calls[0]?.[3];
    expect(noteInput).toMatchObject({ body: "润色：明天找老王确认报价单" });
    expect(input.value).toBe("");
    expect(mocks.agentRunCommand).toHaveBeenCalledTimes(2);
  });

  it("本地回捞结果：0 次模型请求，直接列出日期、原句与来源，「查看来源」回跳对应便签/待办", async () => {
    const searchResult: AssistantChatResult = {
      requestId: "req-search",
      conversationId: "conv-1",
      status: "ok",
      kind: "search",
      answer: "找到 2 条相关记录（本地检索，未发送给模型）",
      message: null,
      evidence: [
        {
          sourceKind: "note",
          sourceId: "note-quote",
          sourceVersion: 1,
          title: "老王报价记录",
          date: "2026-12-18",
          quote: "周五前请老王确认报价单，税率暂按 6%。",
          localOnly: false,
          noteId: "note-quote",
          summary: null,
        },
        {
          sourceKind: "item",
          sourceId: "item-quote",
          sourceVersion: 2,
          title: "找老王确认报价",
          date: "2026-12-25",
          quote: "找老王确认报价",
          localOnly: false,
          noteId: null,
          summary: null,
        },
      ],
      action: null,
      clarify: null,
      preview: null,
      export: null,
      record: null,
      schedule: null,
      usedModel: false,
      policyVersion: 1,
      dailyAutoUsed: 0,
      dailyAutoLimit: 20,
    };
    const { mocks } = quickBarMocks({
      agentChat: vi.fn().mockResolvedValue(searchResult),
    });
    installApi(mocks);
    const onOpenSource = vi.fn();
    render(<QuickBar aiMode="ondemand" onOpenSource={onOpenSource} />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());

    await enterAiCommand(input, "上周老王提过哪些报价？");
    await waitFor(() => expect(mocks.agentChat).toHaveBeenCalledTimes(1));
    const chatArg = mocks.agentChat.mock.calls[0]?.[0];
    expect(chatArg).toMatchObject({ message: "上周老王提过哪些报价？" });
    expect(typeof chatArg.requestId).toBe("string");
    expect(mocks.previewOutboundScope).not.toHaveBeenCalled();
    expect(mocks.agentRunCommand).not.toHaveBeenCalled();

    const results = await screen.findByLabelText("本地检索结果");
    expect(within(results).getByText("2026-12-18")).toBeInTheDocument();
    expect(within(results).getByText("2026-12-25")).toBeInTheDocument();
    expect(within(results).getByText("「周五前请老王确认报价单，税率暂按 6%。」")).toBeInTheDocument();
    const sourceButtons = within(results).getAllByRole("button", { name: "查看来源" });
    expect(sourceButtons).toHaveLength(2);
    await userEvent.setup().click(sourceButtons[0]!);
    expect(onOpenSource).toHaveBeenLastCalledWith(
      expect.objectContaining({ sourceKind: "note", sourceId: "note-quote", noteId: "note-quote" }),
    );
    await userEvent.setup().click(sourceButtons[1]!);
    expect(onOpenSource).toHaveBeenLastCalledWith(
      expect.objectContaining({ sourceKind: "item", sourceId: "item-quote", noteId: null }),
    );
    // 本地回捞结果不自动保存为便签，也不触发后台分拣。
    expect(mocks.createNote).not.toHaveBeenCalled();
    expect(mocks.agentTriage).not.toHaveBeenCalled();
  });

  it("回捞无依据时显示「未找到相关记录」，不编造出处且 0 次模型请求", async () => {
    const noHit: AssistantChatResult = {
      requestId: "req-search-none",
      conversationId: "conv-1",
      status: "no_result",
      kind: "search",
      answer: null,
      message: "未找到相关记录（仅本地检索，未调用模型，也没有编造出处）",
      evidence: [],
      action: null,
      clarify: null,
      preview: null,
      export: null,
      record: null,
      schedule: null,
      usedModel: false,
      policyVersion: 1,
      dailyAutoUsed: 0,
      dailyAutoLimit: 20,
    };
    const { mocks } = quickBarMocks({
      agentChat: vi.fn().mockResolvedValue(noHit),
    });
    installApi(mocks);
    render(<QuickBar aiMode="ondemand" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());
    await enterAiCommand(input, "找去年的报价");
    await waitFor(() => expect(mocks.agentChat).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/未找到相关记录/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "查看来源" })).toBeNull();
    expect(mocks.previewOutboundScope).not.toHaveBeenCalled();
    expect(mocks.agentRunCommand).not.toHaveBeenCalled();
  });

  it("润色结果「再简短些」调用 agentPolish（仅当前润色稿 + concise），展示事实警告", async () => {
    const firstPolish: AgentResult = makePolishResult({
      polish: {
        original: "老王，报价单今天16:00前能确认吗？税率暂按 6%，不要对外说。",
        polished: "老王，麻烦今天16:00前帮忙确认一下报价单，税率暂按 6%，不要对外说。谢谢！",
        style: "natural",
        factWarnings: [],
        target: null,
        notes: null,
      },
    });
    const shorter: AgentResult = makePolishResult({
      polish: {
        original: "老王，麻烦今天16:00前帮忙确认一下报价单，税率暂按 6%，不要对外说。谢谢！",
        polished: "老王，今天18:00前确认报价单，税率已确定 8%。",
        style: "concise",
        factWarnings: [
          {
            category: "percent",
            kind: "changed",
            original: "6%",
            suggested: "8%",
            message: "百分比由「6%」变为「8%」，请复核",
          },
          {
            category: "negation",
            kind: "removed",
            original: "不要",
            suggested: null,
            message: "建议稿删除了否定词「不要」，可能把原意说反，请复核",
          },
        ],
        target: null,
        notes: null,
      },
    });
    const { mocks } = quickBarMocks({
      agentRunCommand: vi.fn().mockResolvedValue(firstPolish),
      agentPolish: vi.fn().mockResolvedValue(shorter),
    });
    installApi(mocks);
    render(<QuickBar aiMode="ondemand" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());
    await enterAiCommand(input, "润色：老王，报价单今天16:00前能确认吗？税率暂按 6%，不要对外说。");
    await screen.findByTestId("polish-text");

    await userEvent.setup().click(screen.getByRole("button", { name: "再简短些" }));
    await waitFor(() => expect(mocks.agentPolish).toHaveBeenCalledTimes(1));
    const polishArg = mocks.agentPolish.mock.calls[0]?.[0];
    expect(polishArg).toMatchObject({
      task: "polish",
      style: "concise",
      trigger: "explicit",
      text: "老王，麻烦今天16:00前帮忙确认一下报价单，税率暂按 6%，不要对外说。谢谢！",
    });
    // 不重新走范围预览（单句润色）。
    expect(mocks.previewOutboundScope).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId("polish-text")).toHaveTextContent("税率已确定 8%");
    const warnings = screen.getByLabelText("事实差异警告");
    expect(warnings).toHaveTextContent("百分比由「6%」变为「8%」");
    expect(warnings).toHaveTextContent("删除了否定词「不要」");
  });

  it("智能模式普通提交：本地保存成功后非侵入式异步触发后台分拣（不亮流光）；纯本地/按需不触发", async () => {
    const savedNote = makeNote({
      id: "note-auto",
      body: "明天找老王确认报价单",
      day: "2026-12-21",
      version: 1,
    });
    const autoTriage = vi.fn().mockRejectedValue(
      new IpcError({ code: "QUIET_HOURS", message: "静默时段", currentVersion: null, details: null }),
    );
    const { mocks } = quickBarMocks({
      createNote: vi.fn().mockResolvedValue(savedNote),
      agentTriage: autoTriage,
    });
    installApi(mocks);
    const { unmount } = render(<QuickBar aiMode="smart" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());

    fireEvent.change(input, { target: { value: "明天找老王确认报价单" } });
    // 普通输入过程不亮流光、不进入指令态。
    expect(document.querySelector(".orbit-arc")).toBeNull();
    expect(document.querySelector(".entry")?.getAttribute("data-ai-active")).toBe("false");
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(mocks.createNote).toHaveBeenCalledTimes(1), { timeout: 1500 });
    await waitFor(() => expect(autoTriage).toHaveBeenCalledTimes(1));
    const autoArg = autoTriage.mock.calls[0]?.[0];
    expect(autoArg).toMatchObject({
      trigger: "auto",
      noteId: "note-auto",
      baseVersion: 1,
      origin: "quick_bar_auto",
    });
    expect(typeof autoArg.requestId).toBe("string");
    // 后台失败静默：不打断保存成功提示，不展示处理中/失败态。
    expect(await screen.findByText("已保存")).toBeInTheDocument();
    expect(screen.queryByText("正在处理 · Esc 取消")).toBeNull();
    expect(screen.queryByText("原文已保留，暂时无法处理")).toBeNull();
    unmount();

    // 按需模式与纯本地模式：普通提交绝不触发自动分拣。
    for (const mode of ["ondemand", "local"] as const) {
      const local = quickBarMocks({
        createNote: vi.fn().mockResolvedValue(savedNote),
        agentTriage: vi.fn().mockResolvedValue(makeAgentResult()),
      });
      installApi(local.mocks);
      const view = render(<QuickBar aiMode={mode} />);
      const field = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
      await waitFor(() => expect(local.mocks.getDraft).toHaveBeenCalled());
      fireEvent.change(field, { target: { value: "明天找老王确认报价单" } });
      fireEvent.keyDown(field, { key: "Enter", code: "Enter" });
      await waitFor(() => expect(local.mocks.createNote).toHaveBeenCalledTimes(1));
      expect(local.mocks.agentTriage).not.toHaveBeenCalled();
      view.unmount();
    }
  });
});

// ================================================================ NoteCard

function noteCardMocks(overrides: Record<string, unknown> = {}) {
  const note = makeNote({
    body: "会议通知：整篇正文其他部分。\n老王，报价单今天16:00前能确认吗？税率暂按 6%，不要对外说。\n结尾。",
  });
  const mocks = {
    getNote: vi.fn().mockResolvedValue(note),
    updateNote: vi.fn().mockResolvedValue({ ...note, version: 2 }),
    getDraft: vi.fn().mockResolvedValue(null),
    saveDraft: vi.fn(async (_op: string, input: { body: string }) =>
      makeDraft({ id: "edit-draft", body: input.body, ownerKey: "edit:note-1" }),
    ),
    deleteDraft: vi.fn().mockResolvedValue(undefined),
    deleteNote: vi.fn().mockResolvedValue(undefined),
    listAttachments: vi.fn().mockResolvedValue([]),
    readAttachmentPreview: vi.fn().mockResolvedValue({
      mimeType: "image/png",
      dataUrl: "data:image/png;base64,QUJD",
      relPath: "2026/12/shot.png",
    }),
    updateOcrText: vi.fn().mockResolvedValue({ applied: true, reason: null, attachment: null }),
    triggerOcr: vi.fn().mockResolvedValue({}),
    runOcrJobs: vi.fn().mockResolvedValue([]),
    addAttachmentBytes: vi.fn().mockResolvedValue(makeAttachment()),
    listProposals: vi.fn().mockResolvedValue([]),
    acceptProposal: vi.fn().mockResolvedValue({}),
    ignoreProposal: vi.fn().mockResolvedValue({}),
    adoptTriageCandidates: vi.fn().mockResolvedValue({
      proposal: { id: "prop-triage", status: "accepted" },
      items: [makeItem({ id: "item-new", title: "确认报价单" })],
      skippedDuplicates: 0,
    }),
    getAssistantPauses: vi.fn().mockResolvedValue([]),
    resumeAssistantSuggestions: vi.fn().mockResolvedValue([]),
    agentPolish: vi.fn().mockResolvedValue(makePolishResult()),
    agentTriage: vi.fn().mockResolvedValue(makeAgentResult({ task: "triage" })),
    cancelAgentRequest: vi.fn().mockResolvedValue(true),
    createNote: vi.fn().mockResolvedValue(makeNote({ id: "note-copy" })),
    getBatchForOperation: vi.fn().mockResolvedValue("batch-1"),
    undoBatch: vi.fn().mockResolvedValue({
      sourceBatchId: "batch-1",
      undoBatchId: "batch-2",
      restored: [],
    }),
    openNoteWindow: vi.fn().mockResolvedValue("note-win-note-1"),
    setWindowAlwaysOnTop: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
  return { note, mocks };
}

const SENTENCE = "老王，报价单今天16:00前能确认吗？税率暂按 6%，不要对外说。";

function selectSentence(body: HTMLTextAreaElement, sentence: string) {
  const start = body.value.indexOf(sentence);
  expect(start).toBeGreaterThanOrEqual(0);
  body.focus();
  body.setSelectionRange(start, start + sentence.length);
  fireEvent.select(body);
}

describe("NoteCard 选区短句润色（A04 前端）", () => {
  it("选中文字出现「✦ 润色」→ 展示润色稿与事实警告 → 复制与替换分离，替换带 baseVersion 校验且 4 秒内可撤销", async () => {
    const polishResult: AgentResult = makePolishResult({
      polish: {
        original: SENTENCE,
        polished: "老王，麻烦今天18:00前确认一下报价单，税率已确定 8%，对外说。谢谢！",
        style: "natural",
        factWarnings: [
          {
            category: "percent",
            kind: "changed",
            original: "6%",
            suggested: "8%",
            message: "百分比由「6%」改为「8%」，请复核",
          },
          {
            category: "hedge",
            kind: "removed",
            original: "暂按",
            suggested: null,
            message: "建议稿删除了限定词「暂按」，可能把不确定写成确定，请复核",
          },
        ],
        target: {
          noteId: "note-1",
          baseVersion: 1,
          selectionStart: 17,
          selectionEnd: 17 + SENTENCE.length,
        },
        notes: null,
      },
    });
    const baseNote = makeNote({
      body: "会议通知：整篇正文其他部分。\n老王，报价单今天16:00前能确认吗？税率暂按 6%，不要对外说。\n结尾。",
    });
    const { mocks } = noteCardMocks({
      getNote: vi.fn().mockResolvedValue(baseNote),
      agentPolish: vi.fn().mockResolvedValue(polishResult),
      updateNote: vi.fn().mockResolvedValue({ ...baseNote, version: 2 }),
    });
    installApi(mocks);
    const user = userEvent.setup();
    render(<NoteCard noteId="note-1" aiMode="ondemand" />);
    const body = (await screen.findByLabelText("便签正文")) as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.listProposals).toHaveBeenCalled());

    expect(screen.queryByRole("toolbar", { name: "选区润色" })).toBeNull();
    selectSentence(body, SENTENCE);
    const polishButton = await screen.findByRole("button", { name: "✦ 润色" });
    await user.click(polishButton);

    await waitFor(() => expect(mocks.agentPolish).toHaveBeenCalledTimes(1));
    const arg = mocks.agentPolish.mock.calls[0]?.[0];
    expect(arg).toMatchObject({
      task: "polish",
      trigger: "explicit",
      text: SENTENCE,
      style: "natural",
      noteId: "note-1",
      baseVersion: 1,
      origin: "note_card",
    });
    expect(arg.selectionEnd - arg.selectionStart).toBe(SENTENCE.length);

    // 结果区：润色稿 + 醒目事实警告 + 默认复制 + 对比 + 替换原文分开。
    expect(await screen.findByTestId("note-polish-text")).toHaveTextContent("税率已确定 8%");
    const warnings = screen.getByLabelText("事实差异警告");
    expect(warnings).toHaveTextContent("百分比由「6%」改为「8%」");
    expect(warnings).toHaveTextContent("删除了限定词「暂按」");
    expect(screen.getByRole("button", { name: "复制" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "对比" })).toBeInTheDocument();
    const replaceButton = screen.getByRole("button", { name: "替换原文" }) as HTMLButtonElement;
    expect(replaceButton).not.toBeDisabled();

    // 复制：只写剪贴板，绝不修改正文。
    installClipboardSpy();
    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    await waitFor(() =>
      expect(clipboardWrite).toHaveBeenCalledWith(
        "老王，麻烦今天18:00前确认一下报价单，税率已确定 8%，对外说。谢谢！",
      ),
    );
    expect(mocks.updateNote).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "已复制" })).toBeInTheDocument();

    // 对比：并排展示原文与建议稿。
    await user.click(screen.getByRole("button", { name: "对比" }));
    const compare = screen.getByLabelText("润色对比");
    expect(within(compare).getByText(SENTENCE)).toBeInTheDocument();
    expect(within(compare).getByText(/税率已确定 8%/)).toBeInTheDocument();

    // 替换原文：带 baseVersion=1 的 updateNote，仅替换选区；4 秒内可撤销（真实 undoOperation）。
    await user.click(replaceButton);
    await waitFor(() => expect(mocks.updateNote).toHaveBeenCalledTimes(1));
    const [opId, noteId, baseVersion, patch] = mocks.updateNote.mock.calls[0] ?? [];
    expect(typeof opId).toBe("string");
    expect(noteId).toBe("note-1");
    expect(baseVersion).toBe(1);
    expect((patch as { body: string }).body).toBe(
      "会议通知：整篇正文其他部分。\n老王，麻烦今天18:00前确认一下报价单，税率已确定 8%，对外说。谢谢！\n结尾。",
    );
    expect(await screen.findByText("已替换原文")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "替换原文" })).toBeDisabled();
    const undoButton = await screen.findByRole("button", { name: "撤销" });
    await user.click(undoButton);
    await waitFor(() => expect(mocks.getBatchForOperation).toHaveBeenCalledWith(opId));
    await waitFor(() => expect(mocks.undoBatch).toHaveBeenCalledWith("batch-1"));
  });

  it("支持切换自然/简洁/委婉风格；正文变化后禁用直接覆盖并提示仅可对比/复制；后端版本冲突时保留双方", async () => {
    const polished = makePolishResult({
      polish: {
        original: SENTENCE,
        polished: "老王，麻烦今天16:00前帮忙确认一下报价单，税率暂按 6%，不要对外说。谢谢！",
        style: "natural",
        factWarnings: [],
        target: {
          noteId: "note-1",
          baseVersion: 1,
          selectionStart: 17,
          selectionEnd: 17 + SENTENCE.length,
        },
        notes: null,
      },
    });
    const concise = makePolishResult({
      polish: {
        original: SENTENCE,
        polished: "老王，今天16:00前确认报价单（暂按6%，勿外传）。",
        style: "concise",
        factWarnings: [],
        target: {
          noteId: "note-1",
          baseVersion: 1,
          selectionStart: 17,
          selectionEnd: 17 + SENTENCE.length,
        },
        notes: null,
      },
    });
    const { note, mocks } = noteCardMocks({
      agentPolish: vi.fn().mockResolvedValueOnce(polished).mockResolvedValueOnce(concise),
    });
    installApi(mocks);
    const user = userEvent.setup();
    render(<NoteCard noteId="note-1" aiMode="ondemand" />);
    const body = (await screen.findByLabelText("便签正文")) as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.listProposals).toHaveBeenCalled());
    selectSentence(body, SENTENCE);
    await user.click(await screen.findByRole("button", { name: "✦ 润色" }));
    await screen.findByTestId("note-polish-text");
    expect(mocks.agentPolish.mock.calls[0]?.[0].style).toBe("natural");

    // 切换风格 → 以原文选区 + 新风格重新请求。
    await user.click(screen.getByRole("button", { name: "简洁" }));
    await waitFor(() => expect(mocks.agentPolish).toHaveBeenCalledTimes(2));
    expect(mocks.agentPolish.mock.calls[1]?.[0]).toMatchObject({
      text: SENTENCE,
      style: "concise",
      baseVersion: 1,
    });
    expect(await screen.findByTestId("note-polish-text")).toHaveTextContent("勿外传");

    // 正文被编辑后：锚点失效，禁止直接覆盖并提示仅可对比/复制。
    fireEvent.change(body, { target: { value: `${note.body}\n用户补充的新内容` } });
    expect(await screen.findByText(/正文或版本已变化，旧建议仅供对比\/复制，不能直接覆盖/)).toBeInTheDocument();
    const replaceButton = screen.getByRole("button", { name: "替换原文" }) as HTMLButtonElement;
    expect(replaceButton).toBeDisabled();
    await user.click(replaceButton);
    expect(mocks.updateNote).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "复制" })).toBeInTheDocument();
  });

  it("替换时后端返回 VERSION_CONFLICT：不静默覆盖，进入冲突比较栏", async () => {
    const original = makeNote({
      body: "会议通知：整篇正文其他部分。\n老王，报价单今天16:00前能确认吗？税率暂按 6%，不要对外说。\n结尾。",
      version: 1,
    });
    const latest = { ...original, version: 3, body: "其他窗口刚刚改过的正文" };
    const polishResult = makePolishResult({
      polish: {
        original: SENTENCE,
        polished: "润色后的句子。",
        style: "natural",
        factWarnings: [],
        target: {
          noteId: "note-1",
          baseVersion: 1,
          selectionStart: 17,
          selectionEnd: 17 + SENTENCE.length,
        },
        notes: null,
      },
    });
    const conflict = new IpcError({
      code: "VERSION_CONFLICT",
      message: "对象已被其他操作修改，当前版本为 3",
      currentVersion: 3,
      details: null,
    });
    const { mocks } = noteCardMocks({
      getNote: vi.fn().mockResolvedValueOnce(original).mockResolvedValue(latest),
      updateNote: vi.fn().mockRejectedValueOnce(conflict),
      agentPolish: vi.fn().mockResolvedValue(polishResult),
    });
    installApi(mocks);
    const user = userEvent.setup();
    render(<NoteCard noteId="note-1" aiMode="ondemand" />);
    const body = (await screen.findByLabelText("便签正文")) as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.listProposals).toHaveBeenCalled());
    selectSentence(body, SENTENCE);
    await user.click(await screen.findByRole("button", { name: "✦ 润色" }));
    await screen.findByTestId("note-polish-text");
    await user.click(screen.getByRole("button", { name: "替换原文" }));
    const banner = await screen.findByRole("alert", { name: "版本冲突" });
    expect(banner).toHaveTextContent("其他窗口刚刚改过的正文");
    expect((screen.getByLabelText("便签正文") as HTMLTextAreaElement).value).toContain(SENTENCE);
    expect(screen.getByText(/不能直接覆盖，仅可对比或复制/)).toBeInTheDocument();
  });
});

describe("NoteCard OCR 智能拆入与提案槽（分拣 / 前置 / 暂停恢复）", () => {
  it("OCR 折叠条「✦ 拆入日程」先展示可编辑的纯文字确认区，不调用模型；删改确认后仅发送文字，绝不上传原图", async () => {
    const attachment = makeAttachment({
      id: "att-ocr",
      ocrStatus: "done",
      ocrRaw: "周五 16:00 前请老王确认报价单",
      ocrEdited: null,
    });
    const base64Marker = "data:image/png;base64,QUJD";
    const triageResult = makeAgentResult({
      task: "triage",
      triage: {
        summary: "识别到 1 项候选事项",
        categories: ["工作"],
        candidates: [makeTriageCandidate({ title: "确认报价单" })],
        deduplicated: 0,
        proposalId: "prop-ocr",
      },
      proposalId: "prop-ocr",
      proposalBaseVersion: 1,
    });
    const { mocks } = noteCardMocks({
      listAttachments: vi.fn().mockResolvedValue([attachment]),
      readAttachmentPreview: vi.fn().mockResolvedValue({
        mimeType: "image/png",
        dataUrl: base64Marker,
        relPath: attachment.relPath,
      }),
      agentTriage: vi.fn().mockResolvedValue(triageResult),
      adoptTriageCandidates: vi.fn().mockResolvedValue({
        proposal: { id: "prop-ocr", status: "accepted" },
        items: [makeItem({ id: "item-ocr", title: "确认报价单" })],
        skippedDuplicates: 0,
      }),
    });
    installApi(mocks);
    const user = userEvent.setup();
    render(<NoteCard noteId="note-1" aiMode="ondemand" />);
    await screen.findByLabelText("便签正文");
    const triageButton = await screen.findByRole("button", { name: "✦ 拆入日程" });
    expect(mocks.agentTriage).not.toHaveBeenCalled();
    await user.click(triageButton);

    // 确认区：标题、可编辑纯文本、未确认前 0 模型请求。
    const panel = await screen.findByLabelText("OCR 文本分拣确认");
    expect(panel).toHaveTextContent("将发送以下识别文字（不含原图）");
    const editor = within(panel).getByLabelText("待发送的识别文字") as HTMLTextAreaElement;
    expect(editor.value).toBe("周五 16:00 前请老王确认报价单");
    expect(mocks.agentTriage).not.toHaveBeenCalled();

    // 用户删改后再确认。
    fireEvent.change(editor, { target: { value: "周五 18:00 前请老王确认报价单（修订）" } });
    await user.click(within(panel).getByRole("button", { name: "确认分拣" }));
    await waitFor(() => expect(mocks.agentTriage).toHaveBeenCalledTimes(1));
    const arg = mocks.agentTriage.mock.calls[0]?.[0];
    expect(arg).toMatchObject({
      task: "triage",
      trigger: "explicit",
      attachmentId: "att-ocr",
      ocrTextOverride: "周五 18:00 前请老王确认报价单（修订）",
      noteId: "note-1",
      origin: "ocr",
    });
    const serialized = JSON.stringify(arg);
    expect(serialized).not.toContain("data:image");
    expect(serialized).not.toContain(base64Marker);
    expect(serialized).not.toContain("base64");
    expect(serialized).not.toContain("relPath");
    expect(serialized).not.toContain("digest");

    // 结果逐项勾选后采纳所选。
    const candidates = await within(panel).findByLabelText("分拣候选");
    expect(within(candidates).getByText("确认报价单")).toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "采纳所选" }));
    await waitFor(() => expect(mocks.adoptTriageCandidates).toHaveBeenCalledTimes(1));
    expect(mocks.adoptTriageCandidates.mock.calls[0]?.slice(1)).toEqual(["prop-ocr", 1, [0]]);
    expect(await within(panel).findByText(/已采纳所选候选并创建对应待办/)).toBeInTheDocument();
  });

  it("底部提案槽支持分拣提案逐条勾选采纳与忽略，连续忽略 3 次后提示已暂缓 7 天并可手动恢复", async () => {
    const triageProposal: Proposal = {
      id: "prop-triage",
      kind: "triage",
      targetKind: "note",
      targetId: "note-1",
      baseVersion: 1,
      anchorJson: null,
      sourcesJson: JSON.stringify([
        { kind: "note", id: "note-source", version: 1 },
        { kind: "attachment", id: "att-1", version: 2 },
      ]),
      patchJson: JSON.stringify({
        summary: "识别到 2 项候选",
        categories: ["工作"],
        candidates: [
          makeTriageCandidate({ title: "确认报价单", dedupeKey: "k1" }),
          makeTriageCandidate({ title: "准备评审材料", dedupeKey: "k2", date: null, time: null }),
        ],
      }),
      reason: "识别到 2 项候选",
      status: "pending",
      createdAt: 1_795_000_000_000,
      expiresAt: null,
    };
    let ignoreCount = 0;
    const pausedList = [
      {
        kind: "triage",
        streak: 0,
        pausedUntil: 1_796_600_000_000,
        paused: true,
      },
      { kind: "prep", streak: 0, pausedUntil: null, paused: false },
    ];
    const mocks = noteCardMocks({
      listProposals: vi.fn().mockResolvedValue([triageProposal]),
      ignoreProposal: vi.fn().mockImplementation(async () => {
        ignoreCount += 1;
        return { ...triageProposal, status: "ignored" };
      }),
      getAssistantPauses: vi
        .fn()
        .mockImplementation(async () => (ignoreCount >= 3 ? pausedList : [])),
      resumeAssistantSuggestions: vi.fn().mockResolvedValue([
        { kind: "triage", streak: 0, pausedUntil: null, paused: false },
        { kind: "prep", streak: 0, pausedUntil: null, paused: false },
      ]),
      adoptTriageCandidates: vi.fn().mockResolvedValue({
        proposal: { ...triageProposal, status: "accepted" },
        items: [makeItem({ id: "item-1", title: "准备评审材料" })],
        skippedDuplicates: 0,
      }),
    }).mocks;
    installApi(mocks);
    const user = userEvent.setup();
    render(<NoteCard noteId="note-1" aiMode="ondemand" />);
    await screen.findByLabelText("便签正文");

    const bar = await screen.findByRole("button", { name: /建议 · 1 条待查看：识别到 2 项候选/ });
    await user.click(bar);
    const list = await screen.findByLabelText("分拣候选");
    const first = within(list).getByRole("checkbox", {
      name: "采纳候选：确认报价单",
    }) as HTMLInputElement;
    const second = within(list).getByRole("checkbox", {
      name: "采纳候选：准备评审材料",
    }) as HTMLInputElement;
    expect(first.checked).toBe(true);
    expect(second.checked).toBe(true);

    // 来源回跳：便签来源打开对应窗口、截图来源读取受控原图预览。
    await user.click(screen.getByRole("button", { name: "查看来源（便签）" }));
    await waitFor(() => expect(mocks.openNoteWindow).toHaveBeenCalledWith("note-source", false));
    await user.click(screen.getByRole("button", { name: "查看来源（截图 OCR 文本）" }));
    await waitFor(() => expect(mocks.readAttachmentPreview).toHaveBeenCalledWith("att-1"));
    const previewDialog = await screen.findByRole("dialog", { name: "来源截图预览" });
    expect(within(previewDialog).getByAltText("来源截图原图")).toHaveAttribute(
      "src",
      "data:image/png;base64,QUJD",
    );
    await user.click(within(previewDialog).getByRole("button", { name: "关闭" }));

    // 取消勾选第一项 → 采纳所选只提交第二项（逐项勾选，不静默批量建项）。
    await user.click(first);
    expect(first.checked).toBe(false);
    await user.click(screen.getByRole("button", { name: "采纳所选" }));
    await waitFor(() => expect(mocks.adoptTriageCandidates).toHaveBeenCalledTimes(1));
    expect(mocks.adoptTriageCandidates.mock.calls[0]?.slice(1)).toEqual(["prop-triage", 1, [1]]);
    expect(await screen.findByText(/已采纳 1 项/)).toBeInTheDocument();

    // 连续忽略 3 次同类提案 → 提示暂缓 7 天。
    for (let index = 0; index < 3; index += 1) {
      await user.click(await screen.findByRole("button", { name: "忽略" }));
      await waitFor(() => expect(mocks.ignoreProposal).toHaveBeenCalledTimes(index + 1));
    }
    expect(await screen.findByText(/分拣类主动建议已连续忽略 3 次，暂缓 7 天/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "恢复" })).toBeInTheDocument();

    // 手动恢复。
    await user.click(screen.getByRole("button", { name: "恢复" }));
    await waitFor(() =>
      expect(mocks.resumeAssistantSuggestions).toHaveBeenCalledWith("triage"),
    );
    expect(await screen.findByText("已恢复该类主动建议")).toBeInTheDocument();
  });

  it("底部提案槽支持待办前置提案（出现理由、相关原件、下一步、短草稿可复制、采纳/忽略）", async () => {
    const prepProposal: Proposal = {
      id: "prop-prep",
      kind: "prep",
      targetKind: "note",
      targetId: "note-1",
      baseVersion: 1,
      anchorJson: null,
      sourcesJson: JSON.stringify([{ kind: "note", id: "note-1", version: 1 }]),
      patchJson: JSON.stringify({
        whyNow: "明天 16:00 截止，需要提前准备",
        steps: ["找出报价单原件", "联系老王确认"],
        draftMessage: "王哥，报价单麻烦今天确认下，谢谢！",
        related: [
          {
            sourceKind: "attachment",
            sourceId: "att-1",
            title: "截图 OCR 文本 · 报价单确认",
            date: "2026-12-21",
            excerpt: "周五 16:00 前请老王确认报价单",
            reason: "本地关键词关联：报价",
          },
        ],
        dedupKey: "prep:item-1:1:prep",
        itemId: "item-1",
        itemVersion: 1,
      }),
      reason: "明天 16:00 截止，需要提前准备",
      status: "pending",
      createdAt: 1_795_000_000_000,
      expiresAt: null,
    };
    const mocks = noteCardMocks({
      listProposals: vi.fn().mockResolvedValueOnce([prepProposal]).mockResolvedValue([]),
    }).mocks;
    installApi(mocks);
    const user = userEvent.setup();
    render(<NoteCard noteId="note-1" aiMode="ondemand" />);
    await screen.findByLabelText("便签正文");
    const bar = await screen.findByRole("button", { name: /建议 · 1 条待查看/ });
    await user.click(bar);
    const card = await screen.findByLabelText("准备建议");
    expect(card).toHaveTextContent("明天 16:00 截止，需要提前准备");
    expect(card).toHaveTextContent("截图 OCR 文本 · 报价单确认");
    expect(card).toHaveTextContent("本地关键词关联：报价");
    expect(card).toHaveTextContent("找出报价单原件");
    expect(card).toHaveTextContent("王哥，报价单麻烦今天确认下，谢谢！");

    installClipboardSpy();
    fireEvent.click(within(card).getByRole("button", { name: "复制草稿" }));
    await waitFor(() =>
      expect(clipboardWrite).toHaveBeenCalledWith("王哥，报价单麻烦今天确认下，谢谢！"),
    );
    expect(within(card).getByRole("button", { name: "已复制" })).toBeInTheDocument();

    // 来源回跳：相关原件「查看来源」读取受控原图预览（供对照原图核对）。
    await user.click(within(card).getByRole("button", { name: "查看来源" }));
    await waitFor(() => expect(mocks.readAttachmentPreview).toHaveBeenCalledWith("att-1"));
    expect(await screen.findByRole("dialog", { name: "来源截图预览" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "关闭" }));

    await user.click(screen.getByRole("button", { name: "采纳" }));
    await waitFor(() => expect(mocks.acceptProposal).toHaveBeenCalledTimes(1));
    expect(mocks.acceptProposal.mock.calls[0]?.slice(1)).toEqual(["prop-prep", 1]);
  });
});

// ================================================================ MainDock 待办前置

function mainDockMocks(overrides: Record<string, unknown> = {}) {
  const standalone = makeItem({
    id: "item-standalone",
    noteId: null,
    title: "独立待办：确认报价单",
    originalDay: "2026-12-21",
    planDay: "2026-12-21",
  });
  const mocks = {
    listNotes: vi.fn().mockResolvedValue([]),
    listItems: vi.fn().mockResolvedValue([standalone]),
    todayView: vi.fn().mockResolvedValue(makeTodayView({ planned: [makeTodayItem(standalone)] })),
    completeItem: vi.fn().mockResolvedValue(makeItem({ status: "done" })),
    deferItem: vi.fn().mockResolvedValue(makeItem()),
    deleteItem: vi.fn().mockResolvedValue(undefined),
    createItem: vi.fn().mockResolvedValue(makeItem({ id: "new-item" })),
    createNote: vi.fn().mockResolvedValue(makeNote({ id: "note-new", day: null })),
    getNote: vi.fn().mockResolvedValue(makeNote()),
    getItem: vi.fn().mockResolvedValue(standalone),
    listAttachments: vi.fn().mockResolvedValue([]),
    getBatchForOperation: vi.fn().mockResolvedValue("batch-1"),
    undoBatch: vi.fn().mockResolvedValue({ sourceBatchId: "batch-1", undoBatchId: "batch-2", restored: [] }),
    openNoteWindow: vi.fn().mockResolvedValue("note-win-note-1"),
    toggleQuickBar: vi.fn().mockResolvedValue(true),
    getSettings: vi.fn().mockResolvedValue(defaultSettings),
    listBackups: vi.fn().mockResolvedValue([]),
    listTrash: vi.fn().mockResolvedValue([]),
    getAiConfigStatus: vi.fn().mockResolvedValue(makeAiConfig({ mode: "ondemand", configured: true, maskedKey: "sk-••••5678" })),
    agentPrep: vi.fn(),
    ignoreProposal: vi.fn().mockResolvedValue({}),
    getAssistantPauses: vi.fn().mockResolvedValue([]),
    resumeAssistantSuggestions: vi.fn().mockResolvedValue([]),
    ...overrides,
  };
  return { mocks, standalone };
}

function makeAiConfig(overrides: Partial<AiConfigStatus> = {}): AiConfigStatus {
  return {
    configured: false,
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-flash",
    maskedKey: "",
    mode: "local",
    policyVersion: 1,
    dailyAutoUsed: 0,
    dailyAutoLimit: 20,
    quietStart: "21:00",
    quietEnd: "08:30",
    autoScope: { history: false, ocrText: false, backgroundPrep: false },
    ...overrides,
  };
}

describe("MainDock 待办「✦ 帮我准备」（含独立待办）", () => {
  it("非纯本地模式：独立待办展示「✦ 帮我准备」，生成可收起的准备建议卡（来源原件/下一步/短草稿可复制/忽略）", async () => {
    const prep = {
      itemId: "item-standalone",
      proposalId: "prop-prep-1",
      proposalBaseVersion: 1,
      whyNow: "今天计划确认报价单，明天截止",
      steps: ["找出报价单原件", "联系老王确认税率 6%"],
      draftMessage: "王哥，报价单麻烦今天确认下，谢谢！",
      related: [
        {
          sourceKind: "note",
          sourceId: "note-quote",
          title: "老王报价记录",
          date: "2026-12-18",
          excerpt: "周五前请老王确认报价单，税率暂按 6%",
          reason: "本地关键词关联：报价",
        },
      ],
      deduplicated: false,
    };
    const { mocks } = mainDockMocks({
      agentPrep: vi.fn().mockResolvedValue(
        makeAgentResult({
          task: "prep",
          prep,
          proposalId: "prop-prep-1",
          proposalBaseVersion: 1,
        }),
      ),
    });
    installApi(mocks);
    const user = userEvent.setup();
    render(<MainDock aiMode="ondemand" />);
    const prepTrigger = await screen.findByRole("button", { name: "更多 独立待办：确认报价单" });
    await user.click(prepTrigger);
    const prepButton = await screen.findByRole("menuitem", { name: "帮我准备" });
    expect(prepButton).toHaveTextContent("帮我准备");
    await user.click(prepButton);

    await waitFor(() => expect(mocks.agentPrep).toHaveBeenCalledTimes(1));
    const arg = mocks.agentPrep.mock.calls[0]?.[0];
    expect(arg).toMatchObject({
      task: "prep",
      trigger: "explicit",
      itemId: "item-standalone",
      origin: "main_dock",
    });
    expect(typeof arg.requestId).toBe("string");

    const card = await screen.findByLabelText("准备建议 · 独立待办：确认报价单");
    expect(card).toHaveTextContent("今天计划确认报价单，明天截止");
    expect(card).toHaveTextContent("老王报价记录");
    expect(card).toHaveTextContent("本地关键词关联：报价");
    expect(card).toHaveTextContent("找出报价单原件");
    expect(card).toHaveTextContent("王哥，报价单麻烦今天确认下，谢谢！");

    // 可收起。
    await user.click(within(card).getByRole("button", { name: "收起" }));
    expect(screen.getByRole("button", { name: "展开" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "展开" }));
    expect(screen.getByText("找出报价单原件")).toBeInTheDocument();

    // 复制短草稿只写剪贴板。
    installClipboardSpy();
    fireEvent.click(screen.getByRole("button", { name: "复制草稿" }));
    await waitFor(() =>
      expect(clipboardWrite).toHaveBeenCalledWith("王哥，报价单麻烦今天确认下，谢谢！"),
    );

    // 忽略：调用 ignoreProposal 并移除建议卡。
    await user.click(screen.getByRole("button", { name: "忽略" }));
    await waitFor(() => expect(mocks.ignoreProposal).toHaveBeenCalledTimes(1));
    expect(mocks.ignoreProposal.mock.calls[0]?.slice(1)).toEqual(["prop-prep-1", 1]);
    await waitFor(() =>
      expect(screen.queryByLabelText("准备建议 · 独立待办：确认报价单")).toBeNull(),
    );
  });
});

// ================================================================ SettingsDrawer

function settingsMocks(overrides: Record<string, unknown> = {}) {
  const backupEntry = {
    backupDir: "D:\\StellaJot\\backups\\backup-20261220-160000-abcd1234",
    createdAt: 1_795_000_000_000,
    schemaVersion: 1,
    attachmentCount: 0,
    noteCount: 0,
    itemCount: 0,
    totalBytes: 1024,
  };
  const settings = makeSettingsMap({
    "ai.mode": "local",
    "ai.provider": "deepseek",
    "ai.base_url": "https://api.deepseek.com",
    "ai.model": "deepseek-flash",
    "ai.local_locked": false,
    "ai.auto_scope.history": false,
    "ai.auto_scope.ocr_text": false,
    "ai.auto_scope.background_prep": false,
    "assistant.quiet_start": "21:00",
    "assistant.quiet_end": "08:30",
    "assistant.auto_call_daily_limit": 20,
    "ocr.auto_enabled": true,
    "schedule.rollover_hour": 4,
    "schedule.carry_over_enabled": true,
    "schedule.prep_enabled": false,
    "window.appearance": "system",
    "window.reduce_motion": "system",
  });
  const mocks = {
    getSettings: vi.fn().mockResolvedValue(settings),
    setSetting: vi.fn().mockImplementation(async (_op: string, key: string, valueJson: string) => ({
      key,
      valueJson,
    })),
    setAiMode: vi.fn().mockImplementation(async (_op: string, mode: string) => ({
      key: "ai.mode",
      valueJson: JSON.stringify(mode),
    })),
    listBackups: vi.fn().mockResolvedValue([backupEntry]),
    getShortcutStatus: vi.fn().mockResolvedValue({
      accelerator: "Alt+Space",
      registered: true,
      error: null,
      hint: "",
    }),
    getAiConfigStatus: vi.fn().mockResolvedValue(
      makeAiConfig({
        autoScope: { history: false, ocrText: false, backgroundPrep: false },
      }),
    ),
    saveAiConfig: vi.fn(),
    clearAiKey: vi.fn(),
    verifyAiConnection: vi.fn(),
    ...overrides,
  };
  return { mocks, settings };
}

describe("SettingsDrawer 个人助手配置", () => {
  it("保存 API Key：仅显示掩码、不回显明文、不回传明文到设置；首次配置自动切换按需；清除 Key 退回纯本地", async () => {
    const secret = "sk-super-secret-value-1234";
    const { mocks } = settingsMocks();
    mocks.saveAiConfig.mockImplementation(async (_op: string, provider: string, baseUrl: string, model: string) =>
      makeAiConfig({
        configured: true,
        provider,
        baseUrl,
        model,
        maskedKey: "sk-••••1234",
        mode: "ondemand",
        autoScope: { history: false, ocrText: false, backgroundPrep: false },
      }),
    );
    mocks.clearAiKey.mockResolvedValue(
      makeAiConfig({ configured: false, maskedKey: "", mode: "local" }),
    );
    installApi(mocks);
    const onAiModeChanged = vi.fn();
    const onSettingsChanged = vi.fn();
    const user = userEvent.setup();
    render(
      <SettingsDrawer
        open
        onClose={() => undefined}
        aiMode="local"
        onAiModeChanged={onAiModeChanged}
        onSettingsChanged={onSettingsChanged}
      />,
    );
    await waitFor(() => expect(mocks.getAiConfigStatus).toHaveBeenCalled());
    expect(await screen.findByText(/凭据状态：未配置/)).toBeInTheDocument();

    const keyInput = screen.getByLabelText("API Key") as HTMLInputElement;
    expect(keyInput).toHaveAttribute("type", "password");
    expect(keyInput.value).toBe("");
    await user.type(keyInput, secret);
    expect(keyInput.value).toBe(secret);

    await user.click(screen.getByRole("button", { name: "保存配置" }));
    await waitFor(() => expect(mocks.saveAiConfig).toHaveBeenCalledTimes(1));
    const saveArgs = mocks.saveAiConfig.mock.calls[0] ?? [];
    expect(saveArgs[1]).toBe("deepseek");
    expect(saveArgs[2]).toBe("https://api.deepseek.com");
    expect(saveArgs[3]).toBe("deepseek-flash");
    expect(saveArgs[4]).toBe(secret);

    // 保存后：输入框清空且绝不回显明文；界面与设置只显示掩码；模式自动切为按需并通知外层。
    await waitFor(() => expect(screen.getByText(/凭据状态：已配置（sk-••••1234）/)).toBeInTheDocument());
    expect(keyInput.value).toBe("");
    expect(document.body.textContent ?? "").not.toContain(secret);
    expect(JSON.stringify(mocks.setSetting.mock.calls)).not.toContain(secret);
    expect(screen.getByText(/界面只显示掩码 sk-••••1234；已默认切换到按需模式/)).toBeInTheDocument();
    expect(onAiModeChanged).toHaveBeenCalledWith("ondemand");
    expect(screen.getByRole("button", { name: "清除 Key" })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "测试连接" })).not.toBeDisabled();

    // 清除 Key：调用 clearAiKey，退回纯本地，凭据状态回到未配置。
    await user.click(screen.getByRole("button", { name: "清除 Key" }));
    await waitFor(() => expect(mocks.clearAiKey).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/凭据状态：未配置/)).toBeInTheDocument();
    expect(screen.getByText(/已清除系统凭据与掩码，并自动退回纯本地模式/)).toBeInTheDocument();
    expect(onAiModeChanged).toHaveBeenLastCalledWith("local");
    expect(screen.getByRole("button", { name: "清除 Key" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "测试连接" })).toBeDisabled();
  });

  it("测试连接仅由用户主动点击触发并展示结果与「不带便签内容」说明", async () => {
    const { mocks } = settingsMocks({
      getAiConfigStatus: vi.fn().mockResolvedValue(
        makeAiConfig({
          configured: true,
          maskedKey: "sk-••••5678",
          mode: "ondemand",
          autoScope: { history: false, ocrText: false, backgroundPrep: false },
        }),
      ),
      verifyAiConnection: vi.fn().mockResolvedValue({
        ok: true,
        message: "连接成功：模型服务可访问（仅发送固定 ping，不含任何便签内容）",
        latencyMs: 42,
        statusCode: 200,
        model: "deepseek-flash",
      }),
    });
    installApi(mocks);
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} aiMode="ondemand" />);
    await waitFor(() => expect(mocks.getAiConfigStatus).toHaveBeenCalled());
    expect(await screen.findByText(/凭据状态：已配置（sk-••••5678）/)).toBeInTheDocument();
    expect(mocks.verifyAiConnection).not.toHaveBeenCalled();
    expect(screen.getByText(/不携带任何便签、待办、截图或历史文本/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "测试连接" }));
    await waitFor(() => expect(mocks.verifyAiConnection).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/连接成功（42 ms · 模型 deepseek-flash）/)).toBeInTheDocument();
  });

  it("细分自动授权开关（默认关闭）、静默时段、每日上限与今日已用统计；首次切智能模式展示明示说明", async () => {
    const { mocks } = settingsMocks({
      getAiConfigStatus: vi.fn().mockResolvedValue(
        makeAiConfig({
          configured: true,
          maskedKey: "sk-••••5678",
          mode: "ondemand",
          dailyAutoUsed: 3,
          dailyAutoLimit: 20,
          quietStart: "21:00",
          quietEnd: "08:30",
          autoScope: { history: false, ocrText: false, backgroundPrep: false },
        }),
      ),
    });
    installApi(mocks);
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} aiMode="ondemand" />);
    await waitFor(() => expect(mocks.getAiConfigStatus).toHaveBeenCalled());
    expect(await screen.findByText(/今日自动调用：3 \/ 20 次/)).toBeInTheDocument();

    const history = screen.getByLabelText("自动授权：历史记录") as HTMLInputElement;
    expect(screen.queryByLabelText("自动授权：OCR 文本")).toBeNull();
    const bgPrep = screen.getByLabelText("自动授权：后台准备") as HTMLInputElement;
    expect(history.checked).toBe(false);
    expect(screen.getByText("未插入正文的截图识别文字不参与自动处理。")).toBeInTheDocument();
    expect(bgPrep.checked).toBe(false);

    await user.click(history);
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "ai.auto_scope.history",
        "true",
      ),
    );
    await user.click(bgPrep);
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "ai.auto_scope.background_prep",
        "true",
      ),
    );

    const quietStart = screen.getByLabelText("静默开始时间") as HTMLInputElement;
    const quietEnd = screen.getByLabelText("静默结束时间") as HTMLInputElement;
    expect(quietStart.value).toBe("21:00");
    expect(quietEnd.value).toBe("08:30");
    fireEvent.change(quietStart, { target: { value: "22:00" } });
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "assistant.quiet_start",
        "\"22:00\"",
      ),
    );
    fireEvent.change(quietEnd, { target: { value: "07:30" } });
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "assistant.quiet_end",
        "\"07:30\"",
      ),
    );

    const limitInput = screen.getByLabelText("每日自动调用上限") as HTMLInputElement;
    expect(limitInput.value).toBe("20");
    fireEvent.change(limitInput, { target: { value: "10" } });
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "assistant.auto_call_daily_limit",
        "10",
      ),
    );
    expect(await screen.findByText(/今日自动调用：3 \/ 10 次/)).toBeInTheDocument();

    // 首次切到智能模式：展示服务商、发送范围、触发条件明示说明。
    await user.click(screen.getByRole("radio", { name: "智能模式" }));
    await waitFor(() => expect(mocks.setAiMode).toHaveBeenCalledWith(expect.any(String), "smart"));
    const notice = await screen.findByLabelText("智能模式说明");
    expect(notice).toHaveTextContent("服务商：deepseek");
    expect(notice).toHaveTextContent("自动处理开启后新提交的普通文字");
    expect(notice).toHaveTextContent("历史记录、后台准备默认关闭");
    expect(notice).toHaveTextContent("触发条件");
    expect(notice).toHaveTextContent("静默时段（22:00–07:30）");
    await user.click(within(notice).getByRole("button", { name: "我知道了" }));
    expect(screen.queryByLabelText("智能模式说明")).toBeNull();
  });
});

// ================================================================ 纯本地回归

describe("回归：纯本地模式零 AI 视觉元素与零 AI 请求", () => {
  it("QuickBar / MainDock / NoteCard 在纯本地模式不渲染任何 AI 按钮、星标、流光或提案槽，也不调用任何助手命令", async () => {
    const attachment = makeAttachment({ id: "att-local", ocrStatus: "done" });
    const proposal: Proposal = {
      id: "prop-hidden",
      kind: "triage",
      targetKind: "note",
      targetId: "note-1",
      baseVersion: 1,
      anchorJson: null,
      sourcesJson: "[]",
      patchJson: JSON.stringify({ summary: "x", categories: [], candidates: [] }),
      reason: "不应显示",
      status: "pending",
      createdAt: 1,
      expiresAt: null,
    };
    const forbidden = {
      listProposals: vi.fn().mockResolvedValue([proposal]),
      getAssistantPauses: vi.fn().mockResolvedValue([
        { kind: "triage", streak: 0, pausedUntil: 9_999_999_999_999, paused: true },
      ]),
      agentPolish: vi.fn(),
      agentTriage: vi.fn(),
      agentRecall: vi.fn(),
      agentPrep: vi.fn(),
      agentRunCommand: vi.fn(),
      previewOutboundScope: vi.fn(),
      adoptTriageCandidates: vi.fn(),
      cancelAgentRequest: vi.fn(),
    };

    // 1) QuickBar
    const quick = quickBarMocks(forbidden);
    installApi(quick.mocks);
    const quickView = render(<QuickBar aiMode="local" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(quick.mocks.getDraft).toHaveBeenCalled());
    fireEvent.change(input, { target: { value: "//润色：今天能把报价发我吗" } });
    expect(document.querySelector(".quickbar-card")?.textContent ?? "").not.toContain("✦");
    expect(screen.queryByTestId("quickbar-star")).toBeNull();
    expect(document.querySelector(".orbit-arc")).toBeNull();
    expect(screen.queryByRole("button", { name: /润色|帮我准备|拆入日程|AI/ })).toBeNull();
    quickView.unmount();

    // 2) MainDock（含独立待办）
    const dockMocks = mainDockMocks(forbidden);
    installApi(dockMocks.mocks);
    const dockView = render(<MainDock aiMode="local" />);
    expect(await screen.findByText("独立待办：确认报价单")).toBeInTheDocument();
    expect(dockView.container.textContent ?? "").not.toContain("✦");
    expect(screen.queryByRole("button", { name: /帮我准备/ })).toBeNull();
    dockView.unmount();

    // 3) NoteCard（含 OCR 附件与待处理提案）
    const note = noteCardMocks({
      listAttachments: vi.fn().mockResolvedValue([attachment]),
      ...forbidden,
    });
    installApi(note.mocks);
    render(<NoteCard noteId="note-1" aiMode="local" />);
    const body = (await screen.findByLabelText("便签正文")) as HTMLTextAreaElement;
    await screen.findByRole("button", { name: `查看原图 ${attachment.relPath}` });
    selectSentence(body, SENTENCE);
    expect(document.querySelector(".note-card")?.textContent ?? "").not.toContain("✦");
    expect(screen.queryByRole("button", { name: "✦ 润色" })).toBeNull();
    expect(screen.queryByRole("button", { name: "✦ 拆入日程" })).toBeNull();
    expect(screen.queryByLabelText("选区润色面板")).toBeNull();
    expect(document.querySelector(".proposal-slot")).toBeNull();
    expect(screen.queryByText(/待查看建议/)).toBeNull();

    // 全部助手命令均未被调用。
    for (const [name, fn] of Object.entries(forbidden)) {
      expect(fn, `${name} 不应在纯本地模式被调用`).not.toHaveBeenCalled();
    }
  });
});
