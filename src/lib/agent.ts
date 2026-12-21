/** WP-04 个人助手前端共享工具：请求 ID、选区偏移换算、剪贴板与展示标签。 */
import { newOperationId, type TriageCandidate } from "../ipc/types";

/** 预先生成请求 ID：前端可在 `agent_*` 进行中调用 `cancelAgentRequest(requestId)`。 */
export function newRequestId(): string {
  return `req-${newOperationId()}`;
}

/** textarea 的 selectionStart/End 是 UTF-16 码元偏移；Rust 选区锚点按 Unicode 字符计数。 */
export function utf16ToCharOffset(text: string, utf16Offset: number): number {
  return Array.from(text.slice(0, Math.max(0, utf16Offset))).length;
}

/** 复制文本到剪贴板（仅由用户点击触发）；返回是否成功。 */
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

const FACT_CATEGORY_LABELS: Record<string, string> = {
  negation: "否定词",
  hedge: "限定词",
  number: "数字/金额",
  percent: "百分比",
  dateTime: "日期/时间",
};

export function factCategoryLabel(category: string): string {
  return FACT_CATEGORY_LABELS[category] ?? category;
}

export function factKindSymbol(kind: string): string {
  switch (kind) {
    case "removed":
      return "− 缺失";
    case "added":
      return "+ 新增";
    case "changed":
      return "≠ 改动";
    default:
      return kind;
  }
}

export function sourceKindLabel(kind: string): string {
  switch (kind) {
    case "note":
      return "便签";
    case "item":
      return "待办";
    case "attachment":
      return "截图 OCR 文本";
    case "draft":
      return "草稿";
    case "input":
      return "输入文字";
    default:
      return kind;
  }
}

export const STYLE_LABELS: Record<string, string> = {
  natural: "自然",
  concise: "简洁",
  polite: "委婉",
};

export function styleLabel(style: string): string {
  return STYLE_LABELS[style] ?? style;
}

export function candidateScheduleLabel(candidate: TriageCandidate): string {
  const parts: string[] = [];
  if (candidate.date) parts.push(candidate.date);
  if (candidate.time) parts.push(candidate.time);
  if (candidate.dueDay) parts.push(`截止 ${candidate.dueDay}`);
  if (candidate.remind) parts.push("提醒");
  if (candidate.category) parts.push(candidate.category);
  return parts.join(" · ");
}

export type ExplicitAgentKind = "polish" | "translate" | "prep" | "triage";

function stripLeadingPunctuation(text: string): string {
  return text.replace(/^[\s:：,，、]+/, "").trim();
}

/**
 * 仅「润色 / 翻译 / 准备 / 显式分拣」沿用旧的受限指令流程；
 * 其余输入（普通问答、本地搜索、日程、导出、新建/修改提案）统一进入助手临时对话。
 */
export function explicitAgentKind(text: string): ExplicitAgentKind | null {
  const trimmed = text.trim();
  for (const prefix of [
    "帮我翻译这段话",
    "翻译这段话",
    "翻译这句话",
    "帮我翻译一下",
    "帮我翻译",
    "翻译一下",
    "翻译",
  ]) {
    if (trimmed.startsWith(prefix)) return "translate";
  }
  for (const prefix of ["润色这句话", "帮我润色一下", "帮我润色", "润色一下", "润色"]) {
    if (trimmed.startsWith(prefix)) return "polish";
  }
  for (const prefix of ["帮我准备一下", "帮我准备", "准备一下", "准备"]) {
    if (trimmed.startsWith(prefix)) return "prep";
  }
  for (const prefix of ["帮我分拣一下", "帮我分拣", "分拣一下", "分拣"]) {
    if (trimmed.startsWith(prefix) && stripLeadingPunctuation(trimmed.slice(prefix.length)).length > 0) {
      return "triage";
    }
  }
  return null;
}
