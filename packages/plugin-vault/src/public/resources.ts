import { definePort } from "webloom-framework";
import type * as C from "@keymaster/contracts";

export const resourcePorts = {
  autoLock: definePort<C.AutoLockSettings>("vault.autoLockSettings", "自动锁定设置"),
  key: definePort<import("./types.js").VaultKeyResourceState>("vault.key-state", "钱包密钥状态"),
  guard: definePort<import("./types.js").WalletGuard>("vault.wallet-guard", "钱包恢复和诊断状态"),
} as const;
