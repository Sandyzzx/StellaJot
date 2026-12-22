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
