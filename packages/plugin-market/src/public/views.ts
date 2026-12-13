import { definePageView } from "@keymaster/contracts";

export const views = {
  marketSettings: definePageView("market.settings", { kind: "page", path: "/settings/market" }),
} as const;
