/**
 * 星便签 IPC 类型契约（与 src-tauri/src/storage/models.rs 严格对齐）。
 *
 * 约定：
 * - Rust 侧结构体统一 `#[serde(rename_all = "camelCase")]`，Option 序列化为 null。
 * - 时间戳均为 UTC 毫秒；日期均为本地日历 `YYYY-MM-DD`。
 * - 所有写操作必须携带 operationId，用于整次请求幂等去重。
 */

export type ItemKind = "todo" | "event";
export type ItemStatus = "open" | "done" | "archived";
export type OcrStatus =
  | "queued"
  | "running"
  | "done"
  | "empty"
  | "failed"
  | "cancelled"
  | "skipped";
export type JobKind = "ocr" | "agent";
export type JobState =
  | "queued"
  | "running"
  | "done"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "invalidated";
export type TrashKind = "note" | "item" | "attachment";

export type ErrorCode =
  | "STORAGE_ERROR"
  | "NOT_FOUND"
  | "VALIDATION_ERROR"
  | "VERSION_CONFLICT"
  | "UNDO_CONFLICT"
  | "POLICY_DENIED"
  | "OCR_UNAVAILABLE"
  | "OCR_PROTOCOL_ERROR"
  | "OCR_TIMEOUT"
  | "OCR_FAILED"
  | "BACKUP_ERROR"
  | "RESTORE_ERROR"
  | "EXPORT_ERROR"
  | "INTERNAL_ERROR"
  // 第一阶段：旧助手凭据清理
  | "CREDENTIAL_ERROR"
  // 第四阶段：本地 MCP 外部接入
  | "MCP_DISABLED"
  | "MCP_UNAUTHORIZED"
  | "MCP_REVOKED"
  | "MCP_WRITE_NOT_AUTHORIZED";

export interface ApiErrorShape {
  code: ErrorCode | string;
  message: string;
  currentVersion: number | null;
  details: unknown | null;
}

export interface TagSummary {
  tag: string;
  count: number;
  latestUpdatedAt?: number;
}

export interface TagBatchResult {
  updatedNotes: number;
  affectedTags: string[];
}

export interface NoteSourceRef {
  id: string;
  title: string;
  snippet: string;
  day: string | null;
  pinnedToLibrary: boolean;
  createdAt: number;
  updatedAt: number;
  linkedAt: number;
}

export interface NoteSourceLink {
  noteId: string;
  noteTitle: string;
  sourceNoteId: string;
  createdAt: number;
}

export interface Note {
  completedAt?: number | null;
  legacyResident?: boolean;
  legacyResidentAt?: number | null;
  legacyTitle?: string | null;
  coverId?: string | null;
  pinnedToLibrary?: boolean;
  tags?: string[];
  sortOrder?: number | null;
  id: string;
  title: string;
  body: string;
  day: string | null;
  color: string;
  localOnly: boolean;
  searchable: boolean;
  version: number;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

export type RepeatFreq = "daily" | "weekdays" | "weekly" | "monthly";
export type RepeatBasis = "schedule" | "completion";

export interface RepeatRule {
  freq: RepeatFreq;
  /** 重复间隔（默认 1，如 3 表示每 3 天 / 每 3 周 / 每 3 个月；1..=99） */
  interval?: number;
  /** 重复计算基准：schedule（按原定计划日）或 completion（按完成日顺延） */
  basis?: RepeatBasis | null;
  byWeekday?: number[];
  byMonthday?: number | null;
  localTime: string;
  tz: string;
  planDayOffset?: number;
  dueOffsetMin?: number | null;
  dueDayOffset?: number | null;
}

export interface RecurringSeriesPreview {
  seriesId: string;
  activeCount: number;
  historyCount: number;
}

export interface RecurringDeleteResult {
  deletedCount: number;
  nextItem: Item | null;
}

export interface Item {
  id: string;
  noteId: string | null;
  kind: ItemKind;
  title: string;
  originalDay: string | null;
  planDay: string | null;
  startsAt: number | null;
  endsAt: number | null;
  dueDay: string | null;
  dueAt: number | null;
  remindAt: number | null;
  /** 相对截止时间的提醒偏移分钟（0=准时，-10=提前 10 分钟）；null 表示自定义绝对时间或无提醒。 */
  remindOffsetMin?: number | null;
  tz: string;
  status: ItemStatus;
  completedAt: number | null;
  manualDefers: number;
  seriesId: string | null;
  occurrenceKey: string | null;
  repeatRule?: RepeatRule | null;
  previousMissed?: boolean;
  /** 强提醒：独立弹窗常驻直到用户主动处理（完成/推迟/关闭） */
  urgent?: boolean;
  localOnly: boolean;
  searchable: boolean;
  version: number;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

export interface Draft {
  id: string;
  ownerKey: string;
  body: string;
  contextJson: string;
  localOnly: boolean;
  version: number;
  updatedAt: number;
}

export interface OcrLine {
  text: string;
  score: number;
  box: [number, number][];
}

export interface Attachment {
  id: string;
  noteId: string | null;
  draftId: string | null;
  relPath: string;
  digest: string;
  ocrStatus: OcrStatus;
  ocrRaw: string | null;
  ocrEdited: string | null;
  linesJson: string | null;
  modelVersion: string | null;
  version: number;
  createdAt: number;
  deletedAt: number | null;
  annotatedRelPath?: string | null;
  annotationsJson?: string | null;
  annotationDigest?: string | null;
  ocrExternalBlocked?: boolean;
  mediaKind?: "image" | "audio";
  durationMs?: number | null;
}

export interface Job {
  id: string;
  kind: JobKind;
  triggerKind: string;
  scopeJson: string;
  policyVersion: number;
  dedupKey: string;
  state: JobState;
  attempts: number;
  errorCode: string | null;
  updatedAt: number;
}

export interface HistoryEntry {
  operationId: string;
  batchId: string;
  actor: string;
  targetKind: string;
  targetId: string;
  beforeVersion: number | null;
  afterVersion: number | null;
  deltaJson: string;
  createdAt: number;
}

export interface SettingEntry {
  key: string;
  valueJson: string;
}

export interface CreateNoteInput {
  title?: string;
  body?: string;
  day?: string | null;
  color?: string;
  pinnedToLibrary?: boolean;
  tags?: string[];
  sortOrder?: number | null;
  localOnly?: boolean;
  searchable?: boolean;
}

export interface NotePatch {
  done?: boolean;
  title?: string | null;
  body?: string | null;
  day?: string | null;
  clearDay?: boolean;
  color?: string | null;
  pinnedToLibrary?: boolean | null;
  tags?: string[] | null;
  localOnly?: boolean | null;
  searchable?: boolean | null;
}

export interface CreateItemInput {
  noteId?: string | null;
  kind: ItemKind;
  title: string;
  originalDay?: string | null;
  planDay?: string | null;
  startsAt?: number | null;
  endsAt?: number | null;
  dueDay?: string | null;
  dueAt?: number | null;
  remindAt?: number | null;
  remindOffsetMin?: number | null;
  repeatRule?: RepeatRule | null;
  urgent?: boolean;
  tz?: string;
  localOnly?: boolean;
  searchable?: boolean;
}

export interface ItemPatch {
  title?: string | null;
  planDay?: string | null;
  startsAt?: number | null;
  endsAt?: number | null;
  dueDay?: string | null;
  dueAt?: number | null;
  remindAt?: number | null;
  clearRemindAt?: boolean;
  remindOffsetMin?: number | null;
  clearRemindOffset?: boolean;
  repeatRule?: RepeatRule | null;
  clearRepeat?: boolean;
  urgent?: boolean | null;
  status?: ItemStatus | null;
  localOnly?: boolean | null;
  searchable?: boolean | null;
}

export interface ItemFilter {
  noteId?: string | null;
  status?: ItemStatus | null;
  kind?: ItemKind | null;
  planDay?: string | null;
  dueDay?: string | null;
  includeDeleted?: boolean;
  limit?: number;
  offset?: number;
}

export interface SaveDraftInput {
  ownerKey: string;
  body: string;
  contextJson?: string;
  localOnly?: boolean;
  baseVersion?: number | null;
}

export interface AttachmentOwnerInput {
  draftId?: string | null;
  noteId?: string | null;
}

export interface AddAttachmentInput {
  owner: AttachmentOwnerInput;
  sourcePath: string;
  operationId: string;
}

export interface SearchQuery {
  text: string;
  sourceKinds?: string[] | null;
  dateFrom?: string | null;
  dateTo?: string | null;
  limit?: number;
}

export type SearchMatchKind = "exact" | "keyword" | "hybrid" | "semantic";
export type SearchMode = "lexical" | "hybrid";

export interface SearchHit {
  sourceKind: string;
  sourceId: string;
  title: string;
  snippet: string;
  date: string | null;
  score: number;
  sourceVersion: number;
  exact: boolean;
  /** 命中依据：精确 / 关键词 / 混合 / 语义（旧后端缺省时按 exact 回退）。 */
  matchKind?: SearchMatchKind | string;
  /** 语义相似度（仅语义/混合命中或精确命中也过阈值时提供）。 */
  semanticScore?: number | null;
  /** 命中段落在原文本中的 UTF-8 字节区间（可选）。 */
  matchStartByte?: number;
  matchEndByte?: number;
  /** 命中段落在原文本中的 UTF-16 区间（供前端选区定位，可选）。 */
  matchStartUtf16?: number;
  matchEndUtf16?: number;
}

export interface SearchResponse {
  query: string;
  normalizedTerms: string[];
  hits: SearchHit[];
  elapsedMs: number;
  /** 检索模式：hybrid 混合检索 / lexical 关键词检索（旧后端缺省按 lexical）。 */
  mode?: SearchMode | string;
}

export interface TodayItem {
  item: Item;
  isCarryover: boolean;
  originalPlanDay: string | null;
  overdueDays: number;
}

export interface TodayView {
  today: string;
  nowMs: number;
  tz: string;
  rolloverHour: number;
  carryOverEnabled: boolean;
  isAfterRollover: boolean;
  events: TodayItem[];
  planned: TodayItem[];
  dueToday: TodayItem[];
  prep: TodayItem[];
  pastIncomplete: TodayItem[];
  completedToday: TodayItem[];
}

export interface ParsedCandidate {
  kind: ItemKind | null;
  day: string | null;
  time: string | null;
  startsAt: number | null;
  dueAt: number | null;
  remindAt: number | null;
  isAmbiguous: boolean;
  matchedText: string;
  reason: string;
  raw: string;
}

export interface ParseResult {
  input: string;
  normalizedText: string;
  hasExplicitDate: boolean;
  hasExplicitTime: boolean;
  candidates: ParsedCandidate[];
}

export interface UndoTarget {
  targetKind: string;
  targetId: string;
  version: number;
}

export interface UndoResult {
  sourceBatchId: string;
  undoBatchId: string;
  restored: UndoTarget[];
}

export interface MarkedDay {
  day: string;
  hasContent: boolean;
  hasOpenTodo: boolean;
}

export interface TrashEntry {
  targetKind: TrashKind;
  id: string;
  title: string;
  pinnedToLibrary?: boolean;
  deletedAt: number;
  expiresAt: number;
}

export interface TrashPage {
  entries: TrashEntry[];
  total: number;
  nextCursor: string | null;
  listVersion: string;
}

export interface TrashPurgePreview {
  purgeAll: boolean;
  notes: number;
  items: number;
  attachments: number;
  total: number;
  protectedNotes: number;
  protectedItems: number;
  protectedAttachments: number;
  confirmationDigest: string;
}

export interface PurgeReport {
  notes: number;
  items: number;
  attachments: number;
  filesRemoved: number;
  protectedNotes?: number;
  protectedItems?: number;
  protectedAttachments?: number;
  filesPendingCleanup?: number;
}

export interface BackupReport {
  backupDir: string;
  createdAt: number;
  schemaVersion: number;
  attachmentCount: number;
  totalBytes: number;
  retained: number;
  format?: string;
  fileName?: string;
}

export interface BackupEntry {
  backupDir: string;
  createdAt: number;
  schemaVersion: number;
  attachmentCount: number;
  noteCount: number;
  itemCount: number;
  totalBytes: number;
  format?: string;
  fileName?: string;
}

export interface BackupInspection {
  path: string;
  format: string;
  createdAt: number;
  appVersion: string;
  schemaVersion: number;
  noteCount: number;
  itemCount: number;
  attachmentCount: number;
  totalBytes: number;
}

export interface InPlaceRestoreReport {
  restoredFrom: string;
  stagedDir: string;
  schemaVersion: number;
  attachmentCount: number;
  format: string;
  restartRequired: boolean;
}

export interface AttachmentPreview {
  mimeType: string;
  dataUrl: string;
  relPath: string;
  version?: number;
  hasAnnotation?: boolean;
  annotationsJson?: string | null;
  ocrExternalBlocked?: boolean;
  hasOcrText?: boolean;
  noteId?: string | null;
  ocrInsertedInNote?: boolean;
  mediaKind?: "image" | "audio";
  durationMs?: number | null;
}

export interface WindowState {
  label: string;
  monitorId: string;
  geometryJson: string;
  viewJson: string;
  updatedAt: number;
}

export interface WindowGeometry {
  monitorId: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ClampedGeometry extends WindowGeometry {
  adjusted: boolean;
}

export interface RestoredWindow {
  label: string;
  geometry: ClampedGeometry;
}

export interface DockActivityInput {
  activity?: boolean;
  editing?: boolean;
  composing?: boolean;
  dragging?: boolean;
  menuOpen?: boolean;
  blocking?: boolean;
  hasContent?: boolean;
}

export interface DockGuardSnapshot {
  lastActivityMs: number;
  interacted: boolean;
  editing: boolean;
  composing: boolean;
  dragging: boolean;
  menuOpen: boolean;
  blocking: boolean;
  hasContent: boolean;
  deferred?: boolean;
  activeDefers?: number;
}

/** 只有真实临时操作会推迟离开收边；普通编辑/菜单/设置页不阻止离开。 */
export type DockDeferKind = "composing" | "file_dialog" | "screenshot" | "dragging";

export interface DockCollapseRequest {
  requestId: number;
}

export interface QuickBarScreenshotPayload {
  dataUrl: string;
  name: string;
}

export interface AutostartStatus {
  enabled: boolean;
  supported: boolean;
  currentExe: string;
  registeredCommand: string | null;
  registeredExe: string | null;
  pathMismatch: boolean;
  message: string;
}

export interface ShortcutStatus {
  accelerator: string;
  registered: boolean;
  error: string | null;
  hint: string;
}

export interface RestoreReport {
  restoredFrom: string;
  targetDataDir: string;
  snapshotDir: string;
  schemaVersion: number;
  attachmentCount: number;
}

export interface ExportReport {
  exportDir: string;
  notes: number;
  attachments: number;
  files: number;
  includedLocalOnly: boolean;
}

export interface OcrHealth {
  protocolVersion: number;
  engine: string;
  engineVersion: string;
  modelSet: string;
  modelVersion: string;
  loaded: boolean;
  modelsOk: boolean;
  modelStatus: string;
  modelErrors: string[];
  idleTimeoutSec: number;
  elapsedMs: number | null;
}

export interface OcrApplyOutcome {
  applied: boolean;
  reason: string | null;
  attachment: Attachment | null;
}

export interface OcrJobOutcome {
  jobId: string;
  attachmentId: string;
  applied: boolean;
  reason: string | null;
  elapsedMs: number;
}

export interface ReconcileReport {
  ocrRequeued: number;
  agentInterrupted: number;
  tempFilesRemoved: number;
}

export interface ChangeEvent {
  id: string;
  version: number;
  kind: string;
}

export type DockEdge = "right" | "left" | "top";

export type DomainEventName =
  | "note:changed"
  | "draft:changed"
  | "item:changed"
  | "ocr:done"
  | "policy:changed"
  | "reminder:due"
  | "reminder:changed"
  | "reminder:show"
  | "reminder:locate"
  | "dock:collapsed"
  | "dock:edge"
  | "dock:collapse-prepare"
  | "dock:collapse-cancelled"
  | "quickbar:collapse-prepare"
  | "quickbar:collapse-cancelled"
  | "quickbar:visibility"
  | "quickbar:focus-input"
  | "quickbar:screenshot"
  | "quickbar:screenshot-error"
  | "image-preview:open"
  | "note:handoff"
  | "note:handoff-ack"
  | "vault:locked"
  | "vault:changed"
  | "vault:attachment-changed"
  | "external:db-changed"
  | "updater:status"
  | "voice:level"
  | "packs:progress"
  | "settings:changed";

export interface ExternalContentRevision {
  dbGeneration: number;
  revision: number;
}

export interface NoteHandoffPayload {
  noteId: string;
  handoffId: string;
}

export interface NoteHandoffAckPayload {
  noteId: string;
  handoffId: string;
  draftVersion: number | null;
  accepted: boolean;
  reason: string | null;
}

/** 到期/错过的本地提醒（`check_due_reminders` 返回与 `reminder:due` 事件载荷元素）。 */
export interface DueReminder {
  item: Item;
  overdueMs: number;
  missed: boolean;
}

/** A.1 持久化提醒事件视图（待展示 / 已展示未处理）。 */
export interface ReminderView {
  key: string;
  item: Item;
  remindAt: number;
  overdueMs: number;
  missed: boolean;
  state: string;
  displayCount: number;
  displayedAt: number | null;
}

export type ReminderResolution = "dismissed" | "viewed" | "snoozed" | "completed" | "invalidated";

export interface ReminderLocatePayload {
  itemId: string;
  noteId: string | null;
  day: string | null;
}

export interface AppVersionInfo {
  version: string;
  baseVersion: string;
  dirty: boolean;
  commit: string;
  commitCount: number;
  display: string;
  isPackagedStore?: boolean;
}

export type VoiceInputSource = "mic" | "mic_and_system" | "system";

export interface VoiceStatus {
  supported: boolean;
  packInstalled: boolean;
  runtimeAvailable: boolean;
  modelId: string;
  packDir: string | null;
  recording: boolean;
  paused: boolean;
  mode: "quick" | "long" | string | null;
  inputSource?: VoiceInputSource | string;
  isPrivate: boolean;
  durationMs: number;
  maxDurationMs: number;
  message: string | null;
}

export interface VoiceLevelEvent {
  level: number;
  durationMs: number;
  maxDurationMs: number;
  paused: boolean;
  mode: string;
  isPrivate: boolean;
}

export interface VoiceStopResult {
  durationMs: number;
  transcript: string;
  offlineEngineUsed: boolean;
  savedAudio: boolean;
  attachment: Attachment | null;
  tempFilePath: string | null;
  message: string | null;
}

export interface VoiceTestResult {
  durationMs: number;
  peakLevel: number;
  hasSignal: boolean;
  inputSource: VoiceInputSource | string;
  dataUrl: string | null;
  message: string;
}

export type OfflinePackId = "ocr" | "memory" | "voice";
export type PackDownloadSource = "update_site" | "mirror_site" | "origin_site";

export interface OfflinePackStatus {
  id: OfflinePackId | string;
  name: string;
  description: string;
  installed: boolean;
  enabled: boolean;
  bundled: boolean;
  runtimeReady: boolean;
  modelReady: boolean;
  approxSizeLabel: string;
  installedBytes: number;
  installDir: string | null;
  source: string | null;
  canRemove: boolean;
}

export interface PackDownloadProgressEvent {
  packId: string;
  phase: "downloading" | "verifying" | "extracting" | "done" | "cancelled" | "error" | string;
  fileName: string | null;
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  message: string | null;
}

// ---------------------------------------------------------------- v0.2.2：GitHub Releases 便携版自动更新

export type UpdaterPhase =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "ready"
  | "error"
  | "applying";

export interface UpdateAsset {
  url: string;
  sha256: string;
  bytes: number;
}

/** 与 Rust `UpdaterStatus` 严格对齐；事件 `updater:status` 载荷同此结构。 */
export interface UpdaterStatus {
  phase: UpdaterPhase | string;
  currentVersion: string;
  available: boolean;
  version: string | null;
  publishedAt: string | null;
  notes: string | null;
  packageKind: "core" | "full" | string | null;
  packageBytes: number | null;
  downloadedBytes: number;
  totalBytes: number | null;
  ready: boolean;
  devBuild: boolean;
  installDirWritable: boolean;
  canApply: boolean;
  message: string | null;
  releaseUrl: string;
  activeSource?: "atomgit" | "github" | "custom" | string | null;
}

// ---------------------------------------------------------------- 第一阶段：旧云端助手凭据（只读状态与显式清理）

/** 旧内置云端助手凭据状态（不含明文 Key）；present 为 true 时设置页才展示清理入口。 */
export interface LegacyCredentialStatus {
  /** 系统凭据库服务名（Windows 凭据管理器显示名）：com.stellajot.desktop */
  service: string;
  /** 系统凭据库账户名：ai.api_key */
  account: string;
  hasKeyringSecret: boolean;
  hasSettingsResidue: boolean;
  present: boolean;
  keyringError: string | null;
}

export type MemoryPackMirror = "hf-mirror" | "huggingface";

/** 第二阶段：可选本地记忆增强状态（与 Rust MemoryStatus 严格对齐）。 */
export interface MemoryStatus {
  installed: boolean;
  enabled: boolean;
  modelId: string;
  modelName: string;
  dim: number;
  packDir: string;
  packBytes: number;
  packSource: string | null;
  installedAt: number | null;
  indexed: number;
  total: number;
  pending: number;
  indexing: boolean;
  loaded: boolean;
  /** unavailable | disabled | indexing | pending | idle */
  state: string;
  lastError: string | null;
  ocrBusy: boolean;
  /** 查看便签时是否展示相关记录与主题脉络（独立于主动语义检索）。 */
  recommendEnabled: boolean;
  /** 停笔输入框下方轻提示试用开关（默认关闭）。 */
  inputHintEnabled: boolean;
}

export type AssociationKind = "note" | "item" | "attachment";

/** 第三阶段：相关记录 / 停笔输入轻提示返回条目（与 Rust RelatedRecord 严格对齐）。 */
export interface RelatedRecord {
  sourceKind: AssociationKind | string;
  sourceId: string;
  noteId: string | null;
  title: string;
  snippet: string;
  date: string | null;
  sourceVersion: number;
  similarity: number;
  reason: string;
}

export interface RelatedRecordsResponse {
  enabled: boolean;
  items: RelatedRecord[];
}

export interface MemoryTimelineEntry {
  sourceKind: AssociationKind | string;
  sourceId: string;
  noteId: string | null;
  title: string;
  snippet: string;
  date: string | null;
  createdAt: number;
  /** 待办状态 open / done / archived；便签与附件为 null。 */
  status: string | null;
}

export interface MemoryCluster {
  clusterKey: string;
  title: string;
  recordCount: number;
  todoCount: number;
  firstDate: string | null;
  latestDate: string | null;
  latestUpdatedAt: number;
  timeline: MemoryTimelineEntry[];
}

export interface MemoryClustersResponse {
  enabled: boolean;
  clusters: MemoryCluster[];
  mutedCount: number;
}

// ---------------------------------------------------------------- 第四阶段：本地 MCP 外部接入

export type McpScope = "read" | "read_write";
export type McpWriteStatus = "pending" | "approved" | "rejected" | "undone";
export type McpActionType = "create_note" | "update_note" | "create_task" | "complete_task";

/** MCP 授权客户端（仅含令牌短前缀，绝不含明文令牌）。 */
export interface McpClient {
  id: string;
  name: string;
  scope: McpScope | string;
  tokenPrefix: string;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

/** 创建客户端时一次性返回：明文令牌与可直接复制的 MCP JSON 配置片段。 */
export interface CreatedMcpClient {
  client: McpClient;
  token: string;
  configJson: string;
}

export interface UpdateMcpClientResult {
  client: McpClient;
  status: McpStatus;
  token: string | null;
  configJson: string | null;
}

export interface McpStatus {
  enabled: boolean;
  readEnabled: boolean;
  writeEnabled: boolean;
  consentAckedAt: number;
  clients: McpClient[];
  pendingWriteCount: number;
}

export interface McpWriteRequest {
  id: string;
  clientId: string;
  clientName: string;
  actionType: McpActionType | string;
  targetKind: "note" | "item" | string;
  targetId: string | null;
  baseVersion: number | null;
  beforeJson: string | null;
  afterJson: string;
  diffSummary: string;
  payloadJson: string;
  reason: string | null;
  status: McpWriteStatus | string;
  appliedBatchId: string | null;
  appliedTargetId: string | null;
  createdAt: number;
  resolvedAt: number | null;
}

export interface McpWriteDecisionResult {
  request: McpWriteRequest;
  targetKind: string;
  targetId: string;
  targetVersion: number | null;
}

export interface McpAuditEntry {
  id: string;
  clientId: string | null;
  clientName: string;
  toolName: string;
  actionKind: string;
  targetKind: string | null;
  targetId: string | null;
  outcome: string;
  summary: string;
  batchId: string | null;
  createdAt: number;
}

export interface Bootstrap {
  schemaVersion: number;
  noteCount: number;
  itemCount: number;
  pendingProposalCount: number;
  settings: SettingEntry[];
}

export interface VaultStatus {
  initialized: boolean;
  unlocked: boolean;
  canBlindWrite?: boolean;
  vaultId: string | null;
  vaultVersion: number;
  sessionToken: number;
  idleTimeoutMin: number;
}

export interface VaultQuickAttachmentInput {
  fileName: string;
  base64Data: string;
}

export interface VaultQuickWriteResult {
  id: string;
  createdAt: number;
  sealed: boolean;
}

export interface VaultInitResult {
  status: VaultStatus;
  recoveryKey: string;
}

export interface PrivateAttachmentInfo {
  id: string;
  noteId: string | null;
  draftOwnerKey: string | null;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: number;
  version?: number;
  hasAnnotation?: boolean;
}

export interface PrivateNote {
  title?: string;
  pinnedToLibrary?: boolean;
  tags?: string[];
  sortOrder?: number | null;
  id: string;
  body: string;
  color: string;
  version: number;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  attachments: PrivateAttachmentInfo[];
}

export interface PrivateDraft {
  ownerKey: string;
  body: string;
  color: string;
  baseVersion?: number | null;
  version: number;
  updatedAt: number;
  attachments: PrivateAttachmentInfo[];
}

export interface PrivateAttachmentPreview {
  id: string;
  originalName: string;
  mimeType: string;
  dataUrl: string;
  version?: number;
  hasAnnotation?: boolean;
  annotationsJson?: string | null;
}

export interface VaultAttachmentChangedPayload {
  id: string;
  version: number;
}

/** 前端统一生成 operationId。Tauri WebView 与浏览器均支持 crypto.randomUUID。 */
export function newOperationId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `op-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
