import { definePageView } from "@keymaster/contracts";

export const views = {
  storageGuard: definePageView("storage.guard", { kind: "frame", slot: "storage-guard" }),
  storageBrowse: definePageView("storage.browse", { kind: "page", path: "/settings/storage" }),
  storagePersistence: definePageView("storage.persistence", { kind: "header", slot: "above-header" }),
} as const;
