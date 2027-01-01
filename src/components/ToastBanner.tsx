import type { ToastState } from "../hooks/useToast";
import { t } from "../lib/i18n";

export interface ToastBannerProps {
  toast: ToastState | null;
  onDismiss: () => void;
}

export function ToastBanner({ toast, onDismiss }: ToastBannerProps) {
  if (!toast) return null;
  return (
    <div className={`toast toast-${toast.tone}`} role="status" aria-live="polite">
      <div className="toast-text">
        <span className="toast-message">{toast.message}</span>
        {toast.detail ? <span className="toast-detail">{toast.detail}</span> : null}
      </div>
      {toast.action ? (
        <button
          type="button"
          className="toast-action"
          onClick={() => {
            void toast.action?.onClick();
          }}
        >
          {toast.action.label}
        </button>
      ) : null}
      <button type="button" className="toast-close" aria-label={t("关闭提示", "Dismiss notification")} onClick={onDismiss}>
        ×
      </button>
    </div>
  );
}

export default ToastBanner;
