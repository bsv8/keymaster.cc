// SatSubscription 插件 SQLite 数据域（共享业务库，sahpool 后端）。
// 供应商按 (network, supplierId) 一行（地址明细分行于 sat_supplier_addrs），
// 接收入口按 (network, supplierId) 关联行，默认发布按 network 存引用；
// 内置缺省供应商不落库。两网同名 supplierId 互不覆盖、不串用。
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
      "CREATE TABLE IF NOT EXISTS sat_suppliers(network TEXT NOT NULL, supplier_id TEXT NOT NULL, ord INTEGER NOT NULL, name TEXT NOT NULL, supplier_public_key_hex TEXT NOT NULL, enabled INTEGER NOT NULL, PRIMARY KEY(network, supplier_id))",
      "CREATE TABLE IF NOT EXISTS sat_supplier_addrs(network TEXT NOT NULL, supplier_id TEXT NOT NULL, ord INTEGER NOT NULL, multiaddr TEXT NOT NULL, PRIMARY KEY(network, supplier_id, ord), FOREIGN KEY(network, supplier_id) REFERENCES sat_suppliers(network, supplier_id) ON DELETE CASCADE)",
      "CREATE TABLE IF NOT EXISTS sat_receive_suppliers(network TEXT NOT NULL, supplier_id TEXT NOT NULL, ord INTEGER NOT NULL, PRIMARY KEY(network, supplier_id), FOREIGN KEY(network, supplier_id) REFERENCES sat_suppliers(network, supplier_id) ON DELETE CASCADE)",
      // 默认发布引用由仓储在同一事务内维护（先删供应商、后写选择），不设复合 FK，
      // 避免删除供应商时 SET NULL 把 network 主键列置空。
      "CREATE TABLE IF NOT EXISTS sat_selection(network TEXT PRIMARY KEY, default_publish_supplier_id TEXT)",
    ],
  },
  statements: {
    "sat.readSuppliers": {
      kind: "read",
      sql: "SELECT supplier_id, ord, name, supplier_public_key_hex, enabled FROM sat_suppliers WHERE (? IS NULL OR network = ?) ORDER BY ord, supplier_id",
    },
    "sat.readAddrs": {
      kind: "read",
      sql: "SELECT supplier_id, ord, multiaddr FROM sat_supplier_addrs WHERE (? IS NULL OR network = ?) ORDER BY supplier_id, ord",
    },
    "sat.readReceive": {
      kind: "read",
      sql: "SELECT supplier_id, ord FROM sat_receive_suppliers WHERE (? IS NULL OR network = ?) ORDER BY ord, supplier_id",
    },
    "sat.readSelection": {
      kind: "read",
      sql: "SELECT default_publish_supplier_id FROM sat_selection WHERE (? IS NULL OR network = ?)",
    },
    "sat.upsertSupplier": {
      kind: "write",
      sql: "INSERT INTO sat_suppliers(network, supplier_id, ord, name, supplier_public_key_hex, enabled) VALUES(?, ?, ?, ?, ?, ?) ON CONFLICT(network, supplier_id) DO UPDATE SET ord = excluded.ord, name = excluded.name, supplier_public_key_hex = excluded.supplier_public_key_hex, enabled = excluded.enabled WHERE sat_suppliers.ord <> excluded.ord OR sat_suppliers.name <> excluded.name OR sat_suppliers.supplier_public_key_hex <> excluded.supplier_public_key_hex OR sat_suppliers.enabled <> excluded.enabled",
    },
    "sat.deleteSupplier": {
      kind: "write",
      sql: "DELETE FROM sat_suppliers WHERE network = ? AND supplier_id = ?",
    },
    "sat.deleteAddrs": {
      kind: "write",
      sql: "DELETE FROM sat_supplier_addrs WHERE network = ? AND supplier_id = ?",
    },
    "sat.upsertAddr": {
      kind: "write",
      sql: "INSERT INTO sat_supplier_addrs(network, supplier_id, ord, multiaddr) VALUES(?, ?, ?, ?) ON CONFLICT(network, supplier_id, ord) DO UPDATE SET multiaddr = excluded.multiaddr WHERE sat_supplier_addrs.multiaddr <> excluded.multiaddr",
    },
    "sat.upsertReceive": {
      kind: "write",
      sql: "INSERT INTO sat_receive_suppliers(network, supplier_id, ord) VALUES(?, ?, ?) ON CONFLICT(network, supplier_id) DO UPDATE SET ord = excluded.ord WHERE sat_receive_suppliers.ord <> excluded.ord",
    },
    "sat.deleteReceive": {
      kind: "write",
      sql: "DELETE FROM sat_receive_suppliers WHERE network = ? AND supplier_id = ?",
    },
    "sat.upsertSelection": {
      kind: "write",
      sql: "INSERT INTO sat_selection(network, default_publish_supplier_id) VALUES(?, ?) ON CONFLICT(network) DO UPDATE SET default_publish_supplier_id = excluded.default_publish_supplier_id WHERE sat_selection.default_publish_supplier_id IS NOT excluded.default_publish_supplier_id",
    },
  },
};
