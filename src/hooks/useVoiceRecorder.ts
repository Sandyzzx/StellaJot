import { useCallback, useEffect, useRef, useState } from "react";
import { api, events } from "../ipc/client";
import {
  newOperationId,
  type Attachment,
  type AttachmentOwnerInput,
  type VoiceLevelEvent,
} from "../ipc/types";
import { beginDockDefer } from "../lib/dock";
import { errorText } from "../lib/errors";
import { t } from "../lib/i18n";
import { getPlatformCapabilities, nativeMobile } from "../platform/bridge";

export interface UseVoiceRecorderOptions {
  /** 离线语音引擎是否已安装并启用 */
  voiceEnabled: boolean;
  /** 是否处于私密空间模式（强制不保留未加密原声） */
  isPrivate?: boolean;
  /** 是否禁用操作（如正在保存、冲突锁定等） */
  disabled?: boolean;
  /** 返回本次录音/导入音频应归属的对象（noteId 或 draftId）；允许异步先落盘草稿 */
  resolveOwner: () => Promise<AttachmentOwnerInput | null>;
  /** 开始录音前的钩子（例如阅读态自动切换至编辑态） */
  onBeforeStart?: () => void;
  /** 录音结束拿到转写文本后回调，由调用方在光标处插入 */
  onTranscript?: (transcript: string) => void;
  /** 录音原声或导入音频落盘为附件后回调（刷新附件列表） */
  onAttachmentSaved?: (attachment: Attachment) => void | Promise<void>;
  /** 提示信息（成功/普通） */
  onInfo?: (message: string, tone?: "success" | "info") => void;
  /** 错误提示 */
  onError?: (message: string) => void;
}

export interface VoiceRecorderController {
  recording: boolean;
  paused: boolean;
  keepAudio: boolean;
  setKeepAudio: (value: boolean) => void;
  busy: boolean;
  elapsedMs: number;
  level: number;
  maxDurationMs: number;
  activeSource: string;
  isOhos: boolean;
  startRecording: () => Promise<void>;
  togglePause: () => Promise<void>;
  stopRecording: () => Promise<void>;
  cancelRecording: () => Promise<void>;
  importAudioFile: () => Promise<void>;
}

/**
 * 跨编辑面共用的本地语音输入与音频导入控制器（用于笔记大窗 `NoteCard` 与原位编辑 `InlineNoteEditor`）：
 * - 自动订阅 `voice:level` 并过滤 `mode === "test"` 测试事件；
 * - 卸载时自动取消进行中的录音释放设备；
 * - 支持最长 120 分钟录音、暂停/继续、保留原声、导入本地音频与离线转文字。
 */
export function useVoiceRecorder({
  voiceEnabled,
  isPrivate = false,
  disabled = false,
  resolveOwner,
  onBeforeStart,
  onTranscript,
  onAttachmentSaved,
  onInfo,
  onError,
}: UseVoiceRecorderOptions): VoiceRecorderController {
  const platform = getPlatformCapabilities().platform;
  const isOhos = platform === "harmonyos-mobile" || platform === "harmonyos-pc";
  const [recording, setRecording] = useState(false);
  const [paused, setPaused] = useState(false);
  const [keepAudio, setKeepAudio] = useState(true);
  const [busy, setBusy] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [level, setLevel] = useState(0);
  const [maxDurationMs, setMaxDurationMs] = useState(120 * 60 * 1000);
  const [activeSource, setActiveSource] = useState<string>("mic");

  const recordingRef = useRef(false);
  recordingRef.current = recording;
  const keepAudioRef = useRef(keepAudio);
  keepAudioRef.current = keepAudio;
  const resolveOwnerRef = useRef(resolveOwner);
  resolveOwnerRef.current = resolveOwner;
  const onBeforeStartRef = useRef(onBeforeStart);
  onBeforeStartRef.current = onBeforeStart;
  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;
  const onAttachmentSavedRef = useRef(onAttachmentSaved);
  onAttachmentSavedRef.current = onAttachmentSaved;
  const onInfoRef = useRef(onInfo);
  onInfoRef.current = onInfo;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    if (!recording) return undefined;
    let alive = true;
    let unlisten: (() => void) | null = null;
    if (typeof events.onVoiceLevel === "function") {
      void events
        .onVoiceLevel((payload: VoiceLevelEvent) => {
          if (!alive || payload.mode === "test") return;
          setElapsedMs(payload.durationMs);
          setLevel(payload.level);
          setPaused(payload.paused);
          if (payload.maxDurationMs > 0) {
            setMaxDurationMs(payload.maxDurationMs);
            if (payload.durationMs >= payload.maxDurationMs) {
              onInfoRef.current?.(
                t(
                  "已达 120 分钟录音上限，点击完成可保存",
                  "Reached the 120-minute recording limit. Tap Done to save.",
                ),
                "info",
              );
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
  }, [recording]);

  // 卸载时若仍在录音，立即释放系统麦克风/WASAPI 采集线程。
  useEffect(
    () => () => {
      if (!recordingRef.current) return;
      if (isOhos) {
        void nativeMobile.voiceCancel().catch(() => undefined);
      } else if (typeof api.voiceCancelRecording === "function") {
        void api.voiceCancelRecording().catch(() => undefined);
      }
    },
    [isOhos],
  );

  const startRecording = useCallback(async () => {
    if (!voiceEnabled || disabled || busy || recordingRef.current) return;
    onBeforeStartRef.current?.();
    setBusy(true);
    try {
      if (isOhos) {
        const res = await nativeMobile.voiceStart({
          isPrivate,
          keepAudio: keepAudioRef.current && !isPrivate,
          longMode: true,
        });
        if (!res?.started) {
          onErrorRef.current?.(t("请检查系统麦克风权限", "Please check microphone permission"));
          return;
        }
        setElapsedMs(0);
        setLevel(0);
        setPaused(false);
        setActiveSource("mic");
        setRecording(true);
        return;
      }
      if (typeof api.voiceStartRecording !== "function") {
        onErrorRef.current?.(
          t("当前环境不支持语音录音", "Voice recording is not supported in this environment"),
        );
        return;
      }
      const status = await api.voiceStartRecording("long", isPrivate);
      setMaxDurationMs(status.maxDurationMs || 120 * 60 * 1000);
      setActiveSource(status.inputSource || "mic");
      setElapsedMs(0);
      setLevel(0);
      setPaused(false);
      setRecording(true);
    } catch (err) {
      onErrorRef.current?.(
        t(`启动录音失败：${errorText(err)}`, `Failed to start recording: ${errorText(err)}`),
      );
    } finally {
      setBusy(false);
    }
  }, [busy, disabled, isOhos, isPrivate, voiceEnabled]);

  const togglePause = useCallback(async () => {
    if (busy || !recordingRef.current) return;
    setBusy(true);
    try {
      if (isOhos) {
        const next = paused
          ? await nativeMobile.voiceResume()
          : await nativeMobile.voicePause();
        setPaused(next.paused);
      } else {
        const next = paused
          ? await api.voiceResumeRecording()
          : await api.voicePauseRecording();
        setPaused(next.paused);
      }
    } catch (err) {
      onErrorRef.current?.(
        t(`切换录音状态失败：${errorText(err)}`, `Failed to change recording state: ${errorText(err)}`),
      );
    } finally {
      setBusy(false);
    }
  }, [busy, isOhos, paused]);

  const cancelRecording = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (isOhos) {
        await nativeMobile.voiceCancel().catch(() => undefined);
      } else if (typeof api.voiceCancelRecording === "function") {
        await api.voiceCancelRecording();
      }
    } catch {
      // 忽略取消异常
    } finally {
      setRecording(false);
      setPaused(false);
      setElapsedMs(0);
      setLevel(0);
      setBusy(false);
    }
  }, [busy, isOhos]);

  const stopRecording = useCallback(async () => {
    if (busy || !recordingRef.current) return;
    setBusy(true);
    try {
      if (isOhos) {
        const wantAudio = keepAudioRef.current && !isPrivate;
        const owner = wantAudio ? await resolveOwnerRef.current() : null;
        const res = await nativeMobile.voiceStop();
        setRecording(false);
        setPaused(false);
        setElapsedMs(0);
        setLevel(0);
        const transcript = (res?.transcript ?? "").trim();
        let savedAudio = false;
        if (wantAudio && owner && res?.audioFilePath && typeof api.addAttachment === "function") {
          try {
            const att = await api.addAttachment(newOperationId(), owner, res.audioFilePath);
            await nativeMobile
              .setAttachmentAudioMeta(att.id, res.durationMs || 0, transcript || null)
              .catch(() => undefined);
            savedAudio = true;
            await onAttachmentSavedRef.current?.(att);
          } catch {
            // 流式保存原声失败不阻断已识别文字插入
          }
        }
        if (transcript) {
          onTranscriptRef.current?.(transcript);
          onInfoRef.current?.(
            savedAudio
              ? t("语音已转写并保留原声附件", "Transcribed; original audio saved as attachment")
              : t("语音已转写并插入", "Transcribed and inserted"),
            "success",
          );
        } else if (savedAudio) {
          onInfoRef.current?.(t("录音已保存为语音附件", "Recording saved as audio attachment"), "success");
        } else {
          onInfoRef.current?.(t("未检测到有效语音", "No speech detected"), "info");
        }
        return;
      }

      const wantAudio = keepAudioRef.current && !isPrivate;
      const owner = wantAudio ? await resolveOwnerRef.current() : null;
      const result = await api.voiceStopRecording(newOperationId(), owner, wantAudio);
      setRecording(false);
      setPaused(false);
      setElapsedMs(0);
      setLevel(0);

      if (result.attachment) {
        await onAttachmentSavedRef.current?.(result.attachment);
      }
      const transcript = (result.transcript ?? "").trim();
      if (transcript) {
        onTranscriptRef.current?.(transcript);
        onInfoRef.current?.(
          result.savedAudio
            ? t("语音已转写并保留原声附件", "Transcribed; original audio saved as attachment")
            : t("语音已离线转写并插入", "Transcribed offline and inserted"),
          "success",
        );
      } else if (result.message) {
        onInfoRef.current?.(result.message, "info");
      } else if (result.savedAudio) {
        onInfoRef.current?.(t("录音已保存为语音附件", "Recording saved as audio attachment"), "success");
      }
    } catch (err) {
      setRecording(false);
      setPaused(false);
      onErrorRef.current?.(
        t(`结束录音失败：${errorText(err)}`, `Failed to stop recording: ${errorText(err)}`),
      );
    } finally {
      setBusy(false);
    }
  }, [busy, isOhos, isPrivate]);

  const importAudioFile = useCallback(async () => {
    if (!voiceEnabled || disabled || busy || isPrivate || isOhos) return;
    if (typeof api.voiceImportAudioFile !== "function") {
      onErrorRef.current?.(
        t(
          "当前环境不支持导入本地音频文件",
          "Importing local audio files is not supported in this environment",
        ),
      );
      return;
    }
    const defer = beginDockDefer("file_dialog");
    setBusy(true);
    try {
      const owner = await resolveOwnerRef.current();
      if (!owner) {
        onErrorRef.current?.(t("请先保存后再导入本地音频", "Save first, then import local audio"));
        return;
      }
      const att = await api.voiceImportAudioFile(newOperationId(), owner, null);
      if (!att) return;
      await onAttachmentSavedRef.current?.(att);
      onInfoRef.current?.(
        t(
          "已导入本地音频，点击「离线转文字」即可转写",
          'Local audio imported. Click "Transcribe offline" to transcribe.',
        ),
        "success",
      );
    } catch (err) {
      onErrorRef.current?.(
        t(`导入音频失败：${errorText(err)}`, `Failed to import audio: ${errorText(err)}`),
      );
    } finally {
      defer.end();
      setBusy(false);
    }
  }, [busy, disabled, isOhos, isPrivate, voiceEnabled]);

  return {
    recording,
    paused,
    keepAudio,
    setKeepAudio,
    busy,
    elapsedMs,
    level,
    maxDurationMs,
    activeSource,
    isOhos,
    startRecording,
    togglePause,
    stopRecording,
    cancelRecording,
    importAudioFile,
  };
}
