import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IpcError, resetRuntime, setEventSubscriber, setRuntimeApi } from "../ipc/client";
import {
  parseAnnotationDocStrict,
  renderAnnotationsToCanvas,
  serializeAnnotationDoc,
  type AnnotationOp,
} from "../lib/annotationCanvas";
import { ImageViewer } from "../windows/ImageViewer";

const FAKE_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

function makeCtxMock() {
  const ctx = {
    clearRect: vi.fn(),
    drawImage: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    strokeText: vi.fn(),
    fillText: vi.fn(),
    getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(16) })),
    putImageData: vi.fn(),
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "round",
    lineJoin: "round",
    font: "",
    textBaseline: "top",
  } as unknown as CanvasRenderingContext2D;
  return ctx;
}

function mockCanvasForJsdom() {
  const ctx = makeCtxMock();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as never);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(FAKE_PNG);
  return ctx;
}

function prepCanvas(canvas: HTMLElement, width = 400, height = 300) {
  vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
    left: 0,
    top: 0,
    width,
    height,
    right: width,
    bottom: height,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
}

function pointerStroke(canvas: HTMLElement, from: [number, number], to: [number, number]) {
  fireEvent.pointerDown(canvas, { button: 0, clientX: from[0], clientY: from[1], pointerId: 1 });
  fireEvent.pointerMove(canvas, { button: 0, clientX: to[0], clientY: to[1], pointerId: 1 });
  fireEvent.pointerUp(canvas, { button: 0, clientX: to[0], clientY: to[1], pointerId: 1 });
}

afterEach(() => {
  vi.restoreAllMocks();
  resetRuntime();
  setEventSubscriber(null);
});

describe("ImageViewer 独立大尺寸原图预览窗", () => {
  it("加载原图、支持缩放控制与双击切换适应/1:1、并响应跨窗口切换事件", async () => {
    const readAttachmentPreview = vi.fn(async (id: string) => ({
      mimeType: "image/png",
      dataUrl: `data:image/png;base64,${id}`,
      relPath: `2026-12/${id}.png`,
    }));
    const openHandlers: Array<(id: string) => void> = [];
    setRuntimeApi({ readAttachmentPreview });
    setEventSubscriber(async (event, handler) => {
      if (event === "image-preview:open") {
        openHandlers.push(handler as (id: string) => void);
      }
      return () => undefined;
    });

    render(<ImageViewer attachmentId="att-1" />);

    const img = await screen.findByAltText("att-1.png");
    expect(img).toHaveAttribute("src", "data:image/png;base64,att-1");
    const scaleBadge = () => document.querySelector(".img-viewer-scale")?.textContent;
    // v0.2.4 §1.1：缩放栏始终显示实际百分比，「适应」按钮用 aria-pressed 表达适应态
    expect(scaleBadge()).toBe("100%");
    expect(screen.getByRole("button", { name: "适应" })).toHaveAttribute("aria-pressed", "true");

    // 默认抓手态：双击切换 适应 <-> 1:1
    fireEvent.doubleClick(img);
    expect(scaleBadge()).toBe("100%");
    expect(screen.getByRole("button", { name: "适应" })).toHaveAttribute("aria-pressed", "false");

    // 点击放大按钮
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    expect(scaleBadge()).toBe("125%");

    // 点击适应恢复
    fireEvent.click(screen.getByRole("button", { name: "适应" }));
    expect(scaleBadge()).toBe("100%");
    expect(screen.getByRole("button", { name: "适应" })).toHaveAttribute("aria-pressed", "true");

    // 复用窗口切换另一张截图
    openHandlers.forEach((fn) => fn("att-2"));
    await waitFor(() =>
      expect(screen.getByAltText("att-2.png")).toHaveAttribute(
        "src",
        "data:image/png;base64,att-2",
      ),
    );
  });

  it("移除顶栏标注开关，常驻底部工具栏默认抓手并按工具按需显示子选项", async () => {
    const readAttachmentPreview = vi.fn(async (id: string) => ({
      mimeType: "image/png",
      dataUrl: FAKE_PNG,
      relPath: `2026/12/${id}.png`,
      version: 1,
      hasAnnotation: false,
      annotationsJson: null,
    }));
    setRuntimeApi({ readAttachmentPreview });
    const user = userEvent.setup();
    render(<ImageViewer attachmentId="att-1" />);
    const toolbar = await screen.findByRole("region", { name: "标注工具栏" });
    expect(screen.queryByRole("button", { name: "标注" })).toBeNull();
    expect(screen.queryByRole("button", { name: "退出标注" })).toBeNull();
    // 固定顺序：抓手｜矩形 箭头 画笔 文字｜马赛克 遮挡 橡皮擦｜撤销 重做｜复制图片 保存标注
    const labels = Array.from(toolbar.querySelectorAll("button"))
      .map((button) => button.textContent?.trim())
      .filter((text) => text && text !== "⋯");
    expect(labels).toEqual([
      "抓手",
      "矩形",
      "箭头",
      "画笔",
      "文字",
      "马赛克",
      "遮挡",
      "橡皮擦",
      "撤销",
      "重做",
      "复制图片",
      "保存标注",
    ]);
    expect(within(toolbar).getByRole("button", { name: "抓手" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    // 默认抓手态隐藏颜色/线宽/字号等子选项
    expect(within(toolbar).queryByRole("group", { name: "标注颜色" })).toBeNull();
    expect(within(toolbar).queryByLabelText("线宽")).toBeNull();
    expect(within(toolbar).queryByLabelText("字号")).toBeNull();

    await user.click(within(toolbar).getByRole("button", { name: "画笔" }));
    expect(within(toolbar).getByRole("group", { name: "标注颜色" })).toBeInTheDocument();
    expect(within(toolbar).getByLabelText("线宽")).toBeInTheDocument();
    await user.click(within(toolbar).getByRole("button", { name: "文字" }));
    expect(within(toolbar).getByLabelText("字号")).toBeInTheDocument();
    await user.click(within(toolbar).getByRole("button", { name: "马赛克" }));
    expect(within(toolbar).getByLabelText("马赛克块度")).toBeInTheDocument();
    await user.click(within(toolbar).getByRole("button", { name: "橡皮擦" }));
    expect(within(toolbar).getByLabelText("擦除半径")).toBeInTheDocument();
    await user.click(within(toolbar).getByRole("button", { name: "抓手" }));
    expect(within(toolbar).queryByLabelText("擦除半径")).toBeNull();
  });

  it("文字工具：阻止焦点转移、支持 IME 组词、输入中改色改字号不结束输入，Enter/✓/点击画布提交、Esc 取消", async () => {
    mockCanvasForJsdom();
    const readAttachmentPreview = vi.fn(async () => ({
      mimeType: "image/png",
      dataUrl: FAKE_PNG,
      relPath: "2026/12/shot.png",
      version: 1,
      hasAnnotation: false,
      annotationsJson: null,
    }));
    setRuntimeApi({ readAttachmentPreview });
    const user = userEvent.setup();
    render(<ImageViewer attachmentId="att-1" />);
    await screen.findByRole("region", { name: "标注工具栏" });
    const baseImg = await screen.findByAltText("shot.png 原图底图");
    Object.defineProperty(baseImg, "naturalWidth", { value: 400, configurable: true });
    Object.defineProperty(baseImg, "naturalHeight", { value: 300, configurable: true });
    fireEvent.load(baseImg);
    const canvas = await screen.findByLabelText("截图标注画布");
    prepCanvas(canvas);

    await user.click(screen.getByRole("button", { name: "文字" }));
    fireEvent.pointerDown(canvas, { button: 0, clientX: 50, clientY: 60, pointerId: 1 });
    const input = (await screen.findByLabelText("标注文字内容")) as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(input));

    // IME 组词期间 Enter 不提交
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "zhongwen" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true, keyCode: 229 });
    expect(screen.getByLabelText("标注文字内容")).toBeInTheDocument();
    fireEvent.compositionEnd(input);
    fireEvent.change(input, { target: { value: "中文标注" } });

    // 输入中点击颜色与调整字号不结束输入且实时预览
    await user.click(screen.getByRole("button", { name: "颜色 钴蓝" }));
    expect(screen.getByLabelText("标注文字内容")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("字号"), { target: { value: "32" } });
    expect(screen.getByLabelText("标注文字内容")).toBeInTheDocument();
    expect(input.style.fontSize).toBe("32px");
    expect(input.style.color).not.toBe("");

    // Enter（非组词态）提交文字
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.queryByLabelText("标注文字内容")).toBeNull();
    expect(screen.getByRole("button", { name: "撤销" })).not.toBeDisabled();

    // 再次添加文字并用 ✓ 提交
    fireEvent.pointerDown(canvas, { button: 0, clientX: 90, clientY: 100, pointerId: 1 });
    const input2 = await screen.findByLabelText("标注文字内容");
    fireEvent.change(input2, { target: { value: "第二段" } });
    await user.click(screen.getByRole("button", { name: "确认文字" }));
    expect(screen.queryByLabelText("标注文字内容")).toBeNull();

    // 点击画布其他处提交当前文字并开启新输入；Esc 取消当前输入不关闭窗口
    fireEvent.pointerDown(canvas, { button: 0, clientX: 120, clientY: 130, pointerId: 1 });
    const input3 = await screen.findByLabelText("标注文字内容");
    fireEvent.change(input3, { target: { value: "第三段" } });
    fireEvent.pointerDown(canvas, { button: 0, clientX: 200, clientY: 180, pointerId: 1 });
    const input4 = await screen.findByLabelText("标注文字内容");
    expect((input4 as HTMLInputElement).value).toBe("");
    fireEvent.change(input4, { target: { value: "将被取消" } });
    fireEvent.keyDown(input4, { key: "Escape" });
    expect(screen.queryByLabelText("标注文字内容")).toBeNull();

    // 切换工具时提交正在编辑的文字
    fireEvent.pointerDown(canvas, { button: 0, clientX: 140, clientY: 150, pointerId: 1 });
    const input5 = await screen.findByLabelText("标注文字内容");
    fireEvent.change(input5, { target: { value: "切换前文字" } });
    await user.click(screen.getByRole("button", { name: "抓手" }));
    expect(screen.queryByLabelText("标注文字内容")).toBeNull();
  });

  it("橡皮擦双层合成：destination-out 仅擦除透明标注层，绝不擦伤底图；撤销重做与严格解析持久化", async () => {
    // 离屏标注层：所有绘图写入透明层；橡皮擦使用 destination-out，底图仅绘制到主画布。
    const layerLog: string[] = [];
    const layerCtx: Record<string, unknown> = {
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      fillRect: vi.fn(() => layerLog.push(`fillRect:${String(layerCtx.fillStyle)}`)),
      strokeRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      arc: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(() => layerLog.push(`stroke:${String(layerCtx.globalCompositeOperation)}`)),
      strokeText: vi.fn(),
      fillText: vi.fn(),
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(16) })),
      putImageData: vi.fn(),
      globalAlpha: 1,
      globalCompositeOperation: "source-over",
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "round",
      lineJoin: "round",
      font: "",
      textBaseline: "top",
    };
    Object.defineProperty(layerCtx, "globalCompositeOperation", {
      configurable: true,
      get: () => (layerCtx as { _gco?: string })._gco ?? "source-over",
      set: (value: string) => {
        (layerCtx as { _gco?: string })._gco = value;
        layerLog.push(`gco:${value}`);
      },
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () => layerCtx as unknown as CanvasRenderingContext2D,
    );
    const mainCtx = makeCtxMock();
    const baseImage = {} as HTMLImageElement;
    const ops: AnnotationOp[] = [
      { kind: "redact", color: "#111827", x: 10, y: 10, w: 60, h: 40 },
      { kind: "eraser", width: 18, points: [[20, 20], [45, 35]] },
    ];
    renderAnnotationsToCanvas(mainCtx, baseImage, ops, 200, 150);
    // 遮挡绘制在标注层；橡皮擦在标注层以 destination-out 擦除。
    expect(layerLog).toContain("fillRect:#111827");
    expect(layerLog).toContain("gco:destination-out");
    expect(layerLog).toContain("stroke:destination-out");
    // 底图仅绘制一次到主画布，随后叠合透明标注层，底图从未被擦除。
    const mainDrawImage = mainCtx.drawImage as unknown as ReturnType<typeof vi.fn>;
    expect(mainDrawImage).toHaveBeenCalledTimes(2);
    expect(mainDrawImage.mock.calls[0]?.[0]).toBe(baseImage);
    expect(layerCtx.drawImage).not.toHaveBeenCalled();

    // 严格解析：合法含橡皮擦持久化文档可往返；损坏/未知操作/缺字段一律拒绝。
    const serialized = serializeAnnotationDoc(ops);
    const parsed = parseAnnotationDocStrict(serialized);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.ops).toEqual(ops);
    expect(parseAnnotationDocStrict("{broken").ok).toBe(false);
    expect(parseAnnotationDocStrict('{"version":1,"ops":[{"kind":"unknown"}]}').ok).toBe(false);
    expect(parseAnnotationDocStrict('{"version":1,"ops":[{"kind":"redact","color":"#000"}]}').ok).toBe(false);
    expect(parseAnnotationDocStrict(null).ok).toBe(false);
  });

  it("橡皮擦 UI 撤销重做并在保存遮挡后仍保留遮挡标记与外发限制", async () => {
    mockCanvasForJsdom();
    const existingOps: AnnotationOp[] = [
      { kind: "redact", color: "#111827", x: 20, y: 20, w: 100, h: 60 },
    ];
    const readAttachmentPreview = vi.fn(async (_id: string, preferOriginal?: boolean) => ({
      mimeType: "image/png",
      dataUrl: preferOriginal ? "data:image/png;base64,T1JJR0lOQUw=" : "data:image/png;base64,Q09NUE9TSVRF",
      relPath: "2026/12/shot.png",
      version: 2,
      hasAnnotation: true,
      annotationsJson: JSON.stringify({ version: 1, ops: existingOps }),
      ocrExternalBlocked: true,
    }));
    const saveAttachmentAnnotation = vi.fn(
      async (
        _op: string,
        _id: string,
        _ver: number,
        _png: string,
        annotationsJson: string,
        hasRedaction: boolean,
      ) => ({
        id: "att-1",
        noteId: null,
        draftId: "draft-1",
        relPath: "shot.png",
        digest: "d",
        ocrStatus: "done",
        ocrRaw: null,
        ocrEdited: null,
        linesJson: null,
        modelVersion: null,
        version: 3,
        createdAt: 1,
        deletedAt: null,
        annotationsJson,
        ocrExternalBlocked: hasRedaction || true,
      }),
    );
    setRuntimeApi({ readAttachmentPreview, saveAttachmentAnnotation } as never);
    const user = userEvent.setup();
    render(<ImageViewer attachmentId="att-1" />);
    await screen.findByRole("region", { name: "标注工具栏" });
    const baseImg = await screen.findByAltText("shot.png 原图底图");
    Object.defineProperty(baseImg, "naturalWidth", { value: 400, configurable: true });
    Object.defineProperty(baseImg, "naturalHeight", { value: 300, configurable: true });
    fireEvent.load(baseImg);
    const canvas = await screen.findByLabelText("截图标注画布");
    prepCanvas(canvas);

    await user.click(screen.getByRole("button", { name: "橡皮擦" }));
    pointerStroke(canvas, [30, 30], [80, 50]);
    expect(screen.getByRole("button", { name: "撤销" })).not.toBeDisabled();
    await user.click(screen.getByRole("button", { name: "撤销" }));
    expect(screen.getByRole("button", { name: "重做" })).not.toBeDisabled();
    await user.click(screen.getByRole("button", { name: "重做" }));
    pointerStroke(canvas, [40, 40], [90, 60]);

    await user.click(screen.getByRole("button", { name: "保存标注" }));
    await waitFor(() => expect(saveAttachmentAnnotation).toHaveBeenCalledTimes(1));
    const call = saveAttachmentAnnotation.mock.calls[0]!;
    const savedOps = JSON.parse(String(call[4])) as { ops: AnnotationOp[] };
    expect(savedOps.ops.some((op) => op.kind === "eraser")).toBe(true);
    expect(savedOps.ops.some((op) => op.kind === "redact")).toBe(true);
    expect(call[5]).toBe(true);
    // 已限制外发 OCR 的附件保存后仍保持限制，不会因擦除自动放开。
    expect(screen.queryByText("此附件的识别内容不再提供给外部助手")).toBeNull();
    expect(await screen.findByRole("status")).toHaveTextContent("标注已保存，原图已安全保留");
  });

  it("annotationsJson 损坏时锁定只读成图，绝不请求或展示未遮挡原图，二次确认后才可还原原图", async () => {
    mockCanvasForJsdom();
    const readAttachmentPreview = vi.fn(async (_id: string, preferOriginal?: boolean) => {
      if (preferOriginal) throw new Error("不应加载未遮挡原图");
      if (cleared) {
        return {
          mimeType: "image/png",
          dataUrl: "data:image/png;base64,T1JJR0lOQUw=",
          relPath: "2026/12/att-1.png",
          version: 3,
          hasAnnotation: false,
          annotationsJson: null,
          ocrExternalBlocked: true,
        };
      }
      return {
        mimeType: "image/png",
        dataUrl: FAKE_PNG,
        relPath: "2026/12/att-1.png",
        version: 2,
        hasAnnotation: true,
        annotationsJson: '{"version":1,"ops":[{"kind":"redact",',
        ocrExternalBlocked: false,
      };
    });
    let cleared = false;
    const clearAttachmentAnnotation = vi.fn(async () => {
      cleared = true;
      return {
        id: "att-1",
        noteId: "note-1",
        draftId: null,
        relPath: "2026/12/att-1.png",
        digest: "d",
        ocrStatus: "done",
        ocrRaw: null,
        ocrEdited: null,
        linesJson: null,
        modelVersion: null,
        version: 3,
        createdAt: 1,
        deletedAt: null,
        ocrExternalBlocked: true,
      };
    });
    const copyImageToClipboard = vi.fn(async () => true);
    setRuntimeApi({ readAttachmentPreview, clearAttachmentAnnotation, copyImageToClipboard } as never);
    const user = userEvent.setup();
    render(<ImageViewer attachmentId="att-1" />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "标注数据异常，为保护遮挡内容已锁定为只读成图",
    );
    // 只读成图已展示；绝不加载未遮挡原图
    const img = await screen.findByAltText("att-1.png");
    expect(img).toHaveAttribute("src", FAKE_PNG);
    expect(screen.queryByAltText(/原图底图/)).toBeNull();
    expect(screen.queryByLabelText("截图标注画布")).toBeNull();
    expect(readAttachmentPreview).toHaveBeenCalledWith("att-1");
    expect(readAttachmentPreview).not.toHaveBeenCalledWith("att-1", true);
    // 绘图工具与保存被禁用
    expect(screen.getByRole("button", { name: "抓手" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "遮挡" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "保存标注" })).toBeDisabled();

    // 可安全复制只读成图
    await user.click(screen.getByRole("button", { name: "复制图片" }));
    await waitFor(() => expect(copyImageToClipboard).toHaveBeenCalledWith(FAKE_PNG));

    // 还原原图需要二次确认
    await user.click(within(screen.getByRole("alert")).getByRole("button", { name: "还原原图" }));
    const dialog = await screen.findByRole("alertdialog", { name: "确认还原原图" });
    expect(dialog).toHaveTextContent("解除遮挡保护");
    expect(clearAttachmentAnnotation).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "确认还原" }));
    await waitFor(() =>
      expect(clearAttachmentAnnotation).toHaveBeenCalledWith(expect.any(String), "att-1", 2),
    );
    await waitFor(() =>
      expect(screen.queryByRole("alert")).toBeNull(),
    );
    expect(await screen.findByRole("status")).toHaveTextContent(
      "已还原为原图（OCR 外发限制仍独立保留）",
    );
    // 还原后恢复可编辑（原图就绪前不显示未遮挡原图）
    expect(readAttachmentPreview).toHaveBeenCalledWith("att-1");
    expect(screen.getByRole("button", { name: "抓手" })).not.toBeDisabled();
    await act(async () => {
      await Promise.resolve();
    });
  });

  it("后台 OCR 推进版本号但标注未变时，保存标注自动同步最新版本重试成功；若标注本身被改则保留冲突报错", async () => {
    mockCanvasForJsdom();
    let serverVersion = 1;
    let serverHasAnnotation = false;
    let serverAnnotationsJson: string | null = null;
    const readAttachmentPreview = vi.fn(async () => ({
      mimeType: "image/png",
      dataUrl: FAKE_PNG,
      relPath: "2026/12/ocr-race.png",
      version: serverVersion,
      hasAnnotation: serverHasAnnotation,
      annotationsJson: serverAnnotationsJson,
      ocrExternalBlocked: false,
      hasOcrText: serverVersion >= 2,
    }));
    const saveAttachmentAnnotation = vi.fn(
      async (
        _op: string,
        _id: string,
        baseVersion: number,
        _png: string,
        annotationsJson: string,
        hasRedaction: boolean,
      ) => {
        if (baseVersion !== serverVersion) {
          throw new IpcError({
            code: "VERSION_CONFLICT",
            message: `对象已被其他操作修改，当前版本为 ${serverVersion}，请重新读取后再提交。`,
            currentVersion: serverVersion,
            details: null,
          });
        }
        serverVersion += 1;
        serverHasAnnotation = true;
        serverAnnotationsJson = annotationsJson;
        return {
          id: "att-ocr",
          noteId: "note-1",
          draftId: null,
          relPath: "2026/12/ocr-race.png",
          digest: "d",
          ocrStatus: "done",
          ocrRaw: "demo",
          ocrEdited: null,
          linesJson: null,
          modelVersion: null,
          version: serverVersion,
          createdAt: 1,
          deletedAt: null,
          annotationsJson,
          ocrExternalBlocked: hasRedaction,
        };
      },
    );
    const ocrHandlers: Array<(ev: { id: string; version: number; kind: string }) => void> = [];
    setRuntimeApi({ readAttachmentPreview, saveAttachmentAnnotation } as never);
    setEventSubscriber(async (event, handler) => {
      if (event === "ocr:done") {
        ocrHandlers.push(handler as (ev: { id: string; version: number; kind: string }) => void);
      }
      return () => undefined;
    });

    const user = userEvent.setup();
    render(<ImageViewer attachmentId="att-ocr" />);
    const baseImg = await screen.findByAltText("ocr-race.png 原图底图");
    Object.defineProperty(baseImg, "naturalWidth", { value: 400, configurable: true });
    Object.defineProperty(baseImg, "naturalHeight", { value: 300, configurable: true });
    fireEvent.load(baseImg);
    const canvas = await screen.findByLabelText("截图标注画布");
    prepCanvas(canvas);

    // 场景 1：未收到事件时后台 OCR 已将版本从 1 推进到 2（标注仍为空），保存应自动拉新版本 2 重试并成功
    serverVersion = 2;
    await user.click(screen.getByRole("button", { name: "矩形" }));
    pointerStroke(canvas, [20, 20], [120, 90]);
    await user.click(screen.getByRole("button", { name: "保存标注" }));

    await waitFor(() => expect(saveAttachmentAnnotation).toHaveBeenCalledTimes(2));
    expect(saveAttachmentAnnotation.mock.calls[0]?.[2]).toBe(1);
    expect(saveAttachmentAnnotation.mock.calls[1]?.[2]).toBe(2);
    expect(await screen.findByRole("status")).toHaveTextContent("标注已保存，原图已安全保留");

    // 场景 2：收到 ocr:done 事件（仅非标注字段变化，版本 3 -> 4），ImageViewer 静默同步版本后首次提交即成功
    serverVersion = 4;
    await act(async () => {
      ocrHandlers.forEach((fn) => fn({ id: "att-ocr", version: 4, kind: "ocr:done" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    pointerStroke(canvas, [30, 30], [150, 120]);
    await user.click(screen.getByRole("button", { name: "保存标注" }));
    await waitFor(() => expect(saveAttachmentAnnotation).toHaveBeenCalledTimes(3));
    expect(saveAttachmentAnnotation.mock.calls[2]?.[2]).toBe(4);

    // 场景 3：另一处真的修改了 annotationsJson（版本 5 -> 6），绝不静默覆盖，明确提示冲突
    serverVersion = 6;
    serverAnnotationsJson = JSON.stringify({
      version: 1,
      ops: [{ kind: "rect", color: "#000000", width: 2, x: 1, y: 1, w: 50, h: 50 }],
    });
    pointerStroke(canvas, [40, 40], [160, 130]);
    await user.click(screen.getByRole("button", { name: "保存标注" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("当前版本为 6");
    expect(saveAttachmentAnnotation).toHaveBeenCalledTimes(4);
  });
});
