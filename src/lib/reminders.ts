import { addDays, formatTime, localDateTimeMs, msToIsoDate, pad2 } from "./format";

export type QuickReminderKind = "morning" | "afternoon";

export interface QuickReminderPreset {
  kind: QuickReminderKind;
  time: string;
  label: string;
}

/** 兼容既有快捷常量（上午 12:00 / 下午 18:00）。 */
export const QUICK_REMINDER_PRESETS: readonly QuickReminderPreset[] = [
  { kind: "morning", time: "12:00", label: "中午 12:00" },
  { kind: "afternoon", time: "18:00", label: "下午 18:00" },
];

/** 自定义面板常用整点快捷胶囊。 */
export const QUICK_CLOCK_SLOTS: readonly string[] = ["09:00", "12:00", "14:00", "18:00", "20:00"];

export interface SmartQuickReminder {
  id: string;
  label: string;
  subLabel: string;
  at: number;
}

/**
 * 动态 4 格智能快捷提醒：根据当前时刻自动跳过已过时段，确保每个按钮立即可点。
 * - 15 分钟后 / 1 小时后
 * - 今晚 18:00（18:00 后自动切为 今晚 20:00；20:00 后自动切为 明早 09:00）
 * - 明早 09:00（若前一格已是明早，则切为 下周一 09:00）
 */
export function buildSmartQuickPresets(nowMs: number = Date.now()): SmartQuickReminder[] {
  const today = msToIsoDate(nowMs);
  const tomorrow = addDays(today, 1);
  const min15 = Math.ceil((nowMs + 15 * 60_000) / 60_000) * 60_000;
  const hour1 = Math.ceil((nowMs + 60 * 60_000) / 60_000) * 60_000;

  const evening18 = localDateTimeMs(today, "18:00");
  const evening20 = localDateTimeMs(today, "20:00");
  const tomorrow09 = localDateTimeMs(tomorrow, "09:00");

  // 计算下周一 09:00
  const nowDate = new Date(nowMs);
  const dow = nowDate.getDay(); // 0=日..6=六
  const daysToNextMon = dow === 0 ? 1 : 8 - dow;
  const nextMon = addDays(today, daysToNextMon);
  const nextMon09 = localDateTimeMs(nextMon, "09:00");

  const third: SmartQuickReminder =
    evening18 !== null && evening18 > nowMs + 10 * 60_000
      ? { id: "tonight-18", label: "今晚", subLabel: "18:00", at: evening18 }
      : evening20 !== null && evening20 > nowMs + 10 * 60_000
        ? { id: "tonight-20", label: "今晚", subLabel: "20:00", at: evening20 }
        : {
            id: "tomorrow-09",
            label: "明早",
            subLabel: "09:00",
            at: tomorrow09 ?? nowMs + 12 * 3600_000,
          };

  const fourth: SmartQuickReminder =
    third.id === "tomorrow-09"
      ? {
          id: "next-mon-09",
          label: "下周一",
          subLabel: "09:00",
          at: nextMon09 ?? nowMs + 48 * 3600_000,
        }
      : {
          id: "tomorrow-09",
          label: "明早",
          subLabel: "09:00",
          at: tomorrow09 ?? nowMs + 12 * 3600_000,
        };

  return [
    { id: "in-15m", label: "15 分钟后", subLabel: formatTime(min15), at: min15 },
    { id: "in-1h", label: "1 小时后", subLabel: formatTime(hour1), at: hour1 },
    third,
    fourth,
  ];
}

export interface SnoozePreset {
  id: string;
  label: string;
  minutes: number;
  targetMs: number;
}

/**
 * 上下文多档推迟选项（Snooze）：10 分钟 / 30 分钟 / 1 小时 / 今晚 / 明早。
 * 所有选项换算为 `1..=10080` 分钟，直接复用后端 `snooze_reminder` 契约。
 */
export function buildSnoozePresets(nowMs: number = Date.now()): SnoozePreset[] {
  const today = msToIsoDate(nowMs);
  const tomorrow = addDays(today, 1);
  const clampMin = (targetMs: number) =>
    Math.max(1, Math.min(10_080, Math.round((targetMs - nowMs) / 60_000)));

  const list: SnoozePreset[] = [
    { id: "10m", label: "10 分钟后", minutes: 10, targetMs: nowMs + 10 * 60_000 },
    { id: "30m", label: "30 分钟后", minutes: 30, targetMs: nowMs + 30 * 60_000 },
    { id: "1h", label: "1 小时后", minutes: 60, targetMs: nowMs + 60 * 60_000 },
  ];

  const evening18 = localDateTimeMs(today, "18:00");
  const evening20 = localDateTimeMs(today, "20:00");
  if (evening18 !== null && evening18 > nowMs + 70 * 60_000) {
    list.push({
      id: "tonight-18",
      label: "今晚 18:00",
      minutes: clampMin(evening18),
      targetMs: evening18,
    });
  } else if (evening20 !== null && evening20 > nowMs + 70 * 60_000) {
    list.push({
      id: "tonight-20",
      label: "今晚 20:00",
      minutes: clampMin(evening20),
      targetMs: evening20,
    });
  }

  const tomorrow09 = localDateTimeMs(tomorrow, "09:00");
  if (tomorrow09 !== null && tomorrow09 > nowMs + 60 * 60_000) {
    list.push({
      id: "tomorrow-09",
      label: "明早 09:00",
      minutes: clampMin(tomorrow09),
      targetMs: tomorrow09,
    });
  }

  return list;
}

/** 为今天/即将到期的提醒生成清晰的人性化倒计时，如「25 分钟后」「2 小时后」「已过 12 分钟」。 */
export function formatRelativeCountdown(remindAt: number, nowMs: number = Date.now()): string {
  const diffMin = Math.round((remindAt - nowMs) / 60_000);
  if (diffMin === 0) return "就在现在";
  if (diffMin < 0) {
    const abs = Math.abs(diffMin);
    if (abs < 60) return `已过 ${abs} 分钟`;
    const hours = Math.floor(abs / 60);
    if (hours < 24) return `已过 ${hours} 小时`;
    return `已过 ${Math.floor(hours / 24)} 天`;
  }
  if (diffMin < 60) return `${diffMin} 分钟后`;
  const hours = Math.floor(diffMin / 60);
  const remMin = diffMin % 60;
  if (hours < 12) return remMin >= 10 ? `${hours} 小时 ${remMin} 分后` : `${hours} 小时后`;
  return "";
}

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

export function formatClockInput(ms: number): string {
  const date = new Date(ms);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}
