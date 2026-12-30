/**
 * v0.3.0 §4.3 便签内清单与 §4.4 网址解析工具（纯函数，保留 Markdown 原文存储）。
 */
import { insertNewlineAtSelection } from "./editorKeys";

export type LineSegment =
  | { type: "text"; text: string; rawStart: number }
  | { type: "url"; url: string; display: string; rawStart: number };

export interface ParsedNoteLine {
  lineIndex: number;
  rawStart: number;
  rawEnd: number;
  kind: "text" | "checklist";
  checked: boolean;
  /** `- [ ] ` / `- [x] ` 前缀在原文中占用的字符数（普通文本为 0）。 */
  prefixLength: number;
  content: string;
  segments: LineSegment[];
}

const CHECKLIST_RE = /^([ \t]*-\s+\[)([ xX])(\]\s)(.*)$/;
const CHECKLIST_EMPTY_RE = /^([ \t]*-\s+\[[ xX]\]\s*)$/;

export function parseChecklistLine(line: string): RegExpExecArray | null {
  return CHECKLIST_RE.exec(line) ?? CHECKLIST_EMPTY_RE.exec(line);
}
const URL_RE = /https?:\/\/[^\s<>"'`\u3000-\u303F\uFF00-\uFFEF\u4E00-\u9FFF]+/gi;
const TRAILING_PUNCT_RE = /[。，、；：！？）》】」'".,;:!?]+$/;

function trimUrlCandidate(raw: string): string {
  let candidate = raw;
  // 去掉句末常见非网址标点；若末尾是 `)`，仅在右括号多余左括号时剥离，保护维基百科类链接。
  while (candidate.length > 0) {
    const stripped = candidate.replace(TRAILING_PUNCT_RE, "");
    if (stripped !== candidate) {
      candidate = stripped;
      continue;
    }
    if (candidate.endsWith(")")) {
      const opens = (candidate.match(/\(/g) ?? []).length;
      const closes = (candidate.match(/\)/g) ?? []).length;
      if (closes > opens) {
        candidate = candidate.slice(0, -1);
        continue;
      }
    }
    if (candidate.endsWith("]")) {
      const opens = (candidate.match(/\[/g) ?? []).length;
      const closes = (candidate.match(/\]/g) ?? []).length;
      if (closes > opens) {
        candidate = candidate.slice(0, -1);
        continue;
      }
    }
    if (candidate.endsWith("}")) {
      const opens = (candidate.match(/\{/g) ?? []).length;
      const closes = (candidate.match(/\}/g) ?? []).length;
      if (closes > opens) {
        candidate = candidate.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return candidate;
}

export function tokenizeUrls(text: string, baseRawStart: number): LineSegment[] {
  const segments: LineSegment[] = [];
  URL_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_RE.exec(text)) !== null) {
    const start = match.index;
    const rawMatch = match[0];
    const cleanUrl = trimUrlCandidate(rawMatch);
    if (!cleanUrl || cleanUrl.length <= 8) continue;
    if (start > lastIndex) {
      segments.push({
        type: "text",
        text: text.slice(lastIndex, start),
        rawStart: baseRawStart + lastIndex,
      });
    }
    segments.push({
      type: "url",
      url: cleanUrl,
      display: cleanUrl,
      rawStart: baseRawStart + start,
    });
    lastIndex = start + cleanUrl.length;
  }
  if (lastIndex < text.length || segments.length === 0) {
    segments.push({
      type: "text",
      text: text.slice(lastIndex),
      rawStart: baseRawStart + lastIndex,
    });
  }
  return segments;
}

export function parseNoteLines(text: string): ParsedNoteLine[] {
  const rawLines = text.split("\n");
  const result: ParsedNoteLine[] = [];
  let cursor = 0;
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i] ?? "";
    const rawStart = cursor;
    const rawEnd = cursor + raw.length;
    const m = CHECKLIST_RE.exec(raw);
    if (m) {
      const p1 = m[1] ?? "";
      const p2 = m[2] ?? " ";
      const p3 = m[3] ?? "";
      const content = m[4] ?? "";
      const prefixLen = p1.length + p2.length + p3.length;
      result.push({
        lineIndex: i,
        rawStart,
        rawEnd,
        kind: "checklist",
        checked: p2.toLowerCase() === "x",
        prefixLength: prefixLen,
        content,
        segments: tokenizeUrls(content, rawStart + prefixLen),
      });
    } else {
      result.push({
        lineIndex: i,
        rawStart,
        rawEnd,
        kind: "text",
        checked: false,
        prefixLength: 0,
        content: raw,
        segments: tokenizeUrls(raw, rawStart),
      });
    }
    cursor = rawEnd + 1; // +1 for '\n'
  }
  return result;
}

export function hasRichContent(text: string): boolean {
  if (!text) return false;
  if (/^[ \t]*-\s+\[[ xX]\]\s/m.test(text)) return true;
  return /https?:\/\/[^\s<>"'`]+/i.test(text);
}

export function checklistStats(text: string): { total: number; done: number } {
  const lines = parseNoteLines(text);
  let total = 0;
  let done = 0;
  for (const line of lines) {
    if (line.kind === "checklist") {
      total += 1;
      if (line.checked) done += 1;
    }
  }
  return { total, done };
}

/** 按精确行号切换单个清单项状态，绝不按重复文本猜测。 */
export function toggleChecklistLine(
  text: string,
  lineIndex: number,
): { changed: boolean; nextText: string } {
  const rawLines = text.split("\n");
  if (lineIndex < 0 || lineIndex >= rawLines.length) {
    return { changed: false, nextText: text };
  }
  const line = rawLines[lineIndex] ?? "";
  const m = CHECKLIST_RE.exec(line);
  if (!m) {
    return { changed: false, nextText: text };
  }
  const p1 = m[1] ?? "";
  const p2 = m[2] ?? " ";
  const p3 = m[3] ?? "";
  const p4 = m[4] ?? "";
  const nextMark = p2.toLowerCase() === "x" ? " " : "x";
  rawLines[lineIndex] = `${p1}${nextMark}${p3}${p4}`;
  return { changed: true, nextText: rawLines.join("\n") };
}

/** 将当前行或选区内的多行批量转为 `- [ ] ` 清单项（已有清单前缀的行不重复添加）。 */
export function convertSelectionToChecklist(
  text: string,
  selStart: number,
  selEnd: number,
): { nextText: string; nextStart: number; nextEnd: number } {
  const safeStart = Math.max(0, Math.min(selStart, text.length));
  const safeEnd = Math.max(safeStart, Math.min(selEnd, text.length));
  const lines = text.split("\n");

  let offset = 0;
  let firstLine = lines.length - 1;
  let lastLine = 0;
  let found = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const start = offset;
    const end = offset + line.length;
    const intersects =
      safeStart === safeEnd
        ? safeStart >= start && safeStart <= end
        : end >= safeStart && start <= safeEnd;
    if (intersects) {
      if (!found) {
        firstLine = i;
        found = true;
      }
      lastLine = i;
    }
    offset = end + 1;
  }
  if (!found) {
    firstLine = 0;
    lastLine = 0;
  }

  let addedBeforeStart = 0;
  let addedTotal = 0;
  offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const lineStart = offset;
    const line = lines[i] ?? "";
    if (i >= firstLine && i <= lastLine) {
      if (!CHECKLIST_RE.test(line) && !CHECKLIST_EMPTY_RE.test(line)) {
        lines[i] = `- [ ] ${line}`;
        addedTotal += 6;
        if (lineStart <= safeStart) {
          addedBeforeStart += 6;
        }
      }
    }
    offset += line.length + 1;
  }

  return {
    nextText: lines.join("\n"),
    nextStart: safeStart + addedBeforeStart,
    nextEnd: safeEnd + addedTotal,
  };
}

const CHECKLIST_PREFIX_STRIP_RE = /^([ \t]*)-\s+\[[ xX]\]\s?/;
const CHECKLIST_SHORTHAND_RE = /^([ \t]*)(?:\[\s?\]|【\s?】)[\u0020\u3000]$/;

/**
 * 双向切换当前行或选区内多行的清单标记：
 * - 若目标行（多行时忽略纯空行）全已是清单项，则一键移除 `- [ ] ` / `- [x] ` 还原为普通文本；
 * - 否则给目标内所有尚未带清单前缀的行加上 `- [ ] `（单行且为空行时也会直接插入 `- [ ] `）。
 */
export function toggleSelectionChecklist(
  text: string,
  selStart: number,
  selEnd: number,
): { nextText: string; nextStart: number; nextEnd: number; mode: "added" | "removed" } {
  const safeStart = Math.max(0, Math.min(selStart, text.length));
  const safeEnd = Math.max(safeStart, Math.min(selEnd, text.length));
  const lines = text.split("\n");

  let offset = 0;
  let firstLine = 0;
  let lastLine = 0;
  let found = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const start = offset;
    const end = offset + line.length;
    const intersects =
      safeStart === safeEnd
        ? safeStart >= start && safeStart <= end
        : end >= safeStart && start <= safeEnd;
    if (intersects) {
      if (!found) {
        firstLine = i;
        found = true;
      }
      lastLine = i;
    }
    offset = end + 1;
  }

  const singleLine = firstLine === lastLine;
  const candidateIndices: number[] = [];
  for (let i = firstLine; i <= lastLine; i++) {
    const line = lines[i] ?? "";
    if (singleLine || line.trim().length > 0) {
      candidateIndices.push(i);
    }
  }
  const allAlreadyChecklist =
    candidateIndices.length > 0 &&
    candidateIndices.every((idx) => {
      const line = lines[idx] ?? "";
      return CHECKLIST_RE.test(line) || CHECKLIST_EMPTY_RE.test(line);
    });

  let deltaBeforeStart = 0;
  let deltaTotal = 0;
  offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const lineStart = offset;
    const line = lines[i] ?? "";
    if (candidateIndices.includes(i)) {
      if (allAlreadyChecklist) {
        const match = CHECKLIST_PREFIX_STRIP_RE.exec(line);
        if (match) {
          const indent = match[1] ?? "";
          const removedLen = match[0].length - indent.length;
          lines[i] = indent + line.slice(match[0].length);
          deltaTotal -= removedLen;
          if (lineStart < safeStart) {
            deltaBeforeStart -= Math.min(removedLen, safeStart - lineStart);
          }
        }
      } else if (!CHECKLIST_RE.test(line) && !CHECKLIST_EMPTY_RE.test(line)) {
        lines[i] = `- [ ] ${line}`;
        deltaTotal += 6;
        if (lineStart <= safeStart) {
          deltaBeforeStart += 6;
        }
      }
    }
    offset += line.length + 1;
  }

  const nextText = lines.join("\n");
  const nextStart = Math.max(0, Math.min(nextText.length, safeStart + deltaBeforeStart));
  const nextEnd = Math.max(nextStart, Math.min(nextText.length, safeEnd + deltaTotal));
  return {
    nextText,
    nextStart,
    nextEnd,
    mode: allAlreadyChecklist ? "removed" : "added",
  };
}

/** 将便签中所有非空行批量转为 `- [ ] ` 清单项（已有前缀的行跳过，保留空行）。 */
export function convertAllNonEmptyToChecklist(text: string): { nextText: string; changed: boolean } {
  let changed = false;
  const lines = text.split("\n").map((line) => {
    if (line.trim().length === 0) return line;
    if (CHECKLIST_RE.test(line) || CHECKLIST_EMPTY_RE.test(line)) return line;
    changed = true;
    return `- [ ] ${line}`;
  });
  return { nextText: lines.join("\n"), changed };
}

/**
 * 轻量自然输入触发（§4.3 扩展）：
 * 行首键入 `[] ` / `[ ] ` / `【】 ` / `【 】 `（刚新增空格字符时），自动转换为 `- [ ] `。
 * 退格删除或输入法组词期间绝不触发。
 */
export function autoConvertChecklistShorthand(
  prevValue: string,
  nextValue: string,
  caret: number,
): { nextValue: string; caret: number } | null {
  if (nextValue.length <= prevValue.length) return null;
  if (caret <= 0 || caret > nextValue.length) return null;
  const ch = nextValue[caret - 1];
  if (ch !== " " && ch !== "\u3000") return null;
  const lineStart = nextValue.lastIndexOf("\n", caret - 1) + 1;
  const prefix = nextValue.slice(lineStart, caret);
  const match = CHECKLIST_SHORTHAND_RE.exec(prefix);
  if (!match) return null;
  const indent = match[1] ?? "";
  const replacement = `${indent}- [ ] `;
  const updated = nextValue.slice(0, lineStart) + replacement + nextValue.slice(caret);
  return {
    nextValue: updated,
    caret: lineStart + replacement.length,
  };
}

/**
 * 遵守全局键位（便签：Enter / Ctrl+Enter 保存，Shift+Enter 换行；正式笔记：Ctrl+Enter 保存，Enter / Shift+Enter 换行）：
 * - 在非空清单行换行时续出 `- [ ] `；
 * - 在空清单行换行时移除空标记并退出清单；
 * - 其他情况普通换行。
 */
export function insertSmartNewline(
  textarea: HTMLTextAreaElement,
  currentValue: string,
): { nextValue: string; caret: number } {
  const start = textarea.selectionStart ?? currentValue.length;
  const end = textarea.selectionEnd ?? start;
  if (start !== end) {
    return insertNewlineAtSelection(textarea, currentValue);
  }
  const lineStart = currentValue.lastIndexOf("\n", start - 1) + 1;
  const lineEndIdx = currentValue.indexOf("\n", start);
  const lineEnd = lineEndIdx === -1 ? currentValue.length : lineEndIdx;
  const lineText = currentValue.slice(lineStart, lineEnd);

  // 空清单行（例如 `- [ ] `）：移除空标记退出清单
  if (CHECKLIST_EMPTY_RE.test(lineText) && start === lineEnd) {
    const nextValue = `${currentValue.slice(0, lineStart)}${currentValue.slice(lineEnd)}`;
    return { nextValue, caret: lineStart };
  }

  // 非空清单行：换行后自动续出 `- [ ] `
  const m = CHECKLIST_RE.exec(lineText);
  if (
    m &&
    (m[4] ?? "").trim().length > 0 &&
    start >= lineStart + (m[1]?.length ?? 0) + (m[2]?.length ?? 0) + (m[3]?.length ?? 0)
  ) {
    const indent = /^([ \t]*)/.exec(lineText)?.[1] ?? "";
    const insertion = `\n${indent}- [ ] `;
    const nextValue = `${currentValue.slice(0, start)}${insertion}${currentValue.slice(end)}`;
    return { nextValue, caret: start + insertion.length };
  }

  return insertNewlineAtSelection(textarea, currentValue);
}
