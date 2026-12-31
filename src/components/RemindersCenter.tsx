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
          title="推迟 10 分钟后再次提醒"
          onClick={() => {
            setSnoozeOpenId(null);
            void onSnoozeItem(item, 10, unhandled?.key);
          }}
        >
          10 分钟后提醒
        </button>
        <button
          type="button"
          className="btn tiny rc-snooze-caret"
          aria-label={`更多推迟选项 ${item.title}`}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={busy}
          onClick={() => setSnoozeOpenId((cur) => (cur === item.id ? null : item.id))}
        >
          ▾
        </button>
        {open ? (
          <div className="rc-snooze-menu" role="menu" aria-label={`推迟 ${item.title}`}>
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
    } = {},
  ) => {
    const { isPending = false, unhandled, showDayBadge = false, showCountdown = false } = options;
    const busy = busyKeys.has(`item:${item.id}`);
    const repeatLabel = item.repeatRule ? formatRepeatSummary(item.repeatRule) : null;
    const isEditing = editingId === item.id;
    const moreOpen = moreMenuId === item.id;
    const itemDay = effectiveItemDay(item) ?? today;
    const countdown =
      showCountdown && item.remindAt !== null ? formatRelativeCountdown(item.remindAt, nowTick) : "";

    return (
      <li
        key={item.id}
        className={`a3-card rc-card${item.urgent ? " is-urgent" : ""}${isPending ? " is-pending" : ""}${
          moreOpen || snoozeOpenId === item.id ? " is-menu-open" : ""
        }`}
        data-testid={unhandled ? `reminder-${item.id}` : `rc-item-${item.id}`}
      >
        <div className="rc-card-top">
          <button
            type="button"
            className="item-check"
            aria-label={`完成 ${item.title}`}
            disabled={busy}
            onClick={() => void onCompleteItem(item, isPending, unhandled?.key)}
          >
            <span className="check-circle" aria-hidden="true" />
          </button>

          <div className="rc-card-main">
            <div className="rc-card-title-row">
              <span className="rc-card-title">{item.title}</span>
              {item.urgent ? <span className="rc-badge is-urgent">重要</span> : null}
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
                aria-label={`修改提醒 ${item.title}`}
                title={item.remindAt !== null ? formatDateTime(item.remindAt) : "设置提醒时间"}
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
                  <>+ 设提醒</>
                )}
              </button>
              {repeatLabel ? (
                <span className="rc-badge is-repeat">↻ {repeatLabel}</span>
              ) : null}
              {unhandled?.missed ? (
                <span className="rc-badge is-missed">错过的提醒</span>
              ) : isPending && item.planDay && item.planDay < today ? (
                <span className="rc-badge is-missed">原定 {formatCalendarDay(item.planDay)}</span>
              ) : null}
            </div>
          </div>

          <div className="a3-card-more">
            <button
              type="button"
              className="icon-btn note-more-btn a3-more-btn"
              aria-label={`更多 ${item.title}`}
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              disabled={busy}
              onClick={(event) => {
                event.stopPropagation();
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
                aria-label={`提醒操作 ${item.title}`}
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
                  修改提醒与时间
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
                    {item.urgent ? "取消重要" : "设为重要"}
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
                    查看关联便签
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
                  跳至所属日期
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
                      跳过本次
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
                        停止重复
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
                        只删本次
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
                        删除整个系列…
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
                    删除提醒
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
                  完成
                </button>
                {renderSnoozeControl(item, unhandled)}
                <button
                  type="button"
                  className="btn tiny"
                  disabled={busy}
                  onClick={() => setEditingId((cur) => (cur === item.id ? null : item.id))}
                >
                  改期
                </button>
                {unhandled ? (
                  <>
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => onOpenSource(item)}
                    >
                      查看来源
                    </button>
                    <button
                      type="button"
                      className="link-btn"
                      aria-label={`关闭提醒 ${item.title}`}
                      onClick={() => void onDismissUnhandled(unhandled)}
                    >
                      关闭
                    </button>
                  </>
                ) : null}
              </>
            ) : item.repeatRule ? (
              <button
                type="button"
                className="link-btn rc-skip-btn"
                disabled={busy}
                title="不标记完成，直接推进到下一个重复周期"
                onClick={() => void onSkipRecurring(item)}
              >
                跳过本次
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

  const visibleCount =
    filteredPending.length +
    filteredToday.length +
    filteredTomorrow.length +
    filteredWeek.length +
    filteredLater.length;

  return (
    <section className="reminders-center upcoming-view" aria-label="提醒中心">
      <header className="rc-head">
        <div className="rc-head-title">
          <strong>提醒中心</strong>
          <span className="muted small">共 {openTotal} 项</span>
        </div>
        <div className="rc-filter-bar" role="tablist" aria-label="提醒筛选">
          <button
            type="button"
            role="tab"
            aria-selected={filter === "all"}
            className={`rc-filter-pill${filter === "all" ? " is-active" : ""}`}
            onClick={() => setFilter("all")}
          >
            全部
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
            待处理{pendingEntries.length > 0 ? ` ${pendingEntries.length}` : ""}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "recurring"}
            className={`rc-filter-pill${filter === "recurring" ? " is-active" : ""}`}
            onClick={() => setFilter("recurring")}
          >
            重复{recurringTotal > 0 ? ` ${recurringTotal}` : ""}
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
            aria-label="快速新建提醒"
            placeholder="添加提醒，如「明早9点 交报销单」…"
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
            aria-label="提交新提醒"
            disabled={!quickText.trim() || submitting}
          >
            <Icon name="enter" />
          </button>
        </div>
        {parsedNlp ? (
          <div className="rc-nlp-row" role="status" aria-label="自然语言时间识别">
            <button
              type="button"
              className="rc-nlp-chip"
              title="点击取消自动识别，按纯文字保存"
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
              {quickUrgent || parsedNlp.urgent ? "✓ 重要" : "+ 重要"}
            </button>
          </div>
        ) : null}
      </form>

      {loading && visibleCount === 0 ? (
        <p className="empty-hint">正在汇总提醒…</p>
      ) : visibleCount === 0 ? (
        <p className="empty-hint">
          {filter === "pending"
            ? "暂无待处理或已过期的提醒"
            : filter === "recurring"
              ? "还没有设置重复提醒，试试输入「每周五17点 发周报」"
              : "当前没有提醒，可在上方直接输入「明早9点 提醒事项」"}
        </p>
      ) : (
        <div className="upcoming-groups">
          {filteredPending.length > 0 ? (
            <div className="upcoming-group" role="region" aria-label="待处理提醒">
              <header className="upcoming-group-head is-overdue">
                <span>待处理 / 已过期</span>
                <span className="count">{filteredPending.length}</span>
              </header>
              <ul className="upcoming-list">
                {filteredPending.map((entry) =>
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

          {filteredToday.length > 0 ? (
            <div className="upcoming-group">
              <header className="upcoming-group-head">
                <button
                  type="button"
                  className="upcoming-day-link"
                  onClick={() => onJumpToDay(today)}
                >
                  <strong>今天</strong>
                  <span className="muted small">{weekdayLabel(today)}</span>
                </button>
                <span className="count">{filteredToday.length}</span>
              </header>
              <ul className="upcoming-list">
                {filteredToday.map((item) => renderCard(item, { showCountdown: true }))}
              </ul>
            </div>
          ) : null}

          {filteredTomorrow.length > 0 ? (
            <div className="upcoming-group">
              <header className="upcoming-group-head">
                <button
                  type="button"
                  className="upcoming-day-link"
                  onClick={() => onJumpToDay(addDays(today, 1))}
                >
                  <strong>明天</strong>
                  <span className="muted small">{weekdayLabel(addDays(today, 1))}</span>
                </button>
                <span className="count">{filteredTomorrow.length}</span>
              </header>
              <ul className="upcoming-list">
                {filteredTomorrow.map((item) => renderCard(item))}
              </ul>
            </div>
          ) : null}

          {filteredWeek.length > 0 ? (
            <div className="upcoming-group">
              <header className="upcoming-group-head">
                <strong>未来 7 天</strong>
                <span className="count">{filteredWeek.length}</span>
              </header>
              <ul className="upcoming-list">
                {filteredWeek.map((item) => renderCard(item, { showDayBadge: true }))}
              </ul>
            </div>
          ) : null}

          {filteredLater.length > 0 ? (
            <details className="rc-fold-group">
              <summary className="rc-fold-summary">
                <span>更远计划</span>
                <span className="count">{filteredLater.length}</span>
              </summary>
              <ul className="upcoming-list">
                {filteredLater.map((item) => renderCard(item, { showDayBadge: true }))}
              </ul>
            </details>
          ) : null}
        </div>
      )}

      {filter === "all" && doneList.length > 0 ? (
        <details className="rc-fold-group rc-done-group">
          <summary className="rc-fold-summary">
            <span>已完成提醒</span>
            <span className="count">{doneList.length}</span>
          </summary>
          <ul className="upcoming-list">
            {doneList.map((item) => {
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
                      aria-label={`重新打开 ${item.title}`}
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
                        aria-label={`更多 ${item.title}`}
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
                          aria-label={`已完成提醒操作 ${item.title}`}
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
                            重新打开
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setMoreMenuId(null);
                              onJumpToDay(itemDay);
                            }}
                          >
                            跳至所属日期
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
                              删除提醒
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
