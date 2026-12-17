import { definePageView } from "@keymaster/contracts";

export const views = {
  explorer: definePageView("db-explorer.browser", { kind: "page", path: "/settings/db-explorer" }),
} as const;
