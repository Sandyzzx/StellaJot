import { useEffect, useRef, useState } from "react";
import type { VoiceRecorderController } from "../hooks/useVoiceRecorder";
import { t } from "../lib/i18n";

function formatVoiceTimer(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

export function MicGlyph() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="9" y="2.5" width="6" height="11.5" rx="3" />
      <path d="M5 10.5a7 7 0 0 0 14 0" />
      <path d="M12 17.5v4M9 21.5h6" />
    </svg>
  );
}

export interface VoiceRecBarProps {
  voice: VoiceRecorderController;
  isPrivate?: boolean;
}

/** 统一实时语音录音控制条（波形 / 计时 / 双录标签 / 保留原声 / 暂停 / 取消 / 完成）。 */
export function VoiceRecBar({ voice, isPrivate = false }: VoiceRecBarProps) {
  if (!voice.recording) return null;
  const sourceLabel =
    voice.activeSource === "mic_and_system"
      ? t("双录 · 麦+系统声", "Dual · Mic + system audio")
      : voice.activeSource === "system"
        ? t("系统声", "System audio")
        : t("麦克风", "Microphone");
  const sourceTitle =
    voice.activeSource === "mic_and_system"
      ? t("正在同时录制麦克风与系统声音", "Recording microphone and system audio together")
      : voice.activeSource === "system"
        ? t("正在内录系统声音", "Recording system audio")
        : t("正在通过麦克风录音", "Recording via microphone");
  return (
    <div
      className={`voice-rec-bar voice-hud-card ${voice.paused ? "is-paused" : ""}`}
      role="region"
      aria-label={t("语音录音控制条", "Voice recording controls")}
    >
      <div className="voice-rec-head">
        <div className="voice-rec-left">
          <span
            className={`voice-rec-dot ${voice.paused ? "is-paused" : ""}`}
            aria-hidden="true"
          />
          <span className="voice-wave-bars" aria-hidden="true">
            {[0.4, 0.78, 1.0, 0.65, 0.9, 0.52, 0.72].map((weight, idx) => (
              <span
                key={idx}
                className="voice-wave-bar"
                style={{
                  transform: `scaleY(${
                    voice.paused
                      ? 0.22
                      : Math.max(0.22, Math.min(1, 0.24 + voice.level * weight * 1.45))
                  })`,
                }}
              />
            ))}
          </span>
          <span className="voice-rec-source-pill" title={sourceTitle}>
            {sourceLabel}
          </span>
        </div>
        <span className="voice-rec-timer" aria-live="off">
          {formatVoiceTimer(voice.elapsedMs)} / {formatVoiceTimer(voice.maxDurationMs)}
        </span>
      </div>
      <p className="voice-rec-hint" aria-live="polite">
        {voice.busy
          ? t("正在本地离线转写音频，请稍候…", "Transcribing audio offline on this device, please wait…")
          : voice.paused
            ? t("已暂停录音，点击「继续」或「完成」", "Recording paused. Click “Resume” or “Done”.")
            : isPrivate
              ? t("本地离线加密录制中（不保留原声）…", "Encrypted offline recording (original audio not kept)…")
              : t("本地离线录制中，完成后自动转写…", "Offline recording; transcription starts when done…")}
      </p>
      <div className="voice-rec-foot">
        {!isPrivate && !voice.isOhos ? (
          <label
            className="voice-keep-toggle"
            title={t("停止后同步保留原始音频文件", "Also keep the original audio file after stopping")}
          >
            <input
              type="checkbox"
              checked={voice.keepAudio}
              disabled={voice.busy}
              onChange={(event) => voice.setKeepAudio(event.target.checked)}
            />
            <span>{t("保留原声", "Keep audio")}</span>
          </label>
        ) : (
          <span />
        )}
        <div className="voice-rec-actions">
          {!voice.isOhos ? (
            <button
              type="button"
              className="btn tiny"
              disabled={voice.busy}
              onClick={() => void voice.togglePause()}
            >
              {voice.paused ? t("继续", "Resume") : t("暂停", "Pause")}
            </button>
          ) : null}
          <button
            type="button"
            className="btn tiny"
            disabled={voice.busy}
            onClick={() => void voice.cancelRecording()}
          >
            {t("取消", "Cancel")}
          </button>
          <button
            type="button"
            className="btn tiny primary"
            disabled={voice.busy}
            onClick={() => void voice.stopRecording()}
          >
            {voice.busy ? t("处理中…", "Processing…") : t("完成", "Done")}
          </button>
        </div>
      </div>
    </div>
  );
}

export interface VoiceSplitButtonProps {
  voice: VoiceRecorderController;
  disabled?: boolean;
  showLabel?: boolean;
  isPrivate?: boolean;
}

/** 统一语音输入拆分按钮（主按钮点击开始/结束录音，下拉 ▾ 导入本地音频文件）。 */
export function VoiceSplitButton({
  voice,
  disabled = false,
  showLabel = false,
  isPrivate = false,
}: VoiceSplitButtonProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const onDocDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const holdStartYRef = useRef(0);
  const holdCancelRef = useRef(false);
  const holdActiveRef = useRef(false);

  if (isPrivate || voice.isOhos) {
    if (voice.isOhos) {
      return (
        <button
          type="button"
          className={`tool voice-btn ${voice.recording ? "active is-recording" : ""}`}
          aria-label={
            voice.recording
              ? t("松开完成语音识别", "Release to finish")
              : t("按住说话流式识别", "Hold to speak")
          }
          aria-pressed={voice.recording}
          title={t("按住说话流式识别（松开插入，上滑取消）", "Hold to speak (release to insert, swipe up to cancel)")}
          disabled={disabled || voice.busy}
          onPointerDown={(event) => {
            if (disabled || voice.busy || holdActiveRef.current) return;
            event.preventDefault();
            try {
              event.currentTarget.setPointerCapture(event.pointerId);
            } catch {
              // ignore
            }
            holdActiveRef.current = true;
            holdCancelRef.current = false;
            holdStartYRef.current = event.clientY;
            void voice.startRecording();
          }}
          onPointerMove={(event) => {
            if (!holdActiveRef.current) return;
            holdCancelRef.current = holdStartYRef.current - event.clientY > 55;
          }}
          onPointerUp={(event) => {
            if (!holdActiveRef.current) return;
            holdActiveRef.current = false;
            try {
              event.currentTarget.releasePointerCapture(event.pointerId);
            } catch {
              // ignore
            }
            if (holdCancelRef.current) {
              void voice.cancelRecording();
            } else {
              void voice.stopRecording();
            }
          }}
          onPointerCancel={() => {
            if (!holdActiveRef.current) return;
            holdActiveRef.current = false;
            void voice.cancelRecording();
          }}
          onContextMenu={(e) => e.preventDefault()}
        >
          <MicGlyph />
          {showLabel ? (
            <span className="tool-label">
              {voice.recording ? t("松开插入", "Release to insert") : t("按住说话", "Hold to speak")}
            </span>
          ) : null}
        </button>
      );
    }
    return (
      <button
        type="button"
        className={`tool voice-btn ${voice.recording ? "active is-recording" : ""}`}
        aria-label={
          voice.recording
            ? t("停止录音并转写", "Stop and transcribe")
            : t("语音输入", "Voice input")
        }
        aria-pressed={voice.recording}
        title={
          voice.recording
            ? t("结束并转写录音", "Stop and transcribe recording")
            : t("语音输入（最长 120 分钟）", "Voice input (up to 120 minutes)")
        }
        disabled={disabled || voice.busy}
        onClick={() =>
          void (voice.recording ? voice.stopRecording() : voice.startRecording())
        }
      >
        <MicGlyph />
        {showLabel ? (
          <span className="tool-label">
            {voice.recording ? t("录音中", "Recording") : t("语音", "Voice")}
          </span>
        ) : null}
      </button>
    );
  }

  return (
    <div className="voice-split" ref={wrapRef}>
      <button
        type="button"
        className={`tool voice-btn voice-main ${voice.recording ? "active is-recording" : ""}`}
        aria-label={
          voice.recording
            ? t("停止录音并转写", "Stop and transcribe")
            : t("语音输入", "Voice input")
        }
        aria-pressed={voice.recording}
        title={
          voice.recording
            ? t("结束并转写录音", "Stop and transcribe recording")
            : t("语音输入（最长 120 分钟）", "Voice input (up to 120 minutes)")
        }
        disabled={disabled || voice.busy}
        onClick={() => {
          setMenuOpen(false);
          void (voice.recording ? voice.stopRecording() : voice.startRecording());
        }}
      >
        <MicGlyph />
        {showLabel ? (
          <span className="tool-label">
            {voice.recording ? t("录音中", "Recording") : t("语音", "Voice")}
          </span>
        ) : null}
      </button>
      <button
        type="button"
        className={`tool voice-caret ${menuOpen ? "active" : ""}`}
        aria-label={t("更多语音方式", "More voice options")}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        title={t("导入本地音频文件", "Import local audio file")}
        disabled={disabled || voice.busy || voice.recording}
        onClick={() => setMenuOpen((open) => !open)}
      >
        ▾
      </button>
      {menuOpen ? (
        <div className="voice-menu" role="menu" aria-label={t("语音输入选项", "Voice input options")}>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenuOpen(false);
              void voice.importAudioFile();
            }}
          >
            {t("导入本地音频文件…", "Import local audio file…")}
          </button>
        </div>
      ) : null}
    </div>
  );
}
