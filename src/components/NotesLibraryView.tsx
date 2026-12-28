import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "../ipc/client";
import { newOperationId, type Note, type TagSummary } from "../ipc/types";
import { resolveColorDef, type ColorConfig } from "../lib/colors";
import { checklistStats, toggleChecklistLine } from "../lib/checklist";
import { errorText } from "../lib/errors";
import { msToIsoDate } from "../lib/format";
import { extractNoteHeading } from "../lib/markdown";
import { LongNoteBody } from "./LongNoteBody";
import { NoteCard } from "../windows/NoteCard";

export interface NotesLibraryViewProps {
  colorConfig: ColorConfig;
  initialTag?: string | null;
  initialSubTab?: "pinned" | "stream";
  refreshKey?: number;
  expandedKeepTint?: boolean;
  completeSourcesOnDraft?: boolean;
  /** 当本地 BGE 记忆增强启用时，在「专题」内与「# 手动专题」左右并列展示「◇ 智能脉络」。 */
  topicsNode?: ReactNode;
  onSubTabChange?: (tab: "pinned" | "stream") => void;
  onOpenNoteWindow: (noteId: string, large?: boolean) => void;
  onOpenExternalUrl: (url: string) => void;
  onChanged: () => void;
  onDraftCompleted?: (info: {
    opId: string;
    sourceIds: string[];
    autoCompleted: boolean;
  }) => void;
  onToast: (message: string, tone?: "success" | "error" | "info", detail?: string) => void;
}

type LibrarySubTab = "pinned" | "stream";
type TopicPaneMode = "manual" | "auto";

/**
 * 主面板「笔记」统一视图（便签归便签，笔记归笔记，去掉「常驻」概念）：
 * - 「全部笔记」：脱离单日的正式文档库，顶部支持 `#标签` 筛选、无便签完成勾选框，一键 `+ 新建笔记`；
 * - 「专题」：上方左右并列切换「# 手动专题」（仅聚焦零散便签素材，多选「整理为笔记」）与
 *   「◇ 智能脉络」（本地 BGE 自动发现，无需长滚动直达，支持「整理为笔记」与「转为 #标签」）；
 * - 宽屏（≥ 760px）自动展开左列表 + 右侧 640px 居中长文笔记双栏。
 */
export function NotesLibraryView({
  colorConfig,
  initialTag = null,
  initialSubTab,
  refreshKey = 0,
  expandedKeepTint = false,
  completeSourcesOnDraft = true,
  topicsNode,
  onSubTabChange,
  onOpenNoteWindow,
  onOpenExternalUrl,
  onChanged,
  onDraftCompleted,
  onToast,
}: NotesLibraryViewProps) {
  const [subTab, setSubTab] = useState<LibrarySubTab>(
    initialTag ? "stream" : initialSubTab ?? "pinned",
  );
  const [topicMode, setTopicMode] = useState<TopicPaneMode>("manual");
  const [selectedNoteTag, setSelectedNoteTag] = useState<string | null>(null);
  const [selectedStreamTag, setSelectedStreamTag] = useState<string | null>(initialTag);
  const [allFormalNotes, setAllFormalNotes] = useState<Note[]>([]);
  const [streamStickies, setStreamStickies] = useState<Note[]>([]);
  const [tags, setTags] = useState<TagSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [drafting, setDrafting] = useState(false);
  const [activeDesktopNoteId, setActiveDesktopNoteId] = useState<string | null>(null);

  useEffect(() => {
    if (initialTag) {
      setSubTab("stream");
      setTopicMode("manual");
      setSelectedStreamTag(initialTag);
    }
  }, [initialTag]);

  useEffect(() => {
    if (initialSubTab) {
      setSubTab(initialSubTab);
    }
  }, [initialSubTab]);

  useEffect(() => {
    if (!topicsNode && topicMode === "auto") {
      setTopicMode("manual");
    }
  }, [topicsNode, topicMode]);

  const onSubTabChangeRef = useRef(onSubTabChange);
  onSubTabChangeRef.current = onSubTabChange;

  useEffect(() => {
    onSubTabChangeRef.current?.(subTab);
  }, [subTab]);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      if (subTab === "pinned") {
        const list =
          typeof api.listLibraryNotes === "function"
            ? await api.listLibraryNotes(null, true, 200, 0)
            : await api.listNotes(200, 0, false);
        const valid = Array.isArray(list) ? list.filter((n) => n.deletedAt == null) : [];
        setAllFormalNotes(valid);
      } else {
        const [tagList, noteList] = await Promise.all([
          typeof api.listTags === "function" ? api.listTags().catch(() => []) : Promise.resolve([]),
          typeof api.listLibraryNotes === "function"
            ? api.listLibraryNotes(selectedStreamTag, false, 200, 0)
            : api.listNotes(200, 0, false),
        ]);
        setTags(Array.isArray(tagList) ? tagList : []);
        // 「专题 → # 手动专题」只聚焦零散便签素材，不把已生成的正式笔记重复混回待整理碎片流
        const stickies = (Array.isArray(noteList) ? noteList : []).filter(
          (n) => !n.pinnedToLibrary && n.deletedAt == null,
        );
        setStreamStickies(stickies);
        setSelectedIds((prev) => prev.filter((id) => stickies.some((n) => n.id === id)));
      }
    } catch (err) {
      onToast("载入笔记失败", "error", errorText(err));
    } finally {
      setLoading(false);
    }
  }, [onToast, selectedStreamTag, subTab]);

  useEffect(() => {
    void loadData();
  }, [loadData, refreshKey]);

  const noteTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const note of allFormalNotes) {
      for (const tag of note.tags ?? []) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  }, [allFormalNotes]);

  const visibleFormalNotes = useMemo(() => {
    if (!selectedNoteTag) return allFormalNotes;
    return allFormalNotes.filter((n) => (n.tags ?? []).includes(selectedNoteTag));
  }, [allFormalNotes, selectedNoteTag]);

  const activeList = subTab === "pinned" ? visibleFormalNotes : streamStickies;

  const handleCreateLongNote = async () => {
    try {
      const initialTags =
        subTab === "pinned"
          ? selectedNoteTag
            ? [selectedNoteTag]
            : []
          : selectedStreamTag
            ? [selectedStreamTag]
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
      setSubTab("pinned");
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
      if (subTab === "pinned") {
        setAllFormalNotes((prev) => prev.map((n) => (n.id === updated.id ? updated : n)));
      } else {
        setStreamStickies((prev) => prev.map((n) => (n.id === updated.id ? updated : n)));
      }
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
      const opId = newOperationId();
      const sourceIds = [...selectedIds];
      const defaultTitle = selectedStreamTag ? `${selectedStreamTag} · 整理笔记` : undefined;
      const drafted = await api.draftNoteFromSelection(
        opId,
        sourceIds,
        defaultTitle ?? null,
      );
      setSelecting(false);
      setSelectedIds([]);
      setSubTab("pinned");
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
          sourceIds,
          autoCompleted: completeSourcesOnDraft,
        });
      } else {
        onToast(
          completeSourcesOnDraft
            ? `已整理为笔记，并将原 ${sourceIds.length} 条便签标为已完成`
            : `已基于 ${sourceIds.length} 条便签整理为笔记`,
          "success",
        );
      }
    } catch (err) {
      onToast("整理为笔记失败", "error", errorText(err));
    } finally {
      setDrafting(false);
    }
  };

  const handleCardOpen = (note: Note) => {
    if (subTab === "stream" && selecting) {
      toggleSelectId(note.id);
      return;
    }
    setActiveDesktopNoteId(note.id);
    if (typeof window === "undefined" || window.innerWidth < 760) {
      onOpenNoteWindow(note.id, true);
    }
  };

  const activeNoteExists = useMemo(
    () => Boolean(activeDesktopNoteId && activeList.some((n) => n.id === activeDesktopNoteId)),
    [activeDesktopNoteId, activeList],
  );

  const renderNoteCardList = (list: Note[], mode: "notes" | "stickies") => {
    if (loading) {
      return <p className="empty-hint">正在载入…</p>;
    }
    if (list.length === 0) {
      return (
        <div className="notes-library-empty">
          <p className="empty-hint">
            {mode === "notes"
              ? selectedNoteTag
                ? `标签 #${selectedNoteTag} 下暂时没有笔记。`
                : "还没有正式笔记。点右上角「+ 新建笔记」，或在「专题」里把多条便签一键整理为笔记。"
              : selectedStreamTag
                ? `标签 #${selectedStreamTag} 下暂时没有便签素材。`
                : "输入时点工具栏 # 按钮，或打下 #标签 + 空格，零散便签会自动聚拢到这里待整理。"}
          </p>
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
              onClick={() => handleCardOpen(note)}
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
                      if (mode === "notes") {
                        setSelectedNoteTag((cur) => (cur === tag ? null : tag));
                      } else {
                        setSelectedStreamTag((cur) => (cur === tag ? null : tag));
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
            </li>
          );
        })}
      </ul>
    );
  };

  return (
    <section className="notes-library-view" aria-label="笔记与专题">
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
              全部笔记
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === "stream"}
              className={`notes-subtab ${subTab === "stream" ? "active" : ""}`}
              onClick={() => setSubTab("stream")}
            >
              专题
            </button>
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

        {subTab === "pinned" ? (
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
            {renderNoteCardList(visibleFormalNotes, "notes")}
          </div>
        ) : (
          <div className="notes-topics-panel">
            <div className="topics-mode-bar">
              <div className="topics-mode-pills" role="tablist" aria-label="专题来源切换">
                <button
                  type="button"
                  role="tab"
                  aria-selected={topicMode === "manual"}
                  className={`topics-mode-pill ${topicMode === "manual" ? "active" : ""}`}
                  onClick={() => setTopicMode("manual")}
                >
                  # 手动专题
                </button>
                {topicsNode ? (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={topicMode === "auto"}
                    className={`topics-mode-pill ${topicMode === "auto" ? "active" : ""}`}
                    onClick={() => {
                      setTopicMode("auto");
                      setSelecting(false);
                      setSelectedIds([]);
                    }}
                  >
                    ◇ 智能脉络
                  </button>
                ) : null}
              </div>
              {topicMode === "manual" && streamStickies.length > 0 ? (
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
            </div>

            {topicMode === "manual" ? (
              <section className="notes-topic-section notes-manual-section" aria-label="手动专题">
                <div className="notes-tag-strip" role="group" aria-label="按标签筛选便签素材">
                  <button
                    type="button"
                    className={`notes-tag-chip ${selectedStreamTag === null ? "active" : ""}`}
                    onClick={() => setSelectedStreamTag(null)}
                  >
                    全部
                  </button>
                  {tags.map((item) => (
                    <button
                      key={item.tag}
                      type="button"
                      className={`notes-tag-chip ${selectedStreamTag === item.tag ? "active" : ""}`}
                      onClick={() =>
                        setSelectedStreamTag((cur) => (cur === item.tag ? null : item.tag))
                      }
                    >
                      <span>#{item.tag}</span>
                      <span className="notes-tag-chip-count">{item.count}</span>
                    </button>
                  ))}
                </div>

                {selecting ? (
                  <div className="notes-selection-bar" role="region" aria-label="多选起草操作栏">
                    <span>已选 {selectedIds.length} 条便签</span>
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

                {renderNoteCardList(streamStickies, "stickies")}
              </section>
            ) : (
              <div className="notes-auto-topics-pane" aria-label="智能脉络视图">
                {topicsNode}
              </div>
            )}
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
