import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PrivateVaultModal } from "../components/PrivateVaultModal";
import { resetRuntime, setEventSubscriber, setRuntimeApi } from "../ipc/client";
import type { PrivateNote, VaultStatus } from "../ipc/types";
import { defaultColorConfig } from "../lib/colors";
import { QuickBar } from "../windows/QuickBar";
import { makeDraft } from "./helpers";

afterEach(() => {
  cleanup();
  resetRuntime();
  setEventSubscriber(null);
  vi.restoreAllMocks();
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

describe("P4 独立私密空间（§5.1-§5.4）", () => {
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
        embedded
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

  it("首次初始化展示一次性恢复密钥，确认后支持 Enter 保存、Ctrl+Enter 与 Shift+Enter 换行，且 vault:locked 立即清屏", async () => {
    const vaultInit = vi.fn().mockResolvedValue({
      status: makeVaultStatus({ initialized: true, unlocked: true }),
      recoveryKey: "ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567",
    });
    const vaultCreateNote = vi.fn().mockResolvedValue(
      makePrivateNote({ body: "第一行\n第二行\n第三行" }),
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
        makeVaultStatus({ initialized: false, unlocked: false, vaultId: null, vaultVersion: 0 }),
      ),
      vaultInit,
      vaultListNotes,
      vaultGetDraft: vi.fn().mockResolvedValue(null),
      vaultSaveDraft,
      vaultCreateNote,
      vaultLock: vi.fn().mockResolvedValue(true),
    });

    render(
      <PrivateVaultModal
        open
        initialView="compose"
        hasOrdinaryDraft
        onClose={vi.fn()}
      />,
    );

    // 1) 初始化页
    expect(await screen.findByText("设置独立口令")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("设置独立口令"), {
      target: { value: "MySecretPass2026" },
    });
    fireEvent.change(screen.getByLabelText("确认独立口令"), {
      target: { value: "MySecretPass2026" },
    });
    fireEvent.click(screen.getByRole("button", { name: "启用私密空间" }));

    // 2) 一次性恢复密钥确认页
    expect(
      await screen.findByText("ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567"),
    ).toBeInTheDocument();
    expect(vaultInit).toHaveBeenCalledWith("MySecretPass2026", 3);

    fireEvent.click(screen.getByRole("button", { name: "我已妥善保存恢复密钥" }));

    // 3) 私密新建页：显示普通草稿留原位提示 + 统一按键规则
    expect(
      await screen.findByText("这里从新内容开始加密，原来的草稿仍在普通区"),
    ).toBeInTheDocument();
    const editor = screen.getByLabelText("私密便签正文") as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "第一行" } });
    editor.setSelectionRange(3, 3);
    fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
    expect(editor.value).toBe("第一行\n");

    fireEvent.change(editor, { target: { value: "第一行\n第二行" } });
    editor.setSelectionRange(7, 7);
    fireEvent.keyDown(editor, { key: "Enter", shiftKey: true });
    expect(editor.value).toBe("第一行\n第二行\n");

    fireEvent.change(editor, { target: { value: "第一行\n第二行\n第三行" } });
    fireEvent.keyDown(editor, { key: "Enter" });

    await waitFor(() => {
      expect(vaultCreateNote).toHaveBeenCalledWith(
        "第一行\n第二行\n第三行",
        "none",
        "private:compose",
      );
    });
    expect(await screen.findByText("已加密存入私密空间")).toBeInTheDocument();

    // 4) 后端触发 vault:locked：前端立刻清空私密明文回到锁定态
    expect(lockedListener).not.toBeNull();
    lockedListener!();
    expect(await screen.findByText("输入口令解锁私密空间")).toBeInTheDocument();
    expect(screen.queryByText("第一行")).toBeNull();
  });

  it("忘记口令重置密钥并清空私密空间需要两步独立确认，默认焦点均在「取消」，Esc 立即取消", async () => {
    const vaultResetAndWipe = vi.fn().mockResolvedValue(
      makeVaultStatus({ initialized: false, unlocked: false, vaultId: null, vaultVersion: 0 }),
    );

    setRuntimeApi({
      vaultStatus: vi.fn().mockResolvedValue(
        makeVaultStatus({ initialized: true, unlocked: false, vaultId: "vault-007", vaultVersion: 3 }),
      ),
      vaultResetAndWipe,
    });

    render(<PrivateVaultModal open initialView="list" onClose={vi.fn()} />);

    const resetTrigger = await screen.findByRole("button", {
      name: "忘记口令 / 重置密钥并清空私密空间",
    });
    fireEvent.click(resetTrigger);

    // 第一步确认：默认焦点在「取消」，不触发实际重置
    const cancel1 = await screen.findByRole("button", { name: "取消" });
    expect(document.activeElement).toBe(cancel1);
    expect(vaultResetAndWipe).not.toHaveBeenCalled();

    // 按 Esc 关闭确认框，不触发重置
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });
    expect(vaultResetAndWipe).not.toHaveBeenCalled();

    // 重新进入第一步 -> 点「继续重置」进入第二步
    fireEvent.click(
      screen.getByRole("button", { name: "忘记口令 / 重置密钥并清空私密空间" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "继续重置" }));

    // 第二步确认：默认焦点也在「取消」，文案包含关键警示
    expect(
      await screen.findByText(/确定清空并重置密钥？此操作无法撤销/),
    ).toBeInTheDocument();
    const cancel2 = screen.getByRole("button", { name: "取消" });
    expect(document.activeElement).toBe(cancel2);
    expect(vaultResetAndWipe).not.toHaveBeenCalled();

    // 点击最终确认 -> 传入精确 vaultId 与 vaultVersion，回到首次初始化界面
    fireEvent.click(screen.getByRole("button", { name: "确认删除并重置" }));
    await waitFor(() => {
      expect(vaultResetAndWipe).toHaveBeenCalledWith("vault-007", 3);
    });
    expect(await screen.findByText("设置独立口令")).toBeInTheDocument();
  });
});
