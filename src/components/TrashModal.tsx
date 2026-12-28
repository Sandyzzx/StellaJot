import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../ipc/client";
import {
  newOperationId,
  type TrashEntry,
  type TrashPurgePreview,
} from "../ipc/types";
import { errorText } from "../lib/errors";
import { formatDateTime, formatStamp, remainingDays } from "../lib/format";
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

const PAGE_SIZE = 100;

export function TrashPanel({ active = true, onBack, onChanged }: TrashPanelProps) {
  const [entries, setEntries] = useState<TrashEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [purgePreview, setPurgePreview] = useState<TrashPurgePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const cancelConfirmRef = useRef<HTMLButtonElement | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const page = await api.listTrashPage(PAGE_SIZE, null);
      setEntries(page.entries);
      setTotal(page.total);
      setNextCursor(page.nextCursor);
      setError(null);
    } catch (err) {
      setError(`读取回收站失败：${errorText(err)}`);
    } finally {
      setLoading(false);
    }
  }, []);

  const handleLoadMore = async () => {
    if (!nextCursor || loadingMore || busy) return;
    setLoadingMore(true);
    try {
      const page = await api.listTrashPage(PAGE_SIZE, nextCursor);
      setEntries((prev) => {
        const seen = new Set(prev.map((e) => `${e.targetKind}:${e.id}`));
        const merged = [...prev];
        for (const item of page.entries) {
          const key = `${item.targetKind}:${item.id}`;
          if (!seen.has(key)) {
            seen.add(key);
            merged.push(item);
          }
        }
        return merged;
      });
      setTotal(page.total);
      setNextCursor(page.nextCursor);
      setError(null);
    } catch (err) {
      setError(`加载更多失败：${errorText(err)}`);
    } finally {
      setLoadingMore(false);
    }
  };

  useEffect(() => {
    if (!active) return;
    setStatus(null);
    setError(null);
    setPurgePreview(null);
    void reload();
  }, [active, reload]);

  useEffect(() => {
    if (purgePreview) {
      cancelConfirmRef.current?.focus();
    }
  }, [purgePreview]);

  if (!active) return null;

  const handleRestore = async (entry: TrashEntry) => {
    if (busy) return;
    setBusy(true);
    setStatus(null);
    setError(null);
    try {
      await api.restoreFromTrash(newOperationId(), entry.targetKind, entry.id);
      setPurgePreview(null);
      setStatus(`已恢复${KIND_LABEL[entry.targetKind] ?? "项目"}「${entry.title || "（无标题）"}」`);
      await reload();
      onChanged?.();
    } catch (err) {
      setError(`恢复失败：${errorText(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handlePurgeEntry = async (entry: TrashEntry) => {
    if (busy) return;
    setBusy(true);
    setStatus(null);
    setError(null);
    try {
      const report = await api.purgeTrashEntry(
        newOperationId(),
        entry.targetKind,
        entry.id,
        entry.deletedAt,
      );
      setPurgePreview(null);
      const protectedNote =
        report.protectedItems && report.protectedItems > 0
          ? `（已保护 ${report.protectedItems} 条单独恢复的待办）`
          : "";
      setStatus(
        `已彻底删除${KIND_LABEL[entry.targetKind] ?? "项目"}「${entry.title || "（无标题）"}」${protectedNote}`,
      );
      await reload();
      onChanged?.();
    } catch (err) {
      const msg = errorText(err);
      const isChanged =
        (typeof err === "object" &&
          err !== null &&
          "code" in err &&
          (err as { code?: string }).code === "TRASH_CHANGED") ||
        msg.includes("已变化");
      if (isChanged) {
        await reload();
        setError("该回收站条目状态已变化，已刷新列表，请确认后再操作。");
      } else {
        setError(`彻底删除失败：${msg}`);
      }
    } finally {
      setBusy(false);
    }
  };

  const openPurgePreview = async (purgeAll: boolean) => {
    if (busy) return;
    setBusy(true);
    setStatus(null);
    setError(null);
    try {
      const preview = await api.previewPurgeTrash(purgeAll);
      setPurgePreview(preview);
    } catch (err) {
      setError(`预览清理范围失败：${errorText(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmPurge = async () => {
    if (!purgePreview || busy || purgePreview.total === 0) return;
    setBusy(true);
    setStatus(null);
    setError(null);
    const currentPreview = purgePreview;
    try {
      const report = await api.purgeTrash(
        newOperationId(),
        currentPreview.purgeAll,
        currentPreview.confirmationDigest,
      );
      setPurgePreview(null);
      const removedTotal = report.notes + report.items + report.attachments;
      const prefix = currentPreview.purgeAll
        ? `已清空回收站 ${removedTotal} 项`
        : `已清理过期项 ${removedTotal} 项`;
      const pendingSuffix =
        report.filesPendingCleanup && report.filesPendingCleanup > 0
          ? `；${report.filesPendingCleanup} 个附件文件暂被占用，将在下次启动或清理时自动移除`
          : "";
      setStatus(
        `${prefix}（便签 ${report.notes}、待办 ${report.items}、附件 ${report.attachments}${pendingSuffix}）`,
      );
      await reload();
      onChanged?.();
    } catch (err) {
      const msg = errorText(err);
      const isChanged =
        (typeof err === "object" &&
          err !== null &&
          "code" in err &&
          (err as { code?: string }).code === "TRASH_CHANGED") ||
        msg.includes("已变化");
      if (isChanged) {
        await reload();
        try {
          const refreshed = await api.previewPurgeTrash(currentPreview.purgeAll);
          setPurgePreview(refreshed);
        } catch {
          setPurgePreview(null);
        }
        setError("回收站内容已变化，已刷新最新范围，请重新确认后再操作。");
      } else {
        setError(`${currentPreview.purgeAll ? "清空回收站" : "清理过期项"}失败：${msg}`);
      }
    } finally {
      setBusy(false);
    }
  };

  const protectedSum = purgePreview
    ? purgePreview.protectedNotes +
      purgePreview.protectedItems +
      purgePreview.protectedAttachments
    : 0;

  return (
    <section className="dock-panel-root" aria-label="回收站">
      <header className="dock-panel-head">
        <strong>回收站 · 共 {total} 项</strong>
        {onBack ? (
          <div className="dock-panel-actions">
            <button type="button" className="btn tiny" onClick={onBack}>
              返回日程
            </button>
          </div>
        ) : null}
      </header>
      <div className="dock-panel-subbar" role="toolbar" aria-label="回收站批量操作">
        {total > 0 ? (
          <button
            type="button"
            className="btn tiny"
            disabled={busy}
            onClick={() => void openPurgePreview(false)}
          >
            清理过期项
          </button>
        ) : null}
        <button
          type="button"
          className="btn tiny trash-delete-ghost"
          disabled={busy || total === 0}
          onClick={() => void openPurgePreview(true)}
        >
          清空回收站
        </button>
      </div>

      {total > entries.length && entries.length > 0 ? (
        <div className="trash-page-bar" aria-live="polite">
          <span className="muted small">
            已显示 {entries.length} / {total} 项
          </span>
          {nextCursor ? (
            <button
              type="button"
              className="link-btn"
              disabled={loadingMore || busy}
              onClick={() => void handleLoadMore()}
            >
              {loadingMore ? "加载中…" : "加载更多"}
            </button>
          ) : null}
        </div>
      ) : null}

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

      {purgePreview ? (
        <div
          className="dock-panel-confirm"
          role="alertdialog"
          aria-label={purgePreview.purgeAll ? "确认清空回收站" : "确认清理过期项"}
        >
          {purgePreview.total === 0 ? (
            <p>
              当前没有可清理的{purgePreview.purgeAll ? "回收站" : "过期"}记录。
            </p>
          ) : (
            <p>
              将永久删除全部页中共 <strong>{purgePreview.total}</strong> 项（便签{" "}
              {purgePreview.notes}、待办 {purgePreview.items}、附件{" "}
              {purgePreview.attachments}），此操作无法撤销。
            </p>
          )}
          {protectedSum > 0 ? (
            <p className="muted small">
              另有 {protectedSum} 项受保护记录（如已恢复待办或未到期附件关联）将保持安全、不会被删除。
            </p>
          ) : null}
          <div className="button-row">
            <button
              ref={cancelConfirmRef}
              type="button"
              className="btn tiny"
              disabled={busy}
              onClick={() => setPurgePreview(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn tiny danger"
              disabled={busy || purgePreview.total === 0}
              onClick={() => void handleConfirmPurge()}
            >
              {purgePreview.purgeAll ? "确认清空" : "确认清理"}
            </button>
          </div>
        </div>
      ) : null}

      {loading && entries.length === 0 ? (
        <p className="empty-hint vault-empty">正在读取回收站…</p>
      ) : entries.length === 0 ? (
        <p className="empty-hint vault-empty">回收站是空的</p>
      ) : (
        <>
          <ul className="notes-list vault-card-list" aria-label="回收站列表">
            {entries.map((entry) => {
              const daysLeft = remainingDays(entry.expiresAt);
              const urgent = daysLeft <= 3;
              const deletedRelative = formatStamp(entry.deletedAt, {
                context: "list",
                includeTime: false,
              });
              const countdownText =
                daysLeft <= 0 ? "即将自动清除" : `${daysLeft} 天后自动清除`;
              const entryKey = `${entry.targetKind}:${entry.id}`;
              return (
                <li
                  key={entryKey}
                  className="a3-card vault-a3-card color-none"
                >
                  <LongNoteBody
                    text={entry.title || "（无标题）"}
                    showOpenWindow={false}
                  />
                  <div className="dock-entry-foot trash-entry-foot">
                    <div
                      className="dock-entry-meta trash-entry-meta"
                      title={`删除于 ${formatDateTime(entry.deletedAt)} · 到期 ${formatDateTime(entry.expiresAt)}`}
                    >
                      <span
                        className={`kind-badge ${
                          entry.targetKind === "note" && entry.pinnedToLibrary
                            ? "kind-library-note"
                            : `kind-${entry.targetKind}`
                        }`}
                      >
                        {entry.targetKind === "note" && entry.pinnedToLibrary
                          ? "笔记"
                          : (KIND_LABEL[entry.targetKind] ?? entry.targetKind)}
                      </span>
                      <span>{deletedRelative}删除</span>
                      <span aria-hidden="true">·</span>
                      <span className={urgent ? "trash-expiring-soon" : undefined}>
                        {countdownText}
                      </span>
                    </div>
                    <div className="button-row trash-entry-actions">
                      <button
                        type="button"
                        className="btn tiny trash-delete-ghost"
                        disabled={busy}
                        aria-label={`彻底删除${entry.title || "该条目"}`}
                        onClick={() => void handlePurgeEntry(entry)}
                      >
                        彻底删除
                      </button>
                      <button
                        type="button"
                        className="btn tiny trash-restore-btn"
                        disabled={busy}
                        onClick={() => void handleRestore(entry)}
                      >
                        恢复
                      </button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
          {nextCursor ? (
            <div className="trash-load-more-wrap">
              <button
                type="button"
                className="btn tiny"
                disabled={loadingMore || busy}
                onClick={() => void handleLoadMore()}
              >
                {loadingMore ? "正在加载…" : `加载更多（还有 ${Math.max(0, total - entries.length)} 项）`}
              </button>
            </div>
          ) : null}
        </>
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
