import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { hasRichContent, parseNoteLines, type LineSegment } from "../lib/checklist";
import { t } from "../lib/i18n";
import { hasMarkdownFormatting, parseInlineMarkdown, type InlineToken } from "../lib/markdown";
import { getPlatformCapabilities } from "../platform/bridge";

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

  const isRich = useMemo(
    () => !ghost && (hasRichContent(text) || hasMarkdownFormatting(text)),
    [ghost, text],
  );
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

  const renderInlineMd = (rawText: string, rawStart: number, keyPrefix: string): ReactNode[] => {
    const tokens: InlineToken[] = parseInlineMarkdown(rawText);
    const renderList = (list: InlineToken[], prefix: string): ReactNode[] =>
      list.map((tok, i) => {
        const key = `${prefix}-${i}`;
        switch (tok.type) {
          case "text":
            return (
              <span key={key} data-raw-start={rawStart}>
                {tok.text}
              </span>
            );
          case "code":
            return (
              <code key={key} className="md-inline-code" data-raw-start={rawStart}>
                {tok.text}
              </code>
            );
          case "strong":
            return <strong key={key}>{renderList(tok.children, key)}</strong>;
          case "em":
            return <em key={key}>{renderList(tok.children, key)}</em>;
          case "strike":
            return <del key={key}>{renderList(tok.children, key)}</del>;
          case "link":
            if (!allowUrls || ghost) {
              return <span key={key}>{tok.label}</span>;
            }
            return (
              <span
                key={key}
                role="link"
                tabIndex={0}
                className="note-inline-url"
                data-raw-start={rawStart}
                data-url={tok.url}
                title={t(
                  `Ctrl + 单击或右键打开链接：${tok.url}`,
                  `Ctrl + click or right-click to open link: ${tok.url}`,
                )}
                aria-label={t(`打开链接 ${tok.url}`, `Open link ${tok.url}`)}
                onClick={(event) => {
                  if (event.ctrlKey || event.metaKey) {
                    event.preventDefault();
                    event.stopPropagation();
                    onOpenUrl?.(tok.url);
                  }
                }}
                onAuxClick={(event) => {
                  if (event.button === 1) {
                    event.preventDefault();
                    event.stopPropagation();
                    onOpenUrl?.(tok.url);
                  }
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  openLinkMenuAt(tok.url, event.clientX, event.clientY);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    event.stopPropagation();
                    onOpenUrl?.(tok.url);
                  }
                }}
              >
                {tok.label}
              </span>
            );
        }
      });
    return renderList(tokens, keyPrefix);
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
            title={t(
              `Ctrl + 单击或右键打开链接：${seg.url}`,
              `Ctrl + click or right-click to open link: ${seg.url}`,
            )}
            aria-label={t(`打开链接 ${seg.url}`, `Open link ${seg.url}`)}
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
      if (seg.type === "text" && hasMarkdownFormatting(seg.text)) {
        return (
          <span key={`${seg.rawStart}-${idx}`} data-raw-start={seg.rawStart}>
            {renderInlineMd(seg.text, seg.rawStart, `seg-${seg.rawStart}-${idx}`)}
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
          {(() => {
            const rendered: ReactNode[] = [];
            let idx = 0;
            while (idx < parsedLines.length) {
              const line = parsedLines[idx]!;
              const maskedInClamp = clamped && overflowing && idx >= 4;
              const fenceMatch = /^[ \t]*```([a-zA-Z0-9_-]*)\s*$/.exec(line.content);
              if (fenceMatch) {
                const lang = (fenceMatch[1] ?? "").trim();
                const startLineIdx = line.lineIndex;
                const startRaw = line.rawStart;
                let codeLines = 0;
                idx += 1;
                while (idx < parsedLines.length && !/^[ \t]*```\s*$/.test(parsedLines[idx]!.content)) {
                  codeLines += 1;
                  idx += 1;
                }
                if (idx < parsedLines.length) idx += 1;
                rendered.push(
                  <div
                    key={`fence-${startLineIdx}`}
                    className="note-rich-line"
                    data-raw-start={startRaw}
                    data-line-index={startLineIdx}
                  >
                    <span
                      className="md-compact-chip"
                      onClick={(event) => {
                        if (!onOpenWindow) return;
                        event.stopPropagation();
                        onOpenWindow(true);
                      }}
                    >
                      <span className="md-compact-chip-tag">
                        {lang ? lang.toUpperCase() : t("代码", "Code")}
                      </span>
                      <span className="md-compact-chip-text">
                        {t(
                          `代码片段（${Math.max(1, codeLines)} 行）· 展开查看`,
                          `Code snippet (${Math.max(1, codeLines)} lines) · Expand to view`,
                        )}
                      </span>
                    </span>
                  </div>,
                );
                continue;
              }
              if (line.kind === "checklist") {
                const canToggle = interactiveChecklist && Boolean(onToggleChecklistLine) && !maskedInClamp;
                rendered.push(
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
                      aria-label={
                        line.checked
                          ? t(
                              `取消勾选清单项 ${line.content || "空项"}`,
                              `Uncheck checklist item ${line.content || "empty item"}`,
                            )
                          : t(
                              `勾选清单项 ${line.content || "空项"}`,
                              `Check checklist item ${line.content || "empty item"}`,
                            )
                      }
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
                  </div>,
                );
                idx += 1;
                continue;
              }
              const headingMatch = /^(#{1,3})[ \t]+(.+)$/.exec(line.content);
              if (headingMatch) {
                rendered.push(
                  <div
                    key={line.lineIndex}
                    className="note-rich-line md-heading-compact"
                    data-raw-start={line.rawStart}
                    data-raw-end={line.rawEnd}
                    data-line-index={line.lineIndex}
                  >
                    {renderInlineMd(headingMatch[2] ?? "", line.rawStart, `hd-${line.lineIndex}`)}
                  </div>,
                );
                idx += 1;
                continue;
              }
              const quoteMatch = /^[ \t]*>[ \t]?(.*)$/.exec(line.content);
              if (quoteMatch) {
                rendered.push(
                  <div
                    key={line.lineIndex}
                    className="note-rich-line md-blockquote"
                    data-raw-start={line.rawStart}
                    data-raw-end={line.rawEnd}
                    data-line-index={line.lineIndex}
                  >
                    {renderInlineMd(quoteMatch[1] || "\u200B", line.rawStart, `qt-${line.lineIndex}`)}
                  </div>,
                );
                idx += 1;
                continue;
              }
              if (line.content.trim().length === 0) {
                // 折叠预览态去掉首行/连续空行，并用 4px 轻间距代替整行 23px 空白，显著提升卡片有效内容占比
                if (rendered.length === 0) {
                  idx += 1;
                  continue;
                }
                const prevLine = idx > 0 ? parsedLines[idx - 1] : null;
                if (prevLine && prevLine.content.trim().length === 0) {
                  idx += 1;
                  continue;
                }
                rendered.push(
                  <div
                    key={line.lineIndex}
                    className="note-rich-spacer"
                    data-raw-start={line.rawStart}
                    data-raw-end={line.rawEnd}
                    data-line-index={line.lineIndex}
                    aria-hidden="true"
                  />,
                );
                idx += 1;
                continue;
              }
              rendered.push(
                <div
                  key={line.lineIndex}
                  className="note-rich-line"
                  data-raw-start={line.rawStart}
                  data-raw-end={line.rawEnd}
                  data-line-index={line.lineIndex}
                >
                  {renderSegments(line.segments)}
                </div>,
              );
              idx += 1;
            }
            return rendered;
          })()}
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
              t("收起", "Collapse")
            ) : (
              <>
                <span>{t("展开全文", "Expand full text")}</span>
                <span className="long-note-count">
                  {t(`（共 ${charTotal} 字）`, ` (${charTotal} characters)`)}
                </span>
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
                {getPlatformCapabilities().supportsMultiWindow
                  ? t("独立窗打开", "Open in window")
                  : t("全屏查看", "Full screen")}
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
          aria-label={t("链接操作", "Link actions")}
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
            {t("在浏览器中打开", "Open in browser")}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => void copyLinkUrl(linkMenu.url)}
          >
            {copiedUrl ? t("已复制链接", "Link copied") : t("复制链接", "Copy link")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

export default LongNoteBody;
