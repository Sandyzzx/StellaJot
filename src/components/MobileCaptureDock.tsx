import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { events } from "../ipc/client";
import { nativeMobile, type OhosVoiceStopResult } from "../platform/bridge";

function formatTimer(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

export interface HoldVoiceCommit {
  transcript: string;
  durationMs: number;
  audioFilePath: string | null;
}

export interface MobileCaptureDockProps {
  voiceEnabled: boolean;
  onOpenComposer: () => void;
  onQuickCamera: () => Promise<void> | void;
  onVoiceCommitted: (result: HoldVoiceCommit) => Promise<void> | void;
  onToast?: (message: string, tone?: "info" | "success" | "error") => void;
}

const CANCEL_DRAG_THRESHOLD_PX = 55;

/**
 * 方案 B · 移动端底部悬浮录入胶囊（随手记一条… + 直开相机 + 按住说话流式识别）
 * - 轻触输入框区域：唤起底部半模态速记抽屉；
 * - 轻触相机图标：直接打开相机取景界面（相机内自带本地图片入口）；
 * - 按住麦克风按钮：立即启动端侧流式语音识别，上滑取消，松开直接记下。
 */
export function MobileCaptureDock({
  voiceEnabled,
  onOpenComposer,
  onQuickCamera,
  onVoiceCommitted,
  onToast,
}: MobileCaptureDockProps) {
  const [holding, setHolding] = useState(false);
  const [cancelArmed, setCancelArmed] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [level, setLevel] = useState(0);
  const [liveText, setLiveText] = useState("");
  const [committing, setCommitting] = useState(false);

  const holdingRef = useRef(false);
  const cancelArmedRef = useRef(false);
  const startYRef = useRef(0);
  const pointerIdRef = useRef<number | null>(null);
  const liveTextRef = useRef("");
  const startedAtRef = useRef(0);

  liveTextRef.current = liveText;
  cancelArmedRef.current = cancelArmed;

  // 录音期间订阅流式转写与波形电平
  useEffect(() => {
    if (!holding) return undefined;
    let alive = true;
    const unsubs: Array<() => void> = [];

    const timer = window.setInterval(() => {
      if (alive && holdingRef.current) {
        setElapsedMs(Math.max(0, Date.now() - startedAtRef.current));
      }
    }, 200);

    void nativeMobile
      .onVoiceTranscript((ev) => {
        if (!alive || !holdingRef.current) return;
        const next = (ev?.text ?? "").trim();
        if (next) {
          setLiveText(next);
          liveTextRef.current = next;
        }
        if (typeof ev?.durationMs === "number" && ev.durationMs > 0) {
          setElapsedMs(ev.durationMs);
        }
      })
      .then((off) => {
        if (alive) unsubs.push(off);
        else off();
      })
      .catch(() => undefined);

    if (typeof events.onVoiceLevel === "function") {
      void events
        .onVoiceLevel((ev) => {
          if (!alive || !holdingRef.current) return;
          if (typeof ev?.level === "number") setLevel(ev.level);
          if (typeof ev?.durationMs === "number" && ev.durationMs > 0) {
            setElapsedMs(ev.durationMs);
          }
        })
        .then((off) => {
          if (alive) unsubs.push(off);
          else off();
        })
        .catch(() => undefined);
    }

    return () => {
      alive = false;
      window.clearInterval(timer);
      for (const off of unsubs) off();
    };
  }, [holding]);

  const finishHold = useCallback(
    async (cancelled: boolean) => {
      if (!holdingRef.current) return;
      holdingRef.current = false;
      pointerIdRef.current = null;
      setHolding(false);
      setCancelArmed(false);
      setLevel(0);

      if (cancelled) {
        setLiveText("");
        setElapsedMs(0);
        await nativeMobile.voiceCancel().catch(() => undefined);
        onToast?.("已取消语音录入", "info");
        return;
      }

      setCommitting(true);
      try {
        const res: OhosVoiceStopResult | null = await nativeMobile
          .voiceStop()
          .catch(() => null);
        const transcript = (res?.transcript || liveTextRef.current || "").trim();
        const durationMs = res?.durationMs || Math.max(0, Date.now() - startedAtRef.current);
        setLiveText("");
        setElapsedMs(0);
        if (!transcript && !res?.audioFilePath) {
          onToast?.("未检测到有效语音", "info");
          return;
        }
        await onVoiceCommitted({
          transcript,
          durationMs,
          audioFilePath: res?.audioFilePath ?? null,
        });
      } catch (err) {
        onToast?.(
          err instanceof Error ? err.message : "语音识别结束失败",
          "error",
        );
      } finally {
        setCommitting(false);
      }
    },
    [onToast, onVoiceCommitted],
  );

  const handleVoicePointerDown = useCallback(
    async (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (!voiceEnabled || committing || holdingRef.current) return;
      event.preventDefault();
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // 部分模拟环境不支持 pointer capture
      }
      pointerIdRef.current = event.pointerId;
      startYRef.current = event.clientY;
      startedAtRef.current = Date.now();
      holdingRef.current = true;
      cancelArmedRef.current = false;
      liveTextRef.current = "";
      setLiveText("");
      setElapsedMs(0);
      setLevel(0.15);
      setCancelArmed(false);
      setHolding(true);

      try {
        await nativeMobile.voiceStart({
          isPrivate: false,
          keepAudio: true,
          longMode: false,
        });
      } catch (err) {
        holdingRef.current = false;
        pointerIdRef.current = null;
        setHolding(false);
        onToast?.(
          err instanceof Error ? err.message : "启动离线语音失败",
          "error",
        );
      }
    },
    [committing, onToast, voiceEnabled],
  );

  const handleVoicePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (!holdingRef.current) return;
      const dy = startYRef.current - event.clientY;
      const armed = dy > CANCEL_DRAG_THRESHOLD_PX;
      if (armed !== cancelArmedRef.current) {
        cancelArmedRef.current = armed;
        setCancelArmed(armed);
      }
    },
    [],
  );

  const handleVoicePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (!holdingRef.current) return;
      try {
        if (pointerIdRef.current !== null) {
          event.currentTarget.releasePointerCapture(pointerIdRef.current);
        }
      } catch {
        // ignore
      }
      void finishHold(cancelArmedRef.current);
    },
    [finishHold],
  );

  return (
    <div className="mobile-float-dock" role="region" aria-label="移动端快捷录入">
      {holding ? (
        <div
          className={`mobile-voice-hud ${cancelArmed ? "is-cancel" : ""}`}
          role="status"
          aria-live="polite"
        >
          <div className="mobile-voice-hud-head">
            <span className="mobile-voice-dot" aria-hidden="true" />
            <span className="mobile-voice-status">
              {cancelArmed ? "松开手指 · 取消录音" : "正在流式识别 · 松开记下 · 上滑取消"}
            </span>
            <span className="mobile-voice-timer">{formatTimer(elapsedMs)}</span>
          </div>
          <p className="mobile-voice-live-text">
            {liveText || "请直接说话，端侧离线实时转文字…"}
          </p>
        </div>
      ) : null}

      <div className={`mobile-capture-capsule ${holding ? "is-holding" : ""} ${cancelArmed ? "is-cancel" : ""}`}>
        {holding ? (
          <div className="mobile-capsule-holding-info">
            <span className="mobile-voice-wave" aria-hidden="true">
              {[0.45, 0.9, 1, 0.72, 0.55, 0.85, 0.48].map((w, idx) => (
                <i
                  key={idx}
                  style={{
                    transform: `scaleY(${Math.max(0.24, Math.min(1, 0.28 + level * w * 1.45))})`,
                  }}
                />
              ))}
            </span>
            <span className="mobile-capsule-holding-label">
              {cancelArmed ? "松开取消" : "松开直接记下"}
            </span>
          </div>
        ) : (
          <button
            type="button"
            className="mobile-capsule-placeholder"
            onClick={onOpenComposer}
          >
            {committing ? "正在保存语音便签…" : "随手记一条…"}
          </button>
        )}

        {!holding ? (
          <button
            type="button"
            className="mobile-capsule-btn"
            aria-label="拍照或选择图片"
            title="打开相机（相机内可选本地图片）"
            disabled={committing}
            onClick={() => void onQuickCamera()}
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
              <circle cx="12" cy="13" r="4" />
            </svg>
          </button>
        ) : null}

        {voiceEnabled ? (
          <button
            type="button"
            className={`mobile-capsule-btn is-primary ${holding ? "is-active" : ""}`}
            aria-label="按住说话流式识别"
            title="按住说话，松开记下，上滑取消"
            disabled={committing}
            onPointerDown={(e) => void handleVoicePointerDown(e)}
            onPointerMove={handleVoicePointerMove}
            onPointerUp={handleVoicePointerUp}
            onPointerCancel={handleVoicePointerUp}
            onContextMenu={(e) => e.preventDefault()}
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="9" y="2.5" width="6" height="11.5" rx="3" />
              <path d="M5 10.5a7 7 0 0 0 14 0" />
              <path d="M12 17.5v4M9 21.5h6" />
            </svg>
          </button>
        ) : null}
      </div>
    </div>
  );
}
