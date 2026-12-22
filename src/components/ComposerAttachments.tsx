import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../ipc/client";
import { newOperationId, type Attachment } from "../ipc/types";
import { copyText } from "../lib/clipboard";
import { errorText, parseJsonSafe } from "../lib/errors";

export interface ComposerAttachmentItem {
  key: string;
  status: "saving" | "saved" | "error";
  dataUrl?: string;
  name: string;
  attachment?: Attachment;
  error?: string;
}

export interface ComposerAttachmentsProps {
  items: ComposerAttachmentItem[];
  /** 刷新附件数据（如 OCR 完成、校对保存、重试后）。 */
  onChanged: () => void | Promise<void>;
  /** 把校对后的文字插入正文（按上次光标位置）。 */
  onInsertText: (text: string) => void;
  /** 保存失败的本地图片重试上传。 */
  onRetrySave?: (item: ComposerAttachmentItem) => void | Promise<void>;
  /** 尚未入库的本地图片移除。 */
  onRemoveLocal?: (item: ComposerAttachmentItem) => void;
  /** 已保存附件删除后的列表刷新（默认内部调用 deleteAttachment + onChanged）。 */
  onAttachmentDeleted?: (attachment: Attachment) => void | Promise<void>;
  label?: string;
}

function ocrTextOf(attachment: Attachment): string {
  return attachment.ocrEdited ?? attachment.ocrRaw ?? "";
}

function parseLines(raw: string | null): Array<{ text: string; box: [number, number][] }> {
  const parsed = parseJsonSafe<unknown>(raw, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (item): item is { text: string; box: [number, number][] } =>
      typeof item === "object" &&
      item !== null &&
      typeof (item as { text?: unknown }).text === "string" &&
      Array.isArray((item as { box?: unknown }).box),
  );
}

/**
 * 输入框内的图片/OCR 卡片流：
 * 缩略图 → 「识别中」→「提取文字」→ 可编辑校对 → 「插入选中内容 / 插入全部」。
 * OCR 结果在用户显式插入前不进入正文或导出，全程仅在本机处理。
 */
export function ComposerAttachments({
  items,
  onChanged,
  onInsertText,
  onRetrySave,
  onRemoveLocal,
  onAttachmentDeleted,
  label = "草稿图片附件",
}: ComposerAttachmentsProps) {
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editText, setEditText] = useState<Record<string, string>>({});
  const [selection, setSelection] = useState<Record<string, [number, number]>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [viewer, setViewer] = useState<{
    dataUrl: string;
    name: string;
    id: string;
    openedAt: number;
  } | null>(null);
  const openLargePreview = useCallback((attachmentId: string) => {
    void api
      .openAttachmentPreviewWindow(attachmentId)
      .then(() => setViewer(null))
      .catch(() => undefined);
  }, []);
  const textareaRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});

  const attachmentSignature = items
    .map((item) =>
      item.attachment
        ? `${item.attachment.id}:${item.attachment.version}:${item.attachment.ocrStatus}:${item.attachment.ocrEdited ?? ""}`
        : `${item.key}:${item.status}`,
    )
    .join("|");

  useEffect(() => {
    let alive = true;
    const load = async () => {
      for (const item of items) {
        if (item.dataUrl && item.status !== "saved") continue;
        const attachment = item.attachment;
        if (!attachment) continue;
        if (previews[attachment.id]) continue;
        if (item.dataUrl) {
          setPreviews((previous) => ({ ...previous, [attachment.id]: item.dataUrl as string }));
          continue;
        }
        try {
          const preview = await api.readAttachmentPreview(attachment.id);
          if (!alive) return;
          setPreviews((previous) => ({ ...previous, [attachment.id]: preview.dataUrl }));
        } catch {
          // 原图暂时不可读时不阻塞正文和保存
        }
      }
    };
    void load();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attachmentSignature]);

  // 被删除的附件清理本地展开状态
  useEffect(() => {
    const ids = new Set(items.map((item) => item.attachment?.id).filter(Boolean) as string[]);
    if (expandedId && !ids.has(expandedId)) setExpandedId(null);
  }, [items, expandedId]);

  const textFor = useCallback(
    (attachment: Attachment) => editText[attachment.id] ?? ocrTextOf(attachment),
    [editText],
  );

  const openEditor = useCallback(
    async (attachment: Attachment) => {
      if (expandedId === attachment.id) {
        setExpandedId(null);
        return;
      }
      if (attachment.ocrStatus === "skipped" || attachment.ocrStatus === "cancelled") {
        setBusyId(attachment.id);
        try {
          await api.triggerOcr(newOperationId(), attachment.id);
          await api.runOcrJobs(4).catch(() => undefined);
          await onChanged();
        } catch (err) {
          setNote(`提取文字失败：${errorText(err)}`);
        } finally {
          setBusyId(null);
        }
      }
      setEditText((previous) => ({
        ...previous,
        [attachment.id]: previous[attachment.id] ?? ocrTextOf(attachment),
      }));
      setExpandedId(attachment.id);
    },
    [expandedId, onChanged],
  );

  const retryOcr = useCallback(
    async (attachment: Attachment) => {
      setBusyId(attachment.id);
      setNote(null);
      try {
        await api.triggerOcr(newOperationId(), attachment.id);
        await api.runOcrJobs(4).catch(() => undefined);
        await onChanged();
        setEditText((previous) => ({ ...previous, [attachment.id]: "" }));
      } catch (err) {
        setNote(`重试识别失败：${errorText(err)}`);
      } finally {
        setBusyId(null);
      }
    },
    [onChanged],
  );

  const deleteItem = useCallback(
    async (item: ComposerAttachmentItem) => {
      const attachment = item.attachment;
      if (!attachment) {
        onRemoveLocal?.(item);
        return;
      }
      setBusyId(attachment.id);
      setNote(null);
      try {
        await api.deleteAttachment(newOperationId(), attachment.id, attachment.version);
        setExpandedId((current) => (current === attachment.id ? null : current));
        await onAttachmentDeleted?.(attachment);
        await onChanged();
      } catch (err) {
        setNote(`删除图片失败：${errorText(err)}`);
      } finally {
        setBusyId(null);
      }
    },
    [onAttachmentDeleted, onChanged, onRemoveLocal],
  );

  const persistEditedText = useCallback(
    async (attachment: Attachment, text: string): Promise<Attachment | null> => {
      if (text === ocrTextOf(attachment)) return attachment;
      const outcome = await api.updateOcrText(
        newOperationId(),
        attachment.id,
        attachment.version,
        text,
      );
      await onChanged();
      return outcome.attachment ?? null;
    },
    [onChanged],
  );

  const insertFrom = useCallback(
    async (attachment: Attachment, mode: "all" | "selection") => {
      const textarea = textareaRefs.current[attachment.id];
      const fullText = textFor(attachment);
      let insertion = fullText;
      if (mode === "selection" && textarea) {
        const start = textarea.selectionStart ?? 0;
        const end = textarea.selectionEnd ?? 0;
        if (end > start) insertion = fullText.slice(start, end);
      }
      if (!insertion.trim()) {
        setNote("没有可插入的识别文字");
        return;
      }
      setBusyId(attachment.id);
      try {
        const updated = await persistEditedText(attachment, fullText);
        if (!updated && fullText !== ocrTextOf(attachment)) {
          // 已保存更新但返回旧对象时仍然允许插入当前校对文字
        }
        onInsertText(insertion);
        setExpandedId(null);
        setNote("已插入识别文字");
      } catch (err) {
        setNote(`插入失败：${errorText(err)}`);
      } finally {
        setBusyId(null);
      }
    },
    [onInsertText, persistEditedText, textFor],
  );

  if (items.length === 0) return null;

  return (
    <section className="composer-attachments" aria-label={label} onClick={(event) => event.stopPropagation()}>
      {items.map((item) => {
        const attachment = item.attachment;
        const previewData = item.dataUrl ?? (attachment ? previews[attachment.id] : undefined);
        const saved = item.status === "saved" && attachment;
        const status = attachment?.ocrStatus;
        const expanded = Boolean(attachment && expandedId === attachment.id);
        const busy = Boolean(attachment && busyId === attachment.id);
        const currentText = attachment ? textFor(attachment) : "";
        const selectedRange = attachment ? selection[attachment.id] : undefined;
        const hasSelection = Boolean(
          selectedRange && selectedRange[1] > selectedRange[0] && currentText.slice(selectedRange[0], selectedRange[1]).trim(),
        );
        const insertLabel = hasSelection ? "插入选中内容" : "插入全部";
        const canInsert = Boolean(attachment && currentText.trim());
        return (
          <article key={item.key} className={`composer-attachment status-${item.status} ocr-${status ?? "none"}`}>
            <div className="composer-attachment-main">
              <button
                type="button"
                className="composer-thumb"
                aria-label={`查看原图 ${item.name}`}
                title="单击预览，双击放大到独立窗口"
                onClick={() => {
                  if (previewData && attachment) {
                    setViewer({
                      dataUrl: previewData,
                      name: item.name,
                      id: attachment.id,
                      openedAt: Date.now(),
                    });
                  }
                }}
                onDoubleClick={(event) => {
                  event.stopPropagation();
                  if (previewData && attachment) {
                    openLargePreview(attachment.id);
                  }
                }}
              >
                {previewData ? (
                  <img src={previewData} alt={item.name} />
                ) : (
                  <span className="thumb-placeholder">图片</span>
                )}
              </button>
              <div className="composer-attachment-meta">
                {item.status === "saving" ? (
                  <span className="ocr-line" role="status">正在保存…</span>
                ) : item.status === "error" ? (
                  <span className="ocr-line error" role="alert">
                    图片保存失败
                    {onRetrySave ? (
                      <button type="button" className="link-btn" onClick={() => void onRetrySave(item)}>
                        重试
                      </button>
                    ) : null}
                  </span>
                ) : saved && attachment ? (
                  <>
                    {status === "queued" || status === "running" ? (
                      <span className="ocr-line" role="status">识别中…</span>
                    ) : null}
                    {status === "failed" ? (
                      <span className="ocr-line error" role="alert">
                        文字识别失败
                        <button
                          type="button"
                          className="link-btn"
                          disabled={busy}
                          onClick={() => void retryOcr(attachment)}
                        >
                          重试
                        </button>
                      </span>
                    ) : null}
                    {status !== "queued" && status !== "running" && status !== "failed" ? (
                      <div className="ocr-active-line">
                        <button
                          type="button"
                          className="link-btn ocr-extract-btn"
                          disabled={busy}
                          aria-expanded={expanded}
                          onClick={() => void openEditor(attachment)}
                        >
                          {expanded ? "收起" : "提取文字"}
                        </button>
                        {status === "empty" && !currentText.trim() && !expanded ? (
                          <span className="muted small">未识别到文字</span>
                        ) : null}
                      </div>
                    ) : null}
                  </>
                ) : null}
                <div className="composer-attachment-actions">
                  {saved && attachment ? (
                    <button
                      type="button"
                      className="link-btn danger"
                      disabled={busy}
                      aria-label={`删除图片 ${item.name}`}
                      onClick={() => void deleteItem(item)}
                    >
                      删除图片
                    </button>
                  ) : item.status === "error" ? (
                    <button
                      type="button"
                      className="link-btn danger"
                      aria-label={`移除图片 ${item.name}`}
                      onClick={() => onRemoveLocal?.(item)}
                    >
                      移除
                    </button>
                  ) : null}
                </div>
              </div>
            </div>

            {saved && attachment && expanded ? (
              <div className="ocr-editor">
                <textarea
                  ref={(element) => {
                    textareaRefs.current[attachment.id] = element;
                  }}
                  aria-label={`识别文字校对 ${item.name}`}
                  rows={3}
                  value={currentText}
                  disabled={busy}
                  onChange={(event) => {
                    const value = event.target.value;
                    setEditText((previous) => ({ ...previous, [attachment.id]: value }));
                  }}
                  onSelect={(event) => {
                    const target = event.currentTarget;
                    setSelection((previous) => ({
                      ...previous,
                      [attachment.id]: [target.selectionStart ?? 0, target.selectionEnd ?? 0],
                    }));
                  }}
                  onKeyUp={(event) => {
                    const target = event.currentTarget;
                    setSelection((previous) => ({
                      ...previous,
                      [attachment.id]: [target.selectionStart ?? 0, target.selectionEnd ?? 0],
                    }));
                  }}
                  onMouseUp={(event) => {
                    const target = event.currentTarget;
                    setSelection((previous) => ({
                      ...previous,
                      [attachment.id]: [target.selectionStart ?? 0, target.selectionEnd ?? 0],
                    }));
                  }}
                />
                <div className="ocr-editor-actions">
                  <button
                    type="button"
                    className="btn tiny primary"
                    disabled={busy || !canInsert}
                    onClick={() => void insertFrom(attachment, hasSelection ? "selection" : "all")}
                  >
                    {insertLabel}
                  </button>
                  <button
                    type="button"
                    className="btn tiny"
                    disabled={!currentText.trim()}
                    onClick={() =>
                      void copyText(currentText).then((ok) =>
                        setNote(ok ? "已复制识别文字" : "剪贴板不可用，请手动选择文字复制"),
                      )
                    }
                  >
                    复制
                  </button>
                  <button
                    type="button"
                    className="btn tiny"
                    disabled={busy}
                    onClick={() => void retryOcr(attachment)}
                  >
                    重试
                  </button>
                  <button type="button" className="btn tiny" onClick={() => setExpandedId(null)}>
                    收起
                  </button>
                </div>
              </div>
            ) : null}
          </article>
        );
      })}
      {note ? (
        <p className="attachment-status-note" role="status">
          {note}
        </p>
      ) : null}
      {viewer ? (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={() => {
            if (Date.now() - viewer.openedAt < 400) {
              openLargePreview(viewer.id);
              return;
            }
            setViewer(null);
          }}
        >
          <div
            className="modal image-viewer"
            role="dialog"
            aria-modal="true"
            aria-label="原图查看"
            onClick={(event) => {
              event.stopPropagation();
              if (Date.now() - viewer.openedAt < 400) {
                openLargePreview(viewer.id);
              }
            }}
          >
            <header className="modal-head">
              <strong>原图查看</strong>
              <div className="button-row">
                <button
                  type="button"
                  className="btn tiny primary"
                  onClick={() => openLargePreview(viewer.id)}
                >
                  放大查看
                </button>
                <button type="button" className="btn tiny" onClick={() => setViewer(null)}>
                  关闭
                </button>
              </div>
            </header>
            <div className="viewer-body">
              <figure className="viewer-figure">
                <img
                  src={viewer.dataUrl}
                  alt={viewer.name}
                  title="双击在独立大窗口中放大查看"
                  onDoubleClick={() => openLargePreview(viewer.id)}
                />
                {(() => {
                  const attachment = items.find((item) => item.attachment?.id === viewer.id)?.attachment;
                  const lines = parseLines(attachment?.linesJson ?? null);
                  if (lines.length === 0) return null;
                  return (
                    <ol className="viewer-lines" aria-label="识别文字行">
                      {lines.map((line, index) => (
                        <li key={index}>{line.text}</li>
                      ))}
                    </ol>
                  );
                })()}
              </figure>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

export default ComposerAttachments;
