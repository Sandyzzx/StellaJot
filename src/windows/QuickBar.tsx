import {Icon} from "../components/Tools";
import {
  ComposerAttachments,
  type ComposerAttachmentsHandle,
} from "../components/ComposerAttachments";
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
import { Tip } from "../components/Tooltip";
import { ToastBanner } from "../components/ToastBanner";
import { useToast } from "../hooks/useToast";
import { api, events } from "../ipc/client";
import {
  newOperationId,
  type Attachment,
  type CreateItemInput,
  type CreateNoteInput,
  type Draft,
  type Note,
  type ParseResult,
  type ParsedCandidate,
  type RelatedRecord,
  type RepeatRule,
  type SaveDraftInput,
  type TagSummary,
  type VoiceLevelEvent,
} from "../ipc/types";
import { getPlatformCapabilities, nativeMobile } from "../platform/bridge";
import {
  clipboardImageName,
  errorText,
  extractImageFiles,
  isIpcCode,
  parseJsonSafe,
  readFileAsDataUrl,
  undoOperation,
} from "../lib/errors";
import { formatTime, localDateTimeMs, msToIsoDate, relativeDayLabel, todayIso, weekdayLabel } from "../lib/format";
import { t } from "../lib/i18n";
import { parseChineseNlpReminder } from "../lib/nlpReminder";
import { formatRepeatSummary, syncRepeatRuleTime } from "../lib/repeat";
import {
  QUICK_REMINDER_PRESETS,
  buildSmartQuickPresets,
  formatReminderLabel,
  matchQuickReminder,
  quickReminderAt,
  quickReminderPastHint,
  type QuickReminderKind,
} from "../lib/reminders";
import {
  bodyKeyHint,
  isCtrlEnterSubmitKey,
  isPlainEnterSubmitKey,
  isShiftNewlineKey,
} from "../lib/editorKeys";
import {
  absorbTrailingTagToken,
  cleanTagToken,
  detectActiveTagQuery,
  isValidTagName,
  normalizeTags,
} from "../lib/markdown";
import {
  autoConvertChecklistShorthand,
  insertSmartNewline,
  parseChecklistLine,
  toggleSelectionChecklist,
} from "../lib/checklist";
import { NONE_COLOR, defaultColorConfig, type ColorConfig } from "../lib/colors";
import { beginDockDefer, type DockDeferHandle } from "../lib/dock";
import { clearEmergencyDraft, loadEmergencyDraft, saveEmergencyDraft } from "../lib/emergencyDraft";
import { sourceKindLabel } from "../lib/memory";
import {
  InlineTagSuggest,
  applyInlineTagReplacement,
  type ActiveTagQuery,
} from "../components/InlineTagSuggest";
import { toolbarDensity, useElementWidth } from "../lib/useContainerWidth";

export interface QuickBarProps {
  reduceMotion?: boolean;
  /** 嵌入主面板时使用（不调用浮窗隐藏命令）。 */
  embedded?: boolean;
  onHidden?: () => void;
  onSaved?: (note: Note) => void;
  /** 默认归属日（默认今天；浮窗内可改）。 */
  onTaskSaved?: () => void;
  defaultDay?: string | null;
  /** 颜色设置（名称/顺序/显示方式）；未提供时使用默认四色。 */
  colorConfig?: ColorConfig;
  /** 草稿或附件数量变化时通知外层刷新底部草稿入口。 */
  onDraftChanged?: () => void;
  /** 主面板收边时输入框被隐藏但保持挂载：只收起临时菜单，保留草稿现场。 */
  suspended?: boolean;
  /** 正文区是否有内容变化时通知外层，决定卡片反馈留在输入框还是来源处。 */
  onTextPresenceChange?: (hasText: boolean) => void;
  /** 草稿刷盘成功/失败时通知外层清理或保留「草稿未保存」提示。 */
  onDraftStatusChange?: (savedOk: boolean) => void;
  cardFeedback?: { message: string; undo: () => void | Promise<void> };
  /** 停笔输入框下方轻提示试用开关（默认关闭；受推荐开关与增强包状态约束）。 */
  inputHintEnabled?: boolean;
  /** 点击轻提示条目时回跳原文；未提供时默认打开宿主便签窗口。 */
  onOpenRelated?: (record: RelatedRecord) => void;
  /** 嵌入主面板时点击锁按钮，交由外层打开独立的私密新建界面（保留普通草稿不动）。 */
  onOpenPrivateCompose?: (hasDraft: boolean) => void;
  /** 从主面板「草稿」页点击「继续编辑」时直接传入待恢复草稿，避免跨窗/挂载竞态并自动聚焦。 */
  restoreRequest?: { ownerKey: string; draft?: Draft; token: number } | null;
  onRestoreHandled?: (token: number) => void;
  /** OCR 离线引擎是否启用；未传入时自动查询本机引擎状态（默认 true）。 */
  ocrEnabled?: boolean;
  /** 离线语音引擎是否启用；未传入时自动查询本机引擎状态（默认 true），关闭时隐藏语音按钮。 */
  voiceEnabled?: boolean;
}

interface DraftAttachmentView {
  key: string;
  status: "saving" | "saved" | "error";
  dataUrl?: string;
  name: string;
  attachment?: Attachment;
  error?: string;
}

function candidateSummary(candidate: ParsedCandidate): string {
  const kind =
    candidate.kind === "event"
      ? t("固定事件", "Fixed event")
      : candidate.kind === "todo"
        ? t("提醒", "Reminder")
        : t("时间候选", "Time candidate");
  const date = candidate.day ?? t("日期待核对", "Date to verify");
  const time = candidate.time ?? "";
  const due = candidate.dueAt ? t(`截止 ${formatTime(candidate.dueAt)}`, `Due ${formatTime(candidate.dueAt)}`) : "";
  const remind = candidate.remindAt ? t(`提醒 ${formatTime(candidate.remindAt)}`, `Remind ${formatTime(candidate.remindAt)}`) : "";
  return [kind, date, time, due, remind].filter(Boolean).join(" · ");
}

function CalendarGlyph() {
  return (
    <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true" focusable="false">
      <rect x="3.2" y="4.6" width="13.6" height="12.2" rx="2.2" />
      <path d="M3.2 8.3h13.6M7 3v3M13 3v3" />
    </svg>
  );
}

function LockGlyph() {
  return (
    <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <rect x="4" y="9" width="12" height="8" rx="2" />
      <path d="M6.8 9V6.5a3.2 3.2 0 0 1 6.4 0V9" />
    </svg>
  );
}

function MicGlyph() {
  return (
    <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <rect x="7" y="2.8" width="6" height="9.4" rx="3" />
      <path d="M4.5 9.8a5.5 5.5 0 0 0 11 0M10 15.3V18M7.5 18h5" />
    </svg>
  );
}

function formatVoiceTimer(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function buildContext(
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
  reduceMotion = false,
  embedded = false,
  onHidden,
  onSaved,
  defaultDay,
  onTaskSaved,
  colorConfig,
  suspended = false,
  onDraftChanged,
  onTextPresenceChange,
  onDraftStatusChange,
  cardFeedback,
  inputHintEnabled = false,
  onOpenRelated,
  onOpenPrivateCompose,
  restoreRequest = null,
  onRestoreHandled,
  ocrEnabled: ocrEnabledProp,
  voiceEnabled: voiceEnabledProp,
}: QuickBarProps) {
  const colors = colorConfig ?? defaultColorConfig();
  const caps = getPlatformCapabilities();
  const isOhos = caps.platform === "harmonyos-mobile" || caps.platform === "harmonyos-pc";
  const [selfOcrEnabled, setSelfOcrEnabled] = useState(true);
  const [selfVoiceEnabled, setSelfVoiceEnabled] = useState(true);
  const effectiveOcrEnabled = ocrEnabledProp ?? selfOcrEnabled;
  const effectiveVoiceEnabled = voiceEnabledProp ?? selfVoiceEnabled;

  useEffect(() => {
    if (ocrEnabledProp !== undefined && voiceEnabledProp !== undefined) return undefined;
    let alive = true;
    const syncPacks = () => {
      if (typeof api.packsGetStatus !== "function") return;
      void api
        .packsGetStatus()
        .then((list) => {
          if (!alive || !Array.isArray(list) || list.length === 0) return;
          const ocrPack = list.find((p) => p.id === "ocr");
          const voicePack = list.find((p) => p.id === "voice");
          if (ocrPack) setSelfOcrEnabled(Boolean(ocrPack.installed && ocrPack.enabled));
          if (voicePack) setSelfVoiceEnabled(Boolean(voicePack.installed && voicePack.enabled));
        })
        .catch(() => undefined);
    };
    syncPacks();
    let unlisten: (() => void) | null = null;
    if (typeof events.onSettingsChanged === "function") {
      void events
        .onSettingsChanged(() => {
          if (alive) syncPacks();
        })
        .then((off) => {
          if (alive) unlisten = off;
          else off();
        })
        .catch(() => undefined);
    }
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [ocrEnabledProp, voiceEnabledProp]);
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
  const [todoRepeatRule, setTodoRepeatRule] = useState<RepeatRule | null>(null);
  const [todoUrgent, setTodoUrgent] = useState(false);
  const [todoNlpIgnoredFor, setTodoNlpIgnoredFor] = useState<string | null>(null);
  const [color, setColor] = useState(NONE_COLOR);
  const [dateOpen, setDateOpen] = useState(false);
  const [shotMenuOpen, setShotMenuOpen] = useState(false);
  const [voiceMenuOpen, setVoiceMenuOpen] = useState(false);
  const [todoCustomOpen, setTodoCustomOpen] = useState(false);
  const [quickLateConfirm, setQuickLateConfirm] = useState<QuickLateConfirm | null>(null);
  const [timeBoundary, setTimeBoundary] = useState<TimeBoundary | null>(null);
  const [reminderNotice, setReminderNotice] = useState<string | null>(null);
  const [savedFeedback, setSavedFeedback] = useState<SavedFeedback | null>(null);
  const [insertUndo, setInsertUndo] = useState<InsertUndoState | null>(null);
  const [recovered, setRecovered] = useState(false);
  const [text, setText] = useState("");
  const [pendingTags, setPendingTags] = useState<string[]>([]);
  const pendingTagsRef = useRef<string[]>([]);
  pendingTagsRef.current = pendingTags;
  const [allTags, setAllTags] = useState<TagSummary[]>([]);
  const [tagPickerOpen, setTagPickerOpen] = useState(false);
  const [tagInput, setTagInput] = useState("");
  const [activeTagQuery, setActiveTagQuery] = useState<ActiveTagQuery | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [restoredLocalOnly, setRestoredLocalOnly] = useState(false);
  const localOnly = draft?.localOnly || restoredLocalOnly;
  const localOnlyRef = useRef(false);
  localOnlyRef.current = localOnly;
  const [attachments, setAttachments] = useState<DraftAttachmentView[]>([]);
  const [ocrExpanded, setOcrExpanded] = useState(false);
  const [parse, setParse] = useState<ParseResult | null>(null);
  const [, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [composeTick, setComposeTick] = useState(0);
  const [inputHints, setInputHints] = useState<RelatedRecord[]>([]);
  const [hintsExpanded, setHintsExpanded] = useState(false);
  const [hintsDismissedFor, setHintsDismissedFor] = useState<string | null>(null);
  const [privateMode, setPrivateMode] = useState(false);
  const privateModeRef = useRef(false);
  privateModeRef.current = privateMode;
  const [privateAttachments, setPrivateAttachments] = useState<
    Array<{ key: string; name: string; dataUrl: string; base64Data: string }>
  >([]);
  const privateAttachmentsRef = useRef(privateAttachments);
  privateAttachmentsRef.current = privateAttachments;
  const [privateNotice, setPrivateNotice] = useState<{
    message: string;
    actionLabel?: string;
  } | null>(null);
  const [privateStashHint, setPrivateStashHint] = useState<string | null>(null);
  const stashedOrdinaryRef = useRef<{
    text: string;
    color: string;
    todo: boolean;
    attachments: DraftAttachmentView[];
    recovered: boolean;
  } | null>(null);
  const privateAutoHideTimerRef = useRef<number | null>(null);
  const [voiceRecording, setVoiceRecording] = useState(false);
  const [voicePaused, setVoicePaused] = useState(false);
  const [voiceKeepAudio, setVoiceKeepAudio] = useState(true);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [voiceElapsedMs, setVoiceElapsedMs] = useState(0);
  const [voiceLevel, setVoiceLevel] = useState(0);
  const [voiceMaxDurationMs, setVoiceMaxDurationMs] = useState(120 * 60 * 1000);
  const [voiceActiveSource, setVoiceActiveSource] = useState<string>("mic");
  const voiceRecordingRef = useRef(false);
  voiceRecordingRef.current = voiceRecording;
  const { toast, show, dismiss } = useToast(4000);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const shotCaretRef = useRef<HTMLButtonElement | null>(null);
  const shotSplitRef = useRef<HTMLDivElement | null>(null);
  const voiceCaretRef = useRef<HTMLButtonElement | null>(null);
  const voiceSplitRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<ComposerAttachmentsHandle | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const screenRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const toolsRef = useRef<HTMLDivElement | null>(null);
  const measuredToolsWidth = useElementWidth(toolsRef);
  const density = toolbarDensity(measuredToolsWidth);
  const showChecklistLabel = density === "wide" &&
    (measuredToolsWidth === 0 || measuredToolsWidth >= (embedded ? 420 : 480));
  const entryDayRef = useRef(entryDay);
  const todoDayRef = useRef(todoDay);
  const todoDueAtRef = useRef(todoDueAt);
  const todoQuickRef = useRef(todoQuick);
  const todoRemindRef = useRef(todoRemind);
  const todoRemindAtRef = useRef(todoRemindAt);
  const immediateReminderRef = useRef<number | null>(null);
  const todoRemindOffsetMinRef = useRef(todoRemindOffsetMin);
  const todoRepeatRuleRef = useRef(todoRepeatRule);
  const todoUrgentRef = useRef(todoUrgent);
  todoUrgentRef.current = todoUrgent;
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
    setShotMenuOpen(false);
    setVoiceMenuOpen(false);
    setTodoCustomOpen(false);
    setQuickLateConfirm(null);
    setTimeBoundary(null);
    compositionDeferRef.current?.end();
    compositionDeferRef.current = null;
  }, [suspended]);
  const uploadDataUrlRef = useRef<(dataUrl: string, name: string, replaceKey?: string) => Promise<void>>(async () => undefined);
  const lastQuickBarHeightRef = useRef(0);
  const textRef = useRef("");
  const draftRef = useRef<Draft | null>(null);
  // 本窗口主动丢弃/提交草稿时记录其 ID，忽略随后广播回来的同 ID draft:changed，避免误清刚显示的保存反馈。
  const selfRemovedDraftsRef = useRef<Set<string>>(new Set());
  const draftFailedRef = useRef(false);
  const attachmentsRef = useRef<DraftAttachmentView[]>([]);
  const composingRef = useRef(false);
  const busyRef = useRef(false);
  const lastSavedRef = useRef<{ body: string; contextJson: string } | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const maxTimerRef = useRef<number | null>(null);
  const saveChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const userInteractedRef = useRef(false);
  const hydratedRef = useRef(false);
  const onHiddenRef = useRef(onHidden);
  const onSavedRef = useRef(onSaved);
  const onOpenRelatedRef = useRef(onOpenRelated);
  const embeddedRef = useRef(embedded);
  const defaultDayRef = useRef(defaultDay);
  const todoRef = useRef(false);
  const onTaskSavedRef = useRef(onTaskSaved);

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
  onOpenRelatedRef.current = onOpenRelated;
  embeddedRef.current = embedded;
  defaultDayRef.current = defaultDay;
  hydratedRef.current = hydrated;
  todoRef.current = todo;
  onTaskSavedRef.current = onTaskSaved;

  const entryBusy = busy;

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

  // 浮动窗口态：根据卡片自然内容高度平滑同步窗口高度（伸长不截断、收起自动回缩），
  // 避免自定义提醒/多行文本/附件等被旧高度截断或出现外层滚动条；嵌入主面板时不调用窗口命令。
  const syncQuickBarHeight = useCallback(() => {
    if (embedded) return;
    const element = screenRef.current;
    if (!element) return;
    const card = cardRef.current;
    let measured = Math.max(element.scrollHeight || 0, element.offsetHeight || 0);
    if (card) {
      const cardHeight = Math.max(card.scrollHeight || 0, card.offsetHeight || 0);
      if (cardHeight > 0) {
        const style = window.getComputedStyle(element);
        const padTop = Number.parseFloat(style.paddingTop) || 0;
        const padBottom = Number.parseFloat(style.paddingBottom) || 0;
        measured = cardHeight + padTop + padBottom + 2;
      }
    }
    if (!Number.isFinite(measured) || measured <= 0) return;
    // 展开「提取文字」时自动伸展限幅：min(720px, floor(工作区高度 * 0.75))；
    // 普通内容仍按 900px 上限，手动拉伸上限亦由后端保留 900px 不降级。
    const workHeight =
      (typeof window !== "undefined" && window.screen?.availHeight) || 1080;
    const autoMax = ocrExpanded ? Math.min(720, Math.floor(workHeight * 0.75)) : QUICK_BAR_MAX_HEIGHT;
    const next = Math.min(computeQuickBarHeight(measured), autoMax);
    if (Math.abs(next - lastQuickBarHeightRef.current) < 1) return;
    lastQuickBarHeightRef.current = next;
    void api.resizeQuickBar(next).catch(() => undefined);
  }, [embedded, ocrExpanded]);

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
    const onReveal = () => {
      if (document.hidden) return;
      lastQuickBarHeightRef.current = 0;
      schedule();
    };
    const element = screenRef.current;
    const card = cardRef.current;
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(schedule);
      if (element) observer.observe(element);
      if (card) observer.observe(card);
    }
    let mutator: MutationObserver | null = null;
    if (card && typeof MutationObserver !== "undefined") {
      mutator = new MutationObserver(schedule);
      mutator.observe(card, { childList: true, subtree: true });
    }
    window.addEventListener("resize", schedule);
    window.addEventListener("focus", onReveal);
    document.addEventListener("visibilitychange", onReveal);
    syncQuickBarHeight();
    return () => {
      observer?.disconnect();
      mutator?.disconnect();
      window.removeEventListener("resize", schedule);
      window.removeEventListener("focus", onReveal);
      document.removeEventListener("visibilitychange", onReveal);
      if (frame !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(frame);
      }
    };
  }, [embedded, syncQuickBarHeight]);

  // 内容变化（候选条、自定义提醒、附件缩略图、多行正文等）后同步一次高度。
  useEffect(() => {
    syncQuickBarHeight();
  });

  // 正文变化（输入、粘贴、草稿恢复、OCR 插入、清空）时同步文本框自然高度。
  useEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    element.style.height = "auto";
    const maxHeight = embedded ? 144 : 240;
    if (text === "") {
      element.style.height = "";
    } else if (element.scrollHeight > 0) {
      element.style.height = `${Math.min(maxHeight, element.scrollHeight)}px`;
    }
    if (!embedded) syncQuickBarHeight();
  }, [text, embedded, syncQuickBarHeight]);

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

  // 连续输入优先：组词开始、输入、粘贴或添加附件时，短暂反馈立即让位。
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
    onTextPresenceChangeRef.current?.(text !== "" || attachments.length > 0);
  }, [text, attachments.length]);

  const currentContextJson = useCallback(
    () =>
      buildContext(todoRef.current, {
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
      if (privateModeRef.current) return Promise.resolve();
      const body = textRef.current;
      const contextJson = currentContextJson();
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
          setError(t(`草稿保存失败，原文已保留在本机暂存：${errorText(err)}`, `Draft save failed. Your text is kept in local backup: ${errorText(err)}`));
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

  // 刷盘正文草稿 + 未插入的 OCR 校对修订；任一失败返回 false 以阻断隐藏或提交。
  const flushAllDrafts = useCallback(async (): Promise<boolean> => {
    clearTimers();
    try {
      await persistDraft(false);
    } catch {
      draftFailedRef.current = true;
    }
    const draftOk = !draftFailedRef.current;
    let ocrOk = true;
    if (composerRef.current) {
      try {
        ocrOk = await composerRef.current.flushPendingOcrEdits();
      } catch {
        ocrOk = false;
      }
    }
    if (!ocrOk) {
      setError(t("OCR 校对文字保存失败，已保留本地修改，请重试", "Failed to save OCR corrections. Local edits kept. Please retry."));
    }
    return draftOk && ocrOk;
  }, [clearTimers, persistDraft]);
  const flushAllRef = useRef(flushAllDrafts);
  flushAllRef.current = flushAllDrafts;

  const ensureDraft = useCallback((): Promise<Draft> => {
    return runDraftWrite(async () => {
      if (draftRef.current) return draftRef.current;
      const body = textRef.current;
      const contextJson = currentContextJson();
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
      // 兼容旧草稿：contextJson 中的 commandActive/aiMode 字段一律忽略，按普通便签/待办完整恢复。
      setTodo(Boolean(context.todo));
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

      // Compare with the restored fields, so merely focusing and blurring an
      // older draft with missing optional fields does not write a new version.
      lastSavedRef.current = { body: existing.body, contextJson: currentContextJson() };
      setSaveState("saved");
      void refreshAttachments(existing.id);
      onDraftChangedRef.current?.();
    },
    [currentContextJson, refreshAttachments],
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
    setError(t("上次草稿未能落盘，已从本机暂存恢复当前输入，请检查后重试保存草稿", "The last draft was not saved. Input restored from local backup; please review and save again."));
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
      pendingTagsRef.current = [];
      setPendingTags([]);
      setTagPickerOpen(false);
      setTagInput("");
      setActiveTagQuery(null);
      lastCheckedValueRef.current = "";
      lastCursorRef.current = { start: 0, end: 0 };
      setTodo(false);
      setColor(NONE_COLOR);
      setTodoDay(day);
      todoDayRef.current = day;
      setTodoDueAt(null);
      todoDueAtRef.current = null;
      setTodoQuick(null);
      todoQuickRef.current = null;
      setTodoUrgent(false);
      todoUrgentRef.current = false;
      setTodoNlpIgnoredFor(null);
      setTodoRemind(false);
      todoRemindRef.current = false;
      setTodoRemindAt(null);
      todoRemindAtRef.current = null;
      setTodoRemindOffsetMin(null);
      todoRemindOffsetMinRef.current = null;
      setTodoRepeatRule(null);
      todoRepeatRuleRef.current = null;
      setDateOpen(false);
      setTodoCustomOpen(false);
      setQuickLateConfirm(null);
      setTimeBoundary(null);
      setReminderNotice(null);
      setParse(null);
      setRecovered(false);
      setSaveState("idle");
      setError(null);
      setSavedFeedback(null);
      setInsertUndo(null);
      setInputHints([]);
      setHintsExpanded(false);
      setHintsDismissedFor(null);
      lastSavedRef.current = null;
    },
    [clearTimers],
  );

  const clearRemovedDraftState = useCallback(() => {
    const day = entryDayRef.current || todayIso();
    resetComposerState(day);
    setOwnerOverride(null);
    draftOwnerRef.current = `new:${embeddedRef.current ? "dock" : "quick"}:${day}`;
    clearEmergencyDraft(draftOwnerRef.current);
    lastSavedRef.current = {
      body: "",
      contextJson: buildContext(false, {
        color: NONE_COLOR,
        day,
        todoDay: day,
        todoDueAt: null,
        todoQuick: null,
      }),
    };
  }, [resetComposerState]);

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
      if (composerRef.current) {
        const ocrOk = await composerRef.current.flushPendingOcrEdits();
        if (!ocrOk) {
          setError(t("OCR 校对文字保存失败，已保留本地修改，请稍后重试", "Failed to save OCR corrections. Local edits kept. Please try again shortly."));
          return;
        }
      }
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
        contextJson: buildContext(false, {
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

  const handledRestoreTokenRef = useRef<number | null>(null);

  const focusRestoredTextarea = useCallback(
    (bodyLength: number) => {
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        try {
          el.setSelectionRange(bodyLength, bodyLength);
        } catch {
          // ignore
        }
        el.style.height = "auto";
        el.style.height = `${Math.min(embeddedRef.current ? 144 : 240, Math.max(36, el.scrollHeight || 48))}px`;
        try {
          el.scrollIntoView({ block: "nearest" });
        } catch {
          // ignore jsdom
        }
      });
    },
    [],
  );

  // 启动时恢复草稿、附件与指令状态（重新检查模式）
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        let loadOwner = draftOwnerRef.current;
        let explicitRestore = false;
        let fallbackDraft: Draft | null = null;
        if (restoreRequest && handledRestoreTokenRef.current !== restoreRequest.token) {
          handledRestoreTokenRef.current = restoreRequest.token;
          loadOwner = restoreRequest.ownerKey;
          fallbackDraft = restoreRequest.draft ?? null;
          explicitRestore = true;
          onRestoreHandled?.(restoreRequest.token);
        } else {
          try {
            const requested = window.localStorage?.getItem("stellajot:loadDraftOwner");
            if (requested) {
              window.localStorage.removeItem("stellajot:loadDraftOwner");
              loadOwner = requested;
              explicitRestore = true;
            }
          } catch {
            // localStorage 不可用时按默认入口键恢复
          }
        }
        const existing = (await api.getDraft(loadOwner).catch(() => null)) ?? fallbackDraft;
        if (!alive) return;
        if (existing) {
          if (!userInteractedRef.current || explicitRestore) {
            if (loadOwner !== draftOwnerRef.current) {
              draftOwnerRef.current = loadOwner;
              setOwnerOverride(loadOwner);
            }
            applyDraft(existing);
            if (explicitRestore) {
              focusRestoredTextarea(existing.body.length);
            }
          }
        } else if (!userInteractedRef.current) {
          if (applyEmergencySnapshot(loadOwner)) {
            // 已从本机应急暂存恢复上次未落盘的输入
          } else {
            lastCheckedValueRef.current = "";
            lastSavedRef.current = {
              body: "",
              contextJson: currentContextJson(),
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

  // 已挂载态收到外层新的恢复请求（例如主面板从草稿页点击「继续编辑」）
  useEffect(() => {
    if (!restoreRequest || handledRestoreTokenRef.current === restoreRequest.token) return;
    handledRestoreTokenRef.current = restoreRequest.token;
    onRestoreHandled?.(restoreRequest.token);
    let alive = true;
    void (async () => {
      const ok = await loadOwnerDraft(restoreRequest.ownerKey);
      if (!alive) return;
      if (ok) {
        focusRestoredTextarea(textRef.current.length);
      } else if (restoreRequest.draft) {
        draftOwnerRef.current = restoreRequest.ownerKey;
        setOwnerOverride(restoreRequest.ownerKey);
        applyDraft(restoreRequest.draft);
        focusRestoredTextarea(restoreRequest.draft.body.length);
      }
    })();
    return () => {
      alive = false;
    };
  }, [applyDraft, focusRestoredTextarea, loadOwnerDraft, restoreRequest]);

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
          return await flushAllRef.current();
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
  }, []);

  // 快捷浮窗专属事件：自动收起确认（先刷盘正文与 OCR 修订再 ack）、托盘截图写入草稿与聚焦正文。
  useEffect(() => {
    if (embedded) return undefined;
    let alive = true;
    const unlisteners: Array<() => void> = [];
    const register = (promise: Promise<() => void>) => {
      void promise
        .then((fn) => {
          if (alive) unlisteners.push(fn);
          else fn();
        })
        .catch(() => undefined);
    };
    register(
      events.onQuickBarCollapsePrepare((request) => {
        if (privateModeRef.current) {
          exitPrivateModeRef.current(true);
        }
        void flushAllRef.current().then((ok) => {
          if (!alive) return;
          void api.quickBarCollapseAck(request.requestId, ok).catch(() => undefined);
        });
      }),
    );
    register(
      events.onQuickBarScreenshot((payload) => {
        if (!alive || !payload || typeof payload.dataUrl !== "string") return;
        void uploadDataUrlRef.current(
          payload.dataUrl,
          payload.name || `screenshot-${Date.now()}.png`,
        );
      }),
    );
    register(
      events.onQuickBarScreenshotError((payload) => {
        if (!alive) return;
        setError(
          t(
            `截图失败：${payload?.message || t("未知错误", "Unknown error")}`,
            `Screenshot failed: ${payload?.message || t("未知错误", "Unknown error")}`,
          ),
        );
      }),
    );
    register(
      events.onQuickBarFocusInput(() => {
        if (!alive || embeddedRef.current) return;
        requestAnimationFrame(() => textareaRef.current?.focus());
      }),
    );
    return () => {
      alive = false;
      unlisteners.forEach((fn) => fn());
    };
  }, [embedded]);

  // 外部丢弃/提交当前草稿（例如在主面板草稿箱或回收站操作）时，立即清空本窗口残留草稿，避免再次丢弃报错。
  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | null = null;
    void events
      .onDraftChanged((payload) => {
        if (!alive || typeof payload !== "string") return;
        if (selfRemovedDraftsRef.current.delete(payload)) return;
        const current = draftRef.current;
        if (current && payload === current.id) {
          clearTimers();
          clearRemovedDraftState();
          onDraftChangedRef.current?.();
        }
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
  }, [clearRemovedDraftState, clearTimers]);

  // 首次打开时原生聚焦事件可能早于浮窗挂载。
  useEffect(() => {
    if (!embedded && hydrated && !document.hidden && document.activeElement === document.body) {
      textareaRef.current?.focus();
    }
  }, [embedded, hydrated]);

  // 停止输入 500ms 防抖刷盘；持续输入最长每 1.5s 刷盘一次；IME 组合态及私密写入态期间不写普通草稿盘
  useEffect(() => {
    if (!hydrated || privateMode) return undefined;
    if (composingRef.current) return undefined;
    const contextJson = buildContext(todo, {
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
  }, [text, todo, hydrated, privateMode, attachments.length, composeTick, color, entryDay, todoDay, todoDueAt, todoQuick, todoRemind, todoRemindAt, todoRemindOffsetMin]);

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
      if (privateAutoHideTimerRef.current !== null) window.clearTimeout(privateAutoHideTimerRef.current);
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

  // 普通输入时防抖调用本地时间解析（仅本机，不触发任何网络请求；私密写入态绝不解析）
  useEffect(() => {
    if (privateMode) {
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
  }, [text, privateMode]);

  // 停笔 600ms 轻提示：仅开启试用开关、非私密写入、非输入法组合态且去空白长度 >= 4 时静默请求；
  // 有命中时只在工具行下方追加单行可忽略提示，绝不抢焦点、不改动正文与回车行为。
  useEffect(() => {
    if (!inputHintEnabled || privateMode) {
      setInputHints((previous) => (previous.length ? [] : previous));
      setHintsExpanded((previous) => (previous ? false : previous));
      setHintsDismissedFor((previous) => (previous === null ? previous : null));
      return undefined;
    }
    const value = text.trim();
    if (value.length < 4 || composingRef.current) {
      setInputHints((previous) => (previous.length ? [] : previous));
      setHintsExpanded((previous) => (previous ? false : previous));
      return undefined;
    }
    if (hintsDismissedFor === value) return undefined;
    // 正文变化后先收起旧提示，等停笔 600ms 再静默请求，避免显示上一稿的关联。
    setInputHints((previous) => (previous.length ? [] : previous));
    setHintsExpanded((previous) => (previous ? false : previous));
    let alive = true;
    const timer = window.setTimeout(() => {
      if (composingRef.current) return;
      api
        .getInputRelatedHints(value, undefined, 3)
        .then((list) => {
          if (!alive || composingRef.current) return;
          if (textRef.current.trim() !== value) return;
          setInputHints(Array.isArray(list) ? list : []);
          setHintsExpanded(false);
        })
        .catch(() => {
          if (alive) {
            setInputHints((previous) => (previous.length ? [] : previous));
            setHintsExpanded((previous) => (previous ? false : previous));
          }
        });
    }, 600);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [text, inputHintEnabled, privateMode, composeTick, hintsDismissedFor]);

  const openInputHint = useCallback(
    async (item: RelatedRecord) => {
      if (onOpenRelatedRef.current) {
        onOpenRelatedRef.current(item);
        return;
      }
      const targetNoteId = item.sourceKind === "note" ? item.sourceId : item.noteId;
      if (!targetNoteId) {
        show(t(`原文：${item.snippet || item.title}`, `Source: ${item.snippet || item.title}`), {
          tone: "info",
          detail: item.date ?? undefined,
        });
        return;
      }
      try {
        await api.openNoteWindow(targetNoteId, false);
      } catch (err) {
        show(t("打开相关记录失败", "Failed to open related record"), { tone: "error", detail: errorText(err) });
      }
    },
    [show],
  );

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
      setError(t("正文已变化，无法撤销本次插入", "The text has changed; cannot undo this insertion"));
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
      if (privateModeRef.current) {
        if (privateAttachmentsRef.current.length >= 12) {
          setError(t("单次最多附带 12 张私密图片", "Up to 12 private images can be attached at a time"));
          return;
        }
        const comma = dataUrl.indexOf(",");
        const base64Data = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
        const key = replaceKey ?? `pv-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        setPrivateAttachments((previous) => [...previous, { key, name, dataUrl, base64Data }]);
        setError(null);
        return;
      }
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
        setError(t(`图片保存失败，已保留本地预览与原文：${errorText(err)}`, `Failed to save image. Local preview and text kept: ${errorText(err)}`));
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
      const capsNow = getPlatformCapabilities();
      if (!capsNow.supportsScreenCapture && capsNow.supportsCameraCapture) {
        const photo = await nativeMobile.capturePhoto({ isPrivate: privateModeRef.current });
        if (photo?.base64Data) {
          await uploadDataUrlRef.current(
            photo.base64Data,
            photo.fileName ||
              `photo-${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}.jpg`,
          );
        }
        return;
      }
      const dataUrl = await api.captureRegion();
      if (dataUrl) {
        await uploadDataUrlRef.current(
          dataUrl,
          `screenshot-${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}.png`,
        );
      }
    } catch (err) {
      setError(t(`截图失败：${errorText(err)}`, `Screenshot failed: ${errorText(err)}`));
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

  useEffect(() => {
    if (!shotMenuOpen && !voiceMenuOpen) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      if (
        shotMenuOpen &&
        shotSplitRef.current &&
        !shotSplitRef.current.contains(event.target as Node)
      ) {
        setShotMenuOpen(false);
      }
      if (
        voiceMenuOpen &&
        voiceSplitRef.current &&
        !voiceSplitRef.current.contains(event.target as Node)
      ) {
        setVoiceMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [shotMenuOpen, voiceMenuOpen]);

  const removeLocalAttachment = useCallback((item: DraftAttachmentView) => {
    setAttachments((previous) => previous.filter((entry) => entry.key !== item.key));
  }, []);

  const restoreLocalAttachment = useCallback((item: DraftAttachmentView, index: number) => {
    setAttachments((previous) => {
      if (previous.some((entry) => entry.key === item.key)) return previous;
      const next = [...previous];
      const clamped = Math.max(0, Math.min(index, next.length));
      next.splice(clamped, 0, item);
      return next;
    });
  }, []);

  const exitPrivateMode = useCallback((restoreOrdinary: boolean) => {
    if (privateAutoHideTimerRef.current !== null) {
      window.clearTimeout(privateAutoHideTimerRef.current);
      privateAutoHideTimerRef.current = null;
    }
    privateModeRef.current = false;
    setPrivateMode(false);
    privateAttachmentsRef.current = [];
    setPrivateAttachments([]);
    setPrivateStashHint(null);
    setPrivateNotice(null);
    setError(null);
    const stashed = stashedOrdinaryRef.current;
    stashedOrdinaryRef.current = null;
    if (restoreOrdinary && stashed) {
      textRef.current = stashed.text;
      setText(stashed.text);
      lastCheckedValueRef.current = stashed.text;
      colorRef.current = stashed.color;
      setColor(stashed.color);
      todoRef.current = stashed.todo;
      setTodo(stashed.todo);
      attachmentsRef.current = stashed.attachments;
      setAttachments(stashed.attachments);
      setRecovered(stashed.recovered);
    } else {
      textRef.current = "";
      setText("");
      pendingTagsRef.current = [];
      setPendingTags([]);
      setTagPickerOpen(false);
      setTagInput("");
      setActiveTagQuery(null);
      lastCheckedValueRef.current = "";
      colorRef.current = NONE_COLOR;
      setColor(NONE_COLOR);
      todoRef.current = false;
      setTodo(false);
    }
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.style.height = "auto";
      if (restoreOrdinary) el.focus();
    });
  }, []);
  const exitPrivateModeRef = useRef(exitPrivateMode);
  exitPrivateModeRef.current = exitPrivateMode;

  const togglePrivateMode = useCallback(async () => {
    if (privateAutoHideTimerRef.current !== null) {
      window.clearTimeout(privateAutoHideTimerRef.current);
      privateAutoHideTimerRef.current = null;
    }
    if (privateModeRef.current) {
      exitPrivateMode(true);
      return;
    }
    setPrivateNotice(null);
    setError(null);
    try {
      const status = await api.vaultStatus();
      if (!status.initialized) {
        setPrivateNotice({
          message: t("尚未开启私密空间，请先设置独立口令", "Private Space is not set up yet. Set a separate passcode first."),
          actionLabel: t("去开启", "Set up"),
        });
        return;
      }
      if (!status.unlocked && !status.canBlindWrite) {
        setPrivateNotice({
          message: t("请先解锁一次私密空间以启用免解锁写入", "Unlock Private Space once to enable writing without unlocking"),
          actionLabel: t("去解锁", "Unlock"),
        });
        return;
      }
    } catch (err) {
      setError(t(`读取私密空间状态失败：${errorText(err)}`, `Failed to read Private Space status: ${errorText(err)}`));
      return;
    }

    clearTimers();
    await flushRef.current().catch(() => undefined);
    await saveChainRef.current.catch(() => undefined);

    const hasOrdinary = Boolean(textRef.current.trim() || attachmentsRef.current.length > 0);
    stashedOrdinaryRef.current = {
      text: textRef.current,
      color: colorRef.current,
      todo: todoRef.current,
      attachments: attachmentsRef.current,
      recovered,
    };
    privateModeRef.current = true;
    setPrivateMode(true);
    dismissTransientFeedback();
    textRef.current = "";
    setText("");
    lastCheckedValueRef.current = "";
    lastCursorRef.current = { start: 0, end: 0 };
    colorRef.current = NONE_COLOR;
    setColor(NONE_COLOR);
    todoRef.current = false;
    setTodo(false);
    setDateOpen(false);
    setTodoCustomOpen(false);
    setQuickLateConfirm(null);
    setTimeBoundary(null);
    setReminderNotice(null);
    setShotMenuOpen(false);
    setParse(null);
    setInputHints([]);
    setHintsExpanded(false);
    privateAttachmentsRef.current = [];
    setPrivateAttachments([]);
    setPrivateStashHint(hasOrdinary ? t("已保留原普通草稿，当前内容将加密存入私密空间", "Your regular draft is preserved; this content will be encrypted and saved to Private Space") : null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.style.height = "auto";
      el.focus();
    });
  }, [clearTimers, dismissTransientFeedback, exitPrivateMode, recovered]);

  const handleChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    if (privateAutoHideTimerRef.current !== null) {
      window.clearTimeout(privateAutoHideTimerRef.current);
      privateAutoHideTimerRef.current = null;
    }
    if (privateNotice) setPrivateNotice(null);
    const rawValue = event.target.value;
    const rawCaret = event.target.selectionStart ?? rawValue.length;
    const native = event.nativeEvent as InputEvent;
    userInteractedRef.current = true;
    setRecovered(false);
    if (timeBoundary) setTimeBoundary(null);
    if (quickLateConfirm) setQuickLateConfirm(null);
    // 新输入开始时让位：清除「已保存 撤销」/插入撤销反馈，避免覆盖/粘住用户正在写的字。
    dismissTransientFeedback();
    const composing = composingRef.current || Boolean(native?.isComposing);
    const shorthand =
      !composing && !todoRef.current
        ? autoConvertChecklistShorthand(textRef.current, rawValue, rawCaret)
        : null;
    const value = shorthand ? shorthand.nextValue : rawValue;
    const nextCaret = shorthand ? shorthand.caret : rawCaret;
    if (!composing) lastCheckedValueRef.current = value;
    if (hintsDismissedFor !== null && value.trim() !== hintsDismissedFor) {
      setHintsDismissedFor(null);
    }
    textRef.current = value;
    setText(value);
    const nextEnd = shorthand ? nextCaret : (event.target.selectionEnd ?? value.length);
    lastCursorRef.current = {
      start: nextCaret,
      end: nextEnd,
    };
    if (!composing && !privateModeRef.current && !todoRef.current && nextCaret === nextEnd) {
      setActiveTagQuery(detectActiveTagQuery(value, nextCaret));
    } else {
      setActiveTagQuery(null);
    }
    const element = event.target;
    if (shorthand) {
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.selectionStart = nextCaret;
        el.selectionEnd = nextCaret;
        el.style.height = "auto";
        el.style.height = `${Math.min(embedded ? 144 : 240, el.scrollHeight || 48)}px`;
      });
    } else {
      element.style.height = "auto";
      element.style.height = `${Math.min(embedded ? 144 : 240, element.scrollHeight || 48)}px`;
    }
  };

  const handleCompositionStart = () => {
    composingRef.current = true;
    compositionStartValueRef.current = textRef.current;
    setInputHints([]);
    setHintsExpanded(false);
    dismissTransientFeedback();
    startComposingDefer();
    clearTimers();
  };

  const handleCompositionEnd = (event: { currentTarget: HTMLTextAreaElement }) => {
    composingRef.current = false;
    endComposingDefer();
    const value = event.currentTarget.value;
    lastCheckedValueRef.current = value;
    textRef.current = value;
    setText(value);
    setComposeTick((tick) => tick + 1);
  };

  const refreshTagCatalog = useCallback(() => {
    if (typeof api.listTags !== "function") return;
    api
      .listTags()
      .then((list) => {
        if (Array.isArray(list)) setAllTags(list);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    refreshTagCatalog();
  }, [refreshTagCatalog]);

  const togglePendingTag = useCallback((tag: string) => {
    const cleaned = cleanTagToken(tag);
    if (!isValidTagName(cleaned)) return;
    setPendingTags((prev) => {
      const exists = prev.some((t) => t.toLowerCase() === cleaned.toLowerCase());
      const next = exists
        ? prev.filter((t) => t.toLowerCase() !== cleaned.toLowerCase())
        : normalizeTags([...prev, cleaned]);
      pendingTagsRef.current = next;
      return next;
    });
  }, []);

  const applyTagSuggestion = useCallback(
    (tag: string) => {
      const q = activeTagQuery;
      if (!q) {
        togglePendingTag(tag);
        return;
      }
      const { nextText, nextCaret } = applyInlineTagReplacement(textRef.current, q);
      const nextTags = normalizeTags([...pendingTagsRef.current, tag]);
      pendingTagsRef.current = nextTags;
      setPendingTags(nextTags);
      setActiveTagQuery(null);
      lastCheckedValueRef.current = nextText;
      textRef.current = nextText;
      setText(nextText);
      lastCursorRef.current = { start: nextCaret, end: nextCaret };
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.selectionStart = nextCaret;
        el.selectionEnd = nextCaret;
      });
    },
    [activeTagQuery, togglePendingTag],
  );

  const rememberCursor = (element: HTMLTextAreaElement) => {
    const start = element.selectionStart ?? 0;
    const end = element.selectionEnd ?? 0;
    lastCursorRef.current = { start, end };
    if (!privateMode && !todo && start === end) {
      setActiveTagQuery(detectActiveTagQuery(element.value, start));
    } else {
      setActiveTagQuery(null);
    }
  };

  // Esc 逐层退出：先收起二级弹层（日期/提醒/确认条），无弹层时刷盘正文与 OCR 修订后隐藏浮窗。
  const handleWindowEscape = useCallback((): boolean => {
    if (suspendedRef.current) return false;
    if (shotMenuOpen) {
      setShotMenuOpen(false);
      shotCaretRef.current?.focus();
      return true;
    }
    if (voiceMenuOpen) {
      setVoiceMenuOpen(false);
      voiceCaretRef.current?.focus();
      return true;
    }
    if (activeTagQuery) {
      setActiveTagQuery(null);
      textareaRef.current?.focus();
      return true;
    }
    if (
      dateOpen ||
      tagPickerOpen ||
      todoCustomOpen ||
      quickLateConfirm !== null ||
      timeBoundary !== null
    ) {
      setDateOpen(false);
      setTagPickerOpen(false);
      setTodoCustomOpen(false);
      setQuickLateConfirm(null);
      setTimeBoundary(null);
      textareaRef.current?.focus();
      return true;
    }
    if (privateNotice) {
      setPrivateNotice(null);
      textareaRef.current?.focus();
      return true;
    }
    if (privateMode) {
      exitPrivateMode(true);
      return true;
    }
    clearTimers();
    endComposingDefer();
    void flushAllRef.current().then((ok) => {
      if (!ok) return;
      if (!embeddedRef.current) {
        void api.hideQuickBar().catch(() => undefined);
      }
      onHiddenRef.current?.();
    });
    return true;
  }, [
    activeTagQuery,
    clearTimers,
    dateOpen,
    endComposingDefer,
    exitPrivateMode,
    privateMode,
    privateNotice,
    quickLateConfirm,
    shotMenuOpen,
    tagPickerOpen,
    voiceMenuOpen,
    timeBoundary,
    todoCustomOpen,
  ]);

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
      handleWindowEscape();
      return;
    }
    if (!privateMode && !todo && event.key === " " && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const target = event.currentTarget;
      const caret = target.selectionStart ?? textRef.current.length;
      if (caret === (target.selectionEnd ?? caret)) {
        const absorbed = absorbTrailingTagToken(textRef.current, caret);
        if (absorbed) {
          event.preventDefault();
          const nextTags = normalizeTags([...pendingTagsRef.current, absorbed.tag]);
          pendingTagsRef.current = nextTags;
          setPendingTags(nextTags);
          userInteractedRef.current = true;
          setRecovered(false);
          dismissTransientFeedback();
          lastCheckedValueRef.current = absorbed.nextText;
          textRef.current = absorbed.nextText;
          setText(absorbed.nextText);
          lastCursorRef.current = { start: absorbed.nextCaret, end: absorbed.nextCaret };
          requestAnimationFrame(() => {
            const el = textareaRef.current;
            if (!el) return;
            el.selectionStart = absorbed.nextCaret;
            el.selectionEnd = absorbed.nextCaret;
          });
          return;
        }
      }
    }
    if (isShiftNewlineKey(event)) {
      const target = event.currentTarget;
      const start = target.selectionStart ?? textRef.current.length;
      const lineStart = textRef.current.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
      const lineEndIdx = textRef.current.indexOf("\n", start);
      const currentLine = textRef.current.slice(
        lineStart,
        lineEndIdx === -1 ? textRef.current.length : lineEndIdx,
      );
      if (parseChecklistLine(currentLine) === null) {
        // 普通文本行的 Shift+Enter 一律交由浏览器默认换行。
        return;
      }
      event.preventDefault();
      const { nextValue, caret } = insertSmartNewline(target, textRef.current);
      userInteractedRef.current = true;
      setRecovered(false);
      dismissTransientFeedback();
      lastCheckedValueRef.current = nextValue;
      textRef.current = nextValue;
      setText(nextValue);
      lastCursorRef.current = { start: caret, end: caret };
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.selectionStart = caret;
        el.selectionEnd = caret;
        el.style.height = "auto";
        el.style.height = `${Math.min(embedded ? 144 : 240, el.scrollHeight || 48)}px`;
      });
      return;
    }
    if (isPlainEnterSubmitKey(event) || isCtrlEnterSubmitKey(event)) {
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
        selfRemovedDraftsRef.current.add(current.id);
        await api.deleteDraft(newOperationId(), current.id, current.version);
      }
    } catch (err) {
      selfRemovedDraftsRef.current.delete(current?.id ?? "");
      // 草稿可能已在其他窗口被丢弃：复核当前 owner 下是否仍存在，已不存在则按已丢弃静默收口。
      if (current) {
        const stillExists = await api.getDraft(draftOwnerRef.current).catch(() => current);
        if (stillExists) {
          setError(t(`丢弃草稿失败：${errorText(err)}`, `Failed to discard draft: ${errorText(err)}`));
          return;
        }
      } else {
        setError(t(`丢弃草稿失败：${errorText(err)}`, `Failed to discard draft: ${errorText(err)}`));
        return;
      }
    }
    clearRemovedDraftState();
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
        if (!element) return;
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
        show(t("原稿已退回草稿箱", "Original draft returned to Drafts"), { tone: "info", durationMs: 3000 });
      }
      textareaRef.current?.focus();
    } catch (err) {
      if (isIpcCode(err, "UNDO_CONFLICT")) {
        show(t("撤销冲突：内容已有新版本，未覆盖", "Undo conflict: a newer version exists, so nothing was overwritten"), { tone: "error", detail: errorText(err) });
      } else {
        show(t("撤销失败", "Undo failed"), { tone: "error", detail: errorText(err) });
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
    if (privateModeRef.current) {
      const rawPrivate = textRef.current;
      const pvAtts = privateAttachmentsRef.current;
      if (!rawPrivate.trim() && pvAtts.length === 0) return;
      busyRef.current = true;
      setBusy(true);
      setError(null);
      try {
        await api.vaultQuickCreateNote(
          rawPrivate,
          colorRef.current || NONE_COLOR,
          pvAtts.map((item) => ({ fileName: item.name, base64Data: item.base64Data })),
        );
        exitPrivateMode(true);
        show(t("已加密存入私密空间", "Encrypted and saved to Private Space"), { tone: "success", durationMs: 2200 });
        if (!embeddedRef.current) {
          privateAutoHideTimerRef.current = window.setTimeout(() => {
            privateAutoHideTimerRef.current = null;
            void api.hideQuickBar().catch(() => undefined);
            onHiddenRef.current?.();
          }, 900);
        }
      } catch (err) {
        setError(t(`私密存入失败：${errorText(err)}`, `Failed to save privately: ${errorText(err)}`));
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
      return;
    }
    const raw = textRef.current;
    if (uploading.current || attachmentsRef.current.some(a => a.status !== "saved")) {
      setError(t("请等待图片保存完成，或重试未保存的图片", "Wait for images to finish saving, or retry unsaved images"));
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
      if (composerRef.current) {
        const ocrOk = await composerRef.current.flushPendingOcrEdits();
        if (!ocrOk) {
          setError(t("OCR 校对文字保存失败，已保留本地修改，请重试", "Failed to save OCR corrections. Local edits kept. Please retry."));
          return;
        }
      }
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
      };

      if (todo && !candidate && attachmentsRef.current.length === 0) {
        const activeNlp =
          !plannedReminder.remindAt &&
          raw.trim() &&
          todoNlpIgnoredFor !== raw.trim()
            ? parseChineseNlpReminder(raw.trim())
            : null;
        const planDay = activeNlp?.planDay || todoDayRef.current || day;
        const finalRemindAt = plannedReminder.remindAt ?? activeNlp?.remindAt ?? null;
        const finalRepeat =
          plannedReminder.remindAt !== null
            ? todoRepeatRuleRef.current
            : (activeNlp?.repeatRule ?? null);
        const finalUrgent = Boolean(
          finalRemindAt !== null && (todoUrgentRef.current || activeNlp?.urgent),
        );
        await api.createItem(opId, {
          kind: "todo",
          title: activeNlp ? activeNlp.cleanTitle : raw.trim(),
          originalDay: planDay,
          planDay,
          dueAt: plannedReminder.dueAt,
          remindAt: finalRemindAt,
          remindOffsetMin: plannedReminder.remindOffsetMin,
          repeatRule: finalRepeat,
          urgent: finalUrgent,
          tz: "Asia/Shanghai",
          localOnly,
          searchable: true,
        } satisfies CreateItemInput);
        if (draftRef.current) {
          selfRemovedDraftsRef.current.add(draftRef.current.id);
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
        tags: pendingTagsRef.current.length > 0 ? pendingTagsRef.current : undefined,
        localOnly,
        searchable: true,
      };
      let note: Note;
      if (currentDraft) {
        selfRemovedDraftsRef.current.add(currentDraft.id);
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
          setError(t(`已保存便签，但附带创建日程失败：${errorText(err)}`, `Note saved, but failed to create the attached schedule item: ${errorText(err)}`));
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
            repeatRule:
              candidate.remindAt !== null && candidate.kind !== "event"
                ? todoRepeatRuleRef.current
                : null,
            tz: "Asia/Shanghai",
            localOnly,
            searchable: true,
          });
        } catch (err) {
          itemOperationId = null;
          setError(t(`已保存便签，但创建提醒失败：${errorText(err)}`, `Note saved, but failed to create the reminder: ${errorText(err)}`));
        }
      }

      finishReset();
      refreshTagCatalog();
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
    } catch (err) {
      setSaveState("error");
      setError(t(`保存失败，原文已保留：${errorText(err)}`, `Save failed. Your text is preserved: ${errorText(err)}`));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const submitPlainRef = useRef(submitPlain);
  submitPlainRef.current = submitPlain;

  /** 按钮与物理键盘共用的唯一提交入口（普通保存 / 待办添加）。 */
  const submitEntry = () => {
    if (busyRef.current) return;
    void submitPlainRef.current();
  };
  const submitEntryRef = useRef(submitEntry);
  submitEntryRef.current = submitEntry;

  const latestParse = privateMode ? null : parse;
  const hasDraftSurface = !privateMode && (Boolean(draft) || text !== "" || attachments.length > 0);

  // 焦点在日期/时间/提醒面板内时按 Esc 也只收起当前弹层，不退出或隐藏整个浮窗。
  useEffect(() => {
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (suspendedRef.current) return;
      if (shotMenuOpen) {
        event.preventDefault();
        setShotMenuOpen(false);
        shotCaretRef.current?.focus();
        return;
      }
      if (voiceMenuOpen) {
        event.preventDefault();
        setVoiceMenuOpen(false);
        voiceCaretRef.current?.focus();
        return;
      }
      if (!(dateOpen || todoCustomOpen || quickLateConfirm !== null || timeBoundary !== null)) {
        return;
      }
      event.preventDefault();
      setDateOpen(false);
      setTodoCustomOpen(false);
      setQuickLateConfirm(null);
      setTimeBoundary(null);
      textareaRef.current?.focus();
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [dateOpen, todoCustomOpen, quickLateConfirm, shotMenuOpen, voiceMenuOpen, timeBoundary]);

  // 浮窗态全窗口 Esc：无论焦点在正文、OCR 校对框、附件还是工具栏都逐层退出；IME 组词期交给输入法。
  useEffect(() => {
    if (embedded) return undefined;
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.repeat) return;
      if (event.isComposing || composingRef.current || event.keyCode === 229) {
        return;
      }
      if (handleWindowEscape()) {
        event.preventDefault();
      }
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [embedded, handleWindowEscape]);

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

  useEffect(() => {
    if (!voiceRecording) return undefined;
    let alive = true;
    let unlisten: (() => void) | null = null;
    void events
      .onVoiceLevel((payload: VoiceLevelEvent) => {
        if (!alive || payload.mode === "test") return;
        setVoiceElapsedMs(payload.durationMs);
        setVoiceLevel(payload.level);
        setVoicePaused(payload.paused);
        if (payload.maxDurationMs > 0) {
          setVoiceMaxDurationMs(payload.maxDurationMs);
          if (payload.durationMs >= payload.maxDurationMs) {
            show(t("已达 120 分钟录音上限，点击完成可保存", "Reached the 120-minute recording limit. Click Done to save."), { tone: "info" });
          }
        }
      })
      .then((off) => {
        if (alive) unlisten = off;
        else off();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [voiceRecording, isOhos, show]);

  useEffect(() => {
    return () => {
      if (voiceRecordingRef.current && typeof api.voiceCancelRecording === "function") {
        void api.voiceCancelRecording().catch(() => undefined);
      }
    };
  }, []);

  const startVoiceRecording = useCallback(async () => {
    if (voiceBusy || voiceRecordingRef.current) return;
    setDateOpen(false);
    setShotMenuOpen(false);
    setVoiceMenuOpen(false);
    setTodoCustomOpen(false);
    setVoiceBusy(true);
    setError(null);
    try {
      if (isOhos) {
        const res = await nativeMobile.voiceStart({
          isPrivate: privateModeRef.current,
          keepAudio: voiceKeepAudio && !privateModeRef.current,
          longMode: true,
        });
        if (!res?.started) {
          show(t("请检查系统麦克风权限", "Check microphone permission"), { tone: "error" });
          return;
        }
        setVoiceElapsedMs(0);
        setVoiceLevel(0);
        setVoicePaused(false);
        setVoiceRecording(true);
        return;
      }
      if (typeof api.voiceStartRecording !== "function") {
        show(t("当前环境不支持语音录音", "Voice recording is not supported in this environment"), { tone: "error" });
        return;
      }
      const status = await api.voiceStartRecording("long", privateModeRef.current);
      setVoiceMaxDurationMs(status.maxDurationMs || 120 * 60 * 1000);
      setVoiceActiveSource(status.inputSource || "mic");
      setVoiceElapsedMs(0);
      setVoiceLevel(0);
      setVoicePaused(false);
      setVoiceRecording(true);
    } catch (err) {
      setError(t(`启动录音失败：${errorText(err)}`, `Failed to start recording: ${errorText(err)}`));
    } finally {
      setVoiceBusy(false);
    }
  }, [isOhos, show, voiceBusy]);

  const toggleVoicePause = useCallback(async () => {
    if (voiceBusy || !voiceRecordingRef.current) return;
    setVoiceBusy(true);
    try {
      if (isOhos) {
        const next = voicePaused
          ? await nativeMobile.voiceResume()
          : await nativeMobile.voicePause();
        setVoicePaused(next.paused);
      } else {
        const next = voicePaused
          ? await api.voiceResumeRecording()
          : await api.voicePauseRecording();
        setVoicePaused(next.paused);
      }
    } catch (err) {
      setError(t(`切换录音状态失败：${errorText(err)}`, `Failed to change recording state: ${errorText(err)}`));
    } finally {
      setVoiceBusy(false);
    }
  }, [isOhos, voiceBusy, voicePaused]);

  const cancelVoiceRecording = useCallback(async () => {
    if (voiceBusy) return;
    setVoiceBusy(true);
    try {
      if (isOhos) {
        await nativeMobile.voiceCancel();
      } else if (typeof api.voiceCancelRecording === "function") {
        await api.voiceCancelRecording();
      }
    } catch {
      // 取消录音忽略已停止状态
    } finally {
      setVoiceRecording(false);
      setVoicePaused(false);
      setVoiceElapsedMs(0);
      setVoiceLevel(0);
      setVoiceBusy(false);
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }, [isOhos, voiceBusy]);

  const finishVoiceRecording = useCallback(async () => {
    if (voiceBusy || !voiceRecordingRef.current) return;
    setVoiceBusy(true);
    setError(null);
    try {
      if (isOhos) {
        const shouldKeepAudio = voiceKeepAudio && !privateModeRef.current;
        let targetDraftId: string | null = null;
        if (shouldKeepAudio) {
          const targetDraft = await ensureDraft();
          targetDraftId = targetDraft.id;
        }
        const res = await nativeMobile.voiceStop();
        setVoiceRecording(false);
        setVoicePaused(false);
        setVoiceElapsedMs(0);
        setVoiceLevel(0);
        const transcript = (res?.transcript ?? "").trim();
        let savedAudio = false;
        if (
          shouldKeepAudio &&
          targetDraftId &&
          res?.audioFilePath &&
          typeof api.addAttachment === "function"
        ) {
          try {
            const att = await api.addAttachment(
              newOperationId(),
              { draftId: targetDraftId },
              res.audioFilePath,
            );
            await nativeMobile
              .setAttachmentAudioMeta(att.id, res.durationMs || 0, transcript || null)
              .catch(() => undefined);
            savedAudio = true;
            await refreshAttachments(targetDraftId);
            onDraftChangedRef.current?.();
          } catch {
            // 原声落盘失败不影响已识别文字插入
          }
        }
        if (transcript) {
          insertTextAtCursor(transcript);
          show(savedAudio ? t("语音已转写并保留原声附件", "Transcribed with original audio attached") : t("语音已转写并插入", "Transcribed and inserted"), { tone: "info" });
        } else if (savedAudio) {
          show(t("已保存录音附件", "Recording attachment saved"), { tone: "info" });
        }
        return;
      }
      const shouldKeepAudio = voiceKeepAudio && !privateModeRef.current;
      let targetDraftId: string | null = null;
      if (shouldKeepAudio) {
        const targetDraft = await ensureDraft();
        targetDraftId = targetDraft.id;
      }
      const result = await api.voiceStopRecording(
        newOperationId(),
        targetDraftId ? { draftId: targetDraftId } : null,
        shouldKeepAudio,
      );
      setVoiceRecording(false);
      setVoicePaused(false);
      setVoiceElapsedMs(0);
      setVoiceLevel(0);
      const transcript = result.transcript.trim();
      if (transcript) {
        insertTextAtCursor(transcript);
      }
      if (result.attachment && targetDraftId) {
        await refreshAttachments(targetDraftId);
        onDraftChangedRef.current?.();
      }
      if (!transcript && result.message) {
        show(result.message, { tone: "info" });
      } else if (result.attachment && transcript) {
        show(t("语音已转写并保留原声附件", "Transcribed with original audio attached"), { tone: "info" });
      } else if (result.attachment) {
        show(t("已保存录音附件", "Recording attachment saved"), { tone: "info" });
      }
    } catch (err) {
      setVoiceRecording(false);
      setVoicePaused(false);
      setError(t(`结束录音失败：${errorText(err)}`, `Failed to finish recording: ${errorText(err)}`));
    } finally {
      setVoiceBusy(false);
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }, [ensureDraft, insertTextAtCursor, isOhos, refreshAttachments, show, voiceBusy, voiceKeepAudio]);

  const importLocalAudio = useCallback(async () => {
    if (privateModeRef.current) {
      show(t("私密输入暂不支持直接导入本地音频", "Importing local audio is not available in private mode"), { tone: "info" });
      return;
    }
    if (typeof api.voiceImportAudioFile !== "function") {
      show(t("当前环境不支持导入本地音频", "Importing local audio is not supported in this environment"), { tone: "error" });
      return;
    }
    setDateOpen(false);
    setTodoCustomOpen(false);
    setQuickLateConfirm(null);
    const fileDefer = beginDockDefer("file_dialog");
    try {
      const targetDraft = await ensureDraft();
      const attachment = await api.voiceImportAudioFile(newOperationId(), {
        draftId: targetDraft.id,
      });
      if (attachment) {
        await refreshAttachments(targetDraft.id);
        onDraftChangedRef.current?.();
        show(t("已导入本地音频", "Local audio imported"), { tone: "info" });
      }
    } catch (err) {
      setError(t(`导入音频失败：${errorText(err)}`, `Failed to import audio: ${errorText(err)}`));
    } finally {
      fileDefer.end();
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }, [ensureDraft, refreshAttachments, show]);

  const dayLabelText = relativeDayLabel(entryDay || todayIso());
  const todayRef = todayIso();
  const todoPlanDay = todoDay || todayRef;
  const todoToolActive = todo;
  const todoEffectiveRemindAt = !todoRemind
    ? null
    : todoRemindOffsetMin !== null
      ? todoDueAt !== null
        ? todoDueAt + todoRemindOffsetMin * 60_000
        : null
      : todoRemindAt;
  const todoReminderSummary = todoEffectiveRemindAt !== null
    ? t(
        `${relativeDayLabel(msToIsoDate(todoEffectiveRemindAt), todayRef)} ${formatReminderLabel(todoEffectiveRemindAt, todayRef)} 提醒`,
        `${relativeDayLabel(msToIsoDate(todoEffectiveRemindAt), todayRef)} ${formatReminderLabel(todoEffectiveRemindAt, todayRef)} reminder`,
      ) +
      (todoRepeatRule ? ` · ↻ ${formatRepeatSummary(todoRepeatRule)}` : "") +
      (todoDueAt !== null
        ? t(
            ` · ${relativeDayLabel(msToIsoDate(todoDueAt), todayRef)} ${formatTime(todoDueAt)} 截止`,
            ` · due ${relativeDayLabel(msToIsoDate(todoDueAt), todayRef)} ${formatTime(todoDueAt)}`,
          )
        : "")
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
    setTodoRepeatRule(null);
    todoRepeatRuleRef.current = null;
    setTodoUrgent(false);
    todoUrgentRef.current = false;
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
        setReminderNotice(t("所选快捷提醒在新日期已过，请重新选择或不提醒", "The selected quick reminder is in the past on the new date. Choose another or no reminder."));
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
      const nextRule = next.clearRepeat
        ? null
        : next.repeatRule !== undefined
          ? next.repeatRule
          : todoRepeatRuleRef.current
            ? syncRepeatRuleTime(todoRepeatRuleRef.current, at)
            : null;
      setTodoRepeatRule(nextRule);
      todoRepeatRuleRef.current = nextRule;
      if (next.urgent !== undefined) {
        setTodoUrgent(next.urgent);
        todoUrgentRef.current = next.urgent;
      }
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

  const quickPastHints = todoToolActive
    ? QUICK_REMINDER_PRESETS.map((preset) => ({
        kind: preset.kind,
        hint: quickReminderPastHint(todoPlanDay, preset.kind, todayRef, Date.now()),
      })).filter((entry) => entry.hint !== null)
    : [];

  const todoNlp =
    todoToolActive &&
    !todoRemind &&
    text.trim().length > 0 &&
    todoNlpIgnoredFor !== text.trim()
      ? parseChineseNlpReminder(text.trim())
      : null;

  const selectedSmartPresetRef = useRef<{ id: string; at: number } | null>(null);
  const smartQuickForTodo = todoToolActive ? buildSmartQuickPresets().slice(0, 3) : [];

  const todoPanel = todoToolActive ? (
    <>
      <div className="todo-row reminder-quick-row" role="group" aria-label={t("快捷提醒", "Quick reminders")}>
        {smartQuickForTodo.map((preset) => {
          const selected =
            todoRemind &&
            todoRemindOffsetMin === null &&
            (todoRemindAt === preset.at ||
              (selectedSmartPresetRef.current?.id === preset.id &&
                selectedSmartPresetRef.current.at === todoRemindAt));
          return (
            <button
              key={preset.id}
              type="button"
              className={`todo-chip reminder-quick-chip ${selected ? "is-set active" : ""}`}
              aria-label={`${preset.label} ${preset.subLabel}`}
              aria-pressed={selected}
              title={t(`设为 ${preset.label} ${preset.subLabel} 提醒`, `Set reminder for ${preset.label} ${preset.subLabel}`)}
              onClick={() => {
                setReminderNotice(null);
                setTimeBoundary(null);
                if (selected) {
                  selectedSmartPresetRef.current = null;
                  clearTodoReminder();
                  return;
                }
                if (todoDueAt !== null && preset.at > todoDueAt) {
                  setQuickLateConfirm({ kind: "afternoon", at: preset.at });
                  return;
                }
                selectedSmartPresetRef.current = { id: preset.id, at: preset.at };
                immediateReminderRef.current = null;
                setTodoRemind(true);
                todoRemindRef.current = true;
                setTodoRemindAt(preset.at);
                todoRemindAtRef.current = preset.at;
                setTodoRemindOffsetMin(null);
                todoRemindOffsetMinRef.current = null;
                setTodoQuick(null);
                todoQuickRef.current = null;
                setTodoCustomOpen(false);
              }}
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
            todoRemind ? "is-set" : ""
          }`}
          aria-expanded={todoCustomOpen}
          title={todoReminderSummary || t("自定义提醒日期与时刻", "Custom reminder date and time")}
          onClick={() => {
            setDateOpen(false);
            setQuickLateConfirm(null);
            setTimeBoundary(null);
            setTodoCustomOpen((open) => !open);
          }}
        >
          {t("自定义", "Custom")}
        </button>
      </div>
      {todoNlp ? (
        <div className="rc-nlp-row" role="status" aria-label={t("自然语言时间识别", "Natural-language time detection")}>
          <button
            type="button"
            className="rc-nlp-chip"
            title={t("点击取消自动识别，按纯文字保存", "Click to cancel auto-detection and save as plain text")}
            onClick={() => setTodoNlpIgnoredFor(text.trim())}
          >
            <span>🔔 {todoNlp.label}</span>
            <span className="rc-nlp-dismiss" aria-hidden="true">×</span>
          </button>
          <button
            type="button"
            className={`rc-urgent-chip${todoUrgent || todoNlp.urgent ? " is-active" : ""}`}
            aria-pressed={todoUrgent || todoNlp.urgent}
            onClick={() => setTodoUrgent((v) => !v)}
          >
            {todoUrgent || todoNlp.urgent ? t("✓ 重要", "✓ Important") : t("+ 重要", "+ Important")}
          </button>
        </div>
      ) : null}
    </>
  ) : null;

  const submitButton = (
    <Tip
      text={
        privateMode
          ? t(`加密存入私密空间 · ${bodyKeyHint()}`, `Save encrypted to Private Space · ${bodyKeyHint()}`)
          : todo
            ? t(`添加提醒 · ${bodyKeyHint()}`, `Add reminder · ${bodyKeyHint()}`)
            : t(`保存便签 · ${bodyKeyHint()}`, `Save note · ${bodyKeyHint()}`)
      }
    >
      <button
        type="button"
        className={`tool save-btn quickbar-submit ${privateMode ? "is-private" : ""}`}
        aria-label={privateMode ? t("加密存入私密空间", "Save encrypted to Private Space") : todo ? t("添加提醒", "Add reminder") : t("保存便签", "Save note")}
        disabled={entryBusy}
        onClick={() => submitEntryRef.current?.()}
      >
        <Icon name="enter" />
      </button>
    </Tip>
  );

  const hasComposerContent = Boolean(
    text.length > 0 ||
      attachments.length > 0 ||
      privateAttachments.length > 0 ||
      pendingTags.length > 0 ||
      todo ||
      dateOpen ||
      tagPickerOpen ||
      shotMenuOpen ||
      voiceMenuOpen ||
      todoCustomOpen ||
      privateMode ||
      voiceRecording ||
      insertUndo ||
      cardFeedback ||
      savedFeedback,
  );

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
            aria-label={t("拖动快捷浮窗", "Drag quick bar")}
            title={t("拖动移动窗口 · 双击恢复自适应高度", "Drag to move window · Double-click to restore auto height")}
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
      <div
        ref={cardRef}
        className={`quickbar-card ${privateMode ? "is-private" : ""} ${
          hasComposerContent ? "has-composer-content" : ""
        }`}
      >
        <div
          className={`entry ${entryBusy ? "busy" : ""} ${
            (insertUndo || cardFeedback || savedFeedback) && text === "" && !privateMode
              ? "has-saved-feedback"
              : ""
          }`}
          onDrop={handleDrop}
          onDragOver={handleDragOver}
        >
          <textarea
            ref={textareaRef}
            className="quickbar-input"
            aria-label={privateMode ? t("私密便签输入", "Private note input") : todo ? t("新建提醒内容", "New reminder text") : t("快捷输入", "Quick input")}
            rows={1}
            spellCheck={false}
            value={text}
            readOnly={entryBusy || !hydrated}
            placeholder={
              privateMode
                ? t("写下私密内容，加密存入私密空间（查看需解锁）…", "Write private content; saved encrypted to Private Space (unlock to view)…")
                : todo
                  ? t("写下提醒事项…", "Write a reminder…")
                  : t("随手记...", "Jot something down...")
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
              setActiveTagQuery(null);
              endComposingDefer();
              void flushRef.current();
            }}
          />
          {!privateMode && !todo ? (
            <InlineTagSuggest
              query={activeTagQuery}
              allTags={allTags}
              existingTags={pendingTags}
              onSelect={applyTagSuggestion}
            />
          ) : null}
          {!privateMode && pendingTags.length > 0 ? (
            <div className="tag-bar is-compact quickbar-tag-bar" aria-label={t("已吸收标签", "Attached tags")}>
              {pendingTags.map((tag) => (
                <span key={tag} className="tag-pill">
                  <span className="tag-pill-text">#{tag}</span>
                  <button
                    type="button"
                    className="tag-pill-remove"
                    aria-label={t(`移除标签 ${tag}`, `Remove tag ${tag}`)}
                    onClick={() => {
                      const next = pendingTags.filter((item) => item !== tag);
                      pendingTagsRef.current = next;
                      setPendingTags(next);
                    }}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          ) : null}
          {insertUndo ? (
            <div className="saved-feedback in-place insert-feedback-inline" role="status">
              <span>{t("已插入识别文字", "Recognized text inserted")}</span>
              <button type="button" className="link-btn" onClick={undoInsert}>
                {t("撤销插入", "Undo insert")}
              </button>
            </div>
          ) : text === "" && attachments.length === 0 && cardFeedback ? (
            <div className="saved-feedback in-place" role="status">
              <span>{cardFeedback.message}</span>
              <button type="button" className="link-btn" onClick={() => void cardFeedback.undo()}>
                {t("撤销", "Undo")}
              </button>
            </div>
          ) : text === "" && attachments.length === 0 && savedFeedback ? (
            <div className="saved-feedback in-place" role="status">
              <span>{t("已保存", "Saved")}</span>
              <button type="button" className="link-btn" onClick={() => void undoNewSave()}>
                {t("撤销", "Undo")}
              </button>
            </div>
          ) : null}
        </div>

        {voiceRecording ? (
          <div
            className={`voice-rec-bar voice-hud-card ${voicePaused ? "is-paused" : ""}`}
            role="region"
            aria-label={t("语音录音控制条", "Voice recording controls")}
          >
            <div className="voice-rec-head">
              <div className="voice-rec-left">
                <span
                  className={`voice-rec-dot ${voicePaused ? "is-paused" : ""}`}
                  aria-hidden="true"
                />
                <span className="voice-wave-bars" aria-hidden="true">
                  {[0.4, 0.78, 1.0, 0.65, 0.9, 0.52, 0.72].map((weight, idx) => (
                    <span
                      key={idx}
                      className="voice-wave-bar"
                      style={{
                        transform: `scaleY(${
                          voicePaused
                            ? 0.22
                            : Math.max(0.22, Math.min(1, 0.24 + voiceLevel * weight * 1.45))
                        })`,
                      }}
                    />
                  ))}
                </span>
                <span
                  className="voice-rec-source-pill"
                  title={
                    voiceActiveSource === "mic_and_system"
                      ? t("正在同时录制麦克风与系统声音", "Recording microphone and system audio")
                      : voiceActiveSource === "system"
                        ? t("正在内录系统声音", "Recording system audio")
                        : t("正在通过麦克风录音", "Recording via microphone")
                  }
                >
                  {voiceActiveSource === "mic_and_system"
                    ? t("双录 · 麦+系统声", "Both · Mic + System")
                    : voiceActiveSource === "system"
                      ? t("系统声", "System audio")
                      : t("麦克风", "Microphone")}
                </span>
              </div>
              <span className="voice-rec-timer" aria-live="off">
                {formatVoiceTimer(voiceElapsedMs)} / {formatVoiceTimer(voiceMaxDurationMs)}
              </span>
            </div>
            <p className="voice-rec-hint" aria-live="polite">
              {voiceBusy
                ? t("正在本地离线转写音频，请稍候…", "Transcribing audio offline on this device, please wait…")
                : voicePaused
                  ? t("已暂停录音，点击「继续」或「完成」", "Recording paused. Click Resume or Done.")
                  : privateMode
                    ? t("本地离线加密录制中（不保留原声）…", "Recording offline and encrypting on this device (audio not kept)…")
                    : t("本地离线录制中，完成后自动转写…", "Recording offline on this device; will transcribe when done…")}
            </p>
            <div className="voice-rec-foot">
              {!privateMode && !isOhos ? (
                <label className="voice-keep-toggle" title={t("停止后同步保留原始音频文件", "Also keep the original audio file after stopping")}>
                  <input
                    type="checkbox"
                    checked={voiceKeepAudio}
                    disabled={voiceBusy}
                    onChange={(event) => setVoiceKeepAudio(event.target.checked)}
                  />
                  <span>{t("保留原声", "Keep audio")}</span>
                </label>
              ) : (
                <span />
              )}
              <div className="voice-rec-actions">
                {!isOhos ? (
                  <button
                    type="button"
                    className="btn tiny"
                    disabled={voiceBusy}
                    onClick={() => void toggleVoicePause()}
                  >
                    {voicePaused ? t("继续", "Resume") : t("暂停", "Pause")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn tiny"
                  disabled={voiceBusy}
                  onClick={() => void cancelVoiceRecording()}
                >
                  {t("取消", "Cancel")}
                </button>
                <button
                  type="button"
                  className="btn tiny primary"
                  disabled={voiceBusy}
                  onClick={() => void finishVoiceRecording()}
                >
                  {voiceBusy ? t("处理中…", "Processing…") : t("完成", "Done")}
                </button>
              </div>
            </div>
          </div>
        ) : null}

        <div
          ref={toolsRef}
          className={`composer-tools density-${density}`}
          role="toolbar"
          aria-label={t("输入工具", "Input tools")}
        >
          {!privateMode ? (
            <Tip text={density === "wide" ? null : todo ? t("切回便签", "Back to note") : t("加提醒", "Add reminder")}>
              <button
                type="button"
                className="tool todo-toggle"
                aria-label={todo ? t("记便签", "New note") : t("加提醒", "Add reminder")}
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
                    // 退出提醒恢复普通便签原来的归属日；未保存的提醒专用时间不混入普通便签。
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
                {density === "wide" ? <span className="tool-label">{todo ? t("提醒 ✓", "Reminder ✓") : t("提醒", "Reminder")}</span> : null}
              </button>
            </Tip>
          ) : null}
          <div className="shot-split" ref={shotSplitRef}>
            <Tip text={density === "wide" ? null : t("截图", "Screenshot")}>
              <button
                type="button"
                className="tool shot-main"
                aria-label={isOhos ? t("拍照", "Take photo") : t("截图", "Screenshot")}
                disabled={entryBusy || !hydrated}
                onClick={() => {
                  setShotMenuOpen(false);
                  void startScreenshot();
                }}
              >
                <Icon name="scan" />
                {density === "wide" ? <span className="tool-label">{isOhos ? t("拍照", "Take photo") : t("截图", "Screenshot")}</span> : null}
              </button>
            </Tip>
            {!isOhos ? (
              <Tip text={t("更多截图方式", "More screenshot options")}>
                <button
                  ref={shotCaretRef}
                  type="button"
                  className="tool shot-caret"
                  aria-label={t("更多截图方式", "More screenshot options")}
                  aria-haspopup="menu"
                  aria-expanded={shotMenuOpen}
                  disabled={entryBusy || !hydrated}
                  onClick={() => {
                    setDateOpen(false);
                    setTodoCustomOpen(false);
                    setVoiceMenuOpen(false);
                    setShotMenuOpen((open) => !open);
                  }}
                >
                  ▾
                </button>
              </Tip>
            ) : null}
            {!isOhos && shotMenuOpen ? (
              <div className="shot-menu" role="menu" aria-label={t("截图与图片选项", "Screenshot and image options")}>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setShotMenuOpen(false);
                    void startScreenshot();
                  }}
                >
                  {t("区域截图", "Region screenshot")}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setShotMenuOpen(false);
                    openLocalImagePicker();
                  }}
                >
                  {t("选择本地图片", "Choose local image")}
                </button>
              </div>
            ) : null}
          </div>
          {caps.supportsVoiceInput && effectiveVoiceEnabled ? (
            isOhos ? (
              <Tip text={t("按住说话流式识别（松开插入，上滑取消）", "Hold to talk (release to insert, slide up to cancel)")}>
                <button
                  type="button"
                  className={`tool voice-btn ${voiceRecording ? "is-recording" : ""}`}
                  aria-label={voiceRecording ? t("松开完成语音识别", "Release to finish dictation") : t("按住说话流式识别", "Hold to talk")}
                  aria-pressed={voiceRecording}
                  disabled={entryBusy || voiceBusy || !hydrated}
                  onPointerDown={(event) => {
                    if (entryBusy || voiceBusy || !hydrated || voiceRecording) return;
                    event.preventDefault();
                    try {
                      event.currentTarget.setPointerCapture(event.pointerId);
                    } catch {
                      // ignore
                    }
                    event.currentTarget.dataset.holdStartY = String(event.clientY);
                    event.currentTarget.dataset.holdCancel = "0";
                    void startVoiceRecording();
                  }}
                  onPointerMove={(event) => {
                    const startY = Number(event.currentTarget.dataset.holdStartY ?? "0");
                    if (!startY) return;
                    event.currentTarget.dataset.holdCancel =
                      startY - event.clientY > 55 ? "1" : "0";
                  }}
                  onPointerUp={(event) => {
                    const shouldCancel = event.currentTarget.dataset.holdCancel === "1";
                    delete event.currentTarget.dataset.holdStartY;
                    delete event.currentTarget.dataset.holdCancel;
                    try {
                      event.currentTarget.releasePointerCapture(event.pointerId);
                    } catch {
                      // ignore
                    }
                    if (shouldCancel) {
                      void cancelVoiceRecording();
                    } else {
                      void finishVoiceRecording();
                    }
                  }}
                  onPointerCancel={() => {
                    void cancelVoiceRecording();
                  }}
                  onContextMenu={(e) => e.preventDefault()}
                >
                  <MicGlyph />
                  {density === "wide" && measuredToolsWidth >= 520 ? (
                    <span className="tool-label">{voiceRecording ? t("松开插入", "Release to insert") : t("按住说话", "Hold to talk")}</span>
                  ) : null}
                </button>
              </Tip>
            ) : privateMode ? (
              <Tip text={voiceRecording ? t("结束并转写录音", "Stop and transcribe") : t("私密语音输入（离线转写不落音频文件）", "Private voice input (transcribed offline; no audio file saved)")}>
                <button
                  type="button"
                  className={`tool voice-btn ${voiceRecording ? "is-recording" : ""}`}
                  aria-label={voiceRecording ? t("结束录音", "Stop recording") : t("语音输入", "Voice input")}
                  aria-pressed={voiceRecording}
                  disabled={entryBusy || voiceBusy || !hydrated}
                  onClick={() => {
                    if (voiceRecording) {
                      void finishVoiceRecording();
                    } else {
                      void startVoiceRecording();
                    }
                  }}
                >
                  <MicGlyph />
                  {density === "wide" && measuredToolsWidth >= 520 ? (
                    <span className="tool-label">{voiceRecording ? t("录音中", "Recording") : t("语音", "Voice")}</span>
                  ) : null}
                </button>
              </Tip>
            ) : (
              <div className="voice-split" ref={voiceSplitRef}>
                <Tip text={voiceRecording ? t("结束并转写录音", "Stop and transcribe") : t("语音输入（最长 120 分钟）", "Voice input (up to 120 min)")}>
                  <button
                    type="button"
                    className={`tool voice-btn voice-main ${voiceRecording ? "is-recording" : ""}`}
                    aria-label={voiceRecording ? t("结束录音", "Stop recording") : t("语音输入", "Voice input")}
                    aria-pressed={voiceRecording}
                    disabled={entryBusy || voiceBusy || !hydrated}
                    onClick={() => {
                      setVoiceMenuOpen(false);
                      if (voiceRecording) {
                        void finishVoiceRecording();
                      } else {
                        void startVoiceRecording();
                      }
                    }}
                  >
                    <MicGlyph />
                    {density === "wide" && measuredToolsWidth >= 520 ? (
                      <span className="tool-label">{voiceRecording ? t("录音中", "Recording") : t("语音", "Voice")}</span>
                    ) : null}
                  </button>
                </Tip>
                <Tip text={t("更多语音方式", "More voice options")}>
                  <button
                    ref={voiceCaretRef}
                    type="button"
                    className="tool voice-caret"
                    aria-label={t("更多语音方式", "More voice options")}
                    aria-haspopup="menu"
                    aria-expanded={voiceMenuOpen}
                    disabled={entryBusy || voiceBusy || voiceRecording || !hydrated}
                    onClick={() => {
                      setDateOpen(false);
                      setTodoCustomOpen(false);
                      setShotMenuOpen(false);
                      setVoiceMenuOpen((open) => !open);
                    }}
                  >
                    ▾
                  </button>
                </Tip>
                {voiceMenuOpen ? (
                  <div className="shot-menu voice-menu" role="menu" aria-label={t("语音与音频选项", "Voice and audio options")}>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setVoiceMenuOpen(false);
                        void startVoiceRecording();
                      }}
                    >
                      {t("开始录音（最长 120 分钟）", "Start recording (up to 120 min)")}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setVoiceMenuOpen(false);
                        void importLocalAudio();
                      }}
                    >
                      {t("导入本地音频", "Import local audio")}
                    </button>
                  </div>
                ) : null}
              </div>
            )
          ) : null}
          {!todo ? (
            <Tip text={showChecklistLabel ? null : t("切换清单（行首 [] + 空格也可）", "Toggle checklist (or type [] + space at line start)")}>
              <button
                type="button"
                className="tool checklist-btn"
                aria-label={t("切换清单", "Toggle checklist")}
                disabled={entryBusy || !hydrated}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  const ta = textareaRef.current;
                  const selStart = ta?.selectionStart ?? lastCursorRef.current.start;
                  const selEnd = ta?.selectionEnd ?? lastCursorRef.current.end;
                  const { nextText, nextStart, nextEnd } = toggleSelectionChecklist(
                    textRef.current,
                    selStart,
                    selEnd,
                  );
                  userInteractedRef.current = true;
                  setRecovered(false);
                  dismissTransientFeedback();
                  if (nextText !== textRef.current) {
                    lastCheckedValueRef.current = nextText;
                    textRef.current = nextText;
                    setText(nextText);
                    lastCursorRef.current = { start: nextStart, end: nextEnd };
                  }
                  requestAnimationFrame(() => {
                    const el = textareaRef.current;
                    if (!el) return;
                    el.focus();
                    el.setSelectionRange(nextStart, nextEnd);
                    el.style.height = "auto";
                    el.style.height = `${Math.min(embedded ? 144 : 240, el.scrollHeight || 48)}px`;
                  });
                }}
              >
                <Icon name="checklist" />
                {showChecklistLabel ? (
                  <span className="tool-label">{t("清单", "Checklist")}</span>
                ) : null}
              </button>
            </Tip>
          ) : null}
          {!embedded ? (
            <Tip
              text={
                privateMode
                  ? t("当前为私密写入（再次点击返回普通输入）", "Private writing is on (click again to return to normal input)")
                  : density === "wide" && measuredToolsWidth >= 480
                    ? null
                    : t("新建私密便签", "New private note")
              }
            >
              <button
                type="button"
                className={`tool vault-lock-btn ${privateMode ? "is-active" : ""}`}
                aria-label={t("新建私密便签", "New private note")}
                aria-pressed={privateMode}
                onClick={() => {
                  const hasOrdinary = Boolean(text.trim() || attachments.length > 0);
                  if (onOpenPrivateCompose) {
                    onOpenPrivateCompose(hasOrdinary);
                  } else {
                    void togglePrivateMode();
                  }
                }}
              >
                <LockGlyph />
                {privateMode || (density === "wide" && measuredToolsWidth >= 480) ? (
                  <span className="tool-label">{privateMode ? t("私密 ✓", "Private ✓") : t("私密", "Private")}</span>
                ) : null}
              </button>
            </Tip>
          ) : null}
          {!privateMode && !todo ? (
            <Tip text={t("添加标签（也可直接输入 #标签 + 空格）", "Add tags (or type #tag + space directly)")}>
              <button
                type="button"
                className={`tool quick-tag-btn ${tagPickerOpen || pendingTags.length > 0 ? "is-active" : ""}`}
                aria-label={t("添加标签", "Add tag")}
                aria-expanded={tagPickerOpen}
                disabled={entryBusy || !hydrated}
                onClick={() => {
                  setTagPickerOpen((open) => !open);
                  setDateOpen(false);
                  refreshTagCatalog();
                }}
              >
                <span className="quick-tag-glyph" aria-hidden="true">#</span>
              </button>
            </Tip>
          ) : null}
          <ColorPicker
            color={color}
            colors={colors.colors}
            display={colors.display}
            onChange={(next) => {
              setColor(next);
              textareaRef.current?.focus();
            }}
          />
          <span className="tools-spacer" aria-hidden="true" />
          <div className="tools-right">
            {!privateMode ? (
              <div className="inline-pop-wrap">
                <Tip
                  text={
                    todo
                      ? t(`计划日 ${todoPlanDay}（${weekdayLabel(todoPlanDay)}）`, `Plan day ${todoPlanDay} (${weekdayLabel(todoPlanDay)})`)
                      : t(`保存到 ${entryDay}（${weekdayLabel(entryDay)}）`, `Save to ${entryDay} (${weekdayLabel(entryDay)})`)
                  }
                >
                  <button
                    type="button"
                    className="tool day-btn"
                    aria-label={todo ? t("计划日期", "Plan date") : t("保存日期", "Save date")}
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
            ) : null}
            {submitButton}
          </div>
        </div>
        {inputHintEnabled && inputHints.length > 0 && text.trim().length >= 4 ? (
          <div className="input-hints" aria-label={t("相关记录轻提示", "Related record hints")}>
            <div className="input-hint-bar">
              <button
                type="button"
                className="input-hint-toggle"
                aria-expanded={hintsExpanded}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setHintsExpanded((open) => !open)}
              >
                {t(
                  `◇ 找到 ${inputHints.length} 条相关记录 ${hintsExpanded ? "收起" : "展开"}`,
                  `◇ Found ${inputHints.length} related ${inputHints.length === 1 ? "record" : "records"} ${hintsExpanded ? "Collapse" : "Expand"}`,
                )}
              </button>
              <button
                type="button"
                className="input-hint-close"
                aria-label={t("关闭相关记录提示", "Close related record hints")}
                title={t("关闭提示", "Close hint")}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  setInputHints([]);
                  setHintsExpanded(false);
                  setHintsDismissedFor(textRef.current.trim());
                }}
              >
                ×
              </button>
            </div>
            {hintsExpanded ? (
              <ul className="input-hint-list">
                {inputHints.map((item) => (
                  <li
                    key={`${item.sourceKind}:${item.sourceId}`}
                    className="input-hint-item"
                    data-source-kind={item.sourceKind}
                    data-source-id={item.sourceId}
                  >
                    <button
                      type="button"
                      className="input-hint-main"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => void openInputHint(item)}
                    >
                      <span className="related-snippet">{item.snippet || item.title}</span>
                      <span className="related-meta">
                        <span className={`related-kind kind-${item.sourceKind}`}>
                          {sourceKindLabel(item.sourceKind)}
                        </span>
                        <span className="related-date">{item.date ?? t("未定日期", "No date")}</span>
                        <span className="related-reason">{item.reason}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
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
              {t(
                `所选提醒 ${formatTime(quickLateConfirm.at)} 晚于已有截止时间${todoDueAt !== null ? ` ${formatTime(todoDueAt)}` : ""}，仍要设置并替换原提醒吗？`,
                `The reminder at ${formatTime(quickLateConfirm.at)} is later than the due time${todoDueAt !== null ? ` ${formatTime(todoDueAt)}` : ""}. Still set it and replace the current reminder?`,
              )}
            </p>
            <div className="reminder-past-actions">
              <button
                type="button"
                className="btn tiny primary"
                onClick={() => applyQuickReminder(quickLateConfirm.kind, quickLateConfirm.at)}
              >
                {t("仍要设置", "Set anyway")}
              </button>
              <button
                type="button"
                className="btn tiny"
                onClick={() => setQuickLateConfirm(null)}
              >
                {t("取消", "Cancel")}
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
              {t(
                `所选提醒 ${formatTime(timeBoundary.remindAt)} 已过去。原文已保留，请选择处理方式：`,
                `The reminder at ${formatTime(timeBoundary.remindAt)} has passed. Your text is preserved; choose how to proceed:`,
              )}
            </p>
            <div className="reminder-past-actions">
              <button type="button" className="btn tiny primary" onClick={resolveBoundaryNow}>
                {t("现在提醒", "Remind now")}
              </button>
              <button type="button" className="btn tiny" onClick={resolveBoundaryRechoose}>
                {t("重新选择", "Choose again")}
              </button>
              <button type="button" className="btn tiny" onClick={resolveBoundaryNone}>
                {t("不提醒", "No reminder")}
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
              allowRepeat
              planDay={todoPlanDay}
              candidateDay={todoPlanDay}
              dueAt={todoDueAt}
              remindAt={todoEffectiveRemindAt}
              remindOffsetMin={todoRemind ? todoRemindOffsetMin : null}
              repeatRule={todoRepeatRule}
              urgent={todoUrgent}
              onChange={handleTodoReminderChange}
              onClose={() => setTodoCustomOpen(false)}
            />
          </div>
        ) : null}
        {!privateMode && !todo && tagPickerOpen ? (
          <div className="popover-row quick-tag-popover" role="dialog" aria-label={t("选择或新建标签", "Choose or create tag")}>
            <div className="quick-tag-input-row">
              <input
                type="text"
                className="quick-tag-input"
                aria-label={t("新建标签名", "New tag name")}
                placeholder={t("输入标签名，回车添加…", "Enter tag name and press Enter…")}
                value={tagInput}
                maxLength={24}
                onChange={(event) => setTagInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    if (isValidTagName(tagInput)) {
                      const next = normalizeTags([...pendingTagsRef.current, tagInput]);
                      pendingTagsRef.current = next;
                      setPendingTags(next);
                      setTagInput("");
                    }
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    setTagPickerOpen(false);
                    textareaRef.current?.focus();
                  }
                }}
              />
              <button
                type="button"
                className="btn tiny primary"
                disabled={!isValidTagName(tagInput)}
                onClick={() => {
                  if (!isValidTagName(tagInput)) return;
                  const next = normalizeTags([...pendingTagsRef.current, tagInput]);
                  pendingTagsRef.current = next;
                  setPendingTags(next);
                  setTagInput("");
                }}
              >
                {t("添加", "Add")}
              </button>
            </div>
            {allTags.length > 0 ? (
              <div className="quick-tag-list">
                {allTags.slice(0, 12).map((item) => {
                  const selected = pendingTags.some(
                    (t) => t.toLowerCase() === item.tag.toLowerCase(),
                  );
                  return (
                    <button
                      key={item.tag}
                      type="button"
                      className={`quick-tag-option ${selected ? "is-selected" : ""}`}
                      aria-pressed={selected}
                      onClick={() => togglePendingTag(item.tag)}
                    >
                      <span>{selected ? "✓ " : ""}#{item.tag}</span>
                      <span className="quick-tag-count">{item.count}</span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="muted small">{t("输入新标签名回车，或正文输入 #标签 + 空格自动生成。", "Type a new tag and press Enter, or type #tag + space in the note to auto-create.")}</p>
            )}
          </div>
        ) : null}
        {dateOpen ? (
          <div
            className="popover-row date-panel"
            role="dialog"
            aria-label={todo ? t("计划日期面板", "Plan date panel") : t("保存日期面板", "Save date panel")}
          >
            <input
              type="date"
              aria-label={todo ? t("选择计划日期", "Choose plan date") : t("选择保存日期", "Choose save date")}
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
              {t("今天", "Today")}
            </button>
          </div>
        ) : null}

        {privateMode ? (
          <>
            {privateStashHint ? (
              <div className="quickbar-private-hint" role="status">
                <span>{privateStashHint}</span>
              </div>
            ) : null}
            {privateAttachments.length > 0 ? (
              <div className="quickbar-private-atts" aria-label={t("待加密私密图片", "Private images to encrypt")}>
                {privateAttachments.map((item) => (
                  <div key={item.key} className="quickbar-private-att-chip">
                    <img src={item.dataUrl} alt={item.name} />
                    <button
                      type="button"
                      className="quickbar-private-att-remove"
                      aria-label={t(`移除图片 ${item.name}`, `Remove image ${item.name}`)}
                      onClick={() =>
                        setPrivateAttachments((previous) =>
                          previous.filter((entry) => entry.key !== item.key),
                        )
                      }
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
          </>
        ) : (
          <ComposerAttachments
            ref={composerRef}
            items={attachments}
            contextKey={`${draftOwner}:${draft?.id ?? "none"}:${composeTick}`}
            ocrMaxHeight={embedded ? 260 : 380}
            ocrEnabled={effectiveOcrEnabled}
            voiceEnabled={effectiveVoiceEnabled}
            onLayoutChange={() => syncQuickBarHeight()}
            onExpandedChange={(expanded) => setOcrExpanded(expanded)}
            onChanged={async () => {
              const current = draftRef.current;
              if (current) await refreshAttachments(current.id);
            }}
            onInsertText={insertTextAtCursor}
            onRetrySave={retrySaveAttachment}
            onRemoveLocal={removeLocalAttachment}
            onRestoreLocal={restoreLocalAttachment}
          />
        )}

        {latestParse && latestParse.candidates.length > 0 ? (
          <div className="candidate-strip" aria-label={t("本地时间候选", "Local time candidates")}>
            {latestParse.candidates.map((candidate, index) => (
              <div className="candidate-row" key={`${candidate.matchedText}-${index}`}>
                <span className="candidate-badge">
                  {candidate.kind === "event" ? t("固定事件", "Fixed event") : candidate.kind === "todo" ? t("提醒", "Reminder") : t("候选", "Candidate")}
                </span>
                <span className="candidate-summary">{candidateSummary(candidate)}</span>
                {candidate.isAmbiguous ? (
                  <span className="candidate-ambiguous">{t("需核对", "Needs review")}</span>
                ) : null}
                <span className="candidate-reason">{candidate.reason}</span>
                <button
                  type="button"
                  className="btn tiny"
                  disabled={busy}
                  onClick={() => void submitPlainRef.current(candidate)}
                >
                  {t("附带创建", "Create too")}
                </button>
              </div>
            ))}
          </div>
        ) : null}

        <input
          ref={fileInputRef}
          type="file"
          className="visually-hidden"
          aria-label={t("上传本地图片", "Upload local image")}
          accept="image/png,image/jpeg,image/webp,image/gif,image/bmp"
          onChange={(event) => {
            releaseFileDialogDefer();
            const files = Array.from(event.target.files ?? []);
            event.target.value = "";
            if (files.length > 0) void uploadFiles(files);
          }}
        />
        <div className="quickbar-footer" hidden={!hasDraftSurface}>
          <span className="quickbar-status" role="status" aria-live="polite">
            {recovered ? t("已恢复草稿", "Draft restored") : ""}
          </span>
          <div className="quickbar-footer-actions">
            {hasDraftSurface ? (
              <button type="button" className="link-btn danger" onClick={() => void discardDraft()}>
                {t("丢弃草稿", "Discard draft")}
              </button>
            ) : null}
          </div>
        </div>

        {privateNotice ? (
          <div className="quickbar-private-notice" role="status">
            <span>{privateNotice.message}</span>
            <div className="quickbar-private-notice-actions">
              {privateNotice.actionLabel ? (
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => {
                    setPrivateNotice(null);
                    void api.dockExpandRight().catch(() => undefined);
                    if (!embeddedRef.current) {
                      void api.hideQuickBar().catch(() => undefined);
                    }
                  }}
                >
                  {privateNotice.actionLabel}
                </button>
              ) : null}
              <button
                type="button"
                className="link-btn"
                aria-label={t("关闭提示", "Close hint")}
                onClick={() => setPrivateNotice(null)}
              >
                {t("关闭", "Close")}
              </button>
            </div>
          </div>
        ) : null}

        {error ? (
          <div className="inline-error" role="alert">
            {error}
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                if (
                  error.startsWith("保存失败") ||
                  error.startsWith("Save failed") ||
                  error.startsWith("私密存入失败") ||
                  error.startsWith("Failed to save privately")
                ) {
                  setError(null);
                  void submitPlainRef.current();
                } else {
                  setError(null);
                  void flushRef.current();
                }
              }}
            >
              {t("重试", "Retry")}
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
