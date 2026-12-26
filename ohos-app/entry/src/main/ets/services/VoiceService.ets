/**
 * VoiceService · 鸿蒙端侧离线语音速记与录音转文字（Core Speech Kit + AudioCapturer）。
 *
 * 隐私铁律（对齐设计文档 §6.5 B）：
 * 1. 优先使用 `online: 0`（纯端侧 NPU/CPU 离线引擎），实现断网可用；
 * 2. 私密模式录音严格限定纯端侧离线引擎；若设备未就绪离线模型，仅加密保留原声并提示，
 *    **严禁静默降级至云端在线语音识别**；
 * 3. 实时流式转写结果通过 `voice:transcript` 事件推送至前端输入框，同时可选保留紧凑音频附件。
 */

import { speechRecognizer } from '@kit.CoreSpeechKit';
import { audio } from '@kit.AudioKit';
import { abilityAccessCtrl, type Permissions } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { hilog } from '@kit.PerformanceAnalysisKit';
import type common from '@ohos.app.ability.common';
import { coreBridgeService } from './CoreBridgeService';
import { liveWindowService } from './LiveWindowService';

const LOG_DOMAIN = 0x534A;
const LOG_TAG = 'StellaJotVoice';

export interface VoiceStartOptions {
  isPrivate: boolean;
  keepAudio: boolean;
  longMode: boolean;
}

export interface VoiceStopPayload {
  transcript: string;
  durationMs: number;
  audioBase64: string | null;
  fileName: string | null;
  mimeType: string | null;
  offlineEngineUsed: boolean;
}

class VoiceServiceImpl {
  private engine: speechRecognizer.SpeechRecognitionEngine | null = null;
  private capturer: audio.AudioCapturer | null = null;
  private active: boolean = false;
  private isPrivateSession: boolean = false;
  private keepAudio: boolean = true;
  private offlineEngineUsed: boolean = true;
  private startedAtMs: number = 0;
  private sessionId: string = '';
  private transcriptText: string = '';
  private pcmChunks: Uint8Array[] = [];

  async ensureMicrophonePermission(context: common.UIAbilityContext): Promise<boolean> {
    const atManager = abilityAccessCtrl.createAtManager();
    const permissions: Permissions[] = ['ohos.permission.MICROPHONE'];
    const result = await atManager.requestPermissionsFromUser(context, permissions);
    return result.authResults.length > 0 && result.authResults[0] === 0;
  }

  async start(
    context: common.UIAbilityContext,
    options: VoiceStartOptions,
  ): Promise<{ started: boolean; offlineEngine: boolean }> {
    if (this.active) {
      return { started: true, offlineEngine: this.offlineEngineUsed };
    }
    const granted = await this.ensureMicrophonePermission(context);
    if (!granted) {
      throw new Error('未授予麦克风权限，已降级为文字输入');
    }

    this.active = true;
    this.isPrivateSession = options.isPrivate;
    this.keepAudio = options.keepAudio;
    this.startedAtMs = Date.now();
    this.sessionId = `sj_voice_${this.startedAtMs}`;
    this.transcriptText = '';
    this.pcmChunks = [];
    this.offlineEngineUsed = true;

    // 尝试初始化端侧纯离线语音引擎（online: 0）。
    try {
      const initParams: speechRecognizer.CreateEngineParams = {
        language: 'zh-CN',
        online: 0,
        extraParams: { locate: 'CN', recognizerMode: options.longMode ? 'long' : 'short' },
      };
      this.engine = await speechRecognizer.createEngine(initParams);
      this.engine.setListener({
        onStart: () => {},
        onEvent: () => {},
        onResult: (_sessionId: string, res: speechRecognizer.SpeechRecognitionResult) => {
          this.transcriptText = res.result ?? this.transcriptText;
          coreBridgeService.emitLocal({
            name: 'voice:transcript',
            payload: {
              text: this.transcriptText,
              isFinal: res.isFinal,
              durationMs: Date.now() - this.startedAtMs,
            },
          });
        },
        onComplete: () => {},
        onError: (_sessionId: string, code: number, msg: string) => {
          hilog.warn(LOG_DOMAIN, LOG_TAG, 'ASR error %{public}d: %{public}s', code, msg);
        },
      });
      this.engine.startListening({
        sessionId: this.sessionId,
        audioInfo: { audioType: 'pcm', sampleRate: 16000, soundChannel: 1, sampleBit: 16 },
        extraParams: { recognitionMode: 0, maxAudioDuration: options.longMode ? 600000 : 60000 },
      });
    } catch (err) {
      this.offlineEngineUsed = false;
      this.engine = null;
      if (options.isPrivate) {
        // 隐私铁律：私密模式严禁静默回退云端在线语音，仅本地采集 PCM 供加密落盘。
        hilog.info(LOG_DOMAIN, LOG_TAG, 'Private mode offline ASR unavailable; recording encrypted audio only.');
      } else {
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'Offline ASR init failed: %{public}s', `${err}`);
      }
    }

    // 启动 16 kHz / 16-bit 单声道 AudioCapturer，同步喂给离线 ASR 并可选缓存 WAV 录音附件。
    const capturerOptions: audio.AudioCapturerOptions = {
      streamInfo: {
        samplingRate: audio.AudioSamplingRate.SAMPLE_RATE_16000,
        channels: audio.AudioChannel.CHANNEL_1,
        sampleFormat: audio.AudioSampleFormat.SAMPLE_FORMAT_S16LE,
        encodingType: audio.AudioEncodingType.ENCODING_TYPE_RAW,
      },
      capturerInfo: {
        source: audio.SourceType.SOURCE_TYPE_MIC,
        capturerFlags: 0,
      },
    };
    this.capturer = await audio.createAudioCapturer(capturerOptions);
    this.capturer.on('readData', (buffer: ArrayBuffer) => {
      if (!this.active) {
        return;
      }
      const chunk = new Uint8Array(buffer.slice(0));
      if (this.keepAudio) {
        this.pcmChunks.push(chunk);
      }
      if (this.engine) {
        try {
          this.engine.writeAudio(this.sessionId, chunk);
        } catch {
          // ignore transient stream write errors
        }
      }
    });
    await this.capturer.start();

    // 同步挂起系统实况窗（私密录音强制仅显示脱敏通用文案）。
    await liveWindowService.start({
      id: this.sessionId,
      kind: 'voice_recording',
      title: options.isPrivate ? '星便签 · 加密录音中' : '星便签 · 语音记录中',
      subtitle: options.isPrivate ? '端侧加密，不上传云端' : '端侧离线转写中',
      startedAtMs: this.startedAtMs,
      isPrivate: options.isPrivate,
    });

    return { started: true, offlineEngine: this.offlineEngineUsed };
  }

  async stop(): Promise<VoiceStopPayload> {
    if (!this.active) {
      return {
        transcript: '',
        durationMs: 0,
        audioBase64: null,
        fileName: null,
        mimeType: null,
        offlineEngineUsed: this.offlineEngineUsed,
      };
    }
    this.active = false;
    const durationMs = Math.max(0, Date.now() - this.startedAtMs);

    try {
      if (this.capturer) {
        await this.capturer.stop();
        await this.capturer.release();
      }
    } finally {
      this.capturer = null;
    }

    try {
      if (this.engine) {
        this.engine.finish(this.sessionId);
        this.engine.shutdown();
      }
    } finally {
      this.engine = null;
    }

    await liveWindowService.stop(this.sessionId);

    let audioBase64: string | null = null;
    let fileName: string | null = null;
    let mimeType: string | null = null;
    if (this.keepAudio && this.pcmChunks.length > 0) {
      const wavBytes = encodePcm16ToWav(this.pcmChunks, 16000, 1);
      const b64 = new util.Base64Helper().encodeToStringSync(wavBytes);
      audioBase64 = `data:audio/wav;base64,${b64}`;
      fileName = this.isPrivateSession
        ? `private_voice_${this.startedAtMs}.wav`
        : `voice_${this.startedAtMs}.wav`;
      mimeType = 'audio/wav';
    }
    this.pcmChunks = [];

    return {
      transcript: this.transcriptText.trim(),
      durationMs,
      audioBase64,
      fileName,
      mimeType,
      offlineEngineUsed: this.offlineEngineUsed,
    };
  }
}

function encodePcm16ToWav(chunks: Uint8Array[], sampleRate: number, channels: number): Uint8Array {
  let pcmLen = 0;
  for (const chunk of chunks) {
    pcmLen += chunk.byteLength;
  }
  const wav = new Uint8Array(44 + pcmLen);
  const view = new DataView(wav.buffer);
  writeAscii(wav, 0, 'RIFF');
  view.setUint32(4, 36 + pcmLen, true);
  writeAscii(wav, 8, 'WAVE');
  writeAscii(wav, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  writeAscii(wav, 36, 'data');
  view.setUint32(40, pcmLen, true);
  let offset = 44;
  for (const chunk of chunks) {
    wav.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return wav;
}

function writeAscii(target: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    target[offset + i] = text.charCodeAt(i);
  }
}

export const voiceService = new VoiceServiceImpl();
