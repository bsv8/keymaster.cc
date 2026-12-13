import { definePageView } from "@keymaster/contracts";

export const views = {
  scanHome: definePageView("scan.home", { kind: "home", slot: "main" }),
  scanFrame: definePageView("scan.frame", { kind: "frame", slot: "uri-action" }),
} as const;
