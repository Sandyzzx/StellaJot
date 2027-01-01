import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { t } from "../lib/i18n";

export interface DropTarget {
  id: string;
  position: "before" | "after";
}

export interface UsePointerReorderOptions<T> {
  items: T[];
  getId: (item: T) => string;
  disabled?: boolean;
  onCommit: (orderedIds: string[]) => void | Promise<void>;
}

const DRAG_THRESHOLD_PX = 6;
const EDGE_SCROLL_ZONE_PX = 42;
const EDGE_SCROLL_STEP_PX = 12;

function findScrollParent(node: HTMLElement | null): HTMLElement | null {
  let cur = node?.parentElement ?? null;
  while (cur) {
    const style = window.getComputedStyle(cur);
    if (/(auto|scroll)/.test(style.overflowY) && cur.scrollHeight > cur.clientHeight) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

/**
 * 纯 Pointer Events 拖拽重排 Hook：
 * - 避开原生 HTML5 Drag-and-Drop，与外部图片文件拖拽上传 100% 零冲突；
 * - 拖拽位移达到 6px 后激活，实时计算 2px 紫色插入线并在边缘自动滚屏；
 * - 按 Esc 随时取消；手柄聚焦时支持 Alt+↑/↓ 或 ↑/↓ 键盘微调排序。
 */
export function usePointerReorder<T>({
  items,
  getId,
  disabled = false,
  onCommit,
}: UsePointerReorderOptions<T>) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const getIdRef = useRef(getId);
  getIdRef.current = getId;
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  const elementMapRef = useRef(new Map<string, HTMLElement>());
  const activeDragRef = useRef<{
    id: string;
    pointerId: number;
    startX: number;
    startY: number;
    started: boolean;
    scrollParent: HTMLElement | null;
    target: DropTarget | null;
  } | null>(null);

  const registerItemRef = useCallback((id: string) => {
    return (el: HTMLElement | null) => {
      if (el) elementMapRef.current.set(id, el);
      else elementMapRef.current.delete(id);
    };
  }, []);

  const clearDragState = useCallback(() => {
    activeDragRef.current = null;
    setDraggingId(null);
    setDropTarget(null);
    if (typeof document !== "undefined") {
      document.body.classList.remove("is-pointer-reordering");
    }
  }, []);

  const computeDropTarget = useCallback((sourceId: string, clientY: number): DropTarget | null => {
    const orderedIds = itemsRef.current.map((item) => getIdRef.current(item));
    const candidates: Array<{ id: string; top: number; bottom: number; mid: number }> = [];
    for (const id of orderedIds) {
      if (id === sourceId) continue;
      const el = elementMapRef.current.get(id);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0) continue;
      candidates.push({
        id,
        top: rect.top,
        bottom: rect.bottom,
        mid: rect.top + rect.height / 2,
      });
    }
    if (candidates.length === 0) return null;
    for (const cand of candidates) {
      if (clientY < cand.mid) {
        return { id: cand.id, position: "before" };
      }
    }
    const last = candidates[candidates.length - 1];
    return last ? { id: last.id, position: "after" } : null;
  }, []);

  const commitReorder = useCallback((sourceId: string, target: DropTarget) => {
    const orderedIds = itemsRef.current.map((item) => getIdRef.current(item));
    const fromIndex = orderedIds.indexOf(sourceId);
    if (fromIndex < 0) return;
    const withoutSource = orderedIds.filter((id) => id !== sourceId);
    const targetIdx = withoutSource.indexOf(target.id);
    if (targetIdx < 0) return;
    const insertAt = target.position === "before" ? targetIdx : targetIdx + 1;
    const next = [
      ...withoutSource.slice(0, insertAt),
      sourceId,
      ...withoutSource.slice(insertAt),
    ];
    const unchanged = next.every((id, idx) => id === orderedIds[idx]);
    if (!unchanged) {
      void onCommitRef.current(next);
    }
  }, []);

  const moveByStep = useCallback((id: string, delta: -1 | 1) => {
    if (disabledRef.current) return;
    const orderedIds = itemsRef.current.map((item) => getIdRef.current(item));
    const idx = orderedIds.indexOf(id);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= orderedIds.length) return;
    const next = [...orderedIds];
    const [moved] = next.splice(idx, 1);
    if (moved === undefined) return;
    next.splice(targetIdx, 0, moved);
    void onCommitRef.current(next);
  }, []);

  useEffect(() => {
    const onPointerMove = (event: globalThis.PointerEvent) => {
      const drag = activeDragRef.current;
      if (!drag || event.pointerId !== drag.pointerId) return;
      if (!drag.started) {
        const dx = event.clientX - drag.startX;
        const dy = event.clientY - drag.startY;
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
        drag.started = true;
        setDraggingId(drag.id);
        document.body.classList.add("is-pointer-reordering");
      }
      event.preventDefault();
      if (drag.scrollParent) {
        const rect = drag.scrollParent.getBoundingClientRect();
        if (event.clientY < rect.top + EDGE_SCROLL_ZONE_PX) {
          drag.scrollParent.scrollTop -= EDGE_SCROLL_STEP_PX;
        } else if (event.clientY > rect.bottom - EDGE_SCROLL_ZONE_PX) {
          drag.scrollParent.scrollTop += EDGE_SCROLL_STEP_PX;
        }
      }
      const nextTarget = computeDropTarget(drag.id, event.clientY);
      drag.target = nextTarget;
      setDropTarget((prev) => {
        if (prev?.id === nextTarget?.id && prev?.position === nextTarget?.position) {
          return prev;
        }
        return nextTarget;
      });
    };

    const onPointerUp = (event: globalThis.PointerEvent) => {
      const drag = activeDragRef.current;
      if (!drag || event.pointerId !== drag.pointerId) return;
      const wasStarted = drag.started;
      const sourceId = drag.id;
      const target = drag.target;
      clearDragState();
      if (wasStarted && target) {
        commitReorder(sourceId, target);
      }
    };

    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && activeDragRef.current) {
        event.preventDefault();
        clearDragState();
      }
    };

    window.addEventListener("pointermove", onPointerMove, { passive: false });
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      window.removeEventListener("keydown", onKeyDown, true);
      document.body.classList.remove("is-pointer-reordering");
    };
  }, [clearDragState, commitReorder, computeDropTarget]);

  const getHandleProps = useCallback(
    (id: string, label: string) => ({
      role: "button" as const,
      tabIndex: disabled ? -1 : 0,
      "aria-label": t(`拖动排序 ${label}`, `Drag to reorder ${label}`),
      title: t(
        "拖动排序（或聚焦后按 ↑ / ↓ 调整顺序）",
        "Drag to reorder (or focus and press ↑ / ↓ to move)",
      ),
      onClick: (event: React.MouseEvent) => {
        event.stopPropagation();
      },
      onPointerDown: (event: PointerEvent<HTMLElement>) => {
        if (disabled || event.button !== 0 || itemsRef.current.length < 2) return;
        event.stopPropagation();
        const el = elementMapRef.current.get(id) ?? event.currentTarget;
        activeDragRef.current = {
          id,
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          started: false,
          scrollParent: findScrollParent(el),
          target: null,
        };
      },
      onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
        if (disabled) return;
        if (event.key === "ArrowUp") {
          event.preventDefault();
          event.stopPropagation();
          moveByStep(id, -1);
        } else if (event.key === "ArrowDown") {
          event.preventDefault();
          event.stopPropagation();
          moveByStep(id, 1);
        }
      },
    }),
    [disabled, moveByStep],
  );

  return {
    draggingId,
    dropTarget,
    isDragging: draggingId !== null,
    registerItemRef,
    getHandleProps,
    moveByStep,
  };
}
