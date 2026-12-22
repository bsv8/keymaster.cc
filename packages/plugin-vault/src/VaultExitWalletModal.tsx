import type { InternalVaultService } from "./internalVaultService.js";
// packages/plugin-vault/src/VaultExitWalletModal.tsx
// 退出当前钱包确认框。
//
// 退出与重置、锁屏三者严格区分：
//   - 锁屏（页面遮罩）只遮挡界面，运行权限与内存密钥保留；
//   - 退出当前钱包只移除本机保存的当前 Key 与启动绑定，业务数据按网络与
//     公钥保留在本浏览器；回来导入同一把 Key（并通过密码验证）后以新运行
//     代次续用原数据，旧连接/审批/句柄不复用；
//   - 重置钱包删除 Key 与全部业务数据，不可恢复。
//
// 退出本身不导出私钥；没有可用密钥备份时退出后无法重新导入本钱包。

import { useState } from "react";
import { Button, Modal } from "@keymaster/ui";
import { usePluginI18n } from "@keymaster/runtime";

export interface VaultExitWalletModalProps {
  open: boolean;
  vault: InternalVaultService;
  onClose(): void;
}

export function VaultExitWalletModal({ open, vault, onClose }: VaultExitWalletModalProps) {
  const { t } = usePluginI18n();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function close() {
    if (busy) return;
    setError(null);
    onClose();
  }

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await vault.exitWallet();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("vault.exitWallet.err.failed", { defaultValue: "退出失败" }));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      title={t("vault.exitWallet.title", { defaultValue: "退出当前钱包" })}
      onClose={close}
      footer={
        <>
          <Button variant="ghost" onClick={close} disabled={busy}>
            {t("common.action.cancel", { defaultValue: "取消" })}
          </Button>
          <Button variant="danger" onClick={() => void submit()} loading={busy} loadingLabel={t("common.status.loading")} disabled={busy}>
            {t("vault.exitWallet.submit", { defaultValue: "退出当前钱包" })}
          </Button>
        </>
      }
    >
      <div className="vault-reset-wallet-modal__danger" role="alert">
        <p>
          {t("vault.exitWallet.danger", {
            defaultValue:
              "本站将移除当前钱包的 Key。业务数据（设置、交易、会话与文件记录）仍保留在本浏览器，回来导入同一把 Key 后可以继续使用；连接与未完成审批不能沿用，需要重新建立。"
          })}
        </p>
        <p>
          {t("vault.exitWallet.backup", {
            defaultValue:
              "退出本身不会导出私钥。请先确认你持有可用的密钥备份（标准 KeyHold 文件或私钥）——没有备份就无法重新导入本钱包。业务数据不在重置范围内，也不会被删除。"
          })}
        </p>
      </div>
      {error ? <p className="vault-page__error" role="alert">{error}</p> : null}
    </Modal>
  );
}
