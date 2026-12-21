/**
 * 输入框手输独立命令识别（v1.3 阶段 A）。
 *
 * 规则：
 * - 截图命令：`/.`，斜杠接受 `/`、`／`，点接受 `.`、`．`、`。`（六种全半角组合）。
 * - 助手命令：`//`，两个斜杠均接受 `/`、`／`（全半角混输）。
 * - 只匹配空输入或新行行首；只消费命令本身的 2 个字符。
 * - 调用方负责只对“手输/输入法上屏”调用；粘贴、拖入、网址、路径不触发。
 */

export type LeadingCommandKind = "assistant" | "screenshot";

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

function commandAtLineStart(line: string, localizer: "assistant" | null): LeadingCommandKind | null {
  if (line.length < 2) return null;
  const first = line.charAt(0);
  const second = line.charAt(1);
  if (isSlash(first) && isScreenshotDot(second)) return "screenshot";
  if (localizer !== null && isSlash(first) && isSlash(second)) return "assistant";
  return null;
}

function linePrefixAt(text: string, lineStart: number): string {
  return text.slice(lineStart, lineStart + 2);
}

/**
 * 在一次手输（或输入法上屏）后检测是否刚完成行首命令。
 * `previous` 是本次输入前文本，`next` 是输入后文本；只在 `next` 中新增完成的命令行触发。
 */
export function detectTypedCommand(
  previous: string,
  next: string,
  aiMode: "smart" | "ondemand" | "local" = "local",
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
  const mode = aiMode === "local" ? null : "assistant";
  const kind = commandAtLineStart(linePrefixAt(next, lineStart), mode);
  if (kind && !commandAtLineStart(linePrefixAt(previous, lineStart), mode)) {
    return {
      kind, lineStart, length: 2, caret: lineStart,
      nextText: next.slice(0, lineStart) + next.slice(lineStart + 2),
    };
  }
  return null;
}

/** 只判断某段文本是否以完整命令开头（用于测试和诊断）。 */
export function commandAtStart(text: string, aiMode: "smart" | "ondemand" | "local" = "smart"): LeadingCommandKind | null {
  const end = text.indexOf("\n");
  const firstLine = end === -1 ? text : text.slice(0, end);
  return commandAtLineStart(firstLine, aiMode !== "local" ? "assistant" : null);
}

export const SCREENSHOT_COMMAND_VARIANTS = ["/.", "/．", "/。", "／.", "／．", "／。"] as const;
export const ASSISTANT_COMMAND_VARIANTS = ["//", "／/", "/／", "／／"] as const;

export { linePrefixAt };
