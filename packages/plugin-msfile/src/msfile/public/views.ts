import { definePageView } from "@keymaster/contracts";

export const views = {
  msfileBucketStorage: definePageView("msfile.bucket.storage", { kind: "page", path: "/msfile/storage" }),
  msfileSettings: definePageView("msfile.settings", { kind: "page", path: "/settings/msfile" }),
} as const;
