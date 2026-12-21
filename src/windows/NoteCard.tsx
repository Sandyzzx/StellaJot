import {getCurrentWindow} from "@tauri-apps/api/window";
import {Icon} from "../components/Tools";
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
  type SyntheticEvent,
} from "react";
import {
  FactWarnings,
  PrepCard,
  TriageCandidateList,
} from "../components/AgentParts";
import { AttachmentStrip } from "../components/AttachmentStrip";
import { ConflictBanner, type ConflictData } from "../components/ConflictBanner";
import { ToastBanner } from "../components/ToastBanner";
import { useToast } from "../hooks/useToast";
import { api, events, IpcError } from "../ipc/client";
import {
  newOperationId,
  type AiMode,
  type Attachment,
  type Draft,
  type Note,
  type NotePatch,
  type PolishResult,
  type PolishStyle,
  type PrepRelated,
  type Proposal,
  type SourceRef,
  type SuggestionPause,
  type TriageCandidate,
} from "../ipc/types";
import {
  copyText,
  newRequestId,
  sourceKindLabel,
  styleLabel,
  utf16ToCharOffset,
} from "../lib/agent";
import {
  clipboardImageName,
  errorText,
  extractImageFiles,
  isIpcCode,
  parseJsonSafe,
  readFileAsDataUrl,
  undoOperation,
} from "../lib/errors";
import { formatDateTime } from "../lib/format";
import { beginDockDefer, type DockDeferHandle } from "../lib/dock";
import { defaultColorConfig, resolveColorDef, type ColorConfig } from "../lib/colors";
import { ColorPicker } from "../components/ColorPicker";

export interface NoteCardProps {
  noteId: string;
  standalone?: boolean;
  aiMode?: AiMode;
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

interface TextSelection {
  startUtf16: number;
  endUtf16: number;
  startChar: number;
  endChar: number;
  text: string;
}

type PolishPhase =
  | { kind: "idle" }
  | { kind: "loading"; requestId: string; selection: TextSelection; style: PolishStyle }
  | {
      kind: "result";
      result: PolishResult;
      selection: TextSelection;
      style: PolishStyle;
      copied?: boolean;
      replaced?: boolean;
    }
  | { kind: "error"; message: string; selection: TextSelection; style: PolishStyle };

interface TriagePatchView {
  summary?: string;
  categories?: string[];
  candidates: TriageCandidate[];
}

interface PrepPatchView {
  whyNow: string;
  steps: string[];
  draftMessage: string;
  related: PrepRelated[];
}

const PAPER_COLORS: Array<{ value: string; label: string }> = [
  { value: "ivory", label: "暖象牙" },
  { value: "mist", label: "雾灰" },
  { value: "sage", label: "浅绿" },
  { value: "apricot", label: "淡杏" },
];

const FIELD_LABELS: Record<string, string> = {
  title: "标题",
  body: "正文",
  day: "归属日",
  color: "纸色",
  localOnly: "仅本地",
  searchable: "可搜索",
  planDay: "计划日",
  dueDay: "截止日",
  dueAt: "截止时刻",
  remindAt: "提醒",
  status: "状态",
};

function displayValue(value: unknown): string {
  if (value === null || value === undefined) return "（空）";
  if (typeof value === "boolean") return value ? "是" : "否";
  if (typeof value === "string") return value.length > 60 ? `${value.slice(0, 60)}…` : value || "（空）";
  if (typeof value === "number") return String(value);
  return JSON.stringify(value);
}

function patchFieldBefore(note: Note, key: string): unknown {
  switch (key) {
    case "title":
      return note.title;
    case "body":
      return note.body;
    case "day":
      return note.day;
    case "color":
      return note.color;
    case "localOnly":
      return note.localOnly;
    case "searchable":
      return note.searchable;
    default:
      return undefined;
  }
}

export function NoteCard({
  noteId,
  standalone = false,
  aiMode = "local",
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
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [proposalOpen, setProposalOpen] = useState(false);
  const [conflict, setConflict] = useState<ConflictData | null>(null);
  const [conflictBusy, setConflictBusy] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [composeTick, setComposeTick] = useState(0);
  const [busyAction, setBusyAction] = useState(false);
  const [selection, setSelection] = useState<TextSelection | null>(null);
  const [polish, setPolish] = useState<PolishPhase>({ kind: "idle" });
  const [showCompare, setShowCompare] = useState(false);
  const [triageSelections, setTriageSelections] = useState<Record<string, number[]>>({});
  const [pauses, setPauses] = useState<SuggestionPause[]>([]);
  const [copiedDraftId, setCopiedDraftId] = useState<string | null>(null);
  const [sourcePreview, setSourcePreview] = useState<{ dataUrl: string; relPath: string } | null>(
    null,
  );
  const [reading, setReading] = useState(false);
  const [hasDraft, setHasDraft] = useState(false);
  const [lastSavedOpId, setLastSavedOpId] = useState<string | null>(null);
  const { toast, show, dismiss } = useToast(4000);

  const draftRef = useRef<Draft | null>(null);
  const activeIdRef = useRef(noteId);
  const noteRef = useRef<Note | null>(null);
  const titleRef = useRef("");
  const bodyRef = useRef("");
  const aiModeRef = useRef(aiMode);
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
  const polishRef = useRef<PolishPhase>({ kind: "idle" });
  const polishSeqRef = useRef(0);
  const cancelledPolishRef = useRef<Set<string>>(new Set());

  aiModeRef.current = aiMode;

  const setPolishBoth = useCallback((next: PolishPhase) => {
    polishRef.current = next;
    setPolish(next);
  }, []);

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

  const refreshProposals = useCallback(async () => {
    if (aiModeRef.current === "local") {
      setProposals([]);
      setProposalOpen(false);
      setPauses([]);
      return;
    }
    try {
      const list = await api.listProposals("pending", "note", activeIdRef.current);
      setProposals(list);
    } catch {
      setProposals([]);
    }
    try {
      const pauseList = await api.getAssistantPauses();
      setPauses(pauseList);
    } catch {
      setPauses([]);
    }
  }, []);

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
        polishSeqRef.current += 1;
        polishRef.current = { kind: "idle" };
        setPolish({ kind: "idle" });
        setSelection(null);
        setShowCompare(false);
        setTriageSelections({});
        setReading(false);
        setLastSavedOpId(null);
        draftRef.current = null;
        setHasDraft(false);
        try {
          const existing = await api.getDraft(`edit:${id}`);
          if (activeIdRef.current !== id) return;
          if (existing) {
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
        await refreshProposals();
      } catch (err) {
        if (activeIdRef.current === id) setLoadError(errorText(err));
      }
    },
    [applyLoadedNote, closeDeleted, refreshAttachments, refreshProposals],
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
        const u3 = await events.onProposalChanged(() => {
          if (alive) void refreshProposals();
        });
        unlisteners.push(u3);
        const u4 = await events.onPolicyChanged(() => {
          if (alive) {
            if (aiModeRef.current === "local") {
              setProposals([]);
              setProposalOpen(false);
            } else {
              void refreshProposals();
            }
          }
        });
        unlisteners.push(u4);
      } catch {
        // 浏览器预览/测试环境无事件总线时忽略
      }
    };
    void subscribe();
    return () => {
      alive = false;
      for (const unlisten of unlisteners) unlisten();
    };
  }, [applyLoadedNote, closeDeleted, refreshAttachments, refreshProposals]);

  // 模式降级：切至纯本地立即隐藏提案槽、选区润色与待查看建议展示，并取消在途润色请求。
  const previousAiModeRef = useRef(aiMode);
  useEffect(() => {
    if (previousAiModeRef.current === aiMode) return;
    previousAiModeRef.current = aiMode;
    if (aiMode === "local") {
      setProposals([]);
      setProposalOpen(false);
      setPauses([]);
      setSelection(null);
      setShowCompare(false);
      const phase = polishRef.current;
      if (phase.kind === "loading") {
        cancelledPolishRef.current.add(phase.requestId);
        void api.cancelAgentRequest(phase.requestId).catch(() => undefined);
      }
      polishSeqRef.current += 1;
      polishRef.current = { kind: "idle" };
      setPolish({ kind: "idle" });
    } else {
      void refreshProposals();
    }
  }, [aiMode, refreshProposals]);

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
      setSelection(null);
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
    const value = event.target.value;
    bodyRef.current = value;
    setBody(value);
    dirtyRef.current = true;
    setSaveState((previous) => (previous === "conflict" ? previous : "dirty"));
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
    if (event.key === "Enter" && !event.shiftKey) {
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

  // ---------------------------------------------------------------- WP-04 选区短句润色

  const clearPolish = useCallback(() => {
    polishSeqRef.current += 1;
    setPolishBoth({ kind: "idle" });
    setSelection(null);
    setShowCompare(false);
  }, [setPolishBoth]);

  const handleBodySelect = (event: SyntheticEvent<HTMLTextAreaElement>) => {
    if (aiModeRef.current === "local") return;
    const element = event.currentTarget;
    const start = element.selectionStart ?? 0;
    const end = element.selectionEnd ?? 0;
    if (end <= start) {
      if (polishRef.current.kind === "idle") setSelection(null);
      return;
    }
    const value = element.value;
    const text = value.slice(start, end);
    if (!text.trim()) {
      setSelection(null);
      return;
    }
    setSelection({
      startUtf16: start,
      endUtf16: end,
      startChar: utf16ToCharOffset(value, start),
      endChar: utf16ToCharOffset(value, end),
      text,
    });
  };

  const runSelectionPolish = useCallback(
    async (target: TextSelection, style: PolishStyle) => {
      if (dirtyRef.current) await saveNowRef.current(false);
      const current = noteRef.current;
      if (!current || dirtyRef.current || conflictRef.current || current.localOnly || aiModeRef.current === "local") return;
      const requestId = newRequestId();
      const seq = (polishSeqRef.current += 1);
      setPolishBoth({ kind: "loading", requestId, selection: target, style });
      setShowCompare(false);
      try {
        const result = await api.agentPolish({
          requestId,
          trigger: "explicit",
          task: "polish",
          text: target.text,
          style,
          noteId: current.id,
          baseVersion: current.version,
          selectionStart: target.startChar,
          selectionEnd: target.endChar,
          origin: "note_card",
        });
        if (seq !== polishSeqRef.current || cancelledPolishRef.current.has(requestId)) return;
        if (result.status === "ok" && result.polish) {
          setPolishBoth({ kind: "result", result: result.polish, selection: target, style });
        } else {
          setPolishBoth({
            kind: "error",
            message: result.message ?? "原文已保留，暂时无法处理",
            selection: target,
            style,
          });
        }
      } catch (err) {
        if (seq !== polishSeqRef.current || cancelledPolishRef.current.has(requestId)) return;
        setPolishBoth({
          kind: "error",
          message: isIpcCode(err, "REQUEST_CANCELLED") ? "请求已取消，原文已保留。" : errorText(err),
          selection: target,
          style,
        });
      }
    },
    [setPolishBoth],
  );

  const cancelSelectionPolish = () => {
    const phase = polishRef.current;
    if (phase.kind === "loading") {
      cancelledPolishRef.current.add(phase.requestId);
      void api.cancelAgentRequest(phase.requestId).catch(() => undefined);
      polishSeqRef.current += 1;
      setPolishBoth({
        kind: "error",
        message: "请求已取消，原文已保留。",
        selection: phase.selection,
        style: phase.style,
      });
    } else {
      clearPolish();
    }
  };

  const handleCopyPolish = async () => {
    const phase = polishRef.current;
    if (phase.kind !== "result") return;
    const copied = await copyText(phase.result.polished);
    if (!copied) {
      show("剪贴板不可用，请手动选择文字复制", { tone: "error" });
      return;
    }
    setPolishBoth({ ...phase, copied: true });
    show("已复制润色稿", { tone: "success", durationMs: 2000 });
  };

  const handleReplacePolish = async () => {
    const phase = polishRef.current;
    const current = noteRef.current;
    if (phase.kind !== "result" || !current || !phase.result.target) return;
    const value = bodyRef.current;
    const last = lastSavedRef.current;
    const valid =
      current.version === phase.result.target.baseVersion &&
      last?.version === phase.result.target.baseVersion &&
      last?.body === value &&
      value.slice(phase.selection.startUtf16, phase.selection.endUtf16) === phase.result.original;
    if (!valid || conflictRef.current) {
      show("正文或版本已变化，旧建议仅供对比/复制，不能直接覆盖", { tone: "error" });
      return;
    }
    if (busyAction) return;
    setBusyAction(true);
    try {
      clearTimers();
      await saveChainRef.current.catch(() => undefined);
      const baseVersion = phase.result.target.baseVersion;
      const newBody =
        value.slice(0, phase.selection.startUtf16) +
        phase.result.polished +
        value.slice(phase.selection.endUtf16);
      const opId = newOperationId();
      try {
        const updated = await api.updateNote(opId, current.id, baseVersion, { body: newBody });
        noteRef.current = updated;
        setNote(updated);
        bodyRef.current = updated.body;
        setBody(updated.body);
        lastSavedRef.current = {
          title: updated.title,
          body: updated.body,
          version: updated.version,
        };
        dirtyRef.current = false;
        setSaveState("saved");
        setSaveError(null);
        setPolishBoth({ ...phase, replaced: true });
        show("已替换原文", {
          tone: "success",
          action: {
            label: "撤销",
            onClick: async () => {
              try {
                await undoOperation(opId);
                dismiss();
                await loadNote(activeIdRef.current);
                show("已撤销替换", { tone: "success", durationMs: 2000 });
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
            latest = await api.getNote(current.id);
          } catch {
            latest = null;
          }
          const latestVersion = err.currentVersion ?? latest?.version ?? current.version + 1;
          setConflictState(
            {
              localTitle: titleRef.current,
              localBody: bodyRef.current,
              latestTitle: latest?.title ?? "",
              latestBody: latest?.body ?? "",
              latestVersion,
              reason: `替换润色稿时检测到新版本（当前 v${latestVersion}），已保留你的当前输入，可对比或复制建议。`,
            },
            latest ? { title: latest.title, body: latest.body, version: latest.version } : null,
          );
          show("正文已在其他窗口变化，不能直接覆盖，仅可对比或复制", { tone: "error" });
        } else {
          show("替换原文失败，正文未改动", { tone: "error", detail: errorText(err) });
        }
      }
    } finally {
      setBusyAction(false);
    }
  };

  // ---------------------------------------------------------------- WP-04 提案槽：分拣 / 前置

  const handleAdoptTriageProposal = async (proposal: Proposal, selected: number[]) => {
    if (selected.length === 0) {
      show("请至少勾选一项候选", { tone: "info" });
      return;
    }
    const opId = newOperationId();
    try {
      await saveChainRef.current.catch(() => undefined);
      const adopted = await api.adoptTriageCandidates(
        opId,
        proposal.id,
        proposal.baseVersion,
        selected,
      );
      await refreshProposals();
      show(
        `已采纳 ${adopted.items.length} 项${
          adopted.skippedDuplicates > 0 ? `（跳过重复 ${adopted.skippedDuplicates} 项）` : ""
        }`,
        {
          tone: "success",
          action: {
            label: "撤销",
            onClick: async () => {
              try {
                await undoOperation(opId);
                dismiss();
                await refreshProposals();
              } catch (err) {
                dismiss();
                await handleUndoFailure(err);
              }
            },
          },
        },
      );
    } catch (err) {
      show("采纳建议失败", { tone: "error", detail: errorText(err) });
      if (isIpcCode(err, "VERSION_CONFLICT")) await refreshProposals();
    }
  };

  const handleResumeSuggestions = async (kind: string) => {
    try {
      const list = await api.resumeAssistantSuggestions(kind);
      setPauses(list);
      show("已恢复该类主动建议", { tone: "success", durationMs: 2000 });
    } catch (err) {
      show("恢复失败", { tone: "error", detail: errorText(err) });
    }
  };

  const handleCopyPrepHint = async (proposalId: string, draft: string) => {
    const copied = await copyText(draft);
    if (!copied) {
      show("剪贴板不可用，请手动选择文字复制", { tone: "error" });
      return;
    }
    setCopiedDraftId(proposalId);
    show("已复制沟通草稿", { tone: "success", durationMs: 2000 });
  };

  // 提案来源回跳：便签打开对应窗口、待办定位所属便签、截图读取受控原图预览。
  const handleOpenProposalSource = async (sourceKind: string, sourceId: string) => {
    try {
      if (sourceKind === "note") {
        if (sourceId === activeIdRef.current) {
          show("来源就是当前便签", { tone: "info", durationMs: 1800 });
          return;
        }
        await api.openNoteWindow(sourceId, false);
        return;
      }
      if (sourceKind === "item") {
        const item = await api.getItem(sourceId);
        if (item.noteId) {
          if (item.noteId === activeIdRef.current) {
            show("来源待办属于当前便签", { tone: "info", durationMs: 1800 });
          } else {
            await api.openNoteWindow(item.noteId, false);
          }
        } else {
          show(`来源是独立待办：${item.title}`, { tone: "info" });
        }
        return;
      }
      if (sourceKind === "attachment") {
        const preview = await api.readAttachmentPreview(sourceId);
        setSourcePreview({ dataUrl: preview.dataUrl, relPath: preview.relPath });
        return;
      }
      show("该来源类型暂不支持回跳", { tone: "info" });
    } catch (err) {
      show("打开来源失败", { tone: "error", detail: errorText(err) });
    }
  };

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
    } catch (err) {
      show("置顶切换失败", { tone: "error", detail: errorText(err) });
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

  const handleAcceptProposal = async (proposal: Proposal) => {
    const opId = newOperationId();
    try {
      await saveChainRef.current.catch(() => undefined);
      await api.acceptProposal(opId, proposal.id, proposal.baseVersion);
      await refreshProposals();
      await loadNote(activeIdRef.current);
      show("已采纳建议", {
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
      if (isIpcCode(err, "VERSION_CONFLICT")) {
        let latest: Note | null = null;
        try {
          latest = await api.getNote(activeIdRef.current);
        } catch {
          latest = null;
        }
        const latestVersion = err instanceof IpcError ? err.currentVersion ?? latest?.version ?? 1 : 1;
        setConflictState(
          {
            localTitle: titleRef.current,
            localBody: bodyRef.current,
            latestTitle: latest?.title ?? "",
            latestBody: latest?.body ?? "",
            latestVersion,
            reason: `采纳建议时版本已变化（当前 v${latestVersion}）。`,
          },
          latest ? { title: latest.title, body: latest.body, version: latest.version } : null,
        );
      } else {
        show("采纳建议失败", { tone: "error", detail: errorText(err) });
      }
    }
  };

  const handleIgnoreProposal = async (proposal: Proposal) => {
    try {
      await api.ignoreProposal(newOperationId(), proposal.id, proposal.baseVersion);
      await refreshProposals();
      const pauseKind =
        proposal.kind === "triage" || proposal.kind === "prep" ? proposal.kind : null;
      if (pauseKind) {
        let paused = false;
        try {
          const list = await api.getAssistantPauses();
          setPauses(list);
          paused = list.some((pause) => pause.kind === pauseKind && pause.paused);
        } catch {
          paused = false;
        }
        if (paused) {
          show("已忽略；同类主动建议连续忽略 3 次，已暂缓 7 天", {
            tone: "info",
            detail: "可在提案槽中手动恢复",
          });
        }
      }
    } catch (err) {
      show("忽略建议失败", { tone: "error", detail: errorText(err) });
    }
  };

  const proposalRows = useMemo(
    () =>
      proposals.map((proposal) => {
        const patch = parseJsonSafe<Record<string, unknown>>(proposal.patchJson, {});
        let triage: TriagePatchView | null = null;
        let prep: PrepPatchView | null = null;
        if (proposal.kind === "triage") {
          const rawCandidates = Array.isArray(patch.candidates) ? patch.candidates : [];
          const candidates = rawCandidates.filter(
            (item): item is TriageCandidate =>
              typeof item === "object" && item !== null && typeof (item as TriageCandidate).title === "string",
          );
          triage = {
            summary: typeof patch.summary === "string" ? patch.summary : undefined,
            categories: Array.isArray(patch.categories)
              ? patch.categories.filter((value): value is string => typeof value === "string")
              : [],
            candidates,
          };
        } else if (proposal.kind === "prep") {
          prep = {
            whyNow: typeof patch.whyNow === "string" ? patch.whyNow : "建议提前准备",
            steps: Array.isArray(patch.steps)
              ? patch.steps.filter((value): value is string => typeof value === "string")
              : [],
            draftMessage: typeof patch.draftMessage === "string" ? patch.draftMessage : "",
            related: Array.isArray(patch.related)
              ? (patch.related.filter(
                  (item) =>
                    typeof item === "object" &&
                    item !== null &&
                    typeof (item as PrepRelated).title === "string",
                ) as PrepRelated[])
              : [],
          };
        }
        const fields =
          triage || prep
            ? []
            : Object.entries(patch).map(([key, value]) => ({
                key,
                label: FIELD_LABELS[key] ?? key,
                before: displayValue(note ? patchFieldBefore(note, key) : undefined),
                after: displayValue(value),
              }));
        const parsedSources = parseJsonSafe<unknown>(proposal.sourcesJson, []);
        const sources: SourceRef[] = Array.isArray(parsedSources)
          ? parsedSources.filter(
              (entry): entry is SourceRef =>
                typeof entry === "object" &&
                entry !== null &&
                typeof (entry as SourceRef).kind === "string" &&
                typeof (entry as SourceRef).id === "string",
            )
          : [];
        return { proposal, fields, triage, prep, sources };
      }),
    [note, proposals],
  );

  const activePauses = useMemo(() => pauses.filter((pause) => pause.paused), [pauses]);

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

  const paper = PAPER_COLORS.some((item) => item.value === note.color) ? note.color : "ivory";

  // 选区锚点校验：正文版本、已保存正文与选区原文任一变化后，旧润色稿只能对比/复制，不能直接覆盖。
  const polishAnchorValid = (() => {
    if (polish.kind !== "result") return false;
    const target = polish.result.target;
    if (!target) return false;
    if (note.version !== target.baseVersion) return false;
    const last = lastSavedRef.current;
    if (!last || last.version !== target.baseVersion || last.body !== body) return false;
    return body.slice(polish.selection.startUtf16, polish.selection.endUtf16) === polish.result.original;
  })();

  return (
    <article
      className={`note-card paper-${paper} ${standalone ? "is-standalone" : "is-docked"}`}
      data-paper={paper}
      data-note-id={activeId}
      aria-label="便签编辑"
      onPaste={handlePaste}
      onDrop={handleDrop}
      onDragOver={handleDragOver}
    >
      <header className="note-topbar" data-tauri-drag-region="">
        <div className="note-topbar-left" data-tauri-drag-region="">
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
        </div>
        <div className="note-topbar-actions">
          {!reading ? (
            <button
              type="button"
              className="btn tiny"
              aria-label="保存便签"
              title="保存（Enter）"
              disabled={saveState === "saving" || saveState === "conflict"}
              onClick={() => void saveNowRef.current(false)}
            >
              保存
            </button>
          ) : null}
          {standalone ? (
            <button
              type="button"
              className={`btn tiny ${pinned ? "active" : ""}`}
              aria-label="置顶"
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
          <button
            type="button"
            className="btn tiny danger"
            disabled={busyAction}
            aria-label="删除到回收站" title="删除到回收站" onClick={() => void handleDelete()}
          >
            <Icon name="bin"/>
          </button>
        </div>
      </header>

      <div className="note-attributes">
        {resolveColorDef(note.color, palette.colors)?.legacy ? (
          <span
            className="legacy-color-mark"
            title={resolveColorDef(note.color, palette.colors)?.name}
            aria-label={`旧色 ${resolveColorDef(note.color, palette.colors)?.name}`}
          >
            <span
              className="color-dot"
              style={{ background: resolveColorDef(note.color, palette.colors)?.hex }}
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
        <label className="toggle">
          <input
            type="checkbox"
            aria-label="仅本地（禁止外发）"
            checked={note.localOnly}
            onChange={(event) => void applyPatch({ localOnly: event.target.checked })}
          />
          <span>仅本地</span>
        </label>
        <label className="toggle">
          <input
            type="checkbox"
            aria-label="可搜索"
            checked={note.searchable}
            onChange={(event) => void applyPatch({ searchable: event.target.checked })}
          />
          <span>可搜索</span>
        </label>
      </div>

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
          className="note-body-input"
          aria-label="便签正文"
          placeholder="记下想法、会议要点，或直接粘贴截图…"
          value={body}
          rows={Math.min(14, Math.max(3, body.split("\n").length + 1))}
          onChange={handleBodyChange}
          onKeyDown={handleBodyKeyDown}
          onSelect={handleBodySelect}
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

      {aiMode !== "local" ? (
        <div className="polish-area">
          {selection && polish.kind === "idle" && !conflict && !note.localOnly ? (
            <div className="polish-bar" role="toolbar" aria-label="选区润色">
              <button
                type="button"
                className="btn tiny ai-btn"
                onClick={() => void runSelectionPolish(selection, "natural")}
              >
                ✦ 润色
              </button>
              <button type="button" className="btn tiny ai-btn" onClick={()=>void runSelectionPolish(selection,"translate")}>翻译</button>
              <span className="muted small">
                已选 {selection.text.length} 字 · 仅发送选中短句，不含整篇便签
              </span>
              <button type="button" className="link-btn" onClick={() => setSelection(null)}>
                取消选择
              </button>
            </div>
          ) : null}

          {polish.kind !== "idle" ? (
            <section className="polish-panel" aria-label="选区润色面板">
              <header className="polish-panel-head">
                <span className="ai-tag">✦ {polish.style==="translate"?"选区翻译":"选区润色"}</span>
                <span className="muted small">仅发送选中短句与风格，绝不附带整篇便签</span>
                <div className="polish-style-row" role="group" aria-label="润色风格">
                  {(["natural", "concise", "polite"] as const).map((style) => (
                    <button
                      key={style}
                      type="button"
                      className={`chip ${polish.style === style ? "active" : ""}`}
                      aria-pressed={polish.style === style}
                      disabled={polish.kind === "loading"}
                      onClick={() => void runSelectionPolish(polish.selection, style)}
                    >
                      {styleLabel(style)}
                    </button>
                  ))}
                </div>
              </header>

              {polish.kind === "loading" ? (
                <div className="polish-loading" role="status">
                  <span>{polish.style==="translate"?"正在翻译":"正在润色"} · 原文已保留</span>
                  <button type="button" className="btn tiny" onClick={cancelSelectionPolish}>
                    取消
                  </button>
                </div>
              ) : null}

              {polish.kind === "error" ? (
                <div className="agent-failure" role="alert">
                  <p className="agent-failure-title">原文已保留，暂时无法处理</p>
                  <p className="agent-failure-reason">{polish.message}</p>
                  <div className="ai-notice-actions">
                    <button
                      type="button"
                      className="btn tiny primary"
                      onClick={() => void runSelectionPolish(polish.selection, polish.style)}
                    >
                      重试
                    </button>
                    <button type="button" className="btn tiny" onClick={clearPolish}>
                      关闭
                    </button>
                  </div>
                </div>
              ) : null}

              {polish.kind === "result" ? (
                <>
                  <p className="polish-output" data-testid="note-polish-text">
                    {polish.result.polished}
                  </p>
                  {showCompare ? (
                    <div className="polish-compare" aria-label="润色对比">
                      <div>
                        <h5>原文</h5>
                        <p>{polish.result.original}</p>
                      </div>
                      <div>
                        <h5>建议稿</h5>
                        <p>{polish.result.polished}</p>
                      </div>
                    </div>
                  ) : null}
                  <FactWarnings warnings={polish.result.factWarnings} />
                  <div className="polish-actions">
                    <button
                      type="button"
                      className="btn tiny primary"
                      onClick={() => void handleCopyPolish()}
                    >
                      {polish.copied ? "已复制" : "复制"}
                    </button>
                    <button
                      type="button"
                      className="btn tiny"
                      aria-pressed={showCompare}
                      onClick={() => setShowCompare((value) => !value)}
                    >
                      对比
                    </button>
                    <button
                      type="button"
                      className="btn tiny"
                      disabled={polish.replaced || !polishAnchorValid || busyAction}
                      onClick={() => void handleReplacePolish()}
                    >
                      替换原文
                    </button>
                    <button type="button" className="btn tiny" onClick={clearPolish}>
                      关闭
                    </button>
                  </div>
                  {polish.replaced ? (
                    <p className="inline-status" role="status">
                      已替换原文，4 秒内可撤销。
                    </p>
                  ) : !polishAnchorValid ? (
                    <p className="polish-stale" role="status">
                      正文或版本已变化，旧建议仅供对比/复制，不能直接覆盖。
                    </p>
                  ) : (
                    <p className="field-hint">
                      替换前会校验正文版本与选区；替换后 4 秒内可撤销，不覆盖则仅供复制。
                    </p>
                  )}
                </>
              ) : null}
            </section>
          ) : null}
        </div>
      ) : null}

      <div className="note-attach-toolbar composer-tools">
        <div className="shot-split">
          <button
            type="button"
            className="tool shot-main"
            aria-label="截图"
            title="截图（输入 /. 截图）"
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

      <AttachmentStrip
        attachments={attachments}
        onRefresh={refreshAttachments}
        aiMode={aiMode}
        noteId={activeId}
        onProposalCreated={refreshProposals}
      />

      {aiMode !== "local" && (proposals.length > 0 || activePauses.length > 0) ? (
        <section className="proposal-slot" aria-label="待查看建议">
          <button
            type="button"
            className="proposal-bar"
            aria-expanded={proposalOpen}
            onClick={() => setProposalOpen((open) => !open)}
          >
            <span>
              {proposals.length > 0
                ? `建议 · ${proposals.length} 条待查看${
                    proposals[0]?.reason ? `：${proposals[0].reason}` : ""
                  }`
                : "建议 · 同类主动建议已暂缓 7 天"}
            </span>
            <span>{proposalOpen ? "收起" : "展开"}</span>
          </button>
          {proposalOpen ? (
            <div className="proposal-list">
              {activePauses.map((pause) => (
                <div key={pause.kind} className="pause-notice" role="status">
                  <span>
                    {pause.kind === "triage" ? "分拣" : "准备"}类主动建议已连续忽略 3 次，暂缓
                    7 天（至 {formatDateTime(pause.pausedUntil)}）
                  </span>
                  <button
                    type="button"
                    className="btn tiny"
                    onClick={() => void handleResumeSuggestions(pause.kind)}
                  >
                    恢复
                  </button>
                </div>
              ))}
              {proposalRows.map(({ proposal, fields, triage, prep, sources }) => {
                const triageSelected =
                  triageSelections[proposal.id] ?? triage?.candidates.map((_, index) => index) ?? [];
                return (
                  <article key={proposal.id} className="proposal-card">
                    <p className="proposal-reason">
                      <span className="ai-tag">
                        {triage ? "分拣建议" : prep ? "准备建议" : "建议"}
                      </span>
                      {proposal.reason || "助手建议的修改"}
                    </p>
                    {triage ? (
                      <>
                        <TriageCandidateList
                          candidates={triage.candidates}
                          selected={triageSelected}
                          onToggle={(index) =>
                            setTriageSelections((previous) => ({
                              ...previous,
                              [proposal.id]: triageSelected.includes(index)
                                ? triageSelected.filter((value) => value !== index)
                                : [...triageSelected, index],
                            }))
                          }
                        />
                        {sources.length > 0 ? (
                          <div className="proposal-sources" aria-label="提案来源">
                            <span className="muted small">来源原件：</span>
                            {sources.map((source) => (
                              <button
                                key={`${source.kind}:${source.id}`}
                                type="button"
                                className="link-btn"
                                onClick={() => void handleOpenProposalSource(source.kind, source.id)}
                              >
                                查看来源（{sourceKindLabel(source.kind)}）
                              </button>
                            ))}
                          </div>
                        ) : null}
                        <div className="proposal-actions">
                          <button
                            type="button"
                            className="btn tiny primary"
                            disabled={triage.candidates.length === 0 || triageSelected.length === 0}
                            onClick={() => void handleAdoptTriageProposal(proposal, triageSelected)}
                          >
                            采纳所选
                          </button>
                          <button
                            type="button"
                            className="btn tiny"
                            onClick={() => void handleIgnoreProposal(proposal)}
                          >
                            忽略
                          </button>
                        </div>
                      </>
                    ) : prep ? (
                      <>
                        <PrepCard
                          prep={{
                            itemId: "",
                            proposalId: proposal.id,
                            proposalBaseVersion: proposal.baseVersion,
                            whyNow: prep.whyNow,
                            steps: prep.steps,
                            draftMessage: prep.draftMessage,
                            related: prep.related,
                            deduplicated: false,
                          }}
                          onCopyDraft={(draft) => void handleCopyPrepHint(proposal.id, draft)}
                          copied={copiedDraftId === proposal.id}
                          onOpenSource={(related) =>
                            void handleOpenProposalSource(related.sourceKind, related.sourceId)
                          }
                        />
                        <div className="proposal-actions">
                          <button
                            type="button"
                            className="btn tiny primary"
                            onClick={() => void handleAcceptProposal(proposal)}
                          >
                            采纳
                          </button>
                          <button
                            type="button"
                            className="btn tiny"
                            onClick={() => void handleIgnoreProposal(proposal)}
                          >
                            忽略
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        {fields.length > 0 ? (
                          <ul className="proposal-diff">
                            {fields.map((field) => (
                              <li key={field.key}>
                                <span className="diff-field">{field.label}</span>
                                <span className="diff-before">{field.before}</span>
                                <span className="diff-arrow" aria-hidden="true">
                                  →
                                </span>
                                <span className="diff-after">{field.after}</span>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className="muted small">无字段差异</p>
                        )}
                        <div className="proposal-actions">
                          <button
                            type="button"
                            className="btn tiny primary"
                            onClick={() => void handleAcceptProposal(proposal)}
                          >
                            采纳
                          </button>
                          <button
                            type="button"
                            className="btn tiny"
                            onClick={() => void handleIgnoreProposal(proposal)}
                          >
                            忽略
                          </button>
                        </div>
                      </>
                    )}
                  </article>
                );
              })}
            </div>
          ) : null}
        </section>
      ) : null}

      {sourcePreview ? (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={() => setSourcePreview(null)}
        >
          <section
            className="modal image-preview-modal"
            role="dialog"
            aria-label="来源截图预览"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="modal-head">
              <div>
                <strong>来源截图</strong>
                <span className="muted"> · {sourcePreview.relPath}</span>
              </div>
              <button type="button" className="btn tiny" onClick={() => setSourcePreview(null)}>
                关闭
              </button>
            </header>
            <img className="preview-image" src={sourcePreview.dataUrl} alt="来源截图原图" />
          </section>
        </div>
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
