import type { InternalVaultService } from "./internalVaultService.js";
// packages/plugin-vault/src/VaultResetWalletModal.tsx
// 重置钱包确认框。
//
// 这是"彻底清除数据"的入口（与"退出当前钱包"区分：退出只移除 Key 并保留
// 业务数据）。单 Key 存储不提供原地替换身份：要换一把 Key，可先退出当前
// 钱包再导入，或重置后重新创建/导入；重置会删除当前 Key 和全部本地业务
// 数据（联系人、消息、设置、模块数据与 App 数据），不可恢复。
//
// 确认方式用**钱包名称**而不是 Key 名称：删除的不是一个对象而是整个钱包，
// 用 Key 标签确认会让人误以为只影响那把 Key。用户必须原样输入当前 Key 的
// 显示名才能提交。
//
// 明确说明的边界：重置只清本地数据，不撤销链上交易，也不回滚服务端已经
// 接受的操作——那类结果按对应业务的恢复规则处理。

import { useEffect, useState } from "react";
import { Button, Modal, TextInput } from "@keymaster/ui";
import { usePluginI18n } from "@keymaster/runtime";


export interface VaultResetWalletModalProps {
  open: boolean;
  vault: InternalVaultService;
  onClose(): void;
}

export function VaultResetWalletModal({ open, vault, onClose }: VaultResetWalletModalProps) {
  const { t } = usePluginI18n();
  // 触发 languageChanged 重渲染。
  const [confirmation, setConfirmation] = useState("");
  const [label, setLabel] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setConfirmation("");
    setError(null);
    setBusy(false);
    void vault.getCurrentKey()
      .then((key) => setLabel(key?.label ?? ""))
      .catch(() => setLabel(""));
  }, [open, vault]);

  // 标签为空时无法要求用户"输入名称确认"，否则空标签会让确认条件恒真。
  const canSubmit = !busy && label.length > 0 && confirmation === label;

  function close() {
    if (busy) return;
    setConfirmation("");
    setError(null);
    setBusy(false);
    onClose();
  }

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await vault.resetWallet({ confirmationLabel: confirmation });
      setConfirmation("");
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("vault.resetWallet.err.failed", { defaultValue: "重置失败" }));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      title={t("vault.resetWallet.title", { defaultValue: "重置钱包" })}
      onClose={close}
      footer={
        <>
          <Button variant="ghost" onClick={close} disabled={busy}>
            {t("common.action.cancel", { defaultValue: "取消" })}
          </Button>
          <Button variant="danger" onClick={() => void submit()} loading={busy} loadingLabel={t("common.status.loading")} disabled={!canSubmit}>
            {t("vault.resetWallet.submit", { defaultValue: "永久删除" })}
          </Button>
        </>
      }
    >
      <div className="vault-reset-wallet-modal__danger" role="alert">
        <p>
          <strong className="vault-reset-wallet-modal__danger-key">{t("vault.resetWallet.dangerKey", { defaultValue: "警告：不可撤销！" })}</strong> {t("vault.resetWallet.danger", { defaultValue: "本地钱包将被永久删除；无 KeyHold 备份，密钥永久丢失，无法恢复。" })}
        </p>
        <p>
          {t("vault.resetWallet.scope", {
            defaultValue:
              "本地文件、来源及业务历史（设置、交易、会话与已导入/购买的文件）将一并永久删除，重新导入私钥无法恢复；不影响链上交易与已导出的 KeyHold 备份。之后可新建或导入钱包。"
          })}
        </p>
      </div>
      <TextInput
        label={t("vault.resetWallet.confirmPrompt", { defaultValue: "输入“{{name}}”以确认：", name: label })}
        value={confirmation}
        onChange={(e) => setConfirmation(e.currentTarget.value)}
        required
        error={error ?? undefined}
      />
    </Modal>
  );
}
