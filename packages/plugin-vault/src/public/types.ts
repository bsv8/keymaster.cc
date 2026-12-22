export type WalletGuard = { kind: "normal" } | { kind: "needs-repair"; publicKeyHex?: string } | { kind: "diagnostic"; error: string };
export interface VaultKeyResourceState {
  status: import("@keymaster/contracts").VaultStatus;
  /** 唯一钱包 Key 的公钥；未初始化或锁定时缺省。 */
  activePublicKeyHex?: string;
  /** 统一运行代次；建立/终止钱包运行、Worker 重启、退出、重置时变化。 */
  runGeneration: string;
  /** lifecycle 快照修订号，页面据此丢弃乱序结果。 */
  revision: number;
}
