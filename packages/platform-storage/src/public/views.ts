import { definePageView } from "@keymaster/contracts";

export const views = {
  storageBrowse: definePageView("storage.browse", { kind: "page", path: "/settings/storage" }),
  storagePersistence: definePageView("storage.persistence", { kind: "header", slot: "above-header" }),
} as const;
