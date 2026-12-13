import { definePageView } from "@keymaster/contracts";

export const views = {
  p2pkhTransaction: definePageView("p2pkh.transaction", { kind: "page", path: "/p2pkh/tx/:txid" }),
  p2pkhIdentity: definePageView("p2pkh.identity", { kind: "home", slot: "main" }),
  p2pkhSettings: definePageView("p2pkh.settings", { kind: "settings-block", path: "/settings/bsv-chain" }),
  p2pkhBalance: definePageView("p2pkh.balance", { kind: "home", slot: "aside" }),
  p2pkhTransactions: definePageView("p2pkh.transactions", { kind: "page", path: "/p2pkh/transactions" }),
  p2pkhLocalTransactions: definePageView("p2pkh.local-transactions", { kind: "page", path: "/p2pkh/local-transactions" }),
  transferPage: definePageView("transfer.page", { kind: "page", path: "/transfer" }),
} as const;
