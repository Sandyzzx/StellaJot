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
export type AiMode = "smart" | "ondemand" | "local";
export type OcrStatus =
  | "queued"
  | "running"
  | "done"
  | "empty"
  | "failed"
  | "cancelled"
  | "skipped";
export type ProposalStatus = "pending" | "accepted" | "ignored" | "invalidated";
export type TargetKind = "note" | "item" | "selection" | "request";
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
  // WP-04 个人助手
  | "CREDENTIAL_ERROR"
  | "QUIET_HOURS"
  | "AUTO_BUDGET_EXCEEDED"
  | "SCOPE_NOT_AUTHORIZED"
  | "ASSISTANT_PAUSED"
  | "AUTO_BUSY"
  | "AGENT_TIMEOUT"
  | "AGENT_AUTH"
  | "AGENT_QUOTA"
  | "AGENT_RATE_LIMIT"
  | "AGENT_NETWORK"
  | "AGENT_SERVER"
  | "AGENT_BAD_RESPONSE"
  | "AGENT_INVALID_RESPONSE"
  | "REQUEST_CANCELLED"
  | "SELECTION_CHANGED"
  | "POLICY_CHANGED"
  | "AGENT_CONFIG";

export interface ApiErrorShape {
  code: ErrorCode | string;
  message: string;
  currentVersion: number | null;
  details: unknown | null;
}

export interface Note {
  completedAt?: number | null;
  legacyResident?: boolean;
  legacyResidentAt?: number | null;
  legacyTitle?: string | null;
  coverId?: string | null;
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

export interface Proposal {
  id: string;
  kind: string;
  targetKind: TargetKind;
  targetId: string;
  baseVersion: number;
  anchorJson: string | null;
  sourcesJson: string;
  patchJson: string;
  reason: string | null;
  status: ProposalStatus;
  createdAt: number;
  expiresAt: number | null;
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

export interface CreateProposalInput {
  kind: string;
  targetKind: TargetKind;
  targetId: string;
  baseVersion: number;
  anchorJson?: string | null;
  sourcesJson?: string;
  patchJson: string;
  reason?: string | null;
  expiresAt?: number | null;
}

export interface SearchQuery {
  text: string;
  sourceKinds?: string[] | null;
  dateFrom?: string | null;
  dateTo?: string | null;
  limit?: number;
}

export interface SearchHit {
  sourceKind: string;
  sourceId: string;
  title: string;
  snippet: string;
  date: string | null;
  score: number;
  sourceVersion: number;
  exact: boolean;
}

export interface SearchResponse {
  query: string;
  normalizedTerms: string[];
  hits: SearchHit[];
  elapsedMs: number;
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

export interface TrashEntry {
  targetKind: TrashKind;
  id: string;
  title: string;
  deletedAt: number;
  expiresAt: number;
}

export interface PurgeReport {
  notes: number;
  items: number;
  attachments: number;
  filesRemoved: number;
}

export interface BackupReport {
  backupDir: string;
  createdAt: number;
  schemaVersion: number;
  attachmentCount: number;
  totalBytes: number;
  retained: number;
}

export interface BackupEntry {
  backupDir: string;
  createdAt: number;
  schemaVersion: number;
  attachmentCount: number;
  noteCount: number;
  itemCount: number;
  totalBytes: number;
}

export interface AttachmentPreview {
  mimeType: string;
  dataUrl: string;
  relPath: string;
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

export type DomainEventName =
  | "note:changed"
  | "item:changed"
  | "ocr:done"
  | "proposal:changed"
  | "policy:changed"
  | "reminder:due"
  | "reminder:changed"
  | "reminder:show"
  | "reminder:locate"
  | "dock:collapsed"
  | "dock:collapse-prepare"
  | "dock:collapse-cancelled";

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
}

// ---------------------------------------------------------------- WP-04 隐身个人助手

export type AgentTaskName = "triage" | "recall" | "prep" | "polish";
export type AgentTrigger = "explicit" | "auto";
export type PolishStyle = "natural" | "concise" | "polite" | "translate";
export type AgentResultStatus = "ok" | "no_result" | "cancelled" | "discarded";

export interface AutoScope {
  history: boolean;
  ocrText: boolean;
  backgroundPrep: boolean;
}

export interface AiConfigStatus {
  configured: boolean;
  provider: string;
  baseUrl: string;
  model: string;
  maskedKey: string;
  mode: AiMode;
  policyVersion: number;
  dailyAutoUsed: number;
  dailyAutoLimit: number;
  quietStart: string;
  quietEnd: string;
  autoScope: AutoScope;
}

export interface VerifyConnectionResult {
  ok: boolean;
  message: string;
  latencyMs: number;
  statusCode: number | null;
  model: string;
}

/** `list_ai_models` 返回值：仅来自 `GET /models`，不含任何便签数据。 */
export interface AiModelsResult {
  models: string[];
  endpoint: string;
  latencyMs: number;
}

export interface SourceRef {
  kind: string;
  id: string;
  version: number;
}

export interface OutboundSourcePreview {
  kind: "input" | "note" | "item" | "attachment" | "draft" | string;
  id: string;
  version: number;
  label: string;
  excerpt: string;
  chars: number;
  removable: boolean;
  reason: string | null;
}

export interface OutboundPreview {
  task: string;
  trigger: string;
  mode: string;
  scopeSummary: string;
  items: OutboundSourcePreview[];
  totalChars: number;
  requiresConfirmation: boolean;
  usesHistory: boolean;
  usesOcrText: boolean;
  usesBackgroundPrep: boolean;
}

export interface AgentTaskInput {
  requestId?: string;
  trigger?: AgentTrigger;
  text?: string;
  command?: string;
  task?: AgentTaskName;
  noteId?: string;
  draftId?: string;
  attachmentId?: string;
  itemId?: string;
  selectionStart?: number;
  selectionEnd?: number;
  baseVersion?: number;
  style?: PolishStyle;
  query?: string;
  sourceKinds?: string[];
  dateFrom?: string;
  dateTo?: string;
  excludeSourceIds?: string[];
  ocrTextOverride?: string;
  origin?: string;
}

export interface FactWarning {
  category: "negation" | "hedge" | "number" | "percent" | "dateTime" | string;
  kind: "removed" | "added" | "changed" | string;
  original: string | null;
  suggested: string | null;
  message: string;
}

export interface TriageCandidate {
  kind: string;
  title: string;
  detail: string | null;
  date: string | null;
  time: string | null;
  dueDay: string | null;
  remind: boolean;
  category: string | null;
  confidence: number | null;
  reason: string | null;
  dedupeKey: string;
  selected: boolean;
}

export interface TriageResult {
  summary: string;
  categories: string[];
  candidates: TriageCandidate[];
  deduplicated: number;
  proposalId: string | null;
}

export interface AdoptTriageResult {
  proposal: Proposal;
  items: Item[];
  skippedDuplicates: number;
}

export interface RecallEntry {
  sourceKind: string;
  sourceId: string;
  sourceVersion: number;
  title: string;
  date: string | null;
  quote: string;
  summary: string | null;
  noteId: string | null;
  /** 仅本地记录：可本地展示，但绝不会发送给模型。 */
  localOnly?: boolean;
}

export interface RecallResult {
  query: string;
  summary: string;
  results: RecallEntry[];
  candidatesConsidered: number;
  message: string | null;
}

export interface PrepRelated {
  sourceKind: string;
  sourceId: string;
  title: string;
  date: string | null;
  excerpt: string;
  reason: string | null;
}

export interface PrepResult {
  itemId: string;
  proposalId: string | null;
  proposalBaseVersion: number | null;
  whyNow: string;
  steps: string[];
  draftMessage: string;
  related: PrepRelated[];
  deduplicated: boolean;
}

export interface PolishTarget {
  noteId: string;
  baseVersion: number;
  selectionStart: number;
  selectionEnd: number;
}

export interface PolishResult {
  original: string;
  polished: string;
  style: string;
  factWarnings: FactWarning[];
  target: PolishTarget | null;
  notes: string | null;
}

export interface AgentResult {
  requestId: string;
  task: string;
  trigger: string;
  status: AgentResultStatus | string;
  message: string | null;
  preview: OutboundPreview | null;
  policyVersion: number;
  triage: TriageResult | null;
  recall: RecallResult | null;
  prep: PrepResult | null;
  polish: PolishResult | null;
  proposalId: string | null;
  proposalBaseVersion: number | null;
  usedAuto: boolean;
  dailyAutoUsed: number;
  dailyAutoLimit: number;
  answer?: string | null;
  assistant?: AssistantChatResult | null;
}

// ---------------------------------------------------------------- 第一阶段：临时多轮对话 / 受限工具 / 写入提案

export interface AssistantChatInput {
  requestId?: string;
  conversationId?: string;
  message: string;
  /** 仅普通问答轮次（不含本地检索结果或仅本地内容）。 */
  history?: AssistantChatTurn[];
  /** 上一轮本地工具结果的来源引用，用于「根据刚才那条记录…」。 */
  contextRefs?: SourceRef[];
  excludeSourceIds?: string[];
  selectedTargets?: AssistantTargetRef[];
  confirmContext?: boolean;
  origin?: string;
}

export interface AssistantChatTurn {
  role: "user" | "assistant" | string;
  content: string;
}

export interface AssistantTargetRef {
  kind: string;
  id: string;
}

export interface AssistantEvidence {
  sourceKind: string;
  sourceId: string;
  sourceVersion: number;
  title: string;
  date: string | null;
  quote: string;
  localOnly: boolean;
  noteId: string | null;
  summary: string | null;
}

export interface AssistantClarifyOption {
  kind: string;
  id: string;
  title: string;
  date: string | null;
  time: string | null;
  version: number;
  localOnly: boolean;
  excerpt: string | null;
}

export interface AssistantClarify {
  reason: string;
  options: AssistantClarifyOption[];
  multiSelect: boolean;
  actionKind: string | null;
}

export interface AssistantActionTarget {
  kind: string;
  id: string;
  title: string;
  date: string | null;
  time: string | null;
  version: number;
  localOnly: boolean;
  excerpt: string | null;
}

export interface AssistantActionChange {
  field: string;
  before: string;
  after: string;
}

export interface AssistantActionView {
  actionId: string;
  actionKind: string;
  status: string;
  summary: string;
  baseVersion: number;
  title: string | null;
  body: string | null;
  itemKind: string | null;
  day: string | null;
  time: string | null;
  fullDateLabel: string | null;
  remind: boolean | null;
  localOnly: boolean | null;
  targets: AssistantActionTarget[];
  changes: AssistantActionChange[];
  previewLines: string[];
  note: string | null;
}

export interface AssistantActionEdits {
  title?: string | null;
  body?: string | null;
  day?: string | null;
  time?: string | null;
  remind?: boolean | null;
  localOnly?: boolean | null;
}

export interface AssistantActionConfirmResult {
  actionId: string;
  actionKind: string;
  operationId: string;
  note: Note | null;
  item: Item | null;
  items: Item[];
  deleted: AssistantTargetRef[];
  summary: string;
}

export interface AssistantRecordView {
  kind: string;
  id: string;
  title: string;
  date: string | null;
  body: string;
  details: string[];
  localOnly: boolean;
  version: number;
  noteId: string | null;
}

export interface AssistantScheduleItem {
  kind: string;
  id: string;
  title: string;
  status: string;
  time: string | null;
  planDay: string | null;
  dueDay: string | null;
  startsAt: number | null;
  dueAt: number | null;
  remindAt: number | null;
  localOnly: boolean;
  version: number;
  noteId: string | null;
}

export interface AssistantScheduleView {
  day: string;
  weekday: string;
  items: AssistantScheduleItem[];
}

export interface AssistantExportInfo {
  path: string;
  count: number;
  skipped: number;
}

export interface AssistantChatResult {
  requestId: string;
  conversationId: string;
  /** `ok` | `no_result` | `needs_clarification` | `needs_scope_confirm` | `cancelled` | `discarded` */
  status: string;
  /** `chat` | `search` | `read` | `schedule` | `export` | `action` | `clarify` | `scope` */
  kind: string;
  answer: string | null;
  message: string | null;
  evidence: AssistantEvidence[];
  action: AssistantActionView | null;
  clarify: AssistantClarify | null;
  preview: OutboundPreview | null;
  export: AssistantExportInfo | null;
  record: AssistantRecordView | null;
  schedule: AssistantScheduleView | null;
  usedModel: boolean;
  policyVersion: number;
  dailyAutoUsed: number;
  dailyAutoLimit: number;
}

export interface SuggestionPause {
  kind: "triage" | "prep" | string;
  streak: number;
  pausedUntil: number | null;
  paused: boolean;
}

export interface Bootstrap {
  schemaVersion: number;
  noteCount: number;
  itemCount: number;
  pendingProposalCount: number;
  settings: SettingEntry[];
}

/** 前端统一生成 operationId。Tauri WebView 与浏览器均支持 crypto.randomUUID。 */
export function newOperationId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `op-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
