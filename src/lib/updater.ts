/** v0.2.2 应用内更新：设置读取、展示文案与镜像前缀输入校验。 */

import type { SettingEntry, UpdaterStatus } from "../ipc/types";
import { parseJsonSafe } from "./errors";

export const UPDATER_RELEASE_URL = "https://github.com/Sandyzzx/StellaJot/releases/latest";
export const UPDATER_AUTO_CHECK_DELAY_MS = 8000;

export type UpdaterSource = "auto" | "atomgit" | "github" | "custom";

function readSettingValue(entries: SettingEntry[], key: string): unknown {
  const entry = entries.find((item) => item.key === key);
  if (!entry) return undefined;
  return parseJsonSafe<unknown>(entry.valueJson, entry.valueJson);
}

export function isUpdaterAutoCheckEnabled(entries: SettingEntry[]): boolean {
  const value = readSettingValue(entries, "updater.auto_check");
  return value === true || value === "true" || value === 1;
}

export function normalizeUpdaterSource(raw: unknown): UpdaterSource {
  if (raw === "atomgit" || raw === "github" || raw === "custom") return raw;
  return "auto";
}

export function updaterSourceLabel(source: string | null | undefined): string {
  switch (source) {
    case "atomgit":
      return "AtomGit 国内镜像";
    case "github":
      return "GitHub 官方源";
    case "custom":
      return "自定义镜像";
    default:
      return "自动（国内优先）";
  }
}

export function formatUpdaterBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${Math.round(bytes)} B`;
}

export function updaterPackageKindLabel(kind: string | null | undefined): string {
  return kind === "core" ? "仅更新主程序" : "完整更新";
}

export function formatUpdaterPackage(
  kind: string | null | undefined,
  bytes: number | null | undefined,
): string {
  const label = updaterPackageKindLabel(kind);
  if (typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0) {
    return `${label} · ${formatUpdaterBytes(bytes)}`;
  }
  return label;
}

export function summarizeUpdaterNotes(
  notes: string | null | undefined,
  maxLength = 160,
): string {
  const cleaned = (notes ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/^[#>*\-\s]+/, "").trim())
    .filter(Boolean)
    .join(" ");
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, maxLength).trimEnd()}…`;
}

export function updaterProgressPercent(status: UpdaterStatus): number {
  const total = status.totalBytes ?? status.packageBytes ?? 0;
  if (!Number.isFinite(total) || total <= 0) return 0;
  const downloaded = Math.max(0, Math.min(status.downloadedBytes ?? 0, total));
  return Math.max(0, Math.min(100, Math.round((downloaded / total) * 100)));
}

export function updaterGuardBlocked(status: UpdaterStatus): boolean {
  return status.devBuild || !status.installDirWritable || !status.canApply;
}

export function updaterGuardMessage(status: UpdaterStatus): string {
  if (status.devBuild) {
    return "当前为开发态或工作区不干净，无法自动替换；请前往 GitHub Releases 页面手动下载覆盖。";
  }
  return "当前程序目录不可写，无法自动替换；请前往 GitHub Releases 页面手动下载覆盖。";
}

export function validateMirrorPrefixInput(
  raw: string,
): { ok: true; value: string } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: "" };
  if (
    !trimmed.startsWith("https://") ||
    trimmed.length > 512 ||
    /\s/.test(trimmed) ||
    /[\u0000-\u001f]/.test(trimmed)
  ) {
    return {
      ok: false,
      message: "下载加速镜像必须以 https:// 开头，且不能包含空白字符。",
    };
  }
  const host = trimmed.slice("https://".length).split(/[/?#]/, 1)[0] ?? "";
  if (!host) {
    return { ok: false, message: "请输入有效的 https:// 镜像前缀地址。" };
  }
  return { ok: true, value: trimmed };
}
