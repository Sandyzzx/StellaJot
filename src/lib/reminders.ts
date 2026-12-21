import { formatTime, localDateTimeMs, msToIsoDate, pad2 } from "./format";

export type QuickReminderKind = "morning" | "afternoon";

export interface QuickReminderPreset {
  kind: QuickReminderKind;
  time: string;
  label: string;
}

/** A.3a：待办快捷提醒只有上午 12:00 与下午 18:00 两项，自定义另列。 */
export const QUICK_REMINDER_PRESETS: readonly QuickReminderPreset[] = [
  { kind: "morning", time: "12:00", label: "上午 12:00" },
  { kind: "afternoon", time: "18:00", label: "下午 18:00" },
];

/** 完整提醒浮层内「更多」仍保留的相对截止时间偏移。 */
export const RELATIVE_REMINDER_PRESETS: ReadonlyArray<{ offset: number; label: string }> = [
  { offset: 0, label: "准时" },
  { offset: -10, label: "提前 10 分钟" },
  { offset: -30, label: "提前 30 分钟" },
  { offset: -60, label: "提前 1 小时" },
];

/** 连续勾选完成时合并播放轻音的时间窗（毫秒，约等于轻音长度）。 */
export const COMPLETION_SOUND_COALESCE_MS = 140;

export function quickReminderAt(day: string, kind: QuickReminderKind): number | null {
  const preset = QUICK_REMINDER_PRESETS.find((entry) => entry.kind === kind);
  return preset ? localDateTimeMs(day, preset.time) : null;
}

export function matchQuickReminder(
  day: string,
  remindAt: number | null,
  remindOffsetMin: number | null,
): QuickReminderKind | null {
  if (remindAt === null || remindOffsetMin !== null) return null;
  for (const preset of QUICK_REMINDER_PRESETS) {
    if (quickReminderAt(day, preset.kind) === remindAt) return preset.kind;
  }
  return null;
}

/** 快捷时刻按本地时间「小于等于当前」即视为已过，绝不静默改到明天。 */
export function isQuickReminderPast(
  day: string,
  kind: QuickReminderKind,
  nowMs: number = Date.now(),
): boolean {
  const at = quickReminderAt(day, kind);
  return at !== null && at <= nowMs;
}

/** 快捷项置灰提示：今天 12:00 已过，可改日期（其他日期给对应日期）。 */
export function quickReminderPastHint(
  day: string,
  kind: QuickReminderKind,
  today: string = msToIsoDate(Date.now()),
  nowMs: number = Date.now(),
): string | null {
  if (!isQuickReminderPast(day, kind, nowMs)) return null;
  const preset = QUICK_REMINDER_PRESETS.find((entry) => entry.kind === kind);
  if (!preset) return null;
  if (day === today) return `今天 ${preset.time} 已过，可改日期`;
  const date = new Date(`${day}T00:00:00`);
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${preset.time} 已过，可改日期`;
}

export function formatChineseMonthDay(day: string | null | undefined): string {
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return day || "未定";
  const date = new Date(`${day}T00:00:00`);
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

/** 顺延日期标签：同年 `12/20`，跨年 `2025/12/31`，按本地创建日期。 */
export function carryoverDateBadge(createdAt: number, todayDay: string): string {
  const created = new Date(createdAt);
  const todayYear = Number(todayDay.slice(0, 4)) || new Date().getFullYear();
  const month = created.getMonth() + 1;
  const day = created.getDate();
  return created.getFullYear() === todayYear
    ? `${month}/${day}`
    : `${created.getFullYear()}/${month}/${day}`;
}

/** 悬停/读屏说明：创建于 12 月 20 日 21:29，原计划 12 月 21 日。 */
export function carryoverDescription(createdAt: number, originalPlanDay: string | null): string {
  const created = new Date(createdAt);
  const day = `${created.getMonth() + 1} 月 ${created.getDate()} 日`;
  const original = originalPlanDay ? formatChineseMonthDay(originalPlanDay) : "未定";
  return `创建于 ${day} ${formatTime(createdAt)}，原计划 ${original}`;
}

export function formatReminderLabel(remindAt: number | null, todayDay: string): string | null {
  if (remindAt === null) return null;
  const day = msToIsoDate(remindAt);
  return day === todayDay
    ? formatTime(remindAt)
    : `${new Date(remindAt).getMonth() + 1}/${new Date(remindAt).getDate()} ${formatTime(remindAt)}`;
}

export interface CardDeadlineLabel {
  text: string;
  /** 可在窄窗省略的重复/完整日期部分，时刻或日标签仍保留。 */
  datePart: string;
  /** 仅明确期限可见。 */
  overdue: boolean;
}

export function cardDeadlineLabel(
  dueAt: number | null,
  dueDay: string | null,
  todayDay: string,
  nowMs: number,
): CardDeadlineLabel | null {
  if (dueAt !== null) {
    const dueIso = msToIsoDate(dueAt);
    const time = formatTime(dueAt);
    const sameDay = dueIso === todayDay;
    const date = new Date(dueAt);
    const dueYear = date.getFullYear();
    const todayYear = Number(todayDay.slice(0, 4)) || dueYear;
    const datePart = sameDay
      ? ""
      : dueYear === todayYear
        ? `${date.getMonth() + 1}/${date.getDate()}`
        : `${dueYear}/${date.getMonth() + 1}/${date.getDate()}`;
    return {
      text: datePart ? `截止 ${datePart} ${time}` : `截止 ${time}`,
      datePart,
      overdue: dueAt < nowMs,
    };
  }
  if (dueDay !== null) {
    if (dueDay === todayDay) {
      return { text: "截止 今天", datePart: "今天", overdue: false };
    }
    const date = new Date(`${dueDay}T00:00:00`);
    const todayYear = Number(todayDay.slice(0, 4)) || date.getFullYear();
    const datePart =
      date.getFullYear() === todayYear
        ? `${date.getMonth() + 1}/${date.getDate()}`
        : `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
    return {
      text: `截止 ${datePart}`,
      datePart,
      overdue: dueDay < todayDay,
    };
  }
  return null;
}

export function formatRelativeDueLabel(dueAt: number | null, todayDay: string): string | null {
  if (dueAt === null) return null;
  const iso = msToIsoDate(dueAt);
  return `${iso === todayDay ? "今天" : formatChineseMonthDay(iso)} ${formatTime(dueAt)}`;
}

export function formatDateInput(day: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : "";
}

export function formatClockInput(ms: number): string {
  const date = new Date(ms);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}
