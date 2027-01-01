import { useEffect, useMemo, useState } from "react";
import type { CreateItemInput, Item, ReminderView } from "../ipc/types";
import {
  addDays,
  formatCalendarDay,
  formatDateTime,
  formatTime,
  msToIsoDate,
  relativeDayLabel,
  weekdayLabel,
} from "../lib/format";
import { t } from "../lib/i18n";
import { parseChineseNlpReminder } from "../lib/nlpReminder";
import { buildSnoozePresets, formatRelativeCountdown } from "../lib/reminders";
import { formatRepeatSummary } from "../lib/repeat";
import { ReminderPicker, type ReminderPickerValue } from "./ReminderPicker";
import { Icon } from "./Tools";

export interface RemindersCenterProps {
  today: string;
  items: Item[];
  unhandledReminders: ReminderView[];
  loading: boolean;
  busyKeys: Set<string>;
  onCreateReminder: (input: CreateItemInput) => Promise<void>;
  onCompleteItem: (item: Item, isOverdue: boolean, unhandledKey?: string) => Promise<void>;
  onReopenItem: (item: Item) => Promise<void>;
  onSnoozeItem: (item: Item, minutes: number, unhandledKey?: string) => Promise<void>;
  onUpdateReminder: (item: Item, next: ReminderPickerValue) => Promise<void>;
  onSkipRecurring: (item: Item) => Promise<void>;
  onToggleUrgent?: (item: Item) => Promise<void>;
  onStopRepeat?: (item: Item) => Promise<void>;
  onDeleteItem?: (item: Item) => Promise<void>;
  onDeleteOccurrence?: (item: Item) => Promise<void>;
  onDeleteSeries?: (item: Item) => Promise<void>;
  onDismissUnhandled: (reminder: ReminderView) => Promise<void>;
  onJumpToDay: (day: string) => void;
  onOpenSource: (item: Item) => void;
  departingItems?: ReadonlyArray<{
    key: string;
    item: Item;
    isPending: boolean;
    phase: "strike" | "wipe" | "collapse";
  }>;
  /** 主面板收起时暂停 30s 倒计时定时器，避免后台无效重渲染 */
  suspended?: boolean;
}

type FilterMode = "all" | "pending" | "recurring";

function effectiveItemDay(item: Item): string | null {
  return (
    item.planDay ||
    item.dueDay ||
    (item.remindAt !== null ? msToIsoDate(item.remindAt) : null)
  );
}

/**
 * 重塑版「提醒中心」（对标滴答清单 / Apple 提醒事项 / Todoist）：
 * - 顶部一行中文自然语言极速新增提醒（实时高亮时间胶囊，支持强提醒开关与点击取消识别）；
 * - 轻量三态筛选：全部 / 待处理 / 重复；
 * - 智能时间轴分组：待处理与已过期（合并原未处理提醒）→ 今天（含倒计时）→ 明天 → 未来 7 天 → 更远计划 → 已完成；
 * - 每条提醒支持多档推迟（10 分钟 / 30 分钟 / 1 小时 / 今晚 / 明早）、原位改提醒/重复/强提醒、跳过本次重复与定位来源。
 */
export function RemindersCenter({
  today,
  items,
  unhandledReminders,
  loading,
  busyKeys,
  onCreateReminder,
  onCompleteItem,
  onReopenItem,
  onSnoozeItem,
  onUpdateReminder,
  onSkipRecurring,
  onToggleUrgent,
  onStopRepeat,
  onDeleteItem,
  onDeleteOccurrence,
  onDeleteSeries,
  onDismissUnhandled,
  onJumpToDay,
  onOpenSource,
  departingItems = [],
  suspended = false,
}: RemindersCenterProps) {
  const [filter, setFilter] = useState<FilterMode>("all");
  const [quickText, setQuickText] = useState("");
  const [quickUrgent, setQuickUrgent] = useState(false);
  const [nlpIgnoredFor, setNlpIgnoredFor] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [snoozeOpenId, setSnoozeOpenId] = useState<string | null>(null);
  const [moreMenuId, setMoreMenuId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());

  // 每 30 秒轻刷新一次相对倒计时（如「25 分钟后」）；面板收起时暂停
  useEffect(() => {
    if (suspended) return undefined;
    setNowTick(Date.now());
    const timer = window.setInterval(() => setNowTick(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [suspended]);

  // 点击外部或按 Esc 自动收起「更多」菜单与推迟菜单
  useEffect(() => {
    if (!moreMenuId && !snoozeOpenId) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (moreMenuId && !target?.closest(".a3-card-more")) {
        setMoreMenuId(null);
      }
      if (snoozeOpenId && !target?.closest(".rc-snooze-wrap")) {
        setSnoozeOpenId(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMoreMenuId(null);
        setSnoozeOpenId(null);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [moreMenuId, snoozeOpenId]);

  const parsedNlp = useMemo(() => {
    const trimmed = quickText.trim();
    if (!trimmed || nlpIgnoredFor === trimmed) return null;
    return parseChineseNlpReminder(trimmed, nowTick);
  }, [quickText, nlpIgnoredFor, nowTick]);

  const snoozePresets = useMemo(() => buildSnoozePresets(nowTick), [nowTick]);

  const unhandledByItemId = useMemo(() => {
    const map = new Map<string, ReminderView>();
    for (const r of unhandledReminders) {
      map.set(r.item.id, r);
    }
    return map;
  }, [unhandledReminders]);

  const departingById = useMemo(() => {
    const map = new Map<string, (typeof departingItems)[number]>();
    for (const entry of departingItems) map.set(entry.item.id, entry);
    return map;
  }, [departingItems]);

  const ghostBuckets = useMemo(() => {
    const tomorrow = addDays(today, 1);
    const weekEnd = addDays(today, 6);
    const buckets: Record<
      "pending" | "today" | "tomorrow" | "week" | "later",
      Array<(typeof departingItems)[number]>
    > = { pending: [], today: [], tomorrow: [], week: [], later: [] };
    for (const entry of departingItems) {
      if (entry.isPending) {
        buckets.pending.push(entry);
        continue;
      }
      const day = effectiveItemDay(entry.item);
      if (!day || day === today) buckets.today.push(entry);
      else if (day === tomorrow) buckets.tomorrow.push(entry);
      else if (day <= weekEnd) buckets.week.push(entry);
      else buckets.later.push(entry);
    }
    return buckets;
  }, [departingItems, today]);

  const {
    pendingEntries,
    todayList,
    tomorrowList,
    weekList,
    laterList,
    doneList,
    openTotal,
    recurringTotal,
  } = useMemo(() => {
    const tomorrow = addDays(today, 1);
    const weekEnd = addDays(today, 6);

    const seenOpenIds = new Set<string>();
    const pending: Array<{ item: Item; unhandled?: ReminderView; isOverdue: boolean }> = [];
    const todayBucket: Item[] = [];
    const tomorrowBucket: Item[] = [];
    const weekBucket: Item[] = [];
    const laterBucket: Item[] = [];
    const doneBucket: Item[] = [];
    let recurringCount = 0;

    // 1) 先收拢所有未处理提醒（确保即使 items 缓存略滞后也始终优先展示）
    for (const r of unhandledReminders) {
      if (r.item.deletedAt !== null) continue;
      seenOpenIds.add(r.item.id);
      if (r.item.repeatRule) recurringCount += 1;
      pending.push({ item: r.item, unhandled: r, isOverdue: true });
    }

    // 2) 归类全部未删除事项
    for (const item of items) {
      if (item.deletedAt !== null) continue;
      if (item.status === "done") {
        doneBucket.push(item);
        continue;
      }
      if (item.status !== "open") continue;
      if (seenOpenIds.has(item.id)) continue;
      seenOpenIds.add(item.id);
      if (item.repeatRule) recurringCount += 1;

      const day = effectiveItemDay(item);
      const isOverdueByTime = item.remindAt !== null && item.remindAt <= nowTick;
      const isOverdueByDay = Boolean(day && day < today);

      if (isOverdueByTime || isOverdueByDay) {
        pending.push({ item, isOverdue: true });
      } else if (!day || day === today) {
        todayBucket.push(item);
      } else if (day === tomorrow) {
        tomorrowBucket.push(item);
      } else if (day <= weekEnd) {
        weekBucket.push(item);
      } else {
        laterBucket.push(item);
      }
    }

    const byTime = (a: Item, b: Item) =>
      (a.remindAt ?? a.dueAt ?? Number.MAX_SAFE_INTEGER) -
      (b.remindAt ?? b.dueAt ?? Number.MAX_SAFE_INTEGER);

    pending.sort((a, b) => {
      if (Boolean(a.item.urgent) !== Boolean(b.item.urgent)) {
        return a.item.urgent ? -1 : 1;
      }
      return byTime(a.item, b.item);
    });
    todayBucket.sort(byTime);
    tomorrowBucket.sort(byTime);
    weekBucket.sort((a, b) => {
      const da = effectiveItemDay(a) ?? "";
      const db = effectiveItemDay(b) ?? "";
      return da !== db ? da.localeCompare(db) : byTime(a, b);
    });
    laterBucket.sort((a, b) => {
      const da = effectiveItemDay(a) ?? "";
      const db = effectiveItemDay(b) ?? "";
      return da !== db ? da.localeCompare(db) : byTime(a, b);
    });
    doneBucket.sort((a, b) => (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt));

    return {
      pendingEntries: pending,
      todayList: todayBucket,
      tomorrowList: tomorrowBucket,
      weekList: weekBucket,
      laterList: laterBucket,
      doneList: doneBucket.slice(0, 20),
      openTotal: seenOpenIds.size,
      recurringTotal: recurringCount,
    };
  }, [items, unhandledReminders, today, nowTick]);

  const handleQuickSubmit = async () => {
    const raw = quickText.trim();
    if (!raw || submitting) return;
    setSubmitting(true);
    try {
      const nlp = parsedNlp;
      const title = nlp ? nlp.cleanTitle : raw;
      const planDay = nlp ? nlp.planDay : today;
      const remindAt = nlp ? nlp.remindAt : null;
      const repeatRule = nlp ? nlp.repeatRule : null;
      const urgent = Boolean((quickUrgent || nlp?.urgent) && remindAt !== null);
      await onCreateReminder({
        kind: "todo",
        title,
        originalDay: planDay,
        planDay,
        remindAt,
        repeatRule,
        urgent,
        tz: "Asia/Shanghai",
        localOnly: false,
        searchable: true,
      });
      setQuickText("");
      setQuickUrgent(false);
      setNlpIgnoredFor(null);
    } finally {
      setSubmitting(false);
    }
  };

  const renderSnoozeControl = (item: Item, unhandled?: ReminderView) => {
    const open = snoozeOpenId === item.id;
    const busy = busyKeys.has(`item:${item.id}`);
    return (
      <div className="rc-snooze-wrap">
        <button
          type="button"
          className="btn tiny rc-snooze-main"
          disabled={busy}
          title={t("推迟 10 分钟后再次提醒", "Remind again in 10 minutes")}
          onClick={() => {
            setSnoozeOpenId(null);
            void onSnoozeItem(item, 10, unhandled?.key);
          }}
        >
          {t("10 分钟后提醒", "Remind in 10 minutes")}
        </button>
        <button
          type="button"
          className="btn tiny rc-snooze-caret"
          aria-label={t(`更多推迟选项 ${item.title}`, `More snooze options for ${item.title}`)}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={busy}
          onClick={() => setSnoozeOpenId((cur) => (cur === item.id ? null : item.id))}
        >
          ▾
        </button>
        {open ? (
          <div
            className="rc-snooze-menu"
            role="menu"
            aria-label={t(`推迟 ${item.title}`, `Snooze ${item.title}`)}
          >
            {snoozePresets
              .filter((preset) => preset.minutes !== 10)
              .map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  role="menuitem"
                  className="rc-snooze-option"
                  onClick={() => {
                    setSnoozeOpenId(null);
                    void onSnoozeItem(item, preset.minutes, unhandled?.key);
                  }}
                >
                  {preset.label}
                </button>
              ))}
          </div>
        ) : null}
      </div>
    );
  };

  const renderCard = (
    item: Item,
    options: {
      isPending?: boolean;
      unhandled?: ReminderView;
      showDayBadge?: boolean;
      showCountdown?: boolean;
      ghost?: "strike" | "wipe" | "collapse";
      ghostKey?: string;
    } = {},
  ) => {
    const {
      isPending = false,
      unhandled,
      showDayBadge = false,
      showCountdown = false,
      ghost,
      ghostKey,
    } = options;
    const isGhost = Boolean(ghost);
    const busy = busyKeys.has(`item:${item.id}`) || isGhost;
    const repeatLabel = item.repeatRule ? formatRepeatSummary(item.repeatRule) : null;
    const isEditing = !isGhost && editingId === item.id;
    const moreOpen = !isGhost && moreMenuId === item.id;
    const itemDay = effectiveItemDay(item) ?? today;
    const countdown =
      showCountdown && item.remindAt !== null ? formatRelativeCountdown(item.remindAt, nowTick) : "";

    return (
      <li
        key={isGhost && ghostKey ? `departing-${ghostKey}` : item.id}
        className={`a3-card rc-card${item.urgent ? " is-urgent" : ""}${isPending ? " is-pending" : ""}${
          moreOpen || snoozeOpenId === item.id ? " is-menu-open" : ""
        }${ghost ? ` is-completing phase-${ghost}` : ""}`}
        data-testid={isGhost ? `rc-departing-${item.id}` : unhandled ? `reminder-${item.id}` : `rc-item-${item.id}`}
        data-completing={ghost}
      >
        <div className="rc-card-top">
          <button
            type="button"
            className="item-check"
            aria-label={t(`完成 ${item.title}`, `Complete ${item.title}`)}
            disabled={busy}
            onClick={() => {
              if (!isGhost) void onCompleteItem(item, isPending, unhandled?.key);
            }}
          >
            <span className="check-circle" aria-hidden="true" />
          </button>

          <div className="rc-card-main">
            <div className="rc-card-title-row">
              <span className="rc-card-title">
                {isGhost ? <span className="strike-text">{item.title}</span> : item.title}
              </span>
              {item.urgent ? <span className="rc-badge is-urgent">{t("重要", "Important")}</span> : null}
            </div>
            <div className="rc-card-meta">
              <button
                type="button"
                className={`rc-time-pill${
                  item.remindAt !== null
                    ? isPending
                      ? " is-overdue"
                      : " is-remind"
                    : ""
                }`}
                aria-label={t(`修改提醒 ${item.title}`, `Edit reminder ${item.title}`)}
                title={
                  item.remindAt !== null
                    ? formatDateTime(item.remindAt)
                    : t("设置提醒时间", "Set reminder time")
                }
                onClick={() => setEditingId((cur) => (cur === item.id ? null : item.id))}
              >
                {item.remindAt !== null ? (
                  <>
                    🔔{" "}
                    {showDayBadge
                      ? `${relativeDayLabel(msToIsoDate(item.remindAt), today)} ${formatTime(item.remindAt)}`
                      : formatTime(item.remindAt)}
                    {countdown ? ` · ${countdown}` : ""}
                  </>
                ) : (
                  <>{t("+ 设提醒", "+ Set reminder")}</>
                )}
              </button>
              {repeatLabel ? (
                <span className="rc-badge is-repeat">↻ {repeatLabel}</span>
              ) : null}
              {unhandled?.missed ? (
                <span className="rc-badge is-missed">{t("错过的提醒", "Missed reminder")}</span>
              ) : isPending && item.planDay && item.planDay < today ? (
                <span className="rc-badge is-missed">
                  {t(`原定 ${formatCalendarDay(item.planDay)}`, `Originally due ${formatCalendarDay(item.planDay)}`)}
                </span>
              ) : null}
            </div>
          </div>

          <div className="a3-card-more">
            <button
              type="button"
              className="icon-btn note-more-btn a3-more-btn"
              aria-label={t(`更多 ${item.title}`, `More actions for ${item.title}`)}
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              disabled={busy}
              onClick={(event) => {
                event.stopPropagation();
                if (isGhost) return;
                setSnoozeOpenId(null);
                setMoreMenuId((cur) => (cur === item.id ? null : item.id));
              }}
            >
              ⋯
            </button>
            {moreOpen ? (
              <div
                className="note-more-menu a3-more-menu"
                role="menu"
                aria-label={t(`提醒操作 ${item.title}`, `Reminder actions for ${item.title}`)}
                onClick={(event) => event.stopPropagation()}
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMoreMenuId(null);
                    setEditingId((cur) => (cur === item.id ? null : item.id));
                  }}
                >
                  {t("修改提醒与时间", "Edit reminder and time")}
                </button>
                {onToggleUrgent ? (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuId(null);
                      void onToggleUrgent(item);
                    }}
                  >
                    {item.urgent ? t("取消重要", "Unmark important") : t("设为重要", "Mark as important")}
                  </button>
                ) : null}
                {item.noteId ? (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuId(null);
                      onOpenSource(item);
                    }}
                  >
                    {t("查看关联便签", "View linked note")}
                  </button>
                ) : null}
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMoreMenuId(null);
                    onJumpToDay(itemDay);
                  }}
                >
                  {t("跳至所属日期", "Go to date")}
                </button>
                {item.repeatRule ? (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuId(null);
                        void onSkipRecurring(item);
                      }}
                    >
                      {t("跳过本次", "Skip this occurrence")}
                    </button>
                    {onStopRepeat ? (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMoreMenuId(null);
                          void onStopRepeat(item);
                        }}
                      >
                        {t("停止重复", "Stop repeating")}
                      </button>
                    ) : null}
                    {onDeleteOccurrence ? (
                      <button
                        type="button"
                        role="menuitem"
                        className="danger"
                        onClick={() => {
                          setMoreMenuId(null);
                          void onDeleteOccurrence(item);
                        }}
                      >
                        {t("只删本次", "Delete this occurrence only")}
                      </button>
                    ) : null}
                    {onDeleteSeries ? (
                      <button
                        type="button"
                        role="menuitem"
                        className="danger"
                        onClick={() => {
                          setMoreMenuId(null);
                          void onDeleteSeries(item);
                        }}
                      >
                        {t("删除整个系列…", "Delete entire series…")}
                      </button>
                    ) : null}
                  </>
                ) : onDeleteItem ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="danger"
                    onClick={() => {
                      setMoreMenuId(null);
                      void onDeleteItem(item);
                    }}
                  >
                    {t("删除提醒", "Delete reminder")}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>

        {isPending || item.repeatRule ? (
          <div className="rc-card-actions">
            {isPending ? (
              <>
                <button
                  type="button"
                  className="btn tiny primary"
                  disabled={busy}
                  onClick={() => void onCompleteItem(item, true, unhandled?.key)}
                >
                  {t("完成", "Complete")}
                </button>
                {renderSnoozeControl(item, unhandled)}
                <button
                  type="button"
                  className="btn tiny"
                  disabled={busy}
                  onClick={() => setEditingId((cur) => (cur === item.id ? null : item.id))}
                >
                  {t("改期", "Reschedule")}
                </button>
                {unhandled ? (
                  <>
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => onOpenSource(item)}
                    >
                      {t("查看来源", "View source")}
                    </button>
                    <button
                      type="button"
                      className="link-btn"
                      aria-label={t(`关闭提醒 ${item.title}`, `Dismiss reminder ${item.title}`)}
                      onClick={() => void onDismissUnhandled(unhandled)}
                    >
                      {t("关闭", "Close")}
                    </button>
                  </>
                ) : null}
              </>
            ) : item.repeatRule ? (
              <button
                type="button"
                className="link-btn rc-skip-btn"
                disabled={busy}
                title={t(
                  "不标记完成，直接推进到下一个重复周期",
                  "Skip without completing and advance to the next occurrence",
                )}
                onClick={() => void onSkipRecurring(item)}
              >
                {t("跳过本次", "Skip this occurrence")}
              </button>
            ) : null}
          </div>
        ) : null}

        {isEditing ? (
          <div className="rc-inline-picker">
            <ReminderPicker
              planDay={itemDay}
              dueAt={item.dueAt}
              dueDay={item.dueDay}
              remindAt={item.remindAt}
              remindOffsetMin={item.remindOffsetMin ?? null}
              repeatRule={item.repeatRule ?? null}
              urgent={Boolean(item.urgent)}
              allowRepeat={item.kind === "todo"}
              tz={item.tz}
              onChange={async (next) => {
                await onUpdateReminder(item, next);
                setEditingId(null);
              }}
              onClose={() => setEditingId(null)}
            />
          </div>
        ) : null}
      </li>
    );
  };

  const matchFilter = (item: Item, isPending: boolean) => {
    if (filter === "pending") return isPending;
    if (filter === "recurring") return Boolean(item.repeatRule);
    return true;
  };

  const filteredPending = pendingEntries.filter((e) => matchFilter(e.item, true));
  const filteredToday = todayList.filter((i) => matchFilter(i, false));
  const filteredTomorrow = tomorrowList.filter((i) => matchFilter(i, false));
  const filteredWeek = weekList.filter((i) => matchFilter(i, false));
  const filteredLater = laterList.filter((i) => matchFilter(i, false));

  const visiblePending = filteredPending.filter((entry) => !departingById.has(entry.item.id));
  const visibleToday = filteredToday.filter((item) => !departingById.has(item.id));
  const visibleTomorrow = filteredTomorrow.filter((item) => !departingById.has(item.id));
  const visibleWeek = filteredWeek.filter((item) => !departingById.has(item.id));
  const visibleLater = filteredLater.filter((item) => !departingById.has(item.id));
  const visibleDone = doneList.filter((item) => !departingById.has(item.id));

  const pendingGroupCount = visiblePending.length + ghostBuckets.pending.length;
  const todayGroupCount = visibleToday.length + ghostBuckets.today.length;
  const tomorrowGroupCount = visibleTomorrow.length + ghostBuckets.tomorrow.length;
  const weekGroupCount = visibleWeek.length + ghostBuckets.week.length;
  const laterGroupCount = visibleLater.length + ghostBuckets.later.length;

  const visibleCount =
    pendingGroupCount + todayGroupCount + tomorrowGroupCount + weekGroupCount + laterGroupCount;

  return (
    <section
      className="reminders-center upcoming-view"
      aria-label={t("提醒中心", "Reminders")}
    >
      <header className="rc-head">
        <div className="rc-head-title">
          <strong>{t("提醒中心", "Reminders")}</strong>
          <span className="muted small">{t(`共 ${openTotal} 项`, `${openTotal} items`)}</span>
        </div>
        <div className="rc-filter-bar" role="tablist" aria-label={t("提醒筛选", "Filter reminders")}>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "all"}
            className={`rc-filter-pill${filter === "all" ? " is-active" : ""}`}
            onClick={() => setFilter("all")}
          >
            {t("全部", "All")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "pending"}
            className={`rc-filter-pill${filter === "pending" ? " is-active" : ""}${
              pendingEntries.length > 0 ? " has-alert" : ""
            }`}
            onClick={() => setFilter("pending")}
          >
            {t("待处理", "Pending")}{pendingEntries.length > 0 ? ` ${pendingEntries.length}` : ""}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "recurring"}
            className={`rc-filter-pill${filter === "recurring" ? " is-active" : ""}`}
            onClick={() => setFilter("recurring")}
          >
            {t("重复", "Recurring")}{recurringTotal > 0 ? ` ${recurringTotal}` : ""}
          </button>
        </div>
      </header>

      <form
        className="rc-quick-add"
        onSubmit={(event) => {
          event.preventDefault();
          void handleQuickSubmit();
        }}
      >
        <div className="rc-quick-input-row">
          <input
            type="text"
            className="rc-quick-input"
            aria-label={t("快速新建提醒", "Quick add reminder")}
            placeholder={t(
              "添加提醒，如「明早9点 交报销单」…",
              "Add a reminder, e.g. “Submit expense report tomorrow 9am”…",
            )}
            value={quickText}
            disabled={submitting}
            onChange={(event) => {
              setQuickText(event.target.value);
              if (nlpIgnoredFor && event.target.value.trim() !== nlpIgnoredFor) {
                setNlpIgnoredFor(null);
              }
            }}
          />
          <button
            type="submit"
            className="btn tiny primary save-btn rc-quick-submit"
            aria-label={t("提交新提醒", "Add reminder")}
            disabled={!quickText.trim() || submitting}
          >
            <Icon name="enter" />
          </button>
        </div>
        {parsedNlp ? (
          <div
            className="rc-nlp-row"
            role="status"
            aria-label={t("自然语言时间识别", "Natural language time detection")}
          >
            <button
              type="button"
              className="rc-nlp-chip"
              title={t("点击取消自动识别，按纯文字保存", "Click to ignore detected time and save as plain text")}
              onClick={() => setNlpIgnoredFor(quickText.trim())}
            >
              <span>🔔 {parsedNlp.label}</span>
              <span className="rc-nlp-dismiss" aria-hidden="true">×</span>
            </button>
            <button
              type="button"
              className={`rc-urgent-chip${quickUrgent || parsedNlp.urgent ? " is-active" : ""}`}
              aria-pressed={quickUrgent || parsedNlp.urgent}
              onClick={() => setQuickUrgent((v) => !v)}
            >
              {quickUrgent || parsedNlp.urgent
                ? t("✓ 重要", "✓ Important")
                : t("+ 重要", "+ Important")}
            </button>
          </div>
        ) : null}
      </form>

      {loading && visibleCount === 0 ? (
        <p className="empty-hint">{t("正在汇总提醒…", "Loading reminders…")}</p>
      ) : visibleCount === 0 ? (
        <p className="empty-hint">
          {filter === "pending"
            ? t("暂无待处理或已过期的提醒", "No pending or overdue reminders")
            : filter === "recurring"
              ? t(
                  "还没有设置重复提醒，试试输入「每周五17点 发周报」",
                  "No recurring reminders yet. Try “Weekly report every Friday 5pm”",
                )
              : t(
                  "当前没有提醒，可在上方直接输入「明早9点 提醒事项」",
                  "No reminders. Try typing “Remind me tomorrow 9am” above",
                )}
        </p>
      ) : (
        <div className="upcoming-groups">
          {pendingGroupCount > 0 ? (
            <div
              className="upcoming-group"
              role="region"
              aria-label={t("待处理提醒", "Pending reminders")}
            >
              <header className="upcoming-group-head is-overdue">
                <span>{t("待处理 / 已过期", "Pending / Overdue")}</span>
                <span className="count">{pendingGroupCount}</span>
              </header>
              <ul className="upcoming-list">
                {ghostBuckets.pending.map((ghost) =>
                  renderCard(ghost.item, {
                    isPending: true,
                    showDayBadge: true,
                    showCountdown: true,
                    ghost: ghost.phase,
                    ghostKey: ghost.key,
                  }),
                )}
                {visiblePending.map((entry) =>
                  renderCard(entry.item, {
                    isPending: true,
                    unhandled: entry.unhandled ?? unhandledByItemId.get(entry.item.id),
                    showDayBadge: true,
                    showCountdown: true,
                  }),
                )}
              </ul>
            </div>
          ) : null}

          {todayGroupCount > 0 ? (
            <div className="upcoming-group">
              <header className="upcoming-group-head">
                <button
                  type="button"
                  className="upcoming-day-link"
                  onClick={() => onJumpToDay(today)}
                >
                  <strong>{t("今天", "Today")}</strong>
                  <span className="muted small">{weekdayLabel(today)}</span>
                </button>
                <span className="count">{todayGroupCount}</span>
              </header>
              <ul className="upcoming-list">
                {ghostBuckets.today.map((ghost) =>
                  renderCard(ghost.item, {
                    showCountdown: true,
                    ghost: ghost.phase,
                    ghostKey: ghost.key,
                  }),
                )}
                {visibleToday.map((item) => renderCard(item, { showCountdown: true }))}
              </ul>
            </div>
          ) : null}

          {tomorrowGroupCount > 0 ? (
            <div className="upcoming-group">
              <header className="upcoming-group-head">
                <button
                  type="button"
                  className="upcoming-day-link"
                  onClick={() => onJumpToDay(addDays(today, 1))}
                >
                  <strong>{t("明天", "Tomorrow")}</strong>
                  <span className="muted small">{weekdayLabel(addDays(today, 1))}</span>
                </button>
                <span className="count">{tomorrowGroupCount}</span>
              </header>
              <ul className="upcoming-list">
                {ghostBuckets.tomorrow.map((ghost) =>
                  renderCard(ghost.item, { ghost: ghost.phase, ghostKey: ghost.key }),
                )}
                {visibleTomorrow.map((item) => renderCard(item))}
              </ul>
            </div>
          ) : null}

          {weekGroupCount > 0 ? (
            <div className="upcoming-group">
              <header className="upcoming-group-head">
                <strong>{t("未来 7 天", "Next 7 days")}</strong>
                <span className="count">{weekGroupCount}</span>
              </header>
              <ul className="upcoming-list">
                {ghostBuckets.week.map((ghost) =>
                  renderCard(ghost.item, {
                    showDayBadge: true,
                    ghost: ghost.phase,
                    ghostKey: ghost.key,
                  }),
                )}
                {visibleWeek.map((item) => renderCard(item, { showDayBadge: true }))}
              </ul>
            </div>
          ) : null}

          {laterGroupCount > 0 ? (
            <details className="rc-fold-group" open={ghostBuckets.later.length > 0 || undefined}>
              <summary className="rc-fold-summary">
                <span>{t("更远计划", "Later")}</span>
                <span className="count">{laterGroupCount}</span>
              </summary>
              <ul className="upcoming-list">
                {ghostBuckets.later.map((ghost) =>
                  renderCard(ghost.item, {
                    showDayBadge: true,
                    ghost: ghost.phase,
                    ghostKey: ghost.key,
                  }),
                )}
                {visibleLater.map((item) => renderCard(item, { showDayBadge: true }))}
              </ul>
            </details>
          ) : null}
        </div>
      )}

      {filter === "all" && visibleDone.length > 0 ? (
        <details className="rc-fold-group rc-done-group">
          <summary className="rc-fold-summary">
            <span>{t("已完成提醒", "Completed reminders")}</span>
            <span className="count">{visibleDone.length}</span>
          </summary>
          <ul className="upcoming-list">
            {visibleDone.map((item) => {
              const busy = busyKeys.has(`item:${item.id}`);
              const doneMoreOpen = moreMenuId === item.id;
              const itemDay = effectiveItemDay(item) ?? today;
              return (
                <li
                  key={item.id}
                  className={`a3-card rc-card is-done${doneMoreOpen ? " is-menu-open" : ""}`}
                >
                  <div className="rc-card-top">
                    <input
                      type="checkbox"
                      checked
                      disabled={busy}
                      aria-label={t(`重新打开 ${item.title}`, `Reopen ${item.title}`)}
                      onChange={() => void onReopenItem(item)}
                    />
                    <div className="rc-card-main">
                      <span className="rc-card-title is-struck">{item.title}</span>
                      {item.repeatRule ? (
                        <span className="rc-badge is-repeat">
                          ↻ {formatRepeatSummary(item.repeatRule)}
                        </span>
                      ) : null}
                    </div>
                    <div className="a3-card-more">
                      <button
                        type="button"
                        className="icon-btn note-more-btn a3-more-btn"
                        aria-label={t(`更多 ${item.title}`, `More actions for ${item.title}`)}
                        aria-haspopup="menu"
                        aria-expanded={doneMoreOpen}
                        disabled={busy}
                        onClick={(event) => {
                          event.stopPropagation();
                          setMoreMenuId((cur) => (cur === item.id ? null : item.id));
                        }}
                      >
                        ⋯
                      </button>
                      {doneMoreOpen ? (
                        <div
                          className="note-more-menu a3-more-menu"
                          role="menu"
                          aria-label={t(`已完成提醒操作 ${item.title}`, `Completed reminder actions for ${item.title}`)}
                          onClick={(event) => event.stopPropagation()}
                        >
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setMoreMenuId(null);
                              void onReopenItem(item);
                            }}
                          >
                            {t("重新打开", "Reopen")}
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setMoreMenuId(null);
                              onJumpToDay(itemDay);
                            }}
                          >
                            {t("跳至所属日期", "Go to date")}
                          </button>
                          {onDeleteItem ? (
                            <button
                              type="button"
                              role="menuitem"
                              className="danger"
                              onClick={() => {
                                setMoreMenuId(null);
                                void onDeleteItem(item);
                              }}
                            >
                              {t("删除提醒", "Delete reminder")}
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
