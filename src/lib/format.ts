/** 日期与展示格式化工具（全部本地日历语义，日期串为 YYYY-MM-DD）。 */

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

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

export function daysBetween(fromDay: string, toDay: string): number {
  const parseUtc = (value: string): number => {
    const [year, month, date] = value.split("-").map(Number);
    return Date.UTC(year ?? 1970, (month ?? 1) - 1, date ?? 1);
  };
  return Math.round((parseUtc(toDay) - parseUtc(fromDay)) / 86_400_000);
}

export function weekdayLabel(day: string): string {
  return WEEKDAYS[parseIsoDate(day).getDay()] ?? "";
}

export function monthLabel(day: string): string {
  const date = parseIsoDate(day);
  return `${date.getFullYear()}年${date.getMonth() + 1}月`;
}

export function formatShortDate(day: string): string {
  const date = parseIsoDate(day);
  return `${date.getMonth() + 1}/${date.getDate()}`;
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

export function nowTimeHm(): string {
  const now = new Date();
  return `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
}

/** A.1 日期简称：今天 / 明天 / 昨天 / M 月 D 日；跨年补年份。 */
export function relativeDayLabel(day: string, today: string = todayIso()): string {
  if (!day) return "";
  if (day === today) return "今天";
  if (day === addDays(today, 1)) return "明天";
  if (day === addDays(today, -1)) return "昨天";
  const date = parseIsoDate(day);
  const todayDate = parseIsoDate(today);
  if (date.getFullYear() === todayDate.getFullYear()) {
    return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
  }
  return `${date.getFullYear()} 年 ${date.getMonth() + 1} 月 ${date.getDate()} 日`;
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
