// SatSubscription 插件 SQLite 数据域（共享业务库，sahpool 后端）。
// 供应商按 supplierId 一行（地址明细分行于 sat_supplier_addrs），
// 接收入口按供应商关联行，默认发布只存引用；内置缺省供应商不落库。
// 硬切换：旧 per-plugin IndexedDB 自本域切换起不再读写，不迁移、不双写。
import type { SqliteDomainDefinition } from "@keymaster/contracts";

export const satSqliteDomain: SqliteDomainDefinition = {
  pluginId: "sat-subscription",
  version: 1,
  tables: [
    "sat_suppliers",
    "sat_supplier_addrs",
    "sat_receive_suppliers",
    "sat_selection",
  ],
  migrations: {
    1: [
      "CREATE TABLE IF NOT EXISTS sat_suppliers(supplier_id TEXT PRIMARY KEY, ord INTEGER NOT NULL, name TEXT NOT NULL, supplier_public_key_hex TEXT NOT NULL, enabled INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS sat_supplier_addrs(supplier_id TEXT NOT NULL REFERENCES sat_suppliers(supplier_id) ON DELETE CASCADE, ord INTEGER NOT NULL, multiaddr TEXT NOT NULL, PRIMARY KEY(supplier_id, ord))",
      "CREATE TABLE IF NOT EXISTS sat_receive_suppliers(supplier_id TEXT PRIMARY KEY REFERENCES sat_suppliers(supplier_id) ON DELETE CASCADE, ord INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS sat_selection(key TEXT PRIMARY KEY, default_publish_supplier_id TEXT REFERENCES sat_suppliers(supplier_id) ON DELETE SET NULL)",
    ],
  },
  statements: {
    "sat.readSuppliers": {
      kind: "read",
      sql: "SELECT supplier_id, ord, name, supplier_public_key_hex, enabled FROM sat_suppliers ORDER BY ord, supplier_id",
    },
    "sat.readAddrs": {
      kind: "read",
      sql: "SELECT supplier_id, ord, multiaddr FROM sat_supplier_addrs ORDER BY supplier_id, ord",
    },
    "sat.readReceive": {
      kind: "read",
      sql: "SELECT supplier_id, ord FROM sat_receive_suppliers ORDER BY ord, supplier_id",
    },
    "sat.readSelection": {
      kind: "read",
      sql: "SELECT default_publish_supplier_id FROM sat_selection WHERE key = 'current'",
    },
    "sat.upsertSupplier": {
      kind: "write",
      sql: "INSERT INTO sat_suppliers(supplier_id, ord, name, supplier_public_key_hex, enabled) VALUES(?, ?, ?, ?, ?) ON CONFLICT(supplier_id) DO UPDATE SET ord = excluded.ord, name = excluded.name, supplier_public_key_hex = excluded.supplier_public_key_hex, enabled = excluded.enabled WHERE sat_suppliers.ord <> excluded.ord OR sat_suppliers.name <> excluded.name OR sat_suppliers.supplier_public_key_hex <> excluded.supplier_public_key_hex OR sat_suppliers.enabled <> excluded.enabled",
    },
    "sat.deleteSupplier": {
      kind: "write",
      sql: "DELETE FROM sat_suppliers WHERE supplier_id = ?",
    },
    "sat.deleteAddrs": {
      kind: "write",
      sql: "DELETE FROM sat_supplier_addrs WHERE supplier_id = ?",
    },
    "sat.upsertAddr": {
      kind: "write",
      sql: "INSERT INTO sat_supplier_addrs(supplier_id, ord, multiaddr) VALUES(?, ?, ?) ON CONFLICT(supplier_id, ord) DO UPDATE SET multiaddr = excluded.multiaddr WHERE sat_supplier_addrs.multiaddr <> excluded.multiaddr",
    },
    "sat.upsertReceive": {
      kind: "write",
      sql: "INSERT INTO sat_receive_suppliers(supplier_id, ord) VALUES(?, ?) ON CONFLICT(supplier_id) DO UPDATE SET ord = excluded.ord WHERE sat_receive_suppliers.ord <> excluded.ord",
    },
    "sat.deleteReceive": {
      kind: "write",
      sql: "DELETE FROM sat_receive_suppliers WHERE supplier_id = ?",
    },
    "sat.upsertSelection": {
      kind: "write",
      sql: "INSERT INTO sat_selection(key, default_publish_supplier_id) VALUES('current', ?) ON CONFLICT(key) DO UPDATE SET default_publish_supplier_id = excluded.default_publish_supplier_id WHERE sat_selection.default_publish_supplier_id IS NOT excluded.default_publish_supplier_id",
    },
  },
};
