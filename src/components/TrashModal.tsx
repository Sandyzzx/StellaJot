import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../ipc/client";
import {
  newOperationId,
  type TrashEntry,
  type TrashPurgePreview,
} from "../ipc/types";
import { errorText } from "../lib/errors";
import { formatDateTime, formatStamp, remainingDays } from "../lib/format";
import { t } from "../lib/i18n";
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

function kindLabel(kind: string, fallback?: string): string {
  switch (kind) {
    case "note":
      return t("便签", "Note");
    case "item":
      return t("提醒", "Reminder");
    case "attachment":
      return t("附件", "Attachment");
    default:
      return fallback ?? kind;
  }
}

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
      setError(t(`读取回收站失败：${errorText(err)}`, `Failed to load trash: ${errorText(err)}`));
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
      setError(t(`加载更多失败：${errorText(err)}`, `Failed to load more: ${errorText(err)}`));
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
      setStatus(
        t(
          `已恢复${kindLabel(entry.targetKind, "项目")}「${entry.title || "（无标题）"}」`,
          `Restored ${kindLabel(entry.targetKind, "item")} “${entry.title || "(Untitled)"}”`,
        ),
      );
      await reload();
      onChanged?.();
    } catch (err) {
      setError(t(`恢复失败：${errorText(err)}`, `Restore failed: ${errorText(err)}`));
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
          ? t(
              `（已保护 ${report.protectedItems} 条单独恢复的提醒）`,
              ` (${report.protectedItems} separately restored reminders protected)`,
            )
          : "";
      setStatus(
        t(
          `已彻底删除${kindLabel(entry.targetKind, "项目")}「${entry.title || "（无标题）"}」${protectedNote}`,
          `Permanently deleted ${kindLabel(entry.targetKind, "item")} “${entry.title || "(Untitled)"}”${protectedNote}`,
        ),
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
        setError(
          t(
            "该回收站条目状态已变化，已刷新列表，请确认后再操作。",
            "This trash item has changed. The list was refreshed; please review and try again.",
          ),
        );
      } else {
        setError(t(`彻底删除失败：${msg}`, `Permanent delete failed: ${msg}`));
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
      setError(
        t(`预览清理范围失败：${errorText(err)}`, `Failed to preview cleanup: ${errorText(err)}`),
      );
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
        ? t(`已清空回收站 ${removedTotal} 项`, `Emptied trash: ${removedTotal} items`)
        : t(`已清理过期项 ${removedTotal} 项`, `Cleaned expired items: ${removedTotal} items`);
      const pendingSuffix =
        report.filesPendingCleanup && report.filesPendingCleanup > 0
          ? t(
              `；${report.filesPendingCleanup} 个附件文件暂被占用，将在下次启动或清理时自动移除`,
              `; ${report.filesPendingCleanup} attachment files are in use and will be removed on next launch or cleanup`,
            )
          : "";
      setStatus(
        t(
          `${prefix}（便签 ${report.notes}、提醒 ${report.items}、附件 ${report.attachments}${pendingSuffix}）`,
          `${prefix} (Notes ${report.notes}, Reminders ${report.items}, Attachments ${report.attachments}${pendingSuffix})`,
        ),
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
        setError(
          t(
            "回收站内容已变化，已刷新最新范围，请重新确认后再操作。",
            "Trash contents changed. The latest scope was refreshed; please review and confirm again.",
          ),
        );
      } else {
        const actionLabel = currentPreview.purgeAll
          ? t("清空回收站", "Empty trash")
          : t("清理过期项", "Clean expired items");
        setError(t(`${actionLabel}失败：${msg}`, `${actionLabel} failed: ${msg}`));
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
    <section className="dock-panel-root" aria-label={t("回收站", "Trash")}>
      <header className="dock-panel-head">
        <strong>{t(`回收站 · 共 ${total} 项`, `Trash · ${total} items`)}</strong>
        {onBack ? (
          <div className="dock-panel-actions">
            <button type="button" className="btn tiny" onClick={onBack}>
              {t("返回便签", "Back to notes")}
            </button>
          </div>
        ) : null}
      </header>
      <div className="dock-panel-subbar" role="toolbar" aria-label={t("回收站批量操作", "Trash bulk actions")}>
        {total > 0 ? (
          <button
            type="button"
            className="btn tiny"
            disabled={busy}
            onClick={() => void openPurgePreview(false)}
          >
            {t("清理过期项", "Clean expired items")}
          </button>
        ) : null}
        <button
          type="button"
          className="btn tiny trash-delete-ghost"
          disabled={busy || total === 0}
          onClick={() => void openPurgePreview(true)}
        >
          {t("清空回收站", "Empty trash")}
        </button>
      </div>

      {total > entries.length && entries.length > 0 ? (
        <div className="trash-page-bar" aria-live="polite">
          <span className="muted small">
            {t(`已显示 ${entries.length} / ${total} 项`, `Showing ${entries.length} / ${total}`)}
          </span>
          {nextCursor ? (
            <button
              type="button"
              className="link-btn"
              disabled={loadingMore || busy}
              onClick={() => void handleLoadMore()}
            >
              {loadingMore ? t("加载中…", "Loading…") : t("加载更多", "Load more")}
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
          aria-label={
            purgePreview.purgeAll
              ? t("确认清空回收站", "Confirm empty trash")
              : t("确认清理过期项", "Confirm clean expired items")
          }
        >
          {purgePreview.total === 0 ? (
            <p>
              {t(`当前没有可清理的${purgePreview.purgeAll ? "回收站" : "过期"}记录。`, purgePreview.purgeAll ? "There are no trash records to clean up." : "There are no expired records to clean up.")}
            </p>
          ) : (
            <p>
              {t("将永久删除全部页中共 ", "This will permanently delete all ")}
              <strong>{purgePreview.total}</strong>
              {t(" 项（便签 ", " items across all pages (Notes ")}
              {purgePreview.notes}
              {t("、提醒 ", ", Reminders ")}
              {purgePreview.items}
              {t("、附件 ", ", Attachments ")}
              {purgePreview.attachments}
              {t("），此操作无法撤销。", "). This cannot be undone.")}
            </p>
          )}
          {protectedSum > 0 ? (
            <p className="muted small">
              {t(
                `另有 ${protectedSum} 项受保护记录（如已恢复提醒或未到期附件关联）将保持安全、不会被删除。`,
                `${protectedSum} protected records (such as restored reminders or unexpired attachment links) will remain safe and will not be deleted.`,
              )}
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
              {t("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn tiny danger"
              disabled={busy || purgePreview.total === 0}
              onClick={() => void handleConfirmPurge()}
            >
              {purgePreview.purgeAll ? t("确认清空", "Confirm empty") : t("确认清理", "Confirm clean")}
            </button>
          </div>
        </div>
      ) : null}

      {loading && entries.length === 0 ? (
        <p className="empty-hint vault-empty">{t("正在读取回收站…", "Loading trash…")}</p>
      ) : entries.length === 0 ? (
        <p className="empty-hint vault-empty">{t("回收站是空的", "Trash is empty")}</p>
      ) : (
        <>
          <ul className="notes-list vault-card-list" aria-label={t("回收站列表", "Trash list")}>
            {entries.map((entry) => {
              const daysLeft = remainingDays(entry.expiresAt);
              const urgent = daysLeft <= 3;
              const deletedRelative = formatStamp(entry.deletedAt, {
                context: "list",
                includeTime: false,
              });
              const countdownText =
                daysLeft <= 0
                  ? t("即将自动清除", "Auto-delete soon")
                  : t(`${daysLeft} 天后自动清除`, `Auto-deletes in ${daysLeft} days`);
              const entryKey = `${entry.targetKind}:${entry.id}`;
              return (
                <li
                  key={entryKey}
                  className="a3-card vault-a3-card color-none"
                >
                  <LongNoteBody
                    text={entry.title || t("（无标题）", "(Untitled)")}
                    showOpenWindow={false}
                  />
                  <div className="dock-entry-foot trash-entry-foot">
                    <div
                      className="dock-entry-meta trash-entry-meta"
                      title={t(
                        `删除于 ${formatDateTime(entry.deletedAt)} · 到期 ${formatDateTime(entry.expiresAt)}`,
                        `Deleted ${formatDateTime(entry.deletedAt)} · Expires ${formatDateTime(entry.expiresAt)}`,
                      )}
                    >
                      <span
                        className={`kind-badge ${
                          entry.targetKind === "note" && entry.pinnedToLibrary
                            ? "kind-library-note"
                            : `kind-${entry.targetKind}`
                        }`}
                      >
                        {entry.targetKind === "note" && entry.pinnedToLibrary
                          ? t("笔记", "Library note")
                          : kindLabel(entry.targetKind)}
                      </span>
                      <span>{t(`${deletedRelative}删除`, `Deleted ${deletedRelative}`)}</span>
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
                        aria-label={t(
                          `彻底删除${entry.title || "该条目"}`,
                          `Permanently delete ${entry.title || "this item"}`,
                        )}
                        onClick={() => void handlePurgeEntry(entry)}
                      >
                        {t("彻底删除", "Delete permanently")}
                      </button>
                      <button
                        type="button"
                        className="btn tiny trash-restore-btn"
                        disabled={busy}
                        onClick={() => void handleRestore(entry)}
                      >
                        {t("恢复", "Restore")}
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
                {loadingMore
                  ? t("正在加载…", "Loading…")
                  : t(
                      `加载更多（还有 ${Math.max(0, total - entries.length)} 项）`,
                      `Load more (${Math.max(0, total - entries.length)} remaining)`,
                    )}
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
        aria-label={t("回收站", "Trash")}
        onClick={(event) => event.stopPropagation()}
      >
        <TrashPanel active={open} onBack={onClose} onChanged={onChanged} />
      </section>
    </div>
  );
}

export default TrashModal;
