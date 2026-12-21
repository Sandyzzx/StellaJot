import { Icon, exportMessage } from "../components/Tools";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { PrepCard } from "../components/AgentParts";
import { InlineNoteEditor } from "../components/InlineNoteEditor";
import { SearchPanel } from "../components/SearchPanel";
import { ToastBanner } from "../components/ToastBanner";
import { TrashModal } from "../components/TrashModal";
import { hideActiveTooltip } from "../components/Tooltip";
import { useToast } from "../hooks/useToast";
import { api, events, IpcError } from "../ipc/client";
import {
  newOperationId,
  type AiMode,
  type AttachmentPreview,
  type Draft,
  type DueReminder,
  type Item,
  type Note,
  type PrepResult,
  type RecallEntry,
  type ReminderView,
  type SearchHit,
  type SettingEntry,
  type TodayItem,
  type TodayView,
} from "../ipc/types";
import { copyText, newRequestId } from "../lib/agent";
import { errorText, isIpcCode, undoOperation } from "../lib/errors";
import {
  addDays,
  formatDateTime,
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
  colorName,
  firstLine,
  parseColorConfig,
  resolveColorDef,
  sortNotesForDisplay,
  type ColorConfig,
  type ColorDef,
} from "../lib/colors";
import { beginDockDefer, type DockDeferHandle } from "../lib/dock";
import { QuickBar } from "./QuickBar";
import { SettingsDrawer } from "./SettingsDrawer";
import { ReminderPicker } from "../components/ReminderPicker";

export interface MainDockProps {
  aiMode?: AiMode;
  reduceMotion?: boolean;
  orbitSeconds?: number;
  initialDay?: string;
  onAiModeChanged?: (mode: AiMode) => void;
  onSettingsChanged?: (entries: SettingEntry[]) => void;
}

type ViewMode = "main" | "search";

const MODE_LABEL: Record<AiMode, string> = {
  smart: "智能模式",
  ondemand: "按需模式",
  local: "纯本地模式",
};

/** 合并到期提醒：同一事项只保留最新一条，多条提醒合并到同一横幅（不连续弹窗）。 */
export function mergeDueReminders(
  previous: DueReminder[],
  incoming: DueReminder[],
): DueReminder[] {
  if (!incoming || incoming.length === 0) return previous;
  const map = new Map<string, DueReminder>();
  for (const reminder of previous) map.set(reminder.item.id, reminder);
  for (const reminder of incoming) map.set(reminder.item.id, reminder);
  return Array.from(map.values());
}

/** 去标题后的卡片显示文本：取正文首个非空行；旧数据仍已在迁移时并入正文。 */
function noteDisplayTitle(note: Note): string {
  return firstLine(note.body) || (note.coverId ? "图片便签" : "空白便签");
}

// 只在卡片靠近可视区时读取原图，避免整天的图片同时进入 WebView。
function NoteCover({ id, onOpen }: { id: string; onOpen: (preview: AttachmentPreview) => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const [preview, setPreview] = useState<AttachmentPreview | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    const load = () => {
      void api.readAttachmentPreview(id).then(
        (value) => { if (live) setPreview(value); },
        () => { if (live) setFailed(true); },
      );
    };
    const observer = typeof IntersectionObserver === "undefined" ? null :
      new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer?.disconnect();
          load();
        }
      }, { rootMargin: "120px" });
    if (observer && button.current) observer.observe(button.current);
    else load();
    return () => { live = false; observer?.disconnect(); };
  }, [id]);
  return (
    <button ref={button} className="note-cover" type="button" disabled={!preview}
      aria-label="查看便签原图" onClick={() => preview && onOpen(preview)}>
      {preview ? <img alt="便签图片" src={preview.dataUrl} /> : failed ? "图片暂不可用" : "图片加载中…"}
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
  return `${date.getMonth() + 1}月${date.getDate()}日 ${weekdayLabel(day)}`;
}

function carryoverText(entry: TodayItem, variant: string): string | null {
  const shouldShow = entry.isCarryover || entry.overdueDays > 0 || variant === "past";
  if (!shouldShow) return null;
  const day = entry.originalPlanDay ?? entry.item.planDay ?? "—";
  return `原计划 ${day} · 逾期 ${Math.max(0, entry.overdueDays)} 天`;
}

function itemMeta(entry: TodayItem, variant: string): string {
  const item = entry.item;
  const parts: string[] = [];
  if (item.kind === "event") {
    const start = formatTime(item.startsAt);
    const end = item.endsAt ? `–${formatTime(item.endsAt)}` : "";
    if (start) parts.push(`固定事件 ${start}${end}`);
  }
  if (variant === "due" || item.dueAt || item.dueDay) {
    if (item.dueAt !== null) parts.push(`截止 ${formatDateTime(item.dueAt)}`);
    else if (item.dueDay) parts.push(`截止 ${item.dueDay}`);
  }
  if (variant === "prep" && item.dueDay && item.dueAt === null) {
    parts.push(`提前准备 · 截止 ${item.dueDay}`);
  }
  if (item.planDay && (variant === "planned" || variant === "today")) {
    parts.push(`计划 ${item.planDay}`);
  }
  if (item.remindAt !== null) parts.push(`提醒 ${formatDateTime(item.remindAt)}`);
  if (item.status === "done" && item.completedAt !== null) {
    parts.push(`完成于 ${formatDateTime(item.completedAt)}`);
  }
  return parts.join(" · ");
}

function SearchGlyph() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <circle cx="9" cy="9" r="5.2" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="m13 13 3.6 3.6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function SettingsGlyph() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <path d="M4 6.2h12M4 10h12M4 13.8h12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="7.4" cy="6.2" r="1.6" fill="var(--bg-panel)" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="12.8" cy="10" r="1.6" fill="var(--bg-panel)" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="8.4" cy="13.8" r="1.6" fill="var(--bg-panel)" stroke="currentColor" strokeWidth="1.4" />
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
      <span className="color-tag mono" title={def.name} tabIndex={0} aria-label={`标签 #${def.name}`}>
        #{def.name}
      </span>
    );
  }
  return (
    <span
      className="color-dot-wrap"
      role="img"
      tabIndex={0}
      aria-label={`颜色 ${def.name}`}
      title={def.name}
    >
      <span className="color-dot" style={{ background: def.hex }} aria-hidden="true" />
    </span>
  );
}

interface TodayGroupProps {
  title: string;
  items: TodayItem[];
  variant: string;
  collapsible?: boolean;
  deferOpenId: string | null;
  deferDay: string;
  busyId: string | null;
  onComplete: (entry: TodayItem) => void;
  onDeferClick: (item: Item) => void;
  onDeferDayChange: (value: string) => void;
  onConfirmDefer: (item: Item) => void;
  onCancelDefer: () => void;
  onDelete: (item: Item) => void;
  aiMode: AiMode;
  prepBusyId: string | null;
  onPrep: (item: Item) => void;
  renderPrep: (item: Item) => ReactNode;
  reminderOpenId?: string | null;
  onReminderClick?: (item: Item) => void;
  renderReminder?: (item: Item) => ReactNode;
}

function TodayGroup({
  title,
  items,
  variant,
  collapsible = false,
  deferOpenId,
  deferDay,
  busyId,
  onComplete,
  onDeferClick,
  onDeferDayChange,
  onConfirmDefer,
  onCancelDefer,
  onDelete,
  aiMode,
  prepBusyId,
  onPrep,
  renderPrep,
  reminderOpenId = null,
  onReminderClick,
  renderReminder,
}: TodayGroupProps) {
  if (items.length === 0) return null;
  const list = (
    <ul className="item-list">
      {items.map((entry) => {
        const item = entry.item;
        const done = item.status === "done" || variant === "completed";
        const carry = carryoverText(entry, variant);
        const meta = itemMeta(entry, variant);
        const busy = busyId === item.id;
        return (
          <li
            key={item.id}
            className={`today-item ${entry.isCarryover ? "is-carryover" : ""} ${done ? "is-done" : ""}`}
            data-carryover={entry.isCarryover || entry.overdueDays > 0 ? "true" : "false"}
          >
            <div className="item-row">
              <input
                type="checkbox"
                className="item-check"
                aria-label={`完成 ${item.title}`}
                checked={done}
                disabled={done || busy}
                onChange={() => onComplete(entry)}
              />
              <div className="item-main">
                <span className="item-title">{item.title}</span>
                <span className="item-meta">
                  {carry ? <span className="carryover-meta">{carry}</span> : null}
                  {carry && meta ? " · " : ""}
                  {variant === "completed" ? meta : meta.replace(/ · 提醒 [^·]+/, "")}
                </span>
                {!done && variant !== "completed" && item.kind === "todo" && onReminderClick ? (
                  <button
                    type="button"
                    className={`reminder-edit-btn ${item.remindAt !== null ? "is-set" : ""}`}
                    aria-label={`修改提醒 ${item.title}`}
                    aria-expanded={reminderOpenId === item.id}
                    title={item.remindAt ? `下一次提醒 ${formatDateTime(item.remindAt)}` : "设置下一次提醒"}
                    disabled={busy}
                    onClick={() => onReminderClick(item)}
                  >
                    <span aria-hidden="true">🔔</span>
                    {item.remindAt !== null ? formatDateTime(item.remindAt) : "添加提醒"}
                  </button>
                ) : null}
              </div>
              {!done && variant !== "completed" ? (
                <div className="item-actions">
                  {aiMode !== "local" && item.kind === "todo" ? (
                    <button
                      type="button"
                      className="btn tiny ai-btn"
                      aria-label={`帮我准备 ${item.title}`}
                      disabled={busy || prepBusyId === item.id}
                      onClick={() => onPrep(item)}
                    >
                      {prepBusyId === item.id ? "准备中…" : "✦ 帮我准备"}
                    </button>
                  ) : null}
                  {item.kind === "todo" ? (
                    <button
                      type="button"
                      className="btn tiny"
                      aria-label={`改期 ${item.title}`}
                      disabled={busy}
                      onClick={() => onDeferClick(item)}
                    >
                      改期
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn tiny danger"
                    aria-label={`删除 ${item.title}`}
                    disabled={busy}
                    onClick={() => onDelete(item)}
                  >
                    删除
                  </button>
                </div>
              ) : null}
            </div>
            {renderPrep(item)}
            {reminderOpenId === item.id && renderReminder ? (
              <div className="item-reminder-editor">{renderReminder(item)}</div>
            ) : null}
            {deferOpenId === item.id ? (
              <div className="defer-editor">
                <p className="defer-hint">仅调整计划日，不改变截止时间</p>
                <div className="defer-controls">
                  <input
                    type="date"
                    aria-label="新的计划日"
                    value={deferDay}
                    onChange={(event) => onDeferDayChange(event.target.value)}
                  />
                  <button
                    type="button"
                    className="btn tiny primary"
                    disabled={busy || !deferDay}
                    onClick={() => onConfirmDefer(item)}
                  >
                    确认改期
                  </button>
                  <button type="button" className="btn tiny" onClick={onCancelDefer}>
                    取消
                  </button>
                </div>
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );

  if (collapsible) {
    return (
      <details className="today-group is-completed" aria-label={title}>
        <summary>
          {title} <span className="count">{items.length}</span>
        </summary>
        {list}
      </details>
    );
  }

  return (
    <section className="today-group" aria-label={title}>
      <header className="group-head">
        <h3>
          {title} <span className="count">{items.length}</span>
        </h3>
      </header>
      {list}
    </section>
  );
}

export function MainDock({
  aiMode = "local",
  reduceMotion = false,
  orbitSeconds = 6,
  initialDay,
  onAiModeChanged,
  onSettingsChanged,
}: MainDockProps) {
  const [today, setToday] = useState(() => todayIso());
  const [selectedDay, setSelectedDay] = useState(() => initialDay ?? todayIso());
  const [viewMode, setViewMode] = useState<ViewMode>("main");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [draftsOpen, setDraftsOpen] = useState(false);
  const [draftList, setDraftList] = useState<Draft[]>([]);
  const [trashOpen, setTrashOpen] = useState(false);
  const [dockCollapsed, setDockCollapsed] = useState(false);
  const [settingsEntries, setSettingsEntries] = useState<SettingEntry[]>([]);
  const [colorConfig, setColorConfig] = useState<ColorConfig>(() => parseColorConfig([]));
  const [showLegacyResident, setShowLegacyResident] = useState(false);
  const [completedOpen, setCompletedOpen] = useState(false);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editingSnapshot, setEditingSnapshot] = useState<Note | null>(null);
  const [editingCursor, setEditingCursor] = useState<number | null>(null);
  const [composerKey, setComposerKey] = useState(0);
  const [moreMenuId, setMoreMenuId] = useState<string | null>(null);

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
  const composerAiRef = useRef(false);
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
  const [previewModal, setPreviewModal] = useState<AttachmentPreview | null>(null);
  const [deferOpenId, setDeferOpenId] = useState<string | null>(null);
  const [deferDay, setDeferDay] = useState(() => addDays(todayIso(), 1));
  const [busyId, setBusyId] = useState<string | null>(null);
  const [prepByItem, setPrepByItem] = useState<Record<string, PrepResult>>({});
  const [prepBusyId, setPrepBusyId] = useState<string | null>(null);
  const [prepCollapsed, setPrepCollapsed] = useState<Record<string, boolean>>({});
  const [copiedPrepId, setCopiedPrepId] = useState<string | null>(null);
  const [reminders, setReminders] = useState<ReminderView[]>([]);
  const [unhandledOpen, setUnhandledOpen] = useState(false);
  const [reminderEditId, setReminderEditId] = useState<string | null>(null);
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
  const [backgroundPrepEnabled, setBackgroundPrepEnabled] = useState(false);
  const autoPrepAttemptedRef = useRef<Set<string>>(new Set());
  const { toast, show, dismiss } = useToast(5000);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // 同步原生右侧缩边状态与 `dock:collapsed` 事件；缩边时页面背景透明露出拉手。
  useEffect(() => {
    let alive = true;
    void api
      .getDockCollapsed()
      .then((collapsed) => {
        if (alive && typeof collapsed === "boolean") setDockCollapsed(collapsed);
      })
      .catch(() => undefined);
    let unlisten: (() => void) | null = null;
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
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [rememberFocus]);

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
    setCompletedOpen(false);
    setMoreMenuId(null);
    setEditingNoteId(null);
    setEditingSnapshot(null);
    setEditingCursor(null);
  }, [selectedDay]);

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
      if (aliveRef.current) show("收起到右侧失败", { tone: "error", detail: errorText(err) });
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
      if (aliveRef.current) show("收起到右侧失败", { tone: "error", detail: errorText(err) });
    }
  }, [flushComposers, rememberFocus, show]);

  const handleExpandRight = useCallback(async () => {
    try {
      await api.dockExpandRight();
      if (aliveRef.current) setDockCollapsed(false);
    } catch (err) {
      if (aliveRef.current) show("展开主面板失败", { tone: "error", detail: errorText(err) });
    }
  }, [show]);

  const handleComposerPresence = useCallback((hasText: boolean, aiActive: boolean) => {
    composerHasTextRef.current = hasText;
    composerAiRef.current = aiActive;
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

  // 拉手手势：只接受从拉手开始的主键按压；松开/取消/失焦/丢失捕获/视图切换都结束并释放保护。
  const cancelHandleDrag = useCallback((suppressClickAfter = false) => {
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
    drag.current = {
      pointerId: event.pointerId,
      gestureId: defer.token,
      startScreenY: event.screenY,
      lastScreenY: event.screenY,
      offset: event.clientY,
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
    state.lastScreenY = event.screenY;
    if (!state.moved) {
      if (Math.abs(event.screenY - state.startScreenY) < 5) return;
      state.moved = true;
      suppressClick.current = true;
    }
    try {
      void Promise.resolve(
        api.dockMoveHandle(state.offset, false, event.screenY, state.gestureId),
      ).catch(() => undefined);
    } catch {
      // 忽略
    }
  };

  const onHandlePointerUp = (event: ReactPointerEvent<HTMLButtonElement>) => {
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
        api.dockMoveHandle(state.offset, true, finalY, state.gestureId),
      ).catch((err) => show("位置保存失败", { tone: "error", detail: errorText(err) }));
    } catch (err) {
      show("位置保存失败", { tone: "error", detail: errorText(err) });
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
    setUnhandledOpen(false);
    setDraftsOpen(false);
    setTrashOpen(false);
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
      if (dockCollapsed || settingsOpen || draftsOpen || trashOpen || previewModal || focusedItem) return;
      if (editingNoteId) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input,textarea,select,[contenteditable='true']")) return;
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
    handleCollapseRight,
  ]);

  // 卡片操作反馈：正文为空时由输入框右侧承接，正文已有内容时留在来源处。
  useLayoutEffect(() => {
    if (!toast) {
      setToastConsumedId(null);
      return;
    }
    const undoable = toast.tone === "success" && toast.action?.label === "撤销";
    if (viewMode === "main" && undoable && !composerHasTextRef.current && !composerAiRef.current) {
      setToastConsumedId(toast.id);
    } else {
      setToastConsumedId(null);
    }
  }, [toast, viewMode]);

  const requestSeq = useRef(0);
  const exporting = useRef(false);

  const exportDay = useCallback(async () => {
    if (exporting.current) return;
    exporting.current = true;
    try {
      if (selectedDay === todayIso()) {
        show(await exportMessage(), { tone: "success", durationMs: 9000 });
      } else {
        const { path, count, skipped } = await api.exportDay(selectedDay);
        show(
          `已导出 ${selectedDay} 共 ${count} 条${skipped ? `，跳过 ${skipped} 条仅本地记录` : ""} · ${path}`,
          { tone: "success", durationMs: 9000 },
        );
      }
    } catch (e) {
      show("导出失败", { tone: "error", detail: errorText(e) });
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
      const entry = entries.find((item) => item.key === "ai.auto_scope.background_prep");
      let enabled = false;
      if (entry) {
        try {
          enabled = JSON.parse(entry.valueJson) === true;
        } catch {
          enabled = false;
        }
      }
      setBackgroundPrepEnabled(enabled);
    } catch {
      // 设置读取失败保持当前显示
    }
  }, []);

  const refreshDrafts = useCallback(async () => {
    try {
      const list = await api.listDrafts();
      if (aliveRef.current && Array.isArray(list)) setDraftList(list);
    } catch {
      // 无草稿命令/无草稿时保持空列表
    }
  }, []);

  const refresh = useCallback(
    async (silent = false) => {
      const seq = ++requestSeq.current;
      void refreshSettings();
      void refreshDrafts();
      try {
        const [noteList, itemList, view, exactDay] = await Promise.all([
          api.listNotes(500, 0, true),
          loadScheduleItems(),
          api.todayView(),
          api.listDayNotes(selectedDay).catch(() => null),
        ]);
        if (!aliveRef.current || seq !== requestSeq.current) return;
        setNotes(exactDay ? [...exactDay, ...noteList.filter((n) => n.day !== selectedDay)] : noteList);
        setItems(itemList);
        setTodayView(view);
        setToday(todayIso());
        setError(null);
      } catch (err) {
        if (!aliveRef.current) return;
        if (!silent) setError(`加载主面板失败：${errorText(err)}`);
      } finally {
        if (aliveRef.current) setLoading(false);
      }
    },
    [refreshDrafts, refreshSettings, selectedDay],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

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

  // 纯本地模式：隐藏并清空全部准备建议卡与入口（工作界面零 AI 元素）。
  useEffect(() => {
    if (aiMode === "local") {
      setPrepByItem({});
      setPrepCollapsed({});
      setCopiedPrepId(null);
      setPrepBusyId(null);
      autoPrepAttemptedRef.current.clear();
    }
  }, [aiMode]);

  useEffect(() => {
    const unlisteners: Array<() => void> = [];
    let alive = true;
    const handleEvent = () => {
      if (alive) void refresh(true);
    };
    const bind = async () => {
      try {
        const bindings = await Promise.all([
          events.onNoteChanged(handleEvent),
          events.onItemChanged(handleEvent),
          events.onOcrDone(handleEvent),
          events.onProposalChanged(handleEvent),
          events.onPolicyChanged(handleEvent),
        ]);
        if (!alive) {
          for (const unlisten of bindings) unlisten();
          return;
        }
        unlisteners.push(...bindings);
      } catch {
        // 浏览器预览/测试环境无事件总线时忽略
      }
    };
    void bind();
    const onVisibility = () => {
      if (document.visibilityState === "visible" && alive) void refresh(true);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", onVisibility);
      for (const unlisten of unlisteners) unlisten();
    };
  }, [refresh]);

  const week = useMemo(() => weekDays(selectedDay), [selectedDay]);
  const markedDays = useMemo(() => {
    const set = new Set<string>();
    for (const note of notes) {
      if (note.day) set.add(note.day);
    }
    for (const item of items) {
      if (item.planDay) set.add(item.planDay);
      if (item.dueDay) set.add(item.dueDay);
      if (item.originalDay) set.add(item.originalDay);
      if (item.startsAt !== null) set.add(msToIsoDate(item.startsAt));
    }
    return set;
  }, [items, notes]);

  const notesForDay = useMemo(
    () => notes.filter((note) => note.day === selectedDay && note.deletedAt == null),
    [notes, selectedDay],
  );
  const legacyNotes = useMemo(
    () => notes.filter((note) => note.legacyResident && note.deletedAt == null),
    [notes],
  );
  const legacyUnknown = useMemo(
    () => legacyNotes.filter((note) => !note.day),
    [legacyNotes],
  );
  const legacyGrouped = useMemo(() => {
    const map = new Map<string, Note[]>();
    for (const note of legacyNotes) {
      const key = note.day ?? "";
      const list = map.get(key) ?? [];
      list.push(note);
      map.set(key, list);
    }
    return Array.from(map.entries()).sort((a, b) => (b[0] || "").localeCompare(a[0] || ""));
  }, [legacyNotes]);

  const dayHistoryItems = useMemo(
    () =>
      items.filter(
        (item) =>
          item.deletedAt == null &&
          (item.planDay === selectedDay ||
            item.dueDay === selectedDay ||
            (item.startsAt !== null && msToIsoDate(item.startsAt) === selectedDay) ||
            (item.completedAt !== null && msToIsoDate(item.completedAt) === selectedDay)),
      ),
    [items, selectedDay],
  );

  const scheduled = selectedDay === today && todayView
    ? [...todayView.events, ...todayView.dueToday, ...todayView.planned, ...todayView.completedToday].map((x) => x.item)
    : dayHistoryItems;
  const tasks = useMemo(
    () => [...new Map(scheduled.map((item) => [item.id, item])).values()],
    [scheduled],
  );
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
  const completedCount = completedNotes.length + completedTasks.length;
  const totalCount = notesForDay.length + tasks.length;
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
      label: "撤销",
      onClick: async () => {
        try {
          await undoOperation(operationId);
          dismiss();
          await refresh(true);
          onSuccess?.();
        } catch (err) {
          dismiss();
          if (isIpcCode(err, "UNDO_CONFLICT")) {
            show("撤销冲突：条目已被后续修改，请重新查看当前内容", {
              tone: "error",
              detail: errorText(err),
            });
            await refresh(true);
          } else {
            show("撤销失败", { tone: "error", detail: errorText(err) });
          }
        }
      },
    }),
    [dismiss, refresh, show],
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

  const handleCompleteNote = async (note: Note, done: boolean) => {
    if (busyId) return;
    setBusyId(note.id);
    try {
      const opId = newOperationId();
      await api.updateNote(opId, note.id, note.version, { done });
      await refresh(true);
      show(done ? "已完成" : "已重新打开", {
        tone: "success",
        durationMs: 5000,
        action: undoAction(opId),
      });
    } catch (err) {
      if (err instanceof IpcError && err.code === "VERSION_CONFLICT") {
        show("更新失败：便签已被修改", { tone: "error", detail: errorText(err) });
        await refresh(true);
      } else {
        show("更新失败", { tone: "error", detail: errorText(err) });
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteNote = async (note: Note) => {
    if (busyId) return;
    setBusyId(note.id);
    setMoreMenuId(null);
    try {
      const opId = newOperationId();
      await api.deleteNote(opId, note.id, note.version);
      if (editingNoteId === note.id) closeEditor();
      await refresh(true);
      show("已移入回收站", {
        tone: "success",
        durationMs: 5000,
        action: undoAction(opId, () => {
          if (editingNoteId === note.id) closeEditor();
        }),
      });
    } catch (err) {
      show("删除失败", { tone: "error", detail: errorText(err) });
      if (isIpcCode(err, "VERSION_CONFLICT") || isIpcCode(err, "NOT_FOUND")) await refresh(true);
    } finally {
      setBusyId(null);
    }
  };

  const handleComplete = async (entry: TodayItem) => {
    const item = entry.item;
    if (busyId) return;
    setBusyId(item.id);
    try {
      const opId = newOperationId();
      await api.completeItem(opId, item.id, item.version);
      await refresh(true);
      show("已完成", { tone: "success", durationMs: 5000, action: undoAction(opId) });
    } catch (err) {
      if (err instanceof IpcError && err.code === "VERSION_CONFLICT") {
        show("完成失败：条目已被修改", { tone: "error", detail: errorText(err) });
        await refresh(true);
      } else {
        show("完成失败", { tone: "error", detail: errorText(err) });
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleReopenTask = async (item: Item) => {
    if (busyId) return;
    setBusyId(item.id);
    try {
      const opId = newOperationId();
      await api.updateItem(opId, item.id, item.version, { status: "open" });
      await refresh(true);
      show("已重新打开", { tone: "success", durationMs: 5000, action: undoAction(opId) });
    } catch (err) {
      show("重新打开失败", { tone: "error", detail: errorText(err) });
      if (isIpcCode(err, "VERSION_CONFLICT")) await refresh(true);
    } finally {
      setBusyId(null);
    }
  };

  const handleDeferClick = (item: Item) => {
    setDeferOpenId(item.id);
    setDeferDay(addDays(item.planDay ?? today, 1));
  };

  const handleConfirmDefer = async (item: Item) => {
    if (!deferDay || busyId) return;
    setBusyId(item.id);
    try {
      const opId = newOperationId();
      await api.deferItem(opId, item.id, item.version, deferDay);
      setDeferOpenId(null);
      await refresh(true);
      show("已改期（仅调整计划日，不改变截止时间）", {
        tone: "success",
        action: undoAction(opId),
      });
    } catch (err) {
      show("改期失败", { tone: "error", detail: errorText(err) });
      if (isIpcCode(err, "VERSION_CONFLICT")) await refresh(true);
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteItem = async (item: Item) => {
    if (busyId) return;
    setBusyId(item.id);
    try {
      const opId = newOperationId();
      await api.deleteItem(opId, item.id, item.version);
      await refresh(true);
      show("已移入回收站", { tone: "success", action: undoAction(opId) });
    } catch (err) {
      show("删除失败", { tone: "error", detail: errorText(err) });
      if (isIpcCode(err, "VERSION_CONFLICT")) await refresh(true);
    } finally {
      setBusyId(null);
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
    try {
      const opId = newOperationId();
      await api.completeItem(opId, item.id, item.version);
      await api.reminderResolve(reminder.key, "completed").catch(() => undefined);
      await refresh(true);
      await refreshUnhandled();
      show("已完成提醒事项", { tone: "success", action: undoAction(opId) });
    } catch (err) {
      if (isIpcCode(err, "VERSION_CONFLICT")) {
        await refresh(true);
        await refreshUnhandled();
      }
      show("完成失败", { tone: "error", detail: errorText(err) });
    }
  };

  const handleReminderSnooze = async (reminder: ReminderView) => {
    const item = reminder.item;
    try {
      await api.snoozeReminder(newOperationId(), item.id, item.version, 10);
      await api.reminderResolve(reminder.key, "snoozed").catch(() => undefined);
      await refresh(true);
      await refreshUnhandled();
      show("已稍后 10 分钟提醒", { tone: "success", durationMs: 2400 });
    } catch (err) {
      if (isIpcCode(err, "VERSION_CONFLICT")) {
        await refresh(true);
        await refreshUnhandled();
      }
      show("延后提醒失败", { tone: "error", detail: errorText(err) });
    }
  };

  const applyItemReminder = async (
    item: Item,
    next: { remindAt: number | null; remindOffsetMin: number | null },
  ) => {
    const patch =
      next.remindAt === null
        ? { clearRemindAt: true, clearRemindOffset: true }
        : next.remindOffsetMin !== null && item.dueAt !== null
          ? { remindAt: next.remindAt, remindOffsetMin: next.remindOffsetMin }
          : { remindAt: next.remindAt, clearRemindOffset: true };
    if (busyId) return;
    setBusyId(item.id);
    try {
      await api.updateItem(newOperationId(), item.id, item.version, patch);
      setReminderEditId(null);
      await refresh(true);
      show(next.remindAt !== null ? "已更新提醒" : "已关闭提醒", { tone: "success", durationMs: 2000 });
    } catch (err) {
      show("更新提醒失败", { tone: "error", detail: errorText(err) });
      if (isIpcCode(err, "VERSION_CONFLICT")) await refresh(true);
    } finally {
      setBusyId(null);
    }
  };

  const openNoteById = useCallback(async (noteId: string) => {
    try {
      const note = await api.getNote(noteId);
      if (note.day && note.day !== selectedDay) setSelectedDay(note.day);
      setViewMode("main");
      openEditor(note);
    } catch (err) {
      show("打开便签失败", { tone: "error", detail: errorText(err) });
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

  // ---------------------------------------------------------------- 助手待办准备（保留既有能力）

  useEffect(() => {
    if (aiMode !== "smart" || !backgroundPrepEnabled) return;
    if (!todayView || selectedDay !== today) return;
    const isCandidate = (entry: TodayItem) =>
      entry.item.kind === "todo" && entry.item.status === "open";
    const candidate = todayView.prep.find(isCandidate) ?? todayView.dueToday.find(isCandidate);
    if (!candidate) return;
    const item = candidate.item;
    const key = `${item.id}:${item.version}`;
    if (autoPrepAttemptedRef.current.has(key)) return;
    if (prepByItem[item.id]) return;
    autoPrepAttemptedRef.current.add(key);
    void api
      .agentPrep({
        requestId: newRequestId(),
        trigger: "auto",
        task: "prep",
        itemId: item.id,
        origin: "today_view_auto",
      })
      .then((result) => {
        if (!aliveRef.current) return;
        if (result.status === "ok" && result.prep) {
          const prep = result.prep;
          setPrepByItem((previous) =>
            previous[item.id] ? previous : { ...previous, [item.id]: prep },
          );
          setPrepCollapsed((previous) => ({ ...previous, [item.id]: true }));
        }
      })
      .catch(() => undefined);
  }, [aiMode, backgroundPrepEnabled, todayView, selectedDay, today, prepByItem]);

  const handlePrep = async (item: Item) => {
    if (prepBusyId || aiMode === "local") return;
    setPrepBusyId(item.id);
    try {
      const result = await api.agentPrep({
        requestId: newRequestId(),
        trigger: "explicit",
        task: "prep",
        itemId: item.id,
        origin: "main_dock",
      });
      if (result.status === "ok" && result.prep) {
        setPrepByItem((previous) => ({ ...previous, [item.id]: result.prep! }));
        setPrepCollapsed((previous) => ({ ...previous, [item.id]: false }));
        if (result.prep.deduplicated) {
          show("已复用同一版本的有效准备建议", { tone: "info", durationMs: 2200 });
        }
      } else if (result.message) {
        show(result.message, { tone: "info" });
      }
    } catch (err) {
      show("准备失败，原文已保留", { tone: "error", detail: errorText(err) });
    } finally {
      setPrepBusyId(null);
    }
  };

  const handleCopyPrepDraft = async (itemId: string, draft: string) => {
    const ok = await copyText(draft);
    if (!ok) {
      show("剪贴板不可用，请手动选择文字复制", { tone: "error" });
      return;
    }
    setCopiedPrepId(itemId);
    show("已复制沟通草稿", { tone: "success", durationMs: 2000 });
  };

  const handleIgnorePrep = async (item: Item, prep: PrepResult) => {
    const proposalId = prep.proposalId;
    if (!proposalId) return;
    const baseVersion = prep.proposalBaseVersion ?? item.version;
    try {
      await api.ignoreProposal(newOperationId(), proposalId, baseVersion);
      setPrepByItem((previous) => {
        const next = { ...previous };
        delete next[item.id];
        return next;
      });
      let paused = false;
      try {
        const list = await api.getAssistantPauses();
        paused = list.some((pause) => pause.kind === "prep" && pause.paused);
      } catch {
        paused = false;
      }
      if (paused) {
        show("已忽略准备建议；同类主动建议连续忽略 3 次，已暂缓 7 天", {
          tone: "info",
          action: {
            label: "恢复",
            onClick: async () => {
              try {
                await api.resumeAssistantSuggestions("prep");
                show("已恢复准备类主动建议", { tone: "success", durationMs: 2000 });
              } catch (err) {
                show("恢复失败", { tone: "error", detail: errorText(err) });
              }
            },
          },
        });
      } else {
        show("已忽略准备建议", { tone: "info", durationMs: 2000 });
      }
    } catch (err) {
      show("忽略失败", { tone: "error", detail: errorText(err) });
    }
  };

  const renderPrepForItem = (item: Item): ReactNode => {
    if (aiMode === "local") return null;
    const prep = prepByItem[item.id];
    if (!prep) return null;
    return (
      <PrepCard
        prep={prep}
        title={`准备建议 · ${item.title}`}
        collapsed={Boolean(prepCollapsed[item.id])}
        onToggleCollapse={() =>
          setPrepCollapsed((previous) => ({ ...previous, [item.id]: !previous[item.id] }))
        }
        onCopyDraft={(draft) => void handleCopyPrepDraft(item.id, draft)}
        copied={copiedPrepId === item.id}
        onIgnore={prep.proposalId ? () => void handleIgnorePrep(item, prep) : undefined}
        busy={prepBusyId === item.id}
      />
    );
  };

  const handleQuickSource = async (entry: RecallEntry) => {
    if (entry.noteId) {
      await openNoteById(entry.noteId);
      return;
    }
    if (entry.sourceKind === "item") {
      try {
        const item = await api.getItem(entry.sourceId);
        if (item.noteId) {
          await openNoteById(item.noteId);
        } else {
          setFocusedItem(item);
          if (item.planDay) setSelectedDay(item.planDay);
        }
      } catch (err) {
        show("定位来源失败", { tone: "error", detail: errorText(err) });
      }
      return;
    }
    show("该来源未绑定便签", { tone: "info", detail: entry.title });
  };

  const openStandalone = async (noteId: string) => {
    try {
      await api.openNoteWindow(noteId, false);
    } catch (err) {
      show("打开独立窗口失败", { tone: "error", detail: errorText(err) });
    }
  };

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
        show("定位待办失败", { tone: "error", detail: errorText(err) });
      }
      return;
    }
    if (hit.sourceKind === "attachment") {
      try {
        const preview = await api.readAttachmentPreview(hit.sourceId);
        setPreviewModal(preview);
      } catch (err) {
        show("读取截图原图失败", { tone: "error", detail: errorText(err) });
      }
    }
  };

  const openDrafts = async () => {
    await refreshDrafts();
    setDraftsOpen(true);
  };

  const restoreDraft = async (draft: Draft) => {
    setDraftsOpen(false);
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
        if (note.day && note.day !== selectedDay) setSelectedDay(note.day);
        setViewMode("main");
        openEditor(note);
      } catch (err) {
        show("打开编辑草稿失败", { tone: "error", detail: errorText(err) });
      }
      return;
    }
    if (owner.startsWith("new:quick:") || owner === "quick-bar") {
      try {
        window.localStorage?.setItem("stellajot:loadDraftOwner", owner);
      } catch {
        // ignore
      }
      try {
        await api.hideQuickBar().catch(() => undefined);
        await api.toggleQuickBar();
      } catch (err) {
        setError(errorText(err));
      }
      return;
    }
    if (owner.startsWith("new:dock:")) {
      const day = ctx.day || owner.split(":").slice(2).join(":") || selectedDay;
      setSelectedDay(day);
      setViewMode("main");
      try {
        window.localStorage?.setItem("stellajot:loadDraftOwner", owner);
      } catch {
        // ignore
      }
      setComposerKey((key) => key + 1);
      return;
    }
    // 旧版草稿（dock-composer / quick-bar / recovered:*）：在主面板输入框恢复
    try {
      window.localStorage?.setItem("stellajot:loadDraftOwner", owner);
    } catch {
      // ignore
    }
    setViewMode("main");
    setComposerKey((key) => key + 1);
  };

  const toggleSort = async () => {
    const next = colorConfig.sort === "time" ? "color" : "time";
    setColorConfig((previous) => ({ ...previous, sort: next }));
    try {
      await api.setSetting(newOperationId(), "notes.sort", JSON.stringify(next));
    } catch (err) {
      show("保存排序偏好失败", { tone: "error", detail: errorText(err) });
      await refreshSettings();
    }
  };

  const showInlineSaved = (noteId: string, message: string, opId: string) => {
    if (inlineSavedTimerRef.current !== null) window.clearTimeout(inlineSavedTimerRef.current);
    setInlineSaved({ noteId, message, opId });
    inlineSavedTimerRef.current = window.setTimeout(() => {
      inlineSavedTimerRef.current = null;
      setInlineSaved(null);
    }, 5000);
  };

  const renderNoteCard = (note: Note) => {
    const editing = editingNoteId === note.id && editingSnapshot?.id === note.id;
    const title = noteDisplayTitle(note);
    const isCompleted = note.completedAt != null;
    const hasDraft = draftList.some((draft) => draft.ownerKey === `edit:${note.id}`);
    const savedFeedback = inlineSaved?.noteId === note.id ? inlineSaved : null;
    return (
      <li
        key={note.id}
        className={`note-card paper-${note.color} ${editing ? "is-editing" : ""} ${isCompleted ? "is-completed" : ""}`}
        data-paper={note.color}
        style={{ "--note-tint": resolveColorDef(note.color, colorConfig.colors)?.hex ?? "transparent" } as React.CSSProperties}
        data-note-id={note.id}
      >
        <div className="note-card-row">
          <input
            type="checkbox"
            className="item-check note-check"
            aria-label={`${isCompleted ? "重新打开" : "完成"}便签 ${title}`}
            checked={isCompleted}
            disabled={busyId === note.id || editing}
            onClick={(event) => event.stopPropagation()}
            onChange={(event) => void handleCompleteNote(note, event.target.checked)}
          />
          {editing && editingSnapshot ? (
            <div className="note-card-main is-editing-main">
              <InlineNoteEditor
                key={note.id}
                note={editingSnapshot}
                colors={colorConfig.colors}
                colorDisplay={colorConfig.display}
                aiMode={aiMode}
                initialCursor={editingCursor}
                onClose={closeEditor}
                onChanged={() => refresh(true)}
                onDraftChanged={() => void refreshDrafts()}
                onDraftStatusChange={handleDraftStatusChange}
                suspended={dockCollapsed}
                onSaved={(updated, operationId, options) => {
                  closeEditor();
                  void refresh(true);
                  if (updated.day && updated.day !== selectedDay) {
                    setInlineSaved(null);
                    show(`已移到${relativeDayLabel(updated.day)}`, {
                      tone: "success",
                      durationMs: 5000,
                      action: undoAction(operationId),
                    });
                  } else {
                    showInlineSaved(
                      updated.id,
                      options?.overwrite ? "已保存并覆盖最新版本" : "已保存",
                      operationId,
                    );
                  }
                }}
                onDeleteUndo={(operationId) => {
                  closeEditor();
                  void refresh(true);
                  show("已移入回收站", { tone: "success", durationMs: 5000, action: undoAction(operationId) });
                }}
              />
            </div>
          ) : (
            <>
              <div
                className="note-card-main"
                role="button"
                tabIndex={0}
                aria-label={`编辑便签 ${title}`}
                onClick={(event) => {
                  const selection = window.getSelection?.()?.toString() ?? "";
                  if (selection.trim().length > 0) return;
                  const target = event.target as HTMLElement;
                  if (target.closest("button,input,a,img,.composer-attachments")) return;
                  const bodyElement = event.currentTarget.querySelector(".note-body-text");
                  const offset = bodyElement
                    ? CaretOffsetFromPoint(bodyElement as HTMLElement, event.clientX, event.clientY)
                    : null;
                  openEditor(note, offset);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    openEditor(note, null);
                  }
                }}
              >
                <p className="note-body-text">{note.body.trim() ? note.body : note.coverId ? "图片便签" : "（空白便签）"}</p>
                {savedFeedback ? (
                  <div className="note-card-meta card-saved-feedback" role="status">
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
                      撤销
                    </button>
                  </div>
                ) : (
                  <div className="note-card-meta">
                    <ColorMark color={note.color} colors={colorConfig.colors} display={colorConfig.display} />
                    <span className="note-time">{formatTime(note.createdAt)}</span>
                    {hasDraft ? <span className="draft-tag">草稿</span> : null}
                    {note.localOnly ? <span className="local-only-tag">仅本地</span> : null}
                    {note.legacyResident ? <span className="legacy-tag">原常驻</span> : null}
                  </div>
                )}
              </div>
              {note.coverId ? (
                <NoteCover key={note.coverId} id={note.coverId} onOpen={setPreviewModal} />
              ) : null}
              <div className="note-card-actions">
                <button
                  type="button"
                  className="icon-btn note-more-btn"
                  aria-label={`更多 ${title}`}
                  aria-haspopup="menu"
                  aria-expanded={moreMenuId === note.id}
                  onClick={(event) => {
                    event.stopPropagation();
                    setMoreMenuId((current) => (current === note.id ? null : note.id));
                  }}
                >
                  ⋯
                </button>
                {moreMenuId === note.id ? (
                  <div className="note-more-menu" role="menu" aria-label={`便签操作 ${title}`}>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuId(null);
                        void openStandalone(note.id);
                      }}
                    >
                      在独立窗口打开
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="danger"
                      onClick={() => void handleDeleteNote(note)}
                    >
                      删除
                    </button>
                  </div>
                ) : null}
              </div>
            </>
          )}
        </div>
      </li>
    );
  };

  const toggleReminderEditor = (item: Item) => {
    setReminderEditId((current) => (current === item.id ? null : item.id));
  };

  const reminderEditorFor = (item: Item) => (
    <ReminderPicker
      planDay={item.planDay ?? selectedDay}
      dueAt={item.dueAt}
      remindAt={item.remindAt}
      remindOffsetMin={item.remindOffsetMin ?? null}
      onChange={(next) => void applyItemReminder(item, next)}
      onClose={() => setReminderEditId(null)}
    />
  );

  const renderTodayPanel = (view: TodayView) => (
    <div className="today-panel">
      <TodayGroup
        title="固定事件"
        items={view.events.filter((entry) => entry.item.status !== "done")}
        variant="events"
        deferOpenId={deferOpenId}
        deferDay={deferDay}
        busyId={busyId}
        onComplete={(entry) => void handleComplete(entry)}
        onDeferClick={handleDeferClick}
        onDeferDayChange={setDeferDay}
        onConfirmDefer={(item) => void handleConfirmDefer(item)}
        onCancelDefer={() => setDeferOpenId(null)}
        onDelete={(item) => void handleDeleteItem(item)}
        aiMode={aiMode}
        prepBusyId={prepBusyId}
        onPrep={(item) => void handlePrep(item)}
        renderPrep={renderPrepForItem}
        reminderOpenId={reminderEditId}
        onReminderClick={toggleReminderEditor}
        renderReminder={reminderEditorFor}
      />
      <TodayGroup
        title="今日截止"
        items={view.dueToday.filter((entry) => entry.item.status !== "done")}
        variant="due"
        deferOpenId={deferOpenId}
        deferDay={deferDay}
        busyId={busyId}
        onComplete={(entry) => void handleComplete(entry)}
        onDeferClick={handleDeferClick}
        onDeferDayChange={setDeferDay}
        onConfirmDefer={(item) => void handleConfirmDefer(item)}
        onCancelDefer={() => setDeferOpenId(null)}
        onDelete={(item) => void handleDeleteItem(item)}
        aiMode={aiMode}
        prepBusyId={prepBusyId}
        onPrep={(item) => void handlePrep(item)}
        renderPrep={renderPrepForItem}
        reminderOpenId={reminderEditId}
        onReminderClick={toggleReminderEditor}
        renderReminder={reminderEditorFor}
      />
      <TodayGroup
        title="今日计划"
        items={view.planned.filter((entry) => entry.item.status !== "done")}
        variant="planned"
        deferOpenId={deferOpenId}
        deferDay={deferDay}
        busyId={busyId}
        onComplete={(entry) => void handleComplete(entry)}
        onDeferClick={handleDeferClick}
        onDeferDayChange={setDeferDay}
        onConfirmDefer={(item) => void handleConfirmDefer(item)}
        onCancelDefer={() => setDeferOpenId(null)}
        onDelete={(item) => void handleDeleteItem(item)}
        aiMode={aiMode}
        prepBusyId={prepBusyId}
        onPrep={(item) => void handlePrep(item)}
        renderPrep={renderPrepForItem}
        reminderOpenId={reminderEditId}
        onReminderClick={toggleReminderEditor}
        renderReminder={reminderEditorFor}
      />
      <TodayGroup
        title="提前准备"
        items={view.prep.filter((entry) => entry.item.status !== "done")}
        variant="prep"
        deferOpenId={deferOpenId}
        deferDay={deferDay}
        busyId={busyId}
        onComplete={(entry) => void handleComplete(entry)}
        onDeferClick={handleDeferClick}
        onDeferDayChange={setDeferDay}
        onConfirmDefer={(item) => void handleConfirmDefer(item)}
        onCancelDefer={() => setDeferOpenId(null)}
        onDelete={(item) => void handleDeleteItem(item)}
        aiMode={aiMode}
        prepBusyId={prepBusyId}
        onPrep={(item) => void handlePrep(item)}
        renderPrep={renderPrepForItem}
        reminderOpenId={reminderEditId}
        onReminderClick={toggleReminderEditor}
        renderReminder={reminderEditorFor}
      />
      <TodayGroup
        title="往日未完成"
        items={view.pastIncomplete.filter((entry) => entry.item.status !== "done")}
        variant="past"
        deferOpenId={deferOpenId}
        deferDay={deferDay}
        busyId={busyId}
        onComplete={(entry) => void handleComplete(entry)}
        onDeferClick={handleDeferClick}
        onDeferDayChange={setDeferDay}
        onConfirmDefer={(item) => void handleConfirmDefer(item)}
        onCancelDefer={() => setDeferOpenId(null)}
        onDelete={(item) => void handleDeleteItem(item)}
        aiMode={aiMode}
        prepBusyId={prepBusyId}
        onPrep={(item) => void handlePrep(item)}
        renderPrep={renderPrepForItem}
        reminderOpenId={reminderEditId}
        onReminderClick={toggleReminderEditor}
        renderReminder={reminderEditorFor}
      />
    </div>
  );

  const renderMainList = () => {
    const title = selectedDay === today ? "今日便签" : "当日便签";
    return (
      <div className="schedule-view">
        <header className="notes-head">
          <h3>
            {title}
            <span className="count">
              已完成 {completedCount} / {totalCount}
            </span>
          </h3>
          <div className="notes-head-actions">
            <button
              type="button"
              className="sort-btn"
              aria-label="切换排序方式"
              title="切换排序：按记录时间 / 按颜色设置顺序"
              onClick={() => void toggleSort()}
            >
              {colorConfig.sort === "time" ? "按时间" : "按颜色"}
            </button>
            <button
              type="button"
              className="btn tiny export-btn"
              aria-label="导出当前选中日"
              title="导出选中日 Markdown · Ctrl+Shift+E"
              aria-keyshortcuts="Control+Shift+E"
              onClick={() => void exportDay()}
            >
              <Icon name="export" />
              导出
            </button>
          </div>
        </header>
        {legacyNotes.length > 0 ? (
          <button
            type="button"
            className={`legacy-filter ${showLegacyResident ? "active" : ""}`}
            aria-pressed={showLegacyResident}
            onClick={() => setShowLegacyResident((value) => !value)}
          >
            找回原常驻便签（{legacyNotes.length}）
          </button>
        ) : null}

        <section className="day-notes" aria-label={title}>
          {notesForDay.length === 0 ? (
            <p className="empty-hint">这一天还没有便签</p>
          ) : activeNotes.length > 0 ? (
            <ul className="note-list">
              {activeNotes.map((note) => renderNoteCard(note))}
            </ul>
          ) : null}
        </section>

        {selectedDay === today ? (
          todayView ? (
            renderTodayPanel(todayView)
          ) : (
            <p className="empty-hint">{loading ? "正在加载今日视图…" : "今日视图暂不可用。"}</p>
          )
        ) : (
          <section className="day-history" aria-label="当日日程与完成历史">
            <header className="group-head">
              <h3>
                当日日程与完成历史 <span className="count">{dayHistoryItems.length}</span>
              </h3>
            </header>
            {activeTasks.length === 0 ? (
              <p className="empty-hint">这一天没有计划、截止或完成记录。</p>
            ) : (
              <ul className="item-list">
                {activeTasks.map((item) => (
                  <li key={item.id} className="today-item">
                    <div className="item-row">
                      <span className={`kind-badge kind-${item.kind}`}>
                        {item.kind === "event" ? "固定事件" : "待办"}
                      </span>
                      <div className="item-main">
                        <span className="item-title">{item.title}</span>
                        <span className="item-meta">
                          {item.status === "done" ? "已完成" : "未完成"}
                          {item.planDay ? ` · 计划 ${item.planDay}` : ""}
                          {item.dueDay ? ` · 截止 ${item.dueDay}` : ""}
                        </span>
                      </div>
                      {aiMode !== "local" && item.kind === "todo" && item.status !== "done" ? (
                        <div className="item-actions">
                          <button
                            type="button"
                            className="btn tiny ai-btn"
                            aria-label={`帮我准备 ${item.title}`}
                            disabled={prepBusyId === item.id}
                            onClick={() => void handlePrep(item)}
                          >
                            {prepBusyId === item.id ? "准备中…" : "✦ 帮我准备"}
                          </button>
                        </div>
                      ) : null}
                    </div>
                    {renderPrepForItem(item)}
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {completedEntries.length > 0 ? (
          <details
            className="completed-box today-group is-completed"
            aria-label="已完成盒子"
            open={completedOpen}
            onToggle={(event) => setCompletedOpen(event.currentTarget.open)}
          >
            <summary>
              <span aria-hidden="true">{completedOpen ? "⌄" : "›"}</span>
              <span>{completedCount === totalCount
                ? (selectedDay === today ? "今天" : "当日") + "已完成 " + completedCount + " / " + totalCount
                : "已完成"}</span>
              {completedCount !== totalCount && <span className="count">{completedEntries.length} 条</span>}
            </summary>
            <ul className="note-list completed-list">
              {completedEntries.map((entry) =>
                entry.kind === "note" ? (
                  renderNoteCard(entry.note)
                ) : (
                  <li key={entry.item.id} className="today-item is-done completed-task-row">
                    <div className="item-row">
                      <input
                        type="checkbox"
                        className="item-check"
                        aria-label={`重新打开 ${entry.item.title}`}
                        checked
                        disabled={busyId === entry.item.id}
                        onChange={() => void handleReopenTask(entry.item)}
                      />
                      <div className="item-main">
                        <span className="item-title">{entry.item.title}</span>
                        <span className="item-meta">
                          完成于 {formatDateTime(entry.item.completedAt)}
                        </span>
                      </div>
                      <div className="item-actions">
                        <button
                          type="button"
                          className="btn tiny danger"
                          aria-label={`删除 ${entry.item.title}`}
                          disabled={busyId === entry.item.id}
                          onClick={() => void handleDeleteItem(entry.item)}
                        >
                          删除
                        </button>
                      </div>
                    </div>
                  </li>
                ),
              )}
            </ul>
          </details>
        ) : null}

        {showLegacyResident && legacyNotes.length > 0 ? (
          <section className="legacy-resident-panel" aria-label="找回原常驻便签">
            <header className="group-head">
              <h3>
                找回原常驻便签 <span className="count">{legacyNotes.length}</span>
              </h3>
              <button type="button" className="link-btn" onClick={() => setShowLegacyResident(false)}>
                收起
              </button>
            </header>
            {legacyGrouped.map(([day, list]) => (
              <div key={day || "unknown"} className="legacy-group" data-legacy-day={day || "unknown"}>
                <h4>
                  {day || "未定日期"} <span className="count">{list.length}</span>
                </h4>
                <ul className="note-list">
                  {list.map((note) => renderNoteCard(note))}
                </ul>
              </div>
            ))}
            {legacyUnknown.length > 0 ? (
              <p className="muted small">日期不可判定的旧常驻记录归入「未定日期」。</p>
            ) : null}
          </section>
        ) : null}
      </div>
    );
  };

  const toastConsumed = Boolean(toast && toastConsumedId === toast.id);
  const cardFeedback =
    viewMode === "main" &&
    toastConsumed &&
    toast?.tone === "success" &&
    toast.action?.label === "撤销" &&
    !composerHasText
      ? { message: toast.message, undo: toast.action.onClick }
      : undefined;
  const collapsedView = dockCollapsed ? (
      <div
        className="main-dock is-collapsed"
        data-collapsed="true"
        role="region"
        aria-label="主面板已收起"
      >
        <button
          type="button"
          className="dock-edge-handle"
          aria-label="展开主面板"
          title="单击展开 · 上下拖动调整位置"
          onPointerDown={onHandlePointerDown}
          onPointerMove={onHandlePointerMove}
          onPointerUp={onHandlePointerUp}
          onPointerCancel={onHandlePointerCancel}
          onLostPointerCapture={onHandleLostPointerCapture}
          onClick={onHandleClick}
        >
          <span aria-hidden="true" />
          {reminders.length > 0 ? (
            <span
              className="dock-unhandled-dot"
              data-testid="dock-unhandled-dot"
              aria-label="有未处理提醒"
              title={`有 ${reminders.length} 条未处理提醒`}
            />
          ) : null}
        </button>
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
        className="main-dock"
        data-ai-mode={aiMode}
        data-collapsed={dockCollapsed ? "true" : "false"}
        hidden={dockCollapsed}
        aria-hidden={dockCollapsed ? true : undefined}
      >
      {collapseNotice ? (
        <div className="dock-draft-notice inline-error" role="alert">
          <span>草稿未保存</span>
          <button
            type="button"
            className="link-btn"
            onClick={() => void retryCollapseAfterDraftFailure()}
          >
            重试
          </button>
        </div>
      ) : null}
      <header className="dock-top" data-tauri-drag-region>
        <div className="dock-top-left" data-tauri-drag-region>
          <span className="brand-star" aria-hidden="true" data-tauri-drag-region>
            <svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true">
              <path
                d="M10 2.2c.7 3.9 1.5 4.9 6.8 5.8-5.3.9-6.1 1.9-6.8 5.8-.7-3.9-1.5-4.9-6.8-5.8 5.3-.9 6.1-1.9 6.8-5.8Z"
                fill="currentColor"
              />
            </svg>
          </span>
          <span className="month-label" data-tauri-drag-region>
            {monthDayLabel(selectedDay)}
          </span>
          {selectedDay !== today ? (
            <button type="button" className="today-link" aria-label="回今天" onClick={goToday}>
              回今天
            </button>
          ) : null}
        </div>
        <div className="dock-toolbar" role="toolbar" aria-label="主面板工具栏">
          <button
            type="button"
            className="icon-btn"
            title="搜索"
            aria-label="中文搜索"
            aria-pressed={viewMode === "search"}
            onClick={() => setViewMode((mode) => (mode === "search" ? "main" : "search"))}
          >
            <SearchGlyph />
          </button>
          <button
            type="button"
            className="icon-btn"
            title="设置"
            aria-label="设置"
            onClick={() => setSettingsOpen(true)}
          >
            <SettingsGlyph />
          </button>
          <button
            type="button"
            className="icon-btn"
            title="收起到右侧"
            aria-label="收起到右侧"
            onClick={() => void handleCollapseRight()}
          >
            <CollapseRightGlyph />
          </button>
        </div>
      </header>

      {reminders.length > 0 ? (
        <section className="unhandled-reminders" role="region" aria-label="未处理提醒">
          <button
            type="button"
            className="unhandled-toggle"
            aria-expanded={unhandledOpen}
            onClick={() => setUnhandledOpen((open) => !open)}
          >
            <span className="unhandled-dot" aria-hidden="true" />
            <span>未处理提醒 ({reminders.length})</span>
            <span className="unhandled-caret" aria-hidden="true">
              {unhandledOpen ? "⌄" : "›"}
            </span>
          </button>
          {unhandledOpen ? (
            <ul className="reminder-list">
              {reminders.map((reminder) => {
                const item = reminder.item;
                return (
                  <li key={reminder.key} className="reminder-row" data-testid={`reminder-${item.id}`}>
                    <div className="reminder-main">
                      <span className="reminder-title">{item.title}</span>
                      <span className="reminder-meta">
                        {item.remindAt !== null ? `提醒 ${formatDateTime(item.remindAt)}` : "已到期"}
                        {reminder.missed ? " · 错过的提醒" : ""}
                      </span>
                    </div>
                    <div className="reminder-actions">
                      <button
                        type="button"
                        className="btn tiny primary"
                        onClick={() => void handleReminderComplete(reminder)}
                      >
                        完成
                      </button>
                      <button
                        type="button"
                        className="btn tiny"
                        onClick={() => void handleReminderSnooze(reminder)}
                      >
                        10 分钟后提醒
                      </button>
                      <button
                        type="button"
                        className="btn tiny"
                        onClick={() => void handleReminderOpenSource(reminder)}
                      >
                        查看来源
                      </button>
                      <button
                        type="button"
                        className="link-btn"
                        aria-label={`关闭提醒 ${item.title}`}
                        onClick={() => void dismissReminderView(reminder)}
                      >
                        关闭
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </section>
      ) : null}

      <nav className="week-strip" aria-label="七天周日历">
        <button
          type="button"
          className="week-nav"
          aria-label="上一周"
          onClick={() => setSelectedDay((day) => addDays(day, -7))}
        >
          ‹
        </button>
        <div className="week-days" role="group" aria-label="七天日期">
          {week.map((day) => {
            const selected = day === selectedDay;
            const isToday = day === today;
            return (
              <button
                key={day}
                type="button"
                className={`week-day ${selected ? "selected" : ""} ${isToday ? "today" : ""}`}
                aria-label={`${day} ${weekdayLabel(day)}`}
                aria-pressed={selected}
                onClick={() => setSelectedDay(day)}
              >
                <span className="week-weekday">{weekdayLabel(day).slice(-1)}</span>
                <span className="week-date">{Number(day.slice(-2))}</span>
                {markedDays.has(day) ? (
                  <span className="day-dot" data-testid={`day-dot-${day}`} aria-label="有事项" />
                ) : isToday ? (
                  <span className="day-dot today-dot" data-testid={`today-dot-${day}`} aria-label="今天" />
                ) : null}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          className="week-nav"
          aria-label="下一周"
          onClick={() => setSelectedDay((day) => addDays(day, 7))}
        >
          ›
        </button>
      </nav>

      {error ? (
        <div className="inline-error" role="alert">
          {error}
          <button type="button" className="link-btn" onClick={() => void refresh()}>
            重试
          </button>
        </div>
      ) : null}

      {viewMode === "search" ? (
        <section className="search-view" aria-label="搜索视图">
          <div className="search-view-head">
            <strong>中文混合搜索</strong>
            <button type="button" className="btn tiny" onClick={() => setViewMode("main")}>
              返回日程
            </button>
          </div>
          <SearchPanel onOpenHit={handleOpenHit} />
        </section>
      ) : (
        <>
          <section className="compose-slot" aria-label="随手记">
            <QuickBar
              key={`${selectedDay}-${composerKey}`}
              embedded
              suspended={dockCollapsed}
              aiMode={aiMode}
              reduceMotion={reduceMotion}
              orbitSeconds={orbitSeconds}
              defaultDay={selectedDay}
              colorConfig={colorConfig}
              onTaskSaved={() => void refresh(true)}
              onSaved={() => void refresh(true)}
              cardFeedback={cardFeedback}
              onDraftChanged={() => void refreshDrafts()}
              onTextPresenceChange={handleComposerPresence}
              onDraftStatusChange={handleDraftStatusChange}
              onHidden={() => void handleCollapseRight()}
              onOpenSource={(entry) => void handleQuickSource(entry)}
            />
          </section>
          <main
            ref={bodyRef}
            className="dock-body"
            onScroll={(event) => {
              scrollPosRef.current = event.currentTarget.scrollTop;
            }}
          >
            {renderMainList()}
          </main>
        </>
      )}

      <footer className="dock-foot">
        <button type="button" className="link-btn draft-link" onClick={() => void openDrafts()}>
          <Icon name="draft" />
          草稿{draftList.length > 0 ? ` (${draftList.length})` : ""}
        </button>
        <button
          type="button"
          className="link-btn dock-foot-link"
          aria-label="回收站"
          onClick={() => setTrashOpen(true)}
        >
          回收站
        </button>
        <button
          type="button"
          className="link-btn dock-foot-link"
          onClick={() => setSettingsOpen(true)}
        >
          设置
        </button>
        <span className="dock-foot-mode">{MODE_LABEL[aiMode]}</span>
      </footer>

      {draftsOpen ? (
        <div className="modal-backdrop" onClick={() => setDraftsOpen(false)}>
          <section
            className="modal draft-picker"
            role="dialog"
            aria-modal="true"
            aria-label="找回草稿"
            onClick={(e) => e.stopPropagation()}
          >
            <header className="modal-head">
              <strong>找回草稿</strong>
              <button className="btn tiny" onClick={() => setDraftsOpen(false)}>
                关闭
              </button>
            </header>
            {draftList.length === 0 ? (
              <p className="muted small">暂无草稿。输入停止 500 ms 会自动保存草稿。</p>
            ) : (
              draftList.map((draft) => {
                const stored = (() => {
                  try {
                    return JSON.parse(draft.contextJson) as { day?: string; color?: string };
                  } catch {
                    return {};
                  }
                })();
                const ownerLabel = draft.ownerKey.startsWith("edit:")
                  ? "编辑草稿"
                  : draft.ownerKey.startsWith("new:quick:")
                    ? "快捷浮窗"
                    : draft.ownerKey.startsWith("new:dock:")
                      ? `首页输入 ${stored.day ?? ""}`
                      : draft.ownerKey.startsWith("recovered:")
                        ? "找回草稿"
                        : draft.ownerKey === "quick-bar"
                          ? "旧版浮窗草稿"
                          : "旧版首页草稿";
                return (
                  <button
                    type="button"
                    className="draft-choice"
                    key={draft.id}
                    onClick={() => void restoreDraft(draft)}
                  >
                    <strong>{ownerLabel}</strong>
                    <span>{draft.body.trim().slice(0, 56) || "图片或空白草稿"}</span>
                    <span className="muted small">
                      {formatDateTime(draft.updatedAt)}
                      {stored.color && stored.color !== NONE_COLOR
                        ? ` · ${colorName(stored.color, colorConfig.colors)}`
                        : ""}
                    </span>
                  </button>
                );
              })
            )}
            <small>新建草稿按日期与入口区分，编辑草稿按原便签 ID 归属；只有「放弃修改」会清除编辑草稿。</small>
          </section>
        </div>
      ) : null}

      {focusedItem ? (
        <div className="modal-backdrop" role="presentation" onClick={() => setFocusedItem(null)}>
          <section
            className="modal item-focus"
            role="dialog"
            aria-label="定位待办"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="modal-head">
              <strong>定位待办</strong>
              <button type="button" className="btn tiny" onClick={() => setFocusedItem(null)}>
                关闭
              </button>
            </header>
            <p className="focus-title">{focusedItem.title}</p>
            <p className="muted">
              状态：{focusedItem.status === "done" ? "已完成" : "未完成"} · 计划日：{" "}
              {focusedItem.planDay ?? "未安排"} · 截止：
              {focusedItem.dueAt !== null
                ? formatDateTime(focusedItem.dueAt)
                : focusedItem.dueDay ?? "无"}
            </p>
          </section>
        </div>
      ) : null}

      {previewModal ? (
        <div className="modal-backdrop" role="presentation" onClick={() => setPreviewModal(null)}>
          <section
            className="modal image-preview-modal"
            role="dialog"
            aria-label="原图预览"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="modal-head">
              <div>
                <strong>截图原图</strong>
                <span className="muted"> · {previewModal.relPath}</span>
              </div>
              <button type="button" className="btn tiny" onClick={() => setPreviewModal(null)}>
                关闭
              </button>
            </header>
            <img className="preview-image" src={previewModal.dataUrl} alt="命中截图原图" />
          </section>
        </div>
      ) : null}

      <SettingsDrawer
        open={settingsOpen}
        suspended={dockCollapsed}
        settings={settingsEntries}
        onClose={() => {
          setSettingsOpen(false);
          void refreshSettings();
        }}
        aiMode={aiMode}
        onAiModeChanged={(mode) => {
          onAiModeChanged?.(mode);
          void refresh(true);
        }}
        onSettingsChanged={(entries) => {
          setSettingsEntries(entries);
          setColorConfig(parseColorConfig(entries));
          onSettingsChanged?.(entries);
          void refresh(true);
        }}
        onOpenTrash={() => {
          setSettingsOpen(false);
          setTrashOpen(true);
        }}
      />

      <TrashModal
        open={trashOpen}
        onClose={() => setTrashOpen(false)}
        onChanged={() => void refresh(true)}
      />

      {toast && !toastConsumed && !dockCollapsed ? (
        <div className="toast-wrap dock-toast">
          <ToastBanner toast={toast} onDismiss={dismiss} />
        </div>
      ) : null}
      </div>
    </>
  );
}

export default MainDock;
