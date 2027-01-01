import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { api } from "../ipc/client";
import type { SearchHit, SearchResponse } from "../ipc/types";
import { errorText } from "../lib/errors";
import { t } from "../lib/i18n";

export interface SearchPanelProps {
  onOpenHit?: (hit: SearchHit) => void | Promise<void>;
  initialQuery?: string;
  /** 当 OCR 与离线语音引擎均未启用时隐藏「附件文字」筛选。 */
  showAttachmentFilter?: boolean;
  /** 本地语义记忆是否已启用（影响空态引导文案）。 */
  memoryEnabled?: boolean;
}

type SourceFilter = "all" | "note" | "item" | "attachment";

const FILTERS: Array<{ value: SourceFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "note", label: "便签" },
  { value: "item", label: "提醒" },
  { value: "attachment", label: "附件文字" },
];

function filterLabel(value: SourceFilter): string {
  switch (value) {
    case "all":
      return t("全部", "All");
    case "note":
      return t("便签", "Notes");
    case "item":
      return t("提醒", "Reminders");
    case "attachment":
      return t("附件文字", "Attachment text");
  }
}

function kindLabel(kind: string): string {
  switch (kind) {
    case "note":
      return t("便签", "Note");
    case "item":
      return t("提醒", "Reminder");
    case "attachment":
      return t("附件文字", "Attachment text");
    default:
      return kind;
  }
}

function hitBadge(hit: SearchHit): { label: string; className: string } | null {
  if (hit.exact) return { label: t("精确", "Exact"), className: "exact-badge" };
  const matchKind = hit.matchKind ?? "keyword";
  if (matchKind === "hybrid") {
    return { label: t("混合", "Hybrid"), className: "match-badge match-hybrid" };
  }
  if (matchKind === "semantic") {
    return { label: t("语义", "Semantic"), className: "match-badge match-semantic" };
  }
  if (matchKind === "keyword") {
    return { label: t("关键词", "Keyword"), className: "match-badge match-keyword" };
  }
  return null;
}

export function SearchPanel({
  onOpenHit,
  initialQuery = "",
  showAttachmentFilter = true,
  memoryEnabled = true,
}: SearchPanelProps) {
  const [text, setText] = useState(initialQuery);
  const [filter, setFilter] = useState<SourceFilter>("all");
  const visibleFilters = showAttachmentFilter
    ? FILTERS
    : FILTERS.filter((item) => item.value !== "attachment");
  const effectiveFilter: SourceFilter =
    !showAttachmentFilter && filter === "attachment" ? "all" : filter;
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [result, setResult] = useState<SearchResponse | null>(null);
  const [searching, setSearching] = useState(false);
  const latestSearch = useRef(0);
  const [error, setError] = useState<string | null>(null);

  const runSearch = async (event?: FormEvent) => {
    event?.preventDefault();
    const queryText = text.trim();
    if (!queryText) {
      setError(
        t(
          "请输入搜索词，例如“老王”“报价”或“确认报价”。",
          "Enter a search term, e.g. “invoice”, “quote”, or “confirm quote”.",
        ),
      );
      return;
    }
    const request = ++latestSearch.current;
    setSearching(true);
    setError(null);
    try {
      const response = await api.search({
        text: queryText,
        sourceKinds: effectiveFilter === "all" ? null : [effectiveFilter],
        dateFrom: dateFrom || null,
        dateTo: dateTo || null,
        limit: 30,
      });
      if (request === latestSearch.current) setResult(response);
    } catch (err) {
      if (request === latestSearch.current) {
        setError(t(`搜索失败：${errorText(err)}`, `Search failed: ${errorText(err)}`));
      }
    } finally {
      if (request === latestSearch.current) setSearching(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      void runSearch();
    }
  };

  return (
    <section className="search-panel" aria-label={t("中文混合搜索", "Hybrid search")}>
      <form className="search-form" onSubmit={(event) => void runSearch(event)}>
        <div className="search-input-row">
          <input
            type="search"
            aria-label={t("搜索便签、提醒与截图文字", "Search notes, reminders and screenshot text")}
            placeholder={t("输入关键词或大意", "Enter keywords or a general idea")}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={handleKeyDown}
          />
          <button type="submit" className="btn primary" disabled={searching}>
            {searching ? t("搜索中…", "Searching…") : t("搜索", "Search")}
          </button>
        </div>
        <div className="search-filters">
          <div className="chip-group" role="group" aria-label={t("来源类型筛选", "Filter by source type")}>
            {visibleFilters.map((item) => (
              <button
                key={item.value}
                type="button"
                className={`chip ${effectiveFilter === item.value ? "active" : ""}`}
                aria-pressed={effectiveFilter === item.value}
                onClick={() => setFilter(item.value)}
              >
                {t(item.label, filterLabel(item.value))}
              </button>
            ))}
          </div>
          <label className="date-filter">
            <span>{t("起", "From")}</span>
            <input
              type="date"
              aria-label={t("起始日期", "Start date")}
              value={dateFrom}
              onChange={(event) => setDateFrom(event.target.value)}
            />
          </label>
          <label className="date-filter">
            <span>{t("止", "To")}</span>
            <input
              type="date"
              aria-label={t("结束日期", "End date")}
              value={dateTo}
              onChange={(event) => setDateTo(event.target.value)}
            />
          </label>
        </div>
      </form>

      {error ? (
        <p className="inline-error" role="alert">
          {error}
        </p>
      ) : null}

      {result ? (
        <div className="search-results">
          <p className="search-summary" role="status">
            <span
              className={`search-mode-badge ${
                result.mode === "hybrid" ? "search-mode-hybrid" : "search-mode-lexical"
              }`}
            >
              {result.mode === "hybrid"
                ? t("混合检索", "Hybrid search")
                : t("关键词检索", "Keyword search")}
            </span>
            <span>
              {t(
                `“${result.query}” · ${result.hits.length} 条结果 · 耗时 ${result.elapsedMs} ms`,
                `“${result.query}” · ${result.hits.length} results · ${result.elapsedMs} ms`,
              )}
              {result.normalizedTerms.length > 0
                ? t(
                    ` · 词：${result.normalizedTerms.join(" / ")}`,
                    ` · Terms: ${result.normalizedTerms.join(" / ")}`,
                  )
                : ""}
            </span>
          </p>
          {result.hits.length === 0 ? (
            <p className="empty-hint" role="note">
              {t(
                "没有找到匹配的记录。可尝试更短的中文关键词、换一种说法，或放宽日期与来源范围；星便签不会编造不存在的记录。",
                "No matching records found. Try shorter keywords, a different phrasing, or a wider date and source range; StellaJot never makes up records.",
              )}
            </p>
          ) : (
            <ul className="hit-list">
              {result.hits.map((hit) => {
                const badge = hitBadge(hit);
                return (
                  <li key={`${hit.sourceKind}:${hit.sourceId}`}>
                    <button
                      type="button"
                      className="hit-button"
                      onClick={() => void onOpenHit?.(hit)}
                    >
                      <span className="hit-head">
                        <span className={`kind-badge kind-${hit.sourceKind}`}>
                          {kindLabel(hit.sourceKind)}
                        </span>
                        <strong className="hit-title">{hit.title || t("（无标题）", "(Untitled)")}</strong>
                        {badge ? <span className={badge.className}>{badge.label}</span> : null}
                      </span>
                      <span className="hit-snippet">{hit.snippet}</span>
                      <span className="hit-meta">
                        <span>{hit.date ?? t("无日期", "No date")}</span>
                        <span>
                          {t(
                            `来源类型 ${kindLabel(hit.sourceKind)}`,
                            `Source type: ${kindLabel(hit.sourceKind)}`,
                          )}
                        </span>
                        <span>{t(`来源 ID ${hit.sourceId.slice(0, 8)}`, `Source ID ${hit.sourceId.slice(0, 8)}`)}</span>
                        <span>v{hit.sourceVersion}</span>
                        {typeof hit.semanticScore === "number" ? (
                          <span>
                            {t(
                              `语义相似度 ${hit.semanticScore.toFixed(2)}`,
                              `Semantic similarity ${hit.semanticScore.toFixed(2)}`,
                            )}
                          </span>
                        ) : null}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : (
        <p className="empty-hint">
          {memoryEnabled
            ? showAttachmentFilter
              ? t(
                  "可搜索便签、提醒和附件文字，并支持按大意语义查找。搜索全程在本机完成。",
                  "Search notes, reminders and attachment text, including semantic search by meaning. Everything stays on this device.",
                )
              : t(
                  "可搜索便签和提醒，并支持按大意语义查找。搜索全程在本机完成。",
                  "Search notes and reminders, including semantic search by meaning. Everything stays on this device.",
                )
            : showAttachmentFilter
              ? t(
                  "可搜索便签、提醒和附件文字。搜索全程在本机完成。",
                  "Search notes, reminders and attachment text. Everything stays on this device.",
                )
              : t(
                  "可搜索便签和提醒。搜索全程在本机完成。",
                  "Search notes and reminders. Everything stays on this device.",
                )}
        </p>
      )}
    </section>
  );
}

export default SearchPanel;
