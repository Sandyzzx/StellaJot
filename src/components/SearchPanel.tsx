import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { api } from "../ipc/client";
import type { SearchHit, SearchResponse } from "../ipc/types";
import { errorText } from "../lib/errors";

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
  { value: "item", label: "待办" },
  { value: "attachment", label: "附件文字" },
];

const KIND_LABEL: Record<string, string> = {
  note: "便签",
  item: "待办",
  attachment: "附件文字",
};

function hitBadge(hit: SearchHit): { label: string; className: string } | null {
  if (hit.exact) return { label: "精确", className: "exact-badge" };
  const matchKind = hit.matchKind ?? "keyword";
  if (matchKind === "hybrid") return { label: "混合", className: "match-badge match-hybrid" };
  if (matchKind === "semantic") return { label: "语义", className: "match-badge match-semantic" };
  if (matchKind === "keyword") return { label: "关键词", className: "match-badge match-keyword" };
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
      setError("请输入搜索词，例如“老王”“报价”或“确认报价”。");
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
      if (request === latestSearch.current) setError(`搜索失败：${errorText(err)}`);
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
    <section className="search-panel" aria-label="中文混合搜索">
      <form className="search-form" onSubmit={(event) => void runSearch(event)}>
        <div className="search-input-row">
          <input
            type="search"
            aria-label="搜索便签、待办与截图文字"
            placeholder="输入关键词或大意"
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={handleKeyDown}
          />
          <button type="submit" className="btn primary" disabled={searching}>
            {searching ? "搜索中…" : "搜索"}
          </button>
        </div>
        <div className="search-filters">
          <div className="chip-group" role="group" aria-label="来源类型筛选">
            {visibleFilters.map((item) => (
              <button
                key={item.value}
                type="button"
                className={`chip ${effectiveFilter === item.value ? "active" : ""}`}
                aria-pressed={effectiveFilter === item.value}
                onClick={() => setFilter(item.value)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <label className="date-filter">
            <span>起</span>
            <input
              type="date"
              aria-label="起始日期"
              value={dateFrom}
              onChange={(event) => setDateFrom(event.target.value)}
            />
          </label>
          <label className="date-filter">
            <span>止</span>
            <input
              type="date"
              aria-label="结束日期"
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
              {result.mode === "hybrid" ? "混合检索" : "关键词检索"}
            </span>
            <span>
              “{result.query}” · {result.hits.length} 条结果 · 耗时 {result.elapsedMs} ms
              {result.normalizedTerms.length > 0
                ? ` · 词：${result.normalizedTerms.join(" / ")}`
                : ""}
            </span>
          </p>
          {result.hits.length === 0 ? (
            <p className="empty-hint" role="note">
              没有找到匹配的记录。可尝试更短的中文关键词、换一种说法，或放宽日期与来源范围；星便签不会编造不存在的记录。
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
                          {KIND_LABEL[hit.sourceKind] ?? hit.sourceKind}
                        </span>
                        <strong className="hit-title">{hit.title || "（无标题）"}</strong>
                        {badge ? <span className={badge.className}>{badge.label}</span> : null}
                      </span>
                      <span className="hit-snippet">{hit.snippet}</span>
                      <span className="hit-meta">
                        <span>{hit.date ?? "无日期"}</span>
                        <span>来源类型 {KIND_LABEL[hit.sourceKind] ?? hit.sourceKind}</span>
                        <span>来源 ID {hit.sourceId.slice(0, 8)}</span>
                        <span>v{hit.sourceVersion}</span>
                        {typeof hit.semanticScore === "number" ? (
                          <span>语义相似度 {hit.semanticScore.toFixed(2)}</span>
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
              ? "可搜索便签、待办和附件文字，并支持按大意语义查找。搜索全程在本机完成。"
              : "可搜索便签和待办，并支持按大意语义查找。搜索全程在本机完成。"
            : showAttachmentFilter
              ? "可搜索便签、待办和附件文字。搜索全程在本机完成。"
              : "可搜索便签和待办。搜索全程在本机完成。"}
        </p>
      )}
    </section>
  );
}

export default SearchPanel;
