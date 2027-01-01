import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../ipc/client";
import { newOperationId, type Attachment, type OcrLine } from "../ipc/types";
import { copyImageDataUrl } from "../lib/clipboard";
import { errorText, parseJsonSafe } from "../lib/errors";
import { t } from "../lib/i18n";
import { resolveOhosMediaUrl } from "../platform/bridge";
import { AudioPlayPill } from "./AudioPlayPill";

export interface AttachmentStripProps {
  attachments: Attachment[];
  onRefresh: () => void | Promise<void>;
  onError?: (message: string) => void;
  /** 把识别/转写文字一键插入正文光标处（笔记大窗/独立便签窗支持） */
  onInsertText?: (text: string) => void;
  /** 删除附件（图片或语音），由外层执行删除并提示撤销 */
  onDeleteAttachment?: (attachment: Attachment) => void | Promise<void>;
  /** 桌面置顶贴纸态等极简容器：仅展示纯净缩略图与已标注角标，不显示 OCR 状态与识别操作条。 */
  minimal?: boolean;
  /** OCR 离线引擎是否已安装并启用；关闭时隐藏图片 OCR 状态与识别操作条。 */
  ocrEnabled?: boolean;
  /** 离线语音引擎是否已安装并启用；关闭时隐藏音频离线转文字操作条（保留播放）。 */
  voiceEnabled?: boolean;
}

interface PreviewState {
  dataUrl: string;
  mimeType: string;
  relPath: string;
}

function statusLabel(status: string): string {
  if (status === "queued") return t("OCR 排队中", "OCR queued");
  if (status === "running") return t("OCR 识别中…", "OCR running…");
  if (status === "done") return t("已识别", "Recognized");
  if (status === "empty") return t("无文字", "No text");
  if (status === "failed") return t("识别失败", "Recognition failed");
  if (status === "cancelled") return t("已取消", "Cancelled");
  if (status === "skipped") return t("未识别", "Not recognized");
  return status;
}

function isAudioAttachment(attachment: Attachment): boolean {
  if (attachment.mediaKind === "audio") return true;
  return /\.(wav|m4a|mp3|ogg|aac|webm|flac|wma|amr)$/i.test(attachment.relPath);
}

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
  onInsertText,
  onDeleteAttachment,
  minimal = false,
  ocrEnabled = true,
  voiceEnabled = true,
}: AttachmentStripProps) {
  const [previews, setPreviews] = useState<Record<string, PreviewState | "error">>({});
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editText, setEditText] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [viewerId, setViewerId] = useState<string | null>(null);
  const [viewerCopyState, setViewerCopyState] = useState<"idle" | "busy" | "copied" | "error">("idle");
  const [viewerCopyError, setViewerCopyError] = useState<string | null>(null);
  const [unblockConfirmAttachment, setUnblockConfirmAttachment] = useState<Attachment | null>(null);
  const textareaRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const viewerOpenedAtRef = useRef<number>(0);
  const [highlightIndex, setHighlightIndex] = useState<number | null>(null);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);

  const signature = attachments
    .map(
      (item) =>
        `${item.id}:${item.version}:${item.ocrStatus}:${item.annotatedRelPath ?? ""}:${item.ocrExternalBlocked ? 1 : 0}`,
    )
    .join("|");

  useEffect(() => {
    let alive = true;
    const validKeys = new Set(attachments.map((item) => `${item.id}:${item.version}`));
    setPreviews((previous) => {
      const keys = Object.keys(previous);
      if (keys.every((k) => validKeys.has(k))) return previous;
      const pruned: Record<string, PreviewState | "error"> = {};
      for (const k of keys) {
        const val = previous[k];
        if (validKeys.has(k) && val !== undefined) pruned[k] = val;
      }
      return pruned;
    });
    const load = async () => {
      for (const attachment of attachments) {
        const cacheKey = `${attachment.id}:${attachment.version}`;
        if (previews[cacheKey] && previews[cacheKey] !== "error") continue;
        try {
          const preview = await api.readAttachmentPreview(attachment.id);
          if (!alive) return;
          setPreviews((previous) => ({ ...previous, [cacheKey]: preview }));
        } catch {
          if (!alive) return;
          setPreviews((previous) => ({ ...previous, [cacheKey]: "error" }));
        }
      }
    };
    void load();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);

  // 独立便签窗 OCR 校对框：初始 184px，随内容自适应至最高 320px，超出内部滚动。
  useEffect(() => {
    if (!expandedId) return;
    const textarea = textareaRefs.current[expandedId];
    if (!textarea) return;
    textarea.style.height = "auto";
    const measured = textarea.scrollHeight || 184;
    const next = Math.max(184, Math.min(320, measured));
    textarea.style.height = `${next}px`;
    textarea.style.overflowY = measured > 320 ? "auto" : "hidden";
  }, [expandedId, editText, attachments]);

  const viewerAttachment = useMemo(
    () => attachments.find((item) => item.id === viewerId) ?? null,
    [attachments, viewerId],
  );
  const viewerLines = useMemo(
    () => parseLines(viewerAttachment?.linesJson ?? null),
    [viewerAttachment],
  );
  const viewerBounds = useMemo(() => linesBounds(viewerLines), [viewerLines]);
  const viewerPreview = viewerAttachment
    ? previews[`${viewerAttachment.id}:${viewerAttachment.version}`]
    : undefined;

  const openLargePreview = useCallback((attachmentId: string) => {
    void api
      .openAttachmentPreviewWindow(attachmentId)
      .then(() => setViewerId(null))
      .catch(() => undefined);
  }, []);

  const handleCopyViewerImage = useCallback(async () => {
    if (!viewerPreview || viewerPreview === "error") return;
    setViewerCopyState("busy");
    setViewerCopyError(null);
    try {
      await copyImageDataUrl(viewerPreview.dataUrl);
      setViewerCopyState("copied");
    } catch (err) {
      setViewerCopyState("error");
      setViewerCopyError(t(`复制图片失败：${errorText(err)}`, `Failed to copy image: ${errorText(err)}`));
    }
  }, [viewerPreview]);

  const openViewer = (attachment: Attachment) => {
    viewerOpenedAtRef.current = Date.now();
    setViewerId(attachment.id);
    setViewerCopyState("idle");
    setViewerCopyError(null);
    setHighlightIndex(null);
    setNatural(null);
  };

  const triggerRerun = useCallback(
    async (attachment: Attachment) => {
      setBusyId(attachment.id);
      setStatusNote(null);
      try {
        if (isAudioAttachment(attachment)) {
          await api.voiceTranscribeAttachment(attachment.id);
          await onRefresh();
          setStatusNote(t("语音已完成离线转写", "Audio transcribed offline"));
        } else {
          await api.triggerOcr(newOperationId(), attachment.id);
          await api.runOcrJobs(4).catch(() => undefined);
          await onRefresh();
          setStatusNote(t("已重新提交 OCR", "OCR resubmitted"));
        }
      } catch (err) {
        const message = isAudioAttachment(attachment)
          ? t(`语音转文字失败：${errorText(err)}`, `Audio transcription failed: ${errorText(err)}`)
          : t(`重新识别失败：${errorText(err)}`, `Recognition failed: ${errorText(err)}`);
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
        setStatusNote(t("OCR 文字修订已保存", "OCR text edits saved"));
      } catch (err) {
        const message = t(`保存修订失败：${errorText(err)}`, `Failed to save edits: ${errorText(err)}`);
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
          setStatusNote(t("已复制识别文字", "Recognized text copied"));
        } else {
          setStatusNote(t("剪贴板不可用，请手动选择文字复制", "Clipboard unavailable. Select the text and copy manually."));
        }
      } catch {
        setStatusNote(t("复制失败，请手动选择文字复制", "Copy failed. Select the text and copy manually."));
      }
    },
    [],
  );

  const setExternalOcrBlocked = useCallback(
    async (attachment: Attachment, blocked: boolean) => {
      setBusyId(attachment.id);
      setStatusNote(null);
      try {
        await api.setAttachmentOcrExternalBlocked(
          newOperationId(),
          attachment.id,
          attachment.version,
          blocked,
        );
        setUnblockConfirmAttachment(null);
        await onRefresh();
        setStatusNote(
          blocked
            ? t("已限制此附件的识别文字向外部助手提供", "This attachment's recognized text is now hidden from external assistants")
            : t(
                "已允许授权的外部助手读取此附件的识别文字（仍受便签与客户端权限约束）",
                "Authorized external assistants can now read this attachment's recognized text (still subject to sticky and client permissions)",
              ),
        );
      } catch (err) {
        const message = t(`更新外发限制失败：${errorText(err)}`, `Failed to update external sharing restriction: ${errorText(err)}`);
        setStatusNote(message);
        onError?.(message);
      } finally {
        setBusyId(null);
      }
    },
    [onError, onRefresh],
  );

  if (attachments.length === 0) return null;

  if (minimal) {
    return (
      <section className="attachment-strip is-minimal" aria-label={t("截图附件", "Screenshot attachments")}>
        {attachments.map((attachment) => {
          const preview = previews[`${attachment.id}:${attachment.version}`];
          const audio = isAudioAttachment(attachment);
          const ohosMediaSrc = resolveOhosMediaUrl("normal", attachment.id);
          const mediaSrc = ohosMediaSrc ?? (preview && preview !== "error" ? preview.dataUrl : null);
          return (
            <article
              key={attachment.id}
              className={`attachment-item is-minimal${audio ? " is-audio" : ""}`}
            >
              {audio ? (
                <AudioPlayPill
                  compact
                  src={mediaSrc}
                  durationMs={attachment.durationMs}
                  label={t(`语音附件 ${attachment.relPath}`, `Audio attachment ${attachment.relPath}`)}
                  failed={preview === "error"}
                />
              ) : (
                <button
                  type="button"
                  className="attachment-thumb is-minimal-thumb"
                  aria-label={t(`查看原图 ${attachment.relPath}`, `View original image ${attachment.relPath}`)}
                  title={t("双击放大查看与标注", "Double-click to enlarge and annotate")}
                  onClick={(event) => event.stopPropagation()}
                  onDoubleClick={(event) => {
                    event.stopPropagation();
                    openLargePreview(attachment.id);
                  }}
                >
                  {mediaSrc ? (
                    <img src={mediaSrc} alt={t(`截图 ${attachment.relPath}`, `Screenshot ${attachment.relPath}`)} />
                  ) : (
                    <span className="thumb-fallback">
                      {preview === "error" ? t("原图不可用", "Original image unavailable") : t("加载中…", "Loading…")}
                    </span>
                  )}
                  {attachment.annotatedRelPath ? (
                    <span className="sticky-annotated-badge">{t("已标注", "Annotated")}</span>
                  ) : null}
                </button>
              )}
            </article>
          );
        })}
      </section>
    );
  }

  return (
    <section className="attachment-strip" aria-label={t("截图附件", "Screenshot attachments")}>
      {attachments.map((attachment) => {
        const preview = previews[`${attachment.id}:${attachment.version}`];
        const text = ocrTextOf(attachment);
        const hasText = text.trim().length > 0;
        const expanded = expandedId === attachment.id;
        const busy = busyId === attachment.id;
        const status = attachment.ocrStatus;
        const audio = isAudioAttachment(attachment);
        const ohosMediaSrc = resolveOhosMediaUrl("normal", attachment.id);
        const mediaSrc = ohosMediaSrc ?? (preview && preview !== "error" ? preview.dataUrl : null);
        return (
          <article
            key={attachment.id}
            className={`attachment-item status-${status}${audio ? " is-audio" : ""}`}
          >
            <div className="attachment-main">
              {audio ? (
                <AudioPlayPill
                  src={mediaSrc}
                  durationMs={attachment.durationMs}
                  label={t(`语音附件 ${attachment.relPath}`, `Audio attachment ${attachment.relPath}`)}
                  failed={preview === "error"}
                />
              ) : (
                <button
                  type="button"
                  className="attachment-thumb"
                  aria-label={t(`查看原图 ${attachment.relPath}`, `View original image ${attachment.relPath}`)}
                  title={t("单击查看行框，双击放大到独立窗口", "Click to view text boxes, double-click to enlarge in a separate window")}
                  onClick={() => openViewer(attachment)}
                  onDoubleClick={(event) => {
                    event.stopPropagation();
                    openLargePreview(attachment.id);
                  }}
                >
                  {mediaSrc ? (
                    <img src={mediaSrc} alt={t(`截图 ${attachment.relPath}`, `Screenshot ${attachment.relPath}`)} />
                  ) : (
                    <span className="thumb-fallback">{preview === "error" ? t("原图不可用", "Original image unavailable") : t("加载中…", "Loading…")}</span>
                  )}
                </button>
              )}
              <div className="attachment-meta">
                {(audio ? voiceEnabled : ocrEnabled) ? (
                  <>
                    <span className={`ocr-badge ocr-${status}`}>
                      {audio && status === "done" ? t("已转写", "Transcribed") : statusLabel(status)}
                    </span>
                    {attachment.modelVersion ? (
                      <span className="attachment-model">{attachment.modelVersion}</span>
                    ) : null}
                    {attachment.ocrEdited ? <span className="edited-badge">{t("人工修订", "Manually edited")}</span> : null}
                  </>
                ) : null}
                {attachment.annotatedRelPath ? <span className="edited-badge">{t("已标注", "Annotated")}</span> : null}
                {(audio ? voiceEnabled : ocrEnabled) && attachment.ocrExternalBlocked ? (
                  <>
                    <span className="edited-badge">{t("已限制外发 OCR", "OCR sharing restricted")}</span>
                    <button
                      type="button"
                      className="link-btn"
                      disabled={busy}
                      onClick={() => setUnblockConfirmAttachment(attachment)}
                    >
                      {t("允许外部读取 OCR", "Allow external OCR access")}
                    </button>
                  </>
                ) : null}
              </div>
              {onDeleteAttachment ? (
                <button
                  type="button"
                  className="composer-att-delete-btn attachment-delete-btn"
                  disabled={busy}
                  aria-label={t(`删除${audio ? "语音" : "图片"} ${attachment.relPath}`, `Delete ${audio ? "audio" : "image"} ${attachment.relPath}`)}
                  title={t(`删除${audio ? "语音" : "图片"}`, `Delete ${audio ? "audio" : "image"}`)}
                  onClick={() => void onDeleteAttachment(attachment)}
                >
                  ✕
                </button>
              ) : null}
            </div>

            {(audio ? voiceEnabled : ocrEnabled) && (status === "done" || hasText) && status !== "failed" ? (
              <div className="ocr-collapse">
                <div className="ocr-bar">
                  <span className="ocr-bar-label">
                    {audio
                      ? hasText
                        ? t("已转写文字", "Transcribed text")
                        : t("无转写文字", "No transcribed text")
                      : hasText
                        ? t("已提取文字", "Extracted text")
                        : t("无文字", "No text")}
                  </span>
                  {onInsertText && hasText ? (
                    <button
                      type="button"
                      className="link-btn"
                      disabled={busy}
                      onClick={() => {
                        onInsertText(editText[attachment.id] ?? text);
                        setStatusNote(t("已插入正文", "Inserted into body"));
                      }}
                    >
                      {t("插入正文", "Insert into body")}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="link-btn"
                    aria-expanded={expanded}
                    onClick={() => {
                      setExpandedId(expanded ? null : attachment.id);
                      setEditText((previous) => ({ ...previous, [attachment.id]: previous[attachment.id] ?? text }));
                    }}
                  >
                    {expanded ? t("收起", "Collapse") : t("展开", "Expand")}
                  </button>
                  <button type="button" className="link-btn" onClick={() => void copyText(attachment)}>
                    {t("复制", "Copy")}
                  </button>
                  <button
                    type="button"
                    className="link-btn"
                    disabled={busy}
                    onClick={() => void triggerRerun(attachment)}
                  >
                    {audio ? t("重新转写", "Re-transcribe") : t("重新识别", "Re-recognize")}
                  </button>
                </div>
                {expanded ? (
                  <div className="ocr-editor">
                    <textarea
                      ref={(element) => {
                        textareaRefs.current[attachment.id] = element;
                      }}
                      aria-label={t("OCR 文字修订", "OCR text edit")}
                      rows={8}
                      value={editText[attachment.id] ?? text}
                      onChange={(event) =>
                        setEditText((previous) => ({
                          ...previous,
                          [attachment.id]: event.target.value,
                        }))
                      }
                    />
                    <div className="ocr-editor-actions">
                      {onInsertText ? (
                        <button
                          type="button"
                          className="btn tiny primary"
                          disabled={busy || !(editText[attachment.id] ?? text).trim()}
                          onClick={() => {
                            onInsertText(editText[attachment.id] ?? text);
                            setExpandedId(null);
                            setStatusNote(t("已插入正文", "Inserted into body"));
                          }}
                        >
                          {t("插入正文", "Insert into body")}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className={onInsertText ? "btn tiny" : "btn tiny primary"}
                        disabled={busy}
                        onClick={() => void saveEdit(attachment)}
                      >
                        {t("保存修订", "Save edits")}
                      </button>
                      <button type="button" className="btn tiny" onClick={() => void copyText(attachment)}>
                        {t("复制文字", "Copy text")}
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {(audio ? voiceEnabled : ocrEnabled) && status === "failed" ? (
              <div className="ocr-failure" role="alert">
                <span>{t("识别失败，原图已保留", "Recognition failed; original image kept")}</span>
                <div className="ocr-failure-actions">
                  <button
                    type="button"
                    className="btn tiny"
                    disabled={busy}
                    onClick={() => void triggerRerun(attachment)}
                  >
                    {t("重试", "Retry")}
                  </button>
                  <button
                    type="button"
                    className="btn tiny"
                    onClick={() => {
                      setExpandedId(attachment.id);
                      setEditText((previous) => ({ ...previous, [attachment.id]: previous[attachment.id] ?? text }));
                    }}
                  >
                    {t("手动录入", "Enter manually")}
                  </button>
                </div>
                {expanded ? (
                  <div className="ocr-editor">
                    <textarea
                      ref={(element) => {
                        textareaRefs.current[attachment.id] = element;
                      }}
                      aria-label={t("OCR 文字修订", "OCR text edit")}
                      rows={8}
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
                        {t("保存修订", "Save edits")}
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {(audio ? voiceEnabled : ocrEnabled) && (status === "skipped" || status === "cancelled" || status === "empty") ? (
              <div className="ocr-bar">
                <span className="ocr-bar-label">
                  {audio
                    ? t("尚未离线转写", "Not yet transcribed offline")
                    : status === "empty"
                      ? t("未识别到文字", "No text recognized")
                      : status === "skipped"
                        ? t("自动 OCR 已关闭", "Automatic OCR is off")
                        : t("识别已取消", "Recognition cancelled")}
                </span>
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => {
                    setExpandedId(attachment.id);
                    setEditText((previous) => ({ ...previous, [attachment.id]: previous[attachment.id] ?? text }));
                  }}
                >
                  {t("手动录入", "Enter manually")}
                </button>
                <button
                  type="button"
                  className="link-btn"
                  disabled={busy}
                  onClick={() => void triggerRerun(attachment)}
                >
                  {audio ? t("离线转文字", "Transcribe offline") : t("重新识别", "Re-recognize")}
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
            className="modal image-viewer is-resizable"
            role="dialog"
            aria-modal="true"
            aria-label={t("原图查看器", "Original image viewer")}
            onClick={(event) => {
              event.stopPropagation();
              if (Date.now() - viewerOpenedAtRef.current < 400) {
                openLargePreview(viewerAttachment.id);
              }
            }}
          >
            <header className="modal-head">
              <div>
                <strong>{t("原图查看", "Original image")}</strong>
                <span className="muted"> · {viewerAttachment.relPath}</span>
              </div>
              <div className="button-row">
                <button
                  type="button"
                  className="btn tiny"
                  disabled={!viewerPreview || viewerPreview === "error" || viewerCopyState === "busy"}
                  onClick={(event) => {
                    event.stopPropagation();
                    void handleCopyViewerImage();
                  }}
                >
                  {viewerCopyState === "busy"
                    ? t("复制中…", "Copying…")
                    : viewerCopyState === "copied"
                      ? t("已复制", "Copied")
                      : t("复制图片", "Copy image")}
                </button>
                <button
                  type="button"
                  className="btn tiny primary"
                  onClick={(event) => {
                    event.stopPropagation();
                    openLargePreview(viewerAttachment.id);
                  }}
                >
                  {t("放大查看", "Enlarge")}
                </button>
                <button
                  type="button"
                  className="btn tiny"
                  onClick={(event) => {
                    event.stopPropagation();
                    setViewerId(null);
                  }}
                >
                  {t("关闭", "Close")}
                </button>
              </div>
            </header>
            {viewerCopyError ? (
              <p className="inline-error" role="alert">
                {viewerCopyError}
              </p>
            ) : null}
            {(() => {
              const preview = viewerPreview;
              if (!preview || preview === "error") {
                return <p className="muted">{t("原图暂不可用。", "Original image is temporarily unavailable.")}</p>;
              }
              const boxWidth = natural?.width || viewerBounds.width;
              const boxHeight = natural?.height || viewerBounds.height;
              return (
                <div className="viewer-body">
                  <figure className="viewer-figure">
                    <img
                      src={preview.dataUrl}
                      alt={t("原图", "Original image")}
                      title={t("双击在独立大窗口中放大查看", "Double-click to enlarge in a separate window")}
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
                    <ol className="viewer-lines" aria-label={t("识别文字行", "Recognized text lines")}>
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
                    <p className="muted">{t("这张截图还没有可叠加的识别行框。", "No recognized text boxes to overlay on this screenshot yet.")}</p>
                  )}
                </div>
              );
            })()}
          </div>
        </div>
      ) : null}

      {unblockConfirmAttachment ? (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={() => setUnblockConfirmAttachment(null)}
        >
          <div
            className="modal"
            role="alertdialog"
            aria-modal="true"
            aria-label={t("确认重新开放附件 OCR 外发", "Confirm allowing external OCR access for this attachment")}
            onClick={(event) => event.stopPropagation()}
          >
            <h3>{t("重新开放外部读取 OCR", "Allow external OCR access again")}</h3>
            <p>
              {t(
                "此附件此前保存过遮挡，原始识别文字可能包含已遮挡内容。确认允许已授权的外部助手读取该附件的识别文字吗？（仍受便签「仅本地」与客户端权限共同约束）",
                "Redactions were previously saved for this attachment, so the raw recognized text may still include redacted content. Allow authorized external assistants to read this attachment's recognized text? (Still subject to the sticky's \"Local only\" setting and client permissions.)",
              )}
            </p>
            <div className="button-row">
              <button
                type="button"
                className="btn tiny primary"
                disabled={busyId === unblockConfirmAttachment.id}
                onClick={() => void setExternalOcrBlocked(unblockConfirmAttachment, false)}
              >
                {t("确认允许", "Allow")}
              </button>
              <button
                type="button"
                className="btn tiny"
                onClick={() => setUnblockConfirmAttachment(null)}
              >
                {t("取消", "Cancel")}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

export default AttachmentStrip;
