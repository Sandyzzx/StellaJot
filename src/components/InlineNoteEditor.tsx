import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from "react";
import { api, events } from "../ipc/client";
import {
  newOperationId,
  type Attachment,
  type CreateNoteInput,
  type Draft,
  type Note,
  type NotePatch,
  type TagSummary,
} from "../ipc/types";
import {
  NONE_COLOR,
  type ColorDef,
} from "../lib/colors";
import { errorText, extractImageFiles, isIpcCode, parseJsonSafe, readFileAsDataUrl } from "../lib/errors";
import { clipboardImageName } from "../lib/errors";
import { t } from "../lib/i18n";
import { beginDockDefer, type DockDeferHandle } from "../lib/dock";
import { clearEmergencyDraft, loadEmergencyDraft, saveEmergencyDraft } from "../lib/emergencyDraft";
import {
  bodyKeyHint,
  isCtrlEnterSubmitKey,
  isPlainEnterSubmitKey,
  isShiftNewlineKey,
} from "../lib/editorKeys";
import {
  autoConvertChecklistShorthand,
  insertSmartNewline,
  parseChecklistLine,
  toggleSelectionChecklist,
} from "../lib/checklist";
import {
  absorbTrailingTagToken,
  detectActiveTagQuery,
  normalizeTags,
} from "../lib/markdown";
import {
  InlineTagSuggest,
  applyInlineTagReplacement,
  type ActiveTagQuery,
} from "./InlineTagSuggest";
import { TagBar } from "./TagBar";
import { Icon } from "./Tools";
import { relativeDayLabel, todayIso } from "../lib/format";
import { toolbarDensity, useElementWidth } from "../lib/useContainerWidth";
import { ColorPicker } from "./ColorPicker";
import {
  ComposerAttachments,
  type ComposerAttachmentItem,
  type ComposerAttachmentsHandle,
} from "./ComposerAttachments";
import { VoiceRecBar, VoiceSplitButton } from "./VoiceRecBar";
import { useVoiceRecorder } from "../hooks/useVoiceRecorder";
import { getPlatformCapabilities, nativeMobile } from "../platform/bridge";

export interface InlineNoteEditorProps {
  note: Note;
  colors: ColorDef[];
  colorDisplay: "dot" | "tag";
  initialCursor?: number | null;
  onClose: () => void;
  onChanged: () => void | Promise<void>;
  onDraftChanged?: () => void;
  onDraftStatusChange?: (savedOk: boolean) => void;
  /** 主面板收边隐藏时只收起临时弹层，保留正文、光标与草稿现场。 */
  suspended?: boolean;
  onSaved: (note: Note, operationId: string, options?: { overwrite?: boolean }) => void;
  onDeleteUndo?: (operationId: string) => void;
  ocrEnabled?: boolean;
  voiceEnabled?: boolean;
}

function IconScan() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M3 8V5a2 2 0 0 1 2-2h3m8 0h3a2 2 0 0 1 2 2v3m0 8v3a2 2 0 0 1-2 2h-3m-8 0H5a2 2 0 0 1-2-2v-3M8 9h8m-4 0v7m-2 0h4" />
    </svg>
  );
}

function IconCalendar() {
  return (
    <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true" focusable="false">
      <rect x="3.2" y="4.6" width="13.6" height="12.2" rx="2.2" />
      <path d="M3.2 8.3h13.6M7 3v3M13 3v3" />
    </svg>
  );
}

interface PendingItem extends ComposerAttachmentItem {
  dataUrl: string;
}

interface InsertUndoState {
  before: string;
  after: string;
  caretBefore: number;
  caretAfter: number;
}

interface ConflictState {
  latest: Note;
  kind: "conflict" | "missing";
}

/**
 * 主页卡片原位编辑：复用同一正文、颜色、日期、附件与 OCR 控件。
 * - 500ms 草稿按原记录 ID（edit:<id>）归属；
 * - Enter / Ctrl+Enter 提交保存，Shift+Enter 换行；Esc 收起并保留草稿；
 * - 「放弃修改」才删除草稿；
 * - 保存遇版本冲突保留两份供选择；被其它窗口删除时可另存为新便签。
 */
export function InlineNoteEditor({
  note,
  colors,
  colorDisplay,
  initialCursor,
  onClose,
  onChanged,
  onDraftChanged,
  onDraftStatusChange,
  suspended = false,
  onSaved,
  onDeleteUndo,
  ocrEnabled = true,
  voiceEnabled = true,
}: InlineNoteEditorProps) {
  const ownerKey = `edit:${note.id}`;
  const baseNoteRef = useRef(note);
  const [body, setBody] = useState(note.body);
  const [color, setColor] = useState(note.color || NONE_COLOR);
  const [day, setDay] = useState(note.day ?? "");
  const [tags, setTags] = useState<string[]>(() => note.tags ?? []);
  const [allTags, setAllTags] = useState<TagSummary[]>([]);
  const [activeTagQuery, setActiveTagQuery] = useState<ActiveTagQuery | null>(null);
  const tagsRef = useRef<string[]>(note.tags ?? []);
  tagsRef.current = tags;
  const [hydrated, setHydrated] = useState(false);
  const [, setDraft] = useState<Draft | null>(null);
  const [existingAttachments, setExistingAttachments] = useState<Attachment[]>([]);
  const [draftAttachments, setDraftAttachments] = useState<Attachment[]>([]);
  const [pendingItems, setPendingItems] = useState<PendingItem[]>([]);
  const [saving, setSaving] = useState(false);
  const [handingOff, setHandingOff] = useState(false);
  const [busyImage, setBusyImage] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [insertUndo, setInsertUndo] = useState<InsertUndoState | null>(null);
  const [dateOpen, setDateOpen] = useState(false);
  const toolsRef = useRef<HTMLDivElement | null>(null);
  const measuredWidth = useElementWidth(toolsRef);
  const density = toolbarDensity(measuredWidth);
  const composingRef = useRef(false);
  const bodyRef = useRef(note.body);
  const colorRef = useRef(note.color || NONE_COLOR);
  const dayRef = useRef(note.day ?? "");
  const draftRef = useRef<Draft | null>(null);
  const pendingRef = useRef<PendingItem[]>([]);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composerRef = useRef<ComposerAttachmentsHandle | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lastCursorRef = useRef<{ start: number; end: number }>({
    start: initialCursor ?? note.body.length,
    end: initialCursor ?? note.body.length,
  });
  const saveTimerRef = useRef<number | null>(null);
  const insertTimerRef = useRef<number | null>(null);
  const chainRef = useRef<Promise<unknown>>(Promise.resolve());
  const closedRef = useRef(false);
  const savedRef = useRef(false);
  const savingRef = useRef(false);
  const flushFailedRef = useRef(false);
  const editRevisionRef = useRef(0);
  const activeHandoffIdRef = useRef<string | null>(null);
  const screenshotActiveRef = useRef(false);
  const filePickerActiveRef = useRef(false);
  const uploadingRef = useRef(0);
  const compositionDeferRef = useRef<DockDeferHandle | null>(null);
  const screenshotDeferRef = useRef<DockDeferHandle | null>(null);
  const fileDialogReleaseRef = useRef<(() => void) | null>(null);
  const onDraftChangedRef = useRef(onDraftChanged);
  const onDraftStatusChangeRef = useRef(onDraftStatusChange);
  onDraftChangedRef.current = onDraftChanged;
  onDraftStatusChangeRef.current = onDraftStatusChange;

  bodyRef.current = body;
  colorRef.current = color;
  dayRef.current = day;
  pendingRef.current = pendingItems;

  // 编辑框随正文换行自动伸长，最高 45vh 后正文内部滚动，确保光标与保存操作可见（v0.2 §1.1）。
  const syncTextareaHeight = useCallback(() => {
    const element = textareaRef.current;
    if (!element) return;
    element.style.height = "auto";
    const maxPx = Math.max(96, Math.round((window.innerHeight || 720) * 0.45));
    const measured = element.scrollHeight;
    if (measured > 0) {
      const clamped = Math.min(maxPx, Math.max(24, measured + 2));
      element.style.height = `${clamped}px`;
      element.style.overflowY = measured > maxPx ? "auto" : "hidden";
    } else {
      element.style.overflowY = "hidden";
    }
  }, []);

  useLayoutEffect(() => {
    syncTextareaHeight();
  }, [body, hydrated, measuredWidth, syncTextareaHeight]);

  const contextJson = useCallback(
    (
      override?: Partial<{
        color: string;
        day: string;
        baseVersion: number;
        handoffId: string;
        selectionStart: number;
        selectionEnd: number;
        scrollTop: number;
      }>,
    ) =>
      JSON.stringify({
        color: override?.color ?? colorRef.current,
        day: override?.day ?? dayRef.current,
        baseVersion: override?.baseVersion ?? baseNoteRef.current.version,
        ...(override?.handoffId ? { handoffId: override.handoffId } : {}),
        ...(override?.selectionStart !== undefined
          ? { selectionStart: override.selectionStart }
          : {}),
        ...(override?.selectionEnd !== undefined ? { selectionEnd: override.selectionEnd } : {}),
        ...(override?.scrollTop !== undefined ? { scrollTop: override.scrollTop } : {}),
      }),
    [],
  );

  const loadAttachments = useCallback(async (draftId: string | null | undefined) => {
    try {
      const [noteAtts, draftAtts] = await Promise.all([
        api.listAttachments(baseNoteRef.current.id, undefined).catch(() => [] as Attachment[]),
        draftId
          ? api.listAttachments(undefined, draftId).catch(() => [] as Attachment[])
          : Promise.resolve([] as Attachment[]),
      ]);
      setExistingAttachments(noteAtts);
      setDraftAttachments(draftAtts);
    } catch {
      // 附件读取失败不阻塞正文编辑
    }
  }, []);

  // OCR 完成/删除事件后刷新当前编辑草稿与便签附件
  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | null = null;
    void events
      .onOcrDone(() => {
        if (!alive) return;
        void loadAttachments(draftRef.current?.id ?? null);
      })
      .then((fn) => {
        if (alive) unlisten = fn;
        else fn();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [loadAttachments]);

  // 初次加载：优先恢复 edit:<id> 草稿，否则使用便签当前内容
  useEffect(() => {
    let alive = true;
    let focusFrame: number | null = null;
    void (async () => {
      let existing: Draft | null = null;
      try {
        existing = await api.getDraft(ownerKey);
      } catch {
        existing = null;
      }
      if (!alive) return;
      if (existing) {
        draftRef.current = existing;
        setDraft(existing);
        const ctx = parseJsonSafe<{ color?: string; day?: string }>(existing.contextJson, {});
        bodyRef.current = existing.body;
        setBody(existing.body);
        if (typeof ctx.color === "string" && ctx.color) {
          colorRef.current = ctx.color;
          setColor(ctx.color);
        }
        if (typeof ctx.day === "string") {
          dayRef.current = ctx.day;
          setDay(ctx.day);
        }
        await loadAttachments(existing.id);
      } else {
        const emergency = loadEmergencyDraft(ownerKey);
        if (emergency) {
          const ctx = parseJsonSafe<{ color?: string; day?: string }>(emergency.contextJson, {});
          bodyRef.current = emergency.body;
          setBody(emergency.body);
          if (typeof ctx.color === "string" && ctx.color) {
            colorRef.current = ctx.color;
            setColor(ctx.color);
          }
          if (typeof ctx.day === "string") {
            dayRef.current = ctx.day;
            setDay(ctx.day);
          }
          setError(t("上次编辑草稿未能落盘，已从本机暂存恢复当前输入，请检查后重试保存草稿", "The last draft couldn't be saved, so your input was restored from the local backup. Please review and try saving again."));
        }
        await loadAttachments(null);
      }
      if (!alive) return;
      setHydrated(true);
      const cursor = Math.max(0, Math.min(initialCursor ?? (existing?.body.length ?? bodyRef.current.length), bodyRef.current.length));
      lastCursorRef.current = { start: cursor, end: cursor };
      const hydrationRevision = editRevisionRef.current;
      focusFrame = requestAnimationFrame(() => {
        focusFrame = null;
        if (!alive) return;
        const element = textareaRef.current;
        if (!element) return;
        // 水合后的首帧延迟聚焦不得覆盖用户在帧前已完成的输入、光标调整、输入法组词或新焦点。
        if (
          editRevisionRef.current !== hydrationRevision ||
          composingRef.current ||
          lastCursorRef.current.start !== cursor ||
          lastCursorRef.current.end !== cursor
        ) {
          return;
        }
        const active = document.activeElement;
        if (active && active !== element && active !== document.body) return;
        element.focus();
        try {
          element.setSelectionRange(cursor, cursor);
        } catch {
          // ignore
        }
      });
    })();
    return () => {
      alive = false;
      if (focusFrame !== null) {
        cancelAnimationFrame(focusFrame);
        focusFrame = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const runChain = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const next = chainRef.current.then(task, task);
    chainRef.current = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }, []);

  const flushDraft = useCallback(
    (
      force = false,
      contextOverride?: Partial<{
        handoffId: string;
        selectionStart: number;
        selectionEnd: number;
        scrollTop: number;
      }>,
    ): Promise<Draft | null> => {
      if (!hydrated && !force) return Promise.resolve(draftRef.current);
      return runChain(async () => {
        const currentBody = bodyRef.current;
        const currentColor = colorRef.current;
        const currentDay = dayRef.current;
        const context = contextJson(contextOverride);
        const current = draftRef.current;
        const dirty =
          currentBody !== baseNoteRef.current.body ||
          currentColor !== (baseNoteRef.current.color || NONE_COLOR) ||
          currentDay !== (baseNoteRef.current.day ?? "") ||
          pendingRef.current.length > 0;
        if (!current && !dirty && !force) return null;
        if (
          current &&
          !force &&
          current.body === currentBody &&
          current.contextJson === context
        ) {
          return current;
        }
        if (!current && !dirty && !force) return null;
        try {
          const saved = await api.saveDraft(newOperationId(), {
            ownerKey,
            body: currentBody,
            contextJson: context,
            localOnly: baseNoteRef.current.localOnly,
            baseVersion: current ? current.version : null,
          });
          draftRef.current = saved;
          setDraft(saved);
          flushFailedRef.current = false;
          clearEmergencyDraft(ownerKey);
          setError(null);
          onDraftChangedRef.current?.();
          onDraftStatusChangeRef.current?.(true);
          return saved;
        } catch (err) {
          flushFailedRef.current = true;
          saveEmergencyDraft(
            ownerKey,
            currentBody,
            context,
            baseNoteRef.current.localOnly,
          );
          setError(t(`草稿保存失败，当前输入已暂存本机并保留：${errorText(err)}`, `Failed to save draft. Your input was backed up locally and kept: ${errorText(err)}`));
          onDraftStatusChangeRef.current?.(false);
          // 失败时绝不返回旧草稿，避免交接流程误判写入成功（v0.2 §1.2）。
          return null;
        }
      });
    },
    [contextJson, hydrated, ownerKey, runChain],
  );

  // v0.2 §1.2：侧栏原位编辑 → 独立大窗 可确认草稿交接。
  // 只有在持久化草稿成功、目标窗口核对并回执、且交接期间没有新输入时，来源才移交编辑权并收起。
  const handoffToWindow = useCallback(async () => {
    if (savingRef.current || handingOff || !hydrated) return;
    if (
      uploadingRef.current > 0 ||
      pendingRef.current.some((item) => item.status === "saving" || item.status === "error")
    ) {
      setError(t("暂时无法在大窗继续，请等待图片上传完成或处理失败附件，原稿已保留", "Can't continue in the large window yet. Wait for uploads to finish or resolve failed attachments; your draft is kept."));
      return;
    }
    if (composerRef.current) {
      const ocrOk = await composerRef.current.flushPendingOcrEdits();
      if (!ocrOk) {
        setError(t("OCR 校对文字保存失败，已保留本地修改，暂时无法在大窗继续", "Failed to save OCR proofread text. Local edits are kept, but you can't continue in the large window yet."));
        return;
      }
    }
    setHandingOff(true);
    setError(null);
    const revAtStart = editRevisionRef.current;
    const handoffId = newOperationId();
    activeHandoffIdRef.current = handoffId;
    const textarea = textareaRef.current;
    const selectionStart = textarea?.selectionStart ?? lastCursorRef.current.start;
    const selectionEnd = textarea?.selectionEnd ?? lastCursorRef.current.end;
    const scrollTop = textarea?.scrollTop ?? 0;

    const unlisteners: Array<() => void> = [];
    try {
      const savedDraft = await flushDraft(true, {
        handoffId,
        selectionStart,
        selectionEnd,
        scrollTop,
      });
      if (!savedDraft || flushFailedRef.current || editRevisionRef.current !== revAtStart) {
        setError(t("暂时无法在大窗继续，原稿已保留", "Can't continue in the large window yet; your draft is kept."));
        return;
      }

      const ackPromise = new Promise<{
        accepted: boolean;
        draftVersion: number | null;
        reason: string | null;
      } | null>((resolve) => {
        let settled = false;
        const done = (
          value: {
            accepted: boolean;
            draftVersion: number | null;
            reason: string | null;
          } | null,
        ) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          resolve(value);
        };
        const timer = window.setTimeout(() => done(null), 3000);
        void events
          .onNoteHandoffAck((payload) => {
            if (payload.noteId !== baseNoteRef.current.id || payload.handoffId !== handoffId) {
              return;
            }
            done({
              accepted: payload.accepted,
              draftVersion: payload.draftVersion,
              reason: payload.reason,
            });
          })
          .then((fn) => {
            if (settled) fn();
            else unlisteners.push(fn);
          })
          .catch(() => done(null));
      });

      await api.openNoteWindow(baseNoteRef.current.id, false, true, handoffId);
      const ack = await ackPromise;

      if (
        ack &&
        ack.accepted &&
        ack.draftVersion === savedDraft.version &&
        activeHandoffIdRef.current === handoffId &&
        editRevisionRef.current === revAtStart &&
        !closedRef.current
      ) {
        // 目标窗口已确认接收同一版本草稿，来源立即停止定时器并移交编辑权。
        closedRef.current = true;
        if (saveTimerRef.current !== null) {
          window.clearTimeout(saveTimerRef.current);
          saveTimerRef.current = null;
        }
        onClose();
      } else if (editRevisionRef.current !== revAtStart) {
        // 交接过程中用户又在侧栏输入，旧回执作废，保留侧栏继续编辑。
        setError(t("交接期间有新输入，已在当前窗口保留最新草稿", "New input arrived during handoff; the latest draft stays in this window."));
      } else {
        setError(ack?.reason || t("暂时无法在大窗继续，原稿已保留", "Can't continue in the large window yet; your draft is kept."));
      }
    } catch {
      setError(t("暂时无法在大窗继续，原稿已保留", "Can't continue in the large window yet; your draft is kept."));
    } finally {
      for (const off of unlisteners) off();
      if (activeHandoffIdRef.current === handoffId) {
        activeHandoffIdRef.current = null;
      }
      setHandingOff(false);
    }
  }, [flushDraft, handingOff, hydrated, onClose]);

  const releaseFileDialogDefer = useCallback(() => {
    const release = fileDialogReleaseRef.current;
    fileDialogReleaseRef.current = null;
    release?.();
  }, []);

  // 收边前草稿确认：向主面板收集器回报本次原位编辑是否已落盘。
  useEffect(() => {
    const onFlush = (event: Event) => {
      const detail = (event as CustomEvent<{ tasks?: Array<Promise<boolean>> }>).detail;
      let settle: (ok: boolean) => void = () => undefined;
      const done = new Promise<boolean>((resolve) => {
        settle = resolve;
      });
      const task = (async () => {
        if (!hydrated) return true;
        if (saveTimerRef.current !== null) {
          window.clearTimeout(saveTimerRef.current);
          saveTimerRef.current = null;
        }
        if (composerRef.current) {
          const ocrOk = await composerRef.current.flushPendingOcrEdits();
          if (!ocrOk) return false;
        }
        const dirty =
          bodyRef.current !== baseNoteRef.current.body ||
          colorRef.current !== (baseNoteRef.current.color || NONE_COLOR) ||
          dayRef.current !== (baseNoteRef.current.day ?? "") ||
          pendingRef.current.length > 0;
        if (!draftRef.current && !dirty) return true;
        await flushDraft(false);
        return !flushFailedRef.current;
      })().then(
        (ok) => {
          settle(ok);
          return ok;
        },
        () => {
          settle(false);
          return false;
        },
      );
      if (detail && Array.isArray(detail.tasks)) {
        detail.tasks.push(done);
      } else {
        void task;
      }
    };
    window.addEventListener("stellajot:flush", onFlush);
    return () => window.removeEventListener("stellajot:flush", onFlush);
  }, [flushDraft, hydrated]);

  // 停笔 500ms 保存草稿；切卡/卸载时立即落盘
  useEffect(() => {
    if (!hydrated) return undefined;
    const dirty =
      body !== baseNoteRef.current.body ||
      color !== (baseNoteRef.current.color || NONE_COLOR) ||
      day !== (baseNoteRef.current.day ?? "") ||
      pendingItems.length > 0;
    if (!dirty && !draftRef.current) return undefined;
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void flushDraft(false);
    }, 500);
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [body, color, day, hydrated, pendingItems.length, flushDraft]);

  // 仅在真正卸载（切换卡片/收边）时刷盘，避免正常重渲染触发清理循环
  const flushDraftRef = useRef(flushDraft);
  flushDraftRef.current = flushDraft;
  useEffect(() => {
    return () => {
      if (insertTimerRef.current !== null) window.clearTimeout(insertTimerRef.current);
      if (!closedRef.current && !savedRef.current) {
        void flushDraftRef.current(false).finally(() => onDraftChangedRef.current?.());
      }
      compositionDeferRef.current?.end();
      compositionDeferRef.current = null;
      screenshotDeferRef.current?.end();
      screenshotDeferRef.current = null;
      const releaseFile = fileDialogReleaseRef.current;
      fileDialogReleaseRef.current = null;
      releaseFile?.();
    };
  }, []);

  const ensureDraft = useCallback(async (): Promise<Draft> => {
    const existing = draftRef.current;
    if (existing) return existing;
    const saved = await runChain(() =>
      api.saveDraft(newOperationId(), {
        ownerKey,
        body: bodyRef.current,
        contextJson: contextJson(),
        localOnly: baseNoteRef.current.localOnly,
        baseVersion: draftRef.current ? draftRef.current.version : null,
      }),
    );
    draftRef.current = saved;
    setDraft(saved);
    return saved;
  }, [contextJson, ownerKey, runChain]);

  const uploadInlineDataUrl = useCallback(
    async (dataUrl: string, name: string, replaceKey?: string) => {
      uploadingRef.current++;
      const tempKey = replaceKey ?? `inline-pending-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      if (replaceKey) {
        setPendingItems((previous) =>
          previous.map((item) =>
            item.key === replaceKey ? { ...item, status: "saving", error: undefined } : item,
          ),
        );
      } else {
        setPendingItems((previous) => [
          ...previous,
          { key: tempKey, status: "saving", dataUrl, name },
        ]);
      }
      try {
        const targetDraft = await ensureDraft();
        const attachment = await api.addAttachmentBytes(
          newOperationId(),
          { draftId: targetDraft.id },
          name,
          dataUrl,
        );
        setPendingItems((previous) =>
          previous.map((item) =>
            item.key === tempKey
              ? { ...item, key: attachment.id, status: "saved", attachment, dataUrl }
              : item,
          ),
        );
        await loadAttachments(targetDraft.id);
        setPendingItems((previous) => previous.filter((item) => item.key !== tempKey && item.key !== attachment.id));
        void api
          .runOcrJobs(4)
          .then(() => loadAttachments(targetDraft.id))
          .catch(() => undefined);
        setError(null);
      } catch (err) {
        setPendingItems((previous) =>
          previous.map((item) =>
            item.key === tempKey
              ? { ...item, status: "error", error: errorText(err) }
              : item,
          ),
        );
        setError(t(`图片保存失败，已保留本地预览与原文：${errorText(err)}`, `Failed to save image. Local preview and original text are kept: ${errorText(err)}`));
      } finally {
        uploadingRef.current--;
      }
    },
    [ensureDraft, loadAttachments],
  );

  const uploadFiles = useCallback(
    async (files: File[]) => {
      uploadingRef.current++;
      try {
        for (const file of files) {
          if (!file.type.startsWith("image/") && !/\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name)) {
            continue;
          }
          let dataUrl: string;
          try {
            dataUrl = await readFileAsDataUrl(file);
          } catch {
            continue;
          }
          await uploadInlineDataUrl(dataUrl, clipboardImageName(file));
        }
      } finally {
        uploadingRef.current--;
      }
    },
    [uploadInlineDataUrl],
  );

  const startScreenshot = useCallback(async () => {
    if (busyImage) return;
    setBusyImage(true);
    screenshotActiveRef.current = true;
    setDateOpen(false);
    screenshotDeferRef.current?.end();
    const screenshotDefer = beginDockDefer("screenshot");
    screenshotDeferRef.current = screenshotDefer;
    try {
      const capsNow = getPlatformCapabilities();
      if (!capsNow.supportsScreenCapture && capsNow.supportsCameraCapture) {
        const photo = await nativeMobile.capturePhoto({ isPrivate: false });
        if (photo?.base64Data) {
          await uploadInlineDataUrl(
            photo.base64Data,
            photo.fileName ||
              `photo-${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}.jpg`,
          );
        }
        return;
      }
      const dataUrl = await api.captureRegion();
      if (dataUrl) {
        await uploadInlineDataUrl(
          dataUrl,
          `screenshot-${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}.png`,
        );
      }
    } catch (err) {
      setError(t(`截图失败：${errorText(err)}`, `Screenshot failed: ${errorText(err)}`));
    } finally {
      screenshotActiveRef.current = false;
      setBusyImage(false);
      screenshotDefer.end();
      if (screenshotDeferRef.current === screenshotDefer) screenshotDeferRef.current = null;
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }, [busyImage, uploadInlineDataUrl]);

  const insertTextAtCursor = useCallback((insertion: string) => {
    const current = bodyRef.current;
    const max = current.length;
    const cursor = lastCursorRef.current;
    const start = Math.max(0, Math.min(cursor.start, max));
    const end = Math.max(start, Math.min(cursor.end, max));
    const next = current.slice(0, start) + insertion + current.slice(end);
    setInsertUndo({
      before: current,
      after: next,
      caretBefore: start,
      caretAfter: start + insertion.length,
    });
    if (insertTimerRef.current !== null) window.clearTimeout(insertTimerRef.current);
    insertTimerRef.current = window.setTimeout(() => {
      insertTimerRef.current = null;
      setInsertUndo(null);
    }, 5000);
    bodyRef.current = next;
    setBody(next);
    lastCursorRef.current = { start: start + insertion.length, end: start + insertion.length };
    requestAnimationFrame(() => {
      const element = textareaRef.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(start + insertion.length, start + insertion.length);
    });
  }, []);

  const undoInsert = () => {
    if (!insertUndo) return;
    if (bodyRef.current !== insertUndo.after) {
      setError(t("正文已变化，无法撤销本次插入", "The body has changed; this insertion can no longer be undone."));
      return;
    }
    bodyRef.current = insertUndo.before;
    setBody(insertUndo.before);
    const caret = insertUndo.caretBefore;
    lastCursorRef.current = { start: caret, end: caret };
    setInsertUndo(null);
    if (insertTimerRef.current !== null) {
      window.clearTimeout(insertTimerRef.current);
      insertTimerRef.current = null;
    }
    requestAnimationFrame(() => {
      const element = textareaRef.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(caret, caret);
    });
  };

  useEffect(() => {
    if (typeof api.listTags !== "function") return;
    api
      .listTags()
      .then((list) => {
        if (Array.isArray(list)) setAllTags(list);
      })
      .catch(() => undefined);
  }, []);

  const rememberCursor = (element: HTMLTextAreaElement) => {
    const start = element.selectionStart ?? 0;
    const end = element.selectionEnd ?? 0;
    lastCursorRef.current = { start, end };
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
      const nextTags = normalizeTags([...tagsRef.current, tag]);
      tagsRef.current = nextTags;
      setTags(nextTags);
      setActiveTagQuery(null);
      editRevisionRef.current += 1;
      bodyRef.current = nextText;
      setBody(nextText);
      lastCursorRef.current = { start: nextCaret, end: nextCaret };
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.selectionStart = nextCaret;
        el.selectionEnd = nextCaret;
        syncTextareaHeight();
      });
    },
    [activeTagQuery, syncTextareaHeight],
  );

  const commit = async () => {
    if (saving || savingRef.current) return;
    if (uploadingRef.current > 0) {
      setError(t("请等待图片保存完成，或重试未保存的图片", "Wait for images to finish saving, or retry unsaved images."));
      return;
    }
    if (composerRef.current) {
      const ocrOk = await composerRef.current.flushPendingOcrEdits();
      if (!ocrOk) {
        setError(t("OCR 校对文字保存失败，已保留本地修改，请重试", "Failed to save OCR proofread text. Local edits are kept; please try again."));
        return;
      }
    }
    savingRef.current = true;
    setSaving(true);
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    try {
      await chainRef.current.catch(() => undefined);
      let currentDraft = draftRef.current;
      const baseTags = normalizeTags(baseNoteRef.current.tags ?? []);
      const nextTags = normalizeTags(tagsRef.current);
      const tagsChanged =
        baseTags.length !== nextTags.length ||
        baseTags.some((t, idx) => t !== nextTags[idx]);
      const dirty =
        bodyRef.current !== baseNoteRef.current.body ||
        colorRef.current !== (baseNoteRef.current.color || NONE_COLOR) ||
        dayRef.current !== (baseNoteRef.current.day ?? "") ||
        tagsChanged;
      if (!currentDraft && !dirty) {
        savedRef.current = true;
        onClose();
        return;
      }
      if (!currentDraft && !tagsChanged) {
        currentDraft = await flushDraft(true);
      } else if (currentDraft) {
        currentDraft = await flushDraft(false);
      }
      if (!currentDraft && !tagsChanged) {
        savedRef.current = true;
        onClose();
        return;
      }
      const patch: NotePatch = {
        body: bodyRef.current,
        color: colorRef.current || NONE_COLOR,
      };
      if (dayRef.current) patch.day = dayRef.current;
      if (tagsChanged) patch.tags = nextTags;
      const opId = newOperationId();
      if (!currentDraft) {
        const updated = await api.updateNote(
          opId,
          baseNoteRef.current.id,
          baseNoteRef.current.version,
          patch,
        );
        savedRef.current = true;
        clearEmergencyDraft(ownerKey);
        onSaved(updated, opId);
        return;
      }
      const updated = await api.commitDraftToNoteUpdate(
        opId,
        currentDraft.id,
        currentDraft.version,
        baseNoteRef.current.id,
        baseNoteRef.current.version,
        patch,
      );
      savedRef.current = true;
      draftRef.current = null;
      flushFailedRef.current = false;
      clearEmergencyDraft(ownerKey);
      setDraft(null);
      setConflict(null);
      onDraftChangedRef.current?.();
      onDraftStatusChangeRef.current?.(true);
      onSaved(updated, opId);
    } catch (err) {
      if (isIpcCode(err, "VERSION_CONFLICT")) {
        try {
          const latest = await api.getNote(baseNoteRef.current.id);
          setConflict({ latest, kind: "conflict" });
        } catch (fetchErr) {
          setError(t(`保存冲突，且读取最新版本失败：${errorText(fetchErr)}`, `Save conflict, and loading the latest version failed: ${errorText(fetchErr)}`));
        }
      } else if (isIpcCode(err, "NOT_FOUND")) {
        setConflict({
          latest: { ...baseNoteRef.current, deletedAt: Date.now(), version: baseNoteRef.current.version + 1 },
          kind: "missing",
        });
      } else {
        setError(t(`保存失败，原文与图片已保留：${errorText(err)}`, `Save failed. Original text and images are kept: ${errorText(err)}`));
      }
    } finally {
      setSaving(false);
      savingRef.current = false;
    }
  };

  const keepMineOverwrite = async () => {
    if (!conflict || saving) return;
    setSaving(true);
    try {
      let currentDraft = draftRef.current;
      if (!currentDraft) currentDraft = await flushDraft(true);
      if (!currentDraft) return;
      const latest = await api.getNote(baseNoteRef.current.id);
      const opId = newOperationId();
      const updated = await api.commitDraftToNoteUpdate(
        opId,
        currentDraft.id,
        currentDraft.version,
        baseNoteRef.current.id,
        latest.version,
        {
          body: bodyRef.current,
          color: colorRef.current || NONE_COLOR,
          ...(dayRef.current ? { day: dayRef.current } : {}),
        },
      );
      savedRef.current = true;
      draftRef.current = null;
      setDraft(null);
      setConflict(null);
      onSaved(updated, opId, { overwrite: true });
    } catch (err) {
      setError(t(`保留我的修改失败：${errorText(err)}`, `Failed to keep my changes: ${errorText(err)}`));
    } finally {
      setSaving(false);
    }
  };

  const adoptLatest = async () => {
    if (!conflict) return;
    try {
      let latest = conflict.latest;
      if (conflict.kind === "conflict") {
        latest = await api.getNote(baseNoteRef.current.id);
      }
      const current = draftRef.current;
      if (current) {
        await api.deleteDraft(newOperationId(), current.id, current.version).catch(() => undefined);
      }
      draftRef.current = null;
      setDraft(null);
      baseNoteRef.current = latest;
      bodyRef.current = latest.body;
      setBody(latest.body);
      colorRef.current = latest.color || NONE_COLOR;
      setColor(latest.color || NONE_COLOR);
      dayRef.current = latest.day ?? "";
      setDay(latest.day ?? "");
      setConflict(null);
      setPendingItems([]);
      await loadAttachments(null);
      await onChanged();
      savedRef.current = true;
      onClose();
    } catch (err) {
      setError(t(`读取最新版本失败：${errorText(err)}`, `Failed to load the latest version: ${errorText(err)}`));
    }
  };

  const saveAsNew = async () => {
    if (saving) return;
    if (composerRef.current) {
      const ocrOk = await composerRef.current.flushPendingOcrEdits();
      if (!ocrOk) {
        setError(t("OCR 校对文字保存失败，已保留本地修改，请重试", "Failed to save OCR proofread text. Local edits are kept; please try again."));
        return;
      }
    }
    setSaving(true);
    try {
      let currentDraft = draftRef.current;
      if (!currentDraft) currentDraft = await flushDraft(true);
      const bodyNow = bodyRef.current;
      const colorNow = colorRef.current || NONE_COLOR;
      const dayNow = dayRef.current || baseNoteRef.current.day || null;
      const opId = newOperationId();
      let created: Note;
      if (currentDraft) {
        created = await api.commitDraftToNote(opId, currentDraft.id, currentDraft.version, {
          title: "",
          body: bodyNow,
          day: dayNow,
          color: colorNow,
          localOnly: baseNoteRef.current.localOnly,
          searchable: baseNoteRef.current.searchable,
        } satisfies CreateNoteInput);
      } else {
        created = await api.createNote(opId, {
          title: "",
          body: bodyNow,
          day: dayNow,
          color: colorNow,
          localOnly: baseNoteRef.current.localOnly,
          searchable: baseNoteRef.current.searchable,
        });
      }
      savedRef.current = true;
      draftRef.current = null;
      setDraft(null);
      setConflict(null);
      onSaved(created, opId, { overwrite: false });
    } catch (err) {
      setError(t(`另存为新便签失败，原文与图片已保留：${errorText(err)}`, `Failed to save as new sticky. Original text and images are kept: ${errorText(err)}`));
    } finally {
      setSaving(false);
    }
  };

  const discardAndClose = async () => {
    if (saving) return;
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    await chainRef.current.catch(() => undefined);
    const current = draftRef.current;
    try {
      if (current) {
        await api.deleteDraft(newOperationId(), current.id, current.version);
      }
    } catch (err) {
      setError(t(`放弃修改失败：${errorText(err)}`, `Failed to discard changes: ${errorText(err)}`));
      return;
    }
    draftRef.current = null;
    setDraft(null);
    closedRef.current = true;
    clearEmergencyDraft(ownerKey);
    onDraftChanged?.();
    onClose();
  };

  const collapseKeepingDraft = async () => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (composerRef.current) {
      const ocrOk = await composerRef.current.flushPendingOcrEdits();
      if (!ocrOk) {
        setError(t("OCR 校对文字保存失败，已保留本地修改，暂不收起", "Failed to save OCR proofread text. Local edits are kept; staying open."));
        return;
      }
    }
    await flushDraft(false).catch(() => undefined);
    // 落草稿失败时留在原位并显示错误，输入与暂存均保留，不收起。
    if (flushFailedRef.current && !draftRef.current) return;
    onClose();
  };

  // 点窗口外（失去焦点）先保留草稿再回到阅读态；截图/文件选择器等内部交互不误收。
  useEffect(() => {
    const onWindowBlur = () => {
      if (screenshotActiveRef.current || filePickerActiveRef.current) return;
      if (closedRef.current || savedRef.current || saving || conflict || busyImage) return;
      void collapseKeepingDraft();
    };
    window.addEventListener("blur", onWindowBlur);
    return () => window.removeEventListener("blur", onWindowBlur);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saving, conflict, busyImage]);

  const handleDeleteNote = async () => {
    const current = draftRef.current;
    if (current) {
      await api.deleteDraft(newOperationId(), current.id, current.version).catch(() => undefined);
    }
    const opId = newOperationId();
    try {
      await api.deleteNote(opId, baseNoteRef.current.id, baseNoteRef.current.version);
      closedRef.current = true;
      savedRef.current = true;
      draftRef.current = null;
      onDeleteUndo?.(opId);
      onClose();
    } catch (err) {
      if (isIpcCode(err, "VERSION_CONFLICT") || isIpcCode(err, "NOT_FOUND")) {
        try {
          const latest = await api.getNote(baseNoteRef.current.id);
          setConflict({ latest, kind: "conflict" });
        } catch {
          setConflict({
            latest: { ...baseNoteRef.current, deletedAt: Date.now() },
            kind: "missing",
          });
        }
      } else {
        setError(t(`删除失败：${errorText(err)}`, `Delete failed: ${errorText(err)}`));
      }
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const native = event.nativeEvent;
    // 输入法组词/选字上屏与兼容键值 229 期间不提交、不收起。
    if (composingRef.current || native.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (activeTagQuery) {
        setActiveTagQuery(null);
        return;
      }
      if (dateOpen) {
        setDateOpen(false);
        return;
      }
      void collapseKeepingDraft();
      return;
    }
    if (event.key === " " && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const target = event.currentTarget;
      const caret = target.selectionStart ?? bodyRef.current.length;
      if (caret === (target.selectionEnd ?? caret)) {
        const absorbed = absorbTrailingTagToken(bodyRef.current, caret);
        if (absorbed) {
          event.preventDefault();
          editRevisionRef.current += 1;
          bodyRef.current = absorbed.nextText;
          setBody(absorbed.nextText);
          setActiveTagQuery(null);
          const nextTags = normalizeTags([...tagsRef.current, absorbed.tag]);
          tagsRef.current = nextTags;
          setTags(nextTags);
          lastCursorRef.current = { start: absorbed.nextCaret, end: absorbed.nextCaret };
          requestAnimationFrame(() => {
            const el = textareaRef.current;
            if (!el) return;
            el.selectionStart = absorbed.nextCaret;
            el.selectionEnd = absorbed.nextCaret;
            syncTextareaHeight();
          });
          return;
        }
      }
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
      const isChecklist = parseChecklistLine(currentLine) !== null;
      if (!isChecklist) {
        // 普通文本行的 Shift+Enter 交由浏览器原生换行，保留原生撤销栈
        return;
      }
      event.preventDefault();
      const { nextValue, caret } = insertSmartNewline(target, bodyRef.current);
      editRevisionRef.current += 1;
      bodyRef.current = nextValue;
      setBody(nextValue);
      setActiveTagQuery(null);
      lastCursorRef.current = { start: caret, end: caret };
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.selectionStart = caret;
        el.selectionEnd = caret;
        syncTextareaHeight();
      });
      return;
    }
    if (isPlainEnterSubmitKey(event) || isCtrlEnterSubmitKey(event)) {
      event.preventDefault();
      if (event.repeat || saving) return;
      setActiveTagQuery(null);
      void commit();
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    const files = extractImageFiles(event.clipboardData);
    if (files.length > 0) {
      event.preventDefault();
      event.stopPropagation();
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

  const items: ComposerAttachmentItem[] = useMemo(() => {
    const existing = existingAttachments.map((attachment) => ({
      key: attachment.id,
      status: "saved" as const,
      name: attachment.relPath,
      attachment,
    }));
    const fromDraft = draftAttachments.map((attachment) => ({
      key: attachment.id,
      status: "saved" as const,
      name: attachment.relPath,
      attachment,
    }));
    const pendingKeys = new Set(pendingItems.filter((item) => item.status !== "saved").map((item) => item.key));
    return [...existing, ...fromDraft, ...pendingItems.filter((item) => !pendingKeys.has(item.key) || item.status !== "saved")].filter(
      (item, index, list) => list.findIndex((entry) => entry.key === item.key) === index,
    );
  }, [existingAttachments, draftAttachments, pendingItems]);

  const refreshAfterAttachmentChange = useCallback(async () => {
    await loadAttachments(draftRef.current?.id ?? null);
    setPendingItems((previous) => previous.filter((item) => item.status === "saving" || item.status === "error"));
  }, [loadAttachments]);

  const voice = useVoiceRecorder({
    voiceEnabled,
    isPrivate: false,
    disabled: saving || !hydrated,
    resolveOwner: async () => {
      const currentDraft = await ensureDraft();
      return { draftId: currentDraft.id };
    },
    onTranscript: (transcript) => {
      insertTextAtCursor(transcript);
    },
    onAttachmentSaved: async () => {
      await loadAttachments(draftRef.current?.id ?? null);
    },
    onError: (message) => {
      setError(message);
    },
  });

  const removeExistingLocal = useCallback((item: ComposerAttachmentItem) => {
    setPendingItems((previous) => previous.filter((entry) => entry.key !== item.key));
  }, []);

  const restoreExistingLocal = useCallback((item: ComposerAttachmentItem, index: number) => {
    if (!item.dataUrl) return;
    setPendingItems((previous) => {
      if (previous.some((entry) => entry.key === item.key)) return previous;
      const next = [...previous];
      const clamped = Math.max(0, Math.min(index, next.length));
      next.splice(clamped, 0, {
        key: item.key,
        name: item.name,
        dataUrl: item.dataUrl!,
        status: item.status === "error" ? "error" : "saving",
        error: item.error,
      });
      return next;
    });
  }, []);

  const retryPending = useCallback(
    (item: ComposerAttachmentItem) => {
      const pending = pendingRef.current.find((entry) => entry.key === item.key);
      if (pending?.dataUrl) void uploadInlineDataUrl(pending.dataUrl, pending.name, pending.key);
    },
    [uploadInlineDataUrl],
  );

  useEffect(() => {
    if (!suspended) return;
    setDateOpen(false);
    composingRef.current = false;
    compositionDeferRef.current?.end();
    compositionDeferRef.current = null;
  }, [suspended]);

  const hasAttachments = items.length > 0;

  // 焦点在日期面板时，Esc 先收起弹层并返回正文，不退出编辑。
  useEffect(() => {
    if (!dateOpen) return undefined;
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setDateOpen(false);
      textareaRef.current?.focus();
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [dateOpen]);

  return (
    <div
      className="inline-editor"
      onPaste={handlePaste}
      onDrop={handleDrop}
      onDragOver={(event) => {
        if (Array.from(event.dataTransfer?.types ?? []).includes("Files")) event.preventDefault();
      }}
      onClick={(event) => event.stopPropagation()}
    >
      {conflict ? (
        <div className="conflict-banner" role="alert">
          {conflict.kind === "missing" ? (
            <>
              <strong>{t("便签已在其他窗口删除", "This sticky was deleted in another window")}</strong>
              <p>{t("当前编辑内容仍保留在草稿中，可另存为新便签或保留草稿。", "Your edits are still kept in a draft. Save them as a new sticky or keep the draft.")}</p>
              <div className="conflict-actions">
                <button type="button" className="btn tiny primary" disabled={saving} onClick={() => void saveAsNew()}>
                  {t("另存为新便签", "Save as new sticky")}
                </button>
                <button type="button" className="btn tiny" onClick={() => void collapseKeepingDraft()}>
                  {t("保留草稿", "Keep draft")}
                </button>
                <button type="button" className="btn tiny danger" onClick={() => void discardAndClose()}>
                  {t("丢弃修改", "Discard changes")}
                </button>
              </div>
            </>
          ) : (
            <>
              <strong>
                {t(
                  `版本冲突：这条便签已在其他窗口更新（最新 v${conflict.latest.version}）`,
                  `Version conflict: this sticky was updated in another window (latest v${conflict.latest.version})`,
                )}
              </strong>
              <p>{t("你的修改仍保留在编辑草稿中，两份内容都在，请选择处理方式。", "Your edits are still kept in the draft, so both versions are safe. Choose how to proceed.")}</p>
              <div className="conflict-actions">
                <button type="button" className="btn tiny primary" disabled={saving} onClick={() => void keepMineOverwrite()}>
                  {t("保留我的修改", "Keep my changes")}
                </button>
                <button type="button" className="btn tiny" onClick={() => void adoptLatest()}>
                  {t("采用最新版本", "Use latest version")}
                </button>
                <button type="button" className="btn tiny" disabled={saving} onClick={() => void saveAsNew()}>
                  {t("另存为新便签", "Save as new sticky")}
                </button>
              </div>
            </>
          )}
        </div>
      ) : null}

      <textarea
        ref={textareaRef}
        className="inline-editor-body"
        aria-label={t("编辑便签正文", "Edit sticky text")}
        rows={Math.min(12, Math.max(1, body.split("\n").length))}
        value={body}
        disabled={saving || !hydrated}
        placeholder={t("写点什么…", "Write something…")}
        onChange={(event) => {
          const rawValue = event.target.value;
          const rawCaret = event.target.selectionStart ?? rawValue.length;
          const native = event.nativeEvent as InputEvent;
          const composing = composingRef.current || Boolean(native?.isComposing);
          const shorthand = !composing
            ? autoConvertChecklistShorthand(bodyRef.current, rawValue, rawCaret)
            : null;
          const value = shorthand ? shorthand.nextValue : rawValue;
          const nextCaret = shorthand ? shorthand.caret : rawCaret;
          editRevisionRef.current += 1;
          bodyRef.current = value;
          setBody(value);
          setInsertUndo(null);
          const nextEnd = shorthand ? nextCaret : (event.target.selectionEnd ?? value.length);
          lastCursorRef.current = {
            start: nextCaret,
            end: nextEnd,
          };
          if (!composing && nextCaret === nextEnd) {
            setActiveTagQuery(detectActiveTagQuery(value, nextCaret));
          } else {
            setActiveTagQuery(null);
          }
          if (shorthand) {
            requestAnimationFrame(() => {
              const el = textareaRef.current;
              if (!el) return;
              el.selectionStart = nextCaret;
              el.selectionEnd = nextCaret;
              syncTextareaHeight();
            });
          } else {
            syncTextareaHeight();
          }
        }}
        onKeyDown={handleKeyDown}
        onKeyUp={(event) => rememberCursor(event.currentTarget)}
        onClick={(event) => rememberCursor(event.currentTarget)}
        onSelect={(event) => rememberCursor(event.currentTarget)}
        onCompositionStart={() => {
          composingRef.current = true;
          setActiveTagQuery(null);
          if (!compositionDeferRef.current) {
            compositionDeferRef.current = beginDockDefer("composing");
          }
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
          compositionDeferRef.current?.end();
          compositionDeferRef.current = null;
        }}
        onBlur={() => {
          composingRef.current = false;
          setActiveTagQuery(null);
          compositionDeferRef.current?.end();
          compositionDeferRef.current = null;
          void flushDraft(false);
        }}
      />

      <InlineTagSuggest
        query={activeTagQuery}
        allTags={allTags}
        existingTags={tags}
        onSelect={applyTagSuggestion}
      />

      <TagBar
        tags={tags}
        suggestions={allTags}
        editable={!saving}
        compact
        onChange={(next) => {
          tagsRef.current = next;
          setTags(next);
        }}
      />

      <div
        ref={toolsRef}
        className={`inline-editor-tools density-${density}`}
        role="toolbar"
        aria-label={t("编辑工具", "Editing tools")}
      >
        <button
          type="button"
          className="tool danger delete-btn"
          aria-label={t("删除便签", "Delete sticky")}
          title={t("删除便签（移入回收站）", "Delete sticky (move to trash)")}
          disabled={saving}
          onClick={() => void handleDeleteNote()}
        >
          <Icon name="bin" />
          {density === "wide" ? <span>{t("删除", "Delete")}</span> : null}
        </button>
        <span className="inline-tools-sep" aria-hidden="true" />
        <ColorPicker
          color={color}
          colors={colors}
          display={colorDisplay}
          disabled={saving}
          onChange={(next) => {
            setColor(next);
            requestAnimationFrame(() => textareaRef.current?.focus());
          }}
        />
        <div className="shot-split">
          <button
            type="button"
            className="tool shot-main"
            aria-label={getPlatformCapabilities().platform === "harmonyos-mobile" ? t("拍照", "Take photo") : t("截图", "Screenshot")}
            title={getPlatformCapabilities().platform === "harmonyos-mobile" ? t("拍照（相机内可选本地图片）", "Take photo (choose a local image in camera)") : t("截图", "Screenshot")}
            disabled={saving || busyImage || !hydrated}
            onClick={() => void startScreenshot()}
          >
            <IconScan />
            {density === "wide" ? (
              <span className="tool-label">
                {getPlatformCapabilities().platform === "harmonyos-mobile" ? t("拍照", "Take photo") : t("截图", "Screenshot")}
              </span>
            ) : null}
          </button>
          {getPlatformCapabilities().platform !== "harmonyos-mobile" ? (
            <button
              type="button"
              className="tool shot-caret"
              aria-label={t("选择本地图片", "Choose local image")}
              title={t("选择本地图片", "Choose local image")}
              disabled={saving || busyImage || !hydrated}
              onClick={() => {
                setDateOpen(false);
                filePickerActiveRef.current = true;
                releaseFileDialogDefer();
                const fileDefer = beginDockDefer("file_dialog");
                const release = () => {
                  fileDefer.end();
                  filePickerActiveRef.current = false;
                  window.removeEventListener("focus", onWindowFocus);
                  if (fileDialogReleaseRef.current === release) fileDialogReleaseRef.current = null;
                };
                const onWindowFocus = () => release();
                fileDialogReleaseRef.current = release;
                window.addEventListener("focus", onWindowFocus, { once: true });
                fileInputRef.current?.click();
              }}
            >
              ▾
            </button>
          ) : null}
        </div>
        {voiceEnabled ? (
          <VoiceSplitButton
            voice={voice}
            disabled={saving || !hydrated}
            showLabel={density === "wide"}
          />
        ) : null}
        <button
          type="button"
          className="tool checklist-btn"
          aria-label={t("切换清单", "Toggle checklist")}
          title={t("切换当前行或选中行为清单（也可行首输入 [] + 空格）", "Toggle current line or selection as checklist (or type [] + space at line start)")}
          disabled={saving || !hydrated}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            setDateOpen(false);
            const ta = textareaRef.current;
            const selStart = ta?.selectionStart ?? lastCursorRef.current.start;
            const selEnd = ta?.selectionEnd ?? lastCursorRef.current.end;
            const { nextText, nextStart, nextEnd } = toggleSelectionChecklist(
              bodyRef.current,
              selStart,
              selEnd,
            );
            if (nextText !== bodyRef.current) {
              editRevisionRef.current += 1;
              bodyRef.current = nextText;
              setBody(nextText);
              lastCursorRef.current = { start: nextStart, end: nextEnd };
            }
            requestAnimationFrame(() => {
              const el = textareaRef.current;
              if (!el) return;
              el.focus();
              el.setSelectionRange(nextStart, nextEnd);
              syncTextareaHeight();
            });
          }}
        >
          <Icon name="checklist" />
          {density === "wide" ? <span className="tool-label">{t("清单", "Checklist")}</span> : null}
        </button>
        <div className="inline-pop-wrap">
          <button
            type="button"
            className="tool day-btn"
            aria-label={t("归属日期", "Assigned date")}
            title={t(`归属日期 ${day || "未定"}`, `Assigned date ${day || "Unset"}`)}
            aria-expanded={dateOpen}
            disabled={saving}
            onClick={() => setDateOpen((open) => !open)}
          >
            {density === "wide" ? (
              <span className="day-label">{day ? relativeDayLabel(day, todayIso()) : t("未定日期", "No date")}</span>
            ) : (
              <IconCalendar />
            )}
          </button>
        </div>
        <span className="tools-spacer" aria-hidden="true" />
        <button
          type="button"
          className="tool handoff-btn"
          aria-label={t("在大窗继续编辑", "Continue editing in large window")}
          title={t("在独立大窗继续编辑", "Continue editing in a separate large window")}
          disabled={saving || handingOff || !hydrated || uploadingRef.current > 0}
          onClick={() => void handoffToWindow()}
        >
          {density === "wide" ? <span>{t("大窗", "Large")}</span> : <span aria-hidden="true">↗</span>}
        </button>
        <button
          type="button"
          className="tool primary save-btn"
          aria-label={t("保存", "Save")}
          title={bodyKeyHint()}
          disabled={saving || !hydrated || uploadingRef.current > 0}
          onClick={() => void commit()}
        >
          <Icon name="enter" />
        </button>
        <input
          ref={fileInputRef}
          type="file"
          className="visually-hidden"
          aria-label={t("上传本地图片", "Upload local image")}
          accept="image/png,image/jpeg,image/webp,image/gif,image/bmp"
          onChange={(event) => {
            releaseFileDialogDefer();
            const files = Array.from(event.target.files ?? []);
            event.target.value = "";
            if (files.length > 0) void uploadFiles(files);
          }}
        />
        {baseNoteRef.current.localOnly ? <span className="local-only-flag">{t("仅本地 · 未加密", "Local only · Unencrypted")}</span> : null}
      </div>

      {dateOpen ? (
        <div className="popover-row date-panel" role="dialog" aria-label={t("选择归属日期", "Choose assigned date")}>
          <input
            type="date"
            aria-label={t("归属日期选择", "Assigned date picker")}
            value={day}
            onChange={(event) => {
              setDay(event.target.value);
              setDateOpen(false);
            }}
          />
        </div>
      ) : null}

      <VoiceRecBar voice={voice} />

      <ComposerAttachments
        ref={composerRef}
        items={items}
        contextKey={`inline:${note.id}`}
        ocrMaxHeight={320}
        ocrEnabled={ocrEnabled}
        voiceEnabled={voiceEnabled}
        label={t("便签图片附件", "Sticky image attachments")}
        onChanged={refreshAfterAttachmentChange}
        onInsertText={insertTextAtCursor}
        onRetrySave={retryPending}
        onRemoveLocal={removeExistingLocal}
        onRestoreLocal={restoreExistingLocal}
        onAttachmentDeleted={async (attachment) => {
          if (attachment.noteId === baseNoteRef.current.id) {
            setExistingAttachments((previous) => previous.filter((item) => item.id !== attachment.id));
          } else {
            setDraftAttachments((previous) => previous.filter((item) => item.id !== attachment.id));
          }
        }}
      />

      {insertUndo ? (
        <div className="insert-feedback" role="status">
          <span>{t("已插入识别文字", "Recognized text inserted")}</span>
          <button type="button" className="link-btn" onClick={undoInsert}>
            {t("撤销插入", "Undo insert")}
          </button>
        </div>
      ) : null}

      {error ? (
        <div className="inline-error" role="alert">
          {error}
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              setError(null);
              void commit();
            }}
          >
            {t("重试保存", "Retry save")}
          </button>
        </div>
      ) : null}

      {hasAttachments ? (
        <span className="visually-hidden">{t("图片仅在本机识别，结果可校对后插入", "Images are recognized only on this device; results can be proofread before inserting")}</span>
      ) : null}
    </div>
  );
}

export default InlineNoteEditor;
