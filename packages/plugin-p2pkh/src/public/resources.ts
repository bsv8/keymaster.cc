import { definePort } from "webloom-framework";
import type * as C from "@keymaster/contracts";
import type * as P from "./p2pkhContracts.js";

export const resourcePorts = {
  balance: definePort<C.GlobalBalanceSnapshot>("p2pkh.balance", "全局余额"),
  fee: definePort<C.ChainFeeSnapshot>("p2pkh.chain-fee", "链费率"),
  readiness: definePort<P.ReadinessState>("p2pkh.readiness", "钱包就绪状态"),
  sync: definePort<P.P2pkhSyncSnapshot>("p2pkh.sync-status", "同步状态"),
  wallet: definePort<P.P2pkhWalletResource>("p2pkh.wallet", "钱包资产和交易"),
  transactions: definePort<Pick<P.P2pkhWalletResource,"history"|"locals"|"sync">>("p2pkh.transactions", "钱包交易记录"),
  funds: definePort<P.P2pkhAvailableUtxos>("p2pkh.funds", "可用资金"),
  context: definePort<{identity?:C.KeyIdentity;address?:string}>("p2pkh.wallet-context", "当前钱包身份和地址"),
  identity: definePort<C.VaultLifecycleSnapshot>("p2pkh.identity-key", "钱包生命周期"),
} as const;
