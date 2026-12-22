/**
 * 输入框手输独立命令识别（v1.3 阶段 A；第一阶段已移除内置助手）。
 *
 * 规则：
 * - 截图命令：`/.`，斜杠接受 `/`、`／`，点接受 `.`、`．`、`。`（六种全半角组合）。
 * - `//`（含 `／／`、`／/`、`/／` 全半角变体）不再触发任何命令，恢复为普通文本。
 * - 只匹配空输入或新行行首；只消费命令本身的 2 个字符。
 * - 调用方负责只对“手输/输入法上屏”调用；粘贴、拖入、网址、路径不触发。
 */

export type LeadingCommandKind = "screenshot";

export interface LeadingCommandMatch {
  kind: LeadingCommandKind;
  /** 命令行首字符在文本中的 UTF-16 下标。 */
  lineStart: number;
  /** 命令固定消费 2 个字符。 */
  length: 2;
  /** 消费命令后的完整文本。 */
  nextText: string;
  /** 命令后的光标位置。 */
  caret: number;
}

function isSlash(ch: string): boolean {
  return ch === "/" || ch === "／";
}

function isScreenshotDot(ch: string): boolean {
  return ch === "." || ch === "．" || ch === "。";
}

function screenshotAtLineStart(line: string): LeadingCommandKind | null {
  if (line.length < 2) return null;
  return isSlash(line.charAt(0)) && isScreenshotDot(line.charAt(1)) ? "screenshot" : null;
}

function linePrefixAt(text: string, lineStart: number): string {
  return text.slice(lineStart, lineStart + 2);
}

/**
 * 在一次手输（或输入法上屏）后检测是否刚完成行首截图命令。
 * `previous` 是本次输入前文本，`next` 是输入后文本；只在 `next` 中新增完成的命令时触发。
 * 第三个参数仅为兼容旧调用保留，不再具有任何助手语义。
 */
export function detectTypedCommand(
  previous: string,
  next: string,
  _legacyMode?: string,
): LeadingCommandMatch | null {
  if (previous === next || next.length < 2) return null;
  // 仅检查这次输入改变的位置。上一行加字不能激活原有的路径或注释。
  let start = 0;
  while (start < previous.length && start < next.length && previous[start] === next[start]) start++;
  let end = next.length;
  let oldEnd = previous.length;
  while (oldEnd > start && end > start && previous[oldEnd - 1] === next[end - 1]) {
    oldEnd--;
    end--;
  }
  if (end <= start) return null;
  const lineStart = start === 0 ? 0 : next.lastIndexOf("\n", start - 1) + 1;
  if (start > lineStart + 1 || end < lineStart + 2) return null;
  const kind = screenshotAtLineStart(linePrefixAt(next, lineStart));
  if (kind && !screenshotAtLineStart(linePrefixAt(previous, lineStart))) {
    return {
      kind,
      lineStart,
      length: 2,
      caret: lineStart,
      nextText: next.slice(0, lineStart) + next.slice(lineStart + 2),
    };
  }
  return null;
}

/** 只判断某段文本是否以完整截图命令开头（用于测试和诊断）。`//` 永远返回 null。 */
export function commandAtStart(text: string, _legacyMode?: string): LeadingCommandKind | null {
  const end = text.indexOf("\n");
  const firstLine = end === -1 ? text : text.slice(0, end);
  return screenshotAtLineStart(firstLine);
}

export const SCREENSHOT_COMMAND_VARIANTS = ["/.", "/．", "/。", "／.", "／．", "／。"] as const;

export { linePrefixAt };
