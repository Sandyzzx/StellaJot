import {Icon, isTodayExport, exportMessage} from "../components/Tools";
import { ComposerAttachments } from "../components/ComposerAttachments";
import { ColorPicker } from "../components/ColorPicker";
import { ReminderPicker, type ReminderPickerValue } from "../components/ReminderPicker";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import {
  AssistantActionCard,
  AssistantClarifyCard,
  AssistantEvidenceList,
  AssistantRecordCard,
  AssistantScheduleCard,
  FactWarnings,
  PrepCard,
  RecallList,
  ScopeChecklist,
  TriageCandidateList,
} from "../components/AgentParts";
import { OrbitRim } from "../components/OrbitRim";
import { Tip } from "../components/Tooltip";
import { ToastBanner } from "../components/ToastBanner";
import { useToast } from "../hooks/useToast";
import { api, events } from "../ipc/client";
import {
  newOperationId,
  type AgentResult,
  type AgentTaskInput,
  type AiMode,
  type AssistantActionEdits,
  type AssistantChatInput,
  type AssistantChatResult,
  type AssistantChatTurn,
  type Attachment,
  type CreateItemInput,
  type CreateNoteInput,
  type Draft,
  type Note,
  type OutboundPreview,
  type ParseResult,
  type ParsedCandidate,
  type PolishStyle,
  type RecallEntry,
  type SaveDraftInput,
  type SourceRef,
  type SuggestionPause,
} from "../ipc/types";
import { copyText, explicitAgentKind, newRequestId, styleLabel } from "../lib/agent";
import {
  clipboardImageName,
  errorText,
  extractImageFiles,
  isIpcCode,
  parseJsonSafe,
  readFileAsDataUrl,
  undoOperation,
} from "../lib/errors";
import { formatDateTime, formatTime, localDateTimeMs, msToIsoDate, relativeDayLabel, todayIso, weekdayLabel } from "../lib/format";
import {
  QUICK_REMINDER_PRESETS,
  formatReminderLabel,
  matchQuickReminder,
  quickReminderAt,
  quickReminderPastHint,
  type QuickReminderKind,
} from "../lib/reminders";
import { detectTypedCommand } from "../lib/commands";
import { NONE_COLOR, defaultColorConfig, type ColorConfig } from "../lib/colors";
import { beginDockDefer, type DockDeferHandle } from "../lib/dock";
import { clearEmergencyDraft, loadEmergencyDraft, saveEmergencyDraft } from "../lib/emergencyDraft";
import { toolbarDensity, useElementWidth } from "../lib/useContainerWidth";

export interface QuickBarProps {
  aiMode?: AiMode;
  reduceMotion?: boolean;
  orbitSeconds?: number;
  /** 嵌入主面板时使用（不调用浮窗隐藏命令）。 */
  embedded?: boolean;
  onHidden?: () => void;
  onSaved?: (note: Note) => void;
  /** 回捞结果点击「查看来源」时的回调；未提供时便签来源默认打开独立窗口。 */
  onOpenSource?: (entry: RecallEntry) => void;
  /** 默认归属日（默认今天；浮窗内可改）。 */
  onTaskSaved?: () => void;
  defaultDay?: string | null;
  /** 颜色设置（名称/顺序/显示方式）；未提供时使用默认四色。 */
  colorConfig?: ColorConfig;
  /** 草稿或附件数量变化时通知外层刷新底部草稿入口。 */
  onDraftChanged?: () => void;
  /** 主面板收边时输入框被隐藏但保持挂载：只收起临时菜单，保留草稿与助手现场。 */
  suspended?: boolean;
  /** 正文区是否有内容/AI 态变化时通知外层，决定卡片反馈留在输入框还是来源处。 */
  onTextPresenceChange?: (hasText: boolean, aiActive: boolean) => void;
  /** 草稿刷盘成功/失败时通知外层清理或保留「草稿未保存」提示。 */
  onDraftStatusChange?: (savedOk: boolean) => void;
  cardFeedback?: { message: string; undo: () => void | Promise<void> };
}

type AgentPhase =
  | { kind: "idle" }
  | { kind: "preview"; preview: OutboundPreview; input: AgentTaskInput; excludedIds: string[] }
  | { kind: "processing"; requestId: string }
  | {
      kind: "result";
      result: AgentResult;
      selectedCandidates: number[];
      selectedSteps: number[];
      accepted?: boolean;
      ignored?: boolean;
      copied?: boolean;
      copiedDraft?: boolean;
    }
  | { kind: "error"; message: string; cancelled?: boolean };

/** 临时多轮对话中的单轮视图（仅内存，不写入便签库/草稿/分拣队列）。 */
interface AssistantTurnView {
  id: string;
  user: string;
  status: "processing" | "done" | "cancelled";
  requestId?: string;
  result?: AssistantChatResult;
  baseInput?: AssistantChatInput;
  excludedIds?: string[];
  selectedOptions?: string[];
  actionEdits?: AssistantActionEdits;
  actionOpId?: string;
  actionBusy?: boolean;
  actionAccepted?: boolean;
  actionCancelled?: boolean;
  actionStale?: boolean;
  actionMessage?: string | null;
  copied?: boolean;
  saved?: boolean;
}

interface ChatFailureView {
  message: string;
  original: string;
}

interface PreEntrySnapshot {
  text: string;
  todo: boolean;
}

function assistantResultText(result: AssistantChatResult): string {
  if (result.answer && result.evidence.length === 0) return result.answer;
  if (result.evidence.length > 0) {
    const lines = result.evidence.map(
      (entry) =>
        `${entry.date ?? "无日期"} 「${entry.quote}」 —— ${entry.title}${entry.localOnly ? "（仅本地）" : ""}`,
    );
    return [result.answer, ...lines].filter(Boolean).join("\n");
  }
  if (result.record) {
    return [result.record.title, result.record.body].filter(Boolean).join("\n");
  }
  if (result.schedule) {
    const lines = result.schedule.items.map(
      (item) => `${item.time ?? "全天"} ${item.title}${item.status === "done" ? "（已完成）" : ""}`,
    );
    return [`${result.schedule.day}（${result.schedule.weekday}）`, ...lines].join("\n");
  }
  if (result.export) {
    return result.answer ?? `已导出 ${result.export.count} 条：${result.export.path}`;
  }
  return result.answer ?? result.message ?? "";
}

interface DraftAttachmentView {
  key: string;
  status: "saving" | "saved" | "error";
  dataUrl?: string;
  name: string;
  attachment?: Attachment;
  error?: string;
}

function StarIcon() {
  return (
    <svg
      className="mark-icon mark-star"
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      data-testid="quickbar-star"
    >
      <path
        fill="currentColor"
        d="M10.4 2.2C11.65 9.15 12.9 10.65 19.6 12.2C12.9 13.75 11.65 15.2 10.4 22.2C9.15 15.2 7.9 13.75 1.2 12.2C7.9 10.65 9.15 9.15 10.4 2.2ZM19 1.2Q19.6 4.6 22.7 5.1Q19.6 5.6 19 9Q18.4 5.6 15.3 5.1Q18.4 4.6 19 1.2Z"
      />
    </svg>
  );
}

function SendIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M16 4v6q0 2-2 2H4m4-4-4 4 4 4" />
    </svg>
  );
}

function candidateSummary(candidate: ParsedCandidate): string {
  const kind = candidate.kind === "event" ? "固定事件" : candidate.kind === "todo" ? "待办" : "时间候选";
  const date = candidate.day ?? "日期待核对";
  const time = candidate.time ?? "";
  const due = candidate.dueAt ? `截止 ${formatTime(candidate.dueAt)}` : "";
  const remind = candidate.remindAt ? `提醒 ${formatTime(candidate.remindAt)}` : "";
  return [kind, date, time, due, remind].filter(Boolean).join(" · ");
}

const ASSISTANT_SUGGESTIONS: ReadonlyArray<{ key: string; short: string; label: string }> = [
  { key: "polish", short: "润色", label: "润色这句话" },
  { key: "translate", short: "翻译", label: "翻译这段话" },
  { key: "triage", short: "分拣", label: "分拣这段话" },
  { key: "recall", short: "找记录", label: "找上周的记录" },
  { key: "export", short: "导出", label: "导出今日便签 md" },
];

function CalendarGlyph() {
  return (
    <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true" focusable="false">
      <rect x="3.2" y="4.6" width="13.6" height="12.2" rx="2.2" />
      <path d="M3.2 8.3h13.6M7 3v3M13 3v3" />
    </svg>
  );
}

function buildContext(
  commandActive: boolean,
  aiMode: AiMode,
  todo = false,
  extra: {
    color?: string;
    day?: string;
    todoDay?: string;
    todoDueAt?: number | null;
    todoTime?: string;
    todoQuick?: QuickReminderKind | null;
    todoRemind?: boolean;
    todoRemindAt?: number | null;
    todoRemindOffsetMin?: number | null;
  } = {},
): string {
  return JSON.stringify({
    commandActive,
    aiMode,
    todo,
    color: extra.color ?? NONE_COLOR,
    day: extra.day ?? "",
    todoDay: extra.todoDay ?? "",
    todoDueAt: extra.todoDueAt ?? null,
    // 兼容旧版读取：保留 HH:mm 文本；新版以 todoDueAt 绝对时刻为准。
    todoTime: extra.todoTime ?? (extra.todoDueAt ? formatTime(extra.todoDueAt) : ""),
    todoQuick: extra.todoQuick ?? null,
    todoRemind: Boolean(extra.todoRemind),
    todoRemindAt: extra.todoRemindAt ?? null,
    todoRemindOffsetMin: extra.todoRemindOffsetMin ?? null,
  });
}

export const QUICK_BAR_MIN_HEIGHT = 96;
export const QUICK_BAR_MAX_HEIGHT = 900;
export const QUICK_BAR_DEFAULT_HEIGHT = 96;

/** 把内容容器测得的高度限幅到 96..=900 逻辑像素（非有限值回退默认 112）。 */
export function computeQuickBarHeight(measured: number): number {
  if (!Number.isFinite(measured)) return QUICK_BAR_DEFAULT_HEIGHT;
  return Math.min(QUICK_BAR_MAX_HEIGHT, Math.max(QUICK_BAR_MIN_HEIGHT, Math.ceil(measured)));
}

interface SavedFeedback {
  opId: string;
  itemOpId: string | null;
  note: Note | null;
  ownerKey: string;
  snapshot: {
    body: string;
    localOnly: boolean;
    color: string;
    todo: boolean;
    todoDay: string;
    todoDueAt: number | null;
    todoQuick: QuickReminderKind | null;
    todoRemind: boolean;
    todoRemindAt: number | null;
    todoRemindOffsetMin: number | null;
  };
}

type SubmitPlainOptions = { allowPastReminderAt?: number };
interface QuickLateConfirm {
  kind: QuickReminderKind;
  at: number;
}
interface TimeBoundary {
  remindAt: number;
}

interface InsertUndoState {
  before: string;
  after: string;
  caretBefore: number;
  caretAfter: number;
  inserted: string;
}

export function QuickBar({
  aiMode: configuredMode = "local",
  reduceMotion = false,
  orbitSeconds = 6,
  embedded = false,
  onHidden,
  onSaved,
  onOpenSource,
  defaultDay,
  onTaskSaved,
  colorConfig,
  suspended = false,
  onDraftChanged,
  onTextPresenceChange,
  onDraftStatusChange,
  cardFeedback,
}: QuickBarProps) {
  const colors = colorConfig ?? defaultColorConfig();
  const initialDay = defaultDay === null ? "" : defaultDay ?? todayIso();
  const [entryDay, setEntryDay] = useState(initialDay || todayIso());
  const [ownerOverride, setOwnerOverride] = useState<string | null>(null);
  const draftOwner = ownerOverride ?? `new:${embedded ? "dock" : "quick"}:${entryDay || "none"}`;
  const [todo, setTodo] = useState(false);
  const [todoDay, setTodoDay] = useState(initialDay || todayIso());
  const [todoDueAt, setTodoDueAt] = useState<number | null>(null);
  const [todoQuick, setTodoQuick] = useState<QuickReminderKind | null>(null);
  const [todoRemind, setTodoRemind] = useState(false);
  const [todoRemindAt, setTodoRemindAt] = useState<number | null>(null);
  const [todoRemindOffsetMin, setTodoRemindOffsetMin] = useState<number | null>(null);
  const [color, setColor] = useState(NONE_COLOR);
  const [dateOpen, setDateOpen] = useState(false);
  const [todoCustomOpen, setTodoCustomOpen] = useState(false);
  const [quickLateConfirm, setQuickLateConfirm] = useState<QuickLateConfirm | null>(null);
  const [timeBoundary, setTimeBoundary] = useState<TimeBoundary | null>(null);
  const [reminderNotice, setReminderNotice] = useState<string | null>(null);
  const [assistantMoreOpen, setAssistantMoreOpen] = useState(false);
  const [savedFeedback, setSavedFeedback] = useState<SavedFeedback | null>(null);
  const [insertUndo, setInsertUndo] = useState<InsertUndoState | null>(null);
  const [recovered, setRecovered] = useState(false);
  const [text, setText] = useState("");
  const [active, setActive] = useState(false);
  const [agent, setAgent] = useState<AgentPhase>({ kind: "idle" });
  const [turns, setTurns] = useState<AssistantTurnView[]>([]);
  const threadRef = useRef<HTMLElement>(null);
  // Scroll only the conversation, keeping the input and the dock in place.
  useEffect(() => {
    const thread = threadRef.current;
    const last = thread?.lastElementChild as HTMLElement | undefined;
    if (thread && last) thread.scrollTop = last.offsetTop;
  }, [turns.length, turns.at(-1)?.status]);
  const [chatFailure, setChatFailure] = useState<ChatFailureView | null>(null);
  const [pausedNotice, setPausedNotice] = useState<SuggestionPause | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [restoredLocalOnly, setRestoredLocalOnly] = useState(false);
  const localOnly = draft?.localOnly || restoredLocalOnly;
  const aiMode = localOnly ? "local" : configuredMode;
  const localOnlyRef = useRef(false);
  localOnlyRef.current = localOnly;
  const [attachments, setAttachments] = useState<DraftAttachmentView[]>([]);
  const [parse, setParse] = useState<ParseResult | null>(null);
  const [, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [composeTick, setComposeTick] = useState(0);
  const { toast, show, dismiss } = useToast(4000);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const screenRef = useRef<HTMLDivElement | null>(null);
  const toolsRef = useRef<HTMLDivElement | null>(null);
  const measuredToolsWidth = useElementWidth(toolsRef);
  const density = toolbarDensity(measuredToolsWidth);
  const entryDayRef = useRef(entryDay);
  const todoDayRef = useRef(todoDay);
  const todoDueAtRef = useRef(todoDueAt);
  const todoQuickRef = useRef(todoQuick);
  const todoRemindRef = useRef(todoRemind);
  const todoRemindAtRef = useRef(todoRemindAt);
  const immediateReminderRef = useRef<number | null>(null);
  const todoRemindOffsetMinRef = useRef(todoRemindOffsetMin);
  const colorRef = useRef(color);
  const draftOwnerRef = useRef(draftOwner);
  const lastCursorRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });
  const lastCheckedValueRef = useRef("");
  const compositionStartValueRef = useRef("");
  const savedFeedbackRef = useRef<SavedFeedback | null>(null);
  const savedFeedbackTimerRef = useRef<number | null>(null);
  const autoCollapseTimerRef = useRef<number | null>(null);
  const insertUndoTimerRef = useRef<number | null>(null);
  const screenshotBusyRef = useRef(false);
  const onDraftChangedRef = useRef(onDraftChanged);
  const onTextPresenceChangeRef = useRef(onTextPresenceChange);
  const onDraftStatusChangeRef = useRef(onDraftStatusChange);
  const compositionDeferRef = useRef<DockDeferHandle | null>(null);
  const screenshotDeferRef = useRef<DockDeferHandle | null>(null);
  const fileDialogReleaseRef = useRef<(() => void) | null>(null);
  const draggingDeferRef = useRef<DockDeferHandle | null>(null);
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;
  useEffect(() => {
    if (!suspended) return;
    setDateOpen(false);
    setTodoCustomOpen(false);
    setQuickLateConfirm(null);
    setTimeBoundary(null);
    setAssistantMoreOpen(false);
    compositionDeferRef.current?.end();
    compositionDeferRef.current = null;
  }, [suspended]);
  const uploadDataUrlRef = useRef<(dataUrl: string, name: string, replaceKey?: string) => Promise<void>>(async () => undefined);
  const lastQuickBarHeightRef = useRef(0);
  const textRef = useRef("");
  const activeRef = useRef(false);
  const aiModeRef = useRef(aiMode);
  const draftRef = useRef<Draft | null>(null);
  const draftFailedRef = useRef(false);
  const attachmentsRef = useRef<DraftAttachmentView[]>([]);
  const composingRef = useRef(false);
  const suppressAutoRef = useRef(false);
  const busyRef = useRef(false);
  const lastSavedRef = useRef<{ body: string; contextJson: string } | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const maxTimerRef = useRef<number | null>(null);
  const saveChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const userInteractedRef = useRef(false);
  const hydratedRef = useRef(false);
  const onHiddenRef = useRef(onHidden);
  const onSavedRef = useRef(onSaved);
  const onOpenSourceRef = useRef(onOpenSource);
  const embeddedRef = useRef(embedded);
  const defaultDayRef = useRef(defaultDay);
  const agentRef = useRef<AgentPhase>({ kind: "idle" });
  const agentSeqRef = useRef(0);
  const agentPreparingRef = useRef(false);
  const cancelledRequestsRef = useRef<Set<string>>(new Set());
  const turnsRef = useRef<AssistantTurnView[]>([]);
  const chatFailureRef = useRef<ChatFailureView | null>(null);
  const preEntryRef = useRef<PreEntrySnapshot | null>(null);
  const conversationIdRef = useRef<string | null>(null);
  const modelHistoryRef = useRef<AssistantChatTurn[]>([]);
  const contextRefsRef = useRef<SourceRef[]>([]);
  const todoRef = useRef(false);
  const onTaskSavedRef = useRef(onTaskSaved);

  aiModeRef.current = aiMode;
  attachmentsRef.current = attachments;
  entryDayRef.current = entryDay;
  todoDayRef.current = todoDay;
  todoDueAtRef.current = todoDueAt;
  todoQuickRef.current = todoQuick;
  todoRemindRef.current = todoRemind;
  todoRemindAtRef.current = todoRemindAt;
  todoRemindOffsetMinRef.current = todoRemindOffsetMin;
  colorRef.current = color;
  draftOwnerRef.current = draftOwner;
  onDraftChangedRef.current = onDraftChanged;
  onTextPresenceChangeRef.current = onTextPresenceChange;
  onDraftStatusChangeRef.current = onDraftStatusChange;
  onHiddenRef.current = onHidden;
  onSavedRef.current = onSaved;
  onOpenSourceRef.current = onOpenSource;
  embeddedRef.current = embedded;
  defaultDayRef.current = defaultDay;
  hydratedRef.current = hydrated;
  todoRef.current = todo;
  onTaskSavedRef.current = onTaskSaved;

  const aiActive = active && aiMode !== "local";
  const agentProcessing = agent.kind === "processing";
  const agentBlocking = agentProcessing || agent.kind === "preview";
  const chatBusy = turns.some((turn) => turn.status === "processing");
  const entryBusy = busy || agentProcessing || chatBusy;

  const setAgentBoth = useCallback((next: AgentPhase) => {
    agentRef.current = next;
    setAgent(next);
  }, []);

  const updateAgent = useCallback(
    (updater: (previous: AgentPhase) => AgentPhase) => {
      const next = updater(agentRef.current);
      agentRef.current = next;
      setAgent(next);
    },
    [],
  );

  const setTurnsBoth = useCallback((next: AssistantTurnView[]) => {
    turnsRef.current = next;
    setTurns(next);
  }, []);

  const setChatFailureBoth = useCallback((next: ChatFailureView | null) => {
    chatFailureRef.current = next;
    setChatFailure(next);
  }, []);

  const updateTurn = useCallback(
    (turnId: string, updater: (previous: AssistantTurnView) => AssistantTurnView) => {
      const next = turnsRef.current.map((turn) => (turn.id === turnId ? updater(turn) : turn));
      turnsRef.current = next;
      setTurns(next);
    },
    [],
  );

  const clearTimers = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (maxTimerRef.current !== null) {
      window.clearTimeout(maxTimerRef.current);
      maxTimerRef.current = null;
    }
  }, []);

  const setActiveBoth = useCallback((next: boolean) => {
    activeRef.current = next;
    setActive(next);
  }, []);

  // 模式降级：切到纯本地立即关闭对话/指令态与一切 AI 视觉元素，取消在途请求并恢复进入前草稿。
  useEffect(() => {
    if (aiMode === "local") {
      const phase = agentRef.current;
      if (phase.kind === "processing") {
        cancelledRequestsRef.current.add(phase.requestId);
        void api.cancelAgentRequest(phase.requestId).catch(() => undefined);
      }
      for (const turn of turnsRef.current) {
        if (turn.status === "processing" && turn.requestId) {
          cancelledRequestsRef.current.add(turn.requestId);
          void api.cancelAgentRequest(turn.requestId).catch(() => undefined);
        }
      }
      if (activeRef.current) {
        const pre = preEntryRef.current;
        if (pre) {
          textRef.current = pre.text;
          setText(pre.text);
          setTodo(pre.todo);
        }
        setActiveBoth(false);
      }
      preEntryRef.current = null;
      conversationIdRef.current = null;
      modelHistoryRef.current = [];
      contextRefsRef.current = [];
      turnsRef.current = [];
      setTurns([]);
      chatFailureRef.current = null;
      setChatFailure(null);
      agentSeqRef.current += 1;
      agentRef.current = { kind: "idle" };
      setAgent({ kind: "idle" });
      setPausedNotice(null);
    }
  }, [aiMode, setActiveBoth]);

  // 浮动窗口态：根据内容容器（.quickbar-screen）高度变化平滑同步窗口高度，
  // 避免范围核对条/结果卡片/附件被固定 236px 截断；嵌入主面板时不调用窗口命令。
  const syncQuickBarHeight = useCallback(() => {
    if (embedded) return;
    const element = screenRef.current;
    if (!element) return;
    const measured = Math.max(element.scrollHeight || 0, element.offsetHeight || 0);
    if (!Number.isFinite(measured) || measured <= 0) return;
    const next = computeQuickBarHeight(measured);
    if (Math.abs(next - lastQuickBarHeightRef.current) < 1) return;
    lastQuickBarHeightRef.current = next;
    void api.resizeQuickBar(next).catch(() => undefined);
  }, [embedded]);

  useEffect(() => {
    if (embedded) return undefined;
    lastQuickBarHeightRef.current = 0;
    let frame: number | null = null;
    const schedule = () => {
      if (frame !== null) return;
      if (typeof window.requestAnimationFrame === "function") {
        frame = window.requestAnimationFrame(() => {
          frame = null;
          syncQuickBarHeight();
        });
      } else {
        syncQuickBarHeight();
      }
    };
    const element = screenRef.current;
    let observer: ResizeObserver | null = null;
    if (element && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(schedule);
      observer.observe(element);
    }
    window.addEventListener("resize", schedule);
    syncQuickBarHeight();
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", schedule);
      if (frame !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(frame);
      }
    };
  }, [embedded, syncQuickBarHeight]);

  // 内容变化（候选条、核对条、结果卡片、附件缩略图等）后同步一次高度。
  useEffect(() => {
    syncQuickBarHeight();
  });

  const runDraftWrite = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const next = saveChainRef.current.then(task, task);
    saveChainRef.current = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }, []);

  const clearSavedFeedbackTimers = useCallback(() => {
    if (savedFeedbackTimerRef.current !== null) {
      window.clearTimeout(savedFeedbackTimerRef.current);
      savedFeedbackTimerRef.current = null;
    }
    if (autoCollapseTimerRef.current !== null) {
      window.clearTimeout(autoCollapseTimerRef.current);
      autoCollapseTimerRef.current = null;
    }
  }, []);

  // 连续输入优先：组词开始、输入、粘贴、添加附件或进入助手时，短暂反馈立即让位。
  const dismissTransientFeedback = useCallback(() => {
    clearSavedFeedbackTimers();
    savedFeedbackRef.current = null;
    setSavedFeedback(null);
    if (insertUndoTimerRef.current !== null) {
      window.clearTimeout(insertUndoTimerRef.current);
      insertUndoTimerRef.current = null;
    }
    setInsertUndo(null);
  }, [clearSavedFeedbackTimers]);

  const dismissSavedFeedback = useCallback(() => {
    clearSavedFeedbackTimers();
    savedFeedbackRef.current = null;
    setSavedFeedback(null);
  }, [clearSavedFeedbackTimers]);

  const startComposingDefer = useCallback(() => {
    if (!compositionDeferRef.current) {
      compositionDeferRef.current = beginDockDefer("composing");
    }
  }, []);

  const endComposingDefer = useCallback(() => {
    compositionDeferRef.current?.end();
    compositionDeferRef.current = null;
  }, []);

  const releaseFileDialogDefer = useCallback(() => {
    const release = fileDialogReleaseRef.current;
    fileDialogReleaseRef.current = null;
    release?.();
  }, []);

  useEffect(() => {
    onTextPresenceChangeRef.current?.(text !== "" || attachments.length > 0, aiActive);
  }, [text, attachments.length, aiActive]);

  const currentContextJson = useCallback(
    (commandActive: boolean) =>
      buildContext(commandActive, aiModeRef.current, todoRef.current, {
        color: colorRef.current,
        day: entryDayRef.current,
        todoDay: todoDayRef.current,
        todoDueAt: todoDueAtRef.current,
        todoQuick: todoQuickRef.current,
        todoRemind: todoRemindRef.current,
        todoRemindAt: todoRemindAtRef.current,
        todoRemindOffsetMin: todoRemindOffsetMinRef.current,
      }),
    [],
  );

  const persistDraft = useCallback(
    (force = false): Promise<void> => {
      // 助手临时对话内容默认不入库：进入助手态后不把输入/回答写入草稿。
      if (activeRef.current) {
        return Promise.resolve();
      }
      const body = textRef.current;
      const contextJson = currentContextJson(activeRef.current);
      const ownerKey = draftOwnerRef.current;
      const current = draftRef.current;
      const last = lastSavedRef.current;
      if (!force && last && last.body === body && last.contextJson === contextJson) {
        return Promise.resolve();
      }
      if (!current && body === "" && attachmentsRef.current.length === 0) {
        lastSavedRef.current = { body, contextJson };
        return Promise.resolve();
      }
      if (force && !current && body === "" && attachmentsRef.current.length === 0) {
        return Promise.resolve();
      }
      setSaveState("saving");
      const task = runDraftWrite(async () => {
        const latestSaved = lastSavedRef.current;
        if (!force && latestSaved && latestSaved.body === body && latestSaved.contextJson === contextJson) {
          return;
        }
        const baseDraft = draftRef.current;
        try {
          const saved = await api.saveDraft(newOperationId(), {
            ownerKey,
            body,
            contextJson,
            localOnly: baseDraft?.localOnly || localOnlyRef.current,
            baseVersion: baseDraft ? baseDraft.version : null,
          } satisfies SaveDraftInput);
          draftRef.current = saved;
          setDraft(saved);
          lastSavedRef.current = { body, contextJson };
          draftFailedRef.current = false;
          clearEmergencyDraft(ownerKey);
          setSaveState("saved");
          setError(null);
          setRecovered(false);
          onDraftChangedRef.current?.();
          onDraftStatusChangeRef.current?.(true);
        } catch (err) {
          draftFailedRef.current = true;
          // 落草稿失败时保住当前输入：本机应急暂存 + 停留原位提示重试。
          saveEmergencyDraft(ownerKey, body, contextJson, localOnlyRef.current || Boolean(draftRef.current?.localOnly));
          setSaveState("error");
          setError(`草稿保存失败，原文已保留在本机暂存：${errorText(err)}`);
          onDraftStatusChangeRef.current?.(false);
        }
      });
      return task;
    },
    [runDraftWrite, currentContextJson],
  );

  const flushDraftNow = useCallback((): Promise<void> => {
    clearTimers();
    return persistDraft(false);
  }, [clearTimers, persistDraft]);

  const flushRef = useRef(flushDraftNow);
  flushRef.current = flushDraftNow;

  const ensureDraft = useCallback((): Promise<Draft> => {
    return runDraftWrite(async () => {
      if (draftRef.current) return draftRef.current;
      // 助手态里的截图附件草稿不带入对话文字。
      const body = activeRef.current ? "" : textRef.current;
      const contextJson = currentContextJson(false);
      const saved = await api.saveDraft(newOperationId(), {
        ownerKey: draftOwnerRef.current,
        body,
        contextJson,
        localOnly: localOnlyRef.current,
        baseVersion: null,
      });
      draftRef.current = saved;
      setDraft(saved);
      lastSavedRef.current = { body, contextJson };
      draftFailedRef.current = false;
      clearEmergencyDraft(draftOwnerRef.current);
      setSaveState("saved");
      setRecovered(false);
      onDraftChangedRef.current?.();
      return saved;
    });
  }, [runDraftWrite, currentContextJson]);

  // ---------------------------------------------------------------- 助手临时对话（第一阶段）

  const enterAssistant = useCallback(
    (preEntryText: string) => {
      if (activeRef.current) return;
      const snapshot: PreEntrySnapshot = { text: preEntryText, todo: todoRef.current };
      preEntryRef.current = snapshot;
      dismissTransientFeedback();
      clearTimers();
      // 先把进入前的普通草稿保存在本机（若原本有正文），对话内容之后不再写入草稿。
      if (preEntryText.trim() !== "") {
        void persistDraft(false);
      }
      // 进入助手时把原草稿暂存到内存并清空输入框，Esc 时原样恢复。
      textRef.current = "";
      setText("");
      if (textareaRef.current) textareaRef.current.style.height = "auto";
      agentSeqRef.current += 1;
      agentPreparingRef.current = false;
      agentRef.current = { kind: "idle" };
      setAgent({ kind: "idle" });
      setPausedNotice(null);
      setError(null);
      turnsRef.current = [];
      setTurns([]);
      chatFailureRef.current = null;
      setChatFailure(null);
      modelHistoryRef.current = [];
      contextRefsRef.current = [];
      conversationIdRef.current = `chat-${newOperationId()}`;
      setTodo(false);
      setParse(null);
      setActiveBoth(true);
    },
    [clearTimers, persistDraft, setActiveBoth],
  );

  const exitAssistant = useCallback(
    (restore: boolean, keepText?: string, suppressAuto?: boolean) => {
      const phase = agentRef.current;
      if (phase.kind === "processing") {
        cancelledRequestsRef.current.add(phase.requestId);
        void api.cancelAgentRequest(phase.requestId).catch(() => undefined);
      }
      for (const turn of turnsRef.current) {
        if (turn.status === "processing" && turn.requestId) {
          cancelledRequestsRef.current.add(turn.requestId);
          void api.cancelAgentRequest(turn.requestId).catch(() => undefined);
        }
      }
      agentSeqRef.current += 1;
      agentPreparingRef.current = false;
      agentRef.current = { kind: "idle" };
      setAgent({ kind: "idle" });
      setPausedNotice(null);
      turnsRef.current = [];
      setTurns([]);
      chatFailureRef.current = null;
      setChatFailure(null);
      modelHistoryRef.current = [];
      contextRefsRef.current = [];
      conversationIdRef.current = null;
      const pre = preEntryRef.current;
      preEntryRef.current = null;
      if (restore) {
        const nextText = pre?.text ?? "";
        textRef.current = nextText;
        setText(nextText);
        setTodo(pre?.todo ?? false);
        setParse(null);
        suppressAutoRef.current = false;
      } else if (keepText !== undefined) {
        textRef.current = keepText;
        setText(keepText);
        if (suppressAuto) suppressAutoRef.current = true;
      }
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
      }
      setActiveBoth(false);
      setComposeTick((tick) => tick + 1);
      textareaRef.current?.focus();
    },
    [setActiveBoth],
  );

  const updateContextFromResult = useCallback((result: AssistantChatResult) => {
    const refs: SourceRef[] = [];
    if (result.evidence.length > 0) {
      for (const entry of result.evidence) {
        refs.push({
          kind: entry.sourceKind,
          id: entry.sourceId,
          version: entry.sourceVersion,
        });
      }
    }
    if (result.record) {
      refs.push({ kind: result.record.kind, id: result.record.id, version: result.record.version });
    }
    if (result.schedule && result.schedule.items.length > 0) {
      for (const item of result.schedule.items) {
        refs.push({ kind: "item", id: item.id, version: item.version });
      }
    }
    if (refs.length === 0) {
      if (["search", "read", "schedule"].includes(result.kind)) contextRefsRef.current = [];
      return;
    }
    const deduped: SourceRef[] = [];
    for (const reference of refs) {
      if (!deduped.some((existing) => existing.kind === reference.kind && existing.id === reference.id)) {
        deduped.push(reference);
      }
    }
    contextRefsRef.current = deduped.slice(0, 12);
  }, []);

  const restoreFailedMessage = useCallback((message: string, detail: string) => {
    const failure: ChatFailureView = { message: detail, original: message };
    chatFailureRef.current = failure;
    setChatFailure(failure);
    if (!textRef.current) {
      textRef.current = message;
      setText(message);
    }
  }, []);

  const runTurnRequest = useCallback(
    async (turnId: string, input: AssistantChatInput) => {
      const requestId = input.requestId ?? newRequestId();
      const finalInput: AssistantChatInput = { ...input, requestId };
      const seq = (agentSeqRef.current += 1);
      const existingTurn = turnsRef.current.find((turn) => turn.id === turnId);
      const userMessage = existingTurn?.user ?? finalInput.message;
      updateTurn(turnId, (previous) => ({
        ...previous,
        status: "processing",
        requestId,
        result: undefined,
        baseInput: finalInput,
        actionMessage: null,
      }));
      try {
        const result = await api.agentChat(finalInput);
        if (seq !== agentSeqRef.current || cancelledRequestsRef.current.has(requestId)) return;
        updateTurn(turnId, (previous) => {
          const next: AssistantTurnView = {
            ...previous,
            status: result.status === "cancelled" ? "cancelled" : "done",
            requestId: undefined,
            result,
            baseInput: finalInput,
          };
          if (result.kind === "action" && result.action) {
            next.actionEdits = {};
            next.actionOpId = newOperationId();
            next.actionBusy = false;
            next.actionAccepted = false;
            next.actionCancelled = false;
            next.actionStale = false;
            next.actionMessage = null;
          }
          if (result.kind === "clarify") {
            next.selectedOptions = [];
            next.baseInput = { ...finalInput, selectedTargets: undefined };
          }
          if (result.kind === "scope") {
            next.excludedIds = [];
          }
          if (result.kind === "chat") {
            next.copied = false;
            next.saved = false;
          }
          return next;
        });
        updateContextFromResult(result);
        if (result.kind === "chat" && result.usedModel && !finalInput.confirmContext && result.answer) {
          modelHistoryRef.current = [
            ...modelHistoryRef.current,
            { role: "user", content: finalInput.message },
            { role: "assistant", content: result.answer },
          ].slice(-12);
        }
        if (result.status === "cancelled" && !textRef.current) {
          textRef.current = userMessage;
          setText(userMessage);
        }
      } catch (err) {
        if (seq !== agentSeqRef.current) return;
        if (cancelledRequestsRef.current.has(requestId) || isIpcCode(err, "REQUEST_CANCELLED")) {
          setTurnsBoth(turnsRef.current.filter((turn) => turn.id !== turnId));
          if (!textRef.current) {
            textRef.current = userMessage;
            setText(userMessage);
          }
          return;
        }
        setTurnsBoth(turnsRef.current.filter((turn) => turn.id !== turnId));
        restoreFailedMessage(userMessage, errorText(err));
        textareaRef.current?.focus();
      }
    },
    [restoreFailedMessage, setTurnsBoth, updateContextFromResult, updateTurn],
  );

  const submitChatMessage = useCallback(
    async (rawMessage: string) => {
      const message = rawMessage.trim();
      if (!message) return;
      if (!conversationIdRef.current) {
        conversationIdRef.current = `chat-${newOperationId()}`;
      }
      const turnId = newOperationId();
      const input: AssistantChatInput = {
        requestId: newRequestId(),
        conversationId: conversationIdRef.current,
        message,
        history: modelHistoryRef.current.length > 0 ? [...modelHistoryRef.current] : undefined,
        contextRefs: contextRefsRef.current.length > 0 ? [...contextRefsRef.current] : undefined,
        origin: embeddedRef.current ? "dock_home" : "quick_bar",
      };
      textRef.current = "";
      setText("");
      if (textareaRef.current) textareaRef.current.style.height = "auto";
      setChatFailureBoth(null);
      const turn: AssistantTurnView = {
        id: turnId,
        user: message,
        status: "processing",
        requestId: input.requestId,
        baseInput: input,
      };
      setTurnsBoth([...turnsRef.current, turn]);
      await runTurnRequest(turnId, input);
    },
    [runTurnRequest, setChatFailureBoth, setTurnsBoth],
  );

  const cancelChatTurn = useCallback(
    (turnId: string) => {
      const turn = turnsRef.current.find((entry) => entry.id === turnId);
      if (!turn || turn.status !== "processing") return;
      if (turn.requestId) {
        cancelledRequestsRef.current.add(turn.requestId);
        void api.cancelAgentRequest(turn.requestId).catch(() => undefined);
      }
      agentSeqRef.current += 1;
      setTurnsBoth(turnsRef.current.filter((entry) => entry.id !== turnId));
      if (!textRef.current) {
        textRef.current = turn.user;
        setText(turn.user);
      }
      show("请求已取消，原文已保留。", { tone: "info", durationMs: 2000 });
      textareaRef.current?.focus();
    },
    [setTurnsBoth, show],
  );

  const retryChat = useCallback(() => {
    const failure = chatFailureRef.current;
    if (!failure) return;
    setChatFailureBoth(null);
    if (!textRef.current) {
      textRef.current = failure.original;
      setText(failure.original);
    }
    void submitChatMessage(failure.original);
  }, [setChatFailureBoth, submitChatMessage]);

  const saveTextAsNote = useCallback(
    async (textValue: string, onSaved?: () => void, localOnly = false): Promise<boolean> => {
      const opId = newOperationId();
      try {
        const day = defaultDayRef.current === undefined ? todayIso() : defaultDayRef.current;
        const note = await api.createNote(opId, {
          title: "",
          body: textValue,
          day,
          color: "ivory",
          localOnly,
          searchable: true,
        } satisfies CreateNoteInput);
        onSaved?.();
        show("已记为便签", {
          tone: "success",
          action: {
            label: "撤销",
            onClick: async () => {
              try {
                await undoOperation(opId);
                dismiss();
              } catch (err) {
                show("撤销失败", { tone: "error", detail: errorText(err) });
              }
            },
          },
        });
        onSavedRef.current?.(note);
        return true;
      } catch (err) {
        show("记为便签失败", { tone: "error", detail: errorText(err) });
        return false;
      }
    },
    [dismiss, show],
  );

  const copyTurnText = useCallback(
    async (turnId: string, textValue: string) => {
      const ok = await copyText(textValue);
      if (ok) {
        show("已复制回答", { tone: "success", durationMs: 2000 });
        updateTurn(turnId, (previous) => ({ ...previous, copied: true }));
      } else {
        show("剪贴板不可用，请手动选择文字复制", { tone: "error" });
      }
    },
    [show, updateTurn],
  );

  const saveTurnAsNote = useCallback(
    async (turnId: string, textValue: string) => {
      const turn = turnsRef.current.find(t => t.id === turnId);
      if (!turn?.result || turn.saved) return;
      const {record, evidence, schedule} = turn.result;
      const localOnly = !!(record?.localOnly || evidence.some(e => e.localOnly) ||
        schedule?.items.some(item => item.localOnly));
      updateTurn(turnId, previous => ({ ...previous, saved: true }));
      if (!await saveTextAsNote(textValue, undefined, localOnly)) {
        updateTurn(turnId, previous => ({ ...previous, saved: false }));
      }
    },
    [saveTextAsNote, updateTurn],
  );

  const continueAsking = useCallback(() => {
    setChatFailureBoth(null);
    textareaRef.current?.focus();
  }, [setChatFailureBoth]);

  const toggleClarifyOption = useCallback(
    (turnId: string, key: string) => {
      updateTurn(turnId, (previous) => {
        const current = previous.selectedOptions ?? [];
        const multi = previous.result?.clarify?.multiSelect ?? false;
        if (multi) {
          return {
            ...previous,
            selectedOptions: current.includes(key)
              ? current.filter((value) => value !== key)
              : [...current, key],
          };
        }
        return { ...previous, selectedOptions: [key] };
      });
    },
    [updateTurn],
  );

  const submitClarify = useCallback(
    (turnId: string) => {
      const turn = turnsRef.current.find((entry) => entry.id === turnId);
      if (!turn || !turn.baseInput || !turn.result?.clarify || turnsRef.current.some(t=>t.status === "processing")) return;
      const clarify = turn.result.clarify;
      const selected = turn.selectedOptions ?? [];
      if (clarify.options.length > 0 && selected.length === 0) return;
      const targets = selected.map((key) => {
        const separator = key.indexOf(":");
        return { kind: key.slice(0, separator), id: key.slice(separator + 1) };
      });
      const nextInput: AssistantChatInput = {
        ...turn.baseInput,
        requestId: newRequestId(),
        selectedTargets: targets.length > 0 ? targets : undefined,
      };
      void runTurnRequest(turnId, nextInput);
    },
    [runTurnRequest],
  );

  const confirmScope = useCallback(
    (turnId: string) => {
      const turn = turnsRef.current.find((entry) => entry.id === turnId);
      if (!turn || !turn.baseInput || turnsRef.current.some(t=>t.status === "processing")) return;
      const excluded = turn.excludedIds ?? [];
      const preview = turn.result?.preview;
      if (!preview) return;
      const nextInput: AssistantChatInput = {
        ...turn.baseInput,
        contextRefs: preview.items.map(({kind,id,version}) => ({kind,id,version})),
        history: undefined,
        requestId: newRequestId(),
        excludeSourceIds: excluded.length > 0 ? excluded : undefined,
        confirmContext: true,
      };
      void runTurnRequest(turnId, nextInput);
    },
    [runTurnRequest],
  );

  const cancelScopeTurn = useCallback(
    (turnId: string) => {
      const turn = turnsRef.current.find((entry) => entry.id === turnId);
      setTurnsBoth(turnsRef.current.filter((entry) => entry.id !== turnId));
      if (turn && !textRef.current) {
        textRef.current = turn.user;
        setText(turn.user);
      }
      textareaRef.current?.focus();
    },
    [setTurnsBoth],
  );

  const toggleScopeExclusion = useCallback(
    (turnId: string, id: string) => {
      updateTurn(turnId, (previous) => {
        const current = previous.excludedIds ?? [];
        return {
          ...previous,
          excludedIds: current.includes(id)
            ? current.filter((value) => value !== id)
            : [...current, id],
        };
      });
    },
    [updateTurn],
  );

  const updateActionEdits = useCallback(
    (turnId: string, patch: Partial<AssistantActionEdits>) => {
      updateTurn(turnId, (previous) => ({
        ...previous,
        actionEdits: { ...(previous.actionEdits ?? {}), ...patch },
        actionMessage: null,
      }));
    },
    [updateTurn],
  );

  const confirmActionTurn = useCallback(
    async (turnId: string) => {
      const turn = turnsRef.current.find((entry) => entry.id === turnId);
      const action = turn?.result?.action;
      if (!turn || !action || turn.actionBusy || turn.actionStale || turn.actionAccepted || turn.actionCancelled) return;
      const opId = turn.actionOpId ?? newOperationId();
      const edits =
        turn.actionEdits && Object.keys(turn.actionEdits).length > 0 ? turn.actionEdits : undefined;
      updateTurn(turnId, (previous) => ({
        ...previous,
        actionOpId: opId,
        actionBusy: true,
        actionMessage: null,
      }));
      try {
        const confirmed = await api.confirmAssistantAction(
          opId,
          action.actionId,
          action.baseVersion,
          edits,
        );
        updateTurn(turnId, (previous) => ({
          ...previous,
          actionBusy: false,
          actionAccepted: true,
          actionStale: false,
          actionMessage: confirmed.summary,
        }));
        onTaskSavedRef.current?.();
        if (confirmed.note) onSavedRef.current?.(confirmed.note);
        show("已执行", {
          tone: "success",
          detail: confirmed.summary,
          action: {
            label: "撤销",
            onClick: async () => {
              try {
                await undoOperation(opId);
                dismiss();
                show("已撤销", { tone: "info", durationMs: 2000 });
              } catch (err) {
                show("撤销失败", { tone: "error", detail: errorText(err) });
              }
            },
          },
        });
      } catch (err) {
        const conflict = isIpcCode(err, "VERSION_CONFLICT");
        updateTurn(turnId, (previous) => ({
          ...previous,
          actionBusy: false,
          actionStale: conflict || previous.actionStale,
          actionMessage: conflict
            ? "目标版本已变化，请点击「重新预览」核对最新版本后再确认。"
            : errorText(err),
        }));
      }
    },
    [dismiss, show, updateTurn],
  );

  const refreshActionTurn = useCallback(
    async (turnId: string) => {
      const turn = turnsRef.current.find((entry) => entry.id === turnId);
      const action = turn?.result?.action;
      if (!turn || !action || turn.actionBusy) return;
      const edits =
        turn.actionEdits && Object.keys(turn.actionEdits).length > 0 ? turn.actionEdits : undefined;
      updateTurn(turnId, (previous) => ({ ...previous, actionBusy: true, actionMessage: null }));
      try {
        const refreshed = await api.refreshAssistantAction(action.actionId, edits);
        updateTurn(turnId, (previous) =>
          previous.result?.action
            ? {
                ...previous,
                actionBusy: false,
                actionStale: false,
                actionMessage: "已按最新版本重新生成预览，请核对后再次确认。",
                result: { ...previous.result, action: refreshed },
              }
            : { ...previous, actionBusy: false },
        );
      } catch (err) {
        updateTurn(turnId, (previous) => ({
          ...previous,
          actionBusy: false,
          actionMessage: errorText(err),
        }));
      }
    },
    [updateTurn],
  );

  const cancelActionTurn = useCallback(
    async (turnId: string) => {
      const turn = turnsRef.current.find((entry) => entry.id === turnId);
      const action = turn?.result?.action;
      if (!turn || !action || turn.actionBusy || turn.actionAccepted || turn.actionCancelled) return;
      updateTurn(turnId, (previous) => ({ ...previous, actionBusy: true, actionMessage: null }));
      try {
        await api.cancelAssistantAction(newOperationId(), action.actionId);
        updateTurn(turnId, (previous) => ({
          ...previous,
          actionBusy: false,
          actionCancelled: true,
          actionMessage: null,
        }));
      } catch (err) {
        updateTurn(turnId, (previous) => ({
          ...previous,
          actionBusy: false,
          actionMessage: errorText(err),
        }));
      }
    },
    [updateTurn],
  );

  // ---------------------------------------------------------------- WP-04 显式指令闭环

  const runAgentRequest = useCallback(
    async (kind: "command" | "polish", input: AgentTaskInput) => {
      const requestId = input.requestId ?? newRequestId();
      const finalInput: AgentTaskInput = { ...input, requestId };
      const seq = (agentSeqRef.current += 1);
      setAgentBoth({ kind: "processing", requestId });
      clearTimers();
      void persistDraft(false);
      try {
        const result =
          kind === "command"
            ? await api.agentRunCommand(finalInput)
            : await api.agentPolish(finalInput);
        if (seq !== agentSeqRef.current || cancelledRequestsRef.current.has(requestId)) return;
        if (result.status === "cancelled" || result.status === "discarded") {
          setAgentBoth({
            kind: "error",
            message:
              result.message ??
              (result.status === "cancelled"
                ? "请求已取消，原文已保留。"
                : "结果已失效，原文已保留。"),
            cancelled: result.status === "cancelled",
          });
          return;
        }
        if (result.recall?.results?.length) {
          const refs: SourceRef[] = [];
          for (const entry of result.recall.results) {
            if (
              !refs.some(
                (existing) => existing.kind === entry.sourceKind && existing.id === entry.sourceId,
              )
            ) {
              refs.push({
                kind: entry.sourceKind,
                id: entry.sourceId,
                version: entry.sourceVersion,
              });
            }
          }
          contextRefsRef.current = refs.slice(0, 12);
        }
        setAgentBoth({
          kind: "result",
          result,
          selectedCandidates: result.triage ? result.triage.candidates.map((_, index) => index) : [],
          selectedSteps: result.prep ? result.prep.steps.map((_, index) => index) : [],
        });
      } catch (err) {
        if (seq !== agentSeqRef.current || cancelledRequestsRef.current.has(requestId)) return;
        const cancelled = isIpcCode(err, "REQUEST_CANCELLED");
        setAgentBoth({
          kind: "error",
          message: cancelled ? "请求已取消，原文已保留。" : errorText(err),
          cancelled,
        });
      }
    },
    [clearTimers, persistDraft, setAgentBoth],
  );

  const submitAgentCommand = useCallback(async () => {
    const phase = agentRef.current;
    if (phase.kind === "processing" || phase.kind === "preview" || agentPreparingRef.current) return;
    if (turnsRef.current.some((turn) => turn.status === "processing")) return;
    if (busyRef.current) return;
    const raw = textRef.current.trim();
    const savedAttachment = attachmentsRef.current.find(
      (item) => item.status === "saved" && item.attachment,
    );
    // 空指令 Enter 不发送。
    if (!raw && !savedAttachment) return;
    if (isTodayExport(raw)) {
      agentPreparingRef.current = true;
      try {
        show(await exportMessage(), { tone:"success", durationMs:8000 });
        if (activeRef.current && textRef.current.trim() === raw) {
          textRef.current = "";
          setText("");
          if (textareaRef.current) textareaRef.current.style.height = "auto";
        }
      }
      catch(e){setError(errorText(e))}
      finally { agentPreparingRef.current=false; }
      return;
    }
    if (/^(?:请|帮我)?(?:导入|导出)/.test(raw)) {
      setError("可输入「导出今日便签 md」生成本地文件。暂不支持导入，指令未发送。"); return;
    }
    // 普通问答、本地检索/日程/读取、新建/修改提案统一走临时多轮对话；
    // 只有明确写出「润色/翻译/准备/分拣」的指令沿用旧受限流程。
    if (raw && explicitAgentKind(raw) === null) {
      await submitChatMessage(raw);
      return;
    }
    agentPreparingRef.current = true;
    clearTimers();
    await persistDraft(false);
    if (!activeRef.current || raw!==textRef.current.trim()) { agentPreparingRef.current=false;return; }
    const requestId = newRequestId();
    const baseInput: AgentTaskInput = {
      requestId,
      trigger: "explicit",
      command: raw || undefined,
      draftId: draftRef.current?.id ?? undefined,
      attachmentId: savedAttachment?.attachment?.id ?? undefined,
      origin: "quick_bar",
    };
    try {
      // 先做本地范围预览（0 模型请求）：涉及 OCR 文本或多条历史来源时展示「将发送…」核对条。
      const preview = await api.previewOutboundScope(baseInput);
      agentPreparingRef.current = false;
      if (preview.requiresConfirmation) {
        setAgentBoth({ kind: "preview", preview, input: baseInput, excludedIds: [] });
        return;
      }
      await runAgentRequest("command", baseInput);
    } catch (err) {
      agentPreparingRef.current = false;
      setAgentBoth({ kind: "error", message: errorText(err) });
    }
  }, [clearTimers, persistDraft, runAgentRequest, setAgentBoth, submitChatMessage]);

  const submitAgentCommandRef = useRef(submitAgentCommand);
  submitAgentCommandRef.current = submitAgentCommand;

  const confirmPreview = useCallback(() => {
    const phase = agentRef.current;
    if (phase.kind !== "preview") return;
    const input: AgentTaskInput =
      phase.excludedIds.length > 0
        ? { ...phase.input, excludeSourceIds: phase.excludedIds }
        : { ...phase.input };
    void runAgentRequest("command", input);
  }, [runAgentRequest]);

  const cancelAgent = useCallback(
    (requestId: string) => {
      cancelledRequestsRef.current.add(requestId);
      agentSeqRef.current += 1;
      void api.cancelAgentRequest(requestId).catch(() => undefined);
      setAgentBoth({ kind: "error", message: "请求已取消，原文已保留。", cancelled: true });
    },
    [setAgentBoth],
  );

  const retryAgent = useCallback(() => {
    setAgentBoth({ kind: "idle" });
    void submitAgentCommandRef.current?.();
  }, [setAgentBoth]);

  const copyAgentText = useCallback(
    async (value: string, successLabel: string): Promise<boolean> => {
      const ok = await copyText(value);
      if (ok) {
        show(successLabel, { tone: "success", durationMs: 2000 });
      } else {
        show("剪贴板不可用，请手动选择文字复制", { tone: "error" });
      }
      return ok;
    },
    [show],
  );

  const runPolishAgain = useCallback(
    (result: AgentResult, style: PolishStyle) => {
      const polish = result.polish;
      if (!polish) return;
      void runAgentRequest("polish", {
        requestId: newRequestId(),
        trigger: "explicit",
        task: "polish",
        text: polish.polished,
        style,
        origin: "quick_bar",
      });
    },
    [runAgentRequest],
  );

  const refreshPausedNotice = useCallback(async (kind: string) => {
    try {
      const pauses = await api.getAssistantPauses();
      const paused = pauses.find((pause) => pause.kind === kind && pause.paused) ?? null;
      setPausedNotice(paused);
      return paused;
    } catch {
      setPausedNotice(null);
      return null;
    }
  }, []);

  const adoptTriageResult = useCallback(
    async (result: AgentResult, selected: number[]) => {
      const proposalId = result.proposalId ?? result.triage?.proposalId;
      if (!proposalId) {
        show("没有可采纳的提案", { tone: "info" });
        return;
      }
      if (selected.length === 0) {
        show("请至少勾选一项候选", { tone: "info" });
        return;
      }
      const opId = newOperationId();
      try {
        const adopted = await api.adoptTriageCandidates(
          opId,
          proposalId,
          result.proposalBaseVersion ?? 0,
          selected,
        );
        updateAgent((previous) =>
          previous.kind === "result" ? { ...previous, accepted: true } : previous,
        );
        show(
          `已采纳 ${adopted.items.length} 项${
            adopted.skippedDuplicates > 0 ? `（跳过重复 ${adopted.skippedDuplicates} 项）` : ""
          }`,
          {
            tone: "success",
            action: {
              label: "撤销",
              onClick: async () => {
                try {
                  await undoOperation(opId);
                  dismiss();
                } catch (err) {
                  show("撤销失败", { tone: "error", detail: errorText(err) });
                }
              },
            },
          },
        );
      } catch (err) {
        show("采纳失败", { tone: "error", detail: errorText(err) });
      }
    },
    [dismiss, show, updateAgent],
  );

  const acceptPrepProposal = useCallback(
    async (proposalId: string, baseVersion: number) => {
      try {
        await api.acceptProposal(newOperationId(), proposalId, baseVersion);
        updateAgent((previous) =>
          previous.kind === "result" ? { ...previous, accepted: true } : previous,
        );
        show("已采纳准备建议", { tone: "success" });
      } catch (err) {
        show("采纳失败", { tone: "error", detail: errorText(err) });
      }
    },
    [show, updateAgent],
  );

  const ignoreAgentProposal = useCallback(
    async (kind: string, proposalId: string, baseVersion: number) => {
      try {
        await api.ignoreProposal(newOperationId(), proposalId, baseVersion);
      } catch (err) {
        show("忽略失败", { tone: "error", detail: errorText(err) });
        return;
      }
      updateAgent((previous) =>
        previous.kind === "result" ? { ...previous, ignored: true } : previous,
      );
      const paused = await refreshPausedNotice(kind);
      if (paused) {
        show("已忽略；同类主动建议连续忽略 3 次，已暂缓 7 天", {
          tone: "info",
          detail: "可在结果区或提案槽手动恢复",
        });
      } else {
        show("已忽略", { tone: "info", durationMs: 2000 });
      }
    },
    [refreshPausedNotice, show, updateAgent],
  );

  const resumePausedSuggestions = useCallback(async () => {
    if (!pausedNotice) return;
    try {
      await api.resumeAssistantSuggestions(pausedNotice.kind);
      setPausedNotice(null);
      show("已恢复该类主动建议", { tone: "success", durationMs: 2000 });
    } catch (err) {
      show("恢复失败", { tone: "error", detail: errorText(err) });
    }
  }, [pausedNotice, show]);

  const openRecallSource = useCallback(
    (entry: RecallEntry) => {
      if (onOpenSourceRef.current) {
        onOpenSourceRef.current(entry);
        return;
      }
      if (entry.noteId) {
        void api
          .openNoteWindow(entry.noteId, false)
          .catch((err) => show("打开来源失败", { tone: "error", detail: errorText(err) }));
        return;
      }
      show("该来源是独立待办，无关联便签", { tone: "info", detail: entry.title });
    },
    [show],
  );

  const attachmentRead = useRef(0);
  const refreshAttachments = useCallback(async (draftId: string) => {
    if (draftRef.current?.id !== draftId) return;
    const read = ++attachmentRead.current;
    try {
      const list = await api.listAttachments(undefined, draftId);
      const views = await Promise.all(
        list.map(async (attachment): Promise<DraftAttachmentView> => {
          let dataUrl: string | undefined;
          try {
            const preview = await api.readAttachmentPreview(attachment.id);
            dataUrl = preview.dataUrl;
          } catch {
            dataUrl = undefined;
          }
          return { key: attachment.id, status: "saved", dataUrl, name: attachment.relPath, attachment };
        }),
      );
      if (draftRef.current?.id !== draftId || read !== attachmentRead.current) return;

      setAttachments((previous) => {
        const previousById = new Map(previous.map((item) => [item.key, item]));
        const merged = views.map((view) => {
          const existing = previousById.get(view.key);
          if (!existing) return view;
          return {
            ...view,
            name: existing.name,
            dataUrl: existing.dataUrl ?? view.dataUrl,
          };
        });
        const pending = previous.filter((item) => item.status !== "saved");
        return [...merged, ...pending];
      });
    } catch {
      // 预览加载失败不影响草稿正文
    }
  }, []);

  const applyDraft = useCallback(
    (existing: Draft, markRecovered = true) => {
      draftRef.current = existing;
      setDraft(existing);
      localOnlyRef.current = existing.localOnly;
      setRestoredLocalOnly(existing.localOnly);
      textRef.current = existing.body;
      setText(existing.body);
      lastCheckedValueRef.current = existing.body;
      const context = parseJsonSafe<{
        commandActive?: boolean;
        todo?: boolean;
        color?: string;
        day?: string;
        todoDay?: string;
        todoDueAt?: number | null;
        todoTime?: string;
        todoQuick?: QuickReminderKind | null;
        todoRemind?: boolean;
        todoRemindAt?: number | null;
        todoRemindOffsetMin?: number | null;
      }>(existing.contextJson, {});
      setTodo(Boolean(context.todo) && !context.commandActive);
      if (typeof context.color === "string" && context.color) {
        setColor(context.color === NONE_COLOR ? NONE_COLOR : context.color);
      }
      if (typeof context.day === "string" && context.day) {
        setEntryDay(context.day);
        entryDayRef.current = context.day;
        if (!context.todoDay) {
          setTodoDay(context.day);
          todoDayRef.current = context.day;
        }
      }
      let restoredTodoDay = context.todoDay || context.day || entryDayRef.current;
      if (typeof context.todoDay === "string") {
        const nextTodoDay = context.todoDay || context.day || entryDayRef.current;
        restoredTodoDay = nextTodoDay;
        setTodoDay(nextTodoDay);
        todoDayRef.current = nextTodoDay;
      }
      const restoredDue =
        typeof context.todoDueAt === "number"
          ? context.todoDueAt
          : typeof context.todoTime === "string" && context.todoTime
            ? localDateTimeMs(restoredTodoDay, context.todoTime)
            : null;
      setTodoDueAt(restoredDue);
      todoDueAtRef.current = restoredDue;
      if (typeof context.todoRemind === "boolean") {
        const explicitRemindAt =
          typeof context.todoRemindAt === "number" ? context.todoRemindAt : null;
        const explicitOffset =
          typeof context.todoRemindOffsetMin === "number" ? context.todoRemindOffsetMin : null;
        // 旧草稿只记布尔提醒：A.1 不再自动沿用截止时间或补 09:00，需重新明确选择提醒时刻。
        const hasExplicitRemind = context.todoRemind && (explicitRemindAt !== null || explicitOffset !== null);
        setTodoRemind(hasExplicitRemind);
        todoRemindRef.current = hasExplicitRemind;
        setTodoRemindAt(explicitRemindAt);
        todoRemindAtRef.current = explicitRemindAt;
        setTodoRemindOffsetMin(explicitOffset);
        todoRemindOffsetMinRef.current = explicitOffset;
        const restoredQuick =
          hasExplicitRemind && explicitRemindAt !== null
            ? context.todoQuick === "morning" || context.todoQuick === "afternoon"
              ? context.todoQuick
              : null
            : null;
        setTodoQuick(restoredQuick);
        todoQuickRef.current = restoredQuick;
      }
      setRecovered(markRecovered);
      lastCursorRef.current = { start: existing.body.length, end: existing.body.length };

      const restoreActive = !existing.localOnly && Boolean(context.commandActive) && aiModeRef.current !== "local";
      activeRef.current = restoreActive;
      setActive(restoreActive);
      lastSavedRef.current = { body: existing.body, contextJson: existing.contextJson };
      setSaveState("saved");
      void refreshAttachments(existing.id);
      onDraftChangedRef.current?.();
    },
    [refreshAttachments],
  );

  const applyEmergencySnapshot = useCallback((ownerKey: string): boolean => {
    const snapshot = loadEmergencyDraft(ownerKey);
    if (!snapshot) return false;
    draftRef.current = null;
    setDraft(null);
    draftOwnerRef.current = ownerKey;
    setOwnerOverride(ownerKey);
    localOnlyRef.current = snapshot.localOnly;
    setRestoredLocalOnly(snapshot.localOnly);
    textRef.current = snapshot.body;
    setText(snapshot.body);
    lastCheckedValueRef.current = snapshot.body;
    const context = parseJsonSafe<{
      todo?: boolean;
      color?: string;
      day?: string;
      todoDay?: string;
      todoDueAt?: number | null;
      todoTime?: string;
      todoQuick?: QuickReminderKind | null;
      todoRemind?: boolean;
      todoRemindAt?: number | null;
      todoRemindOffsetMin?: number | null;
    }>(snapshot.contextJson, {});
    setTodo(Boolean(context.todo));
    if (typeof context.color === "string" && context.color) setColor(context.color);
    if (typeof context.day === "string" && context.day) setEntryDay(context.day);
    const nextTodoDay =
      typeof context.todoDay === "string" && context.todoDay
        ? context.todoDay
        : context.day || entryDayRef.current;
    setTodoDay(nextTodoDay);
    todoDayRef.current = nextTodoDay;
    const restoredDue =
      typeof context.todoDueAt === "number"
        ? context.todoDueAt
        : typeof context.todoTime === "string" && context.todoTime
          ? localDateTimeMs(nextTodoDay, context.todoTime)
          : null;
    setTodoDueAt(restoredDue);
    todoDueAtRef.current = restoredDue;
    const hasExplicitRemind =
      Boolean(context.todoRemind) &&
      (typeof context.todoRemindAt === "number" || typeof context.todoRemindOffsetMin === "number");
    const restoredRemindAt = typeof context.todoRemindAt === "number" ? context.todoRemindAt : null;
    const restoredOffset =
      typeof context.todoRemindOffsetMin === "number" ? context.todoRemindOffsetMin : null;
    setTodoRemind(hasExplicitRemind);
    todoRemindRef.current = hasExplicitRemind;
    setTodoRemindAt(restoredRemindAt);
    todoRemindAtRef.current = restoredRemindAt;
    setTodoRemindOffsetMin(restoredOffset);
    todoRemindOffsetMinRef.current = restoredOffset;
    const restoredQuick =
      hasExplicitRemind && restoredRemindAt !== null
        ? context.todoQuick === "morning" || context.todoQuick === "afternoon"
          ? context.todoQuick
          : null
        : null;
    setTodoQuick(restoredQuick);
    todoQuickRef.current = restoredQuick;
    lastSavedRef.current = { body: "", contextJson: "" };
    setSaveState("error");
    setError("上次草稿未能落盘，已从本机暂存恢复当前输入，请检查后重试保存草稿");
    return true;
  }, []);

  const resetComposerState = useCallback(
    (day: string) => {
      clearTimers();
      draftRef.current = null;
      setDraft(null);
      localOnlyRef.current = false;
      setRestoredLocalOnly(false);
      attachmentsRef.current = [];
      setAttachments([]);
      textRef.current = "";
      setText("");
      lastCheckedValueRef.current = "";
      lastCursorRef.current = { start: 0, end: 0 };
      activeRef.current = false;
      setActive(false);
      setTodo(false);
      setColor(NONE_COLOR);
      setTodoDay(day);
      todoDayRef.current = day;
      setTodoDueAt(null);
      todoDueAtRef.current = null;
      setTodoQuick(null);
      todoQuickRef.current = null;
      setTodoRemind(false);
      todoRemindRef.current = false;
      setTodoRemindAt(null);
      todoRemindAtRef.current = null;
      setTodoRemindOffsetMin(null);
      todoRemindOffsetMinRef.current = null;
      setDateOpen(false);
      setTodoCustomOpen(false);
      setQuickLateConfirm(null);
      setTimeBoundary(null);
      setReminderNotice(null);
      setAssistantMoreOpen(false);
      setParse(null);
      setRecovered(false);
      setSaveState("idle");
      setError(null);
      setSavedFeedback(null);
      setInsertUndo(null);
      lastSavedRef.current = null;
      agentPreparingRef.current = false;
      agentSeqRef.current += 1;
      agentRef.current = { kind: "idle" };
      setAgent({ kind: "idle" });
      setPausedNotice(null);
      preEntryRef.current = null;
      conversationIdRef.current = null;
      modelHistoryRef.current = [];
      contextRefsRef.current = [];
      turnsRef.current = [];
      setTurns([]);
      chatFailureRef.current = null;
      setChatFailure(null);
      suppressAutoRef.current = false;
    },
    [clearTimers],
  );

  const loadOwnerDraft = useCallback(
    async (ownerKey: string) => {
      let existing: Draft | null = null;
      try {
        existing = await api.getDraft(ownerKey);
      } catch {
        existing = null;
      }
      if (!existing) {
        if (applyEmergencySnapshot(ownerKey)) return true;
        return false;
      }
      clearTimers();
      await flushRef.current().catch(() => undefined);
      await saveChainRef.current.catch(() => undefined);
      resetComposerState(entryDayRef.current);
      draftOwnerRef.current = ownerKey;
      setOwnerOverride(ownerKey);
      const ctx = parseJsonSafe<{ day?: string }>(existing.contextJson, {});
      if (typeof ctx.day === "string" && ctx.day) {
        setEntryDay(ctx.day);
        entryDayRef.current = ctx.day;
      }
      applyDraft(existing);
      return true;
    },
    [applyDraft, applyEmergencySnapshot, clearTimers, resetComposerState],
  );

  const switchDay = useCallback(
    async (nextDay: string) => {
      if (!nextDay || nextDay === entryDayRef.current) return;
      clearTimers();
      await flushRef.current().catch(() => undefined);
      await saveChainRef.current.catch(() => undefined);
      resetComposerState(nextDay);
      setEntryDay(nextDay);
      entryDayRef.current = nextDay;
      draftOwnerRef.current = `new:${embeddedRef.current ? "dock" : "quick"}:${nextDay}`;
      setOwnerOverride(null);
      const nextOwner = draftOwnerRef.current;
      lastSavedRef.current = {
        body: "",
        contextJson: buildContext(false, aiModeRef.current, false, {
          color: NONE_COLOR,
          day: nextDay,
          todoDay: nextDay,
          todoDueAt: null,
          todoQuick: null,
        }),
      };
      try {
        const existing = await api.getDraft(nextOwner);
        if (existing && draftOwnerRef.current === nextOwner) applyDraft(existing);
        else if (!existing && draftOwnerRef.current === nextOwner) applyEmergencySnapshot(nextOwner);
      } catch {
        // 读取失败保持空草稿
      }
    },
    [applyDraft, applyEmergencySnapshot, clearTimers, resetComposerState],
  );

  // 启动时恢复草稿、附件与指令状态（重新检查模式）
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        let loadOwner = draftOwnerRef.current;
        try {
          const requested = window.localStorage?.getItem("stellajot:loadDraftOwner");
          if (requested) {
            window.localStorage.removeItem("stellajot:loadDraftOwner");
            loadOwner = requested;
          }
        } catch {
          // localStorage 不可用时按默认入口键恢复
        }
        const existing = await api.getDraft(loadOwner);
        if (!alive) return;
        if (existing) {
          if (!userInteractedRef.current) {
            if (loadOwner !== draftOwnerRef.current) {
              draftOwnerRef.current = loadOwner;
              setOwnerOverride(loadOwner);
            }
            applyDraft(existing);
          }
        } else if (!userInteractedRef.current) {
          if (applyEmergencySnapshot(loadOwner)) {
            // 已从本机应急暂存恢复上次未落盘的输入
          } else {
            lastCheckedValueRef.current = "";
            lastSavedRef.current = {
              body: "",
              contextJson: currentContextJson(false),
            };
          }
        }
      } catch {
        // 无 Tauri 环境或草稿读取失败时按空草稿继续
      } finally {
        if (alive) setHydrated(true);
      }
    })();
    return () => {
      alive = false;
    };
    // 只在挂载时恢复一次；切日通过 switchDay 显式刷盘并加载新日期草稿。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 快捷浮窗已挂载但隐藏时，重新显示/聚焦后从 localStorage 取出待恢复草稿键。
  useEffect(() => {
    const check = () => {
      let requested: string | null = null;
      try {
        requested = window.localStorage?.getItem("stellajot:loadDraftOwner") ?? null;
        if (requested) window.localStorage.removeItem("stellajot:loadDraftOwner");
      } catch {
        requested = null;
      }
      if (requested) {
        userInteractedRef.current = false;
        void loadOwnerDraft(requested);
      }
    };
    const onVisibility = () => {
      if (!document.hidden) check();
    };
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [loadOwnerDraft]);

  // 主面板收起前广播立即落盘草稿；收集者等待所有任务并据返回值确认是否可收边。
  useEffect(() => {
    const onFlush = (event: Event) => {
      const detail = (event as CustomEvent<{ tasks?: Array<Promise<boolean>> }>).detail;
      let settle: (ok: boolean) => void = () => undefined;
      const done = new Promise<boolean>((resolve) => {
        settle = resolve;
      });
      const task = (async () => {
        try {
          clearTimers();
          await persistDraft(false);
          return !draftFailedRef.current;
        } catch {
          return false;
        }
      })().then((ok) => {
        settle(ok);
        return ok;
      });
      if (detail && Array.isArray(detail.tasks)) {
        detail.tasks.push(done);
      } else {
        void task;
      }
    };
    window.addEventListener("stellajot:flush", onFlush);
    return () => window.removeEventListener("stellajot:flush", onFlush);
  }, [clearTimers, persistDraft]);

  // 停止输入 500ms 防抖刷盘；持续输入最长每 1.5s 刷盘一次；IME 组合态期间不写盘
  useEffect(() => {
    if (!hydrated) return undefined;
    if (composingRef.current) return undefined;
    const contextJson = buildContext(active, aiMode, todo, {
      color,
      day: entryDay,
      todoDay,
      todoDueAt,
      todoQuick,
      todoRemind,
      todoRemindAt,
      todoRemindOffsetMin,
    });
    const last = lastSavedRef.current;
    if (last && last.body === text && last.contextJson === contextJson) return undefined;
    if (!draftRef.current && text === "" && attachments.length === 0) return undefined;
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void flushRef.current();
    }, 500);
    if (maxTimerRef.current === null) {
      maxTimerRef.current = window.setTimeout(() => {
        maxTimerRef.current = null;
        void flushRef.current();
      }, 1500);
    }
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [text, todo, active, aiMode, hydrated, attachments.length, composeTick, color, entryDay, todoDay, todoDueAt, todoQuick, todoRemind, todoRemindAt, todoRemindOffsetMin]);

  // OCR 完成/删除等事件后刷新当前草稿附件（绑定附件 ID 与版本，迟到结果不会写入其它便签）
  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | null = null;
    void events
      .onOcrDone(() => {
        if (!alive) return;
        const current = draftRef.current;
        if (current) void refreshAttachments(current.id);
      })
      .then((fn) => {
        if (alive) unlisten = fn;
        else fn();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [refreshAttachments]);

  // 失焦/卸载立即刷盘，避免关闭浮窗丢失草稿；同时释放本窗口所有临时操作保护。
  useEffect(() => {
    return () => {
      clearTimers();
      if (savedFeedbackTimerRef.current !== null) window.clearTimeout(savedFeedbackTimerRef.current);
      if (autoCollapseTimerRef.current !== null) window.clearTimeout(autoCollapseTimerRef.current);
      if (insertUndoTimerRef.current !== null) window.clearTimeout(insertUndoTimerRef.current);
      compositionDeferRef.current?.end();
      compositionDeferRef.current = null;
      screenshotDeferRef.current?.end();
      screenshotDeferRef.current = null;
      draggingDeferRef.current?.end();
      draggingDeferRef.current = null;
      const release = fileDialogReleaseRef.current;
      fileDialogReleaseRef.current = null;
      release?.();
      void flushRef.current();
    };
  }, [clearTimers]);

  // 窗口失焦/隐藏时主动刷新草稿（系统级失焦可能不触发 textarea onBlur）
  useEffect(() => {
    const onWindowBlur = () => {
      void flushRef.current();
    };
    const onVisibility = () => {
      if (document.hidden) void flushRef.current();
    };
    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // 普通输入时防抖调用本地时间解析（仅本地，不触发模型）
  useEffect(() => {
    if (aiActive || active) {
      setParse(null);
      return undefined;
    }
    const value = text.trim();
    if (!value) {
      setParse(null);
      return undefined;
    }
    let alive = true;
    const timer = window.setTimeout(() => {
      api
        .parseTime(value)
        .then((result) => {
          if (alive) setParse(result);
        })
        .catch(() => {
          if (alive) setParse(null);
        });
    }, 350);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [text, aiActive, active]);

  const insertTextAtCursor = useCallback((insertion: string) => {
    dismissSavedFeedback();
    const current = textRef.current;
    const max = current.length;
    const cursor = lastCursorRef.current;
    const start = Math.max(0, Math.min(cursor.start, max));
    const end = Math.max(start, Math.min(cursor.end, max));
    const next = current.slice(0, start) + insertion + current.slice(end);
    const undoState: InsertUndoState = {
      before: current,
      after: next,
      caretBefore: start,
      caretAfter: start + insertion.length,
      inserted: insertion,
    };
    setInsertUndo(undoState);
    if (insertUndoTimerRef.current !== null) window.clearTimeout(insertUndoTimerRef.current);
    insertUndoTimerRef.current = window.setTimeout(() => {
      insertUndoTimerRef.current = null;
      setInsertUndo(null);
    }, 5000);
    textRef.current = next;
    setText(next);
    lastCheckedValueRef.current = next;
    lastCursorRef.current = { start: undoState.caretAfter, end: undoState.caretAfter };
    userInteractedRef.current = true;
    setRecovered(false);
    requestAnimationFrame(() => {
      const element = textareaRef.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(undoState.caretAfter, undoState.caretAfter);
    });
  }, []);

  const undoInsert = useCallback(() => {
    const state = insertUndo;
    if (!state) return;
    if (textRef.current !== state.after) {
      setError("正文已变化，无法撤销本次插入");
      return;
    }
    textRef.current = state.before;
    setText(state.before);
    lastCheckedValueRef.current = state.before;
    lastCursorRef.current = { start: state.caretBefore, end: state.caretBefore };
    setInsertUndo(null);
    if (insertUndoTimerRef.current !== null) {
      window.clearTimeout(insertUndoTimerRef.current);
      insertUndoTimerRef.current = null;
    }
    requestAnimationFrame(() => {
      const element = textareaRef.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(state.caretBefore, state.caretBefore);
    });
  }, [insertUndo]);

  const uploading = useRef(0);

  const uploadDataUrl = useCallback(
    async (dataUrl: string, name: string, replaceKey?: string) => {
      dismissTransientFeedback();
      uploading.current++;
      const tempKey = replaceKey ?? `pending-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      if (replaceKey) {
        setAttachments((previous) =>
          previous.map((item) =>
            item.key === replaceKey ? { ...item, status: "saving", error: undefined } : item,
          ),
        );
      } else {
        const view: DraftAttachmentView = {
          key: tempKey,
          status: "saving",
          dataUrl,
          name,
        };
        setAttachments((previous) => [...previous, view]);
      }
      try {
        const targetDraft = await ensureDraft();
        const attachment = await api.addAttachmentBytes(
          newOperationId(),
          { draftId: targetDraft.id },
          name,
          dataUrl,
        );
        setAttachments((previous) =>
          previous.map((item) =>
            item.key === tempKey
              ? {
                  key: attachment.id,
                  status: "saved",
                  dataUrl,
                  name,
                  attachment,
                }
              : item,
          ),
        );
        void api
          .runOcrJobs(4)
          .then(() => refreshAttachments(targetDraft.id))
          .catch(() => undefined);
        setError(null);
        onDraftChangedRef.current?.();
      } catch (err) {
        setAttachments((previous) =>
          previous.map((item) =>
            item.key === tempKey
              ? { ...item, status: "error", error: errorText(err) }
              : item,
          ),
        );
        setError(`图片保存失败，已保留本地预览与原文：${errorText(err)}`);
      } finally {
        uploading.current--;
      }
    },
    [ensureDraft, refreshAttachments],
  );
  uploadDataUrlRef.current = uploadDataUrl;

  const uploadFiles = useCallback(
    async (files: File[]) => {
      dismissTransientFeedback();
      uploading.current++;
      try {
        for (const file of files) {
          if (!file.type.startsWith("image/") && !/\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name)) {
            continue;
          }
          let preview: string;
          try {
            preview = await readFileAsDataUrl(file);
          } catch {
            continue;
          }
          await uploadDataUrlRef.current(preview, clipboardImageName(file));
        }
      } finally {
        uploading.current--;
      }
    },
    [],
  );

  const startScreenshot = useCallback(async () => {
    if (screenshotBusyRef.current) return;
    screenshotBusyRef.current = true;
    setDateOpen(false);
    setTodoCustomOpen(false);
    setQuickLateConfirm(null);
    screenshotDeferRef.current?.end();
    const screenshotDefer = beginDockDefer("screenshot");
    screenshotDeferRef.current = screenshotDefer;
    try {
      const dataUrl = await api.captureRegion();
      if (dataUrl) {
        await uploadDataUrlRef.current(
          dataUrl,
          `screenshot-${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}.png`,
        );
      }
    } catch (err) {
      setError(`截图失败：${errorText(err)}`);
    } finally {
      screenshotBusyRef.current = false;
      screenshotDefer.end();
      if (screenshotDeferRef.current === screenshotDefer) screenshotDeferRef.current = null;
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }, []);

  const retrySaveAttachment = useCallback((item: DraftAttachmentView) => {
    if (item.dataUrl) void uploadDataUrl(item.dataUrl, item.name, item.key);
  }, [uploadDataUrl]);

  const removeLocalAttachment = useCallback((item: DraftAttachmentView) => {
    setAttachments((previous) => previous.filter((entry) => entry.key !== item.key));
  }, []);

  const runCommandDetection = useCallback(
    (previous: string, next: string): boolean => {
      if (activeRef.current) return false;
      const match = detectTypedCommand(previous, next, aiModeRef.current);
      if (!match) return false;
      textRef.current = match.nextText;
      setText(match.nextText);
      lastCheckedValueRef.current = match.nextText;
      userInteractedRef.current = true;
      setRecovered(false);
      if (match.kind === "screenshot") {
        void startScreenshot();
        return true;
      }
      if (match.kind === "assistant" && aiModeRef.current !== "local") {
        // 新行行首的命令只消费命令本身：命令前的正文作为进入前草稿保留，
        // 同一行命令后的剩余（如输入法一次上屏 //你好 的“你好”）成为助手输入。
        const prefix = match.nextText.slice(0, match.lineStart);
        const suffix = match.nextText.slice(match.lineStart);
        enterAssistant(prefix);
        if (suffix) {
          textRef.current = suffix;
          setText(suffix);
          lastCheckedValueRef.current = suffix;
        }
        requestAnimationFrame(() => {
          const element = textareaRef.current;
          if (!element) return;
          // 不把光标重置到命令行首：若用户已在下一帧前继续输入，保持光标在文本末尾。
          const caret = textRef.current.length;
          element.focus();
          element.setSelectionRange(caret, caret);
          lastCursorRef.current = { start: caret, end: caret };
        });
        return true;
      }
      return false;
    },
    [enterAssistant, startScreenshot],
  );

  const handleChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const value = event.target.value;
    const native = event.nativeEvent as InputEvent;
    const inputType = native?.inputType;
    userInteractedRef.current = true;
    setRecovered(false);
    if (timeBoundary) setTimeBoundary(null);
    if (quickLateConfirm) setQuickLateConfirm(null);
    // 新输入开始时让位：清除「已保存 撤销」/插入撤销反馈，避免覆盖/粘住用户正在写的字。
    dismissTransientFeedback();
    const composing = composingRef.current || Boolean(native?.isComposing);
    const typed =
      !inputType || inputType === "insertText" || inputType === "insertCompositionText";
    const notPaste =
      inputType !== "insertFromPaste" &&
      inputType !== "insertFromDrop" &&
      inputType !== "insertFromYank" &&
      inputType !== "insertFromPasteAsQuotation" &&
      inputType !== "deleteContentBackward" &&
      inputType !== "deleteContentForward";
    if (
      !composing &&
      typed &&
      notPaste &&
      !activeRef.current &&
      !suppressAutoRef.current &&
      runCommandDetection(lastCheckedValueRef.current, value)
    ) {
      return;
    }
    if (!composing) lastCheckedValueRef.current = value;
    textRef.current = value;
    setText(value);
    lastCursorRef.current = {
      start: event.target.selectionStart ?? value.length,
      end: event.target.selectionEnd ?? value.length,
    };
    if (value === "") {
      suppressAutoRef.current = false;
    }
    if (chatFailureRef.current) {
      chatFailureRef.current = null;
      setChatFailure(null);
    }
    // 继续编辑会开启新的问题：收起上一轮结果/失败提示（不打断处理中与范围核对）。
    if (agentRef.current.kind === "result" || agentRef.current.kind === "error") {
      agentSeqRef.current += 1;
      setAgentBoth({ kind: "idle" });
    }
    const element = event.target;
    element.style.height = "auto";
    element.style.height = `${Math.min(144, element.scrollHeight || 48)}px`;
  };

  const handleCompositionStart = () => {
    composingRef.current = true;
    compositionStartValueRef.current = textRef.current;
    dismissTransientFeedback();
    startComposingDefer();
    clearTimers();
  };

  const handleCompositionEnd = (event: { currentTarget: HTMLTextAreaElement }) => {
    composingRef.current = false;
    endComposingDefer();
    const value = event.currentTarget.value;
    const previous = compositionStartValueRef.current;
    if (
      !activeRef.current &&
      !suppressAutoRef.current &&
      runCommandDetection(previous, value)
    ) {
      setComposeTick((tick) => tick + 1);
      return;
    }
    lastCheckedValueRef.current = value;
    textRef.current = value;
    setText(value);
    setComposeTick((tick) => tick + 1);
  };

  const rememberCursor = (element: HTMLTextAreaElement) => {
    lastCursorRef.current = {
      start: element.selectionStart ?? 0,
      end: element.selectionEnd ?? 0,
    };
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const native = event.nativeEvent;
    // IME 铁律：组合态/兼容键值 229 期间不提交、不退出、不识别命令
    if (
      composingRef.current ||
      native.isComposing ||
      event.keyCode === 229 ||
      event.key === "Process"
    ) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      // Esc 先收起当前展开的日期/自定义提醒/确认浮层，再处理助手/收起窗口。
      if (
        !activeRef.current &&
        (dateOpen || todoCustomOpen || quickLateConfirm !== null)
      ) {
        setDateOpen(false);
        setTodoCustomOpen(false);
        setQuickLateConfirm(null);
        textareaRef.current?.focus();
        return;
      }
      const phase = agentRef.current;
      // 处理中 Esc 取消当前请求，原文保留。
      if (phase.kind === "processing") {
        cancelAgent(phase.requestId);
        return;
      }
      // 范围核对条属于浮层：先收起核对条、保留助手现场，不直接退出助手。
      if (phase.kind === "preview") {
        setAgentBoth({ kind: "idle" });
        return;
      }
      const processingTurn = turnsRef.current.find((turn) => turn.status === "processing");
      if (processingTurn) {
        cancelChatTurn(processingTurn.id);
        return;
      }
      if (activeRef.current) {
        // Esc 返回普通输入，恢复进入助手前的草稿；对话内容不入库。
        exitAssistant(true);
        return;
      }
      clearTimers();
      endComposingDefer();
      void persistDraft(false).then(() => {
        // 落草稿失败时保持浮窗打开并显示错误，不把未保存的输入收走。
        if (draftFailedRef.current) return;
        if (!embeddedRef.current) {
          void api.hideQuickBar().catch(() => undefined);
        }
        onHiddenRef.current?.();
      });
      return;
    }
    if (
      event.key === "Backspace" &&
      textRef.current === "" &&
      activeRef.current &&
      !busyRef.current &&
      !agentBlocking &&
      !chatBusy
    ) {
      event.preventDefault();
      exitAssistant(true);
      return;
    }
    if (event.key === "Enter") {
      // Shift+Enter 一律换行，不拦截默认行为。
      if (event.shiftKey) return;
      event.preventDefault();
      // 长按、处理中、输入法组合由统一提交入口拒绝重复提交。
      if (event.repeat) return;
      submitEntry();
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (composingRef.current) return;
    dismissTransientFeedback();
    const files = extractImageFiles(event.clipboardData);
    if (files.length > 0) {
      event.preventDefault();
      void uploadFiles(files);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    const files = extractImageFiles(event.dataTransfer);
    if (files.length > 0) {
      event.preventDefault();
      void uploadFiles(files);
    }
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (Array.from(event.dataTransfer?.types ?? []).includes("Files")) {
      event.preventDefault();
    }
  };

  const discardDraft = async () => {
    clearTimers();
    await saveChainRef.current.catch(() => undefined);
    const current = draftRef.current;
    try {
      if (current) {
        await api.deleteDraft(newOperationId(), current.id, current.version);
      }
    } catch (err) {
      setError(`丢弃草稿失败：${errorText(err)}`);
      return;
    }
    resetComposerState(entryDayRef.current || todayIso());
    setOwnerOverride(null);
    draftOwnerRef.current = `new:${embeddedRef.current ? "dock" : "quick"}:${entryDayRef.current || todayIso()}`;
    clearEmergencyDraft(draftOwnerRef.current);
    lastSavedRef.current = {
      body: "",
      contextJson: buildContext(false, aiModeRef.current, false, {
        color: NONE_COLOR,
        day: entryDayRef.current,
        todoDay: entryDayRef.current,
        todoDueAt: null,
        todoQuick: null,
      }),
    };
    onDraftChangedRef.current?.();
    textareaRef.current?.focus();
  };

  const showSavedFeedback = (feedback: SavedFeedback) => {
    dismissTransientFeedback();
    savedFeedbackRef.current = feedback;
    setSavedFeedback(feedback);
    // 光标留在起点，占位字在反馈期间隐藏（.has-saved-feedback）。
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        const element = textareaRef.current;
        if (!element || activeRef.current) return;
        try {
          element.focus({ preventScroll: true });
          element.setSelectionRange(0, 0);
        } catch {
          // 忽略焦点/选区不可用
        }
        lastCursorRef.current = { start: 0, end: 0 };
      });
    }
    savedFeedbackTimerRef.current = window.setTimeout(() => {
      savedFeedbackTimerRef.current = null;
      savedFeedbackRef.current = null;
      setSavedFeedback(null);
    }, 5000);
    if (!embeddedRef.current) {
      autoCollapseTimerRef.current = window.setTimeout(() => {
        autoCollapseTimerRef.current = null;
        if (textRef.current.trim() === "" && attachmentsRef.current.length === 0) {
          void flushRef.current().finally(() => {
            void api.hideQuickBar().catch(() => undefined);
            onHiddenRef.current?.();
          });
        }
      }, 5000);
    }
  };

  const undoNewSave = async () => {
    const feedback = savedFeedbackRef.current;
    if (!feedback) return;
    clearSavedFeedbackTimers();
    savedFeedbackRef.current = null;
    setSavedFeedback(null);
    const hasNewContent =
      textRef.current.trim().length > 0 || attachmentsRef.current.length > 0;
    try {
      if (hasNewContent) {
        // 先把新输入落成当前草稿，撤销恢复的旧草稿会自动改名退回草稿箱，不覆盖新内容。
        await flushRef.current().catch(() => undefined);
        await saveChainRef.current.catch(() => undefined);
      }
      if (feedback.itemOpId) await undoOperation(feedback.itemOpId);
      await undoOperation(feedback.opId);
      if (!hasNewContent) {
        const restored = await api.getDraft(feedback.ownerKey).catch(() => null);
        if (restored) {
          applyDraft(restored, false);
          setRecovered(false);
          lastCheckedValueRef.current = restored.body;
        } else {
          resetComposerState(feedback.snapshot.todoDay || entryDayRef.current);
          localOnlyRef.current = feedback.snapshot.localOnly;
          setRestoredLocalOnly(feedback.snapshot.localOnly);
          setColor(feedback.snapshot.color || NONE_COLOR);
          setTodo(Boolean(feedback.snapshot.todo));
          setTodoDay(feedback.snapshot.todoDay || entryDayRef.current);
          todoDayRef.current = feedback.snapshot.todoDay || entryDayRef.current;
          setTodoDueAt(feedback.snapshot.todoDueAt ?? null);
          todoDueAtRef.current = feedback.snapshot.todoDueAt ?? null;
          setTodoQuick(feedback.snapshot.todoQuick ?? null);
          todoQuickRef.current = feedback.snapshot.todoQuick ?? null;
          setTodoRemind(Boolean(feedback.snapshot.todoRemind));
          todoRemindRef.current = Boolean(feedback.snapshot.todoRemind);
          setTodoRemindAt(feedback.snapshot.todoRemindAt ?? null);
          todoRemindAtRef.current = feedback.snapshot.todoRemindAt ?? null;
          setTodoRemindOffsetMin(feedback.snapshot.todoRemindOffsetMin ?? null);
          todoRemindOffsetMinRef.current = feedback.snapshot.todoRemindOffsetMin ?? null;
          textRef.current = feedback.snapshot.body;
          setText(feedback.snapshot.body);
          lastCheckedValueRef.current = feedback.snapshot.body;
          await flushRef.current().catch(() => undefined);
        }
        if (feedback.note) {
          onSavedRef.current?.(feedback.note);
        } else {
          onTaskSavedRef.current?.();
        }
      } else {
        onDraftChangedRef.current?.();
        show("原稿已退回草稿箱", { tone: "info", durationMs: 3000 });
      }
      textareaRef.current?.focus();
    } catch (err) {
      if (isIpcCode(err, "UNDO_CONFLICT")) {
        show("撤销冲突：内容已有新版本，未覆盖", { tone: "error", detail: errorText(err) });
      } else {
        show("撤销失败", { tone: "error", detail: errorText(err) });
      }
    }
  };

  const resolveTodoReminder = () => {
    const dueAt = todoDueAtRef.current;
    if (!todoRemindRef.current) {
      return { dueAt, remindAt: null as number | null, remindOffsetMin: null as number | null };
    }
    const offset = todoRemindOffsetMinRef.current;
    if (offset !== null) {
      if (dueAt === null) {
        return { dueAt, remindAt: null as number | null, remindOffsetMin: null as number | null };
      }
      return { dueAt, remindAt: dueAt + offset * 60_000, remindOffsetMin: offset };
    }
    return { dueAt, remindAt: todoRemindAtRef.current, remindOffsetMin: null as number | null };
  };

  const submitPlain = async (candidate?: ParsedCandidate, options?: SubmitPlainOptions) => {
    if (busyRef.current) return;
    const raw = textRef.current;
    if (uploading.current || attachmentsRef.current.some(a => a.status !== "saved")) {
      setError("请等待图片保存完成，或重试未保存的图片");
      return;
    }
    if (!raw.trim() && attachmentsRef.current.length === 0 && !candidate) return;
    const plannedReminder = resolveTodoReminder();
    if (
      todoRef.current && !candidate && plannedReminder.remindAt !== null &&
      plannedReminder.remindAt === immediateReminderRef.current
    ) {
      // A custom “now” choice applies at submission, even after more typing.
      plannedReminder.remindAt = Date.now();
      options = { allowPastReminderAt: plannedReminder.remindAt };
    }
    if (
      todoRef.current &&
      !candidate &&
      plannedReminder.remindAt !== null &&
      plannedReminder.remindAt <= Date.now() &&
      options?.allowPastReminderAt !== plannedReminder.remindAt
    ) {
      // 禁止静默写入过去的时间：保留正文，要求明确选择「现在提醒 / 重新选择 / 不提醒」。
      setTodoCustomOpen(false);
      setQuickLateConfirm(null);
      setReminderNotice(null);
      setTimeBoundary({ remindAt: plannedReminder.remindAt });
      return;
    }
    setTimeBoundary(null);
    setReminderNotice(null);
    busyRef.current = true;
    setBusy(true);
    clearTimers();
    try {
      await saveChainRef.current.catch(() => undefined);
      const currentDraft = draftRef.current;
      const opId = newOperationId();
      const day = entryDayRef.current || todayIso();
      const saveColor = colorRef.current || NONE_COLOR;
      const ownerKeyAtSave = draftOwnerRef.current;
      const snapshot = {
        body: raw,
        localOnly,
        color: saveColor,
        todo,
        todoDay: todoDayRef.current || day,
        todoDueAt: todoDueAtRef.current,
        todoQuick: todoQuickRef.current,
        todoRemind: todoRemindRef.current,
        todoRemindAt: todoRemindAtRef.current,
        todoRemindOffsetMin: todoRemindOffsetMinRef.current,
      };
      const finishReset = () => {
        immediateReminderRef.current = null;
        clearEmergencyDraft(ownerKeyAtSave);
        resetComposerState(day);
        setOwnerOverride(null);
        draftOwnerRef.current = `new:${embeddedRef.current ? "dock" : "quick"}:${day}`;
        if (textareaRef.current) textareaRef.current.style.height = "auto";
        agentPreparingRef.current = false;
        agentSeqRef.current += 1;
        setAgentBoth({ kind: "idle" });
        setPausedNotice(null);
      };

      if (todo && !candidate && attachmentsRef.current.length === 0) {
        const planDay = todoDayRef.current || day;
        await api.createItem(opId, {
          kind: "todo",
          title: raw.trim(),
          originalDay: planDay,
          planDay,
          dueAt: plannedReminder.dueAt,
          remindAt: plannedReminder.remindAt,
          remindOffsetMin: plannedReminder.remindOffsetMin,
          tz: "Asia/Shanghai",
          localOnly,
          searchable: true,
        } satisfies CreateItemInput);
        if (draftRef.current) {
          await api
            .deleteDraft(newOperationId(), draftRef.current.id, draftRef.current.version)
            .catch(() => undefined);
        }
        finishReset();
        onDraftChangedRef.current?.();
        onTaskSavedRef.current?.();
        showSavedFeedback({
          opId,
          itemOpId: null,
          note: null,
          ownerKey: ownerKeyAtSave,
          snapshot,
        });
        return;
      }

      // 待办模式附带日期/时间/提醒（有图片或已显式附带候选时，仍保留原图并创建对应事项）
      if (todo && !candidate) {
        const planDay = todoDayRef.current || day;
        candidate = {
          kind: "todo",
          day: planDay,
          time: todoDueAtRef.current ? formatTime(todoDueAtRef.current) : null,
          startsAt: null,
          dueAt: plannedReminder.dueAt,
          remindAt: plannedReminder.remindAt,
          isAmbiguous: false,
          matchedText: "",
          reason: "",
          raw,
        };
      }
      const noteInput: CreateNoteInput = {
        title: "",
        body: raw,
        day,
        color: saveColor,
        localOnly,
        searchable: true,
      };
      let note: Note;
      if (currentDraft) {
        note = await api.commitDraftToNote(opId, currentDraft.id, currentDraft.version, noteInput);
      } else {
        note = await api.createNote(opId, noteInput);
      }

      let itemOperationId: string | null = null;
      if (candidate && !todo) {
        const itemInput: CreateItemInput = {
          noteId: note.id,
          kind: candidate.kind ?? "todo",
          title: raw.trim().slice(0, 200),
          originalDay: candidate.day ?? note.day ?? undefined,
          planDay: candidate.day ?? note.day ?? undefined,
          startsAt: candidate.startsAt ?? undefined,
          dueAt: candidate.dueAt ?? undefined,
          dueDay:
            candidate.kind !== "event" && candidate.dueAt === null
              ? candidate.day ?? undefined
              : undefined,
          remindAt: candidate.remindAt ?? undefined,
          tz: "Asia/Shanghai",
          localOnly,
          searchable: true,
        };
        itemOperationId = newOperationId();
        try {
          await api.createItem(itemOperationId, itemInput);
        } catch (err) {
          itemOperationId = null;
          setError(`已保存便签，但附带创建日程失败：${errorText(err)}`);
        }
      } else if (candidate && todo) {
        const planDay = candidate.day ?? day;
        itemOperationId = newOperationId();
        try {
          await api.createItem(itemOperationId, {
            noteId: note.id,
            kind: candidate.kind ?? "todo",
            title: raw.trim().slice(0, 200),
            originalDay: planDay,
            planDay,
            startsAt: candidate.startsAt ?? undefined,
            dueAt: candidate.dueAt ?? undefined,
            remindAt: candidate.remindAt ?? undefined,
            remindOffsetMin:
              candidate.dueAt !== null &&
              candidate.dueAt === plannedReminder.dueAt &&
              plannedReminder.remindOffsetMin !== null
                ? plannedReminder.remindOffsetMin
                : undefined,
            tz: "Asia/Shanghai",
            localOnly,
            searchable: true,
          });
        } catch (err) {
          itemOperationId = null;
          setError(`已保存便签，但创建待办失败：${errorText(err)}`);
        }
      }

      finishReset();
      onDraftChangedRef.current?.();
      onSavedRef.current?.(note);
      showSavedFeedback({
        opId,
        itemOpId: itemOperationId,
        note,
        ownerKey: ownerKeyAtSave,
        snapshot,
      });
      void api.runOcrJobs(4).catch(() => undefined);
      // 智能模式普通提交：本地保存成功后，非侵入式异步触发后台分拣提案（不亮流光、不阻塞、失败静默）。
      if (aiModeRef.current === "smart" && !note.localOnly && note.body.trim().length >= 4) {
        void api
          .agentTriage({
            requestId: newRequestId(),
            trigger: "auto",
            noteId: note.id,
            baseVersion: note.version,
            origin: "quick_bar_auto",
          })
          .catch(() => undefined);
      }
    } catch (err) {
      setSaveState("error");
      setError(`保存失败，原文已保留：${errorText(err)}`);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const submitPlainRef = useRef(submitPlain);
  submitPlainRef.current = submitPlain;

  /** 按钮与物理键盘共用的唯一提交入口（普通保存 / 待办添加 / 助手发送）。 */
  const submitEntry = () => {
    if (busyRef.current || chatBusy) return;
    if (aiModeRef.current !== "local" && activeRef.current) {
      const phase = agentRef.current;
      const hasAttachment = attachmentsRef.current.some(
        (item) => item.status === "saved" && item.attachment,
      );
      if (!textRef.current.trim() && !hasAttachment) return;
      if (phase.kind === "processing" || phase.kind === "preview" || agentPreparingRef.current) {
        return;
      }
      if (phase.kind === "result" || phase.kind === "error") {
        updateAgent(() => ({ kind: "idle" }));
      }
      void submitAgentCommandRef.current?.();
      return;
    }
    void submitPlainRef.current();
  };
  const submitEntryRef = useRef(submitEntry);
  submitEntryRef.current = submitEntry;

  const latestParse = !aiActive && !active ? parse : null;
  const hasDraftSurface = Boolean(draft) || text !== "" || attachments.length > 0;
  const statusText = aiActive
    ? agent.kind === "processing" || chatBusy
      ? "正在处理 · Esc 取消"
      : agent.kind === "preview"
        ? "需核对范围 · 尚未发送"
        : agent.kind === "result"
          ? "已处理 · 原文仍保留"
          : agent.kind === "error" || chatFailure
            ? "原文已保留"
            : turns.length > 0
              ? "继续追问，或按 Esc 恢复原草稿"
              : "已唤醒 · Enter 提交，Esc 退出"
    : aiMode === "local"
      ? "仅在本机记录，// 原样保留"
      : "普通输入仅在本机保存 · 输入 // 可唤醒 AI";

  const renderAgentResult = () => {
    if (agent.kind !== "result") return null;
    const phase = agent;
    const { result } = phase;
    if (result.polish) {
      return (
        <section className="agent-result" aria-label="润色结果">
          <div className="agent-result-head">
            <span className="ai-tag">✦ {result.polish.style==="translate"?"翻译":"润色 · "+styleLabel(result.polish.style)}</span>
            <span className="muted small">{result.polish.style==="translate"?"中英互译 · 核对后复制":"仅改写选中短句，默认复制由你发送"}</span>
          </div>
          <p className="polish-output" data-testid="polish-text">
            {result.polish.polished}
          </p>
          <details className="polish-original">
            <summary>查看原文</summary>
            <p>{result.polish.original}</p>
          </details>
          <FactWarnings warnings={result.polish.factWarnings} />
          <div className="agent-result-actions">
            <button
              type="button"
              className="btn tiny primary"
              onClick={() => {
                const textValue = result.polish?.polished ?? "";
                void copyAgentText(textValue, result.polish?.style==="translate"?"已复制译文":"已复制润色稿").then((ok) => {
                  if (ok) {
                    updateAgent((previous) =>
                      previous.kind === "result" ? { ...previous, copied: true } : previous,
                    );
                  }
                });
              }}
            >
              {phase.copied ? "已复制" : "复制"}
            </button>
            <button
              hidden={result.polish.style==="translate"}
              type="button"
              className="btn tiny"
              onClick={() => runPolishAgain(result, "concise")}
            >
              再简短些
            </button>
          </div>
        </section>
      );
    }
    if (result.recall) {
      return (
        <section className="agent-result" aria-label="回捞结果">
          <div className="agent-result-head">
            <span className="ai-tag">✦ 回捞</span>
            <span className="muted small">问题：{result.recall.query}</span>
          </div>
          <RecallList result={result.recall} onOpenSource={openRecallSource} />
        </section>
      );
    }
    if (result.triage) {
      const triage = result.triage;
      const proposalId = result.proposalId ?? triage.proposalId;
      return (
        <section className="agent-result" aria-label="分拣结果">
          <div className="agent-result-head">
            <span className="ai-tag">✦ 分拣</span>
            <span className="muted small">
              {triage.summary || `识别到 ${triage.candidates.length} 项候选`}
              {triage.deduplicated > 0 ? ` · 已去重 ${triage.deduplicated} 项` : ""}
            </span>
          </div>
          <TriageCandidateList
            candidates={triage.candidates}
            selected={phase.selectedCandidates}
            disabled={phase.accepted || phase.ignored}
            onToggle={(index) =>
              updateAgent((previous) =>
                previous.kind === "result"
                  ? {
                      ...previous,
                      selectedCandidates: previous.selectedCandidates.includes(index)
                        ? previous.selectedCandidates.filter((value) => value !== index)
                        : [...previous.selectedCandidates, index],
                    }
                  : previous,
              )
            }
          />
          {phase.accepted ? (
            <p className="inline-status" role="status">
              已采纳所选候选并创建对应待办。
            </p>
          ) : phase.ignored ? (
            <p className="inline-status" role="status">
              已忽略本次分拣建议。
            </p>
          ) : null}
          {!phase.accepted && !phase.ignored && triage.candidates.length > 0 && proposalId ? (
            <div className="agent-result-actions">
              <button
                type="button"
                className="btn tiny primary"
                disabled={phase.selectedCandidates.length === 0}
                onClick={() => void adoptTriageResult(result, phase.selectedCandidates)}
              >
                采纳所选
              </button>
              <button
                type="button"
                className="btn tiny"
                onClick={() =>
                  void ignoreAgentProposal(
                    "triage",
                    proposalId,
                    result.proposalBaseVersion ?? 0,
                  )
                }
              >
                忽略
              </button>
            </div>
          ) : null}
        </section>
      );
    }
    if (result.prep) {
      const prep = result.prep;
      const proposalId = result.proposalId ?? prep.proposalId;
      const baseVersion = result.proposalBaseVersion ?? prep.proposalBaseVersion ?? 0;
      return (
        <section className="agent-result" aria-label="准备建议">
          <PrepCard
            prep={prep}
            selectedSteps={phase.selectedSteps}
            onToggleStep={(index) =>
              updateAgent((previous) =>
                previous.kind === "result"
                  ? {
                      ...previous,
                      selectedSteps: previous.selectedSteps.includes(index)
                        ? previous.selectedSteps.filter((value) => value !== index)
                        : [...previous.selectedSteps, index],
                    }
                  : previous,
              )
            }
            onCopyDraft={(draft) => {
              void copyAgentText(draft, "已复制沟通草稿").then((ok) => {
                if (ok) {
                  updateAgent((previous) =>
                    previous.kind === "result" ? { ...previous, copiedDraft: true } : previous,
                  );
                }
              });
            }}
            copied={phase.copiedDraft}
          />
          {phase.accepted ? (
            <p className="inline-status" role="status">
              已采纳准备建议。
            </p>
          ) : phase.ignored ? (
            <p className="inline-status" role="status">
              已忽略本次准备建议。
            </p>
          ) : null}
          {!phase.accepted && !phase.ignored && proposalId ? (
            <div className="agent-result-actions">
              <button
                type="button"
                className="btn tiny primary"
                onClick={() => void acceptPrepProposal(proposalId, baseVersion)}
              >
                采纳所选
              </button>
              <button
                type="button"
                className="btn tiny"
                onClick={() => void ignoreAgentProposal("prep", proposalId, baseVersion)}
              >
                忽略
              </button>
            </div>
          ) : null}
        </section>
      );
    }
    return (
      <section className="agent-result" aria-label="助手结果">
        <p>{result.message ?? "没有可处理的结果"}</p>
      </section>
    );
  };

  const renderTurnActions = (turn: AssistantTurnView, noteText: string) => (
    <div className="agent-result-actions assistant-turn-actions">
      <button
        type="button"
        className="btn tiny primary"
        onClick={() => void copyTurnText(turn.id, noteText)}
      >
        {turn.copied ? "已复制" : "复制"}
      </button>
      <button
        type="button"
        className="btn tiny"
        disabled={turn.saved || !noteText.trim()}
        onClick={() => void saveTurnAsNote(turn.id, noteText)}
      >
        {turn.saved ? "已记为便签" : "记为便签"}
      </button>
      <button type="button" className="btn tiny" onClick={continueAsking}>
        继续追问
      </button>
    </div>
  );

  const renderAssistantTurn = (turn: AssistantTurnView) => {
    const result = turn.result;
    if (!result) return null;
    if (result.kind === "scope" && result.status === "needs_scope_confirm" && result.preview) {
      return (
        <div className="assistant-bubble" data-kind="scope">
          {result.message ? <p className="assistant-message">{result.message}</p> : null}
          <ScopeChecklist
            preview={result.preview}
            excludedIds={turn.excludedIds ?? []}
            busy={chatBusy}
            onToggle={(id) => toggleScopeExclusion(turn.id, id)}
            onConfirm={() => confirmScope(turn.id)}
            onCancel={() => cancelScopeTurn(turn.id)}
          />
        </div>
      );
    }
    if (result.kind === "clarify" && result.clarify) {
      return (
        <div className="assistant-bubble" data-kind="clarify">
          {result.message ? <p className="assistant-message">{result.message}</p> : null}
          <AssistantClarifyCard
            clarify={result.clarify}
            selected={turn.selectedOptions ?? []}
            disabled={chatBusy}
            onToggle={(key) => toggleClarifyOption(turn.id, key)}
            onSubmit={() => submitClarify(turn.id)}
          />
        </div>
      );
    }
    if (result.kind === "action" && result.action) {
      return (
        <div className="assistant-bubble" data-kind="action">
          {result.message ? <p className="assistant-message">{result.message}</p> : null}
          <AssistantActionCard
            action={result.action}
            edits={turn.actionEdits ?? {}}
            accepted={turn.actionAccepted}
            cancelled={turn.actionCancelled}
            busy={turn.actionBusy}
            stale={turn.actionStale}
            message={turn.actionMessage}
            onEdit={(patch) => updateActionEdits(turn.id, patch)}
            onConfirm={() => void confirmActionTurn(turn.id)}
            onCancel={() => void cancelActionTurn(turn.id)}
            onRefresh={() => void refreshActionTurn(turn.id)}
          />
        </div>
      );
    }
    const noteText = assistantResultText(result);
    if (result.status === "discarded" || result.status === "cancelled") {
      return (
        <div className="assistant-bubble" data-kind={result.kind}>
          <p className="inline-status" role="status">
            {result.message ?? (result.status === "cancelled" ? "请求已取消，原文已保留。" : "结果已丢弃。")}
          </p>
        </div>
      );
    }
    return (
      <div className="assistant-bubble" data-kind={result.kind}>
        {result.kind === "chat" ? (
          result.answer ? (
            <p className="assistant-answer" data-testid="assistant-answer">
              {result.answer}
            </p>
          ) : (
            <p className="assistant-message">{result.message ?? "没有可处理的回答"}</p>
          )
        ) : null}
        {result.kind === "search" ? (
          <>
            {result.answer ? <p className="assistant-message">{result.answer}</p> : null}
            {result.evidence.length === 0 ? (
              <p className="recall-empty" role="status">
                {result.message ?? "未找到相关记录"}
              </p>
            ) : (
              <AssistantEvidenceList evidence={result.evidence} onOpenSource={openRecallSource} />
            )}
          </>
        ) : null}
        {result.kind === "read" && result.record ? (
          <AssistantRecordCard record={result.record} />
        ) : null}
        {result.kind === "schedule" && result.schedule ? (
          <>
            <AssistantScheduleCard schedule={result.schedule} />
            {result.status === "no_result" && result.message ? (
              <p className="muted small">{result.message}</p>
            ) : null}
          </>
        ) : null}
        {result.kind === "export" ? (
          <div className="assistant-export" role="status">
            <p>{result.answer ?? `已导出今日便签 ${result.export?.count ?? 0} 条`}</p>
            {result.export ? (
              <p className="muted small">
                文件位置：{result.export.path}
                {result.export.skipped > 0 ? ` · 已跳过仅本地 ${result.export.skipped} 条` : ""}
              </p>
            ) : null}
          </div>
        ) : null}
        {noteText.trim() ? renderTurnActions(turn, noteText) : null}
      </div>
    );
  };

  // 助手态下窗口内任意元素聚焦时按 Esc 都能返回普通输入（textarea 自身由 onKeyDown 处理）。
  useEffect(() => {
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || suspendedRef.current) return;
      if (!activeRef.current || aiModeRef.current === "local") return;
      const target = event.target as HTMLElement | null;
      if (target && target.classList.contains("quickbar-input")) return;
      if (composingRef.current) return;
      event.preventDefault();
      const phase = agentRef.current;
      if (phase.kind === "processing") {
        cancelAgent(phase.requestId);
        return;
      }
      const processingTurn = turnsRef.current.find((turn) => turn.status === "processing");
      if (processingTurn) {
        cancelChatTurn(processingTurn.id);
        return;
      }
      exitAssistant(true);
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [cancelAgent, cancelChatTurn, exitAssistant]);

  // 焦点在日期/时间/提醒面板内时按 Esc 也只收起当前弹层，不退出或隐藏整个浮窗。
  useEffect(() => {
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (suspendedRef.current) return;
      if (activeRef.current) return;
      if (!(dateOpen || todoCustomOpen || quickLateConfirm !== null)) return;
      event.preventDefault();
      setDateOpen(false);
      setTodoCustomOpen(false);
      setQuickLateConfirm(null);
      textareaRef.current?.focus();
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [dateOpen, todoCustomOpen, quickLateConfirm]);

  const startTransform = (mode: "move" | "resize", direction: string) => {
    draggingDeferRef.current?.end();
    const dragDefer = beginDockDefer("dragging");
    draggingDeferRef.current = dragDefer;
    void api
      .quickBarTransformStart(mode, direction)
      .catch(() => undefined)
      .finally(() => {
        window.setTimeout(() => {
          dragDefer.end();
          if (draggingDeferRef.current === dragDefer) draggingDeferRef.current = null;
        }, 120);
      });
  };

  const resetAutoHeight = () => {
    void api
      .setQuickBarAutoHeight(true)
      .then(() => {
        lastQuickBarHeightRef.current = 0;
        syncQuickBarHeight();
      })
      .catch(() => undefined);
  };

  const openLocalImagePicker = () => {
    setDateOpen(false);
    setTodoCustomOpen(false);
    setQuickLateConfirm(null);
    setAssistantMoreOpen(false);
    releaseFileDialogDefer();
    const fileDefer = beginDockDefer("file_dialog");
    const release = () => {
      fileDefer.end();
      window.removeEventListener("focus", onWindowFocus);
      if (fileDialogReleaseRef.current === release) fileDialogReleaseRef.current = null;
    };
    const onWindowFocus = () => release();
    fileDialogReleaseRef.current = release;
    window.addEventListener("focus", onWindowFocus, { once: true });
    fileInputRef.current?.click();
  };

  const dayLabelText = relativeDayLabel(entryDay || todayIso());
  const todayRef = todayIso();
  const todoPlanDay = todoDay || todayRef;
  const todoToolActive = todo && !aiActive;
  const todoEffectiveRemindAt = !todoRemind
    ? null
    : todoRemindOffsetMin !== null
      ? todoDueAt !== null
        ? todoDueAt + todoRemindOffsetMin * 60_000
        : null
      : todoRemindAt;
  const todoReminderSummary = todoEffectiveRemindAt !== null
    ? `${relativeDayLabel(msToIsoDate(todoEffectiveRemindAt), todayRef)} ${formatReminderLabel(todoEffectiveRemindAt, todayRef)} 提醒${
        todoDueAt !== null
          ? ` · ${relativeDayLabel(msToIsoDate(todoDueAt), todayRef)} ${formatTime(todoDueAt)} 截止`
          : ""
      }`
    : "";

  const clearTodoReminder = () => {
    immediateReminderRef.current = null;
    setTodoRemind(false);
    todoRemindRef.current = false;
    setTodoRemindAt(null);
    todoRemindAtRef.current = null;
    setTodoRemindOffsetMin(null);
    todoRemindOffsetMinRef.current = null;
    setTodoQuick(null);
    todoQuickRef.current = null;
  };

  const applyQuickReminder = (kind: QuickReminderKind, at: number) => {
    immediateReminderRef.current = null;
    setTodoRemind(true);
    todoRemindRef.current = true;
    setTodoRemindAt(at);
    todoRemindAtRef.current = at;
    setTodoRemindOffsetMin(null);
    todoRemindOffsetMinRef.current = null;
    setTodoQuick(kind);
    todoQuickRef.current = kind;
    setQuickLateConfirm(null);
    setReminderNotice(null);
    setTimeBoundary(null);
    setTodoCustomOpen(false);
  };

  const handleQuickReminderClick = (kind: QuickReminderKind) => {
    const at = quickReminderAt(todoPlanDay, kind);
    if (at === null || at <= Date.now()) return;
    setReminderNotice(null);
    setTimeBoundary(null);
    const selected =
      todoQuick === kind && todoRemind && todoRemindOffsetMin === null && todoRemindAt === at;
    if (selected) {
      clearTodoReminder();
      setQuickLateConfirm(null);
      setTodoCustomOpen(false);
      return;
    }
    if (todoDueAt !== null && at > todoDueAt) {
      setQuickLateConfirm({ kind, at });
      return;
    }
    applyQuickReminder(kind, at);
  };

  const handleTodoDayChange = (nextDay: string) => {
    if (!nextDay) return;
    setDateOpen(false);
    setTodoCustomOpen(false);
    setQuickLateConfirm(null);
    setTimeBoundary(null);
    setReminderNotice(null);
    setTodoDay(nextDay);
    todoDayRef.current = nextDay;
    if (todoQuickRef.current && todoRemindRef.current && todoRemindOffsetMinRef.current === null) {
      const nextAt = quickReminderAt(nextDay, todoQuickRef.current);
      if (nextAt !== null && nextAt > Date.now()) {
        setTodoRemindAt(nextAt);
        todoRemindAtRef.current = nextAt;
      } else {
        clearTodoReminder();
        setReminderNotice("所选快捷提醒在新日期已过，请重新选择或不提醒");
      }
    }
  };

  const handleTodoReminderChange = (next: ReminderPickerValue) => {
    immediateReminderRef.current = next.immediate ? next.remindAt : null;
    setTimeBoundary(null);
    setQuickLateConfirm(null);
    setReminderNotice(null);
    let due = todoDueAtRef.current;
    if (next.dueAt !== undefined) {
      due = next.dueAt;
      setTodoDueAt(due);
      todoDueAtRef.current = due;
    }
    if (next.remindAt === null) {
      clearTodoReminder();
    } else {
      const at =
        next.remindOffsetMin !== null && due !== null
          ? due + next.remindOffsetMin * 60_000
          : next.remindAt;
      setTodoRemind(true);
      todoRemindRef.current = true;
      setTodoRemindOffsetMin(next.remindOffsetMin);
      todoRemindOffsetMinRef.current = next.remindOffsetMin;
      setTodoRemindAt(at);
      todoRemindAtRef.current = at;
      // Only a deliberately selected preset follows the plan day. A custom
      // 12:00/18:00 is absolute, even if it happens to equal a preset.
      const quick = todoQuickRef.current &&
        matchQuickReminder(todoDayRef.current, at, next.remindOffsetMin) === todoQuickRef.current
        ? todoQuickRef.current : null;
      setTodoQuick(quick);
      todoQuickRef.current = quick;
    }
    setTodoCustomOpen(false);
  };

  const resolveBoundaryNow = () => {
    const now = Date.now();
    setTodoRemind(true);
    todoRemindRef.current = true;
    setTodoRemindAt(now);
    todoRemindAtRef.current = now;
    setTodoRemindOffsetMin(null);
    todoRemindOffsetMinRef.current = null;
    setTodoQuick(null);
    todoQuickRef.current = null;
    setTimeBoundary(null);
    setReminderNotice(null);
    setTodoCustomOpen(false);
    void submitPlainRef.current(undefined, { allowPastReminderAt: now });
  };

  const resolveBoundaryNone = () => {
    clearTodoReminder();
    setTimeBoundary(null);
    setReminderNotice(null);
    setTodoCustomOpen(false);
    void submitPlainRef.current();
  };

  const resolveBoundaryRechoose = () => {
    setTimeBoundary(null);
    setTodoCustomOpen(true);
  };

  const applyAssistantSuggestion = (label: string) => {
    const current = textRef.current;
    const next = /^(润色|翻译|分拣)/.test(label)
      ? `${label.replace(/这句话|这段话/, "")}：${current.replace(
          /^(润色这句话|翻译这段话|分拣这段话)：/,
          "",
        )}`
      : label;
    textRef.current = next;
    setText(next);
    lastCheckedValueRef.current = next;
    setRecovered(false);
    if (agentRef.current.kind === "result" || agentRef.current.kind === "error") {
      agentSeqRef.current += 1;
      setAgentBoth({ kind: "idle" });
    }
    setAssistantMoreOpen(false);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const quickPastHints = todoToolActive
    ? QUICK_REMINDER_PRESETS.map((preset) => ({
        kind: preset.kind,
        hint: quickReminderPastHint(todoPlanDay, preset.kind, todayRef, Date.now()),
      })).filter((entry) => entry.hint !== null)
    : [];

  const todoPanel = todoToolActive ? (
    <div className="todo-row reminder-quick-row" role="group" aria-label="待办提醒">
      {QUICK_REMINDER_PRESETS.map((preset) => {
        const at = quickReminderAt(todoPlanDay, preset.kind);
        const past = at !== null && at <= Date.now();
        const selected =
          todoQuick === preset.kind && at !== null && todoRemind && todoRemindOffsetMin === null && todoRemindAt === at;
        const hint = quickReminderPastHint(todoPlanDay, preset.kind, todayRef, Date.now());
        return (
          <button
            key={preset.kind}
            type="button"
            className={`todo-chip reminder-quick-chip ${selected ? "is-set active" : ""} ${
              past ? "is-past" : ""
            }`}
            aria-label={preset.label}
            aria-pressed={selected}
            disabled={past}
            title={hint ?? `设为${relativeDayLabel(todoPlanDay, todayRef)} ${preset.label}提醒`}
            onClick={() => handleQuickReminderClick(preset.kind)}
          >
            {selected ? (
              <span className="reminder-check" aria-hidden="true">
                ✓
              </span>
            ) : null}
            {preset.label}
          </button>
        );
      })}
      <button
        type="button"
        className={`todo-chip reminder-custom-trigger ${
          todoRemind && todoQuick === null ? "is-set" : ""
        }`}
        aria-expanded={todoCustomOpen}
        title={todoReminderSummary || "自定义提醒日期与时刻"}
        onClick={() => {
          setDateOpen(false);
          setQuickLateConfirm(null);
          setTimeBoundary(null);
          setTodoCustomOpen((open) => !open);
        }}
      >
        自定义
      </button>
    </div>
  ) : null;

  const submitButton = (
    <Tip
      text={
        aiActive
          ? "发送 · Enter"
          : todo
            ? "添加待办 · Enter"
            : "保存便签 · Enter"
      }
    >
      <button
        type="button"
        className="tool save-btn quickbar-submit"
        aria-label={aiActive ? "发送" : todo ? "添加待办" : "保存便签"}
        disabled={entryBusy || agent.kind === "preview"}
        onClick={() => submitEntryRef.current?.()}
      >
        <SendIcon />
      </button>
    </Tip>
  );

  const assistantVisibleSuggestions =
    density === "wide" ? ASSISTANT_SUGGESTIONS : ASSISTANT_SUGGESTIONS.slice(0, 2);
  const assistantExtraSuggestions = ASSISTANT_SUGGESTIONS.slice(2);

  return (
    <div
      ref={screenRef}
      className={`quickbar-screen ${embedded ? "is-embedded" : "is-floating"}`}
      data-reduce-motion={reduceMotion ? "true" : "false"}
      onPointerDown={(event) => {
        if (embedded || event.button !== 0 || !event.isPrimary) return;
        const target = event.target as HTMLElement | null;
        if (!target) return;
        if (
          target.closest(
            "button,input,textarea,select,a,label,.shot-menu,.composer-attachments,.color-picker,.quickbar-resize-handle,.quickbar-dragbar,.saved-feedback,.insert-feedback",
          )
        ) {
          return;
        }
        // 顶部短横之外的空白区域同样支持拖动窗口。
        startTransform("move", "");
      }}
    >
      {!embedded && (
        <>
          <div
            className="quickbar-dragbar"
            aria-label="拖动快捷浮窗"
            title="拖动移动窗口 · 双击恢复自适应高度"
            onPointerDown={(event) => {
              if (event.button !== 0 || !event.isPrimary) return;
              event.preventDefault();
              startTransform("move", "");
            }}
            onDoubleClick={resetAutoHeight}
          >
            <span className="quickbar-drag-grip" aria-hidden="true" />
          </div>
          {(["n", "s", "e", "w", "ne", "nw", "se", "sw"] as const).map((direction) => (
            <div
              key={direction}
              className={`quickbar-resize-handle dir-${direction}`}
              aria-hidden="true"
              onPointerDown={(event) => {
                if (event.button !== 0 || !event.isPrimary) return;
                event.preventDefault();
                event.stopPropagation();
                startTransform("resize", direction);
              }}
              onDoubleClick={direction === "se" ? resetAutoHeight : undefined}
            >
              {direction === "se" ? <span className="quickbar-grip" /> : null}
            </div>
          ))}
        </>
      )}
      <div className="quickbar-card">
        <div
          className={`entry ${aiActive ? "ai" : ""} ${entryBusy ? "busy" : ""} ${
            !aiActive && (insertUndo || cardFeedback || savedFeedback) && text === ""
              ? "has-saved-feedback"
              : ""
          }`}
          data-ai-active={aiActive ? "true" : "false"}
          onDrop={handleDrop}
          onDragOver={handleDragOver}
        >
          <OrbitRim
            active={aiActive && agent.kind !== "result" && agent.kind !== "error"}
            busy={entryBusy}
            reduceMotion={reduceMotion}
            seconds={orbitSeconds}
          />
          {aiActive ? (
            <span className="mark is-ai" aria-hidden="true">
              <StarIcon />
            </span>
          ) : null}
          <textarea
            ref={textareaRef}
            className="quickbar-input"
            aria-label={todo ? "独立待办标题" : "快捷输入"}
            rows={1}
            spellCheck={false}
            value={text}
            readOnly={entryBusy || !hydrated}
            placeholder={
              aiActive
                ? "想让我帮你做什么？"
                : todo
                  ? "写下要完成的事…"
                  : "随手记点什么…"
            }
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            onKeyUp={(event) => rememberCursor(event.currentTarget)}
            onClick={(event) => rememberCursor(event.currentTarget)}
            onSelect={(event) => rememberCursor(event.currentTarget)}
            onPaste={handlePaste}
            onCompositionStart={handleCompositionStart}
            onCompositionEnd={handleCompositionEnd}
            onBlur={() => {
              endComposingDefer();
              void flushRef.current();
            }}
          />
          {!aiActive && insertUndo ? (
            <div className="saved-feedback in-place insert-feedback-inline" role="status">
              <span>已插入识别文字</span>
              <button type="button" className="link-btn" onClick={undoInsert}>
                撤销插入
              </button>
            </div>
          ) : !aiActive && text === "" && attachments.length === 0 && cardFeedback ? (
            <div className="saved-feedback in-place" role="status">
              <span>{cardFeedback.message}</span>
              <button type="button" className="link-btn" onClick={() => void cardFeedback.undo()}>
                撤销
              </button>
            </div>
          ) : !aiActive && text === "" && attachments.length === 0 && savedFeedback ? (
            <div className="saved-feedback in-place" role="status">
              <span>已保存</span>
              <button type="button" className="link-btn" onClick={() => void undoNewSave()}>
                撤销
              </button>
            </div>
          ) : null}
        </div>

        {/* 保持同一个 DOM 节点，让 ResizeObserver 在切换助手后继续测量当前工具栏。 */}
        <div
          ref={toolsRef}
          className={`composer-tools ${aiActive ? "assistant-tools " : ""}density-${density}`}
          role="toolbar"
          aria-label={aiActive ? "助手工具栏" : "输入工具"}
        >
          {aiActive ? (
            <div className="assistant-suggestions" role="group" aria-label="快捷建议">
              {assistantVisibleSuggestions.map((suggestion) => (
                <button
                  key={suggestion.key}
                  type="button"
                  className="tool assistant-suggestion"
                  title={suggestion.label}
                  onClick={() => applyAssistantSuggestion(suggestion.label)}
                >
                  {suggestion.short}
                </button>
              ))}
              {density !== "wide" ? (
                <div className="assistant-more-wrap">
                  <button
                    type="button"
                    className="tool assistant-more-btn"
                    aria-haspopup="menu"
                    aria-expanded={assistantMoreOpen}
                    onClick={() => setAssistantMoreOpen((open) => !open)}
                  >
                    更多
                  </button>
                </div>
              ) : null}
            </div>
          ) : (
            <>
              <Tip text={density === "wide" ? null : todo ? "切回便签" : "加待办"}>
                <button
                  type="button"
                  className="tool todo-toggle"
                  aria-label={todo ? "记便签" : "加待办"}
                  aria-pressed={todo}
                  onClick={() => {
                    const nextTodo = !todo;
                    setTodo(nextTodo);
                    setDateOpen(false);
                    setTodoCustomOpen(false);
                    setQuickLateConfirm(null);
                    setTimeBoundary(null);
                    setReminderNotice(null);
                    if (nextTodo) {
                      setTodoDay(entryDayRef.current || todayIso());
                    } else {
                      // 退出待办恢复普通便签原来的归属日；未保存的待办专用时间不混入普通便签。
                      setTodoDay(entryDayRef.current || todayIso());
                      todoDayRef.current = entryDayRef.current || todayIso();
                      setTodoDueAt(null);
                      todoDueAtRef.current = null;
                      clearTodoReminder();
                    }
                    textareaRef.current?.focus();
                  }}
                >
                  <Icon name="check" />
                  {density === "wide" ? <span className="tool-label">{todo ? "待办 ✓" : "待办"}</span> : null}
                </button>
              </Tip>
              <div className="shot-split">
                <Tip text={density === "wide" ? "输入 /." : "截图 · /."}>
                  <button
                    type="button"
                    className="tool shot-main"
                    aria-label="截图"
                    disabled={entryBusy || !hydrated}
                    onClick={() => void startScreenshot()}
                  >
                    <Icon name="scan" />
                    {density === "wide" ? <span className="tool-label">截图</span> : null}
                  </button>
                </Tip>
                <Tip text="选择本地图片">
                  <button
                    type="button"
                    className="tool shot-caret"
                    aria-label="选择本地图片"
                    disabled={entryBusy || !hydrated}
                    onClick={openLocalImagePicker}
                  >
                    ▾
                  </button>
                </Tip>
              </div>
              <ColorPicker
                color={color}
                colors={colors.colors}
                display={colors.display}
                onChange={(next) => {
                  setColor(next);
                  textareaRef.current?.focus();
                }}
              />
            </>
          )}
          <span className="tools-spacer" aria-hidden="true" />
          <div className="tools-right">
            {!aiActive ? (
              <>
                <div className="inline-pop-wrap">
                  <Tip
                    text={
                      todo
                        ? `计划日 ${todoPlanDay}（${weekdayLabel(todoPlanDay)}）`
                        : `保存到 ${entryDay}（${weekdayLabel(entryDay)}）`
                    }
                  >
                    <button
                      type="button"
                      className="tool day-btn"
                      aria-label={todo ? "计划日期" : "保存日期"}
                      aria-expanded={dateOpen}
                      onClick={() => {
                        setDateOpen((open) => !open);
                        setTodoCustomOpen(false);
                        setQuickLateConfirm(null);
                      }}
                    >
                      {density === "wide" ? (
                        <span className="day-label">
                          {todo ? relativeDayLabel(todoPlanDay, todayRef) : dayLabelText}
                        </span>
                      ) : (
                        <CalendarGlyph />
                      )}
                    </button>
                  </Tip>
                </div>
                {aiMode !== "local" ? (
                  <Tip text={density === "wide" ? "输入 //" : "唤醒助手 · //"}>
                    <button
                      type="button"
                      className="tool spark assistant-star"
                      aria-label="✦ 助手"
                      onClick={() => {
                        setDateOpen(false);
                        setTodoCustomOpen(false);
                        setQuickLateConfirm(null);
                        if (!activeRef.current) enterAssistant(textRef.current);
                        textareaRef.current?.focus();
                      }}
                    >
                      <StarIcon />
                      {density === "wide" ? <span className="tool-label">助手</span> : null}
                    </button>
                  </Tip>
                ) : null}
              </>
            ) : null}
            {submitButton}
          </div>
        </div>
        {aiActive && density !== "wide" && assistantMoreOpen ? (
          <div className="assistant-more-row" role="menu" aria-label="更多快捷建议">
            {assistantExtraSuggestions.map((suggestion) => (
              <button
                key={suggestion.key}
                type="button"
                role="menuitem"
                title={suggestion.label}
                onClick={() => applyAssistantSuggestion(suggestion.label)}
              >
                {suggestion.short}
              </button>
            ))}
          </div>
        ) : null}

        {todoPanel}
        {todoToolActive && quickPastHints.length > 0 ? (
          <div className="reminder-past-hints">
            {quickPastHints.map((entry) => (
              <span key={entry.kind} className="reminder-quick-hint">
                {entry.hint}
              </span>
            ))}
          </div>
        ) : null}
        {todoToolActive && quickLateConfirm ? (
          <div className="reminder-late-confirm" role="alert">
            <p>
              所选提醒 {formatTime(quickLateConfirm.at)} 晚于已有截止时间
              {todoDueAt !== null ? ` ${formatTime(todoDueAt)}` : ""}，仍要设置并替换原提醒吗？
            </p>
            <div className="reminder-past-actions">
              <button
                type="button"
                className="btn tiny primary"
                onClick={() => applyQuickReminder(quickLateConfirm.kind, quickLateConfirm.at)}
              >
                仍要设置
              </button>
              <button
                type="button"
                className="btn tiny"
                onClick={() => setQuickLateConfirm(null)}
              >
                取消
              </button>
            </div>
          </div>
        ) : null}
        {todoToolActive && reminderNotice ? (
          <p className="reminder-notice" role="status">
            {reminderNotice}
          </p>
        ) : null}
        {todoToolActive && timeBoundary ? (
          <div className="reminder-boundary" role="alert">
            <p>
              所选提醒 {formatTime(timeBoundary.remindAt)} 已过去。原文已保留，请选择处理方式：
            </p>
            <div className="reminder-past-actions">
              <button type="button" className="btn tiny primary" onClick={resolveBoundaryNow}>
                现在提醒
              </button>
              <button type="button" className="btn tiny" onClick={resolveBoundaryRechoose}>
                重新选择
              </button>
              <button type="button" className="btn tiny" onClick={resolveBoundaryNone}>
                不提醒
              </button>
            </div>
          </div>
        ) : null}
        {todoToolActive && todoCustomOpen ? (
          <div className="popover-row reminder-row">
            <ReminderPicker
              key={`todo-custom-${todoPlanDay}`}
              customOnly
              allowClearDue
              planDay={todoPlanDay}
              candidateDay={todoPlanDay}
              dueAt={todoDueAt}
              remindAt={todoEffectiveRemindAt}
              remindOffsetMin={todoRemind ? todoRemindOffsetMin : null}
              onChange={handleTodoReminderChange}
              onClose={() => setTodoCustomOpen(false)}
            />
          </div>
        ) : null}
        {!aiActive && dateOpen ? (
          <div
            className="popover-row date-panel"
            role="dialog"
            aria-label={todo ? "计划日期面板" : "保存日期面板"}
          >
            <input
              type="date"
              aria-label={todo ? "选择计划日期" : "选择保存日期"}
              value={todo ? todoPlanDay : entryDay}
              onChange={(event) => {
                if (todo) {
                  handleTodoDayChange(event.target.value);
                } else {
                  setDateOpen(false);
                  void switchDay(event.target.value);
                }
              }}
            />
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                if (todo) handleTodoDayChange(todayRef);
                else {
                  setDateOpen(false);
                  void switchDay(todayIso());
                }
              }}
            >
              今天
            </button>
          </div>
        ) : null}

        {aiActive && turns.length > 0 ? (
          <section ref={threadRef} className="assistant-thread" aria-label="助手对话">
            {turns.map((turn) => (
              <article key={turn.id} className="assistant-turn" data-testid="assistant-turn">
                <div className="assistant-user-msg">
                  <span className="assistant-role">你</span>
                  <p>{turn.user}</p>
                </div>
                {turn.status === "processing" ? (
                  <div className="agent-processing" role="status">
                    <span className="agent-processing-text">正在处理 · Esc 取消</span>
                    <button
                      type="button"
                      className="btn tiny"
                      onClick={() => cancelChatTurn(turn.id)}
                    >
                      取消
                    </button>
                  </div>
                ) : null}
                {turn.status === "cancelled" && !turn.result ? (
                  <p className="inline-status" role="status">
                    已取消，原文已保留。
                  </p>
                ) : null}
                {renderAssistantTurn(turn)}
              </article>
            ))}
          </section>
        ) : null}

        {aiActive && chatFailure ? (
          <div className="agent-failure" role="alert">
            <p className="agent-failure-title">原文已保留，暂时无法处理</p>
            <p className="agent-failure-reason">{chatFailure.message}</p>
            <div className="ai-notice-actions">
              <button type="button" className="btn tiny primary" onClick={retryChat}>
                重试
              </button>
              <button
                type="button"
                className="btn tiny"
                disabled={busy}
                onClick={() => {
                  const original = chatFailure.original;
                  void saveTextAsNote(original).then((ok) => {
                    if (!ok) return;
                    setChatFailureBoth(null);
                    if (textRef.current === original) {
                      textRef.current = "";
                      setText("");
                    }
                  });
                }}
              >
                存为便签
              </button>
            </div>
          </div>
        ) : null}

        {aiActive && agent.kind === "preview" ? (
          <ScopeChecklist
            preview={agent.preview}
            excludedIds={agent.excludedIds}
            onToggle={(id) =>
              updateAgent((previous) =>
                previous.kind === "preview"
                  ? {
                      ...previous,
                      excludedIds: previous.excludedIds.includes(id)
                        ? previous.excludedIds.filter((value) => value !== id)
                        : [...previous.excludedIds, id],
                    }
                  : previous,
              )
            }
            onConfirm={confirmPreview}
            onCancel={() => {
              updateAgent(() => ({ kind: "idle" }));
              textareaRef.current?.focus();
            }}
          />
        ) : null}

        {aiActive && agent.kind === "processing" ? (
          <div className="agent-processing" role="status">
            <span className="agent-processing-text">正在处理 · Esc 取消</span>
            <button
              type="button"
              className="btn tiny"
              onClick={() => cancelAgent(agent.requestId)}
            >
              取消
            </button>
          </div>
        ) : null}

        {aiActive && agent.kind === "error" ? (
          <div className="agent-failure" role="alert">
            <p className="agent-failure-title">原文已保留，暂时无法处理</p>
            <p className="agent-failure-reason">{agent.message}</p>
            <div className="ai-notice-actions">
              <button type="button" className="btn tiny primary" onClick={retryAgent}>
                重试
              </button>
              <button
                type="button"
                className="btn tiny"
                disabled={busy}
                onClick={() => void submitPlainRef.current()}
              >
                存为便签
              </button>
            </div>
          </div>
        ) : null}

        {aiActive && agent.kind === "result" ? renderAgentResult() : null}

        {aiActive && pausedNotice ? (
          <div className="pause-notice" role="status">
            <span>
              同类主动建议已暂缓 7 天（至 {formatDateTime(pausedNotice.pausedUntil)}）
            </span>
            <button
              type="button"
              className="link-btn"
              onClick={() => void resumePausedSuggestions()}
            >
              恢复
            </button>
          </div>
        ) : null}

        <ComposerAttachments
          items={attachments}
          onChanged={async () => {
            const current = draftRef.current;
            if (current) await refreshAttachments(current.id);
          }}
          onInsertText={insertTextAtCursor}
          onRetrySave={retrySaveAttachment}
          onRemoveLocal={removeLocalAttachment}
        />

        {latestParse && latestParse.candidates.length > 0 ? (
          <div className="candidate-strip" aria-label="本地时间候选">
            {latestParse.candidates.map((candidate, index) => (
              <div className="candidate-row" key={`${candidate.matchedText}-${index}`}>
                <span className="candidate-badge">
                  {candidate.kind === "event" ? "固定事件" : candidate.kind === "todo" ? "待办" : "候选"}
                </span>
                <span className="candidate-summary">{candidateSummary(candidate)}</span>
                {candidate.isAmbiguous ? (
                  <span className="candidate-ambiguous">需核对</span>
                ) : null}
                <span className="candidate-reason">{candidate.reason}</span>
                <button
                  type="button"
                  className="btn tiny"
                  disabled={busy}
                  onClick={() => void submitPlainRef.current(candidate)}
                >
                  附带创建
                </button>
              </div>
            ))}
          </div>
        ) : null}

        <input
          ref={fileInputRef}
          type="file"
          className="visually-hidden"
          aria-label="上传本地图片"
          accept="image/png,image/jpeg,image/webp,image/gif,image/bmp"
          onChange={(event) => {
            releaseFileDialogDefer();
            const files = Array.from(event.target.files ?? []);
            event.target.value = "";
            if (files.length > 0) void uploadFiles(files);
          }}
        />
        <div className="quickbar-footer" hidden={!aiActive && !hasDraftSurface}>
          <span className="quickbar-status" role="status" aria-live="polite">
            {aiActive ? statusText : recovered ? "已恢复草稿" : ""}
          </span>
          <div className="quickbar-footer-actions">
            {aiActive ? (
              <>
                <button
                  type="button"
                  className="link-btn"
                  aria-label="保留 //" title="把 // 前缀与当前文字带回普通输入，不直接保存便签" disabled={entryBusy}
                  onClick={() => {
                    const current = textRef.current;
                    const restored = current.startsWith("//") ? current : `//${current}`;
                    exitAssistant(false, restored, true);
                  }}
                >
                  保留 //
                </button>
                <button
                  type="button"
                  className="link-btn"
                  aria-label="退出 AI" title="只把当前文字带回普通输入（去掉 // 前缀），不恢复进入前草稿也不直接保存"
                  onClick={() => {
                    const current = textRef.current;
                    const restored = current.replace(/^\/\/ ?/, "");
                    exitAssistant(false, restored, true);
                  }}
                >
                  退出 AI
                </button>
              </>
            ) : null}
            {hasDraftSurface ? (
              <button type="button" className="link-btn danger" onClick={() => void discardDraft()}>
                丢弃草稿
              </button>
            ) : null}
          </div>
        </div>

        {error ? (
          <div className="inline-error" role="alert">
            {error}
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                if (error.startsWith("保存失败")) {
                  setError(null);
                  void submitPlainRef.current();
                } else {
                  setError(null);
                  void flushRef.current();
                }
              }}
            >
              重试
            </button>
          </div>
        ) : null}

        {toast ? (
          <div className="toast-wrap">
            <ToastBanner toast={toast} onDismiss={dismiss} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

export default QuickBar;
