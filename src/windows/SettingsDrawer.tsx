import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../ipc/client";
import {
  newOperationId,
  type AiConfigStatus,
  type AiMode,
  type AppVersionInfo,
  type AutostartStatus,
  type BackupEntry,
  type OcrHealth,
  type RestoreReport,
  type SettingEntry,
  type ShortcutStatus,
  type VerifyConnectionResult,
} from "../ipc/types";
import { errorText, parseJsonSafe } from "../lib/errors";
import {
  defaultColorConfig,
  parseColorConfig,
  serializeColors,
  type ColorDef,
} from "../lib/colors";
import { formatBytes, formatDateTime } from "../lib/format";

export interface SettingsDrawerProps {
  open: boolean;
  /** 主面板收边隐藏时保持挂载但暂停全局 Esc 关闭等交互。 */
  suspended?: boolean;
  onClose: () => void;
  settings?: SettingEntry[];
  aiMode?: AiMode;
  onSettingsChanged?: (entries: SettingEntry[]) => void;
  onAiModeChanged?: (mode: AiMode) => void;
  onOpenTrash?: () => void;
}

type SettingMap = Record<string, unknown>;

const AI_MODES: Array<{ value: AiMode; title: string; description: string }> = [
  {
    value: "smart",
    title: "智能模式",
    description: "自动整理记录，适时准备材料；仅处理已授权内容。",
  },
  {
    value: "ondemand",
    title: "按需模式（推荐）",
    description: "普通输入留在本机，主动唤醒（//）才调用；当前为推荐默认。",
  },
  {
    value: "local",
    title: "纯本地模式",
    description: "全部便签操作在本机完成，工作界面隐藏 AI 视觉元素与入口。",
  },
];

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

function asAiMode(value: unknown): AiMode {
  return value === "smart" || value === "ondemand" || value === "local" ? value : "local";
}

export function SettingsDrawer({
  open,
  suspended = false,
  onClose,
  settings,
  aiMode,
  onSettingsChanged,
  onAiModeChanged,
  onOpenTrash,
}: SettingsDrawerProps) {
  const [map, setMap] = useState<SettingMap>(() => toMap(settings ?? []));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [dataPath,setDataPath]=useState("");
  useEffect(()=>{if(open)void api.dataLocation().then(setDataPath).catch(()=>{})},[open]);
  const [ocrHealth, setOcrHealth] = useState<OcrHealth | null>(null);
  const [ocrNote, setOcrNote] = useState<string | null>(null);
  const [indexNote, setIndexNote] = useState<string | null>(null);
  const [backups, setBackups] = useState<BackupEntry[]>([]);
  const [backupNote, setBackupNote] = useState<string | null>(null);
  const [backupDir, setBackupDir] = useState("");
  const [restoreTarget, setRestoreTarget] = useState("");
  const [restoreReport, setRestoreReport] = useState<RestoreReport | null>(null);
  const [exportDir, setExportDir] = useState("");
  const [includeLocalOnly, setIncludeLocalOnly] = useState(false);
  const [exportNote, setExportNote] = useState<string | null>(null);
  const [shortcut, setShortcut] = useState<ShortcutStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [aiConfig, setAiConfig] = useState<AiConfigStatus | null>(null);
  const [aiProvider, setAiProvider] = useState("deepseek");
  const [aiBaseUrl, setAiBaseUrl] = useState("https://api.deepseek.com");
  const [aiModel, setAiModel] = useState("deepseek-flash");
  const [aiKeyInput, setAiKeyInput] = useState("");
  const [aiBusy, setAiBusy] = useState(false);
  const [aiNote, setAiNote] = useState<string | null>(null);
  const [aiTestResult, setAiTestResult] = useState<VerifyConnectionResult | null>(null);
  const [modelOptions, setModelOptions] = useState<string[]>([]);
  const [modelsNote, setModelsNote] = useState<{ text: string; ok: boolean } | null>(null);
  const [modelsBusy, setModelsBusy] = useState(false);
  const [smartNoticeDismissed, setSmartNoticeDismissed] = useState(false);
  const [autostart, setAutostart] = useState<AutostartStatus | null>(null);
  const [autostartNote, setAutostartNote] = useState<string | null>(null);
  const [autostartBusy, setAutostartBusy] = useState(false);
  const [colorPalette, setColorPalette] = useState<ColorDef[]>(() => defaultColorConfig().colors);
  const [colorDisplay, setColorDisplay] = useState<"dot" | "tag">("dot");
  const [versionInfo, setVersionInfo] = useState<AppVersionInfo | null>(null);
  const [soundNote, setSoundNote] = useState<string | null>(null);
  const [completionSoundNote, setCompletionSoundNote] = useState<string | null>(null);
  const dragColorIndex = useRef<number | null>(null);

  useEffect(() => {
    if (settings) {
      setMap(toMap(settings));
      const cfg = parseColorConfig(settings);
      setColorPalette(cfg.colors);
      setColorDisplay(cfg.display);
    }
  }, [settings]);

  const refreshBackups = useCallback(async () => {
    try {
      const list = await api.listBackups();
      setBackups(list);
      if (list.length > 0 && !backupDir) {
        setBackupDir(list[0]?.backupDir ?? "");
      }
    } catch (err) {
      setBackupNote(`读取备份列表失败：${errorText(err)}`);
    }
  }, [backupDir]);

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
      try {
        const list = await api.listBackups();
        if (alive) {
          setBackups(list);
          if (list.length > 0) setBackupDir((current) => current || list[0]?.backupDir || "");
        }
      } catch {
        // 无备份或环境不支持时保持空列表
      }
      try {
        const shortcutStatus = await api.getShortcutStatus();
        if (alive) setShortcut(shortcutStatus);
      } catch {
        // 浏览器预览或未注册插件时忽略
      }
      try {
        const autoStatus = await api.getAutostartStatus();
        if (alive) setAutostart(autoStatus);
      } catch {
        // 非 Windows 或测试环境忽略
      }
      try {
        const info = await api.getAppVersion();
        if (alive) setVersionInfo(info);
      } catch {
        // 测试或旧后端忽略
      }
      try {
        const status = await api.getAiConfigStatus();
        if (alive) {
          setAiConfig(status);
          setAiProvider(status.provider);
          setAiBaseUrl(status.baseUrl);
          setAiModel(status.model);
          setAiKeyInput("");
          setAiNote(null);
          setAiTestResult(null);
          setModelOptions([]);
          setModelsNote(null);
        }
      } catch {
        // 浏览器预览或非 Tauri 环境：保持默认表单值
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

  const currentMode = asAiMode(map["ai.mode"] ?? aiMode ?? "local");
  const aiConfigured = aiConfig?.configured ?? false;
  const aiMaskedKey = aiConfig?.maskedKey ?? "";
  const autoScopeHistory = Boolean(map["ai.auto_scope.history"] ?? aiConfig?.autoScope.history ?? false);

  const autoScopePrep = Boolean(
    map["ai.auto_scope.background_prep"] ?? aiConfig?.autoScope.backgroundPrep ?? false,
  );
  const quietStart = String(map["assistant.quiet_start"] ?? aiConfig?.quietStart ?? "21:00");
  const quietEnd = String(map["assistant.quiet_end"] ?? aiConfig?.quietEnd ?? "08:30");
  const dailyLimitRaw = Number(map["assistant.auto_call_daily_limit"] ?? aiConfig?.dailyAutoLimit ?? 20);
  const dailyLimit = Number.isFinite(dailyLimitRaw) ? dailyLimitRaw : 20;
  const dailyUsed = aiConfig?.dailyAutoUsed ?? 0;
  const providerPreset = ["deepseek", "opencode-go", "custom"].includes(aiProvider)
    ? aiProvider
    : "custom";
  const hasUsableKey = aiConfigured || aiKeyInput.trim().length > 0;

  const updateSetting = async (key: string, value: unknown) => {
    setError(null);
    setStatus(null);
    try {
      await api.setSetting(newOperationId(), key, JSON.stringify(value));
      setMap((previous) => {
        const next = { ...previous, [key]: value };
        onSettingsChanged?.(toEntries(next));
        return next;
      });
      // 同步个人助手控制项的本地展示（避免重新打开抽屉才看到今日统计/开关变化）。
      setAiConfig((previous) => {
        if (!previous) return previous;
        if (key === "assistant.quiet_start" && typeof value === "string") {
          return { ...previous, quietStart: value };
        }
        if (key === "assistant.quiet_end" && typeof value === "string") {
          return { ...previous, quietEnd: value };
        }
        if (key === "assistant.auto_call_daily_limit" && typeof value === "number") {
          return { ...previous, dailyAutoLimit: value };
        }
        if (key === "ai.auto_scope.history") {
          return { ...previous, autoScope: { ...previous.autoScope, history: Boolean(value) } };
        }
        if (key === "ai.auto_scope.ocr_text") {
          return { ...previous, autoScope: { ...previous.autoScope, ocrText: Boolean(value) } };
        }
        if (key === "ai.auto_scope.background_prep") {
          return {
            ...previous,
            autoScope: { ...previous.autoScope, backgroundPrep: Boolean(value) },
          };
        }
        return previous;
      });
      setStatus(`已更新设置：${key}`);
    } catch (err) {
      setError(`保存设置失败：${errorText(err)}`);
    }
  };

  const handleAutostart = async (enabled: boolean) => {
    setError(null);
    setStatus(null);
    setAutostartNote(null);
    setAutostartBusy(true);
    try {
      const status = await api.setAutostart(newOperationId(), enabled);
      setAutostart(status);
      setMap((previous) => {
        const next = { ...previous, "app.autostart": status.enabled && !status.pathMismatch };
        onSettingsChanged?.(toEntries(next));
        return next;
      });
      setAutostartNote(
        status.pathMismatch
          ? status.message
          : status.enabled
            ? "已开启登录启动：登录后静默显示右侧拉手，不抢焦点"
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
        const merged = { ...previous, "notes.colors": next.map((item) => ({ id: item.id, name: item.name })) };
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

  const changeAiMode = async (mode: AiMode) => {
    setError(null);
    setStatus(null);
    try {
      await api.setAiMode(newOperationId(), mode);
      setMap((previous) => {
        const next = { ...previous, "ai.mode": mode };
        onSettingsChanged?.(toEntries(next));
        return next;
      });
      setAiConfig((previous) => (previous ? { ...previous, mode } : previous));
      if (mode !== "smart") setSmartNoticeDismissed(false);
      onAiModeChanged?.(mode);
      setStatus(
        `AI 介入模式已切换为「${AI_MODES.find((item) => item.value === mode)?.title ?? mode}」，对所有窗口立即生效`,
      );
    } catch (err) {
      setError(`切换 AI 模式失败：${errorText(err)}`);
    }
  };

  const applyAiConfigStatus = (status: AiConfigStatus) => {
    setAiConfig(status);
    setAiProvider(status.provider);
    setAiBaseUrl(status.baseUrl);
    setAiModel(status.model);
    setModelOptions([]);
    setModelsNote(null);
    setMap((previous) => {
      const next = {
        ...previous,
        "ai.mode": status.mode,
        "ai.provider": status.provider,
        "ai.base_url": status.baseUrl,
        "ai.model": status.model,
        "ai.key_mask": status.maskedKey,
        "assistant.quiet_start": status.quietStart,
        "assistant.quiet_end": status.quietEnd,
        "assistant.auto_call_daily_limit": status.dailyAutoLimit,
        "ai.auto_scope.history": status.autoScope.history,
        "ai.auto_scope.ocr_text": status.autoScope.ocrText,
        "ai.auto_scope.background_prep": status.autoScope.backgroundPrep,
      };
      onSettingsChanged?.(toEntries(next));
      return next;
    });
  };

  const handleSaveAiConfig = async () => {
    setError(null);
    setAiNote(null);
    setAiBusy(true);
    const previousMode = currentMode;
    try {
      const keyValue = aiKeyInput.trim();
      const status = await api.saveAiConfig(
        newOperationId(),
        aiProvider.trim() || "deepseek",
        aiBaseUrl.trim(),
        aiModel.trim(),
        keyValue || undefined,
      );
      applyAiConfigStatus(status);
      setAiKeyInput("");
      setAiTestResult(null);
      if (status.mode !== previousMode) onAiModeChanged?.(status.mode);
      if (status.configured) {
        setAiNote(
          `配置已保存：API Key 仅写入系统凭据库，界面只显示掩码 ${status.maskedKey}${
            status.mode !== previousMode ? "；已默认切换到按需模式" : ""
          }`,
        );
      } else {
        setAiNote("配置已保存（尚未配置 API Key，仍为纯本地，不发起任何模型请求）");
      }
    } catch (err) {
      setError(`保存 AI 配置失败：${errorText(err)}`);
    } finally {
      setAiBusy(false);
    }
  };

  const handleClearAiKey = async () => {
    setError(null);
    setAiNote(null);
    setAiTestResult(null);
    setAiBusy(true);
    try {
      const status = await api.clearAiKey(newOperationId());
      applyAiConfigStatus(status);
      setAiKeyInput("");
      onAiModeChanged?.("local");
      setAiNote("已清除系统凭据与掩码，并自动退回纯本地模式（在途与排队任务已作废）");
    } catch (err) {
      setError(`清除 API Key 失败：${errorText(err)}`);
    } finally {
      setAiBusy(false);
    }
  };

  const handleTestAiConnection = async () => {
    setError(null);
    setAiNote(null);
    setAiTestResult(null);
    setAiBusy(true);
    try {
      // 直接携带当前表单值（包括尚未保存的 Base URL / 模型 / API Key），无需先保存或切换模式。
      const result = await api.verifyAiConnection(
        aiBaseUrl.trim(),
        aiModel.trim(),
        aiKeyInput.trim() || undefined,
      );
      setAiTestResult(result);
    } catch (err) {
      setAiTestResult({
        ok: false,
        message: errorText(err),
        latencyMs: 0,
        statusCode: null,
        model: aiModel.trim(),
      });
    } finally {
      setAiBusy(false);
    }
  };

  const handleListAiModels = async () => {
    setError(null);
    setModelsNote(null);
    setAiTestResult(null);
    setModelsBusy(true);
    try {
      const result = await api.listAiModels(aiBaseUrl.trim(), aiKeyInput.trim() || undefined);
      setModelOptions(result.models);
      setModelsNote({
        ok: true,
        text: `已获取 ${result.models.length} 个模型（${result.endpoint} · ${result.latencyMs} ms）${
          result.models.length > 0 ? "，可在下拉中点选或继续手输" : "，该服务商未返回任何模型，可继续手输模型名"
        }`,
      });
    } catch (err) {
      setModelOptions([]);
      setModelsNote({ ok: false, text: `获取模型列表失败：${errorText(err)}` });
    } finally {
      setModelsBusy(false);
    }
  };

  const applyProviderPreset = (value: string) => {
    setModelOptions([]);
    setModelsNote(null);
    setAiTestResult(null);
    if (value === "deepseek") {
      setAiProvider("deepseek");
      setAiBaseUrl("https://api.deepseek.com");
    } else if (value === "opencode-go") {
      setAiProvider("opencode-go");
      setAiBaseUrl("https://opencode.ai/zen/go/v1");
    } else {
      setAiProvider("custom");
    }
  };

  const checkOcrHealth = async () => {
    setError(null);
    setOcrNote(null);
    setBusy(true);
    try {
      const health = await api.ocrHealth();
      setOcrHealth(health);
      setOcrNote(health.modelsOk ? "OCR 引擎与模型就绪" : `OCR 模型异常：${health.modelStatus}`);
    } catch (err) {
      setOcrHealth(null);
      setOcrNote(`OCR 健康检查失败：${errorText(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const unloadOcr = async () => {
    setBusy(true);
    setError(null);
    try {
      const freed = await api.ocrUnload();
      setOcrNote(freed ? "已释放 OCR 内存与子进程模型" : "OCR 当前未加载，无需释放");
    } catch (err) {
      setOcrNote(`释放 OCR 内存失败：${errorText(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const rebuildIndex = async () => {
    setBusy(true);
    setError(null);
    try {
      const count = await api.rebuildSearchIndex();
      setIndexNote(`已重建中文检索索引：${count} 条投影`);
    } catch (err) {
      setIndexNote(`重建检索索引失败：${errorText(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const createBackup = async () => {
    setBusy(true);
    setError(null);
    setBackupNote(null);
    try {
      const report = await api.createBackup();
      setBackupNote(
        `已创建一致性备份：${report.backupDir}（${formatBytes(report.totalBytes)}，${report.attachmentCount} 个附件，保留 ${report.retained} 份）`,
      );
      await refreshBackups();
    } catch (err) {
      setBackupNote(`创建备份失败：${errorText(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const runRestore = async () => {
    setError(null);
    setRestoreReport(null);
    if (!backupDir.trim() || !restoreTarget.trim()) {
      setBackupNote("请填写备份目录与恢复目标目录（必须是非活动目录）。");
      return;
    }
    setBusy(true);
    try {
      const report = await api.restoreBackup(backupDir.trim(), restoreTarget.trim());
      setRestoreReport(report);
      setBackupNote(
        `恢复完成：${report.restoredFrom} → ${report.targetDataDir}。切换前快照：${report.snapshotDir}；请重启并在下次启动前切换数据目录。`,
      );
    } catch (err) {
      setBackupNote(`恢复备份失败：${errorText(err)}`);
      setError(`恢复备份失败：${errorText(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const runExport = async () => {
    setError(null);
    setExportNote(null);
    if (!exportDir.trim()) {
      setExportNote("请填写 Markdown 导出目录。");
      return;
    }
    setBusy(true);
    try {
      const report = await api.exportMarkdown(exportDir.trim(), includeLocalOnly);
      setExportNote(
        `已导出 ${report.notes} 条便签、${report.attachments} 个附件到 ${report.exportDir}（包含仅本地记录：${report.includedLocalOnly ? "是" : "否"}）`,
      );
    } catch (err) {
      setExportNote(`导出失败：${errorText(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const restoreWindows = async () => {
    setError(null);
    setStatus(null);
    try {
      const list = await api.restoreWindowsToPrimary();
      setStatus(`已恢复 ${list.length} 个窗口到可用工作区（优先原屏幕，原屏缺失时回主屏居中）`);
    } catch (err) {
      setError(`恢复窗口失败：${errorText(err)}`);
    }
  };

  const resetDockWidth = async () => {
    setError(null);
    setStatus(null);
    try {
      const width = await api.resetDockWidth();
      setStatus(`已恢复推荐侧栏宽度 ${Math.round(Number(width) || 320)}（仍可手动拉宽至 520）`);
    } catch (err) {
      setError(`恢复推荐宽度失败：${errorText(err)}`);
    }
  };

  const previewReminderSound = async () => {
    setError(null);
    setSoundNote(null);
    try {
      const played = await api.playReminderSound();
      setSoundNote(played ? "已播放一次约 0.4 秒的提醒提示音" : "未播放：当前没有可用音频设备，提醒仍会照常显示");
    } catch (err) {
      setSoundNote(`试听失败：${errorText(err)}`);
    }
  };

  const resetDockHandlePosition = async () => {
    setError(null);
    setStatus(null);
    try {
      await api.resetDockHandlePosition();
      setStatus("已恢复拉手默认位置（功能区旁，工作区顶下 84 逻辑像素）");
    } catch (err) {
      setError(`恢复拉手默认位置失败：${errorText(err)}`);
    }
  };

  const previewCompletionSound = async () => {
    setError(null);
    setCompletionSoundNote(null);
    try {
      const played = await api.playCompletionSound();
      setCompletionSoundNote(
        played ? "已播放一次约 0.1 秒完成轻音" : "未播放：当前没有可用音频设备，完成状态仍会照常更新",
      );
    } catch (err) {
      setCompletionSoundNote(`试听失败：${errorText(err)}`);
    }
  };

  const idleSetting = map["app.idle_collapse_sec"];
  const idleValue =
    idleSetting === "instant"
      ? "instant"
      : idleSetting === "manual" || Number(idleSetting ?? 30) <= 0
        ? "manual"
        : String(Number(idleSetting ?? 30));
  const idleDescription =
    idleValue === "instant"
      ? "点到其他应用或桌面就收起，未写完的内容会留在草稿中。"
      : idleValue === "manual"
        ? "点击右上角收起按钮，或按 Esc 逐层退出。"
        : `离开星便签 ${idleValue === "60" ? "1 分钟" : `${idleValue} 秒`}后收起，期间回来会取消计时。`;
  const storedTheme = String(map["window.theme"] ?? "");
  const currentTheme =
    storedTheme === "starry" || storedTheme === "pine" || storedTheme === "mist" || storedTheme === "dusk"
      ? storedTheme
      : map["window.appearance"] === "dark"
        ? "dusk"
        : "starry";

  return (
    <div className="drawer-backdrop" role="presentation" onClick={onClose}>
      <aside
        className="settings-drawer"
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
          <strong className="drawer-title">设置</strong>
          <div className="drawer-head-right">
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
            <button
              type="button"
              className="settings-close"
              aria-label="关闭设置"
              title="关闭设置（Esc）"
              onClick={onClose}
            >
              ×
            </button>
          </div>
        </header>

        {error ? (
          <p className="inline-error" role="alert">
            {error}
          </p>
        ) : null}
        {status ? (
          <p className="inline-status" role="status">
            {status}
          </p>
        ) : null}
        {loading ? <p className="muted">正在读取设置…</p> : null}

        <div className="settings-body">
          {/* 1. 日程与提醒 */}
          <section className="settings-group" aria-label="日程与提醒">
            <h3>日程与提醒</h3>
            <label className="field-row">
              <span>跨日整理时间（0–23 点）</span>
              <select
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
            <p className="field-hint">
              例如 04:00：零点后漏项可在「往日未完成」查看，到达整理时刻且开启带回后才并入今日，并保留原计划日。
            </p>
            <label className="check-row">
              <input
                type="checkbox"
                aria-label="将往日未完成带到今天"
                checked={Boolean(map["schedule.carry_over_enabled"] ?? true)}
                onChange={(event) =>
                  void updateSetting("schedule.carry_over_enabled", event.target.checked)
                }
              />
              <span>将往日未完成带到今天（不改写原计划日）</span>
            </label>
            <label className="check-row">
              <input
                type="checkbox"
                aria-label="开启提前准备视图"
                checked={Boolean(map["schedule.prep_enabled"] ?? false)}
                onChange={(event) =>
                  void updateSetting("schedule.prep_enabled", event.target.checked)
                }
              />
              <span>开启提前准备视图（截止前一个自然日提示）</span>
            </label>
          </section>

          {/* v1.3 启动、收边与颜色设置 */}
          <section className="settings-group" aria-label="启动与收边">
            <h3>启动与收边</h3>
            <label className="check-row">
              <input
                type="checkbox"
                aria-label="登录 Windows 时启动"
                checked={autostart ? autostart.enabled : Boolean(map["app.autostart"])}
                disabled={autostartBusy || autostart?.supported === false}
                onChange={(event) => void handleAutostart(event.target.checked)}
              />
              <span>登录 Windows 时启动（默认关闭；静默显示右侧拉手，不抢焦点）</span>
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
            <p className="field-hint" role="status">
              {autostartNote ?? autostart?.message ?? "开启后登录时静默出现右侧拉手；手动启动或再次点击程序图标会展开已有窗口。"}
            </p>
            <label className="field-row">
              <span>离开星便签后收起</span>
              <select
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
            <p className="field-hint" role="status">
              {idleDescription}
            </p>
            <div className="button-row">
              <button type="button" className="btn tiny" onClick={() => void resetDockWidth()}>
                恢复推荐宽度（320）
              </button>
              <button type="button" className="btn tiny" onClick={() => void resetDockHandlePosition()}>
                恢复默认位置
              </button>
            </div>
            <label className="field-row">
              <span>提醒音效</span>
              <span className="inline-check">
                <input
                  type="checkbox"
                  aria-label="提醒音效"
                  checked={map["reminders.sound_enabled"] !== false}
                  onChange={(event) =>
                    void updateSetting("reminders.sound_enabled", event.target.checked)
                  }
                />
                <span>开启（取消勾选即关闭音效；约 0.4 秒柔和双音，不循环）</span>
              </span>
            </label>
            <div className="button-row">
              <button type="button" className="btn tiny" onClick={() => void previewReminderSound()}>
                试听提醒音
              </button>
              <span className="muted small">遵守系统静音，不调整系统音量；无音频设备时提醒照常显示。</span>
            </div>
            {soundNote ? (
              <p className="inline-status" role="status">
                {soundNote}
              </p>
            ) : null}
            <label className="field-row">
              <span>完成音效</span>
              <span className="inline-check">
                <input
                  type="checkbox"
                  aria-label="完成音效"
                  checked={
                    map["reminders.complete_sound_enabled"] === true ||
                    map["reminders.complete_sound_enabled"] === "true"
                  }
                  onChange={(event) =>
                    void updateSetting("reminders.complete_sound_enabled", event.target.checked)
                  }
                />
                <span>开启（默认关闭；主动完成勾选成功约 0.1 秒轻音，连续操作合并，独立于提醒音效）</span>
              </span>
            </label>
            <div className="button-row">
              <button type="button" className="btn tiny" onClick={() => void previewCompletionSound()}>
                试听完成音
              </button>
              <span className="muted small">遵守系统静音，不修改系统音量；开启减少动效后声音仍遵循此独立开关，纸屑禁用。</span>
            </div>
            {completionSoundNote ? (
              <p className="inline-status" role="status">
                {completionSoundNote}
              </p>
            ) : null}
          </section>

          <section className="settings-group" aria-label="便签颜色">
            <h3>便签颜色</h3>
            <label className="field-row">
              <span>颜色标签显示方式</span>
              <select
                aria-label="颜色标签显示方式"
                value={colorDisplay}
                onChange={(event) => void persistColorDisplay(event.target.value as "dot" | "tag")}
              >
                <option value="dot">仅颜色</option>
                <option value="tag">颜色 + #标签</option>
              </select>
            </label>
            <p className="field-hint">
              每种颜色可命名并拖动左侧拖动柄排序；标签引用稳定的颜色 ID，改名全局生效，不把标签写进正文。仅显示颜色时，悬停、键盘聚焦与读屏仍可读到名称。
            </p>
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
                  <span className="color-dot" style={{ background: item.hex }} aria-hidden="true" />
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
              旧版颜色（象牙白、雾灰、鼠尾草、旧杏黄、墨色）继续按原样显示历史记录，不会被新色板重新解释。
            </p>
          </section>

          {/* 2. 截图与检索 */}
          <section className="settings-group" aria-label="截图与检索">
            <h3>截图与检索</h3>
            <label className="check-row">
              <input
                type="checkbox"
                aria-label="自动离线 OCR"
                checked={Boolean(map["ocr.auto_enabled"] ?? true)}
                onChange={(event) => void updateSetting("ocr.auto_enabled", event.target.checked)}
              />
              <span>粘贴/导入截图后自动在本机离线识别</span>
            </label>
            <div className="button-row">
              <button
                type="button"
                className="btn tiny"
                disabled={busy}
                onClick={() => void checkOcrHealth()}
              >
                OCR 健康检查
              </button>
              <button type="button" className="btn tiny" disabled={busy} onClick={() => void unloadOcr()}>
                释放 OCR 内存
              </button>
              <button type="button" className="btn tiny" disabled={busy} onClick={() => void rebuildIndex()}>
                重建中文检索索引
              </button>
            </div>
            {ocrNote ? (
              <p className="inline-status" role="status">
                {ocrNote}
              </p>
            ) : null}
            {ocrHealth ? (
              <dl className="health-grid" aria-label="OCR 健康诊断结果">
                <dt>引擎</dt>
                <dd>
                  {ocrHealth.engine} {ocrHealth.engineVersion}
                </dd>
                <dt>模型</dt>
                <dd>
                  {ocrHealth.modelSet}（{ocrHealth.modelVersion}）
                </dd>
                <dt>models_ok</dt>
                <dd>{ocrHealth.modelsOk ? "true · 模型就绪" : `false · ${ocrHealth.modelStatus}`}</dd>
                <dt>加载状态</dt>
                <dd>{ocrHealth.loaded ? "已加载" : "未加载"}</dd>
                <dt>健康耗时</dt>
                <dd>{ocrHealth.elapsedMs !== null ? `${ocrHealth.elapsedMs} ms` : "—"}</dd>
                {ocrHealth.modelErrors.length > 0 ? (
                  <>
                    <dt>模型错误</dt>
                    <dd>{ocrHealth.modelErrors.join("；")}</dd>
                  </>
                ) : null}
              </dl>
            ) : null}
            {indexNote ? (
              <p className="inline-status" role="status">
                {indexNote}
              </p>
            ) : null}
          </section>

          {/* 3. 个人助手 */}
          <section className="settings-group" aria-label="个人助手">
            <h3>个人助手</h3>
            <fieldset className="mode-fieldset">
              <legend>AI 介入模式（三档互斥，对所有窗口即时生效）</legend>
              {AI_MODES.map((item) => (
                <label key={item.value} className={`mode-option ${currentMode === item.value ? "active" : ""}`}>
                  <input
                    type="radio"
                    name="ai-mode"
                    value={item.value}
                    aria-label={item.title}
                    checked={currentMode === item.value}
                    onChange={() => void changeAiMode(item.value)}
                  />
                  <span className="mode-text">
                    <strong>{item.title}</strong>
                    <small>{item.description}</small>
                  </span>
                </label>
              ))}
            </fieldset>
            {currentMode === "smart" && !smartNoticeDismissed ? (
              <div className="smart-notice" role="note" aria-label="智能模式说明">
                <strong>智能模式已开启 · 明示说明</strong>
                <ul>
                  <li>
                    服务商：{aiProvider}（Base URL：{aiBaseUrl}，模型：{aiModel}）
                  </li>
                  <li>
                    自动处理开启后新提交的普通文字。历史记录、后台准备默认关闭，需要分别授权。截图原图、未插入的识别文字与「仅本地」记录不参与自动处理。
                  </li>
                  <li>
                    触发条件：普通记录本地保存后、OCR 完成后、查看今日卡/进入提前准备窗口；静默时段（
                    {quietStart}–{quietEnd}）与每日自动上限（{dailyLimit}
                    次）内暂停自动调用；显式 // 指令与主动点击不受影响。
                  </li>
                </ul>
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => setSmartNoticeDismissed(true)}
                >
                  我知道了
                </button>
              </div>
            ) : null}

            <div className="ai-config-form" aria-label="模型服务与凭据">
              <h4>模型服务与系统凭据</h4>
              <label className="field-row">
                <span>服务商</span>
                <select
                  aria-label="服务商"
                  value={providerPreset}
                  onChange={(event) => applyProviderPreset(event.target.value)}
                >
                  <option value="deepseek">DeepSeek 官方</option>
                  <option value="opencode-go">OpenCode Go</option>
                  <option value="custom">自定义 OpenAI 兼容</option>
                </select>
              </label>
              <p className="field-hint">
                {providerPreset === "opencode-go"
                  ? "OpenCode Go 会自动附加 x-opencode-session 标记，支持 /zen/go/v1 与 /inference/go/openai/v1 等地址。"
                  : "选择预设后会自动填入服务地址，也可以手动修改。"}
              </p>
              <label className="field-row field-row-stack">
                <span>Base URL</span>
                <input
                  aria-label="Base URL"
                  placeholder="https://api.deepseek.com"
                  value={aiBaseUrl}
                  onChange={(event) => {
                    setAiBaseUrl(event.target.value);
                    setModelOptions([]);
                    setModelsNote(null);
                  }}
                />
              </label>
              <div className="model-field">
                <div className="model-field-head">
                  <label className="field-label" htmlFor="ai-model-name">
                    模型名
                  </label>
                  <button
                    type="button"
                    className="btn tiny model-list-btn"
                    disabled={aiBusy || modelsBusy || !aiBaseUrl.trim() || !hasUsableKey}
                    onClick={() => void handleListAiModels()}
                  >
                    {modelsBusy ? "获取中…" : "获取模型列表"}
                  </button>
                </div>
                <input
                  id="ai-model-name"
                  aria-label="模型名"
                  placeholder="deepseek-flash"
                  value={aiModel}
                  onChange={(event) => setAiModel(event.target.value)}
                />
              </div>
              {modelOptions.length > 0 ? (
                <label className="field-row field-row-stack">
                  <span>可选模型</span>
                  <select
                    aria-label="可用模型"
                    value={modelOptions.includes(aiModel.trim()) ? aiModel.trim() : ""}
                    onChange={(event) => {
                      const value = event.target.value;
                      if (value) setAiModel(value);
                    }}
                  >
                    <option value="">选择已获取的模型（{modelOptions.length}）</option>
                    {modelOptions.map((model) => (
                      <option key={model} value={model}>
                        {model}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              {modelsNote ? (
                <p className={modelsNote.ok ? "inline-status" : "inline-warn"} role="status">
                  {modelsNote.text}
                </p>
              ) : null}
              <label className="field-row field-row-stack">
                <span>API Key（仅写入系统凭据库）</span>
                <input
                  type="password"
                  aria-label="API Key"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={aiConfigured ? "输入新 Key 可替换" : "输入 API Key"}
                  value={aiKeyInput}
                  onChange={(event) => setAiKeyInput(event.target.value)}
                />
              </label>
              <p className="ai-cred-status" role="status">
                凭据状态：
                {aiConfigured ? `已配置（${aiMaskedKey}）` : "未配置"}
                {" · "}明文 Key 只保存在系统凭据库，设置表只保存引用与掩码，界面永不回显明文。
              </p>
              <div className="button-row">
                <button
                  type="button"
                  className="btn tiny primary"
                  disabled={aiBusy || !aiBaseUrl.trim() || !aiModel.trim()}
                  onClick={() => void handleSaveAiConfig()}
                >
                  保存配置
                </button>
                <button
                  type="button"
                  className="btn tiny danger"
                  disabled={aiBusy || !aiConfigured}
                  onClick={() => void handleClearAiKey()}
                >
                  清除 Key
                </button>
                <button
                  type="button"
                  className="btn tiny"
                  disabled={aiBusy || !aiBaseUrl.trim() || !aiModel.trim() || !hasUsableKey}
                  onClick={() => void handleTestAiConnection()}
                >
                  测试连接
                </button>
              </div>
              <p className="field-hint">
                「测试连接」仅由你主动点击触发，只发送固定 ping 探测，不携带任何便签、待办、截图或历史文本；「获取模型列表」同样仅在主动点击时发送 GET /models。两者都可直接使用表单中尚未保存的地址、模型与 Key。
              </p>
              {aiNote ? (
                <p className="inline-status" role="status">
                  {aiNote}
                </p>
              ) : null}
              {aiTestResult ? (
                <p
                  className={aiTestResult.ok ? "inline-status" : "inline-warn"}
                  role="status"
                >
                  {aiTestResult.ok
                    ? `连接成功（${aiTestResult.latencyMs} ms · 模型 ${aiTestResult.model}）`
                    : `连接失败（${aiTestResult.latencyMs} ms${
                        aiTestResult.statusCode !== null
                          ? ` · HTTP ${aiTestResult.statusCode}`
                          : ""
                      } · 模型 ${aiTestResult.model || "未填写"}）：${aiTestResult.message}`}
                </p>
              ) : null}
            </div>

            <fieldset className="auto-scope-fieldset">
              <legend>细分自动授权（仅智能模式自动调用生效，默认全部关闭）</legend>
              <label className="check-row">
                <input
                  type="checkbox"
                  aria-label="自动授权：历史记录"
                  checked={autoScopeHistory}
                  onChange={(event) =>
                    void updateSetting("ai.auto_scope.history", event.target.checked)
                  }
                />
                <span>历史记录（允许自动请求附带本地检索命中的历史片段）</span>
              </label>
              <p className="muted small">未插入正文的截图识别文字不参与自动处理。</p>
              <label className="check-row">
                <input
                  type="checkbox"
                  aria-label="自动授权：后台准备"
                  checked={autoScopePrep}
                  onChange={(event) =>
                    void updateSetting("ai.auto_scope.background_prep", event.target.checked)
                  }
                />
                <span>后台准备（允许为待办在后台生成准备建议）</span>
              </label>
            </fieldset>

            <div className="assistant-limits">
              <h4>静默时段与每日自动调用上限</h4>
              <div className="quiet-row">
                <label className="field-row">
                  <span>静默开始</span>
                  <input
                    type="time"
                    aria-label="静默开始时间"
                    value={quietStart}
                    onChange={(event) => {
                      const value = event.target.value;
                      if (/^\d{2}:\d{2}$/.test(value)) {
                        void updateSetting("assistant.quiet_start", value);
                      }
                    }}
                  />
                </label>
                <label className="field-row">
                  <span>静默结束</span>
                  <input
                    type="time"
                    aria-label="静默结束时间"
                    value={quietEnd}
                    onChange={(event) => {
                      const value = event.target.value;
                      if (/^\d{2}:\d{2}$/.test(value)) {
                        void updateSetting("assistant.quiet_end", value);
                      }
                    }}
                  />
                </label>
              </div>
              <p className="field-hint">
                静默时段（默认 21:00–08:30，支持跨午夜）只拦截自动调用，不拦截显式 // 指令与用户设置的提醒；起止相同视为关闭静默。
              </p>
              <label className="field-row">
                <span>每日自动调用上限（0 表示关闭自动调用，默认 20）</span>
                <input
                  type="number"
                  min={0}
                  max={200}
                  aria-label="每日自动调用上限"
                  value={String(dailyLimit)}
                  onChange={(event) => {
                    const parsed = Number(event.target.value);
                    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 200) {
                      void updateSetting("assistant.auto_call_daily_limit", parsed);
                    }
                  }}
                />
              </label>
              <p className="ai-usage" role="status">
                今日自动调用：{dailyUsed} / {dailyLimit} 次 · 同一时间最多 1 个自动请求 · 模型故障不阻断本地保存
              </p>
            </div>

            <p className="privacy-note" role="note">
              私密/仅本地便签禁止 AI 访问
            </p>
          </section>

          {/* 4. 数据与备份 */}
          <section className="settings-group" aria-label="数据与备份">
            <h3>数据与备份</h3>
            <label className="field-row">
              <span>保留最近备份数（1–30 份，默认 7）</span>
              <input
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
            {typeof map["migration.v13_snapshot"] === "string" && map["migration.v13_snapshot"] ? (
              <p className="field-hint" aria-label="升级前安全快照">
                升级前安全快照：<code>{String(map["migration.v13_snapshot"])}</code>（旧标题与旧常驻记录迁移前自动建立，可回退；原始数据未删除）。
              </p>
            ) : null}
            <p className="field-hint">
              回收站默认保留 {String(map["data.trash_retention_days"] ?? 30)} 天；备份包含 SQLite 一致性副本与受控附件，不含排队/运行中作业与任何未来密钥。
            </p>
            <div className="button-row">
              <button type="button" className="btn tiny" disabled={busy} onClick={() => void createBackup()}>
                立即创建备份
              </button>
              <button type="button" className="btn tiny" onClick={() => void refreshBackups()}>
                刷新备份列表
              </button>
              <button type="button" className="btn tiny" onClick={() => onOpenTrash?.()}>
                打开回收站
              </button>
            </div>
            {backupNote ? (
              <p className="inline-status" role="status">
                {backupNote}
              </p>
            ) : null}

            <div className="backup-list-block">
              <h4>已有备份</h4>
              {backups.length === 0 ? (
                <p className="muted small">还没有备份。点击「立即创建备份」生成第一份一致性备份。</p>
              ) : (
                <ul className="backup-list" aria-label="已有备份列表">
                  {backups.map((backup) => (
                    <li key={backup.backupDir}>
                      <div>
                        <strong>{formatDateTime(backup.createdAt)}</strong>
                        <span className="muted small">
                          {" "}
                          · {formatBytes(backup.totalBytes)} · {backup.attachmentCount} 个附件 ·{" "}
                          {backup.noteCount} 条便签
                        </span>
                      </div>
                      <code className="backup-path">{backup.backupDir}</code>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="backup-restore">
              <h4>恢复备份向导</h4>
              <p className="field-hint">
                恢复只接受非活动数据目录（不能覆盖正在使用的目录）；恢复完成后需重启并在下次启动前切换数据目录。
              </p>
              <label className="field-row field-row-stack">
                <span>备份目录</span>
                <input
                  aria-label="备份目录"
                  placeholder="选择或输入备份目录"
                  value={backupDir}
                  onChange={(event) => setBackupDir(event.target.value)}
                />
              </label>
              <label className="field-row field-row-stack">
                <span>恢复目标目录</span>
                <input
                  aria-label="恢复目标目录"
                  placeholder="新的空目录或独立目录"
                  value={restoreTarget}
                  onChange={(event) => setRestoreTarget(event.target.value)}
                />
              </label>
              <div className="button-row">
                <button
                  type="button"
                  className="btn tiny"
                  disabled={busy}
                  onClick={() => void runRestore()}
                >
                  恢复到目标目录
                </button>
              </div>
              {restoreReport ? (
                <p className="inline-status" role="status">
                  恢复自 {restoreReport.restoredFrom}，附件 {restoreReport.attachmentCount} 个，切换前快照：
                  {restoreReport.snapshotDir}
                </p>
              ) : null}
            </div>

            <div className="export-block">
              <h4>导出纯 Markdown</h4>
              <p className="field-hint warn-text">
                导出为明文 Markdown 与相对路径附件；勾选「包含仅本地记录」会把仅本地内容也写出，存在外泄风险。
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
              <label className="check-row">
                <input
                  type="checkbox"
                  aria-label="包含仅本地记录"
                  checked={includeLocalOnly}
                  onChange={(event) => setIncludeLocalOnly(event.target.checked)}
                />
                <span>包含仅本地记录（默认不勾选，开启前请确认明文风险）</span>
              </label>
              <div className="button-row">
                <button type="button" className="btn tiny" disabled={busy} onClick={() => void runExport()}>
                  导出 Markdown
                </button>
              </div>
              {exportNote ? (
                <p className="inline-status" role="status">
                  {exportNote}
                </p>
              ) : null}
            </div>
          </section>

          {/* 5. 外观与快捷键 */}
          <section className="settings-group" aria-label="外观与快捷键">
            <h3>外观与快捷键</h3>
            <fieldset className="appearance-fieldset theme-fieldset">
              <legend>主题（同步作用于首页、快捷浮窗、独立窗、提醒与设置）</legend>
              <div className="theme-grid" role="radiogroup" aria-label="主题">
                {[
                  { value: "starry", label: "星夜奶黄（默认）", swatch: ["#261F43", "#FFE095", "#FFFDF8"] },
                  { value: "pine", label: "松绿", swatch: ["#183D39", "#196555", "#D3EFE0"] },
                  { value: "mist", label: "雾蓝", swatch: ["#293D5B", "#345884", "#D8E9FF"] },
                  { value: "dusk", label: "暮紫（深色）", swatch: ["#26233A", "#FFE095", "#F4EFFC"] },
                ].map((item) => (
                  <label
                    key={item.value}
                    className={`theme-option ${currentTheme === item.value ? "active" : ""}`}
                  >
                    <input
                      type="radio"
                      name="theme"
                      value={item.value}
                      aria-label={item.label}
                      checked={currentTheme === item.value}
                      onChange={() => void updateSetting("window.theme", item.value)}
                    />
                    <span className="theme-swatch" aria-hidden="true">
                      {item.swatch.map((color) => (
                        <i key={color} style={{ background: color }} />
                      ))}
                    </span>
                    <span>{item.label}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <label className="field-row">
              <span>减少动效</span>
              <select
                aria-label="减少动效"
                value={String(map["window.reduce_motion"] ?? "system")}
                onChange={(event) => void updateSetting("window.reduce_motion", event.target.value)}
              >
                <option value="system">跟随系统</option>
                <option value="true">开启（隐藏流光）</option>
                <option value="false">关闭</option>
              </select>
            </label>

            <div className="shortcut-box">
              <h4>快捷唤起状态</h4>
              {shortcut ? (
                <>
                  <p>
                    快捷键：<strong>{shortcut.accelerator}</strong> ·{" "}
                    {shortcut.registered ? "已注册" : "未注册"}
                  </p>
                  {shortcut.error ? (
                    <p className="inline-warn" role="alert">
                      {shortcut.error}
                    </p>
                  ) : null}
                  <p className="field-hint">{shortcut.hint}</p>
                </>
              ) : (
                <p className="muted small">尚未读取快捷键状态；托盘菜单「快捷输入」始终可用。</p>
              )}
            </div>

            <div className="button-row">
              <button type="button" className="btn tiny" onClick={() => void restoreWindows()}>
                恢复所有窗口到主屏
              </button>
            </div>
            <p className="field-hint">
              窗口几何与显示器标识保存在本地 <code>window_states</code> 表；显示器拔出或 DPI
              变化时自动限幅到可用工作区。主题色与便签标签颜色相互独立，切换主题不会改变原有 #工作
              等颜色含义、排序和内容。
            </p>
            <div className="version-block" aria-label="程序版本">
              <h4>程序版本</h4>
              <p className="version-line" title={versionInfo?.display ?? ""}>
                {versionInfo ? versionInfo.display : "正在读取版本…"}
              </p>
              <p className="field-hint">
                版本号规则 0.1.&lt;提交总数&gt;（git rev-list --count HEAD）；应用设置、程序文件属性与发布包文件名同源，脏工作区自动标记开发版。
              </p>
            </div>
          </section>

          <p className="muted small settings-foot">
            {dataPath && <span style={{display:"block",overflowWrap:"anywhere",userSelect:"text"}}>数据目录 · {dataPath}</span>}
            本机数据目录与备份仅依赖操作系统账户权限保护；「仅本地」标签不表示加密。
          </p>
        </div>
      </aside>
    </div>
  );
}

export default SettingsDrawer;
