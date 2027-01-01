import { useCallback, useEffect, useRef, useState } from "react";
import { AudioPlayPill } from "../components/AudioPlayPill";
import { api, events } from "../ipc/client";
import {
  newOperationId,
  type AppVersionInfo,
  type AutostartStatus,
  type BackupEntry,
  type BackupInspection,
  type CreatedMcpClient,
  type InPlaceRestoreReport,
  type McpScope,
  type McpStatus,
  type MemoryStatus,
  type OfflinePackId,
  type OfflinePackStatus,
  type PackDownloadProgressEvent,
  type PackDownloadSource,
  type SettingEntry,
  type ShortcutStatus,
  type UpdaterStatus,
  type VoiceInputSource,
  type VoiceLevelEvent,
  type VoiceTestResult,
} from "../ipc/types";
import { copyText } from "../lib/clipboard";
import { errorText, parseJsonSafe } from "../lib/errors";
import {
  defaultColorConfig,
  parseColorConfig,
  serializeColors,
  type ColorDef,
} from "../lib/colors";
import { formatBytes, formatDateTime } from "../lib/format";
import { resolveLanguage, setLanguage, t } from "../lib/i18n";
import {
  UPDATER_RELEASE_URL,
  formatUpdaterBytes,
  formatUpdaterPackage,
  normalizeUpdaterSource,
  summarizeUpdaterNotes,
  updaterGuardBlocked,
  updaterGuardMessage,
  updaterProgressPercent,
  updaterSourceLabel,
} from "../lib/updater";
import { getPlatformCapabilities, nativeMobile } from "../platform/bridge";

export interface SettingsDrawerProps {
  open: boolean;
  /** 主面板收边隐藏时保持挂载但暂停全局 Esc 关闭等交互。 */
  suspended?: boolean;
  onClose: () => void;
  settings?: SettingEntry[];
  onSettingsChanged?: (entries: SettingEntry[]) => void;
  onOpenTrash?: () => void;
  /** 移动端顶层直达草稿箱（与回收站并列在设置页最顶部一级入口）。 */
  onOpenDrafts?: () => void;
  draftCount?: number;
  /** 从主面板热键失败提示「去修改」进入时，自动聚焦并展开热键修改。 */
  focusHotkeyRequest?: number;
  /** 热键变更后通知主面板刷新状态与失败提示。 */
  onShortcutChanged?: (status: ShortcutStatus) => void;
  /** 离线引擎安装、开关或卸载后立即同步主面板与相关功能显隐。 */
  onPacksChanged?: (packs: OfflinePackStatus[]) => void;
}

type SettingMap = Record<string, unknown>;
type SettingsTab = "general" | "data" | "advanced";

const THEME_OPTIONS = [
  {
    value: "porcelain",
    shortLabel: "白瓷",
    shortLabelEn: "Porcelain",
    modeLabel: "默认",
    modeLabelEn: "Default",
    ariaLabel: "白瓷（默认）",
    ariaLabelEn: "Porcelain (Default)",
    swatch: ["#FFFFFF", "#18181B"],
  },
  {
    value: "starry",
    shortLabel: "星夜",
    shortLabelEn: "Starry",
    modeLabel: "浅色",
    modeLabelEn: "Light",
    ariaLabel: "星夜奶黄",
    ariaLabelEn: "Starry Night",
    swatch: ["#FFFFFF", "#4F46E5"],
  },
  {
    value: "pine",
    shortLabel: "松绿",
    shortLabelEn: "Pine",
    modeLabel: "浅色",
    modeLabelEn: "Light",
    ariaLabel: "松绿",
    ariaLabelEn: "Pine",
    swatch: ["#FFFFFF", "#0F766E"],
  },
  {
    value: "dusk",
    shortLabel: "暮紫",
    shortLabelEn: "Dusk",
    modeLabel: "深色",
    modeLabelEn: "Dark",
    ariaLabel: "暮紫（深色）",
    ariaLabelEn: "Dusk (Dark)",
    swatch: ["#1E212E", "#6366F1"],
  },
] as const;

function toMap(entries: SettingEntry[]): SettingMap {
  const map: SettingMap = {};
  for (const entry of entries) {
    map[entry.key] = parseJsonSafe<unknown>(entry.valueJson, entry.valueJson);
  }
  return map;
}

function toEntries(map: SettingMap): SettingEntry[] {
  return Object.entries(map).map(([key, value]) => ({
    key,
    valueJson: JSON.stringify(value),
  }));
}

function mcpScopeLabel(scope: string): string {
  return scope === "read_write" ? t("只读 + 写入", "Read + write") : t("仅只读", "Read-only");
}

function packStateLabel(pack: OfflinePackStatus): { text: string; tone: "ok" | "warn" | "muted" } {
  if (!pack.installed) {
    return { text: t("未安装", "Not installed"), tone: "muted" };
  }
  if (!pack.enabled) {
    return { text: t("未启用", "Disabled"), tone: "warn" };
  }
  return { text: t("已启用", "Enabled"), tone: "ok" };
}

export function SettingsDrawer({
  open,
  suspended = false,
  onClose,
  settings,
  onSettingsChanged,
  onOpenTrash,
  onOpenDrafts,
  draftCount = 0,
  focusHotkeyRequest = 0,
  onShortcutChanged,
  onPacksChanged,
}: SettingsDrawerProps) {
  const caps = getPlatformCapabilities();
  const isOhos = caps.platform === "harmonyos-mobile" || caps.platform === "harmonyos-pc";
  const [widgetSyncNote, setWidgetSyncNote] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<SettingsTab>("general");
  const [advancedMcpOpen, setAdvancedMcpOpen] = useState(false);
  const [recordingShortcut, setRecordingShortcut] = useState(false);
  const [shortcutBusy, setShortcutBusy] = useState(false);
  const [shortcutFormError, setShortcutFormError] = useState<string | null>(null);
  const hotkeyBtnRef = useRef<HTMLButtonElement | null>(null);
  const [map, setMap] = useState<SettingMap>(() => toMap(settings ?? []));
  const updaterSourceValue = normalizeUpdaterSource(map["updater.source"]);
  const reduceMotionStored = map["window.reduce_motion"];
  const transitionsEnabled = !(reduceMotionStored === true || reduceMotionStored === "true");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [dataPath, setDataPath] = useState("");
  useEffect(() => {
    if (open) void api.dataLocation().then(setDataPath).catch(() => {});
  }, [open]);

  const [backups, setBackups] = useState<BackupEntry[]>([]);
  const [backupListRoot, setBackupListRoot] = useState<string | undefined>(undefined);
  const [backupNote, setBackupNote] = useState<string | null>(null);
  const [lastBackupPath, setLastBackupPath] = useState<string | null>(null);
  const [backupDir, setBackupDir] = useState("");
  const [backupInspection, setBackupInspection] = useState<BackupInspection | null>(null);
  const [inPlaceConfirmOpen, setInPlaceConfirmOpen] = useState(false);
  const [inPlaceRestoreReport, setInPlaceRestoreReport] = useState<InPlaceRestoreReport | null>(
    null,
  );
  const [exportDir, setExportDir] = useState("");
  const [exportNote, setExportNote] = useState<string | null>(null);
  const [shortcut, setShortcut] = useState<ShortcutStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [memoryStatus, setMemoryStatus] = useState<MemoryStatus | null>(null);
  const [offlinePacks, setOfflinePacks] = useState<OfflinePackStatus[]>([]);
  const [packSources, setPackSources] = useState<Record<string, PackDownloadSource>>({
    ocr: "update_site",
    memory: "mirror_site",
    voice: "update_site",
  });
  const [packAction, setPackAction] = useState<{
    id: OfflinePackId;
    kind: "download" | "select" | "toggle" | "remove";
  } | null>(null);
  const [packProgress, setPackProgress] = useState<Record<string, PackDownloadProgressEvent>>({});
  const [packsNote, setPacksNote] = useState<string | null>(null);
  const [micTesting, setMicTesting] = useState(false);
  const [micTestBusy, setMicTestBusy] = useState(false);
  const [micTestLevel, setMicTestLevel] = useState(0);
  const [micTestPeak, setMicTestPeak] = useState(0);
  const [micTestElapsedMs, setMicTestElapsedMs] = useState(0);
  const [micTestMaxMs, setMicTestMaxMs] = useState(10_000);
  const [micTestResult, setMicTestResult] = useState<VoiceTestResult | null>(null);
  const [micTestError, setMicTestError] = useState<string | null>(null);
  const micTestingRef = useRef(false);
  micTestingRef.current = micTesting;
  const micStopInFlightRef = useRef(false);
  const [autostart, setAutostart] = useState<AutostartStatus | null>(null);
  const [autostartNote, setAutostartNote] = useState<string | null>(null);
  const [autostartBusy, setAutostartBusy] = useState(false);
  const [colorPalette, setColorPalette] = useState<ColorDef[]>(() => defaultColorConfig().colors);
  const [colorDisplay, setColorDisplay] = useState<"dot" | "tag">("dot");
  const [versionInfo, setVersionInfo] = useState<AppVersionInfo | null>(null);
  const [updaterStatus, setUpdaterStatus] = useState<UpdaterStatus | null>(null);
  const [updaterBusy, setUpdaterBusy] = useState(false);
  const [updaterError, setUpdaterError] = useState<string | null>(null);
  const [soundNote, setSoundNote] = useState<string | null>(null);
  const [completionSoundNote, setCompletionSoundNote] = useState<string | null>(null);
  const [mcpStatus, setMcpStatus] = useState<McpStatus | null>(null);
  const [mcpClientName, setMcpClientName] = useState("");
  const [mcpClientScope, setMcpClientScope] = useState<McpScope>("read");
  const [createdMcpClient, setCreatedMcpClient] = useState<CreatedMcpClient | null>(null);
  const [mcpBusy, setMcpBusy] = useState(false);
  const [mcpNote, setMcpNote] = useState<string | null>(null);
  const [editingClientId, setEditingClientId] = useState<string | null>(null);
  const [editClientName, setEditClientName] = useState("");
  const [editClientScope, setEditClientScope] = useState<McpScope>("read");
  const [editRotateToken, setEditRotateToken] = useState(false);
  const [clientMenuId, setClientMenuId] = useState<string | null>(null);
  const [confirmDeleteClientId, setConfirmDeleteClientId] = useState<string | null>(null);
  const dragColorIndex = useRef<number | null>(null);

  useEffect(() => {
    if (settings) {
      setMap(toMap(settings));
      const cfg = parseColorConfig(settings);
      setColorPalette(cfg.colors);
      setColorDisplay(cfg.display);
    }
  }, [settings]);

  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    setUpdaterError(null);
    void api
      .updaterGetStatus()
      .then((status) => {
        if (alive && status) setUpdaterStatus(status);
      })
      .catch(() => undefined);
    let unlisten: (() => void) | null = null;
    void events
      .onUpdaterStatus((status) => {
        if (alive && status) setUpdaterStatus(status);
      })
      .then((off) => {
        if (alive) unlisten = off;
        else off();
      })
      .catch(() => undefined);
    let unlistenPack: (() => void) | null = null;
    if (typeof events.onPackProgress === "function") {
      void events
        .onPackProgress((ev) => {
          if (!alive || !ev?.packId) return;
          setPackProgress((prev) => {
            if (ev.phase === "done" || ev.phase === "cancelled") {
              const next = { ...prev };
              delete next[ev.packId];
              return next;
            }
            return { ...prev, [ev.packId]: ev };
          });
        })
        .then((off) => {
          if (alive) unlistenPack = off;
          else off();
        })
        .catch(() => undefined);
    }
    return () => {
      alive = false;
      unlisten?.();
      unlistenPack?.();
    };
  }, [open]);

  const handleStopMicTest = useCallback(async () => {
    if (micStopInFlightRef.current || !micTestingRef.current) return;
    micStopInFlightRef.current = true;
    setMicTestBusy(true);
    setMicTestError(null);
    try {
      const res = await api.voiceStopTest();
      setMicTesting(false);
      setMicTestLevel(0);
      setMicTestResult(res);
    } catch (err) {
      setMicTesting(false);
      setMicTestLevel(0);
      setMicTestError(t(`结束测试失败：${errorText(err)}`, `Failed to end test: ${errorText(err)}`));
    } finally {
      micStopInFlightRef.current = false;
      setMicTestBusy(false);
    }
  }, []);

  const handleStartMicTest = useCallback(async () => {
    if (micTestBusy || micTestingRef.current) return;
    if (typeof api.voiceStartTest !== "function") {
      setMicTestError(t("当前环境不支持麦克风测试", "Microphone testing is not supported in this environment"));
      return;
    }
    setMicTestBusy(true);
    setMicTestError(null);
    setMicTestResult(null);
    setMicTestLevel(0);
    setMicTestPeak(0);
    setMicTestElapsedMs(0);
    try {
      const rawSrc = map["voice.input_source"];
      const source: VoiceInputSource =
        rawSrc === "mic_and_system" || rawSrc === "system" ? rawSrc : "mic";
      const status = await api.voiceStartTest(source);
      setMicTestMaxMs(status.maxDurationMs > 0 ? status.maxDurationMs : 10_000);
      setMicTesting(true);
    } catch (err) {
      setMicTesting(false);
      setMicTestError(t(`启动测试失败：${errorText(err)}`, `Failed to start test: ${errorText(err)}`));
    } finally {
      setMicTestBusy(false);
    }
  }, [map, micTestBusy]);

  const handleCancelMicTest = useCallback(async () => {
    if (!micTestingRef.current) return;
    setMicTestBusy(true);
    try {
      await api.voiceCancelRecording?.();
    } catch {
      // 忽略取消异常
    } finally {
      setMicTesting(false);
      setMicTestLevel(0);
      setMicTestBusy(false);
    }
  }, []);

  useEffect(() => {
    if (!open || !micTesting) return undefined;
    let alive = true;
    let unlisten: (() => void) | null = null;
    if (typeof events.onVoiceLevel === "function") {
      void events
        .onVoiceLevel((payload: VoiceLevelEvent) => {
          if (!alive || payload.mode !== "test") return;
          setMicTestLevel(payload.level);
          setMicTestPeak((prev) => Math.max(prev, payload.level));
          setMicTestElapsedMs(payload.durationMs);
          if (payload.maxDurationMs > 0) {
            setMicTestMaxMs(payload.maxDurationMs);
            if (payload.durationMs >= payload.maxDurationMs && !micStopInFlightRef.current) {
              void handleStopMicTest();
            }
          }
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
  }, [open, micTesting, handleStopMicTest]);

  // 抽屉关闭或卸载时自动停止进行中的麦克风测试，避免后台占用设备。
  useEffect(() => {
    if (!open && micTestingRef.current) {
      void api.voiceCancelRecording?.().catch(() => undefined);
      setMicTesting(false);
      setMicTestLevel(0);
    }
  }, [open]);

  useEffect(
    () => () => {
      if (micTestingRef.current) {
        void api.voiceCancelRecording?.().catch(() => undefined);
      }
    },
    [],
  );

  const refreshBackups = useCallback(async (root?: string) => {
    try {
      const list = await api.listBackups(root);
      setBackups(list);
      if (root) {
        setBackupListRoot(root);
        setBackupDir(list[0]?.backupDir ?? "");
      } else if (list.length > 0 && !backupDir) {
        setBackupDir(list[0]?.backupDir ?? "");
      }
    } catch (err) {
      setBackupNote(t(`读取备份列表失败：${errorText(err)}`, `Failed to load backup list: ${errorText(err)}`));
    }
  }, [backupDir]);

  const refreshMcpData = useCallback(async () => {
    try {
      setMcpStatus(await api.getMcpStatus());
    } catch {
      // 旧后端或浏览器预览：保持空态，不影响其它设置
    }
  }, []);

  const refreshOfflinePacks = useCallback(async () => {
    if (typeof api.packsGetStatus !== "function") return;
    try {
      const list = await api.packsGetStatus();
      if (Array.isArray(list)) setOfflinePacks(list);
    } catch {
      // 旧后端或浏览器预览：保持空态
    }
  }, []);

  const applyPacksResult = useCallback(
    async (next: OfflinePackStatus[]) => {
      setOfflinePacks(next);
      onPacksChanged?.(next);
      const ocrPack = next.find((p) => p.id === "ocr");
      const memPack = next.find((p) => p.id === "memory");
      const voicePack = next.find((p) => p.id === "voice");
      setMap((previous) => {
        const merged = {
          ...previous,
          ...(ocrPack ? { "ocr.auto_enabled": ocrPack.enabled } : {}),
          ...(memPack ? { "memory.enabled": memPack.enabled } : {}),
          ...(voicePack ? { "voice.enabled": voicePack.enabled } : {}),
        };
        onSettingsChanged?.(toEntries(merged));
        return merged;
      });
      if (typeof api.getMemoryStatus === "function") {
        await api.getMemoryStatus().then(setMemoryStatus).catch(() => undefined);
      }
    },
    [onPacksChanged, onSettingsChanged],
  );

  const handleDownloadOfflinePack = async (packId: OfflinePackId) => {
    if (typeof api.packsDownload !== "function") return;
    const source: PackDownloadSource = packSources[packId] ?? "update_site";
    setPackAction({ id: packId, kind: "download" });
    setPacksNote(null);
    setError(null);
    setPackProgress((prev) => ({
      ...prev,
      [packId]: {
        packId,
        phase: "downloading",
        fileName: "",
        downloadedBytes: 0,
        totalBytes: null,
        percent: null,
        message: t("正在连接下载源…", "Connecting to download source…"),
      },
    }));
    try {
      const next = await api.packsDownload(packId, source);
      await applyPacksResult(next);
      const sourceText =
        source === "update_site"
          ? t("更新站点", "Update site")
          : source === "mirror_site"
            ? t("镜像站点", "Mirror site")
            : t("源分发站点", "Origin site");
      setPacksNote(t(`已从${sourceText}下载并校验就绪`, `Downloaded from ${sourceText} and verified`));
    } catch (err) {
      const msg = errorText(err);
      if (msg.includes("已取消")) {
        setPacksNote(t("已取消下载", "Download cancelled"));
      } else {
        setPacksNote(t(`下载失败：${msg}`, `Download failed: ${msg}`));
      }
    } finally {
      setPackAction(null);
      setPackProgress((prev) => {
        if (!(packId in prev)) return prev;
        const next = { ...prev };
        delete next[packId];
        return next;
      });
    }
  };

  const handleCancelOfflinePack = async () => {
    if (typeof api.packsCancelDownload !== "function") return;
    try {
      await api.packsCancelDownload();
      setPacksNote(t("正在取消下载…", "Cancelling download…"));
    } catch (err) {
      setPacksNote(t(`取消下载失败：${errorText(err)}`, `Failed to cancel download: ${errorText(err)}`));
    }
  };

  const handleSelectOfflinePackDir = async (packId: OfflinePackId) => {
    if (typeof api.packsSelectDir !== "function") return;
    const before = offlinePacks.find((item) => item.id === packId);
    setPackAction({ id: packId, kind: "select" });
    setPacksNote(null);
    setError(null);
    try {
      const next = await api.packsSelectDir(packId);
      await applyPacksResult(next);
      const after = next.find((item) => item.id === packId);
      const changed =
        !before ||
        !after ||
        before.installDir !== after.installDir ||
        before.installed !== after.installed ||
        before.installedBytes !== after.installedBytes;
      if (changed) {
        setPacksNote(t("已更新本地引擎目录", "Local engine directory updated"));
      }
    } catch (err) {
      const msg = errorText(err);
      if (!msg.includes("已取消")) {
        setPacksNote(t(`设置目录失败：${msg}`, `Failed to set directory: ${msg}`));
      }
    } finally {
      setPackAction(null);
    }
  };

  const handleToggleOfflinePack = async (packId: OfflinePackId, enabled: boolean) => {
    if (typeof api.packsSetEnabled !== "function") return;
    setPackAction({ id: packId, kind: "toggle" });
    setPacksNote(null);
    setError(null);
    try {
      const next = await api.packsSetEnabled(packId, enabled);
      await applyPacksResult(next);
    } catch (err) {
      setPacksNote(t(`切换引擎状态失败：${errorText(err)}`, `Failed to switch engine state: ${errorText(err)}`));
    } finally {
      setPackAction(null);
    }
  };

  const handleRemoveOfflinePack = async (packId: OfflinePackId) => {
    if (typeof api.packsRemove !== "function") return;
    setPackAction({ id: packId, kind: "remove" });
    setPacksNote(null);
    setError(null);
    try {
      const next = await api.packsRemove(packId);
      await applyPacksResult(next);
      setPacksNote(t("已移除本地引擎包", "Local engine pack removed"));
    } catch (err) {
      setPacksNote(t(`移除失败：${errorText(err)}`, `Removal failed: ${errorText(err)}`));
    } finally {
      setPackAction(null);
    }
  };

  const stopShortcutRecording = useCallback(() => {
    setRecordingShortcut(false);
    setShortcutFormError(null);
    void api.setShortcutRecording?.(false).catch(() => undefined);
  }, []);

  const startShortcutRecording = useCallback(() => {
    setShortcutFormError(null);
    setRecordingShortcut(true);
    void api.setShortcutRecording?.(true).catch(() => undefined);
  }, []);

  const applyShortcutAccelerator = useCallback(
    async (accelerator: string) => {
      if (shortcutBusy) return;
      setShortcutBusy(true);
      setShortcutFormError(null);
      try {
        const next = await api.setQuickBarShortcut(newOperationId(), accelerator);
        setShortcut(next);
        onShortcutChanged?.(next);
        if (next.registered && !next.error) {
          setRecordingShortcut(false);
          setStatus(t(`已将快捷浮窗热键切换为 ${next.accelerator}`, `Quick Bar shortcut changed to ${next.accelerator}`));
        } else if (next.error) {
          setShortcutFormError(next.error);
        }
      } catch (err) {
        setShortcutFormError(errorText(err));
      } finally {
        setShortcutBusy(false);
        void api.setShortcutRecording?.(false).catch(() => undefined);
      }
    },
    [onShortcutChanged, shortcutBusy],
  );

  useEffect(() => {
    if (!open || !focusHotkeyRequest) return;
    setActiveTab("general");
    startShortcutRecording();
    window.setTimeout(() => hotkeyBtnRef.current?.focus(), 60);
  }, [focusHotkeyRequest, open, startShortcutRecording]);

  useEffect(() => {
    if (!open && recordingShortcut) {
      stopShortcutRecording();
    }
  }, [open, recordingShortcut, stopShortcutRecording]);

  useEffect(() => {
    if (!recordingShortcut) return undefined;
    const onBlur = () => {
      stopShortcutRecording();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        stopShortcutRecording();
        hotkeyBtnRef.current?.focus();
        return;
      }
      if (event.metaKey || event.key === "Meta" || event.key === "OS") {
        setShortcutFormError(t("不支持使用 Win / Meta 系统组合键", "Win / Meta system shortcuts are not supported"));
        return;
      }
      if (["Control", "Alt", "Shift"].includes(event.key)) {
        return;
      }
      if (!event.ctrlKey && !event.altKey) {
        setShortcutFormError(t("热键组合必须至少包含 Ctrl 或 Alt 之一", "Shortcut must include Ctrl or Alt"));
        return;
      }
      const key = event.key === " " ? "Space" : event.key.length === 1 ? event.key.toUpperCase() : event.key;
      const parts: string[] = [];
      if (event.ctrlKey) parts.push("Ctrl");
      if (event.altKey) parts.push("Alt");
      if (event.shiftKey) parts.push("Shift");
      parts.push(key);
      void applyShortcutAccelerator(parts.join("+"));
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
      void api.setShortcutRecording?.(false).catch(() => undefined);
    };
  }, [applyShortcutAccelerator, recordingShortcut, stopShortcutRecording]);

  useEffect(() => {
    if (!open) {
      // 关闭设置抽屉时立即清空一次性 MCP 明文令牌与临时状态，防止残留在内存与重开时回显。
      setCreatedMcpClient(null);
      setEditingClientId(null);
      setEditRotateToken(false);
      setClientMenuId(null);
      setConfirmDeleteClientId(null);
      return;
    }
    setCreatedMcpClient(null);
    setMcpNote(null);
    setEditingClientId(null);
    setEditRotateToken(false);
    setClientMenuId(null);
    setConfirmDeleteClientId(null);
    void refreshMcpData();
    void refreshOfflinePacks();
  }, [open, refreshMcpData, refreshOfflinePacks]);

  // 切离「高级」选项卡或收起 MCP 管理区时立即清空一次性明文令牌与配置片段（v0.2.1 §4.2）。
  useEffect(() => {
    if (activeTab !== "advanced" || !advancedMcpOpen) {
      setCreatedMcpClient(null);
      setEditingClientId(null);
      setEditRotateToken(false);
      setClientMenuId(null);
      setConfirmDeleteClientId(null);
    }
  }, [activeTab, advancedMcpOpen]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setError(null);
    setStatus(null);
    setLoading(true);
    void (async () => {
      try {
        const entries = await api.getSettings();
        if (alive) {
          setMap(toMap(entries));
          const cfg = parseColorConfig(entries);
          setColorPalette(cfg.colors);
          setColorDisplay(cfg.display);
        }
      } catch (err) {
        if (alive) setError(t(`读取设置失败：${errorText(err)}`, `Failed to load settings: ${errorText(err)}`));
      } finally {
        if (alive) setLoading(false);
      }
      const [backupsRes, shortcutRes, autostartRes, versionRes, memoryRes] =
        await Promise.allSettled([
          api.listBackups(),
          api.getShortcutStatus(),
          api.getAutostartStatus(),
          api.getAppVersion(),
          api.getMemoryStatus(),
        ]);
      if (!alive) return;
      if (backupsRes.status === "fulfilled") {
        const list = backupsRes.value;
        setBackups(list);
        if (list.length > 0) setBackupDir((current) => current || list[0]?.backupDir || "");
      }
      if (shortcutRes.status === "fulfilled") {
        setShortcut(shortcutRes.value);
      }
      if (autostartRes.status === "fulfilled") {
        setAutostart(autostartRes.value);
      }
      if (versionRes.status === "fulfilled") {
        setVersionInfo(versionRes.value);
      }
      if (memoryRes.status === "fulfilled") {
        setMemoryStatus(memoryRes.value);
      } else {
        setMemoryStatus(null);
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open || suspended) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, suspended, onClose]);

  if (!open) return null;

  const updateSetting = async (key: string, value: unknown): Promise<boolean> => {
    setError(null);
    setStatus(null);
    try {
      await api.setSetting(newOperationId(), key, JSON.stringify(value));
      const next = { ...map, [key]: value };
      setMap(next);
      onSettingsChanged?.(toEntries(next));
      return true;
    } catch (err) {
      setError(t(`保存设置失败：${errorText(err)}`, `Failed to save setting: ${errorText(err)}`));
      return false;
    }
  };

  const handleUpdaterCheck = async () => {
    setUpdaterError(null);
    setUpdaterBusy(true);
    try {
      const next = await api.updaterCheck();
      if (next) setUpdaterStatus(next);
    } catch (err) {
      setUpdaterError(t(`检查更新失败：${errorText(err)}`, `Failed to check for updates: ${errorText(err)}`));
    } finally {
      setUpdaterBusy(false);
    }
  };

  const handleUpdaterDownload = async () => {
    setUpdaterError(null);
    setUpdaterBusy(true);
    try {
      const next = await api.updaterDownload();
      if (next) setUpdaterStatus(next);
    } catch (err) {
      setUpdaterError(t(`下载更新失败：${errorText(err)}`, `Failed to download update: ${errorText(err)}`));
    } finally {
      setUpdaterBusy(false);
    }
  };

  const handleUpdaterCancel = async () => {
    setUpdaterError(null);
    try {
      const next = await api.updaterCancelDownload();
      if (next) setUpdaterStatus(next);
    } catch (err) {
      setUpdaterError(t(`取消下载失败：${errorText(err)}`, `Failed to cancel download: ${errorText(err)}`));
    }
  };

  const handleUpdaterApply = async () => {
    setUpdaterError(null);
    setUpdaterBusy(true);
    try {
      const next = await api.updaterApplyAndRestart();
      if (next) setUpdaterStatus(next);
    } catch (err) {
      setUpdaterError(t(`重启更新失败：${errorText(err)}`, `Failed to restart for update: ${errorText(err)}`));
    } finally {
      setUpdaterBusy(false);
    }
  };

  const openUpdaterReleasePage = () => {
    const raw = (updaterStatus?.releaseUrl || UPDATER_RELEASE_URL).trim();
    const safeUrl = /^https:\/\//i.test(raw) ? raw : UPDATER_RELEASE_URL;
    if (typeof api.openExternalUrl === "function") {
      void api.openExternalUrl(safeUrl).catch(() => {
        setUpdaterError(t("无法调用系统浏览器打开下载页", "Could not open the download page in your browser"));
      });
      return;
    }
    window.open(safeUrl, "_blank", "noopener,noreferrer");
  };

  const updaterPhase = updaterStatus?.phase ?? "idle";
  const updaterChecking = updaterPhase === "checking";
  const updaterActiveBusy =
    updaterBusy ||
    updaterChecking ||
    updaterPhase === "downloading" ||
    updaterPhase === "applying";
  const autoCheckEnabled =
    map["updater.auto_check"] === true ||
    map["updater.auto_check"] === "true" ||
    map["updater.auto_check"] === 1;

  const renderUpdaterStatus = () => {
    const current = updaterStatus;
    if (!current || current.phase === "idle") {
      return <p className="field-hint updater-inline">{t("尚未检查更新。", "Updates not checked yet.")}</p>;
    }
    if (current.phase === "checking") {
      return (
        <p className="field-hint updater-inline" role="status">
          {t("正在检查更新…", "Checking for updates…")}
        </p>
      );
    }
    if (current.phase === "up_to_date") {
      return (
        <p className="sj-note updater-status" role="status">
          {t(`当前已是最新版本（v${current.currentVersion}）。`, `You are on the latest version (v${current.currentVersion}).`)}
        </p>
      );
    }
    if (current.phase === "error") {
      return (
        <div className="updater-status is-error" role="status">
          <div className="updater-status-head">
            <strong>{t("更新未完成", "Update incomplete")}</strong>
            <span className="sj-pill warn">{t("出错", "Error")}</span>
          </div>
          <p className="sj-note warn updater-guard">
            {current.message || t("检查或下载更新失败，请稍后重试。", "Failed to check for or download the update. Please try again later.")}
          </p>
        </div>
      );
    }
    const guardBlocked = updaterGuardBlocked(current);
    const notesSummary = summarizeUpdaterNotes(current.notes);
    const packageText = formatUpdaterPackage(current.packageKind, current.packageBytes);
    const percent = updaterProgressPercent(current);
    const isDownloading = current.phase === "downloading";
    const isReady = current.phase === "ready";
    const isApplying = current.phase === "applying";
    const total = current.totalBytes ?? current.packageBytes ?? 0;
    return (
      <div className="updater-status" role="region" aria-label={t("更新状态", "Update status")}>
        <div className="updater-status-head">
          <strong>
            {isReady
              ? t(`更新已就绪 v${current.version ?? ""}`, `Update ready v${current.version ?? ""}`)
              : t(`发现新版本 v${current.version ?? ""}`, `New version available v${current.version ?? ""}`)}
          </strong>
          <span className={`sj-pill ${isReady ? "ok" : isDownloading ? "warn" : "muted"}`}>
            {isApplying
              ? t("正在应用", "Applying")
              : isReady
                ? t("已就绪", "Ready")
                : isDownloading
                  ? t("下载中", "Downloading")
                  : t("可更新", "Update available")}
          </span>
        </div>
        {notesSummary ? <p className="updater-notes">{notesSummary}</p> : null}
        <p className="updater-meta">{packageText}</p>
        {isDownloading ? (
          <div className="updater-progress">
            <div
              className="updater-progress-track"
              role="progressbar"
              aria-label={t("下载更新进度", "Update download progress")}
              aria-valuemin={0}
              aria-valuemax={total > 0 ? total : 100}
              aria-valuenow={Math.min(current.downloadedBytes ?? 0, total > 0 ? total : 100)}
            >
              <div className="updater-progress-fill" style={{ width: `${percent}%` }} />
            </div>
            <div className="updater-progress-label">
              <span>
                {formatUpdaterBytes(current.downloadedBytes)} /{" "}
                {total > 0 ? formatUpdaterBytes(total) : "—"}
              </span>
              <span>{percent}%</span>
            </div>
          </div>
        ) : null}
        {guardBlocked && !isApplying ? (
          <>
            <p className="sj-note warn updater-guard">{updaterGuardMessage(current)}</p>
            <div className="updater-actions">
              <button type="button" className="btn tiny" onClick={openUpdaterReleasePage}>
                {t("打开发布页", "Open release page")}
              </button>
            </div>
          </>
        ) : null}
        <div className="updater-actions">
          {isDownloading ? (
            <button
              type="button"
              className="btn tiny"
              onClick={() => void handleUpdaterCancel()}
            >
              {t("取消", "Cancel")}
            </button>
          ) : null}
          {!isDownloading && !isReady && !isApplying ? (
            <button
              type="button"
              className="btn tiny primary"
              disabled={updaterBusy}
              onClick={() => void handleUpdaterDownload()}
            >
              {t("下载更新", "Download update")}
            </button>
          ) : null}
          {isReady && !guardBlocked ? (
            <button
              type="button"
              className="btn tiny primary"
              disabled={updaterBusy}
              onClick={() => void handleUpdaterApply()}
            >
              {t("立即重启并更新", "Restart and update now")}
            </button>
          ) : null}
          {isApplying ? (
            <span className="field-hint updater-inline">{t("正在退出并应用更新，请稍候…", "Exiting and applying update, please wait…")}</span>
          ) : null}
        </div>
      </div>
    );
  };

  const handleAutostart = async (enabled: boolean) => {
    setError(null);
    setStatus(null);
    setAutostartNote(null);
    setAutostartBusy(true);
    try {
      const nextStatus = await api.setAutostart(newOperationId(), enabled);
      setAutostart(nextStatus);
      setMap((previous) => {
        const next = {
          ...previous,
          "app.autostart": nextStatus.enabled && !nextStatus.pathMismatch,
        };
        onSettingsChanged?.(toEntries(next));
        return next;
      });
      setAutostartNote(
        nextStatus.pathMismatch
          ? nextStatus.message
          : nextStatus.enabled
            ? t("已开启登录启动：静默显示右侧拉手，不抢焦点", "Launch at login enabled: shows the edge handle silently without stealing focus")
            : t("已关闭登录启动", "Launch at login disabled"),
      );
    } catch (err) {
      setAutostartNote(t(`设置登录启动失败：${errorText(err)}`, `Failed to set launch at login: ${errorText(err)}`));
    } finally {
      setAutostartBusy(false);
    }
  };

  const persistColors = async (next: ColorDef[]) => {
    setColorPalette(next);
    try {
      const valueJson = serializeColors(next);
      await api.setSetting(newOperationId(), "notes.colors", valueJson);
      setMap((previous) => {
        const merged = {
          ...previous,
          "notes.colors": next.map((item) => ({ id: item.id, name: item.name })),
        };
        onSettingsChanged?.(toEntries(merged));
        return merged;
      });
    } catch (err) {
      setError(t(`保存颜色设置失败：${errorText(err)}`, `Failed to save color settings: ${errorText(err)}`));
    }
  };

  const persistColorDisplay = async (value: "dot" | "tag") => {
    setColorDisplay(value);
    try {
      await api.setSetting(newOperationId(), "notes.color_display", JSON.stringify(value));
      setMap((previous) => {
        const merged = { ...previous, "notes.color_display": value };
        onSettingsChanged?.(toEntries(merged));
        return merged;
      });
    } catch (err) {
      setError(t(`保存颜色显示方式失败：${errorText(err)}`, `Failed to save color display mode: ${errorText(err)}`));
    }
  };

  const renameColor = (id: string, name: string) => {
    setColorPalette((previous) =>
      previous.map((item) => (item.id === id ? { ...item, name } : item)),
    );
  };

  const commitRenameColor = (id: string) => {
    const next = colorPalette.map((item) => ({ ...item }));
    if (next.some((item) => item.id === id && !item.name.trim())) {
      const fallback = defaultColorConfig().colors.find((item) => item.id === id)?.name ?? t("颜色", "Color");
      const repaired = next.map((item) =>
        item.id === id && !item.name.trim() ? { ...item, name: fallback } : item,
      );
      void persistColors(repaired);
      return;
    }
    void persistColors(next);
  };

  const dropColor = (targetIndex: number) => {
    const from = dragColorIndex.current;
    dragColorIndex.current = null;
    if (from === null || from === targetIndex || from < 0 || from >= colorPalette.length) return;
    const next = [...colorPalette];
    const [moved] = next.splice(from, 1);
    if (!moved) return;
    next.splice(targetIndex, 0, moved);
    void persistColors(next);
  };

  const createBackup = async () => {
    setBusy(true);
    setError(null);
    setBackupNote(null);
    try {
      const picked = await api.pickDirectory(t("选择备份保存目录", "Choose backup folder"));
      if (!picked || !picked.trim()) return;
      const backupRoot = picked.trim();
      const report = await api.createBackup(backupRoot);
      setLastBackupPath(report.backupDir);
      const label = report.fileName || report.backupDir;
      setBackupNote(
        t(
          `已创建一致性备份：${label}（${formatBytes(report.totalBytes)}，${report.attachmentCount} 个附件，保留 ${report.retained} 份）`,
          `Consistent backup created: ${label} (${formatBytes(report.totalBytes)}, ${report.attachmentCount} attachments, ${report.retained} kept)`,
        ),
      );
      await refreshBackups(backupRoot);
    } catch (err) {
      setBackupNote(t(`创建备份失败：${errorText(err)}`, `Failed to create backup: ${errorText(err)}`));
    } finally {
      setBusy(false);
    }
  };

  const openBackupFolder = async (path: string) => {
    try {
      await api.openInExplorer(path);
    } catch (err) {
      setBackupNote(t(`打开文件夹失败：${errorText(err)}`, `Failed to open folder: ${errorText(err)}`));
    }
  };

  const inspectSelectedBackup = async (path: string) => {
    const trimmed = path.trim();
    if (!trimmed) {
      setBackupInspection(null);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const info = await api.inspectBackup(trimmed);
      setBackupInspection(info);
      setBackupNote(
        t(
          `已校验备份 ZIP · ${formatDateTime(info.createdAt)} · v${info.appVersion}（Schema v${info.schemaVersion}）`,
          `Backup ZIP verified · ${formatDateTime(info.createdAt)} · v${info.appVersion} (Schema v${info.schemaVersion})`,
        ),
      );
    } catch (err) {
      setBackupInspection(null);
      setBackupNote(t(`校验备份失败：${errorText(err)}`, `Failed to verify backup: ${errorText(err)}`));
    } finally {
      setBusy(false);
    }
  };

  const pickBackupFile = async () => {
    setError(null);
    try {
      const picked = await api.pickBackupPath("zip");
      if (picked && picked.trim()) {
        setBackupDir(picked.trim());
        await inspectSelectedBackup(picked.trim());
      }
    } catch (err) {
      setBackupNote(t(`选择备份失败：${errorText(err)}`, `Failed to select backup: ${errorText(err)}`));
    }
  };

  const confirmInPlaceRestore = async () => {
    if (!backupDir.trim()) return;
    setBusy(true);
    setError(null);
    setInPlaceRestoreReport(null);
    try {
      const report = await api.stageInPlaceRestore(backupDir.trim(), true);
      setInPlaceRestoreReport(report);
      setInPlaceConfirmOpen(false);
      setBackupNote(
        t(
          `备份校验通过（${report.attachmentCount} 个附件），即将重启完成本机数据切换；切换前将自动保留本机原数据快照。`,
          `Backup verified (${report.attachmentCount} attachments). The app will restart to switch local data; a snapshot of current local data will be kept automatically.`,
        ),
      );
    } catch (err) {
      setInPlaceConfirmOpen(false);
      setBackupNote(t(`准备原地恢复失败：${errorText(err)}`, `Failed to prepare in-place restore: ${errorText(err)}`));
    } finally {
      setBusy(false);
    }
  };

  const runExport = async () => {
    setError(null);
    setExportNote(null);
    setBusy(true);
    try {
      const picked = await api.pickDirectory(t("选择 Markdown 导出目录", "Choose Markdown export folder"));
      if (!picked || !picked.trim()) return;
      const targetDir = picked.trim();
      setExportDir(targetDir);
      const report = await api.exportMarkdown(targetDir, false);
      setExportNote(
        t(
          `已导出 ${report.notes} 条便签、${report.attachments} 个附件到 ${report.exportDir}`,
          `Exported ${report.notes} notes and ${report.attachments} attachments to ${report.exportDir}`,
        ),
      );
    } catch (err) {
      setExportNote(t(`导出失败：${errorText(err)}`, `Export failed: ${errorText(err)}`));
    } finally {
      setBusy(false);
    }
  };

  const previewReminderSound = async () => {
    setError(null);
    setSoundNote(null);
    try {
      const played = await api.playReminderSound();
      setSoundNote(
        played
          ? t("已播放提醒提示音（约 0.4 秒）", "Played reminder sound (about 0.4 s)")
          : t("未播放：当前无可用音频设备", "Not played: no audio device available"),
      );
    } catch (err) {
      setSoundNote(t(`试听失败：${errorText(err)}`, `Preview failed: ${errorText(err)}`));
    }
  };

  const previewCompletionSound = async () => {
    setError(null);
    setCompletionSoundNote(null);
    try {
      const played = await api.playCompletionSound();
      setCompletionSoundNote(
        played
          ? t("已播放完成音效", "Played completion sound")
          : t("未播放：当前无可用音频设备", "Not played: no audio device available"),
      );
    } catch (err) {
      setCompletionSoundNote(t(`试听失败：${errorText(err)}`, `Preview failed: ${errorText(err)}`));
    }
  };

  const updateMemoryToggle = async (
    field: "recommendEnabled" | "inputHintEnabled",
    key: string,
    value: boolean,
  ) => {
    const ok = await updateSetting(key, value);
    if (ok) {
      setMemoryStatus((previous) => (previous ? { ...previous, [field]: value } : previous));
    }
  };

  // ---------------------------------------------------------------- MCP 外部接入

  const applyMcpStatus = (nextStatus: McpStatus) => {
    setMcpStatus(nextStatus);
    const merged = {
      ...map,
      "mcp.enabled": nextStatus.enabled,
      "mcp.read_enabled": nextStatus.readEnabled,
      "mcp.write_enabled": nextStatus.writeEnabled,
      "mcp.consent_acked_at": nextStatus.consentAckedAt,
    };
    setMap(merged);
    onSettingsChanged?.(toEntries(merged));
  };

  const handleToggleMcpRead = async (next: boolean) => {
    setError(null);
    setMcpNote(null);
    setMcpBusy(true);
    try {
      // §4.1：开启读取即生效，不弹首次说明；关闭读取同时关闭写入，重新打开读取不自动恢复写入。
      const nextStatus = await api.setMcpPolicy(newOperationId(), next, next, false);
      applyMcpStatus(nextStatus);
      setMcpNote(
        next
          ? t("已开启允许读取：外部 Agent 可在客户端授权范围内查询公开记录。", "Read access enabled: external agents can query public records within the client's authorized scope.")
          : t("已关闭 MCP 外部接入：外部读写调用立即停止。", "MCP external access disabled: external read/write calls stop immediately."),
      );
    } catch (err) {
      const message = t(`设置 MCP 策略失败：${errorText(err)}`, `Failed to set MCP policy: ${errorText(err)}`);
      setMcpNote(message);
      setError(message);
    } finally {
      setMcpBusy(false);
    }
  };

  const handleToggleMcpWrite = async (next: boolean) => {
    if (next && !(mcpStatus?.enabled && mcpStatus?.readEnabled)) {
      setMcpNote(t("请先开启「允许读取」，再开启「允许写入」。", "Enable \"Allow reading\" before \"Allow writing\"."));
      return;
    }
    setError(null);
    setMcpNote(null);
    setMcpBusy(true);
    try {
      const nextStatus = await api.setMcpPolicy(newOperationId(), true, true, next);
      applyMcpStatus(nextStatus);
      setMcpNote(
        next
          ? t("已开启允许写入：获写权限的客户端可直接新增、修改、完成、重开和删除普通记录。", "Write access enabled: authorized clients can create, edit, complete, reopen, and delete regular notes directly.")
          : t("已关闭允许写入：外部 Agent 仅可只读查询。", "Write access disabled: external agents can only query read-only."),
      );
    } catch (err) {
      const message = t(`设置 MCP 写入策略失败：${errorText(err)}`, `Failed to set MCP write policy: ${errorText(err)}`);
      setMcpNote(message);
      setError(message);
    } finally {
      setMcpBusy(false);
    }
  };

  const handleCreateMcpClient = async () => {
    const name = mcpClientName.trim();
    if (!name) {
      setMcpNote(t("请先填写客户端名称。", "Please enter a client name."));
      return;
    }
    setError(null);
    setMcpNote(null);
    setMcpBusy(true);
    try {
      const created = await api.createMcpClient(newOperationId(), name, mcpClientScope);
      setCreatedMcpClient(created);
      setMcpClientName("");
      setMcpStatus((current) =>
        current
          ? {
              ...current,
              clients: [
                created.client,
                ...current.clients.filter((client) => client.id !== created.client.id),
              ],
            }
          : current,
      );
      setMcpNote(t("已创建授权客户端：明文令牌仅显示这一次，请立即复制保存。", "Authorized client created: the plaintext token is shown only once. Copy and save it now."));
    } catch (err) {
      const message = t(`创建 MCP 客户端失败：${errorText(err)}`, `Failed to create MCP client: ${errorText(err)}`);
      setMcpNote(message);
      setError(message);
    } finally {
      setMcpBusy(false);
    }
  };

  const handleCopyMcp = async (text: string, label: string) => {
    const copied = await copyText(text);
    setMcpNote(
      copied
        ? t(`已复制${label}到剪贴板。`, `Copied ${label} to clipboard.`)
        : t(`剪贴板不可用，请手动选中${label}复制。`, `Clipboard unavailable. Please select and copy the ${label} manually.`),
    );
  };

  const handleRevokeMcpClient = async (clientId: string, name: string) => {
    setError(null);
    setMcpNote(null);
    setMcpBusy(true);
    try {
      const nextStatus = await api.revokeMcpClient(newOperationId(), clientId);
      applyMcpStatus(nextStatus);
      setClientMenuId(null);
      setMcpNote(t(`已取消「${name}」授权：后续 MCP 调用将立即被拒绝，可随时恢复。`, `Revoked authorization for "${name}": subsequent MCP calls will be rejected immediately; you can restore it anytime.`));
      await refreshMcpData();
    } catch (err) {
      const message = t(`取消授权失败：${errorText(err)}`, `Failed to revoke authorization: ${errorText(err)}`);
      setMcpNote(message);
      setError(message);
    } finally {
      setMcpBusy(false);
    }
  };

  const handleRestoreMcpClient = async (clientId: string, name: string) => {
    setError(null);
    setMcpNote(null);
    setMcpBusy(true);
    try {
      const nextStatus = await api.restoreMcpClient(newOperationId(), clientId);
      applyMcpStatus(nextStatus);
      setClientMenuId(null);
      setMcpNote(t(`已恢复「${name}」授权：将按当前全局开关生效（不会自动开启全局开关）。`, `Restored authorization for "${name}": it will follow the current global switches (global switches are not enabled automatically).`));
      await refreshMcpData();
    } catch (err) {
      const message = t(`恢复授权失败：${errorText(err)}`, `Failed to restore authorization: ${errorText(err)}`);
      setMcpNote(message);
      setError(message);
    } finally {
      setMcpBusy(false);
    }
  };

  const handleStartEditMcpClient = (client: { id: string; name: string; scope: string }) => {
    setEditingClientId(client.id);
    setEditClientName(client.name);
    setEditClientScope(client.scope === "read_write" ? "read_write" : "read");
    setEditRotateToken(false);
    setClientMenuId(null);
    setConfirmDeleteClientId(null);
    setMcpNote(null);
  };

  const handleSaveEditMcpClient = async (clientId: string) => {
    const trimmed = editClientName.trim();
    if (!trimmed) {
      setMcpNote(t("客户端名称不能为空。", "Client name cannot be empty."));
      return;
    }
    setError(null);
    setMcpNote(null);
    setMcpBusy(true);
    if (editRotateToken) {
      setCreatedMcpClient(null);
    }
    try {
      const result = await api.updateMcpClient(
        newOperationId(),
        clientId,
        trimmed,
        editClientScope,
        editRotateToken,
      );
      applyMcpStatus(result.status);
      setEditingClientId(null);
      setEditRotateToken(false);
      if (result.token && result.configJson) {
        setCreatedMcpClient({
          client: result.client,
          token: result.token,
          configJson: result.configJson,
        });
        setMcpNote(t(`已更新「${result.client.name}」并更换令牌：旧令牌已失效，新明文令牌仅显示这一次。`, `Updated "${result.client.name}" and rotated the token: the old token is now invalid; the new plaintext token is shown only once.`));
      } else {
        setMcpNote(t(`已保存「${result.client.name}」的修改。`, `Saved changes to "${result.client.name}".`));
      }
      await refreshMcpData();
    } catch (err) {
      const message = t(`修改客户端失败：${errorText(err)}`, `Failed to update client: ${errorText(err)}`);
      setMcpNote(message);
      setError(message);
    } finally {
      setMcpBusy(false);
    }
  };

  const handleDeleteMcpClient = async (clientId: string, name: string) => {
    setError(null);
    setMcpNote(null);
    setMcpBusy(true);
    try {
      const nextStatus = await api.deleteMcpClient(newOperationId(), clientId);
      applyMcpStatus(nextStatus);
      setCreatedMcpClient((cur) => (cur?.client.id === clientId ? null : cur));
      if (editingClientId === clientId) setEditingClientId(null);
      setConfirmDeleteClientId(null);
      setClientMenuId(null);
      setMcpNote(t(`已删除「${name}」授权：历史审计仍保留，便签不受影响。`, `Deleted authorization for "${name}": audit history is retained and notes are unaffected.`));
      await refreshMcpData();
    } catch (err) {
      const message = t(`删除授权失败：${errorText(err)}`, `Failed to delete authorization: ${errorText(err)}`);
      setMcpNote(message);
      setError(message);
    } finally {
      setMcpBusy(false);
    }
  };

  const idleSetting = map["app.idle_collapse_sec"];
  const idleValue =
    idleSetting === undefined || idleSetting === null || idleSetting === "instant"
      ? "instant"
      : idleSetting === "manual" || Number(idleSetting) <= 0
        ? "manual"
        : String(Number(idleSetting));
  const idleDescription =
    idleValue === "instant"
      ? t("点到其他应用或桌面就收起，未写完的内容会留在草稿中。", "Collapses when you switch to another app or the desktop; unfinished content stays in drafts.")
      : idleValue === "manual"
        ? t("点击右上角收起按钮，或按 Esc 逐层退出。", "Click the collapse button at the top right, or press Esc to step back.")
        : t(
            `离开星便签 ${idleValue === "60" ? "1 分钟" : `${idleValue} 秒`}后收起，期间回来会取消计时。`,
            `Collapses after leaving StellaJot for ${idleValue === "60" ? "1 minute" : `${idleValue} seconds`}; returning in time cancels the timer.`,
          );

  const storedTheme = String(map["window.theme"] ?? "");
  const currentTheme =
    storedTheme === "starry" ||
    storedTheme === "pine" ||
    storedTheme === "porcelain" ||
    storedTheme === "dusk"
      ? storedTheme
      : storedTheme === "mist"
        ? "porcelain"
        : map["window.appearance"] === "dark"
          ? "dusk"
          : "porcelain";

  const carryOverTodos = map["schedule.carry_over_enabled"] !== false;
  const carryOverNotes =
    map["schedule.carry_over_notes_enabled"] === true ||
    map["schedule.carry_over_notes_enabled"] === "true";

  const recommendSettingValue = map["memory.recommend_enabled"];
  const recommendEnabled =
    typeof recommendSettingValue === "boolean"
      ? recommendSettingValue
      : memoryStatus?.recommendEnabled ?? true;
  const inputHintSettingValue = map["memory.input_hint_enabled"];
  const inputHintEnabled =
    typeof inputHintSettingValue === "boolean"
      ? inputHintSettingValue
      : memoryStatus?.inputHintEnabled ?? false;

  const mcpReadOn = Boolean(mcpStatus?.enabled && mcpStatus?.readEnabled);
  const mcpWriteOn = Boolean(mcpStatus?.writeEnabled);
  const showMcpManagement = Boolean(
    mcpReadOn || mcpWriteOn || createdMcpClient || (mcpStatus?.clients.length ?? 0) > 0,
  );

  const latestBackup = backups[0] ?? null;

  return (
    <div className="drawer-backdrop" role="presentation" onClick={onClose}>
      <aside
        className="settings-drawer settings-v2"
        role="dialog"
        aria-modal="true"
        aria-label={t("设置", "Settings")}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
      >
        <header className="drawer-head">
          <div className="drawer-title-wrap">
            <strong className="drawer-title">{t("设置", "Settings")}</strong>
            <span
              className="settings-version"
              title={versionInfo ? versionInfo.display : t("星便签 StellaJot", "StellaJot")}
            >
              {versionInfo
                ? versionInfo.dirty
                  ? `v${versionInfo.baseVersion}-dev`
                  : `v${versionInfo.version}`
                : ""}
            </span>
          </div>
          <button
            type="button"
            className="settings-close"
            aria-label={t("关闭设置", "Close settings")}
            title={t("关闭设置（Esc）", "Close settings (Esc)")}
            onClick={onClose}
          >
            ×
          </button>
        </header>

        {onOpenDrafts || onOpenTrash ? (
          <div className="settings-quick-row mobile-settings-quick-row" role="group" aria-label={t("快捷入口", "Quick access")}>
            {onOpenDrafts ? (
              <button
                type="button"
                className="settings-quick-card mobile-settings-quick-card"
                onClick={() => onOpenDrafts()}
              >
                <span className="settings-quick-copy">
                  <span className="settings-quick-title mobile-settings-quick-title">{t("草稿箱", "Drafts")}</span>
                  <span className="settings-quick-sub mobile-settings-quick-sub">
                    {draftCount > 0
                      ? t(`${draftCount} 条未发送`, `${draftCount} unsent`)
                      : t("暂无未保存草稿", "No unsaved drafts")}
                  </span>
                </span>
                {draftCount > 0 ? (
                  <span className="settings-quick-badge mobile-settings-quick-badge">{draftCount}</span>
                ) : (
                  <span className="settings-quick-arrow" aria-hidden="true">›</span>
                )}
              </button>
            ) : null}
            {onOpenTrash ? (
              <button
                type="button"
                className="settings-quick-card mobile-settings-quick-card"
                onClick={() => onOpenTrash()}
              >
                <span className="settings-quick-copy">
                  <span className="settings-quick-title mobile-settings-quick-title">{t("回收站", "Trash")}</span>
                  <span className="settings-quick-sub mobile-settings-quick-sub">{t("30 天内可恢复", "Recoverable for 30 days")}</span>
                </span>
                <span className="settings-quick-arrow" aria-hidden="true">›</span>
              </button>
            ) : null}
          </div>
        ) : null}

        <nav className="settings-tabs" role="tablist" aria-label={t("设置分类", "Settings categories")}>
          {(
            [
              { id: "general", label: t("常规", "General") },
              { id: "data", label: t("数据", "Data") },
              { id: "advanced", label: t("高级", "Advanced") },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              className={`settings-tab ${activeTab === tab.id ? "active" : ""}`}
              onClick={() => setActiveTab(tab.id)}
            >
              <span>{tab.label}</span>
            </button>
          ))}
        </nav>

        {error ? (
          <p className="inline-error settings-banner" role="alert">
            {error}
          </p>
        ) : null}
        {status ? (
          <p className="inline-status settings-banner" role="status">
            {status}
          </p>
        ) : null}
        {loading ? <p className="muted settings-banner">{t("正在读取设置…", "Loading settings…")}</p> : null}

        <div className="settings-body">
          {/* ======================== Tab 1: 常规 ======================== */}
          {activeTab === "general" ? (
            <div role="tabpanel" aria-label={t("常规", "General")} className="settings-panel">
              <section
                className="settings-group sj-card"
                aria-label={t("界面语言", "Interface language")}
              >
                <h3>{t("界面语言", "Interface language")}</h3>
                <label className="sj-row">
                  <span className="sj-row-left">
                    <span className="sj-row-title">{t("界面语言", "Display language")}</span>
                    <span className="sj-row-sub">
                      {t(
                        "切换后所有窗口即时生效",
                        "Applies to all windows immediately",
                      )}
                    </span>
                  </span>
                  <select
                    className="sj-select"
                    aria-label={t("界面语言", "Display language")}
                    value={resolveLanguage(map["app.language"])}
                    onChange={(event) => {
                      const next = resolveLanguage(event.target.value);
                      setLanguage(next);
                      void updateSetting("app.language", next);
                    }}
                  >
                    <option value="zh-CN">{t("简体中文", "Simplified Chinese")}</option>
                    <option value="en-US">English</option>
                  </select>
                </label>
              </section>

              <section className="settings-group sj-card" aria-label={t("外观与主题", "Appearance & theme")}>
                <h3>{t("主题", "Theme")}</h3>
                <div className="sj-themes" role="radiogroup" aria-label={t("主题", "Theme")}>
                  {THEME_OPTIONS.map((item) => (
                    <label
                      key={item.value}
                      className={`sj-theme-btn ${currentTheme === item.value ? "active" : ""}`}
                      data-theme-preview={item.value}
                      title={t(item.ariaLabel, item.ariaLabelEn)}
                    >
                      <input
                        type="radio"
                        name="theme"
                        value={item.value}
                        aria-label={t(item.ariaLabel, item.ariaLabelEn)}
                        checked={currentTheme === item.value}
                        onChange={() => void updateSetting("window.theme", item.value)}
                      />
                      <span className="sj-swatch" aria-hidden="true">
                        {item.swatch.map((hex) => (
                          <i key={hex} style={{ background: hex }} />
                        ))}
                      </span>
                      <span className="sj-theme-name">{t(item.shortLabel, item.shortLabelEn)}</span>
                      <span className="sj-theme-mode" aria-hidden="true">
                        {t(item.modeLabel, item.modeLabelEn)}
                      </span>
                    </label>
                  ))}
                </div>
              </section>

              <section className="settings-group sj-card" aria-label={t("窗口与行为", "Window & behavior")}>
                <h3>{isOhos ? t("系统与体验", "System & experience") : t("窗口与行为", "Window & behavior")}</h3>
                {caps.supportsEdgeDock ? (
                  <>
                    <label className="sj-row">
                      <span className="sj-row-title">{t("离开星便签后收起", "Collapse after leaving StellaJot")}</span>
                      <select
                        className="sj-select"
                        aria-label={t("离开星便签后收起", "Collapse after leaving StellaJot")}
                        value={idleValue}
                        onChange={(event) =>
                          void updateSetting(
                            "app.idle_collapse_sec",
                            event.target.value === "instant"
                              ? "instant"
                              : event.target.value === "manual"
                                ? "manual"
                                : Number(event.target.value),
                          )
                        }
                      >
                        <option value="instant">{t("立即（0 秒）", "Immediately (0 s)")}</option>
                        <option value="10">{t("10 秒", "10 seconds")}</option>
                        <option value="30">{t("30 秒", "30 seconds")}</option>
                        <option value="60">{t("1 分钟", "1 minute")}</option>
                        <option value="manual">{t("仅手动", "Manual only")}</option>
                      </select>
                    </label>
                    <p className="field-hint sj-sub-hint" role="status">
                      {idleDescription}
                    </p>
                  </>
                ) : null}

                {caps.supportsAutostart ? (
                  <>
                    <label className="sj-row">
                      <span className="sj-row-left">
                        <span className="sj-row-title">{t("登录 Windows 时启动", "Launch at Windows sign-in")}</span>
                        <span className="sj-row-sub">{t("静默显示右侧拉手，不抢焦点", "Show the right-edge handle silently without stealing focus")}</span>
                      </span>
                      <input
                        type="checkbox"
                        className="sj-switch"
                        aria-label={t("登录 Windows 时启动", "Launch at Windows sign-in")}
                        checked={autostart ? autostart.enabled : Boolean(map["app.autostart"])}
                        disabled={autostartBusy || autostart?.supported === false}
                        onChange={(event) => void handleAutostart(event.target.checked)}
                      />
                    </label>
                    {autostart?.pathMismatch ? (
                      <div className="inline-warn" role="alert">
                        <p>{autostart.message}</p>
                        <button
                          type="button"
                          className="btn tiny primary"
                          disabled={autostartBusy}
                          onClick={() => void handleAutostart(true)}
                        >
                          {t("重新绑定当前程序路径", "Rebind current app path")}
                        </button>
                      </div>
                    ) : null}
                    {autostartNote ? (
                      <p className="inline-status" role="status">
                        {autostartNote}
                      </p>
                    ) : null}
                  </>
                ) : null}

                {caps.supportsGlobalHotkey ? (
                  <div className="sj-row">
                    <span className="sj-row-title">{t("快捷浮窗热键", "Quick Bar shortcut")}</span>
                    <span className="sj-row-right">
                      {shortcut ? (
                        <>
                          <kbd className="sj-kbd">{shortcut.accelerator}</kbd>
                          <span className={`sj-pill ${shortcut.registered ? "ok" : "warn"}`}>
                            {shortcut.registered ? t("已就绪", "Ready") : t("未注册", "Not registered")}
                          </span>
                        </>
                      ) : (
                        <span className="sj-row-sub">{t("托盘菜单「新建便签」可用", "Available from tray menu \"New note\"")}</span>
                      )}
                      <button
                        ref={hotkeyBtnRef}
                        type="button"
                        className="btn tiny"
                        disabled={shortcutBusy}
                        aria-expanded={recordingShortcut}
                        onClick={() =>
                          recordingShortcut ? stopShortcutRecording() : startShortcutRecording()
                        }
                      >
                        {recordingShortcut ? t("取消", "Cancel") : t("修改", "Change")}
                      </button>
                    </span>
                  </div>
                ) : null}
                {recordingShortcut ? (
                  <div className="shortcut-recorder" role="region" aria-label={t("录制新热键", "Record new shortcut")}>
                    <p className="shortcut-recorder-prompt">
                      {shortcutBusy
                        ? t("正在切换热键…", "Switching shortcut…")
                        : t("请按下新的组合键（需含 Ctrl 或 Alt，按 Esc 取消）", "Press a new key combination (must include Ctrl or Alt; press Esc to cancel)")}
                    </p>
                    <div className="shortcut-presets" role="group" aria-label={t("推荐热键", "Suggested shortcuts")}>
                      {(["Ctrl+Alt+N", "Ctrl+Shift+Space", "Alt+Space"] as const).map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          className="btn tiny"
                          disabled={shortcutBusy}
                          onClick={() => void applyShortcutAccelerator(preset)}
                        >
                          {preset}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
                {shortcutFormError ? (
                  <p className="inline-error" role="alert">
                    {shortcutFormError}
                  </p>
                ) : null}
                {shortcut?.error ? (
                  <div className="inline-warn" role="alert">
                    <p>{shortcut.error}</p>
                    {shortcut.hint ? <p className="field-hint">{shortcut.hint}</p> : null}
                  </div>
                ) : null}

                <label className="sj-row">
                  <span className="sj-row-left">
                    <span className="sj-row-title">{t("截图时隐藏星便签窗口", "Hide StellaJot windows while capturing")}</span>
                    <span className="sj-row-sub">{t("截图时自动隐藏主面板、快捷栏、独立便签与原图预览，完成后恢复", "Automatically hides the main panel, Quick Bar, standalone notes, and image preview during capture, then restores them")}</span>
                  </span>
                  <input
                    type="checkbox"
                    className="sj-switch"
                    aria-label={t("截图时隐藏星便签窗口", "Hide StellaJot windows while capturing")}
                    checked={map["capture.hide_windows"] !== false}
                    onChange={(event) =>
                      void updateSetting("capture.hide_windows", event.target.checked)
                    }
                  />
                </label>

                <label className="sj-row">
                  <span className="sj-row-left">
                    <span className="sj-row-title">{t("放大窗口保持便签淡彩底色", "Keep tinted note background in expanded window")}</span>
                    <span className="sj-row-sub">{t("关闭时采用护眼纯白/深曜石纸面 + 顶部色带", "When off, uses eye-friendly pure white / deep obsidian paper with a top color band")}</span>
                  </span>
                  <input
                    type="checkbox"
                    className="sj-switch"
                    aria-label={t("放大窗口保持便签淡彩底色", "Keep tinted note background in expanded window")}
                    checked={
                      map["notes.expanded_keep_tint"] === true ||
                      map["notes.expanded_keep_tint"] === "true"
                    }
                    onChange={(event) =>
                      void updateSetting("notes.expanded_keep_tint", event.target.checked)
                    }
                  />
                </label>

                <label className="sj-row">
                  <span className="sj-row-left">
                    <span className="sj-row-title">{t("界面过渡动画", "UI transition animations")}</span>
                    <span className="sj-row-sub">
                      {t(
                        "控制纸屑礼花、完成离场与界面过渡；关闭后改为静态切换",
                        "Controls confetti, completion exit and UI transition animations; when off, switches instantly",
                      )}
                    </span>
                  </span>
                  <select
                    className="sj-select"
                    aria-label={t("界面过渡动画", "UI transition animations")}
                    value={transitionsEnabled ? "on" : "off"}
                    onChange={(event) =>
                      void updateSetting(
                        "window.reduce_motion",
                        event.target.value === "on" ? "false" : "true",
                      )
                    }
                  >
                    <option value="on">{t("开启", "On")}</option>
                    <option value="off">{t("关闭", "Off")}</option>
                  </select>
                </label>
              </section>

              {isOhos ? (
                <section className="settings-group sj-card" aria-label={t("鸿蒙系统能力", "HarmonyOS capabilities")}>
                  <h3>{t("鸿蒙原生能力", "HarmonyOS native features")}</h3>
                  <div className="sj-row">
                    <span className="sj-row-left">
                      <span className="sj-row-title">{t("桌面万能卡片", "Home screen widgets")}</span>
                      <span className="sj-row-sub">{t("1×1 / 2×2 / 2×4 / 4×4 · 桌面勾选与私密盲写", "1×1 / 2×2 / 2×4 / 4×4 · home screen check-off and private blind input")}</span>
                    </span>
                    <button
                      type="button"
                      className="btn tiny"
                      onClick={() => {
                        void nativeMobile
                          .widgetSyncAll()
                          .then(() => setWidgetSyncNote(t("已同步刷新全部桌面万能卡片", "All home screen widgets refreshed")))
                          .catch(() => setWidgetSyncNote(t("当前环境暂无已添加桌面卡片", "No home screen widgets added in this environment")));
                      }}
                    >
                      {t("立即刷新", "Refresh now")}
                    </button>
                  </div>
                  <div className="sj-row">
                    <span className="sj-row-left">
                      <span className="sj-row-title">{t("实况窗与小艺意图", "Live View and Celia intents")}</span>
                      <span className="sj-row-sub">{t("录音中/临近提醒实况胶囊 · 小艺免解锁私密盲写", "Recording / upcoming reminder Live capsules · Celia adds private notes without unlocking")}</span>
                    </span>
                    <span className="sj-pill ok">{t("已就绪", "Ready")}</span>
                  </div>
                  <div className="sj-row">
                    <span className="sj-row-left">
                      <span className="sj-row-title">{t("离线 OCR 与私密防截屏", "Offline OCR and private screenshot protection")}</span>
                      <span className="sj-row-sub">{t("Core Vision / Core Speech 端侧离线 · 进入私密自动防截屏", "Core Vision / Core Speech on-device offline · automatically blocks screenshots in Private Space")}</span>
                    </span>
                    <span className="sj-pill ok">{t("本地离线", "Local offline")}</span>
                  </div>
                  {widgetSyncNote ? (
                    <p className="inline-status" role="status">
                      {widgetSyncNote}
                    </p>
                  ) : null}
                </section>
              ) : null}

              <section className="settings-group sj-card" aria-label={t("日程与声音", "Schedule & sound")}>
                <h3>{t("日程与声音", "Schedule & sound")}</h3>
                <label className="sj-row">
                  <span className="sj-row-title">{t("跨日整理时间", "Day rollover time")}</span>
                  <select
                    className="sj-select"
                    aria-label={t("跨日整理时间", "Day rollover time")}
                    value={String(map["schedule.rollover_hour"] ?? 4)}
                    onChange={(event) =>
                      void updateSetting("schedule.rollover_hour", Number(event.target.value))
                    }
                  >
                    {Array.from({ length: 24 }, (_, hour) => (
                      <option key={hour} value={hour}>
                        {String(hour).padStart(2, "0")}:00
                      </option>
                    ))}
                  </select>
                </label>

                <label className="sj-row">
                  <span className="sj-row-left">
                    <span className="sj-row-title">{t("未完成提醒带到今天", "Carry unfinished reminders to today")}</span>
                    <span className="sj-row-sub">{t("默认开启，保留原计划日", "On by default; keeps the original scheduled date")}</span>
                  </span>
                  <input
                    type="checkbox"
                    className="sj-switch"
                    aria-label={t("未完成提醒带到今天", "Carry unfinished reminders to today")}
                    checked={carryOverTodos}
                    onChange={(event) =>
                      void updateSetting("schedule.carry_over_enabled", event.target.checked)
                    }
                  />
                </label>

                <label className="sj-row">
                  <span className="sj-row-left">
                    <span className="sj-row-title">{t("未完成便签带到今天", "Carry unfinished notes to today")}</span>
                    <span className="sj-row-sub">{t("默认关闭，保留原记录日期", "Off by default; keeps the original recorded date")}</span>
                  </span>
                  <input
                    type="checkbox"
                    className="sj-switch"
                    aria-label={t("未完成便签带到今天", "Carry unfinished notes to today")}
                    checked={carryOverNotes}
                    onChange={(event) =>
                      void updateSetting("schedule.carry_over_notes_enabled", event.target.checked)
                    }
                  />
                </label>

                <label className="sj-row">
                  <span className="sj-row-title">{t("截止前一天提前提醒", "Remind one day before due date")}</span>
                  <input
                    type="checkbox"
                    className="sj-switch"
                    aria-label={t("开启提前准备视图", "Enable advance preparation view")}
                    checked={Boolean(map["schedule.prep_enabled"] ?? false)}
                    onChange={(event) =>
                      void updateSetting("schedule.prep_enabled", event.target.checked)
                    }
                  />
                </label>

                <div className="sj-divider" />

                <div className="sj-row">
                  <span className="sj-row-title">{t("提醒音效", "Reminder sound")}</span>
                  <span className="sj-row-right">
                    <button
                      type="button"
                      className="btn tiny sj-ghost-btn"
                      aria-label={t("试听提醒音", "Preview reminder sound")}
                      onClick={() => void previewReminderSound()}
                    >
                      {t("试听", "Preview")}
                    </button>
                    <input
                      type="checkbox"
                      className="sj-switch"
                      aria-label={t("提醒音效", "Reminder sound")}
                      checked={map["reminders.sound_enabled"] !== false}
                      onChange={(event) =>
                        void updateSetting("reminders.sound_enabled", event.target.checked)
                      }
                    />
                  </span>
                </div>
                {soundNote ? (
                  <p className="inline-status" role="status">
                    {soundNote}
                  </p>
                ) : null}

                <div className="sj-row">
                  <span className="sj-row-title">{t("完成音效", "Completion sound")}</span>
                  <span className="sj-row-right">
                    <button
                      type="button"
                      className="btn tiny sj-ghost-btn"
                      aria-label={t("试听完成音", "Preview completion sound")}
                      onClick={() => void previewCompletionSound()}
                    >
                      {t("试听", "Preview")}
                    </button>
                    <input
                      type="checkbox"
                      className="sj-switch"
                      aria-label={t("完成音效", "Completion sound")}
                      checked={
                        map["reminders.complete_sound_enabled"] !== false &&
                        map["reminders.complete_sound_enabled"] !== "false"
                      }
                      onChange={(event) =>
                        void updateSetting("reminders.complete_sound_enabled", event.target.checked)
                      }
                    />
                  </span>
                </div>
                {completionSoundNote ? (
                  <p className="inline-status" role="status">
                    {completionSoundNote}
                  </p>
                ) : null}

                <label className="sj-row">
                  <span className="sj-row-left">
                    <span className="sj-row-title">{t("重要提醒每隔 3 分钟轻提示", "Repeat gentle alert every 3 minutes for important reminders")}</span>
                    <span className="sj-row-sub">
                      {t("重要提醒弹窗常驻未处理时，每隔 3 分钟再轻响一次", "When an important reminder stays unhandled, plays another gentle sound every 3 minutes")}
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    className="sj-switch"
                    aria-label={t("重要提醒二次轻提示", "Gentle repeat alert for important reminders")}
                    checked={
                      map["reminders.urgent_nag_enabled"] !== false &&
                      map["reminders.urgent_nag_enabled"] !== "false"
                    }
                    onChange={(event) =>
                      void updateSetting("reminders.urgent_nag_enabled", event.target.checked)
                    }
                  />
                </label>
              </section>

              <details className="sj-fold" aria-label={t("便签颜色", "Note colors")}>
                <summary>
                  <span>{t("便签颜色", "Note colors")}</span>
                  <span
                    className="sj-color-dots"
                    title={colorPalette.map((item) => item.name).join(" · ")}
                    aria-hidden="true"
                  >
                    {colorPalette.map((item) => (
                      <i
                        key={item.id}
                        className="sj-dot"
                        style={{ background: item.hex }}
                      />
                    ))}
                  </span>
                </summary>
                <div className="sj-fold-body">
                  <label className="sj-row">
                    <span className="sj-row-title">{t("显示方式", "Display mode")}</span>
                    <select
                      className="sj-select"
                      aria-label={t("颜色标签显示方式", "Color label display mode")}
                      value={colorDisplay}
                      onChange={(event) =>
                        void persistColorDisplay(event.target.value as "dot" | "tag")
                      }
                    >
                      <option value="dot">{t("仅颜色", "Color only")}</option>
                      <option value="tag">{t("颜色 + #标签", "Color + #tag")}</option>
                    </select>
                  </label>
                  <ul className="color-settings-list" aria-label={t("颜色列表", "Color list")}>
                    {colorPalette.map((item, index) => (
                      <li
                        key={item.id}
                        className="color-settings-row"
                        onDragOver={(event) => event.preventDefault()}
                        onDrop={(event) => {
                          event.preventDefault();
                          dropColor(index);
                        }}
                        data-color-id={item.id}
                      >
                        <span
                          className="color-drag-handle"
                          aria-hidden="true"
                          title={t("拖动排序", "Drag to reorder")}
                          draggable
                          onDragStart={(event) => {
                            dragColorIndex.current = index;
                            event.stopPropagation();
                            if (event.dataTransfer) {
                              event.dataTransfer.effectAllowed = "move";
                              try {
                                event.dataTransfer.setData("text/plain", item.id);
                              } catch {
                                // 测试环境无 dataTransfer 时忽略
                              }
                            }
                          }}
                          onDragEnd={() => {
                            dragColorIndex.current = null;
                          }}
                        >
                          ⋮⋮
                        </span>
                        <span
                          className="color-dot"
                          style={{ background: item.hex }}
                          aria-hidden="true"
                        />
                        <input
                          aria-label={t(`颜色名称 ${item.id}`, `Color name ${item.id}`)}
                          value={item.name}
                          onChange={(event) => renameColor(item.id, event.target.value)}
                          onBlur={() => commitRenameColor(item.id)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") event.currentTarget.blur();
                          }}
                        />
                        <div className="color-order-buttons">
                          <button
                            type="button"
                            className="btn tiny"
                            aria-label={t(`上移颜色 ${item.name}`, `Move ${item.name} up`)}
                            disabled={index === 0}
                            onClick={() => {
                              const next = [...colorPalette];
                              const [moved] = next.splice(index, 1);
                              if (moved) {
                                next.splice(index - 1, 0, moved);
                                void persistColors(next);
                              }
                            }}
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            className="btn tiny"
                            aria-label={t(`下移颜色 ${item.name}`, `Move ${item.name} down`)}
                            disabled={index === colorPalette.length - 1}
                            onClick={() => {
                              const next = [...colorPalette];
                              const [moved] = next.splice(index, 1);
                              if (moved) {
                                next.splice(index + 1, 0, moved);
                                void persistColors(next);
                              }
                            }}
                          >
                            ↓
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                  <p className="field-hint">
                    {t("改名全局生效，不把标签写入正文；拖动左侧柄或点箭头排序。", "Renames apply globally and are not written into note text; drag the left handle or use the arrows to reorder.")}
                  </p>
                </div>
              </details>
            </div>
          ) : null}

          {/* ======================== Tab 3: 高级（统一离线引擎 + 连接 AI 助手） ======================== */}
          {activeTab === "advanced" ? (
            <div role="tabpanel" aria-label={t("高级", "Advanced")} className="settings-panel">
              {!isOhos ? (
                <section className="settings-group sj-card" aria-label={t("离线引擎管理", "Offline engine management")}>
                  <div className="sj-card-head">
                    <div className="advanced-fold-title">
                      <h3>{t("离线引擎", "Offline engines")}</h3>
                      <span className="sj-row-sub">
                        {t("纯本地运行；关闭或未安装时自动隐藏对应功能入口", "Runs fully locally; feature entry points are hidden when disabled or not installed")}
                      </span>
                    </div>
                  </div>
                  <div className="offline-pack-body">
                    <ul className="offline-pack-list" aria-label={t("离线引擎列表", "Offline engine list")}>
                      {offlinePacks.map((pack) => {
                        const pid = pack.id as OfflinePackId;
                        const anyPackBusy = packAction !== null;
                        const isDownloadingThis =
                          packAction?.id === pack.id && packAction.kind === "download";
                        const isSelectingThis =
                          packAction?.id === pack.id && packAction.kind === "select";
                        const selectedSource = packSources[pack.id] ?? "update_site";
                        const stateBadge = packStateLabel(pack);
                        const prog = packProgress[pack.id];
                        const showProgress = Boolean(
                          isDownloadingThis ||
                            (prog &&
                              (prog.phase === "downloading" ||
                                prog.phase === "verifying" ||
                                prog.phase === "extracting")),
                        );
                        const pct =
                          typeof prog?.percent === "number"
                            ? Math.max(0, Math.min(100, Math.round(prog.percent)))
                            : null;
                        const byteText =
                          prog && prog.totalBytes && prog.totalBytes > 0
                            ? `${formatBytes(prog.downloadedBytes)} / ${formatBytes(prog.totalBytes)}`
                            : prog && prog.downloadedBytes > 0
                              ? formatBytes(prog.downloadedBytes)
                              : "";
                        return (
                          <li key={pack.id} className="offline-pack-row">
                            <div className="offline-pack-head">
                              <div className="offline-pack-title-wrap">
                                <strong className="offline-pack-name">{pack.name}</strong>
                                <span className="sj-row-sub">
                                  {pack.installed && pack.installedBytes > 0
                                    ? formatBytes(pack.installedBytes)
                                    : pack.approxSizeLabel}
                                </span>
                              </div>
                              <div className="offline-pack-head-right">
                                <span className={`sj-pill ${stateBadge.tone}`}>
                                  {stateBadge.text}
                                </span>
                                <input
                                  type="checkbox"
                                  className="sj-switch"
                                  aria-label={t(`启用 ${pack.name}`, `Enable ${pack.name}`)}
                                  title={
                                    pack.installed
                                      ? pack.enabled
                                        ? t("点击停用此引擎并隐藏对应功能", "Click to disable this engine and hide its features")
                                        : t("点击启用此引擎", "Click to enable this engine")
                                      : t("请先下载或选择引擎目录", "Download the engine or choose its directory first")
                                  }
                                  checked={pack.installed && pack.enabled}
                                  disabled={!pack.installed || anyPackBusy}
                                  onChange={(event) =>
                                    void handleToggleOfflinePack(pid, event.target.checked)
                                  }
                                />
                              </div>
                            </div>
                            <div className="offline-pack-controls">
                              <select
                                className="sj-select offline-pack-source"
                                aria-label={t(`${pack.name} 下载源`, `${pack.name} download source`)}
                                value={selectedSource}
                                disabled={anyPackBusy}
                                onChange={(event) =>
                                  setPackSources((prev) => ({
                                    ...prev,
                                    [pack.id]: event.target.value as PackDownloadSource,
                                  }))
                                }
                              >
                                <option value="update_site">{t("更新站点", "Update site")}</option>
                                <option value="mirror_site">{t("镜像站点", "Mirror site")}</option>
                                <option value="origin_site">{t("源分发站点", "Origin site")}</option>
                              </select>
                              <button
                                type="button"
                                className={pack.installed ? "btn tiny" : "btn tiny primary"}
                                aria-label={t(`下载 ${pack.name}`, `Download ${pack.name}`)}
                                disabled={anyPackBusy}
                                onClick={() => void handleDownloadOfflinePack(pid)}
                              >
                                {isDownloadingThis
                                  ? t("下载中…", "Downloading…")
                                  : pack.installed
                                    ? t("重新下载", "Redownload")
                                    : t("下载", "Download")}
                              </button>
                              <button
                                type="button"
                                className="btn tiny"
                                aria-label={t(`为 ${pack.name} 选择本地目录`, `Choose local directory for ${pack.name}`)}
                                title={t("手动设置本机引擎目录", "Manually set the local engine directory")}
                                disabled={anyPackBusy}
                                onClick={() => void handleSelectOfflinePackDir(pid)}
                              >
                                {isSelectingThis ? t("选择中…", "Selecting…") : t("选目录", "Choose folder")}
                              </button>
                            </div>
                            {showProgress ? (
                              <div
                                className="pack-progress"
                                role="progressbar"
                                aria-label={t(`${pack.name} 下载进度`, `${pack.name} download progress`)}
                                aria-valuemin={0}
                                aria-valuemax={100}
                                aria-valuenow={pct ?? undefined}
                              >
                                <div className="updater-progress-track">
                                  <div
                                    className={`updater-progress-fill ${
                                      pct === null ? "is-indeterminate" : ""
                                    }`}
                                    style={pct !== null ? { width: `${pct}%` } : undefined}
                                  />
                                </div>
                                <div className="pack-progress-meta">
                                  <span className="pack-progress-msg">
                                    {pct !== null ? `${pct}% · ` : ""}
                                    {byteText ? `${byteText} · ` : ""}
                                    {prog?.message || t("正在准备下载…", "Preparing download…")}
                                  </span>
                                  <button
                                    type="button"
                                    className="btn tiny pack-cancel-btn"
                                    aria-label={t(`取消下载 ${pack.name}`, `Cancel download ${pack.name}`)}
                                    onClick={() => void handleCancelOfflinePack()}
                                  >
                                    {t("取消", "Cancel")}
                                  </button>
                                </div>
                              </div>
                            ) : null}
                            {pack.id === "memory" && pack.installed && pack.enabled ? (
                              <div className="pack-sub-options">
                                <label className="sj-row">
                                  <span className="sj-row-title">{t("查看便签时显示相关记录与脉络", "Show related notes and connections when viewing a note")}</span>
                                  <input
                                    type="checkbox"
                                    className="sj-switch"
                                    aria-label={t("查看便签时显示相关记录与脉络", "Show related notes and connections when viewing a note")}
                                    checked={recommendEnabled}
                                    onChange={(event) =>
                                      void updateMemoryToggle(
                                        "recommendEnabled",
                                        "memory.recommend_enabled",
                                        event.target.checked,
                                      )
                                    }
                                  />
                                </label>
                                <label className="sj-row">
                                  <span className="sj-row-title">{t("停笔轻提示（试用）", "Gentle hint when you pause typing (trial)")}</span>
                                  <input
                                    type="checkbox"
                                    className="sj-switch"
                                    aria-label={t("停笔时在输入框下方轻提示相关记录（试用）", "Show a gentle hint of related notes below the input when you pause typing (trial)")}
                                    checked={inputHintEnabled}
                                    disabled={!recommendEnabled}
                                    onChange={(event) =>
                                      void updateMemoryToggle(
                                        "inputHintEnabled",
                                        "memory.input_hint_enabled",
                                        event.target.checked,
                                      )
                                    }
                                  />
                                </label>
                              </div>
                            ) : null}
                            {pack.id === "voice" && pack.installed && pack.enabled ? (
                              <div className="pack-sub-options">
                                <label className="sj-row">
                                  <span className="sj-row-title">{t("录音来源", "Recording source")}</span>
                                  <select
                                    className="sj-select voice-source-select"
                                    aria-label={t("录音来源", "Recording source")}
                                    disabled={micTesting || micTestBusy}
                                    value={
                                      map["voice.input_source"] === "mic_and_system" ||
                                      map["voice.input_source"] === "system"
                                        ? String(map["voice.input_source"])
                                        : "mic"
                                    }
                                    onChange={(event) => {
                                      setMicTestResult(null);
                                      setMicTestError(null);
                                      void updateSetting("voice.input_source", event.target.value);
                                    }}
                                  >
                                    <option value="mic">{t("仅麦克风", "Microphone only")}</option>
                                    <option value="mic_and_system">{t("麦克风 + 系统声音", "Microphone + system audio")}</option>
                                    <option value="system">{t("仅系统声音", "System audio only")}</option>
                                  </select>
                                </label>
                                <span className="sj-row-sub">
                                  {t("戴耳机开会可选“麦克风 + 系统声音”，纯内录选“仅系统声音”", "Use \"Microphone + system audio\" with headphones in meetings; use \"System audio only\" for internal recording")}
                                </span>

                                <div className="sj-row voice-test-row">
                                  <span className="sj-row-title">{t("麦克风与录音测试", "Microphone and recording test")}</span>
                                  <span className="sj-row-right">
                                    {micTesting ? (
                                      <>
                                        <button
                                          type="button"
                                          className="btn tiny primary"
                                          aria-label={t("停止并试听测试录音", "Stop and preview test recording")}
                                          disabled={micTestBusy}
                                          onClick={() => void handleStopMicTest()}
                                        >
                                          {t("停止试听", "Stop & preview")}
                                        </button>
                                        <button
                                          type="button"
                                          className="btn tiny"
                                          aria-label={t("取消麦克风测试", "Cancel microphone test")}
                                          disabled={micTestBusy}
                                          onClick={() => void handleCancelMicTest()}
                                        >
                                          {t("取消", "Cancel")}
                                        </button>
                                      </>
                                    ) : (
                                      <button
                                        type="button"
                                        className="btn tiny"
                                        aria-label={t("测试麦克风", "Test microphone")}
                                        disabled={micTestBusy || anyPackBusy}
                                        onClick={() => void handleStartMicTest()}
                                      >
                                        {micTestBusy ? t("准备中…", "Preparing…") : t("测试麦克风", "Test microphone")}
                                      </button>
                                    )}
                                  </span>
                                </div>

                                {micTesting ? (
                                  <div
                                    className="voice-test-box"
                                    role="status"
                                    aria-label={t("麦克风实时音量测试", "Live microphone level test")}
                                  >
                                    <div className="voice-test-meter" aria-hidden="true">
                                      <div
                                        className={`voice-test-fill ${
                                          micTestLevel >= 0.08 ? "is-active" : ""
                                        }`}
                                        style={{
                                          width: `${Math.max(
                                            4,
                                            Math.min(100, Math.round(micTestLevel * 100)),
                                          )}%`,
                                        }}
                                      />
                                    </div>
                                    <div className="voice-test-meta">
                                      <span
                                        className={`voice-test-hint ${
                                          micTestPeak >= 0.04 ? "is-ok" : ""
                                        }`}
                                      >
                                        {micTestPeak >= 0.04
                                          ? t("已检测到声音输入", "Sound input detected")
                                          : map["voice.input_source"] === "system"
                                            ? t("请播放系统声音…", "Play some system audio…")
                                            : t("请对着麦克风说话…", "Speak into the microphone…")}
                                      </span>
                                      <span className="voice-test-clock">
                                        {Math.min(
                                          Math.floor(micTestMaxMs / 1000),
                                          Math.floor(micTestElapsedMs / 1000),
                                        )}
                                        s / {Math.max(1, Math.round(micTestMaxMs / 1000))}s
                                      </span>
                                    </div>
                                  </div>
                                ) : null}

                                {micTestResult ? (
                                  <div
                                    className="voice-test-result"
                                    role="status"
                                    aria-label={t("麦克风测试结果", "Microphone test result")}
                                  >
                                    <span
                                      className={`voice-test-status ${
                                        micTestResult.hasSignal ? "is-ok" : "is-warn"
                                      }`}
                                    >
                                      {micTestResult.message}
                                    </span>
                                    {micTestResult.dataUrl ? (
                                      <AudioPlayPill
                                        compact
                                        src={micTestResult.dataUrl}
                                        durationMs={micTestResult.durationMs}
                                        label={t("麦克风测试回放", "Microphone test playback")}
                                      />
                                    ) : null}
                                  </div>
                                ) : null}

                                {micTestError ? (
                                  <p className="inline-status error" role="alert">
                                    {micTestError}
                                  </p>
                                ) : null}
                              </div>
                            ) : null}
                            {pack.installDir || pack.canRemove ? (
                              <div className="pack-foot-row">
                                {pack.installDir ? (
                                  <details className="pack-path-fold">
                                    <summary>{t("引擎目录", "Engine directory")}</summary>
                                    <div className="pack-path-body">
                                      <code className="pack-path-code">{pack.installDir}</code>
                                    </div>
                                  </details>
                                ) : (
                                  <span />
                                )}
                                {pack.canRemove ? (
                                  <button
                                    type="button"
                                    className="btn tiny trash-delete-ghost pack-remove-btn"
                                    aria-label={t(`移除 ${pack.name}`, `Remove ${pack.name}`)}
                                    disabled={anyPackBusy}
                                    onClick={() => void handleRemoveOfflinePack(pid)}
                                  >
                                    {t("移除", "Remove")}
                                  </button>
                                ) : null}
                              </div>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                    {packsNote ? (
                      <p className="inline-status" role="status">
                        {packsNote}
                      </p>
                    ) : null}
                  </div>
                </section>
              ) : null}

              <section className="settings-group sj-card mcp-group" aria-label={t("连接 AI 助手（MCP）", "Connect AI assistants (MCP)")}>
                <div className="sj-card-head advanced-fold-head">
                  <div className="advanced-fold-title">
                    <h3>{t("连接 AI 助手（MCP）", "Connect AI assistants (MCP)")}</h3>
                    <span className="sj-row-sub">
                      {!mcpStatus
                        ? t("读取中…", "Loading…")
                        : t(
                            `${
                              !mcpReadOn ? "未开启" : mcpWriteOn ? "可写" : "只读"
                            } · 已授权 ${mcpStatus.clients.filter((c) => !c.revokedAt).length} 个客户端`,
                            `${
                              !mcpReadOn ? "Not enabled" : mcpWriteOn ? "Read/write" : "Read-only"
                            } · ${mcpStatus.clients.filter((c) => !c.revokedAt).length} authorized clients`,
                          )}
                    </span>
                  </div>
                  <div className="advanced-fold-right">
                    <span className={`sj-pill ${mcpReadOn ? "ok" : "muted"}`}>
                      {!mcpStatus
                        ? t("读取中", "Loading")
                        : !mcpReadOn
                          ? t("未开启", "Not enabled")
                          : mcpWriteOn
                            ? t("可写", "Read/write")
                            : t("只读", "Read-only")}
                    </span>
                    <button
                      type="button"
                      className="btn tiny"
                      aria-expanded={advancedMcpOpen}
                      aria-label={advancedMcpOpen ? t("收起连接 AI 助手", "Collapse AI assistant connection") : t("管理连接 AI 助手", "Manage AI assistant connection")}
                      onClick={() => setAdvancedMcpOpen((open) => !open)}
                    >
                      {advancedMcpOpen ? t("收起", "Collapse") : t("管理", "Manage")}
                    </button>
                  </div>
                </div>

                {advancedMcpOpen ? (
                  <>
                <label className="sj-row">
                  <span className="sj-row-left">
                    <span className="sj-row-title">{t("允许读取", "Allow reading")}</span>
                    <span className="sj-row-sub">
                      {t("获授权的助手可查看普通便签、笔记、提醒及相关资料；私密空间、草稿、回收站及其派生内容始终不可见，被遮挡保护的图片不提供原始识别文字。", "Authorized assistants can view regular notes, long notes, reminders, and related materials; Private Space, drafts, trash, and content derived from them are always hidden, and redacted images do not expose original recognized text.")}
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    className="sj-switch"
                    aria-label={t("允许读取", "Allow reading")}
                    checked={mcpReadOn}
                    disabled={mcpBusy}
                    onChange={(event) => void handleToggleMcpRead(event.target.checked)}
                  />
                </label>

                <label className="sj-row">
                  <span className="sj-row-left">
                    <span className="sj-row-title">{t("允许写入", "Allow writing")}</span>
                    <span className="sj-row-sub">
                      {t("获写权限的助手可直接新建、修改、删除可见便签和提醒，完成或重开提醒，删除附件或修改允许编辑的识别文字，无需逐次确认。需先允许读取。", "Assistants with write access can directly create, edit, and delete visible notes and reminders, complete or reopen reminders, delete attachments, or edit allowed recognized text without per-action confirmation. Reading must be allowed first.")}
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    className="sj-switch"
                    aria-label={t("允许写入", "Allow writing")}
                    checked={mcpWriteOn}
                    disabled={mcpBusy || !mcpReadOn}
                    onChange={(event) => void handleToggleMcpWrite(event.target.checked)}
                  />
                </label>

                {mcpNote ? (
                  <p className="inline-status" role="status">
                    {mcpNote}
                  </p>
                ) : null}

                {showMcpManagement ? (
                  <details
                    className="sj-fold sj-fold-inline"
                    open={Boolean(
                      createdMcpClient ||
                        (mcpReadOn && (mcpStatus?.clients.length ?? 0) === 0),
                    )}
                  >
                    <summary>
                      {t("已授权客户端（", "Authorized clients (")}
                      {mcpStatus?.clients.filter((c) => !c.revokedAt).length ?? 0}
                      {t("）", ")")}
                    </summary>
                    <div className="sj-fold-body">
                      <label className="field-row">
                        <span>{t("客户端名称", "Client name")}</span>
                        <input
                          aria-label={t("MCP 客户端名称", "MCP client name")}
                          placeholder={t("例如 Claude Desktop / Cursor", "e.g. Claude Desktop / Cursor")}
                          value={mcpClientName}
                          disabled={mcpBusy}
                          onChange={(event) => setMcpClientName(event.target.value)}
                        />
                      </label>
                      <label className="field-row">
                        <span>{t("权限范围", "Permission scope")}</span>
                        <select
                          aria-label={t("MCP 客户端权限范围", "MCP client permission scope")}
                          value={mcpClientScope}
                          disabled={mcpBusy}
                          onChange={(event) =>
                            setMcpClientScope(event.target.value as McpScope)
                          }
                        >
                          <option value="read">{t("仅只读", "Read-only")}</option>
                          <option value="read_write">{t("只读 + 写入", "Read + write")}</option>
                        </select>
                      </label>
                      <div className="button-row">
                        <button
                          type="button"
                          className="btn tiny primary"
                          disabled={mcpBusy || !mcpClientName.trim()}
                          onClick={() => void handleCreateMcpClient()}
                        >
                          {t("创建授权客户端", "Create authorized client")}
                        </button>
                      </div>

                      {createdMcpClient ? (
                        <div className="mcp-created" role="status" aria-label={t("一次性客户端令牌", "One-time client token")}>
                          <p className="inline-warn">
                            {t("明文令牌仅显示这一次，请立即复制保存。", "The plaintext token is shown only once. Copy and save it now.")}
                          </p>
                          <p className="field-hint">
                            <strong>{createdMcpClient.client.name}</strong>{t("（", " (")}
                            {mcpScopeLabel(createdMcpClient.client.scope)}{t("）· 前缀 ", ") · Prefix ")}
                            <code>{createdMcpClient.client.tokenPrefix}</code>
                          </p>
                          <span className="mcp-diff-label">{t("明文令牌（仅显示一次）", "Plaintext token (shown once)")}</span>
                          <code className="mcp-token" aria-label={t("MCP 明文令牌", "MCP plaintext token")}>
                            {createdMcpClient.token}
                          </code>
                          <span className="mcp-diff-label">{t("MCP 配置片段", "MCP config snippet")}</span>
                          <pre className="mcp-config" aria-label={t("MCP 配置片段", "MCP config snippet")}>
                            {createdMcpClient.configJson}
                          </pre>
                          <div className="button-row">
                            <button
                              type="button"
                              className="btn tiny"
                              onClick={() =>
                                void handleCopyMcp(createdMcpClient.configJson, t("配置片段", "config snippet"))
                              }
                            >
                              {t("复制配置片段", "Copy config snippet")}
                            </button>
                            <button
                              type="button"
                              className="btn tiny"
                              onClick={() =>
                                void handleCopyMcp(createdMcpClient.token, t("明文令牌", "plaintext token"))
                              }
                            >
                              {t("复制令牌", "Copy token")}
                            </button>
                            <button
                              type="button"
                              className="btn tiny"
                              onClick={() => setCreatedMcpClient(null)}
                            >
                              {t("我已保存，关闭显示", "I've saved it, hide token")}
                            </button>
                          </div>
                        </div>
                      ) : null}

                      <ul className="mcp-client-list" aria-label={t("已授权 MCP 客户端", "Authorized MCP clients")}>
                        {mcpStatus && mcpStatus.clients.length > 0 ? (
                          mcpStatus.clients.map((client) => {
                            const isRevoked = Boolean(client.revokedAt);
                            const effective = isRevoked
                              ? { label: t("已取消授权", "Revoked"), cls: "revoked" }
                              : !mcpReadOn
                                ? { label: t("全局已关闭", "Globally disabled"), cls: "disabled" }
                                : !mcpWriteOn || client.scope !== "read_write"
                                  ? { label: t("当前只读", "Read-only"), cls: "readonly" }
                                  : { label: t("当前可读写", "Read/write"), cls: "readwrite" };
                            const isEditing = editingClientId === client.id;
                            const isConfirmingDelete = confirmDeleteClientId === client.id;
                            const isMenuOpen = clientMenuId === client.id;
                            return (
                              <li
                                key={client.id}
                                className={`mcp-client-row ${isRevoked ? "is-revoked" : ""}`}
                                data-client-id={client.id}
                              >
                                <div className="mcp-client-top">
                                  <strong className="mcp-client-name" title={client.name}>
                                    {client.name}
                                  </strong>
                                  <span className={`mcp-effective-badge is-${effective.cls}`}>
                                    {effective.label}
                                  </span>
                                </div>
                                <div className="mcp-client-meta muted small">
                                  <span>{t("配置：", "Scope: ")}{mcpScopeLabel(client.scope)}</span>
                                  <span>·</span>
                                  <span>
                                    {client.lastUsedAt
                                      ? formatDateTime(client.lastUsedAt)
                                      : t("尚未使用", "Never used")}
                                  </span>
                                </div>
                                <details className="mcp-tech-details">
                                  <summary>{t("技术详情", "Technical details")}</summary>
                                  <div className="mcp-tech-body muted small">
                                    <span>{t("令牌前缀：", "Token prefix: ")}</span>
                                    <code>{client.tokenPrefix}</code>
                                  </div>
                                </details>
                                <div className="mcp-client-actions">
                                  <button
                                    type="button"
                                    className="btn tiny"
                                    disabled={mcpBusy}
                                    onClick={() =>
                                      isEditing
                                        ? setEditingClientId(null)
                                        : handleStartEditMcpClient(client)
                                    }
                                  >
                                    {isEditing ? t("收起修改", "Collapse edit") : t("修改", "Edit")}
                                  </button>
                                  {isRevoked ? (
                                    <button
                                      type="button"
                                      className="btn tiny primary"
                                      disabled={mcpBusy}
                                      onClick={() =>
                                        void handleRestoreMcpClient(client.id, client.name)
                                      }
                                    >
                                      {t("恢复授权", "Restore authorization")}
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      className="btn tiny"
                                      disabled={mcpBusy}
                                      onClick={() =>
                                        void handleRevokeMcpClient(client.id, client.name)
                                      }
                                    >
                                      {t("取消授权", "Revoke authorization")}
                                    </button>
                                  )}
                                  <div className="mcp-more-wrap">
                                    <button
                                      type="button"
                                      className="btn tiny mcp-more-btn"
                                      aria-label={t(`更多操作：${client.name}`, `More actions: ${client.name}`)}
                                      aria-expanded={isMenuOpen}
                                      disabled={mcpBusy}
                                      onClick={() =>
                                        setClientMenuId((cur) =>
                                          cur === client.id ? null : client.id,
                                        )
                                      }
                                    >
                                      ⋯
                                    </button>
                                    {isMenuOpen ? (
                                      <div className="mcp-more-menu" role="menu">
                                        <button
                                          type="button"
                                          role="menuitem"
                                          className="mcp-more-item danger"
                                          onClick={() => {
                                            setClientMenuId(null);
                                            setConfirmDeleteClientId(client.id);
                                          }}
                                        >
                                          {t("删除授权", "Delete authorization")}
                                        </button>
                                      </div>
                                    ) : null}
                                  </div>
                                </div>

                                {isEditing ? (
                                  <div
                                    className="mcp-edit-panel"
                                    role="group"
                                    aria-label={t(`修改客户端 ${client.name}`, `Edit client ${client.name}`)}
                                  >
                                    <label className="field-row">
                                      <span>{t("名称", "Name")}</span>
                                      <input
                                        aria-label={t("修改客户端名称", "Edit client name")}
                                        value={editClientName}
                                        disabled={mcpBusy}
                                        onChange={(event) => setEditClientName(event.target.value)}
                                      />
                                    </label>
                                    <label className="field-row">
                                      <span>{t("配置范围", "Scope")}</span>
                                      <select
                                        aria-label={t("修改客户端权限范围", "Edit client permission scope")}
                                        value={editClientScope}
                                        disabled={mcpBusy}
                                        onChange={(event) =>
                                          setEditClientScope(event.target.value as McpScope)
                                        }
                                      >
                                        <option value="read">{t("仅只读", "Read-only")}</option>
                                        <option value="read_write">{t("只读 + 写入", "Read + write")}</option>
                                      </select>
                                    </label>
                                    <label className="check-row mcp-check-row">
                                      <input
                                        type="checkbox"
                                        checked={editRotateToken}
                                        disabled={mcpBusy}
                                        onChange={(event) =>
                                          setEditRotateToken(event.target.checked)
                                        }
                                      />
                                      <span>{t("同时更换令牌（原配置将失效）", "Also rotate token (existing config will stop working)")}</span>
                                    </label>
                                    {isRevoked ? (
                                      <p className="field-hint">
                                        {t("当前为已取消状态，修改不会自动恢复授权。", "This client is revoked; editing it will not automatically restore authorization.")}
                                      </p>
                                    ) : null}
                                    <div className="button-row">
                                      <button
                                        type="button"
                                        className="btn tiny primary"
                                        disabled={mcpBusy || !editClientName.trim()}
                                        onClick={() => void handleSaveEditMcpClient(client.id)}
                                      >
                                        {t("保存修改", "Save changes")}
                                      </button>
                                      <button
                                        type="button"
                                        className="btn tiny"
                                        disabled={mcpBusy}
                                        onClick={() => {
                                          setEditingClientId(null);
                                          setEditRotateToken(false);
                                        }}
                                      >
                                        {t("取消", "Cancel")}
                                      </button>
                                    </div>
                                  </div>
                                ) : null}

                                {isConfirmingDelete ? (
                                  <div
                                    className="mcp-delete-confirm"
                                    role="alertdialog"
                                    aria-label={t(`确认删除 ${client.name}`, `Confirm deletion of ${client.name}`)}
                                  >
                                    <p className="small">
                                      {t("删除「", "Deleting authorization for \"")}
                                      <strong>{client.name}</strong>
                                      {t("」授权后需重新接入；历史审计仍保留，不删除便签。", "\" requires re-authorization; audit history is retained and notes are not deleted.")}
                                    </p>
                                    <div className="button-row">
                                      <button
                                        type="button"
                                        className="btn tiny"
                                        disabled={mcpBusy}
                                        onClick={() => setConfirmDeleteClientId(null)}
                                      >
                                        {t("取消", "Cancel")}
                                      </button>
                                      <button
                                        type="button"
                                        className="btn tiny danger"
                                        disabled={mcpBusy}
                                        onClick={() =>
                                          void handleDeleteMcpClient(client.id, client.name)
                                        }
                                      >
                                        {t("确认删除", "Delete")}
                                      </button>
                                    </div>
                                  </div>
                                ) : null}
                              </li>
                            );
                          })
                        ) : (
                          <li className="muted small">{t("尚未授权任何外部 Agent 客户端。", "No external agent clients are authorized yet.")}</li>
                        )}
                      </ul>
                    </div>
                  </details>
                ) : (
                  <p className="field-hint">{t("开启「允许读取」后，可在此管理授权客户端。", "After enabling \"Allow reading\", you can manage authorized clients here.")}</p>
                )}
                  </>
                ) : null}
              </section>
            </div>
          ) : null}

          {/* ======================== Tab 4: 数据 ======================== */}
          {activeTab === "data" ? (
            <div role="tabpanel" aria-label={t("数据", "Data")} className="settings-panel">
              <section className="settings-group sj-card" aria-label={t("数据与备份", "Data & backup")}>
                <h3>{t("备份与回收站", "Backup & trash")}</h3>
                <p className="field-hint">
                  {t("普通资料随包保存，私密内容保持加密。请将恢复密钥与备份分开保管。", "Regular data is included in backups; private content stays encrypted. Keep your recovery key separate from backups.")}
                </p>
                <div className="button-row">
                  <button
                    type="button"
                    className="btn tiny primary"
                    disabled={busy}
                    onClick={() => void createBackup()}
                  >
                    {t("立即创建备份", "Create backup now")}
                  </button>
                  {lastBackupPath || latestBackup ? (
                    <button
                      type="button"
                      className="btn tiny"
                      disabled={busy}
                      onClick={() =>
                        void openBackupFolder(lastBackupPath ?? latestBackup!.backupDir)
                      }
                    >
                      {t("打开所在文件夹", "Open containing folder")}
                    </button>
                  ) : null}
                  <button type="button" className="btn tiny" onClick={() => onOpenTrash?.()}>
                    {t("打开回收站", "Open trash")}
                  </button>
                </div>
                <label className="sj-row">
                  <span className="sj-row-title">{t("保留最近备份数（1–30 份）", "Keep recent backups (1–30)")}</span>
                  <input
                    className="sj-num-input"
                    type="number"
                    min={1}
                    max={30}
                    aria-label={t("保留最近备份数", "Number of recent backups to keep")}
                    value={String(map["data.backup_keep"] ?? 7)}
                    onChange={(event) => {
                      const parsed = Number(event.target.value);
                      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 30) {
                        void updateSetting("data.backup_keep", parsed);
                      }
                    }}
                  />
                </label>
                <p className="field-hint">
                  {latestBackup
                    ? t(
                        `最近备份：${latestBackup.fileName || formatDateTime(latestBackup.createdAt)} · ${formatDateTime(latestBackup.createdAt)} · ${formatBytes(latestBackup.totalBytes)}（共 ${backups.length} 份）`,
                        `Latest backup: ${latestBackup.fileName || formatDateTime(latestBackup.createdAt)} · ${formatDateTime(latestBackup.createdAt)} · ${formatBytes(latestBackup.totalBytes)} (${backups.length} total)`,
                      )
                    : t(
                        `回收站保留 ${String(map["data.trash_retention_days"] ?? 30)} 天；尚未创建备份。`,
                        `Trash is kept for ${String(map["data.trash_retention_days"] ?? 30)} days; no backups created yet.`,
                      )}
                </p>
                {backupNote ? (
                  <p className="inline-status" role="status">
                    {backupNote}
                  </p>
                ) : null}
              </section>

              <details className="sj-fold" open={Boolean(exportNote)}>
                <summary>{t("导出纯 Markdown（单文件）", "Export plain Markdown (single file)")}</summary>
                <div className="sj-fold-body">
                  <p className="field-hint">
                    {t("全部便签、笔记与提醒合并导出为单个 ", "All notes, long notes, and reminders are merged into a single ")}
                    <code>星便签.md</code>
                    {t("，附件图片保存在同级 ", ", with attachment images saved in a sibling ")}
                    <code>attachments/</code>
                    {t("。", ".")}
                  </p>
                  <label className="field-row field-row-stack">
                    <span>{t("导出目录", "Export folder")}</span>
                    <input
                      aria-label={t("导出目录", "Export folder")}
                      placeholder={t("例如 D:\\StellaJot-export", "e.g. D:\\StellaJot-export")}
                      value={exportDir}
                      onChange={(event) => setExportDir(event.target.value)}
                    />
                  </label>
                  <div className="button-row">
                    <button
                      type="button"
                      className="btn tiny"
                      disabled={busy}
                      onClick={() => void runExport()}
                    >
                      {t("导出 Markdown", "Export Markdown")}
                    </button>
                  </div>
                  {exportNote ? (
                    <p className="inline-status" role="status">
                      {exportNote}
                    </p>
                  ) : null}
                </div>
              </details>

              <details
                className="sj-fold"
                open={Boolean(backupInspection || inPlaceRestoreReport)}
              >
                <summary>{t("备份列表与恢复向导", "Backup list & restore wizard")}</summary>
                <div className="sj-fold-body">
                  <div className="sj-card-head">
                    <span className="sj-row-sub">
                      {t("已有备份（", "Existing backups (")}
                      {backups.length}
                      {t("）", ")")}
                    </span>
                    <button
                      type="button"
                      className="btn tiny"
                      onClick={() => void refreshBackups(backupListRoot)}
                    >
                      {t("刷新备份列表", "Refresh backup list")}
                    </button>
                  </div>
                  {backups.length === 0 ? (
                    <p className="muted small">{t("还没有备份。", "No backups yet.")}</p>
                  ) : (
                    <ul className="backup-list" aria-label={t("已有备份列表", "Existing backup list")}>
                      {backups.map((backup) => (
                        <li key={backup.backupDir}>
                          <div>
                            <strong>{formatDateTime(backup.createdAt)}</strong>
                            <span className="muted small">
                              {" "}
                              · ZIP · {formatBytes(backup.totalBytes)} · {backup.attachmentCount}
                              {t(" 个附件 · ", " attachments · ")}
                              {backup.noteCount}
                              {t(" 条便签", " notes")}
                            </span>
                          </div>
                          <div className="button-row">
                            <code className="backup-path">{backup.backupDir}</code>
                            <button
                              type="button"
                              className="btn tiny"
                              onClick={() => {
                                setBackupDir(backup.backupDir);
                                void inspectSelectedBackup(backup.backupDir);
                              }}
                            >
                              {t("选用", "Use")}
                            </button>
                            <button
                              type="button"
                              className="btn tiny"
                              onClick={() => void openBackupFolder(backup.backupDir)}
                            >
                              {t("打开所在文件夹", "Open containing folder")}
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="sj-divider" />
                  <div className="button-row">
                    <button
                      type="button"
                      className="btn tiny primary"
                      disabled={busy}
                      onClick={() => void pickBackupFile()}
                    >
                      {t("选择备份 ZIP", "Choose backup ZIP")}
                    </button>
                  </div>
                  <label className="field-row field-row-stack">
                    <span>{t("备份文件", "Backup file")}</span>
                    <input
                      aria-label={t("备份文件", "Backup file")}
                      placeholder={t("选择星便签备份 ZIP 文件路径", "Choose a StellaJot backup ZIP file path")}
                      value={backupDir}
                      onChange={(event) => {
                        setBackupDir(event.target.value);
                        setBackupInspection(null);
                      }}
                    />
                  </label>
                  {backupInspection ? (
                    <p className="field-hint" role="status">
                      {t("备份时间：", "Backup time: ")}
                      {formatDateTime(backupInspection.createdAt)} · {t("应用版本", "App version")} v
                      {backupInspection.appVersion}
                      {t("（Schema v", " (Schema v")}
                      {backupInspection.schemaVersion}
                      {t("）· ", ") · ")}
                      {formatBytes(backupInspection.totalBytes)} · {backupInspection.attachmentCount}
                      {t(" 个附件", " attachments")}
                    </p>
                  ) : null}
                  <div className="button-row">
                    <button
                      type="button"
                      className="btn tiny primary"
                      disabled={busy || !backupDir.trim()}
                      onClick={() => setInPlaceConfirmOpen(true)}
                    >
                      {t("恢复到本机并重启", "Restore to this device & restart")}
                    </button>
                  </div>
                </div>
              </details>

              <details className="sj-fold" open>
                <summary>{t("关于与数据目录", "About & data directory")}</summary>
                <div className="sj-fold-body">
                  <div className="sj-row" aria-label={t("程序版本", "App version")}>
                    <span className="sj-row-title">{t("当前版本", "Current version")}</span>
                    <span className="sj-row-sub version-line" title={versionInfo?.display ?? ""}>
                      {versionInfo ? versionInfo.display : t("正在读取…", "Loading…")}
                    </span>
                  </div>
                  <div className="sj-row" aria-label={t("作者", "Author")}>
                    <span className="sj-row-title">{t("作者", "Author")}</span>
                    <button
                      type="button"
                      className="link-btn sj-author-link"
                      title={t("在浏览器中打开 https://github.com/Sandyzzx", "Open https://github.com/Sandyzzx in browser")}
                      onClick={() => void api.openExternalUrl("https://github.com/Sandyzzx").catch(() => undefined)}
                    >
                      Sandyzzx
                    </button>
                  </div>
                  {versionInfo?.isPackagedStore ? (
                    <div className="sj-row" aria-label={t("应用更新", "App updates")}>
                      <span className="sj-row-title">{t("应用更新", "App updates")}</span>
                      <span className="sj-row-sub">{t("由 Microsoft Store 自动管理", "Managed automatically by Microsoft Store")}</span>
                    </div>
                  ) : caps.supportsInAppUpdater ? (
                    <div className="updater-block" aria-label={t("应用更新", "App updates")}>
                    <div className="sj-row">
                      <span className="sj-row-left">
                        <span className="sj-row-title">{t("应用更新", "App updates")}</span>
                        <span className="sj-row-sub">
                          {t("支持 AtomGit 国内镜像与 GitHub 官方源（Ed25519 验签）", "Supports AtomGit mirror and official GitHub source (Ed25519 signature verification)")}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="btn tiny primary"
                        aria-label={t("检查更新", "Check for updates")}
                        aria-busy={updaterChecking}
                        disabled={updaterActiveBusy}
                        onClick={() => void handleUpdaterCheck()}
                      >
                        {updaterChecking ? t("检查中…", "Checking…") : t("检查更新", "Check for updates")}
                      </button>
                    </div>
                    <label className="sj-row">
                      <span className="sj-row-left">
                        <span className="sj-row-title">{t("更新源", "Update source")}</span>
                        <span className="sj-row-sub">
                          {updaterStatus?.activeSource
                            ? t(`最近命中：${updaterSourceLabel(updaterStatus.activeSource)}`, `Last used: ${updaterSourceLabel(updaterStatus.activeSource)}`)
                            : t("优先连接 AtomGit 国内镜像，失败自动回退 GitHub", "Prefers AtomGit mirror, falls back to GitHub on failure")}
                        </span>
                      </span>
                      <select
                        className="sj-select"
                        aria-label={t("更新源", "Update source")}
                        value={updaterSourceValue}
                        onChange={(event) =>
                          void updateSetting("updater.source", event.target.value)
                        }
                      >
                        <option value="auto">{t("自动优选", "Auto select")}</option>
                        <option value="atomgit">AtomGit</option>
                        <option value="github">GitHub</option>
                      </select>
                    </label>
                    <label className="sj-row">
                      <span className="sj-row-left">
                        <span className="sj-row-title">{t("启动时安静检查更新", "Check for updates quietly at startup")}</span>
                        <span className="sj-row-sub">{t("仅拉取版本号，不上传任何数据", "Only fetches version info; uploads no data")}</span>
                      </span>
                      <input
                        type="checkbox"
                        className="sj-switch"
                        aria-label={t("启动时安静检查更新", "Check for updates quietly at startup")}
                        checked={autoCheckEnabled}
                        onChange={(event) =>
                          void updateSetting("updater.auto_check", event.target.checked)
                        }
                      />
                    </label>
                    {renderUpdaterStatus()}
                    {updaterError ? (
                      <p className="inline-error" role="alert">
                        {updaterError}
                      </p>
                    ) : null}
                  </div>
                  ) : null}
                  {dataPath ? <code className="sj-path">{dataPath}</code> : null}
                  <p className="field-hint">
                    {t("全部数据仅保存在本机，敏感内容请存放于独立加密的「私密空间」。", "All data is stored only on this device. Keep sensitive content in the separately encrypted Private Space.")}
                  </p>
                  <p className="sj-dedication" aria-label={t("献词", "Dedication")}>
                    For my Stella
                  </p>
                </div>
              </details>
            </div>
          ) : null}
        </div>
      </aside>
      {inPlaceConfirmOpen ? (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={() => setInPlaceConfirmOpen(false)}
        >
          <div
            className="modal"
            role="alertdialog"
            aria-modal="true"
            aria-label={t("确认从备份恢复本机数据", "Confirm restoring local data from backup")}
            onClick={(event) => event.stopPropagation()}
          >
            <h3>{t("确认从备份恢复", "Confirm restore from backup")}</h3>
            <p>
              {t("恢复将替换本机普通和私密空间的全部数据，不会合并。继续前将保留本机当前备份。", "Restoring will replace all local regular and Private Space data without merging. A backup of current local data will be kept first.")}
            </p>
            <p className="field-hint">
              {t("备份来源：", "Backup source: ")}<code>{backupDir}</code>
            </p>
            <div className="button-row">
              <button
                type="button"
                className="btn tiny danger"
                disabled={busy}
                onClick={() => void confirmInPlaceRestore()}
              >
                {t("确认替换并重启", "Replace and restart")}
              </button>
              <button
                type="button"
                className="btn tiny"
                disabled={busy}
                onClick={() => setInPlaceConfirmOpen(false)}
              >
                {t("取消", "Cancel")}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default SettingsDrawer;
