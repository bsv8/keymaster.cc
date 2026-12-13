import { definePageView } from "@keymaster/contracts";

export const views = {
  msfileHomeFile: definePageView("msfile.home.file", { kind: "page", path: "/msfile/files" }),
  msfileBucketStorage: definePageView("msfile.bucket.storage", { kind: "page", path: "/msfile/storage" }),
  msfileSettings: definePageView("msfile.settings", { kind: "page", path: "/settings/msfile" }),
  msfileBucketHome: definePageView("msfile.bucket-storage", { kind: "home", slot: "main" }),
} as const;
