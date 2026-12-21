import { useCallback, useEffect, useState } from "react";
import { api } from "../ipc/client";
import { newOperationId, type TrashEntry } from "../ipc/types";
import { errorText } from "../lib/errors";
import { formatDateTime, remainingDays } from "../lib/format";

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

export function TrashModal({ open, onClose, onChanged }: TrashModalProps) {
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
    if (!open) return;
    setStatus(null);
    setError(null);
    setConfirmPurge(false);
    void reload();
  }, [open, reload]);

  if (!open) return null;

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
        `已清理过期项：便签 ${report.notes}、待办 ${report.items}、附件 ${report.attachments}，清理文件 ${report.filesRemoved} 个`,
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
        `已清空回收站 ${count} 项：便签 ${report.notes}、待办 ${report.items}、附件 ${report.attachments}，清理文件 ${report.filesRemoved} 个`,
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
    <div className="modal-backdrop" role="presentation" onClick={onClose}>
      <section
        className="modal trash-modal"
        role="dialog"
        aria-modal="true"
        aria-label="回收站"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="modal-head">
          <div>
            <strong>回收站</strong>
            <span className="muted"> · 删除的便签、待办与附件保留至到期后清理</span>
          </div>
          <button type="button" className="btn tiny" aria-label="关闭回收站" onClick={onClose}>
            关闭
          </button>
        </header>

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

        {loading && entries.length === 0 ? (
          <p className="muted">正在读取回收站…</p>
        ) : entries.length === 0 ? (
          <p className="empty-hint">回收站是空的。删除的内容会在这里保留到保留期结束。</p>
        ) : (
          <ul className="trash-list">
            {entries.map((entry) => (
              <li key={`${entry.targetKind}:${entry.id}`} className="trash-row">
                <div className="trash-main">
                  <span className={`kind-badge kind-${entry.targetKind}`}>
                    {KIND_LABEL[entry.targetKind] ?? entry.targetKind}
                  </span>
                  <strong className="trash-title">{entry.title || "（无标题）"}</strong>
                  <span className="trash-meta">
                    删除于 {formatDateTime(entry.deletedAt)} · 到期 {" "}
                    {formatDateTime(entry.expiresAt)}（剩余 {remainingDays(entry.expiresAt)} 天）
                  </span>
                </div>
                <button
                  type="button"
                  className="btn tiny"
                  disabled={busy}
                  onClick={() => void handleRestore(entry)}
                >
                  恢复
                </button>
              </li>
            ))}
          </ul>
        )}

        {confirmPurge ? (
          <div className="confirm-box" role="alertdialog" aria-label="确认清空回收站">
            <p>
              将永久清空回收站中的 <strong>{entries.length}</strong> 项（便签、待办与附件），并删除不再被引用的原图文件。此操作不可撤销。
            </p>
            <div className="confirm-actions">
              <button
                type="button"
                className="btn tiny danger"
                disabled={busy}
                onClick={() => void handlePurgeAll()}
              >
                确认清空
              </button>
              <button type="button" className="btn tiny" onClick={() => setConfirmPurge(false)}>
                取消
              </button>
            </div>
          </div>
        ) : null}

        <footer className="modal-footer">
          <button type="button" className="btn tiny" disabled={busy} onClick={() => void reload()}>
            刷新
          </button>
          <div className="modal-footer-actions">
            <button
              type="button"
              className="btn tiny"
              disabled={busy}
              onClick={() => void handlePurgeExpired()}
            >
              清理过期项
            </button>
            <button
              type="button"
              className="btn tiny danger"
              disabled={busy || entries.length === 0}
              onClick={() => setConfirmPurge(true)}
            >
              清空回收站
            </button>
          </div>
        </footer>
      </section>
    </div>
  );
}

export default TrashModal;
