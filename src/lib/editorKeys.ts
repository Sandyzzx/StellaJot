import type { KeyboardEvent as ReactKeyboardEvent } from "react";

export const BODY_KEY_HINT = "Enter 保存 · Ctrl+Enter / Shift+Enter 换行";

/**
 * 统一正文输入按键判定（v0.2 §1.0）：
 * - Enter：保存
 * - Ctrl+Enter / Shift+Enter：光标处换行（选中文字时替换选区）
 */
export function isCtrlNewlineKey(event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean {
  return event.key === "Enter" && event.ctrlKey && !event.altKey && !event.metaKey;
}

export function isShiftNewlineKey(event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean {
  return event.key === "Enter" && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
}

export function isPlainEnterSubmitKey(event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean {
  return (
    event.key === "Enter" &&
    !event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey
  );
}

/**
 * 在 textarea 当前光标/选区处插入单个换行符，并返回更新后的正文与新光标位置。
 */
export function insertNewlineAtSelection(
  textarea: HTMLTextAreaElement,
  currentValue: string,
): { nextValue: string; caret: number } {
  const start = textarea.selectionStart ?? currentValue.length;
  const end = textarea.selectionEnd ?? start;
  const nextValue = `${currentValue.slice(0, start)}\n${currentValue.slice(end)}`;
  return { nextValue, caret: start + 1 };
}
