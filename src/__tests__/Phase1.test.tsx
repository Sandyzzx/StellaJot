import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MainDock, summarizeDay } from "../windows/MainDock";
import { QuickBar } from "../windows/QuickBar";
import { SettingsDrawer } from "../windows/SettingsDrawer";
import {
  addDays,
  localDateTimeMs,
  todayIso,
} from "../lib/format";
import {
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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function freshLegacyStatus() {
  return {
    service: "com.stellajot.desktop",
    account: "ai.api_key",
    hasKeyringSecret: false,
    hasSettingsResidue: false,
    present: false,
    keyringError: null,
  };
}

function cloudGuards() {
  const names = [
    "agentTriage",
    "agentRecall",
    "agentPrep",
    "agentPolish",
    "agentRunCommand",
    "agentChat",
    "cancelAgentRequest",
    "adoptTriageCandidates",
    "getAssistantPauses",
    "resumeAssistantSuggestions",
    "confirmAssistantAction",
    "cancelAssistantAction",
    "refreshAssistantAction",
    "previewOutboundScope",
    "getAiConfigStatus",
    "saveAiConfig",
    "clearAiKey",
    "verifyAiConnection",
    "listAiModels",
    "setAiMode",
  ];
  return Object.fromEntries(
    names.map((name) => [
      name,
      vi.fn(() => {
        throw new Error(`第一阶段不得调用已移除的云端助手接口：${name}`);
      }),
    ]),
  );
}

describe("第一阶段验收：内置云端助手退场", () => {
  it("含 commandActive=true 的旧草稿按普通待办草稿完整恢复正文、附件与字段，不丢稿不报错", async () => {
    const today = todayIso();
    const planDay = addDays(today, 2);
    const dueAt = localDateTimeMs(planDay, "18:00");
    const remindAt = localDateTimeMs(planDay, "16:00");
    if (dueAt === null || remindAt === null) throw new Error("invalid times");
    const ownerKey = `new:quick:${today}`;
    const draft = makeDraft({
      id: "legacy-draft",
      ownerKey,
      body: "旧草稿正文\n第二行",
      contextJson: JSON.stringify({
        commandActive: true,
        aiMode: "smart",
        todo: true,
        color: "coral",
        day: today,
        todoDay: planDay,
        todoDueAt: dueAt,
        todoRemind: true,
        todoRemindAt: remindAt,
        todoRemindOffsetMin: null,
      }),
      version: 3,
    });
    const draftAttachment = makeAttachment({
      id: "legacy-att",
      noteId: null,
      draftId: draft.id,
      relPath: "2026/12/legacy-shot.png",
      ocrStatus: "done",
      ocrRaw: "旧附件识别文字",
    });
    const note = makeNote({ id: "legacy-note", day: today });
    const createItem = vi.fn(async (_op: string, input: Record<string, unknown>) =>
      makeItem({ id: "saved-todo", title: String(input.title ?? "") }),
    );
    const commitDraftToNote = vi.fn(
      async (_op: string, _id: string, _version: number, _input: Record<string, unknown>) => note,
    );
    const guards = cloudGuards();
    const mocks = {
      getDraft: vi.fn(async (key: string) => (key === ownerKey ? draft : null)),
      saveDraft: vi.fn(async () => draft),
      listAttachments: vi.fn(async (_noteId?: string, draftId?: string) =>
        draftId === draft.id ? [draftAttachment] : [],
      ),
      readAttachmentPreview: vi.fn().mockResolvedValue({
        mimeType: "image/png",
        dataUrl: "data:image/png;base64,QUJD",
        relPath: draftAttachment.relPath,
      }),
      commitDraftToNote,
      createItem,
      createNote: vi.fn(),
      runOcrJobs: vi.fn().mockResolvedValue([]),
      parseTime: vi.fn().mockResolvedValue(makeParseResult()),
      getSettings: vi.fn().mockResolvedValue(
        makeSettingsMap({
          "ai.mode": "smart",
          "ai.auto_scope.ocr_text": true,
          "ai.key_ref": "ai.api_key",
        }),
      ),
      ...guards,
    };
    installApi(mocks);
    render(<QuickBar defaultDay={today} />);

    const input = (await screen.findByLabelText("独立待办标题")) as HTMLTextAreaElement;
    expect(input.value).toBe("旧草稿正文\n第二行");
    await waitFor(() =>
      expect(mocks.listAttachments).toHaveBeenCalledWith(undefined, draft.id),
    );
    expect(await screen.findByAltText(draftAttachment.relPath)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.querySelector(".orbit-rim")).toBeNull();
    expect(document.body.textContent ?? "").not.toContain("退出 AI");

    // 不修改任何字段直接提交：正文、归属日、计划日、截止、提醒与附件全部保留。
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(commitDraftToNote).toHaveBeenCalledTimes(1));
    expect(commitDraftToNote.mock.calls[0]?.[3]).toMatchObject({
      body: "旧草稿正文\n第二行",
      day: today,
      color: "coral",
    });
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(1));
    expect(createItem.mock.calls[0]?.[1]).toMatchObject({
      kind: "todo",
      title: "旧草稿正文\n第二行",
      planDay,
      dueAt,
      remindAt,
      noteId: note.id,
    });
    for (const guard of Object.values(guards)) {
      expect(guard).not.toHaveBeenCalled();
    }
  });

  it("全新空库：//、/.、/。均作为普通文本保存，不触发截图或助手；设置页无 AI 模式与模型表单，也不显示旧凭据入口", async () => {
    const captureRegion = vi.fn().mockResolvedValue(null);
    const createNote = vi.fn(async (_op: string, input: { body: string; day: string }) =>
      makeNote({ id: "new-note", body: input.body, day: input.day }),
    );
    const draft = makeDraft();
    const guards = cloudGuards();
    const mocks = {
      getDraft: vi.fn().mockResolvedValue(null),
      saveDraft: vi.fn().mockResolvedValue(draft),
      createNote,
      captureRegion,
      parseTime: vi.fn().mockResolvedValue(makeParseResult()),
      getSettings: vi.fn().mockResolvedValue(
        makeSettingsMap({
          "ai.mode": "local",
          "ai.key_ref": "",
          "ai.key_mask": "",
          "ai.auto_scope.history": false,
          "ai.auto_scope.ocr_text": false,
          "ai.auto_scope.background_prep": false,
        }),
      ),
      getLegacyCredentialStatus: vi.fn().mockResolvedValue(freshLegacyStatus()),
      getShortcutStatus: vi.fn().mockResolvedValue({
        accelerator: "Alt+Space",
        registered: true,
        error: null,
        hint: "默认 Alt+Space",
      }),
      listBackups: vi.fn().mockResolvedValue([]),
      ...guards,
    };
    installApi(mocks);
    const user = userEvent.setup();
    const { unmount } = render(<QuickBar defaultDay="2026-12-22" />);
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));

    await user.type(input, "// 这是一条普通文本");
    expect(input.value).toBe("// 这是一条普通文本");
    expect(document.querySelector(".orbit-rim")).toBeNull();
    expect(screen.queryByTestId("quickbar-star")).toBeNull();
    expect(screen.queryByRole("button", { name: /助手|保留 \/\/|退出 AI/ })).toBeNull();
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(createNote).toHaveBeenCalledTimes(1));
    expect(createNote.mock.calls[0]?.[1]).toMatchObject({ body: "// 这是一条普通文本" });

    // v0.2：/. 与 /。 不再触发截图，按普通文本保留；截图保留按钮入口。
    fireEvent.change(input, { target: { value: "/" } });
    fireEvent.change(input, { target: { value: "/." } });
    expect(captureRegion).not.toHaveBeenCalled();
    expect(input.value).toBe("/.");
    fireEvent.change(input, { target: { value: "/。" } });
    expect(captureRegion).not.toHaveBeenCalled();
    expect(input.value).toBe("/。");
    await user.click(screen.getByRole("button", { name: "截图" }));
    await waitFor(() => expect(captureRegion).toHaveBeenCalledTimes(1));
    unmount();

    render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(mocks.getLegacyCredentialStatus).toHaveBeenCalled());
    expect(screen.queryByRole("radio", { name: "智能模式" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "按需模式（推荐）" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "纯本地模式" })).toBeNull();
    expect(screen.queryByLabelText("API Key")).toBeNull();
    expect(screen.queryByLabelText("服务商")).toBeNull();
    expect(screen.queryByLabelText("Base URL")).toBeNull();
    expect(screen.queryByLabelText("模型名")).toBeNull();
    expect(screen.queryByRole("button", { name: "测试连接" })).toBeNull();
    expect(screen.queryByRole("button", { name: "获取模型列表" })).toBeNull();
    expect(screen.queryByText(/静默开始/)).toBeNull();
    expect(screen.queryByText(/每日自动调用上限/)).toBeNull();
    expect(screen.queryByRole("region", { name: "旧助手凭据" })).toBeNull();
    expect(screen.queryByRole("button", { name: "清理旧凭据" })).toBeNull();
    for (const guard of Object.values(guards)) {
      expect(guard).not.toHaveBeenCalled();
    }
  });

  it("旧库配置与旧凭据：残留旧 Key 时说明系统凭据库位置，仅主动点击才清理，全程无云端请求", async () => {
    const legacy = {
      service: "com.stellajot.desktop",
      account: "ai.api_key",
      hasKeyringSecret: true,
      hasSettingsResidue: true,
      present: true,
      keyringError: null,
    };
    const cleared = freshLegacyStatus();
    const clearLegacyCredentials = vi.fn().mockResolvedValue(cleared);
    const guards = cloudGuards();
    const today = todayIso();
    const note = makeNote({ id: "note-legacy", day: today, body: "旧记录正文" });
    const mocks = {
      getSettings: vi.fn().mockResolvedValue(
        makeSettingsMap({
          "ai.mode": "smart",
          "ai.auto_scope.history": true,
          "ai.auto_scope.ocr_text": true,
          "ai.auto_scope.background_prep": true,
          "ai.key_ref": "ai.api_key",
          "ai.key_mask": "sk-••••1234",
          "window.theme": "starry",
        }),
      ),
      getLegacyCredentialStatus: vi.fn().mockResolvedValue(legacy),
      clearLegacyCredentials,
      getShortcutStatus: vi.fn().mockResolvedValue({
        accelerator: "Alt+Space",
        registered: true,
        error: null,
        hint: "",
      }),
      listBackups: vi.fn().mockResolvedValue([]),
      getNote: vi.fn().mockResolvedValue(note),
      updateNote: vi.fn().mockResolvedValue(note),
      ...guards,
    };
    installApi(mocks);
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(mocks.getLegacyCredentialStatus).toHaveBeenCalled());

    const section = await screen.findByRole("region", { name: "旧助手凭据" });
    expect(section).toHaveTextContent("系统凭据库 / Windows 凭据管理器");
    expect(section).toHaveTextContent("com.stellajot.desktop");
    expect(section).toHaveTextContent("ai.api_key");
    expect(section).toHaveTextContent("不会静默删除");
    expect(clearLegacyCredentials).not.toHaveBeenCalled();

    await user.click(within(section).getByRole("button", { name: "清理旧凭据" }));
    await waitFor(() => expect(clearLegacyCredentials).toHaveBeenCalledTimes(1));
    expect(typeof clearLegacyCredentials.mock.calls[0]?.[0]).toBe("string");
    expect(await screen.findByText(/已清理旧凭据/)).toHaveTextContent(
      "删除系统凭据库中的旧 API Key",
    );
    expect(screen.queryByRole("button", { name: "清理旧凭据" })).toBeNull();
    for (const guard of Object.values(guards)) {
      expect(guard).not.toHaveBeenCalled();
    }
  });

  it("旧库配置 smart/auto_scope 下记录、截图与首页渲染均不调用任何已移除的云端助手接口", async () => {
    const guards = cloudGuards();
    const today = todayIso();
    const draft = makeDraft({ id: "d-1" });
    const createNote = vi.fn(async (_op: string, input: { body: string; day: string }) =>
      makeNote({ id: "note-a", body: input.body, day: input.day }),
    );
    const mocks = {
      getSettings: vi.fn().mockResolvedValue(
        makeSettingsMap({
          "ai.mode": "smart",
          "ai.auto_scope.history": true,
          "ai.auto_scope.ocr_text": true,
          "ai.auto_scope.background_prep": true,
          "ai.key_ref": "ai.api_key",
          "ai.key_mask": "sk-••••1234",
        }),
      ),
      getDraft: vi.fn().mockResolvedValue(null),
      saveDraft: vi.fn().mockResolvedValue(draft),
      createNote,
      addAttachmentBytes: vi.fn().mockResolvedValue(
        makeAttachment({ id: "att-x", draftId: draft.id, noteId: null }),
      ),
      listAttachments: vi.fn().mockResolvedValue([]),
      runOcrJobs: vi.fn().mockResolvedValue([]),
      parseTime: vi.fn().mockResolvedValue(makeParseResult()),
      listNotes: vi.fn().mockResolvedValue([makeNote({ id: "n1", day: today, body: "已有记录" })]),
      listItems: vi.fn().mockResolvedValue([]),
      listDayNotes: vi.fn().mockResolvedValue([]),
      todayView: vi.fn().mockResolvedValue(makeTodayView({ today })),
      listDrafts: vi.fn().mockResolvedValue([]),
      getDockCollapsed: vi.fn().mockResolvedValue(false),
      checkDueReminders: vi.fn().mockResolvedValue([]),
      reminderUnhandled: vi.fn().mockResolvedValue([]),
      ...guards,
    };
    installApi(mocks);
    const user = userEvent.setup();
    render(<MainDock />);
    const input = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    await user.type(input, "普通记录不外发{Enter}");
    await waitFor(() => expect(createNote).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("button", { name: /助手/ })).toBeNull();
    expect(document.querySelector(".dock-foot-mode")).toBeNull();
    expect(document.querySelector(".orbit-rim")).toBeNull();
    expect(screen.queryByText(/帮我准备/)).toBeNull();
    for (const guard of Object.values(guards)) {
      expect(guard).not.toHaveBeenCalled();
    }
  });
});

describe("第一阶段验收：记录量与完成感分离", () => {
  it("summarizeDay 分开便签记录量与待办完成，顺延事项当天只计一次，且不把明日预备或未带回往日项计入今日进度", () => {
    const day = "2026-12-21";
    const notes = [
      makeNote({ id: "n1", day, body: "记录一" }),
      makeNote({ id: "n2", day, body: "记录二", completedAt: 1000 }),
    ];
    const carried = makeItem({
      id: "carry-1",
      title: "顺延待办",
      planDay: "2026-12-20",
      originalDay: "2026-12-20",
    });
    const tomorrowPrep = makeItem({
      id: "prep-1",
      title: "明日截止预备项",
      planDay: "2026-12-22",
      dueDay: "2026-12-22",
    });
    const uncarriedPast = makeItem({
      id: "past-1",
      title: "未带回往日项",
      planDay: "2026-12-19",
      originalDay: "2026-12-19",
    });
    const view = makeTodayView({
      today: day,
      planned: [makeTodayItem(carried, { isCarryover: true, originalPlanDay: "2026-12-20" })],
      // 即使同一顺延事项同时落入 dueToday，当天也只计一次；明日 prep 与未带回 pastIncomplete 不计入今日分母。
      dueToday: [makeTodayItem(carried, { isCarryover: true, originalPlanDay: "2026-12-20" })],
      prep: [makeTodayItem(tomorrowPrep)],
      pastIncomplete: [makeTodayItem(uncarriedPast)],
    });
    const summary = summarizeDay(notes, [], view, day, day);
    expect(summary.noteCount).toBe(2);
    expect(summary.taskTotal).toBe(1);
    expect(summary.taskCompleted).toBe(0);
    expect(summary.allDone).toBe(false);

    // 只有普通便签：待办总数为 0，全部完成恒为 false（不靠便签清零）。
    const notesOnly = summarizeDay(notes, [], makeTodayView({ today: day }), day, day);
    expect(notesOnly.noteCount).toBe(2);
    expect(notesOnly.taskTotal).toBe(0);
    expect(notesOnly.taskCompleted).toBe(0);
    expect(notesOnly.allDone).toBe(false);
  });

  it("只有普通便签时只显示记录量；勾选普通便签不触发庆祝或音效", async () => {
    const today = todayIso();
    let notes = [
      makeNote({ id: "note-a", day: today, body: "资料一", version: 1 }),
      makeNote({ id: "note-b", day: today, body: "资料二", version: 1 }),
    ];
    const playCompletionSound = vi.fn().mockResolvedValue(true);
    const mocks = {
      listNotes: vi.fn(async () => notes.map((note) => ({ ...note }))),
      listItems: vi.fn().mockResolvedValue([]),
      todayView: vi.fn().mockResolvedValue(makeTodayView({ today })),
      updateNote: vi.fn(async (_op: string, id: string, version: number) => {
        notes = notes.map((note) =>
          note.id === id ? { ...note, version: version + 1, completedAt: Date.now() } : note,
        );
        return notes.find((note) => note.id === id)!;
      }),
      getSettings: vi.fn().mockResolvedValue(makeSettingsMap({ "window.theme": "starry" })),
      getDraft: vi.fn().mockResolvedValue(null),
      getDockCollapsed: vi.fn().mockResolvedValue(false),
      listDrafts: vi.fn().mockResolvedValue([]),
      checkDueReminders: vi.fn().mockResolvedValue([]),
      reminderUnhandled: vi.fn().mockResolvedValue([]),
      playCompletionSound,
    };
    installApi(mocks);
    const user = userEvent.setup();
    render(<MainDock completionSoundEnabled />);
    await waitFor(() => expect(mocks.listNotes).toHaveBeenCalled());
    await screen.findByText("资料一");
    expect(screen.getByText("便签 2 条")).toBeInTheDocument();
    expect(document.querySelector(".notes-head .task-count")).toBeNull();
    expect(screen.queryByText(/待办 \d+\/\d+/)).toBeNull();
    expect(document.querySelector(".notes-head .is-all-done")).toBeNull();

    await user.click(screen.getByRole("checkbox", { name: "完成便签 资料一" }));
    await waitFor(() => expect(mocks.updateNote).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByLabelText("已完成盒子")).toHaveTextContent("资料一"));
    expect(screen.queryByTestId("completion-confetti")).toBeNull();
    expect(document.querySelector(".notes-head .task-count")).toBeNull();
    expect(document.querySelector(".notes-head .is-all-done")).toBeNull();
    expect(playCompletionSound).not.toHaveBeenCalled();
  });

  it("完成最后一件待办庆祝一次；随后勾选便签、新增便签或贴入参考截图仍保持待办全部完成", async () => {
    const today = todayIso();
    let itemState = [
      makeItem({ id: "task-final", title: "最后一件待办", planDay: today, originalDay: today }),
    ];
    let notes = [
      makeNote({ id: "note-ref", day: today, body: "参考资料", version: 1 }),
    ];
    const draft = makeDraft({ id: "draft-ref", ownerKey: `new:dock:${today}` });
    const attachment = makeAttachment({
      id: "att-ref",
      noteId: null,
      draftId: draft.id,
      relPath: "2026/12/ref.png",
      ocrStatus: "done",
    });
    const playCompletionSound = vi.fn().mockResolvedValue(true);
    const mocks = {
      listNotes: vi.fn(async () => notes.map((note) => ({ ...note }))),
      listItems: vi.fn(async () => itemState.map((item) => ({ ...item }))),
      todayView: vi.fn(async () => {
        const open = itemState.filter((item) => item.status === "open");
        const done = itemState.filter((item) => item.status === "done");
        return makeTodayView({
          today,
          planned: open.map((item) => makeTodayItem(item)),
          completedToday: done.map((item) => makeTodayItem(item)),
        });
      }),
      completeItem: vi.fn(async (_op: string, id: string, version: number) => {
        itemState = itemState.map((item) =>
          item.id === id
            ? { ...item, version: version + 1, status: "done" as const, completedAt: Date.now() }
            : item,
        );
        return itemState.find((item) => item.id === id)!;
      }),
      updateNote: vi.fn(async (_op: string, id: string, version: number) => {
        notes = notes.map((note) =>
          note.id === id ? { ...note, version: version + 1, completedAt: Date.now() } : note,
        );
        return notes.find((note) => note.id === id)!;
      }),
      getDraft: vi.fn().mockResolvedValue(null),
      saveDraft: vi.fn(async () => draft),
      deleteDraft: vi.fn().mockResolvedValue(undefined),
      createNote: vi.fn(async (_op: string, input: { body: string; day: string }) => {
        const created = makeNote({
          id: `note-new-${notes.length}`,
          body: input.body,
          day: input.day,
          version: 1,
        });
        notes = [created, ...notes];
        return created;
      }),
      commitDraftToNote: vi.fn(async (_op: string, _id: string, _v: number, input: { body: string; day: string }) => {
        const created = makeNote({
          id: `note-commit-${notes.length}`,
          body: input.body,
          day: input.day,
          version: 1,
        });
        notes = [created, ...notes];
        return created;
      }),
      addAttachmentBytes: vi.fn().mockResolvedValue(attachment),
      listAttachments: vi.fn(async (_noteId?: string, draftId?: string) =>
        draftId === draft.id ? [attachment] : [],
      ),
      readAttachmentPreview: vi.fn().mockResolvedValue({
        mimeType: "image/png",
        dataUrl: "data:image/png;base64,QUJD",
        relPath: attachment.relPath,
      }),
      runOcrJobs: vi.fn().mockResolvedValue([]),
      parseTime: vi.fn().mockResolvedValue(makeParseResult()),
      getSettings: vi.fn().mockResolvedValue(makeSettingsMap({ "window.theme": "starry" })),
      getDockCollapsed: vi.fn().mockResolvedValue(false),
      listDrafts: vi.fn().mockResolvedValue([]),
      checkDueReminders: vi.fn().mockResolvedValue([]),
      reminderUnhandled: vi.fn().mockResolvedValue([]),
      getBatchForOperation: vi.fn().mockResolvedValue("batch-1"),
      undoBatch: vi.fn().mockResolvedValue({ sourceBatchId: "batch-1", undoBatchId: "batch-2", restored: [] }),
      playCompletionSound,
    };
    installApi(mocks);
    const user = userEvent.setup();
    render(<MainDock completionSoundEnabled />);
    await waitFor(() => expect(mocks.todayView).toHaveBeenCalled());
    await screen.findByText("最后一件待办");
    expect(screen.getByText("便签 1 条")).toBeInTheDocument();
    expect(screen.getByText("待办 0/1")).toBeInTheDocument();
    expect(playCompletionSound).not.toHaveBeenCalled();

    // 主动完成当日最后一件待办：礼花与完成音效各触发一次。
    await user.click(screen.getByRole("checkbox", { name: "完成 最后一件待办" }));
    await waitFor(() => expect(mocks.completeItem).toHaveBeenCalledTimes(1));
    const doneProgress = await waitFor(() => {
      const node = document.querySelector(".notes-head .task-count") as HTMLElement | null;
      expect(node?.textContent ?? "").toMatch(/待办 1\/1/);
      return node as HTMLElement;
    });
    expect(doneProgress).toHaveClass("is-all-done");
    expect(doneProgress).toHaveAttribute("data-all-done", "true");
    expect(await screen.findByTestId("completion-confetti")).toBeInTheDocument();
    expect(playCompletionSound).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByTestId("completion-confetti")).toBeNull(), {
      timeout: 1500,
    });

    // 勾选普通便签：保留个人勾选，不触发新的庆祝或音效，待办全部完成仍成立。
    await user.click(screen.getByRole("checkbox", { name: "完成便签 参考资料" }));
    await waitFor(() => expect(mocks.updateNote).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(
        (document.querySelector(".notes-head .task-count") as HTMLElement).textContent ?? "",
      ).toMatch(/待办 1\/1/),
    );
    expect(document.querySelector(".notes-head .task-count")).toHaveClass("is-all-done");
    expect(screen.queryByTestId("completion-confetti")).toBeNull();
    expect(playCompletionSound).toHaveBeenCalledTimes(1);

    // 待办全部完成后新增普通便签：完成态不倒退。
    const input = screen.getByLabelText("快捷输入") as HTMLTextAreaElement;
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    fireEvent.change(input, { target: { value: "完成后新增的参考便签" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(mocks.createNote).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText("便签 2 条")).toBeInTheDocument());
    expect(document.querySelector(".notes-head .task-count")).toHaveTextContent("待办 1/1");
    expect(document.querySelector(".notes-head .task-count")).toHaveClass("is-all-done");
    expect(document.querySelector(".notes-head .task-count")).toHaveAttribute("data-all-done", "true");
    expect(playCompletionSound).toHaveBeenCalledTimes(1);

    // 贴入参考截图并随新便签保存：同样不破坏待办全部完成状态。
    const nextInput = (await screen.findByLabelText("快捷输入")) as HTMLTextAreaElement;
    await waitFor(() => expect(nextInput).not.toHaveAttribute("readonly"));
    const file = new File([new Uint8Array([137, 80, 78, 71])], "ref.png", { type: "image/png" });
    fireEvent.paste(nextInput, {
      clipboardData: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
        files: [file],
      },
    });
    await waitFor(() => expect(mocks.addAttachmentBytes).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByAltText("ref.png")).toBeInTheDocument());
    fireEvent.change(nextInput, { target: { value: "参考截图便签" } });
    fireEvent.keyDown(nextInput, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(mocks.commitDraftToNote).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText("便签 3 条")).toBeInTheDocument());
    expect(document.querySelector(".notes-head .task-count")).toHaveTextContent("待办 1/1");
    expect(document.querySelector(".notes-head .task-count")).toHaveClass("is-all-done");
    expect(document.querySelector(".notes-head .task-count")).toHaveAttribute("data-all-done", "true");
    expect(screen.queryByTestId("completion-confetti")).toBeNull();
    expect(playCompletionSound).toHaveBeenCalledTimes(1);
  });
});
