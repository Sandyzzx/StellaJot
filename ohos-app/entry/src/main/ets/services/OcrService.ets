/**
 * OcrService · 基于鸿蒙系统内置 Core Vision Kit 的纯离线 OCR 队列消费者。
 *
 * 替代 Windows 端 `.NET 10 RapidOcrNet` 子进程：
 * - 安装包立减 ~35 MB，无额外常驻进程内存；
 * - 严格遵守隐私铁律：仅消费普通公开附件队列，绝不触碰私密空间附件；
 * - 识别结果通过 `apply_ocr_result` 回写至 `stellajot-core`，自动更新 FTS5 与语义索引。
 */

import { textRecognition } from '@kit.CoreVisionKit';
import { image } from '@kit.ImageKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { coreBridgeService } from './CoreBridgeService';

const LOG_DOMAIN = 0x534A;
const LOG_TAG = 'StellaJotOcr';

interface QueuedOcrTask {
  attachmentId: string;
  version: number;
  absolutePath: string;
}

class OcrServiceImpl {
  private running: boolean = false;

  async runQueuedJobs(maxJobs: number = 8): Promise<Array<Record<string, Object>>> {
    if (this.running || !coreBridgeService.isReady()) {
      return [];
    }
    this.running = true;
    const outcomes: Array<Record<string, Object>> = [];
    try {
      const tasks = await coreBridgeService.invoke<QueuedOcrTask[]>('claim_queued_ocr_tasks', {
        maxJobs,
      });
      for (const task of tasks) {
        try {
          const text = await this.recognizeImageFile(task.absolutePath);
          const applied = await coreBridgeService.invoke<Record<string, Object>>(
            'apply_external_ocr_result',
            {
              attachmentId: task.attachmentId,
              baseVersion: task.version,
              rawText: text,
              modelVersion: 'harmonyos-core-vision-kit',
            },
          );
          outcomes.push(applied);
        } catch (err) {
          hilog.warn(LOG_DOMAIN, LOG_TAG, 'OCR failed for %{public}s: %{public}s', task.attachmentId, `${err}`);
          await coreBridgeService.invoke('mark_external_ocr_failed', {
            attachmentId: task.attachmentId,
            baseVersion: task.version,
            errorMessage: `${err}`,
          });
        }
      }
    } finally {
      this.running = false;
    }
    return outcomes;
  }

  async recognizeImageFile(filePath: string): Promise<string> {
    const source = image.createImageSource(filePath);
    let pixelMap: image.PixelMap | undefined;
    try {
      pixelMap = await source.createPixelMap();
      const visionInfo: textRecognition.VisionInfo = { pixelMap };
      const config: textRecognition.TextRecognitionConfiguration = {
        isDirectionDetectionSupported: true,
      };
      const result = await textRecognition.recognizeText(visionInfo, config);
      return (result.value ?? '').trim();
    } finally {
      if (pixelMap) {
        await pixelMap.release();
      }
      await source.release();
    }
  }

  async recognizeBase64Scratch(base64Data: string): Promise<string> {
    const clean = base64Data.includes(',') ? base64Data.split(',')[1] : base64Data;
    const buf = utilDecodeBase64(clean);
    const source = image.createImageSource(buf);
    let pixelMap: image.PixelMap | undefined;
    try {
      pixelMap = await source.createPixelMap();
      const result = await textRecognition.recognizeText({ pixelMap });
      return (result.value ?? '').trim();
    } finally {
      if (pixelMap) {
        await pixelMap.release();
      }
      await source.release();
    }
  }

  getHealth(): Record<string, Object> {
    return {
      ready: true,
      engine: 'harmonyos-core-vision-kit',
      modelVersion: 'system-offline',
      busy: this.running,
    };
  }
}

function utilDecodeBase64(b64: string): ArrayBuffer {
  // 使用标准 Base64 解码至 ArrayBuffer（与 @kit.ArkTS util.Base64Helper 等价）。
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const cleaned = b64.replace(/[^A-Za-z0-9+/=]/g, '');
  const len = cleaned.length;
  let padding = 0;
  if (cleaned.endsWith('==')) {
    padding = 2;
  } else if (cleaned.endsWith('=')) {
    padding = 1;
  }
  const byteLen = Math.floor((len * 3) / 4) - padding;
  const bytes = new Uint8Array(byteLen);
  let p = 0;
  for (let i = 0; i < len; i += 4) {
    const n =
      (chars.indexOf(cleaned[i]) << 18) |
      (chars.indexOf(cleaned[i + 1]) << 12) |
      (chars.indexOf(cleaned[i + 2]) << 6) |
      chars.indexOf(cleaned[i + 3]);
    if (p < byteLen) bytes[p++] = (n >> 16) & 0xff;
    if (p < byteLen) bytes[p++] = (n >> 8) & 0xff;
    if (p < byteLen) bytes[p++] = n & 0xff;
  }
  return bytes.buffer;
}

export const ocrService = new OcrServiceImpl();
