import { useState, type ReactNode } from "react";
import {
  parseInlineMarkdown,
  parseMarkdownBlocks,
  type InlineToken,
  type MarkdownBlock,
} from "../lib/markdown";
import { t } from "../lib/i18n";

export interface MarkdownViewProps {
  text: string;
  /** 渲染档位：`compact` 用于 320px 卡片与桌面小贴纸，`full` 用于放大长文笔记态。 */
  tier?: "compact" | "full";
  /** 跳过首行标题后传入原始行号偏移，保证清单勾选与原文本行号 100% 一致。 */
  lineIndexOffset?: number;
  interactiveChecklist?: boolean;
  onToggleChecklistLine?: (lineIndex: number) => void;
  allowUrls?: boolean;
  onOpenUrl?: (url: string) => void;
  onExpandCodeBlock?: () => void;
  className?: string;
}

function renderInlineTokens(
  tokens: InlineToken[],
  allowUrls: boolean,
  onOpenUrl?: (url: string) => void,
  keyPrefix = "in",
): ReactNode[] {
  return tokens.map((tok, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (tok.type) {
      case "text":
        return <span key={key}>{tok.text}</span>;
      case "code":
        return (
          <code key={key} className="md-inline-code">
            {tok.text}
          </code>
        );
      case "strong":
        return (
          <strong key={key}>
            {renderInlineTokens(tok.children, allowUrls, onOpenUrl, key)}
          </strong>
        );
      case "em":
        return (
          <em key={key}>
            {renderInlineTokens(tok.children, allowUrls, onOpenUrl, key)}
          </em>
        );
      case "strike":
        return (
          <del key={key}>
            {renderInlineTokens(tok.children, allowUrls, onOpenUrl, key)}
          </del>
        );
      case "link":
        if (!allowUrls) {
          return <span key={key}>{tok.label}</span>;
        }
        return (
          <span
            key={key}
            role="link"
            tabIndex={0}
            className="note-inline-url"
            data-url={tok.url}
            title={t(`Ctrl + 单击打开链接：${tok.url}`, `Ctrl + click to open link: ${tok.url}`)}
            aria-label={t(`打开链接 ${tok.url}`, `Open link ${tok.url}`)}
            onClick={(event) => {
              if (event.ctrlKey || event.metaKey) {
                event.preventDefault();
                event.stopPropagation();
                onOpenUrl?.(tok.url);
              }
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
}

function CodeBlockView({
  lang,
  code,
  lineCount,
  tier,
  onExpandCodeBlock,
}: {
  lang: string;
  code: string;
  lineCount: number;
  tier: "compact" | "full";
  onExpandCodeBlock?: () => void;
}) {
  const [copied, setCopied] = useState(false);

  if (tier === "compact") {
    return (
      <div
        className="md-compact-chip"
        role={onExpandCodeBlock ? "button" : undefined}
        tabIndex={onExpandCodeBlock ? 0 : undefined}
        onClick={(event) => {
          if (!onExpandCodeBlock) return;
          event.stopPropagation();
          onExpandCodeBlock();
        }}
        onKeyDown={(event) => {
          if (!onExpandCodeBlock) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            event.stopPropagation();
            onExpandCodeBlock();
          }
        }}
      >
        <span className="md-compact-chip-tag">
          {lang ? lang.toUpperCase() : t("代码", "Code")}
        </span>
        <span className="md-compact-chip-text">
          {t(
            `代码片段（${Math.max(1, lineCount)} 行）· 展开查看`,
            `Code snippet (${Math.max(1, lineCount)} lines) · Expand to view`,
          )}
        </span>
      </div>
    );
  }

  const handleCopy = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(code);
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      // 忽略剪贴板不可用
    }
  };

  return (
    <div className="md-codeblock" onClick={(event) => event.stopPropagation()}>
      <div className="md-codeblock-head">
        <span className="md-codeblock-lang">{lang || "text"}</span>
        <button
          type="button"
          className="md-codeblock-copy"
          aria-label={t("复制代码", "Copy code")}
          onClick={() => void handleCopy()}
        >
          {copied ? t("已复制", "Copied") : t("复制", "Copy")}
        </button>
      </div>
      <pre className="md-codeblock-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

/**
 * 统一 Markdown 两档渲染器（零 innerHTML，纯 React 元素）。
 */
export function MarkdownView({
  text,
  tier = "full",
  lineIndexOffset = 0,
  interactiveChecklist = false,
  onToggleChecklistLine,
  allowUrls = true,
  onOpenUrl,
  onExpandCodeBlock,
  className = "",
}: MarkdownViewProps) {
  const blocks: MarkdownBlock[] = parseMarkdownBlocks(text, lineIndexOffset);

  if (blocks.length === 0) {
    return null;
  }

  return (
    <div className={`md-view md-tier-${tier} ${className}`.trim()}>
      {blocks.map((block, idx) => {
        switch (block.type) {
          case "heading": {
            const content = renderInlineTokens(
              parseInlineMarkdown(block.text),
              allowUrls,
              onOpenUrl,
              `h-${idx}`,
            );
            if (tier === "compact") {
              return (
                <div
                  key={`b-${idx}`}
                  className="md-heading-compact"
                  data-line-index={block.lineIndex}
                >
                  {content}
                </div>
              );
            }
            if (block.level === 1) {
              return (
                <h1 key={`b-${idx}`} className="md-h1" data-line-index={block.lineIndex}>
                  {content}
                </h1>
              );
            }
            if (block.level === 2) {
              return (
                <h2 key={`b-${idx}`} className="md-h2" data-line-index={block.lineIndex}>
                  {content}
                </h2>
              );
            }
            return (
              <h3 key={`b-${idx}`} className="md-h3" data-line-index={block.lineIndex}>
                {content}
              </h3>
            );
          }

          case "checklist": {
            const canToggle = interactiveChecklist && Boolean(onToggleChecklistLine);
            return (
              <div
                key={`b-${idx}`}
                className={`md-checklist-row checklist-row ${block.checked ? "is-checked" : ""}`}
                data-line-index={block.lineIndex}
                data-raw-start={block.rawStart + block.prefixLength}
              >
                <input
                  type="checkbox"
                  className="checklist-box"
                  checked={block.checked}
                  disabled={!canToggle}
                  aria-label={
                    block.checked
                      ? t(
                          `取消勾选清单项 ${block.text || "空项"}`,
                          `Uncheck checklist item ${block.text || "empty item"}`,
                        )
                      : t(
                          `勾选清单项 ${block.text || "空项"}`,
                          `Check checklist item ${block.text || "empty item"}`,
                        )
                  }
                  onClick={(event) => event.stopPropagation()}
                  onChange={(event) => {
                    event.stopPropagation();
                    if (canToggle) onToggleChecklistLine?.(block.lineIndex);
                  }}
                />
                <span className="checklist-text">
                  {renderInlineTokens(
                    parseInlineMarkdown(block.text),
                    allowUrls,
                    onOpenUrl,
                    `chk-${idx}`,
                  )}
                </span>
              </div>
            );
          }

          case "bullet":
            return (
              <div
                key={`b-${idx}`}
                className="md-list-item md-bullet"
                style={
                  tier === "full" && block.indent > 0
                    ? { paddingLeft: `${block.indent * 16}px` }
                    : undefined
                }
                data-line-index={block.lineIndex}
              >
                <span className="md-list-marker" aria-hidden="true">
                  •
                </span>
                <span className="md-list-body">
                  {renderInlineTokens(
                    parseInlineMarkdown(block.text),
                    allowUrls,
                    onOpenUrl,
                    `ul-${idx}`,
                  )}
                </span>
              </div>
            );

          case "ordered":
            return (
              <div
                key={`b-${idx}`}
                className="md-list-item md-ordered"
                style={
                  tier === "full" && block.indent > 0
                    ? { paddingLeft: `${block.indent * 16}px` }
                    : undefined
                }
                data-line-index={block.lineIndex}
              >
                <span className="md-list-marker" aria-hidden="true">
                  {block.marker}
                </span>
                <span className="md-list-body">
                  {renderInlineTokens(
                    parseInlineMarkdown(block.text),
                    allowUrls,
                    onOpenUrl,
                    `ol-${idx}`,
                  )}
                </span>
              </div>
            );

          case "blockquote":
            return (
              <blockquote key={`b-${idx}`} className="md-blockquote">
                {block.lines.map((line, lIdx) => (
                  <p key={`q-${idx}-${lIdx}`} className="md-quote-line">
                    {renderInlineTokens(
                      parseInlineMarkdown(line.text),
                      allowUrls,
                      onOpenUrl,
                      `q-${idx}-${lIdx}`,
                    )}
                  </p>
                ))}
              </blockquote>
            );

          case "codeblock":
            return (
              <CodeBlockView
                key={`b-${idx}`}
                lang={block.lang}
                code={block.code}
                lineCount={block.lineCount}
                tier={tier}
                onExpandCodeBlock={onExpandCodeBlock}
              />
            );

          case "table":
            if (tier === "compact") {
              return (
                <div
                  key={`b-${idx}`}
                  className="md-compact-chip"
                  onClick={(event) => {
                    if (!onExpandCodeBlock) return;
                    event.stopPropagation();
                    onExpandCodeBlock();
                  }}
                >
                  <span className="md-compact-chip-tag">{t("表格", "Table")}</span>
                  <span className="md-compact-chip-text">
                    {t(
                      `${block.headers.length} 列 × ${block.rows.length} 行 · 展开查看`,
                      `${block.headers.length} cols × ${block.rows.length} rows · Expand to view`,
                    )}
                  </span>
                </div>
              );
            }
            return (
              <div
                key={`b-${idx}`}
                className="md-table-wrap"
                onClick={(event) => event.stopPropagation()}
              >
                <table className="md-table">
                  <thead>
                    <tr>
                      {block.headers.map((cell, cIdx) => (
                        <th key={`th-${idx}-${cIdx}`}>
                          {renderInlineTokens(
                            parseInlineMarkdown(cell),
                            allowUrls,
                            onOpenUrl,
                            `th-${idx}-${cIdx}`,
                          )}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rIdx) => (
                      <tr key={`tr-${idx}-${rIdx}`}>
                        {block.headers.map((_, cIdx) => (
                          <td key={`td-${idx}-${rIdx}-${cIdx}`}>
                            {renderInlineTokens(
                              parseInlineMarkdown(row[cIdx] ?? ""),
                              allowUrls,
                              onOpenUrl,
                              `td-${idx}-${rIdx}-${cIdx}`,
                            )}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );

          case "hr":
            return tier === "compact" ? null : (
              <hr key={`b-${idx}`} className="md-hr" />
            );

          case "paragraph":
            return (
              <p key={`b-${idx}`} className="md-paragraph">
                {block.lines.map((line, lIdx) => (
                  <span key={`p-${idx}-${lIdx}`} className="md-paragraph-line">
                    {lIdx > 0 ? <br /> : null}
                    {renderInlineTokens(
                      parseInlineMarkdown(line.text),
                      allowUrls,
                      onOpenUrl,
                      `p-${idx}-${lIdx}`,
                    )}
                  </span>
                ))}
              </p>
            );
        }
      })}
    </div>
  );
}
