import { useEffect, useRef, useState } from "react";
import { api } from "../ipc/client";
import type { PrivateAttachmentInfo } from "../ipc/types";
import { t } from "../lib/i18n";

// 一次只解密一张，队列仅持有任务，不缓存原图或标注操作栈。
let pending = Promise.resolve();

async function thumbnail(url: string): Promise<string> {
  const image = new Image();
  image.src = url;
  try {
    await image.decode();
    const ratio = Math.min(1, 336 / image.naturalWidth, 224 / image.naturalHeight);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
    const context = canvas.getContext("2d");
    if (!context) throw new Error(t("无法生成缩略图", "Unable to generate thumbnail"));
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  } finally {
    image.removeAttribute("src");
  }
}

export function VaultThumbnail({ attachment, draft, onOpen }: {
  attachment: PrivateAttachmentInfo;
  draft?: boolean;
  onOpen: (id: string) => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [preview, setPreview] = useState<{ url: string; annotated: boolean }>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const { id, originalName } = attachment;

  useEffect(() => {
    const element = button.current;
    if (!element) return;
    let active = true;
    let queued = false;
    let visible = false;
    function load() {
      if (queued || !active) return;
      queued = true;
      pending = pending.then(async () => {
        if (!active || !visible) {
          queued = false;
          return;
        }
        try {
          const item = await api.vaultReadAttachmentPreview(id);
          if (!active) return;
          const url = await thumbnail(item.dataUrl);
          if (active) setPreview({ url, annotated: !!item.hasAnnotation });
        } catch {
          if (active) setFailed(true);
        }
      });
    }
    const observer = typeof IntersectionObserver === "undefined" ? null :
      new IntersectionObserver(([entry]) => {
        visible = !!entry?.isIntersecting;
        if (visible) {
          load();
        } else if (active) {
          // 滚出视口立即释放明文缩略图 dataURL，与 NoteCover 内存策略对齐。
          queued = false;
          setPreview(undefined);
        }
      }, { rootMargin: "100px" });
    if (observer) observer.observe(element);
    else {
      visible = true;
      load();
    }
    return () => {
      active = false;
      observer?.disconnect();
    };
  }, [id, attempt]);

  return (
    <button
      ref={button}
      type="button"
      className="vault-att-thumb-btn"
      aria-label={
        failed
          ? t(`重试加载 ${originalName}`, `Retry loading ${originalName}`)
          : t(`查看并标注加密图片 ${originalName}`, `View and annotate encrypted image ${originalName}`)
      }
      title={failed ? t("重试加载", "Retry loading") : t("双击放大查看与标注", "Double-click to zoom and annotate")}
      onClick={(event) => {
        event.stopPropagation();
        if (failed) {
          setFailed(false);
          setAttempt((n) => n + 1);
        }
      }}
      onDoubleClick={(event) => {
        event.stopPropagation();
        if (!failed) onOpen(id);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !failed) {
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) onOpen(id);
        }
      }}
    >
      {preview ? (
        <img src={preview.url} alt={originalName} className={draft ? "vault-draft-att-thumb" : "vault-att-thumb"} />
      ) : (
        <span className={draft ? "vault-draft-att-thumb" : "vault-att-placeholder"}>{failed ? t("重试", "Retry") : "…"}</span>
      )}
      {(preview?.annotated ?? attachment.hasAnnotation) && (
        <span className="vault-att-annotated-badge">{t("已标注", "Annotated")}</span>
      )}
    </button>
  );
}
