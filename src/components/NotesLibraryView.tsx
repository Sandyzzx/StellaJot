import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../ipc/client";
import { newOperationId, type Note, type TagSummary } from "../ipc/types";
import { resolveColorDef, type ColorConfig } from "../lib/colors";
import { checklistStats, toggleChecklistLine } from "../lib/checklist";
import { errorText } from "../lib/errors";
import { extractNoteHeading } from "../lib/markdown";
import { LongNoteBody } from "./LongNoteBody";
import { NoteCard } from "../windows/NoteCard";

export interface NotesLibraryViewProps {
  colorConfig: ColorConfig;
  initialTag?: string | null;
  expandedKeepTint?: boolean;
  onOpenNoteWindow: (noteId: string, large?: boolean) => void;
  onOpenExternalUrl: (url: string) => void;
  onChanged: () => void;
  onToast: (message: string, tone?: "success" | "error" | "info", detail?: string) => void;
}

type LibrarySubTab = "pinned" | "stream";

/**
 * 主面板「笔记 / 专题流」视图（§1 / §2 / §5）：
 * - 「常驻笔记」：脱离单日局限的沉淀长文笔记，一键 `+ 新建长笔记`；
 * - 「专题流」：显式 `#标签` 筛选，原样展示单一真源便签卡片（可直接勾选清单/标星/编辑），
 *   支持多选并按需触发「基于选中起草笔记」；
 * - 宽屏（≥ 760px，如鸿蒙平板 / 2in1 PC）自动展开左列表 + 右侧 640px 居中长文笔记双栏。
 */
export function NotesLibraryView({
  colorConfig,
  initialTag = null,
  expandedKeepTint = false,
  onOpenNoteWindow,
  onOpenExternalUrl,
  onChanged,
  onToast,
}: NotesLibraryViewProps) {
  const [subTab, setSubTab] = useState<LibrarySubTab>(initialTag ? "stream" : "pinned");
  const [selectedTag, setSelectedTag] = useState<string | null>(initialTag);
  const [tags, setTags] = useState<TagSummary[]>([]);
  const [notes, setNotes] = useState<Note[]>([]);
  const [loading, setLoading] = useState(true);
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [drafting, setDrafting] = useState(false);
  const [activeDesktopNoteId, setActiveDesktopNoteId] = useState<string | null>(null);

  useEffect(() => {
    if (initialTag) {
      setSubTab("stream");
      setSelectedTag(initialTag);
    }
  }, [initialTag]);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const onlyPinned = subTab === "pinned";
      const tagFilter = subTab === "stream" ? selectedTag : null;
      const [tagList, noteList] = await Promise.all([
        typeof api.listTags === "function" ? api.listTags().catch(() => []) : Promise.resolve([]),
        typeof api.listLibraryNotes === "function"
          ? api.listLibraryNotes(tagFilter, onlyPinned, 100, 0)
          : api.listNotes(100, 0, false),
      ]);
      setTags(Array.isArray(tagList) ? tagList : []);
      const validNotes = Array.isArray(noteList) ? noteList : [];
      setNotes(validNotes);
      setSelectedIds((prev) => prev.filter((id) => validNotes.some((n) => n.id === id)));
    } catch (err) {
      onToast("载入笔记库失败", "error", errorText(err));
    } finally {
      setLoading(false);
    }
  }, [onToast, selectedTag, subTab]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleCreateLongNote = async () => {
    try {
      const created = await api.createNote(newOperationId(), {
        title: "",
        body: "",
        color: "none",
        pinnedToLibrary: true,
        tags: selectedTag ? [selectedTag] : [],
        localOnly: false,
        searchable: true,
      });
      await loadData();
      onChanged();
      setActiveDesktopNoteId(created.id);
      if (typeof window === "undefined" || window.innerWidth < 760) {
        onOpenNoteWindow(created.id, true);
      }
      onToast("已新建常驻长笔记", "success");
    } catch (err) {
      onToast("新建长笔记失败", "error", errorText(err));
    }
  };

  const handleToggleStar = async (note: Note) => {
    try {
      const next = !note.pinnedToLibrary;
      await api.updateNote(newOperationId(), note.id, note.version, {
        pinnedToLibrary: next,
      });
      await loadData();
      onChanged();
      onToast(next ? "已沉淀为常驻笔记" : "已取消常驻笔记", "success");
    } catch (err) {
      onToast("更新常驻状态失败", "error", errorText(err));
    }
  };

  const handleToggleChecklist = async (note: Note, lineIndex: number) => {
    const { changed, nextText } = toggleChecklistLine(note.body, lineIndex);
    if (!changed) return;
    try {
      const updated = await api.updateNote(newOperationId(), note.id, note.version, {
        body: nextText,
      });
      setNotes((prev) => prev.map((n) => (n.id === updated.id ? updated : n)));
      onChanged();
    } catch (err) {
      onToast("更新清单失败", "error", errorText(err));
    }
  };

  const toggleSelectId = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const handleDraftFromSelection = async () => {
    if (selectedIds.length === 0 || drafting) return;
    setDrafting(true);
    try {
      const defaultTitle = selectedTag ? `${selectedTag} · 整理笔记` : undefined;
      const drafted = await api.draftNoteFromSelection(
        newOperationId(),
        selectedIds,
        defaultTitle ?? null,
      );
      setSelecting(false);
      setSelectedIds([]);
      setSubTab("pinned");
      await loadData();
      onChanged();
      setActiveDesktopNoteId(drafted.id);
      if (typeof window === "undefined" || window.innerWidth < 760) {
        onOpenNoteWindow(drafted.id, true);
      }
      onToast(`已基于 ${selectedIds.length} 条便签起草笔记`, "success");
    } catch (err) {
      onToast("起草笔记失败", "error", errorText(err));
    } finally {
      setDrafting(false);
    }
  };

  const handleCardOpen = (note: Note) => {
    if (selecting) {
      toggleSelectId(note.id);
      return;
    }
    setActiveDesktopNoteId(note.id);
    if (typeof window === "undefined" || window.innerWidth < 760) {
      onOpenNoteWindow(note.id, true);
    }
  };

  const activeNoteExists = useMemo(
    () => Boolean(activeDesktopNoteId && notes.some((n) => n.id === activeDesktopNoteId)),
    [activeDesktopNoteId, notes],
  );

  return (
    <section className="notes-library-view" aria-label="笔记与专题流">
      <div className="notes-library-pane-list">
        <header className="notes-library-head">
          <div className="notes-subtabs" role="tablist" aria-label="笔记子视图">
            <button
              type="button"
              role="tab"
              aria-selected={subTab === "pinned"}
              className={`notes-subtab ${subTab === "pinned" ? "active" : ""}`}
              onClick={() => {
                setSubTab("pinned");
                setSelecting(false);
                setSelectedIds([]);
              }}
            >
              ★ 常驻笔记
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === "stream"}
              className={`notes-subtab ${subTab === "stream" ? "active" : ""}`}
              onClick={() => setSubTab("stream")}
            >
              # 专题流
            </button>
          </div>
          <div className="notes-library-actions">
            {subTab === "stream" && notes.length > 0 ? (
              <button
                type="button"
                className={`btn tiny ${selecting ? "active" : ""}`}
                aria-pressed={selecting}
                onClick={() => {
                  setSelecting((v) => !v);
                  setSelectedIds([]);
                }}
              >
                {selecting ? "取消多选" : "多选整理"}
              </button>
            ) : null}
            <button
              type="button"
              className="btn tiny primary"
              aria-label="新建长笔记"
              onClick={() => void handleCreateLongNote()}
            >
              + 长笔记
            </button>
          </div>
        </header>

        {subTab === "stream" ? (
          <div className="notes-tag-strip" role="group" aria-label="按标签筛选专题流">
            <button
              type="button"
              className={`notes-tag-chip ${selectedTag === null ? "active" : ""}`}
              onClick={() => setSelectedTag(null)}
            >
              全部
            </button>
            {tags.map((item) => (
              <button
                key={item.tag}
                type="button"
                className={`notes-tag-chip ${selectedTag === item.tag ? "active" : ""}`}
                onClick={() =>
                  setSelectedTag((cur) => (cur === item.tag ? null : item.tag))
                }
              >
                <span>#{item.tag}</span>
                <span className="notes-tag-chip-count">{item.count}</span>
              </button>
            ))}
          </div>
        ) : null}

        {selecting ? (
          <div className="notes-selection-bar" role="region" aria-label="多选起草操作栏">
            <span>已选 {selectedIds.length} 条便签</span>
            <button
              type="button"
              className="btn tiny primary"
              disabled={selectedIds.length === 0 || drafting}
              onClick={() => void handleDraftFromSelection()}
            >
              {drafting ? "正在起草…" : "基于选中起草笔记"}
            </button>
          </div>
        ) : null}

        {loading ? (
          <p className="empty-hint">正在载入笔记…</p>
        ) : notes.length === 0 ? (
          <div className="notes-library-empty">
            <p className="empty-hint">
              {subTab === "pinned"
                ? "还没有常驻笔记。点右上角「+ 长笔记」，或在任意便签中点 ★ 沉淀为常驻笔记。"
                : selectedTag
                  ? `标签 #${selectedTag} 下暂时没有便签。`
                  : "输入时打下 #标签 + 空格，便签会自动聚拢为同一专题流。"}
            </p>
          </div>
        ) : (
          <ul className="notes-library-list">
            {notes.map((note) => {
              const extracted = extractNoteHeading(note.title, note.body);
              const clStats = checklistStats(note.body);
              const colorHex = resolveColorDef(note.color, colorConfig.colors)?.hex;
              const checked = selectedIds.includes(note.id);
              return (
                <li
                  key={note.id}
                  className={`library-note-card ${
                    activeDesktopNoteId === note.id ? "is-selected-pane" : ""
                  } ${checked ? "is-checked-select" : ""}`}
                  style={
                    colorHex
                      ? ({ "--note-tint": colorHex } as React.CSSProperties)
                      : undefined
                  }
                  onClick={() => handleCardOpen(note)}
                >
                  <div className="library-card-head">
                    {selecting ? (
                      <input
                        type="checkbox"
                        className="library-select-check"
                        checked={checked}
                        aria-label={`选择便签 ${extracted.heading || note.id}`}
                        onClick={(event) => event.stopPropagation()}
                        onChange={() => toggleSelectId(note.id)}
                      />
                    ) : null}
                    <div className="library-card-title-wrap">
                      {extracted.heading ? (
                        <h4 className="library-card-title">{extracted.heading}</h4>
                      ) : null}
                      <span className="library-card-date">
                        {note.day ?? "未定日期"}
                      </span>
                    </div>
                    <button
                      type="button"
                      className={`library-star-btn ${note.pinnedToLibrary ? "active" : ""}`}
                      aria-label={note.pinnedToLibrary ? "取消常驻笔记" : "沉淀为常驻笔记"}
                      title={note.pinnedToLibrary ? "取消常驻笔记" : "沉淀为常驻笔记"}
                      onClick={(event) => {
                        event.stopPropagation();
                        void handleToggleStar(note);
                      }}
                    >
                      {note.pinnedToLibrary ? "★" : "☆"}
                    </button>
                  </div>

                  <div className="library-card-body">
                    <LongNoteBody
                      text={
                        extracted.fromBodyFirstLine
                          ? extracted.bodyWithoutHeading || "（空正文）"
                          : note.body.trim() || "（空白笔记）"
                      }
                      interactiveChecklist={!selecting}
                      onToggleChecklistLine={(idx) => {
                        const offset = extracted.fromBodyFirstLine
                          ? note.body.replace(/\r\n/g, "\n").split("\n").length -
                            extracted.bodyWithoutHeading.split("\n").length
                          : 0;
                        void handleToggleChecklist(note, idx + offset);
                      }}
                      allowUrls={!selecting}
                      onOpenUrl={onOpenExternalUrl}
                      showOpenWindow={false}
                    />
                  </div>

                  <div className="library-card-foot">
                    {(note.tags ?? []).map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        className="library-mini-tag"
                        onClick={(event) => {
                          event.stopPropagation();
                          setSubTab("stream");
                          setSelectedTag(tag);
                        }}
                      >
                        #{tag}
                      </button>
                    ))}
                    {clStats.total > 0 ? (
                      <span className="checklist-progress-tag">
                        已完成 {clStats.done}/{clStats.total}
                      </span>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* 鸿蒙平板 / 2in1 PC 宽屏（≥ 760px）右侧直接承载 640px 居中长文笔记台 */}
      <div className="notes-library-pane-studio" aria-label="笔记预览与编辑台">
        {activeNoteExists && activeDesktopNoteId ? (
          <NoteCard
            key={activeDesktopNoteId}
            noteId={activeDesktopNoteId}
            standalone
            initialReading
            expandedKeepTint={expandedKeepTint}
            colorConfig={colorConfig}
            onDeleted={() => {
              setActiveDesktopNoteId(null);
              void loadData();
              onChanged();
            }}
          />
        ) : (
          <div className="notes-studio-placeholder">
            <p>在左侧选择一条笔记，或点击「+ 长笔记」开始沉浸式写作</p>
          </div>
        )}
      </div>
    </section>
  );
}
