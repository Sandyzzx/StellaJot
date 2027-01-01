import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_LANGUAGE, getLanguage, resolveLanguage, setLanguage, t } from "../lib/i18n";

describe("i18n 中英文基础能力", () => {
  afterEach(() => {
    setLanguage(DEFAULT_LANGUAGE);
  });

  it("默认中文，英文模式返回英文并同步文档 lang", () => {
    expect(getLanguage()).toBe("zh-CN");
    expect(t("保存", "Save")).toBe("保存");
    setLanguage("en-US");
    expect(getLanguage()).toBe("en-US");
    expect(t("保存", "Save")).toBe("Save");
    expect(document.documentElement.lang).toBe("en-US");
    setLanguage("zh-CN");
    expect(document.documentElement.lang).toBe("zh-CN");
  });

  it("非法或缺失语言值回退简体中文", () => {
    expect(resolveLanguage(undefined)).toBe("zh-CN");
    expect(resolveLanguage("fr-FR")).toBe("zh-CN");
    expect(resolveLanguage("en")).toBe("en-US");
    expect(resolveLanguage("en-US")).toBe("en-US");
    expect(resolveLanguage("EN-us")).toBe("en-US");
  });
});
