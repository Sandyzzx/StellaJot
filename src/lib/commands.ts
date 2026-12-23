/**
 * 斜杠指令识别（v0.2 §1.0 已全部退役）。
 *
 * 规则：
 * - `//`、`/.`、`/。` 及全部全半角变体均作为普通正文保留，不再拦截、吞字符或触发任何功能；
 * - 截图统一由工具栏「截图」按钮触发，保留本地图片选择与离线 OCR。
 */

export type LeadingCommandKind = never;

export interface LeadingCommandMatch {
  kind: LeadingCommandKind;
  lineStart: number;
  length: 2;
  nextText: string;
  caret: number;
}

export function detectTypedCommand(
  _previous: string,
  _next: string,
  _legacyMode?: string,
): LeadingCommandMatch | null {
  return null;
}

export function commandAtStart(_text: string, _legacyMode?: string): LeadingCommandKind | null {
  return null;
}

export const SCREENSHOT_COMMAND_VARIANTS = ["/.", "/．", "/。", "／.", "／．", "／。"] as const;
