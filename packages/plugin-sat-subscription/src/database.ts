// SatSubscription 插件数据库定义（细则 §三 sat 行）。
import type { PluginDatabaseDefinition } from "@keymaster/contracts";

export const SAT_SUPPLIERS_STORE = "suppliers";
export const SAT_RECEIVE_STORE = "receive_suppliers";
export const SAT_SELECTION_STORE = "selection";
export const SAT_SELECTION_KEY = "current";

export const satSubscriptionDatabaseDefinition: PluginDatabaseDefinition = {
  pluginId: "sat-subscription",
  version: 1,
  upgrade(db) {
    if (!db.objectStoreNames.contains(SAT_SUPPLIERS_STORE)) {
      db.createObjectStore(SAT_SUPPLIERS_STORE, { keyPath: "supplierId" });
    }
    if (!db.objectStoreNames.contains(SAT_RECEIVE_STORE)) {
      db.createObjectStore(SAT_RECEIVE_STORE, { keyPath: "supplierId" });
    }
    if (!db.objectStoreNames.contains(SAT_SELECTION_STORE)) {
      db.createObjectStore(SAT_SELECTION_STORE, { keyPath: "key" });
    }
  },
};
