import {
  closeCurrentSurface,
  getPlatformCapabilities,
  nativeMobile,
  onSurfaceCloseRequested,
} from "../platform/bridge";
import { Icon } from "../components/Tools";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { AttachmentStrip } from "../components/AttachmentStrip";
import { ConflictBanner, type ConflictData } from "../components/ConflictBanner";
import { MarkdownView } from "../components/MarkdownView";
import { TagBar } from "../components/TagBar";
import { ToastBanner } from "../components/ToastBanner";
import { VoiceRecBar, VoiceSplitButton } from "../components/VoiceRecBar";
import { useToast } from "../hooks/useToast";
import { useVoiceRecorder } from "../hooks/useVoiceRecorder";
import { api, events, IpcError } from "../ipc/client";
import {
  newOperationId,
  type Attachment,
  type Draft,
  type Note,
  type NotePatch,
  type NoteSourceLink,
  type NoteSourceRef,
  type RelatedRecord,
  type TagSummary,
} from "../ipc/types";
import {
  clipboardImageName,
  errorText,
  extractImageFiles,
  isIpcCode,
  readFileAsDataUrl,
  undoOperation,
} from "../lib/errors";
import { beginDockDefer, type DockDeferHandle } from "../lib/dock";
import { defaultColorConfig, resolveColorDef, type ColorConfig } from "../lib/colors";
import { msToIsoDate, todayIso } from "../lib/format";
import { t } from "../lib/i18n";
import { ColorPicker } from "../components/ColorPicker";
import { sortByTimeline, sourceKindLabel } from "../lib/memory";
import {
  bodyKeyHint,
  noteKeyHint,
  isCtrlEnterSubmitKey,
  isPlainEnterSubmitKey,
  isShiftNewlineKey,
} from "../lib/editorKeys";
import {
  autoConvertChecklistShorthand,
  insertSmartNewline,
  parseChecklistLine,
  toggleChecklistLine,
  toggleSelectionChecklist,
} from "../lib/checklist";
import {
  absorbTrailingTagToken,
  applyMarkdownFormat,
  detectActiveTagQuery,
  extractNoteHeading,
  normalizeTags,
  type MarkdownFormatAction,
} from "../lib/markdown";
import {
  InlineTagSuggest,
  applyInlineTagReplacement,
  type ActiveTagQuery,
} from "../components/InlineTagSuggest";

export interface NoteCardProps {
  noteId: string;
  initialHandoffId?: string;
  initialPinned?: boolean;
  initialReading?: boolean;
  expandedKeepTint?: boolean;
  standalone?: boolean;
  /** 宽屏双栏内嵌于主窗内的长文工作台：保持 Studio 视觉，但绝不销毁宿主主窗口。 */
  embedded?: boolean;
  reduceMotion?: boolean;
  colorConfig?: ColorConfig;
  windowLabel?: string;
  onClose?: () => void;
  onDeleted?: (operationId: string) => void;
  onSwitchedNote?: (newNoteId: string) => void;
}

type SaveState = "idle" | "dirty" | "saving" | "saved" | "error" | "conflict";

interface PendingUpload {
  key: string;
  dataUrl: string;
  name: string;
  status: "saving" | "error";
  error?: string;
}

interface ConflictLatestRef {
  title: string;
  body: string;
  version: number;
}

const MIN_STICKER_OPACITY = 0.2;
const MAX_STICKER_OPACITY = 1;

function clampStickerOpacity(raw: number): number {
  if (!Number.isFinite(raw)) return 1;
  return Math.round(Math.min(MAX_STICKER_OPACITY, Math.max(MIN_STICKER_OPACITY, raw)) * 100) / 100;
}

function loadStickerOpacity(): number {
  try {
    const raw = Number(window.localStorage?.getItem("stellajot:sticker-opacity"));
    if (Number.isFinite(raw) && raw >= MIN_STICKER_OPACITY && raw <= MAX_STICKER_OPACITY) {
      return clampStickerOpacity(raw);
    }
  } catch {
    // 忽略存储不可用
  }
  return 1;
}

export function NoteCard({
  noteId,
  initialHandoffId,
  initialPinned = false,
  initialReading = false,
  expandedKeepTint = false,
  standalone = false,
  embedded = false,
  windowLabel,
  colorConfig,
  onClose,
  onDeleted,
  onSwitchedNote,
}: NoteCardProps) {
  const palette = colorConfig ?? defaultColorConfig();
  const [activeId, setActiveId] = useState(noteId);
  const [note, setNote] = useState<Note | null>(null);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [pendingUploads, setPendingUploads] = useState<PendingUpload[]>([]);
  const [conflict, setConflict] = useState<ConflictData | null>(null);
  const [conflictBusy, setConflictBusy] = useState(false);
  const [pinned, setPinned] = useState(initialPinned);
  const [stickerOpacity, setStickerOpacity] = useState<number>(() => loadStickerOpacity());
  const [composeTick, setComposeTick] = useState(0);
  const [busyAction, setBusyAction] = useState(false);
  const [reading, setReading] = useState(initialReading);
  const [hasDraft, setHasDraft] = useState(false);
  const [lastSavedOpId, setLastSavedOpId] = useState<string | null>(null);
  const [relatedRecords, setRelatedRecords] = useState<RelatedRecord[]>([]);
  const [relatedOpen, setRelatedOpen] = useState(false);
  const [noteSources, setNoteSources] = useState<NoteSourceRef[]>([]);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [derivedNotes, setDerivedNotes] = useState<NoteSourceLink[]>([]);
  const [allTags, setAllTags] = useState<TagSummary[]>([]);
  const [activeTagQuery, setActiveTagQuery] = useState<ActiveTagQuery | null>(null);
  const [scrolledPastTitle, setScrolledPastTitle] = useState(false);
  const [formatMenuOpen, setFormatMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const { toast, show, dismiss } = useToast(4000);

  const draftRef = useRef<Draft | null>(null);
  const bodyTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const studioScrollRef = useRef<HTMLDivElement | null>(null);
  const initialHandoffDoneRef = useRef<string | null>(null);
  const activeIdRef = useRef(noteId);
  const noteRef = useRef<Note | null>(null);
  const titleRef = useRef("");
  const bodyRef = useRef("");
  const dirtyRef = useRef(false);
  const composingRef = useRef(false);
  const compositionDeferRef = useRef<DockDeferHandle | null>(null);
  const screenshotDeferRef = useRef<DockDeferHandle | null>(null);
  const fileDialogReleaseRef = useRef<(() => void) | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const maxTimerRef = useRef<number | null>(null);
  const saveChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const conflictRef = useRef<ConflictData | null>(null);
  const conflictLatestRef = useRef<ConflictLatestRef | null>(null);
  const lastSavedRef = useRef<{ title: string; body: string; version: number } | null>(null);

  const clearTimers = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (maxTimerRef.current !== null) {
      window.clearTimeout(maxTimerRef.current);
      maxTimerRef.current = null;
    }
  }, []);

  const runSaveTask = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const next = saveChainRef.current.then(task, task);
    saveChainRef.current = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }, []);

  const applyLoadedNote = useCallback((loaded: Note) => {
    noteRef.current = loaded;
    setNote(loaded);
    titleRef.current = loaded.title;
    bodyRef.current = loaded.body;
    setTitle(loaded.title);
    setBody(loaded.body);
    lastSavedRef.current = {
      title: loaded.title,
      body: loaded.body,
      version: loaded.version,
    };
    dirtyRef.current = false;
    setSaveState("saved");
    setSaveError(null);
  }, []);

  const refreshAttachments = useCallback(async () => {
    try {
      const list = await api.listAttachments(activeIdRef.current, null);
      setAttachments(list);
    } catch {
      // 附件刷新失败不覆盖正文
    }
  }, []);

  const refreshProvenance = useCallback(async (target: Note) => {
    try {
      if (target.pinnedToLibrary) {
        setDerivedNotes([]);
        if (typeof api.listNoteSources === "function") {
          const list = await api.listNoteSources(target.id);
          if (activeIdRef.current === target.id && Array.isArray(list)) {
            setNoteSources(list);
          }
        } else {
          setNoteSources([]);
        }
      } else {
        setNoteSources([]);
        if (typeof api.listDerivedNotes === "function") {
          const list = await api.listDerivedNotes(target.id);
          if (activeIdRef.current === target.id && Array.isArray(list)) {
            setDerivedNotes(list);
          }
        } else {
          setDerivedNotes([]);
        }
      }
    } catch {
      // 来源查询失败不影响正文编辑
    }
  }, []);

  const refreshTagsCatalog = useCallback(() => {
    if (typeof api.listTags !== "function") return;
    api
      .listTags()
      .then((list) => {
        if (Array.isArray(list)) setAllTags(list);
      })
      .catch(() => undefined);
  }, []);

  const [ocrFeatureEnabled, setOcrFeatureEnabled] = useState(true);
  const [voiceFeatureEnabled, setVoiceFeatureEnabled] = useState(true);

  useEffect(() => {
    let alive = true;
    const syncPacks = () => {
      if (typeof api.packsGetStatus !== "function") return;
      void api
        .packsGetStatus()
        .then((list) => {
          if (!alive || !Array.isArray(list) || list.length === 0) return;
          const ocrPack = list.find((p) => p.id === "ocr");
          const voicePack = list.find((p) => p.id === "voice");
          if (ocrPack) setOcrFeatureEnabled(Boolean(ocrPack.installed && ocrPack.enabled));
          if (voicePack) setVoiceFeatureEnabled(Boolean(voicePack.installed && voicePack.enabled));
        })
        .catch(() => undefined);
    };
    syncPacks();
    let unlisten: (() => void) | null = null;
    if (typeof events.onSettingsChanged === "function") {
      void events
        .onSettingsChanged(() => {
          if (alive) syncPacks();
        })
        .then((off) => {
          if (alive) unlisten = off;
          else off();
        })
        .catch(() => undefined);
    }
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    refreshTagsCatalog();
  }, [refreshTagsCatalog]);

  useEffect(() => {
    if (!moreMenuOpen) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && moreMenuRef.current?.contains(target)) return;
      setMoreMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMoreMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [moreMenuOpen]);

  // 查看便签时静默回捞相关记录：功能关闭/无结果/冲突态时留白，不抢焦点、不自动展开。
  useEffect(() => {
    setRelatedOpen(false);
    if (!note || conflict) {
      setRelatedRecords([]);
      return undefined;
    }
    let alive = true;
    const noteIdForRelated = note.id;
    api
      .getRelatedRecords("note", noteIdForRelated, 5)
      .then((result) => {
        if (!alive) return;
        const items =
          result && result.enabled && Array.isArray(result.items) ? result.items : [];
        setRelatedRecords(items);
      })
      .catch(() => {
        if (alive) setRelatedRecords([]);
      });
    return () => {
      alive = false;
    };
  }, [note?.id, note?.version, conflict]);

  const dismissRelatedRecord = async (item: RelatedRecord) => {
    const noteIdAtDismiss = activeIdRef.current;
    try {
      await api.dismissRelatedRecord(
        newOperationId(),
        "note",
        noteIdAtDismiss,
        item.sourceKind,
        item.sourceId,
      );
      setRelatedRecords((previous) =>
        previous.filter(
          (entry) => !(entry.sourceKind === item.sourceKind && entry.sourceId === item.sourceId),
        ),
      );
      show(t("已忽略该关联", "Related item ignored"), {
        tone: "success",
        action: {
          label: t("撤销", "Undo"),
          onClick: async () => {
            try {
              await api.restoreRelatedRecord(
                newOperationId(),
                "note",
                noteIdAtDismiss,
                item.sourceKind,
                item.sourceId,
              );
              setRelatedRecords((previous) => {
                const exists = previous.some(
                  (entry) =>
                    entry.sourceKind === item.sourceKind && entry.sourceId === item.sourceId,
                );
                return exists ? previous : [...previous, item];
              });
              dismiss();
            } catch (err) {
              dismiss();
              show(t("撤销失败", "Undo failed"), { tone: "error", detail: errorText(err) });
            }
          },
        },
      });
    } catch (err) {
      show(t("忽略关联失败", "Failed to dismiss related item"), { tone: "error", detail: errorText(err) });
    }
  };

  const openRelatedRecord = async (item: RelatedRecord) => {
    const targetNoteId = item.sourceKind === "note" ? item.sourceId : item.noteId;
    if (!targetNoteId) {
      show(t(`原文：${item.snippet || item.title}`, `Source: ${item.snippet || item.title}`), {
        tone: "info",
        detail: item.date ?? undefined,
      });
      return;
    }
    try {
      await api.openNoteWindow(targetNoteId, false);
    } catch (err) {
      show(t("打开相关记录失败", "Failed to open related record"), { tone: "error", detail: errorText(err) });
    }
  };

  const citeRelatedRecord = (item: RelatedRecord) => {
    const dateLabel = item.date ?? t("历史碎片", "Historical fragment");
    const summary = (item.snippet || item.title || "").trim().replace(/\s+/g, " ");
    if (!summary) return;
    const citation = `> [${dateLabel}] ${summary}`;
    const current = bodyRef.current.trimEnd();
    const nextBody = current ? `${current}\n\n${citation}\n` : `${citation}\n`;
    bodyRef.current = nextBody;
    setBody(nextBody);
    dirtyRef.current = true;
    setSaveState((prev) => (prev === "conflict" ? prev : "dirty"));
    setReading(false);
    show(t("已引用到正文", "Quoted into note body"), { tone: "success", durationMs: 2200 });
    requestAnimationFrame(() => {
      const el = bodyTextareaRef.current;
      if (!el) return;
      el.focus();
      el.selectionStart = nextBody.length;
      el.selectionEnd = nextBody.length;
    });
  };

  const isRealWindow = standalone && !embedded;
  const deleting = useRef(false);
  const closedDeleted = useRef(false);
  const closeHost = useRef({ isRealWindow, onClose, onDeleted });
  closeHost.current = { isRealWindow, onClose, onDeleted };
  const closeDeleted = useCallback(
    async (opId?: string) => {
      const host = closeHost.current;
      if (closedDeleted.current || (!host.isRealWindow && !host.onClose && !host.onDeleted)) return;
      closedDeleted.current = true;
      clearTimers();
      dirtyRef.current = false;
      noteRef.current = null;
      if (host.isRealWindow) {
        // 让出当前事件循环一拍后再销毁当前独立窗口，避免与刚返回的 delete_note IPC 抢占主线程。
        window.setTimeout(() => {
          void closeCurrentSurface().catch(() => {
            setLoadError(t("便签已移入回收站，请关闭此窗口", "Note moved to Trash. Please close this window."));
          });
        }, 0);
      } else if (host.onDeleted) {
        host.onDeleted(opId ?? "");
      } else {
        host.onClose?.();
      }
    },
    [clearTimers],
  );

  const loadNote = useCallback(
    async (id: string) => {
      try {
        const loaded = await api.getNote(id);
        if (activeIdRef.current !== id) return;
        if (loaded.deletedAt != null) {
          await closeDeleted();
          return;
        }
        applyLoadedNote(loaded);
        setLoadError(null);
        setConflict(null);
        conflictRef.current = null;
        conflictLatestRef.current = null;
        setReading(initialReading);
        setLastSavedOpId(null);
        draftRef.current = null;
        setHasDraft(false);
        let loadedDraft: Draft | null = null;
        try {
          const existing = await api.getDraft(`edit:${id}`);
          if (activeIdRef.current !== id) return;
          if (existing) {
            loadedDraft = existing;
            draftRef.current = existing;
            setHasDraft(true);
            if (existing.body !== loaded.body) {
              bodyRef.current = existing.body;
              setBody(existing.body);
              dirtyRef.current = true;
              setSaveState("dirty");
              setReading(false);
            }
          }
        } catch {
          // 草稿读取失败时使用已保存正文
        }
        await refreshAttachments();
        void refreshProvenance(loaded);
        if (initialHandoffId && initialHandoffDoneRef.current !== initialHandoffId) {
          initialHandoffDoneRef.current = initialHandoffId;
          if (loadedDraft) {
            let ctx: {
              handoffId?: string;
              selectionStart?: number;
              selectionEnd?: number;
              scrollTop?: number;
            } = {};
            try {
              ctx = JSON.parse(loadedDraft.contextJson) as typeof ctx;
            } catch {
              ctx = {};
            }
            if (!ctx.handoffId || ctx.handoffId === initialHandoffId) {
              bodyRef.current = loadedDraft.body;
              setBody(loadedDraft.body);
              dirtyRef.current = loadedDraft.body !== loaded.body;
              setSaveState(dirtyRef.current ? "dirty" : "saved");
              setReading(false);
              requestAnimationFrame(() => {
                const el = bodyTextareaRef.current;
                if (!el) return;
                el.focus();
                if (typeof ctx.selectionStart === "number") {
                  const s = Math.max(0, Math.min(ctx.selectionStart, loadedDraft!.body.length));
                  const e = Math.max(
                    s,
                    Math.min(ctx.selectionEnd ?? s, loadedDraft!.body.length),
                  );
                  try {
                    el.setSelectionRange(s, e);
                  } catch {
                    // ignore
                  }
                }
                if (typeof ctx.scrollTop === "number") {
                  el.scrollTop = ctx.scrollTop;
                }
              });
              void api
                .ackNoteHandoff(id, initialHandoffId, loadedDraft.version, true, null)
                .catch(() => undefined);
            } else {
              void api
                .ackNoteHandoff(id, initialHandoffId, null, false, t("草稿版本已变化，请核对后重试", "Draft version changed; please review and try again"))
                .catch(() => undefined);
            }
          } else {
            void api
              .ackNoteHandoff(id, initialHandoffId, null, false, t("未读取到待交接草稿，原稿已保留", "No handoff draft found; original note preserved"))
              .catch(() => undefined);
          }
        }
      } catch (err) {
        if (activeIdRef.current === id) setLoadError(errorText(err));
        if (initialHandoffId && initialHandoffDoneRef.current !== initialHandoffId) {
          initialHandoffDoneRef.current = initialHandoffId;
          void api
            .ackNoteHandoff(id, initialHandoffId, null, false, t("独立窗口读取便签失败，原稿已保留", "Standalone window failed to load note; original note preserved"))
            .catch(() => undefined);
        }
      }
    },
    [applyLoadedNote, closeDeleted, initialHandoffId, initialReading, refreshAttachments],
  );

  useEffect(() => {
    activeIdRef.current = noteId;
    void loadNote(noteId);
  }, [noteId, loadNote]);

  // 外部事件驱动刷新
  useEffect(() => {
    const unlisteners: Array<() => void> = [];
    let alive = true;
    const subscribe = async () => {
      try {
        const u1 = await events.onNoteChanged((event) => {
          if (!alive || event.id !== activeIdRef.current) return;
          if (!dirtyRef.current && !conflictRef.current) {
            void api
              .getNote(activeIdRef.current)
              .then((loaded) => {
                if (
                  !alive ||
                  dirtyRef.current ||
                  activeIdRef.current !== loaded.id ||
                  deleting.current
                )
                  return;
                if (loaded.deletedAt != null) void closeDeleted();
                else applyLoadedNote(loaded);
              })
              .catch(() => undefined);
          }
        });
        if (!alive) {
          u1();
          return;
        }
        unlisteners.push(u1);
        const u2 = await events.onOcrDone(() => {
          if (alive) void refreshAttachments();
        });
        if (!alive) {
          u2();
          return;
        }
        unlisteners.push(u2);
        const u3 = await events.onNoteHandoff((payload) => {
          if (!alive || payload.noteId !== activeIdRef.current) return;
          const hid = payload.handoffId;
          if (dirtyRef.current || conflictRef.current) {
            show(t("侧栏请求移交编辑，但本窗口已有未保存修改；已保留双方内容供核对", "Sidebar requested a handoff, but this window has unsaved changes; both versions were kept for review"), {
              tone: "error",
              durationMs: 5000,
            });
            void api
              .ackNoteHandoff(
                payload.noteId,
                hid,
                null,
                false,
                t("独立窗口已有未保存修改，已保留双方内容供核对", "Standalone window has unsaved changes; both versions were kept for review"),
              )
              .catch(() => undefined);
            return;
          }
          void (async () => {
            try {
              const incoming = await api.getDraft(`edit:${payload.noteId}`);
              if (!alive || !incoming) {
                void api
                  .ackNoteHandoff(payload.noteId, hid, null, false, t("未找到待交接草稿，原稿已保留", "Handoff draft not found; original note preserved"))
                  .catch(() => undefined);
                return;
              }
              let ctx: {
                handoffId?: string;
                selectionStart?: number;
                selectionEnd?: number;
                scrollTop?: number;
              } = {};
              try {
                ctx = JSON.parse(incoming.contextJson) as typeof ctx;
              } catch {
                ctx = {};
              }
              if (ctx.handoffId && ctx.handoffId !== hid) {
                void api
                  .ackNoteHandoff(payload.noteId, hid, null, false, t("交接编号不匹配，原稿已保留", "Handoff ID mismatch; original note preserved"))
                  .catch(() => undefined);
                return;
              }
              draftRef.current = incoming;
              setHasDraft(true);
              bodyRef.current = incoming.body;
              setBody(incoming.body);
              dirtyRef.current = incoming.body !== (noteRef.current?.body ?? "");
              setSaveState(dirtyRef.current ? "dirty" : "saved");
              setReading(false);
              await refreshAttachments();
              requestAnimationFrame(() => {
                const el = bodyTextareaRef.current;
                if (!el) return;
                el.focus();
                if (typeof ctx.selectionStart === "number") {
                  const s = Math.max(0, Math.min(ctx.selectionStart, incoming.body.length));
                  const e = Math.max(s, Math.min(ctx.selectionEnd ?? s, incoming.body.length));
                  try {
                    el.setSelectionRange(s, e);
                  } catch {
                    // ignore
                  }
                }
                if (typeof ctx.scrollTop === "number") {
                  el.scrollTop = ctx.scrollTop;
                }
              });
              void api
                .ackNoteHandoff(payload.noteId, hid, incoming.version, true, null)
                .catch(() => undefined);
            } catch {
              void api
                .ackNoteHandoff(payload.noteId, hid, null, false, t("接收交接草稿失败，原稿已保留", "Failed to receive handoff draft; original note preserved"))
                .catch(() => undefined);
            }
          })();
        });
        if (!alive) {
          u3();
          return;
        }
        unlisteners.push(u3);
      } catch {
        // 浏览器预览/测试环境无事件总线时忽略
      }
    };
    void subscribe();
    return () => {
      alive = false;
      for (const unlisten of unlisteners) unlisten();
    };
  }, [applyLoadedNote, closeDeleted, refreshAttachments, show]);

  const setConflictState = useCallback(
    (data: ConflictData, latest: ConflictLatestRef | null) => {
      conflictRef.current = data;
      conflictLatestRef.current = latest;
      setConflict(data);
      setSaveState("conflict");
    },
    [],
  );

  const persistDraft = useCallback(
    (force = false): Promise<void> => {
      clearTimers();
      const task = runSaveTask(async () => {
        if (composingRef.current && !force) return;
        const currentNote = noteRef.current;
        if (!currentNote || conflictRef.current) return;
        const nextBody = bodyRef.current;
        const nextTitle = titleRef.current;
        const contextJson = JSON.stringify({
          baseVersion: currentNote.version,
          color: currentNote.color,
          day: currentNote.day,
        });
        const current = draftRef.current;
        const modified = nextBody !== currentNote.body || nextTitle !== currentNote.title;
        if (!modified) {
          if (current) {
            try {
              await api.deleteDraft(newOperationId(), current.id, current.version);
            } catch {
              // 忽略清理失败
            }
            draftRef.current = null;
            setHasDraft(false);
            if (!conflictRef.current) setSaveState("saved");
          }
          return;
        }
        if (
          current &&
          !force &&
          current.body === nextBody &&
          current.contextJson === contextJson
        ) {
          return;
        }
        setSaveState("saving");
        try {
          const saved = await api.saveDraft(newOperationId(), {
            ownerKey: `edit:${currentNote.id}`,
            body: nextBody,
            contextJson,
            localOnly: currentNote.localOnly,
            baseVersion: current ? current.version : null,
          });
          draftRef.current = saved;
          setHasDraft(true);
          setSaveError(null);
          if (bodyRef.current !== currentNote.body || titleRef.current !== currentNote.title) {
            dirtyRef.current = true;
            setSaveState("dirty");
          } else {
            dirtyRef.current = false;
            setSaveState("saved");
          }
        } catch (err) {
          dirtyRef.current = true;
          setSaveState("error");
          setSaveError(errorText(err));
        }
      });
      return task;
    },
    [clearTimers, runSaveTask],
  );
  const persistDraftRef = useRef(persistDraft);
  persistDraftRef.current = persistDraft;

  const cleanupEditDraft = useCallback(async (targetNoteId: string) => {
    let pendingDraft = draftRef.current;
    if (!pendingDraft && typeof api.getDraft === "function") {
      try {
        pendingDraft = await api.getDraft(`edit:${targetNoteId}`);
      } catch {
        pendingDraft = null;
      }
    }
    if (!pendingDraft) {
      setHasDraft(false);
      return;
    }
    try {
      await api.deleteDraft(newOperationId(), pendingDraft.id, pendingDraft.version);
    } catch {
      // 版本若刚被其他防抖刷新递增，重查最新版本再清理一次，避免残留「有未保存的修改」
      if (typeof api.getDraft === "function") {
        try {
          const latestDraft = await api.getDraft(`edit:${targetNoteId}`);
          if (latestDraft) {
            await api.deleteDraft(newOperationId(), latestDraft.id, latestDraft.version);
          }
        } catch {
          // 忽略二次清理失败
        }
      }
    }
    draftRef.current = null;
    setHasDraft(false);
  }, []);

  const saveNow = useCallback(
    (force = false): Promise<void> => {
      clearTimers();
      const task = runSaveTask(async () => {
        if (composingRef.current) return;
        const currentNote = noteRef.current;
        if (!currentNote) return;
        const nextTitle = titleRef.current;
        const nextBody = bodyRef.current;
        const last = lastSavedRef.current;
        if (
          !force &&
          last &&
          last.title === nextTitle &&
          last.body === nextBody &&
          last.version === currentNote.version
        ) {
          await cleanupEditDraft(currentNote.id);
          dirtyRef.current = false;
          setSaveState("saved");
          setReading(true);
          return;
        }
        if (conflictRef.current) return;
        setSaveState("saving");
        const opId = newOperationId();
        try {
          const updated = await api.updateNote(
            opId,
            currentNote.id,
            currentNote.version,
            { title: nextTitle, body: nextBody },
          );
          noteRef.current = updated;
          setNote(updated);
          lastSavedRef.current = {
            title: nextTitle,
            body: nextBody,
            version: updated.version,
          };
          await cleanupEditDraft(currentNote.id);
          setLastSavedOpId(opId);
          setSaveError(null);
          setReading(true);
          if (titleRef.current === nextTitle && bodyRef.current === nextBody) {
            dirtyRef.current = false;
            setSaveState("saved");
          } else {
            dirtyRef.current = true;
            setSaveState("dirty");
          }
        } catch (err) {
          if (err instanceof IpcError && err.code === "VERSION_CONFLICT") {
            let latest: Note | null = null;
            try {
              latest = await api.getNote(currentNote.id);
            } catch {
              latest = null;
            }
            const latestVersion =
              err.currentVersion ?? latest?.version ?? currentNote.version + 1;
            setReading(false);
            setConflictState(
              {
                localTitle: titleRef.current,
                localBody: bodyRef.current,
                latestTitle: latest?.title ?? "",
                latestBody: latest?.body ?? "",
                latestVersion,
                reason: t(
                  `检测到其他窗口已保存新版本（当前 v${latestVersion}），已保留你的当前输入。`,
                  `A newer version was saved in another window (currently v${latestVersion}); your current input has been kept.`,
                ),
              },
              latest
                ? { title: latest.title, body: latest.body, version: latest.version }
                : null,
            );
            return;
          }
          dirtyRef.current = true;
          setReading(false);
          setSaveState("error");
          setSaveError(errorText(err));
        }
      });
      return task;
    },
    [cleanupEditDraft, clearTimers, runSaveTask, setConflictState],
  );

  const saveNowRef = useRef(saveNow);
  saveNowRef.current = saveNow;

  const collapseKeepingDraft = useCallback(() => {
    if (conflictRef.current) return;
    void persistDraftRef.current(true).finally(() => {
      setReading(true);
    });
  }, []);

  // 窗口级失焦/隐藏时主动刷新未保存草稿
  useEffect(() => {
    const onWindowBlur = () => {
      if (!conflictRef.current) void persistDraftRef.current(false);
    };
    const onVisibility = () => {
      if (document.hidden && !conflictRef.current) void persistDraftRef.current(false);
    };
    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // 停笔 500ms 保存草稿；IME 组合态期间不写盘
  useEffect(() => {
    if (!noteRef.current) return undefined;
    if (composingRef.current) return undefined;
    if (conflictRef.current) return undefined;
    const last = lastSavedRef.current;
    if (last && last.title === title && last.body === body) return undefined;
    dirtyRef.current = true;
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void persistDraftRef.current(false);
    }, 500);
    if (maxTimerRef.current === null) {
      maxTimerRef.current = window.setTimeout(() => {
        maxTimerRef.current = null;
        void persistDraftRef.current(false);
      }, 1500);
    }
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [title, body, composeTick]);

  // Ctrl+E 快捷切换预览 / 编辑（独立笔记态）
  useEffect(() => {
    if (!standalone) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "e") {
        if (conflictRef.current) return;
        event.preventDefault();
        if (reading) {
          setReading(false);
        } else {
          void saveNowRef.current(false);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [reading, standalone]);

  // 卸载前尽力保存草稿
  useEffect(() => {
    return () => {
      clearTimers();
      compositionDeferRef.current?.end();
      compositionDeferRef.current = null;
      screenshotDeferRef.current?.end();
      screenshotDeferRef.current = null;
      const releaseFile = fileDialogReleaseRef.current;
      fileDialogReleaseRef.current = null;
      releaseFile?.();
      const currentNote = noteRef.current;
      if (currentNote && dirtyRef.current && !conflictRef.current) {
        const draft = draftRef.current;
        const bodyNow = bodyRef.current;
        if (bodyNow === currentNote.body && titleRef.current === currentNote.title) return;
        void runSaveTask(async () => {
          try {
            await api.saveDraft(newOperationId(), {
              ownerKey: `edit:${currentNote.id}`,
              body: bodyNow,
              contextJson: JSON.stringify({
                baseVersion: currentNote.version,
                color: currentNote.color,
                day: currentNote.day,
              }),
              localOnly: currentNote.localOnly,
              baseVersion: draft ? draft.version : null,
            });
          } catch {
            // 关闭路径尽力保存草稿
          }
        });
      }
    };
  }, [clearTimers, runSaveTask]);

  const applyPatch = useCallback(
    async (patch: NotePatch): Promise<boolean> => {
      if (busyAction) return false;
      setBusyAction(true);
      try {
        await saveChainRef.current.catch(() => undefined);
        const current = noteRef.current;
        if (!current) return false;
        const updated = await api.updateNote(newOperationId(), current.id, current.version, patch);
        noteRef.current = updated;
        setNote(updated);
        if (patch.body !== undefined && patch.body !== null) {
          bodyRef.current = updated.body;
          setBody(updated.body);
        }
        if (patch.title !== undefined && patch.title !== null) {
          titleRef.current = updated.title;
          setTitle(updated.title);
        }
        if (lastSavedRef.current) {
          lastSavedRef.current = {
            title: patch.title !== undefined && patch.title !== null ? updated.title : lastSavedRef.current.title,
            body: patch.body !== undefined && patch.body !== null ? updated.body : lastSavedRef.current.body,
            version: updated.version,
          };
        }
        if (patch.tags !== undefined) {
          refreshTagsCatalog();
        }
        if (patch.pinnedToLibrary !== undefined) {
          void refreshProvenance(updated);
        }
        setSaveError(null);
        return true;
      } catch (err) {
        if (err instanceof IpcError && err.code === "VERSION_CONFLICT") {
          const current = noteRef.current;
          let latest: Note | null = null;
          if (current) {
            try {
              latest = await api.getNote(current.id);
            } catch {
              latest = null;
            }
          }
          const latestVersion = err.currentVersion ?? latest?.version ?? 1;
          setConflictState(
            {
              localTitle: titleRef.current,
              localBody: bodyRef.current,
              latestTitle: latest?.title ?? "",
              latestBody: latest?.body ?? "",
              latestVersion,
              reason: t(
                `修改属性时检测到新版本（v${latestVersion}），已保留你的当前输入。`,
                `A newer version was detected while updating properties (v${latestVersion}); your current input has been kept.`,
              ),
            },
            latest ? { title: latest.title, body: latest.body, version: latest.version } : null,
          );
        } else {
          setSaveError(errorText(err));
          show(t("属性保存失败", "Failed to save properties"), { tone: "error", detail: errorText(err) });
        }
        return false;
      } finally {
        setBusyAction(false);
      }
    },
    [busyAction, refreshProvenance, refreshTagsCatalog, setConflictState, show],
  );

  const handleTagsChange = useCallback(
    async (nextTags: string[]) => {
      const normalized = normalizeTags(nextTags);
      await applyPatch({ tags: normalized });
    },
    [applyPatch],
  );

  const handleTogglePinToLibrary = useCallback(async () => {
    const current = noteRef.current;
    if (!current) return;
    const nextPinned = !current.pinnedToLibrary;
    const patch: NotePatch = { pinnedToLibrary: nextPinned };
    if (!nextPinned && !current.day) {
      patch.day = msToIsoDate(current.createdAt) || todayIso();
    }
    const ok = await applyPatch(patch);
    if (!ok) return;
    show(nextPinned ? t("已转为笔记（可在「笔记」页查看）", "Converted to a note (view it on the Notes page)") : t("已转为便签", "Converted to a sticky note"), {
      tone: "success",
      durationMs: 2400,
    });
  }, [applyPatch, show]);

  const handleChecklistToggle = useCallback(
    async (lineIndex: number) => {
      const { changed, nextText } = toggleChecklistLine(bodyRef.current, lineIndex);
      if (!changed) return;
      bodyRef.current = nextText;
      setBody(nextText);
      await applyPatch({ body: nextText });
    },
    [applyPatch],
  );

  const syncActiveTagQuery = (element: HTMLTextAreaElement) => {
    const start = element.selectionStart ?? 0;
    const end = element.selectionEnd ?? 0;
    if (!composingRef.current && start === end) {
      setActiveTagQuery(detectActiveTagQuery(element.value, start));
    } else {
      setActiveTagQuery(null);
    }
  };

  const applyTagSuggestion = useCallback(
    (tag: string) => {
      const q = activeTagQuery;
      if (!q) return;
      const { nextText, nextCaret } = applyInlineTagReplacement(bodyRef.current, q);
      bodyRef.current = nextText;
      setBody(nextText);
      setActiveTagQuery(null);
      dirtyRef.current = true;
      setSaveState((previous) => (previous === "conflict" ? previous : "dirty"));
      const currentTags = noteRef.current?.tags ?? [];
      const nextTags = normalizeTags([...currentTags, tag]);
      void applyPatch({ tags: nextTags });
      requestAnimationFrame(() => {
        const el = bodyTextareaRef.current;
        if (!el) return;
        el.focus();
        el.selectionStart = nextCaret;
        el.selectionEnd = nextCaret;
      });
    },
    [activeTagQuery, applyPatch],
  );

  const handleBodyChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const rawValue = event.target.value;
    const rawCaret = event.target.selectionStart ?? rawValue.length;
    const native = event.nativeEvent as InputEvent;
    const composing = composingRef.current || Boolean(native?.isComposing);
    const shorthand = !composing
      ? autoConvertChecklistShorthand(bodyRef.current, rawValue, rawCaret)
      : null;
    const value = shorthand ? shorthand.nextValue : rawValue;
    const nextCaret = shorthand ? shorthand.caret : rawCaret;
    const nextEnd = shorthand ? nextCaret : (event.target.selectionEnd ?? value.length);
    bodyRef.current = value;
    setBody(value);
    dirtyRef.current = true;
    setSaveState((previous) => (previous === "conflict" ? previous : "dirty"));
    if (!composing && nextCaret === nextEnd) {
      setActiveTagQuery(detectActiveTagQuery(value, nextCaret));
    } else {
      setActiveTagQuery(null);
    }
    if (shorthand) {
      requestAnimationFrame(() => {
        const el = bodyTextareaRef.current;
        if (!el) return;
        el.selectionStart = nextCaret;
        el.selectionEnd = nextCaret;
      });
    }
  };

  const handleTitleChange = (event: ChangeEvent<HTMLInputElement>) => {
    const value = event.target.value;
    titleRef.current = value;
    setTitle(value);
    dirtyRef.current = true;
    setSaveState((previous) => (previous === "conflict" ? previous : "dirty"));
  };

  const closeCard = useCallback(async () => {
    if (composingRef.current) return;
    await saveNowRef.current(false);
    if (dirtyRef.current || conflictRef.current) return;
    if (isRealWindow) await closeCurrentSurface();
    else onClose?.();
  }, [isRealWindow, onClose]);

  useEffect(() => {
    if (!isRealWindow) return;
    const listener = onSurfaceCloseRequested(() => {
      void closeCard();
    });
    return () => {
      void listener.then((off) => off());
    };
  }, [isRealWindow, closeCard]);

  const flushOnBlur = () => {
    composingRef.current = false;
    setActiveTagQuery(null);
    compositionDeferRef.current?.end();
    compositionDeferRef.current = null;
    if (conflictRef.current) return;
    const last = lastSavedRef.current;
    if (last && last.title === titleRef.current && last.body === bodyRef.current) return;
    void persistDraftRef.current(false);
  };

  const handleBodyKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const native = event.nativeEvent;
    if (composingRef.current || native.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (activeTagQuery) {
        setActiveTagQuery(null);
        return;
      }
      collapseKeepingDraft();
      return;
    }
    // §3.1 零冲突 #标签 空格吸收为结构化胶囊（跳过标题 `# `、代码与十六进制色值）
    if (event.key === " " && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const target = event.currentTarget;
      const caret = target.selectionStart ?? bodyRef.current.length;
      if (caret === (target.selectionEnd ?? caret)) {
        const absorbed = absorbTrailingTagToken(bodyRef.current, caret);
        if (absorbed) {
          event.preventDefault();
          bodyRef.current = absorbed.nextText;
          setBody(absorbed.nextText);
          setActiveTagQuery(null);
          dirtyRef.current = true;
          setSaveState((previous) => (previous === "conflict" ? previous : "dirty"));
          const currentTags = noteRef.current?.tags ?? [];
          const nextTags = normalizeTags([...currentTags, absorbed.tag]);
          void applyPatch({ tags: nextTags });
          requestAnimationFrame(() => {
            target.selectionStart = absorbed.nextCaret;
            target.selectionEnd = absorbed.nextCaret;
          });
          return;
        }
      }
    }
    const isFormalNote = Boolean(noteRef.current?.pinnedToLibrary);
    if (isCtrlEnterSubmitKey(event)) {
      event.preventDefault();
      if (event.repeat) return;
      setActiveTagQuery(null);
      void saveNowRef.current(false);
      return;
    }
    if (isShiftNewlineKey(event) || (isFormalNote && isPlainEnterSubmitKey(event))) {
      const target = event.currentTarget;
      const start = target.selectionStart ?? bodyRef.current.length;
      const lineStart = bodyRef.current.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
      const lineEndIdx = bodyRef.current.indexOf("\n", start);
      const currentLine = bodyRef.current.slice(
        lineStart,
        lineEndIdx === -1 ? bodyRef.current.length : lineEndIdx,
      );
      if (parseChecklistLine(currentLine) === null) {
        return;
      }
      event.preventDefault();
      const { nextValue, caret } = insertSmartNewline(target, bodyRef.current);
      bodyRef.current = nextValue;
      setBody(nextValue);
      setActiveTagQuery(null);
      dirtyRef.current = true;
      setSaveState((previous) => (previous === "conflict" ? previous : "dirty"));
      requestAnimationFrame(() => {
        target.selectionStart = caret;
        target.selectionEnd = caret;
      });
      return;
    }
    if (!isFormalNote && isPlainEnterSubmitKey(event)) {
      event.preventDefault();
      if (event.repeat) return;
      setActiveTagQuery(null);
      void saveNowRef.current(false);
    }
  };

  const applyFormat = (action: MarkdownFormatAction) => {
    setFormatMenuOpen(false);
    if (reading) {
      setReading(false);
    }
    requestAnimationFrame(() => {
      const ta = bodyTextareaRef.current;
      const selStart = ta?.selectionStart ?? bodyRef.current.length;
      const selEnd = ta?.selectionEnd ?? selStart;
      const { nextText, nextStart, nextEnd } = applyMarkdownFormat(
        bodyRef.current,
        selStart,
        selEnd,
        action,
      );
      bodyRef.current = nextText;
      setBody(nextText);
      dirtyRef.current = true;
      setSaveState((prev) => (prev === "conflict" ? prev : "dirty"));
      requestAnimationFrame(() => {
        const el = bodyTextareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(nextStart, nextEnd);
      });
    });
  };

  const resumeEditing = () => {
    setReading(false);
    requestAnimationFrame(() => bodyTextareaRef.current?.focus());
  };

  const handleKeepMine = async () => {
    if (!conflict || conflictBusy) return;
    setConflictBusy(true);
    try {
      const baseVersion = conflictLatestRef.current?.version ?? conflict.latestVersion;
      const updated = await api.updateNote(
        newOperationId(),
        activeIdRef.current,
        baseVersion,
        { title: titleRef.current, body: bodyRef.current },
      );
      noteRef.current = updated;
      setNote(updated);
      lastSavedRef.current = {
        title: titleRef.current,
        body: bodyRef.current,
        version: updated.version,
      };
      const pendingDraft = draftRef.current;
      if (pendingDraft) {
        await api
          .deleteDraft(newOperationId(), pendingDraft.id, pendingDraft.version)
          .catch(() => undefined);
        draftRef.current = null;
        setHasDraft(false);
      }
      dirtyRef.current = false;
      conflictRef.current = null;
      conflictLatestRef.current = null;
      setConflict(null);
      setSaveState("saved");
      setSaveError(null);
      setReading(true);
      setLastSavedOpId(null);
    } catch (err) {
      if (err instanceof IpcError && err.code === "VERSION_CONFLICT") {
        let latest: Note | null = null;
        try {
          latest = await api.getNote(activeIdRef.current);
        } catch {
          latest = null;
        }
        const nextVersion = err.currentVersion ?? latest?.version ?? conflict.latestVersion + 1;
        setConflictState(
          {
            ...conflict,
            latestTitle: latest?.title ?? conflict.latestTitle,
            latestBody: latest?.body ?? conflict.latestBody,
            latestVersion: nextVersion,
            reason: t(
              `覆盖保存时又遇到更新版本（v${nextVersion}），请再次确认。`,
              `A newer version appeared again while overwriting (v${nextVersion}); please confirm again.`,
            ),
          },
          latest ? { title: latest.title, body: latest.body, version: latest.version } : null,
        );
      } else {
        show(t("覆盖保存失败", "Failed to overwrite"), { tone: "error", detail: errorText(err) });
      }
    } finally {
      setConflictBusy(false);
    }
  };

  const handleAdoptLatest = async () => {
    if (!conflict || conflictBusy) return;
    setConflictBusy(true);
    try {
      let latest: Note | null = null;
      try {
        latest = await api.getNote(activeIdRef.current);
      } catch {
        latest = null;
      }
      if (latest) {
        applyLoadedNote(latest);
      } else if (conflictLatestRef.current) {
        const fallback = conflictLatestRef.current;
        if (noteRef.current) {
          const merged = {
            ...noteRef.current,
            title: fallback.title,
            body: fallback.body,
            version: fallback.version,
          };
          applyLoadedNote(merged);
        }
      }
      const pendingDraft = draftRef.current;
      if (pendingDraft) {
        await api
          .deleteDraft(newOperationId(), pendingDraft.id, pendingDraft.version)
          .catch(() => undefined);
        draftRef.current = null;
        setHasDraft(false);
      }
      conflictRef.current = null;
      conflictLatestRef.current = null;
      setConflict(null);
      setSaveError(null);
      setReading(false);
    } finally {
      setConflictBusy(false);
    }
  };

  const handleSaveAsNew = async () => {
    if (!conflict || conflictBusy) return;
    setConflictBusy(true);
    try {
      const current = noteRef.current;
      const created = await api.createNote(newOperationId(), {
        title: titleRef.current,
        body: bodyRef.current,
        day: current?.day ?? null,
        color: current?.color ?? "ivory",
        localOnly: current?.localOnly ?? false,
        searchable: current?.searchable ?? true,
      });
      const pendingDraft = draftRef.current;
      if (pendingDraft) {
        await api
          .deleteDraft(newOperationId(), pendingDraft.id, pendingDraft.version)
          .catch(() => undefined);
        draftRef.current = null;
        setHasDraft(false);
      }
      conflictRef.current = null;
      conflictLatestRef.current = null;
      setConflict(null);
      activeIdRef.current = created.id;
      setActiveId(created.id);
      applyLoadedNote(created);
      setReading(false);
      onSwitchedNote?.(created.id);
      show(t("已另存为新便签", "Saved as a new sticky note"), { tone: "success" });
    } catch (err) {
      show(t("另存失败", "Save as new failed"), { tone: "error", detail: errorText(err) });
    } finally {
      setConflictBusy(false);
    }
  };

  const handleUndoFailure = useCallback(
    async (err: unknown) => {
      if (isIpcCode(err, "UNDO_CONFLICT") || isIpcCode(err, "VERSION_CONFLICT")) {
        let latest: Note | null = null;
        try {
          latest = await api.getNote(activeIdRef.current);
        } catch {
          latest = null;
        }
        const currentVersion = err instanceof IpcError ? err.currentVersion : null;
        const latestVersion = currentVersion ?? latest?.version ?? noteRef.current?.version ?? 1;
        setConflictState(
          {
            localTitle: titleRef.current,
            localBody: bodyRef.current,
            latestTitle: latest?.title ?? "",
            latestBody: latest?.body ?? "",
            latestVersion,
            reason: t(
              `撤销冲突：内容已被后续修改（当前 v${latestVersion}），已保留你的当前内容供比较。`,
              `Undo conflict: content was modified later (currently v${latestVersion}); your current content has been kept for comparison.`,
            ),
          },
          latest ? { title: latest.title, body: latest.body, version: latest.version } : null,
        );
        return;
      }
      show(t("撤销失败", "Undo failed"), { tone: "error", detail: errorText(err) });
    },
    [setConflictState, show],
  );

  const handleDelete = async () => {
    const current = noteRef.current;
    if (!current || busyAction) return;
    setBusyAction(true);
    try {
      clearTimers();
      await saveChainRef.current.catch(() => undefined);
      const latestNote = noteRef.current ?? current;
      const opId = newOperationId();
      if (dirtyRef.current) {
        await saveNowRef.current(false);
        if (dirtyRef.current || conflictRef.current) return;
      }
      const target = noteRef.current ?? latestNote;
      deleting.current = true;
      try {
        await api.deleteNote(opId, target.id, target.version);
        await closeDeleted(opId);
      } finally {
        deleting.current = false;
      }
      if (closedDeleted.current) return;
      show(t("已移入回收站", "Moved to Trash"), {
        tone: "success",
        action: {
          label: t("撤销", "Undo"),
          onClick: async () => {
            try {
              await undoOperation(opId);
              dismiss();
              await loadNote(activeIdRef.current);
            } catch (err) {
              dismiss();
              await handleUndoFailure(err);
            }
          },
        },
      });
    } catch (err) {
      if (err instanceof IpcError && err.code === "VERSION_CONFLICT") {
        let latest: Note | null = null;
        try {
          latest = await api.getNote(activeIdRef.current);
        } catch {
          latest = null;
        }
        const latestVersion = err.currentVersion ?? latest?.version ?? 1;
        setConflictState(
          {
            localTitle: titleRef.current,
            localBody: bodyRef.current,
            latestTitle: latest?.title ?? "",
            latestBody: latest?.body ?? "",
            latestVersion,
            reason: t(
              `删除时检测到新版本（v${latestVersion}），已保留你的当前输入。`,
              `A newer version was detected while deleting (v${latestVersion}); your current input has been kept.`,
            ),
          },
          latest ? { title: latest.title, body: latest.body, version: latest.version } : null,
        );
      } else {
        show(t("删除失败", "Delete failed"), { tone: "error", detail: errorText(err) });
      }
    } finally {
      setBusyAction(false);
    }
  };

  const handleTogglePin = async () => {
    const next = !pinned;
    try {
      const label = windowLabel ?? `note-win-${activeIdRef.current}`;
      const result = await api.setWindowAlwaysOnTop(label, next);
      setPinned(result);
      if (
        standalone &&
        result &&
        !dirtyRef.current &&
        !conflictRef.current &&
        saveState === "saved"
      ) {
        setReading(true);
      }
    } catch (err) {
      show(t("置顶切换失败", "Failed to toggle always on top"), { tone: "error", detail: errorText(err) });
    }
  };

  const handleChangeOpacity = (percent: number) => {
    const next = clampStickerOpacity(percent / 100);
    setStickerOpacity(next);
    try {
      window.localStorage?.setItem("stellajot:sticker-opacity", String(next));
    } catch {
      // 忽略
    }
  };

  const handleOpenStandalone = async () => {
    try {
      const label = await api.openNoteWindow(activeIdRef.current, pinned);
      show(t("已打开独立便签窗口", "Opened standalone note window"), { detail: label, tone: "success", durationMs: 2500 });
    } catch (err) {
      show(t("打开独立窗口失败", "Failed to open standalone window"), { tone: "error", detail: errorText(err) });
    }
  };

  const noteFileInputRef = useRef<HTMLInputElement | null>(null);
  const [insertUndo, setInsertUndo] = useState<{
    before: string;
    caretBefore: number;
  } | null>(null);
  const insertUndoTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (insertUndoTimerRef.current !== null) {
        window.clearTimeout(insertUndoTimerRef.current);
      }
    },
    [],
  );

  const insertTextAtCursor = useCallback((insertion: string) => {
    const clean = insertion.trim();
    if (!clean) return;
    setReading(false);
    const ta = bodyTextareaRef.current;
    const current = bodyRef.current;
    const start = ta ? (ta.selectionStart ?? current.length) : current.length;
    const end = ta ? (ta.selectionEnd ?? start) : current.length;
    const prefix = start > 0 && !/[\s\n]$/.test(current.slice(0, start)) ? " " : "";
    const next = current.slice(0, start) + prefix + clean + current.slice(end);
    const nextCaret = start + prefix.length + clean.length;
    bodyRef.current = next;
    setBody(next);
    dirtyRef.current = true;
    setSaveState((previous) => (previous === "conflict" ? previous : "dirty"));
    setInsertUndo({ before: current, caretBefore: start });
    if (insertUndoTimerRef.current !== null) {
      window.clearTimeout(insertUndoTimerRef.current);
    }
    insertUndoTimerRef.current = window.setTimeout(() => {
      insertUndoTimerRef.current = null;
      setInsertUndo(null);
    }, 6000);
    requestAnimationFrame(() => {
      const el = bodyTextareaRef.current;
      if (!el) return;
      el.focus();
      el.selectionStart = nextCaret;
      el.selectionEnd = nextCaret;
    });
  }, []);

  const handleUndoInsert = useCallback(() => {
    if (!insertUndo) return;
    if (insertUndoTimerRef.current !== null) {
      window.clearTimeout(insertUndoTimerRef.current);
      insertUndoTimerRef.current = null;
    }
    const { before, caretBefore } = insertUndo;
    setInsertUndo(null);
    bodyRef.current = before;
    setBody(before);
    dirtyRef.current = true;
    setSaveState((previous) => (previous === "conflict" ? previous : "dirty"));
    requestAnimationFrame(() => {
      const el = bodyTextareaRef.current;
      if (!el) return;
      el.focus();
      el.selectionStart = caretBefore;
      el.selectionEnd = caretBefore;
    });
  }, [insertUndo]);

  const handleDeleteNoteAttachment = useCallback(
    async (attachment: Attachment) => {
      const isAudio =
        attachment.mediaKind === "audio" ||
        /\.(wav|m4a|mp3|ogg|aac|webm|flac|wma|amr)$/i.test(attachment.relPath);
      const noun = isAudio ? t("语音", "audio") : t("图片", "image");
      const opId = newOperationId();
      try {
        await api.deleteAttachment(opId, attachment.id, attachment.version);
        await refreshAttachments();
        show(t(`已删除${noun}`, `Deleted ${noun}`), {
          tone: "success",
          durationMs: 5000,
          action: {
            label: t("撤销", "Undo"),
            onClick: async () => {
              try {
                const ok = await undoOperation(opId);
                if (ok) await refreshAttachments();
              } catch (err) {
                show(t(`撤销删除${noun}失败`, `Failed to undo deletion of ${noun}`), { tone: "error", detail: errorText(err) });
              }
            },
          },
        });
      } catch (err) {
        show(t(`删除${noun}失败`, `Failed to delete ${noun}`), { tone: "error", detail: errorText(err) });
      }
    },
    [refreshAttachments, show],
  );

  const voice = useVoiceRecorder({
    voiceEnabled: voiceFeatureEnabled,
    isPrivate: false,
    disabled: Boolean(conflict) || busyAction,
    resolveOwner: async () => ({ noteId: activeIdRef.current }),
    onBeforeStart: () => {
      setReading(false);
    },
    onTranscript: (transcript) => {
      insertTextAtCursor(transcript);
    },
    onAttachmentSaved: async () => {
      await refreshAttachments();
    },
    onInfo: (message, tone) => {
      show(message, { tone: tone ?? "info", durationMs: 3000 });
    },
    onError: (message) => {
      show(message, { tone: "error" });
    },
  });

  const uploadDataUrlToNote = useCallback(
    async (dataUrl: string, name: string) => {
      const key = `upload-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      setPendingUploads((previous) => [...previous, { key, dataUrl, name, status: "saving" }]);
      try {
        await api.addAttachmentBytes(
          newOperationId(),
          { noteId: activeIdRef.current },
          name,
          dataUrl,
        );
        setPendingUploads((previous) => previous.filter((item) => item.key !== key));
        await refreshAttachments();
        void api
          .runOcrJobs(4)
          .then(() => refreshAttachments())
          .catch(() => undefined);
      } catch (err) {
        setPendingUploads((previous) =>
          previous.map((item) =>
            item.key === key ? { ...item, status: "error", error: errorText(err) } : item,
          ),
        );
      }
    },
    [refreshAttachments],
  );

  const uploadFiles = useCallback(
    async (files: File[]) => {
      for (const file of files) {
        if (
          !file.type.startsWith("image/") &&
          !/\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name)
        )
          continue;
        let dataUrl: string;
        try {
          dataUrl = await readFileAsDataUrl(file);
        } catch (err) {
          show(t("读取图片失败", "Failed to read image"), { tone: "error", detail: errorText(err) });
          continue;
        }
        await uploadDataUrlToNote(dataUrl, clipboardImageName(file));
      }
    },
    [show, uploadDataUrlToNote],
  );

  const startNoteScreenshot = useCallback(async () => {
    screenshotDeferRef.current?.end();
    const screenshotDefer = beginDockDefer("screenshot");
    screenshotDeferRef.current = screenshotDefer;
    try {
      const capsNow = getPlatformCapabilities();
      if (!capsNow.supportsScreenCapture && capsNow.supportsCameraCapture) {
        const photo = await nativeMobile.capturePhoto({ isPrivate: false });
        if (photo?.base64Data) {
          await uploadDataUrlToNote(
            photo.base64Data,
            photo.fileName ||
              `photo-${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}.jpg`,
          );
        }
        return;
      }
      const dataUrl = await api.captureRegion();
      if (dataUrl) {
        await uploadDataUrlToNote(
          dataUrl,
          `screenshot-${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}.png`,
        );
      }
    } catch (err) {
      show(t("截图失败", "Screenshot failed"), { tone: "error", detail: errorText(err) });
    } finally {
      screenshotDefer.end();
      if (screenshotDeferRef.current === screenshotDefer) screenshotDeferRef.current = null;
    }
  }, [show, uploadDataUrlToNote]);

  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (composingRef.current) return;
    const files = extractImageFiles(event.clipboardData);
    if (files.length > 0) {
      event.preventDefault();
      void uploadFiles(files);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    const files = extractImageFiles(event.dataTransfer);
    if (files.length > 0) {
      event.preventDefault();
      void uploadFiles(files);
    }
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (Array.from(event.dataTransfer?.types ?? []).includes("Files")) {
      event.preventDefault();
    }
  };

  const extractedHeading = useMemo(
    () => extractNoteHeading(title, body),
    [title, body],
  );

  const charCount = useMemo(() => Array.from(body.trim()).length, [body]);

  const statusText =
    saveState === "saving"
      ? t("正在保存…", "Saving…")
      : saveState === "saved"
        ? t("已保存", "Saved")
        : saveState === "error"
          ? t("保存失败（保留原文+重试）", "Save failed (content kept + retry)")
          : saveState === "conflict"
            ? t("版本冲突 · 已保留你的输入", "Version conflict · Your input was kept")
            : saveState === "dirty"
              ? t("未保存", "Unsaved")
              : t("正在载入…", "Loading…");

  if (loadError && !note) {
    return (
      <article className="note-card paper-ivory" data-paper="ivory">
        <div className="note-error" role="alert">
          <button type="button" className="btn tiny" onClick={() => void closeCard()}>
            {t("关闭便签", "Close note")}
          </button>
          <p>{t(`便签载入失败：${loadError}`, `Failed to load note: ${loadError}`)}</p>
          <button
            type="button"
            className="btn tiny primary"
            onClick={() => void loadNote(activeIdRef.current)}
          >
            {t("重试", "Retry")}
          </button>
        </div>
      </article>
    );
  }

  if (!note) {
    return (
      <article className="note-card paper-ivory is-loading" data-paper="ivory" aria-busy="true">
        <p className="muted">{t("正在载入便签…", "Loading note…")}</p>
      </article>
    );
  }

  const colorDef = resolveColorDef(note.color, palette.colors);
  const hasColorTint = Boolean(note.color && note.color !== "none" && colorDef?.hex);
  const isMinimalPinned =
    standalone && pinned && reading && !conflict && saveState === "saved";
  const isStudioMode = standalone && !isMinimalPinned;

  const accentHex = hasColorTint && colorDef?.hex ? colorDef.hex : "var(--primary)";
  const cardStyle: React.CSSProperties = {
    ...(hasColorTint && colorDef?.hex
      ? ({
          "--note-paper-tint": colorDef.hex,
          "--note-accent-strip": colorDef.hex,
        } as React.CSSProperties)
      : ({ "--note-accent-strip": "var(--primary)" } as React.CSSProperties)),
    ...(standalone && stickerOpacity < 1 ? { opacity: stickerOpacity } : {}),
  };

  const openExternal = (url: string) => {
    void api.openExternalUrl(url).catch(() => undefined);
  };

  const skipExtractedFirstLine =
    (isMinimalPinned || isStudioMode) &&
    (extractedHeading.fromBodyFirstLine ||
      (isMinimalPinned && Boolean(extractedHeading.heading)));
  const readingBodyText = skipExtractedFirstLine
    ? extractedHeading.bodyWithoutHeading
    : note.body;
  const readingLineOffset = skipExtractedFirstLine
    ? note.body.replace(/\r\n/g, "\n").split("\n").length -
      extractedHeading.bodyWithoutHeading.split("\n").length
    : 0;

  const renderAttributesAndTools = () => (
    <div className={isStudioMode ? "note-studio-footer" : "note-footer-stack"}>
      <div className="note-attributes">
        {colorDef?.legacy ? (
          <span
            className="legacy-color-mark"
            title={colorDef.name}
            aria-label={t(`旧色 ${colorDef.name}`, `Legacy color ${colorDef.name}`)}
          >
            <span
              className="color-dot"
              style={{ background: colorDef.hex }}
              aria-hidden="true"
            />
          </span>
        ) : null}
        <ColorPicker
          color={note.color}
          colors={palette.colors}
          display={palette.display}
          disabled={busyAction || saveState === "conflict"}
          onChange={(nextColor) => {
            if (note.color !== nextColor) void applyPatch({ color: nextColor });
          }}
        />
        {note.localOnly ? (
          <span
            className="local-only-flag"
            role="note"
            title={t("历史记录：仅本地保存与导出，不参与云端同步", "Legacy record: saved and exported locally only; not synced to the cloud")}
          >
            {t("仅本地", "Local only")}
          </span>
        ) : null}
        {!note.searchable ? (
          <span
            className="searchable-off-flag"
            role="note"
            title={t("历史记录已关闭搜索，不参与本地搜索与推荐", "Legacy record: search disabled; excluded from local search and recommendations")}
          >
            {t("不参与搜索", "Not searchable")}
          </span>
        ) : null}
      </div>

      <div className="note-attach-toolbar composer-tools">
        <div className="shot-split">
          <button
            type="button"
            className="tool shot-main"
            aria-label={getPlatformCapabilities().platform === "harmonyos-mobile" ? t("拍照", "Take photo") : t("截图", "Screenshot")}
            title={getPlatformCapabilities().platform === "harmonyos-mobile" ? t("拍照", "Take photo") : t("截图", "Screenshot")}
            onClick={() => void startNoteScreenshot()}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
              <path d="M3 8V5a2 2 0 0 1 2-2h3m8 0h3a2 2 0 0 1 2 2v3m0 8v3a2 2 0 0 1-2 2h-3m-8 0H5a2 2 0 0 1-2-2v-3M8 9h8m-4 0v7m-2 0h4" />
            </svg>
            <span className="tool-label">
              {getPlatformCapabilities().platform === "harmonyos-mobile" ? t("拍照", "Take photo") : t("截图", "Screenshot")}
            </span>
          </button>
          {getPlatformCapabilities().platform !== "harmonyos-mobile" ? (
            <button
              type="button"
              className="tool shot-caret"
              aria-label={t("选择本地图片", "Choose local image")}
              title={t("选择本地图片", "Choose local image")}
              onClick={() => {
                const previousRelease = fileDialogReleaseRef.current;
                fileDialogReleaseRef.current = null;
                previousRelease?.();
                const fileDefer = beginDockDefer("file_dialog");
                const release = () => {
                  fileDefer.end();
                  window.removeEventListener("focus", onWindowFocus);
                  if (fileDialogReleaseRef.current === release) fileDialogReleaseRef.current = null;
                };
                const onWindowFocus = () => release();
                fileDialogReleaseRef.current = release;
                window.addEventListener("focus", onWindowFocus, { once: true });
                noteFileInputRef.current?.click();
              }}
            >
              ▾
            </button>
          ) : null}
        </div>
        {voiceFeatureEnabled ? (
          <VoiceSplitButton
            voice={voice}
            disabled={Boolean(conflict) || busyAction}
            showLabel={isStudioMode}
          />
        ) : null}
        <button
          type="button"
          className="tool checklist-btn"
          aria-label={t("切换清单", "Toggle checklist")}
          title={t("切换当前行或选中行为清单（行首输入 [] + 空格也可）", "Toggle checklist for the current line or selection (or type [] + Space at line start)")}
          disabled={reading}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            const ta = bodyTextareaRef.current;
            if (!ta) return;
            const selStart = ta.selectionStart ?? bodyRef.current.length;
            const selEnd = ta.selectionEnd ?? selStart;
            const { nextText, nextStart, nextEnd } = toggleSelectionChecklist(
              bodyRef.current,
              selStart,
              selEnd,
            );
            if (nextText !== bodyRef.current) {
              bodyRef.current = nextText;
              setBody(nextText);
              dirtyRef.current = true;
              setSaveState((previous) => (previous === "conflict" ? previous : "dirty"));
            }
            requestAnimationFrame(() => {
              const el = bodyTextareaRef.current;
              if (!el) return;
              el.focus();
              el.setSelectionRange(nextStart, nextEnd);
            });
          }}
        >
          <Icon name="checklist" />
          <span className="tool-label">{t("清单", "Checklist")}</span>
        </button>

        {isStudioMode ? (
          <div className="md-format-wrap">
            <button
              type="button"
              className={`tool md-format-btn ${formatMenuOpen ? "active" : ""}`}
              aria-label={t("Markdown 格式工具", "Markdown formatting tools")}
              aria-expanded={formatMenuOpen}
              title={t("插入 Markdown 格式", "Insert Markdown formatting")}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setFormatMenuOpen((open) => !open)}
            >
              Aa
            </button>
            {formatMenuOpen ? (
              <div className="md-format-menu" role="menu" aria-label={t("Markdown 格式选项", "Markdown format options")}>
                <button type="button" role="menuitem" onClick={() => applyFormat("heading")}>
                  {t("## 小节标题", "## Section heading")}
                </button>
                <button type="button" role="menuitem" onClick={() => applyFormat("bold")}>
                  {t("**加粗**", "**Bold**")}
                </button>
                <button type="button" role="menuitem" onClick={() => applyFormat("italic")}>
                  {t("*斜体*", "*Italic*")}
                </button>
                <button type="button" role="menuitem" onClick={() => applyFormat("quote")}>
                  {t("> 引用", "> Quote")}
                </button>
                <button type="button" role="menuitem" onClick={() => applyFormat("code")}>
                  {t("`行内代码`", "`Inline code`")}
                </button>
                <button type="button" role="menuitem" onClick={() => applyFormat("codeblock")}>
                  {t("``` 代码块", "``` Code block")}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        <input
          ref={noteFileInputRef}
          type="file"
          accept="image/*"
          multiple
          className="visually-hidden"
          aria-label={t("上传本地图片", "Upload local image")}
          onChange={(event) => {
            const releaseFile = fileDialogReleaseRef.current;
            fileDialogReleaseRef.current = null;
            releaseFile?.();
            const files = Array.from(event.target.files ?? []);
            event.target.value = "";
            if (files.length > 0) void uploadFiles(files);
          }}
        />
      </div>
      {isStudioMode ? (
        <span className="note-studio-wordcount" aria-label={t("字数统计", "Word count")}>
          {t(`${charCount} 字 · Markdown`, `${charCount} chars · Markdown`)}
        </span>
      ) : null}
    </div>
  );

  const renderMainContent = () => (
    <>
      {conflict ? (
        <ConflictBanner
          conflict={conflict}
          busy={conflictBusy}
          onKeepMine={handleKeepMine}
          onAdoptLatest={handleAdoptLatest}
          onSaveAsNew={handleSaveAsNew}
        />
      ) : null}

      {saveState === "error" ? (
        <div className="save-error-banner" role="alert">
          <span>{t("保存失败，原文已保留：", "Save failed; content preserved: ")}{saveError ?? t("磁盘或数据库暂时不可用", "Disk or database temporarily unavailable")}</span>
          <button
            type="button"
            className="btn tiny"
            onClick={() => void saveNowRef.current(true)}
          >
            {t("重试保存", "Retry save")}
          </button>
        </div>
      ) : null}

      {isStudioMode ? (
        <div className="note-studio-head-block">
          <input
            type="text"
            className="note-studio-title-input"
            aria-label={note.pinnedToLibrary ? t("笔记标题", "Note title") : t("便签标题", "Sticky note title")}
            placeholder={note.pinnedToLibrary ? t("无标题笔记（可选）", "Untitled note (optional)") : t("无标题便签（可选）", "Untitled sticky note (optional)")}
            value={title || (extractedHeading.fromBodyFirstLine ? extractedHeading.heading ?? "" : "")}
            onChange={handleTitleChange}
            onBlur={flushOnBlur}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                if (reading) setReading(false);
                requestAnimationFrame(() => bodyTextareaRef.current?.focus());
              }
            }}
          />
          <TagBar
            tags={note.tags ?? []}
            suggestions={allTags}
            editable={!conflict}
            onChange={(next) => void handleTagsChange(next)}
          />
        </div>
      ) : !isMinimalPinned ? (
        <TagBar
          tags={note.tags ?? []}
          suggestions={allTags}
          editable={!conflict}
          compact
          onChange={(next) => void handleTagsChange(next)}
        />
      ) : null}

      {reading ? (
        <div
          className={`note-reading ${isMinimalPinned ? "is-sticky-reading" : ""} ${
            isStudioMode ? "is-studio-reading" : ""
          }`}
          role="button"
          tabIndex={0}
          aria-label={t("继续编辑便签", "Continue editing note")}
          title={t("点击继续编辑", "Click to continue editing")}
          onClick={resumeEditing}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              resumeEditing();
            }
          }}
        >
          {readingBodyText.trim() ? (
            <MarkdownView
              text={readingBodyText}
              tier={isStudioMode ? "full" : "compact"}
              lineIndexOffset={readingLineOffset}
              interactiveChecklist={!conflict}
              onToggleChecklistLine={(idx) => void handleChecklistToggle(idx)}
              allowUrls
              onOpenUrl={openExternal}
              onExpandCodeBlock={isMinimalPinned ? () => void handleTogglePin() : undefined}
            />
          ) : (
            <p className="note-reading-body muted">
              {note.coverId ? t("图片便签", "Image note") : note.pinnedToLibrary ? t("（空白笔记）", "(Empty note)") : t("（空白便签）", "(Empty sticky note)")}
            </p>
          )}
        </div>
      ) : (
        <>
          <textarea
            ref={bodyTextareaRef}
            className={`note-body-input ${isStudioMode ? "is-studio-textarea" : ""}`}
            aria-label={t("便签正文", "Note body")}
            placeholder={t("记下想法、支持 Markdown 与 #标签，或直接粘贴截图…", "Jot down ideas; supports Markdown and #tags, or paste a screenshot directly…")}
            value={body}
            rows={isStudioMode ? Math.max(12, body.split("\n").length + 2) : Math.min(14, Math.max(3, body.split("\n").length + 1))}
            onChange={handleBodyChange}
            onKeyDown={handleBodyKeyDown}
            onKeyUp={(event) => syncActiveTagQuery(event.currentTarget)}
            onClick={(event) => syncActiveTagQuery(event.currentTarget)}
            onSelect={(event) => syncActiveTagQuery(event.currentTarget)}
            onBlur={flushOnBlur}
            onCompositionStart={() => {
              composingRef.current = true;
              setActiveTagQuery(null);
              if (!compositionDeferRef.current) {
                compositionDeferRef.current = beginDockDefer("composing");
              }
              clearTimers();
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
              compositionDeferRef.current?.end();
              compositionDeferRef.current = null;
              setComposeTick((tick) => tick + 1);
            }}
          />
          {!isStudioMode ? (
            <InlineTagSuggest
              query={activeTagQuery}
              allTags={allTags}
              existingTags={note.tags ?? []}
              onSelect={applyTagSuggestion}
            />
          ) : null}
        </>
      )}

      {pendingUploads.length > 0 ? (
        <div className="pending-uploads" aria-label={t("正在保存的截图", "Screenshots being saved")}>
          {pendingUploads.map((item) => (
            <div key={item.key} className={`pending-thumb status-${item.status}`}>
              <img src={item.dataUrl} alt={item.name} />
              <span>
                {item.status === "saving" ? t("正在保存…", "Saving…") : t(`保存失败：${item.error ?? ""}`, `Save failed: ${item.error ?? ""}`)}
              </span>
              {item.status === "error" ? (
                <button
                  type="button"
                  className="link-btn"
                  onClick={() =>
                    setPendingUploads((previous) =>
                      previous.filter((entry) => entry.key !== item.key),
                    )
                  }
                >
                  {t("移除", "Remove")}
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      <VoiceRecBar voice={voice} />

      {insertUndo ? (
        <div className="insert-feedback" role="status">
          <span>{t("已插入识别文字", "Recognized text inserted")}</span>
          <button type="button" className="link-btn" onClick={handleUndoInsert}>
            {t("撤销插入", "Undo insert")}
          </button>
        </div>
      ) : null}

      <AttachmentStrip
        attachments={attachments}
        onRefresh={refreshAttachments}
        onInsertText={insertTextAtCursor}
        onDeleteAttachment={handleDeleteNoteAttachment}
        minimal={isMinimalPinned || (standalone && pinned)}
        ocrEnabled={ocrFeatureEnabled}
        voiceEnabled={voiceFeatureEnabled}
      />

      {!conflict && !isMinimalPinned && note.pinnedToLibrary && noteSources.length > 0 ? (
        <section className="note-sources-footer" aria-label={t("整理来源便签", "Source sticky notes")}>
          <button
            type="button"
            className="note-sources-toggle"
            aria-expanded={sourcesOpen}
            onClick={() => setSourcesOpen((open) => !open)}
          >
            <span>{t(`来自 ${noteSources.length} 条便签`, `From ${noteSources.length} sticky notes`)}</span>
            <span className="note-sources-caret" aria-hidden="true">
              {sourcesOpen ? "▾" : "▸"}
            </span>
          </button>
          {sourcesOpen ? (
            <ul className="note-sources-list">
              {noteSources.map((src) => {
                const shortDay =
                  src.day && /^\d{4}-\d{2}-\d{2}$/.test(src.day)
                    ? src.day.slice(5)
                    : msToIsoDate(src.createdAt).slice(5);
                return (
                  <li key={src.id} className="note-source-item">
                    <button
                      type="button"
                      className="note-source-btn"
                      onClick={() => {
                        void api.openNoteWindow(src.id, false).catch((err) => {
                          show(t("打开来源便签失败", "Failed to open source sticky note"), { tone: "error", detail: errorText(err) });
                        });
                      }}
                    >
                      <span className="note-source-day">{shortDay}</span>
                      <span className="note-source-snippet">{src.snippet}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </section>
      ) : null}

      {!conflict && !isMinimalPinned && !note.pinnedToLibrary && derivedNotes.length > 0 ? (
        <section className="note-derived-footer" aria-label={t("已整理至笔记", "Organized into notes")}>
          {derivedNotes.map((link) => (
            <button
              key={link.noteId}
              type="button"
              className="sticky-provenance-link"
              onClick={() => {
                void api.openNoteWindow(link.noteId, false, true).catch((err) => {
                  show(t("打开笔记失败", "Failed to open note"), { tone: "error", detail: errorText(err) });
                });
              }}
            >
              {t(`↗ 已整理至《${link.noteTitle}》`, `↗ Organized into "${link.noteTitle}"`)}
            </button>
          ))}
        </section>
      ) : null}

      {!conflict && !isMinimalPinned && relatedRecords.length > 0 ? (
        <section className="related-records" aria-label={t("相关记录", "Related records")}>
          <button
            type="button"
            className="related-toggle"
            aria-expanded={relatedOpen}
            onClick={() => setRelatedOpen((open) => !open)}
          >
            <span className="related-glyph" aria-hidden="true">
              ◇
            </span>
            <span>{t(`相关记录 ${relatedRecords.length} 条`, `${relatedRecords.length} related records`)}</span>
            <span className="related-caret" aria-hidden="true">
              {relatedOpen ? "⌄" : "›"}
            </span>
          </button>
          {relatedOpen ? (
            <ul className="related-list">
              {sortByTimeline(relatedRecords).map((item) => (
                <li
                  key={`${item.sourceKind}:${item.sourceId}`}
                  className="related-item"
                  data-source-kind={item.sourceKind}
                  data-source-id={item.sourceId}
                >
                  <button
                    type="button"
                    className="related-item-main"
                    onClick={() => void openRelatedRecord(item)}
                  >
                    <span className="related-snippet">{item.snippet || item.title}</span>
                    <span className="related-meta">
                      <span className={`related-kind kind-${item.sourceKind}`}>
                        {sourceKindLabel(item.sourceKind)}
                      </span>
                      <span className="related-date">{item.date ?? t("未定日期", "Undated")}</span>
                      <span className="related-reason">{item.reason}</span>
                    </span>
                  </button>
                  {isStudioMode ? (
                    <button
                      type="button"
                      className="related-cite-btn"
                      title={t("以引用块插入到当前笔记正文", "Insert as a quote block into the current note")}
                      onClick={() => citeRelatedRecord(item)}
                    >
                      {t("+ 引用", "+ Quote")}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="related-dismiss"
                    title={t("不再显示这条关联", "Don't show this related item again")}
                    onClick={() => void dismissRelatedRecord(item)}
                  >
                    {t("不相关", "Not related")}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
    </>
  );

  return (
    <article
      className={`note-card ${hasColorTint ? "has-color-tint" : "paper-ivory"} ${
        standalone ? "is-standalone" : "is-docked"
      } ${isMinimalPinned ? "is-minimal-pinned" : ""} ${isStudioMode ? "is-studio" : ""} ${
        isStudioMode && expandedKeepTint && hasColorTint ? "is-studio-tinted" : ""
      }`}
      data-paper={note.color || "none"}
      data-note-id={activeId}
      data-minimal-pinned={isMinimalPinned ? "true" : "false"}
      data-studio-mode={isStudioMode ? "true" : "false"}
      style={cardStyle}
      aria-label={t("便签编辑", "Note editor")}
      onPaste={handlePaste}
      onDrop={handleDrop}
      onDragOver={handleDragOver}
    >
      {isStudioMode ? (
        <div
          className="note-studio-accent-bar"
          style={{ background: accentHex }}
          aria-hidden="true"
        />
      ) : null}

      <header
        className={`note-topbar ${isMinimalPinned ? "is-sticky-topbar" : ""} ${
          isStudioMode ? "is-studio-topbar" : ""
        }`}
        data-tauri-drag-region=""
      >
        <div className="note-topbar-left" data-tauri-drag-region="">
          {isMinimalPinned ? (
            <>
              <span
                className="sticky-accent-dash"
                style={{ background: accentHex }}
                aria-hidden="true"
              />
              {extractedHeading.heading ? (
                <span
                  className="sticky-title-text"
                  data-tauri-drag-region=""
                  title={extractedHeading.heading}
                >
                  {extractedHeading.heading}
                </span>
              ) : null}
            </>
          ) : (
            <>
              {isStudioMode && note.pinnedToLibrary ? (
                <span className="note-kind-badge" title={t("正式笔记（脱离单日便签流）", "Formal note (separate from the daily sticky note stream)")}>
                  {t("笔记", "Note")}
                </span>
              ) : null}
              <span
                className={`note-day-tag ${note.day ? "" : "is-resident"}`}
                title={
                  note.day
                    ? t(`归属 ${note.day}`, `Assigned to ${note.day}`)
                    : t(`创建于 ${msToIsoDate(note.createdAt)}`, `Created on ${msToIsoDate(note.createdAt)}`)
                }
              >
                {note.day
                  ? isStudioMode && /^\d{4}-\d{2}-\d{2}$/.test(note.day)
                    ? note.day.slice(5)
                    : t(`归属 ${note.day}`, `Assigned to ${note.day}`)
                  : isStudioMode
                    ? msToIsoDate(note.createdAt).slice(5)
                    : t("未定日期", "Undated")}
              </span>
              <span className={`save-indicator save-${saveState}`} role="status" aria-live="polite">
                {statusText}
              </span>
              {hasDraft ? <span className="draft-tag">{t("草稿", "Draft")}</span> : null}
              {isStudioMode && extractedHeading.heading ? (
                <span
                  className={`note-sticky-scroll-title ${scrolledPastTitle ? "is-visible" : ""}`}
                  title={extractedHeading.heading}
                  data-tauri-drag-region=""
                >
                  {extractedHeading.heading}
                </span>
              ) : null}
              {reading && lastSavedOpId ? (
                <button
                  type="button"
                  className="link-btn note-undo-save"
                  onClick={async () => {
                    const op = lastSavedOpId;
                    try {
                      await undoOperation(op);
                      setLastSavedOpId(null);
                      await loadNote(activeIdRef.current);
                    } catch (err) {
                      show(t("撤销失败", "Undo failed"), { tone: "error", detail: errorText(err) });
                    }
                  }}
                >
                  {t("撤销", "Undo")}
                </button>
              ) : null}
            </>
          )}
        </div>

        <div className={`note-topbar-actions ${isMinimalPinned ? "sticky-hover-actions" : ""}`}>
          {isStudioMode ? (
            <>
              {!note.pinnedToLibrary ? (
                <button
                  type="button"
                  className="btn tiny note-star-btn"
                  aria-label={t("转为笔记", "Convert to note")}
                  title={t("转为正式笔记（从每日便签流移入「笔记」库）", "Convert to a formal note (moves from the daily sticky note stream into Notes)")}
                  disabled={busyAction || saveState === "conflict"}
                  onClick={() => void handleTogglePinToLibrary()}
                >
                  <span aria-hidden="true">↗</span>
                  <span className="studio-btn-label">{t("转为笔记", "Convert to note")}</span>
                </button>
              ) : null}
              <button
                type="button"
                className={`btn tiny note-mode-toggle ${reading ? "active" : ""}`}
                aria-label={reading ? t("切换到编辑模式", "Switch to edit mode") : t("切换到阅读预览", "Switch to reading preview")}
                title={t("切换阅读预览 / Markdown 编辑（Ctrl+E）", "Toggle reading preview / Markdown editing (Ctrl+E)")}
                disabled={saveState === "conflict"}
                onClick={() => {
                  if (reading) {
                    resumeEditing();
                  } else {
                    void saveNowRef.current(false);
                  }
                }}
              >
                <span aria-hidden="true">{reading ? "✎" : "👁"}</span>
                <span className="studio-btn-label">{reading ? t("编辑", "Edit") : t("预览", "Preview")}</span>
              </button>
            </>
          ) : null}

          {!isMinimalPinned && !reading ? (
            <button
              type="button"
              className="btn tiny primary"
              aria-label={t("保存便签", "Save note")}
              title={note.pinnedToLibrary ? noteKeyHint() : bodyKeyHint()}
              disabled={saveState === "saving" || saveState === "conflict"}
              onClick={() => void saveNowRef.current(false)}
            >
              {t("保存", "Save")}
            </button>
          ) : null}

          {getPlatformCapabilities().supportsMultiWindow ? (
            standalone ? (
              <button
                type="button"
                className={`btn tiny ${pinned ? "active" : ""}`}
                aria-label={t("置顶", "Pin")}
                title={pinned ? t("取消置顶", "Unpin") : t("贴到桌面（置顶贴纸态）", "Stick to desktop (always-on-top sticker)")}
                aria-pressed={pinned}
                onClick={() => void handleTogglePin()}
              >
                <Icon name="pin" />
              </button>
            ) : (
              <button
                type="button"
                className="btn tiny"
                aria-label={t("弹为独立窗口", "Pop out as standalone window")}
                title={t("弹为独立窗口", "Pop out as standalone window")}
                onClick={() => void handleOpenStandalone()}
              >
                <Icon name="pop" />
              </button>
            )
          ) : null}

          {isStudioMode || isMinimalPinned ? (
            <div ref={moreMenuRef} className="studio-more-wrap">
              <button
                type="button"
                className="btn tiny"
                aria-label={t("更多操作", "More actions")}
                aria-haspopup="menu"
                aria-expanded={moreMenuOpen}
                title={t("更多操作（透明度、删除）", "More actions (opacity, delete)")}
                onClick={() => setMoreMenuOpen((open) => !open)}
              >
                ⋯
              </button>
              {moreMenuOpen ? (
                <div
                  className="studio-more-menu"
                  role="menu"
                  aria-label={note.pinnedToLibrary ? t("笔记更多操作", "Note actions") : t("便签更多操作", "Sticky note actions")}
                >
                  {standalone ? (
                    <div
                      className="studio-opacity-control"
                      onClick={(event) => event.stopPropagation()}
                    >
                      <div className="studio-opacity-head">
                        <span>{t("窗口透明度", "Window opacity")}</span>
                        <span className="studio-opacity-val">
                          {Math.round(stickerOpacity * 100)}%
                        </span>
                      </div>
                      <input
                        type="range"
                        className="studio-opacity-slider"
                        aria-label={t("窗口透明度", "Window opacity")}
                        min={20}
                        max={100}
                        step={5}
                        value={Math.round(stickerOpacity * 100)}
                        onChange={(event) => handleChangeOpacity(Number(event.target.value))}
                      />
                    </div>
                  ) : null}
                  {note.pinnedToLibrary ? (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={busyAction || saveState === "conflict"}
                      onClick={() => {
                        setMoreMenuOpen(false);
                        void handleTogglePinToLibrary();
                      }}
                    >
                      {t("转为便签", "Convert to sticky note")}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    role="menuitem"
                    className="danger"
                    disabled={busyAction}
                    aria-label={t("删除到回收站", "Move to Trash")}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void handleDelete();
                    }}
                  >
                    {t("移入回收站", "Move to Trash")}
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          {onClose || standalone ? (
            <button
              type="button"
              className="btn tiny"
              aria-label={t("关闭便签", "Close note")}
              title={t("保存并关闭", "Save and close")}
              onClick={() => void closeCard()}
            >
              <Icon name="close" />
            </button>
          ) : null}

          {!isMinimalPinned && !isStudioMode ? (
            <button
              type="button"
              className="btn tiny danger"
              disabled={busyAction}
              aria-label={t("删除到回收站", "Move to Trash")}
              title={t("删除到回收站", "Move to Trash")}
              onClick={() => void handleDelete()}
            >
              <Icon name="bin" />
            </button>
          ) : null}
        </div>
      </header>

      {isStudioMode ? (
        <>
          <div
            ref={studioScrollRef}
            className="note-studio-scroll"
            onScroll={(event) => {
              const top = event.currentTarget.scrollTop;
              setScrolledPastTitle(top > 52);
            }}
          >
            <div className="note-studio-sheet">{renderMainContent()}</div>
          </div>
          {!reading ? (
            <InlineTagSuggest
              className="in-note-studio"
              query={activeTagQuery}
              allTags={allTags}
              existingTags={note.tags ?? []}
              onSelect={applyTagSuggestion}
            />
          ) : null}
          {renderAttributesAndTools()}
        </>
      ) : (
        <>
          {!isMinimalPinned ? renderAttributesAndTools() : null}
          <div className={isMinimalPinned ? "note-sticky-scroll" : "note-docked-body"}>
            {renderMainContent()}
          </div>
        </>
      )}

      {toast ? (
        <div className="toast-wrap">
          <ToastBanner toast={toast} onDismiss={dismiss} />
        </div>
      ) : null}
    </article>
  );
}

export default NoteCard;
