import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttachmentStrip } from "../components/AttachmentStrip";
import { resetRuntime, setRuntimeApi } from "../ipc/client";
import { installApi, makeAttachment } from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
  resetRuntime();
});

const FAKE_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

describe("v0.2.2 独立便签窗 OCR 校对文本框加长", () => {
  it("正常校对文本框初始 184px（rows=8）并按内容自适应最高 320px，超出内部滚动", async () => {
    const attachment = makeAttachment({
      id: "att-strip",
      noteId: "note-1",
      draftId: null,
      ocrStatus: "done",
      ocrRaw: "第一行识别文字",
    });
    installApi({
      readAttachmentPreview: vi.fn().mockResolvedValue({
        mimeType: "image/png",
        dataUrl: FAKE_PNG,
        relPath: attachment.relPath,
      }),
    });
    const user = userEvent.setup();
    render(<AttachmentStrip attachments={[attachment]} onRefresh={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "展开" }));
    const textarea = (await screen.findByLabelText("OCR 文字修订")) as HTMLTextAreaElement;
    expect(textarea).toHaveAttribute("rows", "8");
    expect(textarea.style.height).toBe("184px");
    expect(textarea.style.overflowY).toBe("hidden");

    Object.defineProperty(textarea, "scrollHeight", { configurable: true, value: 520 });
    fireEvent.change(textarea, { target: { value: "很长的识别校对内容\n".repeat(30) } });
    await waitFor(() => expect(textarea.style.height).toBe("320px"));
    expect(textarea.style.overflowY).toBe("auto");

    // 内容回缩后恢复最小高度
    Object.defineProperty(textarea, "scrollHeight", { configurable: true, value: 120 });
    fireEvent.change(textarea, { target: { value: "短文本" } });
    await waitFor(() => expect(textarea.style.height).toBe("184px"));
    expect(textarea.style.overflowY).toBe("hidden");
  });

  it("识别失败的手动录入文本框同样 rows=8 且初始 184px", async () => {
    const attachment = makeAttachment({
      id: "att-failed",
      noteId: "note-1",
      draftId: null,
      ocrStatus: "failed",
      ocrRaw: null,
    });
    setRuntimeApi({
      readAttachmentPreview: vi.fn().mockResolvedValue({
        mimeType: "image/png",
        dataUrl: FAKE_PNG,
        relPath: attachment.relPath,
      }),
    });
    const user = userEvent.setup();
    render(<AttachmentStrip attachments={[attachment]} onRefresh={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "手动录入" }));
    const textarea = (await screen.findByLabelText("OCR 文字修订")) as HTMLTextAreaElement;
    expect(textarea).toHaveAttribute("rows", "8");
    expect(textarea.style.height).toBe("184px");
  });
});
