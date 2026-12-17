// Settings 插件 SQLite 数据域（共享业务库，sahpool 后端）。
// 标量覆盖按已声明设置键分行存（key → value_json 一行），revision 同事务推进；
// patch 只写变更行。旧 per-plugin IndexedDB 自本域切换起不再读写（硬切换，
// 不迁移、不双写；旧库原样保留在浏览器中，不由本代码打开或删除）。
import type { SqliteDomainDefinition } from "@keymaster/contracts";

export const SETTINGS_REVISION_KEY = "revision";

export const settingsSqliteDomain: SqliteDomainDefinition = {
  pluginId: "settings",
  version: 1,
  tables: ["settings_overrides", "settings_meta"],
  migrations: {
    1: [
      "CREATE TABLE IF NOT EXISTS settings_overrides(key TEXT PRIMARY KEY, value_json TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS settings_meta(key TEXT PRIMARY KEY, value INTEGER NOT NULL)",
    ],
  },
  statements: {
    // 整表装配仅在服务首次载入时调用（声明键数有界）；写入路径不全表搬运。
    "settings.readAll": {
      kind: "read",
      sql: "SELECT key, value_json FROM settings_overrides ORDER BY key",
    },
    "settings.readRevision": {
      kind: "read",
      sql: "SELECT value FROM settings_meta WHERE key = 'revision'",
    },
    // revision 条件推进：现值等于期望时写入新值（changes=1），否则 0 触发整笔回滚。
    "settings.casRevision": {
      kind: "write",
      sql: "INSERT INTO settings_meta(key, value) VALUES('revision', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE settings_meta.value = ?",
    },
    "settings.deleteRow": {
      kind: "write",
      sql: "DELETE FROM settings_overrides WHERE key = ?",
    },
    "settings.upsertRow": {
      kind: "write",
      sql: "INSERT INTO settings_overrides(key, value_json) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json WHERE settings_overrides.value_json <> excluded.value_json",
    },
  },
};
