import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "../lib/i18n";

export interface AudioPlayPillProps {
  /** 音频源 URL（data:audio/... 或本地流 URL）；为空时自动禁用播放并显示状态 */
  src: string | null | undefined;
  /** 预设时长（毫秒），音频元数据尚未加载时用于展示总时长 */
  durationMs?: number | null;
  /** 附件标签名，用于无障碍描述 */
  label?: string;
  /** 是否加载失败 */
  failed?: boolean;
  /** 紧凑模式（用于草稿区 / 桌面置顶卡片） */
  compact?: boolean;
}

const activeAudios = new Set<HTMLAudioElement>();

function pauseOtherAudios(current: HTMLAudioElement) {
  for (const audio of activeAudios) {
    if (audio !== current && !audio.paused) {
      audio.pause();
    }
  }
}

export function formatAudioClock(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "00:00";
  const rounded = Math.max(0, Math.round(sec));
  const m = Math.floor(rounded / 60);
  const s = rounded % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/**
 * 统一紧凑型语音播放条：
 * - 单键播放/暂停（全局互斥，播放新一条自动暂停上一条）；
 * - 可点击定位的细进度条 + 已播/总时长显示；
 * - 阻止点击冒泡，放进便签卡片或草稿区时不会误触发卡片编辑。
 */
export function AudioPlayPill({
  src,
  durationMs = null,
  label = t("语音附件", "Voice attachment"),
  failed = false,
  compact = false,
}: AudioPlayPillProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentSec, setCurrentSec] = useState(0);
  const [totalSec, setTotalSec] = useState<number>(() =>
    durationMs && durationMs > 0 ? durationMs / 1000 : 0,
  );
  const [playError, setPlayError] = useState(false);
  const [resolvedSrc, setResolvedSrc] = useState<string | undefined>(() =>
    src && !src.startsWith("data:") ? src : undefined,
  );

  // 将 data:audio/...;base64,... 转为 Blob URL：规避 WebView2 长 data URL 上限并获得完整进度拖动支持。
  useEffect(() => {
    if (!src) {
      setResolvedSrc(undefined);
      return undefined;
    }
    if (!src.startsWith("data:")) {
      setResolvedSrc(src);
      return undefined;
    }
    if (
      typeof URL === "undefined" ||
      typeof URL.createObjectURL !== "function" ||
      typeof atob !== "function"
    ) {
      setResolvedSrc(src);
      return undefined;
    }
    try {
      const comma = src.indexOf(",");
      if (comma < 0) {
        setResolvedSrc(src);
        return undefined;
      }
      const meta = src.slice(5, comma);
      const isBase64 = /;base64/i.test(meta);
      const mime = meta.split(";")[0] || "audio/wav";
      const payload = src.slice(comma + 1);
      if (!isBase64) {
        setResolvedSrc(src);
        return undefined;
      }
      const bin = atob(payload);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) {
        bytes[i] = bin.charCodeAt(i);
      }
      const blobUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
      setResolvedSrc(blobUrl);
      return () => {
        URL.revokeObjectURL(blobUrl);
      };
    } catch {
      setResolvedSrc(src);
      return undefined;
    }
  }, [src]);

  useEffect(() => {
    if (durationMs && durationMs > 0 && totalSec <= 0) {
      setTotalSec(durationMs / 1000);
    }
  }, [durationMs, totalSec]);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return undefined;
    activeAudios.add(el);
    return () => {
      el.pause();
      activeAudios.delete(el);
    };
  }, []);

  useEffect(() => {
    // 切换音频源时重置播放进度
    setPlaying(false);
    setCurrentSec(0);
    setPlayError(false);
    if (durationMs && durationMs > 0) {
      setTotalSec(durationMs / 1000);
    }
  }, [src, durationMs]);

  const togglePlay = useCallback(
    async (event: React.MouseEvent) => {
      event.stopPropagation();
      const el = audioRef.current;
      if (!el || !src) return;
      setPlayError(false);
      if (playing || !el.paused) {
        el.pause();
        return;
      }
      pauseOtherAudios(el);
      try {
        await el.play();
      } catch {
        setPlaying(false);
        setPlayError(true);
      }
    },
    [playing, src],
  );

  const handleSeek = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      event.stopPropagation();
      const el = audioRef.current;
      const effectiveTotal =
        el && Number.isFinite(el.duration) && el.duration > 0 ? el.duration : totalSec;
      if (!el || !src || effectiveTotal <= 0) return;
      const rect = event.currentTarget.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
      el.currentTime = ratio * effectiveTotal;
      setCurrentSec(el.currentTime);
    },
    [src, totalSec],
  );

  const effectiveTotal = totalSec > 0 ? totalSec : durationMs && durationMs > 0 ? durationMs / 1000 : 0;
  const progressPct =
    effectiveTotal > 0 ? Math.max(0, Math.min(100, (currentSec / effectiveTotal) * 100)) : 0;
  const timeText =
    playing || currentSec > 0
      ? `${formatAudioClock(currentSec)} / ${formatAudioClock(effectiveTotal)}`
      : effectiveTotal > 0
        ? formatAudioClock(effectiveTotal)
        : t("语音", "Voice");

  return (
    <div
      className={`audio-play-pill${compact ? " is-compact" : ""}${playing ? " is-playing" : ""}`}
      aria-label={label}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        className="audio-play-btn"
        aria-label={
          playing
            ? t(`暂停 ${label}`, `Pause ${label}`)
            : t(`播放 ${label}`, `Play ${label}`)
        }
        aria-pressed={playing}
        title={playing ? t("暂停播放", "Pause") : t("播放语音", "Play voice")}
        disabled={!src || failed}
        onClick={(event) => void togglePlay(event)}
      >
        {playing ? (
          <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
            <rect x="3" y="2.5" width="3.5" height="11" rx="1" fill="currentColor" />
            <rect x="9.5" y="2.5" width="3.5" height="11" rx="1" fill="currentColor" />
          </svg>
        ) : (
          <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
            <path d="M4.2 2.6a.8.8 0 0 1 1.22-.68l8.1 5.4a.8.8 0 0 1 0 1.36l-8.1 5.4A.8.8 0 0 1 4.2 13.4V2.6Z" fill="currentColor" />
          </svg>
        )}
      </button>

      <div
        className="audio-play-track"
        role="slider"
        tabIndex={src && !failed ? 0 : -1}
        aria-label={t(`${label} 播放进度`, `${label} playback progress`)}
        aria-valuemin={0}
        aria-valuemax={Math.round(effectiveTotal)}
        aria-valuenow={Math.round(currentSec)}
        onClick={handleSeek}
        onKeyDown={(event) => {
          const el = audioRef.current;
          if (!el || !src || effectiveTotal <= 0) return;
          if (event.key === "ArrowRight") {
            event.preventDefault();
            el.currentTime = Math.min(effectiveTotal, el.currentTime + 5);
            setCurrentSec(el.currentTime);
          } else if (event.key === "ArrowLeft") {
            event.preventDefault();
            el.currentTime = Math.max(0, el.currentTime - 5);
            setCurrentSec(el.currentTime);
          }
        }}
      >
        <div className="audio-play-fill" style={{ width: `${progressPct}%` }} />
      </div>

      <span className="audio-play-time">
        {failed || playError
          ? t("暂不可播", "Unavailable")
          : !src
            ? t("加载中…", "Loading…")
            : timeText}
      </span>

      <audio
        ref={audioRef}
        src={resolvedSrc}
        preload="metadata"
        onLoadedMetadata={(event) => {
          const dur = event.currentTarget.duration;
          if (Number.isFinite(dur) && dur > 0) setTotalSec(dur);
        }}
        onTimeUpdate={(event) => {
          setCurrentSec(event.currentTarget.currentTime);
        }}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          setCurrentSec(0);
        }}
        onError={() => {
          setPlaying(false);
          setPlayError(true);
        }}
      />
    </div>
  );
}
