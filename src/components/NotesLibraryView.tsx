import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "../ipc/client";
import { newOperationId, type Note, type NoteSourceLink, type TagSummary } from "../ipc/types";
import { resolveColorDef, type ColorConfig } from "../lib/colors";
import { checklistStats, toggleChecklistLine } from "../lib/checklist";
import { errorText } from "../lib/errors";
import { msToIsoDate, todayIso } from "../lib/format";
import { extractNoteHeading } from "../lib/markdown";
import { getPlatformCapabilities } from "../platform/bridge";
import { usePointerReorder } from "../hooks/usePointerReorder";
import { LongNoteBody } from "./LongNoteBody";
import { TagBar } from "./TagBar";
import { NoteCard } from "../windows/NoteCard";

export type NotesLibrarySubTab = "notes" | "tags" | "topics";
export type LibrarySortMode = "time" | "manual";

const PAGE_SIZE = 50;
const MAX_SELECT_FOR_DRAFT = 50;

function splitPaneMinWidth(): number {
  return getPlatformCapabilities().platform === "harmonyos-mobile" ? 620 : 760;
}

export interface NotesLibraryViewProps {
  colorConfig: ColorConfig;
  initialTag?: string | null;
  initialSubTab?: NotesLibrarySubTab | "pinned" | "stream";
  focusedNoteId?: string | null;
  refreshKey?: number;
  expandedKeepTint?: boolean;
  librarySort?: LibrarySortMode;
  onLibrarySortChange?: (next: LibrarySortMode) => void;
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
  onUndoableToast?: (message: string, opId: string) => void;
  onToast: (message: string, tone?: "success" | "error" | "info", detail?: string) => void;
}

function normalizeSubTab(raw?: NotesLibrarySubTab | "pinned" | "stream"): NotesLibrarySubTab {
  if (raw === "tags" || raw === "stream") return "tags";
  if (raw === "topics") return "topics";
  return "notes";
}

/**
 * 主面板「笔记」统一视图（v0.4.4 三平级架构）：
 * - 「全部笔记」：脱离单日的正式文档库，支持最近编辑 / 手动拖拽排序、后端分页加载与一键 `+ 新建笔记`；
 * - 「# 标签」：跨便签与笔记的统一主题视图，同屏可折叠展示「笔记 (N)」与「便签 (M)」，
 *   支持按需展开「管理」态进行单标签重命名与批量移除标签（单事务可撤销），多选「整理为笔记」仅勾选便签素材；
 * - 「✦ 脉络」：本地 BGE 记忆增强开启时直达，关闭时自动隐藏；
 * - 宽屏（≥ 760px）自动展开左列表 + 右侧 640px 居中长文笔记双栏（内嵌模式绝不销毁主窗）。
 */
export function NotesLibraryView({
  colorConfig,
  initialTag = null,
  initialSubTab,
  focusedNoteId = null,
  refreshKey = 0,
  expandedKeepTint = false,
  librarySort = "time",
  onLibrarySortChange,
  topicsNode,
  derivedLinks: externalDerivedLinks,
  onSubTabChange,
  onOpenNoteWindow,
  onOpenExternalUrl,
  onChanged,
  onDraftCompleted,
  onUndoableToast,
  onToast,
}: NotesLibraryViewProps) {
  const [subTab, setSubTab] = useState<NotesLibrarySubTab>(
    initialTag ? "tags" : normalizeSubTab(initialSubTab),
  );
  const [selectedNoteTag, setSelectedNoteTag] = useState<string | null>(null);
  const [selectedTag, setSelectedTag] = useState<string | null>(initialTag);

  // 全部笔记（后端精准过滤 kind="note" + 分页 + 手动拖拽排序）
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

  // 标签管理态（单标签重命名 + 批量移除标签）
  const [managingTags, setManagingTags] = useState(false);
  const [selectedManageTags, setSelectedManageTags] = useState<string[]>([]);
  const [renamingTag, setRenamingTag] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [tagMutating, setTagMutating] = useState(false);

  const [tags, setTags] = useState<TagSummary[]>([]);
  const [localDerivedLinks, setLocalDerivedLinks] = useState<NoteSourceLink[]>([]);
  const [loading, setLoading] = useState(true);
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [drafting, setDrafting] = useState(false);
  const [activeDesktopNoteId, setActiveDesktopNoteId] = useState<string | null>(focusedNoteId);
  const [moreMenuId, setMoreMenuId] = useState<string | null>(null);
  const [tagEditingNoteId, setTagEditingNoteId] = useState<string | null>(null);

  useEffect(() => {
    if (!moreMenuId) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest(".a3-card-more")) {
        setMoreMenuId(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMoreMenuId(null);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [moreMenuId]);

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
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  useEffect(() => {
    onSubTabChangeRef.current?.(subTab);
  }, [subTab]);

  const fetchByKind = useCallback(
    async (
      tag: string | null,
      kind: "note" | "sticky",
      limit: number,
      offset: number,
      taggedOnly = false,
    ): Promise<Note[]> => {
      const hasTags = (n: Note) => !taggedOnly || (n.tags ?? []).length > 0;
      if (typeof api.listLibraryNotes === "function") {
        const list = await api.listLibraryNotes(tag, kind === "note", limit, offset, kind, taggedOnly);
        const valid = Array.isArray(list) ? list.filter((n) => n.deletedAt == null) : [];
        return kind === "note"
          ? valid.filter((n) => Boolean(n.pinnedToLibrary) && hasTags(n))
          : valid.filter((n) => !n.pinnedToLibrary && hasTags(n));
      }
      const fallback = await api.listNotes(limit, offset, false);
      const valid = Array.isArray(fallback) ? fallback.filter((n) => n.deletedAt == null) : [];
      return valid.filter((n) => {
        const kindOk = kind === "note" ? Boolean(n.pinnedToLibrary) : !n.pinnedToLibrary;
        const tagOk = !tag || (n.tags ?? []).some((t) => t.toLowerCase() === tag.toLowerCase());
        return kindOk && tagOk && hasTags(n);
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
          fetchByKind(selectedTag, "note", PAGE_SIZE, 0, true),
          fetchByKind(selectedTag, "sticky", PAGE_SIZE, 0, true),
          derivedPromise,
        ]);
        const validTags = Array.isArray(tagList) ? tagList : [];
        setTags(validTags);
        setSelectedManageTags((prev) =>
          prev.filter((tag) => validTags.some((item) => item.tag === tag)),
        );
        if (validTags.length === 0) {
          setManagingTags(false);
          setRenamingTag(null);
        }
        setTagFormalNotes(formalList);
        setTagNotesHasMore(formalList.length === PAGE_SIZE);
        setTagStickies(stickyList);
        setTagStickiesHasMore(stickyList.length === PAGE_SIZE);
        setLocalDerivedLinks(Array.isArray(derived) ? derived : []);
        setSelectedIds((prev) => prev.filter((id) => stickyList.some((n) => n.id === id)));
      }
    } catch (err) {
      onToastRef.current("载入笔记失败", "error", errorText(err));
    } finally {
      setLoading(false);
    }
  }, [externalDerivedLinks, fetchByKind, selectedNoteTag, selectedTag, subTab]);

  useEffect(() => {
    void loadData();
  }, [loadData, refreshKey, librarySort]);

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

  const orderedFormalNotes = useMemo(() => {
    const copy = [...allFormalNotes];
    if (librarySort === "manual") {
      copy.sort((a, b) => {
        const ao = a.sortOrder ?? Number.POSITIVE_INFINITY;
        const bo = b.sortOrder ?? Number.POSITIVE_INFINITY;
        if (ao !== bo) return ao - bo;
        return (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt) || b.id.localeCompare(a.id);
      });
    } else {
      copy.sort(
        (a, b) =>
          (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt) || b.id.localeCompare(a.id),
      );
    }
    return copy;
  }, [allFormalNotes, librarySort]);

  const canReorderFormalNotes =
    subTab === "notes" && selectedNoteTag === null && orderedFormalNotes.length > 1;

  const handleReorderFormalNotes = useCallback(
    async (orderedIds: string[]) => {
      if (typeof api.reorderNotes !== "function") return;
      const opId = newOperationId();
      const switchedToManual = librarySort !== "manual";
      // 乐观更新本地顺序，消除拖拽落点闪烁
      const orderRank = new Map(orderedIds.map((id, idx) => [id, (idx + 1) * 1000]));
      setAllFormalNotes((prev) =>
        prev.map((n) => (orderRank.has(n.id) ? { ...n, sortOrder: orderRank.get(n.id)! } : n)),
      );
      try {
        await api.reorderNotes(opId, orderedIds);
        if (switchedToManual) {
          onLibrarySortChange?.("manual");
        }
        await loadData();
        onChanged();
        const msg = switchedToManual ? "已切换为手动排序" : "已更新笔记顺序";
        if (onUndoableToast) onUndoableToast(msg, opId);
        else onToast(msg, "success");
      } catch (err) {
        await loadData();
        onToast("保存笔记排序失败", "error", errorText(err));
      }
    },
    [librarySort, loadData, onChanged, onLibrarySortChange, onToast, onUndoableToast],
  );

  const notesReorder = usePointerReorder({
    items: orderedFormalNotes,
    getId: (n) => n.id,
    disabled: !canReorderFormalNotes,
    onCommit: handleReorderFormalNotes,
  });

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
      const more = await fetchByKind(selectedTag, "note", PAGE_SIZE, tagFormalNotes.length, true);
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
      const more = await fetchByKind(selectedTag, "sticky", PAGE_SIZE, tagStickies.length, true);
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
    if (subTab === "notes") return orderedFormalNotes;
    if (subTab === "tags") return [...tagFormalNotes, ...tagStickies];
    return [];
  }, [orderedFormalNotes, subTab, tagFormalNotes, tagStickies]);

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
      if (typeof window === "undefined" || window.innerWidth < splitPaneMinWidth()) {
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

  const handleTogglePinKind = async (note: Note) => {
    const nextPinned = !note.pinnedToLibrary;
    const opId = newOperationId();
    try {
      await api.updateNote(opId, note.id, note.version, {
        pinnedToLibrary: nextPinned,
        ...(!nextPinned && !note.day
          ? { day: msToIsoDate(note.createdAt) || todayIso() }
          : {}),
      });
      if (!nextPinned && activeDesktopNoteId === note.id) {
        setActiveDesktopNoteId(null);
      }
      await loadData();
      onChanged();
      const msg = nextPinned
        ? "已转为笔记（可在「笔记」页查看）"
        : "已转为便签（可在「便签」页查看）";
      if (onUndoableToast) onUndoableToast(msg, opId);
      else onToast(msg, "success");
    } catch (err) {
      onToast(nextPinned ? "转为笔记失败" : "转为便签失败", "error", errorText(err));
    }
  };

  const handleDeleteLibraryNote = async (note: Note) => {
    const opId = newOperationId();
    try {
      await api.deleteNote(opId, note.id, note.version);
      if (activeDesktopNoteId === note.id) {
        setActiveDesktopNoteId(null);
      }
      if (tagEditingNoteId === note.id) {
        setTagEditingNoteId(null);
      }
      await loadData();
      onChanged();
      const msg = "已移入回收站";
      if (onUndoableToast) onUndoableToast(msg, opId);
      else onToast(msg, "success");
    } catch (err) {
      onToast("移入回收站失败", "error", errorText(err));
    }
  };

  const handleUpdateCardTags = async (note: Note, nextTags: string[]) => {
    try {
      const updated = await api.updateNote(newOperationId(), note.id, note.version, {
        tags: nextTags,
      });
      setAllFormalNotes((prev) => prev.map((n) => (n.id === updated.id ? updated : n)));
      setTagFormalNotes((prev) => prev.map((n) => (n.id === updated.id ? updated : n)));
      setTagStickies((prev) => prev.map((n) => (n.id === updated.id ? updated : n)));
      await loadData();
      onChanged();
    } catch (err) {
      onToast("更新标签失败", "error", errorText(err));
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
      if (typeof window === "undefined" || window.innerWidth < splitPaneMinWidth()) {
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

  const toggleManageTag = (tag: string) => {
    setSelectedManageTags((prev) =>
      prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag],
    );
  };

  const handleRenameTagSubmit = async (oldTag: string) => {
    const trimmed = renameDraft.trim().replace(/^#+/, "").trim();
    if (!trimmed) {
      onToast("新标签名不能为空", "error");
      return;
    }
    if (trimmed === oldTag) {
      setRenamingTag(null);
      return;
    }
    if (tagMutating) return;
    setTagMutating(true);
    try {
      const opId = newOperationId();
      const result = await api.renameTag(opId, oldTag, trimmed);
      setRenamingTag(null);
      setRenameDraft("");
      if (selectedTag && selectedTag.toLowerCase() === oldTag.toLowerCase()) {
        setSelectedTag(trimmed);
      }
      if (selectedNoteTag && selectedNoteTag.toLowerCase() === oldTag.toLowerCase()) {
        setSelectedNoteTag(trimmed);
      }
      await loadData();
      onChanged();
      const msg = `已将 #${oldTag} 重命名为 #${trimmed}（更新 ${result.updatedNotes} 条记录）`;
      if (onUndoableToast && result.updatedNotes > 0) onUndoableToast(msg, opId);
      else onToast(msg, "success");
    } catch (err) {
      onToast("重命名标签失败", "error", errorText(err));
    } finally {
      setTagMutating(false);
    }
  };

  const handleBatchDeleteTags = async () => {
    if (selectedManageTags.length === 0 || tagMutating) return;
    setTagMutating(true);
    try {
      const targets = [...selectedManageTags];
      const opId = newOperationId();
      const result = await api.deleteTags(opId, targets);
      setSelectedManageTags([]);
      setRenamingTag(null);
      const removedLowers = new Set(targets.map((t) => t.toLowerCase()));
      if (selectedTag && removedLowers.has(selectedTag.toLowerCase())) {
        setSelectedTag(null);
      }
      if (selectedNoteTag && removedLowers.has(selectedNoteTag.toLowerCase())) {
        setSelectedNoteTag(null);
      }
      await loadData();
      onChanged();
      const msg = `已从 ${result.updatedNotes} 条记录移除 ${targets.length} 个标签`;
      if (onUndoableToast && result.updatedNotes > 0) onUndoableToast(msg, opId);
      else onToast(msg, "success");
    } catch (err) {
      onToast("移除标签失败", "error", errorText(err));
    } finally {
      setTagMutating(false);
    }
  };

  const handleOpenDerivedNote = (noteId: string) => {
    setActiveDesktopNoteId(noteId);
    if (typeof window === "undefined" || window.innerWidth < splitPaneMinWidth()) {
      onOpenNoteWindow(noteId, true);
    }
  };

  const handleCardOpen = (note: Note, mode: "notes" | "stickies") => {
    if (mode === "stickies" && selecting) {
      toggleSelectId(note.id);
      return;
    }
    setActiveDesktopNoteId(note.id);
    if (typeof window === "undefined" || window.innerWidth < splitPaneMinWidth()) {
      onOpenNoteWindow(note.id, mode === "notes");
    }
  };

  const activeNoteExists = useMemo(
    () => Boolean(activeDesktopNoteId && activeList.some((n) => n.id === activeDesktopNoteId)),
    [activeDesktopNoteId, activeList],
  );

  const renderNoteCardList = (
    list: Note[],
    mode: "notes" | "stickies",
    emptyText: string,
    enableDrag = false,
  ) => {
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
          const isDraggingThis = enableDrag && notesReorder.draggingId === note.id;
          const isDropBefore =
            enableDrag &&
            notesReorder.dropTarget?.id === note.id &&
            notesReorder.dropTarget.position === "before";
          const isDropAfter =
            enableDrag &&
            notesReorder.dropTarget?.id === note.id &&
            notesReorder.dropTarget.position === "after";
          const moreOpen = moreMenuId === note.id;
          const cardLabel =
            extracted.heading || (mode === "notes" ? "无标题笔记" : "便签");
          return (
            <li
              key={note.id}
              ref={enableDrag ? notesReorder.registerItemRef(note.id) : undefined}
              className={`library-note-card ${
                activeDesktopNoteId === note.id ? "is-selected-pane" : ""
              } ${checked ? "is-checked-select" : ""} ${
                mode === "stickies" && note.completedAt != null ? "is-sticky-completed" : ""
              } ${isDraggingThis ? "is-dragging-source" : ""} ${
                isDropBefore ? "is-drop-before" : ""
              } ${isDropAfter ? "is-drop-after" : ""} ${moreOpen ? "is-menu-open" : ""}`}
              style={
                colorHex
                  ? ({ "--note-tint": colorHex } as React.CSSProperties)
                  : undefined
              }
              onClick={() => handleCardOpen(note, mode)}
            >
              <div className="library-card-head">
                {enableDrag ? (
                  <span
                    className="drag-reorder-handle"
                    {...notesReorder.getHandleProps(note.id, extracted.heading || "无标题笔记")}
                  >
                    ⋮⋮
                  </span>
                ) : null}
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
                {!(mode === "stickies" && selecting) ? (
                  <div
                    className="a3-card-more library-card-more"
                    onClick={(event) => event.stopPropagation()}
                  >
                    <button
                      type="button"
                      className="icon-btn note-more-btn a3-more-btn"
                      aria-label={`更多 ${cardLabel}`}
                      aria-haspopup="menu"
                      aria-expanded={moreOpen}
                      onClick={(event) => {
                        event.stopPropagation();
                        setMoreMenuId((cur) => (cur === note.id ? null : note.id));
                      }}
                    >
                      ⋯
                    </button>
                    {moreOpen ? (
                      <div
                        className="note-more-menu a3-more-menu"
                        role="menu"
                        aria-label={`${mode === "notes" ? "笔记" : "便签"}操作 ${cardLabel}`}
                        onClick={(event) => event.stopPropagation()}
                      >
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setMoreMenuId(null);
                            onOpenNoteWindow(note.id, mode === "notes");
                          }}
                        >
                          在独立窗口打开
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setMoreMenuId(null);
                            setTagEditingNoteId((cur) => (cur === note.id ? null : note.id));
                          }}
                        >
                          管理标签
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setMoreMenuId(null);
                            void handleTogglePinKind(note);
                          }}
                        >
                          {mode === "notes" ? "转为便签" : "转为笔记"}
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="danger"
                          onClick={() => {
                            setMoreMenuId(null);
                            void handleDeleteLibraryNote(note);
                          }}
                        >
                          移入回收站
                        </button>
                      </div>
                    ) : null}
                  </div>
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

              {tagEditingNoteId === note.id ? (
                <div
                  className="card-inline-tag-editor"
                  onClick={(event) => event.stopPropagation()}
                >
                  <TagBar
                    tags={note.tags ?? []}
                    suggestions={tags}
                    editable
                    compact
                    onChange={(nextTags) => void handleUpdateCardTags(note, nextTags)}
                  />
                  <button
                    type="button"
                    className="link-btn card-tag-done-btn"
                    onClick={() => setTagEditingNoteId(null)}
                  >
                    完成
                  </button>
                </div>
              ) : null}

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
                setManagingTags(false);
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
                  setManagingTags(false);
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
            {noteTags.length > 0 || orderedFormalNotes.length > 1 ? (
              <div className="notes-library-toolbar">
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
                ) : (
                  <span />
                )}
                {orderedFormalNotes.length > 1 && !selectedNoteTag && onLibrarySortChange ? (
                  <button
                    type="button"
                    className={`notes-sort-pill ${librarySort === "manual" ? "active" : ""}`}
                    aria-label="切换笔记排序方式"
                    title="拖动左侧手柄可直接手动排序，点击切换排序模式"
                    onClick={() =>
                      onLibrarySortChange(librarySort === "manual" ? "time" : "manual")
                    }
                  >
                    {librarySort === "manual" ? "手动排序" : "最近编辑"}
                  </button>
                ) : null}
              </div>
            ) : null}
            {loading ? (
              <p className="empty-hint">正在载入…</p>
            ) : (
              <>
                {renderNoteCardList(
                  orderedFormalNotes,
                  "notes",
                  selectedNoteTag
                    ? `标签 #${selectedNoteTag} 下暂时没有笔记。`
                    : "还没有正式笔记。点右上角「+ 新建笔记」，或在「# 标签」里把多条便签一键整理为笔记。",
                  canReorderFormalNotes,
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
            <div className="notes-tag-bar-row">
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
              {tags.length > 0 ? (
                <button
                  type="button"
                  className={`btn tiny tag-manage-toggle ${managingTags ? "active" : ""}`}
                  aria-pressed={managingTags}
                  onClick={() => {
                    setManagingTags((v) => !v);
                    setSelectedManageTags([]);
                    setRenamingTag(null);
                  }}
                >
                  {managingTags ? "完成" : "管理"}
                </button>
              ) : null}
            </div>

            {managingTags && tags.length > 0 ? (
              <section className="tag-manage-panel" aria-label="标签管理">
                <ul className="tag-manage-list">
                  {tags.map((item) => {
                    const checked = selectedManageTags.includes(item.tag);
                    const isRenaming = renamingTag === item.tag;
                    return (
                      <li key={item.tag} className="tag-manage-row">
                        <input
                          type="checkbox"
                          className="library-select-check"
                          checked={checked}
                          disabled={tagMutating}
                          aria-label={`选择标签 #${item.tag}`}
                          onChange={() => toggleManageTag(item.tag)}
                        />
                        {isRenaming ? (
                          <div className="tag-rename-inline">
                            <input
                              type="text"
                              className="tag-rename-input"
                              aria-label={`重命名标签 #${item.tag}`}
                              value={renameDraft}
                              maxLength={24}
                              autoFocus
                              onChange={(event) => setRenameDraft(event.target.value)}
                              onKeyDown={(event) => {
                                if (event.key === "Enter") {
                                  event.preventDefault();
                                  void handleRenameTagSubmit(item.tag);
                                } else if (event.key === "Escape") {
                                  event.preventDefault();
                                  setRenamingTag(null);
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="btn tiny primary"
                              disabled={tagMutating}
                              onClick={() => void handleRenameTagSubmit(item.tag)}
                            >
                              保存
                            </button>
                            <button
                              type="button"
                              className="btn tiny"
                              disabled={tagMutating}
                              onClick={() => setRenamingTag(null)}
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <>
                            <span className="tag-manage-name">#{item.tag}</span>
                            <span className="tag-manage-count">{item.count}</span>
                            <button
                              type="button"
                              className="btn tiny tag-rename-btn"
                              disabled={tagMutating}
                              aria-label={`改名 #${item.tag}`}
                              onClick={() => {
                                setRenamingTag(item.tag);
                                setRenameDraft(item.tag);
                              }}
                            >
                              改名
                            </button>
                          </>
                        )}
                      </li>
                    );
                  })}
                </ul>
                <div className="tag-manage-foot">
                  <span className="tag-manage-hint">仅移除标签，不删便签或笔记正文</span>
                  <div className="tag-manage-actions">
                    <span className="tag-manage-selected">已选 {selectedManageTags.length} 个</span>
                    <button
                      type="button"
                      className="btn tiny danger"
                      disabled={selectedManageTags.length === 0 || tagMutating}
                      onClick={() => void handleBatchDeleteTags()}
                    >
                      {tagMutating ? "处理中…" : "批量移除标签"}
                    </button>
                  </div>
                </div>
              </section>
            ) : null}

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
                          : "暂无带标签的正式笔记。",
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
                          : "还没有带标签的便签。随手记录时打下 #标签 + 空格，即可在此按主题查看并整理为笔记。",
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

      {/* 宽屏（≥ 760px）右侧直接承载 640px 居中长文笔记台（embedded=true 绝不销毁宿主主窗） */}
      <div className="notes-library-pane-studio" aria-label="笔记预览与编辑台">
        {activeNoteExists && activeDesktopNoteId ? (
          <NoteCard
            key={activeDesktopNoteId}
            noteId={activeDesktopNoteId}
            standalone
            embedded
            initialReading
            expandedKeepTint={expandedKeepTint}
            colorConfig={colorConfig}
            onClose={() => setActiveDesktopNoteId(null)}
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
