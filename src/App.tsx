import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { api, events } from "./ipc/client";
import type { SettingEntry } from "./ipc/types";
import { parseJsonSafe } from "./lib/errors";
import { parseColorConfig } from "./lib/colors";
import { resolveLanguage, setLanguage } from "./lib/i18n";
import { isInputHintEnabled } from "./lib/memory";
import { getPlatformCapabilities, isHarmonyOS, nativeMobile } from "./platform/bridge";

const MainDock = lazy(() => import("./windows/MainDock").then((m) => ({ default: m.MainDock })));
const NoteCard = lazy(() => import("./windows/NoteCard").then((m) => ({ default: m.NoteCard })));
const QuickBar = lazy(() => import("./windows/QuickBar").then((m) => ({ default: m.QuickBar })));
const ImageViewer = lazy(() =>
  import("./windows/ImageViewer").then((m) => ({ default: m.ImageViewer })),
);
const ReminderWindow = lazy(() =>
  import("./components/ReminderWindow").then((m) => ({ default: m.ReminderWindow })),
);

type Route =
  | { kind: "main-dock" }
  | { kind: "quick-bar" }
  | { kind: "reminder" }
  | { kind: "image"; attachmentId: string }
  | { kind: "note"; noteId: string; handoffId?: string; initialPinned?: boolean; initialReading?: boolean };

export type ThemePalette = "starry" | "pine" | "porcelain" | "dusk";

export function resolveThemePalette(
  entries: SettingEntry[],
  systemDark: boolean,
  defaultMobilePorcelain = false,
): ThemePalette {
  const stored = readSetting<unknown>(entries, "window.theme", null);
  if (stored === "starry" || stored === "pine" || stored === "porcelain" || stored === "dusk") {
    return stored;
  }
  // 历史“雾蓝 (mist)”主题已由极简纯白“白瓷 (porcelain)”替代，旧配置平滑迁移。
  if (stored === "mist") {
    return "porcelain";
  }
  if (defaultMobilePorcelain) {
    return "porcelain";
  }
  const legacy = readSetting<string>(entries, "window.appearance", "system");
  if (legacy === "dark") return "dusk";
  return legacy === "system" && systemDark ? "dusk" : "porcelain";
}

export function resolveRoute(hash: string): Route {
  const clean = hash.replace(/^#\/?/, "");
  if (clean === "quick-bar") return { kind: "quick-bar" };
  if (clean === "reminder") return { kind: "reminder" };
  if (clean.startsWith("image/")) {
    const attachmentId = decodeURIComponent(clean.slice("image/".length));
    if (attachmentId) return { kind: "image", attachmentId };
  }
  if (clean.startsWith("note/")) {
    const rest = clean.slice("note/".length);
    const [rawId, query] = rest.split("?", 2);
    const noteId = decodeURIComponent(rawId ?? "");
    if (noteId) {
      const params = query ? new URLSearchParams(query) : null;
      const handoffId = params?.get("handoff")?.trim() || undefined;
      const initialPinned = params?.get("pinned") === "1" || params?.get("pinned") === "true";
      const initialReading =
        params?.get("read") === "1" || params?.get("read") === "true" || initialPinned;
      const next: Route = { kind: "note", noteId };
      if (handoffId) next.handoffId = handoffId;
      if (initialPinned) next.initialPinned = true;
      if (initialReading) next.initialReading = true;
      return next;
    }
  }
  return { kind: "main-dock" };
}

function readSetting<T>(entries: SettingEntry[], key: string, fallback: T): T {
  const entry = entries.find((item) => item.key === key);
  if (!entry) return fallback;
  const parsed = parseJsonSafe<unknown>(entry.valueJson, entry.valueJson);
  return (parsed as T) ?? fallback;
}

function useMediaQuery(query: string): boolean {
  const getMatch = () =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(query).matches
      : false;
  const [matches, setMatches] = useState(getMatch);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
    const media = window.matchMedia(query);
    const onChange = () => setMatches(media.matches);
    onChange();
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    }
    media.addListener?.(onChange);
    return () => media.removeListener?.(onChange);
  }, [query]);
  return matches;
}

export default function App() {
  const [route, setRoute] = useState<Route>(() =>
    resolveRoute(typeof window !== "undefined" ? window.location.hash : ""),
  );
  const [settings, setSettings] = useState<SettingEntry[]>([]);
  const lastSettingsSigRef = useRef<string>("");
  const systemDark = useMediaQuery("(prefers-color-scheme: dark)");
  const systemReduceMotion = useMediaQuery("(prefers-reduced-motion: reduce)");

  useEffect(() => {
    const onHashChange = () => setRoute(resolveRoute(window.location.hash));
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  // 屏蔽 WebView2 浏览器默认右键菜单（避免暴露无效的「在新窗口中打开链接」与内部地址「共享 http://tauri.localhost/...」），
  // 仅在可编辑输入控件内保留原生文本编辑右键菜单（复制/粘贴/剪切/全选）。
  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        target.closest('input, textarea, [contenteditable="true"], [contenteditable=""]')
      ) {
        return;
      }
      event.preventDefault();
    };
    window.addEventListener("contextmenu", onContextMenu);
    return () => window.removeEventListener("contextmenu", onContextMenu);
  }, []);

  useEffect(() => {
    let alive = true;
    const refreshSettings = async () => {
      try {
        const entries = await api.getSettings();
        if (!alive) return;
        const sig = JSON.stringify(entries);
        if (sig === lastSettingsSigRef.current) return;
        lastSettingsSigRef.current = sig;
        setSettings(entries);
      } catch {
        // 非 Tauri 环境或读取失败时保持默认（纯本地）
      }
    };
    void refreshSettings();
    // 模式/外观升级不一定触发 policy:changed，窗口重新获得焦点或恢复可见时核对设置，保证全窗口即时生效。
    const onFocus = () => void refreshSettings();
    const onVisibility = () => {
      if (document.visibilityState === "visible") void refreshSettings();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    let unlisten: (() => void) | null = null;
    void (async () => {
      try {
        const off = await events.onPolicyChanged(() => {
          void refreshSettings();
        });
        if (alive) unlisten = off;
        else off();
      } catch {
        // 事件总线不可用时忽略
      }
    })();
    return () => {
      alive = false;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      unlisten?.();
    };
  }, []);

  const isMobileShell = getPlatformCapabilities().platform === "harmonyos-mobile";
  const language = resolveLanguage(readSetting<unknown>(settings, "app.language", "zh-CN"));
  // 在任何子组件渲染前同步当前语言，确保多窗口（主面板/快捷栏/提醒窗/原图窗）共用同一语言。
  setLanguage(language);
  const palette = resolveThemePalette(settings, systemDark, isMobileShell);
  const effectiveTheme = palette === "dusk" ? "dark" : "light";

  const reduceMotionSetting = readSetting<string | boolean>(
    settings,
    "window.reduce_motion",
    "system",
  );
  const reduceMotion =
    reduceMotionSetting === true || reduceMotionSetting === "true"
      ? true
      : reduceMotionSetting === false || reduceMotionSetting === "false"
        ? false
        : systemReduceMotion;
  const reminderSoundSetting = readSetting<unknown>(settings, "reminders.sound_enabled", true);
  const reminderSoundEnabled = !(
    reminderSoundSetting === false ||
    reminderSoundSetting === "false" ||
    reminderSoundSetting === 0
  );
  const completionSoundSetting = readSetting<unknown>(
    settings,
    "reminders.complete_sound_enabled",
    true,
  );
  const completionSoundEnabled = !(
    completionSoundSetting === false ||
    completionSoundSetting === "false" ||
    completionSoundSetting === 0
  );
  const urgentNagSetting = readSetting<unknown>(
    settings,
    "reminders.urgent_nag_enabled",
    true,
  );
  const urgentNagEnabled = !(
    urgentNagSetting === false ||
    urgentNagSetting === "false" ||
    urgentNagSetting === 0
  );

  const colorConfig = useMemo(() => parseColorConfig(settings), [settings]);
  const memoryInputHintEnabled = useMemo(() => isInputHintEnabled(settings), [settings]);
  const expandedKeepTintRaw = readSetting<unknown>(settings, "notes.expanded_keep_tint", false);
  const expandedKeepTint =
    expandedKeepTintRaw === true || expandedKeepTintRaw === "true" || expandedKeepTintRaw === 1;

  useEffect(() => {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    root.dataset.theme = effectiveTheme;
    root.dataset.palette = palette;
    root.dataset.reduceMotion = reduceMotion ? "true" : "false";
    root.dataset.platform = getPlatformCapabilities().platform;
    root.lang = language;
  }, [effectiveTheme, palette, reduceMotion, language]);

  // 鸿蒙折叠屏内外屏尺寸、折叠状态与系统安全区（状态栏/手势条）实时同步至 CSS 变量。
  useEffect(() => {
    if (!isHarmonyOS() || typeof document === "undefined") return undefined;
    let alive = true;
    let unlisten: (() => void) | null = null;
    void nativeMobile
      .onViewportChanged((vp) => {
        if (!alive || !vp) return;
        const root = document.documentElement;
        root.dataset.ohosFold = vp.foldStatus || "none";
        if (typeof vp.safeTopVp === "number" && Number.isFinite(vp.safeTopVp)) {
          root.style.setProperty("--ohos-safe-top", `${Math.max(0, vp.safeTopVp)}px`);
        }
        if (typeof vp.safeBottomVp === "number" && Number.isFinite(vp.safeBottomVp)) {
          root.style.setProperty("--ohos-safe-bottom", `${Math.max(0, vp.safeBottomVp)}px`);
        }
      })
      .then((off) => {
        if (alive) unlisten = off;
        else off();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  if (route.kind === "quick-bar") {
    return (
      <div className="app-shell quickbar-shell">
        <Suspense fallback={null}>
          <QuickBar
            reduceMotion={reduceMotion}
            colorConfig={colorConfig}
            inputHintEnabled={memoryInputHintEnabled}
          />
        </Suspense>
      </div>
    );
  }

  if (route.kind === "reminder") {
    return (
      <div className="app-shell reminder-shell">
        <Suspense fallback={null}>
          <ReminderWindow
            soundEnabled={reminderSoundEnabled}
            completionSoundEnabled={completionSoundEnabled}
            urgentNagEnabled={urgentNagEnabled}
            reduceMotion={reduceMotion}
          />
        </Suspense>
      </div>
    );
  }

  if (route.kind === "image") {
    return (
      <div className="app-shell image-viewer-shell">
        <Suspense fallback={null}>
          <ImageViewer attachmentId={route.attachmentId} />
        </Suspense>
      </div>
    );
  }

  if (route.kind === "note") {
    return (
      <div className="app-shell note-shell">
        <Suspense fallback={null}>
          <NoteCard
            key={route.noteId}
            noteId={route.noteId}
            initialHandoffId={route.handoffId}
            initialPinned={route.initialPinned}
            initialReading={route.initialReading}
            expandedKeepTint={expandedKeepTint}
            standalone
            reduceMotion={reduceMotion}
            colorConfig={colorConfig}
            windowLabel={`note-win-${route.noteId}`}
          />
        </Suspense>
      </div>
    );
  }

  return (
    <div className="app-shell dock-shell">
      <Suspense fallback={null}>
        <MainDock
          reduceMotion={reduceMotion}
          completionSoundEnabled={completionSoundEnabled}
          inputHintEnabled={memoryInputHintEnabled}
          onSettingsChanged={(entries) => {
            lastSettingsSigRef.current = JSON.stringify(entries);
            setSettings(entries);
          }}
        />
      </Suspense>
    </div>
  );
}
