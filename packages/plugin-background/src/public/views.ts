import { definePageView } from "@keymaster/contracts";

export const views = {
  backgroundSmartScheduling: definePageView("background.smart-scheduling", { kind: "page", path: "/settings/smart-scheduling" }),
  backgroundSyncManagement: definePageView("background.sync-management", { kind: "settings-block", path: "/settings/general" }),
} as const;
