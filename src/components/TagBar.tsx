import { useMemo, useRef, useState } from "react";
import type { TagSummary } from "../ipc/types";
import { t } from "../lib/i18n";
import { cleanTagToken, isValidTagName, normalizeTags } from "../lib/markdown";

export interface TagBarProps {
  tags: string[];
  suggestions?: TagSummary[];
  editable?: boolean;
  compact?: boolean;
  onChange?: (nextTags: string[]) => void;
  onClickTag?: (tag: string) => void;
}

/**
 * 结构化标签胶囊栏（§3.1）：
 * - 独立于 Markdown 正文存储，彻底避免 `#标签` 污染正文或与 `# 标题` 冲突；
 * - 支持内联 `+ 标签` 输入与已有标签实时补全，回车/空格/失焦即刻挂载。
 */
export function TagBar({
  tags,
  suggestions = [],
  editable = false,
  compact = false,
  onChange,
  onClickTag,
}: TagBarProps) {
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);

  const normalizedCurrent = useMemo(() => normalizeTags(tags), [tags]);

  const filteredSuggestions = useMemo(() => {
    const q = cleanTagToken(draft).toLowerCase();
    const currentSet = new Set(normalizedCurrent.map((t) => t.toLowerCase()));
    return suggestions
      .filter((item) => !currentSet.has(item.tag.toLowerCase()))
      .filter((item) => (!q ? true : item.tag.toLowerCase().includes(q)))
      .slice(0, 6);
  }, [draft, normalizedCurrent, suggestions]);

  const commitDraft = (rawValue?: string) => {
    const raw = rawValue ?? draft;
    if (!isValidTagName(raw)) {
      setDraft("");
      setAdding(false);
      return;
    }
    const next = normalizeTags([...normalizedCurrent, raw]);
    setDraft("");
    setAdding(false);
    if (next.length !== normalizedCurrent.length || next.some((v, i) => v !== normalizedCurrent[i])) {
      onChange?.(next);
    }
  };

  const removeTag = (target: string) => {
    const next = normalizedCurrent.filter((t) => t.toLowerCase() !== target.toLowerCase());
    onChange?.(next);
  };

  if (normalizedCurrent.length === 0 && !editable) {
    return null;
  }

  return (
    <div
      className={`tag-bar ${compact ? "is-compact" : ""}`}
      aria-label={t("标签", "Tags")}
      onClick={(event) => event.stopPropagation()}
    >
      {normalizedCurrent.map((tag) => (
        <span key={tag} className="tag-pill">
          {onClickTag ? (
            <button
              type="button"
              className="tag-pill-btn"
              onClick={(event) => {
                event.stopPropagation();
                onClickTag(tag);
              }}
            >
              #{tag}
            </button>
          ) : (
            <span className="tag-pill-text">#{tag}</span>
          )}
          {editable ? (
            <button
              type="button"
              className="tag-pill-remove"
              aria-label={t(`移除标签 ${tag}`, `Remove tag ${tag}`)}
              title={t(`移除标签 #${tag}`, `Remove tag #${tag}`)}
              onClick={(event) => {
                event.stopPropagation();
                removeTag(tag);
              }}
            >
              ×
            </button>
          ) : null}
        </span>
      ))}

      {editable ? (
        adding ? (
          <div className="tag-add-wrap">
            <input
              ref={inputRef}
              type="text"
              className="tag-add-input"
              aria-label={t("输入标签名", "Enter tag name")}
              placeholder={t("标签名…", "Tag name…")}
              value={draft}
              maxLength={26}
              autoFocus
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " " || event.key === ",") {
                  event.preventDefault();
                  event.stopPropagation();
                  commitDraft();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setDraft("");
                  setAdding(false);
                }
              }}
              onBlur={() => {
                if (draft.trim()) {
                  commitDraft();
                } else {
                  setAdding(false);
                }
              }}
            />
            {filteredSuggestions.length > 0 ? (
              <div
                className="tag-suggest-menu"
                role="listbox"
                aria-label={t("已有标签建议", "Existing tag suggestions")}
              >
                {filteredSuggestions.map((item) => (
                  <button
                    key={item.tag}
                    type="button"
                    className="tag-suggest-item"
                    onMouseDown={(event) => {
                      event.preventDefault();
                      commitDraft(item.tag);
                    }}
                  >
                    <span>#{item.tag}</span>
                    <span className="tag-suggest-count">{item.count}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : (
          <button
            type="button"
            className="tag-add-btn"
            aria-label={t("添加标签", "Add tag")}
            onClick={(event) => {
              event.stopPropagation();
              setAdding(true);
              requestAnimationFrame(() => inputRef.current?.focus());
            }}
          >
            {t("+ 标签", "+ Tag")}
          </button>
        )
      ) : null}
    </div>
  );
}
