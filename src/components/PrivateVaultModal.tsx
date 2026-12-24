import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
  type MutableRefObject,
} from "react";
import { api, events } from "../ipc/client";
import type {
  PrivateAttachmentInfo,
  PrivateAttachmentPreview,
  PrivateNote,
  VaultStatus,
} from "../ipc/types";
import { copyText } from "../lib/clipboard";
import {
  insertNewlineAtSelection,
  isCtrlNewlineKey,
  isPlainEnterSubmitKey,
  isShiftNewlineKey,
} from "../lib/editorKeys";
import { errorText } from "../lib/errors";
import { formatDateTime } from "../lib/format";
import { LongNoteBody } from "./LongNoteBody";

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

function VaultImageIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <circle cx="8.5" cy="9.5" r="1.5" />
      <path d="m21 15-4.5-4.5a1.5 1.5 0 0 0-2.1 0L6 19" />
    </svg>
  );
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
const PRIVATE_COLORS = [
  { id: "none", label: "无色", dot: "transparent" },
  { id: "coral", label: "珊瑚红", dot: "#f28b82" },
  { id: "amber", label: "杏黄", dot: "#fbbc04" },
  { id: "mint", label: "薄荷绿", dot: "#34a853" },
  { id: "blue", label: "雾蓝", dot: "#4285f4" },
] as const;

function editDraftKey(noteId: string): string {
  return `${PRIVATE_EDIT_PREFIX}${noteId}`;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("读取图片失败"));
    };
    reader.onerror = () => reject(new Error("读取图片失败"));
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
  const [editingNote, setEditingNote] = useState<PrivateNote | null>(null);
  const [moreMenuId, setMoreMenuId] = useState<string | null>(null);

  // 私密新建/编辑草稿状态（只走后端加密草稿，绝不写普通草稿或 localStorage）
  const [composeBody, setComposeBody] = useState("");
  const [composeColor, setComposeColor] = useState("none");
  const [composeAttachments, setComposeAttachments] = useState<PrivateAttachmentInfo[]>([]);
  const [previews, setPreviews] = useState<Record<string, PrivateAttachmentPreview>>({});
  const [submitting, setSubmitting] = useState(false);
  const [draftDirty, setDraftDirty] = useState(false);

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
  const composeInputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const latestDraftRef = useRef({
    body: "",
    color: "none",
    dirty: false,
    editingNote: null as PrivateNote | null,
    unlocked: false,
  });

  latestDraftRef.current = {
    body: composeBody,
    color: composeColor,
    dirty: draftDirty,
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
    setRecoveryToConfirm(null);
    setNotes([]);
    setTrashNotes([]);
    setSearchQuery("");
    setEditingNote(null);
    setMoreMenuId(null);
    setComposeBody("");
    setComposeColor("none");
    setComposeAttachments([]);
    setPreviews({});
    setDraftDirty(false);
    setPassphrase("");
    setConfirmPass("");
    setChangeCurrent("");
    setChangeNewPass("");
    setChangeConfirmPass("");
    setRegenPassphrase("");
    setResetStep(0);
    setInnerView("main");
  }, []);

  const currentDraftOwnerKey = useCallback(
    (editing: PrivateNote | null) => (editing ? editDraftKey(editing.id) : PRIVATE_DRAFT_KEY),
    [],
  );

  const flushPendingDraft = useCallback(async (): Promise<boolean> => {
    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    const snap = latestDraftRef.current;
    if (!snap.unlocked || !snap.dirty) return true;
    const ownerKey = currentDraftOwnerKey(snap.editingNote);
    const baseVersion = snap.editingNote ? snap.editingNote.version : undefined;
    try {
      await api.vaultSaveDraft(ownerKey, snap.body, snap.color, baseVersion);
      if (mountedRef.current) setDraftDirty(false);
      return true;
    } catch (err) {
      if (mountedRef.current) {
        setError(`加密草稿暂存失败：${errorText(err)}，请重试或手动保存`);
      }
      return false;
    }
  }, [currentDraftOwnerKey]);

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
      setError(`读取私密便签失败：${errorText(err)}`);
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
      setError(`读取私密回收站失败：${errorText(err)}`);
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
      setError(`读取私密空间状态失败：${errorText(err)}`);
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
        setNotice("私密空间已锁定");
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
      void loadNotes("", st.sessionToken, gen);
      void loadComposeDraft(st.sessionToken, gen);
      if (initialView === "compose") {
        window.setTimeout(() => composeInputRef.current?.focus(), 0);
      }
    });
  }, [active, initialView, refreshStatus, loadComposeDraft, loadNotes, clearUnlockedMemoryState]);

  // 内存搜索实时覆盖全部活动私密记录（永不进入普通搜索）
  useEffect(() => {
    if (!active || !status?.unlocked || sessionTokenRef.current <= 0 || innerView !== "main") {
      return;
    }
    const token = sessionTokenRef.current;
    const gen = requestGenRef.current;
    void loadNotes(searchQuery, token, gen);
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

  // Esc 优先退出重置确认弹窗 / 更多菜单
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
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, resetStep, moreMenuId]);

  // 加密草稿防抖落盘（新建 private:compose 与编辑 private:edit:<id> 各自独立加密保存）
  const schedulePrivateDraftSave = useCallback(
    (nextBody: string, nextColor: string, nextEditing: PrivateNote | null = editingNote) => {
      if (!status?.unlocked || sessionTokenRef.current <= 0) return;
      setDraftDirty(true);
      if (draftTimerRef.current !== null) {
        window.clearTimeout(draftTimerRef.current);
      }
      const token = sessionTokenRef.current;
      const gen = requestGenRef.current;
      const ownerKey = currentDraftOwnerKey(nextEditing);
      const baseVersion = nextEditing ? nextEditing.version : undefined;
      draftTimerRef.current = window.setTimeout(() => {
        if (gen !== requestGenRef.current || token !== sessionTokenRef.current) return;
        void api
          .vaultSaveDraft(ownerKey, nextBody, nextColor, baseVersion)
          .then(() => {
            if (mountedRef.current && gen === requestGenRef.current && token === sessionTokenRef.current) {
              setDraftDirty(false);
            }
          })
          .catch(() => {
            if (mountedRef.current && gen === requestGenRef.current && token === sessionTokenRef.current) {
              setError("加密草稿暂存失败，最新修改可能未保存，请重试保存");
            }
          });
      }, 300);
    },
    [currentDraftOwnerKey, editingNote, status?.unlocked],
  );

  const loadAttachmentPreview = useCallback(async (attId: string) => {
    const token = sessionTokenRef.current;
    const gen = requestGenRef.current;
    if (token <= 0) return;
    try {
      const preview = await api.vaultReadAttachmentPreview(attId);
      if (!mountedRef.current || gen !== requestGenRef.current || token !== sessionTokenRef.current) {
        return;
      }
      setPreviews((prev) => ({ ...prev, [attId]: preview }));
    } catch (err) {
      if (!mountedRef.current || gen !== requestGenRef.current || token !== sessionTokenRef.current) {
        return;
      }
      setError(`读取加密图片失败：${errorText(err)}`);
    }
  }, []);

  const handleInitVault = async () => {
    setError(null);
    if (passphrase.length < 6) {
      setError("独立口令至少需要 6 个字符");
      return;
    }
    if (passphrase !== confirmPass) {
      setError("两次输入的口令不一致");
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
      setError(`初始化私密空间失败：${errorText(err)}`);
    } finally {
      if (mountedRef.current && gen === requestGenRef.current) setBusy(false);
    }
  };

  const handleUnlock = async () => {
    setError(null);
    setNotice(null);
    if (!passphrase.trim()) {
      setError(useRecovery ? "请输入恢复密钥" : "请输入独立口令");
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
      await Promise.all([
        loadNotes("", next.sessionToken, gen),
        loadComposeDraft(next.sessionToken, gen),
      ]);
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
      setNotice("私密空间已锁定");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleAttachFile = async (file: File) => {
    if (!status?.unlocked || sessionTokenRef.current <= 0) return;
    const token = sessionTokenRef.current;
    const gen = requestGenRef.current;
    setError(null);
    setBusy(true);
    try {
      const dataUrl = await fileToBase64(file);
      const ownerKey = currentDraftOwnerKey(editingNote);
      const info = await api.vaultAddAttachmentBytes(
        null,
        ownerKey,
        file.name || "private.png",
        dataUrl,
      );
      if (!mountedRef.current || gen !== requestGenRef.current || token !== sessionTokenRef.current) {
        return;
      }
      setComposeAttachments((prev) => [...prev, info]);
      void loadAttachmentPreview(info.id);
    } catch (err) {
      if (!mountedRef.current || gen !== requestGenRef.current || token !== sessionTokenRef.current) {
        return;
      }
      setError(`添加加密图片失败：${errorText(err)}`);
    } finally {
      if (mountedRef.current && gen === requestGenRef.current) setBusy(false);
    }
  };

  const handlePasteInCompose = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = event.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) {
          event.preventDefault();
          void handleAttachFile(file);
          return;
        }
      }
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
      if (editingNote) {
        const ownerKey = editDraftKey(editingNote.id);
        await api.vaultUpdateNote(
          editingNote.id,
          editingNote.version,
          composeBody,
          composeColor,
          ownerKey,
        );
        if (!mountedRef.current || gen !== requestGenRef.current || token !== sessionTokenRef.current) {
          return;
        }
        setEditingNote(null);
        setComposeBody("");
        setComposeColor("none");
        setComposeAttachments([]);
        setDraftDirty(false);
        setNotice("已加密保存");
        await loadNotes(searchQuery, token, gen);
      } else {
        await api.vaultCreateNote(composeBody, composeColor, PRIVATE_DRAFT_KEY);
        if (!mountedRef.current || gen !== requestGenRef.current || token !== sessionTokenRef.current) {
          return;
        }
        setComposeBody("");
        setComposeColor("none");
        setComposeAttachments([]);
        setDraftDirty(false);
        setNotice("已加密保存");
        await loadNotes(searchQuery, token, gen);
      }
    } catch (err) {
      if (!mountedRef.current || gen !== requestGenRef.current || token !== sessionTokenRef.current) {
        return;
      }
      setError(`保存私密便签失败：${errorText(err)}`);
    } finally {
      if (mountedRef.current && gen === requestGenRef.current) setSubmitting(false);
    }
  }, [composeBody, composeColor, editingNote, loadNotes, searchQuery, status?.unlocked, submitting]);

  const handleStartEditNote = async (note: PrivateNote) => {
    const flushed = await flushPendingDraft();
    if (!flushed) return;
    setMoreMenuId(null);
    setEditingNote(note);
    setError(null);
    const token = sessionTokenRef.current;
    const gen = requestGenRef.current;
    try {
      const existingDraft = await api.vaultGetDraft(editDraftKey(note.id));
      if (!mountedRef.current || gen !== requestGenRef.current || token !== sessionTokenRef.current) {
        return;
      }
      if (existingDraft && (existingDraft.body.trim() || existingDraft.attachments.length > 0)) {
        setComposeBody(existingDraft.body);
        setComposeColor(existingDraft.color || note.color || "none");
        setComposeAttachments(
          existingDraft.attachments.length > 0 ? existingDraft.attachments : note.attachments,
        );
      } else {
        setComposeBody(note.body);
        setComposeColor(note.color || "none");
        setComposeAttachments(note.attachments);
      }
    } catch {
      setComposeBody(note.body);
      setComposeColor(note.color || "none");
      setComposeAttachments(note.attachments);
    }
    setDraftDirty(false);
    window.setTimeout(() => composeInputRef.current?.focus(), 0);
  };

  const handleCancelEdit = async () => {
    const editing = editingNote;
    setEditingNote(null);
    if (editing) {
      await api.vaultDeleteDraft(editDraftKey(editing.id)).catch(() => undefined);
    }
    await loadComposeDraft(sessionTokenRef.current, requestGenRef.current);
  };

  const handleComposeKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (isPlainEnterSubmitKey(event)) {
      event.preventDefault();
      if (!submitting) void handleSaveCompose();
    } else if (isCtrlNewlineKey(event) || isShiftNewlineKey(event)) {
      event.preventDefault();
      const target = event.currentTarget;
      const { nextValue, caret } = insertNewlineAtSelection(target, composeBody);
      setComposeBody(nextValue);
      schedulePrivateDraftSave(nextValue, composeColor);
      window.setTimeout(() => {
        target.setSelectionRange(caret, caret);
      }, 0);
    } else if (event.key === "Escape") {
      event.preventDefault();
      void flushPendingDraft();
    }
  };

  const handleChangePassphrase = async () => {
    setError(null);
    setNotice(null);
    if (changeNewPass.length < 6) {
      setError("新口令至少需要 6 个字符");
      return;
    }
    if (changeNewPass !== changeConfirmPass) {
      setError("两次输入的新口令不一致");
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
      setNotice("口令已更新");
    } catch (err) {
      if (!mountedRef.current || gen !== requestGenRef.current) return;
      setError(`更换口令失败：${errorText(err)}`);
    } finally {
      if (mountedRef.current && gen === requestGenRef.current) setBusy(false);
    }
  };

  const handleRegenerateRecoveryKey = async () => {
    setError(null);
    setNotice(null);
    if (!regenPassphrase.trim()) {
      setError("请输入当前独立口令以重新生成恢复密钥");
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
      setNotice("已重新生成恢复密钥，旧恢复密钥对当前库已失效");
    } catch (err) {
      if (!mountedRef.current || gen !== requestGenRef.current) return;
      setError(`重新生成恢复密钥失败：${errorText(err)}`);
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
      setNotice("已清空本机私密空间并重置密钥，请设置新口令");
    } catch (err) {
      if (!mountedRef.current) return;
      setError(`重置私密空间失败：${errorText(err)}`);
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
    <section className="vault-inline-root" aria-label="私密空间">
      {!hideHeaderLock && isUnlockedNow ? (
        <div className="vault-inline-topbar">
          {innerView !== "main" ? (
            <button
              type="button"
              className="btn tiny"
              onClick={() => setInnerView("main")}
            >
              返回私密
            </button>
          ) : (
            <span className="vault-space-label">
              <VaultLockIcon size={14} /> 私密空间
            </span>
          )}
          <button
            type="button"
            className="btn tiny"
            disabled={busy}
            onClick={() => void handleLock()}
          >
            锁定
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

      {/* 1. 仅当已解锁且会话有效时展示一次性恢复密钥 */}
      {canShowRecoveryKey ? (
        <div className="vault-panel" aria-label="保存恢复密钥">
          <h3>请立即妥善保存恢复密钥</h3>
          <p className="field-hint">
            此恢复密钥仅展示这一次，请离线妥善保存。锁定或离开私密空间后将不再显示。
          </p>
          <code className="vault-recovery-code" aria-label="一次性恢复密钥">
            {recoveryToConfirm}
          </code>
          <div className="button-row">
            <button
              type="button"
              className="btn tiny"
              onClick={() => {
                if (!isUnlockedNow || !recoveryToConfirm) return;
                void copyText(recoveryToConfirm).then((ok) =>
                  setNotice(ok ? "已复制恢复密钥，请妥善保管并尽快清空剪贴板" : "请手动复制恢复密钥"),
                );
              }}
            >
              复制恢复密钥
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
              我已妥善保存恢复密钥
            </button>
          </div>
        </div>
      ) : !status?.initialized ? (
        /* 2. 首次初始化设置独立口令 */
        <div className="vault-panel" aria-label="设置私密空间口令">
          <h3>设置独立口令</h3>
          <label className="field-row field-row-stack">
            <span>独立口令（至少 6 位）</span>
            <input
              type="password"
              aria-label="设置独立口令"
              value={passphrase}
              disabled={busy}
              onChange={(event) => setPassphrase(event.target.value)}
            />
          </label>
          <label className="field-row field-row-stack">
            <span>确认口令</span>
            <input
              type="password"
              aria-label="确认独立口令"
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
          <div className="button-row">
            <button
              type="button"
              className="btn tiny primary"
              disabled={busy}
              onClick={() => void handleInitVault()}
            >
              启用私密空间
            </button>
          </div>
        </div>
      ) : !isUnlockedNow ? (
        /* 3. 锁定态解锁卡片（不展示任何数量、标题、缩略图或历史查询） */
        <div className="vault-panel vault-lock-card" aria-label="解锁私密空间">
          <div className="vault-lock-icon-box" aria-hidden="true">
            <VaultLockIcon size={22} />
          </div>
          <h3>{useRecovery ? "使用恢复密钥解锁" : "私密空间已锁定"}</h3>
          <label className="field-row field-row-stack vault-stack-field">
            <span>{useRecovery ? "恢复密钥" : "独立口令"}</span>
            <input
              type={useRecovery ? "text" : "password"}
              aria-label={useRecovery ? "输入恢复密钥" : "输入独立口令"}
              placeholder={useRecovery ? "SJ-XXXX-..." : "输入独立口令"}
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
            解锁
          </button>
          <div className="vault-lock-foot">
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                setUseRecovery((prev) => !prev);
                setPassphrase("");
                setError(null);
              }}
            >
              {useRecovery ? "改用口令解锁" : "用恢复密钥解锁"}
            </button>
            <button
              type="button"
              className="link-btn vault-danger-link"
              onClick={() => setResetStep(1)}
            >
              忘记口令 / 重置密钥并清空
            </button>
          </div>
        </div>
      ) : innerView === "main" ? (
        /* 4. 已解锁主视图：上方圆角私密输入框 + 中间单行搜索条与图标 + 下方主页同款卡片流 */
        <div className="vault-unlocked">
          <div className="vault-composer-card" aria-label="私密便签输入区">
            {editingNote ? (
              <div className="vault-editing-bar">
                <span>正在编辑私密便签</span>
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => void handleCancelEdit()}
                >
                  取消编辑
                </button>
              </div>
            ) : hasOrdinaryDraft ? (
              <p className="vault-ordinary-hint">原草稿仍在普通区</p>
            ) : null}
            <textarea
              ref={composeInputRef}
              rows={3}
              aria-label="私密便签正文"
              placeholder="记一条私密便签…"
              value={composeBody}
              disabled={submitting}
              onPaste={handlePasteInCompose}
              onKeyDown={handleComposeKeyDown}
              onChange={(event) => {
                const next = event.target.value;
                setComposeBody(next);
                schedulePrivateDraftSave(next, composeColor);
              }}
            />
            {composeAttachments.length > 0 ? (
              <ul className="vault-att-list" aria-label="私密草稿加密附件">
                {composeAttachments.map((att) => (
                  <li key={att.id}>
                    <span>{att.originalName}</span>
                    <button
                      type="button"
                      className="link-btn"
                      onClick={async () => {
                        await api.vaultDeleteAttachment(att.id);
                        setComposeAttachments((prev) => prev.filter((a) => a.id !== att.id));
                      }}
                    >
                      移除
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="vault-compose-bar">
              <div className="vault-compose-tools">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  hidden
                  onChange={(event: ChangeEvent<HTMLInputElement>) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (file) void handleAttachFile(file);
                  }}
                />
                <button
                  type="button"
                  className="vault-icon-btn"
                  title="添加加密图片"
                  aria-label="添加加密图片"
                  disabled={busy}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <VaultImageIcon />
                </button>
                <div className="vault-colors" role="group" aria-label="私密便签颜色">
                  {PRIVATE_COLORS.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      aria-label={`私密颜色 ${c.label}`}
                      aria-pressed={composeColor === c.id}
                      className={`vault-color-dot ${composeColor === c.id ? "is-active" : ""}`}
                      style={{ backgroundColor: c.dot }}
                      onClick={() => {
                        setComposeColor(c.id);
                        schedulePrivateDraftSave(composeBody, c.id);
                      }}
                    />
                  ))}
                </div>
              </div>
              <button
                type="button"
                className="btn tiny primary"
                disabled={submitting}
                onClick={() => void handleSaveCompose()}
              >
                保存
              </button>
            </div>
          </div>

          <div className="vault-search-toolbar">
            <input
              type="search"
              aria-label="在私密空间中搜索"
              placeholder="搜索私密便签…"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
            <button
              type="button"
              className="vault-icon-btn"
              title="私密回收站"
              aria-label="私密回收站"
              onClick={() => setInnerView("trash")}
            >
              <VaultTrashIcon />
            </button>
            <button
              type="button"
              className="vault-icon-btn"
              title="私密管理"
              aria-label="私密管理"
              onClick={() => setInnerView("manage")}
            >
              <VaultGearIcon />
            </button>
          </div>

          {notes.length === 0 ? (
            <p className="empty-hint vault-empty">
              {searchQuery.trim() ? "没有匹配的私密便签。" : "还没有私密便签。"}
            </p>
          ) : (
            <ul className="notes-list vault-card-list" aria-label="私密便签列表">
              {notes.map((note) => (
                <li
                  key={note.id}
                  className={`a3-card vault-a3-card color-${note.color || "none"}`}
                >
                  <div className="a3-card-head">
                    <div className="a3-card-main">
                      <LongNoteBody
                        text={note.body || "（加密图片）"}
                        showOpenWindow={false}
                      />
                      {note.attachments.length > 0 ? (
                        <div className="vault-note-atts">
                          {note.attachments.map((att) => {
                            const prev = previews[att.id];
                            return (
                              <div key={att.id} className="vault-att-chip">
                                {prev ? (
                                  <img
                                    src={prev.dataUrl}
                                    alt={att.originalName}
                                    className="vault-att-thumb"
                                  />
                                ) : (
                                  <button
                                    type="button"
                                    className="btn tiny"
                                    onClick={() => void loadAttachmentPreview(att.id)}
                                  >
                                    查看 · {att.originalName}
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      ) : null}
                      <div className="vault-card-meta">
                        <span>{formatDateTime(note.updatedAt)}</span>
                      </div>
                    </div>
                    <div className="a3-card-more">
                      <button
                        type="button"
                        className="a3-more-btn"
                        aria-label="更多操作"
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
                            编辑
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
                            删除
                          </button>
                        </div>
                      ) : null}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : innerView === "trash" ? (
        /* 5. 私密回收站子页 */
        <div className="vault-trash-view" aria-label="私密回收站">
          <div className="vault-subhead">
            <strong>私密回收站 · {trashNotes.length} 条</strong>
            <button
              type="button"
              className="btn tiny danger"
              disabled={trashNotes.length === 0 || busy}
              onClick={async () => {
                await api.vaultPurgeTrash();
                await loadTrash(sessionTokenRef.current, requestGenRef.current);
                setNotice("已清空私密回收站");
              }}
            >
              清空
            </button>
          </div>
          {trashNotes.length === 0 ? (
            <p className="empty-hint vault-empty">私密回收站是空的。</p>
          ) : (
            <ul className="notes-list vault-card-list">
              {trashNotes.map((note) => (
                <li
                  key={note.id}
                  className={`a3-card vault-a3-card color-${note.color || "none"}`}
                >
                  <LongNoteBody
                    text={note.body || "（加密图片）"}
                    showOpenWindow={false}
                  />
                  <div className="vault-note-foot">
                    <span className="muted small">
                      删除于 {formatDateTime(note.deletedAt ?? note.updatedAt)}
                    </span>
                    <button
                      type="button"
                      className="btn tiny"
                      onClick={async () => {
                        await api.vaultRestoreNote(note.id);
                        await loadTrash(sessionTokenRef.current, requestGenRef.current);
                        setNotice("已恢复到私密空间");
                      }}
                    >
                      恢复
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        /* 6. 私密管理子页 */
        <div className="vault-manage-view" aria-label="私密空间管理">
          <div className="vault-manage-card">
            <label className="field-row">
              <span>空闲自动锁定</span>
              <select
                aria-label="私密空间自动锁定时间"
                value={String(status.idleTimeoutMin)}
                onChange={async (event) => {
                  const next = await api.vaultSetIdleTimeout(Number(event.target.value));
                  setStatus(next);
                  setNotice(`已更新为 ${next.idleTimeoutMin} 分钟`);
                }}
              >
                <option value="1">1 分钟</option>
                <option value="3">3 分钟（默认）</option>
                <option value="10">10 分钟</option>
              </select>
            </label>
          </div>

          <div className="vault-manage-card">
            <h4>更换口令</h4>
            <label className="check-row">
              <input
                type="checkbox"
                checked={changeUseRecovery}
                onChange={(event) => setChangeUseRecovery(event.target.checked)}
              />
              <span>使用恢复密钥验证</span>
            </label>
            <label className="field-row field-row-stack vault-stack-field">
              <span>{changeUseRecovery ? "当前恢复密钥" : "当前口令"}</span>
              <input
                type={changeUseRecovery ? "text" : "password"}
                aria-label="当前口令或恢复密钥"
                value={changeCurrent}
                onChange={(event) => setChangeCurrent(event.target.value)}
              />
            </label>
            <label className="field-row field-row-stack vault-stack-field">
              <span>新口令（至少 6 位）</span>
              <input
                type="password"
                aria-label="新口令"
                value={changeNewPass}
                onChange={(event) => setChangeNewPass(event.target.value)}
              />
            </label>
            <label className="field-row field-row-stack vault-stack-field">
              <span>确认新口令</span>
              <input
                type="password"
                aria-label="确认新口令"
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
                更新口令
              </button>
            </div>
          </div>

          <div className="vault-manage-card">
            <h4>重新生成恢复密钥</h4>
            <p className="field-hint">
              验证当前独立口令后仅替换恢复密钥槽，不删除内容。新密钥仅展示一次，旧密钥对当前库立即失效。
            </p>
            <label className="field-row field-row-stack vault-stack-field">
              <span>当前独立口令</span>
              <input
                type="password"
                aria-label="验证口令以重生成恢复密钥"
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
                重新生成恢复密钥
              </button>
            </div>
          </div>

          <div className="vault-manage-card is-danger">
            <div className="vault-danger-row">
              <span>忘记口令或需彻底重建时</span>
              <button
                type="button"
                className="btn tiny danger"
                onClick={() => setResetStep(1)}
              >
                重置密钥并清空私密空间
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 两次独立确认：均默认聚焦「取消」，Esc 立即取消 */}
      {resetStep === 1 ? (
        <div className="modal-backdrop" role="presentation">
          <div className="modal vault-confirm" role="alertdialog" aria-label="重置私密空间第一次确认">
            <h3>重置密钥并清空私密空间</h3>
            <p>
              重置会删除本机当前私密空间的全部便签、附件、草稿和私密回收站内容。普通便签不受影响。
            </p>
            <div className="button-row">
              <button
                ref={resetCancelRef}
                type="button"
                className="btn tiny"
                onClick={() => setResetStep(0)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn tiny danger"
                onClick={() => setResetStep(2)}
              >
                继续重置
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {resetStep === 2 ? (
        <div className="modal-backdrop" role="presentation">
          <div className="modal vault-confirm" role="alertdialog" aria-label="重置私密空间第二次确认">
            <h3>最终确认：清空并重置密钥</h3>
            <p>
              确定清空并重置密钥？此操作无法撤销。已有备份不会删除，恢复旧备份仍需当时的口令或恢复密钥。
            </p>
            <div className="button-row">
              <button
                ref={resetCancelRef}
                type="button"
                className="btn tiny"
                disabled={busy}
                onClick={() => setResetStep(0)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn tiny danger"
                disabled={busy}
                onClick={() => void handleFinalResetAndWipe()}
              >
                确认删除并重置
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
        aria-label="私密空间"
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
            <strong>私密空间</strong>
          </div>
          <div className="button-row">
            <button type="button" className="btn tiny" onClick={onClose}>
              关闭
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
