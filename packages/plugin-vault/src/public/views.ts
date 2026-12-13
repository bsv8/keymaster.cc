import { definePageView } from "@keymaster/contracts";

export const views = {
  vaultWalletGuard: definePageView("vault.wallet-guard", { kind: "frame", slot: "wallet-guard" }),
  vaultLockButton: definePageView("vault.lock-button", { kind: "header", slot: "topbar" }),
  vaultScreenGuard: definePageView("vault.screen-guard", { kind: "frame", slot: "screen-guard" }),
  vaultWalletEntry: definePageView("vault.wallet-entry", { kind: "frame", slot: "wallet-entry" }),
  vaultUnlock: definePageView("vault.unlock", { kind: "page", path: "/vault/unlock" }),
  vaultCreate: definePageView("vault.create", { kind: "page", path: "/vault/create" }),
  vaultCurrentKey: definePageView("vault.current-key", { kind: "page", path: "/settings/current-key" }),
  vaultAutoLock: definePageView("vault.auto-lock", { kind: "page", path: "/settings/auto-lock" }),
} as const;
