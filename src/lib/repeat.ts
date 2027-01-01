import type { RepeatFreq, RepeatRule } from "../ipc/types";
import { t } from "./i18n";
import { formatClockInput } from "./reminders";

export const REPEAT_FREQ_OPTIONS: Array<{ value: RepeatFreq | "none"; label: string }> = [
  {
    value: "none",
    get label() {
      return t("不重复", "No repeat");
    },
  },
  {
    value: "daily",
    get label() {
      return t("每天", "Daily");
    },
  },
  {
    value: "weekdays",
    get label() {
      return t("工作日", "Weekdays");
    },
  },
  {
    value: "weekly",
    get label() {
      return t("每周", "Weekly");
    },
  },
  {
    value: "monthly",
    get label() {
      return t("每月", "Monthly");
    },
  },
];

export const WEEKDAY_OPTIONS: Array<{ value: number; label: string }> = [
  {
    value: 1,
    get label() {
      return t("一", "Mo");
    },
  },
  {
    value: 2,
    get label() {
      return t("二", "Tu");
    },
  },
  {
    value: 3,
    get label() {
      return t("三", "We");
    },
  },
  {
    value: 4,
    get label() {
      return t("四", "Th");
    },
  },
  {
    value: 5,
    get label() {
      return t("五", "Fr");
    },
  },
  {
    value: 6,
    get label() {
      return t("六", "Sa");
    },
  },
  {
    value: 7,
    get label() {
      return t("日", "Su");
    },
  },
];

const WEEKDAY_NAMES_ZH = ["一", "二", "三", "四", "五", "六", "日"] as const;
const WEEKDAY_NAMES_EN = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"] as const;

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
  let prefix = t("重复", "Repeats");
  if (rule.freq === "daily") {
    prefix = step === 1 ? t("每天", "Daily") : t(`每 ${step} 天`, `Every ${step} days`);
  } else if (rule.freq === "weekdays") {
    prefix = t("工作日", "Weekdays");
  } else if (rule.freq === "weekly") {
    const days = [...(rule.byWeekday ?? [])]
      .sort((a, b) => a - b)
      .map((d) => t(WEEKDAY_NAMES_ZH[d - 1] ?? "", WEEKDAY_NAMES_EN[d - 1] ?? ""))
      .filter(Boolean);
    const base = step === 1 ? t("每周", "Weekly") : t(`每 ${step} 周`, `Every ${step} weeks`);
    const dayList = days.join(t("、", ", "));
    prefix = days.length > 0 ? t(`${base}${dayList}`, `${base} on ${dayList}`) : base;
  } else if (rule.freq === "monthly") {
    const day = rule.byMonthday ?? 1;
    prefix =
      step === 1
        ? t(`每月 ${day} 日`, `Monthly on day ${day}`)
        : t(`每 ${step} 个月 ${day} 日`, `Every ${step} months on day ${day}`);
  }
  const basisSuffix = rule.basis === "completion" ? t("（按完成日）", " (from completion date)") : "";
  return `${prefix} ${rule.localTime}${basisSuffix}`;
}
