import type { SettingEntry } from "../ipc/types";
import { parseJsonSafe } from "./errors";
import { t } from "./i18n";

export interface MemoryAccessFlags {
  enabled: boolean;
  recommendEnabled: boolean;
  inputHintEnabled: boolean;
}

function readBoolean(entries: SettingEntry[], key: string, fallback: boolean): boolean {
  const entry = entries.find((item) => item.key === key);
  if (!entry) return fallback;
  const parsed = parseJsonSafe<unknown>(entry.valueJson, entry.valueJson);
  if (parsed === true || parsed === "true" || parsed === 1) return true;
  if (parsed === false || parsed === "false" || parsed === 0) return false;
  return fallback;
}

/**
 * 从设置表解析本地记忆增强的独立开关：
 * - 主动检索：memory.enabled（默认 false）
 * - 被动推荐（查看相关记录与脉络）：memory.recommend_enabled（默认 true）
 * - 停笔轻提示试用：memory.input_hint_enabled（默认 false，受推荐开关约束）
 */
export function resolveMemoryFlags(entries: SettingEntry[]): MemoryAccessFlags {
  const enabled = readBoolean(entries, "memory.enabled", false);
  const recommendEnabled = readBoolean(entries, "memory.recommend_enabled", true);
  const inputHintEnabled = readBoolean(entries, "memory.input_hint_enabled", false);
  return { enabled, recommendEnabled, inputHintEnabled };
}

/** 停笔输入轻提示生效条件（还需增强包已安装，由后端再次校验）。 */
export function isInputHintEnabled(entries: SettingEntry[]): boolean {
  const flags = resolveMemoryFlags(entries);
  return flags.enabled && flags.recommendEnabled && flags.inputHintEnabled;
}

export function sourceKindLabel(kind: string): string {
  switch (kind) {
    case "note":
      return t("便签", "Note");
    case "item":
      return t("提醒", "Reminder");
    case "attachment":
      return t("截图", "Screenshot");
    default:
      return t("记录", "Record");
  }
}

/** 相关记录按日期时间线展示（升序，未定日期最后；同日保持后端相似度顺序）。 */
export function sortByTimeline<T extends { date: string | null }>(items: T[]): T[] {
  return [...items].sort((left, right) => {
    if (left.date && right.date) return left.date.localeCompare(right.date);
    if (left.date) return -1;
    if (right.date) return 1;
    return 0;
  });
}
