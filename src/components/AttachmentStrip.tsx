import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../ipc/client";
import { newOperationId, type Attachment, type OcrLine } from "../ipc/types";
import { errorText, parseJsonSafe } from "../lib/errors";

export interface AttachmentStripProps {
  attachments: Attachment[];
  onRefresh: () => void | Promise<void>;
  onError?: (message: string) => void;
}

interface PreviewState {
  dataUrl: string;
  mimeType: string;
  relPath: string;
}

const STATUS_LABEL: Record<string, string> = {
  queued: "OCR 排队中",
  running: "OCR 识别中…",
  done: "已识别",
  empty: "无文字",
  failed: "识别失败",
  cancelled: "已取消",
  skipped: "未识别",
};

function ocrTextOf(attachment: Attachment): string {
  return attachment.ocrEdited ?? attachment.ocrRaw ?? "";
}

function parseLines(linesJson: string | null): OcrLine[] {
  const parsed = parseJsonSafe<unknown>(linesJson, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is OcrLine => {
    if (typeof item !== "object" || item === null) return false;
    const line = item as Partial<OcrLine>;
    return (
      typeof line.text === "string" &&
      Array.isArray(line.box) &&
      line.box.every(
        (point) =>
          Array.isArray(point) &&
          point.length >= 2 &&
          typeof point[0] === "number" &&
          typeof point[1] === "number",
      )
    );
  });
}

function linesBounds(lines: OcrLine[]): { width: number; height: number } {
  let maxX = 0;
  let maxY = 0;
  for (const line of lines) {
    for (const [x, y] of line.box) {
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  return { width: maxX || 1000, height: maxY || 1000 };
}

/**
 * 截图附件条（§6.2）：限高 110px 缩略图、OCR 状态、默认折叠文字条
 * 「已提取文字 · 展开 · 复制 · 重新识别」、原图查看器与识别行框叠加。
 */
export function AttachmentStrip({
  attachments,
  onRefresh,
  onError,
}: AttachmentStripProps) {
  const [previews, setPreviews] = useState<Record<string, PreviewState | "error">>({});
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editText, setEditText] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [viewerId, setViewerId] = useState<string | null>(null);
  const viewerOpenedAtRef = useRef<number>(0);
  const [highlightIndex, setHighlightIndex] = useState<number | null>(null);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);

  const signature = attachments.map((item) => `${item.id}:${item.version}:${item.ocrStatus}`).join("|");

  useEffect(() => {
    let alive = true;
    const load = async () => {
      for (const attachment of attachments) {
        if (previews[attachment.id] && previews[attachment.id] !== "error") continue;
        try {
          const preview = await api.readAttachmentPreview(attachment.id);
          if (!alive) return;
          setPreviews((previous) => ({ ...previous, [attachment.id]: preview }));
        } catch {
          if (!alive) return;
          setPreviews((previous) => ({ ...previous, [attachment.id]: "error" }));
        }
      }
    };
    void load();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);

  const viewerAttachment = useMemo(
    () => attachments.find((item) => item.id === viewerId) ?? null,
    [attachments, viewerId],
  );
  const viewerLines = useMemo(
    () => parseLines(viewerAttachment?.linesJson ?? null),
    [viewerAttachment],
  );
  const viewerBounds = useMemo(() => linesBounds(viewerLines), [viewerLines]);

  const openLargePreview = useCallback((attachmentId: string) => {
    void api
      .openAttachmentPreviewWindow(attachmentId)
      .then(() => setViewerId(null))
      .catch(() => undefined);
  }, []);

  const openViewer = (attachment: Attachment) => {
    viewerOpenedAtRef.current = Date.now();
    setViewerId(attachment.id);
    setHighlightIndex(null);
    setNatural(null);
  };

  const triggerRerun = useCallback(
    async (attachment: Attachment) => {
      setBusyId(attachment.id);
      setStatusNote(null);
      try {
        await api.triggerOcr(newOperationId(), attachment.id);
        await api.runOcrJobs(4).catch(() => undefined);
        await onRefresh();
        setStatusNote("已重新提交 OCR");
      } catch (err) {
        const message = `重新识别失败：${errorText(err)}`;
        setStatusNote(message);
        onError?.(message);
      } finally {
        setBusyId(null);
      }
    },
    [onError, onRefresh],
  );

  const saveEdit = useCallback(
    async (attachment: Attachment) => {
      const text = editText[attachment.id] ?? ocrTextOf(attachment);
      setBusyId(attachment.id);
      try {
        await api.updateOcrText(newOperationId(), attachment.id, attachment.version, text);
        await onRefresh();
        setStatusNote("OCR 文字修订已保存");
      } catch (err) {
        const message = `保存修订失败：${errorText(err)}`;
        setStatusNote(message);
        onError?.(message);
      } finally {
        setBusyId(null);
      }
    },
    [editText, onError, onRefresh],
  );

  const copyText = useCallback(
    async (attachment: Attachment) => {
      const text = ocrTextOf(attachment);
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          setStatusNote("已复制识别文字");
        } else {
          setStatusNote("剪贴板不可用，请手动选择文字复制");
        }
      } catch {
        setStatusNote("复制失败，请手动选择文字复制");
      }
    },
    [],
  );

  if (attachments.length === 0) return null;

  return (
    <section className="attachment-strip" aria-label="截图附件">
      {attachments.map((attachment) => {
        const preview = previews[attachment.id];
        const text = ocrTextOf(attachment);
        const hasText = text.trim().length > 0;
        const expanded = expandedId === attachment.id;
        const busy = busyId === attachment.id;
        const status = attachment.ocrStatus;
        return (
          <article key={attachment.id} className={`attachment-item status-${status}`}>
            <div className="attachment-main">
              <button
                type="button"
                className="attachment-thumb"
                aria-label={`查看原图 ${attachment.relPath}`}
                title="单击查看行框，双击放大到独立窗口"
                onClick={() => openViewer(attachment)}
                onDoubleClick={(event) => {
                  event.stopPropagation();
                  openLargePreview(attachment.id);
                }}
              >
                {preview && preview !== "error" ? (
                  <img src={preview.dataUrl} alt={`截图 ${attachment.relPath}`} />
                ) : (
                  <span className="thumb-fallback">{preview === "error" ? "原图不可用" : "加载中…"}</span>
                )}
              </button>
              <div className="attachment-meta">
                <span className={`ocr-badge ocr-${status}`}>{STATUS_LABEL[status] ?? status}</span>
                {attachment.modelVersion ? (
                  <span className="attachment-model">{attachment.modelVersion}</span>
                ) : null}
                {attachment.ocrEdited ? <span className="edited-badge">人工修订</span> : null}
              </div>
            </div>

            {(status === "done" || hasText) && status !== "failed" ? (
              <div className="ocr-collapse">
                <div className="ocr-bar">
                  <span className="ocr-bar-label">{hasText ? "已提取文字" : "无文字"}</span>
                  <button
                    type="button"
                    className="link-btn"
                    aria-expanded={expanded}
                    onClick={() => {
                      setExpandedId(expanded ? null : attachment.id);
                      setEditText((previous) => ({ ...previous, [attachment.id]: previous[attachment.id] ?? text }));
                    }}
                  >
                    {expanded ? "收起" : "展开"}
                  </button>
                  <button type="button" className="link-btn" onClick={() => void copyText(attachment)}>
                    复制
                  </button>
                  <button
                    type="button"
                    className="link-btn"
                    disabled={busy}
                    onClick={() => void triggerRerun(attachment)}
                  >
                    重新识别
                  </button>
                </div>
                {expanded ? (
                  <div className="ocr-editor">
                    <textarea
                      aria-label="OCR 文字修订"
                      rows={3}
                      value={editText[attachment.id] ?? text}
                      onChange={(event) =>
                        setEditText((previous) => ({
                          ...previous,
                          [attachment.id]: event.target.value,
                        }))
                      }
                    />
                    <div className="ocr-editor-actions">
                      <button
                        type="button"
                        className="btn tiny primary"
                        disabled={busy}
                        onClick={() => void saveEdit(attachment)}
                      >
                        保存修订
                      </button>
                      <button type="button" className="btn tiny" onClick={() => void copyText(attachment)}>
                        复制文字
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {status === "failed" ? (
              <div className="ocr-failure" role="alert">
                <span>识别失败，原图已保留</span>
                <div className="ocr-failure-actions">
                  <button
                    type="button"
                    className="btn tiny"
                    disabled={busy}
                    onClick={() => void triggerRerun(attachment)}
                  >
                    重试
                  </button>
                  <button
                    type="button"
                    className="btn tiny"
                    onClick={() => {
                      setExpandedId(attachment.id);
                      setEditText((previous) => ({ ...previous, [attachment.id]: previous[attachment.id] ?? text }));
                    }}
                  >
                    手动录入
                  </button>
                </div>
                {expanded ? (
                  <div className="ocr-editor">
                    <textarea
                      aria-label="OCR 文字修订"
                      rows={3}
                      value={editText[attachment.id] ?? text}
                      onChange={(event) =>
                        setEditText((previous) => ({
                          ...previous,
                          [attachment.id]: event.target.value,
                        }))
                      }
                    />
                    <div className="ocr-editor-actions">
                      <button
                        type="button"
                        className="btn tiny primary"
                        disabled={busy}
                        onClick={() => void saveEdit(attachment)}
                      >
                        保存修订
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {status === "skipped" || status === "cancelled" || status === "empty" ? (
              <div className="ocr-bar">
                <span className="ocr-bar-label">
                  {status === "empty" ? "未识别到文字" : status === "skipped" ? "自动 OCR 已关闭" : "识别已取消"}
                </span>
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => {
                    setExpandedId(attachment.id);
                    setEditText((previous) => ({ ...previous, [attachment.id]: previous[attachment.id] ?? text }));
                  }}
                >
                  手动录入
                </button>
                <button
                  type="button"
                  className="link-btn"
                  disabled={busy}
                  onClick={() => void triggerRerun(attachment)}
                >
                  重新识别
                </button>
              </div>
            ) : null}
          </article>
        );
      })}

      {statusNote ? (
        <p className="attachment-status-note" role="status">
          {statusNote}
        </p>
      ) : null}

      {viewerAttachment ? (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={() => {
            if (Date.now() - viewerOpenedAtRef.current < 400) {
              openLargePreview(viewerAttachment.id);
              return;
            }
            setViewerId(null);
          }}
        >
          <div
            className="modal image-viewer"
            role="dialog"
            aria-modal="true"
            aria-label="原图查看器"
            onClick={(event) => {
              event.stopPropagation();
              if (Date.now() - viewerOpenedAtRef.current < 400) {
                openLargePreview(viewerAttachment.id);
              }
            }}
          >
            <header className="modal-head">
              <div>
                <strong>原图查看</strong>
                <span className="muted"> · {viewerAttachment.relPath}</span>
              </div>
              <div className="button-row">
                <button
                  type="button"
                  className="btn tiny primary"
                  onClick={() => openLargePreview(viewerAttachment.id)}
                >
                  放大查看
                </button>
                <button type="button" className="btn tiny" onClick={() => setViewerId(null)}>
                  关闭
                </button>
              </div>
            </header>
            {(() => {
              const preview = previews[viewerAttachment.id];
              if (!preview || preview === "error") {
                return <p className="muted">原图暂不可用。</p>;
              }
              const boxWidth = natural?.width || viewerBounds.width;
              const boxHeight = natural?.height || viewerBounds.height;
              return (
                <div className="viewer-body">
                  <figure className="viewer-figure">
                    <img
                      src={preview.dataUrl}
                      alt="原图"
                      title="双击在独立大窗口中放大查看"
                      onDoubleClick={() => openLargePreview(viewerAttachment.id)}
                      onLoad={(event) => {
                        const image = event.currentTarget;
                        if (image.naturalWidth > 0 && image.naturalHeight > 0) {
                          setNatural({ width: image.naturalWidth, height: image.naturalHeight });
                        }
                      }}
                    />
                    {viewerLines.length > 0 ? (
                      <svg
                        className="ocr-overlay"
                        viewBox={`0 0 ${boxWidth} ${boxHeight}`}
                        preserveAspectRatio="none"
                        aria-hidden="true"
                      >
                        {viewerLines.map((line, index) => (
                          <polygon
                            key={index}
                            points={line.box.map(([x, y]) => `${x},${y}`).join(" ")}
                            className={`ocr-box ${highlightIndex === index ? "highlighted" : ""}`}
                            data-line-index={index}
                            data-highlighted={highlightIndex === index ? "true" : "false"}
                            onClick={() => setHighlightIndex(index)}
                          />
                        ))}
                      </svg>
                    ) : null}
                  </figure>
                  {viewerLines.length > 0 ? (
                    <ol className="viewer-lines" aria-label="识别文字行">
                      {viewerLines.map((line, index) => (
                        <li key={index}>
                          <button
                            type="button"
                            className={`line-btn ${highlightIndex === index ? "active" : ""}`}
                            aria-pressed={highlightIndex === index}
                            onClick={() => setHighlightIndex(index)}
                          >
                            <span className="line-index">{index + 1}</span>
                            <span>{line.text}</span>
                          </button>
                        </li>
                      ))}
                    </ol>
                  ) : (
                    <p className="muted">这张截图还没有可叠加的识别行框。</p>
                  )}
                </div>
              );
            })()}
          </div>
        </div>
      ) : null}
    </section>
  );
}

export default AttachmentStrip;
