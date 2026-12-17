// Protocol（Connect）插件数据库定义（细则 §三 protocol 行）。
import type { PluginDatabaseDefinition } from "@keymaster/contracts";

export const PROTOCOL_APPLICATIONS_STORE = "applications";
export const PROTOCOL_PERMISSION_METHODS_STORE = "permission_methods";
export const PROTOCOL_PERMISSION_BY_METHOD_INDEX = "byMethod";
export const PROTOCOL_EVENTS_STORE = "events";
export const PROTOCOL_EVENTS_BY_APPLICATION_INDEX = "byApplication";
export const PROTOCOL_ORIGINS_STORE = "origins";
export const PROTOCOL_FEE_POOLS_STORE = "fee_pools";
export const PROTOCOL_FEE_POOLS_BY_ORIGIN_INDEX = "byOrigin";
export const PROTOCOL_FEE_POOL_DELIVERIES_STORE = "fee_pool_deliveries";
export const PROTOCOL_FEE_POOL_DELIVERIES_BY_ORIGIN_INDEX = "byOrigin";
export const PROTOCOL_PAYMENTS_STORE = "payments";
export const PROTOCOL_PAYMENTS_BY_APP_STATUS_INDEX = "byAppStatus";
export const PROTOCOL_PAYMENTS_BY_ORIGIN_INDEX = "byOrigin";
export const PROTOCOL_DIRECTORY_META_STORE = "directory_meta";
export const PROTOCOL_DIRECTORY_META_KEY = "current";
export const PROTOCOL_DIRECTORY_APPS_STORE = "directory_apps";
export const PROTOCOL_DIRECTORY_SOURCES_STORE = "directory_sources";
export const PROTOCOL_DIRECTORY_DELETED_STORE = "directory_deleted";
export const PROTOCOL_DIRECTORY_FAVORITES_STORE = "directory_favorites";
export const PROTOCOL_SESSIONS_STORE = "sessions";
export const PROTOCOL_SESSIONS_BY_ORIGIN_INDEX = "byOrigin";
export const PROTOCOL_SESSIONS_BY_AUTHORIZATION_INDEX = "byAuthorization";
export const PROTOCOL_COMMANDS_STORE = "commands";
export const PROTOCOL_COMMANDS_BY_ORIGIN_UPDATED_INDEX = "byOriginUpdated";
export const PROTOCOL_COMMANDS_BY_ORIGIN_CREATED_INDEX = "byOriginCreated";
export const PROTOCOL_MSFILEREADS_STORE = "msfile_reads";
export const PROTOCOL_DOMAIN_SERVICES_STORE = "domain_services";

export const protocolDatabaseDefinition: PluginDatabaseDefinition = {
  pluginId: "protocol",
  version: 1,
  upgrade(db) {
    if (!db.objectStoreNames.contains(PROTOCOL_APPLICATIONS_STORE)) {
      db.createObjectStore(PROTOCOL_APPLICATIONS_STORE, { keyPath: "appPublicKeyHex" });
    }
    if (!db.objectStoreNames.contains(PROTOCOL_PERMISSION_METHODS_STORE)) {
      const permissions = db.createObjectStore(PROTOCOL_PERMISSION_METHODS_STORE, { keyPath: ["appPublicKeyHex", "method"] });
      permissions.createIndex(PROTOCOL_PERMISSION_BY_METHOD_INDEX, ["method", "appPublicKeyHex"]);
    }
    if (!db.objectStoreNames.contains(PROTOCOL_EVENTS_STORE)) {
      const events = db.createObjectStore(PROTOCOL_EVENTS_STORE, { keyPath: "id" });
      events.createIndex(PROTOCOL_EVENTS_BY_APPLICATION_INDEX, ["applicationKey", "at", "id"]);
    }
    if (!db.objectStoreNames.contains(PROTOCOL_ORIGINS_STORE)) {
      db.createObjectStore(PROTOCOL_ORIGINS_STORE, { keyPath: "origin" });
    }
    if (!db.objectStoreNames.contains(PROTOCOL_FEE_POOLS_STORE)) {
      const feePools = db.createObjectStore(PROTOCOL_FEE_POOLS_STORE, { keyPath: "poolKey" });
      feePools.createIndex(PROTOCOL_FEE_POOLS_BY_ORIGIN_INDEX, ["origin", "poolKey"]);
    }
    if (!db.objectStoreNames.contains(PROTOCOL_FEE_POOL_DELIVERIES_STORE)) {
      const deliveries = db.createObjectStore(PROTOCOL_FEE_POOL_DELIVERIES_STORE, { keyPath: "id" });
      deliveries.createIndex(PROTOCOL_FEE_POOL_DELIVERIES_BY_ORIGIN_INDEX, ["origin", "id"]);
    }
    if (!db.objectStoreNames.contains(PROTOCOL_PAYMENTS_STORE)) {
      const payments = db.createObjectStore(PROTOCOL_PAYMENTS_STORE, { keyPath: "paymentKey" });
      payments.createIndex(PROTOCOL_PAYMENTS_BY_APP_STATUS_INDEX, ["appPublicKeyHex", "status", "paymentKey"]);
      payments.createIndex(PROTOCOL_PAYMENTS_BY_ORIGIN_INDEX, ["origin", "paymentKey"]);
    }
    if (!db.objectStoreNames.contains(PROTOCOL_DIRECTORY_META_STORE)) {
      db.createObjectStore(PROTOCOL_DIRECTORY_META_STORE, { keyPath: "key" });
    }
    if (!db.objectStoreNames.contains(PROTOCOL_DIRECTORY_APPS_STORE)) {
      db.createObjectStore(PROTOCOL_DIRECTORY_APPS_STORE, { keyPath: "appPublicKeyHex" });
    }
    if (!db.objectStoreNames.contains(PROTOCOL_DIRECTORY_SOURCES_STORE)) {
      db.createObjectStore(PROTOCOL_DIRECTORY_SOURCES_STORE, { keyPath: ["appPublicKeyHex", "sourceId"] });
    }
    if (!db.objectStoreNames.contains(PROTOCOL_DIRECTORY_DELETED_STORE)) {
      db.createObjectStore(PROTOCOL_DIRECTORY_DELETED_STORE, { keyPath: "appPublicKeyHex" });
    }
    if (!db.objectStoreNames.contains(PROTOCOL_DIRECTORY_FAVORITES_STORE)) {
      db.createObjectStore(PROTOCOL_DIRECTORY_FAVORITES_STORE, { keyPath: "appPublicKeyHex" });
    }
    if (!db.objectStoreNames.contains(PROTOCOL_SESSIONS_STORE)) {
      const sessions = db.createObjectStore(PROTOCOL_SESSIONS_STORE, { keyPath: "sessionId" });
      sessions.createIndex(PROTOCOL_SESSIONS_BY_ORIGIN_INDEX, ["origin", "sessionId"]);
      sessions.createIndex(PROTOCOL_SESSIONS_BY_AUTHORIZATION_INDEX, ["authorizationId", "sessionId"]);
    }
    if (!db.objectStoreNames.contains(PROTOCOL_COMMANDS_STORE)) {
      const commands = db.createObjectStore(PROTOCOL_COMMANDS_STORE, { keyPath: "id" });
      commands.createIndex(PROTOCOL_COMMANDS_BY_ORIGIN_UPDATED_INDEX, ["origin", "updatedAt", "id"]);
      commands.createIndex(PROTOCOL_COMMANDS_BY_ORIGIN_CREATED_INDEX, ["origin", "createdAt", "id"]);
    }
    if (!db.objectStoreNames.contains(PROTOCOL_MSFILEREADS_STORE)) {
      db.createObjectStore(PROTOCOL_MSFILEREADS_STORE, { keyPath: "key" });
    }
    if (!db.objectStoreNames.contains(PROTOCOL_DOMAIN_SERVICES_STORE)) {
      db.createObjectStore(PROTOCOL_DOMAIN_SERVICES_STORE, { keyPath: "id" });
    }
  },
};
