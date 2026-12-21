import { useEffect, useState, type RefObject } from "react";

/**
 * 测量工具行实际容器宽度：A.1 按实际宽度收紧间距、切换带提示图标（不凭 nowrap 声明判定）。
 * ResizeObserver 不可用或 jsdom 返回 0 时保持 0（视为未测量，不强制紧凑）。
 */
export function useElementWidth<T extends HTMLElement>(
  ref: RefObject<T | null>,
): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    const measure = () => {
      const rect =
        typeof element.getBoundingClientRect === "function"
          ? element.getBoundingClientRect()
          : null;
      const next = Math.max(element.clientWidth || 0, rect?.width || 0);
      if (!Number.isFinite(next)) return;
      setWidth((previous) => (Math.abs(previous - next) > 0.5 ? next : previous));
    };
    measure();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(measure);
      observer.observe(element);
    }
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [ref]);
  return width;
}

/** 根据实际容器宽度确定工具行紧凑等级：0 未测量；>380 宽；<=380 紧凑；<=305 更紧（编辑日期移入更多）。 */
export function toolbarDensity(width: number): "wide" | "compact" | "tight" {
  if (width <= 0) return "wide";
  if (width <= 305) return "tight";
  if (width <= 380) return "compact";
  return "wide";
}
