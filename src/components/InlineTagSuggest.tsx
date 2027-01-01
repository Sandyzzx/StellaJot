import type { TagSummary } from "../ipc/types";
import { t } from "../lib/i18n";

export interface ActiveTagQuery {
  query: string;
  start: number;
  end: number;
}

export function applyInlineTagReplacement(
  text: string,
  q: ActiveTagQuery,
): { nextText: string; nextCaret: number } {
  const before = text.slice(0, q.start).replace(/[ \u3000]$/, "");
  const after = text.slice(q.end);
  const spacer = before.length > 0 && after.length > 0 && !/^\s/.test(after) ? " " : "";
  const nextText = `${before}${spacer}${after}`;
  const nextCaret = before.length + spacer.length;
  return { nextText, nextCaret };
}

export interface InlineTagSuggestProps {
  query: ActiveTagQuery | null;
  allTags: TagSummary[];
  existingTags: string[];
  onSelect: (tag: string) => void;
  className?: string;
}

/** 正文输入 `#` 时自动浮出的已有标签快捷补全胶囊条（便签 / 原位编辑 / 笔记大窗共用）。 */
export function InlineTagSuggest({
  query,
  allTags,
  existingTags,
  onSelect,
  className,
}: InlineTagSuggestProps) {
  if (!query || allTags.length === 0) return null;
  const needle = query.query.toLowerCase();
  const existingSet = new Set(existingTags.map((tag) => tag.toLowerCase()));
  const matched = allTags
    .filter(
      (item) =>
        !existingSet.has(item.tag.toLowerCase()) &&
        (!needle || item.tag.toLowerCase().includes(needle)),
    )
    .slice(0, 6);
  if (matched.length === 0) return null;

  return (
    <div
      className={className ? `quickbar-tag-suggest ${className}` : "quickbar-tag-suggest"}
      role="listbox"
      aria-label={t("已有标签补全", "Existing tag suggestions")}
    >
      <span className="quickbar-tag-suggest-label">{t("标签补全", "Tag suggestions")}</span>
      {matched.map((item) => (
        <button
          key={item.tag}
          type="button"
          className="quickbar-tag-suggest-chip"
          onMouseDown={(event) => {
            event.preventDefault();
            onSelect(item.tag);
          }}
        >
          #{item.tag}
        </button>
      ))}
    </div>
  );
}
