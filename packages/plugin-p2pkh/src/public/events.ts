import { definePort } from "webloom-framework";
import type { GlobalBalanceSnapshot, KeyIdentity } from "@keymaster/contracts";

type WithIdentity<T> = T & { networkIdentity?: Pick<KeyIdentity, "publicKeyHex" | "bsvNetwork"> };

export const events = {
  addressDerived: definePort<WithIdentity<{ publicKeyHex: string; network: "main" | "test"; address: string; generation: number }>>("p2pkh.address.derived", "资源地址派生完成"),
  rehydrateError: definePort<WithIdentity<{ error: string }>>("p2pkh.rehydrate.error", "恢复钱包状态失败"),
  balanceChanged: definePort<WithIdentity<GlobalBalanceSnapshot>>("p2pkh.balance.changed", "全局余额快照变化"),
} as const;
