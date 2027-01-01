/**
 * StellaJot v0.4.0 统一 Markdown 引擎与零冲突 #标签 解析器（纯函数，无 innerHTML）。
 *
 * 规范要点（见 docs/StellaJot-notes-fusion-design.md §3）：
 * 1. 行首 `# `（后接空白）始终解析为 Markdown 标题，永不误判为标签；
 * 2. 代码块（```）、行内代码（`...`）、URL 锚点、3/6/8 位十六进制色值（#fff / #5B62F6）永不解析为标签；
 * 3. `#标签` + 空格/回车可吸收到结构化 `tags` 数组，保持正文纯净 Markdown；
 * 4. 同一套 Markdown 原文按展示容器提供「卡片轻渲染（compact）」与「长文完整渲染（full）」两档视图。
 */

import { parseChecklistLine, tokenizeUrls } from "./checklist";
import { t } from "./i18n";

export const MAX_TAG_LENGTH = 24;
export const MAX_TAGS_PER_NOTE = 12;

const HEX_COLOR_RE = /^[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3}(?:[0-9a-fA-F]{2})?)?$/;
const HEADING_RE = /^(#{1,3})[ \t]+(.+?)\s*$/;
const BULLET_RE = /^([ \t]*)[-*+][ \t]+(.*)$/;
const ORDERED_RE = /^([ \t]*)(\d+\.)[ \t]+(.*)$/;
const BLOCKQUOTE_RE = /^[ \t]*>[ \t]?(.*)$/;
const HR_RE = /^[ \t]*(?:---+|\*\*\*+|___+)[ \t]*$/;
const FENCE_RE = /^[ \t]*```([a-zA-Z0-9_-]*)\s*$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const TRAILING_TAG_PUNCT_RE = /[.,;:!?，。；：！？、）)】」》'"]+$/;

export interface ExtractedHeading {
  heading: string | null;
  bodyWithoutHeading: string;
  fromBodyFirstLine: boolean;
}

/**
 * 标题提取规则（§4.1 / §6.1）：
 * - 显式 title 非空：直接作为标题（若正文首行与 `# title` 完全相同则去重，避免贴纸/长文上下重复）；
 * - 显式 title 为空但正文首行为 `# 标题`（H1-H3）：提取为虚拟标题并从正文渲染跳过首行；
 * - 无标题时返回 `heading: null`，绝不把正文第一句强行复制到顶栏。
 */
export function extractNoteHeading(
  title: string | null | undefined,
  body: string,
): ExtractedHeading {
  const explicit = (title ?? "").trim();
  const normalizedBody = body.replace(/\r\n/g, "\n");
  const lines = normalizedBody.split("\n");
  const firstLine = lines[0] ?? "";
  const firstHeadingMatch = HEADING_RE.exec(firstLine);

  if (explicit.length > 0) {
    if (firstHeadingMatch && (firstHeadingMatch[2] ?? "").trim() === explicit) {
      let startIdx = 1;
      if (lines[startIdx]?.trim() === "") startIdx += 1;
      return {
        heading: explicit,
        bodyWithoutHeading: lines.slice(startIdx).join("\n"),
        fromBodyFirstLine: false,
      };
    }
    return {
      heading: explicit,
      bodyWithoutHeading: normalizedBody,
      fromBodyFirstLine: false,
    };
  }

  if (firstHeadingMatch) {
    const heading = (firstHeadingMatch[2] ?? "").trim();
    if (heading.length > 0) {
      let startIdx = 1;
      if (lines[startIdx]?.trim() === "") startIdx += 1;
      return {
        heading,
        bodyWithoutHeading: lines.slice(startIdx).join("\n"),
        fromBodyFirstLine: true,
      };
    }
  }

  return {
    heading: null,
    bodyWithoutHeading: normalizedBody,
    fromBodyFirstLine: false,
  };
}

export function cleanTagToken(raw: string): string {
  return raw
    .trim()
    .replace(/^#+/, "")
    .replace(TRAILING_TAG_PUNCT_RE, "")
    .trim();
}

export function isValidTagName(raw: string): boolean {
  const cleaned = cleanTagToken(raw);
  if (!cleaned) return false;
  if (/[\s#`]/.test(cleaned)) return false;
  if (Array.from(cleaned).length > MAX_TAG_LENGTH) return false;
  if (HEX_COLOR_RE.test(cleaned)) return false;
  return true;
}

export function normalizeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    if (!isValidTagName(raw)) continue;
    const cleaned = cleanTagToken(raw);
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= MAX_TAGS_PER_NOTE) break;
  }
  return out;
}

function isInsideFencedCodeBefore(text: string, offset: number): boolean {
  const before = text.slice(0, offset);
  const lines = before.split("\n");
  let inside = false;
  for (let i = 0; i < lines.length - 1; i++) {
    if (FENCE_RE.test(lines[i] ?? "")) {
      inside = !inside;
    }
  }
  return inside;
}

function isInsideInlineCodeOnLine(lineBefore: string): boolean {
  let backticks = 0;
  for (let i = 0; i < lineBefore.length; i++) {
    if (lineBefore[i] === "`") backticks += 1;
  }
  return backticks % 2 === 1;
}

export interface AbsorbedTagResult {
  tag: string;
  nextText: string;
  nextCaret: number;
}

/**
 * 检查光标紧前方是否为合法的 `#标签`（在按下空格或回车时调用）。
 * 若命中，则从正文中吸收移除 `#标签` 并返回规范化标签名，避免正文残留噪声。
 */
export function absorbTrailingTagToken(
  text: string,
  caret: number,
): AbsorbedTagResult | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  if (isInsideFencedCodeBefore(text, safeCaret)) return null;

  const lineStart = text.lastIndexOf("\n", Math.max(0, safeCaret - 1)) + 1;
  const lineBeforeCaret = text.slice(lineStart, safeCaret);
  const match = /(^|[\s\u3000])#([^\s#`]+)$/.exec(lineBeforeCaret);
  if (!match) return null;

  const prefixSpace = match[1] ?? "";
  const rawToken = match[2] ?? "";
  const hashOffsetInLine = match.index + prefixSpace.length;
  const beforeHashOnLine = lineBeforeCaret.slice(0, hashOffsetInLine);
  if (isInsideInlineCodeOnLine(beforeHashOnLine)) return null;

  if (!isValidTagName(rawToken)) return null;
  const tag = cleanTagToken(rawToken);
  const hashAbsolute = lineStart + hashOffsetInLine;
  const removeStart =
    prefixSpace.length > 0 && hashAbsolute === safeCaret - rawToken.length - 1
      ? hashAbsolute - prefixSpace.length
      : hashAbsolute;

  const before = text.slice(0, removeStart);
  const after = text.slice(safeCaret);
  const needsSingleSpace =
    prefixSpace.length > 0 &&
    before.length > 0 &&
    !before.endsWith("\n") &&
    after.length > 0 &&
    !/^\s/.test(after);
  const spacer = needsSingleSpace ? " " : "";
  const nextText = `${before}${spacer}${after}`;
  const nextCaret = before.length + spacer.length;
  return { tag, nextText, nextCaret };
}

/**
 * 获取当前正在输入的 `#前缀`（用于实时标签补全建议），不在代码/URL/标题内时返回前缀字符串。
 */
export function detectActiveTagQuery(
  text: string,
  caret: number,
): { query: string; start: number; end: number } | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  if (isInsideFencedCodeBefore(text, safeCaret)) return null;
  const lineStart = text.lastIndexOf("\n", Math.max(0, safeCaret - 1)) + 1;
  const lineBeforeCaret = text.slice(lineStart, safeCaret);
  const match = /(^|[\s\u3000])#([^\s#`]{0,24})$/.exec(lineBeforeCaret);
  if (!match) return null;
  const prefixSpace = match[1] ?? "";
  const query = match[2] ?? "";
  const hashOffsetInLine = match.index + prefixSpace.length;
  if (isInsideInlineCodeOnLine(lineBeforeCaret.slice(0, hashOffsetInLine))) return null;
  if (query && HEX_COLOR_RE.test(query)) return null;
  return {
    query,
    start: lineStart + hashOffsetInLine,
    end: safeCaret,
  };
}

/**
 * 从历史或导入文本中安全提取全部行内 `#标签`（跳过代码块、行内代码、URL 锚点、标题与色值）。
 */
export function extractInlineTags(text: string): string[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let insideFence = false;
  const found: string[] = [];

  for (const line of lines) {
    if (FENCE_RE.test(line)) {
      insideFence = !insideFence;
      continue;
    }
    if (insideFence) continue;

    // 剥离行内代码段与 URL 后再扫描标签，彻底杜绝误伤
    const sanitized = line
      .replace(/`[^`]*`/g, " ")
      .replace(/https?:\/\/[^\s<>"'`]+/gi, " ");
    const re = /(^|[\s\u3000])#([^\s#`.,;:!?，。；：！？、）)】」》'"]+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(sanitized)) !== null) {
      const candidate = m[2] ?? "";
      if (isValidTagName(candidate)) {
        found.push(cleanTagToken(candidate));
      }
    }
  }
  return normalizeTags(found);
}

// ---------------------------------------------------------------- Markdown AST

export type InlineToken =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "strong"; children: InlineToken[] }
  | { type: "em"; children: InlineToken[] }
  | { type: "strike"; children: InlineToken[] }
  | { type: "link"; label: string; url: string };

export type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3; text: string; lineIndex: number }
  | {
      type: "checklist";
      checked: boolean;
      text: string;
      lineIndex: number;
      rawStart: number;
      prefixLength: number;
    }
  | { type: "bullet"; text: string; indent: number; lineIndex: number }
  | { type: "ordered"; marker: string; text: string; indent: number; lineIndex: number }
  | { type: "blockquote"; lines: Array<{ text: string; lineIndex: number }> }
  | {
      type: "codeblock";
      lang: string;
      code: string;
      lineCount: number;
      startLine: number;
      endLine: number;
    }
  | {
      type: "table";
      headers: string[];
      rows: string[][];
      startLine: number;
      endLine: number;
    }
  | { type: "hr"; lineIndex: number }
  | {
      type: "paragraph";
      lines: Array<{ text: string; lineIndex: number; rawStart: number }>;
    };

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

/**
 * 将纯文本 Markdown 解析为安全的块级结构，每条保留原始 0-based `lineIndex`（供清单精确回写）。
 * `lineIndexOffset` 用于在跳过首行标题后保持行号与原始 `note.body` 100% 对齐。
 */
export function parseMarkdownBlocks(text: string, lineIndexOffset = 0): MarkdownBlock[] {
  const normalized = text.replace(/\r\n/g, "\n");
  const rawLines = normalized.split("\n");
  const blocks: MarkdownBlock[] = [];

  const lineStarts: number[] = [];
  let cursor = 0;
  for (const line of rawLines) {
    lineStarts.push(cursor);
    cursor += line.length + 1;
  }

  let i = 0;
  while (i < rawLines.length) {
    const line = rawLines[i] ?? "";
    const absLine = i + lineIndexOffset;

    if (line.trim() === "") {
      i += 1;
      continue;
    }

    // 1. 围栏代码块 ```
    const fenceOpen = FENCE_RE.exec(line);
    if (fenceOpen) {
      const lang = (fenceOpen[1] ?? "").trim();
      const startLine = absLine;
      const codeLines: string[] = [];
      i += 1;
      while (i < rawLines.length && !FENCE_RE.test(rawLines[i] ?? "")) {
        codeLines.push(rawLines[i] ?? "");
        i += 1;
      }
      const endLine = i < rawLines.length ? i + lineIndexOffset : rawLines.length - 1 + lineIndexOffset;
      if (i < rawLines.length) i += 1; // consume closing fence
      blocks.push({
        type: "codeblock",
        lang,
        code: codeLines.join("\n"),
        lineCount: codeLines.length,
        startLine,
        endLine,
      });
      continue;
    }

    // 2. 分割线 --- / *** / ___
    if (HR_RE.test(line)) {
      blocks.push({ type: "hr", lineIndex: absLine });
      i += 1;
      continue;
    }

    // 3. 标题 # / ## / ###
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const level = Math.min(3, Math.max(1, (headingMatch[1] ?? "#").length)) as 1 | 2 | 3;
      blocks.push({
        type: "heading",
        level,
        text: (headingMatch[2] ?? "").trim(),
        lineIndex: absLine,
      });
      i += 1;
      continue;
    }

    // 4. 清单项 - [ ] / - [x]（优先于普通无序列表）
    const checkMatch = parseChecklistLine(line);
    if (checkMatch) {
      const fullMatch = /^([ \t]*-\s+\[)([ xX])(\]\s?)(.*)$/.exec(line);
      const checked = fullMatch ? (fullMatch[2] ?? "").toLowerCase() === "x" : false;
      const prefixLength = fullMatch
        ? (fullMatch[1] ?? "").length + (fullMatch[2] ?? "").length + (fullMatch[3] ?? "").length
        : line.length;
      const content = fullMatch ? fullMatch[4] ?? "" : "";
      blocks.push({
        type: "checklist",
        checked,
        text: content,
        lineIndex: absLine,
        rawStart: lineStarts[i] ?? 0,
        prefixLength,
      });
      i += 1;
      continue;
    }

    // 5. 轻量表格（header + separator + rows）
    if (
      line.includes("|") &&
      i + 1 < rawLines.length &&
      TABLE_SEP_RE.test(rawLines[i + 1] ?? "")
    ) {
      const startLine = absLine;
      const headers = splitTableRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < rawLines.length && (rawLines[i] ?? "").includes("|") && (rawLines[i] ?? "").trim() !== "") {
        rows.push(splitTableRow(rawLines[i] ?? ""));
        i += 1;
      }
      blocks.push({
        type: "table",
        headers,
        rows,
        startLine,
        endLine: i - 1 + lineIndexOffset,
      });
      continue;
    }

    // 6. 引用块 >
    const quoteMatch = BLOCKQUOTE_RE.exec(line);
    if (quoteMatch) {
      const quoteLines: Array<{ text: string; lineIndex: number }> = [];
      while (i < rawLines.length) {
        const qm = BLOCKQUOTE_RE.exec(rawLines[i] ?? "");
        if (!qm) break;
        quoteLines.push({ text: qm[1] ?? "", lineIndex: i + lineIndexOffset });
        i += 1;
      }
      blocks.push({ type: "blockquote", lines: quoteLines });
      continue;
    }

    // 7. 无序列表 - / * / +
    const bulletMatch = BULLET_RE.exec(line);
    if (bulletMatch) {
      const indentSpaces = (bulletMatch[1] ?? "").replace(/\t/g, "  ").length;
      blocks.push({
        type: "bullet",
        text: bulletMatch[2] ?? "",
        indent: Math.min(3, Math.floor(indentSpaces / 2)),
        lineIndex: absLine,
      });
      i += 1;
      continue;
    }

    // 8. 有序列表 1.
    const orderedMatch = ORDERED_RE.exec(line);
    if (orderedMatch) {
      const indentSpaces = (orderedMatch[1] ?? "").replace(/\t/g, "  ").length;
      blocks.push({
        type: "ordered",
        marker: orderedMatch[2] ?? "1.",
        text: orderedMatch[3] ?? "",
        indent: Math.min(3, Math.floor(indentSpaces / 2)),
        lineIndex: absLine,
      });
      i += 1;
      continue;
    }

    // 9. 普通段落（合并连续普通文本行）
    const paraLines: Array<{ text: string; lineIndex: number; rawStart: number }> = [];
    while (i < rawLines.length) {
      const cur = rawLines[i] ?? "";
      if (
        cur.trim() === "" ||
        FENCE_RE.test(cur) ||
        HR_RE.test(cur) ||
        HEADING_RE.test(cur) ||
        parseChecklistLine(cur) !== null ||
        BLOCKQUOTE_RE.test(cur) ||
        BULLET_RE.test(cur) ||
        ORDERED_RE.test(cur) ||
        (cur.includes("|") && i + 1 < rawLines.length && TABLE_SEP_RE.test(rawLines[i + 1] ?? ""))
      ) {
        break;
      }
      paraLines.push({
        text: cur,
        lineIndex: i + lineIndexOffset,
        rawStart: lineStarts[i] ?? 0,
      });
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({ type: "paragraph", lines: paraLines });
    }
  }

  return blocks;
}

const INLINE_PATTERN_SOURCE =
  "(`[^`\\n]+`)|(\\[([^\\]]+)\\]\\((https?:\\/\\/[^\\s)]+)\\))|(\\*\\*([^*\\n]+)\\*\\*)|(__([^_\\n]+)__)|(~~([^~\\n]+)~~)|(\\*([^*\\n]+)\\*)";

function tokenizePlainWithUrls(text: string): InlineToken[] {
  const segs = tokenizeUrls(text, 0);
  return segs
    .filter((seg) => (seg.type === "url" ? seg.url.length > 0 : seg.text.length > 0))
    .map((seg) =>
      seg.type === "url"
        ? ({ type: "link", label: seg.display, url: seg.url } as InlineToken)
        : ({ type: "text", text: seg.text } as InlineToken),
    );
}

export function parseInlineMarkdown(text: string, depth = 0): InlineToken[] {
  if (!text) return [];
  if (depth > 2) return tokenizePlainWithUrls(text);

  const tokens: InlineToken[] = [];
  const inlineRe = new RegExp(INLINE_PATTERN_SOURCE, "g");
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = inlineRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(...tokenizePlainWithUrls(text.slice(lastIndex, match.index)));
    }
    if (match[1]) {
      tokens.push({ type: "code", text: match[1].slice(1, -1) });
    } else if (match[2] && match[3] && match[4]) {
      tokens.push({ type: "link", label: match[3], url: match[4] });
    } else if (match[5] && match[6]) {
      tokens.push({ type: "strong", children: parseInlineMarkdown(match[6], depth + 1) });
    } else if (match[7] && match[8]) {
      tokens.push({ type: "strong", children: parseInlineMarkdown(match[8], depth + 1) });
    } else if (match[9] && match[10]) {
      tokens.push({ type: "strike", children: parseInlineMarkdown(match[10], depth + 1) });
    } else if (match[11] && match[12]) {
      tokens.push({ type: "em", children: parseInlineMarkdown(match[12], depth + 1) });
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    tokens.push(...tokenizePlainWithUrls(text.slice(lastIndex)));
  }
  return tokens;
}

export function hasMarkdownFormatting(text: string): boolean {
  if (!text) return false;
  return (
    /(^|\n)[ \t]*(?:#{1,3}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+\.[ \t]+|```|---+|\*\*\*+)/.test(text) ||
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\[[^\]]+\]\(https?:\/\/)/.test(text)
  );
}

export type MarkdownFormatAction = "heading" | "bold" | "italic" | "quote" | "code" | "codeblock";

export function applyMarkdownFormat(
  text: string,
  selStart: number,
  selEnd: number,
  action: MarkdownFormatAction,
): { nextText: string; nextStart: number; nextEnd: number } {
  const s = Math.max(0, Math.min(selStart, text.length));
  const e = Math.max(s, Math.min(selEnd, text.length));
  const selected = text.slice(s, e);

  if (action === "bold" || action === "italic" || action === "code") {
    const marker = action === "bold" ? "**" : action === "italic" ? "*" : "`";
    const inner =
      selected ||
      (action === "bold"
        ? t("加粗文本", "Bold text")
        : action === "italic"
          ? t("斜体文本", "Italic text")
          : "code");
    const nextText = `${text.slice(0, s)}${marker}${inner}${marker}${text.slice(e)}`;
    return {
      nextText,
      nextStart: s + marker.length,
      nextEnd: s + marker.length + inner.length,
    };
  }

  if (action === "codeblock") {
    const inner = selected || t("// 代码片段", "// code snippet");
    const prefix = s > 0 && text[s - 1] !== "\n" ? "\n```\n" : "```\n";
    const suffix = e < text.length && text[e] !== "\n" ? "\n```\n" : "\n```";
    const nextText = `${text.slice(0, s)}${prefix}${inner}${suffix}${text.slice(e)}`;
    return {
      nextText,
      nextStart: s + prefix.length,
      nextEnd: s + prefix.length + inner.length,
    };
  }

  // 行级前缀（heading / quote）
  const lineStart = text.lastIndexOf("\n", Math.max(0, s - 1)) + 1;
  const prefix = action === "heading" ? "## " : "> ";
  const lineText = text.slice(lineStart);
  if (lineText.startsWith(prefix)) {
    const nextText = `${text.slice(0, lineStart)}${lineText.slice(prefix.length)}`;
    return {
      nextText,
      nextStart: Math.max(lineStart, s - prefix.length),
      nextEnd: Math.max(lineStart, e - prefix.length),
    };
  }
  const nextText = `${text.slice(0, lineStart)}${prefix}${lineText}`;
  return {
    nextText,
    nextStart: s + prefix.length,
    nextEnd: e + prefix.length,
  };
}
