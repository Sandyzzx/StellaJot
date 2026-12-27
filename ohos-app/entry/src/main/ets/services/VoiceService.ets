/**
 * VoiceService · 鸿蒙端侧离线语音速记与录音转文字（Core Speech Kit + AudioCapturer）。
 */

import { speechRecognizer } from '@kit.CoreSpeechKit';
import { audio } from '@kit.AudioKit';
import { abilityAccessCtrl, type Permissions } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { hilog } from '@kit.PerformanceAnalysisKit';
import type common from '@ohos.app.ability.common';
import { coreBridgeService, type CoreDomainEvent } from './CoreBridgeService';
import { liveWindowService } from './LiveWindowService';

const LOG_DOMAIN = 0x534A;
const LOG_TAG = 'StellaJotVoice';

export interface VoiceStartOptions {
  isPrivate: boolean;
  keepAudio: boolean;
  longMode: boolean;
}

export interface VoiceStartResult {
  started: boolean;
  offlineEngine: boolean;
}

export interface VoiceTranscriptPayload {
  text: string;
  isFinal: boolean;
  durationMs: number;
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
  ): Promise<VoiceStartResult> {
    if (this.active) {
      const already: VoiceStartResult = { started: true, offlineEngine: this.offlineEngineUsed };
      return already;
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
          const payload: VoiceTranscriptPayload = {
            text: this.transcriptText,
            isFinal: res.isFinal,
            durationMs: Date.now() - this.startedAtMs,
          };
          const event: CoreDomainEvent = { name: 'voice:transcript', payload };
          coreBridgeService.emitLocal(event);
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
        hilog.info(LOG_DOMAIN, LOG_TAG, 'Private mode offline ASR unavailable; recording encrypted audio only.');
      } else {
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'Offline ASR init failed: %{public}s', `${err}`);
      }
    }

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

    await liveWindowService.start({
      id: this.sessionId,
      kind: 'voice_recording',
      title: options.isPrivate ? '星便签 · 加密录音中' : '星便签 · 语音记录中',
      subtitle: options.isPrivate ? '端侧加密，不上传云端' : '端侧离线转写中',
      startedAtMs: this.startedAtMs,
      isPrivate: options.isPrivate,
    });

    const startedRes: VoiceStartResult = { started: true, offlineEngine: this.offlineEngineUsed };
    return startedRes;
  }

  async stop(): Promise<VoiceStopPayload> {
    if (!this.active) {
      const empty: VoiceStopPayload = {
        transcript: '',
        durationMs: 0,
        audioBase64: null,
        fileName: null,
        mimeType: null,
        offlineEngineUsed: this.offlineEngineUsed,
      };
      return empty;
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

    const result: VoiceStopPayload = {
      transcript: this.transcriptText.trim(),
      durationMs,
      audioBase64,
      fileName,
      mimeType,
      offlineEngineUsed: this.offlineEngineUsed,
    };
    return result;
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
