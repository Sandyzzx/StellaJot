import { useEffect, useMemo, useState } from "react";
import {
  formatTime,
  localDateTimeMs,
  localInputToMs,
  msToIsoDate,
  msToLocalInput,
  relativeDayLabel,
  todayIso,
} from "../lib/format";
import {
  QUICK_REMINDER_PRESETS,
  RELATIVE_REMINDER_PRESETS,
  formatClockInput,
  isQuickReminderPast,
  quickReminderAt,
  quickReminderPastHint,
  type QuickReminderKind,
} from "../lib/reminders";

export interface ReminderPickerValue {
  remindAt: number | null;
  remindOffsetMin: number | null;
  /** 用户已明确选择「现在提醒」。仅供本次提交，不写入草稿。 */
  immediate?: boolean;
  /** 仅当本次浮层内修改了明确截止时刻时才传递。 */
  dueAt?: number | null;
}

export interface ReminderPickerProps {
  /** 原计划日：仅用于显示，不改写数据库原值。 */
  planDay: string;
  dueAt: number | null;
  /** 全日期限（无具体时刻）时保留原值，不强制改成 dueAt。 */
  dueDay?: string | null;
  remindAt: number | null;
  remindOffsetMin: number | null;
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
}

function previewText(
  today: string,
  dueAt: number | null,
  remindAt: number | null,
  offset: number | null,
  candidateDay: string,
): string {
  const remindPart =
    remindAt !== null
      ? `${relativeDayLabel(msToIsoDate(remindAt), today)} ${formatTime(remindAt)} 提醒${
          offset !== null ? `（提前 ${Math.abs(offset)} 分钟）` : ""
        }`
      : "未设置提醒";
  if (dueAt !== null) {
    const sameDay =
      remindAt !== null && msToIsoDate(dueAt) === msToIsoDate(remindAt);
    const duePart = sameDay
      ? `${formatTime(dueAt)} 截止`
      : `${relativeDayLabel(msToIsoDate(dueAt), today)} ${formatTime(dueAt)} 截止`;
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
  });
  const [customOpen, setCustomOpen] = useState(customOnly);
  const [moreOpen, setMoreOpen] = useState(false);
  const [draft, setDraft] = useState<LocalReminder>({ remindAt, offset: remindOffsetMin, dueAt });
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
    setLocal({ remindAt, offset: remindOffsetMin, dueAt });
  }, [remindAt, remindOffsetMin, dueAt, customOpen]);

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
    setLocal(next);
    const value: ReminderPickerValue = {
      remindAt: next.remindAt,
      remindOffsetMin: next.offset,
    };
    if (next.dueAt !== dueAt) value.dueAt = next.dueAt;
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

  const chooseQuick = (kind: QuickReminderKind) => {
    if (isQuickReminderPast(effectiveCandidate, kind, clock())) return;
    const at = quickReminderAt(effectiveCandidate, kind);
    if (at === null) return;
    setLateConfirmAt(null);
    setPastTime(null);
    if (local.remindAt === at && local.offset === null) {
      fireChange({ ...local, remindAt: null, offset: null });
      setCustomOpen(false);
      setMoreOpen(false);
      return;
    }
    if (local.dueAt !== null && at > local.dueAt) {
      setLateConfirmAt(at);
      return;
    }
    fireChange({ ...local, remindAt: at, offset: null });
    setCustomOpen(false);
    setMoreOpen(false);
  };

  const confirmLate = () => {
    if (lateConfirmAt === null) return;
    setLateConfirmAt(null);
    fireChange({ ...local, remindAt: lateConfirmAt, offset: null });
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
      setCustomError("请先在「更多」中设置明确的截止时间，再选相对提醒");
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
      setCustomError("请同时选择提醒日期和具体时刻");
      return;
    }
    let next = { ...draft };
    if (hasDate && hasTime) {
      const ms = localDateTimeMs(customDate, customTime);
      if (ms === null) {
        setCustomError("提醒日期或时刻无效");
        return;
      }
      next.remindAt = ms;
      // 相对提醒派生出的日期/时刻在未手动改动时保留 offset；手动改时间时已清空 offset。
      if (draft.offset === null || draft.dueAt === null) {
        next.offset = null;
      }
    } else if (!hasTime) {
      // 用户清空了日期和时刻：按清除提醒处理。
      next.remindAt = null;
      next.offset = null;
    }
    if (next.offset !== null && next.dueAt === null) {
      next.offset = null;
    }
    if (dueEditable && dueText.trim() !== "") {
      const due = localInputToMs(dueText);
      if (due === null) {
        setCustomError("截止时间格式无效");
        return;
      }
      next.dueAt = due;
      if (next.offset !== null) next.remindAt = due + next.offset * 60_000;
    } else if (dueEditable && dueText.trim() === "" && dueAt !== null) {
      if (!allowClearDue) {
        setCustomError("已有截止时间不能在此清除；请直接修改具体时刻");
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
      ? { ...draft, remindAt: null, offset: null }
      : { ...local, remindAt: null, offset: null };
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

  const pastHints = useMemo(
    () =>
      QUICK_REMINDER_PRESETS.map((preset) => ({
        kind: preset.kind,
        hint: quickReminderPastHint(effectiveCandidate, preset.kind, today, clock()),
      })).filter((entry) => entry.hint !== null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [effectiveCandidate, today, nowMs],
  );

  const display: LocalReminder = customOpen ? draft : local;
  return (
    <div className="reminder-panel" role="dialog" aria-label="选择提醒">
      <header className="reminder-panel-head">
        <div>
          <strong>{customOnly ? "自定义提醒" : "提醒"}</strong>
          {!customOnly ? (
            <span className="reminder-candidate-day" data-candidate-day={effectiveCandidate}>
              提醒候选日：{candidateLabel}（{effectiveCandidate}）
            </span>
          ) : null}
        </div>
        {onClose ? (
          <button
            type="button"
            className="link-btn"
            aria-label={customOnly ? "关闭自定义提醒" : "关闭提醒选择"}
            onClick={onClose}
          >
            {customOnly ? "关闭" : "完成"}
          </button>
        ) : null}
      </header>

      {differsFromPlan ? (
        <p className="reminder-candidate-note" role="note">
          原计划 {planDay}，不改原计划日；本次提醒以{candidateLabel}为候选日。
        </p>
      ) : null}
      {dueDay ? (
        <p className="reminder-candidate-note" role="note">
          截止日为 {dueDay}（全天）；相对提醒仅适用于具体截止时刻。
        </p>
      ) : null}

      {!customOnly ? (
        <>
          <div className="reminder-quick-row" role="group" aria-label="快捷提醒">
            {QUICK_REMINDER_PRESETS.map((preset) => {
              const at = quickReminderAt(effectiveCandidate, preset.kind);
              const past = at !== null && at <= clock();
              const selected = at !== null && display.remindAt === at && display.offset === null;
              const hint = quickReminderPastHint(effectiveCandidate, preset.kind, today, clock());
              return (
                <button
                  key={preset.kind}
                  type="button"
                  className={`chip reminder-quick-chip ${selected ? "active" : ""} ${past ? "is-past" : ""}`}
                  aria-label={preset.label}
                  aria-pressed={selected}
                  disabled={past}
                  title={hint ?? undefined}
                  onClick={() => chooseQuick(preset.kind)}
                >
                  {selected ? (
                    <span className="reminder-check" aria-hidden="true">
                      ✓
                    </span>
                  ) : null}
                  {preset.label}
                </button>
              );
            })}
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
              自定义
            </button>
          </div>
          {pastHints.length > 0 ? (
            <div className="reminder-past-hints">
              {pastHints.map((entry) => (
                <span key={entry.kind} className="reminder-quick-hint">
                  {entry.hint}
                </span>
              ))}
            </div>
          ) : null}
        </>
      ) : null}

      {!customOnly && lateConfirmAt !== null ? (
        <div className="reminder-late-confirm" role="alert">
          <p>
            所选提醒 {formatTime(lateConfirmAt)} 晚于已有截止时间
            {local.dueAt !== null ? ` ${formatTime(local.dueAt)}` : ""}，仍要设置并替换原提醒吗？
          </p>
          <div className="reminder-past-actions">
            <button type="button" className="btn tiny primary" onClick={confirmLate}>
              仍要设置
            </button>
            <button type="button" className="btn tiny" onClick={() => setLateConfirmAt(null)}>
              取消
            </button>
          </div>
        </div>
      ) : null}

      {pastTime !== null ? (
        <div className="reminder-past" role="alert">
          <p>这个时间已经过去（{formatTime(pastTime)}）</p>
          <div className="reminder-past-actions">
            <button type="button" className="btn tiny primary" onClick={chooseNow}>
              现在提醒
            </button>
            <button
              type="button"
              className="btn tiny"
              onClick={() => {
                setPastTime(null);
                setCustomError(null);
              }}
            >
              重新选择
            </button>
            <button type="button" className="btn tiny" onClick={chooseNone}>
              不提醒
            </button>
          </div>
        </div>
      ) : null}

      {customOpen ? (
        <div className="reminder-custom-panel">
          <div className="reminder-custom-fields">
            <label className="reminder-custom-field">
              <span>提醒日期</span>
              <input
                type="date"
                aria-label="自定义提醒日期"
                value={customDate}
                onChange={(event) =>
                  handleCustomTimeChange(event.target.value, customTime)
                }
              />
            </label>
            <label className="reminder-custom-field">
              <span>提醒时刻</span>
              <input
                type="time"
                aria-label="自定义提醒时间"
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
                setDraft((previous) => ({ ...previous, remindAt: null, offset: null }));
                setCustomDate("");
                setCustomTime("");
                setPastTime(null);
                setCustomError(null);
              }}
            >
              清除提醒
            </button>
          </div>

          <button
            type="button"
            className="link-btn reminder-more-toggle"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen((open) => !open)}
          >
            更多
          </button>
          {moreOpen ? (
            <div className="reminder-more-panel">
              {dueEditable ? (
                <label className="reminder-custom-field">
                  <span>截止时间（可选）</span>
                  <input
                    type="datetime-local"
                    aria-label="可选截止时间"
                    value={dueText}
                    onChange={(event) => handleDueTextChange(event.target.value)}
                  />
                </label>
              ) : (
                <p className="reminder-candidate-note">
                  既有截止期限不可在此清除（{dueDay ? `${dueDay} 全天` : "保持原截止时刻"}）。
                </p>
              )}
              <div className="reminder-presets" role="group" aria-label="相对截止时间的提醒">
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
                <p className="field-hint">设置明确截止时间后可选相对提醒；相对提醒会随截止时间移动。</p>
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
              取消
            </button>
            <button type="button" className="btn tiny primary" onClick={submitCustom}>
              完成
            </button>
          </div>
        </div>
      ) : null}

      <p className="reminder-preview" role="status">
        {pastTime !== null
          ? `原定 ${relativeDayLabel(msToIsoDate(pastTime), today)} ${formatTime(pastTime)}（已过去）`
          : previewText(
              today,
              display.dueAt,
              display.remindAt,
              display.offset,
              effectiveCandidate,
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
            不提醒
          </button>
        </div>
      ) : null}
    </div>
  );
}

export default ReminderPicker;
