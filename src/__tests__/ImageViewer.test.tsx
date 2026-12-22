import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetRuntime, setEventSubscriber, setRuntimeApi } from "../ipc/client";
import { ImageViewer } from "../windows/ImageViewer";

afterEach(() => {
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
    expect(scaleBadge()).toBe("适应");

    // 双击图片在 适应 <-> 1:1 之间切换
    fireEvent.doubleClick(img);
    expect(scaleBadge()).toBe("100%");

    // 点击放大按钮
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    expect(scaleBadge()).toBe("125%");

    // 点击适应恢复
    fireEvent.click(screen.getByRole("button", { name: "适应" }));
    expect(scaleBadge()).toBe("适应");

    // 复用窗口切换另一张截图
    openHandlers.forEach((fn) => fn("att-2"));
    await waitFor(() =>
      expect(screen.getByAltText("att-2.png")).toHaveAttribute(
        "src",
        "data:image/png;base64,att-2",
      ),
    );
  });
});
