import { useState, type FormEvent, type KeyboardEvent } from "react";
import { api } from "../ipc/client";
import type { SearchHit, SearchResponse } from "../ipc/types";
import { errorText } from "../lib/errors";

export interface SearchPanelProps {
  onOpenHit?: (hit: SearchHit) => void | Promise<void>;
  initialQuery?: string;
}

type SourceFilter = "all" | "note" | "item" | "attachment";

const FILTERS: Array<{ value: SourceFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "note", label: "便签" },
  { value: "item", label: "待办" },
  { value: "attachment", label: "截图 OCR" },
];

const KIND_LABEL: Record<string, string> = {
  note: "便签",
  item: "待办",
  attachment: "截图 OCR",
};

export function SearchPanel({ onOpenHit, initialQuery = "" }: SearchPanelProps) {
  const [text, setText] = useState(initialQuery);
  const [filter, setFilter] = useState<SourceFilter>("all");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [result, setResult] = useState<SearchResponse | null>(null);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const runSearch = async (event?: FormEvent) => {
    event?.preventDefault();
    const queryText = text.trim();
    if (!queryText) {
      setError("请输入搜索词，例如“老王”“报价”或“确认报价”。");
      return;
    }
    setSearching(true);
    setError(null);
    try {
      const response = await api.search({
        text: queryText,
        sourceKinds: filter === "all" ? null : [filter],
        dateFrom: dateFrom || null,
        dateTo: dateTo || null,
        limit: 30,
      });
      setResult(response);
    } catch (err) {
      setError(`搜索失败：${errorText(err)}`);
    } finally {
      setSearching(false);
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
            placeholder="搜索便签、待办与截图文字（如：老王 报价）"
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
            {FILTERS.map((item) => (
              <button
                key={item.value}
                type="button"
                className={`chip ${filter === item.value ? "active" : ""}`}
                aria-pressed={filter === item.value}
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
            “{result.query}” · {result.hits.length} 条结果 · 耗时 {result.elapsedMs} ms
            {result.normalizedTerms.length > 0
              ? ` · 词：${result.normalizedTerms.join(" / ")}`
              : ""}
          </p>
          {result.hits.length === 0 ? (
            <p className="empty-hint">没有找到匹配的记录。可尝试更短的中文关键词，或放宽日期范围。</p>
          ) : (
            <ul className="hit-list">
              {result.hits.map((hit) => (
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
                      {hit.exact ? <span className="exact-badge">精确</span> : null}
                    </span>
                    <span className="hit-snippet">{hit.snippet}</span>
                    <span className="hit-meta">
                      <span>{hit.date ?? "无日期"}</span>
                      <span>来源 ID {hit.sourceId.slice(0, 8)}</span>
                      <span>v{hit.sourceVersion}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <p className="empty-hint">
          本地检索索引包含便签标题与正文、独立待办和截图 OCR 文字。三字以上走 FTS5 trigram，短词由
          <code> instr </code>兜底。
        </p>
      )}
    </section>
  );
}

export default SearchPanel;
