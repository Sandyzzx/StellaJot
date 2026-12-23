import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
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

export interface PrivateVaultModalProps {
  open: boolean;
  /** 打开后的默认子视图："compose"（从锁图标新建）或 "list"（从侧栏「私密」进入）。 */
  initialView?: "compose" | "list";
  /** 是否来自独立快捷浮窗：保存成功后收起并上锁（§5.1）。 */
  fromQuickBar?: boolean;
  /** 普通输入框当前是否已有未提交内容：首次显示「这里从新内容开始加密，原来的草稿仍在普通区」。 */
  hasOrdinaryDraft?: boolean;
  onClose: () => void;
}

type InnerView = "list" | "compose" | "trash" | "manage";
type ResetStep = 0 | 1 | 2;

const PRIVATE_DRAFT_KEY = "private:compose";
const PRIVATE_COLORS = [
  { id: "none", label: "无色", dot: "transparent" },
  { id: "coral", label: "珊瑚红", dot: "#f28b82" },
  { id: "amber", label: "杏黄", dot: "#fbbc04" },
  { id: "mint", label: "薄荷绿", dot: "#34a853" },
  { id: "blue", label: "雾蓝", dot: "#4285f4" },
] as const;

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

export function PrivateVaultModal({
  open,
  initialView = "list",
  fromQuickBar = false,
  hasOrdinaryDraft = false,
  onClose,
}: PrivateVaultModalProps) {
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [innerView, setInnerView] = useState<InnerView>(initialView);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 初始化与解锁状态
  const [passphrase, setPassphrase] = useState("");
  const [confirmPass, setConfirmPass] = useState("");
  const [useRecovery, setUseRecovery] = useState(false);
  const [recoveryToConfirm, setRecoveryToConfirm] = useState<string | null>(null);

  // 已解锁后的内存状态（锁定时必须全部清空，§5.2）
  const [notes, setNotes] = useState<PrivateNote[]>([]);
  const [trashNotes, setTrashNotes] = useState<PrivateNote[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [colorFilter, setColorFilter] = useState<string>("all");
  const [editingNote, setEditingNote] = useState<PrivateNote | null>(null);

  // 私密新建/编辑草稿状态（只走后端加密草稿，绝不写普通草稿或 localStorage）
  const [composeBody, setComposeBody] = useState("");
  const [composeColor, setComposeColor] = useState("none");
  const [composeAttachments, setComposeAttachments] = useState<PrivateAttachmentInfo[]>([]);
  const [previews, setPreviews] = useState<Record<string, PrivateAttachmentPreview>>({});
  const [submitting, setSubmitting] = useState(false);

  // 更换口令
  const [changeCurrent, setChangeCurrent] = useState("");
  const [changeUseRecovery, setChangeUseRecovery] = useState(false);
  const [changeNewPass, setChangeNewPass] = useState("");
  const [changeConfirmPass, setChangeConfirmPass] = useState("");

  // 重置密钥并清空（必须两次独立确认，默认聚焦「取消」，§5.3）
  const [resetStep, setResetStep] = useState<ResetStep>(0);
  const resetCancelRef = useRef<HTMLButtonElement | null>(null);

  const sessionTokenRef = useRef(0);
  const draftTimerRef = useRef<number | null>(null);
  const composeInputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const clearUnlockedMemoryState = useCallback(() => {
    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    setNotes([]);
    setTrashNotes([]);
    setSearchQuery("");
    setColorFilter("all");
    setEditingNote(null);
    setComposeBody("");
    setComposeColor("none");
    setComposeAttachments([]);
    setPreviews({});
    setPassphrase("");
    setConfirmPass("");
    setChangeCurrent("");
    setChangeNewPass("");
    setChangeConfirmPass("");
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      const next = await api.vaultStatus();
      sessionTokenRef.current = next.sessionToken;
      setStatus(next);
      if (!next.unlocked) {
        clearUnlockedMemoryState();
      }
      return next;
    } catch (err) {
      setError(`读取私密空间状态失败：${errorText(err)}`);
      return null;
    }
  }, [clearUnlockedMemoryState]);

  const loadNotes = useCallback(
    async (query: string, color: string, token: number) => {
      try {
        const list = await api.vaultListNotes(query, color === "all" ? null : color, false);
        if (token !== sessionTokenRef.current) return;
        setNotes(list);
      } catch (err) {
        if (token !== sessionTokenRef.current) return;
        setError(`读取私密便签失败：${errorText(err)}`);
      }
    },
    [],
  );

  const loadTrash = useCallback(async (token: number) => {
    try {
      const list = await api.vaultListNotes(null, null, true);
      if (token !== sessionTokenRef.current) return;
      setTrashNotes(list);
    } catch (err) {
      if (token !== sessionTokenRef.current) return;
      setError(`读取私密回收站失败：${errorText(err)}`);
    }
  }, []);

  const loadComposeDraft = useCallback(async (token: number) => {
    try {
      const draft = await api.vaultGetDraft(PRIVATE_DRAFT_KEY);
      if (token !== sessionTokenRef.current) return;
      if (draft) {
        setComposeBody(draft.body);
        setComposeColor(draft.color || "none");
        setComposeAttachments(draft.attachments ?? []);
      } else {
        setComposeBody("");
        setComposeColor("none");
        setComposeAttachments([]);
      }
    } catch {
      // 忽略首次无草稿
    }
  }, []);

  // 监听后端自动锁定事件（收边/隐藏/锁屏/空闲超时/重置），立即遮蔽视图并清空内存明文（§5.2）
  useEffect(() => {
    if (!open) return;
    let alive = true;
    const unlisteners: Array<() => void> = [];
    void events
      .onVaultLocked(() => {
        if (!alive) return;
        sessionTokenRef.current = 0;
        clearUnlockedMemoryState();
        setStatus((prev) => (prev ? { ...prev, unlocked: false, sessionToken: 0 } : prev));
        setNotice("私密空间已自动锁定");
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
  }, [open, clearUnlockedMemoryState]);

  useEffect(() => {
    if (!open) {
      setError(null);
      setNotice(null);
      setResetStep(0);
      setRecoveryToConfirm(null);
      return;
    }
    setInnerView(initialView);
    setError(null);
    setNotice(null);
    setResetStep(0);
    void refreshStatus().then((st) => {
      if (st?.unlocked) {
        if (initialView === "compose") {
          void loadComposeDraft(st.sessionToken);
        } else {
          void loadNotes("", "all", st.sessionToken);
        }
      }
    });
  }, [open, initialView, refreshStatus, loadComposeDraft, loadNotes]);

  // 搜索与颜色筛选实时覆盖全部活动私密记录（§5.2）
  useEffect(() => {
    if (!open || !status?.unlocked || innerView !== "list") return;
    const token = status.sessionToken;
    void loadNotes(searchQuery, colorFilter, token);
  }, [open, status?.unlocked, status?.sessionToken, innerView, searchQuery, colorFilter, loadNotes]);

  useEffect(() => {
    if (!open || !status?.unlocked || innerView !== "trash") return;
    void loadTrash(status.sessionToken);
  }, [open, status?.unlocked, status?.sessionToken, innerView, loadTrash]);

  // 重置确认弹窗每次显示默认聚焦「取消」，防连续回车误确认（§5.3）
  useEffect(() => {
    if (resetStep > 0) {
      resetCancelRef.current?.focus();
    }
  }, [resetStep]);

  // Esc 优先退出重置确认弹窗，绝不误触发破坏性重置
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (resetStep > 0) {
        event.preventDefault();
        setResetStep(0);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, resetStep]);

  // 加密草稿防抖落盘（仅在已解锁且新建私密便签态，绝不触碰普通草稿/localStorage）
  const schedulePrivateDraftSave = useCallback(
    (nextBody: string, nextColor: string) => {
      if (!status?.unlocked || editingNote) return;
      if (draftTimerRef.current !== null) {
        window.clearTimeout(draftTimerRef.current);
      }
      const token = sessionTokenRef.current;
      draftTimerRef.current = window.setTimeout(() => {
        if (token !== sessionTokenRef.current) return;
        void api.vaultSaveDraft(PRIVATE_DRAFT_KEY, nextBody, nextColor).catch(() => {
          // 写入失败提示最新修改可能未保存，绝不回退到明文缓存（§5.2）
          if (token === sessionTokenRef.current) {
            setError("加密草稿暂存失败，最新修改可能未保存，请重试保存");
          }
        });
      }, 300);
    },
    [editingNote, status?.unlocked],
  );

  const loadAttachmentPreview = useCallback(async (attId: string) => {
    const token = sessionTokenRef.current;
    try {
      const preview = await api.vaultReadAttachmentPreview(attId);
      if (token !== sessionTokenRef.current) return;
      setPreviews((prev) => ({ ...prev, [attId]: preview }));
    } catch (err) {
      if (token !== sessionTokenRef.current) return;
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
    setBusy(true);
    try {
      const res = await api.vaultInit(passphrase, 3);
      sessionTokenRef.current = res.status.sessionToken;
      setStatus(res.status);
      setPassphrase("");
      setConfirmPass("");
      setRecoveryToConfirm(res.recoveryKey);
    } catch (err) {
      setError(`初始化私密空间失败：${errorText(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleUnlock = async () => {
    setError(null);
    setNotice(null);
    if (!passphrase.trim()) {
      setError(useRecovery ? "请输入恢复密钥" : "请输入独立口令");
      return;
    }
    setBusy(true);
    try {
      const next = await api.vaultUnlock(passphrase, useRecovery);
      sessionTokenRef.current = next.sessionToken;
      setStatus(next);
      setPassphrase("");
      if (innerView === "compose") {
        await loadComposeDraft(next.sessionToken);
      } else {
        await loadNotes("", "all", next.sessionToken);
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const handleLock = async () => {
    setBusy(true);
    try {
      const next = await api.vaultLock();
      sessionTokenRef.current = 0;
      clearUnlockedMemoryState();
      setStatus(next);
      setNotice("私密空间已锁定");
    } finally {
      setBusy(false);
    }
  };

  const handleAttachFile = async (file: File) => {
    if (!status?.unlocked) return;
    setError(null);
    setBusy(true);
    try {
      const dataUrl = await fileToBase64(file);
      const info = await api.vaultAddAttachmentBytes(
        editingNote ? editingNote.id : null,
        editingNote ? null : PRIVATE_DRAFT_KEY,
        file.name || "private.png",
        dataUrl,
      );
      setComposeAttachments((prev) => [...prev, info]);
      void loadAttachmentPreview(info.id);
    } catch (err) {
      setError(`添加加密图片失败：${errorText(err)}`);
    } finally {
      setBusy(false);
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
    if (!status?.unlocked || submitting) return;
    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      if (editingNote) {
        await api.vaultUpdateNote(
          editingNote.id,
          editingNote.version,
          composeBody,
          composeColor,
          null,
        );
        setEditingNote(null);
        setComposeBody("");
        setComposeColor("none");
        setComposeAttachments([]);
        setNotice("已加密存入私密空间");
        setInnerView("list");
        await loadNotes(searchQuery, colorFilter, sessionTokenRef.current);
      } else {
        await api.vaultCreateNote(composeBody, composeColor, PRIVATE_DRAFT_KEY);
        setComposeBody("");
        setComposeColor("none");
        setComposeAttachments([]);
        // §5.1：保存成功显示「已加密存入私密空间」，不回显正文；快捷窗收起并上锁，主面板回私密列表
        setNotice("已加密存入私密空间");
        if (fromQuickBar) {
          await api.vaultLock();
          clearUnlockedMemoryState();
          onClose();
        } else {
          setInnerView("list");
          await loadNotes(searchQuery, colorFilter, sessionTokenRef.current);
        }
      }
    } catch (err) {
      // §5.1：失败保留现场和私密身份，绝不降级到普通便签
      setError(`存入私密空间失败：${errorText(err)}`);
    } finally {
      setSubmitting(false);
    }
  }, [
    clearUnlockedMemoryState,
    colorFilter,
    composeBody,
    composeColor,
    editingNote,
    fromQuickBar,
    loadNotes,
    onClose,
    searchQuery,
    status?.unlocked,
    submitting,
  ]);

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
      if (status?.unlocked && !editingNote && (composeBody.trim() || composeAttachments.length > 0)) {
        void api.vaultSaveDraft(PRIVATE_DRAFT_KEY, composeBody, composeColor).catch(() => undefined);
      }
      onClose();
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
    setBusy(true);
    try {
      const next = await api.vaultChangePassphrase(
        changeCurrent,
        changeUseRecovery,
        changeNewPass,
      );
      sessionTokenRef.current = next.sessionToken;
      setStatus(next);
      setChangeCurrent("");
      setChangeNewPass("");
      setChangeConfirmPass("");
      setNotice("口令已更新（旧备份仍受备份当时的凭据保护）");
    } catch (err) {
      setError(`更换口令失败：${errorText(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleFinalResetAndWipe = async () => {
    if (!status?.vaultId) return;
    setBusy(true);
    setError(null);
    try {
      const next = await api.vaultResetAndWipe(status.vaultId, status.vaultVersion);
      sessionTokenRef.current = 0;
      clearUnlockedMemoryState();
      setStatus(next);
      setResetStep(0);
      setRecoveryToConfirm(null);
      setNotice("已清空本机私密空间并重置密钥，请设置新口令");
    } catch (err) {
      setError(`重置私密空间失败：${errorText(err)}`);
      setResetStep(0);
    } finally {
      setBusy(false);
    }
  };

  if (!open) return null;

  return (
    <div
      className="modal-backdrop vault-backdrop"
      role="presentation"
      onClick={() => {
        if (resetStep > 0) setResetStep(0);
        else onClose();
      }}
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
            if (resetStep > 0) {
              setResetStep(0);
            } else {
              onClose();
            }
          }
        }}
      >
        <header className="modal-head vault-head">
          <div className="vault-title-group">
            <strong>私密空间</strong>
            <span className="vault-badge">
              {!status?.initialized ? "未初始化" : status.unlocked ? "已解锁" : "已锁定"}
            </span>
          </div>
          <div className="button-row">
            {status?.unlocked ? (
              <button
                type="button"
                className="btn tiny"
                disabled={busy}
                onClick={() => void handleLock()}
              >
                锁定
              </button>
            ) : null}
            <button type="button" className="btn tiny" onClick={onClose}>
              关闭
            </button>
          </div>
        </header>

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

        {/* 1. 初始化完成后一次性展示恢复密钥，确认保存后才进入 */}
        {recoveryToConfirm ? (
          <div className="vault-panel" aria-label="保存恢复密钥">
            <h3>请立即妥善保存恢复密钥</h3>
            <p className="field-hint">
              此恢复密钥仅展示这一次，不会保存在本机数据库或备份包中。口令和恢复密钥都丢失后，无法找回内容。
            </p>
            <code className="vault-recovery-code" aria-label="一次性恢复密钥">
              {recoveryToConfirm}
            </code>
            <div className="button-row">
              <button
                type="button"
                className="btn tiny"
                onClick={() =>
                  void copyText(recoveryToConfirm).then((ok) =>
                    setNotice(ok ? "已复制恢复密钥，请妥善保管并尽快清空剪贴板" : "请手动复制恢复密钥"),
                  )
                }
              >
                复制恢复密钥
              </button>
              <button
                type="button"
                className="btn tiny primary"
                onClick={() => {
                  setRecoveryToConfirm(null);
                  if (initialView === "compose") {
                    setInnerView("compose");
                  } else {
                    setInnerView("list");
                    void loadNotes("", "all", sessionTokenRef.current);
                  }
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
            <p className="field-hint">
              私密内容采用独立口令与本地认证加密保护，永不进入普通列表、检索索引或外部助手（MCP）。口令和恢复密钥都丢失后，无法找回内容。
            </p>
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
        ) : !status.unlocked ? (
          /* 3. 锁定态解锁页 */
          <div className="vault-panel" aria-label="解锁私密空间">
            <h3>{useRecovery ? "使用恢复密钥解锁" : "输入口令解锁私密空间"}</h3>
            <label className="field-row field-row-stack">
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
            <div className="button-row">
              <button
                type="button"
                className="btn tiny primary"
                disabled={busy}
                onClick={() => void handleUnlock()}
              >
                解锁
              </button>
              <button
                type="button"
                className="btn tiny"
                onClick={() => {
                  setUseRecovery((prev) => !prev);
                  setPassphrase("");
                  setError(null);
                }}
              >
                {useRecovery ? "改用口令解锁" : "使用恢复密钥找回"}
              </button>
              <button
                type="button"
                className="link-btn vault-danger-link"
                onClick={() => setResetStep(1)}
              >
                忘记口令 / 重置密钥并清空私密空间
              </button>
            </div>
          </div>
        ) : (
          /* 4. 已解锁主视图 */
          <div className="vault-unlocked">
            <nav className="vault-nav" aria-label="私密空间导航">
              <button
                type="button"
                className={`btn tiny ${innerView === "list" ? "primary" : ""}`}
                onClick={() => {
                  setEditingNote(null);
                  setInnerView("list");
                }}
              >
                全部私密
              </button>
              <button
                type="button"
                className={`btn tiny ${innerView === "compose" ? "primary" : ""}`}
                onClick={() => {
                  setEditingNote(null);
                  setInnerView("compose");
                  void loadComposeDraft(status.sessionToken);
                }}
              >
                新建私密便签
              </button>
              <button
                type="button"
                className={`btn tiny ${innerView === "trash" ? "primary" : ""}`}
                onClick={() => setInnerView("trash")}
              >
                私密回收站
              </button>
              <button
                type="button"
                className={`btn tiny ${innerView === "manage" ? "primary" : ""}`}
                onClick={() => setInnerView("manage")}
              >
                管理
              </button>
            </nav>

            {innerView === "compose" ? (
              <div className="vault-compose" aria-label="私密便签输入区">
                <h4>{editingNote ? "编辑私密便签" : "新建私密便签"}</h4>
                {hasOrdinaryDraft && !editingNote ? (
                  <p className="field-hint">这里从新内容开始加密，原来的草稿仍在普通区</p>
                ) : null}
                <textarea
                  ref={composeInputRef}
                  rows={5}
                  aria-label="私密便签正文"
                  placeholder="输入私密内容（Enter 保存 · Ctrl+Enter / Shift+Enter 换行）"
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
                <div className="vault-compose-bar">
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
                  <div className="button-row">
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
                      className="btn tiny"
                      disabled={busy}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      添加加密图片
                    </button>
                    <button
                      type="button"
                      className="btn tiny primary"
                      disabled={submitting}
                      onClick={() => void handleSaveCompose()}
                    >
                      存入私密空间
                    </button>
                  </div>
                </div>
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
              </div>
            ) : null}

            {innerView === "list" ? (
              <div className="vault-list-view">
                <div className="vault-search-bar">
                  <input
                    type="search"
                    aria-label="在私密空间中搜索"
                    placeholder="在当前私密空间内查找…"
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                  />
                  <select
                    aria-label="按颜色筛选私密便签"
                    value={colorFilter}
                    onChange={(event) => setColorFilter(event.target.value)}
                  >
                    <option value="all">全部颜色</option>
                    {PRIVATE_COLORS.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </div>

                {notes.length === 0 ? (
                  <p className="muted small">
                    {searchQuery.trim() ? "没有匹配的私密记录。" : "私密空间还没有记录。"}
                  </p>
                ) : (
                  <ul className="vault-note-list" aria-label="私密便签列表">
                    {notes.map((note) => (
                      <li key={note.id} className="vault-note-card">
                        <div className="vault-note-body">{note.body || "（加密图片）"}</div>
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
                                      查看图片 · {att.originalName}
                                    </button>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        ) : null}
                        <div className="vault-note-foot">
                          <span className="muted small">{formatDateTime(note.updatedAt)}</span>
                          <div className="button-row">
                            <button
                              type="button"
                              className="link-btn"
                              onClick={() => {
                                setEditingNote(note);
                                setComposeBody(note.body);
                                setComposeColor(note.color || "none");
                                setComposeAttachments(note.attachments);
                                setInnerView("compose");
                              }}
                            >
                              编辑
                            </button>
                            <button
                              type="button"
                              className="link-btn"
                              onClick={async () => {
                                await api.vaultDeleteNote(note.id, note.version);
                                await loadNotes(searchQuery, colorFilter, sessionTokenRef.current);
                              }}
                            >
                              删除
                            </button>
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : null}

            {innerView === "trash" ? (
              <div className="vault-trash-view" aria-label="私密回收站">
                <div className="button-row">
                  <button
                    type="button"
                    className="btn tiny danger"
                    disabled={trashNotes.length === 0 || busy}
                    onClick={async () => {
                      await api.vaultPurgeTrash();
                      await loadTrash(sessionTokenRef.current);
                      setNotice("已清空私密回收站");
                    }}
                  >
                    清空私密回收站
                  </button>
                </div>
                {trashNotes.length === 0 ? (
                  <p className="muted small">私密回收站为空。</p>
                ) : (
                  <ul className="vault-note-list">
                    {trashNotes.map((note) => (
                      <li key={note.id} className="vault-note-card">
                        <div className="vault-note-body">{note.body || "（加密图片）"}</div>
                        <div className="vault-note-foot">
                          <span className="muted small">
                            删除于 {formatDateTime(note.deletedAt ?? note.updatedAt)}
                          </span>
                          <button
                            type="button"
                            className="btn tiny"
                            onClick={async () => {
                              await api.vaultRestoreNote(note.id);
                              await loadTrash(sessionTokenRef.current);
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
            ) : null}

            {innerView === "manage" ? (
              <div className="vault-manage-view" aria-label="私密空间管理">
                <label className="field-row">
                  <span>空闲自动锁定</span>
                  <select
                    aria-label="私密空间自动锁定时间"
                    value={String(status.idleTimeoutMin)}
                    onChange={async (event) => {
                      const next = await api.vaultSetIdleTimeout(Number(event.target.value));
                      setStatus(next);
                      setNotice(`已更新空闲自动锁定时间为 ${next.idleTimeoutMin} 分钟`);
                    }}
                  >
                    <option value="1">1 分钟</option>
                    <option value="3">3 分钟（默认）</option>
                    <option value="10">10 分钟</option>
                  </select>
                </label>

                <div className="sj-divider" />
                <h4>更换口令</h4>
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={changeUseRecovery}
                    onChange={(event) => setChangeUseRecovery(event.target.checked)}
                  />
                  <span>使用恢复密钥验证</span>
                </label>
                <label className="field-row field-row-stack">
                  <span>{changeUseRecovery ? "当前恢复密钥" : "当前口令"}</span>
                  <input
                    type={changeUseRecovery ? "text" : "password"}
                    aria-label="当前口令或恢复密钥"
                    value={changeCurrent}
                    onChange={(event) => setChangeCurrent(event.target.value)}
                  />
                </label>
                <label className="field-row field-row-stack">
                  <span>新口令（至少 6 位）</span>
                  <input
                    type="password"
                    aria-label="新口令"
                    value={changeNewPass}
                    onChange={(event) => setChangeNewPass(event.target.value)}
                  />
                </label>
                <label className="field-row field-row-stack">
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

                <div className="sj-divider" />
                <button
                  type="button"
                  className="btn tiny danger"
                  onClick={() => setResetStep(1)}
                >
                  重置密钥并清空私密空间
                </button>
              </div>
            ) : null}
          </div>
        )}

        {/* §5.3：重置密钥并删除私密内容——必须两次独立确认，均默认聚焦「取消」 */}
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
    </div>
  );
}

export default PrivateVaultModal;
