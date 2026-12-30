/**
 * ArkWebBridge · 离线 WebSchemeHandler + 双向握手 + requestId 异步 RPC 路由 + 零 Base64 二进制流通道。
 */

import { webview } from '@kit.ArkWeb';
import { fileIo as fs } from '@kit.CoreFileKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import type common from '@ohos.app.ability.common';
import type { Want } from '@kit.AbilityKit';
import { coreBridgeService, EmptyCoreArgs, type CoreDomainEvent } from '../services/CoreBridgeService';
import { ocrService } from '../services/OcrService';
import { cameraScanService } from '../services/CameraScanService';
import { voiceService } from '../services/VoiceService';
import { reminderService } from '../services/ReminderService';
import { liveWindowService, type LiveWindowInput } from '../services/LiveWindowService';
import { backupService } from '../services/BackupService';
import { widgetSyncService } from '../services/WidgetSyncService';

const LOG_DOMAIN = 0x534A;
const LOG_TAG = 'StellaJotBridge';
export const VIRTUAL_ORIGIN = 'https://stellajot.local';

export interface ArkWebBridgeCallbacks {
  onPrivacyModeChange: (enabled: boolean) => void;
  onCloseSurface: () => void;
  onBackInterceptChange: (active: boolean) => void;
}

interface BridgeEnvelope {
  type: 'bridge:ready' | 'rpc:request';
  requestId?: number;
  cmd?: string;
  args?: Record<string, Object>;
}

interface HostProxyExport {
  platform: 'harmonyos-mobile' | 'harmonyos-pc';
  mediaOrigin: string;
  postRequest: (payloadJson: string) => void;
}

interface BridgeEventPacket {
  type: string;
  name: string;
  payload: Object | null;
}

interface BridgeAckPacket {
  type: string;
}

interface BridgeRpcResponsePacket {
  type: string;
  requestId: number;
  ok: boolean;
  data: Object | null;
  error: Object | null;
}

interface BridgeErrorShape {
  code: string;
  message: string;
  currentVersion: number | null;
  details: Object | null;
}

interface AppVersionPayload {
  version: string;
  baseVersion: string;
  commit: string;
  commitCount: number;
  dirty: boolean;
  display: string;
}

interface AutostartFallbackPayload {
  supported: boolean;
  enabled: boolean;
  detail: string;
}

interface LegacyCredFallbackPayload {
  present: boolean;
  provider: string | null;
  detail: string;
}

interface UpdaterFallbackPayload {
  state: string;
  currentVersion: string;
  detail: string;
}

interface ShortcutFallbackPayload {
  registered: boolean;
  accelerator: string;
  conflict: boolean;
  detail: string;
}

interface AddAttachmentArgs {
  operationId: string;
  owner: Object;
  sourcePath: string;
}

interface SetSettingArgs {
  operationId: string;
  key: string;
  valueJson: string;
}

interface VoiceStatusFallbackPayload {
  supported: boolean;
  packInstalled: boolean;
  runtimeAvailable: boolean;
  modelId: string;
  packDir: string | null;
  recording: boolean;
  paused: boolean;
  mode: string | null;
  isPrivate: boolean;
  durationMs: number;
  maxDurationMs: number;
  inputSource: string;
  message: string | null;
}

interface OfflinePackPayload {
  id: string;
  name: string;
  summary: string;
  installed: boolean;
  enabled: boolean;
  source: string;
  installDir: string | null;
  approxMb: number;
  downloadable: boolean;
  removable: boolean;
  statusText: string;
}

interface SettingRowShape {
  key: string;
  valueJson: string;
}

const DRAFT_MUTATORS = new Set<string>([
  'save_draft',
  'delete_draft',
  'commit_draft_to_note',
  'commit_draft_to_note_update',
]);

const REMINDER_AND_WIDGET_MUTATORS = new Set<string>([
  'create_note',
  'update_note',
  'delete_note',
  'create_item',
  'update_item',
  'complete_item',
  'defer_item',
  'delete_item',
  'snooze_reminder',
  'skip_recurring_occurrence',
  'stop_recurring_series',
  'delete_recurring_item',
  'restore_from_trash',
  'undo_batch',
]);

export class ArkWebBridge {
  private controller: webview.WebviewController;
  private context: common.UIAbilityContext;
  private platformTag: 'harmonyos-mobile' | 'harmonyos-pc';
  private schemeHandler: webview.WebSchemeHandler = new webview.WebSchemeHandler();
  private unsubscribeCore: (() => void) | null = null;
  private onPrivacyModeChange: (enabled: boolean) => void;
  private onCloseSurface: () => void;
  private onBackInterceptChange: (active: boolean) => void;

  constructor(
    controller: webview.WebviewController,
    context: common.UIAbilityContext,
    platformTag: 'harmonyos-mobile' | 'harmonyos-pc',
    callbacks: ArkWebBridgeCallbacks,
  ) {
    this.controller = controller;
    this.context = context;
    this.platformTag = platformTag;
    this.onPrivacyModeChange = callbacks.onPrivacyModeChange;
    this.onCloseSurface = callbacks.onCloseSurface;
    this.onBackInterceptChange = callbacks.onBackInterceptChange;
  }

  attachSchemeHandler(): void {
    this.schemeHandler.onRequestStart((request: webview.WebSchemeHandlerRequest, handler: webview.WebResourceHandler): boolean => {
      const url = request.getRequestUrl();
      if (!url.startsWith(VIRTUAL_ORIGIN)) {
        return false;
      }
      const relative = url.slice(VIRTUAL_ORIGIN.length);
      if (relative.startsWith('/__media/')) {
        return this.serveMediaStream(relative, handler);
      }
      return this.serveRawfileAsset(relative, handler);
    });
    this.controller.setWebSchemeHandler('https', this.schemeHandler);
  }

  registerHostProxy(): void {
    const proxyObj: HostProxyExport = {
      platform: this.platformTag,
      mediaOrigin: VIRTUAL_ORIGIN,
      postRequest: (payloadJson: string) => {
        void this.handleIncoming(payloadJson);
      },
    };
    this.controller.registerJavaScriptProxy(proxyObj, '__STELLAJOT_OHOS__', ['postRequest']);
    this.unsubscribeCore = coreBridgeService.subscribe((event: CoreDomainEvent) => {
      this.pushEventToWeb(event.name, event.payload);
      if (event.name === 'ocr:queued') {
        void ocrService.runQueuedJobs(4);
      }
    });
  }

  pushEventToWeb(name: string, payload: Object | null): void {
    const packetObj: BridgeEventPacket = { type: 'event', name, payload };
    const packet = JSON.stringify(packetObj);
    const script = `window.__STELLAJOT_OHOS_CALLBACK__ && window.__STELLAJOT_OHOS_CALLBACK__(${JSON.stringify(packet)});`;
    try {
      this.controller.runJavaScript(script);
    } catch {
      // WebView 销毁期间忽略投递
    }
  }

  dispose(): void {
    if (this.unsubscribeCore) {
      this.unsubscribeCore();
      this.unsubscribeCore = null;
    }
    try {
      this.controller.deleteJavaScriptRegister('__STELLAJOT_OHOS__');
    } catch {
      // ignore if already detached
    }
  }

  private async handleIncoming(payloadJson: string): Promise<void> {
    let envelope: BridgeEnvelope;
    try {
      envelope = JSON.parse(payloadJson) as BridgeEnvelope;
    } catch {
      return;
    }

    if (envelope.type === 'bridge:ready') {
      const ackObj: BridgeAckPacket = { type: 'bridge:ack' };
      const ack = JSON.stringify(ackObj);
      this.controller.runJavaScript(
        `window.__STELLAJOT_OHOS_CALLBACK__ && window.__STELLAJOT_OHOS_CALLBACK__(${JSON.stringify(ack)});`,
      );
      return;
    }

    if (envelope.type !== 'rpc:request' || typeof envelope.requestId !== 'number' || !envelope.cmd) {
      return;
    }
    const requestId = envelope.requestId;
    const cmd = envelope.cmd;
    const args: Record<string, Object> = envelope.args ?? {};

    try {
      const data = await this.routeCommand(cmd, args);
      this.sendRpcResponse(requestId, true, data, null);
      if (DRAFT_MUTATORS.has(cmd)) {
        this.pushEventToWeb('draft:changed', null);
      }
      if (REMINDER_AND_WIDGET_MUTATORS.has(cmd)) {
        void reminderService.syncUpcomingReminders();
        void widgetSyncService.syncAllWidgets(this.context);
      }
    } catch (err) {
      const errorObj = normalizeBridgeError(err as Object);
      this.sendRpcResponse(requestId, false, null, errorObj);
    }
  }

  private async routeCommand(cmd: string, args: Record<string, Object>): Promise<Object | null> {
    switch (cmd) {
      case 'capture_photo':
        return (await cameraScanService.capturePhoto(this.context, Boolean(args['isPrivate']))) as Object | null;
      case 'voice_start':
        return (await voiceService.start(this.context, {
          isPrivate: Boolean(args['isPrivate']),
          keepAudio: args['keepAudio'] !== false,
          longMode: Boolean(args['longMode']),
        })) as Object;
      case 'voice_stop':
        return (await voiceService.stop()) as Object;
      case 'voice_pause':
      case 'voice_pause_recording':
        return voiceService.pause() as Object;
      case 'voice_resume':
      case 'voice_resume_recording':
        return voiceService.resume() as Object;
      case 'voice_cancel':
      case 'voice_cancel_recording':
        await voiceService.cancel();
        return true as Object;
      case 'voice_import_audio_file': {
        const pickedPath = await backupService.pickAudioForImport(this.context);
        if (!pickedPath) {
          return null;
        }
        try {
          const addArgs: AddAttachmentArgs = {
            operationId: String(args['operationId'] ?? `ohos_audio_${Date.now()}`),
            owner: (args['owner'] ?? new EmptyCoreArgs()) as Object,
            sourcePath: pickedPath,
          };
          return await coreBridgeService.invoke<Object | null>('add_attachment', addArgs);
        } finally {
          try {
            fs.unlinkSync(pickedPath);
          } catch {
            // ignore temp cleanup
          }
        }
      }
      case 'packs_get_status':
        return (await this.buildHarmonyPacksStatus()) as Object;
      case 'packs_set_enabled': {
        const packId = String(args['packId'] ?? '');
        const enabled = Boolean(args['enabled']);
        const key = packId === 'ocr' ? 'ocr.auto_enabled' : packId === 'voice' ? 'voice.enabled' : '';
        if (key) {
          const setArgs: SetSettingArgs = {
            operationId: `ohos_pack_${Date.now()}`,
            key,
            valueJson: enabled ? 'true' : 'false',
          };
          await coreBridgeService.invoke<Object | null>('set_setting', setArgs);
        }
        const all = await this.buildHarmonyPacksStatus();
        const found = all.find((p: OfflinePackPayload) => p.id === packId);
        return (found ?? all[0]) as Object;
      }
      case 'play_completion_sound':
        return true as Object;
      case 'open_external_url': {
        const rawUrl = String(args['url'] ?? '').trim();
        if (!/^https?:\/\//i.test(rawUrl)) {
          return false as Object;
        }
        const want: Want = {
          action: 'ohos.want.action.viewData',
          entities: ['entity.system.browsable'],
          uri: rawUrl,
        };
        await this.context.startAbility(want);
        return true as Object;
      }
      case 'set_back_intercept':
        this.onBackInterceptChange(Boolean(args['active']));
        return null;
      case 'widget_sync_all':
        await widgetSyncService.syncAllWidgets(this.context);
        return null;
      case 'set_privacy_mode':
        this.onPrivacyModeChange(Boolean(args['enabled']));
        return null;
      case 'close_surface':
        this.onCloseSurface();
        return null;
      case 'live_window_start':
        await liveWindowService.start(args['payload'] as LiveWindowInput);
        return null;
      case 'live_window_update':
        await liveWindowService.update(args['payload'] as LiveWindowInput);
        return null;
      case 'live_window_stop':
        await liveWindowService.stop(String(args['id'] ?? ''));
        return null;
      case 'run_ocr_jobs':
        return (await ocrService.runQueuedJobs(Number(args['maxJobs'] ?? 8))) as Object;
      case 'ocr_scratch':
        return (await ocrService.recognizeBase64Scratch(String(args['base64Data'] ?? ''))) as Object;
      case 'ocr_health':
        return ocrService.getHealth();
      case 'ocr_unload':
        return true as Object;
      case 'pick_backup_path':
        return (await backupService.pickZipForImport(this.context)) as Object | null;
      case 'get_app_version': {
        const ver: AppVersionPayload = {
          version: '0.5.0',
          baseVersion: '0.5.0',
          commit: 'ohos',
          commitCount: 1,
          dirty: false,
          display: '星便签 v0.5.0 (HarmonyOS)',
        };
        return ver;
      }
      case 'voice_get_status': {
        const vStatus: VoiceStatusFallbackPayload = {
          supported: true,
          packInstalled: true,
          runtimeAvailable: true,
          modelId: 'harmonyos-core-speech-kit',
          packDir: '系统端侧离线语音引擎',
          recording: voiceService.isRecording(),
          paused: voiceService.isPaused(),
          mode: voiceService.isRecording() ? 'long' : null,
          isPrivate: voiceService.isPrivate(),
          durationMs: voiceService.getDurationMs(),
          maxDurationMs: 7200000,
          inputSource: 'mic',
          message: null,
        };
        return vStatus;
      }

      case 'get_autostart_status':
      case 'set_autostart': {
        const autoFallback: AutostartFallbackPayload = {
          supported: false,
          enabled: false,
          detail: '鸿蒙端无需桌面登录自启',
        };
        return autoFallback;
      }
      case 'get_legacy_credential_status':
      case 'clear_legacy_credentials': {
        const credFallback: LegacyCredFallbackPayload = {
          present: false,
          provider: null,
          detail: '鸿蒙端无旧版桌面凭据',
        };
        return credFallback;
      }
      case 'updater_get_status':
      case 'updater_check': {
        const updFallback: UpdaterFallbackPayload = {
          state: 'unsupported',
          currentVersion: '0.5.0',
          detail: '请通过华为应用市场更新',
        };
        return updFallback;
      }
      case 'get_dock_collapsed':
        return false as Object;
      case 'get_dock_edge':
        return 'right' as Object;
      case 'get_shortcut_status': {
        const scFallback: ShortcutFallbackPayload = {
          registered: false,
          accelerator: '',
          conflict: false,
          detail: '移动端使用桌面万能卡片与小艺语音',
        };
        return scFallback;
      }

      default:
        return await coreBridgeService.invoke<Object | null>(cmd, args);
    }
  }

  private async buildHarmonyPacksStatus(): Promise<OfflinePackPayload[]> {
    let ocrEnabled = true;
    let voiceEnabled = true;
    try {
      const rows = await coreBridgeService.invoke<SettingRowShape[]>('get_settings', new EmptyCoreArgs());
      if (Array.isArray(rows)) {
        for (const row of rows) {
          if (row.key === 'ocr.auto_enabled') {
            ocrEnabled = row.valueJson !== 'false' && row.valueJson !== '0';
          } else if (row.key === 'voice.enabled') {
            voiceEnabled = row.valueJson !== 'false' && row.valueJson !== '0';
          }
        }
      }
    } catch {
      // 默认开启端侧系统引擎
    }
    const ocrPack: OfflinePackPayload = {
      id: 'ocr',
      name: '端侧离线文字识别（Core Vision Kit）',
      summary: '调用鸿蒙系统端侧离线 OCR 识别图片与扫描文档',
      installed: true,
      enabled: ocrEnabled,
      source: 'system',
      installDir: '系统内置端侧能力',
      approxMb: 0,
      downloadable: false,
      removable: false,
      statusText: ocrEnabled ? '已启用' : '未启用',
    };
    const voicePack: OfflinePackPayload = {
      id: 'voice',
      name: '端侧离线语音转文字（Core Speech Kit）',
      summary: '支持最长 120 分钟流式录音与端侧离线语音转写',
      installed: true,
      enabled: voiceEnabled,
      source: 'system',
      installDir: '系统内置端侧能力',
      approxMb: 0,
      downloadable: false,
      removable: false,
      statusText: voiceEnabled ? '已启用' : '未启用',
    };
    return [ocrPack, voicePack];
  }

  private sendRpcResponse(
    requestId: number,
    ok: boolean,
    data: Object | null,
    error: Object | null,
  ): void {
    const packetObj: BridgeRpcResponsePacket = { type: 'rpc:response', requestId, ok, data, error };
    const packet = JSON.stringify(packetObj);
    const script = `window.__STELLAJOT_OHOS_CALLBACK__ && window.__STELLAJOT_OHOS_CALLBACK__(${JSON.stringify(packet)});`;
    try {
      this.controller.runJavaScript(script);
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'Failed to deliver rpc response %{public}d: %{public}s', requestId, `${err}`);
    }
  }

  private serveRawfileAsset(relativeUrl: string, handler: webview.WebResourceHandler): boolean {
    const pathOnly = relativeUrl.split('?')[0].split('#')[0];
    let assetPath = pathOnly === '/' || pathOnly === '' ? 'index.html' : pathOnly.replace(/^\/+/, '');
    let content: Uint8Array;
    try {
      content = this.context.resourceManager.getRawFileContentSync(`webapp/${assetPath}`);
    } catch {
      assetPath = 'index.html';
      content = this.context.resourceManager.getRawFileContentSync('webapp/index.html');
    }
    const response = new webview.WebSchemeHandlerResponse();
    response.setStatus(200);
    response.setStatusText('OK');
    response.setMimeType(mimeForAsset(assetPath));
    response.setEncoding('utf-8');
    response.setHeaderByName('Cache-Control', 'no-cache', true);
    handler.didReceiveResponse(response);
    handler.didReceiveResponseBody(content.buffer as ArrayBuffer);
    handler.didFinish();
    return true;
  }

  private serveMediaStream(relativeUrl: string, handler: webview.WebResourceHandler): boolean {
    try {
      const splitParts = relativeUrl.split('?');
      const pathPart = splitParts[0] ?? '';
      const queryPart = splitParts.length > 1 ? splitParts[1] : '';
      const segments = pathPart.replace(/^\/__media\//, '').split('/');
      const scope = segments[0] === 'vault' ? 'vault' : 'normal';
      const attachmentId = decodeURIComponent(segments[1] ?? '');
      const params = parseQuery(queryPart);
      const preferOriginal = params['orig'] === '1';
      const token = params['token'] ?? '';

      const blob = coreBridgeService.readMediaBlob(scope, attachmentId, preferOriginal, token);
      const response = new webview.WebSchemeHandlerResponse();
      response.setStatus(200);
      response.setStatusText('OK');
      response.setMimeType(blob.mimeType);
      response.setHeaderByName(
        'Cache-Control',
        scope === 'vault' ? 'no-store, no-cache, must-revalidate' : 'private, max-age=300',
        true,
      );
      handler.didReceiveResponse(response);
      handler.didReceiveResponseBody(blob.bytes);
      handler.didFinish();
      return true;
    } catch (err) {
      const response = new webview.WebSchemeHandlerResponse();
      response.setStatus(404);
      response.setStatusText('Not Found');
      response.setMimeType('text/plain');
      handler.didReceiveResponse(response);
      handler.didFinish();
      hilog.warn(LOG_DOMAIN, LOG_TAG, '__media failed: %{public}s', `${err}`);
      return true;
    }
  }
}

function mimeForAsset(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.html')) return 'text/html';
  if (lower.endsWith('.js') || lower.endsWith('.mjs')) return 'application/javascript';
  if (lower.endsWith('.css')) return 'text/css';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.woff2')) return 'font/woff2';
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.m4a') || lower.endsWith('.aac')) return 'audio/mp4';
  if (lower.endsWith('.ogg')) return 'audio/ogg';
  if (lower.endsWith('.flac')) return 'audio/flac';
  return 'application/octet-stream';
}

function parseQuery(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const pair of raw.split('&')) {
    const idx = pair.indexOf('=');
    if (idx < 0) continue;
    out[decodeURIComponent(pair.slice(0, idx))] = decodeURIComponent(pair.slice(idx + 1));
  }
  return out;
}

function normalizeBridgeError(err: Object): BridgeErrorShape {
  if (typeof err === 'string') {
    try {
      const parsed = JSON.parse(err) as BridgeErrorShape;
      if (parsed && typeof parsed.code === 'string') {
        return parsed;
      }
    } catch {
      // fall through
    }
    const strErr: BridgeErrorShape = { code: 'INTERNAL_ERROR', message: err, currentVersion: null, details: null };
    return strErr;
  }
  const fallbackErr: BridgeErrorShape = { code: 'INTERNAL_ERROR', message: `${err}`, currentVersion: null, details: null };
  return fallbackErr;
}
