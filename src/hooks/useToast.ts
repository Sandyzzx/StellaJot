import { useCallback, useEffect, useRef, useState } from "react";

export interface ToastAction {
  label: string;
  onClick: () => void | Promise<void>;
}

export interface ToastState {
  id: number;
  message: string;
  detail?: string;
  action?: ToastAction;
  tone: "info" | "success" | "error";
}

export interface ShowToastOptions {
  detail?: string;
  action?: ToastAction;
  tone?: ToastState["tone"];
  durationMs?: number;
}

/** 轻量 Toast：默认 4 秒自动消失；支持「撤销」等单步操作。 */
export function useToast(defaultDurationMs = 4000) {
  const [toast, setToast] = useState<ToastState | null>(null);
  const timerRef = useRef<number | null>(null);
  const sequenceRef = useRef(0);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const dismiss = useCallback(() => {
    clearTimer();
    setToast(null);
  }, [clearTimer]);

  const show = useCallback(
    (message: string, options: ShowToastOptions = {}) => {
      clearTimer();
      sequenceRef.current += 1;
      const id = sequenceRef.current;
      setToast({
        id,
        message,
        detail: options.detail,
        action: options.action,
        tone: options.tone ?? "info",
      });
      const duration = options.durationMs ?? defaultDurationMs;
      if (duration > 0) {
        timerRef.current = window.setTimeout(() => {
          setToast((current) => (current && current.id === id ? null : current));
          timerRef.current = null;
        }, duration);
      }
    },
    [clearTimer, defaultDurationMs],
  );

  useEffect(() => clearTimer, [clearTimer]);

  return { toast, show, dismiss };
}
