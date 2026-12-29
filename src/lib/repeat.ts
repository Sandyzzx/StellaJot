import type { RepeatFreq, RepeatRule } from "../ipc/types";
import { formatClockInput } from "./reminders";

export const REPEAT_FREQ_OPTIONS: Array<{ value: RepeatFreq | "none"; label: string }> = [
  { value: "none", label: "不重复" },
  { value: "daily", label: "每天" },
  { value: "weekdays", label: "工作日" },
  { value: "weekly", label: "每周" },
  { value: "monthly", label: "每月" },
];

export const WEEKDAY_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 1, label: "一" },
  { value: 2, label: "二" },
  { value: 3, label: "三" },
  { value: 4, label: "四" },
  { value: 5, label: "五" },
  { value: 6, label: "六" },
  { value: 7, label: "日" },
];

export function isoWeekdayFromMs(ms: number): number {
  const day = new Date(ms).getDay(); // 0 = Sun .. 6 = Sat
  return day === 0 ? 7 : day;
}

export function buildDefaultRepeatRule(
  freq: RepeatFreq,
  remindAt: number,
  tz = "Asia/Shanghai",
): RepeatRule {
  const localTime = formatClockInput(remindAt) || "09:00";
  const effectiveTz = tz.trim() || "Asia/Shanghai";
  if (freq === "weekly") {
    return {
      freq: "weekly",
      interval: 1,
      byWeekday: [isoWeekdayFromMs(remindAt)],
      localTime,
      tz: effectiveTz,
    };
  }
  if (freq === "monthly") {
    return {
      freq: "monthly",
      interval: 1,
      byMonthday: new Date(remindAt).getDate(),
      localTime,
      tz: effectiveTz,
    };
  }
  return {
    freq,
    interval: 1,
    localTime,
    tz: effectiveTz,
  };
}

export function syncRepeatRuleTime(rule: RepeatRule, remindAt: number): RepeatRule {
  const localTime = formatClockInput(remindAt) || rule.localTime;
  return { ...rule, localTime };
}

export function formatRepeatSummary(rule: RepeatRule | null | undefined): string {
  if (!rule) return "";
  const step = Math.max(1, Math.round(rule.interval ?? 1));
  let prefix = "重复";
  if (rule.freq === "daily") {
    prefix = step === 1 ? "每天" : `每 ${step} 天`;
  } else if (rule.freq === "weekdays") {
    prefix = "工作日";
  } else if (rule.freq === "weekly") {
    const names = ["一", "二", "三", "四", "五", "六", "日"];
    const days = [...(rule.byWeekday ?? [])]
      .sort((a, b) => a - b)
      .map((d) => names[d - 1])
      .filter(Boolean);
    const base = step === 1 ? "每周" : `每 ${step} 周`;
    prefix = days.length > 0 ? `${base}${days.join("、")}` : base;
  } else if (rule.freq === "monthly") {
    const day = rule.byMonthday ?? 1;
    prefix = step === 1 ? `每月 ${day} 日` : `每 ${step} 个月 ${day} 日`;
  }
  const basisSuffix = rule.basis === "completion" ? "（按完成日）" : "";
  return `${prefix} ${rule.localTime}${basisSuffix}`;
}
