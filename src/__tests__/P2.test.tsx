import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttachmentStrip } from "../components/AttachmentStrip";
import { resetRuntime, setEventSubscriber, setRuntimeApi } from "../ipc/client";
import type { Attachment } from "../ipc/types";
import { ImageViewer } from "../windows/ImageViewer";
import { SettingsDrawer } from "../windows/SettingsDrawer";
import { installApi, makeOcrHealth, makeSettingsMap } from "./helpers";

const FAKE_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

afterEach(() => {
  vi.restoreAllMocks();
  resetRuntime();
  setEventSubscriber(null);
});

function mockCanvasForJsdom() {
  const ctxMock = {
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
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "round",
    lineJoin: "round",
    font: "",
    textBaseline: "top",
  } as unknown as CanvasRenderingContext2D;

  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctxMock);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(FAKE_PNG_DATA_URL);
  return ctxMock;
}

describe("P2 截图标注、遮挡提示、未保存守卫与单文件 ZIP 备份恢复", () => {
  it("ImageViewer 标注模式：加载纯净原图、绘制遮挡、复制提示、首次遮挡保存提示与核对正文入口", async () => {
    mockCanvasForJsdom();
    const readAttachmentPreview = vi.fn(async (id: string, preferOriginal?: boolean) => ({
      mimeType: "image/png",
      dataUrl: FAKE_PNG_DATA_URL,
      relPath: `2026/12/${id}.png`,
      version: 2,
      hasAnnotation: false,
      annotationsJson: null,
      ocrExternalBlocked: false,
      hasOcrText: true,
      noteId: "note-99",
      ocrInsertedInNote: true,
      ...(preferOriginal ? {} : {}),
    }));
    const copyImageToClipboard = vi.fn(async () => true);
    const saveAttachmentAnnotation = vi.fn(
      async (
        _opId: string,
        _attId: string,
        _baseVersion: number,
        _pngBase64: string,
        _annotationsJson: string,
        _hasRedaction: boolean,
      ) => ({
        id: "att-1",
        noteId: "note-99",
        draftId: null,
        relPath: "2026/12/att-1.png",
        digest: "orig-sha",
        ocrStatus: "done" as const,
        ocrRaw: "13800138999",
        ocrEdited: null,
        linesJson: null,
        modelVersion: "pp-ocrv6-tiny",
        version: 3,
        createdAt: 1000,
        deletedAt: null,
        annotatedRelPath: "annotated/a1.png",
        annotationsJson: '{"version":1,"ops":[]}',
        annotationDigest: "ann-sha",
        ocrExternalBlocked: true,
      }),
    );
    const openNoteWindow = vi.fn(async () => "note-win-99");

    setRuntimeApi({
      readAttachmentPreview,
      copyImageToClipboard,
      saveAttachmentAnnotation,
      openNoteWindow,
    });
    const openHandlers: Array<(id: string) => void> = [];
    setEventSubscriber(async (event, handler) => {
      if (event === "image-preview:open") {
        openHandlers.push(handler as (id: string) => void);
      }
      return () => undefined;
    });

    const user = userEvent.setup();
    render(<ImageViewer attachmentId="att-1" />);

    const img = await screen.findByAltText("att-1.png");
    Object.defineProperty(img, "naturalWidth", { value: 400, configurable: true });
    Object.defineProperty(img, "naturalHeight", { value: 300, configurable: true });
    fireEvent.load(img);

    // v0.2.2：移除顶栏「标注 / 退出标注」开关，底部常驻工具栏默认选中抓手。
    expect(await screen.findByRole("region", { name: "标注工具栏" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "标注" })).toBeNull();
    expect(screen.queryByRole("button", { name: "退出标注" })).toBeNull();
    expect(screen.getByRole("button", { name: "抓手" })).toHaveAttribute("aria-pressed", "true");
    // 无标注时直接使用当前原图，不额外请求 preferOriginal。
    expect(readAttachmentPreview).toHaveBeenCalledWith("att-1");

    const baseImg = await screen.findByAltText("att-1.png 原图底图");
    Object.defineProperty(baseImg, "naturalWidth", { value: 400, configurable: true });
    Object.defineProperty(baseImg, "naturalHeight", { value: 300, configurable: true });
    fireEvent.load(baseImg);
    expect(await screen.findByLabelText("截图标注画布")).toBeInTheDocument();

    // 选择「遮挡」工具并在画布上拖拽绘制一笔
    await user.click(screen.getByRole("button", { name: "遮挡" }));
    const canvas = screen.getByLabelText("截图标注画布");
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 400,
      height: 300,
      right: 400,
      bottom: 300,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    fireEvent.pointerDown(canvas, { button: 0, clientX: 20, clientY: 20, pointerId: 1 });
    fireEvent.pointerMove(canvas, { button: 0, clientX: 160, clientY: 80, pointerId: 1 });
    fireEvent.pointerUp(canvas, { button: 0, clientX: 160, clientY: 80, pointerId: 1 });

    // 未保存时尝试切图 -> 弹出「保存后继续 / 放弃修改 / 继续编辑」确认，选「继续编辑」留在原图
    openHandlers.forEach((fn) => fn("att-2"));
    const guard = await screen.findByRole("alertdialog", { name: "未保存标注确认" });
    expect(within(guard).getByRole("button", { name: "保存后继续" })).toBeInTheDocument();
    expect(within(guard).getByRole("button", { name: "放弃修改" })).toBeInTheDocument();
    await user.click(within(guard).getByRole("button", { name: "继续编辑" }));
    expect(screen.queryByRole("alertdialog", { name: "未保存标注确认" })).toBeNull();

    // 只复制处理后的图片：不改原件，提示固定文案
    await user.click(screen.getByRole("button", { name: "复制图片" }));
    await waitFor(() => expect(copyImageToClipboard).toHaveBeenCalledWith(FAKE_PNG_DATA_URL));
    expect(await screen.findByRole("status")).toHaveTextContent("已复制处理后的图片，便签原件未变");

    // 保存遮挡：传 hasRedaction = true，显示首次遮挡文案与「核对正文」按钮
    await user.click(screen.getByRole("button", { name: "保存标注" }));
    await waitFor(() => expect(saveAttachmentAnnotation).toHaveBeenCalledTimes(1));
    expect(saveAttachmentAnnotation.mock.calls[0]?.[5]).toBe(true);
    const toast = await screen.findByRole("status");
    expect(toast).toHaveTextContent(
      "本机保留原图和识别文字。此附件的识别内容不再提供给外部助手",
    );
    await user.click(within(toast).getByRole("button", { name: "核对正文" }));
    expect(openNoteWindow).toHaveBeenCalledWith("note-99", false, true);
  });

  it("AttachmentStrip 展示已限制外发 OCR 状态，需显式二次确认才解除限制", async () => {
    const readAttachmentPreview = vi.fn().mockResolvedValue({
      mimeType: "image/png",
      dataUrl: FAKE_PNG_DATA_URL,
      relPath: "2026/12/a.png",
    });
    const setAttachmentOcrExternalBlocked = vi.fn().mockResolvedValue({
      id: "att-sec",
      ocrExternalBlocked: false,
      version: 4,
    });
    const onRefresh = vi.fn();
    installApi({ readAttachmentPreview, setAttachmentOcrExternalBlocked });

    const att: Attachment = {
      id: "att-sec",
      noteId: "note-1",
      draftId: null,
      relPath: "2026/12/a.png",
      digest: "sha",
      ocrStatus: "done",
      ocrRaw: "13800138999",
      ocrEdited: null,
      linesJson: null,
      modelVersion: "pp-ocrv6-tiny",
      version: 3,
      createdAt: 1000,
      deletedAt: null,
      annotatedRelPath: "annotated/a.png",
      ocrExternalBlocked: true,
    };

    const user = userEvent.setup();
    render(<AttachmentStrip attachments={[att]} onRefresh={onRefresh} />);

    expect(await screen.findByText("已标注")).toBeInTheDocument();
    expect(screen.getByText("已限制外发 OCR")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "允许外部读取 OCR" }));
    expect(setAttachmentOcrExternalBlocked).not.toHaveBeenCalled();

    const dialog = screen.getByRole("alertdialog", { name: "确认重新开放附件 OCR 外发" });
    await user.click(within(dialog).getByRole("button", { name: "确认允许" }));
    await waitFor(() =>
      expect(setAttachmentOcrExternalBlocked).toHaveBeenCalledWith(
        expect.any(String),
        "att-sec",
        3,
        false,
      ),
    );
    expect(onRefresh).toHaveBeenCalled();
  });

  it("SettingsDrawer 数据页展示单文件 ZIP 说明、原生选择器与整库替换二次确认", async () => {
    const pickBackupPath = vi
      .fn()
      .mockResolvedValue("D:\\Backups\\星便签备份-20261223-213005.zip");
    const inspectBackup = vi.fn().mockResolvedValue({
      path: "D:\\Backups\\星便签备份-20261223-213005.zip",
      format: "zip",
      createdAt: 1_798_000_000_000,
      appVersion: "0.2.0",
      schemaVersion: 9,
      noteCount: 12,
      itemCount: 4,
      attachmentCount: 6,
      totalBytes: 512_000,
    });
    const stageInPlaceRestore = vi.fn().mockResolvedValue({
      restoredFrom: "D:\\Backups\\星便签备份-20261223-213005.zip",
      stagedDir: "D:\\Data\\.restore-pending-1",
      schemaVersion: 9,
      attachmentCount: 6,
      format: "zip",
      restartRequired: true,
    });
    const openInExplorer = vi.fn().mockResolvedValue(true);

    installApi({
      getSettings: vi.fn().mockResolvedValue(makeSettingsMap({})),
      getLegacyCredentialStatus: vi.fn().mockResolvedValue({
        service: "com.stellajot.desktop",
        account: "ai.api_key",
        hasKeyringSecret: false,
        hasSettingsResidue: false,
        present: false,
        keyringError: null,
      }),
      ocrHealth: vi.fn().mockResolvedValue(makeOcrHealth()),
      listBackups: vi.fn().mockResolvedValue([
        {
          backupDir: "D:\\Backups\\星便签备份-20261223-213005.zip",
          createdAt: 1_798_000_000_000,
          schemaVersion: 9,
          attachmentCount: 6,
          noteCount: 12,
          itemCount: 4,
          totalBytes: 512_000,
          format: "zip",
          fileName: "星便签备份-20261223-213005.zip",
        },
      ]),
      getShortcutStatus: vi.fn().mockResolvedValue({
        accelerator: "Alt+Space",
        registered: true,
        error: null,
        hint: "Alt+Space",
      }),
      pickBackupPath,
      inspectBackup,
      stageInPlaceRestore,
      openInExplorer,
    });

    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    await user.click(screen.getByRole("tab", { name: "数据" }));

    expect(
      screen.getByText("普通资料随包保存，私密内容保持加密。请将恢复密钥与备份分开保管。"),
    ).toBeInTheDocument();

    // 点击顶部「打开所在文件夹」
    const openButtons = screen.getAllByRole("button", { name: "打开所在文件夹" });
    await user.click(openButtons[0]!);
    expect(openInExplorer).toHaveBeenCalledWith("D:\\Backups\\星便签备份-20261223-213005.zip");

    // 选择备份 ZIP 并触发原地恢复确认
    await user.click(screen.getByRole("button", { name: "选择备份 ZIP" }));
    await waitFor(() => expect(pickBackupPath).toHaveBeenCalledWith("zip"));
    await waitFor(() =>
      expect(inspectBackup).toHaveBeenCalledWith("D:\\Backups\\星便签备份-20261223-213005.zip"),
    );

    await user.click(screen.getByRole("button", { name: "恢复到本机并重启" }));
    const confirm = screen.getByRole("alertdialog", { name: "确认从备份恢复本机数据" });
    expect(confirm).toHaveTextContent(
      "恢复将替换本机普通和私密空间的全部数据，不会合并。继续前将保留本机当前备份。",
    );
    expect(stageInPlaceRestore).not.toHaveBeenCalled();

    await user.click(within(confirm).getByRole("button", { name: "确认替换并重启" }));
    await waitFor(() =>
      expect(stageInPlaceRestore).toHaveBeenCalledWith(
        "D:\\Backups\\星便签备份-20261223-213005.zip",
        true,
      ),
    );
  });
});
