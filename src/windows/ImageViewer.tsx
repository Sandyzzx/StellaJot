import { getCurrentWindow } from "@tauri-apps/api/window";
import { useCallback, useEffect, useRef, useState, type MouseEvent, type WheelEvent } from "react";
import { api, events } from "../ipc/client";
import type { AttachmentPreview } from "../ipc/types";
import { errorText } from "../lib/errors";

export interface ImageViewerProps {
  attachmentId: string;
}

type ZoomMode = "fit" | "custom";

const MIN_SCALE = 0.25;
const MAX_SCALE = 4;

export function ImageViewer({ attachmentId }: ImageViewerProps) {
  const [currentId, setCurrentId] = useState(attachmentId);
  const [preview, setPreview] = useState<AttachmentPreview | null>(null);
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

  useEffect(() => {
    setCurrentId(attachmentId);
  }, [attachmentId]);

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | null = null;
    void events
      .onImagePreviewOpen((nextId) => {
        if (alive && typeof nextId === "string" && nextId.trim()) {
          setCurrentId(nextId.trim());
        }
      })
      .then((fn) => {
        if (alive) unlisten = fn;
        else fn();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setZoomMode("fit");
    setScale(1);
    setOffset({ x: 0, y: 0 });
    setNatural(null);
    void api
      .readAttachmentPreview(currentId)
      .then((data) => {
        if (!alive) return;
        setPreview(data);
        setLoading(false);
      })
      .catch((err) => {
        if (!alive) return;
        setPreview(null);
        setError(`读取原图失败：${errorText(err)}`);
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [currentId]);

  const closeWindow = useCallback(() => {
    try {
      void getCurrentWindow().destroy();
    } catch {
      window.close();
    }
  }, []);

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

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeWindow();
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
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeWindow, resetFit, setActualSize, stepZoom]);

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const delta = event.deltaY < 0 ? 0.15 : -0.15;
    stepZoom(delta);
  };

  const handleMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if (zoomMode !== "custom" || event.button !== 0) return;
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

  const handleDoubleClickImage = () => {
    if (zoomMode === "fit") {
      setActualSize();
    } else {
      resetFit();
    }
  };

  const fileLabel = preview?.relPath.split("/").pop() ?? "截图原图";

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
        </div>
        <div className="img-viewer-actions">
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
            onClick={closeWindow}
          >
            ×
          </button>
        </div>
      </header>

      <div
        className={`img-viewer-stage ${zoomMode === "custom" ? "is-pannable" : ""} ${dragging ? "is-dragging" : ""}`}
        onWheel={handleWheel}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={stopDrag}
        onMouseLeave={stopDrag}
      >
        {loading ? <p className="muted">正在加载原图…</p> : null}
        {error ? (
          <p className="inline-error" role="alert">
            {error}
          </p>
        ) : null}
        {preview ? (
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
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setNatural({ width: img.naturalWidth, height: img.naturalHeight });
              }
            }}
            onDoubleClick={handleDoubleClickImage}
          />
        ) : null}
      </div>

      <footer className="img-viewer-foot">
        <span>滚轮缩放 · 双击切换适应 / 1:1 · Esc 关闭</span>
      </footer>
    </div>
  );
}

export default ImageViewer;
