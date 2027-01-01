import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../ipc/client";
import type { MarkedDay } from "../ipc/types";
import { errorText } from "../lib/errors";
import { addDays, mondayOf, pad2, parseIsoDate, toIsoDate, weekdayLabel } from "../lib/format";
import { t } from "../lib/i18n";

export interface MonthCalendarPopoverProps {
  open: boolean;
  selectedDay: string;
  today: string;
  refreshToken: number;
  onSelectDay: (day: string) => void;
  onClose: () => void;
}

const WEEK_HEADS = [
  ["一", "Mon"],
  ["二", "Tue"],
  ["三", "Wed"],
  ["四", "Thu"],
  ["五", "Fri"],
  ["六", "Sat"],
  ["日", "Sun"],
] as const;

const MONTHS_EN = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

function firstDayOfMonth(year: number, monthIndex: number): string {
  return `${year}-${pad2(monthIndex + 1)}-01`;
}

function monthGridDays(year: number, monthIndex: number): string[] {
  const first = firstDayOfMonth(year, monthIndex);
  const start = mondayOf(first);
  return Array.from({ length: 42 }, (_, idx) => addDays(start, idx));
}

export function MonthCalendarPopover({
  open,
  selectedDay,
  today,
  refreshToken,
  onSelectDay,
  onClose,
}: MonthCalendarPopoverProps) {
  const initialDate = useMemo(() => parseIsoDate(selectedDay), [selectedDay]);
  const [viewYear, setViewYear] = useState(() => initialDate.getFullYear());
  const [viewMonth, setViewMonth] = useState(() => initialDate.getMonth());
  const [focusedDay, setFocusedDay] = useState(selectedDay);
  const [marks, setMarks] = useState<Map<string, MarkedDay>>(() => new Map());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reqSeqRef = useRef(0);
  const gridRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const d = parseIsoDate(selectedDay);
    setViewYear(d.getFullYear());
    setViewMonth(d.getMonth());
    setFocusedDay(selectedDay);
  }, [open, selectedDay]);

  const gridDays = useMemo(() => monthGridDays(viewYear, viewMonth), [viewYear, viewMonth]);
  const rangeFrom = gridDays[0] ?? selectedDay;
  const rangeTo = gridDays[gridDays.length - 1] ?? selectedDay;

  const loadMarks = useCallback(async () => {
    if (!open) return;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const list = await api.listMarkedDays(rangeFrom, rangeTo);
      if (seq !== reqSeqRef.current) return;
      const next = new Map<string, MarkedDay>();
      for (const item of list) {
        next.set(item.day, item);
      }
      setMarks(next);
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setError(t(`读取月历标记失败：${errorText(err)}`, `Failed to load calendar marks: ${errorText(err)}`));
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [open, rangeFrom, rangeTo]);

  useEffect(() => {
    void loadMarks();
  }, [loadMarks, refreshToken]);

  useEffect(() => {
    if (!open) return;
    const el = gridRef.current?.querySelector<HTMLButtonElement>(
      `button[data-day="${focusedDay}"]`,
    );
    el?.focus();
  }, [open, focusedDay, viewYear, viewMonth]);

  if (!open) return null;

  const shiftMonth = (delta: number) => {
    const next = new Date(viewYear, viewMonth + delta, 1);
    setViewYear(next.getFullYear());
    setViewMonth(next.getMonth());
    const clampedDay = Math.min(
      parseIsoDate(focusedDay).getDate(),
      new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate(),
    );
    setFocusedDay(toIsoDate(new Date(next.getFullYear(), next.getMonth(), clampedDay)));
  };

  const moveFocusByDays = (delta: number) => {
    const nextDay = addDays(focusedDay, delta);
    const parsed = parseIsoDate(nextDay);
    setViewYear(parsed.getFullYear());
    setViewMonth(parsed.getMonth());
    setFocusedDay(nextDay);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      moveFocusByDays(-1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      moveFocusByDays(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveFocusByDays(-7);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      moveFocusByDays(7);
    } else if (event.key === "PageUp") {
      event.preventDefault();
      shiftMonth(-1);
    } else if (event.key === "PageDown") {
      event.preventDefault();
      shiftMonth(1);
    }
  };

  const currentMonthPrefix = `${viewYear}-${pad2(viewMonth + 1)}-`;

  return (
    <div
      className="month-cal-popover"
      role="dialog"
      aria-label={t("月历快速跳转", "Jump to date")}
      onKeyDown={handleKeyDown}
    >
      <header className="month-cal-head">
        <button
          type="button"
          className="icon-btn month-cal-nav"
          aria-label={t("上个月", "Previous month")}
          onClick={() => shiftMonth(-1)}
        >
          ‹
        </button>
        <strong className="month-cal-title">
          {t(`${viewYear}年${viewMonth + 1}月`, `${MONTHS_EN[viewMonth]} ${viewYear}`)}
        </strong>
        <button
          type="button"
          className="icon-btn month-cal-nav"
          aria-label={t("下个月", "Next month")}
          onClick={() => shiftMonth(1)}
        >
          ›
        </button>
      </header>

      <div className="month-cal-weekdays" aria-hidden="true">
        {WEEK_HEADS.map(([zh, en]) => (
          <span key={zh}>{t(zh, en)}</span>
        ))}
      </div>

      {error ? (
        <div className="month-cal-error" role="alert">
          <span>{error}</span>
          <button type="button" className="link-btn" onClick={() => void loadMarks()}>
            {t("重试", "Retry")}
          </button>
        </div>
      ) : null}

      <div ref={gridRef} className="month-cal-grid" role="grid" aria-busy={loading}>
        {gridDays.map((day) => {
          const inMonth = day.startsWith(currentMonthPrefix);
          const isSelected = day === selectedDay;
          const isToday = day === today;
          const mark = marks.get(day);
          const statusSuffix = mark?.hasOpenTodo
            ? t("，有未完成提醒", ", has pending reminders")
            : mark?.hasContent
              ? t("，有记录", ", has entries")
              : "";
          return (
            <button
              key={day}
              type="button"
              data-day={day}
              tabIndex={day === focusedDay ? 0 : -1}
              className={`month-cal-cell ${inMonth ? "" : "is-outside"} ${
                isSelected ? "is-selected" : ""
              } ${isToday ? "is-today" : ""}`}
              aria-label={`${day} ${weekdayLabel(day)}${isToday ? t(" 今天", " today") : ""}${statusSuffix}`}
              aria-pressed={isSelected}
              onClick={() => {
                onSelectDay(day);
                onClose();
              }}
            >
              <span className="month-cal-num">{Number(day.slice(-2))}</span>
              {isToday && !(isSelected && mark?.hasContent) ? (
                <span className="today-underline" aria-hidden="true" />
              ) : null}
              {mark?.hasContent ? (
                <span
                  className={`cal-mark-dot ${mark.hasOpenTodo ? "is-open-todo" : ""}`}
                  aria-hidden="true"
                />
              ) : null}
            </button>
          );
        })}
      </div>

      <footer className="month-cal-foot">
        <span className="month-cal-legend muted small">
          <i className="cal-mark-dot" aria-hidden="true" /> {t("有记录", "Has entries")}
          <i className="cal-mark-dot is-open-todo" aria-hidden="true" /> {t("未完成提醒", "Pending reminders")}
        </span>
        <button
          type="button"
          className="link-btn"
          onClick={() => {
            onSelectDay(today);
            onClose();
          }}
        >
          {t("回今天", "Today")}
        </button>
      </footer>
    </div>
  );
}

export default MonthCalendarPopover;
