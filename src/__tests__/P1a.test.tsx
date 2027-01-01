import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InlineNoteEditor } from "../components/InlineNoteEditor";
import { LongNoteBody } from "../components/LongNoteBody";
import { resetRuntime, setEventSubscriber, setRuntimeApi } from "../ipc/client";
import type { CreateNoteInput, NoteHandoffAckPayload, NoteHandoffPayload, NotePatch } from "../ipc/types";
import { defaultColorConfig } from "../lib/colors";
import { NoteCard } from "../windows/NoteCard";
import { QuickBar } from "../windows/QuickBar";
import { makeDraft, makeNote, makeParseResult } from "./helpers";

afterEach(() => {
  resetRuntime();
  setEventSubscriber(null);
  vi.restoreAllMocks();
});

describe("P1a 验收 A1：长便签 5 行实际溢出折叠与展开收起", () => {
  it("仅在实际排版溢出超过 5 行时折叠，点击展开/收起与独立窗打开不冒泡进入编辑", () => {
    const parentClick = vi.fn();
    const openWindow = vi.fn();
    const origScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
    const origClient = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");

    // 1) 正好 5 行（scrollHeight === clientHeight）：不折叠
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => 105 });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 105 });
    const { rerender } = render(
      <div onClick={parentClick}>
        <LongNoteBody text={"第一行\n第二行\n第三行\n第四行\n第五行"} onOpenWindow={openWindow} />
      </div>,
    );
    expect(screen.queryByRole("button", { name: /展开全文/ })).toBeNull();

    // 2) 超过 5 行（scrollHeight > clientHeight）：显示「展开全文」与「独立窗打开」
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => 180 });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 105 });
    rerender(
      <div onClick={parentClick}>
        <LongNoteBody
          text={"第一行\n第二行\n第三行\n第四行\n第五行\n第六行超过五行折叠展示"}
          onOpenWindow={openWindow}
        />
      </div>,
    );

    const expandBtn = screen.getByRole("button", { name: /展开全文/ });
    expect(expandBtn).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(expandBtn);
    expect(parentClick).not.toHaveBeenCalled();
    const collapseBtn = screen.getByRole("button", { name: "收起" });
    expect(collapseBtn).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(screen.getByRole("button", { name: "独立窗打开" }));
    expect(parentClick).not.toHaveBeenCalled();
    expect(openWindow).toHaveBeenCalledWith(true);

    fireEvent.click(collapseBtn);
    expect(screen.getByRole("button", { name: /展开全文/ })).toHaveAttribute("aria-expanded", "false");

    if (origScroll) Object.defineProperty(HTMLElement.prototype, "scrollHeight", origScroll);
    else delete (HTMLElement.prototype as unknown as { scrollHeight?: number }).scrollHeight;
    if (origClient) Object.defineProperty(HTMLElement.prototype, "clientHeight", origClient);
    else delete (HTMLElement.prototype as unknown as { clientHeight?: number }).clientHeight;
  });
});

describe("P1a 验收 A3 & A4：统一按键（便签 Enter/Ctrl+Enter 保存、Shift+Enter 换行；笔记 Ctrl+Enter 保存、Enter/Shift+Enter 换行）与正文 # 联想", () => {
  it("QuickBar：Enter 与 Ctrl+Enter 均可提交，Shift+Enter 换行不提交，// /. /。 原文保留", async () => {
    const createNote = vi.fn(async (_op: string, input: CreateNoteInput) =>
      makeNote({ id: "n-new", body: input.body ?? "" }),
    );
    const captureRegion = vi.fn().mockResolvedValue(null);
    setRuntimeApi({
      getDraft: vi.fn().mockResolvedValue(null),
      saveDraft: vi.fn().mockResolvedValue(makeDraft()),
      createNote,
      captureRegion,
      parseTime: vi.fn().mockResolvedValue(makeParseResult()),
    });

    render(<QuickBar embedded defaultDay="2026-12-23" />);
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));

    fireEvent.change(input, { target: { value: "/. 第一行" } });
    expect(captureRegion).not.toHaveBeenCalled();
    expect(input.value).toBe("/. 第一行");

    // Shift+Enter 换行（不提交）
    input.setSelectionRange(input.value.length, input.value.length);
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(createNote).not.toHaveBeenCalled();

    // 长按 repeat Enter 不提交
    fireEvent.keyDown(input, { key: "Enter", repeat: true });
    expect(createNote).not.toHaveBeenCalled();

    // 输入法组合态 Enter 不提交
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(createNote).not.toHaveBeenCalled();

    // 普通 Enter 保存一次
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(createNote).toHaveBeenCalledTimes(1));

    // Ctrl+Enter 同样保存
    fireEvent.change(input, { target: { value: "第二条便签" } });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(createNote).toHaveBeenCalledTimes(2));
  });

  it("InlineNoteEditor 与 NoteCard：便签 Enter/Ctrl+Enter 保存、Shift+Enter 换行；正式笔记 Ctrl+Enter 保存、Enter/Shift+Enter 换行", async () => {
    const note = makeNote({ id: "n-edit", body: "原始正文", version: 2 });
    const commitDraftToNoteUpdate = vi.fn(
      async (
        _op: string,
        _draftId: string,
        _draftVer: number,
        _noteId: string,
        _noteVer: number,
        patch: NotePatch,
      ) => makeNote({ ...note, body: patch.body ?? note.body, version: 3 }),
    );
    const updateNote = vi.fn(async (_op: string, _id: string, _v: number, patch: NotePatch) =>
      makeNote({ ...note, body: patch.body ?? note.body, version: 3 }),
    );
    setRuntimeApi({
      getDraft: vi.fn().mockResolvedValue(null),
      saveDraft: vi.fn().mockResolvedValue(makeDraft({ ownerKey: "edit:n-edit" })),
      listAttachments: vi.fn().mockResolvedValue([]),
      commitDraftToNoteUpdate,
      updateNote,
    });

    const onClose = vi.fn();
    const onSaved = vi.fn();
    const { unmount } = render(
      <InlineNoteEditor
        note={note}
        colors={defaultColorConfig().colors}
        colorDisplay="dot"
        onClose={onClose}
        onChanged={vi.fn()}
        onSaved={onSaved}
      />,
    );
    const editor = (await screen.findByLabelText("编辑便签正文")) as HTMLTextAreaElement;
    await waitFor(() => expect(editor).not.toBeDisabled());

    // Shift+Enter 不保存；清单行触发智能续行
    fireEvent.change(editor, { target: { value: "- [ ] 第一项" } });
    editor.setSelectionRange(editor.value.length, editor.value.length);
    fireEvent.keyDown(editor, { key: "Enter", shiftKey: true });
    expect(editor.value).toBe("- [ ] 第一项\n- [ ] ");
    expect(commitDraftToNoteUpdate).not.toHaveBeenCalled();

    // Ctrl+Enter 保存
    fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(commitDraftToNoteUpdate).toHaveBeenCalledTimes(1));
    expect(commitDraftToNoteUpdate.mock.calls[0]?.[5]).toMatchObject({ body: "- [ ] 第一项\n- [ ] " });
    unmount();

    // NoteCard 便签独立窗口：Shift+Enter 不保存，Ctrl+Enter 保存
    updateNote.mockClear();
    setRuntimeApi({
      getNote: vi.fn().mockResolvedValue(note),
      getDraft: vi.fn().mockResolvedValue(null),
      saveDraft: vi.fn().mockResolvedValue(makeDraft({ ownerKey: "edit:n-edit" })),
      listAttachments: vi.fn().mockResolvedValue([]),
      getRelatedRecords: vi.fn().mockResolvedValue({ enabled: false, items: [] }),
      updateNote,
    });
    const stickyCard = render(<NoteCard noteId="n-edit" standalone />);
    const cardInput = (await screen.findByLabelText("便签正文")) as HTMLTextAreaElement;
    fireEvent.change(cardInput, { target: { value: "便签正文修改" } });
    fireEvent.keyDown(cardInput, { key: "Enter", shiftKey: true });
    expect(updateNote).not.toHaveBeenCalled();

    fireEvent.keyDown(cardInput, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(updateNote).toHaveBeenCalledTimes(1));
    stickyCard.unmount();

    // NoteCard 正式笔记（pinnedToLibrary: true）：Enter 与 Shift+Enter 换行不保存，Ctrl+Enter 保存
    const formalNote = makeNote({
      id: "n-formal",
      title: "正式笔记",
      body: "- [ ] 事项一",
      pinnedToLibrary: true,
      version: 1,
    });
    const updateFormal = vi.fn(async (_op: string, _id: string, _v: number, patch: NotePatch) =>
      makeNote({ ...formalNote, body: patch.body ?? formalNote.body, version: 2 }),
    );
    setRuntimeApi({
      getNote: vi.fn().mockResolvedValue(formalNote),
      getDraft: vi.fn().mockResolvedValue(null),
      saveDraft: vi.fn().mockResolvedValue(makeDraft({ ownerKey: "edit:n-formal" })),
      listAttachments: vi.fn().mockResolvedValue([]),
      getRelatedRecords: vi.fn().mockResolvedValue({ enabled: false, items: [] }),
      updateNote: updateFormal,
    });
    render(<NoteCard noteId="n-formal" standalone />);
    const formalInput = (await screen.findByLabelText("便签正文")) as HTMLTextAreaElement;
    expect(screen.getByRole("button", { name: "保存便签" })).toHaveAttribute(
      "title",
      "Ctrl+Enter 保存 · Enter / Shift+Enter 换行",
    );

    // 正式笔记中按 Enter：清单行智能换行，不触发保存
    formalInput.setSelectionRange(formalInput.value.length, formalInput.value.length);
    fireEvent.keyDown(formalInput, { key: "Enter" });
    expect(formalInput.value).toBe("- [ ] 事项一\n- [ ] ");
    expect(updateFormal).not.toHaveBeenCalled();

    // 普通文本行按 Enter / Shift+Enter 均不触发保存
    fireEvent.change(formalInput, { target: { value: "第一段内容" } });
    formalInput.setSelectionRange(formalInput.value.length, formalInput.value.length);
    fireEvent.keyDown(formalInput, { key: "Enter" });
    fireEvent.keyDown(formalInput, { key: "Enter", shiftKey: true });
    expect(updateFormal).not.toHaveBeenCalled();

    // Ctrl+Enter 提交保存
    fireEvent.keyDown(formalInput, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(updateFormal).toHaveBeenCalledTimes(1));
    expect(updateFormal.mock.calls[0]?.[3]).toMatchObject({ body: "第一段内容" });
  });

  it("InlineNoteEditor 与 NoteCard 正文输入 # 时弹出已有标签联想，点击胶囊吸收为标签且跳过 ## 标题", async () => {
    const tagsCatalog = [
      { tag: "架构设计", count: 4 },
      { tag: "发布清单", count: 2 },
    ];
    const note = makeNote({ id: "n-tag-suggest", body: "推进需求", tags: [], version: 1 });
    setRuntimeApi({
      getDraft: vi.fn().mockResolvedValue(null),
      saveDraft: vi.fn().mockResolvedValue(makeDraft({ ownerKey: "edit:n-tag-suggest" })),
      listAttachments: vi.fn().mockResolvedValue([]),
      listTags: vi.fn().mockResolvedValue(tagsCatalog),
    });

    const inlineView = render(
      <InlineNoteEditor
        note={note}
        colors={defaultColorConfig().colors}
        colorDisplay="dot"
        onClose={vi.fn()}
        onChanged={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const editor = (await screen.findByLabelText("编辑便签正文")) as HTMLTextAreaElement;
    await waitFor(() => expect(editor).not.toBeDisabled());

    // 仅输入 # 立即弹出已有标签联想
    fireEvent.change(editor, { target: { value: "推进需求 #", selectionStart: 6, selectionEnd: 6 } });
    const listbox = await screen.findByRole("listbox", { name: "已有标签补全" });
    expect(listbox).toHaveTextContent("#架构设计");
    expect(listbox).toHaveTextContent("#发布清单");

    // 继续输入前缀过滤并点击胶囊吸收
    fireEvent.change(editor, { target: { value: "推进需求 #架", selectionStart: 7, selectionEnd: 7 } });
    await waitFor(() => expect(screen.queryByRole("button", { name: "#发布清单" })).toBeNull());
    const chip = await screen.findByRole("button", { name: "#架构设计" });
    fireEvent.mouseDown(chip);
    await waitFor(() => expect(editor.value).toBe("推进需求"));
    expect(screen.queryByRole("listbox", { name: "已有标签补全" })).toBeNull();
    expect(screen.getByRole("button", { name: "移除标签 架构设计" })).toBeInTheDocument();
    inlineView.unmount();

    // NoteCard 正式笔记正文同样支持 # 联想，且 ## Markdown 标题不误触
    const formalNote = makeNote({
      id: "n-formal-suggest",
      title: "方案",
      body: "",
      pinnedToLibrary: true,
      tags: [],
      version: 1,
    });
    const updateNote = vi.fn(async (_op: string, _id: string, _v: number, patch: NotePatch) =>
      makeNote({ ...formalNote, tags: patch.tags ?? formalNote.tags, version: 2 }),
    );
    setRuntimeApi({
      getNote: vi.fn().mockResolvedValue(formalNote),
      getDraft: vi.fn().mockResolvedValue(null),
      saveDraft: vi.fn().mockResolvedValue(makeDraft({ ownerKey: "edit:n-formal-suggest" })),
      listAttachments: vi.fn().mockResolvedValue([]),
      getRelatedRecords: vi.fn().mockResolvedValue({ enabled: false, items: [] }),
      listTags: vi.fn().mockResolvedValue(tagsCatalog),
      updateNote,
    });

    render(<NoteCard noteId="n-formal-suggest" standalone />);
    const cardInput = (await screen.findByLabelText("便签正文")) as HTMLTextAreaElement;

    // ## 二级标题不弹出标签联想
    fireEvent.change(cardInput, { target: { value: "## 小节", selectionStart: 5, selectionEnd: 5 } });
    expect(screen.queryByRole("listbox", { name: "已有标签补全" })).toBeNull();

    // 正文输入 #发 弹出联想并点击吸收
    fireEvent.change(cardInput, { target: { value: "整理记录 #发", selectionStart: 7, selectionEnd: 7 } });
    const noteChip = await screen.findByRole("button", { name: "#发布清单" });
    fireEvent.mouseDown(noteChip);
    expect(cardInput.value).toBe("整理记录");
    await waitFor(() => expect(updateNote).toHaveBeenCalledTimes(1));
    expect(updateNote.mock.calls[0]?.[3]).toMatchObject({ tags: ["发布清单"] });
  });

  it("InlineNoteEditor 水合后的首帧聚焦不会覆盖用户已输入的标签查询与光标", async () => {
    const note = makeNote({ id: "n-tag-hydrate", body: "原始正文", tags: [], version: 1 });
    setRuntimeApi({
      getDraft: vi.fn().mockResolvedValue(null),
      saveDraft: vi.fn().mockResolvedValue(makeDraft({ ownerKey: "edit:n-tag-hydrate" })),
      listAttachments: vi.fn().mockResolvedValue([]),
      listTags: vi.fn().mockResolvedValue([{ tag: "架构设计", count: 4 }]),
    });
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      frames.push(cb);
      return frames.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    const view = render(
      <InlineNoteEditor
        note={note}
        colors={defaultColorConfig().colors}
        colorDisplay="dot"
        onClose={vi.fn()}
        onChanged={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const editor = (await screen.findByLabelText("编辑便签正文")) as HTMLTextAreaElement;
    await waitFor(() => expect(editor).not.toBeDisabled());

    // 水合后的聚焦帧尚未执行时用户已经输入，延迟聚焦不得覆盖正文光标与标签联想
    fireEvent.change(editor, { target: { value: "推进需求 #架", selectionStart: 7, selectionEnd: 7 } });
    expect(screen.getByRole("listbox", { name: "已有标签补全" })).toBeInTheDocument();
    await act(async () => {
      for (const callback of frames.splice(0)) callback(0);
    });

    expect(editor.value).toBe("推进需求 #架");
    expect(editor.selectionStart).toBe(7);
    expect(screen.getByRole("button", { name: "#架构设计" })).toBeInTheDocument();
    view.unmount();
  });
});

describe("P1a 验收 A2：侧栏原位编辑到独立大窗的可确认草稿交接", () => {
  it("草稿保存失败时留在原处且不打开大窗；回执成功后移交编辑权并关闭原位编辑", async () => {
    const note = makeNote({ id: "n-handoff", body: "旧内容", version: 1 });
    const ackListeners: Array<(payload: NoteHandoffAckPayload) => void> = [];
    setEventSubscriber(async (event, handler) => {
      if (event === "note:handoff-ack") {
        ackListeners.push(handler as (payload: NoteHandoffAckPayload) => void);
      }
      return () => undefined;
    });

    // 1) 草稿保存失败：禁止交接，保留原稿
    const openNoteWindow = vi.fn().mockResolvedValue("note-win-n-handoff");
    setRuntimeApi({
      getDraft: vi.fn().mockResolvedValue(null),
      saveDraft: vi.fn().mockRejectedValue(new Error("磁盘已满")),
      listAttachments: vi.fn().mockResolvedValue([]),
      openNoteWindow,
    });
    const onClose = vi.fn();
    const { unmount } = render(
      <InlineNoteEditor
        note={note}
        colors={defaultColorConfig().colors}
        colorDisplay="dot"
        onClose={onClose}
        onChanged={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const editor = (await screen.findByLabelText("编辑便签正文")) as HTMLTextAreaElement;
    await waitFor(() => expect(editor).not.toBeDisabled());
    fireEvent.change(editor, { target: { value: "未保存长文修改" } });
    fireEvent.click(screen.getByRole("button", { name: "在大窗继续编辑" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("暂时无法在大窗继续");
    expect(openNoteWindow).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    unmount();

    // 2) 草稿保存成功 + 目标窗确认回执：安全移交并关闭原位编辑
    let capturedHandoffId = "";
    const openOk = vi.fn(async (_id: string, _top?: boolean, _large?: boolean, handoffId?: string) => {
      capturedHandoffId = handoffId ?? "";
      setTimeout(() => {
        ackListeners.forEach((fn) =>
          fn({
            noteId: "n-handoff",
            handoffId: capturedHandoffId,
            draftVersion: 5,
            accepted: true,
            reason: null,
          }),
        );
      }, 10);
      return "note-win-n-handoff";
    });
    setRuntimeApi({
      getDraft: vi.fn().mockResolvedValue(null),
      saveDraft: vi.fn().mockResolvedValue(
        makeDraft({ id: "d-5", ownerKey: "edit:n-handoff", body: "交接正文", version: 5 }),
      ),
      listAttachments: vi.fn().mockResolvedValue([]),
      openNoteWindow: openOk,
    });
    const onCloseOk = vi.fn();
    render(
      <InlineNoteEditor
        note={note}
        colors={defaultColorConfig().colors}
        colorDisplay="dot"
        onClose={onCloseOk}
        onChanged={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const editor2 = (await screen.findByLabelText("编辑便签正文")) as HTMLTextAreaElement;
    await waitFor(() => expect(editor2).not.toBeDisabled());
    fireEvent.change(editor2, { target: { value: "交接正文" } });
    fireEvent.click(screen.getByRole("button", { name: "在大窗继续编辑" }));

    await waitFor(() => expect(openOk).toHaveBeenCalledTimes(1));
    expect(openOk.mock.calls[0]?.[2]).toBe(true);
    await waitFor(() => expect(onCloseOk).toHaveBeenCalledTimes(1));
  });

  it("已打开的 NoteCard 若有未保存脏改，拒绝静默覆盖并返回 accepted=false 回执", async () => {
    const note = makeNote({ id: "n-dirty", body: "原正文", version: 1 });
    const handoffListeners: Array<(payload: NoteHandoffPayload) => void> = [];
    setEventSubscriber(async (event, handler) => {
      if (event === "note:handoff") {
        handoffListeners.push(handler as (payload: NoteHandoffPayload) => void);
      }
      return () => undefined;
    });
    const ackNoteHandoff = vi.fn().mockResolvedValue(undefined);
    setRuntimeApi({
      getNote: vi.fn().mockResolvedValue(note),
      getDraft: vi.fn().mockResolvedValue(null),
      saveDraft: vi.fn().mockResolvedValue(makeDraft({ ownerKey: "edit:n-dirty" })),
      listAttachments: vi.fn().mockResolvedValue([]),
      getRelatedRecords: vi.fn().mockResolvedValue({ enabled: false, items: [] }),
      ackNoteHandoff,
    });

    render(<NoteCard noteId="n-dirty" standalone />);
    const input = (await screen.findByLabelText("便签正文")) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "独立窗里的本地修改" } });

    handoffListeners.forEach((fn) => fn({ noteId: "n-dirty", handoffId: "h-conflict" }));
    await waitFor(() => expect(ackNoteHandoff).toHaveBeenCalledTimes(1));
    expect(ackNoteHandoff).toHaveBeenCalledWith(
      "n-dirty",
      "h-conflict",
      null,
      false,
      expect.stringContaining("已有未保存修改"),
    );
    expect(input.value).toBe("独立窗里的本地修改");
  });
});
