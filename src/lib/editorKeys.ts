import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { t } from "./i18n";

export function bodyKeyHint(): string {
  return t("Enter / Ctrl+Enter 保存 · Shift+Enter 换行", "Enter / Ctrl+Enter to save · Shift+Enter for newline");
}

export function noteKeyHint(): string {
  return t("Ctrl+Enter 保存 · Enter / Shift+Enter 换行", "Ctrl+Enter to save · Enter / Shift+Enter for newline");
}

/**
 * 统一正文输入按键判定：
 * - 便签：Enter / Ctrl+Enter 提交保存，Shift+Enter 换行
 * - 正式笔记：Ctrl+Enter 提交保存，Enter / Shift+Enter 换行
 */
export function isCtrlEnterSubmitKey(event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean {
  return (
    event.key === "Enter" &&
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    !event.shiftKey
  );
}

export function isShiftNewlineKey(event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean {
  return (
    event.key === "Enter" &&
    event.shiftKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.metaKey
  );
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
