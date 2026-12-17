// Settings 插件数据库定义（细则 §一.1、§三 settings 行）。
import type { PluginDatabaseDefinition } from "@keymaster/contracts";

export const SETTINGS_OVERRIDES_STORE = "overrides";
export const SETTINGS_META_STORE = "meta";
export const SETTINGS_REVISION_KEY = "revision";

export const settingsDatabaseDefinition: PluginDatabaseDefinition = {
  pluginId: "settings",
  version: 1,
  upgrade(db) {
    if (!db.objectStoreNames.contains(SETTINGS_OVERRIDES_STORE)) {
      db.createObjectStore(SETTINGS_OVERRIDES_STORE, { keyPath: "key" });
    }
    if (!db.objectStoreNames.contains(SETTINGS_META_STORE)) {
      db.createObjectStore(SETTINGS_META_STORE, { keyPath: "key" });
    }
  },
};
