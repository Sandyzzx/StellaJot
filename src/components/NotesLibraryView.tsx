import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "../ipc/client";
import { newOperationId, type Note, type NoteSourceLink, type TagSummary } from "../ipc/types";
import { resolveColorDef, type ColorConfig } from "../lib/colors";
import { checklistStats, toggleChecklistLine } from "../lib/checklist";
import { errorText } from "../lib/errors";
import { msToIsoDate } from "../lib/format";
import { extractNoteHeading } from "../lib/markdown";
import { LongNoteBody } from "./LongNoteBody";
import { NoteCard } from "../windows/NoteCard";

export type NotesLibrarySubTab = "notes" | "tags" | "topics";
const PAGE_SIZE = 50;
const MAX_SELECT_FOR_DRAFT = 50;

export interface NotesLibraryViewProps {
  colorConfig: ColorConfig;
  initialTag?: string | null;
  initialSubTab?: NotesLibrarySubTab | "pinned" | "stream";
  focusedNoteId?: string | null;
  refreshKey?: number;
  expandedKeepTint?: boolean;
  /** 当本地 BGE 记忆增强启用时，作为第三个平级子标签「✦ 脉络」直接展示。 */
  topicsNode?: ReactNode;
  /** 可选外部传入的便签 → 派生笔记关联表，减少重复 IPC 查询。 */
  derivedLinks?: NoteSourceLink[];
  onSubTabChange?: (tab: NotesLibrarySubTab) => void;
  onOpenNoteWindow: (noteId: string, large?: boolean) => void;
  onOpenExternalUrl: (url: string) => void;
  onChanged: () => void;
  onDraftCompleted?: (info: {
    opId: string;
    draftedNoteId: string;
    draftedTitle: string;
    sourceIds: string[];
  }) => void;
  onToast: (message: string, tone?: "success" | "error" | "info", detail?: string) => void;
}

function normalizeSubTab(raw?: NotesLibrarySubTab | "pinned" | "stream"): NotesLibrarySubTab {
  if (raw === "tags" || raw === "stream") return "tags";
  if (raw === "topics") return "topics";
  return "notes";
}

/**
 * 主面板「笔记」统一视图（v0.4.3 三平级架构）：
 * - 「全部笔记」：脱离单日的正式文档库，后端精准分页加载，一键 `+ 新建笔记`；
 * - 「# 标签」：跨便签与笔记的统一主题视图，同屏可折叠展示「笔记 (N)」与「便签 (M)」，
 *   多选「整理为笔记」仅勾选便签素材并建立双向来源关联；
 * - 「✦ 脉络」：本地 BGE 记忆增强开启时直达，关闭时自动隐藏；
 * - 宽屏（≥ 760px）自动展开左列表 + 右侧 640px 居中长文笔记双栏。
 */
export function NotesLibraryView({
  colorConfig,
  initialTag = null,
  initialSubTab,
  focusedNoteId = null,
  refreshKey = 0,
  expandedKeepTint = false,
  topicsNode,
  derivedLinks: externalDerivedLinks,
  onSubTabChange,
  onOpenNoteWindow,
  onOpenExternalUrl,
  onChanged,
  onDraftCompleted,
  onToast,
}: NotesLibraryViewProps) {
  const [subTab, setSubTab] = useState<NotesLibrarySubTab>(
    initialTag ? "tags" : normalizeSubTab(initialSubTab),
  );
  const [selectedNoteTag, setSelectedNoteTag] = useState<string | null>(null);
  const [selectedTag, setSelectedTag] = useState<string | null>(initialTag);

  // 全部笔记（后端精准过滤 kind="note" + 分页）
  const [allFormalNotes, setAllFormalNotes] = useState<Note[]>([]);
  const [notesHasMore, setNotesHasMore] = useState(false);
  const [loadingMoreNotes, setLoadingMoreNotes] = useState(false);

  // # 标签跨实体视图：笔记分区 + 便签分区（各自独立后端分页，互不挤占）
  const [tagFormalNotes, setTagFormalNotes] = useState<Note[]>([]);
  const [tagNotesHasMore, setTagNotesHasMore] = useState(false);
  const [tagStickies, setTagStickies] = useState<Note[]>([]);
  const [tagStickiesHasMore, setTagStickiesHasMore] = useState(false);
  const [loadingMoreTagNotes, setLoadingMoreTagNotes] = useState(false);
  const [loadingMoreTagStickies, setLoadingMoreTagStickies] = useState(false);
  const [notesSectionOpen, setNotesSectionOpen] = useState(true);
  const [stickiesSectionOpen, setStickiesSectionOpen] = useState(true);

  const [tags, setTags] = useState<TagSummary[]>([]);
  const [localDerivedLinks, setLocalDerivedLinks] = useState<NoteSourceLink[]>([]);
  const [loading, setLoading] = useState(true);
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [drafting, setDrafting] = useState(false);
  const [activeDesktopNoteId, setActiveDesktopNoteId] = useState<string | null>(focusedNoteId);

  useEffect(() => {
    if (initialTag) {
      setSubTab("tags");
      setSelectedTag(initialTag);
    }
  }, [initialTag]);

  useEffect(() => {
    if (initialSubTab) {
      setSubTab(normalizeSubTab(initialSubTab));
    }
  }, [initialSubTab]);

  useEffect(() => {
    if (focusedNoteId) {
      setActiveDesktopNoteId(focusedNoteId);
    }
  }, [focusedNoteId]);

  useEffect(() => {
    if (!topicsNode && subTab === "topics") {
      setSubTab("notes");
    }
  }, [topicsNode, subTab]);

  const onSubTabChangeRef = useRef(onSubTabChange);
  onSubTabChangeRef.current = onSubTabChange;

  useEffect(() => {
    onSubTabChangeRef.current?.(subTab);
  }, [subTab]);

  const fetchByKind = useCallback(
    async (tag: string | null, kind: "note" | "sticky", limit: number, offset: number): Promise<Note[]> => {
      if (typeof api.listLibraryNotes === "function") {
        const list = await api.listLibraryNotes(tag, kind === "note", limit, offset, kind);
        const valid = Array.isArray(list) ? list.filter((n) => n.deletedAt == null) : [];
        return kind === "note"
          ? valid.filter((n) => Boolean(n.pinnedToLibrary))
          : valid.filter((n) => !n.pinnedToLibrary);
      }
      const fallback = await api.listNotes(limit, offset, false);
      const valid = Array.isArray(fallback) ? fallback.filter((n) => n.deletedAt == null) : [];
      return valid.filter((n) => {
        const kindOk = kind === "note" ? Boolean(n.pinnedToLibrary) : !n.pinnedToLibrary;
        const tagOk = !tag || (n.tags ?? []).some((t) => t.toLowerCase() === tag.toLowerCase());
        return kindOk && tagOk;
      });
    },
    [],
  );

  const loadData = useCallback(async () => {
    if (subTab === "topics") {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const derivedPromise =
        externalDerivedLinks !== undefined
          ? Promise.resolve(externalDerivedLinks)
          : typeof api.listDerivedNotes === "function"
            ? api.listDerivedNotes(null).catch(() => [])
            : Promise.resolve([]);

      if (subTab === "notes") {
        const [noteList, tagList, derived] = await Promise.all([
          fetchByKind(selectedNoteTag, "note", PAGE_SIZE, 0),
          typeof api.listTags === "function" ? api.listTags().catch(() => []) : Promise.resolve([]),
          derivedPromise,
        ]);
        setAllFormalNotes(noteList);
        setNotesHasMore(noteList.length === PAGE_SIZE);
        setTags(Array.isArray(tagList) ? tagList : []);
        setLocalDerivedLinks(Array.isArray(derived) ? derived : []);
      } else {
        const [tagList, formalList, stickyList, derived] = await Promise.all([
          typeof api.listTags === "function" ? api.listTags().catch(() => []) : Promise.resolve([]),
          fetchByKind(selectedTag, "note", PAGE_SIZE, 0),
          fetchByKind(selectedTag, "sticky", PAGE_SIZE, 0),
          derivedPromise,
        ]);
        setTags(Array.isArray(tagList) ? tagList : []);
        setTagFormalNotes(formalList);
        setTagNotesHasMore(formalList.length === PAGE_SIZE);
        setTagStickies(stickyList);
        setTagStickiesHasMore(stickyList.length === PAGE_SIZE);
        setLocalDerivedLinks(Array.isArray(derived) ? derived : []);
        setSelectedIds((prev) => prev.filter((id) => stickyList.some((n) => n.id === id)));
      }
    } catch (err) {
      onToast("载入笔记失败", "error", errorText(err));
    } finally {
      setLoading(false);
    }
  }, [externalDerivedLinks, fetchByKind, onToast, selectedNoteTag, selectedTag, subTab]);

  useEffect(() => {
    void loadData();
  }, [loadData, refreshKey]);

  const effectiveDerivedLinks = externalDerivedLinks ?? localDerivedLinks;

  const derivedBySourceId = useMemo(() => {
    const map = new Map<string, NoteSourceLink[]>();
    for (const link of effectiveDerivedLinks) {
      const list = map.get(link.sourceNoteId);
      if (list) {
        if (!list.some((item) => item.noteId === link.noteId)) {
          list.push(link);
        }
      } else {
        map.set(link.sourceNoteId, [link]);
      }
    }
    return map;
  }, [effectiveDerivedLinks]);

  const handleLoadMoreAllNotes = async () => {
    if (loadingMoreNotes) return;
    setLoadingMoreNotes(true);
    try {
      const more = await fetchByKind(selectedNoteTag, "note", PAGE_SIZE, allFormalNotes.length);
      setAllFormalNotes((prev) => {
        const seen = new Set(prev.map((n) => n.id));
        return [...prev, ...more.filter((n) => !seen.has(n.id))];
      });
      setNotesHasMore(more.length === PAGE_SIZE);
    } catch (err) {
      onToast("加载更多笔记失败", "error", errorText(err));
    } finally {
      setLoadingMoreNotes(false);
    }
  };

  const handleLoadMoreTagNotes = async () => {
    if (loadingMoreTagNotes) return;
    setLoadingMoreTagNotes(true);
    try {
      const more = await fetchByKind(selectedTag, "note", PAGE_SIZE, tagFormalNotes.length);
      setTagFormalNotes((prev) => {
        const seen = new Set(prev.map((n) => n.id));
        return [...prev, ...more.filter((n) => !seen.has(n.id))];
      });
      setTagNotesHasMore(more.length === PAGE_SIZE);
    } catch (err) {
      onToast("加载更多笔记失败", "error", errorText(err));
    } finally {
      setLoadingMoreTagNotes(false);
    }
  };

  const handleLoadMoreTagStickies = async () => {
    if (loadingMoreTagStickies) return;
    setLoadingMoreTagStickies(true);
    try {
      const more = await fetchByKind(selectedTag, "sticky", PAGE_SIZE, tagStickies.length);
      setTagStickies((prev) => {
        const seen = new Set(prev.map((n) => n.id));
        return [...prev, ...more.filter((n) => !seen.has(n.id))];
      });
      setTagStickiesHasMore(more.length === PAGE_SIZE);
    } catch (err) {
      onToast("加载更多便签失败", "error", errorText(err));
    } finally {
      setLoadingMoreTagStickies(false);
    }
  };

  const noteTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const note of allFormalNotes) {
      for (const tag of note.tags ?? []) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    if (selectedNoteTag && !counts.has(selectedNoteTag)) {
      counts.set(selectedNoteTag, allFormalNotes.length);
    }
    return Array.from(counts.entries())
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  }, [allFormalNotes, selectedNoteTag]);

  const activeList = useMemo(() => {
    if (subTab === "notes") return allFormalNotes;
    if (subTab === "tags") return [...tagFormalNotes, ...tagStickies];
    return [];
  }, [allFormalNotes, subTab, tagFormalNotes, tagStickies]);

  const handleCreateLongNote = async () => {
    try {
      const initialTags =
        subTab === "notes"
          ? selectedNoteTag
            ? [selectedNoteTag]
            : []
          : selectedTag
            ? [selectedTag]
            : [];
      const created = await api.createNote(newOperationId(), {
        title: "",
        body: "",
        color: "none",
        pinnedToLibrary: true,
        tags: initialTags,
        localOnly: false,
        searchable: true,
      });
      setSubTab("notes");
      setSelectedNoteTag(null);
      await loadData();
      onChanged();
      setActiveDesktopNoteId(created.id);
      if (typeof window === "undefined" || window.innerWidth < 760) {
        onOpenNoteWindow(created.id, true);
      }
      onToast("已新建笔记", "success");
    } catch (err) {
      onToast("新建笔记失败", "error", errorText(err));
    }
  };

  const handleToggleChecklist = async (note: Note, lineIndex: number) => {
    const { changed, nextText } = toggleChecklistLine(note.body, lineIndex);
    if (!changed) return;
    try {
      const updated = await api.updateNote(newOperationId(), note.id, note.version, {
        body: nextText,
      });
      setAllFormalNotes((prev) => prev.map((n) => (n.id === updated.id ? updated : n)));
      setTagFormalNotes((prev) => prev.map((n) => (n.id === updated.id ? updated : n)));
      setTagStickies((prev) => prev.map((n) => (n.id === updated.id ? updated : n)));
      onChanged();
    } catch (err) {
      onToast("更新清单失败", "error", errorText(err));
    }
  };

  const toggleSelectId = (id: string) => {
    setSelectedIds((prev) => {
      if (prev.includes(id)) {
        return prev.filter((item) => item !== id);
      }
      if (prev.length >= MAX_SELECT_FOR_DRAFT) {
        onToast(`单次最多选择 ${MAX_SELECT_FOR_DRAFT} 条便签，请分批整理`, "info");
        return prev;
      }
      return [...prev, id];
    });
  };

  const handleDraftFromSelection = async () => {
    if (selectedIds.length === 0 || drafting) return;
    if (selectedIds.length > MAX_SELECT_FOR_DRAFT) {
      onToast(`单次最多整理 ${MAX_SELECT_FOR_DRAFT} 条便签，请分批选择`, "error");
      return;
    }
    setDrafting(true);
    try {
      const opId = newOperationId();
      const sourceIds = [...selectedIds];
      const defaultTitle = selectedTag ? `${selectedTag} · 整理笔记` : undefined;
      const drafted = await api.draftNoteFromSelection(
        opId,
        sourceIds,
        defaultTitle ?? null,
      );
      setSelecting(false);
      setSelectedIds([]);
      setSubTab("notes");
      setSelectedNoteTag(null);
      await loadData();
      onChanged();
      setActiveDesktopNoteId(drafted.id);
      if (typeof window === "undefined" || window.innerWidth < 760) {
        onOpenNoteWindow(drafted.id, true);
      }
      if (onDraftCompleted) {
        onDraftCompleted({
          opId,
          draftedNoteId: drafted.id,
          draftedTitle: drafted.title || "整理笔记",
          sourceIds,
        });
      } else {
        onToast(`已基于 ${sourceIds.length} 条便签整理为笔记`, "success");
      }
    } catch (err) {
      onToast("整理为笔记失败", "error", errorText(err));
    } finally {
      setDrafting(false);
    }
  };

  const handleOpenDerivedNote = (noteId: string) => {
    setActiveDesktopNoteId(noteId);
    if (typeof window === "undefined" || window.innerWidth < 760) {
      onOpenNoteWindow(noteId, true);
    }
  };

  const handleCardOpen = (note: Note, mode: "notes" | "stickies") => {
    if (mode === "stickies" && selecting) {
      toggleSelectId(note.id);
      return;
    }
    setActiveDesktopNoteId(note.id);
    if (typeof window === "undefined" || window.innerWidth < 760) {
      onOpenNoteWindow(note.id, mode === "notes");
    }
  };

  const activeNoteExists = useMemo(
    () => Boolean(activeDesktopNoteId && activeList.some((n) => n.id === activeDesktopNoteId)),
    [activeDesktopNoteId, activeList],
  );

  const renderNoteCardList = (list: Note[], mode: "notes" | "stickies", emptyText: string) => {
    if (list.length === 0) {
      return (
        <div className="notes-library-empty">
          <p className="empty-hint">{emptyText}</p>
        </div>
      );
    }
    return (
      <ul className="notes-library-list">
        {list.map((note) => {
          const extracted = extractNoteHeading(note.title, note.body);
          const clStats = checklistStats(note.body);
          const colorHex = resolveColorDef(note.color, colorConfig.colors)?.hex;
          const checked = mode === "stickies" && selectedIds.includes(note.id);
          const derivedList = mode === "stickies" ? (derivedBySourceId.get(note.id) ?? []) : [];
          const dateDisplay =
            mode === "notes"
              ? msToIsoDate(note.updatedAt || note.createdAt)
              : note.day ?? msToIsoDate(note.createdAt);
          return (
            <li
              key={note.id}
              className={`library-note-card ${
                activeDesktopNoteId === note.id ? "is-selected-pane" : ""
              } ${checked ? "is-checked-select" : ""} ${
                mode === "stickies" && note.completedAt != null ? "is-sticky-completed" : ""
              }`}
              style={
                colorHex
                  ? ({ "--note-tint": colorHex } as React.CSSProperties)
                  : undefined
              }
              onClick={() => handleCardOpen(note, mode)}
            >
              <div className="library-card-head">
                {mode === "stickies" && selecting ? (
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
                  ) : mode === "notes" ? (
                    <h4 className="library-card-title is-untitled">无标题笔记</h4>
                  ) : null}
                  <span className="library-card-date">{dateDisplay}</span>
                </div>
                {mode === "stickies" && note.completedAt != null ? (
                  <span className="library-done-badge">已完成</span>
                ) : null}
                {mode === "stickies" && selecting && derivedList.length > 0 ? (
                  <span className="library-organized-badge">已整理</span>
                ) : null}
              </div>

              <div className="library-card-body">
                <LongNoteBody
                  text={
                    extracted.fromBodyFirstLine
                      ? extracted.bodyWithoutHeading || "（空正文）"
                      : note.body.trim() || "（空白内容）"
                  }
                  interactiveChecklist={!(mode === "stickies" && selecting)}
                  onToggleChecklistLine={(idx) => {
                    const offset = extracted.fromBodyFirstLine
                      ? note.body.replace(/\r\n/g, "\n").split("\n").length -
                        extracted.bodyWithoutHeading.split("\n").length
                      : 0;
                    void handleToggleChecklist(note, idx + offset);
                  }}
                  allowUrls={!(mode === "stickies" && selecting)}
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
                      if (subTab === "notes") {
                        setSelectedNoteTag((cur) => (cur === tag ? null : tag));
                      } else {
                        setSelectedTag((cur) => (cur === tag ? null : tag));
                      }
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

              {derivedList.length > 0 ? (
                <div
                  className="sticky-provenance-row"
                  onClick={(event) => event.stopPropagation()}
                >
                  {derivedList.slice(0, 2).map((link) => (
                    <button
                      key={link.noteId}
                      type="button"
                      className="sticky-provenance-link"
                      title={`打开整理笔记《${link.noteTitle}》`}
                      onClick={() => handleOpenDerivedNote(link.noteId)}
                    >
                      ↗ 已整理至《{link.noteTitle}》
                    </button>
                  ))}
                  {derivedList.length > 2 ? (
                    <span className="sticky-provenance-more">+{derivedList.length - 2} 篇</span>
                  ) : null}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    );
  };

  return (
    <section className="notes-library-view" aria-label="笔记库与标签">
      <div className="notes-library-pane-list">
        <header className="notes-library-head">
          <div className="notes-subtabs" role="tablist" aria-label="笔记子视图">
            <button
              type="button"
              role="tab"
              aria-selected={subTab === "notes"}
              className={`notes-subtab ${subTab === "notes" ? "active" : ""}`}
              onClick={() => {
                setSubTab("notes");
                setSelecting(false);
                setSelectedIds([]);
              }}
            >
              全部笔记
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === "tags"}
              className={`notes-subtab ${subTab === "tags" ? "active" : ""}`}
              onClick={() => setSubTab("tags")}
            >
              # 标签
            </button>
            {topicsNode ? (
              <button
                type="button"
                role="tab"
                aria-selected={subTab === "topics"}
                className={`notes-subtab ${subTab === "topics" ? "active" : ""}`}
                onClick={() => {
                  setSubTab("topics");
                  setSelecting(false);
                  setSelectedIds([]);
                }}
              >
                ✦ 脉络
              </button>
            ) : null}
          </div>
          <div className="notes-library-actions">
            <button
              type="button"
              className="btn tiny primary"
              aria-label="新建笔记"
              onClick={() => void handleCreateLongNote()}
            >
              + 新建笔记
            </button>
          </div>
        </header>

        {subTab === "notes" ? (
          <div className="notes-all-panel">
            {noteTags.length > 0 ? (
              <div className="notes-tag-strip" role="group" aria-label="按标签筛选笔记">
                <button
                  type="button"
                  className={`notes-tag-chip ${selectedNoteTag === null ? "active" : ""}`}
                  onClick={() => setSelectedNoteTag(null)}
                >
                  全部
                </button>
                {noteTags.map((item) => (
                  <button
                    key={item.tag}
                    type="button"
                    className={`notes-tag-chip ${selectedNoteTag === item.tag ? "active" : ""}`}
                    onClick={() =>
                      setSelectedNoteTag((cur) => (cur === item.tag ? null : item.tag))
                    }
                  >
                    <span>#{item.tag}</span>
                    <span className="notes-tag-chip-count">{item.count}</span>
                  </button>
                ))}
              </div>
            ) : null}
            {loading ? (
              <p className="empty-hint">正在载入…</p>
            ) : (
              <>
                {renderNoteCardList(
                  allFormalNotes,
                  "notes",
                  selectedNoteTag
                    ? `标签 #${selectedNoteTag} 下暂时没有笔记。`
                    : "还没有正式笔记。点右上角「+ 新建笔记」，或在「# 标签」里把多条便签一键整理为笔记。",
                )}
                {notesHasMore ? (
                  <button
                    type="button"
                    className="btn tiny notes-load-more-btn"
                    disabled={loadingMoreNotes}
                    onClick={() => void handleLoadMoreAllNotes()}
                  >
                    {loadingMoreNotes ? "正在加载…" : "加载更多笔记"}
                  </button>
                ) : null}
              </>
            )}
          </div>
        ) : subTab === "tags" ? (
          <div className="notes-tags-panel">
            <div className="notes-tag-strip" role="group" aria-label="按标签查看笔记与便签">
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

            {loading ? (
              <p className="empty-hint">正在载入…</p>
            ) : (
              <div className="tag-cross-sections">
                {/* 分区一：正式笔记（只读浏览，不参与“多选整理”） */}
                <section className="tag-group-section" aria-label="标签下的正式笔记">
                  <div className="tag-group-head">
                    <button
                      type="button"
                      className="tag-group-toggle"
                      aria-expanded={notesSectionOpen}
                      onClick={() => setNotesSectionOpen((v) => !v)}
                    >
                      <span className="tag-group-caret" aria-hidden="true">
                        {notesSectionOpen ? "▾" : "▸"}
                      </span>
                      <span className="tag-group-title">笔记</span>
                      <span className="tag-group-count">{tagFormalNotes.length}</span>
                    </button>
                  </div>
                  {notesSectionOpen ? (
                    <>
                      {renderNoteCardList(
                        tagFormalNotes,
                        "notes",
                        selectedTag
                          ? `标签 #${selectedTag} 下暂无正式笔记。`
                          : "暂无正式笔记。",
                      )}
                      {tagNotesHasMore ? (
                        <button
                          type="button"
                          className="btn tiny notes-load-more-btn"
                          disabled={loadingMoreTagNotes}
                          onClick={() => void handleLoadMoreTagNotes()}
                        >
                          {loadingMoreTagNotes ? "正在加载…" : "加载更多笔记"}
                        </button>
                      ) : null}
                    </>
                  ) : null}
                </section>

                {/* 分区二：便签素材（支持多选整理为笔记，上限 50 条显式提醒） */}
                <section className="tag-group-section" aria-label="标签下的便签素材">
                  <div className="tag-group-head">
                    <button
                      type="button"
                      className="tag-group-toggle"
                      aria-expanded={stickiesSectionOpen}
                      onClick={() => setStickiesSectionOpen((v) => !v)}
                    >
                      <span className="tag-group-caret" aria-hidden="true">
                        {stickiesSectionOpen ? "▾" : "▸"}
                      </span>
                      <span className="tag-group-title">便签</span>
                      <span className="tag-group-count">{tagStickies.length}</span>
                    </button>
                    {tagStickies.length > 0 ? (
                      <button
                        type="button"
                        className={`btn tiny ${selecting ? "active" : ""}`}
                        aria-pressed={selecting}
                        onClick={() => {
                          setStickiesSectionOpen(true);
                          setSelecting((v) => !v);
                          setSelectedIds([]);
                        }}
                      >
                        {selecting ? "取消多选" : "多选整理"}
                      </button>
                    ) : null}
                  </div>

                  {selecting ? (
                    <div className="notes-selection-bar" role="region" aria-label="多选整理操作栏">
                      <span>
                        已选 {selectedIds.length} / {MAX_SELECT_FOR_DRAFT} 条便签
                      </span>
                      <button
                        type="button"
                        className="btn tiny primary"
                        disabled={selectedIds.length === 0 || drafting}
                        onClick={() => void handleDraftFromSelection()}
                      >
                        {drafting ? "正在整理…" : "整理为笔记"}
                      </button>
                    </div>
                  ) : null}

                  {stickiesSectionOpen ? (
                    <>
                      {renderNoteCardList(
                        tagStickies,
                        "stickies",
                        selectedTag
                          ? `标签 #${selectedTag} 下暂时没有便签。`
                          : "还没有便签。随手记录时打下 #标签 + 空格，即可在此按主题查看并整理为笔记。",
                      )}
                      {tagStickiesHasMore ? (
                        <button
                          type="button"
                          className="btn tiny notes-load-more-btn"
                          disabled={loadingMoreTagStickies}
                          onClick={() => void handleLoadMoreTagStickies()}
                        >
                          {loadingMoreTagStickies ? "正在加载…" : "加载更多便签"}
                        </button>
                      ) : null}
                    </>
                  ) : null}
                </section>
              </div>
            )}
          </div>
        ) : (
          <div className="notes-auto-topics-pane" aria-label="智能脉络视图">
            {topicsNode}
          </div>
        )}
      </div>

      {/* 宽屏（≥ 760px）右侧直接承载 640px 居中长文笔记台 */}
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
            <p>在左侧选择一篇笔记，或点击「+ 新建笔记」开始沉浸式写作</p>
          </div>
        )}
      </div>
    </section>
  );
}
