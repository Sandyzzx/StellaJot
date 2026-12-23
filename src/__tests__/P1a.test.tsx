import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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

describe("P1a 验收 A3 & A4：统一按键（Enter 保存 / Ctrl+Enter 与 Shift+Enter 换行）与退役斜杠触发", () => {
  it("QuickBar：Ctrl+Enter 在选区插入换行不保存，Enter 保存一次，// /. /。 原文保留", async () => {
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

    // Ctrl+Enter 换行（不提交）
    input.setSelectionRange(input.value.length, input.value.length);
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect(input.value).toBe("/. 第一行\n");
    expect(createNote).not.toHaveBeenCalled();

    // Shift+Enter 不提交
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
  });

  it("InlineNoteEditor 与 NoteCard：Ctrl+Enter 换行，Enter 保存", async () => {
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

    editor.setSelectionRange(2, 2);
    fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
    expect(editor.value).toBe("原始\n正文");
    expect(commitDraftToNoteUpdate).not.toHaveBeenCalled();

    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => expect(commitDraftToNoteUpdate).toHaveBeenCalledTimes(1));
    expect(commitDraftToNoteUpdate.mock.calls[0]?.[5]).toMatchObject({ body: "原始\n正文" });
    unmount();

    // NoteCard 独立窗口同样遵守 Ctrl+Enter 换行、Enter 保存
    updateNote.mockClear();
    setRuntimeApi({
      getNote: vi.fn().mockResolvedValue(note),
      getDraft: vi.fn().mockResolvedValue(null),
      saveDraft: vi.fn().mockResolvedValue(makeDraft({ ownerKey: "edit:n-edit" })),
      listAttachments: vi.fn().mockResolvedValue([]),
      getRelatedRecords: vi.fn().mockResolvedValue({ enabled: false, items: [] }),
      updateNote,
    });
    render(<NoteCard noteId="n-edit" standalone />);
    const cardInput = (await screen.findByLabelText("便签正文")) as HTMLTextAreaElement;
    cardInput.setSelectionRange(4, 4);
    fireEvent.keyDown(cardInput, { key: "Enter", ctrlKey: true });
    expect(cardInput.value).toBe("原始正文\n");
    expect(updateNote).not.toHaveBeenCalled();

    fireEvent.keyDown(cardInput, { key: "Enter" });
    await waitFor(() => expect(updateNote).toHaveBeenCalledTimes(1));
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
