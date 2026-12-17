// Market（apps）插件数据库定义（细则 §三 apps 行）。
import type { PluginDatabaseDefinition } from "@keymaster/contracts";

export const MARKET_MARKETS_STORE = "markets";
export const MARKET_APPLIED_STORE = "applied";
export const MARKET_APPLIED_BY_APP_INDEX = "byApp";
export const MARKET_PENDING_STORE = "pending";
export const MARKET_SYNC_STORE = "sync_state";
export const MARKET_INFLIGHT_STORE = "inflight";
export const MARKET_INFLIGHT_KEY = "current";
export const MARKET_INFLIGHT_CHANGES_STORE = "inflight_changes";
export const MARKET_META_STORE = "meta";
export const MARKET_REVISION_KEY = "revision";

export const appsDatabaseDefinition: PluginDatabaseDefinition = {
  pluginId: "apps",
  version: 1,
  upgrade(db) {
    if (!db.objectStoreNames.contains(MARKET_MARKETS_STORE)) {
      db.createObjectStore(MARKET_MARKETS_STORE, { keyPath: "marketId" });
    }
    if (!db.objectStoreNames.contains(MARKET_APPLIED_STORE)) {
      const applied = db.createObjectStore(MARKET_APPLIED_STORE, { keyPath: ["marketId", "appPublicKeyHex"] });
      applied.createIndex(MARKET_APPLIED_BY_APP_INDEX, ["appPublicKeyHex", "marketId"]);
    }
    if (!db.objectStoreNames.contains(MARKET_PENDING_STORE)) {
      const pending = db.createObjectStore(MARKET_PENDING_STORE, { keyPath: "pendingId" });
      pending.createIndex("byVerifiedPubkey", "verifiedPubkeyHex");
    }
    if (!db.objectStoreNames.contains(MARKET_SYNC_STORE)) {
      db.createObjectStore(MARKET_SYNC_STORE, { keyPath: "marketId" });
    }
    if (!db.objectStoreNames.contains(MARKET_INFLIGHT_STORE)) {
      db.createObjectStore(MARKET_INFLIGHT_STORE, { keyPath: "key" });
    }
    if (!db.objectStoreNames.contains(MARKET_INFLIGHT_CHANGES_STORE)) {
      db.createObjectStore(MARKET_INFLIGHT_CHANGES_STORE, { keyPath: "seq", autoIncrement: true });
    }
    if (!db.objectStoreNames.contains(MARKET_META_STORE)) {
      db.createObjectStore(MARKET_META_STORE, { keyPath: "key" });
    }
  },
};
