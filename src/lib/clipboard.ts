import { api } from "../ipc/client";

/** 剪贴板公共工具：复制文本到剪贴板（仅由用户点击触发）；返回是否成功。 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 剪贴板不可用时由调用方提示用户手动复制
  }
  return false;
}

async function rasterizeToPngDataUrl(dataUrl: string): Promise<string> {
  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const element = new Image();
    element.onload = () => resolve(element);
    element.onerror = () => reject(new Error("图片加载失败，无法复制"));
    element.src = dataUrl;
  });
  const width = image.naturalWidth;
  const height = image.naturalHeight;
  if (width <= 0 || height <= 0) {
    throw new Error("图片尺寸无效，无法复制");
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) {
    throw new Error("当前环境无法转换图片格式");
  }
  context.drawImage(image, 0, 0, width, height);
  return canvas.toDataURL("image/png");
}

/**
 * 复制图片到系统剪贴板（仅由用户点击触发）。
 * Windows 后端仅接受 PNG，JPEG/WebP 等预览图会先在本机 Canvas 转为 PNG 再写入。
 */
export async function copyImageDataUrl(dataUrl: string): Promise<boolean> {
  const trimmed = dataUrl.trim();
  if (!trimmed.startsWith("data:image/")) {
    throw new Error("图片数据无效，无法复制");
  }
  const pngDataUrl = trimmed.startsWith("data:image/png;base64,")
    ? trimmed
    : await rasterizeToPngDataUrl(trimmed);
  return api.copyImageToClipboard(pngDataUrl);
}
