import { useCallback, useEffect, useState } from "react";
import { api } from "../ipc/client";
import { newOperationId, type TrashEntry } from "../ipc/types";
import { errorText } from "../lib/errors";
import { formatDateTime, remainingDays } from "../lib/format";
import { LongNoteBody } from "./LongNoteBody";

export interface TrashPanelProps {
  active?: boolean;
  onBack?: () => void;
  onChanged?: () => void;
}

export interface TrashModalProps {
  open: boolean;
  onClose: () => void;
  onChanged?: () => void;
}

const KIND_LABEL: Record<string, string> = {
  note: "便签",
  item: "待办",
  attachment: "附件",
};

export function TrashPanel({ active = true, onBack, onChanged }: TrashPanelProps) {
  const [entries, setEntries] = useState<TrashEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [confirmPurge, setConfirmPurge] = useState(false);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const list = await api.listTrash(100);
      setEntries(list);
      setError(null);
    } catch (err) {
      setError(`读取回收站失败：${errorText(err)}`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    setStatus(null);
    setError(null);
    setConfirmPurge(false);
    void reload();
  }, [active, reload]);

  if (!active) return null;

  const handleRestore = async (entry: TrashEntry) => {
    if (busy) return;
    setBusy(true);
    setStatus(null);
    try {
      await api.restoreFromTrash(newOperationId(), entry.targetKind, entry.id);
      setStatus(`已恢复${KIND_LABEL[entry.targetKind] ?? "项目"}「${entry.title || "（无标题）"}」`);
      await reload();
      onChanged?.();
    } catch (err) {
      setError(`恢复失败：${errorText(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handlePurgeExpired = async () => {
    if (busy) return;
    setBusy(true);
    setStatus(null);
    try {
      const report = await api.purgeTrash(newOperationId(), false);
      setStatus(
        `已清理过期项：便签 ${report.notes}、待办 ${report.items}、附件 ${report.attachments}`,
      );
      await reload();
      onChanged?.();
    } catch (err) {
      setError(`清理过期项失败：${errorText(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handlePurgeAll = async () => {
    if (busy) return;
    setBusy(true);
    setStatus(null);
    try {
      const count = entries.length;
      const report = await api.purgeTrash(newOperationId(), true);
      setConfirmPurge(false);
      setStatus(
        `已清空回收站 ${count} 项（便签 ${report.notes}、待办 ${report.items}、附件 ${report.attachments}）`,
      );
      await reload();
      onChanged?.();
    } catch (err) {
      setError(`清空回收站失败：${errorText(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="dock-panel-root" aria-label="回收站">
      <header className="dock-panel-head">
        <strong>回收站 · {entries.length} 条</strong>
        {onBack ? (
          <div className="dock-panel-actions">
            <button type="button" className="btn tiny" onClick={onBack}>
              返回日程
            </button>
          </div>
        ) : null}
      </header>
      <div className="dock-panel-subbar" role="toolbar" aria-label="回收站批量操作">
        {entries.length > 0 ? (
          <button
            type="button"
            className="btn tiny"
            disabled={busy}
            onClick={() => void handlePurgeExpired()}
          >
            清理过期项
          </button>
        ) : null}
        <button
          type="button"
          className="btn tiny danger"
          disabled={busy || entries.length === 0}
          onClick={() => setConfirmPurge(true)}
        >
          清空回收站
        </button>
      </div>

      {error ? (
        <p className="inline-error" role="alert">
          {error}
        </p>
      ) : null}
      {status ? (
        <p className="inline-status" role="status">
          {status}
        </p>
      ) : null}

      {confirmPurge ? (
        <div className="dock-panel-confirm" role="alertdialog" aria-label="确认清空回收站">
          <p>
            将永久清空回收站中的 <strong>{entries.length}</strong> 项（便签、待办与附件），此操作不可撤销。
          </p>
          <div className="button-row">
            <button
              type="button"
              className="btn tiny"
              disabled={busy}
              onClick={() => setConfirmPurge(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn tiny danger"
              disabled={busy}
              onClick={() => void handlePurgeAll()}
            >
              确认清空
            </button>
          </div>
        </div>
      ) : null}

      {loading && entries.length === 0 ? (
        <p className="empty-hint vault-empty">正在读取回收站…</p>
      ) : entries.length === 0 ? (
        <p className="empty-hint vault-empty">回收站是空的</p>
      ) : (
        <ul className="notes-list vault-card-list" aria-label="回收站列表">
          {entries.map((entry) => (
            <li
              key={`${entry.targetKind}:${entry.id}`}
              className={`a3-card vault-a3-card color-none`}
            >
              <div className="dock-entry-meta">
                <span className={`kind-badge kind-${entry.targetKind}`}>
                  {KIND_LABEL[entry.targetKind] ?? entry.targetKind}
                </span>
                <span>删除于 {formatDateTime(entry.deletedAt)}</span>
                <span>·</span>
                <span>剩余 {remainingDays(entry.expiresAt)} 天</span>
              </div>
              <LongNoteBody
                text={entry.title || "（无标题）"}
                showOpenWindow={false}
              />
              <div className="dock-entry-foot">
                <span className="muted small">到期 {formatDateTime(entry.expiresAt)}</span>
                <button
                  type="button"
                  className="btn tiny"
                  disabled={busy}
                  onClick={() => void handleRestore(entry)}
                >
                  恢复
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function TrashModal({ open, onClose, onChanged }: TrashModalProps) {
  if (!open) return null;
  return (
    <div className="modal-backdrop" role="presentation" onClick={onClose}>
      <section
        className="modal trash-modal"
        role="dialog"
        aria-modal="true"
        aria-label="回收站"
        onClick={(event) => event.stopPropagation()}
      >
        <TrashPanel active={open} onBack={onClose} onChanged={onChanged} />
      </section>
    </div>
  );
}

export default TrashModal;
