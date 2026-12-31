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
import { ColorPicker } from "../components/ColorPicker";
import { sortByTimeline, sourceKindLabel } from "../lib/memory";
import {
  BODY_KEY_HINT,
  NOTE_KEY_HINT,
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
      show("已忽略该关联", {
        tone: "success",
        action: {
          label: "撤销",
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
              show("撤销失败", { tone: "error", detail: errorText(err) });
            }
          },
        },
      });
    } catch (err) {
      show("忽略关联失败", { tone: "error", detail: errorText(err) });
    }
  };

  const openRelatedRecord = async (item: RelatedRecord) => {
    const targetNoteId = item.sourceKind === "note" ? item.sourceId : item.noteId;
    if (!targetNoteId) {
      show(`原文：${item.snippet || item.title}`, {
        tone: "info",
        detail: item.date ?? undefined,
      });
      return;
    }
    try {
      await api.openNoteWindow(targetNoteId, false);
    } catch (err) {
      show("打开相关记录失败", { tone: "error", detail: errorText(err) });
    }
  };

  const citeRelatedRecord = (item: RelatedRecord) => {
    const dateLabel = item.date ?? "历史碎片";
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
    show("已引用到正文", { tone: "success", durationMs: 2200 });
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
            setLoadError("便签已移入回收站，请关闭此窗口");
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
                .ackNoteHandoff(id, initialHandoffId, null, false, "草稿版本已变化，请核对后重试")
                .catch(() => undefined);
            }
          } else {
            void api
              .ackNoteHandoff(id, initialHandoffId, null, false, "未读取到待交接草稿，原稿已保留")
              .catch(() => undefined);
          }
        }
      } catch (err) {
        if (activeIdRef.current === id) setLoadError(errorText(err));
        if (initialHandoffId && initialHandoffDoneRef.current !== initialHandoffId) {
          initialHandoffDoneRef.current = initialHandoffId;
          void api
            .ackNoteHandoff(id, initialHandoffId, null, false, "独立窗口读取便签失败，原稿已保留")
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
            show("侧栏请求移交编辑，但本窗口已有未保存修改；已保留双方内容供核对", {
              tone: "error",
              durationMs: 5000,
            });
            void api
              .ackNoteHandoff(
                payload.noteId,
                hid,
                null,
                false,
                "独立窗口已有未保存修改，已保留双方内容供核对",
              )
              .catch(() => undefined);
            return;
          }
          void (async () => {
            try {
              const incoming = await api.getDraft(`edit:${payload.noteId}`);
              if (!alive || !incoming) {
                void api
                  .ackNoteHandoff(payload.noteId, hid, null, false, "未找到待交接草稿，原稿已保留")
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
                  .ackNoteHandoff(payload.noteId, hid, null, false, "交接编号不匹配，原稿已保留")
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
                .ackNoteHandoff(payload.noteId, hid, null, false, "接收交接草稿失败，原稿已保留")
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
                reason: `检测到其他窗口已保存新版本（当前 v${latestVersion}），已保留你的当前输入。`,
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
              reason: `修改属性时检测到新版本（v${latestVersion}），已保留你的当前输入。`,
            },
            latest ? { title: latest.title, body: latest.body, version: latest.version } : null,
          );
        } else {
          setSaveError(errorText(err));
          show("属性保存失败", { tone: "error", detail: errorText(err) });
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
    show(nextPinned ? "已转为笔记（可在「笔记」页查看）" : "已转为便签", {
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
            reason: `覆盖保存时又遇到更新版本（v${nextVersion}），请再次确认。`,
          },
          latest ? { title: latest.title, body: latest.body, version: latest.version } : null,
        );
      } else {
        show("覆盖保存失败", { tone: "error", detail: errorText(err) });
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
      show("已另存为新便签", { tone: "success" });
    } catch (err) {
      show("另存失败", { tone: "error", detail: errorText(err) });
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
            reason: `撤销冲突：内容已被后续修改（当前 v${latestVersion}），已保留你的当前内容供比较。`,
          },
          latest ? { title: latest.title, body: latest.body, version: latest.version } : null,
        );
        return;
      }
      show("撤销失败", { tone: "error", detail: errorText(err) });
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
      show("已移入回收站", {
        tone: "success",
        action: {
          label: "撤销",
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
            reason: `删除时检测到新版本（v${latestVersion}），已保留你的当前输入。`,
          },
          latest ? { title: latest.title, body: latest.body, version: latest.version } : null,
        );
      } else {
        show("删除失败", { tone: "error", detail: errorText(err) });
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
      show("置顶切换失败", { tone: "error", detail: errorText(err) });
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
      show("已打开独立便签窗口", { detail: label, tone: "success", durationMs: 2500 });
    } catch (err) {
      show("打开独立窗口失败", { tone: "error", detail: errorText(err) });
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
      const noun = isAudio ? "语音" : "图片";
      const opId = newOperationId();
      try {
        await api.deleteAttachment(opId, attachment.id, attachment.version);
        await refreshAttachments();
        show(`已删除${noun}`, {
          tone: "success",
          durationMs: 5000,
          action: {
            label: "撤销",
            onClick: async () => {
              try {
                const ok = await undoOperation(opId);
                if (ok) await refreshAttachments();
              } catch (err) {
                show(`撤销删除${noun}失败`, { tone: "error", detail: errorText(err) });
              }
            },
          },
        });
      } catch (err) {
        show(`删除${noun}失败`, { tone: "error", detail: errorText(err) });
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
          show("读取图片失败", { tone: "error", detail: errorText(err) });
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
      show("截图失败", { tone: "error", detail: errorText(err) });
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
      ? "正在保存…"
      : saveState === "saved"
        ? "已保存"
        : saveState === "error"
          ? "保存失败（保留原文+重试）"
          : saveState === "conflict"
            ? "版本冲突 · 已保留你的输入"
            : saveState === "dirty"
              ? "未保存"
              : "正在载入…";

  if (loadError && !note) {
    return (
      <article className="note-card paper-ivory" data-paper="ivory">
        <div className="note-error" role="alert">
          <button type="button" className="btn tiny" onClick={() => void closeCard()}>
            关闭便签
          </button>
          <p>便签载入失败：{loadError}</p>
          <button
            type="button"
            className="btn tiny primary"
            onClick={() => void loadNote(activeIdRef.current)}
          >
            重试
          </button>
        </div>
      </article>
    );
  }

  if (!note) {
    return (
      <article className="note-card paper-ivory is-loading" data-paper="ivory" aria-busy="true">
        <p className="muted">正在载入便签…</p>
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
            aria-label={`旧色 ${colorDef.name}`}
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
            title="历史记录：仅本地保存与导出，不参与云端同步"
          >
            仅本地
          </span>
        ) : null}
        {!note.searchable ? (
          <span
            className="searchable-off-flag"
            role="note"
            title="历史记录已关闭搜索，不参与本地搜索与推荐"
          >
            不参与搜索
          </span>
        ) : null}
      </div>

      <div className="note-attach-toolbar composer-tools">
        <div className="shot-split">
          <button
            type="button"
            className="tool shot-main"
            aria-label={getPlatformCapabilities().platform === "harmonyos-mobile" ? "拍照" : "截图"}
            title={getPlatformCapabilities().platform === "harmonyos-mobile" ? "拍照" : "截图"}
            onClick={() => void startNoteScreenshot()}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
              <path d="M3 8V5a2 2 0 0 1 2-2h3m8 0h3a2 2 0 0 1 2 2v3m0 8v3a2 2 0 0 1-2 2h-3m-8 0H5a2 2 0 0 1-2-2v-3M8 9h8m-4 0v7m-2 0h4" />
            </svg>
            <span className="tool-label">
              {getPlatformCapabilities().platform === "harmonyos-mobile" ? "拍照" : "截图"}
            </span>
          </button>
          {getPlatformCapabilities().platform !== "harmonyos-mobile" ? (
            <button
              type="button"
              className="tool shot-caret"
              aria-label="选择本地图片"
              title="选择本地图片"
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
          aria-label="切换清单"
          title="切换当前行或选中行为清单（行首输入 [] + 空格也可）"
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
          <span className="tool-label">清单</span>
        </button>

        {isStudioMode ? (
          <div className="md-format-wrap">
            <button
              type="button"
              className={`tool md-format-btn ${formatMenuOpen ? "active" : ""}`}
              aria-label="Markdown 格式工具"
              aria-expanded={formatMenuOpen}
              title="插入 Markdown 格式"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setFormatMenuOpen((open) => !open)}
            >
              Aa
            </button>
            {formatMenuOpen ? (
              <div className="md-format-menu" role="menu" aria-label="Markdown 格式选项">
                <button type="button" role="menuitem" onClick={() => applyFormat("heading")}>
                  ## 小节标题
                </button>
                <button type="button" role="menuitem" onClick={() => applyFormat("bold")}>
                  **加粗**
                </button>
                <button type="button" role="menuitem" onClick={() => applyFormat("italic")}>
                  *斜体*
                </button>
                <button type="button" role="menuitem" onClick={() => applyFormat("quote")}>
                  &gt; 引用
                </button>
                <button type="button" role="menuitem" onClick={() => applyFormat("code")}>
                  `行内代码`
                </button>
                <button type="button" role="menuitem" onClick={() => applyFormat("codeblock")}>
                  ``` 代码块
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
          aria-label="上传本地图片"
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
        <span className="note-studio-wordcount" aria-label="字数统计">
          {charCount} 字 · Markdown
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
          <span>保存失败，原文已保留：{saveError ?? "磁盘或数据库暂时不可用"}</span>
          <button
            type="button"
            className="btn tiny"
            onClick={() => void saveNowRef.current(true)}
          >
            重试保存
          </button>
        </div>
      ) : null}

      {isStudioMode ? (
        <div className="note-studio-head-block">
          <input
            type="text"
            className="note-studio-title-input"
            aria-label={note.pinnedToLibrary ? "笔记标题" : "便签标题"}
            placeholder={note.pinnedToLibrary ? "无标题笔记（可选）" : "无标题便签（可选）"}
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
          aria-label="继续编辑便签"
          title="点击继续编辑"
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
              {note.coverId ? "图片便签" : note.pinnedToLibrary ? "（空白笔记）" : "（空白便签）"}
            </p>
          )}
        </div>
      ) : (
        <>
          <textarea
            ref={bodyTextareaRef}
            className={`note-body-input ${isStudioMode ? "is-studio-textarea" : ""}`}
            aria-label="便签正文"
            placeholder="记下想法、支持 Markdown 与 #标签，或直接粘贴截图…"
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
        <div className="pending-uploads" aria-label="正在保存的截图">
          {pendingUploads.map((item) => (
            <div key={item.key} className={`pending-thumb status-${item.status}`}>
              <img src={item.dataUrl} alt={item.name} />
              <span>
                {item.status === "saving" ? "正在保存…" : `保存失败：${item.error ?? ""}`}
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
                  移除
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      <VoiceRecBar voice={voice} />

      {insertUndo ? (
        <div className="insert-feedback" role="status">
          <span>已插入识别文字</span>
          <button type="button" className="link-btn" onClick={handleUndoInsert}>
            撤销插入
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
        <section className="note-sources-footer" aria-label="整理来源便签">
          <button
            type="button"
            className="note-sources-toggle"
            aria-expanded={sourcesOpen}
            onClick={() => setSourcesOpen((open) => !open)}
          >
            <span>来自 {noteSources.length} 条便签</span>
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
                          show("打开来源便签失败", { tone: "error", detail: errorText(err) });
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
        <section className="note-derived-footer" aria-label="已整理至笔记">
          {derivedNotes.map((link) => (
            <button
              key={link.noteId}
              type="button"
              className="sticky-provenance-link"
              onClick={() => {
                void api.openNoteWindow(link.noteId, false, true).catch((err) => {
                  show("打开笔记失败", { tone: "error", detail: errorText(err) });
                });
              }}
            >
              ↗ 已整理至《{link.noteTitle}》
            </button>
          ))}
        </section>
      ) : null}

      {!conflict && !isMinimalPinned && relatedRecords.length > 0 ? (
        <section className="related-records" aria-label="相关记录">
          <button
            type="button"
            className="related-toggle"
            aria-expanded={relatedOpen}
            onClick={() => setRelatedOpen((open) => !open)}
          >
            <span className="related-glyph" aria-hidden="true">
              ◇
            </span>
            <span>相关记录 {relatedRecords.length} 条</span>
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
                      <span className="related-date">{item.date ?? "未定日期"}</span>
                      <span className="related-reason">{item.reason}</span>
                    </span>
                  </button>
                  {isStudioMode ? (
                    <button
                      type="button"
                      className="related-cite-btn"
                      title="以引用块插入到当前笔记正文"
                      onClick={() => citeRelatedRecord(item)}
                    >
                      + 引用
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="related-dismiss"
                    title="不再显示这条关联"
                    onClick={() => void dismissRelatedRecord(item)}
                  >
                    不相关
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
      aria-label="便签编辑"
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
                <span className="note-kind-badge" title="正式笔记（脱离单日便签流）">
                  笔记
                </span>
              ) : null}
              <span
                className={`note-day-tag ${note.day ? "" : "is-resident"}`}
                title={
                  note.day
                    ? `归属 ${note.day}`
                    : `创建于 ${msToIsoDate(note.createdAt)}`
                }
              >
                {note.day
                  ? isStudioMode && /^\d{4}-\d{2}-\d{2}$/.test(note.day)
                    ? note.day.slice(5)
                    : `归属 ${note.day}`
                  : isStudioMode
                    ? msToIsoDate(note.createdAt).slice(5)
                    : "未定日期"}
              </span>
              <span className={`save-indicator save-${saveState}`} role="status" aria-live="polite">
                {statusText}
              </span>
              {hasDraft ? <span className="draft-tag">草稿</span> : null}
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
                      show("撤销失败", { tone: "error", detail: errorText(err) });
                    }
                  }}
                >
                  撤销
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
                  aria-label="转为笔记"
                  title="转为正式笔记（从每日便签流移入「笔记」库）"
                  disabled={busyAction || saveState === "conflict"}
                  onClick={() => void handleTogglePinToLibrary()}
                >
                  <span aria-hidden="true">↗</span>
                  <span className="studio-btn-label">转为笔记</span>
                </button>
              ) : null}
              <button
                type="button"
                className={`btn tiny note-mode-toggle ${reading ? "active" : ""}`}
                aria-label={reading ? "切换到编辑模式" : "切换到阅读预览"}
                title="切换阅读预览 / Markdown 编辑（Ctrl+E）"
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
                <span className="studio-btn-label">{reading ? "编辑" : "预览"}</span>
              </button>
            </>
          ) : null}

          {!isMinimalPinned && !reading ? (
            <button
              type="button"
              className="btn tiny primary"
              aria-label="保存便签"
              title={note.pinnedToLibrary ? NOTE_KEY_HINT : BODY_KEY_HINT}
              disabled={saveState === "saving" || saveState === "conflict"}
              onClick={() => void saveNowRef.current(false)}
            >
              保存
            </button>
          ) : null}

          {getPlatformCapabilities().supportsMultiWindow ? (
            standalone ? (
              <button
                type="button"
                className={`btn tiny ${pinned ? "active" : ""}`}
                aria-label="置顶"
                title={pinned ? "取消置顶" : "贴到桌面（置顶贴纸态）"}
                aria-pressed={pinned}
                onClick={() => void handleTogglePin()}
              >
                <Icon name="pin" />
              </button>
            ) : (
              <button
                type="button"
                className="btn tiny"
                aria-label="弹为独立窗口"
                title="弹为独立窗口"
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
                aria-label="更多操作"
                aria-haspopup="menu"
                aria-expanded={moreMenuOpen}
                title="更多操作（透明度、删除）"
                onClick={() => setMoreMenuOpen((open) => !open)}
              >
                ⋯
              </button>
              {moreMenuOpen ? (
                <div
                  className="studio-more-menu"
                  role="menu"
                  aria-label={note.pinnedToLibrary ? "笔记更多操作" : "便签更多操作"}
                >
                  {standalone ? (
                    <div
                      className="studio-opacity-control"
                      onClick={(event) => event.stopPropagation()}
                    >
                      <div className="studio-opacity-head">
                        <span>窗口透明度</span>
                        <span className="studio-opacity-val">
                          {Math.round(stickerOpacity * 100)}%
                        </span>
                      </div>
                      <input
                        type="range"
                        className="studio-opacity-slider"
                        aria-label="窗口透明度"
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
                      转为便签
                    </button>
                  ) : null}
                  <button
                    type="button"
                    role="menuitem"
                    className="danger"
                    disabled={busyAction}
                    aria-label="删除到回收站"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void handleDelete();
                    }}
                  >
                    移入回收站
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          {onClose || standalone ? (
            <button
              type="button"
              className="btn tiny"
              aria-label="关闭便签"
              title="保存并关闭"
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
              aria-label="删除到回收站"
              title="删除到回收站"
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
