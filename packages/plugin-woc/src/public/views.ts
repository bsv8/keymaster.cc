import { definePageView } from "@keymaster/contracts";

export const views = {
  wocSettings: definePageView("woc.settings", { kind: "settings-block", path: "/settings/bsv-chain" }),
} as const;
