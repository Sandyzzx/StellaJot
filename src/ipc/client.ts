import type { UnlistenFn } from "@tauri-apps/api/event";
import { invokePlatform, subscribePlatformEvent } from "../platform/bridge";
import type {
  AddAttachmentInput,
  ApiErrorShape,
  AppVersionInfo,
  Attachment,
  AttachmentOwnerInput,
  AttachmentPreview,
  AutostartStatus,
  BackupEntry,
  BackupInspection,
  BackupReport,
  Bootstrap,
  ChangeEvent,
  CreateItemInput,
  CreateNoteInput,
  DockActivityInput,
  DockCollapseRequest,
  DockEdge,
  DockDeferKind,
  DockGuardSnapshot,
  DomainEventName,
  Draft,
  DueReminder,
  ExportReport,
  ExternalContentRevision,
  InPlaceRestoreReport,
  Item,
  ItemFilter,
  ItemPatch,
  Job,
  CreatedMcpClient,
  McpAuditEntry,
  McpScope,
  McpStatus,
  McpWriteDecisionResult,
  McpWriteRequest,
  UpdateMcpClientResult,
  MemoryClustersResponse,
  MemoryPackMirror,
  MemoryStatus,
  Note,
  NoteHandoffAckPayload,
  NoteHandoffPayload,
  NotePatch,
  NoteSourceLink,
  NoteSourceRef,
  OfflinePackId,
  OfflinePackStatus,
  PackDownloadProgressEvent,
  PackDownloadSource,
  QuickBarScreenshotPayload,
  RelatedRecord,
  RelatedRecordsResponse,
  OcrApplyOutcome,
  OcrHealth,
  OcrJobOutcome,
  ParseResult,
  PrivateAttachmentInfo,
  PrivateAttachmentPreview,
  PrivateDraft,
  PrivateNote,
  PurgeReport,
  ReconcileReport,
  RecurringDeleteResult,
  RecurringSeriesPreview,
  ReminderLocatePayload,
  ReminderResolution,
  ReminderView,
  SaveDraftInput,
  VaultAttachmentChangedPayload,
  VaultInitResult,
  VaultQuickAttachmentInput,
  VaultQuickWriteResult,
  VaultStatus,
  SearchQuery,
  SearchResponse,
  SettingEntry,
  ShortcutStatus,
  TagBatchResult,
  TagSummary,
  TodayView,
  MarkedDay,
  TrashEntry,
  TrashKind,
  TrashPage,
  TrashPurgePreview,
  UndoResult,
  UpdaterStatus,
  VoiceInputSource,
  VoiceLevelEvent,
  VoiceStatus,
  VoiceStopResult,
  VoiceTestResult,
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
    return await invokePlatform<T>(command, args);
  } catch (error) {
    throw IpcError.from(error);
  }
}

/**
 * Tauri IPC 客户端。命令名与 `src-tauri/src/lib.rs` 的 generate_handler! 一一对应。
 */
const tauriApi = {
  exportToday: (exportDir?: string) =>
    call<{path:string; count:number; skipped:number}>("export_today", { exportDir }),
  exportDay: (day: string, exportDir?: string) =>
    call<{path:string; count:number; skipped:number}>("export_day", { day, exportDir }),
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
  quickBarCollapseAck: (requestId: number, ok: boolean) =>
    call<boolean>("quick_bar_collapse_ack",{requestId,ok}),
  ocrScratch: (base64Data:string) => call<string>("ocr_scratch",{base64Data}),
  dataLocation: () => call<string>("data_location"),
  bootstrap: () => call<Bootstrap>("get_bootstrap"),

  // 便签
  createNote: (operationId: string, input: CreateNoteInput) =>
    call<Note>("create_note", { operationId, input }),
  getNote: (id: string) => call<Note>("get_note", { id }),
  listNotes: (limit = 50, offset = 0, includeLegacy = false) =>
    call<Note[]>("list_notes", { limit, offset, includeLegacy }),
  listLibraryNotes: (
    tag?: string | null,
    onlyPinned = false,
    limit = 100,
    offset = 0,
    kind?: "note" | "sticky" | "all",
    taggedOnly = false,
  ) =>
    call<Note[]>("list_library_notes", {
      tag: tag ?? null,
      onlyPinned,
      kind: kind ?? (onlyPinned ? "note" : "all"),
      taggedOnly,
      limit,
      offset,
    }),
  listTags: () => call<TagSummary[]>("list_tags"),
  listNoteSources: (noteId: string) =>
    call<NoteSourceRef[]>("list_note_sources", { noteId }),
  listDerivedNotes: (sourceNoteId?: string | null) =>
    call<NoteSourceLink[]>("list_derived_notes", { sourceNoteId: sourceNoteId ?? null }),
  draftNoteFromSelection: (operationId: string, sourceNoteIds: string[], title?: string | null) =>
    call<Note>("draft_note_from_selection", { operationId, sourceNoteIds, title: title ?? null }),
  reorderNotes: (operationId: string, orderedIds: string[]) =>
    call<Note[]>("reorder_notes", { operationId, orderedIds }),
  deleteTags: (operationId: string, tags: string[]) =>
    call<TagBatchResult>("delete_tags", { operationId, tags }),
  renameTag: (operationId: string, oldTag: string, newTag: string) =>
    call<TagBatchResult>("rename_tag", { operationId, oldTag, newTag }),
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
  readAttachmentPreview: (attachmentId: string, preferOriginal?: boolean) =>
    call<AttachmentPreview>("read_attachment_preview", {
      attachmentId,
      ...(preferOriginal !== undefined ? { preferOriginal } : {}),
    }),
  saveAttachmentAnnotation: (
    operationId: string,
    attachmentId: string,
    baseVersion: number,
    pngBase64: string,
    annotationsJson: string,
    hasRedaction: boolean,
  ) =>
    call<Attachment>("save_attachment_annotation", {
      operationId,
      attachmentId,
      baseVersion,
      pngBase64,
      annotationsJson,
      hasRedaction,
    }),
  clearAttachmentAnnotation: (
    operationId: string,
    attachmentId: string,
    baseVersion: number,
  ) =>
    call<Attachment>("clear_attachment_annotation", {
      operationId,
      attachmentId,
      baseVersion,
    }),
  setAttachmentOcrExternalBlocked: (
    operationId: string,
    attachmentId: string,
    baseVersion: number,
    blocked: boolean,
  ) =>
    call<Attachment>("set_attachment_ocr_external_blocked", {
      operationId,
      attachmentId,
      baseVersion,
      blocked,
    }),
  copyImageToClipboard: (pngBase64: string) =>
    call<boolean>("copy_image_to_clipboard", { pngBase64 }),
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

  // 本地记忆增强
  getMemoryStatus: () => call<MemoryStatus>("get_memory_status"),
  setMemoryEnabled: (operationId: string, enabled: boolean) =>
    call<MemoryStatus>("set_memory_enabled", { operationId, enabled }),
  importMemoryPack: (sourcePath: string) =>
    call<MemoryStatus>("import_memory_pack", { sourcePath }),
  downloadMemoryPack: (mirror?: MemoryPackMirror) =>
    call<MemoryStatus>("download_memory_pack", { mirror }),
  uninstallMemoryPack: (operationId: string) =>
    call<MemoryStatus>("uninstall_memory_pack", { operationId }),
  rebuildMemoryIndex: () => call<MemoryStatus>("rebuild_memory_index"),
  unloadMemoryModel: () => call<boolean>("unload_memory_model"),

  // 第三阶段：自然关联（查看回捞 / 停笔轻提示 / 主题脉络）
  getRelatedRecords: (sourceKind: string, sourceId: string, limit?: number) =>
    call<RelatedRecordsResponse>("get_related_records", {
      sourceKind,
      sourceId,
      limit: limit ?? null,
    }),
  getInputRelatedHints: (text: string, excludeNoteId?: string, limit?: number) =>
    call<RelatedRecord[]>("get_input_related_hints", {
      text,
      excludeNoteId: excludeNoteId ?? null,
      limit: limit ?? null,
    }),
  dismissRelatedRecord: (
    operationId: string,
    sourceKind: string,
    sourceId: string,
    targetKind: string,
    targetId: string,
  ) =>
    call<boolean>("dismiss_related_record", {
      operationId,
      sourceKind,
      sourceId,
      targetKind,
      targetId,
    }),
  restoreRelatedRecord: (
    operationId: string,
    sourceKind: string,
    sourceId: string,
    targetKind: string,
    targetId: string,
  ) =>
    call<boolean>("restore_related_record", {
      operationId,
      sourceKind,
      sourceId,
      targetKind,
      targetId,
    }),
  listMemoryClusters: (limit?: number) =>
    call<MemoryClustersResponse>("list_memory_clusters", { limit: limit ?? null }),
  updateMemoryCluster: (
    operationId: string,
    clusterKey: string,
    customTitle?: string,
    muted?: boolean,
  ) =>
    call<boolean>("update_memory_cluster", {
      operationId,
      clusterKey,
      customTitle: customTitle ?? null,
      muted: muted ?? null,
    }),

  // 撤销
  getBatchForOperation: (operationId: string) =>
    call<string | null>("get_batch_for_operation", { operationId }),
  undoBatch: (batchId: string) => call<UndoResult>("undo_batch", { batchId }),

  // 第四阶段：本地 MCP 外部接入（策略、客户端授权/撤权、写入提案审批与审计）
  getMcpStatus: () => call<McpStatus>("get_mcp_status"),
  setMcpPolicy: (
    operationId: string,
    enabled: boolean,
    readEnabled: boolean,
    writeEnabled: boolean,
    ackCloudDisclosure?: boolean,
  ) =>
    call<McpStatus>("set_mcp_policy", {
      operationId,
      enabled,
      readEnabled,
      writeEnabled,
      ackCloudDisclosure: ackCloudDisclosure ?? null,
    }),
  createMcpClient: (operationId: string, name: string, scope: McpScope) =>
    call<CreatedMcpClient>("create_mcp_client", { operationId, name, scope }),
  revokeMcpClient: (operationId: string, clientId: string) =>
    call<McpStatus>("revoke_mcp_client", { operationId, clientId }),
  restoreMcpClient: (operationId: string, clientId: string) =>
    call<McpStatus>("restore_mcp_client", { operationId, clientId }),
  updateMcpClient: (
    operationId: string,
    clientId: string,
    name: string,
    scope: McpScope,
    rotateToken = false,
  ) =>
    call<UpdateMcpClientResult>("update_mcp_client", {
      operationId,
      clientId,
      name,
      scope,
      rotateToken,
    }),
  deleteMcpClient: (operationId: string, clientId: string) =>
    call<McpStatus>("delete_mcp_client", { operationId, clientId }),
  getExternalContentRevision: () =>
    call<ExternalContentRevision>("get_external_content_revision"),
  listMcpWriteRequests: (status?: string, limit?: number) =>
    call<McpWriteRequest[]>("list_mcp_write_requests", {
      status: status ?? null,
      limit: limit ?? null,
    }),
  approveMcpWriteRequest: (operationId: string, requestId: string) =>
    call<McpWriteDecisionResult>("approve_mcp_write_request", { operationId, requestId }),
  rejectMcpWriteRequest: (operationId: string, requestId: string) =>
    call<McpWriteRequest>("reject_mcp_write_request", { operationId, requestId }),
  undoMcpWriteRequest: (requestId: string) =>
    call<UndoResult>("undo_mcp_write_request", { requestId }),
  listMcpAuditLog: (limit?: number) =>
    call<McpAuditEntry[]>("list_mcp_audit_log", { limit: limit ?? null }),

  // 回收站
  listTrash: (limit = 100) => call<TrashEntry[]>("list_trash", { limit }),
  listTrashPage: (limit = 100, cursor: string | null = null) =>
    call<TrashPage>("list_trash_page", { limit, cursor }),
  previewPurgeTrash: (purgeAll = false) =>
    call<TrashPurgePreview>("preview_purge_trash", { purgeAll }),
  restoreFromTrash: (operationId: string, targetKind: TrashKind, targetId: string) =>
    call<void>("restore_from_trash", { operationId, targetKind, targetId }),
  purgeTrashEntry: (
    operationId: string,
    targetKind: TrashKind,
    targetId: string,
    expectedDeletedAt: number,
  ) =>
    call<PurgeReport>("purge_trash_entry", {
      operationId,
      targetKind,
      targetId,
      expectedDeletedAt,
    }),
  purgeTrash: (operationId: string, purgeAll = false, confirmationDigest?: string) =>
    call<PurgeReport>("purge_trash", {
      operationId,
      purgeAll,
      confirmationDigest: confirmationDigest ?? null,
    }),

  // 设置
  getSettings: () => call<SettingEntry[]>("get_settings"),
  setSetting: (operationId: string, key: string, valueJson: string) =>
    call<SettingEntry>("set_setting", { operationId, key, valueJson }),

  // 备份 / 恢复 / 导出
  createBackup: (backupRoot?: string) =>
    call<BackupReport>("create_backup", { backupRoot }),
  listBackups: (backupRoot?: string) =>
    call<BackupEntry[]>("list_backups", { backupRoot }),
  inspectBackup: (backupPath: string) =>
    call<BackupInspection>("inspect_backup", { backupPath }),
  stageInPlaceRestore: (backupPath: string, restartNow = false) =>
    call<InPlaceRestoreReport>("stage_in_place_restore", { backupPath, restartNow }),
  pickBackupPath: (kind: "zip" = "zip") =>
    call<string | null>("pick_backup_path", { kind }),
  pickDirectory: (title?: string) =>
    call<string | null>("pick_directory", { title: title ?? null }),
  openInExplorer: (path: string) =>
    call<boolean>("open_in_explorer", { path }),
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
  openNoteWindow: (
    noteId: string,
    alwaysOnTop?: boolean,
    large?: boolean,
    handoffId?: string,
  ) =>
    call<string>("open_note_window", {
      noteId,
      alwaysOnTop,
      ...(large !== undefined ? { large } : {}),
      ...(handoffId !== undefined ? { handoffId } : {}),
    }),
  ackNoteHandoff: (
    noteId: string,
    handoffId: string,
    draftVersion: number | null,
    accepted: boolean,
    reason?: string | null,
  ) =>
    call<void>("ack_note_handoff", {
      noteId,
      handoffId,
      draftVersion,
      accepted,
      reason: reason ?? null,
    }),
  openAttachmentPreviewWindow: (attachmentId: string) =>
    call<string>("open_attachment_preview_window", { attachmentId }),
  setWindowAlwaysOnTop: (label: string, onTop: boolean) =>
    call<boolean>("set_window_always_on_top", { label, onTop }),
  getShortcutStatus: () => call<ShortcutStatus>("get_shortcut_status"),
  setShortcutRecording: (recording: boolean) =>
    call<boolean>("set_shortcut_recording", { recording }),
  setQuickBarShortcut: (operationId: string, accelerator: string) =>
    call<ShortcutStatus>("set_quick_bar_shortcut", { operationId, accelerator }),
  listMarkedDays: (fromDay: string, toDay: string) =>
    call<MarkedDay[]>("list_marked_days", { fromDay, toDay }),
  openExternalUrl: (url: string) => call<boolean>("open_external_url", { url }),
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
  dockToggleWide: () => call<boolean>("dock_toggle_wide"),
  getDockCollapsed: () => call<boolean>("get_dock_collapsed"),
  getDockEdge: () => call<DockEdge>("get_dock_edge"),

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
  resetDockHandlePosition: () => call<void>("reset_dock_handle_position"),

  // v0.2 P4：独立加密私密空间
  vaultStatus: () => call<VaultStatus>("vault_status"),
  vaultInit: (passphrase: string, idleTimeoutMin?: number) =>
    call<VaultInitResult>("vault_init", {
      passphrase,
      ...(idleTimeoutMin !== undefined ? { idleTimeoutMin } : {}),
    }),
  vaultUnlock: (secret: string, useRecoveryKey = false) =>
    call<VaultStatus>("vault_unlock", { secret, useRecoveryKey }),
  vaultLock: () => call<VaultStatus>("vault_lock"),
  vaultChangePassphrase: (
    currentSecret: string,
    useRecoveryKey: boolean,
    newPassphrase: string,
  ) =>
    call<VaultStatus>("vault_change_passphrase", {
      currentSecret,
      useRecoveryKey,
      newPassphrase,
    }),
  vaultRegenerateRecoveryKey: (currentPassphrase: string) =>
    call<VaultInitResult>("vault_regenerate_recovery_key", {
      currentPassphrase,
    }),
  vaultSetIdleTimeout: (minutes: number) =>
    call<VaultStatus>("vault_set_idle_timeout", { minutes }),
  vaultResetAndWipe: (expectedVaultId: string, expectedVaultVersion: number) =>
    call<VaultStatus>("vault_reset_and_wipe", {
      expectedVaultId,
      expectedVaultVersion,
    }),
  vaultListNotes: (query?: string | null, color?: string | null, includeTrash = false) =>
    call<PrivateNote[]>("vault_list_notes", {
      query: query ?? null,
      color: color ?? null,
      includeTrash,
    }),
  vaultCreateNote: (body: string, color?: string | null, draftOwnerKey?: string | null) =>
    call<PrivateNote>("vault_create_note", {
      body,
      color: color ?? null,
      draftOwnerKey: draftOwnerKey ?? null,
    }),
  vaultQuickCreateNote: (
    body: string,
    color?: string | null,
    attachments?: VaultQuickAttachmentInput[] | null,
  ) =>
    call<VaultQuickWriteResult>("vault_quick_create_note", {
      body,
      color: color ?? null,
      attachments: attachments && attachments.length > 0 ? attachments : null,
    }),
  vaultUpdateNote: (
    noteId: string,
    baseVersion: number,
    body: string,
    color?: string | null,
    draftOwnerKey?: string | null,
  ) =>
    call<PrivateNote>("vault_update_note", {
      noteId,
      baseVersion,
      body,
      color: color ?? null,
      draftOwnerKey: draftOwnerKey ?? null,
    }),
  vaultDeleteNote: (noteId: string, baseVersion: number) =>
    call<boolean>("vault_delete_note", { noteId, baseVersion }),
  vaultRestoreNote: (noteId: string) => call<boolean>("vault_restore_note", { noteId }),
  vaultPurgeTrash: () => call<number>("vault_purge_trash"),
  vaultSaveDraft: (
    ownerKey: string,
    body: string,
    color?: string | null,
    baseVersion?: number | null,
  ) =>
    call<PrivateDraft>("vault_save_draft", {
      ownerKey,
      body,
      color: color ?? null,
      ...(baseVersion !== undefined ? { baseVersion } : {}),
    }),
  vaultGetDraft: (ownerKey: string) =>
    call<PrivateDraft | null>("vault_get_draft", { ownerKey }),
  vaultDeleteDraft: (ownerKey: string) => call<boolean>("vault_delete_draft", { ownerKey }),
  vaultAddAttachmentBytes: (
    noteId: string | null,
    draftOwnerKey: string | null,
    fileName: string,
    base64Data: string,
  ) =>
    call<PrivateAttachmentInfo>("vault_add_attachment_bytes", {
      noteId,
      draftOwnerKey,
      fileName,
      base64Data,
    }),
  vaultReadAttachmentPreview: (attachmentId: string, preferOriginal?: boolean) =>
    call<PrivateAttachmentPreview>("vault_read_attachment_preview", {
      attachmentId,
      ...(preferOriginal !== undefined ? { preferOriginal } : {}),
    }),
  vaultOpenImagePreview: (attachmentId: string) =>
    call<string>("vault_open_image_preview", { attachmentId }),
  vaultSaveAttachmentAnnotation: (
    attachmentId: string,
    baseVersion: number,
    pngBase64: string,
    annotationsJson: string,
  ) =>
    call<PrivateAttachmentInfo>("vault_save_attachment_annotation", {
      attachmentId,
      baseVersion,
      pngBase64,
      annotationsJson,
    }),
  vaultClearAttachmentAnnotation: (attachmentId: string, baseVersion: number) =>
    call<PrivateAttachmentInfo>("vault_clear_attachment_annotation", {
      attachmentId,
      baseVersion,
    }),
  vaultDeleteAttachment: (attachmentId: string) =>
    call<boolean>("vault_delete_attachment", { attachmentId }),

  // v0.2.2：GitHub Releases 便携版自动更新
  updaterGetStatus: () => call<UpdaterStatus>("updater_get_status"),
  updaterCheck: () => call<UpdaterStatus>("updater_check"),
  updaterDownload: () => call<UpdaterStatus>("updater_download"),
  updaterCancelDownload: () => call<UpdaterStatus>("updater_cancel_download"),
  updaterApplyAndRestart: () => call<UpdaterStatus>("updater_apply_and_restart"),

  // v0.3.0：重复提醒系列操作
  skipRecurringOccurrence: (
    operationId: string,
    id: string,
    baseVersion: number,
    expectedOccurrenceKey?: string | null,
  ) =>
    call<Item>("skip_recurring_occurrence", {
      operationId,
      id,
      baseVersion,
      expectedOccurrenceKey: expectedOccurrenceKey ?? null,
    }),
  stopRecurringSeries: (
    operationId: string,
    id: string,
    baseVersion: number,
    expectedOccurrenceKey?: string | null,
  ) =>
    call<Item>("stop_recurring_series", {
      operationId,
      id,
      baseVersion,
      expectedOccurrenceKey: expectedOccurrenceKey ?? null,
    }),
  previewRecurringSeries: (itemId: string) =>
    call<RecurringSeriesPreview>("preview_recurring_series", { itemId }),
  deleteRecurringItem: (
    operationId: string,
    id: string,
    baseVersion: number,
    scope: "occurrence" | "series",
    expectedOccurrenceKey?: string | null,
  ) =>
    call<RecurringDeleteResult>("delete_recurring_item", {
      operationId,
      id,
      baseVersion,
      scope,
      expectedOccurrenceKey: expectedOccurrenceKey ?? null,
    }),

  // v0.5.0：本地语音输入、120 分钟长录音、128 MiB 音频导入与离线转文字
  voiceGetStatus: () => call<VoiceStatus>("voice_get_status"),
  voiceStartRecording: (mode: "quick" | "long" = "long", isPrivate = false) =>
    call<VoiceStatus>("voice_start_recording", { mode, isPrivate }),
  voicePauseRecording: () => call<VoiceStatus>("voice_pause_recording"),
  voiceResumeRecording: () => call<VoiceStatus>("voice_resume_recording"),
  voiceStopRecording: (
    operationId: string,
    owner?: AttachmentOwnerInput | null,
    saveAudio = true,
  ) =>
    call<VoiceStopResult>("voice_stop_recording", {
      operationId,
      owner: owner ?? null,
      saveAudio,
    }),
  voiceCancelRecording: () => call<VoiceStatus>("voice_cancel_recording"),
  voiceStartTest: (inputSource?: VoiceInputSource) =>
    call<VoiceStatus>("voice_start_test", { inputSource: inputSource ?? null }),
  voiceStopTest: () => call<VoiceTestResult>("voice_stop_test"),
  voiceImportAudioFile: (
    operationId: string,
    owner: AttachmentOwnerInput,
    filePath?: string | null,
  ) =>
    call<Attachment | null>("voice_import_audio_file", {
      operationId,
      owner,
      filePath: filePath ?? null,
    }),
  voiceTranscribeAttachment: (attachmentId: string) =>
    call<Attachment>("voice_transcribe_attachment", { attachmentId }),
  voiceImportPackDir: (sourceDir?: string | null) =>
    call<VoiceStatus>("voice_import_pack_dir", { sourceDir: sourceDir ?? null }),
  voiceUninstallPack: () => call<VoiceStatus>("voice_uninstall_pack"),

  // v0.5.0：离线引擎包统一管理（OCR / BGE 记忆 / SenseVoice 语音，更新站点/镜像站点/源分发站点手动下载、取消与选目录）
  packsGetStatus: () => call<OfflinePackStatus[]>("packs_get_status"),
  packsDownload: (packId: OfflinePackId, source: PackDownloadSource) =>
    call<OfflinePackStatus[]>("packs_download", { packId, source }),
  packsCancelDownload: () => call<boolean>("packs_cancel_download"),
  packsSelectDir: (packId: OfflinePackId, sourceDir?: string | null) =>
    call<OfflinePackStatus[]>("packs_select_dir", { packId, sourceDir: sourceDir ?? null }),
  packsSetEnabled: (packId: OfflinePackId, enabled: boolean) =>
    call<OfflinePackStatus[]>("packs_set_enabled", { packId, enabled }),
  packsRemove: (packId: OfflinePackId) =>
    call<OfflinePackStatus[]>("packs_remove", { packId }),
};

export type StellaJotApi = typeof tauriApi;

// ---------------------------------------------------------------- 运行时注入（Vitest / 预览）

let activeApi: StellaJotApi = tauriApi;

type EventHandler<T> = (payload: T) => void;
type EventSubscriber = <T>(event: DomainEventName, handler: EventHandler<T>) => Promise<UnlistenFn>;

function tauriSubscriber<T>(event: DomainEventName, handler: EventHandler<T>): Promise<UnlistenFn> {
  return subscribePlatformEvent<T>(event, handler);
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
  onDraftChanged: (handler: EventHandler<unknown>) =>
    activeSubscriber<unknown>("draft:changed", handler),
  onItemChanged: (handler: EventHandler<ChangeEvent>) =>
    activeSubscriber("item:changed", handler),
  onOcrDone: (handler: EventHandler<ChangeEvent>) => activeSubscriber("ocr:done", handler),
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
  onDockEdge: (handler: EventHandler<DockEdge>) =>
    activeSubscriber<DockEdge>("dock:edge", handler),
  onDockCollapsed: (handler: EventHandler<boolean>) =>
    activeSubscriber<boolean>("dock:collapsed", handler),
  onDockCollapsePrepare: (handler: EventHandler<DockCollapseRequest>) =>
    activeSubscriber<DockCollapseRequest>("dock:collapse-prepare", handler),
  onDockCollapseCancelled: (handler: EventHandler<DockCollapseRequest>) =>
    activeSubscriber<DockCollapseRequest>("dock:collapse-cancelled", handler),
  onQuickBarCollapsePrepare: (handler: EventHandler<DockCollapseRequest>) =>
    activeSubscriber<DockCollapseRequest>("quickbar:collapse-prepare", handler),
  onQuickBarCollapseCancelled: (handler: EventHandler<DockCollapseRequest>) =>
    activeSubscriber<DockCollapseRequest>("quickbar:collapse-cancelled", handler),
  onQuickBarVisibility: (handler: EventHandler<boolean>) =>
    activeSubscriber<boolean>("quickbar:visibility", handler),
  onQuickBarFocusInput: (handler: EventHandler<unknown>) =>
    activeSubscriber<unknown>("quickbar:focus-input", handler),
  onQuickBarScreenshot: (handler: EventHandler<QuickBarScreenshotPayload>) =>
    activeSubscriber<QuickBarScreenshotPayload>("quickbar:screenshot", handler),
  onQuickBarScreenshotError: (handler: EventHandler<{ message: string }>) =>
    activeSubscriber<{ message: string }>("quickbar:screenshot-error", handler),
  onImagePreviewOpen: (handler: EventHandler<string>) =>
    activeSubscriber<string>("image-preview:open", handler),
  onNoteHandoff: (handler: EventHandler<NoteHandoffPayload>) =>
    activeSubscriber<NoteHandoffPayload>("note:handoff", handler),
  onNoteHandoffAck: (handler: EventHandler<NoteHandoffAckPayload>) =>
    activeSubscriber<NoteHandoffAckPayload>("note:handoff-ack", handler),
  onVaultLocked: (handler: EventHandler<unknown>) =>
    activeSubscriber<unknown>("vault:locked", handler),
  onVaultChanged: (handler: EventHandler<unknown>) =>
    activeSubscriber<unknown>("vault:changed", handler),
  onVaultAttachmentChanged: (handler: EventHandler<VaultAttachmentChangedPayload>) =>
    activeSubscriber<VaultAttachmentChangedPayload>("vault:attachment-changed", handler),
  onExternalDbChanged: (handler: EventHandler<ExternalContentRevision>) =>
    activeSubscriber<ExternalContentRevision>("external:db-changed", handler),
  onUpdaterStatus: (handler: EventHandler<UpdaterStatus>) =>
    activeSubscriber<UpdaterStatus>("updater:status", handler),
  onVoiceLevel: (handler: EventHandler<VoiceLevelEvent>) =>
    activeSubscriber<VoiceLevelEvent>("voice:level", handler),
  onPackProgress: (handler: EventHandler<PackDownloadProgressEvent>) =>
    activeSubscriber<PackDownloadProgressEvent>("packs:progress", handler),
  onSettingsChanged: (handler: EventHandler<unknown>) =>
    activeSubscriber<unknown>("settings:changed", handler),
};
