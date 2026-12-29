import type { RepeatRule } from "../ipc/types";
import { addDays, formatTime, localDateTimeMs, msToIsoDate, pad2, relativeDayLabel } from "./format";
import { formatRepeatSummary } from "./repeat";

export interface ParsedNlpReminder {
  /** 从输入中识别并摘除的时间/重复短语原文 */
  matchedText: string;
  /** 去除时间短语后的干净待办标题；若整句只有时间则保留原句 */
  cleanTitle: string;
  /** 解析出的目标提醒时间戳（毫秒） */
  remindAt: number;
  /** 计划日 YYYY-MM-DD */
  planDay: string;
  /** 可选重复规则 */
  repeatRule: RepeatRule | null;
  /** 供 UI 胶囊展示的人性化中文摘要，如「明天 15:00」或「每周五 17:00」 */
  label: string;
  /** 若包含「强提醒 / !!」自动标记为强提醒 */
  urgent: boolean;
}

const WEEKDAY_MAP: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  日: 7,
  天: 7,
};

const CN_DIGIT_MAP: Record<string, number> = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

function parseSimpleCnNumber(raw: string): number | null {
  const s = raw.trim();
  if (/^\d+$/.test(s)) return Number(s);
  if (s in CN_DIGIT_MAP) return CN_DIGIT_MAP[s]!;
  if (s.startsWith("十") && s.length === 2 && s[1]! in CN_DIGIT_MAP) {
    return 10 + CN_DIGIT_MAP[s[1]!]!;
  }
  if (s.endsWith("十") && s.length === 2 && s[0]! in CN_DIGIT_MAP) {
    return CN_DIGIT_MAP[s[0]!]! * 10;
  }
  if (s.length === 3 && s[1] === "十" && s[0]! in CN_DIGIT_MAP && s[2]! in CN_DIGIT_MAP) {
    return CN_DIGIT_MAP[s[0]!]! * 10 + CN_DIGIT_MAP[s[2]!]!;
  }
  return null;
}

function adjustHourByPeriod(hour: number, period: string | undefined): number {
  if (!period) return hour;
  if (/(下午|晚上|今晚|明晚|后晚|傍晚)/.test(period)) {
    if (hour >= 1 && hour <= 11) return hour + 12;
  } else if (/(中午)/.test(period)) {
    if (hour >= 1 && hour <= 5) return hour + 12;
  } else if (/(凌晨|早上|上午|明早|今早)/.test(period)) {
    if (hour === 12) return 0;
  }
  return hour;
}

interface ParsedClock {
  hhmm: string;
}

function parseClockFragment(
  period: string | undefined,
  hourRaw: string | undefined,
  minuteRaw: string | undefined,
  isHalf: boolean,
): ParsedClock | null {
  if (!hourRaw) {
    if (!period) return null;
    if (/(早上|明早|今早|上午)/.test(period)) return { hhmm: "09:00" };
    if (/中午/.test(period)) return { hhmm: "12:00" };
    if (/下午/.test(period)) return { hhmm: "14:00" };
    if (/傍晚/.test(period)) return { hhmm: "18:00" };
    if (/(晚上|今晚|明晚|后晚)/.test(period)) return { hhmm: "20:00" };
    return null;
  }
  const hNum = parseSimpleCnNumber(hourRaw);
  if (hNum === null || hNum < 0 || hNum > 23) return null;
  const hour = adjustHourByPeriod(hNum, period);
  if (hour > 23) return null;
  let minute = 0;
  if (isHalf) {
    minute = 30;
  } else if (minuteRaw) {
    const mNum = parseSimpleCnNumber(minuteRaw);
    if (mNum === null || mNum < 0 || mNum > 59) return null;
    minute = mNum;
  }
  return { hhmm: `${pad2(hour)}:${pad2(minute)}` };
}

function nextWeekdayIso(today: string, targetIsoWd: number, forceNextWeek: boolean): string {
  const base = new Date(`${today}T00:00:00`);
  const curWd = base.getDay() === 0 ? 7 : base.getDay();
  let diff = targetIsoWd - curWd;
  if (forceNextWeek) {
    diff = 7 - curWd + targetIsoWd;
  } else if (diff < 0) {
    diff += 7;
  }
  return addDays(today, diff);
}

function stripFragment(raw: string, start: number, end: number): string {
  const before = raw.slice(0, start);
  const after = raw.slice(end);
  const joined = `${before} ${after}`.replace(/\s+/g, " ").replace(/^[,，、：:\-\s]+|[,，、：:\-\s]+$/g, "").trim();
  return joined || raw.trim();
}

/**
 * 纯本地零延迟中文自然语言提醒解析器（支持相对时间、日期时刻、中文数字与周期重复）。
 * 无法确定或无有效时间短语时返回 `null`，绝不吞掉原句。
 */
export function parseChineseNlpReminder(
  input: string,
  nowMs: number = Date.now(),
  tz = "Asia/Shanghai",
): ParsedNlpReminder | null {
  const raw = input.trim();
  if (!raw) return null;

  const urgentMatch = raw.match(/(?:^|\s)(重要|!!)(?:\s|$)/);
  const urgent = Boolean(urgentMatch);
  const working = urgentMatch
    ? raw.replace(urgentMatch[0], " ").replace(/\s+/g, " ").trim()
    : raw;

  const today = msToIsoDate(nowMs);

  // 1) 相对时间：10分钟后 / 半小时后 / 2小时后 / 3天后
  const relRe =
    /(半\s*个?\s*小时后|(?:\d+|[一二两三四五六七八九十]+)\s*(?:分钟|分|小时|个小时|天)后)/;
  const relMatch = relRe.exec(working);
  if (relMatch) {
    const token = relMatch[1]!;
    let deltaMs = 0;
    if (token.startsWith("半")) {
      deltaMs = 30 * 60_000;
    } else {
      const numMatch = token.match(/^(\d+|[一二两三四五六七八九十]+)\s*(分钟|分|小时|个小时|天)后$/);
      if (numMatch) {
        const val = parseSimpleCnNumber(numMatch[1]!);
        const unit = numMatch[2]!;
        if (val && val > 0 && val <= 365) {
          if (unit === "分钟" || unit === "分") deltaMs = val * 60_000;
          else if (unit === "小时" || unit === "个小时") deltaMs = val * 3600_000;
          else if (unit === "天") deltaMs = val * 86_400_000;
        }
      }
    }
    if (deltaMs > 0) {
      const remindAt = Math.ceil((nowMs + deltaMs) / 60_000) * 60_000;
      const planDay = msToIsoDate(remindAt);
      const cleanTitle = stripFragment(working, relMatch.index, relMatch.index + relMatch[0].length);
      return {
        matchedText: relMatch[0],
        cleanTitle,
        remindAt,
        planDay,
        repeatRule: null,
        label: `${relativeDayLabel(planDay, today)} ${formatTime(remindAt)}`,
        urgent,
      };
    }
  }

  // 2) 重复短语：每天 / 每N天 / 工作日 / 每周X / 每月X号 + 可选时刻
  const repRe =
    /(每天|每日|每\s*(?:\d+|[一二两三四五六七八九十]+)\s*天|工作日|每周\s*[一二三四五六日天]|每月\s*(?:\d{1,2}|[一二三四五六七八九十]+)\s*[日号])(?:\s*(凌晨|早上|上午|中午|下午|傍晚|晚上))?(?:\s*(?:(\d{1,2})[:：](\d{2})|(\d{1,2}|[一二两三四五六七八九十]+)\s*[点时](?:(半)|(\d{1,2}|[一二三四五六七八九十]+)\s*分?)?))?/;
  const repMatch = repRe.exec(working);
  if (repMatch) {
    const head = repMatch[1]!.replace(/\s+/g, "");
    const period = repMatch[2];
    const colonH = repMatch[3];
    const colonM = repMatch[4];
    const cnH = repMatch[5];
    const half = Boolean(repMatch[6]);
    const cnM = repMatch[7];

    const clock = colonH
      ? parseClockFragment(period, colonH, colonM, false)
      : parseClockFragment(period, cnH, cnM, half);
    const hhmm = clock?.hhmm ?? "09:00";

    let repeatRule: RepeatRule | null = null;
    let targetDay = today;

    if (head === "每天" || head === "每日") {
      repeatRule = { freq: "daily", interval: 1, localTime: hhmm, tz };
    } else if (/^每(\d+|[一二两三四五六七八九十]+)天$/.test(head)) {
      const m = head.match(/^每(\d+|[一二两三四五六七八九十]+)天$/)!;
      const n = Math.max(1, Math.min(99, parseSimpleCnNumber(m[1]!) ?? 1));
      repeatRule = { freq: "daily", interval: n, localTime: hhmm, tz };
    } else if (head === "工作日") {
      repeatRule = { freq: "weekdays", interval: 1, localTime: hhmm, tz };
      const dow = new Date(`${today}T00:00:00`).getDay();
      if (dow === 6) targetDay = addDays(today, 2);
      else if (dow === 0) targetDay = addDays(today, 1);
    } else if (head.startsWith("每周")) {
      const wdChar = head.slice(2);
      const wd = WEEKDAY_MAP[wdChar];
      if (wd) {
        repeatRule = { freq: "weekly", interval: 1, byWeekday: [wd], localTime: hhmm, tz };
        targetDay = nextWeekdayIso(today, wd, false);
      }
    } else if (head.startsWith("每月")) {
      const dMatch = head.match(/^每月(\d{1,2}|[一二三四五六七八九十]+)[日号]$/);
      const dayNum = dMatch ? parseSimpleCnNumber(dMatch[1]!) : null;
      if (dayNum && dayNum >= 1 && dayNum <= 31) {
        repeatRule = { freq: "monthly", interval: 1, byMonthday: dayNum, localTime: hhmm, tz };
        const nowD = new Date(`${today}T00:00:00`);
        const curY = nowD.getFullYear();
        const curM = nowD.getMonth() + 1;
        const lastOfCur = new Date(curY, curM, 0).getDate();
        const candDay = Math.min(dayNum, lastOfCur);
        const curIso = `${curY}-${pad2(curM)}-${pad2(candDay)}`;
        const curMs = localDateTimeMs(curIso, hhmm);
        if (curMs !== null && curMs > nowMs) {
          targetDay = curIso;
        } else {
          const nextM = curM === 12 ? 1 : curM + 1;
          const nextY = curM === 12 ? curY + 1 : curY;
          const lastOfNext = new Date(nextY, nextM, 0).getDate();
          targetDay = `${nextY}-${pad2(nextM)}-${pad2(Math.min(dayNum, lastOfNext))}`;
        }
      }
    }

    if (repeatRule) {
      let remindAt = localDateTimeMs(targetDay, hhmm);
      if (remindAt !== null && remindAt <= nowMs) {
        if (repeatRule.freq === "daily") {
          targetDay = addDays(targetDay, repeatRule.interval ?? 1);
        } else if (repeatRule.freq === "weekdays") {
          targetDay = addDays(targetDay, 1);
          const dow = new Date(`${targetDay}T00:00:00`).getDay();
          if (dow === 6) targetDay = addDays(targetDay, 2);
          else if (dow === 0) targetDay = addDays(targetDay, 1);
        } else if (repeatRule.freq === "weekly") {
          targetDay = addDays(targetDay, 7);
        }
        remindAt = localDateTimeMs(targetDay, hhmm);
      }
      if (remindAt !== null) {
        const cleanTitle = stripFragment(
          working,
          repMatch.index,
          repMatch.index + repMatch[0].length,
        );
        return {
          matchedText: repMatch[0],
          cleanTitle,
          remindAt,
          planDay: targetDay,
          repeatRule,
          label: `↻ ${formatRepeatSummary(repeatRule)}`,
          urgent,
        };
      }
    }
  }

  // 3) 具体日期 + 时刻：今天/今晚/明早/明天/后天/大后天/下周X/周X/M月D日 + 可选时刻
  const dateClockRe =
    /(今早|今晚|今天|明早|明晚|明天|后晚|后天|大后天|下周[一二三四五六日天]|本周[一二三四五六日天]|周[一二三四五六日天]|(?:\d{1,2})\s*月\s*(?:\d{1,2})\s*[日号])(?:\s*(凌晨|早上|上午|中午|下午|傍晚|晚上))?(?:\s*(?:(\d{1,2})[:：](\d{2})|(\d{1,2}|[一二两三四五六七八九十]+)\s*[点时](?:(半)|(\d{1,2}|[一二三四五六七八九十]+)\s*分?)?))?/;
  const dcMatch = dateClockRe.exec(working);
  if (dcMatch) {
    const dayToken = dcMatch[1]!.replace(/\s+/g, "");
    const explicitPeriod = dcMatch[2];
    const colonH = dcMatch[3];
    const colonM = dcMatch[4];
    const cnH = dcMatch[5];
    const half = Boolean(dcMatch[6]);
    const cnM = dcMatch[7];

    let implicitPeriod: string | undefined = explicitPeriod;
    let targetDay = today;

    if (dayToken === "今天") {
      targetDay = today;
    } else if (dayToken === "今早") {
      targetDay = today;
      implicitPeriod = implicitPeriod ?? "早上";
    } else if (dayToken === "今晚") {
      targetDay = today;
      implicitPeriod = implicitPeriod ?? "晚上";
    } else if (dayToken === "明天") {
      targetDay = addDays(today, 1);
    } else if (dayToken === "明早") {
      targetDay = addDays(today, 1);
      implicitPeriod = implicitPeriod ?? "早上";
    } else if (dayToken === "明晚") {
      targetDay = addDays(today, 1);
      implicitPeriod = implicitPeriod ?? "晚上";
    } else if (dayToken === "后天") {
      targetDay = addDays(today, 2);
    } else if (dayToken === "后晚") {
      targetDay = addDays(today, 2);
      implicitPeriod = implicitPeriod ?? "晚上";
    } else if (dayToken === "大后天") {
      targetDay = addDays(today, 3);
    } else if (dayToken.startsWith("下周")) {
      const wd = WEEKDAY_MAP[dayToken.slice(2)];
      if (wd) targetDay = nextWeekdayIso(today, wd, true);
    } else if (dayToken.startsWith("本周")) {
      const wd = WEEKDAY_MAP[dayToken.slice(2)];
      if (wd) targetDay = nextWeekdayIso(today, wd, false);
    } else if (dayToken.startsWith("周")) {
      const wd = WEEKDAY_MAP[dayToken.slice(1)];
      if (wd) targetDay = nextWeekdayIso(today, wd, false);
    } else {
      const md = dayToken.match(/^(\d{1,2})月(\d{1,2})[日号]$/);
      if (md) {
        const m = Number(md[1]);
        const d = Number(md[2]);
        if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
          const curY = new Date(`${today}T00:00:00`).getFullYear();
          const cand = `${curY}-${pad2(m)}-${pad2(d)}`;
          targetDay = cand < today ? `${curY + 1}-${pad2(m)}-${pad2(d)}` : cand;
        }
      }
    }

    const clock = colonH
      ? parseClockFragment(implicitPeriod, colonH, colonM, false)
      : parseClockFragment(implicitPeriod, cnH, cnM, half);
    const hhmm = clock?.hhmm ?? "09:00";
    let remindAt = localDateTimeMs(targetDay, hhmm);

    // 若用户写「周三 10点」而今天就是周三且 10点已过，自动顺推到下周三
    if (remindAt !== null && remindAt <= nowMs && dayToken.startsWith("周")) {
      targetDay = addDays(targetDay, 7);
      remindAt = localDateTimeMs(targetDay, hhmm);
    }

    if (remindAt !== null) {
      const cleanTitle = stripFragment(working, dcMatch.index, dcMatch.index + dcMatch[0].length);
      return {
        matchedText: dcMatch[0],
        cleanTitle,
        remindAt,
        planDay: targetDay,
        repeatRule: null,
        label: `${relativeDayLabel(targetDay, today)} ${formatTime(remindAt)}`,
        urgent,
      };
    }
  }

  // 4) 仅时刻（无日期）：如「18:30 开会」「下午3点半 交方案」
  const timeOnlyRe =
    /(?:(凌晨|早上|上午|中午|下午|傍晚|晚上)\s*)?(?:(\d{1,2})[:：](\d{2})|(\d{1,2}|[一二两三四五六七八九十]+)\s*[点时](?:(半)|(\d{1,2}|[一二三四五六七八九十]+)\s*分?)?)/;
  const toMatch = timeOnlyRe.exec(working);
  if (toMatch && (toMatch[2] || toMatch[4])) {
    const clock = toMatch[2]
      ? parseClockFragment(toMatch[1], toMatch[2], toMatch[3], false)
      : parseClockFragment(toMatch[1], toMatch[4], toMatch[6], Boolean(toMatch[5]));
    if (clock) {
      let targetDay = today;
      let remindAt = localDateTimeMs(targetDay, clock.hhmm);
      if (remindAt !== null && remindAt <= nowMs) {
        targetDay = addDays(today, 1);
        remindAt = localDateTimeMs(targetDay, clock.hhmm);
      }
      if (remindAt !== null) {
        const cleanTitle = stripFragment(
          working,
          toMatch.index,
          toMatch.index + toMatch[0].length,
        );
        return {
          matchedText: toMatch[0],
          cleanTitle,
          remindAt,
          planDay: targetDay,
          repeatRule: null,
          label: `${relativeDayLabel(targetDay, today)} ${formatTime(remindAt)}`,
          urgent,
        };
      }
    }
  }

  return null;
}
