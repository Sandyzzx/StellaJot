import { Icon, exportMessage } from "../components/Tools";
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { InlineNoteEditor } from "../components/InlineNoteEditor";
import { LongNoteBody } from "../components/LongNoteBody";
import { MonthCalendarPopover } from "../components/MonthCalendarPopover";
import type { LibrarySortMode, NotesLibrarySubTab } from "../components/NotesLibraryView";
import { TagBar } from "../components/TagBar";
import { SearchPanel } from "../components/SearchPanel";
import { ToastBanner } from "../components/ToastBanner";
import { AudioPlayPill } from "../components/AudioPlayPill";
import { CONFETTI_DURATION_MS, CompletionConfetti } from "../components/CompletionConfetti";
import { hideActiveTooltip } from "../components/Tooltip";
import { getPlatformCapabilities, isHarmonyOS, nativeMobile } from "../platform/bridge";
import { MobileCaptureDock, type HoldVoiceCommit } from "../components/MobileCaptureDock";

const NotesLibraryView = lazy(() =>
  import("../components/NotesLibraryView").then((m) => ({ default: m.NotesLibraryView })),
);
const PrivateVaultPanel = lazy(() =>
  import("../components/PrivateVaultModal").then((m) => ({ default: m.PrivateVaultPanel })),
);
const TrashPanel = lazy(() =>
  import("../components/TrashModal").then((m) => ({ default: m.TrashPanel })),
);
const NoteCard = lazy(() => import("./NoteCard").then((m) => ({ default: m.NoteCard })));
const SettingsDrawer = lazy(() =>
  import("./SettingsDrawer").then((m) => ({ default: m.SettingsDrawer })),
);
const RemindersCenter = lazy(() =>
  import("../components/RemindersCenter").then((m) => ({ default: m.RemindersCenter })),
);
import { useToast } from "../hooks/useToast";
import { usePointerReorder } from "../hooks/usePointerReorder";
import { api, events, IpcError } from "../ipc/client";
import {
  newOperationId,
  type AttachmentPreview,
  type CreateItemInput,
  type DockEdge,
  type Draft,
  type Item,
  type ItemPatch,
  type MarkedDay,
  type MemoryCluster,
  type MemoryStatus,
  type MemoryTimelineEntry,
  type Note,
  type NoteSourceLink,
  type OfflinePackStatus,
  type RecurringSeriesPreview,
  type ReminderView,
  type SearchHit,
  type SettingEntry,
  type ShortcutStatus,
  type TagSummary,
  type TodayItem,
  type TodayView,
} from "../ipc/types";
import { copyImageDataUrl } from "../lib/clipboard";
import { t } from "../lib/i18n";
import { errorText, isIpcCode, undoOperation } from "../lib/errors";
import {
  addDays,
  formatCalendarDay,
  formatDateRange,
  formatDateTime,
  formatStamp,
  formatTime,
  monthLabel,
  msToIsoDate,
  relativeDayLabel,
  todayIso,
  weekDays,
  weekdayLabel,
} from "../lib/format";
import {
  NONE_COLOR,
  firstLine,
  parseColorConfig,
  resolveColorDef,
  sortNotesForDisplay,
  type ColorConfig,
  type ColorDef,
} from "../lib/colors";
import {
  checklistStats,
  convertAllNonEmptyToChecklist,
  toggleChecklistLine,
} from "../lib/checklist";
import { formatRepeatSummary } from "../lib/repeat";
import { beginDockDefer, type DockDeferHandle } from "../lib/dock";
import {
  COMPLETION_SOUND_COALESCE_MS,
  cardDeadlineLabel,
  carryoverDateBadge,
  carryoverDescription,
  formatReminderLabel,
} from "../lib/reminders";
import { QuickBar } from "./QuickBar";
import { ReminderPicker, type ReminderPickerValue } from "../components/ReminderPicker";
import { resolveMemoryFlags, sourceKindLabel } from "../lib/memory";
import {
  UPDATER_AUTO_CHECK_DELAY_MS,
  isUpdaterAutoCheckEnabled,
} from "../lib/updater";

export interface MainDockProps {
  reduceMotion?: boolean;
  initialDay?: string;
  /** A.3c「完成音效」：默认关闭，独立于提醒音效；减少动效时声音仍遵循此开关。 */
  completionSoundEnabled?: boolean;
  /** 停笔输入轻提示生效标志（来自设置 memory.enabled && recommend && input_hint，默认 false）。 */
  inputHintEnabled?: boolean;
  onSettingsChanged?: (entries: SettingEntry[]) => void;
}

type ViewMode = "main" | "search";

/** 去标题后的卡片显示文本：取正文首个非空行；旧数据仍已在迁移时并入正文。 */
function noteDisplayTitle(note: Note): string {
  return firstLine(note.body) || (note.coverId ? t("图片便签", "Image note") : t("空白便签", "Empty note"));
}

export interface DaySummary {
  /** 当日普通便签记录量（不参与待办完成进度与全部完成判定）。 */
  noteCount: number;
  /** 当日去重后的待办/任务总数（顺延事项当天只计一次）。 */
  taskTotal: number;
  /** 当日已完成待办/任务数。 */
  taskCompleted: number;
  /** 仅当存在待办/任务且全部完成时为 true。 */
  allDone: boolean;
}

/** 与列表渲染同一口径的当日计数：记录量与待办完成分开，普通便签不参与全部完成判定。 */
export function summarizeDay(
  notes: Note[],
  items: Item[],
  view: TodayView | null,
  selectedDay: string,
  today: string,
  carryOverNotesEnabled = false,
): DaySummary {
  const afterRollover = view ? view.isAfterRollover : true;
  const notesForDay = notes.filter((note) => {
    if (note.deletedAt != null || note.pinnedToLibrary) return false;
    if (note.day === selectedDay) return true;
    if (
      carryOverNotesEnabled &&
      selectedDay === today &&
      afterRollover &&
      note.day &&
      note.day < today
    ) {
      if (note.completedAt == null) return true;
      return msToIsoDate(note.completedAt) === today;
    }
    return false;
  });
  let tasks: Item[];
  if (selectedDay === today && view) {
    const scheduled = [
      ...view.events,
      ...view.dueToday,
      ...view.planned,
      ...view.completedToday,
    ].map((entry) => entry.item);
    tasks = [...new Map(scheduled.map((item) => [item.id, item])).values()];
  } else {
    tasks = items.filter(
      (item) =>
        item.deletedAt == null &&
        (item.planDay === selectedDay ||
          item.dueDay === selectedDay ||
          (item.startsAt !== null && msToIsoDate(item.startsAt) === selectedDay) ||
          (item.completedAt !== null && msToIsoDate(item.completedAt) === selectedDay)),
    );
  }
  const taskCompleted = tasks.filter((task) => task.status === "done").length;
  const taskTotal = tasks.length;
  return {
    noteCount: notesForDay.length,
    taskTotal,
    taskCompleted,
    allDone: taskTotal > 0 && taskCompleted === taskTotal,
  };
}

// 只在卡片靠近可视区时读取原图，避免整天的图片同时进入 WebView。
function NoteCover({
  id,
  onOpen,
  onOpenLarge,
}: {
  id: string;
  onOpen: (preview: AttachmentPreview, attachmentId: string) => void;
  onOpenLarge: (attachmentId: string) => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [preview, setPreview] = useState<AttachmentPreview | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let visible = false;
    let loading = false;
    const setVisible = (next: boolean) => {
      if (visible === next) return;
      visible = next;
      if (!visible) {
        // Release full-size data URLs as the user scrolls through a long day.
        setPreview(null);
        return;
      }
      if (loading) return;
      loading = true;
      setFailed(false);
      void api.readAttachmentPreview(id).then(
        (value) => { if (visible) setPreview(value); },
        () => { if (visible) setFailed(true); },
      ).finally(() => { loading = false; });
    };
    const observer = typeof IntersectionObserver === "undefined" ? null :
      new IntersectionObserver((entries) => {
        setVisible(entries[entries.length - 1]?.isIntersecting ?? false);
      }, { rootMargin: "320px" });
    if (observer && button.current) observer.observe(button.current);
    else setVisible(true);
    return () => { visible = false; observer?.disconnect(); };
  }, [id]);
  const isAudioPreview = Boolean(
    preview &&
      (preview.mimeType.toLowerCase().startsWith("audio/") ||
        /\.(wav|m4a|mp3|ogg|aac|webm|flac|wma|amr)$/i.test(preview.relPath)),
  );
  if (isAudioPreview && preview) {
    return (
      <div className="note-cover-audio">
        <AudioPlayPill compact src={preview.dataUrl} label={t("便签语音", "Note audio")} />
      </div>
    );
  }
  return (
    <button
      ref={button}
      className="note-cover"
      type="button"
      disabled={!preview}
      aria-label={t("查看便签原图", "View note image")}
      title={t("单击预览，双击放大到独立窗口", "Click to preview, double-click to enlarge in a separate window")}
      onClick={(event) => {
        event.stopPropagation();
        if (preview) onOpen(preview, id);
      }}
      onDoubleClick={(event) => {
        event.stopPropagation();
        if (preview) onOpenLarge(id);
      }}
    >
      {preview ? <img alt={t("便签图片", "Note image")} src={preview.dataUrl} /> : failed ? t("图片暂不可用", "Image unavailable") : t("图片加载中…", "Loading image…")}
    </button>
  );
}

async function loadScheduleItems() {
  const items = await api.listItems({ limit: 500 });
  const seen = new Set(items.map((item) => item.id));
  while (items.length && items.length % 500 === 0) {
    const page = await api.listItems({ limit: 500, offset: items.length });
    const extra = page.filter((item) => !seen.has(item.id));
    if (!extra.length) break;
    extra.forEach((item) => seen.add(item.id));
    items.push(...extra);
  }
  return items;
}

function monthDayLabel(day: string): string {
  const date = new Date(`${day}T00:00:00`);
  if (Number.isNaN(date.getTime())) return monthLabel(day);
  return t(
    `${date.getMonth() + 1}月${date.getDate()}日 ${weekdayLabel(day)}`,
    `${date.getMonth() + 1}/${date.getDate()} ${weekdayLabel(day)}`,
  );
}

function BellGlyph({ filled }: { filled: boolean }) {
  return (
    <svg
      className={`a3-bell-glyph ${filled ? "is-filled" : "is-hollow"}`}
      width="14"
      height="14"
      viewBox="0 0 20 20"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M10 2.6a4.9 4.9 0 0 0-4.9 4.9v3L3.7 12.9a.7.7 0 0 0 .62 1.03h11.36a.7.7 0 0 0 .62-1.03L14.9 10.5v-3A4.9 4.9 0 0 0 10 2.6Zm0 14.7a1.9 1.9 0 0 0 1.8-1.3H8.2A1.9 1.9 0 0 0 10 17.3Z"
        fill={filled ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function RescheduleGlyph() {
  return (
    <svg
      className="a3-schedule-glyph"
      width="14"
      height="14"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="3.2" y="4.6" width="13.6" height="12.2" rx="2.2" />
      <path d="M3.2 8.3h13.6M7 3v3M13 3v3M7.2 12.8h5.6M10.8 10.8l2 2-2 2" />
    </svg>
  );
}

function SearchGlyph() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <circle cx="9" cy="9" r="5.2" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="m13 13 3.6 3.6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function CollapseRightGlyph() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <path d="M4.5 4.5v11M8 6.5l3.5 3.5L8 13.5M12.4 6.5 15.9 10l-3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function WideToggleGlyph({ wide }: { wide: boolean }) {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <rect x="3" y="4" width="14" height="12" rx="2.2" fill="none" stroke="currentColor" strokeWidth="1.45" />
      {wide ? (
        <path d="M12 4v12M8.8 7.5 6.3 10l2.5 2.5" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
      ) : (
        <path d="M8 4v12M11.2 7.5 13.7 10l-2.5 2.5" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
      )}
    </svg>
  );
}

function CaretOffsetFromPoint(container: HTMLElement, x: number, y: number): number | null {
  const doc = document as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  try {
    let range: Range | null = null;
    if (typeof doc.caretRangeFromPoint === "function") {
      range = doc.caretRangeFromPoint(x, y);
    } else if (typeof doc.caretPositionFromPoint === "function") {
      const pos = doc.caretPositionFromPoint(x, y);
      if (pos) {
        range = document.createRange();
        range.setStart(pos.offsetNode, pos.offset);
        range.collapse(true);
      }
    }
    if (!range || !container.contains(range.startContainer)) return null;
    // v0.3.0 §4.3：富文本/清单行通过 data-raw-start 精准映射回 Markdown 原文偏移（处理隐藏前缀与块间换行）
    const startEl =
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? (range.startContainer as HTMLElement)
        : range.startContainer.parentElement;
    const anchored = startEl?.closest?.("[data-raw-start]") as HTMLElement | null;
    if (anchored && container.contains(anchored)) {
      const baseRaw = Number(anchored.getAttribute("data-raw-start"));
      if (Number.isFinite(baseRaw)) {
        const inner = document.createRange();
        inner.selectNodeContents(anchored);
        inner.setEnd(range.startContainer, range.startOffset);
        return baseRaw + inner.toString().length;
      }
    }
    const prefix = document.createRange();
    prefix.selectNodeContents(container);
    prefix.setEnd(range.startContainer, range.startOffset);
    return prefix.toString().length;
  } catch {
    return null;
  }
}

function ColorMark({
  color,
  colors,
  display,
}: {
  color: string;
  colors: ColorDef[];
  display: "dot" | "tag";
}) {
  const def = resolveColorDef(color, colors);
  if (!def) return null;
  if (display === "tag") {
    return (
      <span className="color-tag mono" title={def.name} tabIndex={0} aria-label={t(`标签 #${def.name}`, `Tag #${def.name}`)}>
        #{def.name}
      </span>
    );
  }
  return (
    <span
      className="color-dot-wrap"
      role="img"
      tabIndex={0}
      aria-label={t(`颜色 ${def.name}`, `Color ${def.name}`)}
      title={def.name}
    >
      <span className="color-dot" style={{ background: def.hex }} aria-hidden="true" />
    </span>
  );
}

interface TodayGroupProps {
  title: string;
  items: TodayItem[];
  renderItem: (entry: TodayItem, variant: string, index: number) => ReactNode;
  className?: string;
}

function TodayGroup({ title, items, renderItem, className }: TodayGroupProps) {
  if (items.length === 0) return null;
  return (
    <section className={`today-group ${className ?? ""}`.trim()} aria-label={title}>
      <header className="group-head">
        <h3>
          {title} <span className="count">{items.length}</span>
        </h3>
      </header>
      <ul className="item-list">
        {items.map((entry, index) => renderItem(entry, title, index))}
      </ul>
    </section>
  );
}
type CompletionPhase = "strike" | "wipe" | "collapse";
const COMPLETION_STRIKE_MS = 180;
const COMPLETION_WIPE_RIGHT_MS = 340;
const COMPLETION_COLLAPSE_MS = 200;

type DepartingCard =
  | {
      kind: "note";
      key: string;
      itemId: string;
      opId: string;
      phase: CompletionPhase;
      note: Note;
      index: number;
    }
  | {
      kind: "item";
      key: string;
      itemId: string;
      opId: string;
      phase: CompletionPhase;
      entry: TodayItem;
      group: string;
      index: number;
    };

export function MainDock({
  reduceMotion = false,
  initialDay,
  completionSoundEnabled = true,
  inputHintEnabled: inputHintEnabledProp,
  onSettingsChanged,
}: MainDockProps) {
  const [today, setToday] = useState(() => todayIso());
  const [selectedDay, setSelectedDay] = useState(() => initialDay ?? todayIso());
  const [viewMode, setViewMode] = useState<ViewMode>("main");
  type DockView = "schedule" | "notes" | "topics" | "private" | "drafts" | "trash";
  const [dockView, setDockView] = useState<DockView>("schedule");
  const [selectedLibraryTag, setSelectedLibraryTag] = useState<string | null>(null);
  const [notesSubTab, setNotesSubTab] = useState<NotesLibrarySubTab>("notes");
  const [focusedLibraryNoteId, setFocusedLibraryNoteId] = useState<string | null>(null);
  const [derivedLinks, setDerivedLinks] = useState<NoteSourceLink[]>([]);
  const [notesRefreshKey, setNotesRefreshKey] = useState(0);
  const [tagEditingNoteId, setTagEditingNoteId] = useState<string | null>(null);
  const [cardTagSuggestions, setCardTagSuggestions] = useState<TagSummary[]>([]);
  const homeView: "schedule" | "topics" = dockView === "topics" ? "topics" : "schedule";
  const setHomeView = useCallback((next: "schedule" | "topics" | ((cur: "schedule" | "topics") => "schedule" | "topics")) => {
    setDockView((cur) => {
      const base: "schedule" | "topics" = cur === "topics" ? "topics" : "schedule";
      return typeof next === "function" ? next(base) : next;
    });
  }, []);
  const [memoryStatus, setMemoryStatus] = useState<MemoryStatus | null>(null);
  const [clusters, setClusters] = useState<MemoryCluster[]>([]);
  const [clustersLoading, setClustersLoading] = useState(false);
  const [mutedCount, setMutedCount] = useState(0);
  const [expandedClusterKeys, setExpandedClusterKeys] = useState<Set<string>>(() => new Set());
  const [renamingClusterKey, setRenamingClusterKey] = useState<string | null>(null);
  const [openClusterMenuKey, setOpenClusterMenuKey] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [updaterAvailable, setUpdaterAvailable] = useState(false);
  const [draftList, setDraftList] = useState<Draft[]>([]);
  const [vaultInitialView, setVaultInitialView] = useState<"compose" | "list">("list");
  const [vaultHasOrdinaryDraft, setVaultHasOrdinaryDraft] = useState(false);
  const privateFlushRef = useRef<(() => Promise<boolean>) | null>(null);
  const draftsOpen = dockView === "drafts";
  const trashOpen = dockView === "trash";
  const vaultOpen = dockView === "private";
  const navigateDockView = useCallback(async (target: DockView) => {
    if (target === dockView) return;
    if (dockView === "private" && privateFlushRef.current) {
      const ok = await privateFlushRef.current();
      if (!ok) return;
    }
    setViewMode("main");
    setDockView(target);
  }, [dockView]);
  const openPrivateVault = useCallback((view: "compose" | "list", hasDraft = false) => {
    setVaultInitialView(view);
    setVaultHasOrdinaryDraft(hasDraft);
    setViewMode("main");
    setDockView("private");
  }, []);
  const openSettingsSafe = useCallback(async () => {
    if (dockView === "private" && privateFlushRef.current) {
      const ok = await privateFlushRef.current();
      if (!ok) return;
      setDockView("schedule");
    }
    setSettingsOpen(true);
  }, [dockView]);
  const [dockCollapsed, setDockCollapsed] = useState(false);
  const [dockEdge, setDockEdge] = useState<DockEdge>("right");
  const [scheduleRange, setScheduleRange] = useState<"day" | "week7">("day");
  const [upcomingItems, setUpcomingItems] = useState<Item[]>([]);
  const [upcomingLoading, setUpcomingLoading] = useState(false);
  const [settingsEntries, setSettingsEntries] = useState<SettingEntry[]>([]);
  const [offlinePacks, setOfflinePacks] = useState<OfflinePackStatus[] | null>(null);
  const [colorConfig, setColorConfig] = useState<ColorConfig>(() => parseColorConfig([]));
  const [completedOpen, setCompletedOpen] = useState(false);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editingSnapshot, setEditingSnapshot] = useState<Note | null>(null);
  const [editingCursor, setEditingCursor] = useState<number | null>(null);
  const [composerKey, setComposerKey] = useState(0);
  const [draftRestoreRequest, setDraftRestoreRequest] = useState<{
    ownerKey: string;
    draft: Draft;
    token: number;
  } | null>(null);
  const pendingRestoreEditRef = useRef<Note | null>(null);
  const [moreMenuId, setMoreMenuId] = useState<string | null>(null);
  const [mobileOpenNoteId, setMobileOpenNoteId] = useState<string | null>(null);
  const [mobileComposerOpen, setMobileComposerOpen] = useState(false);
  const [mobileActionNote, setMobileActionNote] = useState<Note | null>(null);
  const [swipedNoteId, setSwipedNoteId] = useState<string | null>(null);
  const swipeTouchRef = useRef<{ noteId: string; startX: number; startY: number } | null>(null);
  const platformCaps = getPlatformCapabilities();
  const isMobileShell = platformCaps.platform === "harmonyos-mobile";
  const [desktopWideRail, setDesktopWideRail] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth >= 760 : false,
  );
  useEffect(() => {
    if (isMobileShell || typeof window === "undefined") return undefined;
    const onResize = () => setDesktopWideRail(window.innerWidth >= 760);
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [isMobileShell]);
  const showDesktopRail = !isMobileShell && desktopWideRail;

  const drag = useRef<{
    pointerId: number;
    gestureId: string;
    startScreenY: number;
    lastScreenY: number;
    offset: number;
    moved: boolean;
    defer: DockDeferHandle;
    element: HTMLElement;
  } | null>(null);
  const suppressClick = useRef(false);
  const bodyRef = useRef<HTMLElement | null>(null);
  const scrollPosRef = useRef(0);
  const composerHasTextRef = useRef(false);
  const [composerHasText, setComposerHasText] = useState(false);
  const [toastConsumedId, setToastConsumedId] = useState<number | null>(null);
  const [collapseNotice, setCollapseNotice] = useState<{
    kind: "draft_error";
    requestId: number | null;
  } | null>(null);
  const cancelledCollapseIdsRef = useRef<Set<number>>(new Set());
  const lastFocusRef = useRef<HTMLElement | null>(null);
  const rememberFocus = useCallback(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && !active.closest(".main-dock.is-collapsed")) {
      lastFocusRef.current = active;
    }
  }, []);
  const [todayView, setTodayView] = useState<TodayView | null>(null);
  const [notes, setNotes] = useState<Note[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [focusedItem, setFocusedItem] = useState<Item | null>(null);
  const [previewModal, setPreviewModal] = useState<
    (AttachmentPreview & { attachmentId?: string; openedAt?: number }) | null
  >(null);
  const openLargeAttachment = useCallback((attachmentId: string) => {
    void api
      .openAttachmentPreviewWindow(attachmentId)
      .then(() => setPreviewModal(null))
      .catch(() => undefined);
  }, []);
  const [deferOpenId, setDeferOpenId] = useState<string | null>(null);
  const [deferDay, setDeferDay] = useState(() => addDays(todayIso(), 1));
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set());
  const [pressingKeys, setPressingKeys] = useState<Set<string>>(() => new Set());
  const [departingCards, setDepartingCards] = useState<DepartingCard[]>([]);
  const [celebration, setCelebration] = useState<{ key: string } | null>(null);
  const [reminders, setReminders] = useState<ReminderView[]>([]);
  const [reminderEditId, setReminderEditId] = useState<string | null>(null);
  const [deleteSeriesConfirm, setDeleteSeriesConfirm] = useState<{
    item: Item;
    preview: RecurringSeriesPreview;
  } | null>(null);
  const [shortcutAlert, setShortcutAlert] = useState<ShortcutStatus | null>(null);
  const [shortcutAlertDismissed, setShortcutAlertDismissed] = useState(false);
  const [focusHotkeyRequest, setFocusHotkeyRequest] = useState(0);
  const [monthCalOpen, setMonthCalOpen] = useState(false);
  const monthCalTriggerRef = useRef<HTMLButtonElement | null>(null);
  const monthCalWrapRef = useRef<HTMLDivElement | null>(null);
  const [markedDaysMap, setMarkedDaysMap] = useState<Map<string, MarkedDay> | null>(null);
  const [markedDaysTick, setMarkedDaysTick] = useState(0);
  const markedDaysSeqRef = useRef(0);
  const [listMoreOpen, setListMoreOpen] = useState(false);
  const listMoreRef = useRef<HTMLDivElement | null>(null);
  const [inlineSaved, setInlineSaved] = useState<{
    noteId: string;
    message: string;
    opId: string;
  } | null>(null);
  const inlineSavedTimerRef = useRef<number | null>(null);
  const [pendingLocate, setPendingLocate] = useState<{
    itemId: string;
    noteId: string | null;
    day: string | null;
  } | null>(null);
  const { toast, show, dismiss } = useToast(5000);
  const aliveRef = useRef(true);
  const busyKeysRef = useRef<Set<string>>(new Set());
  const departingTimersRef = useRef<Map<string, number[]>>(new Map());
  const celebrationTimerRef = useRef<number | null>(null);
  const celebratingRef = useRef(false);
  const completionSoundRef = useRef(completionSoundEnabled);
  completionSoundRef.current = completionSoundEnabled;
  const clustersRequestSeq = useRef(0);
  const lastCompletionSoundAtRef = useRef(0);
  const seenCompletionOpsRef = useRef<Set<string>>(new Set());
  const selectedDayRef = useRef(selectedDay);
  selectedDayRef.current = selectedDay;
  const statsRef = useRef<DaySummary & { selectedDay: string }>({
    noteCount: 0,
    taskTotal: 0,
    taskCompleted: 0,
    allDone: false,
    selectedDay,
  });

  const expandedKeepTint = useMemo(() => {
    const entry = settingsEntries.find((item) => item.key === "notes.expanded_keep_tint");
    if (!entry) return false;
    return entry.valueJson === "true" || entry.valueJson === "\"true\"";
  }, [settingsEntries]);
  const librarySort = useMemo<LibrarySortMode>(() => {
    const entry = settingsEntries.find((item) => item.key === "notes.library_sort");
    if (!entry) return "time";
    return entry.valueJson.trim().replace(/^"|"$/g, "") === "manual" ? "manual" : "time";
  }, [settingsEntries]);
  const memoryFlags = useMemo(() => resolveMemoryFlags(settingsEntries), [settingsEntries]);
  const ocrFeatureEnabled = useMemo(() => {
    const pack = offlinePacks?.find((p) => p.id === "ocr");
    if (pack) return Boolean(pack.installed && pack.enabled);
    const entry = settingsEntries.find((item) => item.key === "ocr.auto_enabled");
    if (!entry) return true;
    return entry.valueJson !== "false" && entry.valueJson !== "\"false\"";
  }, [offlinePacks, settingsEntries]);
  const memoryFeatureEnabled = useMemo(() => {
    const pack = offlinePacks?.find((p) => p.id === "memory");
    if (pack) return Boolean(pack.installed && pack.enabled);
    return Boolean(memoryStatus?.installed && memoryFlags.enabled);
  }, [offlinePacks, memoryStatus, memoryFlags.enabled]);
  const voiceFeatureEnabled = useMemo(() => {
    const pack = offlinePacks?.find((p) => p.id === "voice");
    if (pack) return Boolean(pack.installed && pack.enabled);
    const entry = settingsEntries.find((item) => item.key === "voice.enabled");
    if (!entry) return true;
    return entry.valueJson !== "false" && entry.valueJson !== "\"false\"";
  }, [offlinePacks, settingsEntries]);
  const updaterAutoCheckEnabled = useMemo(
    () => isUpdaterAutoCheckEnabled(settingsEntries),
    [settingsEntries],
  );
  const topicsAvailable = Boolean(memoryFeatureEnabled && memoryFlags.recommendEnabled);
  const derivedInputHintEnabled =
    memoryFeatureEnabled && memoryFlags.recommendEnabled && memoryFlags.inputHintEnabled;
  const effectiveInputHintEnabled = inputHintEnabledProp ?? derivedInputHintEnabled;

  const markBusy = useCallback((key: string, busy: boolean) => {
    const next = new Set(busyKeysRef.current);
    if (busy) next.add(key);
    else next.delete(key);
    busyKeysRef.current = next;
    setBusyKeys(next);
  }, []);

  const markPressing = useCallback((key: string, pressing: boolean) => {
    setPressingKeys((previous) => {
      if (pressing) {
        if (previous.has(key)) return previous;
        const next = new Set(previous);
        next.add(key);
        return next;
      }
      if (!previous.has(key)) return previous;
      const next = new Set(previous);
      next.delete(key);
      return next;
    });
  }, []);

  const clearDepartingTimers = useCallback(() => {
    for (const timers of departingTimersRef.current.values()) {
      for (const timer of timers) window.clearTimeout(timer);
    }
    departingTimersRef.current.clear();
    seenCompletionOpsRef.current.clear();
  }, []);

  const clearCelebration = useCallback(() => {
    if (celebrationTimerRef.current !== null) {
      window.clearTimeout(celebrationTimerRef.current);
      celebrationTimerRef.current = null;
    }
    celebratingRef.current = false;
    setCelebration(null);
  }, []);

  /** 撤销、重开、切换日期或卸载时取消所有未完成动画与纸屑（不影响已保存数据）。 */
  const clearAllCompletionEffects = useCallback(() => {
    clearDepartingTimers();
    setDepartingCards([]);
    setPressingKeys(new Set());
    clearCelebration();
  }, [clearCelebration, clearDepartingTimers]);

  const cancelDepartingForItem = useCallback((kind: "note" | "item", id: string) => {
    const prefix = `${kind}:${id}:`;
    setDepartingCards((previous) => {
      const kept: DepartingCard[] = [];
      for (const card of previous) {
        const same = card.kind === kind && card.itemId === id;
        if (same) {
          const timers = departingTimersRef.current.get(card.key);
          if (timers) timers.forEach((timer) => window.clearTimeout(timer));
          departingTimersRef.current.delete(card.key);
          seenCompletionOpsRef.current.delete(`${prefix}${card.opId}`);
        } else {
          kept.push(card);
        }
      }
      return kept.length === previous.length ? previous : kept;
    });
  }, []);

  const removeDeparting = useCallback((key: string) => {
    setDepartingCards((previous) => previous.filter((card) => card.key !== key));
    departingTimersRef.current.delete(key);
  }, []);

  const scheduleDeparture = useCallback(
    (card: DepartingCard, onDeparted?: () => void) => {
      const timers = [
        window.setTimeout(() => {
          setDepartingCards((previous) =>
            previous.map((entry) =>
              entry.key === card.key ? { ...entry, phase: "wipe" } : entry,
            ),
          );
        }, COMPLETION_STRIKE_MS),
        window.setTimeout(() => {
          setDepartingCards((previous) =>
            previous.map((entry) =>
              entry.key === card.key ? { ...entry, phase: "collapse" } : entry,
            ),
          );
        }, COMPLETION_STRIKE_MS + COMPLETION_WIPE_RIGHT_MS),
        window.setTimeout(() => {
          seenCompletionOpsRef.current.delete(card.key);
          removeDeparting(card.key);
          onDeparted?.();
        }, COMPLETION_STRIKE_MS + COMPLETION_WIPE_RIGHT_MS + COMPLETION_COLLAPSE_MS + 30),
      ];
      departingTimersRef.current.set(card.key, timers);
    },
    [removeDeparting],
  );

  const maybePlayCompletionSound = useCallback(() => {
    if (!completionSoundRef.current) return;
    const now = Date.now();
    if (now - lastCompletionSoundAtRef.current < COMPLETION_SOUND_COALESCE_MS) return;
    lastCompletionSoundAtRef.current = now;
    try {
      if (typeof api.playCompletionSound === "function") {
        void Promise.resolve(api.playCompletionSound()).catch(() => undefined);
      }
    } catch {
      // 无音频设备/测试环境无该命令时静默忽略
    }
  }, []);

  const celebrateAllDone = useCallback(
    (opId: string, summary: DaySummary, selectedDayAtFetch: string) => {
      if (reduceMotion) return;
      if (selectedDayAtFetch !== selectedDayRef.current) return;
      if (!summary.allDone || summary.taskTotal <= 0) return;
      if (celebratingRef.current) return;
      celebratingRef.current = true;
      setCelebration({ key: `celebrate-${opId}` });
      if (celebrationTimerRef.current !== null) {
        window.clearTimeout(celebrationTimerRef.current);
      }
      celebrationTimerRef.current = window.setTimeout(() => {
        celebrationTimerRef.current = null;
        celebratingRef.current = false;
        setCelebration(null);
      }, CONFETTI_DURATION_MS);
    },
    [reduceMotion],
  );

  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    for (const element of document.querySelectorAll<HTMLElement>(
      ".a3-card.is-completing.phase-strike",
    )) {
      if (!element.style.getPropertyValue("--depart-height")) {
        const height = element.getBoundingClientRect().height;
        if (Number.isFinite(height) && height > 0) {
          element.style.setProperty("--depart-height", `${height}px`);
        }
      }
    }
    for (const group of document.querySelectorAll<HTMLElement>(
      ".today-group.is-departing",
    )) {
      if (!group.style.getPropertyValue("--group-depart-height")) {
        const height = group.getBoundingClientRect().height;
        if (Number.isFinite(height) && height > 0) {
          group.style.setProperty("--group-depart-height", `${height}px`);
        }
      }
    }
  }, [departingCards]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      clearDepartingTimers();
      if (celebrationTimerRef.current !== null) {
        window.clearTimeout(celebrationTimerRef.current);
        celebrationTimerRef.current = null;
      }
      if (inlineSavedTimerRef.current !== null) {
        window.clearTimeout(inlineSavedTimerRef.current);
        inlineSavedTimerRef.current = null;
      }
    };
  }, [clearDepartingTimers]);

  // 同步原生缩边状态、当前吸附边缘（上/左/右）与事件；缩边时页面背景透明露出拉手。
  useEffect(() => {
    let alive = true;
    void api
      .getDockCollapsed()
      .then((collapsed) => {
        if (alive && typeof collapsed === "boolean") setDockCollapsed(collapsed);
      })
      .catch(() => undefined);
    void api
      .getDockEdge?.()
      .then((edge) => {
        if (alive && (edge === "right" || edge === "left" || edge === "top")) {
          setDockEdge(edge);
        }
      })
      .catch(() => undefined);
    let unlisten: (() => void) | null = null;
    let unlistenEdge: (() => void) | null = null;
    void events
      .onDockCollapsed((collapsed) => {
        if (!alive) return;
        const next = Boolean(collapsed);
        if (next) {
          rememberFocus();
          scrollPosRef.current = bodyRef.current?.scrollTop ?? scrollPosRef.current;
        }
        setDockCollapsed(next);
      })
      .then((fn) => {
        if (alive) unlisten = fn;
        else fn();
      })
      .catch(() => undefined);
    void events
      .onDockEdge?.((edge) => {
        if (!alive) return;
        if (edge === "right" || edge === "left" || edge === "top") {
          setDockEdge(edge);
        }
      })
      .then((fn) => {
        if (alive) unlistenEdge = fn;
        else fn();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      unlisten?.();
      unlistenEdge?.();
    };
  }, [rememberFocus]);

  const refreshUpcoming = useCallback(async () => {
    setUpcomingLoading(true);
    try {
      const list = await api.listItems({ limit: 500 });
      if (aliveRef.current) setUpcomingItems(list);
    } catch {
      // 保留已有列表
    } finally {
      if (aliveRef.current) setUpcomingLoading(false);
    }
  }, []);

  useEffect(() => {
    if (dockView === "schedule" && scheduleRange === "week7") {
      void refreshUpcoming();
    }
  }, [dockView, scheduleRange, markedDaysTick, refreshUpcoming]);

  useEffect(() => {
    if (dockCollapsed) {
      document.documentElement.setAttribute("data-dock-collapsed", "true");
    } else {
      document.documentElement.removeAttribute("data-dock-collapsed");
    }
    return () => {
      document.documentElement.removeAttribute("data-dock-collapsed");
    };
  }, [dockCollapsed]);

  useEffect(() => {
    const pendingEdit = pendingRestoreEditRef.current;
    setMoreMenuId(null);
    setReminderEditId(null);
    clearAllCompletionEffects();
    if (pendingEdit && (!pendingEdit.day || pendingEdit.day === selectedDay)) {
      pendingRestoreEditRef.current = null;
      if (pendingEdit.completedAt != null) {
        setCompletedOpen(true);
      } else {
        setCompletedOpen(false);
      }
      setEditingNoteId(pendingEdit.id);
      setEditingSnapshot(pendingEdit);
      setEditingCursor(null);
      requestAnimationFrame(() => {
        const el = document.querySelector(`[data-note-id="${pendingEdit.id}"]`);
        if (el && typeof el.scrollIntoView === "function") {
          el.scrollIntoView({ block: "center" });
        }
      });
      return;
    }
    setCompletedOpen(false);
    setEditingNoteId(null);
    setEditingSnapshot(null);
    setEditingCursor(null);
  }, [selectedDay, clearAllCompletionEffects]);

  /** 收集输入框与卡片原位编辑的草稿刷盘结果；任一失败都不得收边。 */
  const flushComposers = useCallback(async (): Promise<boolean> => {
    const detail: { tasks: Array<Promise<boolean>> } = { tasks: [] };
    window.dispatchEvent(new CustomEvent("stellajot:flush", { detail }));
    if (detail.tasks.length === 0) return true;
    const results = await Promise.allSettled(detail.tasks);
    return results.every((result) => result.status === "fulfilled" && result.value === true);
  }, []);

  const handleCollapseRight = useCallback(async () => {
    const ok = await flushComposers();
    if (!aliveRef.current) return;
    if (!ok) {
      setCollapseNotice({ kind: "draft_error", requestId: null });
      return;
    }
    setCollapseNotice(null);
    rememberFocus();
    scrollPosRef.current = bodyRef.current?.scrollTop ?? scrollPosRef.current;
    try {
      await api.dockCollapseRight();
      if (aliveRef.current) setDockCollapsed(true);
    } catch (err) {
      if (aliveRef.current) show(t("收起到右侧失败", "Failed to collapse to the right"), { tone: "error", detail: errorText(err) });
    }
  }, [flushComposers, rememberFocus, show]);

  const retryCollapseAfterDraftFailure = useCallback(async () => {
    const ok = await flushComposers();
    if (!aliveRef.current) return;
    if (!ok) {
      setCollapseNotice({ kind: "draft_error", requestId: null });
      return;
    }
    setCollapseNotice(null);
    rememberFocus();
    scrollPosRef.current = bodyRef.current?.scrollTop ?? scrollPosRef.current;
    try {
      await api.dockCollapseRight();
      if (aliveRef.current) setDockCollapsed(true);
    } catch (err) {
      if (aliveRef.current) show(t("收起到右侧失败", "Failed to collapse to the right"), { tone: "error", detail: errorText(err) });
    }
  }, [flushComposers, rememberFocus, show]);

  const handleExpandRight = useCallback(async () => {
    try {
      await api.dockExpandRight();
      if (aliveRef.current) setDockCollapsed(false);
    } catch (err) {
      if (aliveRef.current) show(t("展开主面板失败", "Failed to expand main panel"), { tone: "error", detail: errorText(err) });
    }
  }, [show]);

  const handleComposerPresence = useCallback((hasText: boolean) => {
    composerHasTextRef.current = hasText;
    setComposerHasText((previous) => (previous === hasText ? previous : hasText));
  }, []);

  const handleDraftStatusChange = useCallback((savedOk: boolean) => {
    if (savedOk) {
      setCollapseNotice((current) => (current ? null : current));
    }
  }, []);

  // 收起前草稿确认：后端发出 dock:collapse-prepare → 前端刷盘 → 回复 ack；返回应用则旧请求作废。
  useEffect(() => {
    let alive = true;
    let unlistenPrepare: (() => void) | null = null;
    let unlistenCancel: (() => void) | null = null;
    void events
      .onDockCollapsePrepare((payload) => {
        const requestId = payload?.requestId;
        if (!alive || typeof requestId !== "number") return;
        void (async () => {
          let ok = false;
          try {
            ok = await flushComposers();
          } catch {
            ok = false;
          }
          if (!alive) return;
          // 写入过程中用户已返回：旧收起请求作废，不显示失败提示也不再确认收边。
          if (cancelledCollapseIdsRef.current.has(requestId)) {
            cancelledCollapseIdsRef.current.delete(requestId);
            return;
          }
          if (ok) setCollapseNotice(null);
          else setCollapseNotice({ kind: "draft_error", requestId });
          try {
            await api.dockCollapseAck(requestId, ok);
          } catch {
            // 旧后端/测试环境缺少确认命令时忽略
          }
        })();
      })
      .then((fn) => {
        if (alive) unlistenPrepare = fn;
        else fn();
      })
      .catch(() => undefined);
    void events
      .onDockCollapseCancelled((payload) => {
        if (!alive) return;
        const requestId = payload?.requestId;
        if (typeof requestId === "number") cancelledCollapseIdsRef.current.add(requestId);
        setCollapseNotice((current) =>
          current && (current.requestId === requestId || current.requestId === null)
            ? null
            : current,
        );
      })
      .then((fn) => {
        if (alive) unlistenCancel = fn;
        else fn();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      unlistenPrepare?.();
      unlistenCancel?.();
    };
  }, [flushComposers]);

  const handleMoveRafRef = useRef<number | null>(null);
  const handleMovePendingRef = useRef<{
    offset: number;
    screenY?: number;
    gestureId: string;
  } | null>(null);

  // 拉手手势：只接受从拉手开始的主键按压；松开/取消/失焦/丢失捕获/视图切换都结束并释放保护。
  const cancelHandleDrag = useCallback((suppressClickAfter = false) => {
    if (handleMoveRafRef.current !== null) {
      cancelAnimationFrame(handleMoveRafRef.current);
      handleMoveRafRef.current = null;
    }
    handleMovePendingRef.current = null;
    const state = drag.current;
    if (!state) return;
    drag.current = null;
    state.defer.end();
    if (suppressClickAfter || state.moved) suppressClick.current = true;
    try {
      if (state.element.hasPointerCapture?.(state.pointerId)) {
        state.element.releasePointerCapture(state.pointerId);
      }
    } catch {
      // 忽略捕获释放失败
    }
    if (state.moved) {
      try {
        void Promise.resolve(api.dockCancelHandleMove(state.gestureId)).catch(() => undefined);
      } catch {
        // 忽略
      }
    }
  }, []);

  useEffect(() => {
    const onBlur = () => cancelHandleDrag(true);
    const onVisibility = () => {
      if (document.hidden) cancelHandleDrag(true);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancelHandleDrag(true);
    };
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("keydown", onKeyDown, true);
      cancelHandleDrag(false);
    };
  }, [cancelHandleDrag]);

  const onHandlePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    if (drag.current) cancelHandleDrag(true);
    suppressClick.current = false;
    const defer = beginDockDefer("dragging");
    const isTop = dockEdge === "top";
    drag.current = {
      pointerId: event.pointerId,
      gestureId: defer.token,
      startScreenY: isTop ? event.screenX : event.screenY,
      lastScreenY: isTop ? event.screenX : event.screenY,
      offset: isTop ? event.clientX : event.clientY,
      moved: false,
      defer,
      element: event.currentTarget,
    };
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // 忽略捕获失败
    }
  };

  const onHandlePointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const state = drag.current;
    if (!state || state.pointerId !== event.pointerId || !event.isPrimary) return;
    // 左键必须仍按下；否则立即取消并回到原位，绝不悬停跟随。
    if ((event.buttons & 1) === 0) {
      cancelHandleDrag(true);
      return;
    }
    const axis = dockEdge === "top" ? event.screenX : event.screenY;
    state.lastScreenY = axis;
    let isFirstMove = false;
    if (!state.moved) {
      if (Math.abs(axis - state.startScreenY) < 5) return;
      state.moved = true;
      suppressClick.current = true;
      isFirstMove = true;
    }
    const screenYArg = dockEdge === "top" ? undefined : event.screenY;
    if (isFirstMove) {
      try {
        void Promise.resolve(
          api.dockMoveHandle(state.offset, false, screenYArg, state.gestureId),
        ).catch(() => undefined);
      } catch {
        // 忽略
      }
      return;
    }
    handleMovePendingRef.current = {
      offset: state.offset,
      screenY: screenYArg,
      gestureId: state.gestureId,
    };
    if (handleMoveRafRef.current === null) {
      handleMoveRafRef.current = requestAnimationFrame(() => {
        handleMoveRafRef.current = null;
        const pending = handleMovePendingRef.current;
        if (!pending || !drag.current) return;
        handleMovePendingRef.current = null;
        try {
          void Promise.resolve(
            api.dockMoveHandle(pending.offset, false, pending.screenY, pending.gestureId),
          ).catch(() => undefined);
        } catch {
          // 忽略
        }
      });
    }
  };

  const onHandlePointerUp = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (handleMoveRafRef.current !== null) {
      cancelAnimationFrame(handleMoveRafRef.current);
      handleMoveRafRef.current = null;
    }
    handleMovePendingRef.current = null;
    const state = drag.current;
    if (!state || state.pointerId !== event.pointerId) return;
    drag.current = null;
    state.defer.end();
    try {
      if (state.element.hasPointerCapture?.(state.pointerId)) {
        state.element.releasePointerCapture(state.pointerId);
      }
    } catch {
      // 忽略
    }
    if (!state.moved) return;
    suppressClick.current = true;
    const finalY = Number.isFinite(event.screenY) ? event.screenY : state.lastScreenY;
    try {
      void Promise.resolve(
        api.dockMoveHandle(state.offset, true, dockEdge === "top" ? undefined : finalY, state.gestureId),
      ).catch((err) => show(t("位置保存失败", "Failed to save position"), { tone: "error", detail: errorText(err) }));
    } catch (err) {
      show(t("位置保存失败", "Failed to save position"), { tone: "error", detail: errorText(err) });
    }
  };

  const onHandlePointerCancel = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const state = drag.current;
    if (!state || state.pointerId !== event.pointerId) return;
    cancelHandleDrag(true);
  };

  const onHandleLostPointerCapture = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const state = drag.current;
    if (!state || state.pointerId !== event.pointerId) return;
    cancelHandleDrag(true);
  };

  const onHandleClick = () => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    if (drag.current) return;
    void handleExpandRight();
  };

  // 收边时普通临时菜单收起，设置页、日期、滚动位置与正在编辑的现场保留。
  useEffect(() => {
    if (!dockCollapsed) return undefined;
    hideActiveTooltip();
    cancelHandleDrag(true);
    setMoreMenuId(null);
    setDeferOpenId(null);
    setPreviewModal(null);
    setReminderEditId(null);
    setFocusedItem(null);
    setDockView("schedule");
    setCollapseNotice(null);
    return undefined;
  }, [dockCollapsed, cancelHandleDrag]);

  useEffect(() => {
    if (dockCollapsed) return undefined;
    const timer = window.setTimeout(() => {
      if (bodyRef.current) bodyRef.current.scrollTop = scrollPosRef.current;
      const target = lastFocusRef.current;
      lastFocusRef.current = null;
      if (target && target.isConnected) {
        try {
          target.focus({ preventScroll: true });
        } catch {
          // 忽略不可聚焦元素
        }
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [dockCollapsed]);

  // 仅手动模式：焦点不在输入框/编辑器/设置/弹层时，Esc 也可收起侧栏（逐层退出）。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (openClusterMenuKey) {
        event.preventDefault();
        setOpenClusterMenuKey(null);
        return;
      }
      if (dockCollapsed || settingsOpen || draftsOpen || trashOpen || vaultOpen || previewModal || focusedItem) return;
      if (editingNoteId) return;
      const target = event.target as HTMLElement | null;
      if (target && typeof target.closest === "function" && target.closest("input,textarea,select,[contenteditable='true']")) return;
      void handleCollapseRight();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    dockCollapsed,
    settingsOpen,
    draftsOpen,
    trashOpen,
    previewModal,
    focusedItem,
    editingNoteId,
    openClusterMenuKey,
    handleCollapseRight,
  ]);

  // 卡片操作反馈：正文为空时由输入框右侧承接，正文已有内容时留在来源处。
  useLayoutEffect(() => {
    if (!toast) {
      setToastConsumedId(null);
      return;
    }
    const undoable = toast.tone === "success" && toast.action?.label === t("撤销", "Undo");
    if (
      viewMode === "main" &&
      homeView === "schedule" &&
      undoable &&
      !composerHasTextRef.current
    ) {
      setToastConsumedId(toast.id);
    } else {
      setToastConsumedId(null);
    }
  }, [toast, viewMode, homeView]);

  const requestSeq = useRef(0);
  const exporting = useRef(false);

  const exportDay = useCallback(async () => {
    if (exporting.current) return;
    exporting.current = true;
    try {
      const exportDir = await api.pickDirectory(t("选择导出目录", "Choose export folder"));
      if (!exportDir) return;
      if (selectedDay === todayIso()) {
        show(await exportMessage(exportDir), { tone: "success", durationMs: 9000 });
      } else {
        const { path, count, skipped } = await api.exportDay(selectedDay, exportDir);
        show(
          t(
            `已导出 ${selectedDay} 共 ${count} 条${skipped ? `，跳过 ${skipped} 条仅本地记录` : ""} · ${path}`,
            `Exported ${count} items for ${selectedDay}${skipped ? `, skipped ${skipped} local-only items` : ""} · ${path}`,
          ),
          { tone: "success", durationMs: 9000 },
        );
      }
    } catch (e) {
      show(t("导出失败", "Export failed"), { tone: "error", detail: errorText(e) });
    } finally {
      exporting.current = false;
    }
  }, [selectedDay, show]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && !e.altKey && !e.isComposing && !e.repeat && e.key.toLowerCase() === "e") {
        e.preventDefault();
        void exportDay();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [exportDay]);

  const refreshSettings = useCallback(async () => {
    try {
      const entries = await api.getSettings();
      if (!aliveRef.current) return;
      setSettingsEntries(entries);
      setColorConfig(parseColorConfig(entries));
    } catch {
      // 设置读取失败保持当前显示
    }
  }, []);

  // 仅当用户开启 `updater.auto_check` 时，启动后延迟 8 秒静默检查一次；失败不打扰记录。
  useEffect(() => {
    if (!updaterAutoCheckEnabled) return undefined;
    const timer = window.setTimeout(() => {
      if (!aliveRef.current) return;
      void api
        .updaterCheck()
        .then((status) => {
          if (aliveRef.current && status?.available) setUpdaterAvailable(true);
        })
        .catch(() => undefined);
    }, UPDATER_AUTO_CHECK_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [updaterAutoCheckEnabled]);

  const refreshDrafts = useCallback(async () => {
    try {
      const list = await api.listDrafts();
      if (aliveRef.current && Array.isArray(list)) setDraftList(list);
    } catch {
      // 无草稿命令/无草稿时保持空列表
    }
  }, []);

  const refreshMemoryStatus = useCallback(async () => {
    try {
      const status = await api.getMemoryStatus();
      if (aliveRef.current && status) setMemoryStatus(status);
    } catch {
      if (aliveRef.current) setMemoryStatus(null);
    }
    if (typeof api.packsGetStatus === "function") {
      try {
        const list = await api.packsGetStatus();
        if (aliveRef.current && Array.isArray(list) && list.length > 0) {
          setOfflinePacks(list);
        }
      } catch {
        // 测试或无离线引擎包命令时回退设置键
      }
    }
  }, []);

  const loadClusters = useCallback(async () => {
    const seq = ++clustersRequestSeq.current;
    setClustersLoading(true);
    try {
      const response = await api.listMemoryClusters();
      if (!aliveRef.current || seq !== clustersRequestSeq.current) return;
      setClusters(response && Array.isArray(response.clusters) ? response.clusters : []);
      setMutedCount(
        response && typeof response.mutedCount === "number" ? response.mutedCount : 0,
      );
    } catch (err) {
      if (!aliveRef.current || seq !== clustersRequestSeq.current) return;
      setClusters([]);
      setMutedCount(0);
    } finally {
      if (aliveRef.current && seq === clustersRequestSeq.current) {
        setClustersLoading(false);
      }
    }
  }, []);

  const refresh = useCallback(
    async (
      silent = false,
    ): Promise<(DaySummary & { selectedDay: string }) | null> => {
      const seq = ++requestSeq.current;
      const dayAtFetch = selectedDayRef.current;
      void refreshSettings();
      void refreshDrafts();
      void refreshMemoryStatus();
      try {
        const [noteList, itemList, view, exactDay, derived] = await Promise.all([
          api.listNotes(500, 0, true),
          loadScheduleItems(),
          api.todayView(),
          api.listDayNotes(dayAtFetch).catch(() => null),
          typeof api.listDerivedNotes === "function"
            ? api.listDerivedNotes(null).catch(() => [])
            : Promise.resolve([]),
        ]);
        const mergedNotes = exactDay
          ? [...exactDay, ...noteList.filter((note) => note.day !== dayAtFetch)]
          : noteList;
        const todayNow = todayIso();
        const summary = summarizeDay(
          mergedNotes,
          itemList,
          view,
          dayAtFetch,
          todayNow,
          carryOverNotesRef.current,
        );
        if (!aliveRef.current) return null;
        if (seq !== requestSeq.current) {
          return { ...summary, selectedDay: dayAtFetch };
        }
        setNotes(mergedNotes);
        setItems(itemList);
        setTodayView(view);
        setToday(todayNow);
        setDerivedLinks(Array.isArray(derived) ? derived : []);
        setMarkedDaysTick((t) => t + 1);
        setError(null);
        return { ...summary, selectedDay: dayAtFetch };
      } catch (err) {
        if (!aliveRef.current) return null;
        if (!silent) setError(t(`加载主面板失败：${errorText(err)}`, `Failed to load main panel: ${errorText(err)}`));
        return null;
      } finally {
        if (aliveRef.current) setLoading(false);
      }
    },
    [refreshDrafts, refreshMemoryStatus, refreshSettings],
  );

  useEffect(() => {
    let alive = true;
    void api
      .getShortcutStatus?.()
      .then((status) => {
        if (!alive || !status) return;
        if (!status.registered && status.error) {
          setShortcutAlert(status);
        } else {
          setShortcutAlert(null);
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!listMoreOpen) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      if (listMoreRef.current && !listMoreRef.current.contains(event.target as Node)) {
        setListMoreOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setListMoreOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [listMoreOpen]);

  useEffect(() => {
    void refresh();
  }, [refresh, selectedDay]);

  useEffect(() => {
    if (!topicsAvailable) {
      setHomeView((current) => (current === "topics" ? "schedule" : current));
      return;
    }
  }, [topicsAvailable]);

  useEffect(() => {
    if (!topicsAvailable || (dockView !== "notes" && homeView !== "topics")) return;
    void loadClusters();
  }, [topicsAvailable, dockView, homeView, loadClusters, notes, items]);

  const refreshUnhandled = useCallback(async () => {
    try {
      const list = await api.reminderUnhandled();
      if (aliveRef.current && Array.isArray(list)) setReminders(list);
    } catch {
      // 无提醒命令/无未处理提醒时保持空
    }
  }, []);

  // 到期提醒补取 + 提醒事件同步（独立提醒窗负责弹出；主面板只展示「未处理提醒」入口与拉手圆点）
  useEffect(() => {
    let alive = true;
    void api
      .checkDueReminders()
      .then(() => {
        if (alive) void refreshUnhandled();
      })
      .catch(() => {
        if (alive) void refreshUnhandled();
      });
    let unlisten: (() => void) | null = null;
    void events
      .onReminderChanged(() => {
        if (alive) void refreshUnhandled();
      })
      .then((fn) => {
        if (alive) unlisten = fn;
        else fn();
      })
      .catch(() => undefined);
    let unlistenLocate: (() => void) | null = null;
    void events
      .onReminderLocate((payload) => {
        if (alive && payload) setPendingLocate(payload);
      })
      .then((fn) => {
        if (alive) unlistenLocate = fn;
        else fn();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      unlisten?.();
      unlistenLocate?.();
    };
  }, [refreshUnhandled]);

  const appliedExternalRevRef = useRef<{ dbGeneration: number; revision: number } | null>(null);
  const dockViewRef = useRef(dockView);
  dockViewRef.current = dockView;

  useEffect(() => {
    const unlisteners: Array<() => void> = [];
    let alive = true;
    let eventDebounceTimer: number | null = null;
    const handleEvent = () => {
      if (!alive) return;
      if (eventDebounceTimer !== null) {
        window.clearTimeout(eventDebounceTimer);
      }
      eventDebounceTimer = window.setTimeout(() => {
        eventDebounceTimer = null;
        if (!alive) return;
        void refresh(true);
        if (dockViewRef.current === "notes") {
          setNotesRefreshKey((k) => k + 1);
        }
      }, 120);
    };
    const applyExternalRevision = async (incoming?: { dbGeneration: number; revision: number }) => {
      if (!alive) return;
      try {
        const rev = incoming ?? (await api.getExternalContentRevision());
        const prev = appliedExternalRevRef.current;
        if (prev && prev.dbGeneration === rev.dbGeneration && prev.revision === rev.revision) {
          return;
        }
        appliedExternalRevRef.current = rev;
        // v0.2.1 §3.1：仅刷新当前可见普通视图，不顺带重取设置/草稿/记忆，不打断私密输入或抢焦点。
        const currentView = dockViewRef.current;
        if (currentView === "private") return;
        if (currentView === "schedule" || currentView === "topics") {
          void refresh(false);
        }
        void refreshUnhandled();
      } catch {
        // 读取失败保留旧基线，下轮补齐
      }
    };
    const bind = async () => {
      try {
        const bindings = await Promise.all([
          events.onNoteChanged(handleEvent),
          ...(typeof events.onDraftChanged === "function"
            ? [
                events.onDraftChanged(() => {
                  if (alive && dockViewRef.current !== "private") {
                    void refreshDrafts();
                  }
                }),
              ]
            : []),
          events.onItemChanged(handleEvent),
          events.onOcrDone(handleEvent),
          events.onPolicyChanged(handleEvent),
          ...(typeof events.onSettingsChanged === "function"
            ? [
                events.onSettingsChanged(() => {
                  if (alive) {
                    void refreshSettings();
                    void refreshMemoryStatus();
                  }
                }),
              ]
            : []),
          events.onExternalDbChanged((payload) => {
            if (alive) void applyExternalRevision(payload);
          }),
        ]);
        if (!alive) {
          for (const unlisten of bindings) unlisten();
          return;
        }
        unlisteners.push(...bindings);
        if (alive) {
          void api
            .getExternalContentRevision()
            .then((rev) => {
              if (alive) appliedExternalRevRef.current = rev;
            })
            .catch(() => undefined);
        }
      } catch {
        // 浏览器预览/测试环境无事件总线时忽略
      }
    };
    void bind();
    const onVisibility = () => {
      if (document.visibilityState === "visible" && alive) {
        void applyExternalRevision();
      }
    };
    const onFocus = () => {
      if (!alive) return;
      void applyExternalRevision();
      if (dockViewRef.current !== "private") {
        void refreshDrafts();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    return () => {
      alive = false;
      if (eventDebounceTimer !== null) {
        window.clearTimeout(eventDebounceTimer);
        eventDebounceTimer = null;
      }
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onFocus);
      for (const unlisten of unlisteners) unlisten();
    };
  }, [refresh, refreshUnhandled]);

  const week = useMemo(() => weekDays(selectedDay), [selectedDay]);
  const weekFrom = week[0] ?? selectedDay;
  const weekTo = week[week.length - 1] ?? selectedDay;

  useEffect(() => {
    if (!api.listMarkedDays) return undefined;
    const seq = ++markedDaysSeqRef.current;
    let alive = true;
    void api
      .listMarkedDays(weekFrom, weekTo)
      .then((list) => {
        if (!alive || seq !== markedDaysSeqRef.current || !Array.isArray(list)) return;
        const map = new Map<string, MarkedDay>();
        for (const item of list) {
          map.set(item.day, item);
        }
        setMarkedDaysMap(map);
      })
      .catch(() => {
        // 查询失败保留上次已知标记或回退本地推算，不画假空周
      });
    return () => {
      alive = false;
    };
  }, [weekFrom, weekTo, markedDaysTick]);

  useEffect(() => {
    if (!monthCalOpen) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      if (monthCalWrapRef.current && !monthCalWrapRef.current.contains(event.target as Node)) {
        setMonthCalOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [monthCalOpen]);

  const fallbackMarkedDays = useMemo(() => {
    const map = new Map<string, MarkedDay>();
    for (const note of notes) {
      if (note.deletedAt != null || !note.day) continue;
      const cur = map.get(note.day) ?? { day: note.day, hasContent: false, hasOpenTodo: false };
      cur.hasContent = true;
      map.set(note.day, cur);
    }
    for (const item of items) {
      if (item.deletedAt != null) continue;
      const days = new Set<string>();
      if (item.planDay) days.add(item.planDay);
      if (item.dueDay) days.add(item.dueDay);
      if (item.dueAt !== null) days.add(msToIsoDate(item.dueAt));
      if (item.startsAt !== null) days.add(msToIsoDate(item.startsAt));
      if (item.completedAt !== null) days.add(msToIsoDate(item.completedAt));
      const isOpenTodo = item.kind === "todo" && item.status === "open";
      for (const day of days) {
        const cur = map.get(day) ?? { day, hasContent: false, hasOpenTodo: false };
        cur.hasContent = true;
        if (isOpenTodo) cur.hasOpenTodo = true;
        map.set(day, cur);
      }
    }
    return map;
  }, [items, notes]);

  const effectiveMarkedDays = markedDaysMap ?? fallbackMarkedDays;

  const carryOverNotesEnabled = useMemo(() => {
    const entry = settingsEntries.find((item) => item.key === "schedule.carry_over_notes_enabled");
    if (!entry) return false;
    try {
      const parsed = JSON.parse(entry.valueJson) as unknown;
      return parsed === true || parsed === "true";
    } catch {
      return entry.valueJson === "true";
    }
  }, [settingsEntries]);
  const carryOverNotesRef = useRef(carryOverNotesEnabled);
  carryOverNotesRef.current = carryOverNotesEnabled;

  const notesForDay = useMemo(() => {
    const afterRollover = todayView ? todayView.isAfterRollover : true;
    return notes.filter((note) => {
      if (note.deletedAt != null || note.pinnedToLibrary) return false;
      if (note.day === selectedDay) return true;
      if (
        carryOverNotesEnabled &&
        selectedDay === today &&
        afterRollover &&
        note.day &&
        note.day < today
      ) {
        if (note.completedAt == null) return true;
        return msToIsoDate(note.completedAt) === today;
      }
      return false;
    });
  }, [notes, selectedDay, today, carryOverNotesEnabled, todayView]);

  const dayHistoryItems = useMemo(
    () =>
      items.filter(
        (item) =>
          item.deletedAt == null &&
          (item.planDay === selectedDay ||
            item.dueDay === selectedDay ||
            (item.dueAt !== null && msToIsoDate(item.dueAt) === selectedDay) ||
            (item.startsAt !== null && msToIsoDate(item.startsAt) === selectedDay) ||
            (item.completedAt !== null && msToIsoDate(item.completedAt) === selectedDay)),
      ),
    [items, selectedDay],
  );

  const tasks = useMemo(() => {
    const scheduled =
      selectedDay === today && todayView
        ? [
            ...todayView.events,
            ...todayView.dueToday,
            ...todayView.planned,
            ...todayView.completedToday,
          ].map((x) => x.item)
        : dayHistoryItems;
    return [...new Map(scheduled.map((item) => [item.id, item])).values()];
  }, [selectedDay, today, todayView, dayHistoryItems]);
  const completedNotes = useMemo(
    () => notesForDay.filter((note) => note.completedAt != null),
    [notesForDay],
  );
  const activeNotes = useMemo(
    () => sortNotesForDisplay(notesForDay.filter((note) => note.completedAt == null), colorConfig.sort, colorConfig.colors),
    [notesForDay, colorConfig],
  );
  const completedTasks = useMemo(
    () => tasks.filter((task) => task.status === "done"),
    [tasks],
  );
  const activeTasks = useMemo(
    () => tasks.filter((task) => task.status !== "done"),
    [tasks],
  );
  const noteCount = notesForDay.length;
  const taskCompletedCount = completedTasks.length;
  const taskTotalCount = tasks.length;
  const allTasksDone = taskTotalCount > 0 && taskCompletedCount === taskTotalCount;
  statsRef.current = {
    noteCount,
    taskTotal: taskTotalCount,
    taskCompleted: taskCompletedCount,
    allDone: allTasksDone,
    selectedDay,
  };
  const completedEntries = useMemo(() => {
    const entries: Array<
      | { kind: "note"; at: number; note: Note }
      | { kind: "task"; at: number; item: Item }
    > = [];
    for (const note of completedNotes) {
      entries.push({ kind: "note", at: note.completedAt ?? note.updatedAt, note });
    }
    for (const task of completedTasks) {
      entries.push({ kind: "task", at: task.completedAt ?? task.updatedAt, item: task });
    }
    entries.sort((a, b) => b.at - a.at);
    return entries;
  }, [completedNotes, completedTasks]);

  const undoAction = useCallback(
    (operationId: string, onSuccess?: () => void) => ({
      label: t("撤销", "Undo"),
      onClick: async () => {
        // 撤销先取消未完成划线/收拢/纸屑，再恢复服务端原排序与颜色；不播放奖励。
        clearAllCompletionEffects();
        try {
          await undoOperation(operationId);
          dismiss();
          await refresh(true);
          onSuccess?.();
        } catch (err) {
          dismiss();
          if (isIpcCode(err, "UNDO_CONFLICT")) {
            show(t("撤销冲突：条目已被后续修改，请重新查看当前内容", "Undo conflict: this item was changed later. Please review its current content."), {
              tone: "error",
              detail: errorText(err),
            });
            await refresh(true);
          } else {
            show(t("撤销失败", "Undo failed"), { tone: "error", detail: errorText(err) });
          }
        }
      },
    }),
    [clearAllCompletionEffects, dismiss, refresh, show],
  );

  const goToday = () => {
    const currentToday = todayIso();
    setToday(currentToday);
    setSelectedDay(currentToday);
  };

  const openEditor = (note: Note, cursor: number | null = null) => {
    if (editingNoteId === note.id) return;
    setEditingNoteId(note.id);
    setEditingSnapshot(note);
    setEditingCursor(cursor);
    setMoreMenuId(null);
    setInlineSaved(null);
    setReminderEditId(null);
  };

  const closeEditor = () => {
    setEditingNoteId(null);
    setEditingSnapshot(null);
    setEditingCursor(null);
  };

  const handleCompleteNote = async (note: Note, done: boolean, index = 0) => {
    const key = `note:${note.id}`;
    if (busyKeysRef.current.has(key)) return;
    markBusy(key, true);
    const opId = newOperationId();
    if (!done) {
      // 重开：取消未完成划线/收拢/纸屑，恢复服务端原排序与颜色；不播放奖励。
      cancelDepartingForItem("note", note.id);
      clearCelebration();
      try {
        await api.updateNote(opId, note.id, note.version, { done: false });
        await refresh(true);
        show(t("已重新打开", "Reopened"), {
          tone: "success",
          durationMs: 5000,
          action: undoAction(opId),
        });
      } catch (err) {
        cancelDepartingForItem("note", note.id);
        show(t("重新打开失败", "Failed to reopen"), { tone: "error", detail: errorText(err) });
        if (err instanceof IpcError && err.code === "VERSION_CONFLICT") await refresh(true);
      } finally {
        markBusy(key, false);
      }
      return;
    }
    markPressing(key, true);
    try {
      await api.updateNote(opId, note.id, note.version, { done: true });
      await refresh(true);
      if (!reduceMotion && selectedDayRef.current === selectedDay) {
        cancelDepartingForItem("note", note.id);
        const seenKey = `note:${note.id}:${opId}`;
        if (!seenCompletionOpsRef.current.has(seenKey)) {
          seenCompletionOpsRef.current.add(seenKey);
          const card: DepartingCard = {
            kind: "note",
            key: seenKey,
            itemId: note.id,
            opId,
            phase: "strike",
            note,
            index,
          };
          setDepartingCards((previous) => [
            ...previous.filter(
              (entry) => !(entry.kind === "note" && entry.itemId === note.id),
            ),
            card,
          ]);
          scheduleDeparture(card);
        }
      }
      // 普通便签仍保留个人勾选与历史状态，但不计入待办进度，也不触发完成庆祝或音效。
      show(t("已完成", "Completed"), {
        tone: "success",
        durationMs: 5000,
        action: undoAction(opId),
      });
    } catch (err) {
      // 写入失败：保留原卡与正文、不划线/不响铃/不庆祝，提示原因。
      cancelDepartingForItem("note", note.id);
      if (err instanceof IpcError && err.code === "VERSION_CONFLICT") {
        show(t("更新失败：便签已被修改", "Update failed: the note was modified"), { tone: "error", detail: errorText(err) });
        await refresh(true);
      } else {
        show(t("更新失败", "Update failed"), { tone: "error", detail: errorText(err) });
      }
    } finally {
      markPressing(key, false);
      markBusy(key, false);
    }
  };

  const handleDeleteNote = async (note: Note) => {
    const key = `note:${note.id}`;
    if (busyKeysRef.current.has(key)) return;
    markBusy(key, true);
    setMoreMenuId(null);
    cancelDepartingForItem("note", note.id);
    try {
      const opId = newOperationId();
      await api.deleteNote(opId, note.id, note.version);
      if (editingNoteId === note.id) closeEditor();
      await refresh(true);
      show(t("已移入回收站", "Moved to Trash"), {
        tone: "success",
        durationMs: 5000,
        action: undoAction(opId, () => {
          if (editingNoteId === note.id) closeEditor();
        }),
      });
    } catch (err) {
      show(t("删除失败", "Delete failed"), { tone: "error", detail: errorText(err) });
      if (isIpcCode(err, "VERSION_CONFLICT") || isIpcCode(err, "NOT_FOUND")) await refresh(true);
    } finally {
      markBusy(key, false);
    }
  };

  const handleComplete = async (entry: TodayItem, group = "planned", index = 0) => {
    const item = entry.item;
    const key = `item:${item.id}`;
    if (busyKeysRef.current.has(key)) return;
    markBusy(key, true);
    markPressing(key, true);
    const before = { ...statsRef.current };
    const opId = newOperationId();
    try {
      await api.completeItem(opId, item.id, item.version);
      const after = await refresh(true);
      const shouldCelebrate = Boolean(
        after &&
          after.selectedDay === selectedDay &&
          selectedDayRef.current === selectedDay &&
          !before.allDone &&
          after.allDone &&
          after.taskTotal > 0,
      );
      const runCelebration = () => {
        if (!after || !shouldCelebrate || selectedDayRef.current !== selectedDay) return;
        celebrateAllDone(opId, after, after.selectedDay);
        maybePlayCompletionSound();
      };
      let celebrationScheduled = false;
      if (!reduceMotion && selectedDayRef.current === selectedDay) {
        cancelDepartingForItem("item", item.id);
        const seenKey = `item:${item.id}:${opId}`;
        if (!seenCompletionOpsRef.current.has(seenKey)) {
          seenCompletionOpsRef.current.add(seenKey);
          const card: DepartingCard = {
            kind: "item",
            key: seenKey,
            itemId: item.id,
            opId,
            phase: "strike",
            entry,
            group,
            index,
          };
          setDepartingCards((previous) => [
            ...previous.filter(
              (previousCard) =>
                !(previousCard.kind === "item" && previousCard.itemId === item.id),
            ),
            card,
          ]);
          scheduleDeparture(card, shouldCelebrate ? runCelebration : undefined);
          if (shouldCelebrate) celebrationScheduled = true;
        }
      }
      // 仅在用户主动完成当日最后一件未完成待办/任务时庆祝一次（礼花 + 可选轻音）。
      // 单条离场动画（划线→擦除→收拢）播完后再触发纸屑与音效，避免同时播放造成阻塞与混乱。
      if (shouldCelebrate && !celebrationScheduled) {
        runCelebration();
      }
      show(t("已完成", "Completed"), { tone: "success", durationMs: 5000, action: undoAction(opId) });
    } catch (err) {
      cancelDepartingForItem("item", item.id);
      if (err instanceof IpcError && err.code === "VERSION_CONFLICT") {
        show(t("完成失败：条目已被修改", "Complete failed: this item was modified"), { tone: "error", detail: errorText(err) });
        await refresh(true);
      } else {
        show(t("完成失败", "Complete failed"), { tone: "error", detail: errorText(err) });
      }
    } finally {
      markPressing(key, false);
      markBusy(key, false);
    }
  };

  const handleReopenTask = async (item: Item) => {
    const key = `item:${item.id}`;
    if (busyKeysRef.current.has(key)) return;
    cancelDepartingForItem("item", item.id);
    clearCelebration();
    markBusy(key, true);
    try {
      const opId = newOperationId();
      await api.updateItem(opId, item.id, item.version, { status: "open" });
      await refresh(true);
      show(t("已重新打开", "Reopened"), { tone: "success", durationMs: 5000, action: undoAction(opId) });
    } catch (err) {
      show(t("重新打开失败", "Failed to reopen"), { tone: "error", detail: errorText(err) });
      if (isIpcCode(err, "VERSION_CONFLICT")) await refresh(true);
    } finally {
      markBusy(key, false);
    }
  };

  const handleDeferClick = (item: Item) => {
    setDeferOpenId(item.id);
    setDeferDay(addDays(item.planDay ?? today, 1));
  };

  const handleConfirmDefer = async (item: Item) => {
    const key = `item:${item.id}`;
    if (!deferDay || busyKeysRef.current.has(key)) return;
    markBusy(key, true);
    try {
      const opId = newOperationId();
      await api.deferItem(opId, item.id, item.version, deferDay);
      setDeferOpenId(null);
      await refresh(true);
      show(t("已改期（仅调整计划日，不改变截止时间）", "Rescheduled (planned day changed only; due time unchanged)"), {
        tone: "success",
        action: undoAction(opId),
      });
    } catch (err) {
      show(t("改期失败", "Reschedule failed"), { tone: "error", detail: errorText(err) });
      if (isIpcCode(err, "VERSION_CONFLICT")) await refresh(true);
    } finally {
      markBusy(key, false);
    }
  };

  const handleDeleteItem = async (item: Item) => {
    const key = `item:${item.id}`;
    if (busyKeysRef.current.has(key)) return;
    markBusy(key, true);
    cancelDepartingForItem("item", item.id);
    try {
      const opId = newOperationId();
      await api.deleteItem(opId, item.id, item.version);
      await refresh(true);
      show(t("已移入回收站", "Moved to Trash"), { tone: "success", action: undoAction(opId) });
    } catch (err) {
      show(t("删除失败", "Delete failed"), { tone: "error", detail: errorText(err) });
      if (isIpcCode(err, "VERSION_CONFLICT")) await refresh(true);
    } finally {
      markBusy(key, false);
    }
  };

  const handleSkipOccurrence = async (item: Item) => {
    const key = `item:${item.id}`;
    if (busyKeysRef.current.has(key)) return;
    markBusy(key, true);
    try {
      const opId = newOperationId();
      await api.skipRecurringOccurrence(opId, item.id, item.version, item.occurrenceKey);
      await refresh(true);
      show(t("已跳过本次，推进到下一期", "Skipped this occurrence; moved to next"), { tone: "success", action: undoAction(opId) });
    } catch (err) {
      show(t("跳过失败", "Skip failed"), { tone: "error", detail: errorText(err) });
      if (isIpcCode(err, "VERSION_CONFLICT")) await refresh(true);
    } finally {
      markBusy(key, false);
    }
  };

  const handleStopRepeat = async (item: Item) => {
    const key = `item:${item.id}`;
    if (busyKeysRef.current.has(key)) return;
    markBusy(key, true);
    try {
      const opId = newOperationId();
      await api.stopRecurringSeries(opId, item.id, item.version, item.occurrenceKey);
      await refresh(true);
      show(t("已停止重复，保留为一次性提醒", "Repeat stopped; kept as a one-time reminder"), { tone: "success", action: undoAction(opId) });
    } catch (err) {
      show(t("停止重复失败", "Failed to stop repeating"), { tone: "error", detail: errorText(err) });
      if (isIpcCode(err, "VERSION_CONFLICT")) await refresh(true);
    } finally {
      markBusy(key, false);
    }
  };

  const handleDeleteOccurrence = async (item: Item) => {
    const key = `item:${item.id}`;
    if (busyKeysRef.current.has(key)) return;
    markBusy(key, true);
    cancelDepartingForItem("item", item.id);
    try {
      const opId = newOperationId();
      await api.deleteRecurringItem(opId, item.id, item.version, "occurrence", item.occurrenceKey);
      await refresh(true);
      show(t("已删除本次并生成下一期", "Deleted this occurrence and created the next"), { tone: "success", action: undoAction(opId) });
    } catch (err) {
      show(t("删除失败", "Delete failed"), { tone: "error", detail: errorText(err) });
      if (isIpcCode(err, "VERSION_CONFLICT")) await refresh(true);
    } finally {
      markBusy(key, false);
    }
  };

  const handlePromptDeleteSeries = async (item: Item) => {
    try {
      const preview = await api.previewRecurringSeries(item.id);
      setDeleteSeriesConfirm({ item, preview });
    } catch (err) {
      show(t("读取重复系列信息失败", "Failed to load recurring series details"), { tone: "error", detail: errorText(err) });
    }
  };

  const handleConfirmDeleteSeries = async () => {
    if (!deleteSeriesConfirm) return;
    const { item } = deleteSeriesConfirm;
    const key = `item:${item.id}`;
    if (busyKeysRef.current.has(key)) return;
    markBusy(key, true);
    setDeleteSeriesConfirm(null);
    cancelDepartingForItem("item", item.id);
    try {
      const opId = newOperationId();
      const res = await api.deleteRecurringItem(
        opId,
        item.id,
        item.version,
        "series",
        item.occurrenceKey,
      );
      await refresh(true);
      show(t(`已将整个重复系列（共 ${res.deletedCount} 条）移入回收站`, `Moved the entire recurring series (${res.deletedCount} items) to Trash`), {
        tone: "success",
        action: undoAction(opId),
      });
    } catch (err) {
      show(t("删除系列失败", "Failed to delete series"), { tone: "error", detail: errorText(err) });
      if (isIpcCode(err, "VERSION_CONFLICT")) await refresh(true);
    } finally {
      markBusy(key, false);
    }
  };

  // ---------------------------------------------------------------- 未处理提醒（A.1 独立提醒窗入口）

  const dismissReminderView = useCallback(async (reminder: ReminderView) => {
    setReminders((previous) => previous.filter((entry) => entry.key !== reminder.key));
    try {
      await api.reminderResolve(reminder.key, "dismissed");
    } catch {
      // 忽略
    }
  }, []);

  const handleReminderComplete = async (reminder: ReminderView) => {
    const item = reminder.item;
    const before = { ...statsRef.current };
    try {
      const opId = newOperationId();
      await api.completeItem(opId, item.id, item.version);
      await api.reminderResolve(reminder.key, "completed").catch(() => undefined);
      const after = await refresh(true);
      const shouldCelebrate = Boolean(
        after &&
          after.selectedDay === selectedDay &&
          selectedDayRef.current === selectedDay &&
          !before.allDone &&
          after.allDone &&
          after.taskTotal > 0,
      );
      const runCelebration = () => {
        if (!after || !shouldCelebrate || selectedDayRef.current !== selectedDay) return;
        celebrateAllDone(opId, after, after.selectedDay);
        maybePlayCompletionSound();
      };
      let celebrationScheduled = false;
      if (!reduceMotion && selectedDayRef.current === selectedDay) {
        cancelDepartingForItem("item", item.id);
        const seenKey = `item:${item.id}:${opId}`;
        if (!seenCompletionOpsRef.current.has(seenKey)) {
          seenCompletionOpsRef.current.add(seenKey);
          const card: DepartingCard = {
            kind: "item",
            key: seenKey,
            itemId: item.id,
            opId,
            phase: "strike",
            entry: {
              item,
              isCarryover: true,
              originalPlanDay: item.planDay,
              overdueDays: 1,
            },
            group: "upcoming",
            index: 0,
          };
          setDepartingCards((previous) => [
            ...previous.filter(
              (previousCard) => !(previousCard.kind === "item" && previousCard.itemId === item.id),
            ),
            card,
          ]);
          scheduleDeparture(card, shouldCelebrate ? runCelebration : undefined);
          if (shouldCelebrate) celebrationScheduled = true;
        }
      }
      if (shouldCelebrate && !celebrationScheduled) {
        runCelebration();
      }
      await refreshUnhandled();
      show(t("已完成提醒事项", "Reminder completed"), { tone: "success", action: undoAction(opId) });
    } catch (err) {
      if (isIpcCode(err, "VERSION_CONFLICT")) {
        await refresh(true);
        await refreshUnhandled();
      }
      show(t("完成失败", "Complete failed"), { tone: "error", detail: errorText(err) });
    }
  };

  const handleReminderSnooze = async (reminder: ReminderView, minutes = 10) => {
    const item = reminder.item;
    try {
      await api.snoozeReminder(newOperationId(), item.id, item.version, minutes);
      await api.reminderResolve(reminder.key, "snoozed").catch(() => undefined);
      await refresh(true);
      await refreshUnhandled();
      await refreshUpcoming();
      show(
        minutes === 10
          ? t("已稍后 10 分钟提醒", "Snoozed for 10 minutes")
          : minutes < 60
            ? t(`已推迟 ${minutes} 分钟后提醒`, `Snoozed for ${minutes} minutes`)
            : t("已推迟提醒时间", "Reminder postponed"),
        { tone: "success", durationMs: 2400 },
      );
    } catch (err) {
      if (isIpcCode(err, "VERSION_CONFLICT")) {
        await refresh(true);
        await refreshUnhandled();
      }
      show(t("延后提醒失败", "Snooze failed"), { tone: "error", detail: errorText(err) });
    }
  };

  const applyItemReminder = async (item: Item, next: ReminderPickerValue) => {
    const key = `item:${item.id}`;
    if (busyKeysRef.current.has(key)) return;
    const patch: ItemPatch = {};
    if (next.dueAt !== undefined && next.dueAt !== item.dueAt && next.dueAt !== null) {
      patch.dueAt = next.dueAt;
    }
    if (next.remindAt === null) {
      patch.clearRemindAt = true;
      patch.clearRemindOffset = true;
      patch.urgent = false;
      if (item.repeatRule || next.clearRepeat) {
        patch.clearRepeat = true;
      }
    } else if (next.remindOffsetMin !== null && (next.dueAt ?? item.dueAt) !== null) {
      patch.remindAt = next.remindAt;
      patch.remindOffsetMin = next.remindOffsetMin;
    } else {
      patch.remindAt = next.remindAt;
      patch.clearRemindOffset = true;
    }
    if (next.remindAt !== null) {
      if (next.urgent !== undefined) {
        patch.urgent = next.urgent;
      }
      if (next.clearRepeat) {
        patch.clearRepeat = true;
      } else if (next.repeatRule) {
        patch.repeatRule = next.repeatRule;
      }
    }
    markBusy(key, true);
    try {
      await api.updateItem(newOperationId(), item.id, item.version, patch);
      setReminderEditId(null);
      await refresh(true);
      await refreshUpcoming();
      show(next.remindAt !== null ? t("已更新提醒", "Reminder updated") : t("已关闭提醒", "Reminder turned off"), { tone: "success", durationMs: 2000 });
    } catch (err) {
      show(t("更新提醒失败", "Failed to update reminder"), { tone: "error", detail: errorText(err) });
      if (isIpcCode(err, "VERSION_CONFLICT")) await refresh(true);
    } finally {
      markBusy(key, false);
    }
  };

  const derivedBySourceId = useMemo(() => {
    const map = new Map<string, NoteSourceLink[]>();
    for (const link of derivedLinks) {
      const list = map.get(link.sourceNoteId);
      if (list) {
        if (!list.some((item) => item.noteId === link.noteId)) {
          list.push(link);
        }
      } else {
        map.set(link.sourceNoteId, [link]);
      }
    }
    return map;
  }, [derivedLinks]);

  const openNoteById = useCallback(async (noteId: string) => {
    try {
      const note = await api.getNote(noteId);
      if (note.pinnedToLibrary) {
        setViewMode("main");
        setDockView("notes");
        setNotesSubTab("notes");
        setSelectedLibraryTag(null);
        setFocusedLibraryNoteId(note.id);
        await openStandalone(note.id, true);
        return;
      }
      if (note.day && note.day !== selectedDay) setSelectedDay(note.day);
      setViewMode("main");
      setHomeView("schedule");
      openEditor(note);
    } catch (err) {
      show(t("打开便签失败", "Failed to open note"), { tone: "error", detail: errorText(err) });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedDay, show]);

  const handleReminderOpenSource = async (reminder: ReminderView) => {
    const item = reminder.item;
    await api.reminderResolve(reminder.key, "viewed").catch(() => undefined);
    setReminders((previous) => previous.filter((entry) => entry.key !== reminder.key));
    if (item.noteId) {
      await openNoteById(item.noteId);
      return;
    }
    try {
      const fresh = await api.getItem(item.id);
      if (fresh.noteId) {
        await openNoteById(fresh.noteId);
      } else {
        setFocusedItem(fresh);
        if (fresh.planDay) setSelectedDay(fresh.planDay);
      }
    } catch {
      setFocusedItem(item);
      if (item.planDay) setSelectedDay(item.planDay);
    }
  };

  useEffect(() => {
    if (!pendingLocate) return;
    const payload = pendingLocate;
    setPendingLocate(null);
    void (async () => {
      if (payload.noteId) {
        await openNoteById(payload.noteId);
        return;
      }
      try {
        const fresh = await api.getItem(payload.itemId);
        if (fresh.noteId) {
          await openNoteById(fresh.noteId);
        } else {
          if (fresh.planDay) setSelectedDay(fresh.planDay);
          setFocusedItem(fresh);
        }
      } catch {
        if (payload.day) setSelectedDay(payload.day);
      }
    })();
  }, [pendingLocate, openNoteById]);

  const openStandalone = async (noteId: string, large = false) => {
    if (!getPlatformCapabilities().supportsMultiWindow) {
      setMobileOpenNoteId(noteId);
      return;
    }
    try {
      if (large) {
        await api.openNoteWindow(noteId, false, true);
      } else {
        await api.openNoteWindow(noteId, false);
      }
    } catch (err) {
      show(t("打开独立窗口失败", "Failed to open separate window"), { tone: "error", detail: errorText(err) });
    }
  };

  const handleMobileQuickCamera = useCallback(async () => {
    try {
      const photo = await nativeMobile.capturePhoto({ isPrivate: false });
      if (!photo?.base64Data) return;
      const opId = newOperationId();
      const created = await api.createNote(opId, {
        title: "",
        body: "",
        day: selectedDay,
        localOnly: false,
        searchable: true,
        color: NONE_COLOR,
      });
      await api.addAttachmentBytes(
        newOperationId(),
        { noteId: created.id },
        photo.fileName || `photo_${Date.now()}.jpg`,
        photo.base64Data,
      );
      await refresh(true);
      show(t("已插入图片便签", "Image note inserted"), {
        tone: "success",
        durationMs: 3600,
        action: undoAction(opId),
      });
    } catch (err) {
      show(t("拍照或插入图片失败", "Failed to take photo or insert image"), { tone: "error", detail: errorText(err) });
    }
  }, [refresh, selectedDay, show, undoAction]);

  const handleMobileVoiceCommit = useCallback(
    async (res: HoldVoiceCommit) => {
      const text = res.transcript.trim();
      const opId = newOperationId();
      const created = await api.createNote(opId, {
        title: "",
        body: text,
        day: selectedDay,
        localOnly: false,
        searchable: true,
        color: NONE_COLOR,
      });
      if (res.audioFilePath && typeof api.addAttachment === "function") {
        try {
          const att = await api.addAttachment(
            newOperationId(),
            { noteId: created.id },
            res.audioFilePath,
          );
          await nativeMobile
            .setAttachmentAudioMeta(att.id, res.durationMs || 0, text || null)
            .catch(() => undefined);
        } catch {
          // 音频附件保存失败不阻断已转写文字便签
        }
      }
      await refresh(true);
      show(text ? t("已语音记下", "Voice note captured") : t("已保存语音便签", "Voice note saved"), {
        tone: "success",
        durationMs: 3600,
        action: undoAction(opId),
      });
    },
    [refresh, selectedDay, show, undoAction],
  );

  // 鸿蒙端消费桌面万能卡片 / 小艺语音意图快捷入口（ohos:launch-action）
  useEffect(() => {
    if (!isHarmonyOS()) return undefined;
    let alive = true;
    let unlisten: (() => void) | null = null;
    void nativeMobile
      .onLaunchAction((payload) => {
        if (!alive || !payload?.action) return;
        if (payload.action === "open_note" && payload.targetId) {
          setMobileOpenNoteId(payload.targetId);
        } else if (payload.action === "quick_private") {
          setViewMode("main");
          setVaultInitialView("compose");
          void navigateDockView("private");
        } else if (payload.action === "quick_capture" || payload.action === "voice_capture") {
          setViewMode("main");
          setScheduleRange("day");
          void navigateDockView("schedule");
          if (isMobileShell) {
            setMobileComposerOpen(true);
          }
          requestAnimationFrame(() => {
            const el = document.querySelector<HTMLTextAreaElement>(".quickbar-input");
            el?.focus();
          });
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
  }, [isMobileShell, navigateDockView]);

  // 鸿蒙端系统返回手势拦截：存在浮层/二级页时逐层关闭，避免误退出应用
  const ohosHasOverlay = Boolean(
    mobileActionNote ||
      mobileComposerOpen ||
      mobileOpenNoteId ||
      previewModal ||
      settingsOpen ||
      viewMode === "search" ||
      dockView === "drafts" ||
      dockView === "trash" ||
      editingNoteId,
  );
  useEffect(() => {
    if (!isHarmonyOS()) return;
    void nativeMobile.setBackIntercept(ohosHasOverlay).catch(() => undefined);
  }, [ohosHasOverlay]);

  useEffect(() => {
    if (!isHarmonyOS()) return undefined;
    let alive = true;
    let unlisten: (() => void) | null = null;
    void nativeMobile
      .onBackPress(() => {
        if (!alive) return;
        if (mobileActionNote) {
          setMobileActionNote(null);
        } else if (mobileComposerOpen) {
          setMobileComposerOpen(false);
        } else if (previewModal) {
          setPreviewModal(null);
        } else if (mobileOpenNoteId) {
          setMobileOpenNoteId(null);
          void refresh(true);
          setNotesRefreshKey((k) => k + 1);
        } else if (settingsOpen) {
          setSettingsOpen(false);
          void refreshSettings();
        } else if (viewMode === "search") {
          setViewMode("main");
        } else if (dockView === "drafts" || dockView === "trash") {
          void navigateDockView("schedule");
        } else if (editingNoteId) {
          closeEditor();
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
  }, [
    dockView,
    editingNoteId,
    mobileActionNote,
    mobileComposerOpen,
    mobileOpenNoteId,
    navigateDockView,
    previewModal,
    refresh,
    refreshSettings,
    settingsOpen,
    viewMode,
  ]);

  const handleOpenHit = async (hit: SearchHit) => {
    if (hit.sourceKind === "note") {
      await openNoteById(hit.sourceId);
      return;
    }
    if (hit.sourceKind === "item") {
      try {
        const item = await api.getItem(hit.sourceId);
        if (item.noteId) await openNoteById(item.noteId);
        else {
          setFocusedItem(item);
          if (item.planDay) setSelectedDay(item.planDay);
        }
      } catch (err) {
        show(t("定位提醒失败", "Failed to locate reminder"), { tone: "error", detail: errorText(err) });
      }
      return;
    }
    if (hit.sourceKind === "attachment") {
      try {
        const preview = await api.readAttachmentPreview(hit.sourceId);
        setPreviewModal({ ...preview, attachmentId: hit.sourceId, openedAt: Date.now() });
      } catch (err) {
        show(t("读取截图原图失败", "Failed to load original screenshot"), { tone: "error", detail: errorText(err) });
      }
    }
  };

  const openDrafts = async () => {
    await refreshDrafts();
    if (dockView === "drafts") {
      await navigateDockView("schedule");
    } else {
      await navigateDockView("drafts");
    }
  };

  const restoreDraft = async (draft: Draft) => {
    const owner = draft.ownerKey;
    const ctx = (() => {
      try {
        return JSON.parse(draft.contextJson) as { day?: string; color?: string };
      } catch {
        return {};
      }
    })();
    if (owner.startsWith("edit:")) {
      const noteId = owner.slice("edit:".length);
      try {
        const note = await api.getNote(noteId);
        if (note.deletedAt !== null) {
          show(t("原便签已在回收站，请先在回收站恢复后再继续编辑", "The original note is in Trash. Restore it from Trash before editing."), { tone: "error" });
          return;
        }
        setScheduleRange("day");
        setViewMode("main");
        setDockView("schedule");
        if (note.day && note.day !== selectedDay) {
          // 跨日切换：交给 selectedDay effect 在切换完成后直接展开编辑，避免被清掉。
          pendingRestoreEditRef.current = note;
          setSelectedDay(note.day);
        } else {
          pendingRestoreEditRef.current = null;
          if (note.completedAt != null) setCompletedOpen(true);
          openEditor(note);
          requestAnimationFrame(() => {
            const el = document.querySelector(`[data-note-id="${note.id}"]`);
            if (el && typeof el.scrollIntoView === "function") {
              el.scrollIntoView({ block: "center" });
            }
          });
        }
      } catch (err) {
        show(t("打开编辑草稿失败", "Failed to open edit draft"), { tone: "error", detail: errorText(err) });
      }
      return;
    }
    // 新建类草稿（主页新建 / 快捷窗新建 / 意外找回 / 旧版草稿）：统一直接在主面板底部输入框恢复并自动聚焦，
    // 避免跨窗 localStorage 竞态或失焦触发 0s 收起导致“跳回主界面没恢复”。
    const keyDayRaw =
      owner.startsWith("new:dock:") || owner.startsWith("new:quick:")
        ? owner.split(":").slice(2).join(":")
        : "";
    const keyDay = /^\d{4}-\d{2}-\d{2}$/.test(keyDayRaw) ? keyDayRaw : "";
    const ctxDay = typeof ctx.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(ctx.day) ? ctx.day : "";
    const targetDay = ctxDay || keyDay || selectedDay;
    setScheduleRange("day");
    setViewMode("main");
    setDockView("schedule");
    setSelectedDay(targetDay);
    setDraftRestoreRequest({
      ownerKey: owner,
      draft,
      token: Date.now() + Math.random(),
    });
    if (isMobileShell) {
      setMobileComposerOpen(true);
    }
    setComposerKey((key) => key + 1);
  };

  const toggleSort = async () => {
    const next =
      colorConfig.sort === "time"
        ? "color"
        : colorConfig.sort === "color"
          ? "manual"
          : "time";
    setColorConfig((previous) => ({ ...previous, sort: next }));
    try {
      await api.setSetting(newOperationId(), "notes.sort", JSON.stringify(next));
    } catch (err) {
      show(t("保存排序偏好失败", "Failed to save sort preference"), { tone: "error", detail: errorText(err) });
      await refreshSettings();
    }
  };

  const handleLibrarySortChange = useCallback(
    async (next: LibrarySortMode) => {
      try {
        await api.setSetting(newOperationId(), "notes.library_sort", JSON.stringify(next));
        await refreshSettings();
      } catch (err) {
        show(t("保存笔记排序偏好失败", "Failed to save notes sort preference"), { tone: "error", detail: errorText(err) });
      }
    },
    [refreshSettings, show],
  );

  const handleReorderStickies = useCallback(
    async (orderedIds: string[]) => {
      if (typeof api.reorderNotes !== "function") return;
      const opId = newOperationId();
      const switchedToManual = colorConfig.sort !== "manual";
      const orderRank = new Map(orderedIds.map((id, idx) => [id, (idx + 1) * 1000]));
      setNotes((prev) =>
        prev.map((n) => (orderRank.has(n.id) ? { ...n, sortOrder: orderRank.get(n.id)! } : n)),
      );
      if (switchedToManual) {
        setColorConfig((previous) => ({ ...previous, sort: "manual" }));
      }
      try {
        await api.reorderNotes(opId, orderedIds);
        if (switchedToManual) {
          await api.setSetting(newOperationId(), "notes.sort", JSON.stringify("manual"));
        }
        await refresh(true);
        show(switchedToManual ? t("已切换为手动排序", "Switched to manual order") : t("已更新便签顺序", "Note order updated"), {
          tone: "success",
          durationMs: 4200,
          action: undoAction(opId),
        });
      } catch (err) {
        await refresh(true);
        show(t("保存便签排序失败", "Failed to save note order"), { tone: "error", detail: errorText(err) });
      }
    },
    [colorConfig.sort, refresh, show, undoAction],
  );

  const stickyReorder = usePointerReorder({
    items: activeNotes,
    getId: (n) => n.id,
    disabled: Boolean(editingNoteId) || activeNotes.length < 2,
    onCommit: handleReorderStickies,
  });

  const showInlineSaved = (noteId: string, message: string, opId: string) => {
    if (inlineSavedTimerRef.current !== null) window.clearTimeout(inlineSavedTimerRef.current);
    setInlineSaved({ noteId, message, opId });
    inlineSavedTimerRef.current = window.setTimeout(() => {
      inlineSavedTimerRef.current = null;
      setInlineSaved(null);
    }, 5000);
  };

  const handleOpenExternalUrl = useCallback(
    (url: string) => {
      void api.openExternalUrl(url).catch((err) => {
        show(t("打开链接失败", "Failed to open link"), { tone: "error", detail: errorText(err) });
      });
    },
    [show],
  );

  const handleToggleNoteChecklist = useCallback(
    async (note: Note, noteDraft: Draft | null, lineIndex: number) => {
      if (noteDraft) {
        show(t("该便签有未保存的修改，请先继续编辑", "This note has unsaved changes. Continue editing it first."), { tone: "info" });
        openEditor(note, null);
        return;
      }
      const { changed, nextText } = toggleChecklistLine(note.body, lineIndex);
      if (!changed) return;
      const busyKey = `note:${note.id}`;
      if (busyKeysRef.current.has(busyKey)) return;
      markBusy(busyKey, true);
      const opId = newOperationId();
      try {
        await api.updateNote(opId, note.id, note.version, { body: nextText });
        await refresh(true);
        show(t("已更新清单项", "Checklist item updated"), {
          tone: "success",
          durationMs: 5000,
          action: undoAction(opId),
        });
      } catch (err) {
        if (isIpcCode(err, "VERSION_CONFLICT")) {
          await refresh(true);
          show(t("便签已在别处更新，已刷新最新内容，请核对后再勾选", "The note was updated elsewhere. Latest content reloaded—please review before checking."), { tone: "error" });
        } else {
          show(t("更新清单项失败", "Failed to update checklist item"), { tone: "error", detail: errorText(err) });
        }
      } finally {
        markBusy(busyKey, false);
      }
    },
    [markBusy, openEditor, refresh, show, undoAction],
  );

  const renderNoteCard = (
    note: Note,
    index = 0,
    ghost?: Extract<DepartingCard, { kind: "note" }>,
  ) => {
    const editing = !ghost && editingNoteId === note.id && editingSnapshot?.id === note.id;
    const title = noteDisplayTitle(note);
    const isCompleted = note.completedAt != null || Boolean(ghost);
    const busy = busyKeys.has(`note:${note.id}`);
    const pressing = pressingKeys.has(`note:${note.id}`);
    const noteDraft = draftList.find((draft) => draft.ownerKey === `edit:${note.id}`) ?? null;
    const clStats = checklistStats(note.body);
    const savedFeedback = !ghost && inlineSaved?.noteId === note.id ? inlineSaved : null;
    const explicitTitle = note.title.trim();
    const hasBodyText = note.body.trim().length > 0;
    const displayBody = hasBodyText
      ? note.body
      : note.coverId
        ? t("图片便签", "Image note")
        : t("（空白便签）", "(Empty note)");
    const canDragSticky = !isMobileShell && !ghost && !isCompleted && !editing && activeNotes.length > 1;
    const isDraggingSticky = canDragSticky && stickyReorder.draggingId === note.id;
    const isStickyDropBefore =
      canDragSticky &&
      stickyReorder.dropTarget?.id === note.id &&
      stickyReorder.dropTarget.position === "before";
    const isStickyDropAfter =
      canDragSticky &&
      stickyReorder.dropTarget?.id === note.id &&
      stickyReorder.dropTarget.position === "after";
    const isSwiped = isMobileShell && !editing && !ghost && swipedNoteId === note.id;
    const cardInner = (
      <>
        <div className="a3-card-head note-card-row">
          {canDragSticky ? (
            <span
              className="drag-reorder-handle is-sticky-handle"
              {...stickyReorder.getHandleProps(note.id, title)}
            >
              ⋮⋮
            </span>
          ) : null}
          <input
            type="checkbox"
            className="item-check note-check a3-check"
            aria-label={t(`${isCompleted ? "重新打开" : "完成"}便签 ${title}`, `${isCompleted ? "Reopen" : "Complete"} note ${title}`)}
            checked={isCompleted || pressing}
            disabled={Boolean(ghost) || busy || editing}
            onClick={(event) => event.stopPropagation()}
            onChange={(event) => {
              if (ghost) return;
              void handleCompleteNote(note, event.target.checked, index);
            }}
          />
          {editing && editingSnapshot ? (
            <div className="a3-card-main note-card-main is-editing-main">
              <InlineNoteEditor
                key={note.id}
                note={editingSnapshot}
                colors={colorConfig.colors}
                colorDisplay={colorConfig.display}
                initialCursor={editingCursor}
                ocrEnabled={ocrFeatureEnabled}
                voiceEnabled={voiceFeatureEnabled}
                onClose={closeEditor}
                onChanged={() => {
                  void refresh(true);
                }}
                onDraftChanged={() => void refreshDrafts()}
                onDraftStatusChange={handleDraftStatusChange}
                suspended={dockCollapsed}
                onSaved={(updated, operationId, options) => {
                  closeEditor();
                  void refresh(true);
                  if (updated.day && updated.day !== selectedDay) {
                    setInlineSaved(null);
                    show(t(`已移到${relativeDayLabel(updated.day)}`, `Moved to ${relativeDayLabel(updated.day)}`), {
                      tone: "success",
                      durationMs: 5000,
                      action: undoAction(operationId),
                    });
                  } else {
                    showInlineSaved(
                      updated.id,
                      options?.overwrite ? t("已保存并覆盖最新版本", "Saved and overwrote the latest version") : t("已保存", "Saved"),
                      operationId,
                    );
                  }
                }}
                onDeleteUndo={(operationId) => {
                  closeEditor();
                  void refresh(true);
                  show(t("已移入回收站", "Moved to Trash"), { tone: "success", durationMs: 5000, action: undoAction(operationId) });
                }}
              />
            </div>
          ) : (
            <div
              className="a3-card-main note-card-main"
              role={ghost ? undefined : "button"}
              tabIndex={ghost ? undefined : 0}
              aria-label={ghost ? undefined : t(`编辑便签 ${title}`, `Edit note ${title}`)}
              onClick={
                ghost
                  ? undefined
                  : (event) => {
                      const selection = window.getSelection?.()?.toString() ?? "";
                      if (selection.trim().length > 0) return;
                      const target = event.target as HTMLElement;
                      if (target.closest("button,input,a,img,.composer-attachments,.long-note-bar")) return;
                      const bodyElement = event.currentTarget.querySelector(".note-body-text");
                      const offset = bodyElement
                        ? CaretOffsetFromPoint(bodyElement as HTMLElement, event.clientX, event.clientY)
                        : null;
                      openEditor(note, offset);
                    }
              }
              onKeyDown={
                ghost
                  ? undefined
                  : (event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        openEditor(note, null);
                      }
                    }
              }
            >
              {explicitTitle ? (
                <h4 className="note-card-title">
                  {ghost ? <span className="strike-text">{explicitTitle}</span> : explicitTitle}
                </h4>
              ) : null}
              {hasBodyText || !explicitTitle ? (
                <LongNoteBody
                  text={displayBody}
                  ghost={Boolean(ghost)}
                  interactiveChecklist={!ghost && !editing && !busy}
                  onToggleChecklistLine={(lineIndex) =>
                    void handleToggleNoteChecklist(note, noteDraft, lineIndex)
                  }
                  allowUrls={!ghost && !editing}
                  onOpenUrl={handleOpenExternalUrl}
                  onOpenWindow={(large) => void openStandalone(note.id, large)}
                />
              ) : null}
              {note.coverId && !ghost ? (
                <NoteCover
                  key={note.coverId}
                  id={note.coverId}
                  onOpen={(preview, attachmentId) =>
                    setPreviewModal({ ...preview, attachmentId, openedAt: Date.now() })
                  }
                  onOpenLarge={openLargeAttachment}
                />
              ) : null}
            </div>
          )}
          {!editing ? (
            <div className="a3-card-more note-card-actions">
              <button
                type="button"
                className="icon-btn note-more-btn a3-more-btn"
                aria-label={t(`更多 ${title}`, `More ${title}`)}
                aria-haspopup="menu"
                aria-expanded={!ghost && moreMenuId === note.id}
                disabled={Boolean(ghost)}
                onClick={(event) => {
                  event.stopPropagation();
                  if (ghost) return;
                  if (isMobileShell) {
                    setSwipedNoteId(null);
                    setMobileActionNote(note);
                    return;
                  }
                  setMoreMenuId((current) => (current === note.id ? null : note.id));
                }}
              >
                ⋯
              </button>
              {!ghost && moreMenuId === note.id ? (
                <div className="note-more-menu a3-more-menu" role="menu" aria-label={t(`便签操作 ${title}`, `Note actions ${title}`)}>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuId(null);
                      void openStandalone(note.id);
                    }}
                  >
                    {t("在独立窗口打开", "Open in separate window")}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuId(null);
                      setTagEditingNoteId((cur) => (cur === note.id ? null : note.id));
                      if (typeof api.listTags === "function") {
                        api
                          .listTags()
                          .then((list) => {
                            if (Array.isArray(list)) setCardTagSuggestions(list);
                          })
                          .catch(() => undefined);
                      }
                    }}
                  >
                    {t("管理标签", "Manage tags")}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={async () => {
                      setMoreMenuId(null);
                      const opId = newOperationId();
                      try {
                        await api.updateNote(opId, note.id, note.version, {
                          pinnedToLibrary: true,
                        });
                        await refresh(true);
                        setNotesRefreshKey((k) => k + 1);
                        show(t("已转为笔记（可在「笔记」页查看）", "Converted to note (view it on the Notes page)"), {
                          tone: "success",
                          durationMs: 4500,
                          action: undoAction(opId),
                        });
                      } catch (err) {
                        show(t("转为笔记失败", "Failed to convert to note"), { tone: "error", detail: errorText(err) });
                      }
                    }}
                  >
                    {t("转为笔记", "Convert to note")}
                  </button>
                  {!isCompleted && !noteDraft && note.body.trim().length > 0 && checklistStats(note.body).total === 0 ? (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={async () => {
                        setMoreMenuId(null);
                        const { nextText, changed } = convertAllNonEmptyToChecklist(note.body);
                        if (!changed) return;
                        const opId = newOperationId();
                        try {
                          await api.updateNote(opId, note.id, note.version, { body: nextText });
                          await refresh(true);
                          show(t("已转为清单", "Converted to checklist"), {
                            tone: "success",
                            durationMs: 5000,
                            action: undoAction(opId),
                          });
                        } catch (err) {
                          show(t("转为清单失败", "Failed to convert to checklist"), { tone: "error", detail: errorText(err) });
                          if (isIpcCode(err, "VERSION_CONFLICT")) await refresh(true);
                        }
                      }}
                    >
                      {t("全部转为清单", "Convert all to checklist")}
                    </button>
                  ) : null}
                  {noteDraft ? (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={async () => {
                        setMoreMenuId(null);
                        const opId = newOperationId();
                        try {
                          await api.deleteDraft(opId, noteDraft.id, noteDraft.version);
                          await refreshDrafts();
                          show(t("已丢弃未保存的修改", "Discarded unsaved changes"), {
                            tone: "success",
                            durationMs: 5000,
                            action: undoAction(opId),
                          });
                        } catch (err) {
                          show(t("丢弃修改失败", "Failed to discard changes"), { tone: "error", detail: errorText(err) });
                        }
                      }}
                    >
                      {t("丢弃修改", "Discard changes")}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    role="menuitem"
                    className="danger"
                    onClick={() => {
                      setMoreMenuId(null);
                      void handleDeleteNote(note);
                    }}
                  >
                    {t("删除", "Delete")}
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
        {!editing ? (
          <div className="a3-card-foot" onClick={(event) => event.stopPropagation()}>
            <div className="a3-card-foot-left">
              {savedFeedback ? (
                <div className="card-saved-feedback" role="status">
                  <span>{savedFeedback.message}</span>
                  <button
                    type="button"
                    className="link-btn"
                    onClick={(event) => {
                      event.stopPropagation();
                      setInlineSaved(null);
                      if (inlineSavedTimerRef.current !== null) {
                        window.clearTimeout(inlineSavedTimerRef.current);
                        inlineSavedTimerRef.current = null;
                      }
                      void Promise.resolve(undoAction(savedFeedback.opId).onClick());
                    }}
                  >
                    {t("撤销", "Undo")}
                  </button>
                </div>
              ) : (
                <>
                  <ColorMark color={note.color} colors={colorConfig.colors} display={colorConfig.display} />
                  <span className="note-time a3-time" title={formatDateTime(note.createdAt)}>
                    {formatStamp(note.createdAt, { context: "day-card", cardDay: selectedDay })}
                  </span>
                  {clStats.total > 0 ? (
                    <span
                      className="checklist-progress-tag"
                      aria-label={t(`清单进度 已完成 ${clStats.done}/${clStats.total}`, `Checklist progress: ${clStats.done}/${clStats.total} completed`)}
                    >
                      {t(`已完成 ${clStats.done}/${clStats.total}`, `${clStats.done}/${clStats.total} completed`)}
                    </span>
                  ) : null}
                  {selectedDay === today && note.day && note.day < today ? (
                    <span
                      className="carryover-tag"
                      title={t(`原记录于 ${note.day}，已顺延至今天（未修改原记录日期）`, `Originally recorded on ${note.day}, carried over to today (original date unchanged)`)}
                    >
                      {t(`原 ${relativeDayLabel(note.day, today)}`, `From ${relativeDayLabel(note.day, today)}`)}
                    </span>
                  ) : null}
                  {(note.tags ?? []).slice(0, 3).map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      className="card-tag-pill"
                      onClick={(event) => {
                        event.stopPropagation();
                        setSelectedLibraryTag(tag);
                        setNotesSubTab("tags");
                        setViewMode("main");
                        void navigateDockView("notes");
                      }}
                    >
                      #{tag}
                    </button>
                  ))}
                  {note.localOnly ? <span className="local-only-tag">{t("仅本地", "Local only")}</span> : null}
                </>
              )}
            </div>
          </div>
        ) : null}
        {!editing && !note.pinnedToLibrary && (derivedBySourceId.get(note.id)?.length ?? 0) > 0 ? (
          <div className="sticky-provenance-row is-day-card" onClick={(event) => event.stopPropagation()}>
            {(derivedBySourceId.get(note.id) ?? []).slice(0, 2).map((link) => (
              <button
                key={link.noteId}
                type="button"
                className="sticky-provenance-link"
                title={t(`打开整理笔记《${link.noteTitle}》`, `Open organized note “${link.noteTitle}”`)}
                onClick={() => void openStandalone(link.noteId, true)}
              >
                {t(`↗ 已整理至《${link.noteTitle}》`, `↗ Organized into “${link.noteTitle}”`)}
              </button>
            ))}
          </div>
        ) : null}
        {!editing && tagEditingNoteId === note.id && !ghost ? (
          <div className="card-inline-tag-editor" onClick={(event) => event.stopPropagation()}>
            <TagBar
              tags={note.tags ?? []}
              suggestions={cardTagSuggestions}
              editable
              compact
              onChange={async (nextTags) => {
                try {
                  await api.updateNote(newOperationId(), note.id, note.version, {
                    tags: nextTags,
                  });
                  await refresh(true);
                  setNotesRefreshKey((k) => k + 1);
                } catch (err) {
                  show(t("更新标签失败", "Failed to update tags"), { tone: "error", detail: errorText(err) });
                }
              }}
            />
            <button
              type="button"
              className="link-btn card-tag-done-btn"
              onClick={() => setTagEditingNoteId(null)}
            >
              {t("完成", "Done")}
            </button>
          </div>
        ) : null}
        {!editing && noteDraft && !ghost ? (
          <div className="card-draft-hint" onClick={(event) => event.stopPropagation()}>
            <span>{t("有未保存的修改", "Unsaved changes")}</span>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              className="link-btn"
              onClick={() => openEditor(note, null)}
            >
              {t("继续", "Continue")}
            </button>
          </div>
        ) : null}
      </>
    );

    if (isMobileShell && !editing && !ghost) {
      return (
        <li
          key={note.id}
          className={`mobile-swipe-card-shell ${isSwiped ? "is-swiped" : ""}`}
          data-note-id={note.id}
          onTouchStart={(event) => {
            const touch = event.touches[0];
            if (!touch || touch.clientX <= 24) return;
            swipeTouchRef.current = {
              noteId: note.id,
              startX: touch.clientX,
              startY: touch.clientY,
            };
          }}
          onTouchMove={(event) => {
            const cur = swipeTouchRef.current;
            const touch = event.touches[0];
            if (!cur || !touch || cur.noteId !== note.id) return;
            const dx = touch.clientX - cur.startX;
            const dy = Math.abs(touch.clientY - cur.startY);
            if (Math.abs(dx) > 28 && Math.abs(dx) > dy * 1.4) {
              if (dx < -36) setSwipedNoteId(note.id);
              else if (dx > 28 && swipedNoteId === note.id) setSwipedNoteId(null);
            }
          }}
          onTouchEnd={() => {
            swipeTouchRef.current = null;
          }}
        >
          <div className="mobile-swipe-actions" aria-hidden={!isSwiped}>
            <button
              type="button"
              className="mobile-swipe-act is-done"
              onClick={(event) => {
                event.stopPropagation();
                setSwipedNoteId(null);
                void handleCompleteNote(note, !isCompleted, index);
              }}
            >
              <span>{isCompleted ? "↺" : "✓"}</span>
              <span>{isCompleted ? t("恢复", "Restore") : t("完成", "Complete")}</span>
            </button>
            <button
              type="button"
              className="mobile-swipe-act is-del"
              onClick={(event) => {
                event.stopPropagation();
                setSwipedNoteId(null);
                void handleDeleteNote(note);
              }}
            >
              <span>🗑</span>
              <span>{t("删除", "Delete")}</span>
            </button>
          </div>
          <div
            className={`note-card a3-card paper-${note.color} mobile-swipe-front ${
              isCompleted ? "is-completed" : ""
            } ${isSwiped ? "is-swiped" : ""}`}
            data-paper={note.color}
            style={{ "--note-tint": resolveColorDef(note.color, colorConfig.colors)?.hex ?? "transparent" } as React.CSSProperties}
            onClick={() => {
              if (isSwiped) setSwipedNoteId(null);
            }}
          >
            {cardInner}
          </div>
        </li>
      );
    }

    return (
      <li
        key={ghost ? ghost.key : note.id}
        ref={canDragSticky ? stickyReorder.registerItemRef(note.id) : undefined}
        className={`note-card a3-card paper-${note.color} ${editing ? "is-editing" : ""} ${
          isCompleted ? "is-completed" : ""
        } ${ghost ? `is-completing phase-${ghost.phase}` : ""} ${
          isDraggingSticky ? "is-dragging-source" : ""
        } ${isStickyDropBefore ? "is-drop-before" : ""} ${
          isStickyDropAfter ? "is-drop-after" : ""
        }`}
        data-paper={note.color}
        data-note-id={note.id}
        data-completing={ghost ? ghost.phase : undefined}
        style={{ "--note-tint": resolveColorDef(note.color, colorConfig.colors)?.hex ?? "transparent" } as React.CSSProperties}
      >
        {cardInner}
      </li>
    );
  };

  const renderTaskCard = (
    entry: TodayItem,
    group: string,
    index: number,
    ghost?: Extract<DepartingCard, { kind: "item" }>,
  ) => {
    const item = entry.item;
    const completedGroup = group === "completed";
    const isDone = completedGroup || item.status === "done" || Boolean(ghost);
    const busy = busyKeys.has(`item:${item.id}`);
    const pressing = pressingKeys.has(`item:${item.id}`);
    const linkedNoteColor = item.noteId
      ? notes.find((note) => note.id === item.noteId)?.color ?? NONE_COLOR
      : NONE_COLOR;
    const deadline =
      item.dueAt !== null || item.dueDay !== null
        ? cardDeadlineLabel(item.dueAt, item.dueDay, today, Date.now())
        : null;
    const isOverdue = !isDone && Boolean(deadline?.overdue);
    const carryover = entry.isCarryover && item.kind === "todo";
    const carryDescription = carryover
      ? carryoverDescription(
          item.createdAt,
          entry.originalPlanDay ?? item.originalDay ?? item.planDay,
        )
      : null;
    const carryBadge = carryover ? carryoverDateBadge(item.createdAt, today) : null;
    const reminderText = formatReminderLabel(item.remindAt, today);
    const showPendingOperations = !isDone && !ghost;
    const showReminder = showPendingOperations && item.kind === "todo";
    const showReschedule = showPendingOperations && item.kind === "todo";
    const moreOpen = !ghost && moreMenuId === item.id;
    return (
      <li
        key={ghost ? `departing-${ghost.key}` : item.id}
        className={`today-item a3-card a3-task-card ${
          entry.isCarryover ? "is-carryover" : ""
        } ${isDone ? "is-done is-completed" : ""} ${isOverdue ? "is-overdue" : ""} ${
          completedGroup ? "completed-task-row" : ""
        } ${ghost ? `is-completing phase-${ghost.phase}` : ""}`}
        data-carryover={entry.isCarryover ? "true" : "false"}
        data-item-id={item.id}
        data-completing={ghost ? ghost.phase : undefined}
      >
        <div className="a3-card-head item-row">
          <input
            type="checkbox"
            className="item-check a3-check"
            aria-label={t(`${isDone ? "重新打开" : "完成"} ${item.title}`, `${isDone ? "Reopen" : "Complete"} ${item.title}`)}
            checked={isDone || pressing}
            disabled={Boolean(ghost) || busy}
            onClick={(event) => event.stopPropagation()}
            onChange={() => {
              if (ghost) return;
              if (isDone) void handleReopenTask(item);
              else void handleComplete(entry, group, index);
            }}
          />
          <div className="a3-card-main item-main">
            <p className="a3-card-body item-title">
              {ghost ? <span className="strike-text">{item.title}</span> : item.title}
            </p>
          </div>
          <div className="a3-card-more">
            <button
              type="button"
              className="icon-btn note-more-btn a3-more-btn"
              aria-label={t(`更多 ${item.title}`, `More ${item.title}`)}
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              disabled={Boolean(ghost)}
              onClick={(event) => {
                event.stopPropagation();
                if (ghost) return;
                setMoreMenuId((current) => (current === item.id ? null : item.id));
              }}
            >
              ⋯
            </button>
            {moreOpen ? (
              <div className="note-more-menu a3-more-menu" role="menu" aria-label={t(`待办操作 ${item.title}`, `Task actions ${item.title}`)}>
                {showPendingOperations && item.kind === "todo" ? (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuId(null);
                      handleDeferClick(item);
                    }}
                  >
                    {t("改期", "Reschedule")}
                  </button>
                ) : null}
                {showPendingOperations && item.repeatRule ? (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuId(null);
                        void handleSkipOccurrence(item);
                      }}
                    >
                      {t("跳过本次", "Skip this occurrence")}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuId(null);
                        void handleStopRepeat(item);
                      }}
                    >
                      {t("停止重复", "Stop repeating")}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="danger"
                      onClick={() => {
                        setMoreMenuId(null);
                        void handleDeleteOccurrence(item);
                      }}
                    >
                      {t("只删本次", "Delete this occurrence only")}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="danger"
                      onClick={() => {
                        setMoreMenuId(null);
                        void handlePromptDeleteSeries(item);
                      }}
                    >
                      {t("删除整个系列…", "Delete entire series…")}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    role="menuitem"
                    className="danger"
                    onClick={() => {
                      setMoreMenuId(null);
                      void handleDeleteItem(item);
                    }}
                  >
                    {t("删除", "Delete")}
                  </button>
                )}
              </div>
            ) : null}
          </div>
        </div>
        <div className="a3-card-foot" onClick={(event) => event.stopPropagation()}>
          <div className="a3-card-foot-left">
            <ColorMark
              color={linkedNoteColor}
              colors={colorConfig.colors}
              display={colorConfig.display}
            />
            {carryover && carryBadge ? (
              <span
                className="carryover-badge mono"
                role="img"
                aria-label={carryDescription ?? carryBadge}
                title={carryDescription ?? undefined}
              >
                {carryBadge}
              </span>
            ) : (
              <span className="a3-time">{formatTime(item.createdAt)}</span>
            )}
            {deadline ? (
              <span
                className={`a3-deadline ${isOverdue ? "is-overdue" : ""}`}
                title={deadline.text}
                aria-label={deadline.text}
              >
                {item.dueAt !== null && deadline.datePart ? (
                  <span className="a3-deadline-date">{deadline.datePart}</span>
                ) : null}
                <span className="a3-deadline-tail">
                  {item.dueAt !== null && deadline.datePart
                    ? t(`截止 ${formatTime(item.dueAt)}`, `Due ${formatTime(item.dueAt)}`)
                    : deadline.text}
                </span>
              </span>
            ) : null}
            {isOverdue ? <span className="overdue-tag">{t("逾期", "Overdue")}</span> : null}
            {item.repeatRule ? (
              <span
                className="a3-repeat-tag"
                title={t(`重复规则：${formatRepeatSummary(item.repeatRule)}`, `Repeat rule: ${formatRepeatSummary(item.repeatRule)}`)}
              >
                ↻ {formatRepeatSummary(item.repeatRule)}
              </span>
            ) : null}
            {!isDone && item.previousMissed ? (
              <span className="a3-missed-tag" title={t("上一期未在规定周期内完成，已自动推进到本期", "Previous occurrence was not completed within its period and was rolled forward")}>
                {t("上次未完成", "Missed last time")}
              </span>
            ) : null}
            {isDone ? (
              <span className="a3-done-meta">
                {t(`完成于 ${formatTime(item.completedAt ?? item.updatedAt)}`, `Completed at ${formatTime(item.completedAt ?? item.updatedAt)}`)}
              </span>
            ) : null}
            {item.localOnly ? <span className="local-only-tag">{t("仅本地", "Local only")}</span> : null}
          </div>
          {showReminder || showReschedule ? (
            <div className="a3-card-foot-right">
              {showReminder ? (
                <button
                  type="button"
                  className={`reminder-edit-btn a3-bell-btn ${item.remindAt !== null ? "is-set" : ""}`}
                  aria-label={t(`修改提醒 ${item.title}`, `Edit reminder ${item.title}`)}
                  aria-expanded={reminderEditId === item.id}
                  title={item.remindAt !== null ? t(`下一次提醒 ${formatDateTime(item.remindAt)}`, `Next reminder ${formatDateTime(item.remindAt)}`) : t("添加提醒", "Add reminder")}
                  disabled={busy}
                  onClick={() => toggleReminderEditor(item)}
                >
                  <BellGlyph filled={item.remindAt !== null} />
                  {item.remindAt !== null ? (
                    <span className="a3-reminder-time">{reminderText}</span>
                  ) : (
                    <span className="a3-action-label a3-empty-reminder-label">{t("添加提醒", "Add reminder")}</span>
                  )}
                </button>
              ) : null}
              {showReschedule ? (
                <button
                  type="button"
                  className="a3-reschedule-btn"
                  aria-label={t(`改期 ${item.title}`, `Reschedule ${item.title}`)}
                  title={t("改期（仅调整计划日，不改变截止时间）", "Reschedule (changes planned day only, not due time)")}
                  disabled={busy}
                  onClick={() => handleDeferClick(item)}
                >
                  <RescheduleGlyph />
                  <span className="a3-action-label a3-reschedule-label">{t("改期", "Reschedule")}</span>
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
        {!ghost && reminderEditId === item.id && showReminder ? (
          <div className="item-reminder-editor">{reminderEditorFor(item, entry)}</div>
        ) : null}
        {!ghost && !isDone && deferOpenId === item.id ? (
          <div className="defer-editor">
            <p className="defer-hint">{t("仅调整计划日，不改变截止时间", "Changes planned day only; due time stays the same")}</p>
            <div className="defer-controls">
              <input
                type="date"
                aria-label={t("新的计划日", "New planned day")}
                value={deferDay}
                onChange={(event) => setDeferDay(event.target.value)}
              />
              <button
                type="button"
                className="btn tiny primary"
                disabled={busy || !deferDay}
                onClick={() => void handleConfirmDefer(item)}
              >
                {t("确认改期", "Confirm reschedule")}
              </button>
              <button type="button" className="btn tiny" onClick={() => setDeferOpenId(null)}>
                {t("取消", "Cancel")}
              </button>
            </div>
          </div>
        ) : null}
      </li>
    );
  };

  const toggleReminderEditor = (item: Item) => {
    setReminderEditId((current) => (current === item.id ? null : item.id));
  };

  const reminderEditorFor = (item: Item, entry?: TodayItem) => {
    const planDay = item.planDay ?? selectedDay;
    const actualToday = todayIso();
    const candidateDay = entry?.isCarryover
      ? planDay < actualToday
        ? actualToday
        : planDay
      : undefined;
    return (
      <ReminderPicker
        planDay={planDay}
        candidateDay={candidateDay}
        dueAt={item.dueAt}
        dueDay={item.dueDay}
        remindAt={item.remindAt}
        remindOffsetMin={item.remindOffsetMin ?? null}
        repeatRule={item.repeatRule ?? null}
        urgent={Boolean(item.urgent)}
        allowRepeat={item.kind === "todo"}
        tz={item.tz}
        allowDueEdit={item.dueDay === null}
        onChange={(next) => void applyItemReminder(item, next)}
        onClose={() => setReminderEditId(null)}
      />
    );
  };
  const withDepartingItems = (group: string, base: TodayItem[]): TodayItem[] => {
    const ghosts = departingCards.filter(
      (card): card is Extract<DepartingCard, { kind: "item" }> =>
        card.kind === "item" && card.group === group,
    );
    if (ghosts.length === 0) return base;
    const list = base.filter(
      (entry) => !ghosts.some((ghost) => ghost.itemId === entry.item.id),
    );
    for (const ghost of ghosts) {
      const at = Math.max(0, Math.min(ghost.index, list.length));
      list.splice(at, 0, ghost.entry);
    }
    return list;
  };

  const renderTaskGroup = (group: string, title: string, items: TodayItem[]) => {
    const renderedItems = withDepartingItems(group, items);
    const groupGhosts = renderedItems.map((entry) =>
      departingCards.find(
        (candidate) =>
          candidate.kind === "item" &&
          candidate.itemId === entry.item.id &&
          candidate.group === group,
      ),
    );
    const allDeparting = renderedItems.length > 0 && groupGhosts.every(Boolean);
    const allCollapsing =
      allDeparting && groupGhosts.every((card) => card?.kind === "item" && card.phase === "collapse");
    const groupClass = allDeparting
      ? `is-departing${allCollapsing ? " is-collapsing" : ""}`
      : "";
    return (
      <TodayGroup
        title={title}
        className={groupClass}
        items={renderedItems}
        renderItem={(entry, _title, index) => {
          const card = departingCards.find(
            (candidate) =>
              candidate.kind === "item" &&
              candidate.itemId === entry.item.id &&
              candidate.group === group,
          );
          const ghost = card?.kind === "item" ? card : undefined;
          return renderTaskCard(entry, group, index, ghost);
        }}
      />
    );
  };

  // ---------------------------------------------------------------- 第三阶段：主题脉络（仅在启用被动推荐且已安装增强包时可见）

  const toggleClusterExpanded = (key: string) => {
    setExpandedClusterKeys((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  useEffect(() => {
    if (!openClusterMenuKey) return undefined;
    const onDocumentClick = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (target && typeof target.closest === "function" && target.closest(".topic-actions")) {
        return;
      }
      setOpenClusterMenuKey(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) setOpenClusterMenuKey(null);
    };
    document.addEventListener("click", onDocumentClick);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("click", onDocumentClick);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openClusterMenuKey]);

  const beginRenameCluster = (cluster: MemoryCluster) => {
    setOpenClusterMenuKey(null);
    setRenamingClusterKey(cluster.clusterKey);
    setRenameValue(cluster.title);
  };

  const saveClusterRename = async (cluster: MemoryCluster) => {
    const nextTitle = renameValue.trim();
    if (!nextTitle) return;
    try {
      await api.updateMemoryCluster(newOperationId(), cluster.clusterKey, nextTitle, undefined);
      setClusters((previous) =>
        previous.map((entry) =>
          entry.clusterKey === cluster.clusterKey ? { ...entry, title: nextTitle } : entry,
        ),
      );
      setRenamingClusterKey(null);
      setRenameValue("");
    } catch (err) {
      show(t("主题改名失败", "Failed to rename topic"), { tone: "error", detail: errorText(err) });
    }
  };

  const muteCluster = async (cluster: MemoryCluster) => {
    setOpenClusterMenuKey(null);
    try {
      await api.updateMemoryCluster(newOperationId(), cluster.clusterKey, undefined, true);
      setClusters((previous) => previous.filter((entry) => entry.clusterKey !== cluster.clusterKey));
      setMutedCount((previous) => previous + 1);
      setRenamingClusterKey((current) => (current === cluster.clusterKey ? null : current));
      show(t("已忽略该主题", "Topic ignored"), {
        tone: "success",
        durationMs: 5000,
        action: {
          label: t("撤销", "Undo"),
          onClick: async () => {
            try {
              await api.updateMemoryCluster(newOperationId(), cluster.clusterKey, undefined, false);
              await loadClusters();
              dismiss();
            } catch (err) {
              dismiss();
              show(t("撤销失败", "Undo failed"), { tone: "error", detail: errorText(err) });
            }
          },
        },
      });
    } catch (err) {
      show(t("忽略主题失败", "Failed to ignore topic"), { tone: "error", detail: errorText(err) });
    }
  };

  const openTimelineEntry = async (entry: MemoryTimelineEntry) => {
    const targetNoteId = entry.sourceKind === "note" ? entry.sourceId : entry.noteId;
    if (targetNoteId) {
      await openNoteById(targetNoteId);
      return;
    }
    if (entry.sourceKind === "item") {
      try {
        const item = await api.getItem(entry.sourceId);
        setHomeView("schedule");
        setViewMode("main");
        if (item.planDay) setSelectedDay(item.planDay);
        setFocusedItem(item);
      } catch (err) {
        show(t("定位原记录失败", "Failed to locate original record"), { tone: "error", detail: errorText(err) });
      }
      return;
    }
    if (entry.date) {
      setHomeView("schedule");
      setSelectedDay(entry.date);
      return;
    }
    show(t(`原文：${entry.snippet || entry.title}`, `Original: ${entry.snippet || entry.title}`), { tone: "info" });
  };

  const clusterNoteIds = (cluster: MemoryCluster): string[] => {
    const ids: string[] = [];
    for (const entry of cluster.timeline) {
      const targetId = entry.sourceKind === "note" ? entry.sourceId : entry.noteId;
      if (targetId && !ids.includes(targetId)) ids.push(targetId);
    }
    return ids;
  };

  const showDraftCompletedToast = useCallback(
    (info: {
      opId: string;
      draftedNoteId?: string;
      draftedTitle?: string;
      sourceIds: string[];
      label?: string;
    }) => {
      const count = info.sourceIds.length;
      const titleLabel = info.draftedTitle || info.label;
      show(
        titleLabel
          ? t(`已基于 ${count} 条便签整理为笔记《${titleLabel}》`, `Organized ${count} notes into “${titleLabel}”`)
          : t(`已基于 ${count} 条便签整理为笔记`, `Organized ${count} notes into a new note`),
        {
          tone: "success",
          durationMs: 5000,
          action: undoAction(info.opId),
        },
      );
    },
    [show, undoAction],
  );

  const draftClusterToNote = async (cluster: MemoryCluster) => {
    setOpenClusterMenuKey(null);
    const noteIds = clusterNoteIds(cluster);
    if (noteIds.length === 0) {
      show(t("该脉络中暂无可整理的便签记录", "No notes to organize in this topic yet"), { tone: "info" });
      return;
    }
    try {
      const opId = newOperationId();
      const drafted = await api.draftNoteFromSelection(
        opId,
        noteIds,
        t(`${cluster.title} · 整理笔记`, `${cluster.title} · Organized note`),
      );
      setNotesSubTab("notes");
      setFocusedLibraryNoteId(drafted.id);
      setNotesRefreshKey((k) => k + 1);
      await refresh(true);
      void openStandalone(drafted.id, true);
      showDraftCompletedToast({
        opId,
        draftedNoteId: drafted.id,
        draftedTitle: drafted.title,
        sourceIds: noteIds,
        label: cluster.title,
      });
    } catch (err) {
      show(t("整理为笔记失败", "Failed to organize into a note"), { tone: "error", detail: errorText(err) });
    }
  };

  const convertClusterToTag = async (cluster: MemoryCluster) => {
    setOpenClusterMenuKey(null);
    const noteIds = clusterNoteIds(cluster);
    if (noteIds.length === 0) {
      show(t("该脉络中暂无可打标签的便签", "No notes to tag in this topic yet"), { tone: "info" });
      return;
    }
    const rawTag = cluster.title
      .replace(/[·•\s/\\]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 20);
    const tagName = rawTag || t("主题标签", "Topic tag");
    try {
      let updatedCount = 0;
      for (const id of noteIds) {
        try {
          const current = await api.getNote(id);
          const existing = current.tags ?? [];
          if (existing.some((t) => t.toLowerCase() === tagName.toLowerCase())) continue;
          const nextTags = [...existing, tagName].slice(0, 12);
          await api.updateNote(newOperationId(), current.id, current.version, {
            tags: nextTags,
          });
          updatedCount += 1;
        } catch {
          // 跳过已删除或冲突单条，尽量完成其余记录
        }
      }
      setSelectedLibraryTag(tagName);
      setNotesSubTab("tags");
      setNotesRefreshKey((k) => k + 1);
      await refresh(true);
      show(
        updatedCount > 0
          ? t(`已为 ${updatedCount} 条便签添加 #${tagName} 标签`, `Added #${tagName} tag to ${updatedCount} notes`)
          : t(`相关便签均已包含 #${tagName}`, `All related notes already have #${tagName}`),
        { tone: "success", durationMs: 3500 },
      );
    } catch (err) {
      show(t("转为 #标签 失败", "Failed to convert to #tag"), { tone: "error", detail: errorText(err) });
    }
  };

  const renderTopicsView = () => (
    <section className="topics-view" aria-label={t("主题脉络", "Topics")}>
      <header className="notes-head topics-head">
        <h3>
          {t("✦ 脉络", "✦ Topics")}
          <span className="notes-section-badge is-auto">{t("自动", "Auto")}</span>
          <span className="count">{t(`${clusters.length} 个主题`, `${clusters.length} topics`)}</span>
        </h3>
      </header>
      {clustersLoading && clusters.length === 0 ? (
        <p className="empty-hint">{t("正在整理主题脉络…", "Organizing topics…")}</p>
      ) : null}
      {!clustersLoading && clusters.length === 0 ? (
        <p className="empty-hint topics-empty">
          {t("还没有形成主题脉络。零散记录保持独立，不需要整理；当几条记录讲同一件事时，会安静地出现在这里。", "No topics yet. Scattered notes stay on their own—no need to organize them. When several notes cover the same thing, a topic will quietly appear here.")}
        </p>
      ) : null}
      {mutedCount > 0 ? (
        <p className="muted small topics-muted-note">{t(`已忽略 ${mutedCount} 个主题`, `${mutedCount} topics ignored`)}</p>
      ) : null}
      <ul className="topic-list">
        {clusters.map((cluster) => {
          const expanded = expandedClusterKeys.has(cluster.clusterKey);
          const span =
            cluster.firstDate || cluster.latestDate
              ? formatDateRange(cluster.firstDate, cluster.latestDate)
              : t("未定日期", "No date");
          const renaming = renamingClusterKey === cluster.clusterKey;
          const menuOpen = openClusterMenuKey === cluster.clusterKey;
          return (
            <li
              key={cluster.clusterKey}
              className="topic-card"
              data-cluster-key={cluster.clusterKey}
              data-expanded={expanded ? "true" : "false"}
            >
              <div className="topic-card-head">
                <button
                  type="button"
                  className="topic-toggle"
                  aria-expanded={expanded}
                  onClick={() => toggleClusterExpanded(cluster.clusterKey)}
                >
                  <span className="topic-title" title={cluster.title}>
                    {cluster.title}
                  </span>
                  <span className="topic-meta">
                    <span>{span}</span>
                    <span aria-hidden="true">·</span>
                    <span>{t(`${cluster.recordCount} 条`, `${cluster.recordCount} items`)}</span>
                    {cluster.todoCount > 0 ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{t(`提醒 ${cluster.todoCount}`, `Reminders ${cluster.todoCount}`)}</span>
                      </>
                    ) : null}
                  </span>
                </button>
                <div className="topic-actions">
                  <button
                    type="button"
                    className="topic-more-btn"
                    aria-label={t(`更多操作 ${cluster.title}`, `More actions ${cluster.title}`)}
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    onClick={() =>
                      setOpenClusterMenuKey((current) =>
                        current === cluster.clusterKey ? null : cluster.clusterKey,
                      )
                    }
                  >
                    ⋯
                  </button>
                  {menuOpen ? (
                    <div className="topic-menu" role="menu" aria-label={t(`主题操作 ${cluster.title}`, `Topic actions ${cluster.title}`)}>
                      <button
                        type="button"
                        role="menuitem"
                        className="topic-menu-item"
                        aria-label={t(`整理为笔记 ${cluster.title}`, `Organize into note ${cluster.title}`)}
                        onClick={() => void draftClusterToNote(cluster)}
                      >
                        {t("整理为笔记", "Organize into note")}
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="topic-menu-item"
                        aria-label={t(`转为标签 ${cluster.title}`, `Convert to tag ${cluster.title}`)}
                        onClick={() => void convertClusterToTag(cluster)}
                      >
                        {t("转为 #标签", "Convert to #tag")}
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="topic-menu-item"
                        aria-label={t(`重命名主题 ${cluster.title}`, `Rename topic ${cluster.title}`)}
                        onClick={() => beginRenameCluster(cluster)}
                      >
                        {t("改名", "Rename")}
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="topic-menu-item danger"
                        aria-label={t(`忽略主题 ${cluster.title}`, `Ignore topic ${cluster.title}`)}
                        onClick={() => void muteCluster(cluster)}
                      >
                        {t("忽略此主题", "Ignore this topic")}
                      </button>
                    </div>
                  ) : null}
                  <span className="topic-caret" aria-hidden="true">
                    {expanded ? "⌄" : "›"}
                  </span>
                </div>
              </div>
              {renaming ? (
                <form
                  className="topic-rename"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void saveClusterRename(cluster);
                  }}
                >
                  <input
                    aria-label={t("主题名称", "Topic name")}
                    value={renameValue}
                    maxLength={40}
                    onChange={(event) => setRenameValue(event.target.value)}
                  />
                  <button type="submit" className="btn tiny primary" disabled={!renameValue.trim()}>
                    {t("保存", "Save")}
                  </button>
                  <button
                    type="button"
                    className="btn tiny"
                    onClick={() => {
                      setRenamingClusterKey(null);
                      setRenameValue("");
                    }}
                  >
                    {t("取消", "Cancel")}
                  </button>
                </form>
              ) : null}
              {expanded ? (
                <ol className="topic-timeline">
                  {cluster.timeline.map((entry) => (
                    <li
                      key={`${entry.sourceKind}:${entry.sourceId}`}
                      className="topic-timeline-item"
                    >
                      <button
                        type="button"
                        className="topic-timeline-main"
                        onClick={() => void openTimelineEntry(entry)}
                      >
                        <span className="topic-date" title={entry.date ?? undefined}>
                          {entry.date ? formatCalendarDay(entry.date) : t("未定日期", "No date")}
                        </span>
                        <span className="topic-entry-body">
                          <span className="topic-entry-title">{entry.title}</span>
                          {entry.snippet && entry.snippet !== entry.title ? (
                            <span className="topic-entry-snippet">{entry.snippet}</span>
                          ) : null}
                          {entry.sourceKind !== "note" || entry.status ? (
                            <span className="related-meta">
                              {entry.sourceKind !== "note" ? (
                                <span className={`related-kind kind-${entry.sourceKind}`}>
                                  {sourceKindLabel(entry.sourceKind)}
                                </span>
                              ) : null}
                              {entry.status === "done" ? (
                                <span className="topic-status is-done">{t("已完成", "Completed")}</span>
                              ) : entry.status === "open" ? (
                                <span className="topic-status">{t("未完成", "Open")}</span>
                              ) : entry.status === "archived" ? (
                                <span className="topic-status">{t("已归档", "Archived")}</span>
                              ) : null}
                            </span>
                          ) : null}
                        </span>
                      </button>
                    </li>
                  ))}
                </ol>
              ) : null}
              {expanded ? (
                <div className="topic-organize-bar">
                  <button
                    type="button"
                    className="btn tiny primary"
                    onClick={() => void draftClusterToNote(cluster)}
                  >
                    {t("整理为笔记", "Organize into note")}
                  </button>
                  <button
                    type="button"
                    className="btn tiny"
                    onClick={() => void convertClusterToTag(cluster)}
                  >
                    {t("转为 #标签", "Convert to #tag")}
                  </button>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );

  const renderTodayPanel = (view: TodayView) => (
    <div className="today-panel">
      {renderTaskGroup(
        "events",
        t("固定事件", "Fixed events"),
        view.events.filter((entry) => entry.item.status !== "done"),
      )}
      {renderTaskGroup(
        "due",
        t("今日截止", "Due today"),
        view.dueToday.filter((entry) => entry.item.status !== "done"),
      )}
      {renderTaskGroup(
        "planned",
        t("今日计划", "Planned today"),
        view.planned.filter((entry) => entry.item.status !== "done"),
      )}
      {renderTaskGroup(
        "prep",
        t("提前准备", "Prepare ahead"),
        view.prep.filter((entry) => entry.item.status !== "done"),
      )}
      {renderTaskGroup(
        "past",
        t("往日未完成", "Past incomplete"),
        view.pastIncomplete.filter((entry) => entry.item.status !== "done"),
      )}
    </div>
  );

  const renderUpcomingView = () => (
    <RemindersCenter
      today={today}
      items={upcomingItems}
      unhandledReminders={reminders}
      loading={upcomingLoading}
      busyKeys={busyKeys}
      departingItems={departingCards
        .filter(
          (card): card is Extract<DepartingCard, { kind: "item" }> =>
            card.kind === "item" && card.group === "upcoming",
        )
        .map((card) => ({
          key: card.key,
          item: card.entry.item,
          isPending: card.entry.isCarryover,
          phase: card.phase,
        }))}
      suspended={dockCollapsed}
      onCreateReminder={async (input: CreateItemInput) => {
        const opId = newOperationId();
        try {
          await api.createItem(opId, input);
          await refresh(true);
          await refreshUpcoming();
          show(t("已创建提醒", "Reminder created"), { tone: "success", durationMs: 2200, action: undoAction(opId) });
        } catch (err) {
          show(t("创建提醒失败", "Failed to create reminder"), { tone: "error", detail: errorText(err) });
        }
      }}
      onCompleteItem={async (item, isOverdue, unhandledKey) => {
        const unhandled = unhandledKey
          ? reminders.find((r) => r.key === unhandledKey)
          : undefined;
        if (unhandled) {
          await handleReminderComplete(unhandled);
          await refreshUpcoming();
          return;
        }
        await handleComplete(
          {
            item,
            isCarryover: isOverdue,
            originalPlanDay: item.planDay,
            overdueDays: isOverdue ? 1 : 0,
          },
          "upcoming",
          0,
        );
        await refreshUpcoming();
      }}
      onReopenItem={async (item) => {
        await handleReopenTask(item);
        await refreshUpcoming();
      }}
      onSnoozeItem={async (item, minutes, unhandledKey) => {
        const unhandled = unhandledKey
          ? reminders.find((r) => r.key === unhandledKey)
          : undefined;
        if (unhandled) {
          await handleReminderSnooze(unhandled, minutes);
          return;
        }
        const key = `item:${item.id}`;
        if (busyKeysRef.current.has(key)) return;
        markBusy(key, true);
        try {
          await api.snoozeReminder(newOperationId(), item.id, item.version, minutes);
          await refresh(true);
          await refreshUpcoming();
          await refreshUnhandled();
          show(
            minutes === 10
              ? t("已稍后 10 分钟提醒", "Snoozed for 10 minutes")
              : minutes < 60
                ? t(`已推迟 ${minutes} 分钟后提醒`, `Snoozed for ${minutes} minutes`)
                : t("已推迟提醒时间", "Reminder postponed"),
            { tone: "success", durationMs: 2400 },
          );
        } catch (err) {
          show(t("延后提醒失败", "Snooze failed"), { tone: "error", detail: errorText(err) });
          if (isIpcCode(err, "VERSION_CONFLICT")) {
            await refresh(true);
            await refreshUpcoming();
          }
        } finally {
          markBusy(key, false);
        }
      }}
      onUpdateReminder={applyItemReminder}
      onSkipRecurring={async (item) => {
        const key = `item:${item.id}`;
        if (busyKeysRef.current.has(key)) return;
        markBusy(key, true);
        try {
          const opId = newOperationId();
          await api.skipRecurringOccurrence(opId, item.id, item.version, item.occurrenceKey);
          await refresh(true);
          await refreshUpcoming();
          show(t("已跳过本次并推进到下一周期", "Skipped this occurrence; advanced to next cycle"), { tone: "success", action: undoAction(opId) });
        } catch (err) {
          show(t("跳过本次失败", "Failed to skip this occurrence"), { tone: "error", detail: errorText(err) });
          if (isIpcCode(err, "VERSION_CONFLICT")) await refreshUpcoming();
        } finally {
          markBusy(key, false);
        }
      }}
      onToggleUrgent={async (item) => {
        const key = `item:${item.id}`;
        if (busyKeysRef.current.has(key)) return;
        markBusy(key, true);
        try {
          const nextUrgent = !item.urgent;
          const opId = newOperationId();
          await api.updateItem(opId, item.id, item.version, { urgent: nextUrgent });
          await refresh(true);
          await refreshUpcoming();
          show(nextUrgent ? t("已标记为重要提醒", "Marked as important") : t("已取消重要标记", "Important mark removed"), {
            tone: "success",
            durationMs: 2400,
            action: undoAction(opId),
          });
        } catch (err) {
          show(t("更新重要标记失败", "Failed to update important mark"), { tone: "error", detail: errorText(err) });
          if (isIpcCode(err, "VERSION_CONFLICT")) await refreshUpcoming();
        } finally {
          markBusy(key, false);
        }
      }}
      onStopRepeat={async (item) => {
        await handleStopRepeat(item);
        await refreshUpcoming();
      }}
      onDeleteItem={async (item) => {
        await handleDeleteItem(item);
        await refreshUpcoming();
      }}
      onDeleteOccurrence={async (item) => {
        await handleDeleteOccurrence(item);
        await refreshUpcoming();
      }}
      onDeleteSeries={async (item) => {
        await handlePromptDeleteSeries(item);
      }}
      onDismissUnhandled={dismissReminderView}
      onJumpToDay={(day) => {
        setSelectedDay(day);
        setScheduleRange("day");
      }}
      onOpenSource={(item) => {
        const unhandled = reminders.find((r) => r.item.id === item.id);
        if (unhandled) {
          void handleReminderOpenSource(unhandled);
        } else if (item.noteId) {
          void openNoteById(item.noteId);
        } else {
          void api
            .getItem(item.id)
            .then((fresh) => {
              if (fresh.noteId) {
                void openNoteById(fresh.noteId);
              } else {
                setFocusedItem(fresh);
                if (fresh.planDay) setSelectedDay(fresh.planDay);
              }
            })
            .catch(() => {
              setFocusedItem(item);
              if (item.planDay) setSelectedDay(item.planDay);
            });
        }
      }}
    />
  );

  const renderMainList = () => {
    if (scheduleRange === "week7") {
      return renderUpcomingView();
    }
    const title = selectedDay === today ? t("今日便签", "Today's notes") : t("当日便签", "Notes for this day");
    const allDone = allTasksDone;
    const showCelebration = Boolean(celebration) && allDone && !reduceMotion;
    const activeNoteCards = (() => {
      const ghosts = departingCards.filter(
        (card): card is Extract<DepartingCard, { kind: "note" }> => card.kind === "note",
      );
      const entries: Array<{
        note: Note;
        ghost?: Extract<DepartingCard, { kind: "note" }>;
      }> = activeNotes
        .filter((note) => !ghosts.some((ghost) => ghost.itemId === note.id))
        .map((note) => ({ note }));
      for (const ghost of ghosts) {
        if (entries.some((entry) => entry.note.id === ghost.itemId)) continue;
        const at = Math.max(0, Math.min(ghost.index, entries.length));
        entries.splice(at, 0, { note: ghost.note, ghost });
      }
      return entries.map((entry, index) => ({ ...entry, index }));
    })();
    const historyGroupItems = withDepartingItems(
      "history",
      activeTasks.map((item) => ({
        item,
        isCarryover: false,
        originalPlanDay: item.planDay,
        overdueDays: 0,
      })),
    );
    const ringPct =
      taskTotalCount > 0 ? Math.round((taskCompletedCount / taskTotalCount) * 100) : 0;
    return (
      <div className="schedule-view">
        <section className="bento-hero" aria-label={t("当日概览与周历", "Day overview and week calendar")}>
          <header className="notes-head bento-hero-top" data-celebrating={showCelebration ? "true" : "false"}>
            <div className="bento-hero-left">
              <div className="bento-date-row">
                <div className="month-cal-anchor" ref={monthCalWrapRef}>
                  <button
                    ref={monthCalTriggerRef}
                    type="button"
                    className="month-label month-cal-trigger bento-hero-date"
                    aria-haspopup="dialog"
                    aria-expanded={monthCalOpen}
                    title={t("打开月历快速跳转", "Open month calendar to jump to a date")}
                    onClick={() => setMonthCalOpen((open) => !open)}
                  >
                    <span>{monthDayLabel(selectedDay)}</span>
                    <span className="month-cal-caret" aria-hidden="true">
                      ▾
                    </span>
                  </button>
                  <MonthCalendarPopover
                    open={monthCalOpen}
                    selectedDay={selectedDay}
                    today={today}
                    refreshToken={markedDaysTick}
                    onSelectDay={(day) => {
                      setSelectedDay(day);
                      setScheduleRange("day");
                      setDockView("schedule");
                      setHomeView("schedule");
                    }}
                    onClose={() => {
                      setMonthCalOpen(false);
                      monthCalTriggerRef.current?.focus();
                    }}
                  />
                </div>
                {selectedDay !== today ? (
                  <button type="button" className="today-link bento-today-btn" aria-label={t("回今天", "Back to today")} onClick={goToday}>
                    {t("回今天", "Back to today")}
                  </button>
                ) : null}
              </div>
              <div className="bento-hero-sub">
                <span className="bento-hero-sub-title">{title}</span>
                <span className="count-wrap">
                  <span
                    className="count note-count"
                    data-note-count={noteCount}
                  >
                    {t(`便签 ${noteCount} 条`, `${noteCount} notes`)}
                  </span>
                  {taskTotalCount > 0 ? (
                    <span
                      className={`count task-count ${allDone ? "is-all-done" : ""} ${
                        showCelebration ? "is-celebrating" : ""
                      }`}
                      data-all-done={allDone ? "true" : "false"}
                      data-task-progress={`${taskCompletedCount}/${taskTotalCount}`}
                    >
                      {t(`提醒 ${taskCompletedCount}/${taskTotalCount}`, `Reminders ${taskCompletedCount}/${taskTotalCount}`)}
                    </span>
                  ) : null}
                </span>
              </div>
            </div>
            <div className="notes-head-actions bento-hero-right">
              {taskTotalCount > 0 ? (
                <div
                  className={`bento-ring-pill ${allDone ? "is-all-done" : ""}`}
                  title={t(`提醒完成进度 ${taskCompletedCount}/${taskTotalCount}`, `Reminder progress ${taskCompletedCount}/${taskTotalCount}`)}
                  aria-hidden="true"
                >
                  <span
                    className="bento-ring"
                    style={{ "--ring-pct": `${ringPct}%` } as React.CSSProperties}
                  />
                  <span>
                    {taskCompletedCount}/{taskTotalCount}
                  </span>
                </div>
              ) : null}
              <div className="notes-head-more" ref={listMoreRef}>
                <button
                  type="button"
                  className="icon-btn notes-head-more-btn"
                  aria-label={t("列表更多操作", "More list actions")}
                  aria-haspopup="menu"
                  aria-expanded={listMoreOpen}
                  title={t("排序与导出", "Sort and export")}
                  onClick={() => setListMoreOpen((open) => !open)}
                >
                  ⋯
                </button>
                {listMoreOpen ? (
                  <div className="a3-more-menu notes-head-more-menu" role="menu" aria-label={t("列表操作", "List actions")}>
                    <button
                      type="button"
                      role="menuitem"
                      aria-label={t("切换排序方式", "Change sort order")}
                      onClick={() => {
                        setListMoreOpen(false);
                        void toggleSort();
                      }}
                    >
                      {t("排序：", "Sort: ")}
                      {colorConfig.sort === "time"
                        ? t("按时间（切为按颜色）", "By time (switch to color)")
                        : colorConfig.sort === "color"
                          ? t("按颜色（切为手动排序）", "By color (switch to manual)")
                          : t("手动排序（切为按时间）", "Manual (switch to time)")}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      aria-label={selectedDay === todayIso() ? t("导出今日", "Export today") : t(`导出 ${formatCalendarDay(selectedDay)}`, `Export ${formatCalendarDay(selectedDay)}`)}
                      aria-keyshortcuts="Control+Shift+E"
                      onClick={() => {
                        setListMoreOpen(false);
                        void exportDay();
                      }}
                    >
                      {selectedDay === todayIso() ? t("导出今日", "Export today") : t(`导出 ${formatCalendarDay(selectedDay)}`, `Export ${formatCalendarDay(selectedDay)}`)}
                    </button>
                  </div>
                ) : null}
              </div>
            </div>
          </header>

          <nav className="week-strip bento-week" aria-label={t("七天周日历", "7-day week calendar")}>
            <button
              type="button"
              className="week-nav"
              aria-label={t("上一周", "Previous week")}
              onClick={() => setSelectedDay((day) => addDays(day, -7))}
            >
              ‹
            </button>
            <div className="week-days" role="group" aria-label={t("七天日期", "7 days")}>
              {week.map((day) => {
                const selected = day === selectedDay;
                const isToday = day === today;
                const mark = effectiveMarkedDays.get(day);
                const hasContent = Boolean(mark?.hasContent);
                const hasOpenTodo = Boolean(mark?.hasOpenTodo);
                return (
                  <button
                    key={day}
                    type="button"
                    className={`week-day ${selected ? "selected" : ""} ${isToday ? "today" : ""}`}
                    aria-label={t(
                      `${day} ${weekdayLabel(day)}${isToday ? " 今天" : ""}${
                        hasOpenTodo ? " 有未完成提醒" : hasContent ? " 有事项" : ""
                      }`,
                      `${day} ${weekdayLabel(day)}${isToday ? " today" : ""}${
                        hasOpenTodo ? " has unfinished reminders" : hasContent ? " has items" : ""
                      }`,
                    )}
                    aria-pressed={selected}
                    onClick={() => {
                      setSelectedDay(day);
                      setScheduleRange("day");
                    }}
                  >
                    <span className="week-weekday">{weekdayLabel(day).slice(-1)}</span>
                    <span className="week-date">{Number(day.slice(-2))}</span>
                    {isToday ? (
                      <span className="today-underline" data-testid={`today-dot-${day}`} aria-label={t("今天", "Today")} />
                    ) : null}
                    {hasContent ? (
                      <span
                        className={`day-dot ${hasOpenTodo ? "is-open-todo" : ""}`}
                        data-testid={`day-dot-${day}`}
                        aria-label={hasOpenTodo ? t("有未完成提醒", "Has unfinished reminders") : t("有事项", "Has items")}
                      />
                    ) : null}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              className="week-nav"
              aria-label={t("下一周", "Next week")}
              onClick={() => setSelectedDay((day) => addDays(day, 7))}
            >
              ›
            </button>
          </nav>
        </section>

        <section className="day-notes" aria-label={title}>
          {activeNoteCards.length > 0 ? (
            <ul className="note-list">
              {activeNoteCards.map((entry) =>
                renderNoteCard(entry.note, entry.index, entry.ghost),
              )}
            </ul>
          ) : notesForDay.length === 0 ? (
            <p className="empty-hint">{t("这一天还没有便签", "No notes for this day yet")}</p>
          ) : null}
        </section>

        {selectedDay === today ? (
          todayView ? (
            renderTodayPanel(todayView)
          ) : (
            <p className="empty-hint">{loading ? t("正在加载今日视图…", "Loading today's view…") : t("今日视图暂不可用。", "Today's view is unavailable.")}</p>
          )
        ) : (
          <section className="day-history" aria-label={t("当日日程与完成历史", "Day schedule and completion history")}>
            <header className="group-head">
              <h3>
                {t("当日日程与完成历史", "Day schedule and completion history")} <span className="count">{dayHistoryItems.length}</span>
              </h3>
            </header>
            {historyGroupItems.length === 0 ? (
              <p className="empty-hint">{t("这一天没有计划、截止或完成记录。", "No planned, due, or completed records for this day.")}</p>
            ) : (
              <ul className="item-list">
                {historyGroupItems.map((entry, index) => {
                  const card = departingCards.find(
                    (candidate) =>
                      candidate.kind === "item" &&
                      candidate.itemId === entry.item.id &&
                      candidate.group === "history",
                  );
                  const ghost = card?.kind === "item" ? card : undefined;
                  return renderTaskCard(entry, "history", index, ghost);
                })}
              </ul>
            )}
          </section>
        )}

        {completedEntries.length > 0 ? (
          <details
            className={`completed-box today-group is-completed ${
              allDone ? "is-all-done" : ""
            }`}
            aria-label={t("已完成盒子", "Completed box")}
            open={completedOpen}
            onToggle={(event) => setCompletedOpen(event.currentTarget.open)}
          >
            <summary>
              <span aria-hidden="true">{completedOpen ? "⌄" : "›"}</span>
              <span>
                {allDone
                  ? t(`${selectedDay === today ? "今日" : "当日"}提醒全部完成`, selectedDay === today ? "All reminders completed today" : "All reminders completed")
                  : t("已完成", "Completed")}
              </span>
              {!allDone && <span className="count">{t(`${completedEntries.length} 条`, `${completedEntries.length} items`)}</span>}
            </summary>
            <ul className="note-list completed-list">
              {completedEntries.map((entry, index) =>
                entry.kind === "note" ? (
                  renderNoteCard(entry.note, index)
                ) : (
                  renderTaskCard(
                    {
                      item: entry.item,
                      isCarryover: false,
                      originalPlanDay: entry.item.planDay,
                      overdueDays: 0,
                    },
                    "completed",
                    index,
                  )
                ),
              )}
            </ul>
          </details>
        ) : null}
      </div>
    );
  };
  const resetHandlePosition = async () => {
    try {
      await api.resetDockHandlePosition();
      if (aliveRef.current) show(t("已恢复拉手默认位置", "Handle position reset to default"), { tone: "success", durationMs: 2000 });
    } catch (err) {
      if (aliveRef.current) {
        show(t("恢复默认位置失败", "Failed to reset position"), { tone: "error", detail: errorText(err) });
      }
    }
  };

  const toastConsumed = Boolean(toast && toastConsumedId === toast.id);
  const cardFeedback =
    viewMode === "main" &&
    homeView === "schedule" &&
    toastConsumed &&
    toast?.tone === "success" &&
    toast.action?.label === t("撤销", "Undo") &&
    !composerHasText
      ? { message: toast.message, undo: toast.action.onClick }
      : undefined;
  const collapsedView = dockCollapsed ? (
      <div
        className="main-dock is-collapsed"
        data-collapsed="true"
        data-edge={dockEdge}
        role="region"
        aria-label={t("主面板已收起", "Main panel collapsed")}
      >
        <button
          type="button"
          className={`dock-edge-handle edge-${dockEdge}`}
          aria-label={t("展开主面板", "Expand main panel")}
          aria-describedby="dock-handle-help"
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            void resetHandlePosition();
          }}
          onKeyDown={(event) => {
            if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
              event.preventDefault();
              void resetHandlePosition();
            }
          }}
          onPointerDown={onHandlePointerDown}
          onPointerMove={onHandlePointerMove}
          onPointerUp={onHandlePointerUp}
          onPointerCancel={onHandlePointerCancel}
          onLostPointerCapture={onHandleLostPointerCapture}
          onClick={onHandleClick}
        >
          <span aria-hidden="true" />
          <span id="dock-handle-help" className="visually-hidden">
            {dockEdge === "top"
              ? t("单击展开，按住左右拖动调整位置；右键可恢复默认位置。", "Click to expand, press and drag left/right to reposition; right-click to reset position.")
              : t("单击展开，按住上下拖动调整位置；右键可恢复默认位置。", "Click to expand, press and drag up/down to reposition; right-click to reset position.")}
          </span>
          {reminders.length > 0 ? (
            <span
              className="dock-unhandled-dot"
              data-testid="dock-unhandled-dot"
              aria-label={t("有未处理提醒", "Unhandled reminders")}
              title={t(`有 ${reminders.length} 条未处理提醒`, `${reminders.length} unhandled reminders`)}
            />
          ) : null}
        </button>
        {shortcutAlert && !shortcutAlertDismissed ? (
          <div className="shortcut-warn-banner" role="status">
            <span>
              {t(`${shortcutAlert.accelerator} 未能启用，可从托盘菜单选择「新建便签」`, `${shortcutAlert.accelerator} could not be enabled. Use “New note” from the tray menu instead.`)}
            </span>
            <div className="shortcut-warn-actions">
              <button
                type="button"
                className="link-btn"
                onClick={() => {
                  setFocusHotkeyRequest((n) => n + 1);
                  void openSettingsSafe();
                }}
              >
                {t("去修改", "Fix it")}
              </button>
              <button
                type="button"
                className="link-btn"
                aria-label={t("关闭热键提示", "Dismiss shortcut notice")}
                onClick={() => setShortcutAlertDismissed(true)}
              >
                {t("知道了", "Got it")}
              </button>
            </div>
          </div>
        ) : null}
        {toast ? (
          <div className="toast-wrap dock-toast">
            <ToastBanner toast={toast} onDismiss={dismiss} />
          </div>
        ) : null}
      </div>
  ) : null;

  return (
    <>
      {collapsedView}
      <div
        className={`main-dock ${dockView === "private" ? "is-private-view" : ""} ${
          showDesktopRail ? "is-wide-rail" : ""
        }`}
        data-reduce-motion={reduceMotion ? "true" : "false"}
        data-collapsed={dockCollapsed ? "true" : "false"}
        data-edge={dockEdge}
        hidden={dockCollapsed}
        aria-hidden={dockCollapsed ? true : undefined}
      >
      {showDesktopRail ? (
        <aside className="desktop-nav-rail" aria-label={t("宽窗侧栏导航", "Wide-window sidebar navigation")}>
          <div className="desktop-rail-group" role="tablist" aria-label={t("主视图", "Main views")}>
            <button
              type="button"
              role="tab"
              aria-selected={dockView === "schedule" && scheduleRange === "day"}
              className={`desktop-rail-item ${
                dockView === "schedule" && scheduleRange === "day" ? "active" : ""
              }`}
              onClick={() => {
                setScheduleRange("day");
                setViewMode("main");
                void navigateDockView("schedule");
              }}
            >
              <Icon name="draft" />
              <span>{t("便签", "Stickies")}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={dockView === "schedule" && scheduleRange === "week7"}
              className={`desktop-rail-item ${
                dockView === "schedule" && scheduleRange === "week7" ? "active" : ""
              }`}
              onClick={() => {
                setScheduleRange("week7");
                setViewMode("main");
                void navigateDockView("schedule");
              }}
            >
              <BellGlyph filled={reminders.length > 0} />
              <span>{t("提醒", "Reminders")}</span>
              {reminders.length > 0 ? (
                <span
                  className="desktop-rail-badge"
                  data-testid="nav-unhandled-badge"
                  aria-label={t(`待处理提醒 ${reminders.length} 条`, `${reminders.length} pending reminders`)}
                >
                  {reminders.length > 99 ? "99+" : reminders.length}
                </span>
              ) : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={dockView === "notes"}
              className={`desktop-rail-item ${dockView === "notes" ? "active" : ""}`}
              onClick={() => {
                setSelectedLibraryTag(null);
                setViewMode("main");
                void navigateDockView("notes");
              }}
            >
              <Icon name="note" />
              <span>{t("笔记", "Notes")}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={dockView === "private"}
              className={`desktop-rail-item ${dockView === "private" ? "active" : ""}`}
              onClick={() => {
                setViewMode("main");
                void navigateDockView("private");
              }}
            >
              <Icon name="lock" />
              <span>{t("私密", "Private")}</span>
            </button>
          </div>
          <span className="desktop-rail-spacer" aria-hidden="true" />
          <div className="desktop-rail-utils" aria-label={t("快捷工具", "Quick tools")}>
            <button
              type="button"
              className={`desktop-rail-item ${dockView === "drafts" ? "active" : ""}`}
              aria-label={draftList.length > 0 ? t(`草稿 (${draftList.length})`, `Drafts (${draftList.length})`) : t("草稿", "Drafts")}
              aria-pressed={dockView === "drafts"}
              onClick={() => void openDrafts()}
            >
              <Icon name="draft" />
              <span>{t("草稿", "Drafts")}</span>
              {draftList.length > 0 ? (
                <span className="desktop-rail-badge is-soft" aria-hidden="true">
                  {draftList.length > 99 ? "99+" : draftList.length}
                </span>
              ) : null}
            </button>
            <button
              type="button"
              className={`desktop-rail-item ${dockView === "trash" ? "active" : ""}`}
              aria-label={t("回收站", "Trash")}
              aria-pressed={dockView === "trash"}
              onClick={() =>
                void navigateDockView(dockView === "trash" ? "schedule" : "trash")
              }
            >
              <Icon name="bin" />
              <span>{t("回收", "Trash")}</span>
            </button>
            <button
              type="button"
              className="desktop-rail-item dock-settings-btn"
              aria-label={t("设置", "Settings")}
              onClick={() => void openSettingsSafe()}
            >
              <Icon name="settings" />
              <span>{t("设置", "Settings")}</span>
              {updaterAvailable ? (
                <span
                  className="dock-update-dot"
                  role="status"
                  aria-label={t("发现新版本", "Update available")}
                  title={t("发现新版本", "Update available")}
                />
              ) : null}
            </button>
          </div>
        </aside>
      ) : null}
      {isMobileShell ? (
        <aside className="mobile-nav-rail" aria-label={t("展开屏侧栏导航", "Unfolded-screen sidebar navigation")}>
          <button
            type="button"
            className={`mobile-rail-item ${dockView === "schedule" && scheduleRange === "day" ? "active" : ""}`}
            onClick={() => {
              setScheduleRange("day");
              setViewMode("main");
              void navigateDockView("schedule");
            }}
          >
            <Icon name="draft" />
            <span>{t("便签", "Stickies")}</span>
          </button>
          <button
            type="button"
            className={`mobile-rail-item ${dockView === "schedule" && scheduleRange === "week7" ? "active" : ""}`}
            onClick={() => {
              setScheduleRange("week7");
              setViewMode("main");
              void navigateDockView("schedule");
            }}
          >
            <BellGlyph filled={reminders.length > 0} />
            <span>{t("提醒", "Reminders")}</span>
          </button>
          <button
            type="button"
            className={`mobile-rail-item ${dockView === "notes" ? "active" : ""}`}
            onClick={() => {
              setSelectedLibraryTag(null);
              setViewMode("main");
              void navigateDockView("notes");
            }}
          >
            <Icon name="note" />
            <span>{t("笔记", "Notes")}</span>
          </button>
          <button
            type="button"
            className={`mobile-rail-item ${dockView === "private" ? "active" : ""}`}
            onClick={() => {
              setViewMode("main");
              void navigateDockView("private");
            }}
          >
            <Icon name="lock" />
            <span>{t("私密", "Private")}</span>
          </button>
          <span className="mobile-rail-spacer" aria-hidden="true" />
          <button
            type="button"
            className={`mobile-rail-item ${dockView === "drafts" ? "active" : ""}`}
            onClick={() => void openDrafts()}
          >
            <Icon name="draft" />
            <span>{t("草稿", "Drafts")}</span>
          </button>
          <button
            type="button"
            className={`mobile-rail-item ${dockView === "trash" ? "active" : ""}`}
            onClick={() => void navigateDockView("trash")}
          >
            <Icon name="bin" />
            <span>{t("回收", "Trash")}</span>
          </button>
          <button
            type="button"
            className="mobile-rail-item"
            onClick={() => void openSettingsSafe()}
          >
            <Icon name="settings" />
            <span>{t("设置", "Settings")}</span>
          </button>
        </aside>
      ) : null}
      <div className="mobile-stage-shell">
      {collapseNotice ? (
        <div className="dock-draft-notice inline-error" role="alert">
          <span>{t("草稿未保存", "Draft not saved")}</span>
          <button
            type="button"
            className="link-btn"
            onClick={() => void retryCollapseAfterDraftFailure()}
          >
            {t("重试", "Retry")}
          </button>
        </div>
      ) : null}
      <header className="dock-top bento-top" data-tauri-drag-region>
        {isMobileShell ? (
          <div className="mobile-brand-bar">
            <div className="mobile-brand-title-wrap">
              <h1 className="mobile-brand-title">
                {dockView === "notes"
                  ? t("笔记", "Notes")
                  : dockView === "private"
                    ? t("私密空间", "Private space")
                    : dockView === "drafts"
                      ? t("草稿箱", "Drafts")
                      : dockView === "trash"
                        ? t("回收站", "Trash")
                        : scheduleRange === "week7"
                          ? t("提醒", "Reminders")
                          : t("星便签", "StellaJot")}
              </h1>
              <span className="mobile-brand-sub">{t(`本地离线 · ${formatCalendarDay(selectedDay)}`, `Local & offline · ${formatCalendarDay(selectedDay)}`)}</span>
            </div>
            <div className="mobile-brand-actions" role="toolbar" aria-label={t("移动端顶部工具", "Mobile top toolbar")}>
              <button
                type="button"
                className={`mobile-top-icon-btn ${viewMode === "search" ? "is-active" : ""}`}
                title={t("搜索", "Search")}
                aria-label={t("中文搜索", "Search")}
                aria-pressed={viewMode === "search"}
                onClick={() => setViewMode((mode) => (mode === "search" ? "main" : "search"))}
              >
                <SearchGlyph />
              </button>
              <button
                type="button"
                className="mobile-top-icon-btn"
                title={t("设置 · 草稿 · 回收站", "Settings · Drafts · Trash")}
                aria-label={t("设置", "Settings")}
                onClick={() => void openSettingsSafe()}
              >
                <Icon name="settings" />
                {draftList.length > 0 ? (
                  <span className="mobile-draft-dot" aria-label={t(`有 ${draftList.length} 条草稿`, `${draftList.length} drafts`)} />
                ) : null}
              </button>
            </div>
          </div>
        ) : null}
        {showDesktopRail ? (
          <div className="desktop-rail-page-head" data-tauri-drag-region>
            <span className="desktop-rail-page-title">
              {dockView === "notes"
                ? t("笔记", "Notes")
                : dockView === "private"
                  ? t("私密空间", "Private space")
                  : dockView === "drafts"
                    ? t("草稿箱", "Drafts")
                    : dockView === "trash"
                      ? t("回收站", "Trash")
                      : scheduleRange === "week7"
                        ? t("提醒", "Reminders")
                        : t("便签", "Stickies")}
            </span>
          </div>
        ) : (
        <div className="home-view-switch bento-pill-nav" role="tablist" aria-label={t("主视图", "Main views")}>
          <button
            type="button"
            role="tab"
            aria-selected={dockView === "schedule" && scheduleRange === "day"}
            className={`view-tab dock-nav-tab ${
              dockView === "schedule" && scheduleRange === "day" ? "active" : ""
            }`}
            onClick={() => {
              setScheduleRange("day");
              setViewMode("main");
              void navigateDockView("schedule");
            }}
          >
            {t("便签", "Sticky")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={dockView === "schedule" && scheduleRange === "week7"}
            className={`view-tab dock-nav-tab ${
              dockView === "schedule" && scheduleRange === "week7" ? "active" : ""
            }`}
            onClick={() => {
              setScheduleRange("week7");
              setViewMode("main");
              void navigateDockView("schedule");
            }}
          >
            <span>{t("提醒", "Reminders")}</span>
            {reminders.length > 0 ? (
              <span
                className="nav-alert-badge"
                data-testid="nav-unhandled-badge"
                aria-label={t(`待处理提醒 ${reminders.length} 条`, `${reminders.length} pending reminders`)}
              >
                {reminders.length > 99 ? "99+" : reminders.length}
              </span>
            ) : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={dockView === "notes"}
            className={`view-tab dock-nav-tab ${dockView === "notes" ? "active" : ""}`}
            onClick={() => {
              setSelectedLibraryTag(null);
              setViewMode("main");
              void navigateDockView("notes");
            }}
          >
            {t("笔记", "Notes")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={dockView === "private"}
            className={`view-tab dock-nav-tab ${dockView === "private" ? "active" : ""}`}
            onClick={() => {
              setViewMode("main");
              void navigateDockView("private");
            }}
          >
            {t("私密", "Vault")}
          </button>
        </div>
        )}
        {!isMobileShell ? (
          <div className="dock-toolbar" role="toolbar" aria-label={t("主面板工具栏", "Main panel toolbar")}>
            <button
              type="button"
              className={`icon-btn ${viewMode === "search" ? "is-active" : ""}`}
              title={t("搜索", "Search")}
              aria-label={t("中文搜索", "Search")}
              aria-pressed={viewMode === "search"}
              onClick={() => setViewMode((mode) => (mode === "search" ? "main" : "search"))}
            >
              <SearchGlyph />
            </button>
            {platformCaps.supportsEdgeDock ? (
              <button
                type="button"
                className={`icon-btn ${showDesktopRail ? "is-active" : ""}`}
                title={showDesktopRail ? t("恢复窄侧栏", "Restore narrow sidebar") : t("展开宽窗（双栏笔记与侧栏导航）", "Expand wide window (two-pane notes and sidebar navigation)")}
                aria-label={showDesktopRail ? t("恢复窄侧栏", "Restore narrow sidebar") : t("展开宽窗", "Expand wide window")}
                aria-pressed={showDesktopRail}
                onClick={() => {
                  void api.dockToggleWide?.().catch((err) => {
                    show(t("切换窗口宽度失败", "Failed to change window width"), { tone: "error", detail: errorText(err) });
                  });
                }}
              >
                <WideToggleGlyph wide={showDesktopRail} />
              </button>
            ) : null}
            {!showDesktopRail ? (
              <button
                type="button"
                className="icon-btn dock-settings-btn"
                title={
                  draftList.length > 0
                    ? t(`设置 · 草稿 (${draftList.length}) · 回收站`, `Settings · Drafts (${draftList.length}) · Trash`)
                    : t("设置 · 草稿 · 回收站", "Settings · Drafts · Trash")
                }
                aria-label={t("设置", "Settings")}
                onClick={() => void openSettingsSafe()}
              >
                <Icon name="settings" />
                {updaterAvailable ? (
                  <span
                    className="dock-update-dot"
                    role="status"
                    aria-label={t("发现新版本", "Update available")}
                    title={t("发现新版本", "Update available")}
                  />
                ) : draftList.length > 0 ? (
                  <span
                    className="dock-draft-dot"
                    aria-label={t(`有 ${draftList.length} 条草稿`, `${draftList.length} drafts`)}
                  />
                ) : null}
              </button>
            ) : null}
            {platformCaps.supportsEdgeDock ? (
              <button
                type="button"
                className="icon-btn"
                title={t("收起到右侧", "Collapse to right")}
                aria-label={t("收起到右侧", "Collapse to right")}
                onClick={() => void handleCollapseRight()}
              >
                <CollapseRightGlyph />
              </button>
            ) : null}
          </div>
        ) : null}
      </header>

      {shortcutAlert && !shortcutAlertDismissed ? (
        <div className="shortcut-warn-banner" role="status">
          <span>
            {t(`${shortcutAlert.accelerator} 未能启用，可从托盘菜单选择「新建便签」`, `${shortcutAlert.accelerator} could not be enabled. Use “New note” from the tray menu instead.`)}
          </span>
          <div className="shortcut-warn-actions">
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                setFocusHotkeyRequest((n) => n + 1);
                void openSettingsSafe();
              }}
            >
              {t("去修改", "Fix it")}
            </button>
            <button
              type="button"
              className="link-btn"
              aria-label={t("关闭热键提示", "Dismiss shortcut notice")}
              onClick={() => setShortcutAlertDismissed(true)}
            >
              {t("知道了", "Got it")}
            </button>
          </div>
        </div>
      ) : null}

      {error ? (
        <div className="inline-error" role="alert">
          {error}
          <button type="button" className="link-btn" onClick={() => void refresh()}>
            {t("重试", "Retry")}
          </button>
        </div>
      ) : null}

      {viewMode === "search" ? (
        <section className="search-view" aria-label={t("搜索视图", "Search view")}>
          <div className="search-view-head">
            <strong>{t("搜索", "Search")}</strong>
            <button type="button" className="btn tiny" onClick={() => setViewMode("main")}>
              {t("返回便签", "Back to stickies")}
            </button>
          </div>
          <SearchPanel
            onOpenHit={handleOpenHit}
            showAttachmentFilter={ocrFeatureEnabled || voiceFeatureEnabled}
            memoryEnabled={memoryFeatureEnabled}
          />
        </section>
      ) : (
        <>
          <main
            ref={bodyRef}
            className={dockView === "private" ? "dock-body is-private-body" : "dock-body"}
            onScroll={(event) => {
              scrollPosRef.current = event.currentTarget.scrollTop;
            }}
          >
            <Suspense fallback={null}>
            {dockView === "private" ? (
              <PrivateVaultPanel
                active
                initialView={vaultInitialView}
                hasOrdinaryDraft={vaultHasOrdinaryDraft}
                flushRef={privateFlushRef}
                colors={colorConfig.colors}
                colorDisplay={colorConfig.display}
                voiceEnabled={voiceFeatureEnabled}
              />
            ) : dockView === "drafts" ? (
              <section className="dock-panel-root" aria-label={t("草稿", "Drafts")}>
                <header className="dock-panel-head">
                  <strong>{t(`草稿 · ${draftList.length} 条`, `Drafts · ${draftList.length} items`)}</strong>
                  <button
                    type="button"
                    className="btn tiny"
                    onClick={() => void navigateDockView("schedule")}
                  >
                    {t("返回便签", "Back to stickies")}
                  </button>
                </header>
                {draftList.length === 0 ? (
                  <p className="empty-hint vault-empty">{t("还没有草稿", "No drafts yet")}</p>
                ) : (
                  <ul className="notes-list vault-card-list" aria-label={t("草稿列表", "Draft list")}>
                    {draftList.map((draft) => {
                      const stored = (() => {
                        try {
                          return JSON.parse(draft.contextJson) as { day?: string; color?: string };
                        } catch {
                          return {};
                        }
                      })();
                      const ownerLabel = (() => {
                        if (draft.ownerKey.startsWith("edit:")) {
                          const targetNoteId = draft.ownerKey.slice("edit:".length);
                          const target = notes.find((n) => n.id === targetNoteId);
                          const raw = (target?.body.trim() || target?.title.trim() || "").replace(/\s+/g, " ");
                          if (raw) {
                            const chars = Array.from(raw);
                            const snippet = chars.length > 12 ? `${chars.slice(0, 12).join("")}…` : raw;
                            return t(`修改「${snippet}」`, `Edit “${snippet}”`);
                          }
                          return t("修改已有便签", "Edit existing note");
                        }
                        if (draft.ownerKey.startsWith("new:quick:")) return t("快捷窗新建", "New from quick window");
                        if (draft.ownerKey.startsWith("new:dock:")) return t("主页新建", "New from home");
                        if (draft.ownerKey.startsWith("recovered:")) return t("意外关闭时找回", "Recovered after unexpected close");
                        return t("旧版本留下的草稿", "Draft from an older version");
                      })();
                      const modifiedDay = msToIsoDate(draft.updatedAt);
                      const modifiedStamp = formatStamp(draft.updatedAt, { context: "list" });
                      const targetDayDiffers = Boolean(stored.day && stored.day !== modifiedDay);
                      const timeDisplay = targetDayDiffers
                        ? t(`${formatCalendarDay(stored.day!)}的便签 · ${modifiedStamp} 修改`, `Note for ${formatCalendarDay(stored.day!)} · edited ${modifiedStamp}`)
                        : modifiedStamp;
                      return (
                        <li
                          key={draft.id}
                          className={`a3-card vault-a3-card color-${stored.color || "none"}`}
                        >
                          <div
                            className="dock-entry-meta draft-entry-meta"
                            title={formatDateTime(draft.updatedAt)}
                          >
                            <span className="draft-source-label" title={ownerLabel}>
                              {ownerLabel}
                            </span>
                            <span className="draft-time-group">
                              {stored.color && stored.color !== NONE_COLOR ? (
                                <ColorMark
                                  color={stored.color}
                                  colors={colorConfig.colors}
                                  display={colorConfig.display}
                                />
                              ) : null}
                              <span>{timeDisplay}</span>
                            </span>
                          </div>
                          <LongNoteBody
                            text={draft.body.trim() || t("（图片或空白草稿）", "(Image or empty draft)")}
                            showOpenWindow={false}
                          />
                          <div className="dock-entry-foot">
                            <span />
                            <div className="button-row">
                              <button
                                type="button"
                                className="btn tiny trash-delete-ghost"
                                onClick={async () => {
                                  const opId = newOperationId();
                                  try {
                                    await api.deleteDraft(opId, draft.id, draft.version);
                                    await refreshDrafts();
                                    show(t("已丢弃草稿", "Draft discarded"), {
                                      tone: "success",
                                      durationMs: 5000,
                                      action: undoAction(opId),
                                    });
                                  } catch (err) {
                                    show(t("丢弃草稿失败", "Failed to discard draft"), { tone: "error", detail: errorText(err) });
                                  }
                                }}
                              >
                                {t("丢弃", "Discard")}
                              </button>
                              <button
                                type="button"
                                className="btn tiny trash-restore-btn"
                                onClick={() => void restoreDraft(draft)}
                              >
                                {t("继续编辑", "Continue editing")}
                              </button>
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            ) : dockView === "trash" ? (
              <TrashPanel
                active
                onBack={() => void navigateDockView("schedule")}
                onChanged={() => void refresh(true)}
              />
            ) : dockView === "notes" ? (
              <NotesLibraryView
                colorConfig={colorConfig}
                initialTag={selectedLibraryTag}
                initialSubTab={notesSubTab}
                focusedNoteId={focusedLibraryNoteId}
                refreshKey={notesRefreshKey}
                expandedKeepTint={expandedKeepTint}
                librarySort={librarySort}
                onLibrarySortChange={(next) => void handleLibrarySortChange(next)}
                derivedLinks={derivedLinks}
                topicsNode={
                  topicsAvailable ? (notesSubTab === "topics" ? renderTopicsView() : <></>) : undefined
                }
                onSubTabChange={(next) => {
                  setNotesSubTab(next);
                  if (next === "topics" && topicsAvailable) {
                    void loadClusters();
                  }
                }}
                onOpenNoteWindow={(id, large) => void openStandalone(id, large)}
                onOpenExternalUrl={handleOpenExternalUrl}
                onChanged={() => void refresh(true)}
                onDraftCompleted={(info) => showDraftCompletedToast(info)}
                onUndoableToast={(msg, opId) =>
                  show(msg, { tone: "success", durationMs: 5000, action: undoAction(opId) })
                }
                onToast={(msg, tone = "info", detail) => show(msg, { tone, detail })}
              />
            ) : topicsAvailable && dockView === "topics" ? (
              renderTopicsView()
            ) : (
              renderMainList()
            )}
            </Suspense>
          </main>
          {dockView === "schedule" ? (
            isMobileShell ? (
              scheduleRange === "day" ? (
                <MobileCaptureDock
                  voiceEnabled={voiceFeatureEnabled}
                  onOpenComposer={() => setMobileComposerOpen(true)}
                  onQuickCamera={handleMobileQuickCamera}
                  onVoiceCommitted={handleMobileVoiceCommit}
                  onToast={(msg, tone = "info") => show(msg, { tone })}
                />
              ) : null
            ) : (
              <section className="compose-slot bento-compose-bottom" aria-label={t("随手记", "Quick capture")}>
                <QuickBar
                  key={`${selectedDay}-${composerKey}`}
                  embedded
                  suspended={dockCollapsed}
                  reduceMotion={reduceMotion}
                  defaultDay={selectedDay}
                  colorConfig={colorConfig}
                  restoreRequest={draftRestoreRequest}
                  onRestoreHandled={(token) => {
                    setDraftRestoreRequest((current) => (current?.token === token ? null : current));
                  }}
                  onTaskSaved={() => {
                    setDraftRestoreRequest(null);
                    void refresh(true);
                  }}
                  onSaved={() => {
                    setDraftRestoreRequest(null);
                    void refresh(true);
                  }}
                  cardFeedback={cardFeedback}
                  onDraftChanged={() => void refreshDrafts()}
                  onTextPresenceChange={handleComposerPresence}
                  onDraftStatusChange={handleDraftStatusChange}
                  inputHintEnabled={effectiveInputHintEnabled}
                  ocrEnabled={ocrFeatureEnabled}
                  voiceEnabled={voiceFeatureEnabled}
                  onOpenPrivateCompose={(hasDraft) => openPrivateVault("compose", hasDraft)}
                  onOpenRelated={(record) => {
                    const targetNoteId =
                      record.sourceKind === "note" ? record.sourceId : record.noteId;
                    if (targetNoteId) {
                      void openNoteById(targetNoteId);
                    } else {
                      show(t(`原文：${record.snippet || record.title}`, `Original: ${record.snippet || record.title}`), { tone: "info" });
                    }
                  }}
                  onHidden={() => void handleCollapseRight()}
                />
              </section>
            )
          ) : null}
        </>
      )}

      {focusedItem ? (
        <div className="modal-backdrop" role="presentation" onClick={() => setFocusedItem(null)}>
          <section
            className="modal item-focus"
            role="dialog"
            aria-label={t("定位提醒", "Locate reminder")}
            onClick={(event) => event.stopPropagation()}
          >
            <header className="modal-head">
              <strong>{t("定位提醒", "Locate reminder")}</strong>
              <button type="button" className="btn tiny" onClick={() => setFocusedItem(null)}>
                {t("关闭", "Close")}
              </button>
            </header>
            <p className="focus-title">{focusedItem.title}</p>
            <p className="muted">
              {t("状态：", "Status: ")}{focusedItem.status === "done" ? t("已完成", "Completed") : t("未完成", "Open")}{t(" · 计划日： ", " · Planned day: ")}
              {focusedItem.planDay ?? t("未安排", "Unscheduled")}{t(" · 截止：", " · Due: ")}
              {focusedItem.dueAt !== null
                ? formatDateTime(focusedItem.dueAt)
                : focusedItem.dueDay ?? t("无", "None")}
            </p>
          </section>
        </div>
      ) : null}

      {previewModal ? (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={() => {
            if (
              previewModal.attachmentId &&
              previewModal.openedAt &&
              Date.now() - previewModal.openedAt < 400
            ) {
              openLargeAttachment(previewModal.attachmentId);
              return;
            }
            setPreviewModal(null);
          }}
        >
          <section
            className="modal image-preview-modal is-resizable"
            role="dialog"
            aria-label={t("原图预览", "Original image preview")}
            onClick={(event) => {
              event.stopPropagation();
              if (
                previewModal.attachmentId &&
                previewModal.openedAt &&
                Date.now() - previewModal.openedAt < 400
              ) {
                openLargeAttachment(previewModal.attachmentId);
              }
            }}
          >
            <header className="modal-head">
              <div>
                <strong>{t("截图原图", "Original screenshot")}</strong>
                <span className="muted"> · {previewModal.relPath}</span>
              </div>
              <div className="button-row">
                <button
                  type="button"
                  className="btn tiny"
                  onClick={(event) => {
                    event.stopPropagation();
                    void copyImageDataUrl(previewModal.dataUrl)
                      .then(() => show(t("已复制图片到剪贴板", "Image copied to clipboard"), { tone: "success", durationMs: 2200 }))
                      .catch((err) =>
                        show(t("复制图片失败", "Failed to copy image"), { tone: "error", detail: errorText(err) }),
                      );
                  }}
                >
                  {t("复制图片", "Copy image")}
                </button>
                {previewModal.attachmentId ? (
                  <button
                    type="button"
                    className="btn tiny primary"
                    onClick={(event) => {
                      event.stopPropagation();
                      openLargeAttachment(previewModal.attachmentId!);
                    }}
                  >
                    {t("放大查看", "Enlarge")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn tiny"
                  onClick={(event) => {
                    event.stopPropagation();
                    setPreviewModal(null);
                  }}
                >
                  {t("关闭", "Close")}
                </button>
              </div>
            </header>
            <img
              className="preview-image"
              src={previewModal.dataUrl}
              alt={t("命中截图原图", "Matched original screenshot")}
              title={t("双击在独立大窗口中放大查看", "Double-click to enlarge in a separate large window")}
              onDoubleClick={() => {
                if (previewModal.attachmentId) openLargeAttachment(previewModal.attachmentId);
              }}
            />
          </section>
        </div>
      ) : null}

      {deleteSeriesConfirm ? (
        <div
          className="modal-backdrop"
          onClick={() => setDeleteSeriesConfirm(null)}
        >
          <section
            className="modal compact-confirm-modal"
            role="alertdialog"
            aria-modal="true"
            aria-label={t("确认删除整个重复系列", "Confirm deleting entire recurring series")}
            onClick={(event) => event.stopPropagation()}
          >
            <header className="modal-head">
              <strong>{t("删除整个重复系列", "Delete entire recurring series")}</strong>
            </header>
            <p className="muted">
              {t("将把「", "“")}{deleteSeriesConfirm.item.title}{t("」的 ", "” has ")}
              <strong>{deleteSeriesConfirm.preview.activeCount}</strong>{t(" 条进行中项与 ", " active items and ")}
              <strong>{deleteSeriesConfirm.preview.historyCount}</strong>{t(" 条历史完成记录一并移入回收站，并停止生成后续提醒。", " completed history records. All will be moved to Trash, and future reminders will stop.")}
            </p>
            <div className="button-row" style={{ justifyContent: "flex-end", marginTop: 12 }}>
              <button
                type="button"
                className="btn tiny"
                onClick={() => setDeleteSeriesConfirm(null)}
              >
                {t("取消", "Cancel")}
              </button>
              <button
                type="button"
                className="btn tiny danger"
                onClick={() => void handleConfirmDeleteSeries()}
              >
                {t("确认删除系列", "Delete series")}
              </button>
            </div>
          </section>
        </div>
      ) : null}

      {mobileOpenNoteId ? (
        <div
          className="ohos-note-sheet-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t("便签与笔记详情", "Note details")}
        >
          <Suspense fallback={null}>
            <NoteCard
            key={mobileOpenNoteId}
            noteId={mobileOpenNoteId}
            standalone
            embedded
            expandedKeepTint={expandedKeepTint}
            reduceMotion={reduceMotion}
            colorConfig={colorConfig}
            onClose={() => {
              setMobileOpenNoteId(null);
              void refresh(true);
              setNotesRefreshKey((k) => k + 1);
            }}
            onDeleted={() => {
              setMobileOpenNoteId(null);
              void refresh(true);
              setNotesRefreshKey((k) => k + 1);
            }}
            onSwitchedNote={(nextId) => setMobileOpenNoteId(nextId)}
          />
          </Suspense>
        </div>
      ) : null}

      {isMobileShell && mobileComposerOpen ? (
        <div
          className="mobile-sheet-backdrop"
          role="presentation"
          onClick={() => setMobileComposerOpen(false)}
        >
          <section
            className="mobile-sheet-panel mobile-composer-sheet"
            role="dialog"
            aria-modal="true"
            aria-label={t("新建便签", "New note")}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="mobile-sheet-handle" aria-hidden="true" />
            <div className="mobile-sheet-head">
              <h3 className="mobile-sheet-title">{t(`记一条 · ${formatCalendarDay(selectedDay)}`, `Jot a note · ${formatCalendarDay(selectedDay)}`)}</h3>
              <button
                type="button"
                className="mobile-sheet-close"
                onClick={() => setMobileComposerOpen(false)}
              >
                {t("收起", "Collapse")}
              </button>
            </div>
            <QuickBar
              key={`mobile-${selectedDay}-${composerKey}`}
              embedded
              suspended={false}
              reduceMotion={reduceMotion}
              defaultDay={selectedDay}
              colorConfig={colorConfig}
              restoreRequest={draftRestoreRequest}
              onRestoreHandled={(token) => {
                setDraftRestoreRequest((current) => (current?.token === token ? null : current));
              }}
              onTaskSaved={() => {
                setDraftRestoreRequest(null);
                setMobileComposerOpen(false);
                void refresh(true);
              }}
              onSaved={() => {
                setDraftRestoreRequest(null);
                setMobileComposerOpen(false);
                void refresh(true);
              }}
              cardFeedback={cardFeedback}
              onDraftChanged={() => void refreshDrafts()}
              onTextPresenceChange={handleComposerPresence}
              onDraftStatusChange={handleDraftStatusChange}
              inputHintEnabled={effectiveInputHintEnabled}
              ocrEnabled={ocrFeatureEnabled}
              voiceEnabled={voiceFeatureEnabled}
              onOpenPrivateCompose={(hasDraft) => {
                setMobileComposerOpen(false);
                openPrivateVault("compose", hasDraft);
              }}
              onOpenRelated={(record) => {
                setMobileComposerOpen(false);
                const targetNoteId =
                  record.sourceKind === "note" ? record.sourceId : record.noteId;
                if (targetNoteId) {
                  void openNoteById(targetNoteId);
                } else {
                  show(t(`原文：${record.snippet || record.title}`, `Original: ${record.snippet || record.title}`), { tone: "info" });
                }
              }}
              onHidden={() => setMobileComposerOpen(false)}
            />
          </section>
        </div>
      ) : null}

      {isMobileShell && mobileActionNote ? (
        <div
          className="mobile-sheet-backdrop"
          role="presentation"
          onClick={() => setMobileActionNote(null)}
        >
          <section
            className="mobile-sheet-panel"
            role="dialog"
            aria-modal="true"
            aria-label={t("便签操作", "Note actions")}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="mobile-sheet-handle" aria-hidden="true" />
            <div className="mobile-sheet-head">
              <h3 className="mobile-sheet-title">
                {mobileActionNote.title.trim() ||
                  mobileActionNote.body.trim().split(/\r?\n/)[0]?.slice(0, 24) ||
                  t("便签操作", "Note actions")}
              </h3>
              <button
                type="button"
                className="mobile-sheet-close"
                onClick={() => setMobileActionNote(null)}
              >
                {t("关闭", "Close")}
              </button>
            </div>
            <div className="mobile-action-grid">
              <button
                type="button"
                className="mobile-action-tile"
                onClick={() => {
                  const target = mobileActionNote;
                  setMobileActionNote(null);
                  void openStandalone(target.id);
                }}
              >
                <span>✏️</span>
                <span>{t("全屏编辑", "Full-screen edit")}</span>
              </button>
              <button
                type="button"
                className="mobile-action-tile"
                onClick={() => {
                  const target = mobileActionNote;
                  setMobileActionNote(null);
                  setTagEditingNoteId((cur) => (cur === target.id ? null : target.id));
                  if (typeof api.listTags === "function") {
                    api
                      .listTags()
                      .then((list) => {
                        if (Array.isArray(list)) setCardTagSuggestions(list);
                      })
                      .catch(() => undefined);
                  }
                }}
              >
                <span>#</span>
                <span>{t("管理标签", "Manage tags")}</span>
              </button>
              <button
                type="button"
                className="mobile-action-tile"
                onClick={async () => {
                  const target = mobileActionNote;
                  setMobileActionNote(null);
                  const opId = newOperationId();
                  try {
                    await api.updateNote(opId, target.id, target.version, {
                      pinnedToLibrary: true,
                    });
                    await refresh(true);
                    setNotesRefreshKey((k) => k + 1);
                    show(t("已转为笔记（可在「笔记」页查看）", "Converted to note (view it on the Notes page)"), {
                      tone: "success",
                      durationMs: 4500,
                      action: undoAction(opId),
                    });
                  } catch (err) {
                    show(t("转为笔记失败", "Failed to convert to note"), { tone: "error", detail: errorText(err) });
                  }
                }}
              >
                <span>📖</span>
                <span>{t("转为笔记", "Convert to note")}</span>
              </button>
              <button
                type="button"
                className="mobile-action-tile"
                onClick={async () => {
                  const target = mobileActionNote;
                  setMobileActionNote(null);
                  const { nextText, changed } = convertAllNonEmptyToChecklist(target.body);
                  if (!changed) {
                    show(t("当前内容已是清单或为空", "Content is already a checklist or empty"), { tone: "info" });
                    return;
                  }
                  const opId = newOperationId();
                  try {
                    await api.updateNote(opId, target.id, target.version, { body: nextText });
                    await refresh(true);
                    show(t("已转为清单", "Converted to checklist"), {
                      tone: "success",
                      durationMs: 4500,
                      action: undoAction(opId),
                    });
                  } catch (err) {
                    show(t("转为清单失败", "Failed to convert to checklist"), { tone: "error", detail: errorText(err) });
                  }
                }}
              >
                <span>☑</span>
                <span>{t("转为清单", "Convert to checklist")}</span>
              </button>
            </div>
            <div className="mobile-action-list">
              <button
                type="button"
                className="mobile-action-row danger"
                onClick={() => {
                  const target = mobileActionNote;
                  setMobileActionNote(null);
                  void handleDeleteNote(target);
                }}
              >
                <span>{t("移入回收站", "Move to Trash")}</span>
                <span aria-hidden="true">🗑</span>
              </button>
            </div>
          </section>
        </div>
      ) : null}

      {settingsOpen ? (
        <Suspense fallback={null}>
          <SettingsDrawer
            open={settingsOpen}
            suspended={dockCollapsed}
            settings={settingsEntries}
            draftCount={draftList.length}
            focusHotkeyRequest={focusHotkeyRequest}
            onShortcutChanged={(next) => {
              if (!next.registered && next.error) {
                setShortcutAlert(next);
                setShortcutAlertDismissed(false);
              } else {
                setShortcutAlert(null);
              }
            }}
            onClose={() => {
              setSettingsOpen(false);
              void refreshSettings();
            }}
            onSettingsChanged={(entries) => {
              setSettingsEntries(entries);
              setColorConfig(parseColorConfig(entries));
              onSettingsChanged?.(entries);
              void refresh(true);
            }}
            onPacksChanged={(next) => {
              setOfflinePacks(next);
              void refreshMemoryStatus();
            }}
            onOpenDrafts={() => {
              setSettingsOpen(false);
              void openDrafts();
            }}
            onOpenTrash={() => {
              setSettingsOpen(false);
              void navigateDockView("trash");
            }}
          />
        </Suspense>
      ) : null}

      {celebration && allTasksDone && !reduceMotion && !dockCollapsed ? (
        <CompletionConfetti key={celebration.key} />
      ) : null}

      {toast && !toastConsumed && !dockCollapsed ? (
        <div className="toast-wrap dock-toast">
          <ToastBanner toast={toast} onDismiss={dismiss} />
        </div>
      ) : null}
      </div>
      </div>
    </>
  );
}

export default MainDock;
