import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { hasRichContent, parseNoteLines, type LineSegment } from "../lib/checklist";

export interface LongNoteBodyProps {
  text: string;
  ghost?: boolean;
  onOpenWindow?: (large: boolean) => void;
  showOpenWindow?: boolean;
  /** 是否允许直接勾选便签内清单项（草稿预览、回收站等只读副本默认为 false）。 */
  interactiveChecklist?: boolean;
  /** 勾选单个清单项回调（传入精确原始行号，绝不按重复文本猜测）。 */
  onToggleChecklistLine?: (lineIndex: number) => void;
  /** 是否将普通正文中的 http/https 网址渲染为可 Ctrl+单击 / 键盘 Enter 打开的链接（私密、草稿、回收站必须为 false）。 */
  allowUrls?: boolean;
  /** 用户主动打开外部 http/https 链接时的回调。 */
  onOpenUrl?: (url: string) => void;
}

/**
 * 长便签列表正文渲染（v0.2 §1.1 + v0.3 §4.3/§4.4）：
 * - 纯文本便签沿用单 `<p>` + 5 行 `-webkit-line-clamp`；
 * - 含清单或网址的便签采用块级行渲染 + 行高 5 行折叠（不对交互复选框套 `-webkit-line-clamp`），
 *   每行标注 `data-raw-start` 供点击编辑精准还原 Markdown 原文光标偏移；
 * - 被底部渐隐遮挡的第 5 行及以上复选框在折叠态下禁用勾选，防误触。
 */
export function LongNoteBody({
  text,
  ghost = false,
  onOpenWindow,
  showOpenWindow = true,
  interactiveChecklist = false,
  onToggleChecklistLine,
  allowUrls = false,
  onOpenUrl,
}: LongNoteBodyProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLElement | null>(null);
  const linkMenuRef = useRef<HTMLDivElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const [linkMenu, setLinkMenu] = useState<{ url: string; x: number; y: number } | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const isRich = useMemo(() => !ghost && hasRichContent(text), [ghost, text]);
  const parsedLines = useMemo(() => (isRich ? parseNoteLines(text) : []), [isRich, text]);

  const measureOverflow = useCallback(() => {
    const el = bodyRef.current;
    if (!el || ghost) {
      setOverflowing(false);
      return;
    }
    const style = window.getComputedStyle(el);
    const fontSize = Number.parseFloat(style.fontSize) || 14;
    const rawLineHeight = Number.parseFloat(style.lineHeight);
    const lineHeight =
      Number.isFinite(rawLineHeight) && rawLineHeight > 0 ? rawLineHeight : fontSize * 1.5;

    if (!expanded) {
      const clampedOverflow = el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1;
      setOverflowing(clampedOverflow);
    } else {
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
  }, [ghost, isRich, measureOverflow]);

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

  useEffect(() => {
    if (!linkMenu) return undefined;
    const close = () => {
      setLinkMenu(null);
      setCopiedUrl(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && linkMenuRef.current?.contains(target)) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", close, true);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("blur", close);
    };
  }, [linkMenu]);

  const copyLinkUrl = async (url: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
      } else {
        const ta = document.createElement("textarea");
        ta.value = url;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      setCopiedUrl(true);
      window.setTimeout(() => {
        setLinkMenu(null);
        setCopiedUrl(false);
      }, 450);
    } catch {
      setLinkMenu(null);
    }
  };

  const openLinkMenuAt = (url: string, clientX: number, clientY: number) => {
    const menuWidth = 148;
    const menuHeight = 76;
    const vw = typeof window !== "undefined" ? window.innerWidth : 320;
    const vh = typeof window !== "undefined" ? window.innerHeight : 780;
    const x = Math.max(8, Math.min(clientX, vw - menuWidth - 8));
    const y = Math.max(8, Math.min(clientY, vh - menuHeight - 8));
    setCopiedUrl(false);
    setLinkMenu({ url, x, y });
  };

  const renderSegments = (segments: LineSegment[]) =>
    segments.map((seg, idx) => {
      if (seg.type === "url" && allowUrls && !ghost) {
        return (
          <span
            key={`${seg.rawStart}-${idx}`}
            role="link"
            tabIndex={0}
            className="note-inline-url"
            data-raw-start={seg.rawStart}
            data-url={seg.url}
            title={`Ctrl + 单击或右键打开链接：${seg.url}`}
            aria-label={`打开链接 ${seg.url}`}
            onClick={(event) => {
              if (event.ctrlKey || event.metaKey) {
                event.preventDefault();
                event.stopPropagation();
                onOpenUrl?.(seg.url);
              }
            }}
            onAuxClick={(event) => {
              if (event.button === 1) {
                event.preventDefault();
                event.stopPropagation();
                onOpenUrl?.(seg.url);
              }
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              openLinkMenuAt(seg.url, event.clientX, event.clientY);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                event.stopPropagation();
                onOpenUrl?.(seg.url);
              }
            }}
          >
            {seg.display}
          </span>
        );
      }
      return (
        <span key={`${seg.rawStart}-${idx}`} data-raw-start={seg.rawStart}>
          {seg.type === "url" ? seg.display : seg.text}
        </span>
      );
    });

  return (
    <div ref={wrapRef} className={`long-note-wrap ${overflowing && clamped ? "is-clamped" : ""}`}>
      {isRich ? (
        <div
          ref={(el) => {
            bodyRef.current = el;
          }}
          className={`a3-card-body note-body-text note-rich-body ${clamped ? "note-rich-clamp" : ""}`}
        >
          {parsedLines.map((line, idx) => {
            const maskedInClamp = clamped && overflowing && idx >= 4;
            if (line.kind === "checklist") {
              const canToggle = interactiveChecklist && Boolean(onToggleChecklistLine) && !maskedInClamp;
              return (
                <div
                  key={line.lineIndex}
                  className={`note-rich-line checklist-row ${line.checked ? "is-checked" : ""}`}
                  data-raw-start={line.rawStart + line.prefixLength}
                  data-raw-end={line.rawEnd}
                  data-line-index={line.lineIndex}
                >
                  <input
                    type="checkbox"
                    className="checklist-box"
                    checked={line.checked}
                    disabled={!canToggle}
                    aria-label={`${line.checked ? "取消勾选" : "勾选"}清单项 ${line.content || "空项"}`}
                    onClick={(event) => event.stopPropagation()}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.stopPropagation();
                      }
                    }}
                    onChange={(event) => {
                      event.stopPropagation();
                      if (canToggle) {
                        onToggleChecklistLine?.(line.lineIndex);
                      }
                    }}
                  />
                  <span className="checklist-text">{renderSegments(line.segments)}</span>
                </div>
              );
            }
            return (
              <div
                key={line.lineIndex}
                className="note-rich-line"
                data-raw-start={line.rawStart}
                data-raw-end={line.rawEnd}
                data-line-index={line.lineIndex}
              >
                {line.content.length > 0 ? renderSegments(line.segments) : "\u200B"}
              </div>
            );
          })}
        </div>
      ) : (
        <p
          ref={(el) => {
            bodyRef.current = el;
          }}
          className={`a3-card-body note-body-text ${clamped ? "note-body-clamp" : ""}`}
        >
          {ghost ? <span className="strike-text">{text}</span> : text}
        </p>
      )}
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
      {linkMenu ? (
        <div
          ref={linkMenuRef}
          className="note-url-context-menu"
          role="menu"
          aria-label="链接操作"
          style={{ left: `${linkMenu.x}px`, top: `${linkMenu.y}px` }}
          onClick={(event) => event.stopPropagation()}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = linkMenu.url;
              setLinkMenu(null);
              onOpenUrl?.(target);
            }}
          >
            在浏览器中打开
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => void copyLinkUrl(linkMenu.url)}
          >
            {copiedUrl ? "已复制链接" : "复制链接"}
          </button>
        </div>
      ) : null}
    </div>
  );
}

export default LongNoteBody;
