import {
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

export const TOOLTIP_HOVER_DELAY_MS = 400;
const VIEWPORT_PADDING = 4;
const TOOLTIP_GAP = 6;

export interface TooltipAnchor {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface TooltipSize {
  width: number;
  height: number;
}

export interface TooltipViewport {
  width: number;
  height: number;
}

export interface TooltipPosition {
  left: number;
  top: number;
  placement: "top" | "bottom";
}

/**
 * 计算单条浮层提示的位置：优先放在目标上方；贴边时水平夹回视口，上方放不下则转下方，
 * 仍放不下时在视口内夹紧，保证不盖住触发按钮，也不会被 96 高的浮窗裁掉。
 */
export function computeTooltipPosition(
  anchor: TooltipAnchor,
  tip: TooltipSize,
  viewport: TooltipViewport,
): TooltipPosition {
  const vw = Math.max(viewport.width, 1);
  const vh = Math.max(viewport.height, 1);
  const width = Math.max(tip.width, 0);
  const height = Math.max(tip.height, 0);
  const maxLeft = Math.max(VIEWPORT_PADDING, vw - VIEWPORT_PADDING - width);
  let left = anchor.left + anchor.width / 2 - width / 2;
  left = Math.min(Math.max(left, VIEWPORT_PADDING), maxLeft);

  const maxTop = Math.max(VIEWPORT_PADDING, vh - VIEWPORT_PADDING - height);
  const above = anchor.top - TOOLTIP_GAP - height;
  const below = anchor.bottom + TOOLTIP_GAP;
  let placement: "top" | "bottom" = "top";
  let top: number;
  if (above >= VIEWPORT_PADDING) {
    top = Math.min(above, maxTop);
  } else if (below + height <= vh - VIEWPORT_PADDING) {
    placement = "bottom";
    top = below;
  } else {
    const spaceAbove = anchor.top - VIEWPORT_PADDING;
    const spaceBelow = vh - VIEWPORT_PADDING - anchor.bottom;
    placement = spaceAbove >= spaceBelow ? "top" : "bottom";
    top = placement === "top" ? above : below;
    top = Math.min(Math.max(top, VIEWPORT_PADDING), maxTop);
  }
  return { left, top, placement };
}

let activeTooltipHide: (() => void) | null = null;

/** 收起侧栏/窗口失焦等场景立即隐藏当前提示，避免提示残留在 12px 拉手窗口上。 */
export function hideActiveTooltip(): void {
  activeTooltipHide?.();
}

export interface TipProps {
  /** 为空/null 时不提供任何视觉提示（例如按钮已有可见文字且无需补充说明）。 */
  text?: string | null;
  children: ReactNode;
  delayMs?: number;
}

/**
 * 单一自绘提示：桌面悬停约 400ms 后显示，键盘聚焦立即显示；同一窗口最多一条；
 * 移走、点击、按 Esc 或开始输入即消失；通过 portal 挂载到 body，脱离浮窗裁剪。
 */
export function Tip({ text, children, delayMs = TOOLTIP_HOVER_DELAY_MS }: TipProps) {
  const id = useId();
  const label = text?.trim() ? text : null;
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<TooltipPosition | null>(null);
  const anchorRef = useRef<HTMLElement | null>(null);
  const tipRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const pointerFocusRef = useRef(false);
  const pointerResetTimerRef = useRef<number | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hide = useCallback(() => {
    clearTimer();
    if (activeTooltipHide === hide) activeTooltipHide = null;
    setOpen(false);
  }, [clearTimer]);

  const show = useCallback(() => {
    if (!label) return;
    if (activeTooltipHide && activeTooltipHide !== hide) activeTooltipHide();
    activeTooltipHide = hide;
    setOpen(true);
  }, [hide, label]);

  const scheduleShow = useCallback(() => {
    if (!label) return;
    clearTimer();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      show();
    }, Math.max(0, delayMs));
  }, [clearTimer, delayMs, label, show]);

  useEffect(() => {
    if (!label) hide();
  }, [label, hide]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      if (pointerResetTimerRef.current !== null) window.clearTimeout(pointerResetTimerRef.current);
      if (activeTooltipHide === hide) activeTooltipHide = null;
    };
  }, [hide]);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = () => hide();
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" ||
        event.key === "Enter" ||
        event.key === "Backspace" ||
        event.key === "Delete" ||
        event.key === "Tab" ||
        event.key.length === 1
      ) {
        hide();
      }
    };
    const onInput = () => hide();
    const onWindowBlur = () => hide();
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("input", onInput, true);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("input", onInput, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [open, hide]);

  useLayoutEffect(() => {
    if (!open) {
      setPosition(null);
      return undefined;
    }
    const update = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const tipRect = tipRef.current?.getBoundingClientRect();
      const viewport = {
        width: window.innerWidth || document.documentElement.clientWidth || 0,
        height: window.innerHeight || document.documentElement.clientHeight || 0,
      };
      setPosition(
        computeTooltipPosition(
          {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width || rect.right - rect.left,
            height: rect.height || rect.bottom - rect.top,
          },
          {
            width: tipRect?.width || 0,
            height: tipRect?.height || 0,
          },
          viewport,
        ),
      );
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open, label]);

  const child = isValidElement(children) ? (children as ReactElement<Record<string, unknown>>) : null;
  if (!child || !label) {
    return <>{children}</>;
  }
  const childProps = child.props;
  const childRef = childProps.ref;
  const setAnchor = (node: HTMLElement | null) => {
    anchorRef.current = node;
    if (typeof childRef === "function") {
      (childRef as (value: HTMLElement | null) => void)(node);
    } else if (childRef && typeof childRef === "object" && "current" in childRef) {
      (childRef as { current: HTMLElement | null }).current = node;
    }
  };
  const existingDescribedBy =
    typeof childProps["aria-describedby"] === "string" ? childProps["aria-describedby"] : "";
  const callChild = (name: string, event: unknown) => {
    const handler = childProps[name];
    if (typeof handler === "function") (handler as (value: unknown) => void)(event);
  };
  const merged = {
    ...childProps,
    ref: setAnchor,
    "aria-describedby": open
      ? existingDescribedBy
        ? `${existingDescribedBy} ${id}`
        : id
      : childProps["aria-describedby"],
    onPointerEnter: (event: unknown) => {
      callChild("onPointerEnter", event);
      scheduleShow();
    },
    onPointerLeave: (event: unknown) => {
      callChild("onPointerLeave", event);
      hide();
    },
    onPointerDown: (event: unknown) => {
      callChild("onPointerDown", event);
      pointerFocusRef.current = true;
      if (pointerResetTimerRef.current !== null) {
        window.clearTimeout(pointerResetTimerRef.current);
      }
      pointerResetTimerRef.current = window.setTimeout(() => {
        pointerResetTimerRef.current = null;
        pointerFocusRef.current = false;
      }, 0);
      hide();
    },
    onFocus: (event: unknown) => {
      callChild("onFocus", event);
      if (!pointerFocusRef.current) show();
    },
    onBlur: (event: unknown) => {
      callChild("onBlur", event);
      hide();
    },
    onKeyDown: (event: { key?: string }) => {
      callChild("onKeyDown", event);
      if (event.key === "Escape") hide();
    },
  };

  return (
    <>
      {cloneElement(child, merged)}
      {open
        ? createPortal(
            <div
              ref={tipRef}
              id={id}
              className="sj-tooltip"
              role="tooltip"
              data-placement={position?.placement ?? "top"}
              style={
                position
                  ? { left: `${position.left}px`, top: `${position.top}px` }
                  : { left: "0px", top: "0px", visibility: "hidden" }
              }
            >
              {label}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

export default Tip;
