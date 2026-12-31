import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { MarkdownView } from "../components/MarkdownView";
import { NotesLibraryView } from "../components/NotesLibraryView";
import { LongNoteBody } from "../components/LongNoteBody";
import { TrashPanel } from "../components/TrashModal";
import { TagBar } from "../components/TagBar";
import {
  absorbTrailingTagToken,
  applyMarkdownFormat,
  extractInlineTags,
  extractNoteHeading,
  isValidTagName,
  parseMarkdownBlocks,
} from "../lib/markdown";
import { defaultColorConfig } from "../lib/colors";
import { NoteCard } from "../windows/NoteCard";
import { installApi, makeAttachment, makeNote } from "./helpers";

describe("v0.4.0 便签与笔记融合（Markdown 引擎、零冲突 #标签、双态窗口、笔记库与专题流）", () => {
  it("零冲突 #标签语法：区分 Markdown 标题、代码、URL 锚点与十六进制色值", () => {
    expect(isValidTagName("#鸿蒙迁移")).toBe(true);
    expect(isValidTagName("Q4复盘")).toBe(true);
    expect(isValidTagName("#fff")).toBe(false);
    expect(isValidTagName("#5B62F6")).toBe(false);
    expect(isValidTagName("#11223344")).toBe(false);
    expect(isValidTagName("   ")).toBe(false);

    // 空格触发吸收合法 #标签，并保持正文纯净
    const absorbed = absorbTrailingTagToken("整理鸿蒙架构 #鸿蒙迁移", "整理鸿蒙架构 #鸿蒙迁移".length);
    expect(absorbed).not.toBeNull();
    expect(absorbed?.tag).toBe("鸿蒙迁移");
    expect(absorbed?.nextText).toBe("整理鸿蒙架构");

    // 代码块、行内代码、URL 与色值绝不误吸收
    expect(absorbTrailingTagToken("```\n#notATag", "```\n#notATag".length)).toBeNull();
    expect(absorbTrailingTagToken("行内 `#codeTag", "行内 `#codeTag".length)).toBeNull();
    expect(absorbTrailingTagToken("主色 #5B62F6", "主色 #5B62F6".length)).toBeNull();
    expect(absorbTrailingTagToken("参考 https://a.com#top", "参考 https://a.com#top".length)).toBeNull();

    // 批量提取跳过标题 `# `、围栏代码、行内代码、URL 与色值
    const sample = [
      "# 标题行不是标签",
      "今天推进 #鸿蒙迁移 与 #架构设计，参考 https://example.com#section 和 #5B62F6",
      "行内 `#跳过我` 保持原样",
      "```ts",
      "const x = '#代码块内跳过';",
      "```",
    ].join("\n");
    expect(extractInlineTags(sample)).toEqual(["鸿蒙迁移", "架构设计"]);
  });

  it("标题提取规则：有显式标题或首行 # 标题时提取不重复；无标题返回 null 绝不抄正文第一句", () => {
    const explicit = extractNoteHeading("鸿蒙迁移复盘", "今天完成 ARM64 编包");
    expect(explicit.heading).toBe("鸿蒙迁移复盘");
    expect(explicit.bodyWithoutHeading).toBe("今天完成 ARM64 编包");
    expect(explicit.fromBodyFirstLine).toBe(false);

    const firstHeading = extractNoteHeading("", "# 架构评审纪要\n\n- [ ] 核对 Schema v14");
    expect(firstHeading.heading).toBe("架构评审纪要");
    expect(firstHeading.bodyWithoutHeading).toBe("- [ ] 核对 Schema v14");
    expect(firstHeading.fromBodyFirstLine).toBe(true);

    const untitled = extractNoteHeading("", "顺手买牛奶和鸡蛋\n下班取快递");
    expect(untitled.heading).toBeNull();
    expect(untitled.bodyWithoutHeading).toBe("顺手买牛奶和鸡蛋\n下班取快递");
  });

  it("Markdown 两档渲染与格式辅助：compact 折叠代码块，full 渲染完整层级与复制按钮", () => {
    const md = [
      "## 核心结论",
      "保持 **0.5 秒极速记下** 与 *轻量 Markdown* 以及 `Schema v14` 无冲突。",
      "> 保持单一真源，避免便签和笔记数据分叉",
      "- [ ] 核对双态窗口",
      "- [x] 完成 Schema v14",
      "```rust",
      "let version = 14;",
      "```",
    ].join("\n");

    const blocks = parseMarkdownBlocks(md);
    expect(blocks.map((b) => b.type)).toEqual([
      "heading",
      "paragraph",
      "blockquote",
      "checklist",
      "checklist",
      "codeblock",
    ]);

    const onToggle = vi.fn();
    const { rerender } = render(
      <MarkdownView text={md} tier="compact" interactiveChecklist onToggleChecklistLine={onToggle} />,
    );
    expect(screen.getByText(/代码片段（1 行）· 展开查看/)).toBeInTheDocument();
    const checkbox = screen.getByRole("checkbox", { name: /勾选清单项 核对双态窗口/ });
    fireEvent.click(checkbox);
    expect(onToggle).toHaveBeenCalledWith(3);

    rerender(<MarkdownView text={md} tier="full" interactiveChecklist onToggleChecklistLine={onToggle} />);
    expect(screen.getByRole("button", { name: "复制代码" })).toBeInTheDocument();
    expect(screen.getByText("let version = 14;")).toBeInTheDocument();

    const formatted = applyMarkdownFormat("重点内容", 0, 4, "bold");
    expect(formatted.nextText).toBe("**重点内容**");
  });

  it("TagBar 支持添加、建议补全与移除结构化标签", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(
      <TagBar
        tags={["架构"]}
        suggestions={[
          { tag: "鸿蒙迁移", count: 5 },
          { tag: "架构", count: 3 },
        ]}
        editable
        onChange={onChange}
      />,
    );
    expect(screen.getByText("#架构")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "添加标签" }));
    const input = screen.getByLabelText("输入标签名");
    fireEvent.change(input, { target: { value: "新专题" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith(["架构", "新专题"]);
  });

  it("NoteCard 桌面贴纸态 vs 放大长文笔记态：顶栏标题规则、常驻标星、滚动吸顶标题与淡彩偏好", async () => {
    const titledNote = makeNote({
      id: "n-studio",
      title: "星便签 v0.4 架构设计",
      body: "## 关键决策\n- [ ] 完成视觉验收\n\n正文内容",
      color: "blue",
      pinnedToLibrary: false,
      tags: ["架构设计"],
      version: 1,
    });
    const updateNote = vi.fn(async (_op, _id, _ver, patch) => ({
      ...titledNote,
      ...patch,
      version: 2,
    }));
    installApi({
      getNote: vi.fn().mockResolvedValue(titledNote),
      updateNote,
      getDraft: vi.fn().mockResolvedValue(null),
      listAttachments: vi.fn().mockResolvedValue([]),
      listTags: vi.fn().mockResolvedValue([{ tag: "架构设计", count: 2 }]),
      getRelatedRecords: vi.fn().mockResolvedValue({ enabled: true, items: [] }),
      setWindowAlwaysOnTop: vi.fn(async (_label, next) => next),
    });

    // 1. 桌面置顶贴纸态（有标题时显示在 29px 顶栏，不重复渲染底栏）
    const { container, unmount } = render(
      <NoteCard noteId={titledNote.id} standalone initialPinned initialReading />,
    );
    await screen.findByText("星便签 v0.4 架构设计");
    expect(container.querySelector(".note-card")?.getAttribute("data-minimal-pinned")).toBe("true");
    expect(container.querySelector(".sticky-title-text")).toHaveTextContent("星便签 v0.4 架构设计");
    expect(container.querySelector(".note-studio-footer")).toBeNull();
    expect(screen.queryByRole("button", { name: "展开为长文笔记" })).toBeNull();

    // 置顶贴纸态亦可通过「⋯」更多菜单使用 20%–100% 透明度滑块
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    const opacitySlider = screen.getByLabelText("窗口透明度") as HTMLInputElement;
    expect(opacitySlider.min).toBe("20");
    expect(opacitySlider.max).toBe("100");
    fireEvent.change(opacitySlider, { target: { value: "45" } });
    expect((container.querySelector(".note-card") as HTMLElement).style.opacity).toBe("0.45");

    // 点击 📌 取消置顶切换到放大长文笔记态
    fireEvent.click(screen.getByRole("button", { name: "置顶" }));
    await waitFor(() =>
      expect(container.querySelector(".note-card")?.getAttribute("data-studio-mode")).toBe("true"),
    );
    expect(container.querySelector(".note-studio-accent-bar")).not.toBeNull();
    expect(screen.getByLabelText("便签标题")).toHaveValue("星便签 v0.4 架构设计");

    // 向下滚动超过标题后，42px 顶栏吸顶标题淡入
    const scrollBox = container.querySelector(".note-studio-scroll") as HTMLDivElement;
    Object.defineProperty(scrollBox, "scrollTop", { value: 120, configurable: true });
    fireEvent.scroll(scrollBox);
    expect(container.querySelector(".note-sticky-scroll-title")).toHaveClass("is-visible");

    // 点击 ↗ 转为笔记 将便签正式转入笔记库
    fireEvent.click(screen.getByRole("button", { name: "转为笔记" }));
    await waitFor(() =>
      expect(updateNote).toHaveBeenCalledWith(
        expect.any(String),
        "n-studio",
        1,
        expect.objectContaining({ pinnedToLibrary: true }),
      ),
    );
    expect(await screen.findByLabelText("笔记标题")).toHaveValue("星便签 v0.4 架构设计");
    unmount();

    // 2. 无标题桌面贴纸态：顶栏留白不重复抄正文第一句
    const untitled = makeNote({
      id: "n-untitled",
      title: "",
      body: "下班顺手买牛奶\n带回快递",
      color: "amber",
      version: 1,
    });
    installApi({
      getNote: vi.fn().mockResolvedValue(untitled),
      getDraft: vi.fn().mockResolvedValue(null),
      listAttachments: vi.fn().mockResolvedValue([]),
      listTags: vi.fn().mockResolvedValue([]),
      getRelatedRecords: vi.fn().mockResolvedValue({ enabled: false, items: [] }),
    });
    const r2 = render(<NoteCard noteId={untitled.id} standalone initialPinned initialReading />);
    await screen.findByText(/下班顺手买牛奶/);
    expect(r2.container.querySelector(".sticky-title-text")).toBeNull();
  });

  it("NotesLibraryView 三平级视图：全部笔记与跨实体 # 标签分区展示，仅便签可多选整理并展示双向来源关联", async () => {
    const formalNote = makeNote({
      id: "lib-1",
      title: "鸿蒙架构方案",
      body: "已完成 N-API 封装",
      pinnedToLibrary: true,
      tags: ["鸿蒙迁移"],
    });
    const sticky1 = makeNote({
      id: "lib-2",
      title: "",
      body: "排查 HVIGOR 环境变量",
      pinnedToLibrary: false,
      tags: ["鸿蒙迁移"],
    });
    const sticky2 = makeNote({
      id: "lib-3",
      title: "",
      body: "验证 ARM64 静态库导出符号",
      pinnedToLibrary: false,
      tags: ["鸿蒙迁移"],
    });
    const draftedNote = makeNote({
      id: "lib-drafted",
      title: "鸿蒙迁移 · 整理笔记",
      body: "## 2026-12-27\n\n排查 HVIGOR 环境变量",
      pinnedToLibrary: true,
      day: null,
      tags: ["鸿蒙迁移"],
    });

    const listLibraryNotes = vi.fn(
      async (
        _tag: string | null,
        onlyPinned: boolean,
        _limit?: number,
        _offset?: number,
        kind?: "note" | "sticky" | "all",
      ) => {
        if (kind === "note" || onlyPinned) return [formalNote];
        if (kind === "sticky") return [sticky1, sticky2];
        return [formalNote, sticky1, sticky2];
      },
    );
    const draftNoteFromSelection = vi.fn().mockResolvedValue(draftedNote);
    const onOpenNoteWindow = vi.fn();

    installApi({
      listTags: vi.fn().mockResolvedValue([{ tag: "鸿蒙迁移", count: 3 }]),
      listLibraryNotes,
      listDerivedNotes: vi.fn().mockResolvedValue([
        {
          noteId: "lib-1",
          noteTitle: "鸿蒙架构方案",
          sourceNoteId: "lib-2",
          createdAt: 1700000000000,
        },
      ]),
      draftNoteFromSelection,
      createNote: vi.fn().mockResolvedValue(formalNote),
      updateNote: vi.fn().mockResolvedValue(formalNote),
    });

    const user = userEvent.setup();
    render(
      <NotesLibraryView
        colorConfig={defaultColorConfig()}
        onOpenNoteWindow={onOpenNoteWindow}
        onOpenExternalUrl={vi.fn()}
        onChanged={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    // 全部笔记展示正式笔记并支持按 #标签 筛选
    expect(await screen.findByText("鸿蒙架构方案")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "按标签筛选笔记" })).toBeInTheDocument();

    // 切换到「# 标签」：同屏分区展示「笔记」与「便签」，已整理便签显示来源跳转链接
    await user.click(screen.getByRole("tab", { name: "# 标签" }));
    await waitFor(() => expect(screen.getByText(/排查 HVIGOR 环境变量/)).toBeInTheDocument());
    expect(screen.getByText("鸿蒙架构方案")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /已整理至《鸿蒙架构方案》/ })).toBeInTheDocument();

    // 多选整理仅勾选便签分区，不包含正式笔记 lib-1
    await user.click(screen.getByRole("button", { name: "多选整理" }));
    expect(screen.queryByLabelText(/选择便签 鸿蒙架构方案/)).toBeNull();
    await user.click(screen.getByLabelText("选择便签 lib-2"));
    await user.click(screen.getByLabelText("选择便签 lib-3"));
    await user.click(screen.getByRole("button", { name: "整理为笔记" }));

    await waitFor(() =>
      expect(draftNoteFromSelection).toHaveBeenCalledWith(
        expect.any(String),
        ["lib-2", "lib-3"],
        null,
      ),
    );
  });

  it("正式笔记底部默认折叠展示「来自 N 条便签」，展开可点击打开来源；转为便签失败时不误报成功", async () => {
    const formal = makeNote({
      id: "formal-prov-1",
      title: "性能优化方案",
      body: "核心结论",
      pinnedToLibrary: true,
      day: null,
    });
    const openNoteWindow = vi.fn().mockResolvedValue("win-src-1");
    installApi({
      getNote: vi.fn().mockResolvedValue(formal),
      getDraft: vi.fn().mockResolvedValue(null),
      listAttachments: vi.fn().mockResolvedValue([]),
      listTags: vi.fn().mockResolvedValue([]),
      listNoteSources: vi.fn().mockResolvedValue([
        {
          id: "src-1",
          title: "",
          snippet: "私密截图双击卡死",
          day: "2026-12-26",
          pinnedToLibrary: false,
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
          linkedAt: 1700000000000,
        },
      ]),
      getRelatedRecords: vi.fn().mockResolvedValue({ enabled: false, items: [] }),
      updateNote: vi.fn().mockRejectedValue(new Error("网络或磁盘故障")),
      openNoteWindow,
    });

    const user = userEvent.setup();
    render(<NoteCard noteId={formal.id} standalone initialReading />);
    const toggle = await screen.findByRole("button", { name: /来自 1 条便签/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("私密截图双击卡死")).toBeNull();

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const srcBtn = await screen.findByRole("button", { name: /私密截图双击卡死/ });
    await user.click(srcBtn);
    await waitFor(() => expect(openNoteWindow).toHaveBeenCalledWith("src-1", false));

    // 打开更多菜单点击「转为便签」，updateNote 失败时不得弹出「已转为便签」成功提示
    await user.click(screen.getByRole("button", { name: "更多操作" }));
    await user.click(screen.getByRole("menuitem", { name: "转为便签" }));
    expect(await screen.findByText("属性保存失败")).toBeInTheDocument();
    expect(screen.queryByText("已转为便签")).toBeNull();
  });

  it("桌面置顶贴纸态静音 OCR 条：保留纯净缩略图，不渲染已提取文字/重新识别操作条", async () => {
    const noteWithImg = makeNote({
      id: "n-sticky-img",
      title: "贴纸带图",
      body: "确认设计稿",
      color: "blue",
    });
    const att = makeAttachment({
      id: "att-sticky-1",
      noteId: "n-sticky-img",
      ocrStatus: "done",
      ocrRaw: "应该隐藏的 OCR 文本",
      annotatedRelPath: "attachments/att-sticky-1.ann.png",
    });
    installApi({
      getNote: vi.fn().mockResolvedValue(noteWithImg),
      getDraft: vi.fn().mockResolvedValue(null),
      listAttachments: vi.fn().mockResolvedValue([att]),
      readAttachmentPreview: vi.fn().mockResolvedValue({
        id: att.id,
        mimeType: "image/png",
        dataUrl: "data:image/png;base64,QUJD",
        relPath: att.relPath,
      }),
      listTags: vi.fn().mockResolvedValue([]),
      getRelatedRecords: vi.fn().mockResolvedValue({ enabled: false, items: [] }),
    });
    render(<NoteCard noteId={noteWithImg.id} standalone initialPinned initialReading />);
    expect(await screen.findByRole("img")).toHaveAttribute("src", "data:image/png;base64,QUJD");
    expect(screen.getByText("已标注")).toBeInTheDocument();
    expect(screen.queryByText("已提取文字")).toBeNull();
    expect(screen.queryByRole("button", { name: "重新识别" })).toBeNull();
    expect(screen.queryByText("已识别")).toBeNull();
  });

  it("标签管理支持单标签重命名与批量移除标签，且正式笔记列表支持拖拽手柄键盘重排", async () => {
    const noteA = makeNote({
      id: "lib-a",
      title: "第一篇笔记",
      body: "内容 A",
      pinnedToLibrary: true,
      tags: ["旧标签"],
      updatedAt: 2000,
    });
    const noteB = makeNote({
      id: "lib-b",
      title: "第二篇笔记",
      body: "内容 B",
      pinnedToLibrary: true,
      tags: ["待清理"],
      updatedAt: 1000,
    });
    const reorderNotes = vi.fn().mockResolvedValue([noteB, noteA]);
    const renameTag = vi.fn().mockResolvedValue({ updatedNotes: 1, affectedTags: ["旧标签", "新标签"] });
    const deleteTags = vi.fn().mockResolvedValue({ updatedNotes: 1, affectedTags: ["待清理"] });
    const onLibrarySortChange = vi.fn();

    installApi({
      listTags: vi.fn().mockResolvedValue([
        { tag: "旧标签", count: 1 },
        { tag: "待清理", count: 1 },
      ]),
      listLibraryNotes: vi.fn(async (_tag: string | null, onlyPinned: boolean, _l?: number, _o?: number, kind?: string) =>
        kind === "note" || onlyPinned ? [noteA, noteB] : [],
      ),
      listDerivedNotes: vi.fn().mockResolvedValue([]),
      reorderNotes,
      renameTag,
      deleteTags,
    });

    const user = userEvent.setup();
    render(
      <NotesLibraryView
        colorConfig={defaultColorConfig()}
        librarySort="time"
        onLibrarySortChange={onLibrarySortChange}
        onOpenNoteWindow={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onChanged={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    // 1. 全部笔记手柄键盘 ArrowDown 触发 reorderNotes 并自动切入手动排序
    const handleA = await screen.findByRole("button", { name: "拖动排序 第一篇笔记" });
    handleA.focus();
    fireEvent.keyDown(handleA, { key: "ArrowDown" });
    await waitFor(() =>
      expect(reorderNotes).toHaveBeenCalledWith(expect.any(String), ["lib-b", "lib-a"]),
    );
    expect(onLibrarySortChange).toHaveBeenCalledWith("manual");

    // 2. 切到 # 标签 → 管理：重命名与批量移除标签
    await user.click(screen.getByRole("tab", { name: "# 标签" }));
    await user.click(await screen.findByRole("button", { name: "管理" }));
    await user.click(screen.getByRole("button", { name: "改名 #旧标签" }));
    const renameInput = screen.getByLabelText("重命名标签 #旧标签");
    await user.clear(renameInput);
    await user.type(renameInput, "新标签{Enter}");
    await waitFor(() =>
      expect(renameTag).toHaveBeenCalledWith(expect.any(String), "旧标签", "新标签"),
    );

    await user.click(screen.getByLabelText("选择标签 #待清理"));
    await user.click(screen.getByRole("button", { name: "批量移除标签" }));
    await waitFor(() =>
      expect(deleteTags).toHaveBeenCalledWith(expect.any(String), ["待清理"]),
    );
  });

  it("宽屏内嵌工作台（embedded）移入回收站时回调 onDeleted，绝不销毁宿主主窗", async () => {
    const formal = makeNote({
      id: "embed-del-1",
      title: "待删内嵌笔记",
      body: "测试安全移入回收站",
      pinnedToLibrary: true,
    });
    const deleteNote = vi.fn().mockResolvedValue(undefined);
    const onDeleted = vi.fn();
    installApi({
      getNote: vi.fn().mockResolvedValue(formal),
      getDraft: vi.fn().mockResolvedValue(null),
      listAttachments: vi.fn().mockResolvedValue([]),
      listTags: vi.fn().mockResolvedValue([]),
      listNoteSources: vi.fn().mockResolvedValue([]),
      getRelatedRecords: vi.fn().mockResolvedValue({ enabled: false, items: [] }),
      deleteNote,
    });
    const user = userEvent.setup();
    render(<NoteCard noteId={formal.id} standalone embedded initialReading onDeleted={onDeleted} />);
    await screen.findByText("待删内嵌笔记");
    await user.click(screen.getByRole("button", { name: "更多操作" }));
    await user.click(screen.getByRole("menuitem", { name: "删除到回收站" }));
    await waitFor(() => expect(deleteNote).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
  });

  it("回收站精准区分「笔记」与「便签」徽章，且 LongNoteBody 将 Markdown 空行压缩为轻间距", async () => {
    installApi({
      listTrashPage: vi.fn().mockResolvedValue({
        entries: [
          {
            targetKind: "note",
            id: "tr-formal",
            title: "新建正式笔记",
            pinnedToLibrary: true,
            deletedAt: Date.now() - 1000,
            expiresAt: Date.now() + 30 * 86400_000,
          },
          {
            targetKind: "note",
            id: "tr-sticky",
            title: "随手便签",
            pinnedToLibrary: false,
            deletedAt: Date.now() - 2000,
            expiresAt: Date.now() + 30 * 86400_000,
          },
        ],
        total: 2,
        nextCursor: null,
        listVersion: "v1",
      }),
    });
    render(<TrashPanel active />);
    expect(await screen.findByText("新建正式笔记")).toBeInTheDocument();
    expect(screen.getByText("笔记")).toBeInTheDocument();
    expect(screen.getByText("便签")).toBeInTheDocument();

    const { container } = render(
      <LongNoteBody text={"## 2026-12-28\n\n\n第一段正文\n\n第二段正文"} showOpenWindow={false} />,
    );
    expect(container.querySelectorAll(".note-rich-spacer").length).toBe(2);
    expect(container.textContent).toContain("第一段正文");
    expect(container.textContent).toContain("第二段正文");
  });

  it("笔记卡片「⋯」更多菜单支持独立窗口打开、管理标签、转为便签与移入回收站", async () => {
    const formal = makeNote({
      id: "lib-more-1",
      title: "季度产品路线图",
      body: "核心目标与里程碑",
      pinnedToLibrary: true,
      tags: ["规划"],
    });
    const onOpenNoteWindow = vi.fn();
    const onChanged = vi.fn();
    const updateNote = vi.fn().mockResolvedValue({ ...formal, pinnedToLibrary: false, version: 2 });
    const deleteNote = vi.fn().mockResolvedValue(undefined);
    installApi({
      listLibraryNotes: vi.fn().mockResolvedValue([formal]),
      listTags: vi.fn().mockResolvedValue([{ tag: "规划", count: 1 }]),
      listDerivedNotes: vi.fn().mockResolvedValue([]),
      updateNote,
      deleteNote,
    });

    const user = userEvent.setup();
    render(
      <NotesLibraryView
        colorConfig={defaultColorConfig()}
        onOpenNoteWindow={onOpenNoteWindow}
        onOpenExternalUrl={vi.fn()}
        onChanged={onChanged}
        onToast={vi.fn()}
      />,
    );

    expect(await screen.findByText("季度产品路线图")).toBeInTheDocument();

    // 在独立窗口打开
    await user.click(screen.getByRole("button", { name: "更多 季度产品路线图" }));
    await user.click(screen.getByRole("menuitem", { name: "在独立窗口打开" }));
    expect(onOpenNoteWindow).toHaveBeenCalledWith("lib-more-1", true);

    // 转为便签
    await user.click(screen.getByRole("button", { name: "更多 季度产品路线图" }));
    await user.click(screen.getByRole("menuitem", { name: "转为便签" }));
    await waitFor(() => expect(updateNote).toHaveBeenCalledTimes(1));
    expect(updateNote.mock.calls[0]?.[3]).toMatchObject({ pinnedToLibrary: false });

    // 移入回收站
    await user.click(screen.getByRole("button", { name: "更多 季度产品路线图" }));
    await user.click(screen.getByRole("menuitem", { name: "移入回收站" }));
    await waitFor(() => expect(deleteNote).toHaveBeenCalledTimes(1));
  });

  it("独立窗口打开便签提示「无标题便签（可选）」，保存时彻底清理残留 edit 草稿", async () => {
    const sticky = makeNote({
      id: "sticky-win-1",
      title: "",
      body: "test",
      pinnedToLibrary: false,
      version: 1,
    });
    const staleDraft = {
      id: "draft-stale-1",
      ownerKey: "edit:sticky-win-1",
      body: "test",
      contextJson: "{}",
      localOnly: false,
      version: 2,
      updatedAt: Date.now(),
    };
    const updateNote = vi.fn().mockResolvedValue({
      ...sticky,
      title: "便签新标题",
      version: 2,
    });
    const deleteDraft = vi.fn().mockResolvedValue(undefined);
    // 模拟首次加载时无草稿、保存时数据库已有 edit 草稿（例如外部/防抖竞态残留）
    const getDraft = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValue(staleDraft);

    installApi({
      getNote: vi.fn().mockResolvedValue(sticky),
      getDraft,
      saveDraft: vi.fn().mockResolvedValue(staleDraft),
      deleteDraft,
      listAttachments: vi.fn().mockResolvedValue([]),
      listTags: vi.fn().mockResolvedValue([]),
      listDerivedNotes: vi.fn().mockResolvedValue([]),
      getRelatedRecords: vi.fn().mockResolvedValue({ enabled: false, items: [] }),
      updateNote,
    });

    const user = userEvent.setup();
    render(<NoteCard noteId={sticky.id} standalone />);
    const titleInput = await screen.findByLabelText("便签标题");
    expect(titleInput).toHaveAttribute("placeholder", "无标题便签（可选）");

    await user.type(titleInput, "便签新标题");
    await user.click(screen.getByRole("button", { name: "保存便签" }));

    await waitFor(() => expect(updateNote).toHaveBeenCalledTimes(1));
    expect(updateNote.mock.calls[0]?.[3]).toMatchObject({ title: "便签新标题", body: "test" });
    await waitFor(() => expect(deleteDraft).toHaveBeenCalledWith(expect.any(String), "draft-stale-1", 2));
  });

  it("标签页仅展示带 #标签 的笔记与便签，未打标签的内容绝不出现", async () => {
    const taggedNote = makeNote({
      id: "tag-note-1",
      title: "带标签的笔记",
      body: "正文 #架构",
      pinnedToLibrary: true,
      tags: ["架构"],
    });
    const untaggedNote = makeNote({
      id: "untagged-note-1",
      title: "无标签的笔记",
      body: "不该出现在标签页",
      pinnedToLibrary: true,
      tags: [],
    });
    const taggedSticky = makeNote({
      id: "tag-sticky-1",
      title: "",
      body: "带标签的便签 #灵感",
      pinnedToLibrary: false,
      tags: ["灵感"],
    });
    const untaggedSticky = makeNote({
      id: "untagged-sticky-1",
      title: "",
      body: "无标签的便签不该出现",
      pinnedToLibrary: false,
      tags: [],
    });

    const listLibraryNotes = vi.fn(
      async (
        _tag: string | null,
        onlyPinned: boolean,
        _limit?: number,
        _offset?: number,
        kind?: string,
        _taggedOnly?: boolean,
      ) => (kind === "note" || onlyPinned ? [taggedNote, untaggedNote] : [taggedSticky, untaggedSticky]),
    );

    installApi({
      listTags: vi.fn().mockResolvedValue([
        { tag: "架构", count: 1 },
        { tag: "灵感", count: 1 },
      ]),
      listLibraryNotes,
      listDerivedNotes: vi.fn().mockResolvedValue([]),
    });

    const user = userEvent.setup();
    render(
      <NotesLibraryView
        colorConfig={defaultColorConfig()}
        librarySort="time"
        onOpenNoteWindow={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onChanged={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("tab", { name: "# 标签" }));
    expect(await screen.findByText("带标签的笔记")).toBeInTheDocument();
    expect(screen.getByText(/带标签的便签/)).toBeInTheDocument();
    expect(screen.queryByText("无标签的笔记")).toBeNull();
    expect(screen.queryByText(/无标签的便签不该出现/)).toBeNull();
    // 确认向后端传入了 taggedOnly = true
    expect(
      listLibraryNotes.mock.calls.some((call) => call[5] === true),
    ).toBe(true);
  });
});
