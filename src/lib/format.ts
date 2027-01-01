/** 日期与展示格式化工具（全部本地日历语义，日期串为 YYYY-MM-DD）。 */

import { isEnglish, t } from "./i18n";

const WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const WEEKDAYS_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const EN_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

function enMonth(index: number): string {
  return EN_MONTHS[index] ?? "";
}

export function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function toIsoDate(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function todayIso(now: Date = new Date()): string {
  return toIsoDate(now);
}

export function parseIsoDate(day: string): Date {
  const [year, month, date] = day.split("-").map(Number);
  if (!year || !month || !date) {
    return new Date();
  }
  return new Date(year, month - 1, date);
}

export function addDays(day: string, delta: number): string {
  const date = parseIsoDate(day);
  date.setDate(date.getDate() + delta);
  return toIsoDate(date);
}

export function weekdayLabel(day: string): string {
  const index = parseIsoDate(day).getDay();
  return t(WEEKDAYS_ZH[index] ?? "", WEEKDAYS_EN[index] ?? "");
}

export function monthLabel(day: string): string {
  const date = parseIsoDate(day);
  return isEnglish()
    ? `${enMonth(date.getMonth())} ${date.getFullYear()}`
    : `${date.getFullYear()}年${date.getMonth() + 1}月`;
}

/** 以周一为一周起点，返回 day 所在周的周一。 */
export function mondayOf(day: string): string {
  const date = parseIsoDate(day);
  const weekday = date.getDay(); // 0=周日
  const offset = weekday === 0 ? -6 : 1 - weekday;
  date.setDate(date.getDate() + offset);
  return toIsoDate(date);
}

/** 选中日所在周的 7 天（周一 → 周日）。 */
export function weekDays(day: string): string[] {
  const monday = mondayOf(day);
  return Array.from({ length: 7 }, (_, index) => addDays(monday, index));
}

export function formatTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "";
  const date = new Date(ms);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function formatDateTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "";
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(
    date.getHours(),
  )}:${pad2(date.getMinutes())}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

export function remainingDays(expiresAt: number, nowMs: number = Date.now()): number {
  return Math.max(0, Math.ceil((expiresAt - nowMs) / 86_400_000));
}

export function msToIsoDate(ms: number): string {
  return toIsoDate(new Date(ms));
}

/** 本地日期 + HH:MM 转为 UTC 毫秒（未给时间按 00:00；无效输入返回 null）。 */
export function localDateTimeMs(day: string, time: string | null | undefined): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const clock = time && /^\d{2}:\d{2}$/.test(time) ? time : "00:00";
  const parsed = new Date(`${day}T${clock}:00`);
  const value = parsed.getTime();
  return Number.isFinite(value) ? value : null;
}

/** A.1 日期简称：今天 / 明天 / 昨天 / M 月 D 日；跨年补年份。 */
export function relativeDayLabel(day: string, today: string = todayIso()): string {
  if (!day) return "";
  if (day === today) return t("今天", "Today");
  if (day === addDays(today, 1)) return t("明天", "Tomorrow");
  if (day === addDays(today, -1)) return t("昨天", "Yesterday");
  const date = parseIsoDate(day);
  const todayDate = parseIsoDate(today);
  if (date.getFullYear() === todayDate.getFullYear()) {
    return t(
      `${date.getMonth() + 1} 月 ${date.getDate()} 日`,
      `${enMonth(date.getMonth())} ${date.getDate()}`,
    );
  }
  return t(
    `${date.getFullYear()} 年 ${date.getMonth() + 1} 月 ${date.getDate()} 日`,
    `${enMonth(date.getMonth())} ${date.getDate()}, ${date.getFullYear()}`,
  );
}

export function msToLocalInput(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(
    date.getHours(),
  )}:${pad2(date.getMinutes())}`;
}

export function localInputToMs(value: string): number | null {
  if (!value) return null;
  const parsed = new Date(value);
  const ms = parsed.getTime();
  return Number.isFinite(ms) ? ms : null;
}

export type StampContext = "day-card" | "list" | "decision";

/**
 * v0.2.4 §1.4 统一时间表达：按本地日历日解释，避免 UTC 零点换算误差。
 * - day-card：归属日与时间戳同日只显示时刻（15:21）；顺延或跨日补相对日（昨天 15:21）。
 * - list：草稿、私密卡片、脉络等，相邻日用今天/昨天/明天，同年写 M月D日 HH:mm，跨年补年份。
 * - decision：提醒、截止、删除确认等需要决策的场景，始终保留实际时刻与跨年年份。
 */
export function formatStamp(
  ms: number | null | undefined,
  options: {
    now?: Date;
    context?: StampContext;
    cardDay?: string | null;
    includeTime?: boolean;
  } = {},
): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "";
  const now = options.now ?? new Date();
  const context = options.context ?? "list";
  const includeTime = options.includeTime ?? true;
  const date = new Date(ms);
  const itemDay = toIsoDate(date);
  const today = toIsoDate(now);
  const timeStr = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;

  if (context === "day-card" && options.cardDay && options.cardDay === itemDay) {
    return timeStr;
  }

  let dayPart: string;
  if (itemDay === today) {
    dayPart = t("今天", "Today");
  } else if (itemDay === addDays(today, -1)) {
    dayPart = t("昨天", "Yesterday");
  } else if (itemDay === addDays(today, 1)) {
    dayPart = t("明天", "Tomorrow");
  } else if (date.getFullYear() === now.getFullYear()) {
    dayPart = t(
      `${date.getMonth() + 1}月${date.getDate()}日`,
      `${enMonth(date.getMonth())} ${date.getDate()}`,
    );
  } else {
    dayPart = t(
      `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`,
      `${enMonth(date.getMonth())} ${date.getDate()}, ${date.getFullYear()}`,
    );
  }

  if (!includeTime) return dayPart;
  return `${dayPart} ${timeStr}`;
}

/** 格式化日历日区间（YYYY-MM-DD）：同月省去重复月份，跨年标明两端年份。 */
export function formatDateRange(
  fromDay: string | null | undefined,
  toDay: string | null | undefined,
  now: Date = new Date(),
): string {
  if (!fromDay && !toDay) return "";
  if (!fromDay) return formatCalendarDay(toDay!, now);
  if (!toDay || fromDay === toDay) return formatCalendarDay(fromDay, now);
  const a = parseIsoDate(fromDay);
  const b = parseIsoDate(toDay);
  const curYear = now.getFullYear();
  const sameYear = a.getFullYear() === b.getFullYear();
  if (sameYear && a.getMonth() === b.getMonth()) {
    if (isEnglish()) {
      const prefix = a.getFullYear() === curYear ? "" : `${a.getFullYear()} `;
      return `${prefix}${enMonth(a.getMonth())} ${a.getDate()}–${b.getDate()}`;
    }
    const prefix = a.getFullYear() === curYear ? "" : `${a.getFullYear()}年`;
    return `${prefix}${a.getMonth() + 1}月${a.getDate()}日–${b.getDate()}日`;
  }
  if (sameYear) {
    if (isEnglish()) {
      const prefix = a.getFullYear() === curYear ? "" : `${a.getFullYear()} `;
      return `${prefix}${enMonth(a.getMonth())} ${a.getDate()}–${enMonth(b.getMonth())} ${b.getDate()}`;
    }
    const prefix = a.getFullYear() === curYear ? "" : `${a.getFullYear()}年`;
    return `${prefix}${a.getMonth() + 1}月${a.getDate()}日–${b.getMonth() + 1}月${b.getDate()}日`;
  }
  if (isEnglish()) {
    return `${enMonth(a.getMonth())} ${a.getDate()}, ${a.getFullYear()}–${enMonth(b.getMonth())} ${b.getDate()}, ${b.getFullYear()}`;
  }
  return `${a.getFullYear()}年${a.getMonth() + 1}月${a.getDate()}日–${b.getFullYear()}年${b.getMonth() + 1}月${b.getDate()}日`;
}

/** 仅日历日（无时刻）展示：相邻日或月日，跨年补年份。不虚构时刻。 */
export function formatCalendarDay(day: string, now: Date = new Date()): string {
  if (!day) return "";
  const today = toIsoDate(now);
  if (day === today) return t("今天", "Today");
  if (day === addDays(today, -1)) return t("昨天", "Yesterday");
  if (day === addDays(today, 1)) return t("明天", "Tomorrow");
  const date = parseIsoDate(day);
  if (date.getFullYear() === now.getFullYear()) {
    return t(
      `${date.getMonth() + 1}月${date.getDate()}日`,
      `${enMonth(date.getMonth())} ${date.getDate()}`,
    );
  }
  return t(
    `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`,
    `${enMonth(date.getMonth())} ${date.getDate()}, ${date.getFullYear()}`,
  );
}
