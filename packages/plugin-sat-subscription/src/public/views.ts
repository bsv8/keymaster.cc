import { definePageView } from "@keymaster/contracts";

export const views = {
  satSubscriptionReconnect: definePageView("sat-subscription.reconnect", { kind: "header", slot: "topbar" }),
  satSubscriptionSystemStatus: definePageView("sat-subscription.system-status", { kind: "settings-block", path: "/settings/system-status" }),
} as const;
