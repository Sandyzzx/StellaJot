import { useEffect, useRef, useState } from "react";
import type { VoiceRecorderController } from "../hooks/useVoiceRecorder";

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
      ? "双录 · 麦+系统声"
      : voice.activeSource === "system"
        ? "系统声"
        : "麦克风";
  const sourceTitle =
    voice.activeSource === "mic_and_system"
      ? "正在同时录制麦克风与系统声音"
      : voice.activeSource === "system"
        ? "正在内录系统声音"
        : "正在通过麦克风录音";
  return (
    <div
      className={`voice-rec-bar voice-hud-card ${voice.paused ? "is-paused" : ""}`}
      role="region"
      aria-label="语音录音控制条"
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
          ? "正在本地离线转写音频，请稍候…"
          : voice.paused
            ? "已暂停录音，点击「继续」或「完成」"
            : isPrivate
              ? "本地离线加密录制中（不保留原声）…"
              : "本地离线录制中，完成后自动转写…"}
      </p>
      <div className="voice-rec-foot">
        {!isPrivate && !voice.isOhos ? (
          <label className="voice-keep-toggle" title="停止后同步保留原始音频文件">
            <input
              type="checkbox"
              checked={voice.keepAudio}
              disabled={voice.busy}
              onChange={(event) => voice.setKeepAudio(event.target.checked)}
            />
            <span>保留原声</span>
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
              {voice.paused ? "继续" : "暂停"}
            </button>
          ) : null}
          <button
            type="button"
            className="btn tiny"
            disabled={voice.busy}
            onClick={() => void voice.cancelRecording()}
          >
            取消
          </button>
          <button
            type="button"
            className="btn tiny primary"
            disabled={voice.busy}
            onClick={() => void voice.stopRecording()}
          >
            {voice.busy ? "处理中…" : "完成"}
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
          aria-label={voice.recording ? "松开完成语音识别" : "按住说话流式识别"}
          aria-pressed={voice.recording}
          title="按住说话流式识别（松开插入，上滑取消）"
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
            <span className="tool-label">{voice.recording ? "松开插入" : "按住说话"}</span>
          ) : null}
        </button>
      );
    }
    return (
      <button
        type="button"
        className={`tool voice-btn ${voice.recording ? "active is-recording" : ""}`}
        aria-label={voice.recording ? "停止录音并转写" : "语音输入"}
        aria-pressed={voice.recording}
        title={voice.recording ? "结束并转写录音" : "语音输入（最长 120 分钟）"}
        disabled={disabled || voice.busy}
        onClick={() =>
          void (voice.recording ? voice.stopRecording() : voice.startRecording())
        }
      >
        <MicGlyph />
        {showLabel ? (
          <span className="tool-label">{voice.recording ? "录音中" : "语音"}</span>
        ) : null}
      </button>
    );
  }

  return (
    <div className="voice-split" ref={wrapRef}>
      <button
        type="button"
        className={`tool voice-btn voice-main ${voice.recording ? "active is-recording" : ""}`}
        aria-label={voice.recording ? "停止录音并转写" : "语音输入"}
        aria-pressed={voice.recording}
        title={voice.recording ? "结束并转写录音" : "语音输入（最长 120 分钟）"}
        disabled={disabled || voice.busy}
        onClick={() => {
          setMenuOpen(false);
          void (voice.recording ? voice.stopRecording() : voice.startRecording());
        }}
      >
        <MicGlyph />
        {showLabel ? (
          <span className="tool-label">{voice.recording ? "录音中" : "语音"}</span>
        ) : null}
      </button>
      <button
        type="button"
        className={`tool voice-caret ${menuOpen ? "active" : ""}`}
        aria-label="更多语音方式"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        title="导入本地音频文件"
        disabled={disabled || voice.busy || voice.recording}
        onClick={() => setMenuOpen((open) => !open)}
      >
        ▾
      </button>
      {menuOpen ? (
        <div className="voice-menu" role="menu" aria-label="语音输入选项">
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenuOpen(false);
              void voice.importAudioFile();
            }}
          >
            导入本地音频文件…
          </button>
        </div>
      ) : null}
    </div>
  );
}
