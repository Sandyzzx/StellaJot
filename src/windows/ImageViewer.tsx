import { closeCurrentSurface } from "../platform/bridge";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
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
  parseAnnotationDocStrict,
  renderAnnotationsToCanvas,
  serializeAnnotationDoc,
  type AnnotationOp,
  type AnnotationTool,
} from "../lib/annotationCanvas";
import { errorText, isIpcCode } from "../lib/errors";
import { t } from "../lib/i18n";

export interface ImageViewerProps {
  attachmentId: string;
}

type ZoomMode = "fit" | "custom";
type PendingAction = { kind: "close" } | { kind: "switch"; nextId: string };
type DrawTool = Exclude<AnnotationTool, "pan">;
type AnnotationSnapshot = {
  hasAnnotation: boolean;
  rawJson: string | null;
  normalizedJson: string | null;
};

function snapshotFromPreview(item: AttachmentPreview): AnnotationSnapshot {
  if (!item.hasAnnotation) {
    return { hasAnnotation: false, rawJson: null, normalizedJson: serializeAnnotationDoc([]) };
  }
  const strict = parseAnnotationDocStrict(item.annotationsJson);
  return {
    hasAnnotation: true,
    rawJson: item.annotationsJson ?? null,
    normalizedJson: strict.ok ? serializeAnnotationDoc(strict.ops) : null,
  };
}

function sameAnnotationSnapshot(a: AnnotationSnapshot, b: AnnotationSnapshot): boolean {
  if (a.hasAnnotation !== b.hasAnnotation) return false;
  if (!a.hasAnnotation) return true;
  if (a.normalizedJson !== null && b.normalizedJson !== null) {
    return a.normalizedJson === b.normalizedJson;
  }
  return a.rawJson === b.rawJson;
}

const MIN_SCALE = 0.25;
const MAX_SCALE = 4;

const DRAW_TOOL_GROUPS: Array<
  Array<{ id: DrawTool; label: string; labelEn: string; title: string; titleEn: string }>
> = [
  [
    { id: "rect", label: "矩形", labelEn: "Rectangle", title: "框选重点", titleEn: "Highlight an area" },
    { id: "arrow", label: "箭头", labelEn: "Arrow", title: "指向标注", titleEn: "Point-out annotation" },
    { id: "brush", label: "画笔", labelEn: "Brush", title: "自由手绘", titleEn: "Freehand drawing" },
    { id: "text", label: "文字", labelEn: "Text", title: "添加文字说明", titleEn: "Add a text caption" },
  ],
  [
    { id: "mosaic", label: "马赛克", labelEn: "Mosaic", title: "弱化背景信息", titleEn: "Obscure background details" },
    { id: "redact", label: "遮挡", labelEn: "Redact", title: "不透明实色遮挡敏感信息", titleEn: "Opaque cover for sensitive info" },
    { id: "eraser", label: "橡皮擦", labelEn: "Eraser", title: "仅擦除标注层，不伤原图", titleEn: "Erase annotations only; original stays intact" },
  ],
];

const ANNOTATION_COLOR_LABELS_EN: Record<string, string> = {
  绯红: "Crimson",
  琥珀: "Amber",
  松绿: "Pine green",
  钴蓝: "Cobalt blue",
  墨黑: "Ink black",
  纯白: "Pure white",
};

function toolOptionKind(tool: AnnotationTool): "none" | "stroke" | "text" | "mosaic" | "redact" | "eraser" {
  if (tool === "pan" || tool === "mosaic") return tool === "mosaic" ? "mosaic" : "none";
  if (tool === "text") return "text";
  if (tool === "redact") return "redact";
  if (tool === "eraser") return "eraser";
  return "stroke";
}

const VAULT_PREFIX = "vault:";

function isVaultAttachmentId(id: string): boolean {
  return id.startsWith(VAULT_PREFIX);
}

function stripVaultPrefix(id: string): string {
  return isVaultAttachmentId(id) ? id.slice(VAULT_PREFIX.length) : id;
}

async function fetchAttachmentPreview(
  id: string,
  preferOriginal?: boolean,
): Promise<AttachmentPreview> {
  if (isVaultAttachmentId(id)) {
    const realId = stripVaultPrefix(id);
    const res =
      preferOriginal === undefined
        ? await api.vaultReadAttachmentPreview(realId)
        : await api.vaultReadAttachmentPreview(realId, preferOriginal);
    return {
      mimeType: res.mimeType,
      dataUrl: res.dataUrl,
      relPath: res.originalName,
      version: res.version ?? 1,
      hasAnnotation: Boolean(res.hasAnnotation),
      annotationsJson: res.annotationsJson ?? null,
      ocrExternalBlocked: false,
      hasOcrText: false,
      noteId: null,
      ocrInsertedInNote: false,
    };
  }
  return preferOriginal === undefined
    ? api.readAttachmentPreview(id)
    : api.readAttachmentPreview(id, preferOriginal);
}

export function ImageViewer({ attachmentId }: ImageViewerProps) {
  const [currentId, setCurrentId] = useState(attachmentId);
  const isVault = isVaultAttachmentId(currentId);
  const realAttachmentId = stripVaultPrefix(currentId);
  const [originalKeyTick, setOriginalKeyTick] = useState(0);
  const [preview, setPreview] = useState<AttachmentPreview | null>(null);
  const [originalPreview, setOriginalPreview] = useState<AttachmentPreview | null>(null);
  const [originalReady, setOriginalReady] = useState(false);
  const [annotationLocked, setAnnotationLocked] = useState(false);
  const [lockReason, setLockReason] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [zoomMode, setZoomMode] = useState<ZoomMode>("fit");
  const [scale, setScale] = useState(1);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number } | null>(null);
  const [helpExpanded, setHelpExpanded] = useState<boolean>(() => {
    try {
      return window.localStorage?.getItem("stellajot.imageViewer.helpCollapsed") !== "1";
    } catch {
      return true;
    }
  });
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(
    null,
  );
  const [dragging, setDragging] = useState(false);

  // 常驻工具栏默认选中抓手（仅视图工具）；绘图与橡皮擦直接在双层画布上作画。
  const [tool, setTool] = useState<AnnotationTool>("pan");
  const [color, setColor] = useState<string>("#e11d48");
  const [strokeWidth, setStrokeWidth] = useState<number>(4);
  const [fontSize, setFontSize] = useState<number>(24);
  const [mosaicBlock, setMosaicBlock] = useState<number>(14);
  const [eraserWidth, setEraserWidth] = useState<number>(24);
  const [ops, setOps] = useState<AnnotationOp[]>([]);
  const [redoStack, setRedoStack] = useState<AnnotationOp[]>([]);
  const [savedJson, setSavedJson] = useState<string>(serializeAnnotationDoc([]));
  const [draftOp, setDraftOp] = useState<AnnotationOp | null>(null);
  const [textDraft, setTextDraft] = useState<{ x: number; y: number; value: string } | null>(null);
  const textComposingRef = useRef(false);
  const [spacePressed, setSpacePressed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; showCheckNote?: boolean } | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [restoreConfirmOpen, setRestoreConfirmOpen] = useState(false);

  const sessionTokenRef = useRef(0);
  const loadedSnapshotRef = useRef<AnnotationSnapshot | null>(null);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const baseImageRef = useRef<HTMLImageElement | null>(null);
  const compositeImageRef = useRef<HTMLImageElement | null>(null);
  const drawingRef = useRef(false);
  const textInputRef = useRef<HTMLInputElement | null>(null);

  const editableReady = Boolean(originalPreview && originalReady && !annotationLocked);
  const dirty = useMemo(() => {
    if (annotationLocked || !originalPreview) return false;
    return serializeAnnotationDoc(ops) !== savedJson || Boolean(textDraft?.value.trim());
  }, [annotationLocked, ops, originalPreview, savedJson, textDraft]);

  const toggleHelpExpanded = useCallback(() => {
    setHelpExpanded((prev) => {
      const next = !prev;
      try {
        window.localStorage?.setItem("stellajot.imageViewer.helpCollapsed", next ? "0" : "1");
      } catch {
        // 忽略本地存储不可用
      }
      return next;
    });
  }, []);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const width = Math.max(0, el.clientWidth - 24);
      const height = Math.max(0, el.clientHeight - 24);
      if (width > 0 && height > 0) {
        setStageSize((prev) =>
          prev && prev.width === width && prev.height === height ? prev : { width, height },
        );
      }
    };
    measure();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(measure);
      ro.observe(el);
    }
    window.addEventListener("resize", measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  const fitScale = useMemo(() => {
    if (!natural || !stageSize || natural.width <= 0 || natural.height <= 0) return 1;
    return Math.min(1, stageSize.width / natural.width, stageSize.height / natural.height);
  }, [natural, stageSize]);

  const displayZoomPct = Math.max(1, Math.round((zoomMode === "fit" ? fitScale : scale) * 100));

  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  const resetForAttachment = useCallback((nextId: string) => {
    sessionTokenRef.current += 1;
    loadedSnapshotRef.current = null;
    setCurrentId(nextId);
    setPreview(null);
    setOriginalPreview(null);
    setOriginalReady(false);
    setAnnotationLocked(false);
    setLockReason(null);
    setOps([]);
    setRedoStack([]);
    setSavedJson(serializeAnnotationDoc([]));
    setDraftOp(null);
    setTextDraft(null);
    setTool("pan");
    setNotice(null);
    setPendingAction(null);
    setRestoreConfirmOpen(false);
    setZoomMode("fit");
    setScale(1);
    setOffset({ x: 0, y: 0 });
    setNatural(null);
    baseImageRef.current = null;
    compositeImageRef.current = null;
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
        // 严格隔离：私密预览窗只接受 vault: 附件，普通预览窗只接受普通附件。
        if (isVaultAttachmentId(trimmed) !== isVault) return;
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
  }, [currentId, isVault, resetForAttachment]);

  // 私密加密预览窗：监听 vault:locked，一旦锁定立即清空全部明文图像、画布像素与操作栈并关闭窗口。
  useEffect(() => {
    if (!isVault) return;
    let alive = true;
    const unlisteners: Array<() => void> = [];
    void events
      .onVaultLocked(() => {
        if (!alive) return;
        sessionTokenRef.current += 1;
        loadedSnapshotRef.current = null;
        setPreview(null);
        setOriginalPreview(null);
        setOriginalReady(false);
        setOps([]);
        setRedoStack([]);
        setDraftOp(null);
        setTextDraft(null);
        setPendingAction(null);
        setRestoreConfirmOpen(false);
        setNotice(null);
        baseImageRef.current = null;
        compositeImageRef.current = null;
        const canvas = canvasRef.current;
        if (canvas) {
          const ctx = canvas.getContext("2d");
          ctx?.clearRect(0, 0, canvas.width, canvas.height);
        }
        void closeCurrentSurface();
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
  }, [isVault]);

  // 首帧先展示已保存成图；仅在无标注、或严格解析成功且原图加载完成后，才切换到可编辑双层画布。
  useEffect(() => {
    let alive = true;
    const token = sessionTokenRef.current;
    setLoading(true);
    setError(null);
    setPreview(null);
    setOriginalPreview(null);
    setOriginalReady(false);
    setAnnotationLocked(false);
    setLockReason(null);
    setOps([]);
    setRedoStack([]);
    setSavedJson(serializeAnnotationDoc([]));
    setDraftOp(null);
    setTextDraft(null);
    setZoomMode("fit");
    setScale(1);
    setOffset({ x: 0, y: 0 });
    setNatural(null);
    baseImageRef.current = null;
    compositeImageRef.current = null;
    void (async () => {
      let savedPreview: AttachmentPreview | null = null;
      try {
        const saved = await fetchAttachmentPreview(currentId);
        if (!alive || token !== sessionTokenRef.current) return;
        savedPreview = saved;
        loadedSnapshotRef.current = snapshotFromPreview(saved);
        setPreview(saved);
        if (saved.hasAnnotation) {
          const strict = parseAnnotationDocStrict(saved.annotationsJson);
          if (!strict.ok) {
            // 解析失败：绝不再请求或展示未遮挡原图，锁定只读成图。
            setAnnotationLocked(true);
            setLockReason(strict.reason);
            setLoading(false);
            return;
          }
          const orig = await fetchAttachmentPreview(currentId, true);
          if (!alive || token !== sessionTokenRef.current) return;
          setOriginalPreview(orig);
          setOps(strict.ops);
          setSavedJson(serializeAnnotationDoc(strict.ops));
        } else {
          // 无标注：当前预览即原图，直接作为可编辑底图。
          setOriginalPreview(saved);
          setOps([]);
          setSavedJson(serializeAnnotationDoc([]));
        }
        setLoading(false);
      } catch (err) {
        if (!alive || token !== sessionTokenRef.current) return;
        if (savedPreview) {
          // 已拿到保存成图但原图读取失败：保持只读成图，不暴露任何未遮挡内容。
          setAnnotationLocked(true);
          setLockReason(t("原图暂时无法读取，已锁定为只读成图", "Original image is temporarily unavailable; locked to read-only composite"));
        } else {
          setPreview(null);
        }
        setError(t(`读取原图失败：${errorText(err)}`, `Failed to read original image: ${errorText(err)}`));
        setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [currentId]);

  // 后台 OCR 完成或外部仅更新非标注字段（ocr_raw/ocr_edited/ocr_external_blocked 等）时，
  // 静默同步最新版本号与元数据，避免保存标注时因后台 OCR 推进版本号而误报 VERSION_CONFLICT。
  useEffect(() => {
    if (isVault) return;
    let alive = true;
    const token = sessionTokenRef.current;
    const unlisteners: Array<() => void> = [];
    void events
      .onOcrDone((event) => {
        if (!alive || token !== sessionTokenRef.current || busyRef.current) return;
        if (event.id !== currentId) return;
        void api
          .readAttachmentPreview(currentId)
          .then((latest) => {
            if (!alive || token !== sessionTokenRef.current || busyRef.current) return;
            const baseline = loadedSnapshotRef.current;
            if (!baseline || !sameAnnotationSnapshot(baseline, snapshotFromPreview(latest))) {
              return;
            }
            const syncMeta = (prev: AttachmentPreview | null): AttachmentPreview | null =>
              prev
                ? {
                    ...prev,
                    ...(latest.version !== undefined ? { version: latest.version } : {}),
                    ...(latest.ocrExternalBlocked !== undefined
                      ? { ocrExternalBlocked: latest.ocrExternalBlocked }
                      : {}),
                    ...(latest.hasOcrText !== undefined ? { hasOcrText: latest.hasOcrText } : {}),
                    ...(latest.ocrInsertedInNote !== undefined
                      ? { ocrInsertedInNote: latest.ocrInsertedInNote }
                      : {}),
                    ...(latest.noteId !== undefined ? { noteId: latest.noteId } : {}),
                  }
                : prev;
            setPreview(syncMeta);
            setOriginalPreview(syncMeta);
          })
          .catch(() => undefined);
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
  }, [currentId, isVault]);

  useEffect(() => {
    if (!textDraft) return undefined;
    const focus = () => textInputRef.current?.focus();
    let frame: number | null = null;
    if (typeof window.requestAnimationFrame === "function") {
      frame = window.requestAnimationFrame(focus);
    } else {
      focus();
    }
    return () => {
      if (frame !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(frame);
      }
    };
  }, [textDraft?.x, textDraft?.y, textDraft !== null]);

  const performCloseWindow = useCallback(() => {
    void closeCurrentSurface();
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

  // 离屏重绘（当原图、ops、draftOp 或原图就绪状态变化时刷新）。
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
    if (!editableReady) return;
    redrawCanvas(ops, draftOp);
  }, [editableReady, ops, draftOp, redrawCanvas]);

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

  const cancelTextDraft = useCallback(() => {
    textComposingRef.current = false;
    setTextDraft(null);
  }, []);

  const selectTool = useCallback(
    (next: AnnotationTool) => {
      // 切换工具时提交正在编辑的文字。
      if (textDraft) commitTextDraft();
      setTool(next);
    },
    [commitTextDraft, textDraft],
  );

  const handleUndo = useCallback(() => {
    if (annotationLocked) return;
    setOps((prev) => {
      const last = prev[prev.length - 1];
      if (!last) return prev;
      setRedoStack((r) => [...r, last]);
      return prev.slice(0, -1);
    });
  }, [annotationLocked]);

  const handleRedo = useCallback(() => {
    if (annotationLocked) return;
    setRedoStack((prev) => {
      const last = prev[prev.length - 1];
      if (!last) return prev;
      setOps((o) => [...o, last]);
      return prev.slice(0, -1);
    });
  }, [annotationLocked]);

  // 键盘事件：文字输入期交给输入框；空格临时平移；Ctrl+Z / Ctrl+Y 撤销重做；Esc 逐层退出。
  useEffect(() => {
    const isTextInputTarget = (target: EventTarget | null) =>
      target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;

    const onKeyDown = (event: KeyboardEvent) => {
      if (isTextInputTarget(event.target)) {
        if (event.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") {
          event.preventDefault();
          cancelTextDraft();
        }
        return;
      }
      if (event.isComposing || event.keyCode === 229) return;
      if (event.code === "Space" && editableReady && !event.repeat) {
        event.preventDefault();
        setSpacePressed(true);
        return;
      }
      if (editableReady && (event.ctrlKey || event.metaKey)) {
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
        if (textDraft) {
          cancelTextDraft();
        } else if (pendingAction) {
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
    cancelTextDraft,
    editableReady,
    handleRedo,
    handleUndo,
    pendingAction,
    requestClose,
    resetFit,
    restoreConfirmOpen,
    setActualSize,
    stepZoom,
    textDraft,
  ]);

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const delta = event.deltaY < 0 ? 0.15 : -0.15;
    stepZoom(delta);
  };

  // 抓手态随时可平移；绘图/橡皮擦工具下按住 Space 临时平移。
  const canPanNow = tool === "pan" || spacePressed;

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
    if (!editableReady || annotationLocked || spacePressed || event.button !== 0) return;
    if (tool === "pan") return;
    const pt = toNaturalPoint(event);
    if (!pt) return;
    // 阻止默认焦点转移，避免刚挂载的文字输入框因焦点落到别处而立即失焦。
    event.preventDefault();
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
        : tool === "eraser"
          ? { kind: "eraser", width: eraserWidth, points: [[x, y]] }
          : tool === "rect"
            ? { kind: "rect", color, width: strokeWidth, x, y, w: 0, h: 0 }
            : tool === "arrow"
              ? { kind: "arrow", color, width: strokeWidth, x1: x, y1: y, x2: x, y2: y }
              : tool === "mosaic"
                ? { kind: "mosaic", blockSize: mosaicBlock, x, y, w: 0, h: 0 }
                : {
                    kind: "redact",
                    color: color === "#ffffff" ? "#111827" : color,
                    x,
                    y,
                    w: 0,
                    h: 0,
                  };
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
        case "eraser":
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
        current.kind === "brush" || current.kind === "eraser"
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

  const effectiveOpsWithText = useCallback((): AnnotationOp[] => {
    if (!textDraft?.value.trim()) return ops;
    return [
      ...ops,
      {
        kind: "text" as const,
        color,
        fontSize,
        x: textDraft.x,
        y: textDraft.y,
        text: textDraft.value.trim(),
      },
    ];
  }, [color, fontSize, ops, textDraft]);

  const handleCopyFlattened = useCallback(async () => {
    const token = sessionTokenRef.current;
    setError(null);
    setBusy(true);
    try {
      const effectiveOps = effectiveOpsWithText();
      let pngDataUrl: string;
      if (editableReady && baseImageRef.current && natural) {
        pngDataUrl = exportFlattenedPng(
          baseImageRef.current,
          effectiveOps,
          natural.width,
          natural.height,
        );
      } else if (preview?.dataUrl.startsWith("data:image/png;base64,")) {
        // 只读保护态只复制已保存成图，绝不触碰未遮挡原图。
        pngDataUrl = preview.dataUrl;
      } else if (compositeImageRef.current && natural) {
        pngDataUrl = exportFlattenedPng(compositeImageRef.current, [], natural.width, natural.height);
      } else {
        throw new Error(t("图片尚未加载完成，无法复制", "Image is not ready to copy yet"));
      }
      await api.copyImageToClipboard(pngDataUrl);
      if (token !== sessionTokenRef.current) return;
      setNotice({ text: t("已复制处理后的图片，便签原件未变", "Copied the processed image; the original note is unchanged") });
    } catch (err) {
      if (token !== sessionTokenRef.current) return;
      setError(t(`复制图片失败：${errorText(err)}`, `Failed to copy image: ${errorText(err)}`));
    } finally {
      if (token === sessionTokenRef.current) {
        setBusy(false);
      }
    }
  }, [editableReady, effectiveOpsWithText, natural, preview?.dataUrl]);

  const handleSaveAnnotation = useCallback(async (): Promise<boolean> => {
    if (annotationLocked) {
      setError(t("标注数据异常，已锁定为只读成图，无法保存新标注", "Annotation data is invalid; locked to read-only composite, cannot save new annotations"));
      return false;
    }
    const token = sessionTokenRef.current;
    const baseImage = baseImageRef.current;
    if (!editableReady || !baseImage || !natural) {
      setError(t("原图尚未加载完成，暂时无法保存标注", "Original image is not ready; cannot save annotations yet"));
      return false;
    }
    const effectiveOps = effectiveOpsWithText();
    if (textDraft) {
      setOps(effectiveOps);
      setTextDraft(null);
    }
    const baseVersion = originalPreview?.version ?? preview?.version ?? 1;
    let hadBlockedBefore = Boolean(
      originalPreview?.ocrExternalBlocked ?? preview?.ocrExternalBlocked,
    );
    let insertedInNote = Boolean(originalPreview?.ocrInsertedInNote || preview?.ocrInsertedInNote);
    let hostNoteId = originalPreview?.noteId ?? preview?.noteId ?? null;
    // 橡皮擦只擦标注层；历史遮挡标记仍保留在操作栈中，后端 ocr_external_blocked 只会保持/置位。
    const hasRedaction = opsHaveRedaction(effectiveOps);
    const serialized = serializeAnnotationDoc(effectiveOps);

    setBusy(true);
    setError(null);
    try {
      const pngDataUrl = exportFlattenedPng(baseImage, effectiveOps, natural.width, natural.height);
      const persistAnnotation = async (ver: number) => {
        if (isVault) {
          const res = await api.vaultSaveAttachmentAnnotation(
            realAttachmentId,
            ver,
            pngDataUrl,
            serialized,
          );
          return {
            version: res.version ?? ver + 1,
            ocrExternalBlocked: false,
            noteId: null as string | null,
          };
        }
        const res = await api.saveAttachmentAnnotation(
          newOperationId(),
          currentId,
          ver,
          pngDataUrl,
          serialized,
          hasRedaction,
        );
        return {
          version: res.version,
          ocrExternalBlocked: Boolean(res.ocrExternalBlocked),
          noteId: res.noteId ?? null,
        };
      };
      let updated;
      try {
        updated = await persistAnnotation(baseVersion);
      } catch (saveErr) {
        if (!isIpcCode(saveErr, "VERSION_CONFLICT")) throw saveErr;
        // 常见场景：后台 OCR 刚写完或草稿/OCR 修订推进了附件版本号，但标注内容本身并未被其他窗口改动。
        // 拉取最新预览核验标注快照一致后自动用最新版本重试一次；若标注本身确已变更则保留冲突报错。
        const latest = await fetchAttachmentPreview(currentId).catch(() => null);
        if (token !== sessionTokenRef.current) return false;
        const baseline = loadedSnapshotRef.current;
        if (
          !latest ||
          !baseline ||
          latest.version === undefined ||
          latest.version === baseVersion ||
          !sameAnnotationSnapshot(baseline, snapshotFromPreview(latest))
        ) {
          throw saveErr;
        }
        hadBlockedBefore = Boolean(latest.ocrExternalBlocked);
        insertedInNote = Boolean(latest.ocrInsertedInNote);
        hostNoteId = latest.noteId ?? hostNoteId;
        updated = await persistAnnotation(latest.version);
      }
      if (token !== sessionTokenRef.current) return false;
      const refreshed = await fetchAttachmentPreview(currentId).catch(() => null);
      if (token !== sessionTokenRef.current) return false;
      loadedSnapshotRef.current = {
        hasAnnotation: true,
        rawJson: serialized,
        normalizedJson: serialized,
      };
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
                noteId: updated.noteId,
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
              ...(refreshed?.ocrInsertedInNote !== undefined
                ? { ocrInsertedInNote: refreshed.ocrInsertedInNote }
                : {}),
              noteId: refreshed?.noteId ?? updated.noteId ?? prev.noteId,
            }
          : prev,
      );
      setSavedJson(serialized);
      const firstRedaction = !isVault && hasRedaction && !hadBlockedBefore;
      const showCheckNote = Boolean(
        !isVault &&
          hasRedaction &&
          (refreshed?.ocrInsertedInNote ?? insertedInNote) &&
          (refreshed?.noteId ?? updated.noteId ?? hostNoteId),
      );
      setNotice({
        text: isVault
          ? t("加密标注已保存，加密原图已安全保留", "Encrypted annotations saved; the encrypted original is safely preserved")
          : firstRedaction
            ? t("本机保留原图和识别文字。此附件的识别内容不再提供给外部助手", "The original image and recognized text stay on this device. This attachment's recognized content will no longer be provided to external assistants")
            : t("标注已保存，原图已安全保留", "Annotations saved; the original image is safely preserved"),
        showCheckNote,
      });
      return true;
    } catch (err) {
      if (token !== sessionTokenRef.current) return false;
      setError(t(`保存标注失败：${errorText(err)}`, `Failed to save annotations: ${errorText(err)}`));
      return false;
    } finally {
      if (token === sessionTokenRef.current) {
        setBusy(false);
      }
    }
  }, [
    annotationLocked,
    currentId,
    editableReady,
    effectiveOpsWithText,
    isVault,
    natural,
    originalPreview,
    preview,
    realAttachmentId,
    textDraft,
  ]);

  const handleRestoreOriginal = useCallback(async () => {
    const token = sessionTokenRef.current;
    const baseVersion = originalPreview?.version ?? preview?.version ?? 1;
    setBusy(true);
    setError(null);
    try {
      const clearAnnotation = async (ver: number) => {
        if (isVault) {
          const res = await api.vaultClearAttachmentAnnotation(realAttachmentId, ver);
          return { version: res.version ?? ver + 1, ocrExternalBlocked: false };
        }
        const res = await api.clearAttachmentAnnotation(newOperationId(), currentId, ver);
        return { version: res.version, ocrExternalBlocked: Boolean(res.ocrExternalBlocked) };
      };
      let updated;
      try {
        updated = await clearAnnotation(baseVersion);
      } catch (clearErr) {
        if (!isIpcCode(clearErr, "VERSION_CONFLICT")) throw clearErr;
        const latest = await fetchAttachmentPreview(currentId).catch(() => null);
        if (token !== sessionTokenRef.current) return;
        const baseline = loadedSnapshotRef.current;
        if (
          !latest ||
          !baseline ||
          latest.version === undefined ||
          latest.version === baseVersion ||
          !sameAnnotationSnapshot(baseline, snapshotFromPreview(latest))
        ) {
          throw clearErr;
        }
        updated = await clearAnnotation(latest.version);
      }
      if (token !== sessionTokenRef.current) return;
      const refreshed = await fetchAttachmentPreview(currentId);
      if (token !== sessionTokenRef.current) return;
      loadedSnapshotRef.current = snapshotFromPreview(refreshed);
      setPreview(refreshed);
      setOriginalPreview({ ...refreshed, version: updated.version });
      setOriginalReady(false);
      setAnnotationLocked(false);
      setLockReason(null);
      setOps([]);
      setRedoStack([]);
      setSavedJson(serializeAnnotationDoc([]));
      setTextDraft(null);
      setDraftOp(null);
      setTool("pan");
      baseImageRef.current = null;
      compositeImageRef.current = null;
      setRestoreConfirmOpen(false);
      setOriginalKeyTick((tick) => tick + 1);
      setNotice({
        text: isVault
          ? t("已还原为加密原图", "Restored to the encrypted original")
          : updated.ocrExternalBlocked
            ? t("已还原为原图（OCR 外发限制仍独立保留）", "Restored to the original image (OCR external-sharing restriction still applies)")
            : t("已还原为原图", "Restored to the original image"),
      });
    } catch (err) {
      if (token !== sessionTokenRef.current) return;
      setError(t(`还原原图失败：${errorText(err)}`, `Failed to restore original image: ${errorText(err)}`));
    } finally {
      if (token === sessionTokenRef.current) {
        setBusy(false);
      }
    }
  }, [currentId, isVault, originalPreview?.version, preview?.version, realAttachmentId]);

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
    if (textDraft) return;
    if (zoomMode === "fit") {
      setActualSize();
    } else {
      resetFit();
    }
  };

  const viewTransformStyle: CSSProperties | undefined =
    zoomMode === "custom" || offset.x !== 0 || offset.y !== 0
      ? {
          transform: `translate(${offset.x}px, ${offset.y}px) scale(${
            zoomMode === "custom" ? scale : 1
          })`,
        }
      : undefined;

  const fileLabel = preview?.relPath.split("/").pop() ?? t("截图原图", "Original screenshot");
  const hasSavedAnnotation = Boolean(preview?.hasAnnotation || originalPreview?.hasAnnotation);
  const noteIdForCheck = originalPreview?.noteId ?? preview?.noteId ?? null;
  const optionKind = toolOptionKind(annotationLocked ? "pan" : tool);
  const showImage = Boolean(preview) && (!editableReady || annotationLocked);

  return (
    <div className="img-viewer-window" role="dialog" aria-label={t("截图原图预览窗口", "Original screenshot preview window")}>
      <header className="img-viewer-bar" data-tauri-drag-region>
        <div className="img-viewer-title" data-tauri-drag-region>
          <strong>{fileLabel}</strong>
          {isVault ? <span className="img-viewer-badge">{t("加密原图", "Encrypted original")}</span> : null}
          {natural ? (
            <span className="img-viewer-dim">
              {natural.width} × {natural.height}
            </span>
          ) : null}
          {preview?.ocrExternalBlocked ? (
            <span className="img-viewer-badge">{t("已限制外发 OCR", "External OCR restricted")}</span>
          ) : null}
        </div>
        <div className="img-viewer-actions">
          {hasSavedAnnotation ? (
            <button
              type="button"
              className="btn tiny"
              disabled={busy}
              onClick={() => setRestoreConfirmOpen(true)}
            >
              {t("还原原图", "Restore original")}
            </button>
          ) : null}
          <button
            type="button"
            className="btn tiny"
            aria-label={t("缩小", "Zoom out")}
            title={t("缩小（-）", "Zoom out (-)")}
            onClick={() => stepZoom(-0.25)}
          >
            −
          </button>
          <span className="img-viewer-scale" aria-live="polite">
            {displayZoomPct}%
          </span>
          <button
            type="button"
            className="btn tiny"
            aria-label={t("放大", "Zoom in")}
            title={t("放大（+）", "Zoom in (+)")}
            onClick={() => stepZoom(0.25)}
          >
            +
          </button>
          <button
            type="button"
            className={`btn tiny ${zoomMode === "fit" ? "primary" : ""}`}
            aria-pressed={zoomMode === "fit"}
            title={t("适应窗口（0）", "Fit to window (0)")}
            onClick={resetFit}
          >
            {t("适应", "Fit")}
          </button>
          <button
            type="button"
            className={`btn tiny ${zoomMode === "custom" && Math.round(scale * 100) === 100 ? "primary" : ""}`}
            aria-pressed={zoomMode === "custom" && Math.round(scale * 100) === 100}
            title={t("原始尺寸（1）", "Actual size (1)")}
            onClick={setActualSize}
          >
            1:1
          </button>
          <button
            type="button"
            className="img-viewer-close"
            aria-label={t("关闭原图预览", "Close original preview")}
            title={t("关闭（Esc）", "Close (Esc)")}
            onClick={requestClose}
          >
            ×
          </button>
        </div>
      </header>

      {annotationLocked ? (
        <div className="img-viewer-lock-banner" role="alert">
          <strong>{t("标注数据异常，为保护遮挡内容已锁定为只读成图", "Annotation data is invalid; locked to a read-only composite to protect redacted content")}</strong>
          {lockReason ? <span className="img-viewer-lock-reason">{t(`（${lockReason}）`, `(${lockReason})`)}</span> : null}
          <div className="img-viewer-lock-actions">
            <button
              type="button"
              className="btn tiny"
              disabled={busy}
              onClick={() => void handleCopyFlattened()}
            >
              {t("复制成图", "Copy composite")}
            </button>
            <button
              type="button"
              className="btn tiny danger"
              disabled={busy}
              onClick={() => setRestoreConfirmOpen(true)}
            >
              {t("还原原图", "Restore original")}
            </button>
          </div>
        </div>
      ) : null}

      <div
        ref={stageRef}
        className={`img-viewer-stage ${canPanNow ? "is-pannable" : ""} ${
          dragging ? "is-dragging" : ""
        } ${editableReady && tool !== "pan" && !spacePressed && !annotationLocked ? "is-annotating" : ""}`}
        onWheel={handleWheel}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={stopDrag}
        onMouseLeave={stopDrag}
      >
        {loading ? <p className="muted">{t("正在加载原图…", "Loading original image…")}</p> : null}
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
                {t("核对正文", "Check note text")}
              </button>
            ) : null}
          </div>
        ) : null}

        {showImage && preview ? (
          <img
            src={preview.dataUrl}
            alt={fileLabel}
            draggable={false}
            className={zoomMode === "fit" ? "img-viewer-img is-fit" : "img-viewer-img is-custom"}
            style={viewTransformStyle}
            onLoad={(event) => {
              const img = event.currentTarget;
              compositeImageRef.current = img;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setNatural({ width: img.naturalWidth, height: img.naturalHeight });
              }
            }}
            onDoubleClick={handleDoubleClickImage}
          />
        ) : null}

        {!annotationLocked && originalPreview ? (
          <div
            className={`img-annotator-wrap ${editableReady ? "" : "is-waiting-source"}`}
            style={viewTransformStyle}
          >
            <img
              key={`original-${currentId}-${originalKeyTick}`}
              src={originalPreview.dataUrl}
              alt={t(`${fileLabel} 原图底图`, `${fileLabel} original base image`)}
              className="img-annotator-hidden-source"
              onLoad={(event) => {
                const img = event.currentTarget;
                baseImageRef.current = img;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setNatural({ width: img.naturalWidth, height: img.naturalHeight });
                }
                setOriginalReady(true);
              }}
            />
            {originalReady ? (
              <canvas
                ref={canvasRef}
                aria-label={t("截图标注画布", "Screenshot annotation canvas")}
                className={
                  zoomMode === "fit" ? "img-viewer-canvas is-fit" : "img-viewer-canvas is-custom"
                }
                onPointerDown={handleCanvasPointerDown}
                onPointerMove={handleCanvasPointerMove}
                onPointerUp={finishStroke}
                onPointerCancel={finishStroke}
                onDoubleClick={handleDoubleClickImage}
              />
            ) : null}
            {originalReady && textDraft && natural ? (
              <div
                className="img-annotator-text-pop"
                style={{
                  left: `${(textDraft.x / natural.width) * 100}%`,
                  top: `${(textDraft.y / natural.height) * 100}%`,
                }}
              >
                <input
                  ref={textInputRef}
                  type="text"
                  aria-label={t("标注文字内容", "Annotation text")}
                  placeholder={t("输入标注文字，回车确认", "Enter annotation text, press Enter to confirm")}
                  value={textDraft.value}
                  style={{ color, fontSize: `${fontSize}px` }}
                  onChange={(event) =>
                    setTextDraft((prev) =>
                      prev ? { ...prev, value: event.target.value } : prev,
                    )
                  }
                  onCompositionStart={() => {
                    textComposingRef.current = true;
                  }}
                  onCompositionEnd={() => {
                    textComposingRef.current = false;
                  }}
                  onKeyDown={(event) => {
                    if (
                      event.nativeEvent.isComposing ||
                      textComposingRef.current ||
                      event.keyCode === 229 ||
                      event.key === "Process"
                    ) {
                      return;
                    }
                    if (event.key === "Enter") {
                      event.preventDefault();
                      event.stopPropagation();
                      commitTextDraft();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      cancelTextDraft();
                    }
                  }}
                />
                <button
                  type="button"
                  className="img-annotator-text-confirm"
                  aria-label={t("确认文字", "Confirm text")}
                  title={t("确认文字（Enter）", "Confirm text (Enter)")}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={commitTextDraft}
                >
                  ✓
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <section
        className={`img-annotator-toolbar ${annotationLocked ? "is-locked" : ""}`}
        aria-label={t("标注工具栏", "Annotation toolbar")}
        aria-disabled={annotationLocked || undefined}
      >
        <div className="img-annotator-tools" role="group" aria-label={t("绘图工具", "Drawing tools")}>
          <button
            type="button"
            className={`btn tiny ${tool === "pan" ? "primary" : ""}`}
            aria-pressed={tool === "pan"}
            disabled={annotationLocked}
            title={t("抓手：拖动平移，滚轮缩放，双击切换适应 / 1:1", "Hand: drag to pan, scroll to zoom, double-click to toggle Fit / 1:1")}
            onClick={() => selectTool("pan")}
          >
            {t("抓手", "Hand")}
          </button>
          <span className="img-annotator-sep" aria-hidden="true" />
          {DRAW_TOOL_GROUPS[0]!.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`btn tiny ${tool === item.id ? "primary" : ""}`}
              aria-pressed={tool === item.id}
              disabled={annotationLocked || busy}
              title={t(item.title, item.titleEn)}
              onClick={() => selectTool(item.id)}
            >
              {t(item.label, item.labelEn)}
            </button>
          ))}
          <span className="img-annotator-sep" aria-hidden="true" />
          {DRAW_TOOL_GROUPS[1]!.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`btn tiny ${tool === item.id ? "primary" : ""}`}
              aria-pressed={tool === item.id}
              disabled={annotationLocked || busy}
              title={t(item.title, item.titleEn)}
              onClick={() => selectTool(item.id)}
            >
              {t(item.label, item.labelEn)}
            </button>
          ))}
        </div>

        {optionKind !== "none" ? (
          <div className="img-annotator-options">
            {optionKind === "stroke" || optionKind === "text" || optionKind === "redact" ? (
              <div className="img-annotator-colors" role="group" aria-label={t("标注颜色", "Annotation color")}>
                {ANNOTATION_COLORS.map((swatch) => (
                  <button
                    key={swatch.id}
                    type="button"
                    aria-label={t(
                      `颜色 ${swatch.label}`,
                      `Color ${ANNOTATION_COLOR_LABELS_EN[swatch.label] ?? swatch.label}`,
                    )}
                    aria-pressed={color === swatch.id}
                    className={`img-color-dot ${color === swatch.id ? "is-active" : ""}`}
                    style={{ backgroundColor: swatch.id }}
                    onClick={() => setColor(swatch.id)}
                  />
                ))}
              </div>
            ) : null}
            {optionKind === "mosaic" ? (
              <label className="img-annotator-size">
                <span>{t("块度", "Block size")}</span>
                <input
                  type="range"
                  min={8}
                  max={32}
                  step={2}
                  aria-label={t("马赛克块度", "Mosaic block size")}
                  value={mosaicBlock}
                  onChange={(event) => setMosaicBlock(Number(event.target.value))}
                />
              </label>
            ) : null}
            {optionKind === "stroke" ? (
              <label className="img-annotator-size">
                <span>{t("线宽", "Stroke width")}</span>
                <input
                  type="range"
                  min={2}
                  max={14}
                  step={1}
                  aria-label={t("线宽", "Stroke width")}
                  value={strokeWidth}
                  onChange={(event) => setStrokeWidth(Number(event.target.value))}
                />
              </label>
            ) : null}
            {optionKind === "text" ? (
              <label className="img-annotator-size">
                <span>{t("字号", "Font size")}</span>
                <input
                  type="range"
                  min={14}
                  max={48}
                  step={2}
                  aria-label={t("字号", "Font size")}
                  value={fontSize}
                  onChange={(event) => setFontSize(Number(event.target.value))}
                />
              </label>
            ) : null}
            {optionKind === "eraser" ? (
              <label className="img-annotator-size">
                <span>{t("擦除半径", "Eraser radius")}</span>
                <input
                  type="range"
                  min={8}
                  max={48}
                  step={2}
                  aria-label={t("擦除半径", "Eraser radius")}
                  value={eraserWidth}
                  onChange={(event) => setEraserWidth(Number(event.target.value))}
                />
              </label>
            ) : null}
          </div>
        ) : null}

        <div className="img-annotator-ops">
          <span className="img-annotator-sep" aria-hidden="true" />
          <button
            type="button"
            className="btn tiny"
            disabled={ops.length === 0 || busy || annotationLocked}
            title={t("撤销（Ctrl+Z）", "Undo (Ctrl+Z)")}
            onClick={handleUndo}
          >
            {t("撤销", "Undo")}
          </button>
          <button
            type="button"
            className="btn tiny"
            disabled={redoStack.length === 0 || busy || annotationLocked}
            title={t("重做（Ctrl+Y）", "Redo (Ctrl+Y)")}
            onClick={handleRedo}
          >
            {t("重做", "Redo")}
          </button>
          <span className="img-annotator-sep" aria-hidden="true" />
          <button
            type="button"
            className="btn tiny"
            disabled={busy || !preview}
            onClick={() => void handleCopyFlattened()}
          >
            {t("复制图片", "Copy image")}
          </button>
          <button
            type="button"
            className="btn tiny primary"
            disabled={busy || !editableReady || annotationLocked}
            onClick={() => void handleSaveAnnotation()}
          >
            {t("保存标注", "Save annotations")}
          </button>
        </div>
      </section>

      <footer className={`img-viewer-foot ${helpExpanded ? "is-expanded" : "is-compact"}`}>
        {helpExpanded ? (
          <span className="img-viewer-foot-text">
            {annotationLocked
              ? t("标注数据异常，只读保护中 · 滚轮缩放 · 双击切换适应 / 1:1 · Esc 关闭", "Annotation data invalid; read-only protection · Scroll to zoom · Double-click to toggle Fit / 1:1 · Esc to close")
              : t("抓手拖动平移 · 滚轮缩放 · 双击切换适应 / 1:1 · 按住空格临时平移 · Ctrl+Z 撤销 / Ctrl+Y 重做", "Hand: drag to pan · Scroll to zoom · Double-click to toggle Fit / 1:1 · Hold Space to pan · Ctrl+Z undo / Ctrl+Y redo")}
          </span>
        ) : (
          <span className="img-viewer-foot-text muted">{t("操作说明已收起", "Help collapsed")}</span>
        )}
        <button
          type="button"
          className="img-viewer-help-btn"
          aria-expanded={helpExpanded}
          aria-label={helpExpanded ? t("收起操作说明", "Collapse help") : t("查看操作说明", "Show help")}
          title={helpExpanded ? t("收起操作说明", "Collapse help") : t("查看操作说明", "Show help")}
          onClick={toggleHelpExpanded}
        >
          {helpExpanded ? t("收起", "Collapse") : "?"}
        </button>
      </footer>

      {pendingAction ? (
        <div className="modal-backdrop" role="presentation">
          <div className="modal img-viewer-confirm" role="alertdialog" aria-label={t("未保存标注确认", "Unsaved annotations confirmation")}>
            <h3>{t("有未保存的标注", "You have unsaved annotations")}</h3>
            <p>
              {pendingAction.kind === "switch"
                ? t("切换到另一张截图前，是否先保存当前标注？", "Save the current annotations before switching to another screenshot?")
                : t("关闭预览窗口前，是否先保存当前标注？", "Save the current annotations before closing the preview window?")}
            </p>
            <div className="button-row">
              <button
                type="button"
                className="btn tiny primary"
                disabled={busy}
                onClick={() => void resolvePendingAction("save")}
              >
                {t("保存后继续", "Save and continue")}
              </button>
              <button
                type="button"
                className="btn tiny danger"
                disabled={busy}
                onClick={() => void resolvePendingAction("discard")}
              >
                {t("放弃修改", "Discard changes")}
              </button>
              <button
                type="button"
                className="btn tiny"
                disabled={busy}
                onClick={() => void resolvePendingAction("cancel")}
              >
                {t("继续编辑", "Keep editing")}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {restoreConfirmOpen ? (
        <div className="modal-backdrop" role="presentation">
          <div className="modal img-viewer-confirm" role="alertdialog" aria-label={t("确认还原原图", "Confirm restoring original image")}>
            <h3>{t("还原原图", "Restore original image")}</h3>
            <p>
              {annotationLocked
                ? t("标注数据异常已锁定为只读成图。还原原图将解除遮挡保护并切回未遮挡的原始图片，确定继续吗？此操作仍会独立保留已生效的 OCR 外发限制。", "Annotation data is invalid and locked to a read-only composite. Restoring the original will remove redaction protection and switch back to the unredacted original image. Continue? Any active OCR external-sharing restriction will still remain in effect.")
                : t("确定切回未标注的原图吗？今后普通图片导出将使用原图；此操作可撤销，已生效的 OCR 外发限制会独立保留。", "Switch back to the unannotated original image? Future regular image exports will use the original. This can be undone; any active OCR external-sharing restriction will still remain in effect.")}
            </p>
            <div className="button-row">
              <button
                type="button"
                className="btn tiny danger"
                disabled={busy}
                onClick={() => void handleRestoreOriginal()}
              >
                {t("确认还原", "Restore")}
              </button>
              <button
                type="button"
                className="btn tiny"
                disabled={busy}
                onClick={() => setRestoreConfirmOpen(false)}
              >
                {t("取消", "Cancel")}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default ImageViewer;
