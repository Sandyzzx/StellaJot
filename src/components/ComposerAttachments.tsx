import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { api } from "../ipc/client";
import { newOperationId, type Attachment } from "../ipc/types";
import { copyImageDataUrl, copyText } from "../lib/clipboard";
import { errorText, isIpcCode, parseJsonSafe } from "../lib/errors";
import { t } from "../lib/i18n";
import { resolveOhosMediaUrl } from "../platform/bridge";
import { AudioPlayPill } from "./AudioPlayPill";

export interface ComposerAttachmentItem {
  key: string;
  status: "saving" | "saved" | "error";
  dataUrl?: string;
  name: string;
  attachment?: Attachment;
  error?: string;
}

export interface ComposerAttachmentsHandle {
  /** 立即刷盘所有未保存的 OCR 校对修订；全部成功返回 true，任一失败保留本地文本并返回 false。 */
  flushPendingOcrEdits: () => Promise<boolean>;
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
  /** 尚未入库的本地图片在 5 秒内撤销移除。 */
  onRestoreLocal?: (item: ComposerAttachmentItem, index: number) => void;
  /** 已保存附件删除后的列表刷新（默认内部调用 deleteAttachment + onChanged）。 */
  onAttachmentDeleted?: (attachment: Attachment) => void | Promise<void>;
  /** 用于识别当前草稿/便签身份：切换草稿或提交后清空旧的删除撤销条，防止旧图恢复到新稿。 */
  contextKey?: string;
  label?: string;
  /** OCR 校对文本框自动伸展上限（逻辑像素）：快捷浮窗 380 / 主面板内嵌 260 / 独立便签窗 320。 */
  ocrMaxHeight?: number;
  /** OCR 编辑器展开/收起或内容高度变化时通知外层同步窗口高度。 */
  onLayoutChange?: () => void;
  /** OCR 校对编辑器展开状态变化（快捷窗用于限幅自动伸展高度）。 */
  onExpandedChange?: (expanded: boolean) => void;
  /** OCR 离线引擎是否已安装并启用；关闭时隐藏图片 OCR 识别与提取文字入口。 */
  ocrEnabled?: boolean;
  /** 离线语音引擎是否已安装并启用；关闭时隐藏音频离线转文字按钮。 */
  voiceEnabled?: boolean;
}

const OCR_TEXTAREA_MIN_HEIGHT = 184;
const OCR_EDIT_DEBOUNCE_MS = 500;

function ocrTextOf(attachment: Attachment): string {
  return attachment.ocrEdited ?? attachment.ocrRaw ?? "";
}

function attachmentNounEn(noun: "图片" | "语音"): string {
  return noun === "语音" ? "audio" : "image";
}

function isAudioAttachment(attachment?: Attachment, name?: string): boolean {
  if (attachment?.mediaKind === "audio") return true;
  const target = attachment?.relPath ?? name ?? "";
  return /\.(wav|m4a|mp3|ogg|aac|webm|flac|wma|amr)$/i.test(target);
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
 * 校对文本停笔 500ms 自动落盘、失焦立即刷盘，并通过 imperative handle 暴露 flushPendingOcrEdits。
 */
export const ComposerAttachments = forwardRef<ComposerAttachmentsHandle, ComposerAttachmentsProps>(
  function ComposerAttachments(
    {
      items,
      onChanged,
      onInsertText,
      onRetrySave,
      onRemoveLocal,
      onRestoreLocal,
      onAttachmentDeleted,
      contextKey,
      label = t("草稿图片附件", "Draft image attachments"),
      ocrMaxHeight = 380,
      onLayoutChange,
      onExpandedChange,
      ocrEnabled = true,
      voiceEnabled = true,
    },
    ref,
  ) {
    const [previews, setPreviews] = useState<Record<string, string>>({});
    const [expandedId, setExpandedId] = useState<string | null>(null);
    const [editText, setEditText] = useState<Record<string, string>>({});
    const [selection, setSelection] = useState<Record<string, [number, number]>>({});
    const [busyId, setBusyId] = useState<string | null>(null);
    const [note, setNote] = useState<string | null>(null);
    const [ocrSaveFailed, setOcrSaveFailed] = useState(false);
    const [undoDelete, setUndoDelete] = useState<
      | { kind: "saved"; name: string; noun: "图片" | "语音"; batchId: string }
      | { kind: "local"; name: string; noun: "图片" | "语音"; item: ComposerAttachmentItem; index: number }
      | null
    >(null);
    const undoTimerRef = useRef<number | null>(null);
    const clearUndoDelete = useCallback(() => {
      if (undoTimerRef.current !== null) {
        window.clearTimeout(undoTimerRef.current);
        undoTimerRef.current = null;
      }
      setUndoDelete(null);
    }, []);
    const showUndoDelete = useCallback(
      (
        entry:
          | { kind: "saved"; name: string; noun: "图片" | "语音"; batchId: string }
          | { kind: "local"; name: string; noun: "图片" | "语音"; item: ComposerAttachmentItem; index: number },
      ) => {
        if (undoTimerRef.current !== null) {
          window.clearTimeout(undoTimerRef.current);
        }
        setUndoDelete(entry);
        undoTimerRef.current = window.setTimeout(() => {
          undoTimerRef.current = null;
          setUndoDelete(null);
        }, 5000);
      },
      [],
    );
    useEffect(() => {
      clearUndoDelete();
    }, [contextKey, clearUndoDelete]);
    useEffect(() => () => clearUndoDelete(), [clearUndoDelete]);
    const [viewer, setViewer] = useState<{
      dataUrl: string;
      name: string;
      id: string;
      openedAt: number;
    } | null>(null);
    const [viewerCopyState, setViewerCopyState] = useState<"idle" | "busy" | "copied" | "error">("idle");
    const [viewerCopyError, setViewerCopyError] = useState<string | null>(null);
    useEffect(() => {
      setViewerCopyState("idle");
      setViewerCopyError(null);
    }, [viewer?.id]);
    const handleCopyViewerImage = useCallback(async () => {
      if (!viewer) return;
      setViewerCopyState("busy");
      setViewerCopyError(null);
      try {
        await copyImageDataUrl(viewer.dataUrl);
        setViewerCopyState("copied");
      } catch (err) {
        setViewerCopyState("error");
        setViewerCopyError(t(`复制图片失败：${errorText(err)}`, `Failed to copy image: ${errorText(err)}`));
      }
    }, [viewer]);
    const openLargePreview = useCallback((attachmentId: string) => {
      void api
        .openAttachmentPreviewWindow(attachmentId)
        .then(() => setViewer(null))
        .catch(() => undefined);
    }, []);
    const textareaRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});
    const editTextRef = useRef<Record<string, string>>({});
    const itemsRef = useRef(items);
    itemsRef.current = items;
    const onChangedRef = useRef(onChanged);
    onChangedRef.current = onChanged;
    const onLayoutChangeRef = useRef(onLayoutChange);
    onLayoutChangeRef.current = onLayoutChange;
    const onExpandedChangeRef = useRef(onExpandedChange);
    onExpandedChangeRef.current = onExpandedChange;
    const latestAttachmentRef = useRef<Record<string, Attachment>>({});
    const savedTextRef = useRef<Record<string, string>>({});
    const timersRef = useRef<Record<string, number>>({});
    const persistChainRef = useRef<Promise<unknown>>(Promise.resolve());

    const markEdit = useCallback((id: string, value: string) => {
      editTextRef.current = { ...editTextRef.current, [id]: value };
      setEditText((previous) => ({ ...previous, [id]: value }));
    }, []);

    const attachmentSignature = items
      .map((item) =>
        item.attachment
          ? `${item.attachment.id}:${item.attachment.version}:${item.attachment.ocrStatus}:${item.attachment.ocrEdited ?? ""}`
          : `${item.key}:${item.status}`,
      )
      .join("|");

    useEffect(() => {
      for (const item of items) {
        const attachment = item.attachment;
        if (!attachment) continue;
        const previous = latestAttachmentRef.current[attachment.id];
        if (!previous || attachment.version >= previous.version) {
          latestAttachmentRef.current[attachment.id] = attachment;
        }
      }
    }, [items]);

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

    useEffect(() => {
      onExpandedChangeRef.current?.(Boolean(expandedId));
    }, [expandedId]);

    // 被删除的附件清理本地展开状态、Base64 缩略图缓存与待刷盘记录
    useEffect(() => {
      const ids = new Set(items.map((item) => item.attachment?.id).filter(Boolean) as string[]);
      if (expandedId && !ids.has(expandedId)) setExpandedId(null);
      setPreviews((previous) => {
        const keys = Object.keys(previous);
        if (keys.every((k) => ids.has(k))) return previous;
        const pruned: Record<string, string> = {};
        for (const k of keys) {
          const val = previous[k];
          if (ids.has(k) && val !== undefined) pruned[k] = val;
        }
        return pruned;
      });
      for (const id of Object.keys(timersRef.current)) {
        if (!ids.has(id)) {
          window.clearTimeout(timersRef.current[id]);
          delete timersRef.current[id];
        }
      }
    }, [items, expandedId]);

    // 卸载时清理防抖计时器（不丢本地文本；上层在关闭前调用 flushPendingOcrEdits）
    useEffect(() => {
      return () => {
        for (const id of Object.keys(timersRef.current)) {
          window.clearTimeout(timersRef.current[id]);
          delete timersRef.current[id];
        }
      };
    }, []);

    const textFor = useCallback(
      (attachment: Attachment) => editText[attachment.id] ?? ocrTextOf(attachment),
      [editText],
    );

    const persistEditedText = useCallback(
      async (attachment: Attachment, text: string): Promise<Attachment | null> => {
        let latest = latestAttachmentRef.current[attachment.id] ?? attachment;
        if (text === ocrTextOf(latest) || savedTextRef.current[attachment.id] === text) {
          return latest;
        }
        try {
          let outcome;
          try {
            outcome = await api.updateOcrText(
              newOperationId(),
              latest.id,
              latest.version,
              text,
            );
          } catch (err) {
            if (!isIpcCode(err, "VERSION_CONFLICT")) throw err;
            // 版本冲突时拉取最新附件版本再重试一次；仍失败则提示并保留本地修订。
            const list = await api
              .listAttachments(latest.noteId, latest.draftId)
              .catch(() => [] as Attachment[]);
            const refreshed = list.find((item) => item.id === latest.id);
            if (refreshed) {
              latest = refreshed;
              latestAttachmentRef.current[latest.id] = refreshed;
            }
            outcome = await api.updateOcrText(
              newOperationId(),
              latest.id,
              latest.version,
              text,
            );
          }
          const updated = outcome?.attachment ?? latest;
          latestAttachmentRef.current[attachment.id] = updated;
          savedTextRef.current[attachment.id] = text;
          setOcrSaveFailed(false);
          await onChangedRef.current?.();
          return updated;
        } catch (err) {
          setNote(t(`校对文字保存失败：${errorText(err)}`, `Failed to save proofread text: ${errorText(err)}`));
          setOcrSaveFailed(true);
          return null;
        }
      },
      [],
    );

    const persistOne = useCallback(
      async (attachmentId: string): Promise<boolean> => {
        const local = editTextRef.current[attachmentId];
        const base =
          latestAttachmentRef.current[attachmentId] ??
          itemsRef.current.find((item) => item.attachment?.id === attachmentId)?.attachment;
        if (!base || local === undefined) return true;
        if (local === ocrTextOf(base) || savedTextRef.current[attachmentId] === local) return true;
        const updated = await persistEditedText(base, local);
        return updated !== null;
      },
      [persistEditedText],
    );

    const runPersist = useCallback(
      (attachmentId: string): Promise<boolean> => {
        const next = persistChainRef.current.then(
          () => persistOne(attachmentId),
          () => persistOne(attachmentId),
        );
        persistChainRef.current = next.then(
          () => undefined,
          () => undefined,
        );
        return next;
      },
      [persistOne],
    );

    const flushPendingOcrEdits = useCallback(async (): Promise<boolean> => {
      const ids = new Set<string>();
      for (const item of itemsRef.current) {
        if (item.attachment) ids.add(item.attachment.id);
      }
      for (const id of Object.keys(editTextRef.current)) ids.add(id);
      for (const id of ids) {
        const timer = timersRef.current[id];
        if (timer !== undefined) {
          window.clearTimeout(timer);
          delete timersRef.current[id];
        }
      }
      let allOk = true;
      for (const id of ids) {
        const ok = await runPersist(id);
        if (!ok) allOk = false;
      }
      return allOk;
    }, [runPersist]);

    useImperativeHandle(ref, () => ({ flushPendingOcrEdits }), [flushPendingOcrEdits]);

    const schedulePersist = useCallback(
      (attachmentId: string) => {
        const existing = timersRef.current[attachmentId];
        if (existing !== undefined) window.clearTimeout(existing);
        timersRef.current[attachmentId] = window.setTimeout(() => {
          delete timersRef.current[attachmentId];
          void runPersist(attachmentId);
        }, OCR_EDIT_DEBOUNCE_MS);
      },
      [runPersist],
    );

    const flushOneNow = useCallback(
      (attachmentId: string) => {
        const existing = timersRef.current[attachmentId];
        if (existing !== undefined) {
          window.clearTimeout(existing);
          delete timersRef.current[attachmentId];
        }
        void runPersist(attachmentId);
      },
      [runPersist],
    );

    const openEditor = useCallback(
      async (attachment: Attachment) => {
        if (expandedId === attachment.id) {
          flushOneNow(attachment.id);
          setExpandedId(null);
          return;
        }
        if (attachment.ocrStatus === "skipped" || attachment.ocrStatus === "cancelled") {
          setBusyId(attachment.id);
          try {
            if (isAudioAttachment(attachment)) {
              await api.voiceTranscribeAttachment(attachment.id);
              await onChanged();
            } else {
              await api.triggerOcr(newOperationId(), attachment.id);
              await api.runOcrJobs(4).catch(() => undefined);
              await onChanged();
            }
          } catch (err) {
            setNote(
              isAudioAttachment(attachment)
                ? t(`语音转文字失败：${errorText(err)}`, `Audio transcription failed: ${errorText(err)}`)
                : t(`提取文字失败：${errorText(err)}`, `Text extraction failed: ${errorText(err)}`),
            );
          } finally {
            setBusyId(null);
          }
        }
        if (editTextRef.current[attachment.id] === undefined) {
          markEdit(attachment.id, ocrTextOf(attachment));
        }
        setExpandedId(attachment.id);
      },
      [expandedId, flushOneNow, markEdit, onChanged],
    );

    const retryOcr = useCallback(
      async (attachment: Attachment) => {
        setBusyId(attachment.id);
        setNote(null);
        setOcrSaveFailed(false);
        try {
          if (isAudioAttachment(attachment)) {
            const updated = await api.voiceTranscribeAttachment(attachment.id);
            await onChanged();
            const nextText = ocrTextOf(updated);
            markEdit(attachment.id, nextText);
            savedTextRef.current[attachment.id] = nextText;
          } else {
            await api.triggerOcr(newOperationId(), attachment.id);
            await api.runOcrJobs(4).catch(() => undefined);
            await onChanged();
            markEdit(attachment.id, "");
            savedTextRef.current[attachment.id] = "";
          }
        } catch (err) {
          setNote(
            isAudioAttachment(attachment)
              ? t(`语音转文字失败：${errorText(err)}`, `Audio transcription failed: ${errorText(err)}`)
              : t(`重试识别失败：${errorText(err)}`, `Retry recognition failed: ${errorText(err)}`),
          );
        } finally {
          setBusyId(null);
        }
      },
      [markEdit, onChanged],
    );

    const deleteItem = useCallback(
      async (item: ComposerAttachmentItem, index: number) => {
        const attachment = item.attachment;
        const noun: "图片" | "语音" = isAudioAttachment(attachment, item.name) ? "语音" : "图片";
        if (!attachment) {
          onRemoveLocal?.(item);
          if (onRestoreLocal) {
            showUndoDelete({ kind: "local", name: item.name, noun, item, index });
          }
          return;
        }
        setBusyId(attachment.id);
        setNote(null);
        clearUndoDelete();
        const opId = newOperationId();
        try {
          await api.deleteAttachment(opId, attachment.id, attachment.version);
          const timer = timersRef.current[attachment.id];
          if (timer !== undefined) {
            window.clearTimeout(timer);
            delete timersRef.current[attachment.id];
          }
          delete latestAttachmentRef.current[attachment.id];
          delete savedTextRef.current[attachment.id];
          delete editTextRef.current[attachment.id];
          setExpandedId((current) => (current === attachment.id ? null : current));
          await onAttachmentDeleted?.(attachment);
          await onChanged();
          try {
            const batchId = await api.getBatchForOperation(opId);
            if (batchId) {
              showUndoDelete({ kind: "saved", name: item.name, noun, batchId });
            }
          } catch {
            // 无历史批次时跳过撤销条
          }
        } catch (err) {
          if (isIpcCode(err, "VERSION_CONFLICT")) {
            await onChanged();
            setNote(t(`${noun}状态已更新，请重新查看后再删除。`, `The ${attachmentNounEn(noun)} was updated. Refresh and try deleting again.`));
          } else {
            setNote(t(`删除${noun}失败：${errorText(err)}`, `Failed to delete ${attachmentNounEn(noun)}: ${errorText(err)}`));
          }
        } finally {
          setBusyId(null);
        }
      },
      [clearUndoDelete, onAttachmentDeleted, onChanged, onRemoveLocal, onRestoreLocal, showUndoDelete],
    );

    const handleUndoDelete = useCallback(async () => {
      const pending = undoDelete;
      if (!pending) return;
      clearUndoDelete();
      setNote(null);
      if (pending.kind === "local") {
        onRestoreLocal?.(pending.item, pending.index);
        return;
      }
      try {
        await api.undoBatch(pending.batchId);
        await onChanged();
      } catch (err) {
        setNote(t(`撤销删除失败：${errorText(err)}`, `Failed to undo delete: ${errorText(err)}`));
      }
    }, [clearUndoDelete, onChanged, onRestoreLocal, undoDelete]);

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
          setNote(t("没有可插入的识别文字", "No recognized text to insert"));
          return;
        }
        setBusyId(attachment.id);
        try {
          const timer = timersRef.current[attachment.id];
          if (timer !== undefined) {
            window.clearTimeout(timer);
            delete timersRef.current[attachment.id];
          }
          const updated = await runPersist(attachment.id);
          if (!updated) {
            setNote(t("校对文字尚未保存成功，请先重试保存再插入", "Proofread text hasn't been saved yet. Retry saving before inserting."));
            return;
          }
          onInsertText(insertion);
          setExpandedId(null);
          setNote(t("已插入识别文字", "Recognized text inserted"));
          setOcrSaveFailed(false);
        } catch (err) {
          setNote(t(`插入失败：${errorText(err)}`, `Insert failed: ${errorText(err)}`));
        } finally {
          setBusyId(null);
        }
      },
      [onInsertText, runPersist, textFor],
    );

    // OCR 校对文本自动伸展：min-height 184px，按内容增长至上下文上限后内部滚动。
    useEffect(() => {
      if (!expandedId) return;
      const textarea = textareaRefs.current[expandedId];
      if (!textarea) return;
      const max = Math.max(OCR_TEXTAREA_MIN_HEIGHT, ocrMaxHeight);
      textarea.style.height = "auto";
      const measured = textarea.scrollHeight || OCR_TEXTAREA_MIN_HEIGHT;
      const next = Math.max(OCR_TEXTAREA_MIN_HEIGHT, Math.min(max, measured));
      textarea.style.height = `${next}px`;
      textarea.style.overflowY = measured > max ? "auto" : "hidden";
      const notify = () => onLayoutChangeRef.current?.();
      if (typeof window.requestAnimationFrame === "function") {
        const frame = window.requestAnimationFrame(notify);
        return () => window.cancelAnimationFrame(frame);
      }
      notify();
      return undefined;
    }, [expandedId, editText, items, ocrMaxHeight]);

    if (items.length === 0 && !undoDelete && !note) return null;

    return (
      <section
        className="composer-attachments"
        aria-label={label}
        onClick={(event) => event.stopPropagation()}
      >
        {items.map((item, itemIndex) => {
          const attachment = item.attachment;
          const previewData = item.dataUrl ?? (attachment ? previews[attachment.id] : undefined);
          const saved = item.status === "saved" && attachment;
          const status = attachment?.ocrStatus;
          const expanded = Boolean(attachment && expandedId === attachment.id);
          const busy = Boolean(attachment && busyId === attachment.id);
          const currentText = attachment ? textFor(attachment) : "";
          const selectedRange = attachment ? selection[attachment.id] : undefined;
          const hasSelection = Boolean(
            selectedRange &&
              selectedRange[1] > selectedRange[0] &&
              currentText.slice(selectedRange[0], selectedRange[1]).trim(),
          );
          const insertLabel = hasSelection
            ? t("插入选中内容", "Insert selection")
            : t("插入全部", "Insert all");
          const canInsert = Boolean(attachment && currentText.trim());
          const audio = isAudioAttachment(attachment, item.name);
          return (
            <article
              key={item.key}
              className={`composer-attachment status-${item.status} ocr-${status ?? "none"}${audio ? " is-audio" : ""}`}
            >
              <div className="composer-attachment-main">
                {audio ? (
                  <AudioPlayPill
                    compact
                    src={
                      (attachment ? resolveOhosMediaUrl("normal", attachment.id) : null) ??
                      previewData ??
                      null
                    }
                    durationMs={attachment?.durationMs}
                    label={t(`语音附件 ${item.name}`, `Audio attachment ${item.name}`)}
                  />
                ) : (
                  <button
                    type="button"
                    className="composer-thumb"
                    aria-label={t(`查看原图 ${item.name}`, `View original image ${item.name}`)}
                    title={t("单击预览，双击放大到独立窗口", "Click to preview, double-click to enlarge in a separate window")}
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
                      <span className="thumb-placeholder">{t("图片", "Image")}</span>
                    )}
                  </button>
                )}
                <div className="composer-attachment-meta">
                  {item.status === "saving" ? (
                    <span className="ocr-line" role="status">
                      {t("正在保存…", "Saving…")}
                    </span>
                  ) : item.status === "error" ? (
                    <span className="ocr-line error" role="alert">
                      {audio ? t("语音保存失败", "Failed to save audio") : t("图片保存失败", "Failed to save image")}
                      {onRetrySave ? (
                        <button type="button" className="link-btn" onClick={() => void onRetrySave(item)}>
                          {t("重试", "Retry")}
                        </button>
                      ) : null}
                    </span>
                  ) : saved && attachment && (audio ? voiceEnabled : ocrEnabled) ? (
                    <>
                      {status === "queued" || status === "running" ? (
                        <span className="ocr-line" role="status">
                          {t("识别中…", "Recognizing…")}
                        </span>
                      ) : null}
                      {status === "failed" ? (
                        <span className="ocr-line error" role="alert">
                          {t("文字识别失败", "Text recognition failed")}
                          <button
                            type="button"
                            className="link-btn"
                            disabled={busy}
                            onClick={() => void retryOcr(attachment)}
                          >
                            {t("重试", "Retry")}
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
                            {expanded
                              ? t("收起文字", "Hide text")
                              : audio
                                ? currentText.trim()
                                  ? t("查看转写", "View transcription")
                                  : t("离线转文字", "Transcribe offline")
                                : t("提取文字", "Extract text")}
                          </button>
                          {status === "empty" && !currentText.trim() && !expanded ? (
                            <span className="muted small">{t("未识别到文字", "No text recognized")}</span>
                          ) : null}
                        </div>
                      ) : null}
                    </>
                  ) : null}
                </div>
                <div className="composer-attachment-actions">
                  {saved && attachment ? (
                    <button
                      type="button"
                      className="composer-att-delete-btn"
                      disabled={busy}
                      aria-label={t(`删除${audio ? "语音" : "图片"} ${item.name}`, `Delete ${audio ? "audio" : "image"} ${item.name}`)}
                      title={t(`删除${audio ? "语音" : "图片"} ${item.name}`, `Delete ${audio ? "audio" : "image"} ${item.name}`)}
                      onClick={() => void deleteItem(item, itemIndex)}
                    >
                      ✕
                    </button>
                  ) : item.status === "error" ? (
                    <button
                      type="button"
                      className="composer-att-delete-btn"
                      aria-label={t(`移除${audio ? "语音" : "图片"} ${item.name}`, `Remove ${audio ? "audio" : "image"} ${item.name}`)}
                      title={t(`移除${audio ? "语音" : "图片"} ${item.name}`, `Remove ${audio ? "audio" : "image"} ${item.name}`)}
                      onClick={() => void deleteItem(item, itemIndex)}
                    >
                      ✕
                    </button>
                  ) : null}
                </div>
              </div>

              {saved && attachment && expanded ? (
                <div className="ocr-editor">
                  <textarea
                    ref={(element) => {
                      textareaRefs.current[attachment.id] = element;
                    }}
                    aria-label={t(`识别文字校对 ${item.name}`, `Proofread recognized text ${item.name}`)}
                    rows={8}
                    value={currentText}
                    disabled={busy}
                    onChange={(event) => {
                      const value = event.target.value;
                      markEdit(attachment.id, value);
                      schedulePersist(attachment.id);
                    }}
                    onBlur={() => {
                      flushOneNow(attachment.id);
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
                          setNote(
                            ok
                              ? t("已复制识别文字", "Recognized text copied")
                              : t("剪贴板不可用，请手动选择文字复制", "Clipboard unavailable. Select the text and copy manually."),
                          ),
                        )
                      }
                    >
                      {t("复制", "Copy")}
                    </button>
                    <button
                      type="button"
                      className="btn tiny"
                      disabled={busy}
                      onClick={() => void retryOcr(attachment)}
                    >
                      {t("重试", "Retry")}
                    </button>
                  </div>
                </div>
              ) : null}
            </article>
          );
        })}
        {undoDelete ? (
          <p className="attachment-status-note attachment-undo-bar" role="status">
            <span>
              {t(
                `已删除${undoDelete.noun}「${undoDelete.name}」`,
                `Deleted ${attachmentNounEn(undoDelete.noun)} "${undoDelete.name}"`,
              )}
            </span>
            <button
              type="button"
              className="link-btn"
              onClick={() => void handleUndoDelete()}
            >
              {t("撤销", "Undo")}
            </button>
          </p>
        ) : null}
        {note ? (
          <p
            className={`attachment-status-note ${ocrSaveFailed ? "error" : ""}`}
            role={ocrSaveFailed ? "alert" : "status"}
          >
            {note}
            {ocrSaveFailed ? (
              <button
                type="button"
                className="link-btn"
                onClick={() => {
                  setNote(null);
                  setOcrSaveFailed(false);
                  void flushPendingOcrEdits();
                }}
              >
                {t("重试", "Retry")}
              </button>
            ) : null}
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
              className="modal image-viewer is-resizable"
              role="dialog"
              aria-modal="true"
              aria-label={t("原图查看", "Original image")}
              onClick={(event) => {
                event.stopPropagation();
                if (Date.now() - viewer.openedAt < 400) {
                  openLargePreview(viewer.id);
                }
              }}
            >
              <header className="modal-head">
                <strong>{t("原图查看", "Original image")}</strong>
                <div className="button-row">
                  <button
                    type="button"
                    className="btn tiny"
                    disabled={viewerCopyState === "busy"}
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
                      openLargePreview(viewer.id);
                    }}
                  >
                    {t("放大查看", "Enlarge")}
                  </button>
                  <button
                    type="button"
                    className="btn tiny"
                    onClick={(event) => {
                      event.stopPropagation();
                      setViewer(null);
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
              <div className="viewer-body">
                <figure className="viewer-figure">
                  <img
                    src={viewer.dataUrl}
                    alt={viewer.name}
                    title={t("双击在独立大窗口中放大查看", "Double-click to enlarge in a separate window")}
                    onDoubleClick={() => openLargePreview(viewer.id)}
                  />
                  {(() => {
                    const attachment = items.find((item) => item.attachment?.id === viewer.id)
                      ?.attachment;
                    const lines = parseLines(attachment?.linesJson ?? null);
                    if (lines.length === 0) return null;
                    return (
                      <ol className="viewer-lines" aria-label={t("识别文字行", "Recognized text lines")}>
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
  },
);

export default ComposerAttachments;
