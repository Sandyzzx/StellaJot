import { useEffect, useState } from "react";
import {
  formatTime,
  localInputToMs,
  msToIsoDate,
  msToLocalInput,
  relativeDayLabel,
  todayIso,
} from "../lib/format";

export interface ReminderPickerValue {
  remindAt: number | null;
  remindOffsetMin: number | null;
}

export interface ReminderPickerProps {
  /** 计划日（仅计划日时用于判断今天是哪天）。 */
  planDay: string;
  dueAt: number | null;
  remindAt: number | null;
  remindOffsetMin: number | null;
  onChange: (next: ReminderPickerValue) => void;
  onClose?: () => void;
  /** 测试/注入当前时刻。 */
  nowMs?: number;
}

const PRESETS: Array<{ offset: number; label: string }> = [
  { offset: 0, label: "准时" },
  { offset: -10, label: "提前 10 分钟" },
  { offset: -30, label: "提前 30 分钟" },
  { offset: -60, label: "提前 1 小时" },
];

function previewText(planDay: string, dueAt: number | null, remindAt: number | null): string {
  const today = todayIso();
  const remindPart = remindAt
    ? `${relativeDayLabel(msToIsoDate(remindAt), today)} ${formatTime(remindAt)} 提醒`
    : "未设置提醒";
  if (dueAt) {
    const sameDay =
      remindAt !== null && msToIsoDate(dueAt) === msToIsoDate(remindAt);
    const duePart = sameDay
      ? `${formatTime(dueAt)} 截止`
      : `${relativeDayLabel(msToIsoDate(dueAt), today)} ${formatTime(dueAt)} 截止`;
    return `${remindPart} · ${duePart}`;
  }
  if (remindAt) return remindPart;
  const dayText = planDay ? relativeDayLabel(planDay, today) : "今天";
  return `${dayText} · ${remindPart}`;
}

/**
 * A.1 提醒选择浮层：
 * - 仅有计划日：可自定义绝对时间；今天可选 10 分钟后 / 1 小时后；未选择不自动补过去时间；
 * - 有截止时间：准时 / 提前 10 分钟 / 提前 30 分钟 / 提前 1 小时 / 自定义；相对提醒随截止时间移动；
 * - 选到过去时间：明确提示「这个时间已经过去」，只能「现在提醒 / 重新选择 / 不提醒」，不静默写入。
 */
export function ReminderPicker({
  planDay,
  dueAt,
  remindAt,
  remindOffsetMin,
  onChange,
  onClose,
  nowMs,
}: ReminderPickerProps) {
  const clock = () => (nowMs ?? Date.now());
  const [customOpen, setCustomOpen] = useState(false);
  const [customText, setCustomText] = useState(
    remindAt && remindOffsetMin === null ? msToLocalInput(remindAt) : "",
  );
  const [pastDraft, setPastDraft] = useState<number | null>(null);
  const [dismissedPast, setDismissedPast] = useState(false);

  useEffect(() => {
    if (remindAt && remindOffsetMin === null && !customOpen) {
      setCustomText(msToLocalInput(remindAt));
    }
    // 只在外部提醒时间变化时同步自定义输入
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remindAt, remindOffsetMin]);

  useEffect(() => {
    if (!onClose) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  const now = clock();
  const existingPast = !dismissedPast && remindAt !== null && remindAt <= now ? remindAt : null;
  const pastTime = pastDraft ?? existingPast;
  const today = todayIso();

  const choosePreset = (offset: number) => {
    setPastDraft(null);
    setDismissedPast(false);
    if (!dueAt) return;
    const candidate = dueAt + offset * 60_000;
    if (candidate <= clock()) {
      setPastDraft(candidate);
      return;
    }
    onChange({ remindAt: candidate, remindOffsetMin: offset });
  };

  const chooseQuick = (minutes: number) => {
    setPastDraft(null);
    setDismissedPast(false);
    onChange({ remindAt: clock() + minutes * 60_000, remindOffsetMin: null });
  };

  const chooseCustom = (value: string) => {
    setCustomText(value);
    const ms = localInputToMs(value);
    if (ms === null) return;
    if (ms <= clock()) {
      setPastDraft(ms);
      return;
    }
    setPastDraft(null);
    setDismissedPast(false);
    onChange({ remindAt: ms, remindOffsetMin: null });
  };

  const chooseNow = () => {
    setPastDraft(null);
    setDismissedPast(false);
    onChange({ remindAt: clock(), remindOffsetMin: null });
  };

  const chooseNone = () => {
    setPastDraft(null);
    setCustomOpen(false);
    setDismissedPast(false);
    onChange({ remindAt: null, remindOffsetMin: null });
  };

  const rechoose = () => {
    setPastDraft(null);
    setDismissedPast(true);
    setCustomOpen(true);
    if (!customText) setCustomText(msToLocalInput(clock() + 5 * 60_000));
  };

  return (
    <div className="reminder-panel" role="dialog" aria-label="选择提醒">
      <header className="reminder-panel-head">
        <strong>提醒</strong>
        {onClose ? (
          <button type="button" className="link-btn" onClick={onClose}>
            完成
          </button>
        ) : null}
      </header>

      {pastTime !== null ? (
        <div className="reminder-past" role="alert">
          <p>这个时间已经过去（{formatTime(pastTime)}）</p>
          <div className="reminder-past-actions">
            <button type="button" className="btn tiny primary" onClick={chooseNow}>
              现在提醒
            </button>
            <button type="button" className="btn tiny" onClick={rechoose}>
              重新选择
            </button>
            <button type="button" className="btn tiny" onClick={chooseNone}>
              不提醒
            </button>
          </div>
        </div>
      ) : null}

      {dueAt ? (
        <div className="reminder-presets" role="group" aria-label="相对截止时间的提醒">
          {PRESETS.map((preset) => {
            const active = remindOffsetMin === preset.offset;
            return (
              <button
                key={preset.offset}
                type="button"
                className={`chip ${active ? "active" : ""}`}
                aria-pressed={active}
                disabled={!dueAt}
                onClick={() => choosePreset(preset.offset)}
              >
                {preset.label}
              </button>
            );
          })}
          <button
            type="button"
            className={`chip ${customOpen && remindOffsetMin === null && remindAt ? "active" : ""}`}
            aria-pressed={customOpen && remindOffsetMin === null && Boolean(remindAt)}
            onClick={() => {
              setDismissedPast(false);
              setCustomOpen(true);
              if (!customText) setCustomText(msToLocalInput(clock() + 5 * 60_000));
            }}
          >
            自定义…
          </button>
        </div>
      ) : (
        <div className="reminder-presets" role="group" aria-label="选择提醒时刻">
          {planDay === today ? (
            <>
              <button type="button" className="chip" onClick={() => chooseQuick(10)}>
                10 分钟后
              </button>
              <button type="button" className="chip" onClick={() => chooseQuick(60)}>
                1 小时后
              </button>
            </>
          ) : null}
          <button
            type="button"
            className={`chip ${customOpen || remindAt ? "active" : ""}`}
            aria-pressed={customOpen || Boolean(remindAt)}
            onClick={() => {
              setDismissedPast(false);
              setCustomOpen(true);
              if (!customText) setCustomText(msToLocalInput(clock() + 30 * 60_000));
            }}
          >
            自定义…
          </button>
        </div>
      )}

      {customOpen || (!dueAt && remindAt && remindOffsetMin === null) ? (
        <label className="reminder-custom-field">
          <span>提醒时间</span>
          <input
            type="datetime-local"
            aria-label="自定义提醒时间"
            value={customText}
            onChange={(event) => chooseCustom(event.target.value)}
          />
        </label>
      ) : null}

      <p className="reminder-preview" role="status">
        {pastTime !== null
          ? `原定 ${relativeDayLabel(msToIsoDate(pastTime), today)} ${formatTime(pastTime)}（已过去）`
          : previewText(planDay, dueAt, remindAt)}
      </p>

      {pastTime === null ? (
        <div className="reminder-panel-foot">
          <button
            type="button"
            className="link-btn"
            aria-pressed={!remindAt}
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
