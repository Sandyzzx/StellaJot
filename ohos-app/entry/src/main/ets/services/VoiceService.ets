/**
 * VoiceService · 鸿蒙端侧离线语音速记与长录音转文字（Core Speech Kit + AudioCapturer 流式落盘）。
 *
 * v0.5.0 架构升级：
 * - 最长支持 120 分钟录音（7,200,000 ms），PCM 块实时顺序写入沙盒临时 WAV 文件，零内存数组积压；
 * - Core Speech Kit 单段超过 9 分钟自动无感续接下一段会话并拼接转写全文；
 * - 私密录音强制 `online: 0` 纯离线，绝不回退云端。
 */

import { speechRecognizer } from '@kit.CoreSpeechKit';
import { audio } from '@kit.AudioKit';
import { abilityAccessCtrl, type Permissions } from '@kit.AbilityKit';
import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { hilog } from '@kit.PerformanceAnalysisKit';
import type common from '@ohos.app.ability.common';
import { coreBridgeService, type CoreDomainEvent } from './CoreBridgeService';
import { liveWindowService } from './LiveWindowService';

const LOG_DOMAIN = 0x534A;
const LOG_TAG = 'StellaJotVoice';
const MAX_DURATION_MS = 120 * 60 * 1000;
const ASR_ROLLOVER_MS = 9 * 60 * 1000;
const BASE64_INLINE_LIMIT_BYTES = 2 * 1024 * 1024;
const SAMPLE_RATE = 16000;
const CHANNELS = 1;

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

export interface VoiceLevelPayload {
  mode: string;
  durationMs: number;
  level: number;
  paused: boolean;
  maxDurationMs: number;
}

export interface VoicePauseResult {
  paused: boolean;
  durationMs: number;
}

export interface VoiceStopPayload {
  transcript: string;
  durationMs: number;
  audioBase64: string | null;
  audioFilePath: string | null;
  fileName: string | null;
  mimeType: string | null;
  offlineEngineUsed: boolean;
}

class VoiceServiceImpl {
  private engine: speechRecognizer.SpeechRecognitionEngine | null = null;
  private capturer: audio.AudioCapturer | null = null;
  private active: boolean = false;
  private paused: boolean = false;
  private isPrivateSession: boolean = false;
  private keepAudio: boolean = true;
  private longMode: boolean = true;
  private offlineEngineUsed: boolean = true;
  private startedAtMs: number = 0;
  private activeElapsedMs: number = 0;
  private lastResumeAtMs: number = 0;
  private lastLevelEmitMs: number = 0;
  private segmentStartedAtMs: number = 0;
  private segmentIndex: number = 0;
  private sessionId: string = '';
  private committedTranscript: string = '';
  private currentSegmentTranscript: string = '';
  private tempWavPath: string | null = null;
  private tempFile: fileIo.File | null = null;
  private writtenPcmBytes: number = 0;

  isRecording(): boolean {
    return this.active;
  }

  isPaused(): boolean {
    return this.paused;
  }

  isPrivate(): boolean {
    return this.isPrivateSession;
  }

  getDurationMs(): number {
    if (!this.active) {
      return 0;
    }
    if (this.paused) {
      return Math.min(MAX_DURATION_MS, this.activeElapsedMs);
    }
    return Math.min(MAX_DURATION_MS, this.activeElapsedMs + Math.max(0, Date.now() - this.lastResumeAtMs));
  }

  pause(): VoicePauseResult {
    if (this.active && !this.paused) {
      this.activeElapsedMs += Math.max(0, Date.now() - this.lastResumeAtMs);
      this.paused = true;
      this.emitLevel(0, true);
    }
    const res: VoicePauseResult = { paused: this.paused, durationMs: this.getDurationMs() };
    return res;
  }

  resume(): VoicePauseResult {
    if (this.active && this.paused) {
      this.lastResumeAtMs = Date.now();
      this.paused = false;
      this.emitLevel(0, false);
    }
    const res: VoicePauseResult = { paused: this.paused, durationMs: this.getDurationMs() };
    return res;
  }

  async cancel(): Promise<void> {
    this.keepAudio = false;
    await this.stop();
  }

  async stopIfPrivate(): Promise<void> {
    if (this.active && this.isPrivateSession) {
      await this.cancel();
    }
  }

  private emitLevel(level: number, force: boolean): void {
    const now = Date.now();
    if (!force && now - this.lastLevelEmitMs < 110) {
      return;
    }
    this.lastLevelEmitMs = now;
    const payload: VoiceLevelPayload = {
      mode: this.longMode ? 'long' : 'quick',
      durationMs: this.getDurationMs(),
      level,
      paused: this.paused,
      maxDurationMs: MAX_DURATION_MS,
    };
    const event: CoreDomainEvent = { name: 'voice:level', payload };
    coreBridgeService.emitLocal(event);
  }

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
    this.paused = false;
    this.isPrivateSession = options.isPrivate;
    this.keepAudio = options.keepAudio;
    this.longMode = options.longMode;
    this.startedAtMs = Date.now();
    this.activeElapsedMs = 0;
    this.lastResumeAtMs = this.startedAtMs;
    this.lastLevelEmitMs = 0;
    this.segmentStartedAtMs = this.startedAtMs;
    this.segmentIndex = 0;
    this.sessionId = `sj_voice_${this.startedAtMs}_0`;
    this.committedTranscript = '';
    this.currentSegmentTranscript = '';
    this.writtenPcmBytes = 0;
    this.offlineEngineUsed = true;

    // 流式落盘准备：直接写沙盒缓存临时 WAV 文件，彻底避免 120 分钟录音内存暴涨。
    if (this.keepAudio) {
      try {
        const prefix = this.isPrivateSession ? 'private_voice' : 'voice';
        const path = `${context.cacheDir}/${prefix}_${this.startedAtMs}.wav`;
        const file = fileIo.openSync(
          path,
          fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC,
        );
        const headerPlaceholder = buildWavHeader(0, SAMPLE_RATE, CHANNELS);
        fileIo.writeSync(file.fd, headerPlaceholder.buffer);
        this.tempWavPath = path;
        this.tempFile = file;
      } catch (err) {
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'Open streaming temp WAV failed: %{public}s', `${err}`);
        this.tempWavPath = null;
        this.tempFile = null;
      }
    }

    await this.startAsrSegment(options.isPrivate, options.longMode);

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
      if (!this.active || this.paused) {
        return;
      }
      const now = Date.now();
      const elapsedMs = this.getDurationMs();
      this.emitLevel(computePcmRmsLevel(buffer), false);
      if (elapsedMs >= MAX_DURATION_MS) {
        void this.stop();
        return;
      }

      if (this.keepAudio && this.tempFile) {
        try {
          fileIo.writeSync(this.tempFile.fd, buffer);
          this.writtenPcmBytes += buffer.byteLength;
        } catch (err) {
          hilog.warn(LOG_DOMAIN, LOG_TAG, 'Streaming WAV write failed: %{public}s', `${err}`);
        }
      }

      // 超过 9 分钟自动续接下一个 Core Speech Kit 离线分段会话（支撑 120 分钟长录音）
      if (this.engine && now - this.segmentStartedAtMs >= ASR_ROLLOVER_MS) {
        this.rolloverAsrSegment();
      }

      if (this.engine) {
        try {
          this.engine.writeAudio(this.sessionId, new Uint8Array(buffer));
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
      subtitle: options.isPrivate ? '端侧加密，不上传云端' : '端侧离线转写中（最长 120 分钟）',
      startedAtMs: this.startedAtMs,
      isPrivate: options.isPrivate,
    });

    const startedRes: VoiceStartResult = { started: true, offlineEngine: this.offlineEngineUsed };
    return startedRes;
  }

  private async startAsrSegment(isPrivate: boolean, longMode: boolean): Promise<void> {
    try {
      const initParams: speechRecognizer.CreateEngineParams = {
        language: 'zh-CN',
        online: 0,
        extraParams: { locate: 'CN', recognizerMode: longMode ? 'long' : 'short' },
      };
      this.engine = await speechRecognizer.createEngine(initParams);
      this.engine.setListener({
        onStart: () => {},
        onEvent: () => {},
        onResult: (_sessionId: string, res: speechRecognizer.SpeechRecognitionResult) => {
          this.currentSegmentTranscript = res.result ?? this.currentSegmentTranscript;
          const combined = this.combinedTranscript();
          const payload: VoiceTranscriptPayload = {
            text: combined,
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
        audioInfo: { audioType: 'pcm', sampleRate: SAMPLE_RATE, soundChannel: CHANNELS, sampleBit: 16 },
        extraParams: { recognitionMode: 0, maxAudioDuration: longMode ? 600000 : 60000 },
      });
    } catch (err) {
      this.offlineEngineUsed = false;
      this.engine = null;
      if (isPrivate) {
        hilog.info(LOG_DOMAIN, LOG_TAG, 'Private mode offline ASR unavailable; recording encrypted audio only.');
      } else {
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'Offline ASR init failed: %{public}s', `${err}`);
      }
    }
  }

  private rolloverAsrSegment(): void {
    if (!this.engine) {
      return;
    }
    try {
      this.engine.finish(this.sessionId);
    } catch {
      // ignore finish failure during rollover
    }
    const piece = this.currentSegmentTranscript.trim();
    if (piece.length > 0) {
      this.committedTranscript = this.committedTranscript.length > 0
        ? `${this.committedTranscript}\n${piece}`
        : piece;
    }
    this.currentSegmentTranscript = '';
    this.segmentIndex += 1;
    this.segmentStartedAtMs = Date.now();
    this.sessionId = `sj_voice_${this.startedAtMs}_${this.segmentIndex}`;
    try {
      this.engine.startListening({
        sessionId: this.sessionId,
        audioInfo: { audioType: 'pcm', sampleRate: SAMPLE_RATE, soundChannel: CHANNELS, sampleBit: 16 },
        extraParams: { recognitionMode: 0, maxAudioDuration: this.longMode ? 600000 : 60000 },
      });
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'ASR rollover startListening failed: %{public}s', `${err}`);
    }
  }

  private combinedTranscript(): string {
    const seg = this.currentSegmentTranscript.trim();
    if (this.committedTranscript.length === 0) {
      return seg;
    }
    if (seg.length === 0) {
      return this.committedTranscript;
    }
    return `${this.committedTranscript}\n${seg}`;
  }

  async stop(): Promise<VoiceStopPayload> {
    if (!this.active) {
      const empty: VoiceStopPayload = {
        transcript: '',
        durationMs: 0,
        audioBase64: null,
        audioFilePath: null,
        fileName: null,
        mimeType: null,
        offlineEngineUsed: this.offlineEngineUsed,
      };
      return empty;
    }
    const durationMs = this.getDurationMs();
    this.active = false;
    this.paused = false;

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
    let audioFilePath: string | null = null;
    let fileName: string | null = null;
    let mimeType: string | null = null;

    if (this.tempFile && this.tempWavPath) {
      try {
        const finalHeader = buildWavHeader(this.writtenPcmBytes, SAMPLE_RATE, CHANNELS);
        fileIo.writeSync(this.tempFile.fd, finalHeader.buffer, { offset: 0, length: 44 });
        fileIo.closeSync(this.tempFile);
      } catch (err) {
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'Finalize WAV header failed: %{public}s', `${err}`);
      }
      this.tempFile = null;

      if (this.keepAudio && this.writtenPcmBytes > 0) {
        audioFilePath = this.tempWavPath;
        fileName = this.isPrivateSession
          ? `private_voice_${this.startedAtMs}.wav`
          : `voice_${this.startedAtMs}.wav`;
        mimeType = 'audio/wav';
        // 仅短音频（<= 2 MiB）内联 Base64，长录音走沙盒文件路径流式入库（最高 128 MiB），杜绝 OOM。
        if (this.writtenPcmBytes + 44 <= BASE64_INLINE_LIMIT_BYTES) {
          try {
            const totalSize = this.writtenPcmBytes + 44;
            const buf = new ArrayBuffer(totalSize);
            const reader = fileIo.openSync(this.tempWavPath, fileIo.OpenMode.READ_ONLY);
            fileIo.readSync(reader.fd, buf);
            fileIo.closeSync(reader);
            const b64 = new util.Base64Helper().encodeToStringSync(new Uint8Array(buf));
            audioBase64 = `data:audio/wav;base64,${b64}`;
          } catch (err) {
            hilog.warn(LOG_DOMAIN, LOG_TAG, 'Inline short WAV Base64 failed: %{public}s', `${err}`);
          }
        }
      } else {
        try {
          fileIo.unlinkSync(this.tempWavPath);
        } catch {
          // ignore cleanup failure
        }
      }
      this.tempWavPath = null;
    }

    const result: VoiceStopPayload = {
      transcript: this.combinedTranscript(),
      durationMs,
      audioBase64,
      audioFilePath,
      fileName,
      mimeType,
      offlineEngineUsed: this.offlineEngineUsed,
    };
    return result;
  }
}

function buildWavHeader(pcmLen: number, sampleRate: number, channels: number): Uint8Array {
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  writeAscii(header, 0, 'RIFF');
  view.setUint32(4, 36 + pcmLen, true);
  writeAscii(header, 8, 'WAVE');
  writeAscii(header, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  writeAscii(header, 36, 'data');
  view.setUint32(40, pcmLen, true);
  return header;
}

function computePcmRmsLevel(buffer: ArrayBuffer): number {
  const samples = new Int16Array(buffer);
  if (samples.length === 0) {
    return 0;
  }
  let sumSq = 0;
  const step = Math.max(1, Math.floor(samples.length / 256));
  let count = 0;
  for (let i = 0; i < samples.length; i += step) {
    const norm = samples[i] / 32768.0;
    sumSq += norm * norm;
    count += 1;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, count));
  return Math.min(1, Math.max(0, rms * 3.2));
}

function writeAscii(target: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    target[offset + i] = text.charCodeAt(i);
  }
}

export const voiceService = new VoiceServiceImpl();
