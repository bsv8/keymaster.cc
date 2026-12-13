import { definePageView } from "@keymaster/contracts";

export const views = {
  bitfsBuy: definePageView("bitfs.buy", { kind: "page", path: "/bitfs/buy" }),
  bitfsDemands: definePageView("bitfs.demands", { kind: "page", path: "/bitfs/demands" }),
  bitfsPurchases: definePageView("bitfs.purchases", { kind: "page", path: "/bitfs/purchases" }),
  bitfsPurchaseDetail: definePageView("bitfs.purchase.detail", { kind: "page", path: "/bitfs/purchases/:sessionId" }),
  bitfsSettings: definePageView("bitfs.settings", { kind: "page", path: "/settings/bitfs" }),
} as const;
