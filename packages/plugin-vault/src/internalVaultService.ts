import type { VaultService, WalletInitializePlan, WalletKeySummary } from "@keymaster/contracts";
/** 仅由 Vault 装配和内部 UI 持有，禁止发布为 capability。无硬件、无迁移、无审批。 */
export interface InternalVaultService extends VaultService {
  coldStart(): Promise<import("@keymaster/contracts").WalletColdStartSnapshot>;
  walletSnapshot(): import("@keymaster/contracts").VaultLifecycleSnapshot;
  subscribeWalletState(handler: (snapshot: import("@keymaster/contracts").VaultLifecycleSnapshot) => void): () => void;
  initialize(plan: WalletInitializePlan): Promise<WalletKeySummary>;
  changePassword(input: { oldPassword: string; newPassword: string }): Promise<void>;
  renameKey(label: string): Promise<void>;
  exportKeyHold(): Promise<Uint8Array>;
  resetWallet(input: { confirmationLabel: string; recovery?: "keep-wallet" | "all" }): Promise<{ walletGeneration: string; clearedAt: string }>;
  exportRecoveryKeyHold(): Promise<Uint8Array>;
}
