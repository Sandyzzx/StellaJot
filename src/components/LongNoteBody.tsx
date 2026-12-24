import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

export interface LongNoteBodyProps {
  text: string;
  ghost?: boolean;
  onOpenWindow?: (large: boolean) => void;
  showOpenWindow?: boolean;
}

/**
 * 长便签列表正文渲染（v0.2 §1.1）：
 * - 只依据当前可用宽度、字号与缩放下的实际排版是否超出 5 行决定是否折叠，不按字数猜测，不自动加粗首行；
 * - 正好 5 行不折叠；超出时显示 5 行渐隐预览与「展开全文（共 N 字） / 独立窗打开」；
 * - 展开/收起保持当前卡片阅读位置，点击操作条或选字复制不触发进入编辑。
 */
export function LongNoteBody({
  text,
  ghost = false,
  onOpenWindow,
  showOpenWindow = true,
}: LongNoteBodyProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);

  const measureOverflow = useCallback(() => {
    const el = bodyRef.current;
    if (!el || ghost) {
      setOverflowing(false);
      return;
    }
    const style = window.getComputedStyle(el);
    const fontSize = Number.parseFloat(style.fontSize) || 14;
    const rawLineHeight = Number.parseFloat(style.lineHeight);
    const lineHeight = Number.isFinite(rawLineHeight) && rawLineHeight > 0 ? rawLineHeight : fontSize * 1.5;

    if (!expanded) {
      // 在 5 行折叠状态下直接比较真实 scrollHeight 与可视 clientHeight
      const clampedOverflow = el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1;
      setOverflowing(clampedOverflow);
    } else {
      // 展开态下根据真实渲染高度与 5 行高度对比，窗口变宽不再溢出时自动取消折叠态
      const stillOver = el.scrollHeight > lineHeight * 5 + 2;
      setOverflowing(stillOver);
      if (!stillOver) {
        setExpanded(false);
      }
    }
  }, [expanded, ghost]);

  useLayoutEffect(() => {
    measureOverflow();
  }, [measureOverflow, text]);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el || ghost) return undefined;
    let alive = true;
    const remeasure = () => {
      if (alive) measureOverflow();
    };
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(remeasure);
      ro.observe(el);
    }
    window.addEventListener("resize", remeasure);
    if (typeof document !== "undefined" && "fonts" in document && document.fonts?.ready) {
      void document.fonts.ready.then(remeasure).catch(() => undefined);
    }
    return () => {
      alive = false;
      ro?.disconnect();
      window.removeEventListener("resize", remeasure);
    };
  }, [ghost, measureOverflow]);

  const charTotal = Array.from(text.trim()).length;
  const clamped = !ghost && !expanded;

  const handleToggle = (nextExpanded: boolean) => {
    setExpanded(nextExpanded);
    if (!nextExpanded) {
      requestAnimationFrame(() => {
        const card = wrapRef.current?.closest("li, .note-card") ?? wrapRef.current;
        if (card && typeof card.scrollIntoView === "function") {
          const rect = card.getBoundingClientRect();
          if (rect.top < 0) {
            card.scrollIntoView({ block: "nearest" });
          }
        }
      });
    }
  };

  return (
    <div ref={wrapRef} className={`long-note-wrap ${overflowing && clamped ? "is-clamped" : ""}`}>
      <p
        ref={bodyRef}
        className={`a3-card-body note-body-text ${clamped ? "note-body-clamp" : ""}`}
      >
        {ghost ? <span className="strike-text">{text}</span> : text}
      </p>
      {!ghost && overflowing ? (
        <div
          className="long-note-bar"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <button
            type="button"
            className="long-note-btn"
            aria-expanded={expanded}
            onClick={(event) => {
              event.stopPropagation();
              handleToggle(!expanded);
            }}
          >
            {expanded ? (
              "收起"
            ) : (
              <>
                <span>展开全文</span>
                <span className="long-note-count">（共 {charTotal} 字）</span>
              </>
            )}
          </button>
          {showOpenWindow && onOpenWindow ? (
            <>
              <span className="long-note-sep" aria-hidden="true">
                ·
              </span>
              <button
                type="button"
                className="long-note-btn"
                onClick={(event) => {
                  event.stopPropagation();
                  onOpenWindow(true);
                }}
              >
                独立窗打开
              </button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export default LongNoteBody;
