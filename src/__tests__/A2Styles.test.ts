import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const a1css = readFileSync("src/styles/a1.css", "utf8").replace(/\r\n/g, "\n");

describe("A.2 样式回归（a1.css 为最后加载的覆盖层）", () => {
  it("输入框只保留整卡外轮廓：无重复内框、无矩形焦点线，聚焦仅外沿略加深", () => {
    expect(a1css).toContain(".main-dock .compose-slot {\n  background: transparent;\n  border: 0;");
    expect(a1css).toMatch(/\.quickbar-input:focus-visible\s*\{[^}]*outline:\s*none\s*!important/);
    expect(a1css).toMatch(
      /\.quickbar-screen\.is-floating \.quickbar-card:focus-within\s*\{[^}]*border-color: color-mix/,
    );
    expect(a1css).not.toMatch(/\.main-dock \.compose-slot:focus-within\s*\{[^}]*border-color:\s*var\(--primary\)/);
  });

  it("完成单条任务先从左至右划线，再向右擦除并收拢离场", () => {
    expect(a1css).toMatch(
      /@keyframes a3-wipe-right\s*\{[\s\S]*?clip-path:\s*inset\(0 0 0 100%\)[\s\S]*?transform:\s*translateX\(28px\)/,
    );
    expect(a1css).toMatch(
      /\.main-dock \.a3-card\.is-completing\.phase-wipe,\s*\n\.reminder-card\.is-completing\.phase-wipe,\s*\n\.reminder-batch-row\.is-completing\.phase-wipe\s*\{[^}]*animation:\s*a3-wipe-right 340ms/,
    );
    expect(a1css).toMatch(
      /\.main-dock \.a3-card\.is-completing\.phase-collapse\s*\{[^}]*max-height:\s*0\s*!important/,
    );
    expect(a1css).toMatch(
      /\.main-dock \.a3-card\.is-completing\.phase-collapse\s*\{[^}]*padding-top:\s*0\s*!important/,
    );
    expect(a1css).toMatch(
      /\.main-dock \.today-group\.is-departing\s*\{[^}]*max-height:\s*var\(--group-depart-height/,
    );
    expect(a1css).toMatch(
      /\.main-dock \.today-group\.is-departing\.is-collapsing\s*\{[^}]*max-height:\s*0/,
    );
    expect(a1css).not.toMatch(
      /\.main-dock \.a3-card\.is-completing\.phase-wipe\s*\{[^}]*opacity:\s*0/,
    );
    expect(a1css).toMatch(
      /\.main-dock \.a3-card\.is-completing \.a3-card-body,\s*\n\.main-dock \.a3-card\.is-completing \.note-card-title\s*\{[^}]*text-decoration:\s*none !important/,
    );
  });

  it("已保存/撤销反馈靠右、按内容占宽、仅撤销接收点击且不撑高", () => {
    const rule = a1css.match(/\.entry \.saved-feedback\.in-place \{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(rule).toContain("position: absolute");
    expect(rule).toContain("right: 12px");
    expect(rule).toContain("left: auto");
    expect(rule).toContain("width: auto");
    expect(rule).toContain("pointer-events: none");
    expect(a1css).toMatch(
      /\.entry \.saved-feedback\.in-place \.link-btn\s*\{[^}]*color:\s*var\(--primary\)[^}]*pointer-events:\s*auto/,
    );
    expect(a1css).toMatch(/\.entry \.saved-feedback\.in-place > span\s*\{[^}]*color:\s*var\(--ink-faint\)/);
  });

  it("悬停提示只保留单一 portal 自绘层，移除旧 [data-tip] 伪元素", () => {
    expect(a1css).not.toContain("[data-tip]:hover::after");
    expect(a1css).not.toContain(".tooltip-host:hover::after");
    expect(a1css).toMatch(/\.sj-tooltip\s*\{[^}]*position:\s*fixed/);
  });

  it("右侧拉手悬停不改变宽度/尺寸，背景透明且随主题色变化", () => {
    expect(a1css).toMatch(/\.dock-edge-handle > span\s*\{[^}]*width:\s*6px !important/);
    expect(a1css).toMatch(/\.dock-edge-handle > span\s*\{[^}]*var\(--primary\)/);
    expect(a1css).toMatch(
      /\.dock-edge-handle:is\(:hover, :focus-visible, :active\) > span\s*\{[^}]*width:\s*6px !important/,
    );
    expect(a1css).toMatch(
      /\.dock-edge-handle:is\(:hover, :focus-visible, :active\) > span\s*\{[^}]*background:\s*var\(--primary\)/,
    );
    expect(a1css).toMatch(/\.main-dock\.is-collapsed,\s*\n\.main-dock\.is-collapsed\[class\]\s*\{[^}]*background:\s*transparent !important/);
    expect(a1css).toMatch(/\.inline-editor-body\s*\{[^}]*overflow-y:\s*auto/);
    expect(readFileSync("src/styles/app.css", "utf8")).toContain(
      '.field-row input:not([type="checkbox"]):not([type="radio"])',
    );
  });

  it("设置页按内容宽度排版：颜色行网格/容器查询、模型标题行与整行输入、长文本换行", () => {
    expect(a1css).toContain("container-type: inline-size");
    expect(a1css).toContain("@container (max-width: 205px)");
    expect(a1css).toContain('grid-template-areas: "handle dot name order"');
    expect(a1css).toMatch(
      /@container \(max-width: 205px\)[\s\S]*?grid-template-areas:\s*\n\s*"handle dot name"\s*\n\s*"order order order"/,
    );
    expect(a1css).toMatch(/\.settings-drawer \.field-row-stack\s*\{[^}]*flex-direction:\s*column/);
    // 内置云端助手退场：设置页不再保留模型表单与流光相关 CSS。
    expect(a1css).not.toContain(".model-field");
    expect(a1css).not.toContain("orbit-rim");
    expect(readFileSync("src/styles/app.css", "utf8")).not.toContain(".orbit-rim");
    expect(readFileSync("src/styles/app.css", "utf8")).not.toContain(".assistant-thread");
    expect(a1css).toContain("overflow-x: clip !important");
    expect(a1css).toMatch(/\.settings-drawer \.backup-path\s*\{[^}]*white-space:\s*normal/);
    expect(a1css).toMatch(/\.settings-drawer \.theme-grid\s*\{[^}]*repeat\(auto-fit, minmax\(132px, 1fr\)\)/);
  });
});
