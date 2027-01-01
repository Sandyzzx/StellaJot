import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { QUICK_BAR_MAX_HEIGHT, QuickBar } from "../windows/QuickBar";
import { setEventSubscriber } from "../ipc/client";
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
    copyImageToClipboard: vi.fn().mockResolvedValue(true),
    openAttachmentPreviewWindow: vi.fn().mockResolvedValue("img-preview"),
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

describe("QuickBar 快捷输入（记录、截图命令与防误触；内置助手已退场）", () => {
  it("手输 // 及全半角变体保持普通文本并原样保存，不渲染内置助手入口", async () => {
    const mocks = setupMocks();
    render(<QuickBar />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());

    for (const variant of ["//", "／／", "／/", "/／"]) {
      fireEvent.change(input, { target: { value: "/" } });
      fireEvent.change(input, { target: { value: variant } });
      expect(input.value).toBe(variant);
      expect(screen.queryByTestId("quickbar-star")).toBeNull();
      expect(document.querySelector(".orbit-rim")).toBeNull();
      expect(document.querySelector(".orbit-arc")).toBeNull();
      expect(screen.queryByRole("button", { name: /助手|退出 AI/ })).toBeNull();
      expect(screen.queryByRole("button", { name: "保留 //" })).toBeNull();
    }

    fireEvent.change(input, { target: { value: "" } });
    fireEvent.change(input, { target: { value: "//" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(mocks.createNote).toHaveBeenCalledTimes(1));
    expect(mocks.createNote.mock.calls[0]?.[1]).toMatchObject({ body: "//" });
    expect(mocks.commitDraftToNote).not.toHaveBeenCalled();
  });




  it("粘贴 // 注释、https:// 链接均保持普通文本，不出现任何助手元素", async () => {
    const mocks = setupMocks();
    const user = userEvent.setup();
    render(<QuickBar />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());

    await user.click(input);
    await user.paste("// 注释");
    expect(input.value).toBe("// 注释");
    expect(document.querySelector(".orbit-rim")).toBeNull();
    expect(screen.queryByTestId("quickbar-star")).toBeNull();

    await user.clear(input);
    await user.paste("https://example.com/path");
    expect(input.value).toBe("https://example.com/path");
    expect(document.querySelector(".orbit-rim")).toBeNull();

    await user.clear(input);
    await user.paste("//");
    expect(input.value).toBe("//");
    expect(document.querySelector(".entry")).not.toHaveAttribute("data-ai-active");
  });

  it("IME 组合态 / keyCode 229 期间按 Enter 不提交，组合结束后才正常提交", async () => {
    const mocks = setupMocks();
    render(<QuickBar />);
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

  it("减少动效时仅保留静态界面，不再渲染任何流光元素", async () => {
    const mocks = setupMocks();
    render(<QuickBar reduceMotion />);
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());
    expect(document.querySelector(".quickbar-screen")).toHaveAttribute("data-reduce-motion", "true");
    expect(document.querySelector(".orbit-rim")).toBeNull();
    expect(document.querySelector(".orbit-arc")).toBeNull();
  });

  it("普通态 Esc 仅隐藏浮窗并保留草稿正文；空输入 Enter 不发送", async () => {
    const mocks = setupMocks();
    const user = userEvent.setup();
    render(<QuickBar />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(mocks.getDraft).toHaveBeenCalled());

    // 空输入 Enter 不调用任何保存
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
    render(<QuickBar />);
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
    render(<QuickBar />);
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
      render(<QuickBar />);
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
    render(<QuickBar />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(input.value).toBe("旧草稿"));
    const discard = screen.getByRole("button", { name: "丢弃草稿" });
    await userEvent.setup().click(discard);
    await waitFor(() => expect(mocks.deleteDraft).toHaveBeenCalledTimes(1));
    expect(mocks.deleteDraft.mock.calls[0]?.[1]).toBe("draft-1");
    expect(mocks.deleteDraft.mock.calls[0]?.[2]).toBe(3);
    expect(mocks.saveDraft).not.toHaveBeenCalled();
    expect(input.value).toBe("");
  });

  it("草稿在其它窗口被丢弃后收到 draft:changed 立即清空快捷输入残留", async () => {
    const mocks = setupMocks({
      getDraft: vi.fn().mockResolvedValue(makeDraft({ body: "待丢弃草稿", version: 2 })),
      listAttachments: vi.fn().mockResolvedValue([]),
    });
    const listeners: Array<(payload: unknown) => void> = [];
    setEventSubscriber(async (event, handler) => {
      if (event === "draft:changed") listeners.push(handler as (payload: unknown) => void);
      return () => undefined;
    });
    render(<QuickBar />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(input.value).toBe("待丢弃草稿"));
    expect(screen.getByRole("button", { name: "丢弃草稿" })).toBeInTheDocument();
    await waitFor(() => expect(listeners.length).toBeGreaterThan(0));
    await act(async () => {
      for (const listener of listeners) listener("draft-1");
    });
    await waitFor(() => expect(input.value).toBe(""));
    expect(screen.queryByRole("button", { name: "丢弃草稿" })).toBeNull();
    expect(mocks.deleteDraft).not.toHaveBeenCalled();
    expect(screen.queryByText(/丢弃草稿失败/)).toBeNull();
  });

  it("草稿已被其它窗口丢弃时再次点击丢弃不报红并静默收口", async () => {
    const mocks = setupMocks({
      getDraft: vi
        .fn()
        .mockResolvedValueOnce(makeDraft({ body: "残留草稿", version: 4 }))
        .mockResolvedValue(null),
      listAttachments: vi.fn().mockResolvedValue([]),
      deleteDraft: vi.fn().mockRejectedValue({ code: "NOT_FOUND", message: "草稿不存在" }),
    });
    render(<QuickBar />);
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(input.value).toBe("残留草稿"));
    await userEvent.setup().click(screen.getByRole("button", { name: "丢弃草稿" }));
    await waitFor(() => expect(input.value).toBe(""));
    expect(mocks.deleteDraft).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/丢弃草稿失败/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("提交前等待较长时自动防抖保存草稿，提交使用 commitDraftToNote 原子转存", async () => {
    const mocks = setupMocks();
    vi.useFakeTimers();
    try {
      render(<QuickBar />);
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
    render(<QuickBar />);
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

it("首页草稿单独保存；手输以 // 开头的文字作为普通便签保存，不触发任何导出或模型请求", async () => {
  const exportToday = vi.fn().mockResolvedValue({ path: "today.md", count: 1, skipped: 0 });
  const mocks = setupMocks({ exportToday });
  const user = userEvent.setup();
  render(<QuickBar embedded />);
  await waitFor(() => expect(mocks.getDraft).toHaveBeenCalledWith(`new:dock:${todayIso()}`));
  await user.type(screen.getByLabelText("快捷输入"), "//导出今日便签md{Enter}");
  await waitFor(() => expect(mocks.createNote).toHaveBeenCalledTimes(1));
  expect(mocks.createNote.mock.calls[0]?.[1]).toMatchObject({ body: "//导出今日便签md" });
  expect(exportToday).not.toHaveBeenCalled();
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
  render(<QuickBar embedded defaultDay="2026-12-21" />);
  const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
  await waitFor(() => expect(input).not.toHaveAttribute("readonly"));

  await user.click(screen.getByRole("button", { name: "截图" }));
  await waitFor(() => expect(mocks.addAttachmentBytes).toHaveBeenCalledTimes(1));
  expect(String(mocks.addAttachmentBytes.mock.calls[0]?.[3])).toMatch(/^data:image\/png;base64,/);
  await waitFor(() => expect(screen.getByRole("button", { name: "提取文字" })).toBeInTheDocument());

  // 截图缩略图查看界面新增「复制图片」，可调整大小（is-resizable）；关闭不误触放大预览
  await user.click(screen.getByRole("button", { name: /查看原图/ }));
  const viewer = await screen.findByRole("dialog", { name: "原图查看" });
  expect(viewer).toHaveClass("is-resizable");
  const copyBtn = within(viewer).getByRole("button", { name: "复制图片" });
  await user.click(copyBtn);
  await waitFor(() => expect(mocks.copyImageToClipboard).toHaveBeenCalledTimes(1));
  expect(String(mocks.copyImageToClipboard.mock.calls[0]?.[0])).toMatch(/^data:image\/png;base64,/);
  expect(await within(viewer).findByRole("button", { name: "已复制" })).toBeInTheDocument();
  await user.click(within(viewer).getByRole("button", { name: "关闭" }));
  expect(screen.queryByRole("dialog", { name: "原图查看" })).toBeNull();
  expect(mocks.openAttachmentPreviewWindow).not.toHaveBeenCalled();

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

it("六种全半角斜杠变体均已退役，按普通文本保留，截图仍可由按钮触发", async () => {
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
  render(<QuickBar embedded defaultDay="2026-12-21" />);
  const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
  await waitFor(() => expect(input).not.toHaveAttribute("readonly"));

  for (const command of variants) {
    fireEvent.change(input, { target: { value: command } });
    expect(input.value).toBe(command);
  }
  fireEvent.change(input, { target: { value: "第一行\n/。" } });
  expect(input.value).toBe("第一行\n/。");
  expect(captureRegion).not.toHaveBeenCalled();

  // 点击截图按钮仍可正常触发截图
  await userEvent.setup().click(screen.getByRole("button", { name: "截图" }));
  await waitFor(() => expect(captureRegion).toHaveBeenCalledTimes(1));
});

it("输入全半角混合双斜线 // 保持为普通文本，不触发内置助手", async () => {
  setupMocks();
  render(<QuickBar />);
  const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
  await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
  fireEvent.change(input, { target: { value: "／" } });
  fireEvent.change(input, { target: { value: "／／" } });
  expect(input.value).toBe("／／");
  expect(screen.queryByTestId("quickbar-star")).toBeNull();
  expect(document.querySelector(".orbit-rim")).toBeNull();
  expect(screen.queryByRole("button", { name: /助手|退出 AI/ })).toBeNull();
});

it("IME 组合态输入全角 /。 上屏后作为普通文本保留，不再触发截图", async () => {
  const captureRegion = vi.fn().mockResolvedValue(null);
  setupMocks({ captureRegion });
  render(<QuickBar />);
  const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
  await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "／。" } });
  expect(captureRegion).not.toHaveBeenCalled();
  fireEvent.compositionEnd(input);
  expect(input.value).toBe("／。");
  expect(captureRegion).not.toHaveBeenCalled();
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
  render(<QuickBar embedded defaultDay="2026-12-21" />);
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

describe("v0.2.2 快捷浮窗：全窗 Esc、自动收起刷盘与 OCR 高度", () => {
  it("全窗 Esc 逐层关闭弹层再刷盘隐藏，IME 组词期不误触发", async () => {
    const mocks = setupMocks();
    const user = userEvent.setup();
    render(<QuickBar defaultDay="2026-12-21" />);
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    await user.click(screen.getByRole("button", { name: "保存日期" }));
    expect(screen.getByRole("dialog", { name: "保存日期面板" })).toBeInTheDocument();
    // 焦点不在正文时按 Esc 也先关闭二级弹层
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "保存日期面板" })).toBeNull();
    expect(mocks.hideQuickBar).not.toHaveBeenCalled();

    // 中文 IME 组词期 Esc 交给输入法
    fireEvent.compositionStart(input);
    fireEvent.keyDown(window, { key: "Escape", keyCode: 229 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.hideQuickBar).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input);

    fireEvent.change(input, { target: { value: "需要保留的文字" } });
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(mocks.hideQuickBar).toHaveBeenCalled());
    expect(mocks.saveDraft).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ body: "需要保留的文字" }),
    );
  });

  it("quickbar:collapse-prepare 先刷盘正文与未插入 OCR 校对修订再确认；失败阻断并保留修订", async () => {
    const draft = makeDraft({
      id: "draft-1",
      ownerKey: "new:quick:2026-12-21",
      body: "原正文",
      contextJson: JSON.stringify({ day: "2026-12-21" }),
    });
    const attachment = makeAttachment({
      id: "att-draft",
      draftId: draft.id,
      noteId: null,
      ocrStatus: "done",
      ocrRaw: "原始识别",
      relPath: "shot.png",
    });
    const updateOcrText = vi.fn().mockResolvedValue({
      applied: true,
      reason: null,
      attachment: { ...attachment, version: 2, ocrEdited: "修订后的识别文字" },
    });
    let handlers = new Map<string, Array<(payload: unknown) => void>>();
    const capture = async (event: string, handler: (payload: unknown) => void) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => undefined;
    };
    const mocks = setupMocks({
      getDraft: vi.fn().mockResolvedValue(draft),
      listAttachments: vi.fn().mockResolvedValue([attachment]),
      updateOcrText,
      quickBarCollapseAck: vi.fn().mockResolvedValue(true),
    });
    setEventSubscriber(capture as never);
    const user = userEvent.setup();
    const { unmount } = render(<QuickBar defaultDay="2026-12-21" />);
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    await user.click(await screen.findByRole("button", { name: "提取文字" }));
    const ocrBox = (await screen.findByLabelText(/识别文字校对/)) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "修改后的正文" } });
    fireEvent.change(ocrBox, { target: { value: "修订后的识别文字" } });
    await waitFor(() =>
      expect(handlers.get("quickbar:collapse-prepare")?.length ?? 0).toBeGreaterThan(0),
    );
    await act(async () => {
      for (const handler of handlers.get("quickbar:collapse-prepare") ?? []) {
        handler({ requestId: 12 });
      }
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
    });
    await waitFor(() => expect(mocks.quickBarCollapseAck).toHaveBeenCalledWith(12, true));
    expect(mocks.saveDraft).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ body: "修改后的正文" }),
    );
    expect(updateOcrText).toHaveBeenCalledWith(
      expect.any(String),
      "att-draft",
      1,
      "修订后的识别文字",
    );
    unmount();

    // 落盘失败：保留本地 OCR 修订、回报 ok=false、不隐藏快捷窗。
    handlers = new Map();
    const failing = setupMocks({
      getDraft: vi.fn().mockResolvedValue(draft),
      listAttachments: vi.fn().mockResolvedValue([attachment]),
      updateOcrText: vi.fn().mockRejectedValue(new Error("磁盘只读")),
      quickBarCollapseAck: vi.fn().mockResolvedValue(false),
    });
    setEventSubscriber(capture as never);
    const second = render(<QuickBar defaultDay="2026-12-21" />);
    const input2 = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input2).not.toHaveAttribute("readonly"));
    await user.click(await screen.findByRole("button", { name: "提取文字" }));
    const ocrBox2 = (await screen.findByLabelText(/识别文字校对/)) as HTMLTextAreaElement;
    fireEvent.change(ocrBox2, { target: { value: "失败也要保留的修订" } });
    await waitFor(() =>
      expect(handlers.get("quickbar:collapse-prepare")?.length ?? 0).toBeGreaterThan(0),
    );
    await act(async () => {
      for (const handler of handlers.get("quickbar:collapse-prepare") ?? []) {
        handler({ requestId: 13 });
      }
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
    });
    await waitFor(() => expect(failing.quickBarCollapseAck).toHaveBeenCalledWith(13, false));
    expect(ocrBox2.value).toBe("失败也要保留的修订");
    expect(failing.hideQuickBar).not.toHaveBeenCalled();
    expect(
      screen.getAllByRole("alert").some((el) => el.textContent?.includes("OCR 校对文字保存失败")),
    ).toBe(true);
    second.unmount();
  });

  it("展开提取文字自动伸展受 min(720, floor(工作区高度*0.75)) 限幅并收起回缩，保留 900 手动上限", async () => {
    expect(QUICK_BAR_MAX_HEIGHT).toBe(900);
    const originalAvail = Object.getOwnPropertyDescriptor(window.screen, "availHeight");
    Object.defineProperty(window.screen, "availHeight", { configurable: true, value: 800 });
    try {
      const draft = makeDraft({
        id: "draft-h",
        ownerKey: "new:quick:2026-12-21",
        contextJson: JSON.stringify({ day: "2026-12-21" }),
      });
      const attachment = makeAttachment({
        id: "att-h",
        draftId: draft.id,
        noteId: null,
        ocrStatus: "done",
        ocrRaw: "第一行",
        relPath: "shot.png",
      });
      const mocks = setupMocks({
        getDraft: vi.fn().mockResolvedValue(draft),
        listAttachments: vi.fn().mockResolvedValue([attachment]),
        resizeQuickBar: vi.fn().mockResolvedValue(112),
      });
      const user = userEvent.setup();
      const { container } = render(<QuickBar defaultDay="2026-12-21" />);
      const extract = await screen.findByRole("button", { name: "提取文字" });
      await waitFor(() => expect(container.querySelector(".quickbar-card")).not.toBeNull());
      const cardEl = container.querySelector(".quickbar-card") as HTMLElement;
      const screenEl = container.querySelector(".quickbar-screen") as HTMLElement;
      const resizeQuickBar = mocks.resizeQuickBar as ReturnType<typeof vi.fn>;
      Object.defineProperty(cardEl, "scrollHeight", { configurable: true, value: 760 });
      Object.defineProperty(screenEl, "scrollHeight", { configurable: true, value: 760 });
      resizeQuickBar.mockClear();
      await user.click(extract);
      await waitFor(() => expect(resizeQuickBar).toHaveBeenCalledWith(600));

      resizeQuickBar.mockClear();
      Object.defineProperty(cardEl, "scrollHeight", { configurable: true, value: 200 });
      Object.defineProperty(screenEl, "scrollHeight", { configurable: true, value: 200 });
      const collapse = container.querySelector(
        'button.ocr-extract-btn[aria-expanded="true"]',
      ) as HTMLElement | null;
      expect(collapse).not.toBeNull();
      await user.click(collapse as HTMLElement);
      await waitFor(() => expect(resizeQuickBar).toHaveBeenCalledWith(202));
    } finally {
      if (originalAvail) Object.defineProperty(window.screen, "availHeight", originalAvail);
    }
  });

  it("OCR 校对文本停笔 500ms 自动持久化；失焦立即刷盘失败时保留本地修订", async () => {
    const draft = makeDraft({
      id: "draft-auto",
      ownerKey: "new:quick:2026-12-21",
      body: "",
      contextJson: JSON.stringify({ day: "2026-12-21" }),
    });
    const attachment = makeAttachment({
      id: "att-auto",
      draftId: draft.id,
      noteId: null,
      ocrStatus: "done",
      ocrRaw: "原始识别文本",
      relPath: "shot.png",
    });
    const updateOcrText = vi.fn().mockResolvedValue({
      applied: true,
      reason: null,
      attachment: { ...attachment, version: 2, ocrEdited: "自动保存的修订" },
    });
    setupMocks({
      getDraft: vi.fn().mockResolvedValue(draft),
      listAttachments: vi.fn().mockResolvedValue([attachment]),
      updateOcrText,
    });
    const user = userEvent.setup();
    const first = render(<QuickBar defaultDay="2026-12-21" />);
    await user.click(await screen.findByRole("button", { name: "提取文字" }));
    const ocrBox = (await screen.findByLabelText(/识别文字校对/)) as HTMLTextAreaElement;
    fireEvent.change(ocrBox, { target: { value: "自动保存的修订" } });
    await waitFor(() => expect(updateOcrText).toHaveBeenCalledTimes(1), { timeout: 1600 });
    expect(updateOcrText).toHaveBeenCalledWith(expect.any(String), "att-auto", 1, "自动保存的修订");
    first.unmount();

    // 失焦刷盘失败：保留本地修订并展示重试入口
    const failingUpdate = vi.fn().mockRejectedValue(new Error("磁盘只读"));
    setupMocks({
      getDraft: vi.fn().mockResolvedValue(draft),
      listAttachments: vi.fn().mockResolvedValue([attachment]),
      updateOcrText: failingUpdate,
    });
    render(<QuickBar defaultDay="2026-12-21" />);
    await user.click(await screen.findByRole("button", { name: "提取文字" }));
    const ocrBox2 = (await screen.findByLabelText(/识别文字校对/)) as HTMLTextAreaElement;
    fireEvent.change(ocrBox2, { target: { value: "失焦失败的修订" } });
    fireEvent.blur(ocrBox2);
    await waitFor(() => expect(failingUpdate).toHaveBeenCalledTimes(1));
    expect(ocrBox2.value).toBe("失焦失败的修订");
    expect(
      screen.getAllByRole("alert").some((el) => el.textContent?.includes("校对文字保存失败")),
    ).toBe(true);
  });
});
