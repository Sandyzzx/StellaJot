import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { IpcError, setEventSubscriber } from "../ipc/client";
import { NoteCard } from "../windows/NoteCard";
import { installApi, makeAttachment, makeDraft, makeNote } from "./helpers";

function setupMocks(overrides: Record<string, unknown> = {}) {
  const note = makeNote();
  const attachment = makeAttachment();
  let draftVersion = 0;
  let savedDraft: ReturnType<typeof makeDraft> | null = null;
  const mocks = {
    getNote: vi.fn().mockResolvedValue(note),
    updateNote: vi.fn().mockResolvedValue(makeNote({ version: 2, body: "新正文" })),
    getDraft: vi.fn(async () => savedDraft),
    saveDraft: vi.fn(async (_op: string, input: { ownerKey: string; body: string; contextJson: string }) => {
      draftVersion += 1;
      savedDraft = makeDraft({
        id: "edit-draft",
        ownerKey: input.ownerKey,
        body: input.body,
        contextJson: input.contextJson,
        version: draftVersion,
      });
      return savedDraft;
    }),
    deleteDraft: vi.fn(async () => {
      savedDraft = null;
    }),
    deleteNote: vi.fn().mockResolvedValue(undefined),
    listAttachments: vi.fn().mockResolvedValue([]),
    readAttachmentPreview: vi.fn().mockResolvedValue({
      mimeType: "image/png",
      dataUrl: "data:image/png;base64,QUJD",
      relPath: attachment.relPath,
    }),
    updateOcrText: vi.fn().mockResolvedValue({ applied: true, reason: null, attachment }),
    triggerOcr: vi.fn().mockResolvedValue({}),
    runOcrJobs: vi.fn().mockResolvedValue([]),
    addAttachmentBytes: vi.fn().mockResolvedValue(attachment),
    listProposals: vi.fn().mockResolvedValue([]),
    acceptProposal: vi.fn().mockResolvedValue({}),
    ignoreProposal: vi.fn().mockResolvedValue({}),
    createNote: vi.fn().mockResolvedValue(makeNote({ id: "note-copy" })),
    getBatchForOperation: vi.fn().mockResolvedValue("batch-1"),
    undoBatch: vi.fn().mockResolvedValue({ sourceBatchId: "batch-1", undoBatchId: "batch-2", restored: [] }),
    openNoteWindow: vi.fn().mockResolvedValue("note-win-note-1"),
    setWindowAlwaysOnTop: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
  installApi(mocks);
  return mocks;
}

describe("NoteCard 便签编辑与独立便签卡", () => {
  it("编辑正文只写草稿不逐键写回原文；Enter 保存并恢复阅读，Shift+Enter 换行，Esc 保留草稿", async () => {
    const note = makeNote({ version: 1, body: "旧正文" });
    const updated = makeNote({ version: 2, body: "今天确认了报价单" });
    const mocks = setupMocks({
      getNote: vi.fn().mockResolvedValue(note),
      updateNote: vi.fn().mockResolvedValue(updated),
    });
    render(<NoteCard noteId={note.id} aiMode="local" />);
    const body = (await screen.findByLabelText("便签正文")) as HTMLTextAreaElement;
    expect(body.value).toBe("旧正文");
    expect(screen.getByRole("status")).toHaveTextContent("已保存");

    fireEvent.change(body, { target: { value: "今天确认了报价单" } });
    expect(screen.getByRole("status")).toHaveTextContent("未保存");
    await waitFor(() => expect(mocks.saveDraft).toHaveBeenCalled(), { timeout: 1800 });
    expect(mocks.saveDraft.mock.calls[0]?.[1]).toMatchObject({
      ownerKey: `edit:${note.id}`,
      body: "今天确认了报价单",
    });
    // 原文不随每次按键写回
    expect(mocks.updateNote).not.toHaveBeenCalled();

    // Shift+Enter 允许换行，不保存
    fireEvent.keyDown(body, { key: "Enter", shiftKey: true });
    expect(mocks.updateNote).not.toHaveBeenCalled();

    // Enter 保存并结束本次编辑（原地阅读）
    fireEvent.keyDown(body, { key: "Enter" });
    await waitFor(() => expect(mocks.updateNote).toHaveBeenCalledTimes(1));
    expect(mocks.updateNote.mock.calls[0]?.[1]).toBe(note.id);
    expect(mocks.updateNote.mock.calls[0]?.[2]).toBe(1);
    expect(mocks.updateNote.mock.calls[0]?.[3]).toMatchObject({ body: "今天确认了报价单" });
    await waitFor(() => expect(screen.queryByLabelText("便签正文")).toBeNull());
    expect(screen.getByRole("button", { name: "继续编辑便签" })).toBeInTheDocument();
    expect(mocks.deleteDraft).toHaveBeenCalled();
    expect(screen.queryByLabelText("便签标题")).toBeNull();
  });

  it("Esc 收起编辑并保留草稿；再次点击正文恢复未提交草稿", async () => {
    const note = makeNote({ version: 1, body: "旧正文" });
    const mocks = setupMocks({ getNote: vi.fn().mockResolvedValue(note) });
    render(<NoteCard noteId={note.id} aiMode="local" />);
    const body = (await screen.findByLabelText("便签正文")) as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "还没提交的草稿" } });
    fireEvent.keyDown(body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByLabelText("便签正文")).toBeNull());
    expect(screen.getByRole("button", { name: "继续编辑便签" })).toHaveTextContent("旧正文");
    expect(screen.getByText("草稿")).toBeInTheDocument();
    expect(mocks.updateNote).not.toHaveBeenCalled();
    expect(mocks.saveDraft).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "继续编辑便签" }));
    expect((await screen.findByLabelText("便签正文") as HTMLTextAreaElement).value).toBe("还没提交的草稿");
  });

  it("updateNote 返回 VERSION_CONFLICT 时保留本地草稿并弹出比较栏（含数据库最新版本 vN 与三个操作），可保留我的覆盖保存", async () => {
    const initial = makeNote({ version: 1, title: "原题", body: "旧正文" });
    const latestFromOtherWindow = makeNote({
      version: 3,
      title: "其他窗口标题",
      body: "其他窗口写的最新正文",
      updatedAt: 1_795_000_500_000,
    });
    const merged = makeNote({ version: 4, title: "我的本地标题", body: "我的本地草稿正文" });
    const conflictError = new IpcError({
      code: "VERSION_CONFLICT",
      message: "对象已被其他操作修改，当前版本为 3，请重新读取后再提交。",
      currentVersion: 3,
      details: null,
    });
    const mocks = setupMocks({
      getNote: vi.fn().mockResolvedValueOnce(initial).mockResolvedValue(latestFromOtherWindow),
      updateNote: vi.fn().mockRejectedValueOnce(conflictError).mockResolvedValue(merged),
    });
    const user = userEvent.setup();
    render(<NoteCard noteId={initial.id} aiMode="local" />);
    const body = (await screen.findByLabelText("便签正文")) as HTMLTextAreaElement;

    fireEvent.change(body, { target: { value: "我的本地草稿正文" } });
    fireEvent.click(screen.getByRole("button", { name: "保存便签" }));

    await waitFor(() => expect(mocks.updateNote).toHaveBeenCalledTimes(1));
    const banner = await screen.findByRole("alert", { name: "版本冲突" });
    expect(banner).toHaveTextContent("你的当前输入");
    expect(banner).toHaveTextContent("我的本地草稿正文");
    expect(banner).toHaveTextContent("数据库最新版本（v3）");
    expect(banner).toHaveTextContent("其他窗口写的最新正文");
    // 本地输入绝不被覆盖
    expect(body.value).toBe("我的本地草稿正文");
    expect(screen.queryByLabelText("便签标题")).toBeNull();
    expect(screen.getByRole("button", { name: "保留我的并覆盖保存" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "放弃本地采用最新" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "另存为新便签" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "保留我的并覆盖保存" }));
    await waitFor(() => expect(mocks.updateNote).toHaveBeenCalledTimes(2));
    expect(mocks.updateNote.mock.calls[1]?.[2]).toBe(3);
    expect(mocks.updateNote.mock.calls[1]?.[3]).toMatchObject({
      body: "我的本地草稿正文",
    });
    await waitFor(() => expect(screen.queryByRole("alert", { name: "版本冲突" })).toBeNull());
    expect(screen.getByRole("status")).toHaveTextContent("已保存");
  });

  it("冲突比较栏支持放弃本地采用最新与另存为新便签", async () => {
    const initial = makeNote({ version: 1, title: "原题", body: "旧正文" });
    const latest = makeNote({ version: 5, title: "数据库标题", body: "数据库正文" });
    const conflictError = new IpcError({
      code: "VERSION_CONFLICT",
      message: "对象已被修改，当前版本为 5",
      currentVersion: 5,
      details: null,
    });
    const mocks = setupMocks({
      getNote: vi.fn().mockResolvedValueOnce(initial).mockResolvedValue(latest),
      updateNote: vi.fn().mockRejectedValue(conflictError),
      createNote: vi.fn().mockResolvedValue(
        makeNote({ id: "note-copy", version: 1, title: "我的本地副本", body: "我的正文" }),
      ),
    });
    const onSwitched = vi.fn();
    const user = userEvent.setup();
    render(<NoteCard noteId={initial.id} aiMode="local" onSwitchedNote={onSwitched} />);
    const body = (await screen.findByLabelText("便签正文")) as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "我的正文" } });
    fireEvent.click(screen.getByRole("button", { name: "保存便签" }));
    await screen.findByRole("alert", { name: "版本冲突" });

    // 放弃本地采用最新
    await user.click(screen.getByRole("button", { name: "放弃本地采用最新" }));
    await waitFor(() => expect((screen.getByLabelText("便签正文") as HTMLTextAreaElement).value).toBe("数据库正文"));
    expect(screen.queryByLabelText("便签标题")).toBeNull();
    expect(screen.queryByRole("alert", { name: "版本冲突" })).toBeNull();

    // 再次制造冲突后另存为新便签
    fireEvent.change(screen.getByLabelText("便签正文"), { target: { value: "第二版本地内容" } });
    fireEvent.click(screen.getByRole("button", { name: "保存便签" }));
    await screen.findByRole("alert", { name: "版本冲突" });
    await user.click(screen.getByRole("button", { name: "另存为新便签" }));
    await waitFor(() => expect(mocks.createNote).toHaveBeenCalledTimes(1));
    expect(mocks.createNote.mock.calls[0]?.[1]).toMatchObject({
      title: "数据库标题",
      body: "第二版本地内容",
    });
    await waitFor(() => expect(onSwitched).toHaveBeenCalledWith("note-copy"));
    expect(screen.queryByRole("alert", { name: "版本冲突" })).toBeNull();
  });

  it("截图 OCR 默认折叠「已提取文字 · 展开 · 复制 · 重新识别」，展开后可人工修订并保存；原图查看器支持行框高亮", async () => {
    const attachment = makeAttachment({
      id: "att-ocr",
      version: 4,
      ocrStatus: "done",
      ocrRaw: "原始识别：老王报价",
      ocrEdited: null,
      linesJson: JSON.stringify([
        { text: "原始识别：老王报价", score: 0.97, box: [[8, 8], [220, 8], [220, 36], [8, 36]] },
        { text: "税率暂按 6%", score: 0.94, box: [[8, 44], [160, 44], [160, 72], [8, 72]] },
      ]),
    });
    const mocks = setupMocks({
      listAttachments: vi.fn().mockResolvedValue([attachment]),
      readAttachmentPreview: vi.fn().mockResolvedValue({
        mimeType: "image/png",
        dataUrl: "data:image/png;base64,QUJD",
        relPath: attachment.relPath,
      }),
    });
    const user = userEvent.setup();
    render(<NoteCard noteId="note-1" aiMode="local" />);
    await screen.findByLabelText("便签正文");

    const thumb = await screen.findByRole("button", { name: `查看原图 ${attachment.relPath}` });
    expect(within(thumb).getByRole("img")).toHaveAttribute("src", "data:image/png;base64,QUJD");
    expect(screen.getByText("已识别")).toBeInTheDocument();
    expect(screen.getByText("已提取文字")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "展开" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新识别" })).toBeInTheDocument();
    expect(screen.queryByLabelText("OCR 文字修订")).toBeNull();

    await user.click(screen.getByRole("button", { name: "展开" }));
    const editor = screen.getByLabelText("OCR 文字修订") as HTMLTextAreaElement;
    expect(editor.value).toBe("原始识别：老王报价");
    fireEvent.change(editor, { target: { value: "人工修订：老王已确认报价" } });
    await user.click(screen.getByRole("button", { name: "保存修订" }));
    await waitFor(() => expect(mocks.updateOcrText).toHaveBeenCalledTimes(1));
    expect(mocks.updateOcrText.mock.calls[0]?.[1]).toBe("att-ocr");
    expect(mocks.updateOcrText.mock.calls[0]?.[2]).toBe(4);
    expect(mocks.updateOcrText.mock.calls[0]?.[3]).toBe("人工修订：老王已确认报价");

    // 原图查看器与行框高亮
    await user.click(screen.getByRole("button", { name: `查看原图 ${attachment.relPath}` }));
    const viewer = await screen.findByRole("dialog", { name: "原图查看器" });
    expect(within(viewer).getByAltText("原图")).toHaveAttribute("src", "data:image/png;base64,QUJD");
    const box = viewer.querySelector('[data-line-index="1"]');
    expect(box).not.toBeNull();
    expect(box).toHaveAttribute("data-highlighted", "false");
    await user.click(within(viewer).getByRole("button", { name: /税率暂按 6%/ }));
    expect(viewer.querySelector('[data-line-index="1"]')).toHaveAttribute("data-highlighted", "true");
  });

  it("粘贴截图到便签卡片调用 addAttachmentBytes 挂载到便签并触发离线 OCR", async () => {
    const attachment = makeAttachment({ id: "att-new", noteId: "note-1", ocrStatus: "queued" });
    const mocks = setupMocks({
      listAttachments: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([attachment]),
      addAttachmentBytes: vi.fn().mockResolvedValue(attachment),
      readAttachmentPreview: vi.fn().mockResolvedValue({
        mimeType: "image/png",
        dataUrl: "data:image/png;base64,QUJD",
        relPath: attachment.relPath,
      }),
    });
    render(<NoteCard noteId="note-1" aiMode="local" />);
    const body = await screen.findByLabelText("便签正文");
    const file = new File([new Uint8Array([137, 80, 78, 71])], "chat.png", { type: "image/png" });
    fireEvent.paste(body, {
      clipboardData: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
        files: [file],
      },
    });
    await waitFor(() => expect(mocks.addAttachmentBytes).toHaveBeenCalledTimes(1));
    const [opId, owner, fileName, dataUrl] = mocks.addAttachmentBytes.mock.calls[0] ?? [];
    expect(typeof opId).toBe("string");
    expect(owner).toEqual({ noteId: "note-1" });
    expect(fileName).toBe("chat.png");
    expect(String(dataUrl)).toMatch(/^data:image\/png;base64,/);
    await waitFor(() => expect(mocks.runOcrJobs).toHaveBeenCalled());
    expect(await screen.findByText("OCR 排队中")).toBeInTheDocument();
  });

  it("纯本地模式完全不渲染底部提案槽，也不请求提案列表", async () => {
    const proposal = {
      id: "proposal-1",
      kind: "edit",
      targetKind: "note",
      targetId: "note-1",
      baseVersion: 1,
      anchorJson: null,
      sourcesJson: "[]",
      patchJson: JSON.stringify({ title: "建议的新标题" }),
      reason: "润色标题",
      status: "pending",
      createdAt: 1_795_000_000_000,
      expiresAt: null,
    };
    const mocks = setupMocks({
      listProposals: vi.fn().mockResolvedValue([proposal]),
    });
    const { container } = render(<NoteCard noteId="note-1" aiMode="local" />);
    await screen.findByLabelText("便签正文");
    expect(mocks.listProposals).not.toHaveBeenCalled();
    expect(container.querySelector(".proposal-slot")).toBeNull();
    expect(screen.queryByText(/待查看建议/)).toBeNull();
  });

  it("按需模式展示 26px 折叠提案槽，展开可见理由与字段差异，可采纳/忽略", async () => {
    const proposal = {
      id: "proposal-2",
      kind: "edit",
      targetKind: "note",
      targetId: "note-1",
      baseVersion: 1,
      anchorJson: null,
      sourcesJson: "[]",
      patchJson: JSON.stringify({ title: "润色后的标题", body: "润色后的正文" }),
      reason: "让表达更清晰",
      status: "pending",
      createdAt: 1_795_000_000_000,
      expiresAt: null,
    };
    const mocks = setupMocks({
      listProposals: vi.fn().mockResolvedValueOnce([proposal]).mockResolvedValue([]),
    });
    const user = userEvent.setup();
    render(<NoteCard noteId="note-1" aiMode="ondemand" />);
    await screen.findByLabelText("便签正文");
    const bar = await screen.findByRole("button", { name: /建议 · 1 条待查看/ });
    expect(bar).toHaveAttribute("aria-expanded", "false");
    expect(bar.closest(".proposal-slot")).not.toBeNull();
    await user.click(bar);
    expect(bar).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("让表达更清晰")).toBeInTheDocument();
    expect(screen.getByText("润色后的标题")).toBeInTheDocument();
    expect(screen.getByText("润色后的正文")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "采纳" }));
    await waitFor(() => expect(mocks.acceptProposal).toHaveBeenCalledTimes(1));
    expect(mocks.acceptProposal.mock.calls[0]?.slice(1)).toEqual(["proposal-2", 1]);
    expect(await screen.findByRole("button", { name: "撤销" })).toBeInTheDocument();
  });

  it("undoBatch 返回 UNDO_CONFLICT 时弹出冲突比较栏供手动处理且不静默覆盖", async () => {
    const initial = makeNote({ version: 1, title: "原标题", body: "本地正文" });
    const latest = makeNote({ version: 6, title: "撤销后最新标题", body: "后续窗口写入的正文" });
    const mocks = setupMocks({
      getNote: vi.fn().mockResolvedValueOnce(initial).mockResolvedValue(latest),
      undoBatch: vi.fn().mockRejectedValue(
        new IpcError({
          code: "UNDO_CONFLICT",
          message: "撤销冲突：目标已被后续修改",
          currentVersion: 6,
          details: null,
        }),
      ),
    });
    const user = userEvent.setup();
    render(<NoteCard noteId="note-1" aiMode="local" />);
    await screen.findByLabelText("便签正文");
    await user.click(screen.getByRole("button", { name: "删除到回收站" }));
    await waitFor(() => expect(mocks.deleteNote).toHaveBeenCalledTimes(1));
    await user.click(await screen.findByRole("button", { name: "撤销" }));
    await waitFor(() => expect(mocks.undoBatch).toHaveBeenCalledWith("batch-1"));

    const banner = await screen.findByRole("alert", { name: "版本冲突" });
    expect(banner).toHaveTextContent("撤销冲突");
    expect(banner).toHaveTextContent("数据库最新版本（v6）");
    expect(banner).toHaveTextContent("后续窗口写入的正文");
    expect((screen.getByLabelText("便签正文") as HTMLTextAreaElement).value).toBe("本地正文");
    expect(screen.getByRole("button", { name: "保留我的并覆盖保存" })).toBeInTheDocument();
  });

  it("独立窗口置顶与弹为独立窗口按钮分别调用窗口命令", async () => {
    const mocks = setupMocks();
    const user = userEvent.setup();
    const { unmount } = render(<NoteCard noteId="note-1" aiMode="local" standalone />);
    await screen.findByLabelText("便签正文");
    await user.click(screen.getByRole("button", { name: "置顶" }));
    await waitFor(() =>
      expect(mocks.setWindowAlwaysOnTop).toHaveBeenCalledWith("note-win-note-1", true),
    );
    unmount();

    render(<NoteCard noteId="note-1" aiMode="local" />);
    await screen.findByLabelText("便签正文");
    await user.click(screen.getByRole("button", { name: "弹为独立窗口" }));
    await waitFor(() => expect(mocks.openNoteWindow).toHaveBeenCalledWith("note-1", false));
  });
});

it("关闭前等待写入，保存失败时继续保留编辑器",async()=>{
  const updateNote=vi.fn().mockRejectedValue(new Error("写入失败"));
  setupMocks({updateNote});
  const close=vi.fn();
  render(<NoteCard noteId="note-1" onClose={close}/>);
  const editor=await screen.findByLabelText("便签正文");
  fireEvent.change(editor,{target:{value:"还没保存的字"}});
  fireEvent.click(screen.getByLabelText("关闭便签"));
  await screen.findByText("重试保存");
  expect(close).not.toHaveBeenCalled();
  expect(editor).toHaveValue("还没保存的字");
  updateNote.mockResolvedValue(makeNote({body:"还没保存的字",version:2}));
  fireEvent.click(screen.getByLabelText("关闭便签"));
  await waitFor(()=>expect(close).toHaveBeenCalledTimes(1));
});

it("删除成功才退出编辑，将撤销操作交给首页",async()=>{
  const mocks=setupMocks();
  mocks.deleteNote.mockRejectedValueOnce(new Error("写入失败"));
  const onDeleted=vi.fn();
  const user=userEvent.setup();
  render(<NoteCard noteId="note-1" onDeleted={onDeleted}/>);
  const remove=await screen.findByRole("button",{name:"删除到回收站"});
  await user.click(remove);
  expect(onDeleted).not.toHaveBeenCalled();
  await user.click(remove);
  await waitFor(()=>expect(onDeleted).toHaveBeenCalledWith(mocks.deleteNote.mock.calls[1]?.[0]));
  expect(mocks.updateNote).not.toHaveBeenCalled();
});

it("另一窗口删除同一份便签时关闭未修改的页面",async()=>{
  const mocks=setupMocks();
  let changed=()=>{};
  setEventSubscriber(async(name,handler)=>{
    if(name==="note:changed")changed=()=>handler({id:"note-1",version:2,kind:"note"} as never);
    return ()=>{};
  });
  const onClose=vi.fn();
  render(<NoteCard noteId="note-1" onClose={onClose}/>);
  await screen.findByLabelText("便签正文");
  mocks.getNote.mockResolvedValue(makeNote({deletedAt:Date.now()}));
  changed();
  await waitFor(()=>expect(onClose).toHaveBeenCalledTimes(1));
  expect(mocks.updateNote).not.toHaveBeenCalled();
});
