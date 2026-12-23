import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
  type WheelEvent,
} from "react";
import { api, events } from "../ipc/client";
import { newOperationId, type AttachmentPreview } from "../ipc/types";
import {
  ANNOTATION_COLORS,
  exportFlattenedPng,
  opsHaveRedaction,
  parseAnnotationDoc,
  renderAnnotationsToCanvas,
  serializeAnnotationDoc,
  type AnnotationOp,
  type AnnotationTool,
} from "../lib/annotationCanvas";
import { errorText } from "../lib/errors";

export interface ImageViewerProps {
  attachmentId: string;
}

type ZoomMode = "fit" | "custom";
type PendingAction = { kind: "close" } | { kind: "switch"; nextId: string };

const MIN_SCALE = 0.25;
const MAX_SCALE = 4;

const TOOL_LABELS: Array<{ id: AnnotationTool; label: string; title: string }> = [
  { id: "brush", label: "画笔", title: "自由手绘" },
  { id: "rect", label: "矩形", title: "框选重点" },
  { id: "arrow", label: "箭头", title: "指向标注" },
  { id: "text", label: "文字", title: "添加文字说明" },
  { id: "mosaic", label: "马赛克", title: "弱化背景信息" },
  { id: "redact", label: "遮挡", title: "不透明实色遮挡敏感信息" },
];

export function ImageViewer({ attachmentId }: ImageViewerProps) {
  const [currentId, setCurrentId] = useState(attachmentId);
  const [preview, setPreview] = useState<AttachmentPreview | null>(null);
  const [originalPreview, setOriginalPreview] = useState<AttachmentPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [zoomMode, setZoomMode] = useState<ZoomMode>("fit");
  const [scale, setScale] = useState(1);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(
    null,
  );
  const [dragging, setDragging] = useState(false);

  // 标注模式状态
  const [annotateMode, setAnnotateMode] = useState(false);
  const [tool, setTool] = useState<AnnotationTool>("rect");
  const [color, setColor] = useState<string>("#e11d48");
  const [strokeWidth, setStrokeWidth] = useState<number>(4);
  const [fontSize, setFontSize] = useState<number>(24);
  const [mosaicBlock, setMosaicBlock] = useState<number>(14);
  const [ops, setOps] = useState<AnnotationOp[]>([]);
  const [redoStack, setRedoStack] = useState<AnnotationOp[]>([]);
  const [savedJson, setSavedJson] = useState<string>(serializeAnnotationDoc([]));
  const [draftOp, setDraftOp] = useState<AnnotationOp | null>(null);
  const [textDraft, setTextDraft] = useState<{ x: number; y: number; value: string } | null>(null);
  const [spacePressed, setSpacePressed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; showCheckNote?: boolean } | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [restoreConfirmOpen, setRestoreConfirmOpen] = useState(false);

  const sessionTokenRef = useRef(0);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const baseImageRef = useRef<HTMLImageElement | null>(null);
  const drawingRef = useRef(false);

  const dirty = useMemo(() => {
    if (!annotateMode) return false;
    return serializeAnnotationDoc(ops) !== savedJson || Boolean(textDraft?.value.trim());
  }, [annotateMode, ops, savedJson, textDraft]);

  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  const resetForAttachment = useCallback((nextId: string) => {
    sessionTokenRef.current += 1;
    setCurrentId(nextId);
    setAnnotateMode(false);
    setOps([]);
    setRedoStack([]);
    setSavedJson(serializeAnnotationDoc([]));
    setDraftOp(null);
    setTextDraft(null);
    setOriginalPreview(null);
    setNotice(null);
    setPendingAction(null);
    setRestoreConfirmOpen(false);
    baseImageRef.current = null;
  }, []);

  useEffect(() => {
    resetForAttachment(attachmentId);
  }, [attachmentId, resetForAttachment]);

  useEffect(() => {
    let alive = true;
    const unlisteners: Array<() => void> = [];
    void events
      .onImagePreviewOpen((nextId) => {
        if (!alive || typeof nextId !== "string" || !nextId.trim()) return;
        const trimmed = nextId.trim();
        if (trimmed === currentId) return;
        if (dirtyRef.current) {
          setPendingAction({ kind: "switch", nextId: trimmed });
        } else {
          resetForAttachment(trimmed);
        }
      })
      .then((fn) => {
        if (alive) unlisteners.push(fn);
        else fn();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      unlisteners.forEach((fn) => fn());
    };
  }, [currentId, resetForAttachment]);

  useEffect(() => {
    let alive = true;
    const token = sessionTokenRef.current;
    setLoading(true);
    setError(null);
    setZoomMode("fit");
    setScale(1);
    setOffset({ x: 0, y: 0 });
    setNatural(null);
    void api
      .readAttachmentPreview(currentId)
      .then((data) => {
        if (!alive || token !== sessionTokenRef.current) return;
        setPreview(data);
        setLoading(false);
      })
      .catch((err) => {
        if (!alive || token !== sessionTokenRef.current) return;
        setPreview(null);
        setError(`读取原图失败：${errorText(err)}`);
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [currentId]);

  const performCloseWindow = useCallback(() => {
    try {
      void getCurrentWindow().destroy();
    } catch {
      window.close();
    }
  }, []);

  const requestClose = useCallback(() => {
    if (dirtyRef.current) {
      setPendingAction({ kind: "close" });
    } else {
      performCloseWindow();
    }
  }, [performCloseWindow]);

  const resetFit = useCallback(() => {
    setZoomMode("fit");
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  const setActualSize = useCallback(() => {
    setZoomMode("custom");
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  const stepZoom = useCallback((delta: number) => {
    setZoomMode("custom");
    setScale((prev) => {
      const next = Math.round((prev + delta) * 100) / 100;
      return Math.min(MAX_SCALE, Math.max(MIN_SCALE, next));
    });
  }, []);

  // 进入标注模式：加载纯净原图 + 已有操作栈，确保可继续编辑（§2.1）。
  const enterAnnotateMode = useCallback(async () => {
    if (annotateMode) {
      if (dirtyRef.current) {
        setNotice({ text: "还有未保存标注，请先保存或撤销后再退出编辑" });
        return;
      }
      setAnnotateMode(false);
      setTextDraft(null);
      setDraftOp(null);
      return;
    }
    const token = sessionTokenRef.current;
    setBusy(true);
    setError(null);
    try {
      const orig = await api.readAttachmentPreview(currentId, true);
      if (token !== sessionTokenRef.current) return;
      setOriginalPreview(orig);
      const parsedOps = parseAnnotationDoc(orig.annotationsJson ?? preview?.annotationsJson);
      setOps(parsedOps);
      setRedoStack([]);
      setSavedJson(serializeAnnotationDoc(parsedOps));
      setAnnotateMode(true);
    } catch (err) {
      if (token !== sessionTokenRef.current) return;
      setError(`进入标注模式失败：${errorText(err)}`);
    } finally {
      if (token === sessionTokenRef.current) {
        setBusy(false);
      }
    }
  }, [annotateMode, currentId, preview?.annotationsJson]);

  // 离屏重绘画布（当原图、ops 或 draftOp 变化时刷新）。
  const redrawCanvas = useCallback(
    (nextOps: AnnotationOp[], activeDraft: AnnotationOp | null) => {
      const canvas = canvasRef.current;
      const img = baseImageRef.current;
      if (!canvas || !natural) return;
      if (canvas.width !== natural.width || canvas.height !== natural.height) {
        canvas.width = natural.width;
        canvas.height = natural.height;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const list = activeDraft ? [...nextOps, activeDraft] : nextOps;
      renderAnnotationsToCanvas(ctx, img, list, natural.width, natural.height);
    },
    [natural],
  );

  useEffect(() => {
    if (!annotateMode) return;
    redrawCanvas(ops, draftOp);
  }, [annotateMode, ops, draftOp, redrawCanvas]);

  const commitTextDraft = useCallback(() => {
    if (!textDraft) return;
    const trimmed = textDraft.value.trim();
    if (trimmed) {
      const nextOp: AnnotationOp = {
        kind: "text",
        color,
        fontSize,
        x: textDraft.x,
        y: textDraft.y,
        text: trimmed,
      };
      setOps((prev) => [...prev, nextOp]);
      setRedoStack([]);
    }
    setTextDraft(null);
  }, [color, fontSize, textDraft]);

  const handleUndo = useCallback(() => {
    setOps((prev) => {
      const last = prev[prev.length - 1];
      if (!last) return prev;
      setRedoStack((r) => [...r, last]);
      return prev.slice(0, -1);
    });
  }, []);

  const handleRedo = useCallback(() => {
    setRedoStack((prev) => {
      const last = prev[prev.length - 1];
      if (!last) return prev;
      setOps((o) => [...o, last]);
      return prev.slice(0, -1);
    });
  }, []);

  // 键盘事件：文字输入期优先文本编辑；空格临时平移；Ctrl+Z / Ctrl+Y 撤销重做；Esc 受未保存守卫保护。
  useEffect(() => {
    const isTextInputTarget = (target: EventTarget | null) =>
      target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;

    const onKeyDown = (event: KeyboardEvent) => {
      if (isTextInputTarget(event.target)) {
        if (event.key === "Escape") {
          event.preventDefault();
          setTextDraft(null);
        }
        return;
      }
      if (event.code === "Space" && annotateMode && !event.repeat) {
        event.preventDefault();
        setSpacePressed(true);
        return;
      }
      if (annotateMode && (event.ctrlKey || event.metaKey)) {
        const lower = event.key.toLowerCase();
        if (lower === "z" && !event.shiftKey) {
          event.preventDefault();
          handleUndo();
          return;
        }
        if (lower === "y" || (lower === "z" && event.shiftKey)) {
          event.preventDefault();
          handleRedo();
          return;
        }
      }
      if (event.key === "Escape") {
        event.preventDefault();
        if (pendingAction) {
          setPendingAction(null);
        } else if (restoreConfirmOpen) {
          setRestoreConfirmOpen(false);
        } else {
          requestClose();
        }
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        stepZoom(0.25);
      } else if (event.key === "-") {
        event.preventDefault();
        stepZoom(-0.25);
      } else if (event.key === "0") {
        event.preventDefault();
        resetFit();
      } else if (event.key === "1") {
        event.preventDefault();
        setActualSize();
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space") {
        setSpacePressed(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [
    annotateMode,
    handleRedo,
    handleUndo,
    pendingAction,
    requestClose,
    resetFit,
    restoreConfirmOpen,
    setActualSize,
    stepZoom,
  ]);

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const delta = event.deltaY < 0 ? 0.15 : -0.15;
    stepZoom(delta);
  };

  const canPanNow = !annotateMode ? zoomMode === "custom" : spacePressed;

  const handleMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if (!canPanNow || event.button !== 0) return;
    event.preventDefault();
    dragRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      origX: offset.x,
      origY: offset.y,
    };
    setDragging(true);
  };

  const handleMouseMove = (event: MouseEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    const dx = event.clientX - dragRef.current.startX;
    const dy = event.clientY - dragRef.current.startY;
    setOffset({ x: dragRef.current.origX + dx, y: dragRef.current.origY + dy });
  };

  const stopDrag = () => {
    dragRef.current = null;
    setDragging(false);
  };

  const toNaturalPoint = (event: PointerEvent<HTMLCanvasElement>): [number, number] | null => {
    const canvas = canvasRef.current;
    if (!canvas || !natural) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const nx = ((event.clientX - rect.left) / rect.width) * natural.width;
    const ny = ((event.clientY - rect.top) / rect.height) * natural.height;
    return [
      Math.max(0, Math.min(natural.width, Math.round(nx * 10) / 10)),
      Math.max(0, Math.min(natural.height, Math.round(ny * 10) / 10)),
    ];
  };

  const handleCanvasPointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!annotateMode || spacePressed || event.button !== 0) return;
    const pt = toNaturalPoint(event);
    if (!pt) return;
    event.stopPropagation();
    if (textDraft) {
      commitTextDraft();
    }
    const [x, y] = pt;
    if (tool === "text") {
      setTextDraft({ x, y, value: "" });
      return;
    }
    event.currentTarget.setPointerCapture?.(event.pointerId);
    drawingRef.current = true;
    const initial: AnnotationOp =
      tool === "brush"
        ? { kind: "brush", color, width: strokeWidth, points: [[x, y]] }
        : tool === "rect"
          ? { kind: "rect", color, width: strokeWidth, x, y, w: 0, h: 0 }
          : tool === "arrow"
            ? { kind: "arrow", color, width: strokeWidth, x1: x, y1: y, x2: x, y2: y }
            : tool === "mosaic"
              ? { kind: "mosaic", blockSize: mosaicBlock, x, y, w: 0, h: 0 }
              : { kind: "redact", color: color === "#ffffff" ? "#111827" : color, x, y, w: 0, h: 0 };
    setDraftOp(initial);
  };

  const handleCanvasPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current || !draftOp) return;
    const pt = toNaturalPoint(event);
    if (!pt) return;
    const [x, y] = pt;
    setDraftOp((prev) => {
      if (!prev) return null;
      switch (prev.kind) {
        case "brush":
          return { ...prev, points: [...prev.points, [x, y]] };
        case "rect":
        case "mosaic":
        case "redact":
          return { ...prev, w: x - prev.x, h: y - prev.y };
        case "arrow":
          return { ...prev, x2: x, y2: y };
        default:
          return prev;
      }
    });
  };

  const finishStroke = () => {
    if (!drawingRef.current) return;
    drawingRef.current = false;
    setDraftOp((current) => {
      if (!current) return null;
      const meaningful =
        current.kind === "brush"
          ? current.points.length >= 1
          : current.kind === "arrow"
            ? Math.hypot(current.x2 - current.x1, current.y2 - current.y1) >= 2
            : current.kind === "rect" || current.kind === "mosaic" || current.kind === "redact"
              ? Math.abs(current.w) >= 2 && Math.abs(current.h) >= 2
              : false;
      if (meaningful) {
        setOps((prev) => [...prev, current]);
        setRedoStack([]);
      }
      return null;
    });
  };

  const handleCopyFlattened = useCallback(async () => {
    const token = sessionTokenRef.current;
    setError(null);
    setBusy(true);
    try {
      const effectiveOps = textDraft?.value.trim()
        ? [
            ...ops,
            {
              kind: "text" as const,
              color,
              fontSize,
              x: textDraft.x,
              y: textDraft.y,
              text: textDraft.value.trim(),
            },
          ]
        : ops;
      let pngDataUrl: string;
      if (annotateMode && baseImageRef.current && natural) {
        pngDataUrl = exportFlattenedPng(
          baseImageRef.current,
          effectiveOps,
          natural.width,
          natural.height,
        );
      } else if (preview?.dataUrl.startsWith("data:image/png;base64,")) {
        pngDataUrl = preview.dataUrl;
      } else if (baseImageRef.current && natural) {
        pngDataUrl = exportFlattenedPng(baseImageRef.current, [], natural.width, natural.height);
      } else {
        throw new Error("图片尚未加载完成，无法复制");
      }
      await api.copyImageToClipboard(pngDataUrl);
      if (token !== sessionTokenRef.current) return;
      setNotice({ text: "已复制处理后的图片，便签原件未变" });
    } catch (err) {
      if (token !== sessionTokenRef.current) return;
      setError(`复制图片失败：${errorText(err)}`);
    } finally {
      if (token === sessionTokenRef.current) {
        setBusy(false);
      }
    }
  }, [annotateMode, color, fontSize, natural, ops, preview?.dataUrl, textDraft]);

  const handleSaveAnnotation = useCallback(async (): Promise<boolean> => {
    const token = sessionTokenRef.current;
    const baseImage = baseImageRef.current;
    if (!baseImage || !natural) {
      setError("原图尚未加载完成，暂时无法保存标注");
      return false;
    }
    const effectiveOps = textDraft?.value.trim()
      ? [
          ...ops,
          {
            kind: "text" as const,
            color,
            fontSize,
            x: textDraft.x,
            y: textDraft.y,
            text: textDraft.value.trim(),
          },
        ]
      : ops;
    if (textDraft) {
      setOps(effectiveOps);
      setTextDraft(null);
    }
    const baseVersion = originalPreview?.version ?? preview?.version ?? 1;
    const hadBlockedBefore = Boolean(
      originalPreview?.ocrExternalBlocked ?? preview?.ocrExternalBlocked,
    );
    const hasRedaction = opsHaveRedaction(effectiveOps);
    const serialized = serializeAnnotationDoc(effectiveOps);

    setBusy(true);
    setError(null);
    try {
      const pngDataUrl = exportFlattenedPng(baseImage, effectiveOps, natural.width, natural.height);
      const updated = await api.saveAttachmentAnnotation(
        newOperationId(),
        currentId,
        baseVersion,
        pngDataUrl,
        serialized,
        hasRedaction,
      );
      if (token !== sessionTokenRef.current) return false;
      const refreshed = await api.readAttachmentPreview(currentId).catch(() => null);
      if (token !== sessionTokenRef.current) return false;
      if (refreshed) {
        setPreview(refreshed);
      } else {
        setPreview((prev) =>
          prev
            ? {
                ...prev,
                dataUrl: pngDataUrl,
                version: updated.version,
                hasAnnotation: true,
                annotationsJson: serialized,
                ocrExternalBlocked: updated.ocrExternalBlocked,
              }
            : prev,
        );
      }
      setOriginalPreview((prev) =>
        prev
          ? {
              ...prev,
              version: updated.version,
              hasAnnotation: true,
              annotationsJson: serialized,
              ocrExternalBlocked: updated.ocrExternalBlocked,
            }
          : prev,
      );
      setSavedJson(serialized);
      const firstRedaction = hasRedaction && !hadBlockedBefore;
      const showCheckNote = Boolean(
        hasRedaction &&
          (originalPreview?.ocrInsertedInNote || preview?.ocrInsertedInNote) &&
          (originalPreview?.noteId || preview?.noteId),
      );
      setNotice({
        text: firstRedaction
          ? "本机保留原图和识别文字。此附件的识别内容不再提供给外部助手"
          : "标注已保存，原图已安全保留",
        showCheckNote,
      });
      return true;
    } catch (err) {
      if (token !== sessionTokenRef.current) return false;
      setError(`保存标注失败：${errorText(err)}`);
      return false;
    } finally {
      if (token === sessionTokenRef.current) {
        setBusy(false);
      }
    }
  }, [color, currentId, fontSize, natural, ops, originalPreview, preview, textDraft]);

  const handleRestoreOriginal = useCallback(async () => {
    const token = sessionTokenRef.current;
    const baseVersion = originalPreview?.version ?? preview?.version ?? 1;
    setBusy(true);
    setError(null);
    try {
      const updated = await api.clearAttachmentAnnotation(newOperationId(), currentId, baseVersion);
      if (token !== sessionTokenRef.current) return;
      const refreshed = await api.readAttachmentPreview(currentId);
      if (token !== sessionTokenRef.current) return;
      setPreview(refreshed);
      setOriginalPreview({ ...refreshed, version: updated.version });
      setOps([]);
      setRedoStack([]);
      setSavedJson(serializeAnnotationDoc([]));
      setTextDraft(null);
      setRestoreConfirmOpen(false);
      setNotice({
        text: updated.ocrExternalBlocked
          ? "已还原为原图（OCR 外发限制仍独立保留）"
          : "已还原为原图",
      });
    } catch (err) {
      if (token !== sessionTokenRef.current) return;
      setError(`还原原图失败：${errorText(err)}`);
    } finally {
      if (token === sessionTokenRef.current) {
        setBusy(false);
      }
    }
  }, [currentId, originalPreview?.version, preview?.version]);

  const resolvePendingAction = useCallback(
    async (choice: "save" | "discard" | "cancel") => {
      const action = pendingAction;
      if (!action) return;
      if (choice === "cancel") {
        setPendingAction(null);
        return;
      }
      if (choice === "save") {
        const ok = await handleSaveAnnotation();
        if (!ok) {
          // 保存失败保留画布，不关闭也不切图（§2.3）。
          setPendingAction(null);
          return;
        }
      }
      setPendingAction(null);
      if (action.kind === "close") {
        performCloseWindow();
      } else {
        resetForAttachment(action.nextId);
      }
    },
    [handleSaveAnnotation, pendingAction, performCloseWindow, resetForAttachment],
  );

  const handleDoubleClickImage = () => {
    if (annotateMode) return;
    if (zoomMode === "fit") {
      setActualSize();
    } else {
      resetFit();
    }
  };

  const fileLabel = preview?.relPath.split("/").pop() ?? "截图原图";
  const hasSavedAnnotation = Boolean(preview?.hasAnnotation || originalPreview?.hasAnnotation);
  const noteIdForCheck = originalPreview?.noteId ?? preview?.noteId ?? null;

  return (
    <div className="img-viewer-window" role="dialog" aria-label="截图原图预览窗口">
      <header className="img-viewer-bar" data-tauri-drag-region>
        <div className="img-viewer-title" data-tauri-drag-region>
          <strong>{fileLabel}</strong>
          {natural ? (
            <span className="img-viewer-dim">
              {natural.width} × {natural.height}
            </span>
          ) : null}
          {preview?.ocrExternalBlocked ? (
            <span className="img-viewer-badge">已限制外发 OCR</span>
          ) : null}
        </div>
        <div className="img-viewer-actions">
          <button
            type="button"
            className={`btn tiny ${annotateMode ? "primary" : ""}`}
            disabled={busy || loading || !preview}
            onClick={() => void enterAnnotateMode()}
          >
            {annotateMode ? "退出标注" : "标注"}
          </button>
          {hasSavedAnnotation ? (
            <button
              type="button"
              className="btn tiny"
              disabled={busy}
              onClick={() => setRestoreConfirmOpen(true)}
            >
              还原原图
            </button>
          ) : null}
          <button
            type="button"
            className="btn tiny"
            aria-label="缩小"
            title="缩小（-）"
            onClick={() => stepZoom(-0.25)}
          >
            −
          </button>
          <span className="img-viewer-scale" aria-live="polite">
            {zoomMode === "fit" ? "适应" : `${Math.round(scale * 100)}%`}
          </span>
          <button
            type="button"
            className="btn tiny"
            aria-label="放大"
            title="放大（+）"
            onClick={() => stepZoom(0.25)}
          >
            +
          </button>
          <button
            type="button"
            className="btn tiny"
            title="适应窗口（0）"
            onClick={resetFit}
          >
            适应
          </button>
          <button
            type="button"
            className="btn tiny"
            title="原始尺寸（1）"
            onClick={setActualSize}
          >
            1:1
          </button>
          <button
            type="button"
            className="img-viewer-close"
            aria-label="关闭原图预览"
            title="关闭（Esc）"
            onClick={requestClose}
          >
            ×
          </button>
        </div>
      </header>

      <div
        className={`img-viewer-stage ${canPanNow ? "is-pannable" : ""} ${dragging ? "is-dragging" : ""} ${annotateMode && !spacePressed ? "is-annotating" : ""}`}
        onWheel={handleWheel}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={stopDrag}
        onMouseLeave={stopDrag}
      >
        {loading ? <p className="muted">正在加载原图…</p> : null}
        {error ? (
          <p className="inline-error img-viewer-floating-msg" role="alert">
            {error}
          </p>
        ) : null}
        {notice ? (
          <div className="img-viewer-toast" role="status">
            <span>{notice.text}</span>
            {notice.showCheckNote && noteIdForCheck ? (
              <button
                type="button"
                className="btn tiny"
                onClick={() => void api.openNoteWindow(noteIdForCheck, false, true)}
              >
                核对正文
              </button>
            ) : null}
          </div>
        ) : null}

        {preview && !annotateMode ? (
          <img
            src={preview.dataUrl}
            alt={fileLabel}
            draggable={false}
            className={zoomMode === "fit" ? "img-viewer-img is-fit" : "img-viewer-img is-custom"}
            style={
              zoomMode === "custom"
                ? {
                    transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
                  }
                : undefined
            }
            onLoad={(event) => {
              const img = event.currentTarget;
              baseImageRef.current = img;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setNatural({ width: img.naturalWidth, height: img.naturalHeight });
              }
            }}
            onDoubleClick={handleDoubleClickImage}
          />
        ) : null}

        {annotateMode && originalPreview ? (
          <div
            className="img-annotator-wrap"
            style={
              zoomMode === "custom"
                ? {
                    transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
                  }
                : undefined
            }
          >
            <img
              src={originalPreview.dataUrl}
              alt={`${fileLabel} 原图底图`}
              className="img-annotator-hidden-source"
              onLoad={(event) => {
                const img = event.currentTarget;
                baseImageRef.current = img;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setNatural({ width: img.naturalWidth, height: img.naturalHeight });
                }
                redrawCanvas(ops, draftOp);
              }}
            />
            <canvas
              ref={canvasRef}
              aria-label="截图标注画布"
              className={
                zoomMode === "fit" ? "img-viewer-canvas is-fit" : "img-viewer-canvas is-custom"
              }
              onPointerDown={handleCanvasPointerDown}
              onPointerMove={handleCanvasPointerMove}
              onPointerUp={finishStroke}
              onPointerCancel={finishStroke}
            />
            {textDraft && natural ? (
              <div
                className="img-annotator-text-pop"
                style={{
                  left: `${(textDraft.x / natural.width) * 100}%`,
                  top: `${(textDraft.y / natural.height) * 100}%`,
                }}
              >
                <input
                  type="text"
                  autoFocus
                  aria-label="标注文字内容"
                  placeholder="输入标注文字，回车确认"
                  value={textDraft.value}
                  onChange={(event) =>
                    setTextDraft((prev) => (prev ? { ...prev, value: event.target.value } : null))
                  }
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      commitTextDraft();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      setTextDraft(null);
                    }
                  }}
                  onBlur={commitTextDraft}
                />
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {annotateMode ? (
        <section className="img-annotator-toolbar" aria-label="标注工具栏">
          <div className="img-annotator-tools" role="group" aria-label="绘图工具">
            {TOOL_LABELS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`btn tiny ${tool === item.id ? "primary" : ""}`}
                aria-pressed={tool === item.id}
                title={item.title}
                onClick={() => setTool(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="img-annotator-options">
            {tool !== "mosaic" ? (
              <div className="img-annotator-colors" role="group" aria-label="标注颜色">
                {ANNOTATION_COLORS.map((swatch) => (
                  <button
                    key={swatch.id}
                    type="button"
                    aria-label={`颜色 ${swatch.label}`}
                    aria-pressed={color === swatch.id}
                    className={`img-color-dot ${color === swatch.id ? "is-active" : ""}`}
                    style={{ backgroundColor: swatch.id }}
                    onClick={() => setColor(swatch.id)}
                  />
                ))}
              </div>
            ) : (
              <label className="img-annotator-size">
                <span>块度</span>
                <input
                  type="range"
                  min={8}
                  max={32}
                  step={2}
                  aria-label="马赛克块度"
                  value={mosaicBlock}
                  onChange={(event) => setMosaicBlock(Number(event.target.value))}
                />
              </label>
            )}
            {tool === "brush" || tool === "rect" || tool === "arrow" ? (
              <label className="img-annotator-size">
                <span>线宽</span>
                <input
                  type="range"
                  min={2}
                  max={14}
                  step={1}
                  aria-label="线宽"
                  value={strokeWidth}
                  onChange={(event) => setStrokeWidth(Number(event.target.value))}
                />
              </label>
            ) : null}
            {tool === "text" ? (
              <label className="img-annotator-size">
                <span>字号</span>
                <input
                  type="range"
                  min={14}
                  max={48}
                  step={2}
                  aria-label="字号"
                  value={fontSize}
                  onChange={(event) => setFontSize(Number(event.target.value))}
                />
              </label>
            ) : null}
          </div>

          <div className="img-annotator-ops">
            <button
              type="button"
              className="btn tiny"
              disabled={ops.length === 0 || busy}
              title="撤销（Ctrl+Z）"
              onClick={handleUndo}
            >
              撤销
            </button>
            <button
              type="button"
              className="btn tiny"
              disabled={redoStack.length === 0 || busy}
              title="重做（Ctrl+Y）"
              onClick={handleRedo}
            >
              重做
            </button>
            <button
              type="button"
              className="btn tiny"
              disabled={busy || !natural}
              onClick={() => void handleCopyFlattened()}
            >
              复制图片
            </button>
            <button
              type="button"
              className="btn tiny primary"
              disabled={busy || !natural}
              onClick={() => void handleSaveAnnotation()}
            >
              保存标注
            </button>
          </div>
        </section>
      ) : null}

      <footer className="img-viewer-foot">
        <span>
          {annotateMode
            ? "按住空格临时平移 · Ctrl+Z 撤销 / Ctrl+Y 重做 · 敏感号码建议使用「遮挡」"
            : "滚轮缩放 · 双击切换适应 / 1:1 · 点击「标注」编辑 · Esc 关闭"}
        </span>
      </footer>

      {pendingAction ? (
        <div className="modal-backdrop" role="presentation">
          <div className="modal img-viewer-confirm" role="alertdialog" aria-label="未保存标注确认">
            <h3>有未保存的标注</h3>
            <p>
              {pendingAction.kind === "switch"
                ? "切换到另一张截图前，是否先保存当前标注？"
                : "关闭预览窗口前，是否先保存当前标注？"}
            </p>
            <div className="button-row">
              <button
                type="button"
                className="btn tiny primary"
                disabled={busy}
                onClick={() => void resolvePendingAction("save")}
              >
                保存后继续
              </button>
              <button
                type="button"
                className="btn tiny danger"
                disabled={busy}
                onClick={() => void resolvePendingAction("discard")}
              >
                放弃修改
              </button>
              <button
                type="button"
                className="btn tiny"
                disabled={busy}
                onClick={() => void resolvePendingAction("cancel")}
              >
                继续编辑
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {restoreConfirmOpen ? (
        <div className="modal-backdrop" role="presentation">
          <div className="modal img-viewer-confirm" role="alertdialog" aria-label="确认还原原图">
            <h3>还原原图</h3>
            <p>
              确定切回未标注的原图吗？今后普通图片导出将使用原图；此操作可撤销，已生效的 OCR
              外发限制会独立保留。
            </p>
            <div className="button-row">
              <button
                type="button"
                className="btn tiny danger"
                disabled={busy}
                onClick={() => void handleRestoreOriginal()}
              >
                确认还原
              </button>
              <button
                type="button"
                className="btn tiny"
                disabled={busy}
                onClick={() => setRestoreConfirmOpen(false)}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default ImageViewer;
