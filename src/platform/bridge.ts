/**
 * StellaJot 跨平台桥接层（Windows Tauri 2 / HarmonyOS NEXT ArkWeb / Web 测试态统一入口）。
 *
 * 设计要点（对齐 docs/StellaJot-harmonyos-migration-design.md §3.3 & §5）：
 * 1. 收敛全仓全部 `@tauri-apps/*` 依赖，使业务组件与窗口页面与宿主完全解耦。
 * 2. 鸿蒙 ArkWeb 通道实现双向握手（`bridge:ready` ↔ `bridge:ack`）+ 唯一递增 `requestId`
 *    异步响应匹配，彻底杜绝首屏丢包与并发乱序串响应。
 * 3. 提供 `PlatformCapabilities` 能力探测与 `__media` 零 Base64 二进制图片/音频流解析。
 * 4. 鸿蒙专属移动端原生能力（拍照/扫文档/语音转写/实况窗/隐私窗/卡片刷新）独立通过
 *    `nativeMobile` 门面调用，不影响 Windows 端 171 条 IPC 契约严格一致门禁。
 */

import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { DomainEventName } from "../ipc/types";
import { t } from "../lib/i18n";

export type PlatformKind = "windows" | "harmonyos-pc" | "harmonyos-mobile" | "web";

export interface PlatformCapabilities {
  platform: PlatformKind;
  supportsEdgeDock: boolean;
  supportsGlobalHotkey: boolean;
  supportsMultiWindow: boolean;
  supportsInAppUpdater: boolean;
  supportsAutostart: boolean;
  supportsMcp: boolean;
  supportsScreenCapture: boolean;
  supportsCameraCapture: boolean;
  supportsVoiceInput: boolean;
  supportsWidgets: boolean;
  supportsLiveWindow: boolean;
  supportsXiaoyiIntents: boolean;
  supportsPrivacyWindow: boolean;
}

export interface OhosCapturedPhoto {
  fileName: string;
  base64Data: string;
  mimeType: string;
  sandboxUri?: string;
}

export interface OhosVoiceTranscriptEvent {
  text: string;
  isFinal: boolean;
  durationMs: number;
}

export interface OhosVoiceStopResult {
  transcript: string;
  durationMs: number;
  audioBase64?: string | null;
  audioFilePath?: string | null;
  fileName?: string | null;
  mimeType?: string | null;
  offlineEngineUsed: boolean;
}

export interface OhosLiveWindowPayload {
  id: string;
  kind: "voice_recording" | "reminder_upcoming";
  title: string;
  subtitle?: string;
  startedAtMs?: number;
  isPrivate?: boolean;
}

export interface OhosViewportEvent {
  foldStatus: "folded" | "expanded" | "half_folded" | "none" | "unknown";
  isFoldable: boolean;
  widthVp: number;
  heightVp: number;
  safeTopVp?: number;
  safeBottomVp?: number;
}

export interface OhosHostProxy {
  platform?: "harmonyos-mobile" | "harmonyos-pc";
  /** ArkWeb registerJavaScriptProxy 仅暴露方法列表，通过方法读取真实平台与媒体来源。 */
  getPlatform?: () => "harmonyos-mobile" | "harmonyos-pc";
  getMediaOrigin?: () => string;
  /** ArkTS 侧通过 registerJavaScriptProxy / WebMessagePort 暴露的请求投递口。 */
  postRequest: (payloadJson: string) => void;
  /** 可选：宿主直传能力覆盖。 */
  capabilities?: Partial<PlatformCapabilities>;
  /** 可选：WebSchemeHandler 虚拟来源（默认 https://stellajot.local）。 */
  mediaOrigin?: string;
  /** 可选：是否跳过握手直接派发（单测/同步桩使用）。 */
  immediateReady?: boolean;
}

interface OhosBridgeRequestEnvelope {
  type: "bridge:ready" | "rpc:request";
  requestId?: number;
  cmd?: string;
  args?: Record<string, unknown>;
}

interface OhosBridgeResponseEnvelope {
  type: "bridge:ack" | "rpc:response" | "event";
  requestId?: number;
  ok?: boolean;
  data?: unknown;
  error?: unknown;
  name?: string;
  payload?: unknown;
}

declare global {
  interface Window {
    __STELLAJOT_OHOS__?: OhosHostProxy;
    __STELLAJOT_OHOS_CALLBACK__?: (messageOrJson: string | OhosBridgeResponseEnvelope) => void;
    __STELLAJOT_PLATFORM_OVERRIDE__?: PlatformKind;
  }
}

export const WINDOWS_CAPABILITIES: PlatformCapabilities = {
  platform: "windows",
  supportsEdgeDock: true,
  supportsGlobalHotkey: true,
  supportsMultiWindow: true,
  supportsInAppUpdater: true,
  supportsAutostart: true,
  supportsMcp: true,
  supportsScreenCapture: true,
  supportsCameraCapture: false,
  supportsVoiceInput: true,
  supportsWidgets: false,
  supportsLiveWindow: false,
  supportsXiaoyiIntents: false,
  supportsPrivacyWindow: false,
};

export const HARMONYOS_MOBILE_CAPABILITIES: PlatformCapabilities = {
  platform: "harmonyos-mobile",
  supportsEdgeDock: false,
  supportsGlobalHotkey: false,
  supportsMultiWindow: false,
  supportsInAppUpdater: false,
  supportsAutostart: false,
  supportsMcp: false,
  supportsScreenCapture: false,
  supportsCameraCapture: true,
  supportsVoiceInput: true,
  supportsWidgets: true,
  supportsLiveWindow: true,
  supportsXiaoyiIntents: true,
  supportsPrivacyWindow: true,
};

export const HARMONYOS_PC_CAPABILITIES: PlatformCapabilities = {
  platform: "harmonyos-pc",
  supportsEdgeDock: false,
  supportsGlobalHotkey: true,
  supportsMultiWindow: true,
  supportsInAppUpdater: false,
  supportsAutostart: false,
  supportsMcp: true,
  supportsScreenCapture: true,
  supportsCameraCapture: true,
  supportsVoiceInput: true,
  supportsWidgets: true,
  supportsLiveWindow: true,
  supportsXiaoyiIntents: true,
  supportsPrivacyWindow: true,
};

export const WEB_CAPABILITIES: PlatformCapabilities = {
  ...WINDOWS_CAPABILITIES,
  platform: "web",
};

function hasTauriInternals(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function detectPreviewQueryPlatform(): PlatformKind | null {
  if (typeof window === "undefined") return null;
  if (window.__STELLAJOT_PLATFORM_OVERRIDE__) {
    return window.__STELLAJOT_PLATFORM_OVERRIDE__;
  }
  try {
    const params = new URLSearchParams(window.location.search);
    const mode = params.get("platform");
    if (mode === "harmonyos-mobile" || mode === "harmonyos-pc" || mode === "windows") {
      return mode;
    }
  } catch {
    // ignore malformed location
  }
  return null;
}

export function getPlatformCapabilities(): PlatformCapabilities {
  if (typeof window !== "undefined" && window.__STELLAJOT_OHOS__) {
    const host = window.__STELLAJOT_OHOS__;
    let rawPlatform: string | undefined = host.platform;
    if (!rawPlatform && typeof host.getPlatform === "function") {
      try {
        rawPlatform = host.getPlatform();
      } catch {
        rawPlatform = undefined;
      }
    }
    const resolvedPlatform: "harmonyos-mobile" | "harmonyos-pc" =
      rawPlatform === "harmonyos-pc" ? "harmonyos-pc" : "harmonyos-mobile";
    const base =
      resolvedPlatform === "harmonyos-pc"
        ? HARMONYOS_PC_CAPABILITIES
        : HARMONYOS_MOBILE_CAPABILITIES;
    return { ...base, ...(host.capabilities ?? {}), platform: resolvedPlatform };
  }
  const preview = detectPreviewQueryPlatform();
  if (preview === "harmonyos-mobile") return { ...HARMONYOS_MOBILE_CAPABILITIES };
  if (preview === "harmonyos-pc") return { ...HARMONYOS_PC_CAPABILITIES };
  if (preview === "windows" || hasTauriInternals()) return { ...WINDOWS_CAPABILITIES };
  return { ...WEB_CAPABILITIES };
}

export function isHarmonyOS(): boolean {
  const kind = getPlatformCapabilities().platform;
  return kind === "harmonyos-mobile" || kind === "harmonyos-pc";
}

// ---------------------------------------------------------------- HarmonyOS ArkWeb 双向握手异步桥

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

type EventCallback<T = unknown> = (payload: T) => void;

const RPC_TIMEOUT_MS = 30_000;

export class OhosArkWebTransport {
  private nextRequestId = 1;
  private ready = false;
  private handshakeSent = false;
  private queued: OhosBridgeRequestEnvelope[] = [];
  private pending = new Map<number, PendingRpc>();
  private listeners = new Map<string, Set<EventCallback>>();
  private boundHost: OhosHostProxy | null = null;

  private ensureAttached(): OhosHostProxy {
    const host = typeof window !== "undefined" ? window.__STELLAJOT_OHOS__ : undefined;
    if (!host) {
      throw {
        code: "INTERNAL_ERROR",
        message: t("未检测到鸿蒙 ArkWeb 宿主桥接对象", "HarmonyOS ArkWeb host bridge not detected"),
        currentVersion: null,
        details: null,
      };
    }
    if (this.boundHost !== host) {
      this.boundHost = host;
      this.ready = Boolean(host.immediateReady);
      this.handshakeSent = false;
      window.__STELLAJOT_OHOS_CALLBACK__ = (raw) => this.handleIncoming(raw);
    }
    if (!this.ready && !this.handshakeSent) {
      this.handshakeSent = true;
      host.postRequest(JSON.stringify({ type: "bridge:ready" } satisfies OhosBridgeRequestEnvelope));
    }
    return host;
  }

  invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    const host = this.ensureAttached();
    const requestId = this.nextRequestId++;
    const envelope: OhosBridgeRequestEnvelope = {
      type: "rpc:request",
      requestId,
      cmd,
      args: args ?? {},
    };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject({
          code: "INTERNAL_ERROR",
          message: t(`鸿蒙桥接调用超时（${cmd}）`, `HarmonyOS bridge call timed out (${cmd})`),
          currentVersion: null,
          details: { requestId, cmd },
        });
      }, RPC_TIMEOUT_MS);

      this.pending.set(requestId, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });

      if (this.ready) {
        host.postRequest(JSON.stringify(envelope));
      } else {
        this.queued.push(envelope);
      }
    });
  }

  subscribe<T>(eventName: string, handler: EventCallback<T>): Promise<UnlistenFn> {
    this.ensureAttached();
    let bucket = this.listeners.get(eventName);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(eventName, bucket);
    }
    const wrapped = handler as EventCallback;
    bucket.add(wrapped);
    return Promise.resolve(() => {
      const current = this.listeners.get(eventName);
      current?.delete(wrapped);
      if (current && current.size === 0) {
        this.listeners.delete(eventName);
      }
    });
  }

  handleIncoming(raw: string | OhosBridgeResponseEnvelope): void {
    let msg: OhosBridgeResponseEnvelope;
    if (typeof raw === "string") {
      try {
        msg = JSON.parse(raw) as OhosBridgeResponseEnvelope;
      } catch {
        return;
      }
    } else {
      msg = raw;
    }

    if (msg.type === "bridge:ack") {
      this.ready = true;
      const host = this.boundHost;
      if (host && this.queued.length > 0) {
        const toFlush = this.queued.splice(0, this.queued.length);
        for (const req of toFlush) {
          host.postRequest(JSON.stringify(req));
        }
      }
      return;
    }

    if (msg.type === "rpc:response" && typeof msg.requestId === "number") {
      const entry = this.pending.get(msg.requestId);
      if (!entry) return;
      this.pending.delete(msg.requestId);
      clearTimeout(entry.timer);
      if (msg.ok) {
        entry.resolve(msg.data);
      } else {
        entry.reject(
          msg.error ?? {
            code: "INTERNAL_ERROR",
            message: t("鸿蒙桥接返回失败", "HarmonyOS bridge returned a failure"),
            currentVersion: null,
            details: null,
          },
        );
      }
      return;
    }

    if (msg.type === "event" && typeof msg.name === "string") {
      const bucket = this.listeners.get(msg.name);
      if (!bucket) return;
      for (const cb of Array.from(bucket)) {
        try {
          cb(msg.payload);
        } catch {
          // 单个监听异常不影响同事件其余订阅者
        }
      }
    }
  }

  resetForTests(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
    }
    this.pending.clear();
    this.queued = [];
    this.listeners.clear();
    this.ready = false;
    this.handshakeSent = false;
    this.boundHost = null;
    this.nextRequestId = 1;
  }
}

export const ohosTransport = new OhosArkWebTransport();

// ---------------------------------------------------------------- 统一平台桥接门面

export async function invokePlatform<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  if (typeof window !== "undefined" && window.__STELLAJOT_OHOS__) {
    return ohosTransport.invoke<T>(command, args);
  }
  return tauriInvoke<T>(command, args);
}

export function subscribePlatformEvent<T>(
  event: DomainEventName | string,
  handler: (payload: T) => void,
): Promise<UnlistenFn> {
  if (typeof window !== "undefined" && window.__STELLAJOT_OHOS__) {
    return ohosTransport.subscribe<T>(event, handler);
  }
  return tauriListen<T>(event, (e) => handler(e.payload));
}

/**
 * 关闭当前独立窗口或移动端覆盖层（替换直接调用 `@tauri-apps/api/window`）。
 */
export async function closeCurrentSurface(): Promise<void> {
  if (typeof window !== "undefined" && window.__STELLAJOT_OHOS__) {
    try {
      await ohosTransport.invoke<void>("close_surface");
      return;
    } catch {
      window.close();
      return;
    }
  }
  try {
    await getCurrentWindow().destroy();
  } catch {
    window.close();
  }
}

/**
 * 订阅独立窗口关闭拦截事件（仅在 Tauri 独立窗口中激活；鸿蒙移动端覆盖层由组件状态管理）。
 */
export function onSurfaceCloseRequested(
  handler: () => void,
): Promise<UnlistenFn> {
  if (!hasTauriInternals()) {
    return Promise.resolve(() => {});
  }
  return getCurrentWindow().onCloseRequested((event) => {
    event.preventDefault();
    handler();
  });
}

/**
 * 鸿蒙 ArkWeb 零 Base64 二进制媒体流 URL（由 ArkTS WebSchemeHandler 拦截 `https://stellajot.local/__media/...`）。
 * 非鸿蒙环境返回 `null`，沿用既有 `dataUrl` 预览通道。
 */
export function resolveOhosMediaUrl(
  scope: "normal" | "vault",
  attachmentId: string,
  options?: { preferOriginal?: boolean; sessionToken?: string | null },
): string | null {
  if (typeof window === "undefined" || !window.__STELLAJOT_OHOS__) {
    return null;
  }
  let rawOrigin = window.__STELLAJOT_OHOS__.mediaOrigin;
  if (!rawOrigin && typeof window.__STELLAJOT_OHOS__.getMediaOrigin === "function") {
    try {
      rawOrigin = window.__STELLAJOT_OHOS__.getMediaOrigin();
    } catch {
      rawOrigin = undefined;
    }
  }
  const origin = (rawOrigin ?? "https://stellajot.local").replace(/\/+$/, "");
  const query = new URLSearchParams();
  query.set("orig", options?.preferOriginal ? "1" : "0");
  if (options?.sessionToken) {
    query.set("token", options.sessionToken);
  }
  return `${origin}/__media/${scope}/${encodeURIComponent(attachmentId)}?${query.toString()}`;
}

/**
 * 鸿蒙原生移动端能力门面（拍照/文档扫描/离线语音转写/实况窗/防截屏隐私窗/万能卡片刷新）。
 * 独立于 `src/ipc/client.ts` 的 171 条桌面 IPC 契约，避免破坏 Windows 门禁一致性。
 */
export const nativeMobile = {
  capturePhoto: (options?: { isPrivate?: boolean }) =>
    invokePlatform<OhosCapturedPhoto | null>("capture_photo", {
      isPrivate: Boolean(options?.isPrivate),
    }),
  scanDocument: (options?: { isPrivate?: boolean }) =>
    invokePlatform<OhosCapturedPhoto | null>("scan_document", {
      isPrivate: Boolean(options?.isPrivate),
    }),
  voiceStart: (options?: { isPrivate?: boolean; keepAudio?: boolean; longMode?: boolean }) =>
    invokePlatform<{ started: boolean; offlineEngine: boolean }>("voice_start", {
      isPrivate: Boolean(options?.isPrivate),
      keepAudio: options?.keepAudio ?? true,
      longMode: Boolean(options?.longMode),
    }),
  voicePause: () => invokePlatform<{ paused: boolean; durationMs: number }>("voice_pause"),
  voiceResume: () => invokePlatform<{ paused: boolean; durationMs: number }>("voice_resume"),
  voiceCancel: () => invokePlatform<boolean>("voice_cancel"),
  voiceStop: () => invokePlatform<OhosVoiceStopResult>("voice_stop"),
  setAttachmentAudioMeta: (
    attachmentId: string,
    durationMs: number | null,
    transcriptRaw: string | null,
  ) =>
    invokePlatform<unknown>("set_attachment_audio_meta", {
      attachmentId,
      durationMs,
      transcriptRaw,
    }),
  voicePlay: (attachmentId: string, isPrivate = false) =>
    invokePlatform<void>("voice_play", { attachmentId, isPrivate }),
  widgetSyncAll: () => invokePlatform<void>("widget_sync_all"),
  setPrivacyMode: (enabled: boolean) =>
    invokePlatform<void>("set_privacy_mode", { enabled }),
  setBackIntercept: (active: boolean) =>
    invokePlatform<void>("set_back_intercept", { active }),
  liveWindowStart: (payload: OhosLiveWindowPayload) =>
    invokePlatform<void>("live_window_start", { payload }),
  liveWindowUpdate: (payload: OhosLiveWindowPayload) =>
    invokePlatform<void>("live_window_update", { payload }),
  liveWindowStop: (id: string) => invokePlatform<void>("live_window_stop", { id }),
  onVoiceTranscript: (handler: (event: OhosVoiceTranscriptEvent) => void) =>
    subscribePlatformEvent<OhosVoiceTranscriptEvent>("voice:transcript", handler),
  onViewportChanged: (handler: (event: OhosViewportEvent) => void) =>
    subscribePlatformEvent<OhosViewportEvent>("ohos:viewport-changed", handler),
  onBackPress: (handler: () => void) =>
    subscribePlatformEvent<unknown>("ohos:back-press", () => handler()),
  onLaunchAction: (handler: (payload: { action: string; targetId?: string }) => void) =>
    subscribePlatformEvent<{ action: string; targetId?: string }>("ohos:launch-action", handler),
};
