import { useEffect, useMemo, useState } from "react";
import type { RepeatBasis, RepeatFreq, RepeatRule } from "../ipc/types";
import {
  formatTime,
  localDateTimeMs,
  localInputToMs,
  msToIsoDate,
  msToLocalInput,
  relativeDayLabel,
  todayIso,
} from "../lib/format";
import { t } from "../lib/i18n";
import {
  QUICK_CLOCK_SLOTS,
  RELATIVE_REMINDER_PRESETS,
  buildSmartQuickPresets,
  formatClockInput,
} from "../lib/reminders";
import {
  REPEAT_FREQ_OPTIONS,
  WEEKDAY_OPTIONS,
  buildDefaultRepeatRule,
  formatRepeatSummary,
  syncRepeatRuleTime,
} from "../lib/repeat";

export interface ReminderPickerValue {
  remindAt: number | null;
  remindOffsetMin: number | null;
  /** 用户已明确选择「现在提醒」。仅供本次提交，不写入草稿。 */
  immediate?: boolean;
  /** 仅当本次浮层内修改了明确截止时刻时才传递。 */
  dueAt?: number | null;
  /** 仅当启用 allowRepeat 且用户设置/更新重复规则时传递。 */
  repeatRule?: RepeatRule | null;
  /** 明确停止重复（如切换为不重复，或清除提醒时连带停止）。 */
  clearRepeat?: boolean;
  /** 强提醒开关（独立弹窗常驻直到用户主动处理）。 */
  urgent?: boolean;
}

export interface ReminderPickerProps {
  /** 原计划日：仅用于显示，不改写数据库原值。 */
  planDay: string;
  dueAt: number | null;
  /** 全日期限（无具体时刻）时保留原值，不强制改成 dueAt。 */
  dueDay?: string | null;
  remindAt: number | null;
  remindOffsetMin: number | null;
  repeatRule?: RepeatRule | null;
  /** 强提醒初始状态 */
  urgent?: boolean;
  /** 是否允许设置重复提醒（仅普通待办开启）。 */
  allowRepeat?: boolean;
  /** 重复规则时区，默认 Asia/Shanghai。 */
  tz?: string;
  onChange: (next: ReminderPickerValue) => void | Promise<void>;
  onClose?: () => void;
  /** 提醒候选日；顺延且已过计划日的待办传今天，未传时自动取今天。 */
  candidateDay?: string;
  /** 已有待办是否允许在「更多」里设置/修改截止时刻（有 dueDay 时由外层关闭）。 */
  allowDueEdit?: boolean;
  /** 只展开自定义提醒编辑（待办工具栏「自定义」），不重复显示快捷按钮。 */
  customOnly?: boolean;
  /** 新建草稿允许在「更多」清空尚未保存的可选截止时间；已有待办默认保留原期限。 */
  allowClearDue?: boolean;
  /** 测试/确定性注入当前时刻。 */
  nowMs?: number;
}

interface LocalReminder {
  remindAt: number | null;
  offset: number | null;
  dueAt: number | null;
  repeatRule: RepeatRule | null;
  urgent: boolean;
}

function previewText(
  today: string,
  dueAt: number | null,
  remindAt: number | null,
  offset: number | null,
  candidateDay: string,
  repeatRule: RepeatRule | null,
  urgent: boolean,
): string {
  const repeatPart = repeatRule ? ` · ↻ ${formatRepeatSummary(repeatRule)}` : "";
  const urgentPart = urgent && remindAt !== null ? t(" · 重要", " · Important") : "";
  const remindPart =
    remindAt !== null
      ? t(
          `${relativeDayLabel(msToIsoDate(remindAt), today)} ${formatTime(remindAt)} 提醒${
            offset !== null ? `（提前 ${Math.abs(offset)} 分钟）` : ""
          }${repeatPart}${urgentPart}`,
          `${relativeDayLabel(msToIsoDate(remindAt), today)} ${formatTime(remindAt)} reminder${
            offset !== null ? ` (${Math.abs(offset)} min before)` : ""
          }${repeatPart}${urgentPart}`,
        )
      : t("未设置提醒", "No reminder set");
  if (dueAt !== null) {
    const sameDay =
      remindAt !== null && msToIsoDate(dueAt) === msToIsoDate(remindAt);
    const duePart = sameDay
      ? t(`${formatTime(dueAt)} 截止`, `${formatTime(dueAt)} due`)
      : t(
          `${relativeDayLabel(msToIsoDate(dueAt), today)} ${formatTime(dueAt)} 截止`,
          `${relativeDayLabel(msToIsoDate(dueAt), today)} ${formatTime(dueAt)} due`,
        );
    return `${remindPart} · ${duePart}`;
  }
  if (remindAt !== null) return remindPart;
  return `${relativeDayLabel(candidateDay, today)} · ${remindPart}`;
}

/**
 * A.3a 统一提醒选择器：
 * - 上午 12:00 / 下午 18:00 / 自定义；同一快捷项再点一次取消，选中项着色并带勾；
 * - 自定义展开日期与具体时刻，可清除；「更多」内保留可选截止时刻与相对提醒；
 * - 取消恢复自定义打开前的值，不静默写入过去时间或晚于截止的快捷提醒；
 * - 顺延且已过原计划日的待办以今天为候选日，并明确显示原计划日不变。
 */
export function ReminderPicker({
  planDay,
  dueAt,
  dueDay = null,
  remindAt,
  remindOffsetMin,
  repeatRule = null,
  urgent = false,
  allowRepeat = false,
  tz = "Asia/Shanghai",
  onChange,
  onClose,
  candidateDay,
  allowDueEdit = true,
  customOnly = false,
  allowClearDue = false,
  nowMs,
}: ReminderPickerProps) {
  const clock = () => (nowMs ?? Date.now());
  const today = nowMs !== undefined ? msToIsoDate(nowMs) : todayIso();
  const effectiveCandidate =
    candidateDay ?? (planDay && planDay < today ? today : planDay || today);
  const dueEditable = allowDueEdit && !dueDay;

  const [local, setLocal] = useState<LocalReminder>({
    remindAt,
    offset: remindOffsetMin,
    dueAt,
    repeatRule: repeatRule ?? null,
    urgent: Boolean(urgent && remindAt !== null),
  });
  const [customOpen, setCustomOpen] = useState(customOnly);
  const [moreOpen, setMoreOpen] = useState(false);
  const [draft, setDraft] = useState<LocalReminder>({
    remindAt,
    offset: remindOffsetMin,
    dueAt,
    repeatRule: repeatRule ?? null,
    urgent: Boolean(urgent && remindAt !== null),
  });
  const [customDate, setCustomDate] = useState(
    remindAt !== null ? msToIsoDate(remindAt) : effectiveCandidate,
  );
  const [customTime, setCustomTime] = useState(
    remindAt !== null ? formatClockInput(remindAt) : "",
  );
  const [dueText, setDueText] = useState(dueAt !== null ? msToLocalInput(dueAt) : "");
  const [pastTime, setPastTime] = useState<number | null>(null);
  const [lateConfirmAt, setLateConfirmAt] = useState<number | null>(null);
  const [customError, setCustomError] = useState<string | null>(null);

  useEffect(() => {
    if (customOpen) return;
    setLocal({
      remindAt,
      offset: remindOffsetMin,
      dueAt,
      repeatRule: repeatRule ?? null,
      urgent: Boolean(urgent && remindAt !== null),
    });
  }, [remindAt, remindOffsetMin, dueAt, repeatRule, urgent, customOpen]);

  useEffect(() => {
    if (!onClose) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      if (customOpen) {
        cancelCustom();
      } else {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onClose, customOpen]);

  const fireChange = (next: LocalReminder, immediate = false) => {
    const normalizedRepeat =
      next.remindAt === null
        ? null
        : next.repeatRule
          ? syncRepeatRuleTime(next.repeatRule, next.remindAt)
          : null;
    const normalizedUrgent = next.remindAt !== null && Boolean(next.urgent);
    const finalized: LocalReminder = {
      ...next,
      repeatRule: normalizedRepeat,
      urgent: normalizedUrgent,
    };
    setLocal(finalized);
    const value: ReminderPickerValue = {
      remindAt: finalized.remindAt,
      remindOffsetMin: finalized.offset,
      urgent: finalized.urgent,
    };
    if (finalized.dueAt !== dueAt) value.dueAt = finalized.dueAt;
    if (allowRepeat) {
      if (finalized.repeatRule) {
        value.repeatRule = finalized.repeatRule;
      } else if (repeatRule || local.repeatRule) {
        value.repeatRule = null;
        value.clearRepeat = true;
      }
    }
    if (immediate) value.immediate = true;
    void Promise.resolve(onChange(value)).catch(() => undefined);
  };

  const candidateLabel = relativeDayLabel(effectiveCandidate, today);
  const differsFromPlan = Boolean(planDay) && effectiveCandidate !== planDay;

  const initializeCustom = (source: LocalReminder) => {
    setDraft(source);
    const validRemind = source.remindAt !== null ? source.remindAt : null;
    if (validRemind !== null) {
      setCustomDate(msToIsoDate(validRemind));
      setCustomTime(formatClockInput(validRemind));
    } else {
      setCustomDate(effectiveCandidate);
      setCustomTime("");
    }
    setDueText(source.dueAt !== null ? msToLocalInput(source.dueAt) : "");
    setMoreOpen(false);
    setCustomError(null);
    setPastTime(null);
    setLateConfirmAt(null);
  };

  const openCustom = () => {
    if (customOpen) return;
    initializeCustom(local);
    setCustomOpen(true);
  };

  const cancelCustom = () => {
    setCustomOpen(false);
    setMoreOpen(false);
    setDraft(local);
    setPastTime(null);
    setLateConfirmAt(null);
    setCustomError(null);
    if (customOnly) onClose?.();
  };

  const chooseSmartAt = (at: number) => {
    setLateConfirmAt(null);
    setPastTime(null);
    if (local.remindAt === at && local.offset === null) {
      fireChange({ ...local, remindAt: null, offset: null, repeatRule: null, urgent: false });
      setCustomOpen(false);
      setMoreOpen(false);
      return;
    }
    if (local.dueAt !== null && at > local.dueAt) {
      setLateConfirmAt(at);
      return;
    }
    fireChange({
      ...local,
      remindAt: at,
      offset: null,
      repeatRule: local.repeatRule ? syncRepeatRuleTime(local.repeatRule, at) : null,
    });
    setCustomOpen(false);
    setMoreOpen(false);
  };

  const confirmLate = () => {
    if (lateConfirmAt === null) return;
    setLateConfirmAt(null);
    fireChange({
      ...local,
      remindAt: lateConfirmAt,
      offset: null,
      repeatRule: local.repeatRule ? syncRepeatRuleTime(local.repeatRule, lateConfirmAt) : null,
    });
  };

  const toggleUrgent = (checked: boolean) => {
    if (customOpen) {
      setDraft((prev) => ({ ...prev, urgent: checked }));
    } else {
      fireChange({ ...local, urgent: checked });
    }
  };

  const selectRepeatFreq = (freq: RepeatFreq | "none") => {
    const target = customOpen ? draft : local;
    if (target.remindAt === null) return;
    const nextRule =
      freq === "none" ? null : buildDefaultRepeatRule(freq, target.remindAt, tz);
    if (customOpen) {
      setDraft((prev) => ({ ...prev, repeatRule: nextRule }));
    } else {
      fireChange({ ...local, repeatRule: nextRule });
    }
  };

  const changeRepeatInterval = (interval: number) => {
    const target = customOpen ? draft : local;
    if (!target.repeatRule || target.repeatRule.freq === "weekdays") return;
    const clamped = Math.max(1, Math.min(99, Math.round(interval) || 1));
    const nextRule: RepeatRule = { ...target.repeatRule, interval: clamped };
    if (customOpen) {
      setDraft((prev) => ({ ...prev, repeatRule: nextRule }));
    } else {
      fireChange({ ...local, repeatRule: nextRule });
    }
  };

  const changeRepeatBasis = (basis: RepeatBasis) => {
    const target = customOpen ? draft : local;
    if (!target.repeatRule) return;
    const nextRule: RepeatRule = {
      ...target.repeatRule,
      basis: basis === "completion" ? "completion" : undefined,
    };
    if (customOpen) {
      setDraft((prev) => ({ ...prev, repeatRule: nextRule }));
    } else {
      fireChange({ ...local, repeatRule: nextRule });
    }
  };

  const toggleRepeatWeekday = (day: number) => {
    const target = customOpen ? draft : local;
    if (!target.repeatRule || target.repeatRule.freq !== "weekly") return;
    const current = target.repeatRule.byWeekday ?? [];
    const exists = current.includes(day);
    if (exists && current.length <= 1) return;
    const nextDays = exists
      ? current.filter((d) => d !== day)
      : [...current, day].sort((a, b) => a - b);
    const nextRule: RepeatRule = { ...target.repeatRule, byWeekday: nextDays };
    if (customOpen) {
      setDraft((prev) => ({ ...prev, repeatRule: nextRule }));
    } else {
      fireChange({ ...local, repeatRule: nextRule });
    }
  };

  const changeRepeatMonthday = (monthday: number) => {
    const target = customOpen ? draft : local;
    if (!target.repeatRule || target.repeatRule.freq !== "monthly") return;
    const clamped = Math.max(1, Math.min(31, monthday));
    const nextRule: RepeatRule = { ...target.repeatRule, byMonthday: clamped };
    if (customOpen) {
      setDraft((prev) => ({ ...prev, repeatRule: nextRule }));
    } else {
      fireChange({ ...local, repeatRule: nextRule });
    }
  };

  const handleCustomTimeChange = (date: string, time: string) => {
    setCustomDate(date);
    setCustomTime(time);
    setCustomError(null);
    if (!date && !time) {
      setDraft((previous) => ({ ...previous, remindAt: null, offset: null }));
      return;
    }
    if (!date || !time) {
      setDraft((previous) => ({ ...previous, remindAt: null, offset: null }));
      return;
    }
    const ms = localDateTimeMs(date, time);
    setDraft((previous) => ({ ...previous, remindAt: ms, offset: null }));
  };

  const handleDueTextChange = (value: string) => {
    setDueText(value);
    setCustomError(null);
    if (value === "") {
      if (draft.offset !== null) {
        setCustomDate("");
        setCustomTime("");
      }
      setDraft((previous) => ({
        ...previous,
        dueAt: null,
        ...(previous.offset !== null ? { remindAt: null, offset: null } : {}),
      }));
      return;
    }
    const due = localInputToMs(value);
    if (due === null) return;
    if (draft.offset !== null) {
      const at = due + draft.offset * 60_000;
      setCustomDate(msToIsoDate(at));
      setCustomTime(formatClockInput(at));
    }
    setDraft((previous) => ({
      ...previous,
      dueAt: due,
      ...(previous.offset !== null ? { remindAt: due + previous.offset * 60_000 } : {}),
    }));
  };

  const chooseRelative = (offset: number) => {
    if (draft.dueAt === null) {
      setCustomError(t("请先在「更多」中设置明确的截止时间，再选相对提醒", "Set an explicit due time under \"More\" before choosing a relative reminder"));
      return;
    }
    const nextAt = draft.dueAt + offset * 60_000;
    setCustomError(null);
    setDraft((previous) => ({ ...previous, offset, remindAt: nextAt }));
    setCustomTime(formatClockInput(nextAt));
    setCustomDate(msToIsoDate(nextAt));
  };

  const submitCustom = () => {
    const hasDate = customDate.trim() !== "";
    const hasTime = customTime.trim() !== "";
    // A prefilled plan date alone is not a reminder when only setting a deadline.
    const deadlineOnly = !hasTime && draft.remindAt === null && dueText !== "";
    if (hasDate !== hasTime && !deadlineOnly) {
      setCustomError(t("请同时选择提醒日期和具体时刻", "Choose both a reminder date and time"));
      return;
    }
    let next = { ...draft };
    if (hasDate && hasTime) {
      const ms = localDateTimeMs(customDate, customTime);
      if (ms === null) {
        setCustomError(t("提醒日期或时刻无效", "Invalid reminder date or time"));
        return;
      }
      next.remindAt = ms;
      // 相对提醒派生出的日期/时刻在未手动改动时保留 offset；手动改时间时已清空 offset。
      if (draft.offset === null || draft.dueAt === null) {
        next.offset = null;
      }
    } else if (!hasTime) {
      // 用户清空了日期和时刻：按清除提醒处理，同时停止重复。
      next.remindAt = null;
      next.offset = null;
      next.repeatRule = null;
    }
    if (next.offset !== null && next.dueAt === null) {
      next.offset = null;
    }
    if (dueEditable && dueText.trim() !== "") {
      const due = localInputToMs(dueText);
      if (due === null) {
        setCustomError(t("截止时间格式无效", "Invalid due time format"));
        return;
      }
      next.dueAt = due;
      if (next.offset !== null) next.remindAt = due + next.offset * 60_000;
    } else if (dueEditable && dueText.trim() === "" && dueAt !== null) {
      if (!allowClearDue) {
        setCustomError(t("已有截止时间不能在此清除；请直接修改具体时刻", "An existing due time can't be cleared here; edit the time directly"));
        return;
      }
      next.dueAt = null;
      if (next.offset !== null) {
        next.offset = null;
        next.remindAt = null;
      }
    }
    if (next.remindAt !== null && next.remindAt <= clock()) {
      setPastTime(next.remindAt);
      return;
    }
    setDraft(next);
    fireChange(next);
    setCustomOpen(false);
    setMoreOpen(false);
    setPastTime(null);
    setCustomError(null);
    if (customOnly) onClose?.();
  };

  const chooseNow = () => {
    const now = clock();
    const next: LocalReminder = {
      ...draft,
      dueAt: customOpen ? draft.dueAt : local.dueAt,
      remindAt: now,
      offset: null,
    };
    fireChange(next, customOnly);
    setPastTime(null);
    setCustomError(null);
    if (customOpen) {
      setCustomOpen(false);
      setMoreOpen(false);
      if (customOnly) onClose?.();
    }
  };

  const chooseNone = () => {
    const next: LocalReminder = customOpen
      ? { ...draft, remindAt: null, offset: null, repeatRule: null, urgent: false }
      : { ...local, remindAt: null, offset: null, repeatRule: null, urgent: false };
    fireChange(next);
    setPastTime(null);
    setCustomError(null);
    if (customOpen) {
      setDraft(next);
      setCustomOpen(false);
      setMoreOpen(false);
      if (customOnly) onClose?.();
    }
  };

  const smartPresets = useMemo(
    () => buildSmartQuickPresets(clock()),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [effectiveCandidate, today, nowMs],
  );

  const display: LocalReminder = customOpen ? draft : local;

  const renderRepeatSection = (target: LocalReminder) => {
    if (!allowRepeat || target.remindAt === null) return null;
    const rule = target.repeatRule;
    const unitLabel =
      rule?.freq === "daily"
        ? t("天", "day(s)")
        : rule?.freq === "weekly"
          ? t("周", "week(s)")
          : t("个月", "month(s)");
    return (
      <div className="reminder-repeat-section" role="group" aria-label={t("重复规则", "Repeat rule")}>
        <span className="reminder-repeat-label">{t("重复", "Repeat")}</span>
        <div className="reminder-repeat-chips">
          {REPEAT_FREQ_OPTIONS.map((opt) => {
            const active = (rule?.freq ?? "none") === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                className={`chip ${active ? "active" : ""}`}
                aria-pressed={active}
                onClick={() => selectRepeatFreq(opt.value)}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
        {rule && rule.freq !== "weekdays" ? (
          <div className="reminder-repeat-extra">
            <label className="reminder-repeat-interval">
              <span>{t("每", "Every")}</span>
              <input
                type="number"
                min={1}
                max={99}
                aria-label={t("重复间隔", "Repeat interval")}
                value={rule.interval ?? 1}
                onChange={(event) => changeRepeatInterval(Number(event.target.value))}
              />
              <span>{unitLabel}</span>
            </label>
            <div className="reminder-repeat-basis" role="group" aria-label={t("重复基准", "Repeat basis")}>
              <button
                type="button"
                className={`chip ${(rule.basis ?? "schedule") === "schedule" ? "active" : ""}`}
                aria-pressed={(rule.basis ?? "schedule") === "schedule"}
                onClick={() => changeRepeatBasis("schedule")}
              >
                {t("按计划日", "By scheduled date")}
              </button>
              <button
                type="button"
                className={`chip ${rule.basis === "completion" ? "active" : ""}`}
                aria-pressed={rule.basis === "completion"}
                onClick={() => changeRepeatBasis("completion")}
              >
                {t("按完成日", "By completion date")}
              </button>
            </div>
          </div>
        ) : null}
        {rule?.freq === "weekly" ? (
          <div className="reminder-repeat-weekdays" role="group" aria-label={t("选择重复星期", "Select repeat weekdays")}>
            {WEEKDAY_OPTIONS.map((wd) => {
              const selected = (rule.byWeekday ?? []).includes(wd.value);
              return (
                <button
                  key={wd.value}
                  type="button"
                  className={`chip repeat-wd-chip ${selected ? "active" : ""}`}
                  aria-pressed={selected}
                  onClick={() => toggleRepeatWeekday(wd.value)}
                >
                  {wd.label}
                </button>
              );
            })}
          </div>
        ) : null}
        {rule?.freq === "monthly" ? (
          <label className="reminder-repeat-monthday">
            <span>{t("每月", "Every month on day")}</span>
            <select
              aria-label={t("每月重复日期", "Day of month to repeat")}
              value={rule.byMonthday ?? 1}
              onChange={(event) => changeRepeatMonthday(Number(event.target.value))}
            >
              {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
                <option key={d} value={d}>
                  {t(`${d} 日`, `${d}`)}
                </option>
              ))}
            </select>
            {(rule.byMonthday ?? 1) >= 29 ? (
              <span className="field-hint">{t("月末无该日时取当月最后一天", "Uses the last day of the month when the day doesn't exist")}</span>
            ) : null}
          </label>
        ) : null}
      </div>
    );
  };

  const renderUrgentToggle = (target: LocalReminder) => {
    if (target.remindAt === null) return null;
    return (
      <label className="reminder-urgent-row">
        <span className="reminder-urgent-text">
          <strong>{t("重要", "Important")}</strong>
          <span className="muted small">{t("弹窗常驻，直到手动处理", "Stays on screen until handled")}</span>
        </span>
        <input
          type="checkbox"
          className="reminder-urgent-switch"
          aria-label={t("重要", "Important")}
          checked={target.urgent}
          onChange={(event) => toggleUrgent(event.target.checked)}
        />
      </label>
    );
  };

  return (
    <div className="reminder-panel" role="dialog" aria-label={t("选择提醒", "Choose reminder")}>
      <header className="reminder-panel-head">
        <div>
          <strong>{customOnly ? t("自定义提醒", "Custom reminder") : t("提醒", "Reminder")}</strong>
          {!customOnly ? (
            <span className="reminder-candidate-day" data-candidate-day={effectiveCandidate}>
              {t(`提醒候选日：${candidateLabel}（${effectiveCandidate}）`, `Candidate day: ${candidateLabel} (${effectiveCandidate})`)}
            </span>
          ) : null}
        </div>
        {onClose ? (
          <button
            type="button"
            className="link-btn"
            aria-label={customOnly ? t("关闭自定义提醒", "Close custom reminder") : t("关闭提醒选择", "Close reminder picker")}
            onClick={onClose}
          >
            {customOnly ? t("关闭", "Close") : t("完成", "Done")}
          </button>
        ) : null}
      </header>

      {differsFromPlan ? (
        <p className="reminder-candidate-note" role="note">
          {t(
            `原计划 ${planDay}，不改原计划日；本次提醒以${candidateLabel}为候选日。`,
            `Original plan: ${planDay} (unchanged); this reminder uses ${candidateLabel} as the candidate day.`,
          )}
        </p>
      ) : null}
      {dueDay ? (
        <p className="reminder-candidate-note" role="note">
          {t(
            `截止日为 ${dueDay}（全天）；相对提醒仅适用于具体截止时刻。`,
            `Due date: ${dueDay} (all day); relative reminders only apply to a specific due time.`,
          )}
        </p>
      ) : null}

      {!customOnly ? (
        <div className="reminder-smart-wrap">
          <div className="reminder-smart-grid" role="group" aria-label={t("快捷提醒", "Quick reminders")}>
            {smartPresets.map((preset) => {
              const selected = display.remindAt === preset.at && display.offset === null;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`chip reminder-smart-chip ${selected ? "active" : ""}`}
                  aria-label={`${preset.label} ${preset.subLabel}`}
                  aria-pressed={selected}
                  onClick={() => chooseSmartAt(preset.at)}
                >
                  <span className="reminder-smart-label">
                    {selected ? (
                      <span className="reminder-check" aria-hidden="true">
                        ✓
                      </span>
                    ) : null}
                    {preset.label}
                  </span>
                  <span className="reminder-smart-sub">{preset.subLabel}</span>
                </button>
              );
            })}
          </div>
          <button
            type="button"
            className={`chip reminder-custom-toggle ${customOpen ? "active" : ""}`}
            aria-expanded={customOpen}
            aria-pressed={customOpen}
            onClick={() => {
              if (customOpen) cancelCustom();
              else openCustom();
            }}
          >
            {customOpen ? t("收起自定义", "Hide custom") : t("自定义日期与时刻", "Custom date & time")}
          </button>
        </div>
      ) : null}

      {!customOnly && lateConfirmAt !== null ? (
        <div className="reminder-late-confirm" role="alert">
          <p>
            {t(
              `所选提醒 ${formatTime(lateConfirmAt)} 晚于已有截止时间${
                local.dueAt !== null ? ` ${formatTime(local.dueAt)}` : ""
              }，仍要设置并替换原提醒吗？`,
              `The selected reminder ${formatTime(lateConfirmAt)} is later than the due time${
                local.dueAt !== null ? ` ${formatTime(local.dueAt)}` : ""
              }. Set it anyway and replace the current reminder?`,
            )}
          </p>
          <div className="reminder-past-actions">
            <button type="button" className="btn tiny primary" onClick={confirmLate}>
              {t("仍要设置", "Set anyway")}
            </button>
            <button type="button" className="btn tiny" onClick={() => setLateConfirmAt(null)}>
              {t("取消", "Cancel")}
            </button>
          </div>
        </div>
      ) : null}

      {pastTime !== null ? (
        <div className="reminder-past" role="alert">
          <p>{t(`这个时间已经过去（${formatTime(pastTime)}）`, `This time has already passed (${formatTime(pastTime)})`)}</p>
          <div className="reminder-past-actions">
            <button type="button" className="btn tiny primary" onClick={chooseNow}>
              {t("现在提醒", "Remind now")}
            </button>
            <button
              type="button"
              className="btn tiny"
              onClick={() => {
                setPastTime(null);
                setCustomError(null);
              }}
            >
              {t("重新选择", "Choose again")}
            </button>
            <button type="button" className="btn tiny" onClick={chooseNone}>
              {t("不提醒", "No reminder")}
            </button>
          </div>
        </div>
      ) : null}

      {customOpen ? (
        <div className="reminder-custom-panel">
          <div className="reminder-custom-fields">
            <label className="reminder-custom-field">
              <span>{t("提醒日期", "Reminder date")}</span>
              <input
                type="date"
                aria-label={t("自定义提醒日期", "Custom reminder date")}
                value={customDate}
                onChange={(event) =>
                  handleCustomTimeChange(event.target.value, customTime)
                }
              />
            </label>
            <label className="reminder-custom-field">
              <span>{t("提醒时刻", "Reminder time")}</span>
              <input
                type="time"
                aria-label={t("自定义提醒时间", "Custom reminder time")}
                value={customTime}
                onChange={(event) =>
                  handleCustomTimeChange(customDate, event.target.value)
                }
              />
            </label>
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                setDraft((previous) => ({ ...previous, remindAt: null, offset: null, repeatRule: null, urgent: false }));
                setCustomDate("");
                setCustomTime("");
                setPastTime(null);
                setCustomError(null);
              }}
            >
              {draft.repeatRule ? t("清除提醒并停止重复", "Clear reminder and stop repeating") : t("清除提醒", "Clear reminder")}
            </button>
          </div>

          <div className="reminder-clock-slots" role="group" aria-label={t("常用时刻", "Common times")}>
            {QUICK_CLOCK_SLOTS.map((slot) => (
              <button
                key={slot}
                type="button"
                className={`chip reminder-clock-chip ${customTime === slot ? "active" : ""}`}
                onClick={() => handleCustomTimeChange(customDate || effectiveCandidate, slot)}
              >
                {slot}
              </button>
            ))}
          </div>

          {renderUrgentToggle(draft)}
          {renderRepeatSection(draft)}

          <button
            type="button"
            className="link-btn reminder-more-toggle"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen((open) => !open)}
          >
            {t("更多", "More")}
          </button>
          {moreOpen ? (
            <div className="reminder-more-panel">
              {dueEditable ? (
                <label className="reminder-custom-field">
                  <span>{t("截止时间（可选）", "Due time (optional)")}</span>
                  <input
                    type="datetime-local"
                    aria-label={t("可选截止时间", "Optional due time")}
                    value={dueText}
                    onChange={(event) => handleDueTextChange(event.target.value)}
                  />
                </label>
              ) : (
                <p className="reminder-candidate-note">
                  {t(
                    `既有截止期限不可在此清除（${dueDay ? `${dueDay} 全天` : "保持原截止时刻"}）。`,
                    `The existing due time can't be cleared here (${dueDay ? `${dueDay} all day` : "the original due time is kept"}).`,
                  )}
                </p>
              )}
              <div className="reminder-presets" role="group" aria-label={t("相对截止时间的提醒", "Remind relative to due time")}>
                {RELATIVE_REMINDER_PRESETS.map((preset) => {
                  const active = draft.offset === preset.offset && draft.remindAt !== null;
                  const disabled = draft.dueAt === null;
                  return (
                    <button
                      key={preset.offset}
                      type="button"
                      className={`chip ${active ? "active" : ""}`}
                      aria-pressed={active}
                      disabled={disabled}
                      onClick={() => chooseRelative(preset.offset)}
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>
              {draft.dueAt === null ? (
                <p className="field-hint">
                  {t(
                    "设置明确截止时间后可选相对提醒；相对提醒会随截止时间移动。",
                    "Relative reminders become available once a specific due time is set, and they move with the due time.",
                  )}
                </p>
              ) : null}
            </div>
          ) : null}

          {customError ? (
            <p className="inline-error" role="alert">
              {customError}
            </p>
          ) : null}
          <div className="reminder-custom-actions">
            <button type="button" className="btn tiny" onClick={cancelCustom}>
              {t("取消", "Cancel")}
            </button>
            <button type="button" className="btn tiny primary" onClick={submitCustom}>
              {t("完成", "Done")}
            </button>
          </div>
        </div>
      ) : null}

      {!customOpen && !customOnly ? renderUrgentToggle(display) : null}
      {!customOpen && !customOnly ? renderRepeatSection(display) : null}

      <p className="reminder-preview" role="status">
        {pastTime !== null
          ? t(
              `原定 ${relativeDayLabel(msToIsoDate(pastTime), today)} ${formatTime(pastTime)}（已过去）`,
              `Originally ${relativeDayLabel(msToIsoDate(pastTime), today)} ${formatTime(pastTime)} (passed)`,
            )
          : previewText(
              today,
              display.dueAt,
              display.remindAt,
              display.offset,
              effectiveCandidate,
              display.repeatRule,
              display.urgent,
            )}
      </p>

      {pastTime === null && !customOpen && !customOnly ? (
        <div className="reminder-panel-foot">
          <button
            type="button"
            className="link-btn"
            aria-pressed={display.remindAt === null}
            onClick={chooseNone}
          >
            {display.repeatRule ? t("不提醒（同时停止重复）", "No reminder (also stop repeating)") : t("不提醒", "No reminder")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

export default ReminderPicker;
