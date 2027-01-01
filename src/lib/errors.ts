import { IpcError, api } from "../ipc/client";
import { t } from "./i18n";

export function errorText(error: unknown): string {
  if (error instanceof IpcError) {
    return error.currentVersion !== null
      ? t(
          `${error.message}（当前版本 ${error.currentVersion}）`,
          `${error.message} (current version ${error.currentVersion})`,
        )
      : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export function isIpcCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof IpcError && codes.includes(error.code);
}

/** 从剪贴板/拖拽事件中提取图片文件；无图片时返回空数组且不阻止默认文本粘贴。 */
export function extractImageFiles(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  const files: File[] = [];
  if (data.items && data.items.length > 0) {
    for (const item of Array.from(data.items)) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  if (files.length === 0 && data.files && data.files.length > 0) {
    for (const file of Array.from(data.files)) {
      if (file.type.startsWith("image/")) files.push(file);
    }
  }
  return files;
}

/** 把 File/Blob 编码成 data URL（供 `addAttachmentBytes` 提交）。 */
export function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error(t("无法读取图片数据", "Unable to read image data")));
    };
    reader.onerror = () =>
      reject(reader.error ?? new Error(t("读取图片失败", "Failed to read image")));
    reader.readAsDataURL(file);
  });
}

export function clipboardImageName(file: File): string {
  if (file.name && file.name.trim()) return file.name;
  const type = file.type || "image/png";
  const ext = type.split("/")[1]?.replace("jpeg", "jpg") ?? "png";
  return `clipboard-${Date.now()}.${ext}`;
}

/** 通过 operationId 反查批次并真实调用 undo_batch，返回批次 ID。 */
export async function undoOperation(operationId: string): Promise<string> {
  const batchId = await api.getBatchForOperation(operationId);
  if (!batchId) {
    throw new IpcError({
      code: "NOT_FOUND",
      message: t("未找到可撤销的操作批次。", "No undoable operation batch found."),
      currentVersion: null,
      details: null,
    });
  }
  await api.undoBatch(batchId);
  return batchId;
}

export function parseJsonSafe<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}
