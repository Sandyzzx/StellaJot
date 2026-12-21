import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AddAttachmentInput,
  AdoptTriageResult,
  AgentResult,
  AgentTaskInput,
  AiConfigStatus,
  AiModelsResult,
  ApiErrorShape,
  AppVersionInfo,
  AssistantActionConfirmResult,
  AssistantActionEdits,
  AssistantActionView,
  AssistantChatInput,
  AssistantChatResult,
  Attachment,
  AttachmentPreview,
  AutostartStatus,
  BackupEntry,
  BackupReport,
  Bootstrap,
  ChangeEvent,
  CreateItemInput,
  CreateNoteInput,
  CreateProposalInput,
  DockActivityInput,
  DockCollapseRequest,
  DockDeferKind,
  DockGuardSnapshot,
  DomainEventName,
  Draft,
  DueReminder,
  ExportReport,
  Item,
  ItemFilter,
  ItemPatch,
  Job,
  Note,
  NotePatch,
  OcrApplyOutcome,
  OcrHealth,
  OcrJobOutcome,
  OutboundPreview,
  ParseResult,
  Proposal,
  ProposalStatus,
  PurgeReport,
  ReconcileReport,
  ReminderLocatePayload,
  ReminderResolution,
  ReminderView,
  RestoreReport,
  RestoredWindow,
  SaveDraftInput,
  SearchQuery,
  SearchResponse,
  SettingEntry,
  ShortcutStatus,
  SuggestionPause,
  TargetKind,
  TodayView,
  TrashEntry,
  TrashKind,
  UndoResult,
  VerifyConnectionResult,
  WindowState,
} from "./types";

export class IpcError extends Error {
  readonly code: string;
  readonly currentVersion: number | null;
  readonly details: unknown;

  constructor(shape: ApiErrorShape) {
    super(shape.message);
    this.name = "IpcError";
    this.code = shape.code;
    this.currentVersion = shape.currentVersion;
    this.details = shape.details;
  }

  static from(error: unknown): IpcError {
    if (error instanceof IpcError) return error;
    if (typeof error === "object" && error !== null) {
      const candidate = error as Partial<ApiErrorShape>;
      if (typeof candidate.code === "string" && typeof candidate.message === "string") {
        return new IpcError({
          code: candidate.code,
          message: candidate.message,
          currentVersion:
            typeof candidate.currentVersion === "number" ? candidate.currentVersion : null,
          details: candidate.details ?? null,
        });
      }
    }
    return new IpcError({
      code: "INTERNAL_ERROR",
      message: typeof error === "string" ? error : "未知 IPC 错误",
      currentVersion: null,
      details: error ?? null,
    });
  }
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw IpcError.from(error);
  }
}

/**
 * Tauri IPC 客户端。命令名与 `src-tauri/src/lib.rs` 的 generate_handler! 一一对应。
 */
const tauriApi = {
  exportToday: () => call<{path:string; count:number; skipped:number}>("export_today"),
  exportDay: (day: string) => call<{path:string; count:number; skipped:number}>("export_day", { day }),
  listDayNotes: (day:string) => call<Note[]>("list_day_notes",{day}),
  captureRegion: () => call<string|null>("capture_region"),
  dockMoveHandle: (offset:number,finish:boolean,pointerY?:number,gestureId?:string) =>
    call<void>("dock_move_handle",{offset,finish,pointerY,gestureId}),
  dockCancelHandleMove: (gestureId?:string) =>
    call<void>("dock_cancel_handle_move",{gestureId}),
  dockDeferBegin: (kind: DockDeferKind, token: string) =>
    call<void>("dock_defer_begin",{kind,token}),
  dockDeferEnd: (token: string) => call<void>("dock_defer_end",{token}),
  dockCollapseAck: (requestId: number, ok: boolean) =>
    call<boolean>("dock_collapse_ack",{requestId,ok}),
  ocrScratch: (base64Data:string) => call<string>("ocr_scratch",{base64Data}),
  dataLocation: () => call<string>("data_location"),
  bootstrap: () => call<Bootstrap>("get_bootstrap"),

  // 便签
  createNote: (operationId: string, input: CreateNoteInput) =>
    call<Note>("create_note", { operationId, input }),
  getNote: (id: string) => call<Note>("get_note", { id }),
  listNotes: (limit = 50, offset = 0, includeLegacy = false) =>
    call<Note[]>("list_notes", { limit, offset, includeLegacy }),
  updateNote: (operationId: string, id: string, baseVersion: number, patch: NotePatch) =>
    call<Note>("update_note", { operationId, id, baseVersion, patch }),
  deleteNote: (operationId: string, id: string, baseVersion: number) =>
    call<void>("delete_note", { operationId, id, baseVersion }),

  // 待办 / 固定事件
  createItem: (operationId: string, input: CreateItemInput) =>
    call<Item>("create_item", { operationId, input }),
  getItem: (id: string) => call<Item>("get_item", { id }),
  listItems: (filter: ItemFilter = {}) => call<Item[]>("list_items", { filter }),
  updateItem: (operationId: string, id: string, baseVersion: number, patch: ItemPatch) =>
    call<Item>("update_item", { operationId, id, baseVersion, patch }),
  completeItem: (operationId: string, id: string, baseVersion: number) =>
    call<Item>("complete_item", { operationId, id, baseVersion }),
  deferItem: (
    operationId: string,
    id: string,
    baseVersion: number,
    newPlanDay: string,
  ) => call<Item>("defer_item", { operationId, id, baseVersion, newPlanDay }),
  deleteItem: (operationId: string, id: string, baseVersion: number) =>
    call<void>("delete_item", { operationId, id, baseVersion }),
  todayView: (nowMs?: number, tz?: string, rolloverHour?: number, carryOverEnabled?: boolean) =>
    call<TodayView>("query_today_view", { nowMs, tz, rolloverHour, carryOverEnabled }),

  // 草稿与附件
  saveDraft: (operationId: string, input: SaveDraftInput) =>
    call<Draft>("save_draft", { operationId, input }),
  getDraft: (ownerKey: string) => call<Draft | null>("get_draft", { ownerKey }),
  listDrafts: () => call<Draft[]>("list_drafts"),
  deleteDraft: (operationId: string, draftId: string, baseVersion: number) =>
    call<void>("delete_draft", { operationId, draftId, baseVersion }),
  commitDraftToNote: (
    operationId: string,
    draftId: string,
    baseVersion: number,
    input: CreateNoteInput,
  ) => call<Note>("commit_draft_to_note", { operationId, draftId, baseVersion, input }),
  commitDraftToNoteUpdate: (
    operationId: string,
    draftId: string,
    draftBaseVersion: number,
    noteId: string,
    noteBaseVersion: number,
    patch: NotePatch,
  ) =>
    call<Note>("commit_draft_to_note_update", {
      operationId,
      draftId,
      draftBaseVersion,
      noteId,
      noteBaseVersion,
      patch,
    }),
  addAttachment: (operationId: string, owner: AddAttachmentInput["owner"], sourcePath: string) =>
    call<Attachment>("add_attachment", { operationId, owner, sourcePath }),
  addAttachmentBytes: (
    operationId: string,
    owner: AddAttachmentInput["owner"],
    fileName: string,
    base64Data: string,
  ) =>
    call<Attachment>("add_attachment_bytes", {
      operationId,
      owner,
      fileName,
      base64Data,
    }),
  listAttachments: (noteId?: string | null, draftId?: string | null) =>
    call<Attachment[]>("list_attachments", { noteId, draftId }),
  readAttachmentPreview: (attachmentId: string) =>
    call<AttachmentPreview>("read_attachment_preview", { attachmentId }),
  updateOcrText: (
    operationId: string,
    attachmentId: string,
    baseVersion: number,
    edited: string,
  ) => call<OcrApplyOutcome>("update_ocr_text", { operationId, attachmentId, baseVersion, edited }),
  deleteAttachment: (operationId: string, attachmentId: string, baseVersion: number) =>
    call<void>("delete_attachment", { operationId, attachmentId, baseVersion }),

  // OCR
  triggerOcr: (operationId: string, attachmentId: string) =>
    call<Job>("trigger_ocr", { operationId, attachmentId }),
  runOcrJobs: (maxJobs = 8) => call<OcrJobOutcome[]>("run_ocr_jobs", { maxJobs }),
  ocrHealth: () => call<OcrHealth>("ocr_health"),
  ocrUnload: () => call<boolean>("ocr_unload"),

  // 搜索
  search: (query: SearchQuery) => call<SearchResponse>("search", { query }),
  rebuildSearchIndex: () => call<number>("rebuild_search_index"),

  // 提案
  listProposals: (status?: ProposalStatus, targetKind?: TargetKind, targetId?: string) =>
    call<Proposal[]>("list_proposals", { status, targetKind, targetId }),
  createProposal: (operationId: string, input: CreateProposalInput) =>
    call<Proposal>("create_proposal", { operationId, input }),
  acceptProposal: (operationId: string, id: string, baseVersion: number) =>
    call<Proposal>("accept_proposal", { operationId, id, baseVersion }),
  ignoreProposal: (operationId: string, id: string, baseVersion: number) =>
    call<Proposal>("ignore_proposal", { operationId, id, baseVersion }),

  // 撤销
  getBatchForOperation: (operationId: string) =>
    call<string | null>("get_batch_for_operation", { operationId }),
  undoBatch: (batchId: string) => call<UndoResult>("undo_batch", { batchId }),

  // 回收站
  listTrash: (limit = 100) => call<TrashEntry[]>("list_trash", { limit }),
  restoreFromTrash: (operationId: string, targetKind: TrashKind, targetId: string) =>
    call<void>("restore_from_trash", { operationId, targetKind, targetId }),
  purgeTrash: (operationId: string, purgeAll = false) =>
    call<PurgeReport>("purge_trash", { operationId, purgeAll }),

  // 设置与策略
  getSettings: () => call<SettingEntry[]>("get_settings"),
  setSetting: (operationId: string, key: string, valueJson: string) =>
    call<SettingEntry>("set_setting", { operationId, key, valueJson }),
  setAiMode: (operationId: string, mode: string) =>
    call<SettingEntry>("set_ai_mode", { operationId, mode }),

  // 备份 / 恢复 / 导出
  createBackup: (backupRoot?: string) =>
    call<BackupReport>("create_backup", { backupRoot }),
  listBackups: (backupRoot?: string) =>
    call<BackupEntry[]>("list_backups", { backupRoot }),
  restoreBackup: (backupDir: string, targetDataDir: string) =>
    call<RestoreReport>("restore_backup", { backupDir, targetDataDir }),
  exportMarkdown: (exportDir: string, includeLocalOnly = false) =>
    call<ExportReport>("export_markdown", { exportDir, includeLocalOnly }),

  // 时间解析与启动自检
  parseTime: (text: string, referenceMs?: number, tz?: string) =>
    call<ParseResult>("parse_time", { text, referenceMs, tz }),
  reconcileOnStartup: () => call<ReconcileReport>("reconcile_on_startup"),

  // 多窗口 / 托盘 / 快捷键
  saveWindowState: (
    label: string,
    monitorId: string,
    geometryJson: string,
    viewJson: string,
  ) =>
    call<WindowState>("save_window_state", {
      label,
      monitorId,
      geometryJson,
      viewJson,
    }),
  getWindowState: (label: string) => call<WindowState | null>("get_window_state", { label }),
  listWindowStates: () => call<WindowState[]>("list_window_states"),
  toggleQuickBar: () => call<boolean>("toggle_quick_bar"),
  hideQuickBar: () => call<void>("hide_quick_bar"),
  openNoteWindow: (noteId: string, alwaysOnTop?: boolean) =>
    call<string>("open_note_window", { noteId, alwaysOnTop }),
  setWindowAlwaysOnTop: (label: string, onTop: boolean) =>
    call<boolean>("set_window_always_on_top", { label, onTop }),
  restoreWindowsToPrimary: () => call<RestoredWindow[]>("restore_windows_to_primary"),
  getShortcutStatus: () => call<ShortcutStatus>("get_shortcut_status"),
  dockReportActivity: (input: DockActivityInput) =>
    call<DockGuardSnapshot>("dock_report_activity", { input }),
  getAutostartStatus: () => call<AutostartStatus>("get_autostart_status"),
  setAutostart: (operationId: string, enabled: boolean) =>
    call<AutostartStatus>("set_autostart", { operationId, enabled }),
  quickBarTransformStart: (mode: "move" | "resize", direction: string) =>
    call<void>("quick_bar_transform_start", { mode, direction }),
  setQuickBarAutoHeight: (enabled: boolean) =>
    call<boolean>("set_quick_bar_auto_height", { enabled }),
  // WP-06：主面板右侧停靠 / 缩边拉手 / 隐藏到托盘
  hideMainDock: () => call<void>("hide_main_dock"),
  dockCollapseRight: () => call<void>("dock_collapse_right"),
  dockExpandRight: () => call<void>("dock_expand_right"),
  toggleDockCollapsed: () => call<boolean>("toggle_dock_collapsed"),
  getDockCollapsed: () => call<boolean>("get_dock_collapsed"),

  // 个人助手（WP-04）：配置 / 凭据 / 连接测试 / 范围预览 / 四项能力 / 取消 / 分拣采纳 / 暂停恢复
  getAiConfigStatus: () => call<AiConfigStatus>("get_ai_config_status"),
  saveAiConfig: (
    operationId: string,
    provider: string,
    baseUrl: string,
    model: string,
    apiKey?: string,
  ) =>
    call<AiConfigStatus>("save_ai_config", {
      operationId,
      provider,
      baseUrl,
      model,
      apiKey: apiKey && apiKey.length > 0 ? apiKey : null,
    }),
  clearAiKey: (operationId: string) => call<AiConfigStatus>("clear_ai_key", { operationId }),
  verifyAiConnection: (baseUrl?: string, model?: string, apiKey?: string) =>
    call<VerifyConnectionResult>("verify_ai_connection", {
      baseUrl: baseUrl && baseUrl.trim().length > 0 ? baseUrl.trim() : null,
      model: model && model.trim().length > 0 ? model.trim() : null,
      apiKey: apiKey && apiKey.trim().length > 0 ? apiKey.trim() : null,
    }),
  listAiModels: (baseUrl?: string, apiKey?: string) =>
    call<AiModelsResult>("list_ai_models", {
      baseUrl: baseUrl && baseUrl.trim().length > 0 ? baseUrl.trim() : null,
      apiKey: apiKey && apiKey.trim().length > 0 ? apiKey.trim() : null,
    }),
  previewOutboundScope: (input: AgentTaskInput) =>
    call<OutboundPreview>("preview_outbound_scope", { input }),
  agentTriage: (input: AgentTaskInput) => call<AgentResult>("agent_triage", { input }),
  agentRecall: (input: AgentTaskInput) => call<AgentResult>("agent_recall", { input }),
  agentPrep: (input: AgentTaskInput) => call<AgentResult>("agent_prep", { input }),
  agentPolish: (input: AgentTaskInput) => call<AgentResult>("agent_polish", { input }),
  agentRunCommand: (input: AgentTaskInput) => call<AgentResult>("agent_run_command", { input }),
  cancelAgentRequest: (requestId: string) =>
    call<boolean>("cancel_agent_request", { requestId }),
  adoptTriageCandidates: (
    operationId: string,
    proposalId: string,
    baseVersion: number,
    selectedIndices: number[],
  ) =>
    call<AdoptTriageResult>("adopt_triage_candidates", {
      operationId,
      proposalId,
      baseVersion,
      selectedIndices,
    }),
  getAssistantPauses: () => call<SuggestionPause[]>("get_assistant_pauses"),
  resumeAssistantSuggestions: (kind?: string) =>
    call<SuggestionPause[]>("resume_assistant_suggestions", { kind: kind ?? null }),
  // 第一阶段：临时多轮对话、本地受限工具、待确认写入提案
  agentChat: (input: AssistantChatInput) => call<AssistantChatResult>("agent_chat", { input }),
  confirmAssistantAction: (
    operationId: string,
    actionId: string,
    baseVersion: number,
    edits?: AssistantActionEdits,
  ) =>
    call<AssistantActionConfirmResult>("confirm_assistant_action", {
      operationId,
      actionId,
      baseVersion,
      edits: edits ?? null,
    }),
  cancelAssistantAction: (operationId: string, actionId: string) =>
    call<boolean>("cancel_assistant_action", { operationId, actionId }),
  refreshAssistantAction: (actionId: string, edits?: AssistantActionEdits) =>
    call<AssistantActionView>("refresh_assistant_action", {
      actionId,
      edits: edits ?? null,
    }),

  // WP-05 收尾：提醒处置/检查与快捷浮窗自适应高度
  snoozeReminder: (operationId: string, itemId: string, baseVersion: number, minutes: number) =>
    call<Item>("snooze_reminder", { operationId, itemId, baseVersion, minutes }),
  checkDueReminders: () => call<DueReminder[]>("check_due_reminders"),
  resizeQuickBar: (height: number) => call<number>("resize_quick_bar", { height }),

  // A.1：独立提醒窗全链路、统一版本、推荐宽度与短音效
  getAppVersion: () => call<AppVersionInfo>("get_app_version"),
  reminderPending: () => call<ReminderView[]>("reminder_pending"),
  reminderActive: (keys: string[]) => call<ReminderView[]>("reminder_active", { keys }),
  reminderUnhandled: () => call<ReminderView[]>("reminder_unhandled"),
  reminderAckDisplay: (keys: string[]) =>
    call<ReminderView[]>("reminder_ack_display", { keys }),
  reminderResolve: (key: string, resolution: ReminderResolution) =>
    call<boolean>("reminder_resolve", { key, resolution }),
  reminderLocate: (key: string) => call<boolean>("reminder_locate", { key }),
  reminderHide: () => call<void>("reminder_hide"),
  reminderSetExpanded: (expanded: boolean) =>
    call<{ x: number; y: number; width: number; height: number }>("reminder_set_expanded", {
      expanded,
    }),
  playReminderSound: () => call<boolean>("play_reminder_sound"),
  playCompletionSound: () => call<boolean>("play_completion_sound"),
  resetDockWidth: () => call<number>("reset_dock_width"),
  resetDockHandlePosition: () => call<void>("reset_dock_handle_position"),
};

export type StellaJotApi = typeof tauriApi;

// ---------------------------------------------------------------- 运行时注入（Vitest / 预览）

let activeApi: StellaJotApi = tauriApi;

type EventHandler<T> = (payload: T) => void;
type EventSubscriber = <T>(event: DomainEventName, handler: EventHandler<T>) => Promise<UnlistenFn>;

function tauriSubscriber<T>(event: DomainEventName, handler: EventHandler<T>): Promise<UnlistenFn> {
  return listen<T>(event, (e) => handler(e.payload));
}

let activeSubscriber: EventSubscriber = tauriSubscriber;

/**
 * 在非 Tauri 测试环境注入自定义 API 实现（可只覆盖需要的命令，其余保留真实实现）。
 * 仅供测试/浏览器预览使用；生产渲染进程始终使用 `tauriApi`。
 */
export function setRuntimeApi(overrides: Partial<StellaJotApi> | null): void {
  activeApi = overrides ? { ...tauriApi, ...overrides } : tauriApi;
}

/** 注入领域事件订阅器（测试中可捕获事件处理器并手动触发）。 */
export function setEventSubscriber(subscriber: EventSubscriber | null): void {
  activeSubscriber = subscriber ?? tauriSubscriber;
}

/** 还原为真实 Tauri IPC 与事件订阅。 */
export function resetRuntime(): void {
  activeApi = tauriApi;
  activeSubscriber = tauriSubscriber;
}

/**
 * 组件统一使用的动态 IPC 门面：所有调用转发给当前注入的实现。
 * `StellaJotApi` 类型保证与 Rust `generate_handler!` 一一对应。
 */
export const api: StellaJotApi = new Proxy({} as StellaJotApi, {
  get(_target, property: string) {
    return (...args: unknown[]) => {
      const method = (activeApi as Record<string, (...input: unknown[]) => unknown>)[property];
      if (typeof method !== "function") {
        return Promise.reject(new Error(`未知 IPC 方法：${property}`));
      }
      return method(...args);
    };
  },
});

export const events = {
  onNoteChanged: (handler: EventHandler<ChangeEvent>) =>
    activeSubscriber("note:changed", handler),
  onItemChanged: (handler: EventHandler<ChangeEvent>) =>
    activeSubscriber("item:changed", handler),
  onOcrDone: (handler: EventHandler<ChangeEvent>) => activeSubscriber("ocr:done", handler),
  onProposalChanged: (handler: EventHandler<ChangeEvent>) =>
    activeSubscriber("proposal:changed", handler),
  onPolicyChanged: (handler: EventHandler<ChangeEvent>) =>
    activeSubscriber("policy:changed", handler),
  onReminderDue: (handler: EventHandler<DueReminder[]>) =>
    activeSubscriber<DueReminder[]>("reminder:due", handler),
  onReminderChanged: (handler: EventHandler<unknown>) =>
    activeSubscriber<unknown>("reminder:changed", handler),
  onReminderShow: (handler: EventHandler<ReminderView[]>) =>
    activeSubscriber<ReminderView[]>("reminder:show", handler),
  onReminderLocate: (handler: EventHandler<ReminderLocatePayload>) =>
    activeSubscriber<ReminderLocatePayload>("reminder:locate", handler),
  onDockCollapsed: (handler: EventHandler<boolean>) =>
    activeSubscriber<boolean>("dock:collapsed", handler),
  onDockCollapsePrepare: (handler: EventHandler<DockCollapseRequest>) =>
    activeSubscriber<DockCollapseRequest>("dock:collapse-prepare", handler),
  onDockCollapseCancelled: (handler: EventHandler<DockCollapseRequest>) =>
    activeSubscriber<DockCollapseRequest>("dock:collapse-cancelled", handler),
};
