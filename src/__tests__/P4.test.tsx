import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PrivateVaultModal, PrivateVaultPanel } from "../components/PrivateVaultModal";
import { VaultThumbnail } from "../components/VaultThumbnail";
import { resetRuntime, setEventSubscriber, setRuntimeApi } from "../ipc/client";
import type { PrivateNote, VaultStatus } from "../ipc/types";
import { defaultColorConfig } from "../lib/colors";
import { ImageViewer } from "../windows/ImageViewer";
import { QuickBar } from "../windows/QuickBar";
import { makeDraft } from "./helpers";

afterEach(() => {
  cleanup();
  resetRuntime();
  setEventSubscriber(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeVaultStatus(overrides: Partial<VaultStatus> = {}): VaultStatus {
  return {
    initialized: true,
    unlocked: true,
    vaultId: "vault-001",
    vaultVersion: 1,
    sessionToken: 1,
    idleTimeoutMin: 3,
    ...overrides,
  };
}

function makePrivateNote(overrides: Partial<PrivateNote> = {}): PrivateNote {
  return {
    id: "pnote-1",
    body: "我的私密备忘",
    color: "none",
    version: 1,
    createdAt: 1_766_500_000_000,
    updatedAt: 1_766_500_000_000,
    deletedAt: null,
    attachments: [],
    ...overrides,
  };
}

describe("P4 独立私密空间（§5.1-§5.4 & v0.2.1 §1.2）", () => {
  it("QuickBar 点击锁按钮保持普通草稿原位不动，并打开独立私密新建提示", async () => {
    const saveDraft = vi.fn().mockResolvedValue(makeDraft({ body: "普通草稿内容" }));
    const onOpenPrivateCompose = vi.fn();

    setRuntimeApi({
      getDraft: vi.fn().mockResolvedValue(null),
      listAttachments: vi.fn().mockResolvedValue([]),
      saveDraft,
    });

    render(
      <QuickBar
        defaultDay="2026-12-23"
        colorConfig={defaultColorConfig()}
        onOpenPrivateCompose={onOpenPrivateCompose}
      />,
    );

    const textarea = await screen.findByPlaceholderText("随手记点什么…");
    fireEvent.change(textarea, { target: { value: "普通草稿内容" } });

    const lockBtn = screen.getByRole("button", { name: "新建私密便签" });
    fireEvent.click(lockBtn);

    expect(onOpenPrivateCompose).toHaveBeenCalledWith(true);
    expect((textarea as HTMLTextAreaElement).value).toBe("普通草稿内容");
  });

  it("回归：初始化展示恢复密钥尚未确认时触发 vault:locked，立即清空恢复密钥与复制入口", async () => {
    const syntheticKey = "SJ-11112222-33334444-55556666-77778888";
    let lockedListener: (() => void) | null = null;
    setEventSubscriber(async (event, handler) => {
      if (event === "vault:locked") {
        lockedListener = () => (handler as (payload: unknown) => void)({});
      }
      return () => {
        if (event === "vault:locked") lockedListener = null;
      };
    });

    setRuntimeApi({
      vaultStatus: vi.fn().mockResolvedValue(
        makeVaultStatus({ initialized: false, unlocked: false, vaultId: null, vaultVersion: 0, sessionToken: 0 }),
      ),
      vaultInit: vi.fn().mockResolvedValue({
        status: makeVaultStatus({ initialized: true, unlocked: true, sessionToken: 5 }),
        recoveryKey: syntheticKey,
      }),
      vaultListNotes: vi.fn().mockResolvedValue([]),
      vaultGetDraft: vi.fn().mockResolvedValue(null),
      vaultLock: vi.fn().mockResolvedValue(
        makeVaultStatus({ initialized: true, unlocked: false, sessionToken: 0 }),
      ),
    });

    const { container } = render(<PrivateVaultPanel active initialView="compose" />);

    expect(await screen.findByText("设置独立口令")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("设置独立口令"), {
      target: { value: "MySecretPass2026" },
    });
    fireEvent.change(screen.getByLabelText("确认独立口令"), {
      target: { value: "MySecretPass2026" },
    });
    fireEvent.click(screen.getByRole("button", { name: "启用私密空间" }));

    // 确认此时恢复密钥可见
    expect(await screen.findByText(syntheticKey)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制恢复密钥" })).toBeInTheDocument();

    // 在用户尚未点击「我已妥善保存恢复密钥」前，触发 vault:locked
    expect(lockedListener).not.toBeNull();
    act(() => {
      lockedListener!();
    });

    // DOM 与可见界面都必须立即移除恢复密钥和复制入口，并回到锁定态
    expect(await screen.findByRole("heading", { name: "私密空间已锁定" })).toBeInTheDocument();
    expect(screen.queryByText(syntheticKey)).toBeNull();
    expect(screen.queryByRole("button", { name: "复制恢复密钥" })).toBeNull();
    expect(container.textContent).not.toContain(syntheticKey);
  });

  it("首次初始化展示一次性恢复密钥，确认后支持 Enter/Ctrl+Enter 保存、Shift+Enter 换行，且 vault:locked 立即清屏", async () => {
    const vaultInit = vi.fn().mockResolvedValue({
      status: makeVaultStatus({ initialized: true, unlocked: true, sessionToken: 2 }),
      recoveryKey: "ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567",
    });
    const vaultCreateNote = vi.fn().mockResolvedValue(
      makePrivateNote({ body: "第一行\n第二行" }),
    );
    const vaultListNotes = vi.fn().mockResolvedValue([]);
    const vaultSaveDraft = vi.fn().mockResolvedValue({
      ownerKey: "private:compose",
      body: "",
      color: "none",
      version: 1,
      updatedAt: 1_766_500_000_000,
      attachments: [],
    });

    let lockedListener: (() => void) | null = null;
    setEventSubscriber(async (event, handler) => {
      if (event === "vault:locked") {
        lockedListener = () => (handler as (payload: unknown) => void)({});
      }
      return () => {
        if (event === "vault:locked") lockedListener = null;
      };
    });

    setRuntimeApi({
      vaultStatus: vi.fn().mockResolvedValue(
        makeVaultStatus({ initialized: false, unlocked: false, vaultId: null, vaultVersion: 0, sessionToken: 0 }),
      ),
      vaultInit,
      vaultListNotes,
      vaultGetDraft: vi.fn().mockResolvedValue(null),
      vaultSaveDraft,
      vaultCreateNote,
      vaultLock: vi.fn().mockResolvedValue(
        makeVaultStatus({ initialized: true, unlocked: false, sessionToken: 0 }),
      ),
    });

    render(
      <PrivateVaultModal
        open
        initialView="compose"
        hasOrdinaryDraft
        onClose={vi.fn()}
      />,
    );

    expect(await screen.findByText("设置独立口令")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("设置独立口令"), {
      target: { value: "MySecretPass2026" },
    });
    fireEvent.change(screen.getByLabelText("确认独立口令"), {
      target: { value: "MySecretPass2026" },
    });
    fireEvent.click(screen.getByRole("button", { name: "启用私密空间" }));

    expect(
      await screen.findByText("ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567"),
    ).toBeInTheDocument();
    expect(vaultInit).toHaveBeenCalledWith("MySecretPass2026", 3);

    fireEvent.click(screen.getByRole("button", { name: "我已妥善保存恢复密钥" }));

    expect(await screen.findByText("普通草稿仍保留，私密便签单独保存")).toBeInTheDocument();
    const editor = screen.getByLabelText("私密便签正文") as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "第一行" } });
    editor.setSelectionRange(3, 3);
    fireEvent.keyDown(editor, { key: "Enter", shiftKey: true });
    expect(editor.value).toBe("第一行\n");
    expect(vaultCreateNote).not.toHaveBeenCalled();

    fireEvent.change(editor, { target: { value: "第一行\n第二行" } });
    fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });

    await waitFor(() => {
      expect(vaultCreateNote).toHaveBeenCalledWith(
        "第一行\n第二行",
        "none",
        "private:compose",
      );
    });
    expect(await screen.findByText("已加密保存")).toBeInTheDocument();

    // 普通 Enter 同样提交保存
    fireEvent.change(editor, { target: { value: "第三行" } });
    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => expect(vaultCreateNote).toHaveBeenCalledTimes(2));

    expect(lockedListener).not.toBeNull();
    act(() => {
      lockedListener!();
    });
    expect(await screen.findByRole("heading", { name: "私密空间已锁定" })).toBeInTheDocument();
    expect(screen.queryByText("第一行")).toBeNull();
  });

  it("私密便签支持截图加密上传与卡片原位编辑（复用普通便签工具栏与彩色底色）", async () => {
    const captureRegion = vi.fn().mockResolvedValue("data:image/png;base64,iVBORw0KGgo=");
    const vaultAddAttachmentBytes = vi.fn().mockResolvedValue({
      id: "patt-1",
      noteId: null,
      draftOwnerKey: "private:compose",
      originalName: "private-shot.png",
      mimeType: "image/png",
      sizeBytes: 32,
      createdAt: Date.now(),
    });
    const vaultUpdateNote = vi.fn().mockResolvedValue({
      id: "pn-1",
      body: "修改后的私密正文",
      color: "amber",
      version: 2,
      createdAt: Date.now() - 5000,
      updatedAt: Date.now(),
      deletedAt: null,
      attachments: [],
    });
    const samplePrivateNote = {
      id: "pn-1",
      body: "私密卡片原正文",
      color: "blue",
      version: 1,
      createdAt: Date.now() - 5000,
      updatedAt: Date.now() - 1000,
      deletedAt: null,
      attachments: [],
    };
    setRuntimeApi({
      vaultStatus: vi.fn().mockResolvedValue(makeVaultStatus({ sessionToken: 5 })),
      vaultListNotes: vi.fn().mockResolvedValue([samplePrivateNote]),
      vaultGetDraft: vi.fn().mockResolvedValue(null),
      vaultSaveDraft: vi.fn().mockResolvedValue(null),
      vaultReadAttachmentPreview: vi.fn().mockResolvedValue({
        id: "patt-1",
        originalName: "private-shot.png",
        mimeType: "image/png",
        dataUrl: "data:image/png;base64,iVBORw0KGgo=",
      }),
      vaultAddAttachmentBytes,
      vaultUpdateNote,
      captureRegion,
    });

    render(<PrivateVaultPanel active initialView="list" />);
    const cardText = await screen.findByText("私密卡片原正文");
    const cardLi = cardText.closest("li") as HTMLElement;
    expect(cardLi).toHaveAttribute("data-paper", "blue");

    // 1) 新建区支持直接截图并走 vaultAddAttachmentBytes 加密存储
    fireEvent.click(screen.getByRole("button", { name: "私密截图" }));
    await waitFor(() => expect(captureRegion).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(vaultAddAttachmentBytes).toHaveBeenCalledWith(
        null,
        "private:compose",
        expect.stringMatching(/^private-shot-\d+\.png$/),
        "data:image/png;base64,iVBORw0KGgo=",
      ),
    );

    // 2) 点击卡片正文直接原位展开编辑并保存
    fireEvent.click(cardText);
    const editArea = (await screen.findByLabelText("编辑私密便签正文")) as HTMLTextAreaElement;
    expect(editArea.value).toBe("私密卡片原正文");
    fireEvent.change(editArea, { target: { value: "修改后的私密正文" } });
    fireEvent.keyDown(editArea, { key: "Enter" });
    await waitFor(() =>
      expect(vaultUpdateNote).toHaveBeenCalledWith(
        "pn-1",
        1,
        "修改后的私密正文",
        "blue",
        "private:edit:pn-1",
      ),
    );
  });

  it("管理页验证口令后重新生成恢复密钥，且同样受 vault:locked 清屏保护", async () => {
    const newSyntheticKey = "SJ-AAAA1111-BBBB2222-CCCC3333-DDDD4444";
    const vaultRegenerateRecoveryKey = vi.fn().mockResolvedValue({
      status: makeVaultStatus({ vaultVersion: 2, sessionToken: 9 }),
      recoveryKey: newSyntheticKey,
    });
    let lockedListener: (() => void) | null = null;
    setEventSubscriber(async (event, handler) => {
      if (event === "vault:locked") {
        lockedListener = () => (handler as (payload: unknown) => void)({});
      }
      return () => {
        if (event === "vault:locked") lockedListener = null;
      };
    });

    setRuntimeApi({
      vaultStatus: vi.fn().mockResolvedValue(makeVaultStatus({ sessionToken: 9 })),
      vaultListNotes: vi.fn().mockResolvedValue([]),
      vaultGetDraft: vi.fn().mockResolvedValue(null),
      vaultRegenerateRecoveryKey,
    });

    const { container } = render(<PrivateVaultPanel active initialView="list" />);

    fireEvent.click(await screen.findByRole("button", { name: "私密管理" }));
    fireEvent.change(await screen.findByLabelText("验证口令以重生成恢复密钥"), {
      target: { value: "CurrentPass123" },
    });
    fireEvent.click(screen.getByRole("button", { name: "重新生成恢复密钥" }));

    expect(await screen.findByText(newSyntheticKey)).toBeInTheDocument();
    expect(vaultRegenerateRecoveryKey).toHaveBeenCalledWith("CurrentPass123");

    act(() => {
      lockedListener!();
    });
    expect(await screen.findByRole("heading", { name: "私密空间已锁定" })).toBeInTheDocument();
    expect(container.textContent).not.toContain(newSyntheticKey);
  });

  it("忘记口令重置密钥并清空私密空间需要两步独立确认，默认焦点均在「取消」，Esc 立即取消", async () => {
    const vaultResetAndWipe = vi.fn().mockResolvedValue(
      makeVaultStatus({ initialized: false, unlocked: false, vaultId: null, vaultVersion: 0, sessionToken: 0 }),
    );

    setRuntimeApi({
      vaultStatus: vi.fn().mockResolvedValue(
        makeVaultStatus({ initialized: true, unlocked: false, vaultId: "vault-007", vaultVersion: 3, sessionToken: 0 }),
      ),
      vaultResetAndWipe,
    });

    render(<PrivateVaultPanel active initialView="list" />);

    const resetTrigger = await screen.findByRole("button", {
      name: "忘记口令 / 重置密钥并清空",
    });
    fireEvent.click(resetTrigger);

    const cancel1 = await screen.findByRole("button", { name: "取消" });
    expect(document.activeElement).toBe(cancel1);
    expect(vaultResetAndWipe).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });
    expect(vaultResetAndWipe).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "忘记口令 / 重置密钥并清空" }));
    fireEvent.click(await screen.findByRole("button", { name: "继续重置" }));

    expect(
      await screen.findByText(/确定清空并重置密钥？此操作无法撤销/),
    ).toBeInTheDocument();
    const cancel2 = screen.getByRole("button", { name: "取消" });
    expect(document.activeElement).toBe(cancel2);
    expect(vaultResetAndWipe).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "确认删除并重置" }));
    await waitFor(() => {
      expect(vaultResetAndWipe).toHaveBeenCalledWith("vault-007", 3);
    });
    expect(await screen.findByText("设置独立口令")).toBeInTheDocument();
  });

  it("私密卡片自动展示加密缩略图、支持双击打开独立加密标注窗、清单进度、复制正文与防误触工具栏顺序", async () => {
    vi.stubGlobal("Image", class {
      naturalWidth = 1600;
      naturalHeight = 900;
      async decode() {}
      removeAttribute() {}
    });
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as never);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,AA==");
    const vaultOpenImagePreview = vi.fn().mockResolvedValue("img-preview-vault");
    const vaultReadAttachmentPreview = vi.fn().mockResolvedValue({
      id: "patt-99",
      originalName: "secret-receipt.png",
      mimeType: "image/png",
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
      version: 2,
      hasAnnotation: true,
      annotationsJson: '{"version":1,"ops":[]}',
    });
    const noteWithAttAndChecklist = {
      id: "p-parity",
      body: "私密核对清单\n- [x] 已核对第一项\n- [ ] 待核对第二项",
      color: "blue",
      version: 1,
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
      deletedAt: null,
      attachments: [
        {
          id: "patt-99",
          noteId: "p-parity",
          draftOwnerKey: null,
          originalName: "secret-receipt.png",
          mimeType: "image/png",
          sizeBytes: 2048,
          createdAt: 1700000000000,
          version: 2,
          hasAnnotation: true,
        },
      ],
    };
    setRuntimeApi({
      vaultStatus: vi.fn().mockResolvedValue(
        makeVaultStatus({ initialized: true, unlocked: true, sessionToken: 9 }),
      ),
      vaultListNotes: vi.fn().mockResolvedValue([noteWithAttAndChecklist]),
      vaultGetDraft: vi.fn().mockResolvedValue(null),
      vaultReadAttachmentPreview,
      vaultOpenImagePreview,
    } as never);

    render(<PrivateVaultPanel active initialView="list" />);

    const thumbBtn = await screen.findByRole("button", {
      name: "查看并标注加密图片 secret-receipt.png",
    });
    expect(await screen.findByAltText("secret-receipt.png")).toHaveAttribute("src", "data:image/png;base64,AA==");
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 336, 189);
    expect(screen.getByText("已标注")).toBeInTheDocument();
    expect(screen.getByText("已完成 1/2")).toBeInTheDocument();

    fireEvent.doubleClick(thumbBtn);
    await waitFor(() => expect(vaultOpenImagePreview).toHaveBeenCalledWith("patt-99"));

    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    expect(await screen.findByRole("menuitem", { name: "复制正文" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("menuitem", { name: "编辑" }));
    const toolbar = await screen.findByRole("toolbar", { name: "编辑私密工具" });
    const buttons = Array.from(toolbar.querySelectorAll("button"));
    expect(buttons[0]).toHaveAttribute("aria-label", "删除便签");
    expect(buttons[buttons.length - 1]).toHaveAttribute("aria-label", "保存");
  });

  it("私密缩略图仅在进入视口时串行解密，离开私密页取消排队读取", async () => {
    const observers: Array<(visible: boolean) => void> = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
        observers.push((visible) => cb([{ isIntersecting: visible }]));
      }
      observe() {}
      disconnect() {}
    });
    let finish!: () => void;
    const read = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    setRuntimeApi({ vaultReadAttachmentPreview: read } as never);
    const { unmount } = render(<>
      {["a", "b", "c"].map((id) => (
        <VaultThumbnail key={id} onOpen={vi.fn()} attachment={{
          id, originalName: id, mimeType: "image/png", sizeBytes: 42,
          createdAt: 0, noteId: "note", draftOwnerKey: null,
        }} />
      ))}
    </>);
    expect(read).not.toHaveBeenCalled();
    await act(async () => {
      observers[0]!(true);
      observers[0]!(true);
      observers[1]!(true);
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith("a");
    unmount();
    await act(async () => finish());
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("ImageViewer 支持 vault: 加密图片读取与标注，且收到 vault:locked 立即清空明文", async () => {
    let lockedHandler: (() => void) | null = null;
    setEventSubscriber(async (event, handler) => {
      if (event === "vault:locked") lockedHandler = handler as () => void;
      return () => undefined;
    });
    const vaultReadAttachmentPreview = vi.fn().mockResolvedValue({
      id: "patt-lock",
      originalName: "vault-secret.png",
      mimeType: "image/png",
      dataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
      version: 1,
      hasAnnotation: false,
      annotationsJson: null,
    });
    setRuntimeApi({ vaultReadAttachmentPreview } as never);

    render(<ImageViewer attachmentId="vault:patt-lock" />);
    expect(await screen.findByText("vault-secret.png")).toBeInTheDocument();
    expect(screen.getByText("加密原图")).toBeInTheDocument();
    expect(vaultReadAttachmentPreview).toHaveBeenCalledWith("patt-lock");

    expect(lockedHandler).not.toBeNull();
    act(() => {
      lockedHandler!();
    });
    await waitFor(() => {
      expect(screen.queryByText("vault-secret.png")).toBeNull();
    });
  });

  it("独立快捷浮窗点击锁按钮复用普通输入框并保持锁激活，免解锁加密写入且不污染普通草稿", async () => {
    const saveDraft = vi.fn().mockResolvedValue(makeDraft({ body: "原普通草稿" }));
    const vaultStatus = vi.fn().mockResolvedValue(
      makeVaultStatus({ initialized: true, unlocked: false, canBlindWrite: true, sessionToken: 0 }),
    );
    const vaultQuickCreateNote = vi.fn().mockResolvedValue({
      id: "p-quick-1",
      createdAt: 1700000001000,
      sealed: true,
    });
    const hideQuickBar = vi.fn().mockResolvedValue(undefined);

    setRuntimeApi({
      getDraft: vi.fn().mockResolvedValue(null),
      listAttachments: vi.fn().mockResolvedValue([]),
      saveDraft,
      parseTime: vi.fn().mockResolvedValue({ raw: "", candidates: [] }),
      vaultStatus,
      vaultQuickCreateNote,
      hideQuickBar,
    } as never);

    render(<QuickBar defaultDay="2026-12-23" colorConfig={defaultColorConfig()} />);

    const textarea = (await screen.findByPlaceholderText("随手记点什么…")) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "原普通草稿" } });

    const lockBtn = screen.getByRole("button", { name: "新建私密便签" });
    fireEvent.click(lockBtn);

    await waitFor(() => expect(lockBtn).toHaveAttribute("aria-pressed", "true"));
    // 不弹出独立的私密口令解锁页，直接复用同一个输入框
    expect(screen.queryByLabelText("私密空间独立口令")).toBeNull();
    expect(textarea).toHaveAttribute("placeholder", "写下私密内容，加密存入私密空间（查看需解锁）…");
    expect(textarea.value).toBe("");

    const saveDraftCallsBeforePrivate = saveDraft.mock.calls.length;
    fireEvent.change(textarea, { target: { value: "免解锁快捷私密记录" } });
    // 私密输入期间绝不写入普通草稿
    expect(saveDraft.mock.calls.length).toBe(saveDraftCallsBeforePrivate);

    fireEvent.click(screen.getByRole("button", { name: "加密存入私密空间" }));
    await waitFor(() =>
      expect(vaultQuickCreateNote).toHaveBeenCalledWith("免解锁快捷私密记录", "none", []),
    );
    await waitFor(() => expect(lockBtn).toHaveAttribute("aria-pressed", "false"));
    // 提交后恢复原普通草稿且不回显私密正文
    expect(textarea.value).toBe("原普通草稿");
    expect(screen.getByText("已加密存入私密空间")).toBeInTheDocument();
  });

  it("独立快捷浮窗在私密空间未开启时点击锁显示紧凑内联提示而不遮挡变形", async () => {
    setRuntimeApi({
      getDraft: vi.fn().mockResolvedValue(null),
      listAttachments: vi.fn().mockResolvedValue([]),
      vaultStatus: vi.fn().mockResolvedValue(
        makeVaultStatus({ initialized: false, unlocked: false, canBlindWrite: false, sessionToken: 0 }),
      ),
      dockExpandRight: vi.fn().mockResolvedValue(undefined),
      hideQuickBar: vi.fn().mockResolvedValue(undefined),
    } as never);

    render(<QuickBar defaultDay="2026-12-23" colorConfig={defaultColorConfig()} />);

    await screen.findByPlaceholderText("随手记点什么…");
    const lockBtn = screen.getByRole("button", { name: "新建私密便签" });
    fireEvent.click(lockBtn);

    expect(
      await screen.findByText("尚未开启私密空间，请先设置独立口令"),
    ).toBeInTheDocument();
    expect(lockBtn).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByLabelText("设置独立口令")).toBeNull();
  });
});
