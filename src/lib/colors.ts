import type { Note, SettingEntry } from "../ipc/types";
import { parseJsonSafe } from "./errors";

export const NONE_COLOR = "none";

export interface ColorDef {
  id: string;
  name: string;
  hex: string;
  legacy?: boolean;
}

/** v1.3 新色板：稳定颜色 ID，不重解释旧色。 */
export const DEFAULT_COLORS: ColorDef[] = [
  { id: "coral", name: "珊瑚红", hex: "#DF7767" },
  { id: "mint", name: "薄荷绿", hex: "#57AE86" },
  { id: "blue", name: "雾蓝", hex: "#6D9FD4" },
  { id: "amber", name: "杏黄", hex: "#E8B34A" },
];

/** 旧版四套纸色 + 墨色原样保留映射（v1.2 历史记录不重解释）。 */
export const LEGACY_COLORS: ColorDef[] = [
  { id: "ivory", name: "旧·象牙白", hex: "#E9DFC2", legacy: true },
  { id: "mist", name: "旧·雾灰", hex: "#C9D1DA", legacy: true },
  { id: "sage", name: "旧·鼠尾草", hex: "#B7CDB0", legacy: true },
  { id: "apricot", name: "旧·杏黄", hex: "#EBC79F", legacy: true },
  { id: "ink", name: "旧·墨色", hex: "#4A515A", legacy: true },
];

export type ColorDisplayMode = "dot" | "tag";
export type NoteSortMode = "time" | "color" | "manual";

export interface ColorConfig {
  colors: ColorDef[];
  display: ColorDisplayMode;
  sort: NoteSortMode;
}

export function defaultColorConfig(): ColorConfig {
  return {
    colors: DEFAULT_COLORS.map((item) => ({ ...item })),
    display: "dot",
    sort: "time",
  };
}

export function parseColorConfig(entries: SettingEntry[]): ColorConfig {
  const map = new Map(entries.map((entry) => [entry.key, entry.valueJson]));
  const defaults = defaultColorConfig();
  const storedRaw = map.get("notes.colors");
  const stored = storedRaw ? parseJsonSafe<unknown>(storedRaw, null) : null;
  const colors: ColorDef[] = [];
  if (Array.isArray(stored)) {
    for (const item of stored) {
      if (typeof item !== "object" || item === null) continue;
      const record = item as { id?: unknown; name?: unknown };
      if (typeof record.id !== "string") continue;
      const known = DEFAULT_COLORS.find((color) => color.id === record.id);
      if (!known) continue;
      if (colors.some((color) => color.id === known.id)) continue;
      const name = typeof record.name === "string" && record.name.trim() ? record.name.trim() : known.name;
      colors.push({ ...known, name });
    }
  }
  for (const fallback of defaults.colors) {
    if (!colors.some((color) => color.id === fallback.id)) colors.push({ ...fallback });
  }
  const displayRaw = map.get("notes.color_display");
  const displayValue = displayRaw ? parseJsonSafe<unknown>(displayRaw, "dot") : "dot";
  const display: ColorDisplayMode = displayValue === "tag" ? "tag" : "dot";
  const sortRaw = map.get("notes.sort");
  const sortValue = sortRaw ? parseJsonSafe<unknown>(sortRaw, "time") : "time";
  const sort: NoteSortMode =
    sortValue === "color" ? "color" : sortValue === "manual" ? "manual" : "time";
  return { colors, display, sort };
}

export function serializeColors(colors: ColorDef[]): string {
  return JSON.stringify(colors.map((color) => ({ id: color.id, name: color.name })));
}

export function resolveColorDef(colorId: string, colors: ColorDef[]): ColorDef | null {
  if (!colorId || colorId === NONE_COLOR) return null;
  return (
    colors.find((color) => color.id === colorId) ??
    LEGACY_COLORS.find((color) => color.id === colorId) ??
    null
  );
}

export function colorName(colorId: string, colors: ColorDef[]): string {
  if (!colorId || colorId === NONE_COLOR) return "无色";
  const def = resolveColorDef(colorId, colors);
  return def?.name ?? colorId;
}

export function colorHex(colorId: string, colors: ColorDef[]): string | null {
  return resolveColorDef(colorId, colors)?.hex ?? null;
}

function colorRank(colorId: string, colors: ColorDef[]): number {
  if (!colorId || colorId === NONE_COLOR) return 10_000;
  const index = colors.findIndex((color) => color.id === colorId);
  if (index >= 0) return index;
  const legacyIndex = LEGACY_COLORS.findIndex((color) => color.id === colorId);
  if (legacyIndex >= 0) return 100 + legacyIndex;
  return 900;
}

/** 默认按记录时间从新到旧；按颜色时按设置顺序；手动排序时按 sortOrder 升序优先（无值按时间从新到旧）。 */
export function sortNotesForDisplay(notes: Note[], mode: NoteSortMode, colors: ColorDef[]): Note[] {
  const copy = [...notes];
  const byTime = (a: Note, b: Note) => b.createdAt - a.createdAt || b.id.localeCompare(a.id);
  if (mode === "manual") {
    copy.sort((a, b) => {
      const ao = a.sortOrder ?? Number.POSITIVE_INFINITY;
      const bo = b.sortOrder ?? Number.POSITIVE_INFINITY;
      if (ao !== bo) return ao - bo;
      return byTime(a, b);
    });
  } else if (mode === "color") {
    copy.sort(
      (a, b) =>
        colorRank(a.color, colors) - colorRank(b.color, colors) || byTime(a, b),
    );
  } else {
    copy.sort(byTime);
  }
  return copy;
}

export function notePreviewText(note: Note): string {
  const body = note.body.trim();
  if (body) return body;
  return "（空白便签）";
}

export function firstLine(text: string): string {
  const line = text.split(/\r?\n/).find((part) => part.trim().length > 0);
  return line?.trim() ?? "";
}
