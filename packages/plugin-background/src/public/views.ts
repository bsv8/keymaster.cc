import { definePageView } from "@keymaster/contracts";

export const views = {
  backgroundSmartScheduling: definePageView("background.smart-scheduling", { kind: "page", path: "/settings/smart-scheduling" }),
} as const;
