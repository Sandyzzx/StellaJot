/**
 * 轻量本地国际化工具：默认简体中文，可在设置中切换 English。
 * 组件直接调用 t("中文原文", "English copy")，默认语言输出与历史文案逐字一致，
 * 从而不破坏既有中文界面与测试断言；语言切换时 App 重渲染并同步全窗口。
 */
export type AppLanguage = "zh-CN" | "en-US";

export const DEFAULT_LANGUAGE: AppLanguage = "zh-CN";

let currentLanguage: AppLanguage = DEFAULT_LANGUAGE;

export function resolveLanguage(value: unknown): AppLanguage {
  if (typeof value !== "string") return DEFAULT_LANGUAGE;
  const normalized = value.trim().toLowerCase();
  if (normalized === "en" || normalized === "en-us" || normalized.startsWith("en-")) {
    return "en-US";
  }
  return "zh-CN";
}

export function getLanguage(): AppLanguage {
  return currentLanguage;
}

export function setLanguage(value: unknown): void {
  currentLanguage = resolveLanguage(value);
  if (typeof document !== "undefined") {
    document.documentElement.lang = currentLanguage;
  }
}

export function isEnglish(): boolean {
  return currentLanguage === "en-US";
}

/** 二语内联翻译：默认中文，English 模式返回英文。 */
export function t(zh: string, en: string): string {
  return currentLanguage === "en-US" ? en : zh;
}
