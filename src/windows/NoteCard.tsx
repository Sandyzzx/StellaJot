import {getCurrentWindow} from "@tauri-apps/api/window";
import {Icon} from "../components/Tools";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { AttachmentStrip } from "../components/AttachmentStrip";
import { ConflictBanner, type ConflictData } from "../components/ConflictBanner";
import { ToastBanner } from "../components/ToastBanner";
import { useToast } from "../hooks/useToast";
import { api, events, IpcError } from "../ipc/client";
import {
  newOperationId,
  type Attachment,
  type Draft,
  type Note,
  type NotePatch,
  type RelatedRecord,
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
import { ColorPicker } from "../components/ColorPicker";
import { sortByTimeline, sourceKindLabel } from "../lib/memory";
import {
  BODY_KEY_HINT,
  isCtrlNewlineKey,
  isPlainEnterSubmitKey,
  isShiftNewlineKey,
} from "../lib/editorKeys";
import {
  autoConvertChecklistShorthand,
  insertSmartNewline,
  parseChecklistLine,
  toggleSelectionChecklist,
} from "../lib/checklist";

export interface NoteCardProps {
  noteId: string;
  initialHandoffId?: string;
  standalone?: boolean;
  reduceMotion?: boolean;
  colorConfig?: ColorConfig;
  windowLabel?: string;
  onClose?: () => void;
  onDeleted?: (operationId:string) => void;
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

const STICKER_OPACITIES = [1, 0.88, 0.75] as const;

function loadStickerOpacity(): number {
  try {
    const raw = Number(window.localStorage?.getItem("stellajot:sticker-opacity"));
    if (raw === 1 || raw === 0.88 || raw === 0.75) return raw;
  } catch {
    // 忽略存储不可用
  }
  return 1;
}

export function NoteCard({
  noteId,
  initialHandoffId,
  standalone = false,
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
  const [pinned, setPinned] = useState(false);
  const [stickerOpacity, setStickerOpacity] = useState<number>(() => loadStickerOpacity());
  const [composeTick, setComposeTick] = useState(0);
  const [busyAction, setBusyAction] = useState(false);
  const [reading, setReading] = useState(false);
  const [hasDraft, setHasDraft] = useState(false);
  const [lastSavedOpId, setLastSavedOpId] = useState<string | null>(null);
  const [relatedRecords, setRelatedRecords] = useState<RelatedRecord[]>([]);
  const [relatedOpen, setRelatedOpen] = useState(false);
  const { toast, show, dismiss } = useToast(4000);

  const draftRef = useRef<Draft | null>(null);
  const bodyTextareaRef = useRef<HTMLTextAreaElement | null>(null);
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

  const deleting = useRef(false);
  const closedDeleted = useRef(false);
  const closeHost = useRef({standalone,onClose,onDeleted});
  closeHost.current={standalone,onClose,onDeleted};
  const closeDeleted = useCallback(async (opId?:string) => {
    const host=closeHost.current;
    if(closedDeleted.current || (!host.standalone && !host.onClose && !host.onDeleted))return;
    closedDeleted.current=true;
    clearTimers();
    dirtyRef.current=false;
    noteRef.current=null;
    if(host.standalone){
      try {await getCurrentWindow().destroy()}
      catch {setLoadError("便签已移入回收站，请关闭此窗口")}
    }else if(opId && host.onDeleted)host.onDeleted(opId);
    else host.onClose?.();
  },[clearTimers]);

  const loadNote = useCallback(
    async (id: string) => {
      try {
        const loaded = await api.getNote(id);
        if (activeIdRef.current !== id) return;
        if(loaded.deletedAt!=null){await closeDeleted();return}
        applyLoadedNote(loaded);
        setLoadError(null);
        setConflict(null);
        conflictRef.current = null;
        conflictLatestRef.current = null;
        setReading(false);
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
            }
          }
        } catch {
          // 草稿读取失败时使用已保存正文
        }
        await refreshAttachments();
        // v0.2 §1.2：若本次打开携带侧栏交接编号，核对草稿版本后恢复选区与滚动并发送回执。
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
    [applyLoadedNote, closeDeleted, initialHandoffId, refreshAttachments],
  );

  useEffect(() => {
    activeIdRef.current = noteId;
    void loadNote(noteId);
  }, [noteId, loadNote]);

  // 外部事件驱动刷新：仅当本地无未保存修改时重新拉取正文，避免覆盖正在输入的内容。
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
                if (!alive || dirtyRef.current || activeIdRef.current !== loaded.id || deleting.current)return;
                if (loaded.deletedAt!=null)void closeDeleted();
                else applyLoadedNote(loaded);
              })
              .catch(() => undefined);
          }
        });
        unlisteners.push(u1);
        const u2 = await events.onOcrDone(() => {
          if (alive) void refreshAttachments();
        });
        unlisteners.push(u2);
        const u3 = await events.onNoteHandoff((payload) => {
          if (!alive || payload.noteId !== activeIdRef.current) return;
          const hid = payload.handoffId;
          if (dirtyRef.current || conflictRef.current) {
            // 已开独立窗口存在未保存修改：保护双方内容，拒绝静默覆盖。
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
  }, [applyLoadedNote, closeDeleted, refreshAttachments]);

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
        const modified =
          nextBody !== currentNote.body || nextTitle !== currentNote.title;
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
          const pendingDraft = draftRef.current;
          if (pendingDraft) {
            await api
              .deleteDraft(newOperationId(), pendingDraft.id, pendingDraft.version)
              .catch(() => undefined);
            draftRef.current = null;
            setHasDraft(false);
          }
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
    [clearTimers, runSaveTask, setConflictState],
  );

  const saveNowRef = useRef(saveNow);
  saveNowRef.current = saveNow;

  const collapseKeepingDraft = useCallback(() => {
    if (conflictRef.current) return;
    void persistDraftRef.current(true).finally(() => {
      setReading(true);
    });
  }, []);

  // 窗口级失焦/隐藏时主动刷新未保存草稿（系统失焦可能不触发 textarea onBlur）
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

  // 停笔 500ms 保存草稿（不随每次按键写回正式便签）；IME 组合态期间不写盘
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

  // 卸载前尽力保存草稿（Esc/切换卡片/窗口关闭均保留修改）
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

  const handleBodyChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const rawValue = event.target.value;
    const rawCaret = event.target.selectionStart ?? rawValue.length;
    const native = event.nativeEvent as InputEvent;
    const composing = composingRef.current || Boolean(native?.isComposing);
    const shorthand = !composing
      ? autoConvertChecklistShorthand(bodyRef.current, rawValue, rawCaret)
      : null;
    const value = shorthand ? shorthand.nextValue : rawValue;
    bodyRef.current = value;
    setBody(value);
    dirtyRef.current = true;
    setSaveState((previous) => (previous === "conflict" ? previous : "dirty"));
    if (shorthand) {
      const nextCaret = shorthand.caret;
      requestAnimationFrame(() => {
        const el = bodyTextareaRef.current;
        if (!el) return;
        el.selectionStart = nextCaret;
        el.selectionEnd = nextCaret;
      });
    }
  };

  const closeCard=useCallback(async()=>{
    if(composingRef.current)return;
    await saveNowRef.current(false);
    if(dirtyRef.current||conflictRef.current)return;
    if(standalone)await getCurrentWindow().destroy();
    else onClose?.();
  },[standalone,onClose]);
  useEffect(()=>{
    if(!standalone || !("__TAURI_INTERNALS__" in window))return;
    const listener=getCurrentWindow().onCloseRequested(e=>{
      e.preventDefault();void closeCard();
    });
    return ()=>{void listener.then(off=>off())};
  },[standalone,closeCard]);
  const flushOnBlur = () => {
    composingRef.current = false;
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
      collapseKeepingDraft();
      return;
    }
    if (isShiftNewlineKey(event)) {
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
      dirtyRef.current = true;
      setSaveState((previous) => (previous === "conflict" ? previous : "dirty"));
      requestAnimationFrame(() => {
        target.selectionStart = caret;
        target.selectionEnd = caret;
      });
      return;
    }
    if (isCtrlNewlineKey(event)) {
      event.preventDefault();
      const target = event.currentTarget;
      const { nextValue, caret } = insertSmartNewline(target, bodyRef.current);
      bodyRef.current = nextValue;
      setBody(nextValue);
      dirtyRef.current = true;
      setSaveState((previous) => (previous === "conflict" ? previous : "dirty"));
      requestAnimationFrame(() => {
        target.selectionStart = caret;
        target.selectionEnd = caret;
      });
      return;
    }
    if (isPlainEnterSubmitKey(event)) {
      event.preventDefault();
      if (event.repeat) return;
      void saveNowRef.current(false);
    }
  };

  const resumeEditing = () => {
    setReading(false);
  };

  const applyPatch = async (patch: NotePatch) => {
    if (busyAction) return;
    setBusyAction(true);
    try {
      await saveChainRef.current.catch(() => undefined);
      const current = noteRef.current;
      if (!current) return;
      const updated = await api.updateNote(newOperationId(), current.id, current.version, patch);
      noteRef.current = updated;
      setNote(updated);
      if (lastSavedRef.current) {
        lastSavedRef.current = {
          title: lastSavedRef.current.title,
          body: lastSavedRef.current.body,
          version: updated.version,
        };
      }
      setSaveError(null);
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
    } finally {
      setBusyAction(false);
    }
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
        if (dirtyRef.current || conflictRef.current)return;
      }
      const target=noteRef.current ?? latestNote;
      deleting.current=true;
      try {
        await api.deleteNote(opId, target.id, target.version);
        await closeDeleted(opId);
      } finally {deleting.current=false}
      if(closedDeleted.current)return;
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
      if (standalone && result && !dirtyRef.current && !conflictRef.current && saveState === "saved") {
        setReading(true);
      }
    } catch (err) {
      show("置顶切换失败", { tone: "error", detail: errorText(err) });
    }
  };

  const handleCycleOpacity = () => {
    const idx = STICKER_OPACITIES.indexOf(stickerOpacity as (typeof STICKER_OPACITIES)[number]);
    const next = STICKER_OPACITIES[(idx + 1) % STICKER_OPACITIES.length] ?? 1;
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
        if (!file.type.startsWith("image/") && !/\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name)) continue;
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
          <button type="button" className="btn tiny" onClick={()=>void closeCard()}>关闭便签</button>
          <p>便签载入失败：{loadError}</p>
          <button type="button" className="btn tiny primary" onClick={() => void loadNote(activeIdRef.current)}>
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
    standalone &&
    pinned &&
    reading &&
    !conflict &&
    saveState === "saved";

  const cardStyle: React.CSSProperties = {
    ...(hasColorTint && colorDef?.hex
      ? ({ "--note-paper-tint": colorDef.hex } as React.CSSProperties)
      : {}),
    ...(standalone && stickerOpacity < 1 ? { opacity: stickerOpacity } : {}),
  };

  return (
    <article
      className={`note-card ${hasColorTint ? "has-color-tint" : "paper-ivory"} ${
        standalone ? "is-standalone" : "is-docked"
      } ${isMinimalPinned ? "is-minimal-pinned" : ""}`}
      data-paper={note.color || "none"}
      data-note-id={activeId}
      data-minimal-pinned={isMinimalPinned ? "true" : "false"}
      style={cardStyle}
      aria-label="便签编辑"
      onPaste={handlePaste}
      onDrop={handleDrop}
      onDragOver={handleDragOver}
    >
      <header className="note-topbar" data-tauri-drag-region="">
        <div className="note-topbar-left" data-tauri-drag-region="">
          {!isMinimalPinned ? (
            <>
              <span className={`note-day-tag ${note.day ? "" : "is-resident"}`}>
                {note.day ? `归属 ${note.day}` : "未定日期"}
              </span>
              <span className={`save-indicator save-${saveState}`} role="status" aria-live="polite">
                {statusText}
              </span>
              {hasDraft ? <span className="draft-tag">草稿</span> : null}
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
          ) : null}
        </div>
        <div className="note-topbar-actions">
          {!isMinimalPinned && !reading ? (
            <button
              type="button"
              className="btn tiny"
              aria-label="保存便签"
              title={BODY_KEY_HINT}
              disabled={saveState === "saving" || saveState === "conflict"}
              onClick={() => void saveNowRef.current(false)}
            >
              保存
            </button>
          ) : null}
          {!isMinimalPinned && standalone ? (
            <button
              type="button"
              className="btn tiny note-opacity-btn"
              aria-label={`贴纸透明度 ${Math.round(stickerOpacity * 100)}%`}
              title="切换贴纸透明度（100% / 88% / 75%）"
              onClick={handleCycleOpacity}
            >
              {Math.round(stickerOpacity * 100)}%
            </button>
          ) : null}
          {standalone ? (
            <button
              type="button"
              className={`btn tiny ${pinned ? "active" : ""}`}
              aria-label="置顶"
              title={pinned ? "取消置顶" : "置顶为桌面贴纸"}
              aria-pressed={pinned}
              onClick={() => void handleTogglePin()}
            >
              <Icon name="pin"/>
            </button>
          ) : (
            <button
              type="button"
              className="btn tiny"
              aria-label="弹为独立窗口" title="弹为独立窗口" onClick={() => void handleOpenStandalone()}
            >
              <Icon name="pop"/>
            </button>
          )}
          {onClose || standalone ? (
            <button type="button" className="btn tiny" aria-label="关闭便签" title="保存并关闭" onClick={()=>void closeCard()}>
              <Icon name="close"/>
            </button>
          ) : null}
          {!isMinimalPinned ? (
            <button
              type="button"
              className="btn tiny danger"
              disabled={busyAction}
              aria-label="删除到回收站" title="删除到回收站" onClick={() => void handleDelete()}
            >
              <Icon name="bin"/>
            </button>
          ) : null}
        </div>
      </header>

      {!isMinimalPinned ? (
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
      ) : null}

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
          <button type="button" className="btn tiny" onClick={() => void saveNowRef.current(true)}>
            重试保存
          </button>
        </div>
      ) : null}

      {reading ? (
        <div
          className="note-reading"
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
          <p className="note-reading-body">
            {note.body.trim() ? note.body : note.coverId ? "图片便签" : "（空白便签）"}
          </p>
        </div>
      ) : (
        <textarea
          ref={bodyTextareaRef}
          className="note-body-input"
          aria-label="便签正文"
          placeholder="记下想法、会议要点，或直接粘贴截图…"
          value={body}
          rows={Math.min(14, Math.max(3, body.split("\n").length + 1))}
          onChange={handleBodyChange}
          onKeyDown={handleBodyKeyDown}
          onBlur={flushOnBlur}
          onCompositionStart={() => {
            composingRef.current = true;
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
      )}

      {!isMinimalPinned ? (
      <div className="note-attach-toolbar composer-tools">
        <div className="shot-split">
          <button
            type="button"
            className="tool shot-main"
            aria-label="截图"
            title="截图"
            onClick={() => void startNoteScreenshot()}
          >
            截图
          </button>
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
        </div>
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
      ) : null}

      {pendingUploads.length > 0 ? (
        <div className="pending-uploads" aria-label="正在保存的截图">
          {pendingUploads.map((item) => (
            <div key={item.key} className={`pending-thumb status-${item.status}`}>
              <img src={item.dataUrl} alt={item.name} />
              <span>{item.status === "saving" ? "正在保存…" : `保存失败：${item.error ?? ""}`}</span>
              {item.status === "error" ? (
                <button
                  type="button"
                  className="link-btn"
                  onClick={() =>
                    setPendingUploads((previous) => previous.filter((entry) => entry.key !== item.key))
                  }
                >
                  移除
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      <AttachmentStrip attachments={attachments} onRefresh={refreshAttachments} />

      {!conflict && relatedRecords.length > 0 ? (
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

      {toast ? (
        <div className="toast-wrap">
          <ToastBanner toast={toast} onDismiss={dismiss} />
        </div>
      ) : null}
    </article>
  );
}

export default NoteCard;
