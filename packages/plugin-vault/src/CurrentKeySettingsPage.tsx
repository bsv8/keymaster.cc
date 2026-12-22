import type { InternalVaultService } from "./internalVaultService.js";
import { useInternalVault } from "./VaultInternalContext.js";
import { useVaultPageRenderer } from "./VaultResourceContext.js";
import { AutoLockSettingsSection } from "./AutoLockSettingsSection.js";
// packages/plugin-vault/src/CurrentKeySettingsPage.tsx
// 唯一钱包 Key 的管理页。
//
// 单 Key 本地存储（docs/存储.md）之后，这一页就是"Key 管理"的全部：
//   - 展示当前 Key 的公开信息（网络由本次运行决定，不写入 Key 文件）；
//   - 改名、改密、导出加密 KeyHold、退出当前钱包、重置钱包。
//
// 它刻意**没有**：Key 列表、新建第二把 Key、切换 Key、导入备份。
// 退出当前钱包只移除当前 Key 与启动绑定并保留业务数据（重导同 Key 续用）；
// 替换身份也可走退出后导入另一把 Key。重置会删掉全部本地钱包数据，必须由
// 一个明确的破坏性确认框把关，不能混在普通操作里。

import type { PageAdvancedSettings } from "@keymaster/contracts";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Button, Modal, PageHeader, TextInput } from "@keymaster/ui";
import { usePluginI18n } from "@keymaster/runtime";
import { usePluginCapability } from "webloom-framework/react";
import { Pencil } from "lucide-react";
import {
  VAULT_SERVICE_CAPABILITY,
  formatShortPublicKey,
  type VaultLifecycleSnapshot,
} from "@keymaster/contracts";
import { VaultChangePasswordModal } from "./VaultChangePasswordModal.js";
import { VaultKeyHoldExportModal } from "./VaultKeyHoldExportModal.js";
import { VaultResetWalletModal } from "./VaultResetWalletModal.js";
import { VaultExitWalletModal } from "./VaultExitWalletModal.js";

export function CurrentKeySettingsPage({ resetSettings, advancedSettings }: { resetSettings?: () => Promise<void>; advancedSettings: PageAdvancedSettings }) {
  const [restoring, setRestoring] = useState(false);
  const [restored, setRestored] = useState(false);
  const vault = useInternalVault();
  const pageRenderer = useVaultPageRenderer();
  const { t } = usePluginI18n();
  const [snapshot, setSnapshot] = useState<VaultLifecycleSnapshot>(() => vault.walletSnapshot());
  const [label, setLabel] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [renamingBusy, setRenamingBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [exitingWallet, setExitingWallet] = useState(false);
  const advancedVisible = useSyncExternalStore(advancedSettings.subscribe, advancedSettings.visible);
  const [savingAdvanced, setSavingAdvanced] = useState(false);
  const [advancedError, setAdvancedError] = useState<string | null>(null);

  async function toggleAdvanced(visible: boolean) {
    setSavingAdvanced(true);
    setAdvancedError(null);
    try {
      await advancedSettings.setVisible(visible);
    } catch {
      setAdvancedError(t("vault.settings.advanced.err.failed", { defaultValue: "高级设置保存失败" }));
    } finally {
      setSavingAdvanced(false);
    }
  }

  useEffect(() => vault.subscribeWalletState(setSnapshot), [vault]);

  const publicKeyHex = snapshot.activePublicKeyHex;

  // 显示名由 vault 单独读取：lifecycle 事件只带公钥，避免每个会话事件都
  // 附带一份 Key 元数据。
  const [currentLabel, setCurrentLabel] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    if (!publicKeyHex) { setCurrentLabel(null); return; }
    void vault.getCurrentKey()
      .then((key) => { if (!cancelled) {setCurrentLabel(key?.label ?? null);} })
      .catch(() => { if (!cancelled) {setCurrentLabel(null);} });
    return () => { cancelled = true; };
  }, [vault, publicKeyHex, snapshot.runGeneration]);

  async function submitRename() {
    const next = (label ?? currentLabel ?? "").trim();
    if (!next) {
      setError(t("vault.settings.err.renameEmpty", { defaultValue: "名称不能为空" }));
      return;
    }
    setRenamingBusy(true);
    setError(null);
    try {
      await vault.renameKey(next);
      setCurrentLabel(next);
      setRenaming(false);
      setLabel(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("vault.settings.err.rename", { defaultValue: "重命名失败" }));
    } finally {
      setRenamingBusy(false);
    }
  }

  if (!publicKeyHex) {
    return (
      <div className="vault-page current-key-page">
        <PageHeader
          title={t("vault.currentKey.title", { defaultValue: "通用" })}
          description={t("vault.currentKey.description", {
            defaultValue: "本 Origin 只保存一把钱包 Key。解锁后可管理它的名称、密码和加密导出。"
          })}
        />
        <p className="vault-page__notice" role="note">
          {t("vault.currentKey.locked.hint", {
            defaultValue: "钱包当前处于锁定状态，解锁后可管理 Key。"
          })}
        </p>
      </div>
    );
  }

  return (
    <div className="vault-page current-key-page">
      <PageHeader
        title={t("vault.currentKey.title", { defaultValue: "通用" })}
        description={t("vault.currentKey.description", {
          defaultValue: "本 Origin 只保存一把钱包 Key。退出当前钱包只移除当前 Key 并保留业务数据；重置钱包会删除全部本地钱包数据。"
        })}
      />

      {<section className="current-key-export-card" aria-labelledby="current-key-export-title">
        <div className="current-key-export-card__identity">
          <span>{t("vault.currentKey.identity.label", { defaultValue: "当前 Key" })}</span>
          <div className="current-key-export-card__name">
            <strong>{currentLabel || t("vault.settings.empty.label", { defaultValue: "未命名" })}</strong>
            <Button
              variant="ghost"
              size="sm"
              className="current-key-export-card__rename"
              aria-label={t("vault.settings.action.rename", { defaultValue: "重命名" })}
              data-tooltip={t("vault.settings.action.rename", { defaultValue: "重命名" })}
              onClick={() => { setLabel(currentLabel ?? ""); setRenaming(true); }}
            >
              <Pencil size={12} aria-hidden />
            </Button>
          </div>
          <code title={publicKeyHex}>{formatShortPublicKey(publicKeyHex)}</code>
        </div>
        <div className="current-key-export-card__content">
          <h2 id="current-key-export-title">
            {t("vault.currentKey.export.title", { defaultValue: "加密 KeyHold 导出" })}
          </h2>
          <p>
            {t("vault.currentKey.export.description", {
              defaultValue: "导出标准 KeyHold 文件，保留原有加密密钥材料。"
            })}
          </p>
          <div className="current-key-export-card__notice" role="note">
            {t("vault.currentKey.export.notBackup", {
              defaultValue:
                "该文件只含钱包 Key，不含联系人、消息、设置等本地业务数据，不能当作完整钱包备份。"
            })}
          </div>
          {error ? <p className="vault-page__error" role="alert">{error}</p> : null}
          <div className="current-key-export-card__actions">
            <Button onClick={() => setExporting(true)}>
              {t("vault.currentKey.export.action", { defaultValue: "导出 KeyHold" })}
            </Button>
            <Button variant="ghost" onClick={() => setChangingPassword(true)}>
              {t("vault.settings.action.changePassword", { defaultValue: "修改密码" })}
            </Button>
            <Button variant="ghost" onClick={() => setExitingWallet(true)}>
              {t("vault.settings.action.exitWallet", { defaultValue: "退出当前钱包" })}
            </Button>
            <Button variant="danger" onClick={() => setResetting(true)}>
              {t("vault.settings.action.resetWallet", { defaultValue: "重置钱包" })}
            </Button>
          </div>
        </div>
      </section>}

      {resetSettings && <section className="vault-key-actions">
        <h2>{t("vault.settings.restore.title", { defaultValue: "钱包设置" })}</h2>
        <Button variant="ghost" disabled={restoring || savingAdvanced} onClick={async () => {
          if (!window.confirm(t("vault.settings.restore.confirm", { defaultValue: "确认恢复钱包、外观和语言的初始设置？自定义服务和 AI 供应商凭据将清除。钱包密钥、交易、文件和会话保留。" }))) return;
          setError(null); setRestored(false); setRestoring(true);
          try { await resetSettings(); setAdvancedError(null); setRestored(true); }
          catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
          finally { setRestoring(false); }
        }}>{t("vault.settings.restore.action", { defaultValue: "恢复全部初始设置" })}</Button>
        {restored && <p role="status">{t("vault.settings.restore.done", { defaultValue: "钱包设置已恢复" })}</p>}
      </section>}
      {pageRenderer?.renderSettings("/settings/general")}

      <AutoLockSettingsSection />

      <section className="vault-key-actions vault-advanced-settings" aria-labelledby="vault-advanced-settings-title">
        <h2 id="vault-advanced-settings-title">{t("vault.settings.advanced.title", { defaultValue: "高级设置" })}</h2>
        <p className="vault-advanced-settings__description">{t("vault.settings.advanced.description", { defaultValue: "在侧栏显示高级设置分组及其入口。" })}</p>
        {advancedError ? <p className="vault-page__error" role="alert">{advancedError}</p> : null}
        <label className="vault-advanced-settings__switch">
          <input type="checkbox" role="switch" checked={advancedVisible} disabled={restoring || savingAdvanced} onChange={event => void toggleAdvanced(event.currentTarget.checked)} />
          <span className="vault-advanced-settings__switch-track" aria-hidden="true"><span className="vault-advanced-settings__switch-thumb" /></span>
          <span>{t("vault.settings.advanced.toggle", { defaultValue: "显示高级设置" })}</span>
        </label>
      </section>


      {renaming ? (
        <Modal
          open
          title={t("vault.settings.rename.title", { defaultValue: "重命名 Key" })}
          onClose={() => setRenaming(false)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setRenaming(false)} disabled={renamingBusy}>
                {t("common.action.cancel", { defaultValue: "取消" })}
              </Button>
              <Button onClick={() => void submitRename()} loading={renamingBusy} loadingLabel={t("common.status.loading")} disabled={!(label ?? "").trim()}>
                {t("vault.settings.rename.submit", { defaultValue: "保存" })}
              </Button>
            </>
          }
        >
          <TextInput
            label={t("vault.settings.rename.label", { defaultValue: "名称" })}
            value={label ?? ""}
            onChange={(e) => setLabel(e.currentTarget.value)}
            maxLength={64}
            required
          />
        </Modal>
      ) : null}

      {exporting ? (
        <VaultKeyHoldExportModal
          open
          keyLabel={currentLabel ?? ""}
          publicKeyHex={publicKeyHex}
          onExport={() => vault.exportKeyHold()}
          onClose={() => setExporting(false)}
        />
      ) : null}

      {changingPassword ? (
        <VaultChangePasswordModal
          open
          vault={vault as InternalVaultService}
          onClose={() => setChangingPassword(false)}
        />
      ) : null}

      {exitingWallet ? (
        <VaultExitWalletModal
          open
          vault={vault as InternalVaultService}
          onClose={() => setExitingWallet(false)}
        />
      ) : null}

      {resetting ? (
        <VaultResetWalletModal
          open
          vault={vault as InternalVaultService}
          onClose={() => setResetting(false)}
        />
      ) : null}
    </div>
  );
}
