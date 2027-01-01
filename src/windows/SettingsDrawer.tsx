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
    modeLabel: "默认",
    ariaLabel: "白瓷（默认）",
    swatch: ["#FFFFFF", "#18181B"],
  },
  {
    value: "starry",
    shortLabel: "星夜",
    modeLabel: "浅色",
    ariaLabel: "星夜奶黄",
    swatch: ["#FFFFFF", "#4F46E5"],
  },
  {
    value: "pine",
    shortLabel: "松绿",
    modeLabel: "浅色",
    ariaLabel: "松绿",
    swatch: ["#FFFFFF", "#0F766E"],
  },
  {
    value: "dusk",
    shortLabel: "暮紫",
    modeLabel: "深色",
    ariaLabel: "暮紫（深色）",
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
  return scope === "read_write" ? "只读 + 写入" : "仅只读";
}

function packStateLabel(pack: OfflinePackStatus): { text: string; tone: "ok" | "warn" | "muted" } {
  if (!pack.installed) {
    return { text: "未安装", tone: "muted" };
  }
  if (!pack.enabled) {
    return { text: "未启用", tone: "warn" };
  }
  return { text: "已启用", tone: "ok" };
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
      setMicTestError(`结束测试失败：${errorText(err)}`);
    } finally {
      micStopInFlightRef.current = false;
      setMicTestBusy(false);
    }
  }, []);

  const handleStartMicTest = useCallback(async () => {
    if (micTestBusy || micTestingRef.current) return;
    if (typeof api.voiceStartTest !== "function") {
      setMicTestError("当前环境不支持麦克风测试");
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
      setMicTestError(`启动测试失败：${errorText(err)}`);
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
      setBackupNote(`读取备份列表失败：${errorText(err)}`);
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
        message: "正在连接下载源…",
      },
    }));
    try {
      const next = await api.packsDownload(packId, source);
      await applyPacksResult(next);
      const sourceText =
        source === "update_site"
          ? "更新站点"
          : source === "mirror_site"
            ? "镜像站点"
            : "源分发站点";
      setPacksNote(`已从${sourceText}下载并校验就绪`);
    } catch (err) {
      const msg = errorText(err);
      if (msg.includes("已取消")) {
        setPacksNote("已取消下载");
      } else {
        setPacksNote(`下载失败：${msg}`);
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
      setPacksNote("正在取消下载…");
    } catch (err) {
      setPacksNote(`取消下载失败：${errorText(err)}`);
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
        setPacksNote("已更新本地引擎目录");
      }
    } catch (err) {
      const msg = errorText(err);
      if (!msg.includes("已取消")) {
        setPacksNote(`设置目录失败：${msg}`);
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
      setPacksNote(`切换引擎状态失败：${errorText(err)}`);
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
      setPacksNote("已移除本地引擎包");
    } catch (err) {
      setPacksNote(`移除失败：${errorText(err)}`);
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
          setStatus(`已将快捷浮窗热键切换为 ${next.accelerator}`);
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
        setShortcutFormError("不支持使用 Win / Meta 系统组合键");
        return;
      }
      if (["Control", "Alt", "Shift"].includes(event.key)) {
        return;
      }
      if (!event.ctrlKey && !event.altKey) {
        setShortcutFormError("热键组合必须至少包含 Ctrl 或 Alt 之一");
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
        if (alive) setError(`读取设置失败：${errorText(err)}`);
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
      setError(`保存设置失败：${errorText(err)}`);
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
      setUpdaterError(`检查更新失败：${errorText(err)}`);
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
      setUpdaterError(`下载更新失败：${errorText(err)}`);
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
      setUpdaterError(`取消下载失败：${errorText(err)}`);
    }
  };

  const handleUpdaterApply = async () => {
    setUpdaterError(null);
    setUpdaterBusy(true);
    try {
      const next = await api.updaterApplyAndRestart();
      if (next) setUpdaterStatus(next);
    } catch (err) {
      setUpdaterError(`重启更新失败：${errorText(err)}`);
    } finally {
      setUpdaterBusy(false);
    }
  };

  const openUpdaterReleasePage = () => {
    const raw = (updaterStatus?.releaseUrl || UPDATER_RELEASE_URL).trim();
    const safeUrl = /^https:\/\//i.test(raw) ? raw : UPDATER_RELEASE_URL;
    if (typeof api.openExternalUrl === "function") {
      void api.openExternalUrl(safeUrl).catch(() => {
        setUpdaterError("无法调用系统浏览器打开下载页");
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
      return <p className="field-hint updater-inline">尚未检查更新。</p>;
    }
    if (current.phase === "checking") {
      return (
        <p className="field-hint updater-inline" role="status">
          正在检查更新…
        </p>
      );
    }
    if (current.phase === "up_to_date") {
      return (
        <p className="sj-note updater-status" role="status">
          当前已是最新版本（v{current.currentVersion}）。
        </p>
      );
    }
    if (current.phase === "error") {
      return (
        <div className="updater-status is-error" role="status">
          <div className="updater-status-head">
            <strong>更新未完成</strong>
            <span className="sj-pill warn">出错</span>
          </div>
          <p className="sj-note warn updater-guard">
            {current.message || "检查或下载更新失败，请稍后重试。"}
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
      <div className="updater-status" role="region" aria-label="更新状态">
        <div className="updater-status-head">
          <strong>
            {isReady
              ? `更新已就绪 v${current.version ?? ""}`
              : `发现新版本 v${current.version ?? ""}`}
          </strong>
          <span className={`sj-pill ${isReady ? "ok" : isDownloading ? "warn" : "muted"}`}>
            {isApplying ? "正在应用" : isReady ? "已就绪" : isDownloading ? "下载中" : "可更新"}
          </span>
        </div>
        {notesSummary ? <p className="updater-notes">{notesSummary}</p> : null}
        <p className="updater-meta">{packageText}</p>
        {isDownloading ? (
          <div className="updater-progress">
            <div
              className="updater-progress-track"
              role="progressbar"
              aria-label="下载更新进度"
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
                打开发布页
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
              取消
            </button>
          ) : null}
          {!isDownloading && !isReady && !isApplying ? (
            <button
              type="button"
              className="btn tiny primary"
              disabled={updaterBusy}
              onClick={() => void handleUpdaterDownload()}
            >
              下载更新
            </button>
          ) : null}
          {isReady && !guardBlocked ? (
            <button
              type="button"
              className="btn tiny primary"
              disabled={updaterBusy}
              onClick={() => void handleUpdaterApply()}
            >
              立即重启并更新
            </button>
          ) : null}
          {isApplying ? (
            <span className="field-hint updater-inline">正在退出并应用更新，请稍候…</span>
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
            ? "已开启登录启动：静默显示右侧拉手，不抢焦点"
            : "已关闭登录启动",
      );
    } catch (err) {
      setAutostartNote(`设置登录启动失败：${errorText(err)}`);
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
      setError(`保存颜色设置失败：${errorText(err)}`);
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
      setError(`保存颜色显示方式失败：${errorText(err)}`);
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
      const fallback = defaultColorConfig().colors.find((item) => item.id === id)?.name ?? "颜色";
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
      const picked = await api.pickDirectory("选择备份保存目录");
      if (!picked || !picked.trim()) return;
      const backupRoot = picked.trim();
      const report = await api.createBackup(backupRoot);
      setLastBackupPath(report.backupDir);
      const label = report.fileName || report.backupDir;
      setBackupNote(
        `已创建一致性备份：${label}（${formatBytes(report.totalBytes)}，${report.attachmentCount} 个附件，保留 ${report.retained} 份）`,
      );
      await refreshBackups(backupRoot);
    } catch (err) {
      setBackupNote(`创建备份失败：${errorText(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const openBackupFolder = async (path: string) => {
    try {
      await api.openInExplorer(path);
    } catch (err) {
      setBackupNote(`打开文件夹失败：${errorText(err)}`);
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
        `已校验备份 ZIP · ${formatDateTime(info.createdAt)} · v${info.appVersion}（Schema v${info.schemaVersion}）`,
      );
    } catch (err) {
      setBackupInspection(null);
      setBackupNote(`校验备份失败：${errorText(err)}`);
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
      setBackupNote(`选择备份失败：${errorText(err)}`);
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
        `备份校验通过（${report.attachmentCount} 个附件），即将重启完成本机数据切换；切换前将自动保留本机原数据快照。`,
      );
    } catch (err) {
      setInPlaceConfirmOpen(false);
      setBackupNote(`准备原地恢复失败：${errorText(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const runExport = async () => {
    setError(null);
    setExportNote(null);
    setBusy(true);
    try {
      const picked = await api.pickDirectory("选择 Markdown 导出目录");
      if (!picked || !picked.trim()) return;
      const targetDir = picked.trim();
      setExportDir(targetDir);
      const report = await api.exportMarkdown(targetDir, false);
      setExportNote(
        `已导出 ${report.notes} 条便签、${report.attachments} 个附件到 ${report.exportDir}`,
      );
    } catch (err) {
      setExportNote(`导出失败：${errorText(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const previewReminderSound = async () => {
    setError(null);
    setSoundNote(null);
    try {
      const played = await api.playReminderSound();
      setSoundNote(played ? "已播放提醒提示音（约 0.4 秒）" : "未播放：当前无可用音频设备");
    } catch (err) {
      setSoundNote(`试听失败：${errorText(err)}`);
    }
  };

  const previewCompletionSound = async () => {
    setError(null);
    setCompletionSoundNote(null);
    try {
      const played = await api.playCompletionSound();
      setCompletionSoundNote(
        played ? "已播放完成音效" : "未播放：当前无可用音频设备",
      );
    } catch (err) {
      setCompletionSoundNote(`试听失败：${errorText(err)}`);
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
          ? "已开启允许读取：外部 Agent 可在客户端授权范围内查询公开记录。"
          : "已关闭 MCP 外部接入：外部读写调用立即停止。",
      );
    } catch (err) {
      const message = `设置 MCP 策略失败：${errorText(err)}`;
      setMcpNote(message);
      setError(message);
    } finally {
      setMcpBusy(false);
    }
  };

  const handleToggleMcpWrite = async (next: boolean) => {
    if (next && !(mcpStatus?.enabled && mcpStatus?.readEnabled)) {
      setMcpNote("请先开启「允许读取」，再开启「允许写入」。");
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
          ? "已开启允许写入：获写权限的客户端可直接新增、修改、完成、重开和删除普通记录。"
          : "已关闭允许写入：外部 Agent 仅可只读查询。",
      );
    } catch (err) {
      const message = `设置 MCP 写入策略失败：${errorText(err)}`;
      setMcpNote(message);
      setError(message);
    } finally {
      setMcpBusy(false);
    }
  };

  const handleCreateMcpClient = async () => {
    const name = mcpClientName.trim();
    if (!name) {
      setMcpNote("请先填写客户端名称。");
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
      setMcpNote("已创建授权客户端：明文令牌仅显示这一次，请立即复制保存。");
    } catch (err) {
      const message = `创建 MCP 客户端失败：${errorText(err)}`;
      setMcpNote(message);
      setError(message);
    } finally {
      setMcpBusy(false);
    }
  };

  const handleCopyMcp = async (text: string, label: string) => {
    const copied = await copyText(text);
    setMcpNote(
      copied ? `已复制${label}到剪贴板。` : `剪贴板不可用，请手动选中${label}复制。`,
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
      setMcpNote(`已取消「${name}」授权：后续 MCP 调用将立即被拒绝，可随时恢复。`);
      await refreshMcpData();
    } catch (err) {
      const message = `取消授权失败：${errorText(err)}`;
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
      setMcpNote(`已恢复「${name}」授权：将按当前全局开关生效（不会自动开启全局开关）。`);
      await refreshMcpData();
    } catch (err) {
      const message = `恢复授权失败：${errorText(err)}`;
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
      setMcpNote("客户端名称不能为空。");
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
        setMcpNote(`已更新「${result.client.name}」并更换令牌：旧令牌已失效，新明文令牌仅显示这一次。`);
      } else {
        setMcpNote(`已保存「${result.client.name}」的修改。`);
      }
      await refreshMcpData();
    } catch (err) {
      const message = `修改客户端失败：${errorText(err)}`;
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
      setMcpNote(`已删除「${name}」授权：历史审计仍保留，便签不受影响。`);
      await refreshMcpData();
    } catch (err) {
      const message = `删除授权失败：${errorText(err)}`;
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
      ? "点到其他应用或桌面就收起，未写完的内容会留在草稿中。"
      : idleValue === "manual"
        ? "点击右上角收起按钮，或按 Esc 逐层退出。"
        : `离开星便签 ${idleValue === "60" ? "1 分钟" : `${idleValue} 秒`}后收起，期间回来会取消计时。`;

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
        aria-label="设置"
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
            <strong className="drawer-title">设置</strong>
            <span
              className="settings-version"
              title={versionInfo ? versionInfo.display : "星便签 StellaJot"}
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
            aria-label="关闭设置"
            title="关闭设置（Esc）"
            onClick={onClose}
          >
            ×
          </button>
        </header>

        {onOpenDrafts || onOpenTrash ? (
          <div className="settings-quick-row mobile-settings-quick-row" role="group" aria-label="快捷入口">
            {onOpenDrafts ? (
              <button
                type="button"
                className="settings-quick-card mobile-settings-quick-card"
                onClick={() => onOpenDrafts()}
              >
                <span className="settings-quick-copy">
                  <span className="settings-quick-title mobile-settings-quick-title">草稿箱</span>
                  <span className="settings-quick-sub mobile-settings-quick-sub">
                    {draftCount > 0 ? `${draftCount} 条未发送` : "暂无未保存草稿"}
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
                  <span className="settings-quick-title mobile-settings-quick-title">回收站</span>
                  <span className="settings-quick-sub mobile-settings-quick-sub">30 天内可恢复</span>
                </span>
                <span className="settings-quick-arrow" aria-hidden="true">›</span>
              </button>
            ) : null}
          </div>
        ) : null}

        <nav className="settings-tabs" role="tablist" aria-label="设置分类">
          {(
            [
              { id: "general", label: "常规" },
              { id: "data", label: "数据" },
              { id: "advanced", label: "高级" },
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
        {loading ? <p className="muted settings-banner">正在读取设置…</p> : null}

        <div className="settings-body">
          {/* ======================== Tab 1: 常规 ======================== */}
          {activeTab === "general" ? (
            <div role="tabpanel" aria-label="常规" className="settings-panel">
              <section className="settings-group sj-card" aria-label="外观与主题">
                <h3>主题</h3>
                <div className="sj-themes" role="radiogroup" aria-label="主题">
                  {THEME_OPTIONS.map((item) => (
                    <label
                      key={item.value}
                      className={`sj-theme-btn ${currentTheme === item.value ? "active" : ""}`}
                      data-theme-preview={item.value}
                      title={item.ariaLabel}
                    >
                      <input
                        type="radio"
                        name="theme"
                        value={item.value}
                        aria-label={item.ariaLabel}
                        checked={currentTheme === item.value}
                        onChange={() => void updateSetting("window.theme", item.value)}
                      />
                      <span className="sj-swatch" aria-hidden="true">
                        {item.swatch.map((hex) => (
                          <i key={hex} style={{ background: hex }} />
                        ))}
                      </span>
                      <span className="sj-theme-name">{item.shortLabel}</span>
                      <span className="sj-theme-mode" aria-hidden="true">
                        {item.modeLabel}
                      </span>
                    </label>
                  ))}
                </div>
              </section>

              <section className="settings-group sj-card" aria-label="窗口与行为">
                <h3>{isOhos ? "系统与体验" : "窗口与行为"}</h3>
                {caps.supportsEdgeDock ? (
                  <>
                    <label className="sj-row">
                      <span className="sj-row-title">离开星便签后收起</span>
                      <select
                        className="sj-select"
                        aria-label="离开星便签后收起"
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
                        <option value="instant">立即（0 秒）</option>
                        <option value="10">10 秒</option>
                        <option value="30">30 秒</option>
                        <option value="60">1 分钟</option>
                        <option value="manual">仅手动</option>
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
                        <span className="sj-row-title">登录 Windows 时启动</span>
                        <span className="sj-row-sub">静默显示右侧拉手，不抢焦点</span>
                      </span>
                      <input
                        type="checkbox"
                        className="sj-switch"
                        aria-label="登录 Windows 时启动"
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
                          重新绑定当前程序路径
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
                    <span className="sj-row-title">快捷浮窗热键</span>
                    <span className="sj-row-right">
                      {shortcut ? (
                        <>
                          <kbd className="sj-kbd">{shortcut.accelerator}</kbd>
                          <span className={`sj-pill ${shortcut.registered ? "ok" : "warn"}`}>
                            {shortcut.registered ? "已就绪" : "未注册"}
                          </span>
                        </>
                      ) : (
                        <span className="sj-row-sub">托盘菜单「新建便签」可用</span>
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
                        {recordingShortcut ? "取消" : "修改"}
                      </button>
                    </span>
                  </div>
                ) : null}
                {recordingShortcut ? (
                  <div className="shortcut-recorder" role="region" aria-label="录制新热键">
                    <p className="shortcut-recorder-prompt">
                      {shortcutBusy
                        ? "正在切换热键…"
                        : "请按下新的组合键（需含 Ctrl 或 Alt，按 Esc 取消）"}
                    </p>
                    <div className="shortcut-presets" role="group" aria-label="推荐热键">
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
                    <span className="sj-row-title">截图时隐藏星便签窗口</span>
                    <span className="sj-row-sub">截图时自动隐藏主面板、快捷栏、独立便签与原图预览，完成后恢复</span>
                  </span>
                  <input
                    type="checkbox"
                    className="sj-switch"
                    aria-label="截图时隐藏星便签窗口"
                    checked={map["capture.hide_windows"] !== false}
                    onChange={(event) =>
                      void updateSetting("capture.hide_windows", event.target.checked)
                    }
                  />
                </label>

                <label className="sj-row">
                  <span className="sj-row-left">
                    <span className="sj-row-title">放大窗口保持便签淡彩底色</span>
                    <span className="sj-row-sub">关闭时采用护眼纯白/深曜石纸面 + 顶部色带</span>
                  </span>
                  <input
                    type="checkbox"
                    className="sj-switch"
                    aria-label="放大窗口保持便签淡彩底色"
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
                    <span className="sj-row-title">关闭纸屑礼花与界面过渡动画</span>
                  </span>
                  <select
                    className="sj-select"
                    aria-label="关闭纸屑礼花与界面过渡动画"
                    value={String(map["window.reduce_motion"] ?? "system")}
                    onChange={(event) => void updateSetting("window.reduce_motion", event.target.value)}
                  >
                    <option value="system">跟随系统</option>
                    <option value="true">开启</option>
                    <option value="false">关闭</option>
                  </select>
                </label>
              </section>

              {isOhos ? (
                <section className="settings-group sj-card" aria-label="鸿蒙系统能力">
                  <h3>鸿蒙原生能力</h3>
                  <div className="sj-row">
                    <span className="sj-row-left">
                      <span className="sj-row-title">桌面万能卡片</span>
                      <span className="sj-row-sub">1×1 / 2×2 / 2×4 / 4×4 · 桌面勾选与私密盲写</span>
                    </span>
                    <button
                      type="button"
                      className="btn tiny"
                      onClick={() => {
                        void nativeMobile
                          .widgetSyncAll()
                          .then(() => setWidgetSyncNote("已同步刷新全部桌面万能卡片"))
                          .catch(() => setWidgetSyncNote("当前环境暂无已添加桌面卡片"));
                      }}
                    >
                      立即刷新
                    </button>
                  </div>
                  <div className="sj-row">
                    <span className="sj-row-left">
                      <span className="sj-row-title">实况窗与小艺意图</span>
                      <span className="sj-row-sub">录音中/临近提醒实况胶囊 · 小艺免解锁私密盲写</span>
                    </span>
                    <span className="sj-pill ok">已就绪</span>
                  </div>
                  <div className="sj-row">
                    <span className="sj-row-left">
                      <span className="sj-row-title">离线 OCR 与私密防截屏</span>
                      <span className="sj-row-sub">Core Vision / Core Speech 端侧离线 · 进入私密自动防截屏</span>
                    </span>
                    <span className="sj-pill ok">本地离线</span>
                  </div>
                  {widgetSyncNote ? (
                    <p className="inline-status" role="status">
                      {widgetSyncNote}
                    </p>
                  ) : null}
                </section>
              ) : null}

              <section className="settings-group sj-card" aria-label="日程与声音">
                <h3>日程与声音</h3>
                <label className="sj-row">
                  <span className="sj-row-title">跨日整理时间</span>
                  <select
                    className="sj-select"
                    aria-label="跨日整理时间"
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
                    <span className="sj-row-title">未完成提醒带到今天</span>
                    <span className="sj-row-sub">默认开启，保留原计划日</span>
                  </span>
                  <input
                    type="checkbox"
                    className="sj-switch"
                    aria-label="未完成提醒带到今天"
                    checked={carryOverTodos}
                    onChange={(event) =>
                      void updateSetting("schedule.carry_over_enabled", event.target.checked)
                    }
                  />
                </label>

                <label className="sj-row">
                  <span className="sj-row-left">
                    <span className="sj-row-title">未完成便签带到今天</span>
                    <span className="sj-row-sub">默认关闭，保留原记录日期</span>
                  </span>
                  <input
                    type="checkbox"
                    className="sj-switch"
                    aria-label="未完成便签带到今天"
                    checked={carryOverNotes}
                    onChange={(event) =>
                      void updateSetting("schedule.carry_over_notes_enabled", event.target.checked)
                    }
                  />
                </label>

                <label className="sj-row">
                  <span className="sj-row-title">截止前一天提前提醒</span>
                  <input
                    type="checkbox"
                    className="sj-switch"
                    aria-label="开启提前准备视图"
                    checked={Boolean(map["schedule.prep_enabled"] ?? false)}
                    onChange={(event) =>
                      void updateSetting("schedule.prep_enabled", event.target.checked)
                    }
                  />
                </label>

                <div className="sj-divider" />

                <div className="sj-row">
                  <span className="sj-row-title">提醒音效</span>
                  <span className="sj-row-right">
                    <button
                      type="button"
                      className="btn tiny sj-ghost-btn"
                      aria-label="试听提醒音"
                      onClick={() => void previewReminderSound()}
                    >
                      试听
                    </button>
                    <input
                      type="checkbox"
                      className="sj-switch"
                      aria-label="提醒音效"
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
                  <span className="sj-row-title">完成音效</span>
                  <span className="sj-row-right">
                    <button
                      type="button"
                      className="btn tiny sj-ghost-btn"
                      aria-label="试听完成音"
                      onClick={() => void previewCompletionSound()}
                    >
                      试听
                    </button>
                    <input
                      type="checkbox"
                      className="sj-switch"
                      aria-label="完成音效"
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
                    <span className="sj-row-title">重要提醒每隔 3 分钟轻提示</span>
                    <span className="sj-row-sub">
                      重要提醒弹窗常驻未处理时，每隔 3 分钟再轻响一次
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    className="sj-switch"
                    aria-label="重要提醒二次轻提示"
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

              <details className="sj-fold" aria-label="便签颜色">
                <summary>
                  <span>便签颜色</span>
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
                    <span className="sj-row-title">显示方式</span>
                    <select
                      className="sj-select"
                      aria-label="颜色标签显示方式"
                      value={colorDisplay}
                      onChange={(event) =>
                        void persistColorDisplay(event.target.value as "dot" | "tag")
                      }
                    >
                      <option value="dot">仅颜色</option>
                      <option value="tag">颜色 + #标签</option>
                    </select>
                  </label>
                  <ul className="color-settings-list" aria-label="颜色列表">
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
                          title="拖动排序"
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
                          aria-label={`颜色名称 ${item.id}`}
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
                            aria-label={`上移颜色 ${item.name}`}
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
                            aria-label={`下移颜色 ${item.name}`}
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
                    改名全局生效，不把标签写入正文；拖动左侧柄或点箭头排序。
                  </p>
                </div>
              </details>
            </div>
          ) : null}

          {/* ======================== Tab 3: 高级（统一离线引擎 + 连接 AI 助手） ======================== */}
          {activeTab === "advanced" ? (
            <div role="tabpanel" aria-label="高级" className="settings-panel">
              {!isOhos ? (
                <section className="settings-group sj-card" aria-label="离线引擎管理">
                  <div className="sj-card-head">
                    <div className="advanced-fold-title">
                      <h3>离线引擎</h3>
                      <span className="sj-row-sub">
                        纯本地运行；关闭或未安装时自动隐藏对应功能入口
                      </span>
                    </div>
                  </div>
                  <div className="offline-pack-body">
                    <ul className="offline-pack-list" aria-label="离线引擎列表">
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
                                  aria-label={`启用 ${pack.name}`}
                                  title={
                                    pack.installed
                                      ? pack.enabled
                                        ? "点击停用此引擎并隐藏对应功能"
                                        : "点击启用此引擎"
                                      : "请先下载或选择引擎目录"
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
                                aria-label={`${pack.name} 下载源`}
                                value={selectedSource}
                                disabled={anyPackBusy}
                                onChange={(event) =>
                                  setPackSources((prev) => ({
                                    ...prev,
                                    [pack.id]: event.target.value as PackDownloadSource,
                                  }))
                                }
                              >
                                <option value="update_site">更新站点</option>
                                <option value="mirror_site">镜像站点</option>
                                <option value="origin_site">源分发站点</option>
                              </select>
                              <button
                                type="button"
                                className={pack.installed ? "btn tiny" : "btn tiny primary"}
                                aria-label={`下载 ${pack.name}`}
                                disabled={anyPackBusy}
                                onClick={() => void handleDownloadOfflinePack(pid)}
                              >
                                {isDownloadingThis ? "下载中…" : pack.installed ? "重新下载" : "下载"}
                              </button>
                              <button
                                type="button"
                                className="btn tiny"
                                aria-label={`为 ${pack.name} 选择本地目录`}
                                title="手动设置本机引擎目录"
                                disabled={anyPackBusy}
                                onClick={() => void handleSelectOfflinePackDir(pid)}
                              >
                                {isSelectingThis ? "选择中…" : "选目录"}
                              </button>
                            </div>
                            {showProgress ? (
                              <div
                                className="pack-progress"
                                role="progressbar"
                                aria-label={`${pack.name} 下载进度`}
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
                                    {prog?.message || "正在准备下载…"}
                                  </span>
                                  <button
                                    type="button"
                                    className="btn tiny pack-cancel-btn"
                                    aria-label={`取消下载 ${pack.name}`}
                                    onClick={() => void handleCancelOfflinePack()}
                                  >
                                    取消
                                  </button>
                                </div>
                              </div>
                            ) : null}
                            {pack.id === "memory" && pack.installed && pack.enabled ? (
                              <div className="pack-sub-options">
                                <label className="sj-row">
                                  <span className="sj-row-title">查看便签时显示相关记录与脉络</span>
                                  <input
                                    type="checkbox"
                                    className="sj-switch"
                                    aria-label="查看便签时显示相关记录与脉络"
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
                                  <span className="sj-row-title">停笔轻提示（试用）</span>
                                  <input
                                    type="checkbox"
                                    className="sj-switch"
                                    aria-label="停笔时在输入框下方轻提示相关记录（试用）"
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
                                  <span className="sj-row-title">录音来源</span>
                                  <select
                                    className="sj-select voice-source-select"
                                    aria-label="录音来源"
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
                                    <option value="mic">仅麦克风</option>
                                    <option value="mic_and_system">麦克风 + 系统声音</option>
                                    <option value="system">仅系统声音</option>
                                  </select>
                                </label>
                                <span className="sj-row-sub">
                                  戴耳机开会可选“麦克风 + 系统声音”，纯内录选“仅系统声音”
                                </span>

                                <div className="sj-row voice-test-row">
                                  <span className="sj-row-title">麦克风与录音测试</span>
                                  <span className="sj-row-right">
                                    {micTesting ? (
                                      <>
                                        <button
                                          type="button"
                                          className="btn tiny primary"
                                          aria-label="停止并试听测试录音"
                                          disabled={micTestBusy}
                                          onClick={() => void handleStopMicTest()}
                                        >
                                          停止试听
                                        </button>
                                        <button
                                          type="button"
                                          className="btn tiny"
                                          aria-label="取消麦克风测试"
                                          disabled={micTestBusy}
                                          onClick={() => void handleCancelMicTest()}
                                        >
                                          取消
                                        </button>
                                      </>
                                    ) : (
                                      <button
                                        type="button"
                                        className="btn tiny"
                                        aria-label="测试麦克风"
                                        disabled={micTestBusy || anyPackBusy}
                                        onClick={() => void handleStartMicTest()}
                                      >
                                        {micTestBusy ? "准备中…" : "测试麦克风"}
                                      </button>
                                    )}
                                  </span>
                                </div>

                                {micTesting ? (
                                  <div
                                    className="voice-test-box"
                                    role="status"
                                    aria-label="麦克风实时音量测试"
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
                                          ? "已检测到声音输入"
                                          : map["voice.input_source"] === "system"
                                            ? "请播放系统声音…"
                                            : "请对着麦克风说话…"}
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
                                    aria-label="麦克风测试结果"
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
                                        label="麦克风测试回放"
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
                                    <summary>引擎目录</summary>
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
                                    aria-label={`移除 ${pack.name}`}
                                    disabled={anyPackBusy}
                                    onClick={() => void handleRemoveOfflinePack(pid)}
                                  >
                                    移除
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

              <section className="settings-group sj-card mcp-group" aria-label="连接 AI 助手（MCP）">
                <div className="sj-card-head advanced-fold-head">
                  <div className="advanced-fold-title">
                    <h3>连接 AI 助手（MCP）</h3>
                    <span className="sj-row-sub">
                      {!mcpStatus
                        ? "读取中…"
                        : `${
                            !mcpReadOn ? "未开启" : mcpWriteOn ? "可写" : "只读"
                          } · 已授权 ${mcpStatus.clients.filter((c) => !c.revokedAt).length} 个客户端`}
                    </span>
                  </div>
                  <div className="advanced-fold-right">
                    <span className={`sj-pill ${mcpReadOn ? "ok" : "muted"}`}>
                      {!mcpStatus
                        ? "读取中"
                        : !mcpReadOn
                          ? "未开启"
                          : mcpWriteOn
                            ? "可写"
                            : "只读"}
                    </span>
                    <button
                      type="button"
                      className="btn tiny"
                      aria-expanded={advancedMcpOpen}
                      aria-label={advancedMcpOpen ? "收起连接 AI 助手" : "管理连接 AI 助手"}
                      onClick={() => setAdvancedMcpOpen((open) => !open)}
                    >
                      {advancedMcpOpen ? "收起" : "管理"}
                    </button>
                  </div>
                </div>

                {advancedMcpOpen ? (
                  <>
                <label className="sj-row">
                  <span className="sj-row-left">
                    <span className="sj-row-title">允许读取</span>
                    <span className="sj-row-sub">
                      获授权的助手可查看普通便签、笔记、提醒及相关资料；私密空间、草稿、回收站及其派生内容始终不可见，被遮挡保护的图片不提供原始识别文字。
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    className="sj-switch"
                    aria-label="允许读取"
                    checked={mcpReadOn}
                    disabled={mcpBusy}
                    onChange={(event) => void handleToggleMcpRead(event.target.checked)}
                  />
                </label>

                <label className="sj-row">
                  <span className="sj-row-left">
                    <span className="sj-row-title">允许写入</span>
                    <span className="sj-row-sub">
                      获写权限的助手可直接新建、修改、删除可见便签和提醒，完成或重开提醒，删除附件或修改允许编辑的识别文字，无需逐次确认。需先允许读取。
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    className="sj-switch"
                    aria-label="允许写入"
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
                      已授权客户端（{mcpStatus?.clients.filter((c) => !c.revokedAt).length ?? 0}）
                    </summary>
                    <div className="sj-fold-body">
                      <label className="field-row">
                        <span>客户端名称</span>
                        <input
                          aria-label="MCP 客户端名称"
                          placeholder="例如 Claude Desktop / Cursor"
                          value={mcpClientName}
                          disabled={mcpBusy}
                          onChange={(event) => setMcpClientName(event.target.value)}
                        />
                      </label>
                      <label className="field-row">
                        <span>权限范围</span>
                        <select
                          aria-label="MCP 客户端权限范围"
                          value={mcpClientScope}
                          disabled={mcpBusy}
                          onChange={(event) =>
                            setMcpClientScope(event.target.value as McpScope)
                          }
                        >
                          <option value="read">仅只读</option>
                          <option value="read_write">只读 + 写入</option>
                        </select>
                      </label>
                      <div className="button-row">
                        <button
                          type="button"
                          className="btn tiny primary"
                          disabled={mcpBusy || !mcpClientName.trim()}
                          onClick={() => void handleCreateMcpClient()}
                        >
                          创建授权客户端
                        </button>
                      </div>

                      {createdMcpClient ? (
                        <div className="mcp-created" role="status" aria-label="一次性客户端令牌">
                          <p className="inline-warn">
                            明文令牌仅显示这一次，请立即复制保存。
                          </p>
                          <p className="field-hint">
                            <strong>{createdMcpClient.client.name}</strong>（
                            {mcpScopeLabel(createdMcpClient.client.scope)}）· 前缀{" "}
                            <code>{createdMcpClient.client.tokenPrefix}</code>
                          </p>
                          <span className="mcp-diff-label">明文令牌（仅显示一次）</span>
                          <code className="mcp-token" aria-label="MCP 明文令牌">
                            {createdMcpClient.token}
                          </code>
                          <span className="mcp-diff-label">MCP 配置片段</span>
                          <pre className="mcp-config" aria-label="MCP 配置片段">
                            {createdMcpClient.configJson}
                          </pre>
                          <div className="button-row">
                            <button
                              type="button"
                              className="btn tiny"
                              onClick={() =>
                                void handleCopyMcp(createdMcpClient.configJson, "配置片段")
                              }
                            >
                              复制配置片段
                            </button>
                            <button
                              type="button"
                              className="btn tiny"
                              onClick={() =>
                                void handleCopyMcp(createdMcpClient.token, "明文令牌")
                              }
                            >
                              复制令牌
                            </button>
                            <button
                              type="button"
                              className="btn tiny"
                              onClick={() => setCreatedMcpClient(null)}
                            >
                              我已保存，关闭显示
                            </button>
                          </div>
                        </div>
                      ) : null}

                      <ul className="mcp-client-list" aria-label="已授权 MCP 客户端">
                        {mcpStatus && mcpStatus.clients.length > 0 ? (
                          mcpStatus.clients.map((client) => {
                            const isRevoked = Boolean(client.revokedAt);
                            const effective = isRevoked
                              ? { label: "已取消授权", cls: "revoked" }
                              : !mcpReadOn
                                ? { label: "全局已关闭", cls: "disabled" }
                                : !mcpWriteOn || client.scope !== "read_write"
                                  ? { label: "当前只读", cls: "readonly" }
                                  : { label: "当前可读写", cls: "readwrite" };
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
                                  <span>配置：{mcpScopeLabel(client.scope)}</span>
                                  <span>·</span>
                                  <span>
                                    {client.lastUsedAt
                                      ? formatDateTime(client.lastUsedAt)
                                      : "尚未使用"}
                                  </span>
                                </div>
                                <details className="mcp-tech-details">
                                  <summary>技术详情</summary>
                                  <div className="mcp-tech-body muted small">
                                    <span>令牌前缀：</span>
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
                                    {isEditing ? "收起修改" : "修改"}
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
                                      恢复授权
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
                                      取消授权
                                    </button>
                                  )}
                                  <div className="mcp-more-wrap">
                                    <button
                                      type="button"
                                      className="btn tiny mcp-more-btn"
                                      aria-label={`更多操作：${client.name}`}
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
                                          删除授权
                                        </button>
                                      </div>
                                    ) : null}
                                  </div>
                                </div>

                                {isEditing ? (
                                  <div
                                    className="mcp-edit-panel"
                                    role="group"
                                    aria-label={`修改客户端 ${client.name}`}
                                  >
                                    <label className="field-row">
                                      <span>名称</span>
                                      <input
                                        aria-label="修改客户端名称"
                                        value={editClientName}
                                        disabled={mcpBusy}
                                        onChange={(event) => setEditClientName(event.target.value)}
                                      />
                                    </label>
                                    <label className="field-row">
                                      <span>配置范围</span>
                                      <select
                                        aria-label="修改客户端权限范围"
                                        value={editClientScope}
                                        disabled={mcpBusy}
                                        onChange={(event) =>
                                          setEditClientScope(event.target.value as McpScope)
                                        }
                                      >
                                        <option value="read">仅只读</option>
                                        <option value="read_write">只读 + 写入</option>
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
                                      <span>同时更换令牌（原配置将失效）</span>
                                    </label>
                                    {isRevoked ? (
                                      <p className="field-hint">
                                        当前为已取消状态，修改不会自动恢复授权。
                                      </p>
                                    ) : null}
                                    <div className="button-row">
                                      <button
                                        type="button"
                                        className="btn tiny primary"
                                        disabled={mcpBusy || !editClientName.trim()}
                                        onClick={() => void handleSaveEditMcpClient(client.id)}
                                      >
                                        保存修改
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
                                        取消
                                      </button>
                                    </div>
                                  </div>
                                ) : null}

                                {isConfirmingDelete ? (
                                  <div
                                    className="mcp-delete-confirm"
                                    role="alertdialog"
                                    aria-label={`确认删除 ${client.name}`}
                                  >
                                    <p className="small">
                                      删除「<strong>{client.name}</strong>」授权后需重新接入；历史审计仍保留，不删除便签。
                                    </p>
                                    <div className="button-row">
                                      <button
                                        type="button"
                                        className="btn tiny"
                                        disabled={mcpBusy}
                                        onClick={() => setConfirmDeleteClientId(null)}
                                      >
                                        取消
                                      </button>
                                      <button
                                        type="button"
                                        className="btn tiny danger"
                                        disabled={mcpBusy}
                                        onClick={() =>
                                          void handleDeleteMcpClient(client.id, client.name)
                                        }
                                      >
                                        确认删除
                                      </button>
                                    </div>
                                  </div>
                                ) : null}
                              </li>
                            );
                          })
                        ) : (
                          <li className="muted small">尚未授权任何外部 Agent 客户端。</li>
                        )}
                      </ul>
                    </div>
                  </details>
                ) : (
                  <p className="field-hint">开启「允许读取」后，可在此管理授权客户端。</p>
                )}
                  </>
                ) : null}
              </section>
            </div>
          ) : null}

          {/* ======================== Tab 4: 数据 ======================== */}
          {activeTab === "data" ? (
            <div role="tabpanel" aria-label="数据" className="settings-panel">
              <section className="settings-group sj-card" aria-label="数据与备份">
                <h3>备份与回收站</h3>
                <p className="field-hint">
                  普通资料随包保存，私密内容保持加密。请将恢复密钥与备份分开保管。
                </p>
                <div className="button-row">
                  <button
                    type="button"
                    className="btn tiny primary"
                    disabled={busy}
                    onClick={() => void createBackup()}
                  >
                    立即创建备份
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
                      打开所在文件夹
                    </button>
                  ) : null}
                  <button type="button" className="btn tiny" onClick={() => onOpenTrash?.()}>
                    打开回收站
                  </button>
                </div>
                <label className="sj-row">
                  <span className="sj-row-title">保留最近备份数（1–30 份）</span>
                  <input
                    className="sj-num-input"
                    type="number"
                    min={1}
                    max={30}
                    aria-label="保留最近备份数"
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
                    ? `最近备份：${latestBackup.fileName || formatDateTime(latestBackup.createdAt)} · ${formatDateTime(latestBackup.createdAt)} · ${formatBytes(latestBackup.totalBytes)}（共 ${backups.length} 份）`
                    : `回收站保留 ${String(map["data.trash_retention_days"] ?? 30)} 天；尚未创建备份。`}
                </p>
                {backupNote ? (
                  <p className="inline-status" role="status">
                    {backupNote}
                  </p>
                ) : null}
              </section>

              <details className="sj-fold" open={Boolean(exportNote)}>
                <summary>导出纯 Markdown（单文件）</summary>
                <div className="sj-fold-body">
                  <p className="field-hint">
                    全部便签、笔记与提醒合并导出为单个 <code>星便签.md</code>，附件图片保存在同级 <code>attachments/</code>。
                  </p>
                  <label className="field-row field-row-stack">
                    <span>导出目录</span>
                    <input
                      aria-label="导出目录"
                      placeholder="例如 D:\\StellaJot-export"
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
                      导出 Markdown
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
                <summary>备份列表与恢复向导</summary>
                <div className="sj-fold-body">
                  <div className="sj-card-head">
                    <span className="sj-row-sub">已有备份（{backups.length}）</span>
                    <button
                      type="button"
                      className="btn tiny"
                      onClick={() => void refreshBackups(backupListRoot)}
                    >
                      刷新备份列表
                    </button>
                  </div>
                  {backups.length === 0 ? (
                    <p className="muted small">还没有备份。</p>
                  ) : (
                    <ul className="backup-list" aria-label="已有备份列表">
                      {backups.map((backup) => (
                        <li key={backup.backupDir}>
                          <div>
                            <strong>{formatDateTime(backup.createdAt)}</strong>
                            <span className="muted small">
                              {" "}
                              · ZIP · {formatBytes(backup.totalBytes)} · {backup.attachmentCount}{" "}
                              个附件 · {backup.noteCount} 条便签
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
                              选用
                            </button>
                            <button
                              type="button"
                              className="btn tiny"
                              onClick={() => void openBackupFolder(backup.backupDir)}
                            >
                              打开所在文件夹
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
                      选择备份 ZIP
                    </button>
                  </div>
                  <label className="field-row field-row-stack">
                    <span>备份文件</span>
                    <input
                      aria-label="备份文件"
                      placeholder="选择星便签备份 ZIP 文件路径"
                      value={backupDir}
                      onChange={(event) => {
                        setBackupDir(event.target.value);
                        setBackupInspection(null);
                      }}
                    />
                  </label>
                  {backupInspection ? (
                    <p className="field-hint" role="status">
                      备份时间：{formatDateTime(backupInspection.createdAt)} · 应用版本 v
                      {backupInspection.appVersion}（Schema v{backupInspection.schemaVersion}）·{" "}
                      {formatBytes(backupInspection.totalBytes)} · {backupInspection.attachmentCount}{" "}
                      个附件
                    </p>
                  ) : null}
                  <div className="button-row">
                    <button
                      type="button"
                      className="btn tiny primary"
                      disabled={busy || !backupDir.trim()}
                      onClick={() => setInPlaceConfirmOpen(true)}
                    >
                      恢复到本机并重启
                    </button>
                  </div>
                </div>
              </details>

              <details className="sj-fold" open>
                <summary>关于与数据目录</summary>
                <div className="sj-fold-body">
                  <div className="sj-row" aria-label="程序版本">
                    <span className="sj-row-title">当前版本</span>
                    <span className="sj-row-sub version-line" title={versionInfo?.display ?? ""}>
                      {versionInfo ? versionInfo.display : "正在读取…"}
                    </span>
                  </div>
                  <div className="sj-row" aria-label="作者">
                    <span className="sj-row-title">作者</span>
                    <button
                      type="button"
                      className="link-btn sj-author-link"
                      title="在浏览器中打开 https://github.com/Sandyzzx"
                      onClick={() => void api.openExternalUrl("https://github.com/Sandyzzx").catch(() => undefined)}
                    >
                      Sandyzzx
                    </button>
                  </div>
                  {versionInfo?.isPackagedStore ? (
                    <div className="sj-row" aria-label="应用更新">
                      <span className="sj-row-title">应用更新</span>
                      <span className="sj-row-sub">由 Microsoft Store 自动管理</span>
                    </div>
                  ) : caps.supportsInAppUpdater ? (
                    <div className="updater-block" aria-label="应用更新">
                    <div className="sj-row">
                      <span className="sj-row-left">
                        <span className="sj-row-title">应用更新</span>
                        <span className="sj-row-sub">
                          支持 AtomGit 国内镜像与 GitHub 官方源（Ed25519 验签）
                        </span>
                      </span>
                      <button
                        type="button"
                        className="btn tiny primary"
                        aria-label="检查更新"
                        aria-busy={updaterChecking}
                        disabled={updaterActiveBusy}
                        onClick={() => void handleUpdaterCheck()}
                      >
                        {updaterChecking ? "检查中…" : "检查更新"}
                      </button>
                    </div>
                    <label className="sj-row">
                      <span className="sj-row-left">
                        <span className="sj-row-title">更新源</span>
                        <span className="sj-row-sub">
                          {updaterStatus?.activeSource
                            ? `最近命中：${updaterSourceLabel(updaterStatus.activeSource)}`
                            : "优先连接 AtomGit 国内镜像，失败自动回退 GitHub"}
                        </span>
                      </span>
                      <select
                        className="sj-select"
                        aria-label="更新源"
                        value={updaterSourceValue}
                        onChange={(event) =>
                          void updateSetting("updater.source", event.target.value)
                        }
                      >
                        <option value="auto">自动优选</option>
                        <option value="atomgit">AtomGit</option>
                        <option value="github">GitHub</option>
                      </select>
                    </label>
                    <label className="sj-row">
                      <span className="sj-row-left">
                        <span className="sj-row-title">启动时安静检查更新</span>
                        <span className="sj-row-sub">仅拉取版本号，不上传任何数据</span>
                      </span>
                      <input
                        type="checkbox"
                        className="sj-switch"
                        aria-label="启动时安静检查更新"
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
                    全部数据仅保存在本机，敏感内容请存放于独立加密的「私密空间」。
                  </p>
                  <p className="sj-dedication" aria-label="献词">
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
            aria-label="确认从备份恢复本机数据"
            onClick={(event) => event.stopPropagation()}
          >
            <h3>确认从备份恢复</h3>
            <p>
              恢复将替换本机普通和私密空间的全部数据，不会合并。继续前将保留本机当前备份。
            </p>
            <p className="field-hint">
              备份来源：<code>{backupDir}</code>
            </p>
            <div className="button-row">
              <button
                type="button"
                className="btn tiny danger"
                disabled={busy}
                onClick={() => void confirmInPlaceRestore()}
              >
                确认替换并重启
              </button>
              <button
                type="button"
                className="btn tiny"
                disabled={busy}
                onClick={() => setInPlaceConfirmOpen(false)}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default SettingsDrawer;
