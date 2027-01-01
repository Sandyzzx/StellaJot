import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type MutableRefObject,
} from "react";
import { api, events } from "../ipc/client";
import {
  newOperationId,
  type PrivateAttachmentInfo,
  type PrivateNote,
  type VaultStatus,
} from "../ipc/types";
import { getPlatformCapabilities, nativeMobile } from "../platform/bridge";
import { VaultThumbnail } from "./VaultThumbnail";
import { copyText } from "../lib/clipboard";
import {
  insertNewlineAtSelection,
  isCtrlEnterSubmitKey,
  isPlainEnterSubmitKey,
  isShiftNewlineKey,
} from "../lib/editorKeys";
import { errorText, extractImageFiles } from "../lib/errors";
import { formatDateTime, formatStamp } from "../lib/format";
import { DEFAULT_COLORS, resolveColorDef, type ColorDef, type ColorDisplayMode } from "../lib/colors";
import {
  autoConvertChecklistShorthand,
  checklistStats,
  insertSmartNewline,
  parseChecklistLine,
  toggleChecklistLine,
  toggleSelectionChecklist,
} from "../lib/checklist";
import { beginDockDefer } from "../lib/dock";
import { ColorPicker } from "./ColorPicker";
import { LongNoteBody } from "./LongNoteBody";
import { Icon } from "./Tools";
import { t } from "../lib/i18n";

export interface PrivateVaultPanelProps {
  /** 是否可见 / 挂载生效。切离私密区时直接卸载或置 false。 */
  active?: boolean;
  /** 打开后的默认子视图："compose"（从锁图标新建）或 "list"（从侧栏「私密」进入）。 */
  initialView?: "compose" | "list";
  /** 普通输入框当前是否已有未提交内容：轻提示「原草稿仍在普通区」。 */
  hasOrdinaryDraft?: boolean;
  /** 供主面板在主动切页前调用，确保未落盘的加密草稿先完成暂存。 */
  flushRef?: MutableRefObject<(() => Promise<boolean>) | null>;
  /** 通知主面板是否处于已解锁态（如用于同步顶部状态或焦点）。 */
  onLockStateChange?: (unlocked: boolean) => void;
  /** 是否隐藏内建头部「锁定」按钮（弹窗 wrapper 自带头部时使用）。 */
  hideHeaderLock?: boolean;
  /** 复用主页用户色板（相同稳定 ID、顺序与标签名，不跨区共享数据）。 */
  colors?: ColorDef[];
  colorDisplay?: ColorDisplayMode;
  /** 离线语音引擎是否已安装并启用；关闭时隐藏私密语音输入入口。 */
  voiceEnabled?: boolean;
}

export interface PrivateVaultModalProps {
  open: boolean;
  initialView?: "compose" | "list";
  fromQuickBar?: boolean;
  hasOrdinaryDraft?: boolean;
  onClose: () => void;
}

type InnerView = "main" | "trash" | "manage";
type ResetStep = 0 | 1 | 2;

const PRIVATE_DRAFT_KEY = "private:compose";
const PRIVATE_EDIT_PREFIX = "private:edit:";

function VaultLockIcon({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4" y="11" width="16" height="10" rx="2.5" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </svg>
  );
}

function VaultMicIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="9" y="2.5" width="6" height="11" rx="3" />
      <path d="M5 10.5a7 7 0 0 0 14 0" />
      <path d="M12 17.5V21" />
      <path d="M8.5 21h7" />
    </svg>
  );
}

function formatVaultVoiceTimer(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

function syncAutoHeight(el: HTMLTextAreaElement | null, minH = 36, maxH = 240) {
  if (!el) return;
  el.style.height = "auto";
  const measured = el.scrollHeight || minH;
  const next = Math.min(maxH, Math.max(minH, measured + 2));
  el.style.height = `${next}px`;
  el.style.overflowY = measured > maxH ? "auto" : "hidden";
}

function VaultTrashIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 7h16" />
      <path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
      <path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12" />
    </svg>
  );
}

function VaultGearIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </svg>
  );
}
function editDraftKey(noteId: string): string {
  return `${PRIVATE_EDIT_PREFIX}${noteId}`;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error(t("读取图片失败", "Failed to read image")));
    };
    reader.onerror = () => reject(new Error(t("读取图片失败", "Failed to read image")));
    reader.readAsDataURL(file);
  });
}

export function PrivateVaultPanel({
  active = true,
  initialView = "list",
  hasOrdinaryDraft = false,
  flushRef,
  onLockStateChange,
  hideHeaderLock = false,
  colors = DEFAULT_COLORS,
  colorDisplay = "dot",
  voiceEnabled = true,
}: PrivateVaultPanelProps) {
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [innerView, setInnerView] = useState<InnerView>("main");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 初始化与解锁状态
  const [passphrase, setPassphrase] = useState("");
  const [confirmPass, setConfirmPass] = useState("");
  const [useRecovery, setUseRecovery] = useState(false);
  const [recoveryToConfirm, setRecoveryToConfirm] = useState<string | null>(null);

  // 已解锁后的内存状态（锁定或离区时必须全部清空，v0.2.1 §1.2）
  const [notes, setNotes] = useState<PrivateNote[]>([]);
  const [trashNotes, setTrashNotes] = useState<PrivateNote[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const searchQueryRef = useRef("");
  searchQueryRef.current = searchQuery;
  const [editingNote, setEditingNote] = useState<PrivateNote | null>(null);
  const [moreMenuId, setMoreMenuId] = useState<string | null>(null);

  // 私密新建草稿状态（底部/顶部独立新建区，绝不写普通草稿或 localStorage）
  const [composeBody, setComposeBody] = useState("");
  const [composeColor, setComposeColor] = useState("none");
  const [composeAttachments, setComposeAttachments] = useState<PrivateAttachmentInfo[]>([]);

  // 私密卡片原位编辑状态（复用普通便签原位编辑交互，独立于新建区）
  const [editBody, setEditBody] = useState("");
  const [editColor, setEditColor] = useState("none");
  const [editAttachments, setEditAttachments] = useState<PrivateAttachmentInfo[]>([]);
  const [editDirty, setEditDirty] = useState(false);

  const [thumbnailVersions, setThumbnailVersions] = useState<Record<string, number>>({});
  const [submitting, setSubmitting] = useState(false);
  const [draftDirty, setDraftDirty] = useState(false);
  const [busyScreenshot, setBusyScreenshot] = useState(false);
  const caps = getPlatformCapabilities();
  const [voiceRecording, setVoiceRecording] = useState(false);
  const [voicePaused, setVoicePaused] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [voiceElapsedMs, setVoiceElapsedMs] = useState(0);
  const [voiceLevel, setVoiceLevel] = useState(0);
  const [voiceMaxDurationMs, setVoiceMaxDurationMs] = useState(120 * 60 * 1000);
  const voiceRecordingRef = useRef(false);
  voiceRecordingRef.current = voiceRecording;
  const [dropTarget, setDropTarget] = useState<"compose" | "edit" | null>(null);

  // 更换口令
  const [changeCurrent, setChangeCurrent] = useState("");
  const [changeUseRecovery, setChangeUseRecovery] = useState(false);
  const [changeNewPass, setChangeNewPass] = useState("");
  const [changeConfirmPass, setChangeConfirmPass] = useState("");

  // 重生成恢复密钥
  const [regenPassphrase, setRegenPassphrase] = useState("");

  // 重置密钥并清空（必须两次独立确认，默认聚焦「取消」）
  const [resetStep, setResetStep] = useState<ResetStep>(0);
  const resetCancelRef = useRef<HTMLButtonElement | null>(null);

  const sessionTokenRef = useRef(0);
  const requestGenRef = useRef(0);
  const draftTimerRef = useRef<number | null>(null);
  const editDraftTimerRef = useRef<number | null>(null);
  const composeInputRef = useRef<HTMLTextAreaElement | null>(null);
  const editInputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const editFileInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const latestDraftRef = useRef({
    body: "",
    color: "none",
    dirty: false,
    editBody: "",
    editColor: "none",
    editDirty: false,
    editingNote: null as PrivateNote | null,
    unlocked: false,
  });

  latestDraftRef.current = {
    body: composeBody,
    color: composeColor,
    dirty: draftDirty,
    editBody,
    editColor,
    editDirty,
    editingNote,
    unlocked: Boolean(status?.unlocked && sessionTokenRef.current > 0),
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestGenRef.current += 1;
      sessionTokenRef.current = 0;
      if (draftTimerRef.current !== null) {
        window.clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      if (editDraftTimerRef.current !== null) {
        window.clearTimeout(editDraftTimerRef.current);
        editDraftTimerRef.current = null;
      }
    };
  }, []);

  /**
   * 立即清空所有前端明文、一次性恢复密钥、口令、复制入口、预览、搜索词、定时器与未决确认。
   * 同步递增 requestGenRef 并归零 sessionTokenRef，拒绝一切迟到异步返回。
   */
  const clearUnlockedMemoryState = useCallback(() => {
    requestGenRef.current += 1;
    sessionTokenRef.current = 0;
    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    if (editDraftTimerRef.current !== null) {
      window.clearTimeout(editDraftTimerRef.current);
      editDraftTimerRef.current = null;
    }
    setRecoveryToConfirm(null);
    setNotes([]);
    setTrashNotes([]);
    setSearchQuery("");
    setEditingNote(null);
    setMoreMenuId(null);
    setComposeBody("");
    setComposeColor("none");
    setComposeAttachments([]);
    setEditBody("");
    setEditColor("none");
    setEditAttachments([]);
    setEditDirty(false);
    setThumbnailVersions({});
    setDropTarget(null);
    setDraftDirty(false);
    setPassphrase("");
    setConfirmPass("");
    setChangeCurrent("");
    setChangeNewPass("");
    setChangeConfirmPass("");
    setRegenPassphrase("");
    setResetStep(0);
    setInnerView("main");
    if (voiceRecordingRef.current && typeof api.voiceCancelRecording === "function") {
      void api.voiceCancelRecording().catch(() => undefined);
    }
    setVoiceRecording(false);
    setVoicePaused(false);
    setVoiceElapsedMs(0);
    setVoiceLevel(0);
    setVoiceBusy(false);
  }, []);

  const flushPendingDraft = useCallback(async (): Promise<boolean> => {
    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    if (editDraftTimerRef.current !== null) {
      window.clearTimeout(editDraftTimerRef.current);
      editDraftTimerRef.current = null;
    }
    const snap = latestDraftRef.current;
    if (!snap.unlocked) return true;
    try {
      if (snap.dirty) {
        await api.vaultSaveDraft(PRIVATE_DRAFT_KEY, snap.body, snap.color, undefined);
        if (mountedRef.current) setDraftDirty(false);
      }
      if (snap.editingNote && snap.editDirty) {
        await api.vaultSaveDraft(
          editDraftKey(snap.editingNote.id),
          snap.editBody,
          snap.editColor,
          snap.editingNote.version,
        );
        if (mountedRef.current) setEditDirty(false);
      }
      return true;
    } catch (err) {
      if (mountedRef.current) {
        setError(t(`加密草稿暂存失败：${errorText(err)}，请重试或手动保存`, `Failed to cache encrypted draft: ${errorText(err)}. Please retry or save manually.`));
      }
      return false;
    }
  }, []);

  useEffect(() => {
    if (!flushRef) return;
    flushRef.current = flushPendingDraft;
    return () => {
      if (flushRef.current === flushPendingDraft) flushRef.current = null;
    };
  }, [flushRef, flushPendingDraft]);

  const loadNotes = useCallback(async (query: string, token: number, gen: number) => {
    if (token <= 0) return;
    try {
      const list = await api.vaultListNotes(query, null, false);
      if (!mountedRef.current || gen !== requestGenRef.current || token !== sessionTokenRef.current) {
        return;
      }
      setNotes(list);
    } catch (err) {
      if (!mountedRef.current || gen !== requestGenRef.current || token !== sessionTokenRef.current) {
        return;
      }
      setError(t(`读取私密便签失败：${errorText(err)}`, `Failed to load private notes: ${errorText(err)}`));
    }
  }, []);

  const loadTrash = useCallback(async (token: number, gen: number) => {
    if (token <= 0) return;
    try {
      const list = await api.vaultListNotes(null, null, true);
      if (!mountedRef.current || gen !== requestGenRef.current || token !== sessionTokenRef.current) {
        return;
      }
      setTrashNotes(list);
    } catch (err) {
      if (!mountedRef.current || gen !== requestGenRef.current || token !== sessionTokenRef.current) {
        return;
      }
      setError(t(`读取私密回收站失败：${errorText(err)}`, `Failed to load Private Trash: ${errorText(err)}`));
    }
  }, []);

  const loadComposeDraft = useCallback(async (token: number, gen: number) => {
    if (token <= 0) return;
    try {
      const draft = await api.vaultGetDraft(PRIVATE_DRAFT_KEY);
      if (!mountedRef.current || gen !== requestGenRef.current || token !== sessionTokenRef.current) {
        return;
      }
      if (draft) {
        setComposeBody(draft.body);
        setComposeColor(draft.color || "none");
        setComposeAttachments(draft.attachments ?? []);
      } else {
        setComposeBody("");
        setComposeColor("none");
        setComposeAttachments([]);
      }
      setDraftDirty(false);
    } catch {
      // 忽略首次无草稿
    }
  }, []);

  const refreshStatus = useCallback(async () => {
    const gen = requestGenRef.current;
    try {
      const next = await api.vaultStatus();
      if (!mountedRef.current || gen !== requestGenRef.current) return null;
      sessionTokenRef.current = next.unlocked ? next.sessionToken : 0;
      setStatus(next);
      onLockStateChange?.(next.unlocked);
      if (!next.unlocked) {
        clearUnlockedMemoryState();
      }
      return next;
    } catch (err) {
      if (!mountedRef.current || gen !== requestGenRef.current) return null;
      setError(t(`读取私密空间状态失败：${errorText(err)}`, `Failed to read Private Space status: ${errorText(err)}`));
      return null;
    }
  }, [clearUnlockedMemoryState, onLockStateChange]);

  // 监听后端锁定事件（手动锁定/空闲超时/收边/隐藏/锁屏/重置），立即清屏并遮蔽（v0.2.1 §1.2）
  useEffect(() => {
    if (!active) return;
    let alive = true;
    const unlisteners: Array<() => void> = [];
    void events
      .onVaultLocked(() => {
        if (!alive) return;
        clearUnlockedMemoryState();
        setStatus((prev) => (prev ? { ...prev, unlocked: false, sessionToken: 0 } : prev));
        onLockStateChange?.(false);
        setNotice(t("私密空间已锁定", "Private Space is locked"));
      })
      .then((fn) => {
        if (alive) unlisteners.push(fn);
        else fn();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      unlisteners.forEach((fn) => fn());
    };
  }, [active, clearUnlockedMemoryState, onLockStateChange]);

  // 监听独立加密图片预览窗保存/还原标注事件，实时刷新主面板内缩略图与标注状态
  useEffect(() => {
    if (!active || !status?.unlocked || !voiceRecording) return undefined;
    let alive = true;
    let unlisten: (() => void) | null = null;
    void events
      .onVoiceLevel((payload) => {
        if (!alive || payload.mode === "test") return;
        setVoiceLevel(payload.level);
        setVoiceElapsedMs(payload.durationMs);
        setVoicePaused(payload.paused);
        if (payload.maxDurationMs > 0) {
          setVoiceMaxDurationMs(payload.maxDurationMs);
          if (payload.durationMs >= payload.maxDurationMs) {
            setNotice(t("已达 120 分钟录音上限，点击完成可转写保存", "Reached the 120-minute recording limit; click Done to transcribe and save"));
          }
        }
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
  }, [active, status?.unlocked, voiceRecording]);

  useEffect(() => {
    return () => {
      if (voiceRecordingRef.current && typeof api.voiceCancelRecording === "function") {
        void api.voiceCancelRecording().catch(() => undefined);
      }
    };
  }, []);

  useEffect(() => {
    if (!active || !status?.unlocked) return;
    let alive = true;
    const unlisteners: Array<() => void> = [];
    void events
      .onVaultAttachmentChanged((payload) => {
        if (!alive || !payload?.id || sessionTokenRef.current <= 0) return;
        setThumbnailVersions((prev) => ({ ...prev, [payload.id]: payload.version }));
      })
      .then((fn) => {
        if (alive) unlisteners.push(fn);
        else fn();
      })
      .catch(() => undefined);
    void events
      .onVaultChanged(() => {
        if (!alive || sessionTokenRef.current <= 0) return;
        void loadNotes(searchQueryRef.current, sessionTokenRef.current, requestGenRef.current);
      })
      .then((fn) => {
        if (alive) unlisteners.push(fn);
        else fn();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      unlisteners.forEach((fn) => fn());
    };
  }, [active, status?.unlocked, loadNotes]);

  useEffect(() => {
    if (!active) {
      clearUnlockedMemoryState();
      setError(null);
      setNotice(null);
      return;
    }
    setError(null);
    setNotice(null);
    setResetStep(0);
    setInnerView("main");
    void refreshStatus().then((st) => {
      if (!st?.unlocked || !mountedRef.current) return;
      const gen = requestGenRef.current;
      void loadComposeDraft(st.sessionToken, gen);
      if (initialView === "compose") {
        window.setTimeout(() => composeInputRef.current?.focus(), 0);
      }
    });
  }, [active, initialView, refreshStatus, loadComposeDraft, clearUnlockedMemoryState]);

  // 与普通便签 InlineNoteEditor 一致：在 DOM 提交正文后同步自增高度，未超出上限时隐藏滚动条
  useLayoutEffect(() => {
    if (!editingNote) return;
    syncAutoHeight(editInputRef.current, 24, 240);
  }, [editingNote, editBody]);

  useLayoutEffect(() => {
    if (!status?.unlocked || innerView !== "main") return;
    syncAutoHeight(composeInputRef.current, 36, 160);
  }, [status?.unlocked, innerView, composeBody]);

  // 内存搜索实时覆盖全部活动私密记录（永不进入普通搜索；输入关键字时 180ms 防抖避免逐字全库解密）
  useEffect(() => {
    if (!active || !status?.unlocked || sessionTokenRef.current <= 0 || innerView !== "main") {
      return undefined;
    }
    const token = sessionTokenRef.current;
    const gen = requestGenRef.current;
    if (!searchQuery.trim()) {
      void loadNotes("", token, gen);
      return undefined;
    }
    const timer = window.setTimeout(() => {
      void loadNotes(searchQuery, token, gen);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [active, status?.unlocked, status?.sessionToken, innerView, searchQuery, loadNotes]);

  useEffect(() => {
    if (!active || !status?.unlocked || sessionTokenRef.current <= 0 || innerView !== "trash") {
      return;
    }
    void loadTrash(sessionTokenRef.current, requestGenRef.current);
  }, [active, status?.unlocked, status?.sessionToken, innerView, loadTrash]);

  // 重置确认弹窗每次显示默认聚焦「取消」
  useEffect(() => {
    if (resetStep > 0) {
      resetCancelRef.current?.focus();
    }
  }, [resetStep]);

  // Esc 优先退出重置确认弹窗 / 更多菜单；点击外部自动关闭更多菜单
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (resetStep > 0) {
        event.preventDefault();
        setResetStep(0);
      } else if (moreMenuId) {
        event.preventDefault();
        setMoreMenuId(null);
      }
    };
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (moreMenuId && !target?.closest(".a3-card-more")) {
        setMoreMenuId(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [active, resetStep, moreMenuId]);

  // 加密草稿防抖落盘（新建 private:compose 与卡片原位编辑 private:edit:<id> 各自独立加密保存）
  const scheduleComposeDraftSave = useCallback(
    (nextBody: string, nextColor: string) => {
      if (!status?.unlocked || sessionTokenRef.current <= 0) return;
      setDraftDirty(true);
      if (draftTimerRef.current !== null) {
        window.clearTimeout(draftTimerRef.current);
      }
      const token = sessionTokenRef.current;
      const gen = requestGenRef.current;
      draftTimerRef.current = window.setTimeout(() => {
        if (gen !== requestGenRef.current || token !== sessionTokenRef.current) return;
        void api
          .vaultSaveDraft(PRIVATE_DRAFT_KEY, nextBody, nextColor, undefined)
          .then(() => {
            if (mountedRef.current && gen === requestGenRef.current && token === sessionTokenRef.current) {
              setDraftDirty(false);
            }
          })
          .catch(() => {
            if (mountedRef.current && gen === requestGenRef.current && token === sessionTokenRef.current) {
              setError(t("加密草稿暂存失败，最新修改可能未保存，请重试保存", "Failed to cache encrypted draft; recent changes may not be saved. Please try saving again."));
            }
          });
      }, 300);
    },
    [status?.unlocked],
  );

  const startVaultVoiceRecording = useCallback(async () => {
    if (voiceBusy || voiceRecordingRef.current) return;
    if (typeof api.voiceStartRecording !== "function") {
      setError(t("当前环境不支持语音录音", "Voice recording is not supported in this environment"));
      return;
    }
    setVoiceBusy(true);
    setError(null);
    try {
      const next = await api.voiceStartRecording("long", true);
      setVoiceMaxDurationMs(next.maxDurationMs || 120 * 60 * 1000);
      setVoiceElapsedMs(0);
      setVoiceLevel(0);
      setVoicePaused(false);
      setVoiceRecording(true);
    } catch (err) {
      setError(t(`启动私密语音录音失败：${errorText(err)}`, `Failed to start private voice recording: ${errorText(err)}`));
    } finally {
      setVoiceBusy(false);
    }
  }, [voiceBusy]);

  const toggleVaultVoicePause = useCallback(async () => {
    if (voiceBusy || !voiceRecordingRef.current) return;
    setVoiceBusy(true);
    try {
      const next = voicePaused
        ? await api.voiceResumeRecording()
        : await api.voicePauseRecording();
      setVoicePaused(next.paused);
    } catch (err) {
      setError(t(`切换录音状态失败：${errorText(err)}`, `Failed to change recording state: ${errorText(err)}`));
    } finally {
      setVoiceBusy(false);
    }
  }, [voiceBusy, voicePaused]);

  const cancelVaultVoiceRecording = useCallback(async () => {
    if (voiceBusy) return;
    setVoiceBusy(true);
    try {
      if (typeof api.voiceCancelRecording === "function") {
        await api.voiceCancelRecording();
      }
    } catch {
      // 忽略已停止状态
    } finally {
      setVoiceRecording(false);
      setVoicePaused(false);
      setVoiceElapsedMs(0);
      setVoiceLevel(0);
      setVoiceBusy(false);
      requestAnimationFrame(() => composeInputRef.current?.focus());
    }
  }, [voiceBusy]);

  const finishVaultVoiceRecording = useCallback(async () => {
    if (voiceBusy || !voiceRecordingRef.current) return;
    setVoiceBusy(true);
    setError(null);
    try {
      // 私密红线：绝不落盘明文音频附件（keepAudio=false），仅将离线转写文本写入内存草稿。
      const result = await api.voiceStopRecording(newOperationId(), null, false);
      setVoiceRecording(false);
      setVoicePaused(false);
      setVoiceElapsedMs(0);
      setVoiceLevel(0);
      const transcript = result.transcript.trim();
      if (transcript) {
        const el = composeInputRef.current;
        const start = el?.selectionStart ?? composeBody.length;
        const end = el?.selectionEnd ?? start;
        const nextBody = composeBody.slice(0, start) + transcript + composeBody.slice(end);
        const caret = start + transcript.length;
        setComposeBody(nextBody);
        scheduleComposeDraftSave(nextBody, composeColor);
        requestAnimationFrame(() => {
          const target = composeInputRef.current;
          if (!target) return;
          target.focus();
          target.setSelectionRange(caret, caret);
          syncAutoHeight(target, 36, 160);
        });
      } else if (result.message) {
        setNotice(result.message);
      }
    } catch (err) {
      setVoiceRecording(false);
      setVoicePaused(false);
      setError(t(`结束私密语音录音失败：${errorText(err)}`, `Failed to finish private voice recording: ${errorText(err)}`));
    } finally {
      setVoiceBusy(false);
    }
  }, [composeBody, composeColor, scheduleComposeDraftSave, voiceBusy]);

  const scheduleEditDraftSave = useCallback(
    (note: PrivateNote, nextBody: string, nextColor: string) => {
      if (!status?.unlocked || sessionTokenRef.current <= 0) return;
      setEditDirty(true);
      if (editDraftTimerRef.current !== null) {
        window.clearTimeout(editDraftTimerRef.current);
      }
      const token = sessionTokenRef.current;
      const gen = requestGenRef.current;
      editDraftTimerRef.current = window.setTimeout(() => {
        if (gen !== requestGenRef.current || token !== sessionTokenRef.current) return;
        void api
          .vaultSaveDraft(editDraftKey(note.id), nextBody, nextColor, note.version)
          .then(() => {
            if (mountedRef.current && gen === requestGenRef.current && token === sessionTokenRef.current) {
              setEditDirty(false);
            }
          })
          .catch(() => {
            if (mountedRef.current && gen === requestGenRef.current && token === sessionTokenRef.current) {
              setError(t("加密编辑草稿暂存失败，请重试保存", "Failed to cache encrypted edit draft; please try saving again"));
            }
          });
      }, 300);
    },
    [status?.unlocked],
  );

  const openVaultImageViewer = useCallback(async (attId: string) => {
    if (sessionTokenRef.current <= 0) return;
    setError(null);
    try {
      await api.vaultOpenImagePreview(attId);
    } catch (err) {
      if (mountedRef.current) {
        setError(t(`打开加密原图失败：${errorText(err)}`, `Failed to open encrypted original: ${errorText(err)}`));
      }
    }
  }, []);

  const renderThumbnail = (att: PrivateAttachmentInfo, draft = false) => (
    <VaultThumbnail
      key={[att.id, att.version, thumbnailVersions[att.id]].join(":")}
      attachment={att}
      draft={draft}
      onOpen={openVaultImageViewer}
    />
  );

  const handleInitVault = async () => {
    setError(null);
    if (passphrase.length < 6) {
      setError(t("独立口令至少需要 6 个字符", "Passphrase must be at least 6 characters"));
      return;
    }
    if (passphrase !== confirmPass) {
      setError(t("两次输入的口令不一致", "Passphrases do not match"));
      return;
    }
    const gen = ++requestGenRef.current;
    setBusy(true);
    try {
      const res = await api.vaultInit(passphrase, 3);
      if (!mountedRef.current || gen !== requestGenRef.current) return;
      if (!res.status.unlocked || res.status.sessionToken <= 0) {
        clearUnlockedMemoryState();
        setStatus(res.status);
        return;
      }
      sessionTokenRef.current = res.status.sessionToken;
      setStatus(res.status);
      onLockStateChange?.(true);
      setPassphrase("");
      setConfirmPass("");
      setRecoveryToConfirm(res.recoveryKey);
    } catch (err) {
      if (!mountedRef.current || gen !== requestGenRef.current) return;
      setError(t(`初始化私密空间失败：${errorText(err)}`, `Failed to initialize Private Space: ${errorText(err)}`));
    } finally {
      if (mountedRef.current && gen === requestGenRef.current) setBusy(false);
    }
  };

  const handleUnlock = async () => {
    setError(null);
    setNotice(null);
    if (!passphrase.trim()) {
      setError(useRecovery ? t("请输入恢复密钥", "Enter your recovery key") : t("请输入独立口令", "Enter your passphrase"));
      return;
    }
    const gen = ++requestGenRef.current;
    setBusy(true);
    try {
      const next = await api.vaultUnlock(passphrase, useRecovery);
      if (!mountedRef.current || gen !== requestGenRef.current) return;
      if (!next.unlocked || next.sessionToken <= 0) {
        clearUnlockedMemoryState();
        setStatus(next);
        return;
      }
      sessionTokenRef.current = next.sessionToken;
      setStatus(next);
      onLockStateChange?.(true);
      setPassphrase("");
      await loadComposeDraft(next.sessionToken, gen);
      if (initialView === "compose") {
        window.setTimeout(() => composeInputRef.current?.focus(), 0);
      }
    } catch (err) {
      if (!mountedRef.current || gen !== requestGenRef.current) return;
      setError(errorText(err));
    } finally {
      if (mountedRef.current && gen === requestGenRef.current) setBusy(false);
    }
  };

  const handleLock = async () => {
    // 立即使前端会话失效并清屏，不等后端异步返回
    clearUnlockedMemoryState();
    setStatus((prev) => (prev ? { ...prev, unlocked: false, sessionToken: 0 } : prev));
    onLockStateChange?.(false);
    setBusy(true);
    try {
      const next = await api.vaultLock();
      if (!mountedRef.current) return;
      setStatus(next);
      setNotice(t("私密空间已锁定", "Private Space is locked"));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const attachEncryptedDataUrl = async (
    dataUrl: string,
    fileName: string,
    target: "compose" | "edit",
  ) => {
    if (!status?.unlocked || sessionTokenRef.current <= 0) return;
    if (target === "edit" && !editingNote) return;
    const token = sessionTokenRef.current;
    const gen = requestGenRef.current;
    const ownerKey = target === "edit" && editingNote ? editDraftKey(editingNote.id) : PRIVATE_DRAFT_KEY;
    setError(null);
    setBusy(true);
    try {
      const info = await api.vaultAddAttachmentBytes(null, ownerKey, fileName, dataUrl);
      if (!mountedRef.current || gen !== requestGenRef.current || token !== sessionTokenRef.current) {
        return;
      }
      if (target === "edit") {
        setEditAttachments((prev) => [...prev, info]);
      } else {
        setComposeAttachments((prev) => [...prev, info]);
      }
    } catch (err) {
      if (!mountedRef.current || gen !== requestGenRef.current || token !== sessionTokenRef.current) {
        return;
      }
      setError(t(`添加加密图片失败：${errorText(err)}`, `Failed to add encrypted image: ${errorText(err)}`));
    } finally {
      if (mountedRef.current && gen === requestGenRef.current) setBusy(false);
    }
  };

  const handleAttachFile = async (file: File, target: "compose" | "edit" = "compose") => {
    try {
      const dataUrl = await fileToBase64(file);
      await attachEncryptedDataUrl(dataUrl, file.name || "private.png", target);
    } catch (err) {
      setError(t(`读取图片失败：${errorText(err)}`, `Failed to read image: ${errorText(err)}`));
    }
  };

  const handleCapturePrivateScreenshot = async (target: "compose" | "edit") => {
    if (!status?.unlocked || sessionTokenRef.current <= 0 || busyScreenshot || busy) return;
    setBusyScreenshot(true);
    setError(null);
    const defer = beginDockDefer("screenshot");
    try {
      const capsNow = getPlatformCapabilities();
      if (!capsNow.supportsScreenCapture && capsNow.supportsCameraCapture) {
        const photo = await nativeMobile.capturePhoto({ isPrivate: true });
        if (photo?.base64Data && mountedRef.current && sessionTokenRef.current > 0) {
          const stamp = new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14);
          await attachEncryptedDataUrl(
            photo.base64Data,
            photo.fileName || `private-photo-${stamp}.jpg`,
            target,
          );
        }
        return;
      }
      const dataUrl = await api.captureRegion();
      if (dataUrl && mountedRef.current && sessionTokenRef.current > 0) {
        const stamp = new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14);
        await attachEncryptedDataUrl(dataUrl, `private-shot-${stamp}.png`, target);
      }
    } catch (err) {
      if (mountedRef.current) setError(t(`私密截图失败：${errorText(err)}`, `Private screenshot failed: ${errorText(err)}`));
    } finally {
      defer.end();
      if (mountedRef.current) setBusyScreenshot(false);
    }
  };

  const handlePasteInCompose = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = extractImageFiles(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    for (const file of files) {
      void handleAttachFile(file, "compose");
    }
  };

  const handlePasteInEdit = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = extractImageFiles(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    for (const file of files) {
      void handleAttachFile(file, "edit");
    }
  };

  const handleImageDragOver = (
    event: DragEvent<HTMLElement>,
    target: "compose" | "edit",
  ) => {
    if (extractImageFiles(event.dataTransfer).length === 0 && !event.dataTransfer?.types.includes("Files")) {
      return;
    }
    event.preventDefault();
    if (dropTarget !== target) setDropTarget(target);
  };

  const handleImageDrop = (
    event: DragEvent<HTMLElement>,
    target: "compose" | "edit",
  ) => {
    setDropTarget(null);
    const files = extractImageFiles(event.dataTransfer);
    if (files.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    for (const file of files) {
      void handleAttachFile(file, target);
    }
  };

  const handleSaveCompose = useCallback(async () => {
    if (!status?.unlocked || sessionTokenRef.current <= 0 || submitting) return;
    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    const token = sessionTokenRef.current;
    const gen = requestGenRef.current;
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      await api.vaultCreateNote(composeBody, composeColor, PRIVATE_DRAFT_KEY);
      if (!mountedRef.current || gen !== requestGenRef.current || token !== sessionTokenRef.current) {
        return;
      }
      setComposeBody("");
      setComposeColor("none");
      setComposeAttachments([]);
      setDraftDirty(false);
      setNotice(t("已加密保存", "Encrypted and saved"));
      requestAnimationFrame(() => syncAutoHeight(composeInputRef.current, 36, 160));
      await loadNotes(searchQuery, token, gen);
    } catch (err) {
      if (!mountedRef.current || gen !== requestGenRef.current || token !== sessionTokenRef.current) {
        return;
      }
      setError(t(`保存私密便签失败：${errorText(err)}`, `Failed to save private note: ${errorText(err)}`));
    } finally {
      if (mountedRef.current && gen === requestGenRef.current) setSubmitting(false);
    }
  }, [composeBody, composeColor, loadNotes, searchQuery, status?.unlocked, submitting]);

  const handleSaveEditNote = useCallback(async () => {
    if (!editingNote || !status?.unlocked || sessionTokenRef.current <= 0 || submitting) return;
    if (editDraftTimerRef.current !== null) {
      window.clearTimeout(editDraftTimerRef.current);
      editDraftTimerRef.current = null;
    }
    const token = sessionTokenRef.current;
    const gen = requestGenRef.current;
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      await api.vaultUpdateNote(
        editingNote.id,
        editingNote.version,
        editBody,
        editColor,
        editDraftKey(editingNote.id),
      );
      if (!mountedRef.current || gen !== requestGenRef.current || token !== sessionTokenRef.current) {
        return;
      }
      setEditingNote(null);
      setEditBody("");
      setEditColor("none");
      setEditAttachments([]);
      setEditDirty(false);
      setNotice(t("已加密保存", "Encrypted and saved"));
      await loadNotes(searchQuery, token, gen);
    } catch (err) {
      if (!mountedRef.current || gen !== requestGenRef.current || token !== sessionTokenRef.current) {
        return;
      }
      setError(t(`保存私密便签失败：${errorText(err)}`, `Failed to save private note: ${errorText(err)}`));
    } finally {
      if (mountedRef.current && gen === requestGenRef.current) setSubmitting(false);
    }
  }, [editBody, editColor, editingNote, loadNotes, searchQuery, status?.unlocked, submitting]);

  const handleStartEditNote = async (note: PrivateNote) => {
    const flushed = await flushPendingDraft();
    if (!flushed) return;
    setMoreMenuId(null);
    setEditingNote(note);
    setError(null);
    const token = sessionTokenRef.current;
    const gen = requestGenRef.current;
    let nextBody = note.body;
    let nextColor = note.color || "none";
    let nextAtts = note.attachments;
    try {
      const existingDraft = await api.vaultGetDraft(editDraftKey(note.id));
      if (!mountedRef.current || gen !== requestGenRef.current || token !== sessionTokenRef.current) {
        return;
      }
      if (existingDraft && (existingDraft.body.trim() || existingDraft.attachments.length > 0)) {
        nextBody = existingDraft.body;
        nextColor = existingDraft.color || note.color || "none";
        nextAtts = [
          ...note.attachments,
          ...existingDraft.attachments.filter((a) => !note.attachments.some((b) => b.id === a.id)),
        ];
      }
    } catch {
      // 使用便签当前版本
    }
    setEditBody(nextBody);
    setEditColor(nextColor);
    setEditAttachments(nextAtts);
    setEditDirty(false);
    requestAnimationFrame(() => {
      const el = editInputRef.current;
      if (!el) return;
      syncAutoHeight(el, 44, 240);
      el.focus();
      try {
        el.setSelectionRange(nextBody.length, nextBody.length);
      } catch {
        // ignore
      }
    });
  };

  const handleCollapseEditKeepingDraft = async () => {
    await flushPendingDraft();
    setEditingNote(null);
  };

  const handleDeleteEditingNote = async () => {
    if (!editingNote) return;
    const target = editingNote;
    setEditingNote(null);
    setEditDirty(false);
    await api.vaultDeleteDraft(editDraftKey(target.id)).catch(() => undefined);
    await api.vaultDeleteNote(target.id, target.version);
    await loadNotes(searchQuery, sessionTokenRef.current, requestGenRef.current);
  };

  const handleComposeKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (isPlainEnterSubmitKey(event) || isCtrlEnterSubmitKey(event)) {
      event.preventDefault();
      if (!submitting) void handleSaveCompose();
    } else if (isShiftNewlineKey(event)) {
      event.preventDefault();
      const target = event.currentTarget;
      const start = target.selectionStart ?? composeBody.length;
      const lineStart = composeBody.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
      const lineEnd = composeBody.indexOf("\n", start);
      const currentLine = composeBody.slice(lineStart, lineEnd === -1 ? composeBody.length : lineEnd);
      const { nextValue, caret } =
        parseChecklistLine(currentLine) !== null
          ? insertSmartNewline(target, composeBody)
          : insertNewlineAtSelection(target, composeBody);
      setComposeBody(nextValue);
      scheduleComposeDraftSave(nextValue, composeColor);
      window.setTimeout(() => {
        target.setSelectionRange(caret, caret);
        syncAutoHeight(target, 36, 160);
      }, 0);
    } else if (event.key === "Escape") {
      event.preventDefault();
      void flushPendingDraft();
    }
  };

  const handleEditKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (isPlainEnterSubmitKey(event) || isCtrlEnterSubmitKey(event)) {
      event.preventDefault();
      if (!submitting) void handleSaveEditNote();
    } else if (isShiftNewlineKey(event)) {
      event.preventDefault();
      const target = event.currentTarget;
      const start = target.selectionStart ?? editBody.length;
      const lineStart = editBody.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
      const lineEnd = editBody.indexOf("\n", start);
      const currentLine = editBody.slice(lineStart, lineEnd === -1 ? editBody.length : lineEnd);
      const { nextValue, caret } =
        parseChecklistLine(currentLine) !== null
          ? insertSmartNewline(target, editBody)
          : insertNewlineAtSelection(target, editBody);
      setEditBody(nextValue);
      if (editingNote) scheduleEditDraftSave(editingNote, nextValue, editColor);
      window.setTimeout(() => {
        target.setSelectionRange(caret, caret);
        syncAutoHeight(target, 44, 240);
      }, 0);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      void handleCollapseEditKeepingDraft();
    }
  };

  const handleChangePassphrase = async () => {
    setError(null);
    setNotice(null);
    if (changeNewPass.length < 6) {
      setError(t("新口令至少需要 6 个字符", "New passphrase must be at least 6 characters"));
      return;
    }
    if (changeNewPass !== changeConfirmPass) {
      setError(t("两次输入的新口令不一致", "New passphrases do not match"));
      return;
    }
    const gen = requestGenRef.current;
    setBusy(true);
    try {
      const next = await api.vaultChangePassphrase(
        changeCurrent,
        changeUseRecovery,
        changeNewPass,
      );
      if (!mountedRef.current || gen !== requestGenRef.current) return;
      sessionTokenRef.current = next.sessionToken;
      setStatus(next);
      setChangeCurrent("");
      setChangeNewPass("");
      setChangeConfirmPass("");
      setNotice(t("口令已更新", "Passphrase updated"));
    } catch (err) {
      if (!mountedRef.current || gen !== requestGenRef.current) return;
      setError(t(`更换口令失败：${errorText(err)}`, `Failed to change passphrase: ${errorText(err)}`));
    } finally {
      if (mountedRef.current && gen === requestGenRef.current) setBusy(false);
    }
  };

  const handleRegenerateRecoveryKey = async () => {
    setError(null);
    setNotice(null);
    if (!regenPassphrase.trim()) {
      setError(t("请输入当前独立口令以重新生成恢复密钥", "Enter your current passphrase to regenerate the recovery key"));
      return;
    }
    const gen = requestGenRef.current;
    const token = sessionTokenRef.current;
    setBusy(true);
    try {
      const res = await api.vaultRegenerateRecoveryKey(regenPassphrase);
      if (!mountedRef.current || gen !== requestGenRef.current || token <= 0) return;
      if (!res.status.unlocked || res.status.sessionToken <= 0) {
        clearUnlockedMemoryState();
        setStatus(res.status);
        return;
      }
      sessionTokenRef.current = res.status.sessionToken;
      setStatus(res.status);
      setRegenPassphrase("");
      setRecoveryToConfirm(res.recoveryKey);
      setNotice(t("已重新生成恢复密钥，旧恢复密钥对当前库已失效", "Recovery key regenerated; the old recovery key no longer works for this vault"));
    } catch (err) {
      if (!mountedRef.current || gen !== requestGenRef.current) return;
      setError(t(`重新生成恢复密钥失败：${errorText(err)}`, `Failed to regenerate recovery key: ${errorText(err)}`));
    } finally {
      if (mountedRef.current && gen === requestGenRef.current) setBusy(false);
    }
  };

  const handleFinalResetAndWipe = async () => {
    if (!status?.vaultId) return;
    setBusy(true);
    setError(null);
    try {
      const next = await api.vaultResetAndWipe(status.vaultId, status.vaultVersion);
      clearUnlockedMemoryState();
      setStatus(next);
      onLockStateChange?.(false);
      setNotice(t("已清空本机私密空间并重置密钥，请设置新口令", "Cleared Private Space on this device and reset the key. Please set a new passphrase."));
    } catch (err) {
      if (!mountedRef.current) return;
      setError(t(`重置私密空间失败：${errorText(err)}`, `Failed to reset Private Space: ${errorText(err)}`));
      setResetStep(0);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  if (!active) return null;

  // 严格安全门禁：只有已解锁且本地会话代次有效时，才允许渲染一次性恢复密钥或私密内容（v0.2.1 §1.2）
  const isUnlockedNow = Boolean(status?.initialized && status.unlocked && sessionTokenRef.current > 0);
  const canShowRecoveryKey = isUnlockedNow && Boolean(recoveryToConfirm);

  return (
    <section className="vault-inline-root" aria-label={t("私密空间", "Private Space")}>
      {(!hideHeaderLock && isUnlockedNow) || error || notice ? (
        <div className="vault-inline-head">
          {!hideHeaderLock && isUnlockedNow ? (
            <div className="vault-inline-topbar">
              {innerView !== "main" ? (
                <button
                  type="button"
                  className="btn tiny"
                  onClick={() => setInnerView("main")}
                >
                  {t("返回私密", "Back to Private Space")}
                </button>
              ) : (
                <span className="vault-space-label">
                  <VaultLockIcon size={14} /> {t("私密空间", "Private Space")}
                </span>
              )}
              <button
                type="button"
                className="btn tiny"
                disabled={busy}
                onClick={() => void handleLock()}
              >
                {t("锁定", "Lock")}
              </button>
            </div>
          ) : null}

          {error ? (
            <p className="inline-error vault-msg" role="alert">
              {error}
            </p>
          ) : null}
          {notice ? (
            <p className="inline-status vault-msg" role="status">
              {notice}
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="vault-scroll-body">
      {/* 1. 仅当已解锁且会话有效时展示一次性恢复密钥 */}
      {canShowRecoveryKey ? (
        <div className="vault-panel vault-lock-card" aria-label={t("保存恢复密钥", "Save recovery key")}>
          <h3>{t("请立即妥善保存恢复密钥", "Save your recovery key now")}</h3>
          <p className="field-hint">
            {t("此恢复密钥仅展示这一次，请离线妥善保存。锁定或离开私密空间后将不再显示。", "This recovery key is shown only once. Store it safely offline. It will no longer be shown after locking or leaving Private Space.")}
          </p>
          <code className="vault-recovery-code" aria-label={t("一次性恢复密钥", "One-time recovery key")}>
            {recoveryToConfirm}
          </code>
          <div className="button-row">
            <button
              type="button"
              className="btn tiny"
              onClick={() => {
                if (!isUnlockedNow || !recoveryToConfirm) return;
                void copyText(recoveryToConfirm).then((ok) =>
                  setNotice(ok ? t("已复制恢复密钥，请妥善保管并尽快清空剪贴板", "Recovery key copied; store it safely and clear your clipboard soon") : t("请手动复制恢复密钥", "Please copy the recovery key manually")),
                );
              }}
            >
              {t("复制恢复密钥", "Copy recovery key")}
            </button>
            <button
              type="button"
              className="btn tiny primary"
              onClick={() => {
                setRecoveryToConfirm(null);
                setInnerView("main");
                void loadNotes("", sessionTokenRef.current, requestGenRef.current);
              }}
            >
              {t("我已妥善保存恢复密钥", "I have saved the recovery key")}
            </button>
          </div>
        </div>
      ) : !status?.initialized ? (
        /* 2. 首次初始化设置独立口令 */
        <div className="vault-panel vault-lock-card" aria-label={t("设置私密空间口令", "Set Private Space passphrase")}>
          <div className="vault-lock-icon-box" aria-hidden="true">
            <VaultLockIcon size={22} />
          </div>
          <h3>{t("设置独立口令", "Set a passphrase")}</h3>
          <label className="vault-stack-field">
            <span>{t("独立口令（至少 6 位）", "Passphrase (at least 6 characters)")}</span>
            <input
              type="password"
              aria-label={t("设置独立口令", "Set a passphrase")}
              placeholder={t("输入至少 6 位口令", "Enter a passphrase of at least 6 characters")}
              value={passphrase}
              disabled={busy}
              onChange={(event) => setPassphrase(event.target.value)}
            />
          </label>
          <label className="vault-stack-field">
            <span>{t("确认口令", "Confirm passphrase")}</span>
            <input
              type="password"
              aria-label={t("确认独立口令", "Confirm passphrase")}
              placeholder={t("再次输入独立口令", "Re-enter passphrase")}
              value={confirmPass}
              disabled={busy}
              onChange={(event) => setConfirmPass(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void handleInitVault();
                }
              }}
            />
          </label>
          <button
            type="button"
            className="btn primary vault-unlock-submit"
            disabled={busy}
            onClick={() => void handleInitVault()}
          >
            {t("启用私密空间", "Enable Private Space")}
          </button>
        </div>
      ) : !isUnlockedNow ? (
        /* 3. 锁定态解锁卡片（不展示任何数量、标题、缩略图或历史查询） */
        <div className="vault-panel vault-lock-card" aria-label={t("解锁私密空间", "Unlock Private Space")}>
          <div className="vault-lock-icon-box" aria-hidden="true">
            <VaultLockIcon size={22} />
          </div>
          <div className="vault-lock-heading">
            <h3>{useRecovery ? t("使用恢复密钥解锁", "Unlock with recovery key") : t("私密空间已锁定", "Private Space is locked")}</h3>
            <p className="vault-lock-sub">{t("本地独立口令加密 · 切离即清屏", "Encrypted locally with a passphrase · Cleared when you leave")}</p>
          </div>
          <label className="vault-stack-field">
            <span>{useRecovery ? t("恢复密钥", "Recovery key") : t("独立口令", "Passphrase")}</span>
            <input
              type={useRecovery ? "text" : "password"}
              aria-label={useRecovery ? t("输入恢复密钥", "Enter recovery key") : t("输入独立口令", "Enter passphrase")}
              placeholder={useRecovery ? "SJ-XXXX-..." : t("输入独立口令", "Enter passphrase")}
              value={passphrase}
              disabled={busy}
              autoFocus
              onChange={(event) => setPassphrase(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void handleUnlock();
                }
              }}
            />
          </label>
          <button
            type="button"
            className="btn primary vault-unlock-submit"
            disabled={busy}
            onClick={() => void handleUnlock()}
          >
            {t("解锁", "Unlock")}
          </button>
          <div className="vault-lock-foot">
            <button
              type="button"
              className="link-btn vault-recovery-toggle"
              onClick={() => {
                setUseRecovery((prev) => !prev);
                setPassphrase("");
                setError(null);
              }}
            >
              {useRecovery ? t("改用口令解锁", "Unlock with passphrase instead") : t("用恢复密钥解锁", "Unlock with recovery key")}
            </button>
            <div className="vault-lock-danger-wrap">
              <button
                type="button"
                className="link-btn vault-danger-link"
                onClick={() => setResetStep(1)}
              >
                {t("忘记口令 / 重置密钥并清空", "Forgot passphrase / Reset key and wipe")}
              </button>
            </div>
          </div>
        </div>
      ) : innerView === "main" ? (
        /* 4. 已解锁主视图：复用普通便签的柔雾云母卡片与原位编辑体验，底部输入框与普通便签保持一致 */
        <div className="vault-unlocked">
          <div className="vault-search-toolbar">
            <input
              type="search"
              aria-label={t("在私密空间中搜索", "Search Private Space")}
              placeholder={t("搜索私密便签…", "Search private notes…")}
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
            <button
              type="button"
              className="vault-icon-btn"
              title={t("私密回收站", "Private Trash")}
              aria-label={t("私密回收站", "Private Trash")}
              onClick={() => setInnerView("trash")}
            >
              <VaultTrashIcon />
            </button>
            <button
              type="button"
              className="vault-icon-btn"
              title={t("私密管理", "Private Space settings")}
              aria-label={t("私密管理", "Private Space settings")}
              onClick={() => setInnerView("manage")}
            >
              <VaultGearIcon />
            </button>
          </div>

          {notes.length === 0 ? (
            <p className="empty-hint vault-empty">
              {searchQuery.trim() ? t("没有匹配的私密便签。", "No matching private notes.") : t("还没有私密便签。", "No private notes yet.")}
            </p>
          ) : (
            <ul className="notes-list vault-card-list" aria-label={t("私密便签列表", "Private notes list")}>
              {notes.map((note) => {
                const isEditing = editingNote?.id === note.id;
                const tintHex = resolveColorDef(note.color || "none", colors)?.hex ?? "transparent";
                return (
                <li
                  key={note.id}
                  className={`a3-card vault-a3-card paper-${note.color || "none"} ${
                    isEditing ? "is-editing" : ""
                  }`}
                  data-paper={note.color || "none"}
                  style={{ "--note-tint": tintHex } as React.CSSProperties}
                >
                  {isEditing ? (
                    <div
                      className={`inline-editor vault-inline-editor ${
                        dropTarget === "edit" ? "is-drop-target" : ""
                      }`}
                      onDragOver={(event) => handleImageDragOver(event, "edit")}
                      onDragLeave={() => setDropTarget((cur) => (cur === "edit" ? null : cur))}
                      onDrop={(event) => handleImageDrop(event, "edit")}
                    >
                      <textarea
                        ref={editInputRef}
                        className="inline-editor-body"
                        aria-label={t("编辑私密便签正文", "Edit private note body")}
                        rows={1}
                        placeholder={t("写点什么…", "Write something…")}
                        value={editBody}
                        disabled={submitting}
                        onPaste={handlePasteInEdit}
                        onKeyDown={handleEditKeyDown}
                        onBlur={() => void flushPendingDraft()}
                        onChange={(event) => {
                          const raw = event.target.value;
                          const caret = event.target.selectionStart ?? raw.length;
                          const native = event.nativeEvent as InputEvent;
                          const shorthand = !native?.isComposing
                            ? autoConvertChecklistShorthand(editBody, raw, caret)
                            : null;
                          const next = shorthand ? shorthand.nextValue : raw;
                          setEditBody(next);
                          scheduleEditDraftSave(note, next, editColor);
                          requestAnimationFrame(() => {
                            const el = editInputRef.current;
                            if (!el) return;
                            if (shorthand) el.setSelectionRange(shorthand.caret, shorthand.caret);
                            syncAutoHeight(el, 44, 240);
                          });
                        }}
                      />
                      {editAttachments.length > 0 ? (
                        <ul className="vault-draft-atts" aria-label={t("编辑中加密附件", "Encrypted attachments in edit")}>
                          {editAttachments.map((att) => {
                            return (
                              <li key={att.id} className="vault-draft-att-item">
                                {renderThumbnail(att, true)}
                                <button
                                  type="button"
                                  className="vault-draft-att-remove"
                                  aria-label={t(`移除 ${att.originalName}`, `Remove ${att.originalName}`)}
                                  title={t("移除加密图片", "Remove encrypted image")}
                                  onClick={async () => {
                                    await api.vaultDeleteAttachment(att.id);
                                    setEditAttachments((prevList) =>
                                      prevList.filter((a) => a.id !== att.id),
                                    );
                                  }}
                                >
                                  ×
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      ) : null}
                      <div className="inline-editor-tools" role="toolbar" aria-label={t("编辑私密工具", "Private edit tools")}>
                        <button
                          type="button"
                          className="tool danger delete-btn"
                          aria-label={t("删除便签", "Delete note")}
                          title={t("删除到私密回收站", "Move to Private Trash")}
                          disabled={submitting}
                          onClick={() => void handleDeleteEditingNote()}
                        >
                          <Icon name="bin" />
                        </button>
                        <span className="inline-tools-sep" aria-hidden="true" />
                        <ColorPicker
                          color={editColor}
                          colors={colors}
                          display={colorDisplay}
                          onChange={(next) => {
                            setEditColor(next);
                            scheduleEditDraftSave(note, editBody, next);
                            requestAnimationFrame(() => editInputRef.current?.focus());
                          }}
                        />
                        <div className="shot-split">
                          <button
                            type="button"
                            className="tool shot-main"
                            aria-label={t("截图", "Screenshot")}
                            title={t("截图并加密保存", "Capture and save encrypted")}
                            disabled={busy || busyScreenshot || submitting}
                            onClick={() => void handleCapturePrivateScreenshot("edit")}
                          >
                            <Icon name="scan" />
                          </button>
                          {caps.platform !== "harmonyos-mobile" ? (
                            <button
                              type="button"
                              className="tool shot-caret"
                              aria-label={t("选择本地图片", "Choose local image")}
                              title={t("选择本地图片并加密保存", "Choose a local image and save encrypted")}
                              disabled={busy || busyScreenshot || submitting}
                              onClick={() => editFileInputRef.current?.click()}
                            >
                              ▾
                            </button>
                          ) : null}
                          <input
                            ref={editFileInputRef}
                            type="file"
                            accept="image/*"
                            hidden
                            onChange={(event: ChangeEvent<HTMLInputElement>) => {
                              const file = event.target.files?.[0];
                              event.target.value = "";
                              if (file) void handleAttachFile(file, "edit");
                            }}
                          />
                        </div>
                        <button
                          type="button"
                          className="tool checklist-btn"
                          aria-label={t("切换清单", "Toggle checklist")}
                          title={t("切换当前行或选中行为清单", "Toggle checklist for the current line or selection")}
                          disabled={submitting}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => {
                            const ta = editInputRef.current;
                            const s = ta?.selectionStart ?? editBody.length;
                            const e = ta?.selectionEnd ?? s;
                            const { nextText, nextStart, nextEnd } = toggleSelectionChecklist(
                              editBody,
                              s,
                              e,
                            );
                            if (nextText !== editBody) {
                              setEditBody(nextText);
                              scheduleEditDraftSave(note, nextText, editColor);
                            }
                            requestAnimationFrame(() => {
                              const el = editInputRef.current;
                              if (!el) return;
                              el.focus();
                              el.setSelectionRange(nextStart, nextEnd);
                              syncAutoHeight(el, 44, 240);
                            });
                          }}
                        >
                          <Icon name="checklist" />
                        </button>
                        <span className="tools-spacer" aria-hidden="true" />
                        <button
                          type="button"
                          className="tool primary save-btn"
                          aria-label={t("保存", "Save")}
                          title={t("Enter / Ctrl+Enter 保存，Shift+Enter 换行，Esc 收起保留草稿", "Enter / Ctrl+Enter to save, Shift+Enter for a new line, Esc to collapse and keep draft")}
                          disabled={submitting}
                          onClick={() => void handleSaveEditNote()}
                        >
                          <Icon name="enter" />
                        </button>
                      </div>
                    </div>
                  ) : (
                  <div className="a3-card-head">
                    <div
                      className="a3-card-main note-card-main"
                      role="button"
                      tabIndex={0}
                      aria-label={t("编辑私密便签", "Edit private note")}
                      onClick={(event) => {
                        const target = event.target as HTMLElement | null;
                        if (target?.closest("button,input,a,.vault-note-atts,.long-note-actions")) {
                          return;
                        }
                        void handleStartEditNote(note);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && event.target === event.currentTarget) {
                          event.preventDefault();
                          void handleStartEditNote(note);
                        }
                      }}
                    >
                      <LongNoteBody
                        text={note.body || t("（加密图片）", "(Encrypted image)")}
                        showOpenWindow={false}
                        allowUrls
                        onOpenUrl={(url) => void api.openExternalUrl(url).catch(() => undefined)}
                        interactiveChecklist
                        onToggleChecklistLine={(lineIndex) => {
                          const { changed, nextText } = toggleChecklistLine(note.body, lineIndex);
                          if (!changed) return;
                          const tokenAtCall = sessionTokenRef.current;
                          const genAtCall = requestGenRef.current;
                          void api
                            .vaultUpdateNote(note.id, note.version, nextText, note.color, null)
                            .then(async () => {
                              if (
                                tokenAtCall !== sessionTokenRef.current ||
                                genAtCall !== requestGenRef.current
                              ) {
                                return;
                              }
                              await loadNotes(searchQuery, tokenAtCall, genAtCall);
                            })
                            .catch((err) => {
                              if (tokenAtCall !== sessionTokenRef.current) return;
                              setError(t(`更新清单失败：${errorText(err)}`, `Failed to update checklist: ${errorText(err)}`));
                            });
                        }}
                      />
                      {note.attachments.length > 0 ? (
                        <div className="vault-note-atts">
                          {note.attachments.map((att) => {
                            return (
                              <div key={att.id} className="vault-att-chip">
                                {renderThumbnail(att)}
                              </div>
                            );
                          })}
                        </div>
                      ) : null}
                      <div className="vault-card-meta">
                        {note.color && note.color !== "none" ? (() => {
                          const def = colors.find((c) => c.id === note.color);
                          if (!def) return null;
                          return colorDisplay === "tag" ? (
                            <span className="color-tag mono" title={def.name}>
                              #{def.name}
                            </span>
                          ) : (
                            <span
                              className="color-dot"
                              style={{ background: def.hex }}
                              title={def.name}
                              aria-label={t(`颜色 ${def.name}`, `Color ${def.name}`)}
                            />
                          );
                        })() : null}
                        <span title={formatDateTime(note.updatedAt)}>
                          {formatStamp(note.updatedAt, { context: "list" })}
                        </span>
                        {(() => {
                          const prog = checklistStats(note.body);
                          if (prog.total === 0) return null;
                          const doneAll = prog.done === prog.total;
                          return (
                            <span
                              className={`checklist-progress-tag ${doneAll ? "is-all-done" : ""}`}
                              aria-label={t(`清单已完成 ${prog.done}/${prog.total}`, `Checklist completed ${prog.done}/${prog.total}`)}
                            >
                              {t(`已完成 ${prog.done}/${prog.total}`, `Completed ${prog.done}/${prog.total}`)}
                            </span>
                          );
                        })()}
                      </div>
                    </div>
                    <div className="a3-card-more">
                      <button
                        type="button"
                        className="a3-more-btn"
                        aria-label={t("更多操作", "More actions")}
                        aria-expanded={moreMenuId === note.id}
                        onClick={() =>
                          setMoreMenuId((cur) => (cur === note.id ? null : note.id))
                        }
                      >
                        ⋯
                      </button>
                      {moreMenuId === note.id ? (
                        <div className="a3-more-menu" role="menu">
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => void handleStartEditNote(note)}
                          >
                            {t("编辑", "Edit")}
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setMoreMenuId(null);
                              void copyText(note.body).then((ok) =>
                                setNotice(ok ? t("已复制到剪贴板，请注意隐私安全", "Copied to clipboard; please keep privacy in mind") : t("请手动复制正文", "Please copy the text manually")),
                              );
                            }}
                          >
                            {t("复制正文", "Copy text")}
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            className="danger"
                            onClick={async () => {
                              setMoreMenuId(null);
                              await api.vaultDeleteNote(note.id, note.version);
                              await loadNotes(
                                searchQuery,
                                sessionTokenRef.current,
                                requestGenRef.current,
                              );
                            }}
                          >
                            {t("删除", "Delete")}
                          </button>
                        </div>
                      ) : null}
                    </div>
                  </div>
                  )}
                </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : innerView === "trash" ? (
        /* 5. 私密回收站子页 */
        <div className="vault-trash-view" aria-label={t("私密回收站", "Private Trash")}>
          <div className="vault-subhead">
            <strong>{t(`私密回收站 · ${trashNotes.length} 条`, `Private Trash · ${trashNotes.length} items`)}</strong>
            <button
              type="button"
              className="btn tiny trash-delete-ghost"
              disabled={trashNotes.length === 0 || busy}
              onClick={async () => {
                await api.vaultPurgeTrash();
                await loadTrash(sessionTokenRef.current, requestGenRef.current);
                setNotice(t("已清空私密回收站", "Private Trash emptied"));
              }}
            >
              {t("清空", "Empty")}
            </button>
          </div>
          {trashNotes.length === 0 ? (
            <p className="empty-hint vault-empty">{t("私密回收站是空的。", "Private Trash is empty.")}</p>
          ) : (
            <ul className="notes-list vault-card-list">
              {trashNotes.map((note) => {
                const tintHex = resolveColorDef(note.color || "none", colors)?.hex ?? "transparent";
                return (
                <li
                  key={note.id}
                  className={`a3-card vault-a3-card paper-${note.color || "none"}`}
                  data-paper={note.color || "none"}
                  style={{ "--note-tint": tintHex } as React.CSSProperties}
                >
                  <LongNoteBody
                    text={note.body || t("（加密图片）", "(Encrypted image)")}
                    showOpenWindow={false}
                  />
                  <div className="vault-note-foot">
                    <span className="muted small" title={formatDateTime(note.deletedAt ?? note.updatedAt)}>
                      {t(
                        `${formatStamp(note.deletedAt ?? note.updatedAt, { context: "list" })}删除`,
                        `Deleted ${formatStamp(note.deletedAt ?? note.updatedAt, { context: "list" })}`,
                      )}
                    </span>
                    <button
                      type="button"
                      className="btn tiny trash-restore-btn"
                      onClick={async () => {
                        await api.vaultRestoreNote(note.id);
                        await loadTrash(sessionTokenRef.current, requestGenRef.current);
                        setNotice(t("已恢复到私密空间", "Restored to Private Space"));
                      }}
                    >
                      {t("恢复", "Restore")}
                    </button>
                  </div>
                </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : (
        /* 6. 私密管理子页 */
        <div className="vault-manage-view" aria-label={t("私密空间管理", "Private Space settings")}>
          <div className="vault-manage-card">
            <label className="vault-select-row">
              <span>{t("空闲自动锁定", "Auto-lock when idle")}</span>
              <select
                aria-label={t("私密空间自动锁定时间", "Private Space auto-lock time")}
                value={String(status.idleTimeoutMin)}
                onChange={async (event) => {
                  const next = await api.vaultSetIdleTimeout(Number(event.target.value));
                  setStatus(next);
                  setNotice(t(`已更新为 ${next.idleTimeoutMin} 分钟`, `Updated to ${next.idleTimeoutMin} min`));
                }}
              >
                <option value="1">{t("1 分钟", "1 minute")}</option>
                <option value="3">{t("3 分钟（默认）", "3 minutes (default)")}</option>
                <option value="10">{t("10 分钟", "10 minutes")}</option>
              </select>
            </label>
          </div>

          <div className="vault-manage-card">
            <h4>{t("更换口令", "Change passphrase")}</h4>
            <label className="check-row">
              <input
                type="checkbox"
                checked={changeUseRecovery}
                onChange={(event) => setChangeUseRecovery(event.target.checked)}
              />
              <span>{t("使用恢复密钥验证", "Verify with recovery key")}</span>
            </label>
            <label className="vault-stack-field">
              <span>{changeUseRecovery ? t("当前恢复密钥", "Current recovery key") : t("当前口令", "Current passphrase")}</span>
              <input
                type={changeUseRecovery ? "text" : "password"}
                aria-label={t("当前口令或恢复密钥", "Current passphrase or recovery key")}
                placeholder={changeUseRecovery ? "SJ-XXXX-..." : t("输入当前口令", "Enter current passphrase")}
                value={changeCurrent}
                onChange={(event) => setChangeCurrent(event.target.value)}
              />
            </label>
            <label className="vault-stack-field">
              <span>{t("新口令（至少 6 位）", "New passphrase (at least 6 characters)")}</span>
              <input
                type="password"
                aria-label={t("新口令", "New passphrase")}
                placeholder={t("输入至少 6 位新口令", "Enter a new passphrase of at least 6 characters")}
                value={changeNewPass}
                onChange={(event) => setChangeNewPass(event.target.value)}
              />
            </label>
            <label className="vault-stack-field">
              <span>{t("确认新口令", "Confirm new passphrase")}</span>
              <input
                type="password"
                aria-label={t("确认新口令", "Confirm new passphrase")}
                placeholder={t("再次输入新口令", "Re-enter new passphrase")}
                value={changeConfirmPass}
                onChange={(event) => setChangeConfirmPass(event.target.value)}
              />
            </label>
            <div className="button-row">
              <button
                type="button"
                className="btn tiny primary"
                disabled={busy}
                onClick={() => void handleChangePassphrase()}
              >
                {t("更新口令", "Update passphrase")}
              </button>
            </div>
          </div>

          <div className="vault-manage-card">
            <h4>{t("重新生成恢复密钥", "Regenerate recovery key")}</h4>
            <p className="field-hint">
              {t("验证当前独立口令后仅替换恢复密钥槽，不删除内容。新密钥仅展示一次，旧密钥对当前库立即失效。", "Verifying your current passphrase only replaces the recovery key slot without deleting content. The new key is shown only once, and the old key stops working for this vault immediately.")}
            </p>
            <label className="vault-stack-field">
              <span>{t("当前独立口令", "Current passphrase")}</span>
              <input
                type="password"
                aria-label={t("验证口令以重生成恢复密钥", "Verify passphrase to regenerate recovery key")}
                placeholder={t("输入当前独立口令", "Enter current passphrase")}
                value={regenPassphrase}
                onChange={(event) => setRegenPassphrase(event.target.value)}
              />
            </label>
            <div className="button-row">
              <button
                type="button"
                className="btn tiny"
                disabled={busy || !regenPassphrase.trim()}
                onClick={() => void handleRegenerateRecoveryKey()}
              >
                {t("重新生成恢复密钥", "Regenerate recovery key")}
              </button>
            </div>
          </div>

          <div className="vault-manage-card is-danger">
            <div className="vault-danger-row">
              <span>{t("忘记口令或需彻底重建时", "If you forgot your passphrase or need a full rebuild")}</span>
              <button
                type="button"
                className="btn tiny danger"
                onClick={() => setResetStep(1)}
              >
                {t("重置密钥并清空私密空间", "Reset key and wipe Private Space")}
              </button>
            </div>
          </div>
        </div>
      )}
      </div>

      {isUnlockedNow && !canShowRecoveryKey && innerView === "main" ? (
        <section
          className="compose-slot bento-compose-bottom vault-compose-bottom"
          aria-label={t("私密便签输入区", "Private note composer")}
        >
          <div
            className={`vault-composer-card ${dropTarget === "compose" ? "is-drop-target" : ""}`}
            onDragOver={(event) => handleImageDragOver(event, "compose")}
            onDragLeave={() => setDropTarget((cur) => (cur === "compose" ? null : cur))}
            onDrop={(event) => handleImageDrop(event, "compose")}
          >
            {hasOrdinaryDraft ? (
              <p className="vault-ordinary-hint">{t("普通草稿仍保留，私密便签单独保存", "Your regular draft is still kept; private notes are saved separately")}</p>
            ) : null}
            <textarea
              ref={composeInputRef}
              rows={1}
              aria-label={t("私密便签正文", "Private note body")}
              placeholder={t("记一条私密便签…", "Write a private note…")}
              value={composeBody}
              disabled={submitting}
              onPaste={handlePasteInCompose}
              onKeyDown={handleComposeKeyDown}
              onChange={(event) => {
                const raw = event.target.value;
                const caret = event.target.selectionStart ?? raw.length;
                const native = event.nativeEvent as InputEvent;
                const shorthand = !native?.isComposing
                  ? autoConvertChecklistShorthand(composeBody, raw, caret)
                  : null;
                const next = shorthand ? shorthand.nextValue : raw;
                setComposeBody(next);
                scheduleComposeDraftSave(next, composeColor);
                requestAnimationFrame(() => {
                  const el = composeInputRef.current;
                  if (!el) return;
                  if (shorthand) el.setSelectionRange(shorthand.caret, shorthand.caret);
                  syncAutoHeight(el, 36, 160);
                });
              }}
            />
            {composeAttachments.length > 0 ? (
              <ul className="vault-draft-atts" aria-label={t("私密草稿加密附件", "Encrypted attachments in private draft")}>
                {composeAttachments.map((att) => {
                  return (
                    <li key={att.id} className="vault-draft-att-item">
                      {renderThumbnail(att, true)}
                      <button
                        type="button"
                        className="vault-draft-att-remove"
                        aria-label={t(`移除 ${att.originalName}`, `Remove ${att.originalName}`)}
                        title={t("移除加密图片", "Remove encrypted image")}
                        onClick={async () => {
                          await api.vaultDeleteAttachment(att.id);
                          setComposeAttachments((prevList) =>
                            prevList.filter((a) => a.id !== att.id),
                          );
                        }}
                      >
                        ×
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : null}
            {voiceRecording ? (
              <div className="voice-rec-bar" role="region" aria-label={t("私密语音录音控制条", "Private voice recording controls")}>
                <div className="voice-rec-left">
                  <span
                    className={`voice-rec-dot ${voicePaused ? "is-paused" : ""}`}
                    aria-hidden="true"
                  />
                  <span className="voice-wave-bars" aria-hidden="true">
                    {[0.45, 0.85, 1.0, 0.7, 0.5].map((weight, idx) => (
                      <span
                        key={idx}
                        className="voice-wave-bar"
                        style={{
                          transform: `scaleY(${
                            voicePaused
                              ? 0.22
                              : Math.max(0.22, Math.min(1, 0.24 + voiceLevel * weight * 1.4))
                          })`,
                        }}
                      />
                    ))}
                  </span>
                  <span className="voice-rec-timer" aria-live="off">
                    {formatVaultVoiceTimer(voiceElapsedMs)} / {formatVaultVoiceTimer(voiceMaxDurationMs)}
                  </span>
                </div>
                <div className="voice-rec-actions">
                  <button
                    type="button"
                    className="btn tiny"
                    disabled={voiceBusy}
                    onClick={() => void toggleVaultVoicePause()}
                  >
                    {voicePaused ? t("继续", "Resume") : t("暂停", "Pause")}
                  </button>
                  <button
                    type="button"
                    className="btn tiny"
                    disabled={voiceBusy}
                    onClick={() => void cancelVaultVoiceRecording()}
                  >
                    {t("取消", "Cancel")}
                  </button>
                  <button
                    type="button"
                    className="btn tiny primary"
                    disabled={voiceBusy}
                    onClick={() => void finishVaultVoiceRecording()}
                  >
                    {t("完成", "Done")}
                  </button>
                </div>
              </div>
            ) : null}
            <div className="composer-tools vault-unified-tools" role="toolbar" aria-label={t("私密输入工具", "Private composer tools")}>
              <div className="shot-split">
                <button
                  type="button"
                  className="tool shot-main"
                  title={t("截图并加密保存", "Capture and save encrypted")}
                  aria-label={t("私密截图", "Private screenshot")}
                  disabled={busy || busyScreenshot || submitting}
                  onClick={() => void handleCapturePrivateScreenshot("compose")}
                >
                  <Icon name="scan" />
                </button>
                {caps.platform !== "harmonyos-mobile" ? (
                  <button
                    type="button"
                    className="tool shot-caret"
                    title={t("选择本地图片并加密保存", "Choose a local image and save encrypted")}
                    aria-label={t("添加加密图片", "Add encrypted image")}
                    disabled={busy || busyScreenshot || submitting}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    ▾
                  </button>
                ) : null}
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  hidden
                  onChange={(event: ChangeEvent<HTMLInputElement>) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (file) void handleAttachFile(file, "compose");
                  }}
                />
              </div>
              {caps.supportsVoiceInput && voiceEnabled ? (
                <button
                  type="button"
                  className={`tool voice-btn ${voiceRecording ? "is-recording" : ""}`}
                  title={
                    voiceRecording
                      ? t("结束并转写录音", "Stop and transcribe recording")
                      : t("私密语音输入（本地离线转写，不落明文音频）", "Private voice input (local offline transcription; no plaintext audio saved)")
                  }
                  aria-label={voiceRecording ? t("结束录音", "Stop recording") : t("私密语音输入", "Private voice input")}
                  aria-pressed={voiceRecording}
                  disabled={busy || voiceBusy || submitting}
                  onClick={() => {
                    if (voiceRecording) {
                      void finishVaultVoiceRecording();
                    } else {
                      void startVaultVoiceRecording();
                    }
                  }}
                >
                  <VaultMicIcon />
                </button>
              ) : null}
              <button
                type="button"
                className="tool checklist-btn"
                title={t("切换清单（行首 [] + 空格也可）", "Toggle checklist (or type [] + Space at line start)")}
                aria-label={t("切换清单", "Toggle checklist")}
                disabled={submitting}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  const ta = composeInputRef.current;
                  const s = ta?.selectionStart ?? composeBody.length;
                  const e = ta?.selectionEnd ?? s;
                  const { nextText, nextStart, nextEnd } = toggleSelectionChecklist(composeBody, s, e);
                  if (nextText !== composeBody) {
                    setComposeBody(nextText);
                    scheduleComposeDraftSave(nextText, composeColor);
                  }
                  requestAnimationFrame(() => {
                    const el = composeInputRef.current;
                    if (!el) return;
                    el.focus();
                    el.setSelectionRange(nextStart, nextEnd);
                    syncAutoHeight(el, 36, 160);
                  });
                }}
              >
                <Icon name="checklist" />
              </button>
              <ColorPicker
                color={composeColor}
                colors={colors}
                display={colorDisplay}
                className="vault-color-picker"
                onChange={(next) => {
                  setComposeColor(next);
                  scheduleComposeDraftSave(composeBody, next);
                }}
              />
              <span className="tools-spacer" aria-hidden="true" />
              <button
                type="button"
                className="tool primary save-btn vault-save-btn"
                aria-label={t("保存", "Save")}
                title={t("保存私密便签（Enter）", "Save private note (Enter)")}
                disabled={submitting}
                onClick={() => void handleSaveCompose()}
              >
                <Icon name="enter" />
              </button>
            </div>
          </div>
        </section>
      ) : null}

      {/* 两次独立确认：均默认聚焦「取消」，Esc 立即取消 */}
      {resetStep === 1 ? (
        <div className="modal-backdrop" role="presentation">
          <div className="modal vault-confirm" role="alertdialog" aria-label={t("重置私密空间第一次确认", "Reset Private Space first confirmation")}>
            <h3>{t("重置密钥并清空私密空间", "Reset key and wipe Private Space")}</h3>
            <p>
              {t("重置会删除本机当前私密空间的全部便签、附件、草稿和私密回收站内容。普通便签不受影响。", "Resetting will delete all notes, attachments, drafts, and Private Trash contents in Private Space on this device. Regular sticky notes are unaffected.")}
            </p>
            <div className="button-row">
              <button
                ref={resetCancelRef}
                type="button"
                className="btn tiny"
                onClick={() => setResetStep(0)}
              >
                {t("取消", "Cancel")}
              </button>
              <button
                type="button"
                className="btn tiny danger"
                onClick={() => setResetStep(2)}
              >
                {t("继续重置", "Continue reset")}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {resetStep === 2 ? (
        <div className="modal-backdrop" role="presentation">
          <div className="modal vault-confirm" role="alertdialog" aria-label={t("重置私密空间第二次确认", "Reset Private Space second confirmation")}>
            <h3>{t("最终确认：清空并重置密钥", "Final confirmation: wipe and reset key")}</h3>
            <p>
              {t("确定清空并重置密钥？此操作无法撤销。已有备份不会删除，恢复旧备份仍需当时的口令或恢复密钥。", "Wipe and reset the key? This action cannot be undone. Existing backups will not be deleted; restoring an old backup still requires the passphrase or recovery key from that time.")}
            </p>
            <div className="button-row">
              <button
                ref={resetCancelRef}
                type="button"
                className="btn tiny"
                disabled={busy}
                onClick={() => setResetStep(0)}
              >
                {t("取消", "Cancel")}
              </button>
              <button
                type="button"
                className="btn tiny danger"
                disabled={busy}
                onClick={() => void handleFinalResetAndWipe()}
              >
                {t("确认删除并重置", "Confirm delete and reset")}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

/** 兼容包装：保留给旧测试或弹窗调用；主页统一视图已直接挂载 `PrivateVaultPanel`。 */
export function PrivateVaultModal({
  open,
  initialView = "list",
  hasOrdinaryDraft = false,
  onClose,
}: PrivateVaultModalProps) {
  if (!open) return null;
  return (
    <div
      className="modal-backdrop vault-backdrop"
      role="presentation"
      onClick={onClose}
    >
      <section
        className="modal vault-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t("私密空间", "Private Space")}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
      >
        <header className="modal-head vault-head">
          <div className="vault-title-group">
            <strong>{t("私密空间", "Private Space")}</strong>
          </div>
          <div className="button-row">
            <button type="button" className="btn tiny" onClick={onClose}>
              {t("关闭", "Close")}
            </button>
          </div>
        </header>
        <PrivateVaultPanel
          active={open}
          initialView={initialView}
          hasOrdinaryDraft={hasOrdinaryDraft}
        />
      </section>
    </div>
  );
}

export default PrivateVaultModal;
