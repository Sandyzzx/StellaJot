import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, events } from "../ipc/client";
import { newOperationId, type ReminderView } from "../ipc/types";
import { formatTime, msToIsoDate, relativeDayLabel, todayIso } from "../lib/format";
import { t } from "../lib/i18n";
import { COMPLETION_SOUND_COALESCE_MS, buildSnoozePresets } from "../lib/reminders";
import { formatRepeatSummary } from "../lib/repeat";

export interface ReminderWindowProps {
  soundEnabled?: boolean;
  completionSoundEnabled?: boolean;
  urgentNagEnabled?: boolean;
  reduceMotion?: boolean;
  /** 测试注入：自动收起停留毫秒数，默认 15000。 */
  stayMs?: number;
}

type ReminderDeparturePhase = "strike" | "wipe" | "collapse";
interface DepartingReminder {
  key: string;
  entry: ReminderView;
  phase: ReminderDeparturePhase;
}
const REMINDER_STRIKE_MS = 180;
const REMINDER_WIPE_RIGHT_MS = 340;
const REMINDER_COLLAPSE_MS = 200;
const REMINDER_DEPARTURE_TOTAL_MS =
  REMINDER_STRIKE_MS + REMINDER_WIPE_RIGHT_MS + REMINDER_COLLAPSE_MS + 30;

export function missedDurationLabel(overdueMs: number): string {
  if (overdueMs >= 3_600_000) {
    const hours = Math.floor(overdueMs / 3_600_000);
    const minutes = Math.floor((overdueMs % 3_600_000) / 60_000);
    return minutes > 0
      ? t(`已错过 ${hours} 小时 ${minutes} 分钟`, `Missed by ${hours} h ${minutes} min`)
      : t(`已错过 ${hours} 小时`, `Missed by ${hours} h`);
  }
  if (overdueMs >= 60_000) {
    return t(
      `已错过 ${Math.floor(overdueMs / 60_000)} 分钟`,
      `Missed by ${Math.floor(overdueMs / 60_000)} min`,
    );
  }
  return t("刚刚到期", "Just due");
}

export function reminderCardTitle(items: ReminderView[]): string {
  if (items.length === 0) return t("星便签 · 提醒", "StellaJot · Reminder");
  if (items.length > 1) {
    return t(`星便签 · ${items.length} 条提醒`, `StellaJot · ${items.length} reminders`);
  }
  return t(
    `星便签 · ${formatTime(items[0]!.remindAt)} 提醒`,
    `StellaJot · Reminder at ${formatTime(items[0]!.remindAt)}`,
  );
}

export function reminderSecondaryLine(item: ReminderView): string {
  const today = todayIso();
  const repeatPart = item.item.repeatRule ? ` · ↻ ${formatRepeatSummary(item.item.repeatRule)}` : "";
  const missedPrev = item.item.previousMissed ? t(" · 上次未完成", " · Unfinished last time") : "";
  if (item.item.dueAt) {
    return t(
      `截止 ${relativeDayLabel(msToIsoDate(item.item.dueAt), today)} ${formatTime(item.item.dueAt)}${repeatPart}${missedPrev}`,
      `Due ${relativeDayLabel(msToIsoDate(item.item.dueAt), today)} ${formatTime(item.item.dueAt)}${repeatPart}${missedPrev}`,
    );
  }
  if (item.missed || item.overdueMs > 60_000) return `${missedDurationLabel(item.overdueMs)}${repeatPart}${missedPrev}`;
  return t(
    `提醒 ${relativeDayLabel(msToIsoDate(item.remindAt), today)} ${formatTime(item.remindAt)}${repeatPart}${missedPrev}`,
    `Reminder ${relativeDayLabel(msToIsoDate(item.remindAt), today)} ${formatTime(item.remindAt)}${repeatPart}${missedPrev}`,
  );
}

function BellGlyph() {
  return (
    <svg className="reminder-bell" viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <path
        fill="var(--reminder-highlight, #FFE095)"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
        d="M10 2.4a5.1 5.1 0 0 0-5.1 5.1v3.1L3.4 13.2a.7.7 0 0 0 .62 1.03h11.96a.7.7 0 0 0 .62-1.03l-1.5-2.6V7.5A5.1 5.1 0 0 0 10 2.4Zm0 15.2a2.1 2.1 0 0 0 2-1.45H8A2.1 2.1 0 0 0 10 17.6Z"
      />
    </svg>
  );
}

/**
 * A.1 独立置顶提醒小窗（约 308×140，底部右侧，无焦点显示）。
 * 内容渲染并可见后回执 → 记为已展示；同一批一张汇总卡只响一次；15 秒无交互收起为「未处理」。
 */
export function ReminderWindow({
  soundEnabled = true,
  completionSoundEnabled = true,
  urgentNagEnabled = true,
  reduceMotion = false,
  stayMs = 15_000,
}: ReminderWindowProps) {
  const [items, setItems] = useState<ReminderView[]>([]);
  const [departing, setDeparting] = useState<DepartingReminder[]>([]);
  const [completing, setCompleting] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [snoozeMenuOpen, setSnoozeMenuOpen] = useState(false);
  const [paused, setPaused] = useState(false);
  const [showTick, setShowTick] = useState(0);
  const keysRef = useRef<string[]>([]);
  const departingRef = useRef<DepartingReminder[]>([]);
  const departureTimersRef = useRef<number[]>([]);
  const completingRef = useRef(false);
  const pendingDepartureSyncRef = useRef(false);
  const soundedRef = useRef(false);
  const cycleRef = useRef(0);
  const remainingRef = useRef(stayMs);
  const quittingRef = useRef(false);
  const lastCompletionSoundAtRef = useRef(0);

  const clearDepartureTimers = useCallback(() => {
    for (const timer of departureTimersRef.current) window.clearTimeout(timer);
    departureTimersRef.current = [];
  }, []);

  const sortedItems = useMemo(
    () => [...items].sort((a, b) => a.remindAt - b.remindAt || a.key.localeCompare(b.key)),
    [items],
  );
  const closingDeparture = sortedItems.length === 0 && departing.length > 0 ? departing : null;
  const closing = closingDeparture !== null;
  const displayItems = closing
    ? closingDeparture.map((entry) => entry.entry)
    : sortedItems;
  const closingPhase = closing ? closingDeparture[0]?.phase ?? null : null;
  const hasUrgent = useMemo(
    () => sortedItems.some((entry) => Boolean(entry.item.urgent)),
    [sortedItems],
  );
  const displayHasUrgent = useMemo(
    () => displayItems.some((entry) => Boolean(entry.item.urgent)),
    [displayItems],
  );
  keysRef.current = sortedItems.map((item) => item.key);

  const hideAndClear = useCallback(() => {
    clearDepartureTimers();
    departingRef.current = [];
    completingRef.current = false;
    pendingDepartureSyncRef.current = false;
    setCompleting(false);
    setDeparting([]);
    setItems([]);
    setExpanded(false);
    setSnoozeMenuOpen(false);
    setPaused(false);
    remainingRef.current = stayMs;
    void api.reminderHide().catch(() => undefined);
  }, [clearDepartureTimers, stayMs]);

  const refreshActive = useCallback(async (extraPending = false) => {
    if (completingRef.current) return;
    const keys = keysRef.current;
    if (keys.length === 0) return;
    try {
      const active = await api.reminderActive(keys);
      let merged = Array.isArray(active) ? active : [];
      if (extraPending) {
        const pending = await api.reminderPending().catch(() => [] as ReminderView[]);
        if (Array.isArray(pending) && pending.length > 0) {
          const map = new Map(merged.map((item) => [item.key, item]));
          for (const item of pending) map.set(item.key, item);
          merged = Array.from(map.values());
        }
      }
      if (merged.length === 0) {
        if (!quittingRef.current && departingRef.current.length === 0) hideAndClear();
      } else {
        setItems(merged);
      }
    } catch {
      // 读取失败保留当前显示，等待下一事件
    }
  }, [hideAndClear]);

  const receiveShow = useCallback(async () => {
    try {
      const pending = await api.reminderPending();
      if (!Array.isArray(pending) || pending.length === 0) return;
      const hadItems = keysRef.current.length > 0;
      if (!hadItems) {
        cycleRef.current += 1;
        soundedRef.current = false;
        remainingRef.current = stayMs;
        setExpanded(false);
        void api.reminderSetExpanded(false).catch(() => undefined);
      }
      // 后端重试显示时递增 tick，允许前端重新回执（避免一次 IPC 偶发失败只能等兜底）。
      setShowTick((tick) => tick + 1);
      setItems((previous) => {
        const map = new Map(previous.map((item) => [item.key, item]));
        for (const item of pending) map.set(item.key, item);
        return Array.from(map.values());
      });
    } catch {
      // 忽略
    }
  }, [stayMs]);

  useEffect(() => {
    let alive = true;
    const unlisteners: Array<() => void> = [];
    const bind = async () => {
      try {
        const bindings = await Promise.all([
          events.onReminderShow(() => {
            if (alive) void receiveShow();
          }),
          events.onReminderChanged(() => {
            if (alive) void refreshActive(true);
          }),
          events.onItemChanged(() => {
            if (alive) void refreshActive(false);
          }),
          events.onNoteChanged(() => {
            if (alive) void refreshActive(false);
          }),
        ]);
        if (!alive) {
          bindings.forEach((off) => off());
          return;
        }
        unlisteners.push(...bindings);
        // 首次创建时 show 事件可能早于前端挂载。先订阅，再补读一次。
        if (document.visibilityState === "visible") void receiveShow();
      } catch {
        // 测试/预览环境无事件总线时忽略
      }
    };
    void bind();
    // 后续复用窗口时从本机队列补读。
    const onVisible = () => {
      if (document.visibilityState === "visible") void receiveShow();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", onVisible);
      unlisteners.forEach((off) => off());
    };
  }, [receiveShow, refreshActive]);

  // 回执：等提醒窗内容渲染并可见后才确认送达（pending → displayed）。
  useEffect(() => {
    const pending = sortedItems.filter((item) => item.state === "pending");
    if (pending.length === 0) return undefined;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return undefined;
    let cancelled = false;
    const ack = () => {
      if (cancelled || document.visibilityState === "hidden") return;
      const keys = pending.map((item) => item.key);
      void api
        .reminderAckDisplay(keys)
        .then((views) => {
          if (cancelled) return;
          if (Array.isArray(views) && views.length > 0) {
            setItems((previous) => {
              const map = new Map(previous.map((item) => [item.key, item]));
              for (const view of views) map.set(view.key, view);
              return Array.from(map.values());
            });
          }
          if (views?.length && !soundedRef.current) {
            soundedRef.current = true;
            if (soundEnabled) void api.playReminderSound().catch(() => undefined);
          }
        })
        .catch(() => undefined);
    };
    // 动画帧和定时器各自分配编号，误把帧编号交给 clearTimeout 会取消停留倒计时。
    if (typeof window.requestAnimationFrame !== "function") {
      const timer = window.setTimeout(ack, 16);
      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }
    let raf = window.requestAnimationFrame(() => {
      raf = window.requestAnimationFrame(ack);
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(raf);
    };
    // 只在待回执键变化/暂停恢复时触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sortedItems.map((item) => `${item.key}:${item.state}`).join("|"), showTick, soundEnabled]);

  // 停留 15 秒；悬停、聚焦、推迟菜单展开、离场动画或包含「强提醒」时不自动收起。
  useEffect(() => {
    if (
      sortedItems.length === 0 ||
      departing.length > 0 ||
      completing ||
      paused ||
      snoozeMenuOpen ||
      hasUrgent
    ) {
      return undefined;
    }
    const cycle = cycleRef.current;
    const started = Date.now();
    const wait = Math.max(50, remainingRef.current);
    const timer = window.setTimeout(() => {
      if (cycle !== cycleRef.current) return;
      remainingRef.current = stayMs;
      hideAndClear();
    }, wait);
    return () => {
      window.clearTimeout(timer);
      if (cycle === cycleRef.current) {
        remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - started));
      }
    };
  }, [sortedItems.length > 0, departing.length > 0, completing, paused, expanded, snoozeMenuOpen, hasUrgent, hideAndClear, stayMs]);

  useEffect(() => () => clearDepartureTimers(), [clearDepartureTimers]);

  // 离场动画全部结束后再收起窗口或同步剩余提醒。
  useEffect(() => {
    if (departing.length > 0 || !pendingDepartureSyncRef.current) return;
    pendingDepartureSyncRef.current = false;
    completingRef.current = false;
    setCompleting(false);
    if (items.length === 0) {
      hideAndClear();
      return;
    }
    void refreshActive(true);
  }, [departing, items, hideAndClear, refreshActive]);

  // 强提醒常驻未处理时，若用户开启了「强提醒二次轻提示」，每 3 分钟轻响一次。
  useEffect(() => {
    if (!hasUrgent || !urgentNagEnabled || !soundEnabled || sortedItems.length === 0) return undefined;
    const timer = window.setInterval(() => {
      void api.playReminderSound().catch(() => undefined);
    }, 180_000);
    return () => window.clearInterval(timer);
  }, [hasUrgent, urgentNagEnabled, soundEnabled, sortedItems.length]);

  const toggleExpanded = () => {
    const next = !expanded;
    setExpanded(next);
    void api.reminderSetExpanded(next).catch(() => undefined);
  };

  const resolveKey = useCallback(async (key: string, resolution: "dismissed" | "viewed" | "snoozed" | "completed") => {
    try {
      await api.reminderResolve(key, resolution);
    } catch {
      // 忽略
    }
  }, []);

  const startDeparture = useCallback((completed: ReminderView[]) => {
    if (completed.length === 0) return;
    const keys = new Set(completed.map((entry) => entry.key));
    const begin = [
      ...departingRef.current.filter((entry) => !keys.has(entry.key)),
      ...completed.map((entry) => ({
        key: entry.key,
        entry,
        phase: "strike" as ReminderDeparturePhase,
      })),
    ];
    departingRef.current = begin;
    setDeparting(begin);
    setItems((previous) => previous.filter((entry) => !keys.has(entry.key)));
    setSnoozeMenuOpen(false);
    pendingDepartureSyncRef.current = true;
    const setPhase = (phase: ReminderDeparturePhase) => {
      const next = departingRef.current.map((entry) =>
        keys.has(entry.key) ? { ...entry, phase } : entry,
      );
      departingRef.current = next;
      setDeparting(next);
    };
    const timers = [
      window.setTimeout(() => setPhase("wipe"), REMINDER_STRIKE_MS),
      window.setTimeout(
        () => setPhase("collapse"),
        REMINDER_STRIKE_MS + REMINDER_WIPE_RIGHT_MS,
      ),
      window.setTimeout(() => {
        const next = departingRef.current.filter((entry) => !keys.has(entry.key));
        departingRef.current = next;
        setDeparting(next);
        departureTimersRef.current = [];
      }, REMINDER_DEPARTURE_TOTAL_MS),
    ];
    departureTimersRef.current = timers;
  }, []);

  const dismissAll = async () => {
    quittingRef.current = true;
    const keys = keysRef.current;
    setItems([]);
    await Promise.all(keys.map((key) => resolveKey(key, "dismissed")));
    quittingRef.current = false;
    hideAndClear();
  };

  const snoozeItems = async (targets: ReminderView[], minutes = 10) => {
    setSnoozeMenuOpen(false);
    for (const target of targets) {
      try {
        await api.snoozeReminder(newOperationId(), target.item.id, target.item.version, minutes);
        await resolveKey(target.key, "snoozed");
      } catch {
        // 版本冲突/已完成：交给刷新校验移除失效弹窗
      }
    }
    await refreshActive(true);
  };

  const completeItems = async (targets: ReminderView[]) => {
    if (completingRef.current) return;
    completingRef.current = true;
    setCompleting(true);
    if (reduceMotion) {
      let completedAny = false;
      for (const target of targets) {
        try {
          await api.completeItem(newOperationId(), target.item.id, target.item.version);
          await resolveKey(target.key, "completed");
          completedAny = true;
        } catch {
          // 版本冲突：刷新校验
        }
      }
      if (completedAny && completionSoundEnabled) {
        const now = Date.now();
        if (now - lastCompletionSoundAtRef.current >= COMPLETION_SOUND_COALESCE_MS) {
          lastCompletionSoundAtRef.current = now;
          if (typeof api.playCompletionSound === "function") {
            void Promise.resolve(api.playCompletionSound()).catch(() => undefined);
          }
        }
      }
      completingRef.current = false;
      setCompleting(false);
      await refreshActive(true);
      return;
    }
    const uniqueTargets = targets.filter(
      (target, index, list) => list.findIndex((candidate) => candidate.key === target.key) === index,
    );
    if (uniqueTargets.length === 0) {
      completingRef.current = false;
      setCompleting(false);
      return;
    }
    let completedAny = false;
    const completed: ReminderView[] = [];
    for (const target of uniqueTargets) {
      try {
        await api.completeItem(newOperationId(), target.item.id, target.item.version);
        await resolveKey(target.key, "completed");
        completedAny = true;
        completed.push(target);
      } catch {
        // 版本冲突：刷新校验
      }
    }
    if (!completedAny) {
      completingRef.current = false;
      setCompleting(false);
      await refreshActive(true);
      return;
    }
    if (completedAny && completionSoundEnabled) {
      const now = Date.now();
      if (now - lastCompletionSoundAtRef.current >= COMPLETION_SOUND_COALESCE_MS) {
        lastCompletionSoundAtRef.current = now;
        if (typeof api.playCompletionSound === "function") {
          void Promise.resolve(api.playCompletionSound()).catch(() => undefined);
        }
      }
    }
    startDeparture(completed);
  };

  const locateItem = async (target: ReminderView) => {
    try {
      await api.reminderLocate(target.key);
      setItems([]);
      remainingRef.current = stayMs;
    } catch {
      await resolveKey(target.key, "viewed");
      await refreshActive(false);
    }
  };

  const primary = displayItems[0];
  const total = displayItems.length;
  const missedCount = displayItems.filter((item) => item.missed).length;
  const completionBusy = closing || completing || departing.length > 0;
  const primaryHeadline = primary
    ? total > 1
      ? `${t(`${total} 条提醒`, `${total} reminders`)}${
          missedCount > 0
            ? t(`（${missedCount} 条已错过）`, ` (${missedCount} missed)`)
            : ""
        }`
      : primary.item.title
    : "";
  const batchRows: Array<{ entry: ReminderView; phase?: ReminderDeparturePhase }> = expanded && total > 1
    ? [
        ...sortedItems.map((entry) => ({ entry })),
        ...departing
          .filter((entry) => !sortedItems.some((active) => active.key === entry.key))
          .map((entry) => ({ entry: entry.entry, phase: entry.phase })),
      ]
    : [];
  const extraSnoozePresets = useMemo(
    () => buildSnoozePresets().filter((preset) => preset.minutes !== 10),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [snoozeMenuOpen, showTick],
  );

  return (
    <main
      className={`reminder-window ${reduceMotion ? "reduce-motion" : ""}`}
      role="dialog"
      aria-label={t("到期提醒", "Due reminder")}
      onPointerEnter={() => setPaused(true)}
      onPointerLeave={() => setPaused(false)}
      onFocusCapture={() => setPaused(true)}
      onBlurCapture={() => setPaused(false)}
    >
      <section
        className={`reminder-card ${total > 1 && expanded ? "is-expanded" : ""} ${
          displayHasUrgent ? "is-urgent" : ""
        } ${closing && closingPhase ? `is-completing phase-${closingPhase}` : ""}`}
        data-urgent={displayHasUrgent ? "true" : "false"}
        data-completing={closing && closingPhase ? closingPhase : undefined}
      >
        <header className="reminder-window-head">
          <span className="reminder-bell-wrap" aria-hidden="true">
            <BellGlyph />
          </span>
          <strong className="reminder-window-title">{reminderCardTitle(displayItems)}</strong>
          {displayHasUrgent ? <span className="reminder-urgent-pill">{t("重要", "Important")}</span> : null}
          <button
            type="button"
            className="reminder-close"
            aria-label={t("关闭提醒", "Dismiss reminder")}
            title={
              primary?.item.repeatRule
                ? t(
                    "关闭本次提示（提醒仍未完成，不停止重复）",
                    "Dismiss this alert (reminder stays open; repeating continues)",
                  )
                : t("关闭本次提示（提醒仍未完成）", "Dismiss this alert (reminder stays open)")
            }
            onClick={() => void dismissAll()}
          >
            ×
          </button>
        </header>

        {primary ? (
          <div
            className="reminder-window-body"
            role="button"
            tabIndex={completionBusy ? -1 : 0}
            aria-label={t(`定位原条目 ${primary.item.title}`, `Locate original item ${primary.item.title}`)}
            title={t("点击定位原条目", "Click to locate original item")}
            onClick={() => {
              if (!completionBusy) void locateItem(primary);
            }}
            onKeyDown={(event) => {
              if (completionBusy) return;
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                void locateItem(primary);
              }
            }}
          >
            {total > 1 ? (
              <>
                <p className="reminder-primary-line">
                  {closing ? (
                    <span className="strike-text">{primaryHeadline}</span>
                  ) : (
                    primaryHeadline
                  )}
                </p>
                <p className="reminder-secondary-line">
                  {t(
                    `${primary.item.title} 等 · 最新 ${formatTime(displayItems[total - 1]!.remindAt)}`,
                    `${primary.item.title} and others · Latest ${formatTime(displayItems[total - 1]!.remindAt)}`,
                  )}
                </p>
              </>
            ) : (
              <>
                <p className="reminder-primary-line">
                  {closing ? (
                    <span className="strike-text">{primary.item.title}</span>
                  ) : (
                    primary.item.title
                  )}
                </p>
                <p className="reminder-secondary-line">
                  {reminderSecondaryLine(primary)}
                  {primary.missed ? t(" · 错过的提醒", " · Missed reminder") : ""}
                </p>
              </>
            )}
          </div>
        ) : (
          <div className="reminder-window-body is-empty">
            <p className="reminder-primary-line">{t("正在读取提醒…", "Loading reminders…")}</p>
          </div>
        )}

        {total > 1 ? (
          <button
            type="button"
            className="reminder-expand-btn link-btn"
            aria-expanded={expanded}
            disabled={completionBusy}
            onClick={toggleExpanded}
          >
            {expanded ? t("收起", "Collapse") : t(`展开 ${total} 条`, `Show all ${total}`)}
          </button>
        ) : null}

        {total > 1 && expanded ? (
          <ul className="reminder-batch-list" aria-label={t("本批提醒", "Reminders in this batch")}>
            {batchRows.map(({ entry, phase }) => (
              <li
                key={entry.key}
                className={`reminder-batch-row ${phase ? `is-completing phase-${phase}` : ""}`}
                data-testid={`reminder-row-${entry.item.id}`}
                data-completing={phase || undefined}
              >
                <button
                  type="button"
                  className="reminder-row-title"
                  title={t("定位原条目", "Locate original item")}
                  disabled={Boolean(phase) || completionBusy}
                  onClick={() => {
                    if (!phase && !completionBusy) void locateItem(entry);
                  }}
                >
                  {phase ? <span className="strike-text">{entry.item.title}</span> : entry.item.title}
                </button>
                <span className="reminder-row-meta">{reminderSecondaryLine(entry)}</span>
                <span className="reminder-row-actions">
                  <button
                    type="button"
                    className="btn tiny"
                    aria-label={t(`稍后提醒 ${entry.item.title}`, `Snooze ${entry.item.title}`)}
                    disabled={Boolean(phase) || completionBusy}
                    onClick={() => void snoozeItems([entry])}
                  >
                    {t("稍后", "Snooze")}
                  </button>
                  <button
                    type="button"
                    className="btn tiny primary"
                    aria-label={t(`完成 ${entry.item.title}`, `Complete ${entry.item.title}`)}
                    disabled={Boolean(phase) || completionBusy}
                    onClick={() => void completeItems([entry])}
                  >
                    {t("完成", "Complete")}
                  </button>
                </span>
              </li>
            ))}
          </ul>
        ) : null}

        {primary ? (
          <footer className="reminder-window-foot">
            <div className="reminder-snooze-split">
              <button
                type="button"
                className="btn tiny reminder-snooze-btn"
                title={t(
                  "仅改变下一次提醒，不移动截止时间、日期或完成状态",
                  "Only changes the next alert; due time, date and status stay unchanged",
                )}
                disabled={completionBusy}
                onClick={() => void snoozeItems(sortedItems, 10)}
              >
                {t("10 分钟后提醒", "Remind in 10 minutes")}
              </button>
              <button
                type="button"
                className="btn tiny reminder-snooze-caret"
                aria-label={t("更多推迟选项", "More snooze options")}
                aria-haspopup="menu"
                aria-expanded={snoozeMenuOpen}
                disabled={completionBusy}
                onClick={() => setSnoozeMenuOpen((open) => !open)}
              >
                ▾
              </button>
              {snoozeMenuOpen && !closing ? (
                <div
                  className="reminder-snooze-menu"
                  role="menu"
                  aria-label={t("选择推迟时长", "Choose snooze duration")}
                >
                  {extraSnoozePresets.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      role="menuitem"
                      className="reminder-snooze-option"
                      onClick={() => void snoozeItems(sortedItems, preset.minutes)}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
            <button
              type="button"
              className="btn tiny primary reminder-done-btn"
              disabled={completionBusy}
              onClick={() => void completeItems(displayItems)}
            >
              {t("完成", "Complete")}
            </button>
          </footer>
        ) : null}
      </section>
    </main>
  );
}

export default ReminderWindow;
