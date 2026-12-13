export type WalletGuard = { kind: "normal" } | { kind: "needs-repair"; publicKeyHex?: string } | { kind: "diagnostic"; error: string };
export interface VaultKeyResourceState {
  status: import("@keymaster/contracts").VaultStatus;
  /** 唯一钱包 Key 的公钥；未初始化或锁定时缺省。 */
  activePublicKeyHex?: string;
  /** Worker 运行世代；Worker 重启后变化。 */
  runGeneration: string;
  /** 钱包身份世代；重置后变化。 */
  walletGeneration?: string;
  /** lifecycle 快照修订号，页面据此丢弃乱序结果。 */
  revision: number;
}
