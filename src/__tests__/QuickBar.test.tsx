import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { IpcError } from "../ipc/client";
import { QuickBar } from "../windows/QuickBar";
import { todayIso } from "../lib/format";
import {
  defaultSettings,
  installApi,
  makeAttachment,
  makeDraft,
  makeNote,
  makeParseResult,
  makeTodayView,
} from "./helpers";

function setupMocks(overrides: Record<string, unknown> = {}) {
  const draft = makeDraft();
  const note = makeNote({ id: "note-new", day: "2026-12-21" });
  const attachment = makeAttachment({ id: "att-draft", draftId: draft.id, noteId: null });
  const mocks = {
    getDraft: vi.fn().mockResolvedValue(null),
    saveDraft: vi.fn().mockResolvedValue(draft),
    deleteDraft: vi.fn().mockResolvedValue(undefined),
    commitDraftToNote: vi.fn().mockResolvedValue(note),
    createNote: vi.fn().mockResolvedValue(note),
    createItem: vi.fn().mockResolvedValue(makeNote()),
    addAttachmentBytes: vi.fn().mockResolvedValue(attachment),
    listAttachments: vi.fn().mockResolvedValue([attachment]),
    updateOcrText: vi.fn().mockResolvedValue({ applied: true, reason: null, attachment }),
    deleteAttachment: vi.fn().mockResolvedValue(undefined),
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
    triggerOcr: vi.fn().mockResolvedValue({}),
    getSettings: vi.fn().mockResolvedValue(defaultSettings),
    todayView: vi.fn().mockResolvedValue(makeTodayView()),
    ...overrides,
  };
  installApi(mocks);
  return mocks as typeof mocks & Record<string, ReturnType<typeof vi.fn>>;
}

describe("QuickBar 快捷输入（三档 AI 模式 / 靛紫流光 / 防误触）", () => {
  it("纯本地模式隐藏星标、流光与 AI 按钮，输入 // 原样保存为普通文字", async () => {
    const mocks = setupMocks();
    render(<QuickBar aiMode="local" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());

    fireEvent.change(input, { target: { value: "/" } });
    fireEvent.change(input, { target: { value: "//" } });
    expect(input.value).toBe("//");
    expect(screen.queryByTestId("quickbar-star")).toBeNull();
    expect(document.querySelector(".orbit-arc")).toBeNull();
    expect(screen.queryByRole("button", { name: /AI/ })).toBeNull();
    expect(screen.queryByText(/退出 AI/)).toBeNull();

    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(mocks.createNote).toHaveBeenCalledTimes(1));
    expect(mocks.createNote.mock.calls[0]?.[1]).toMatchObject({ body: "//" });
    expect(mocks.commitDraftToNote).not.toHaveBeenCalled();
  });

  it("按需模式手输 // 唤醒星标与靛紫流光，Esc 返回普通输入并恢复进入前草稿，空框 Backspace 退出", async () => {
    const mocks = setupMocks();
    const user = userEvent.setup();
    render(<QuickBar aiMode="ondemand" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());

    await user.type(input, "//");
    expect(input.value).toBe("");
    expect(screen.getByTestId("quickbar-star")).toBeInTheDocument();
    expect(document.querySelector(".orbit-arc")).not.toBeNull();
    expect(document.querySelector(".orbit-rim")).toHaveClass("is-ai");
    expect(input).toHaveAttribute("placeholder", "想让我帮你做什么？");

    await user.type(input, "帮我整理周五评审");
    expect(input.value).toBe("帮我整理周五评审");

    await user.keyboard("{Escape}");
    // Esc 返回普通输入并恢复进入前的草稿（通过 // 进入时原草稿为空，不保存对话文字）。
    expect(input.value).toBe("");
    expect(document.querySelector(".entry")?.getAttribute("data-ai-active")).toBe("false");
    // 助手可用时星标常显在工具行（带「输入 // 唤醒 AI」提示），但不自动进入对话态
    expect(screen.getByTestId("quickbar-star")).toBeInTheDocument();
    expect(document.querySelector(".orbit-arc")).toBeNull();

    // 清空后重新手输 // 再用 Backspace 退出 AI
    await user.clear(input);
    await user.type(input, "//");
    expect(input.value).toBe("");
    expect(screen.getByTestId("quickbar-star")).toBeInTheDocument();
    await user.keyboard("{Backspace}");
    expect(document.querySelector(".entry")?.getAttribute("data-ai-active")).toBe("false");
    expect(screen.getByTestId("quickbar-star")).toBeInTheDocument();
    expect(input.value).toBe("");
  });

  it("智能模式手输 // 进入指令态；提交指令先预览范围，失败时保留原文并可重试或存为便签", async () => {
    const mocks = setupMocks({
      previewOutboundScope: vi.fn().mockResolvedValue({
        task: "triage",
        trigger: "explicit",
        mode: "smart",
        scopeSummary: "将发送输入文字",
        items: [
          {
            kind: "input",
            id: "req-1",
            version: 0,
            label: "输入文字",
            excerpt: "帮我润色报价说明",
            chars: 8,
            removable: true,
            reason: null,
          },
        ],
        totalChars: 8,
        requiresConfirmation: false,
        usesHistory: false,
        usesOcrText: false,
        usesBackgroundPrep: false,
      }),
      agentRunCommand: vi
        .fn()
        .mockRejectedValueOnce(
          new IpcError({
            code: "AGENT_NETWORK",
            message: "无法连接模型服务，请检查网络或服务地址",
            currentVersion: null,
            details: null,
          }),
        )
        .mockResolvedValue({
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
          polish: {
            original: "帮我润色报价说明",
            polished: "请帮我润色一下报价说明。",
            style: "natural",
            factWarnings: [],
            target: null,
            notes: null,
          },
          proposalId: null,
          proposalBaseVersion: null,
          usedAuto: false,
          dailyAutoUsed: 0,
          dailyAutoLimit: 20,
        }),
    });
    const user = userEvent.setup();
    render(<QuickBar aiMode="smart" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());

    await user.type(input, "//");
    expect(document.querySelector(".orbit-rim")).toHaveClass("is-ai");
    await user.type(input, "帮我润色报价说明");
    await user.keyboard("{Enter}");

    await waitFor(() =>
      expect(screen.getByText("原文已保留，暂时无法处理")).toBeInTheDocument(),
    );
    expect(mocks.previewOutboundScope).toHaveBeenCalledTimes(1);
    expect(mocks.agentRunCommand).toHaveBeenCalledTimes(1);
    expect(mocks.createNote).not.toHaveBeenCalled();
    expect(mocks.commitDraftToNote).not.toHaveBeenCalled();
    expect(screen.getByText(/无法连接模型服务/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "存为便签" })).toBeInTheDocument();
    expect(input.value).toBe("帮我润色报价说明");

    // 重试成功：原地展示结果，原文仍在输入框；不会自动保存为便签。
    await user.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(mocks.agentRunCommand).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId("polish-text")).toHaveTextContent("请帮我润色一下报价说明。");
    expect(mocks.createNote).not.toHaveBeenCalled();
    expect(mocks.commitDraftToNote).not.toHaveBeenCalled();
    expect(input.value).toBe("帮我润色报价说明");
  });

  it("「按原文输入」还原 // 且本行不再自动识别；清空后重新手输可再次唤醒", async () => {
    const mocks = setupMocks();
    const user = userEvent.setup();
    render(<QuickBar aiMode="ondemand" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());

    await user.type(input, "//");
    expect(screen.getByTestId("quickbar-star")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "保留 //" }));
    expect(input.value).toBe("//");
    expect(document.querySelector(".entry")?.getAttribute("data-ai-active")).toBe("false");
    await user.type(input, " 注释");
    expect(input.value).toBe("// 注释");
    expect(document.querySelector(".entry")?.getAttribute("data-ai-active")).toBe("false");
    expect(screen.getByTestId("quickbar-star")).toBeInTheDocument();

    // 清空本行后重新手输 // 可再次唤醒
    await user.clear(input);
    await user.type(input, "//");
    expect(input.value).toBe("");
    expect(screen.getByTestId("quickbar-star")).toBeInTheDocument();
  });

  it("粘贴 // 注释、https:// 链接或粘贴恰好 // 不误触发 AI 指令态", async () => {
    const mocks = setupMocks();
    const user = userEvent.setup();
    render(<QuickBar aiMode="ondemand" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());

    await user.click(input);
    await user.paste("// 注释");
    expect(input.value).toBe("// 注释");
    expect(document.querySelector(".orbit-rim")).not.toHaveClass("is-ai");
    expect(document.querySelector(".entry")?.getAttribute("data-ai-active")).toBe("false");
    expect(screen.getByTestId("quickbar-star")).toBeInTheDocument();

    await user.clear(input);
    await user.paste("https://example.com/path");
    expect(input.value).toBe("https://example.com/path");
    expect(document.querySelector(".orbit-rim")).not.toHaveClass("is-ai");

    await user.clear(input);
    await user.paste("//");
    expect(input.value).toBe("//");
    expect(document.querySelector(".entry")?.getAttribute("data-ai-active")).toBe("false");
  });

  it("IME 组合态 / keyCode 229 期间按 Enter 不提交，组合结束后才正常提交", async () => {
    const mocks = setupMocks();
    render(<QuickBar aiMode="ondemand" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());

    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "明天找老王" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter", isComposing: true, keyCode: 229 });
    expect(mocks.createNote).not.toHaveBeenCalled();
    expect(mocks.commitDraftToNote).not.toHaveBeenCalled();
    expect(input.value).toBe("明天找老王");

    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(mocks.createNote).toHaveBeenCalledTimes(1));
    expect(mocks.createNote.mock.calls[0]?.[1]).toMatchObject({ body: "明天找老王" });
  });

  it("减少动效时隐藏流光但保留星标与静态靛紫边线", async () => {
    const mocks = setupMocks();
    const user = userEvent.setup();
    render(<QuickBar aiMode="ondemand" reduceMotion />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());

    await user.type(input, "//");
    expect(screen.getByTestId("quickbar-star")).toBeInTheDocument();
    expect(document.querySelector(".orbit-rim")).toHaveClass("is-ai");
    expect(document.querySelector(".orbit-arc")).toBeNull();
  });

  it("普通态 Esc 仅隐藏浮窗并保留草稿正文；空指令 Enter 不发送", async () => {
    const mocks = setupMocks();
    const user = userEvent.setup();
    render(<QuickBar aiMode="local" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());

    // 空指令 Enter 不调用任何保存
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    expect(mocks.createNote).not.toHaveBeenCalled();

    await user.type(input, "记得带合同");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(mocks.hideQuickBar).toHaveBeenCalled());
    expect(input.value).toBe("记得带合同");
    expect(mocks.deleteDraft).not.toHaveBeenCalled();
    // 失焦刷新草稿
    await waitFor(() => expect(mocks.saveDraft).toHaveBeenCalled());
  });

  it("Ctrl+V 粘贴截图立即显示缩略图并挂载到草稿（addAttachmentBytes）", async () => {
    const mocks = setupMocks();
    render(<QuickBar aiMode="local" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());

    const file = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
    fireEvent.paste(input, {
      clipboardData: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
        files: [file],
      },
    });

    await waitFor(() => expect(mocks.addAttachmentBytes).toHaveBeenCalledTimes(1));
    const [opId, owner, fileName, dataUrl] = mocks.addAttachmentBytes.mock.calls[0] ?? [];
    expect(typeof opId).toBe("string");
    expect(owner).toEqual({ draftId: "draft-1" });
    expect(fileName).toBe("shot.png");
    expect(String(dataUrl)).toMatch(/^data:image\/png;base64,/);
    await waitFor(() => expect(mocks.runOcrJobs).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByAltText("shot.png")).toBeInTheDocument());
  });

  it("提交成功后显示 4 秒「已保存 · 撤销」Toast，撤销真实调用 getBatchForOperation + undoBatch", async () => {
    const mocks = setupMocks();
    render(<QuickBar aiMode="local" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());

    fireEvent.change(input, { target: { value: "周五前交报价" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(mocks.createNote).toHaveBeenCalledTimes(1));
    const opId = mocks.createNote.mock.calls[0]?.[0];
    expect(typeof opId).toBe("string");
    expect(mocks.createNote.mock.calls[0]?.[1]).toMatchObject({ body: "周五前交报价" });

    const undoButton = await screen.findByRole("button", { name: "撤销" });
    expect(screen.getByText("已保存")).toBeInTheDocument();
    expect(mocks.runOcrJobs).toHaveBeenCalled();

    await userEvent.setup().click(undoButton);
    await waitFor(() => expect(mocks.getBatchForOperation).toHaveBeenCalledWith(opId));
    await waitFor(() => expect(mocks.undoBatch).toHaveBeenCalledWith("batch-1"));
  });

  it("框内「已保存 撤销」在 5 秒后自动消失", async () => {
    const mocks = setupMocks();
    vi.useFakeTimers();
    try {
      render(<QuickBar aiMode="local" />);
      const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      fireEvent.change(input, { target: { value: "四秒后消失" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await act(async () => {
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
      });
      expect(mocks.createNote).toHaveBeenCalled();
      expect(screen.getByText("已保存")).toBeInTheDocument();
      await act(async () => {
        vi.advanceTimersByTime(4999);
      });
      expect(screen.getByText("已保存")).toBeInTheDocument();
      await act(async () => {
        vi.advanceTimersByTime(1);
      });
      expect(screen.queryByText("已保存")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("仅明确点击「丢弃草稿」才调用 deleteDraft", async () => {
    const mocks = setupMocks({
      getDraft: vi.fn().mockResolvedValueOnce(makeDraft({ body: "旧草稿", version: 3 })),
      listAttachments: vi.fn().mockResolvedValue([]),
    });
    render(<QuickBar aiMode="local" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(input.value).toBe("旧草稿"));
    const discard = screen.getByRole("button", { name: "丢弃草稿" });
    await userEvent.setup().click(discard);
    await waitFor(() => expect(mocks.deleteDraft).toHaveBeenCalledTimes(1));
    expect(mocks.deleteDraft.mock.calls[0]?.[1]).toBe("draft-1");
    expect(mocks.deleteDraft.mock.calls[0]?.[2]).toBe(3);
    expect(input.value).toBe("");
  });

  it("提交前等待较长时自动防抖保存草稿，提交使用 commitDraftToNote 原子转存", async () => {
    const mocks = setupMocks();
    vi.useFakeTimers();
    try {
      render(<QuickBar aiMode="local" />);
      const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      fireEvent.change(input, { target: { value: "稍后保存的草稿" } });
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        vi.advanceTimersByTime(500);
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mocks.saveDraft).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await act(async () => {
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
      });
      expect(mocks.commitDraftToNote).toHaveBeenCalledTimes(1);
      expect(mocks.commitDraftToNote.mock.calls[0]?.[1]).toBe("draft-1");
      expect(mocks.commitDraftToNote.mock.calls[0]?.[3]).toMatchObject({ body: "稍后保存的草稿" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("普通输入异步展示本地时间候选条并允许一键附带创建待办", async () => {
    const mocks = setupMocks({
      parseTime: vi.fn().mockResolvedValue(
        makeParseResult({
          input: "周五 16 点前交报价",
          candidates: [
            {
              kind: "todo",
              day: "2026-12-25",
              time: "16:00",
              startsAt: null,
              dueAt: 1_796_000_000_000,
              remindAt: null,
              isAmbiguous: true,
              matchedText: "周五 16 点前",
              reason: "已过本周目标日，请核对候选日期",
              raw: "周五 16 点前交报价",
            },
          ],
        }),
      ),
    });
    render(<QuickBar aiMode="local" />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());

    fireEvent.change(input, { target: { value: "周五 16 点前交报价" } });
    expect(await screen.findByText("需核对", {}, { timeout: 1500 })).toBeInTheDocument();
    expect(mocks.parseTime).toHaveBeenCalledWith("周五 16 点前交报价");
    await userEvent.setup().click(screen.getByRole("button", { name: "附带创建" }));
    await waitFor(() => expect(mocks.createItem).toHaveBeenCalledTimes(1));
    expect(mocks.createItem.mock.calls[0]?.[1]).toMatchObject({
      kind: "todo",
      noteId: "note-new",
      planDay: "2026-12-25",
      dueAt: 1_796_000_000_000,
    });
  });
});

it("首页草稿单独保存，助手导出不发送任何模型请求",async()=>{
  const exportToday=vi.fn().mockResolvedValue({path:"today.md",count:1,skipped:0});
  const previewOutboundScope=vi.fn();
  const mocks=setupMocks({exportToday,previewOutboundScope});
  const user=userEvent.setup();
  render(<QuickBar embedded aiMode="ondemand"/>);
  await waitFor(()=>expect(mocks.getDraft).toHaveBeenCalledWith(`new:dock:${todayIso()}`));
  await user.type(screen.getByLabelText("快捷输入"),"//导出今日便签md{Enter}");
  await waitFor(()=>expect(exportToday).toHaveBeenCalledTimes(1));
  expect(previewOutboundScope).not.toHaveBeenCalled();
});
it("截图先写入草稿并立即显示缩略图，OCR 完成后可校对并只插入选中文字，支持撤销插入", async()=>{
  const draft = makeDraft({ id: "draft-shot", ownerKey: "new:dock:2026-12-21" });
  const pendingAtt = makeAttachment({
    id: "att-shot",
    draftId: draft.id,
    noteId: null,
    ocrStatus: "queued",
    ocrRaw: null,
    linesJson: null,
  });
  const doneAtt = makeAttachment({
    id: "att-shot",
    draftId: draft.id,
    noteId: null,
    ocrStatus: "done",
    ocrRaw: "原文待校对",
  });
  const captureRegion = vi.fn().mockResolvedValue("data:image/png;base64,QUJD");
  let listCalls = 0;
  const mocks = setupMocks({
    captureRegion,
    getDraft: vi.fn().mockResolvedValue(draft),
    saveDraft: vi.fn().mockResolvedValue(draft),
    addAttachmentBytes: vi.fn().mockResolvedValue(pendingAtt),
    listAttachments: vi.fn().mockImplementation(async () => {
      listCalls += 1;
      return [listCalls >= 2 ? doneAtt : pendingAtt];
    }),
    runOcrJobs: vi.fn().mockResolvedValue([]),
  });
  const user = userEvent.setup();
  render(<QuickBar embedded aiMode="local" defaultDay="2026-12-21" />);
  const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
  await waitFor(() => expect(input).not.toHaveAttribute("readonly"));

  await user.click(screen.getByRole("button", { name: "截图" }));
  await waitFor(() => expect(mocks.addAttachmentBytes).toHaveBeenCalledTimes(1));
  expect(String(mocks.addAttachmentBytes.mock.calls[0]?.[3])).toMatch(/^data:image\/png;base64,/);
  await waitFor(() => expect(screen.getByRole("button", { name: "提取文字" })).toBeInTheDocument());
  // 无需先保存便签即可只归档图片；OCR 状态不是“识别中”后显示“提取文字”
  await user.click(screen.getByRole("button", { name: "提取文字" }));
  const editor = await screen.findByLabelText(/识别文字校对/);
  expect(editor).toHaveValue("原文待校对");
  fireEvent.change(editor, { target: { value: "选中五个字只插入五个字" } });
  (editor as HTMLTextAreaElement).setSelectionRange(0, 5);
  fireEvent.select(editor);
  expect(screen.getByRole("button", { name: "插入选中内容" })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "插入选中内容" }));
  await waitFor(() => expect(input.value).toBe("选中五个字"));
  expect(mocks.updateOcrText).toHaveBeenCalledTimes(1);
  // 插入可撤销
  await user.click(screen.getByRole("button", { name: "撤销插入" }));
  expect(input.value).toBe("");
});

it("六种全半角截图命令均触发且只消费命令本身，粘贴路径和网址不触发", async()=>{
  const variants = ["/.", "/．", "/。", "／.", "／．", "／。"];
  const captureRegion = vi.fn().mockResolvedValue("data:image/png;base64,QUJD");
  const draft = makeDraft({ id: "d1" });
  const attachment = makeAttachment({ id: "a1", draftId: "d1", noteId: null, ocrStatus: "done" });
  setupMocks({
    captureRegion,
    getDraft: vi.fn().mockResolvedValue(draft),
    addAttachmentBytes: vi.fn().mockResolvedValue(attachment),
    listAttachments: vi.fn().mockResolvedValue([attachment]),
  });
  render(<QuickBar embedded aiMode="local" defaultDay="2026-12-21" />);
  const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
  await waitFor(() => expect(input).not.toHaveAttribute("readonly"));

  for (const command of variants) {
    captureRegion.mockClear();
    fireEvent.change(input, { target: { value: command } });
    await waitFor(() => expect(captureRegion).toHaveBeenCalledTimes(1));
    expect(input.value).toBe("");
    // 等待本次草稿/附件刷新结束，清空附件以继续下一轮
    await waitFor(() => expect(screen.queryByRole("button", { name: "提取文字" })).not.toBeNull());
    fireEvent.change(input, { target: { value: "" } });
  }

  // 新行行首命令只消费两个字符，保留剩余正文
  captureRegion.mockClear();
  fireEvent.change(input, { target: { value: "第一行\n" } });
  fireEvent.change(input, { target: { value: "第一行\n/。" } });
  await waitFor(() => expect(captureRegion).toHaveBeenCalledTimes(1));
  expect(input.value).toBe("第一行\n");

  // 粘贴 /. 与路径/网址不触发
  captureRegion.mockClear();
  fireEvent.change(input, { target: { value: "" } });
  await userEvent.setup().click(input);
  await userEvent.setup().paste("/.");
  expect(input.value).toBe("/.");
  fireEvent.change(input, { target: { value: "~/.config/app" } });
  fireEvent.change(input, { target: { value: "https://example.com/a/.b" } });
  expect(captureRegion).not.toHaveBeenCalled();
});

it("输入全半角混合双斜线 // 可唤醒助手", async()=>{
  setupMocks();
  render(<QuickBar aiMode="ondemand" />);
  const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
  await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
  fireEvent.change(input, { target: { value: "／" } });
  fireEvent.change(input, { target: { value: "／／" } });
  expect(input.value).toBe("");
  expect(screen.getByTestId("quickbar-star")).toBeInTheDocument();
});

it("IME 组合态输入全角截图命令，上屏后只触发一次", async()=>{
  const captureRegion = vi.fn().mockResolvedValue(null);
  setupMocks({ captureRegion });
  render(<QuickBar aiMode="local" />);
  const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
  await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "／。" } });
  expect(captureRegion).not.toHaveBeenCalled();
  fireEvent.compositionEnd(input);
  await waitFor(() => expect(captureRegion).toHaveBeenCalledTimes(1));
  expect(input.value).toBe("");
  expect(captureRegion).toHaveBeenCalledTimes(1);
});

it("OCR 失败仅在图片下显示「文字识别失败 重试」，重试复用原附件；删除图片后迟到结果不污染输入", async()=>{
  const draft = makeDraft({ id: "draft-ocr", ownerKey: "new:dock:2026-12-21" });
  const failed = makeAttachment({
    id: "att-ocr",
    draftId: draft.id,
    noteId: null,
    ocrStatus: "failed",
    ocrRaw: null,
  });
  const triggerOcr = vi.fn().mockResolvedValue({});
  const deleteAttachment = vi.fn().mockResolvedValue(undefined);
  const mocks = setupMocks({
    getDraft: vi.fn().mockResolvedValue(draft),
    listAttachments: vi.fn().mockResolvedValue([failed]),
    triggerOcr,
    deleteAttachment,
  });
  const user = userEvent.setup();
  render(<QuickBar embedded aiMode="local" defaultDay="2026-12-21" />);
  const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
  await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
  await waitFor(() => expect(screen.getByText("文字识别失败")).toBeInTheDocument());
  expect(screen.getByText("文字识别失败").closest(".ocr-line")).toHaveTextContent("重试");
  await user.click(screen.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(triggerOcr).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(mocks.runOcrJobs).toHaveBeenCalled());
  await user.click(screen.getByRole("button", { name: /删除图片/ }));
  await waitFor(() => expect(deleteAttachment).toHaveBeenCalledTimes(1));
  expect(input.value).toBe("");
});
