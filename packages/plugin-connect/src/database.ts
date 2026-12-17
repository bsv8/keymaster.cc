// Protocol（Connect）插件 SQLite 数据域（共享业务库，sahpool 后端）。
//
// 每张表一行一个业务实体：主键与实际查询索引为类型化列，记录载荷为
// record_json（与现行 IDB 行内 record 等价的行级粒度，不存整份文档）。
// 例外为可独立变化的明细：许可按 [应用, 方法] 分行、目录应用/来源/删除/
// 收藏按成员分行、目录 meta 单行带 revision 与 sequence。
// 硬切换：旧 per-plugin IndexedDB 自本域切换起不再读写，不迁移、不双写。
// 本域只在新池命名空间（sqlite-v3-<代次>）建库，旧命名空间数据原样保留
// 不读不删；域内迁移禁止 DROP 重建。
import type { SqliteDomainDefinition } from "@keymaster/contracts";

export const PROTOCOL_DIRECTORY_META_KEY = "current";

export const protocolSqliteDomain: SqliteDomainDefinition = {
  pluginId: "protocol",
  version: 1,
  tables: [
    "protocol_applications",
    "protocol_permission_methods",
    "protocol_events",
    "protocol_origins",
    "protocol_fee_pools",
    "protocol_fee_pool_deliveries",
    "protocol_payments",
    "protocol_directory_meta",
    "protocol_directory_apps",
    "protocol_directory_app_urls",
    "protocol_directory_app_files",
    "protocol_publications",
    "protocol_publication_urls",
    "protocol_publication_files",
    "protocol_directory_deleted",
    "protocol_directory_favorites",
    "protocol_sessions",
    "protocol_commands",
    "protocol_msfile_reads",
    "protocol_domain_services",
  ],
  migrations: {
    1: [
      "CREATE TABLE IF NOT EXISTS protocol_applications(app_public_key_hex TEXT PRIMARY KEY, record_json TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS protocol_permission_methods(app_public_key_hex TEXT NOT NULL, method TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(app_public_key_hex, method))",
      "CREATE INDEX IF NOT EXISTS idx_protocol_permission_method ON protocol_permission_methods(method, app_public_key_hex)",
      "CREATE TABLE IF NOT EXISTS protocol_events(id TEXT PRIMARY KEY, application_key TEXT NOT NULL, at_ms INTEGER NOT NULL, kind TEXT, method TEXT, record_json TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_events_application ON protocol_events(application_key, at_ms, id)",
      "CREATE TABLE IF NOT EXISTS protocol_origins(origin TEXT PRIMARY KEY, record_json TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS protocol_fee_pools(pool_key TEXT PRIMARY KEY, origin TEXT NOT NULL, record_json TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_fee_pools_origin ON protocol_fee_pools(origin, pool_key)",
      "CREATE TABLE IF NOT EXISTS protocol_fee_pool_deliveries(id TEXT PRIMARY KEY, origin TEXT NOT NULL, record_json TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_deliveries_origin ON protocol_fee_pool_deliveries(origin, id)",
      "CREATE TABLE IF NOT EXISTS protocol_payments(payment_key TEXT PRIMARY KEY, app_public_key_hex TEXT NOT NULL, client_request_id TEXT NOT NULL, origin TEXT NOT NULL, network_key TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL, record_json TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_payments_app_status ON protocol_payments(app_public_key_hex, status, payment_key)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_payments_origin ON protocol_payments(origin, payment_key)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_payments_pending_network ON protocol_payments(app_public_key_hex, status, network_key)",
      "CREATE TABLE IF NOT EXISTS protocol_directory_meta(key TEXT PRIMARY KEY, revision INTEGER NOT NULL, sequence INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS protocol_directory_deleted(app_public_key_hex TEXT PRIMARY KEY)",
      "CREATE TABLE IF NOT EXISTS protocol_directory_favorites(app_public_key_hex TEXT PRIMARY KEY)",
      "CREATE TABLE IF NOT EXISTS protocol_sessions(session_id TEXT PRIMARY KEY, origin TEXT NOT NULL, network_identity_json TEXT NOT NULL, owner_public_key_hex TEXT NOT NULL, authorization_id TEXT, revoked_at INTEGER, record_json TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_sessions_origin ON protocol_sessions(origin, session_id)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_sessions_authorization ON protocol_sessions(authorization_id, session_id)",
      "CREATE TABLE IF NOT EXISTS protocol_commands(id TEXT PRIMARY KEY, origin TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, record_json TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_commands_origin_updated ON protocol_commands(origin, updated_at, id)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_commands_origin_created ON protocol_commands(origin, created_at, id)",
      "CREATE TABLE IF NOT EXISTS protocol_msfile_reads(key TEXT PRIMARY KEY, origin TEXT NOT NULL, client_request_id TEXT NOT NULL, seed_hash_hex TEXT NOT NULL, record_json TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS protocol_domain_services(id TEXT PRIMARY KEY, record_json TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS protocol_directory_apps(app_public_key_hex TEXT PRIMARY KEY, app_version TEXT NOT NULL, name TEXT, description TEXT, icon TEXT, source_id TEXT, selected_url TEXT, selected_indexseedhashhex TEXT)",
      "CREATE TABLE IF NOT EXISTS protocol_directory_app_urls(app_public_key_hex TEXT NOT NULL REFERENCES protocol_directory_apps(app_public_key_hex) ON DELETE CASCADE, ord INTEGER NOT NULL, url TEXT NOT NULL, origin TEXT NOT NULL, display_name TEXT NOT NULL, display_description TEXT NOT NULL, display_icon TEXT NOT NULL, verified_at INTEGER, PRIMARY KEY(app_public_key_hex, ord), UNIQUE(app_public_key_hex, url))",
      "CREATE TABLE IF NOT EXISTS protocol_directory_app_files(app_public_key_hex TEXT NOT NULL REFERENCES protocol_directory_apps(app_public_key_hex) ON DELETE CASCADE, ord INTEGER NOT NULL, indexseedhashhex TEXT NOT NULL, display_name TEXT NOT NULL, display_description TEXT NOT NULL, display_icon TEXT NOT NULL, verified_at INTEGER, PRIMARY KEY(app_public_key_hex, ord), UNIQUE(app_public_key_hex, indexseedhashhex))",
      "CREATE TABLE IF NOT EXISTS protocol_publications(app_public_key_hex TEXT NOT NULL, source_id TEXT NOT NULL, app_version TEXT NOT NULL, name TEXT, description TEXT, icon TEXT, sequence INTEGER NOT NULL, PRIMARY KEY(app_public_key_hex, source_id))",
      "CREATE TABLE IF NOT EXISTS protocol_publication_urls(app_public_key_hex TEXT NOT NULL, source_id TEXT NOT NULL, ord INTEGER NOT NULL, url TEXT NOT NULL, origin TEXT NOT NULL, display_name TEXT NOT NULL, display_description TEXT NOT NULL, display_icon TEXT NOT NULL, verified_at INTEGER, PRIMARY KEY(app_public_key_hex, source_id, ord), UNIQUE(app_public_key_hex, source_id, url), FOREIGN KEY(app_public_key_hex, source_id) REFERENCES protocol_publications(app_public_key_hex, source_id) ON DELETE CASCADE)",
      "CREATE TABLE IF NOT EXISTS protocol_publication_files(app_public_key_hex TEXT NOT NULL, source_id TEXT NOT NULL, ord INTEGER NOT NULL, indexseedhashhex TEXT NOT NULL, display_name TEXT NOT NULL, display_description TEXT NOT NULL, display_icon TEXT NOT NULL, verified_at INTEGER, PRIMARY KEY(app_public_key_hex, source_id, ord), UNIQUE(app_public_key_hex, source_id, indexseedhashhex), FOREIGN KEY(app_public_key_hex, source_id) REFERENCES protocol_publications(app_public_key_hex, source_id) ON DELETE CASCADE)",
    ],
  },
  statements: {
    // applications / origins
    "protocol.listApplications": { kind: "read", sql: "SELECT record_json FROM protocol_applications ORDER BY app_public_key_hex" },
    "protocol.upsertApplication": { kind: "write", sql: "INSERT INTO protocol_applications(app_public_key_hex, record_json) VALUES(?, ?) ON CONFLICT(app_public_key_hex) DO UPDATE SET record_json = excluded.record_json" },
    "protocol.deleteApplication": { kind: "write", sql: "DELETE FROM protocol_applications WHERE app_public_key_hex = ?" },
    "protocol.getOrigin": { kind: "read", sql: "SELECT record_json FROM protocol_origins WHERE origin = ?" },
    "protocol.upsertOrigin": { kind: "write", sql: "INSERT INTO protocol_origins(origin, record_json) VALUES(?, ?) ON CONFLICT(origin) DO UPDATE SET record_json = excluded.record_json" },
    "protocol.listOrigins": { kind: "read", sql: "SELECT record_json FROM protocol_origins ORDER BY origin" },

    // permissions
    "protocol.listPermissionsByApp": { kind: "read", sql: "SELECT method, updated_at FROM protocol_permission_methods WHERE app_public_key_hex = ? ORDER BY method" },
    "protocol.upsertPermission": { kind: "write", sql: "INSERT INTO protocol_permission_methods(app_public_key_hex, method, updated_at) VALUES(?, ?, ?) ON CONFLICT(app_public_key_hex, method) DO UPDATE SET updated_at = excluded.updated_at" },
    "protocol.deletePermission": { kind: "write", sql: "DELETE FROM protocol_permission_methods WHERE app_public_key_hex = ? AND method = ?" },
    "protocol.deletePermissionsByApp": { kind: "write", sql: "DELETE FROM protocol_permission_methods WHERE app_public_key_hex = ?" },

    // events
    "protocol.listEvents": { kind: "read", sql: "SELECT record_json FROM protocol_events ORDER BY at_ms, id" },
    "protocol.insertEvent": { kind: "write", sql: "INSERT INTO protocol_events(id, application_key, at_ms, kind, method, record_json) VALUES(?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET application_key = excluded.application_key, at_ms = excluded.at_ms, kind = excluded.kind, method = excluded.method, record_json = excluded.record_json" },

    // fee pools & deliveries
    "protocol.getFeePool": { kind: "read", sql: "SELECT record_json FROM protocol_fee_pools WHERE pool_key = ?" },
    "protocol.upsertFeePool": { kind: "write", sql: "INSERT INTO protocol_fee_pools(pool_key, origin, record_json) VALUES(?, ?, ?) ON CONFLICT(pool_key) DO UPDATE SET origin = excluded.origin, record_json = excluded.record_json" },
    "protocol.deleteFeePool": { kind: "write", sql: "DELETE FROM protocol_fee_pools WHERE pool_key = ?" },
    "protocol.listFeePoolsByOrigin": { kind: "read", sql: "SELECT record_json FROM protocol_fee_pools WHERE origin = ? ORDER BY pool_key" },
    "protocol.upsertFeePoolDelivery": { kind: "write", sql: "INSERT INTO protocol_fee_pool_deliveries(id, origin, record_json) VALUES(?, ?, ?) ON CONFLICT(id) DO UPDATE SET origin = excluded.origin, record_json = excluded.record_json" },
    "protocol.getFeePoolDelivery": { kind: "read", sql: "SELECT record_json FROM protocol_fee_pool_deliveries WHERE id = ?" },
    "protocol.listFeePoolDeliveriesByOrigin": { kind: "read", sql: "SELECT record_json FROM protocol_fee_pool_deliveries WHERE origin = ? ORDER BY id" },
    "protocol.updateFeePoolDelivery": { kind: "write", sql: "UPDATE protocol_fee_pool_deliveries SET record_json = ? WHERE id = ?" },

    // payments
    "protocol.getPayment": { kind: "read", sql: "SELECT record_json, revision FROM protocol_payments WHERE payment_key = ?" },
    "protocol.insertPaymentClaim": {
      kind: "write",
      sql: "INSERT INTO protocol_payments(payment_key, app_public_key_hex, client_request_id, origin, network_key, status, revision, record_json) SELECT ?, ?, ?, ?, ?, ?, 1, ? WHERE NOT EXISTS (SELECT 1 FROM protocol_payments WHERE payment_key = ?) AND (? IS NULL OR (SELECT COUNT(*) FROM protocol_payments WHERE app_public_key_hex = ? AND status = 'pending' AND network_key = ?) < ?)",
    },
    "protocol.upsertPayment": {
      kind: "write",
      sql: "INSERT INTO protocol_payments(payment_key, app_public_key_hex, client_request_id, origin, network_key, status, revision, record_json) VALUES(?, ?, ?, ?, ?, ?, 1, ?) ON CONFLICT(payment_key) DO UPDATE SET app_public_key_hex = excluded.app_public_key_hex, client_request_id = excluded.client_request_id, origin = excluded.origin, network_key = excluded.network_key, status = excluded.status, revision = protocol_payments.revision + 1, record_json = excluded.record_json",
    },
    "protocol.updatePaymentIfRevision": {
      kind: "write",
      sql: "UPDATE protocol_payments SET status = ?, revision = revision + 1, record_json = ? WHERE payment_key = ? AND revision = ?",
    },
    "protocol.listPaymentsByOrigin": { kind: "read", sql: "SELECT record_json FROM protocol_payments WHERE origin = ? ORDER BY payment_key" },

    // sessions
    "protocol.upsertSession": { kind: "write", sql: "INSERT INTO protocol_sessions(session_id, origin, network_identity_json, owner_public_key_hex, authorization_id, revoked_at, record_json) VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET origin = excluded.origin, network_identity_json = excluded.network_identity_json, owner_public_key_hex = excluded.owner_public_key_hex, authorization_id = excluded.authorization_id, revoked_at = excluded.revoked_at, record_json = excluded.record_json" },
    "protocol.listSessionsByOrigin": { kind: "read", sql: "SELECT record_json FROM protocol_sessions WHERE origin = ? ORDER BY session_id" },
    "protocol.listSessions": { kind: "read", sql: "SELECT record_json FROM protocol_sessions ORDER BY session_id" },

    // commands
    "protocol.listCommands": { kind: "read", sql: "SELECT record_json FROM protocol_commands ORDER BY updated_at DESC, id DESC" },
    "protocol.upsertCommand": { kind: "write", sql: "INSERT INTO protocol_commands(id, origin, created_at, updated_at, record_json) VALUES(?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET origin = excluded.origin, created_at = excluded.created_at, updated_at = excluded.updated_at, record_json = excluded.record_json" },
    "protocol.getCommand": { kind: "read", sql: "SELECT record_json FROM protocol_commands WHERE id = ?" },
    "protocol.listCommandsByOrigin": { kind: "read", sql: "SELECT record_json FROM protocol_commands WHERE origin = ? ORDER BY updated_at DESC, id DESC" },

    // msfile reads
    "protocol.getConnectRead": { kind: "read", sql: "SELECT client_request_id, seed_hash_hex, record_json FROM protocol_msfile_reads WHERE key = ?" },
    "protocol.insertConnectRead": { kind: "write", sql: "INSERT OR IGNORE INTO protocol_msfile_reads(key, origin, client_request_id, seed_hash_hex, record_json) VALUES(?, '', ?, ?, ?)" },
    "protocol.updateConnectRead": { kind: "write", sql: "UPDATE protocol_msfile_reads SET record_json = ? WHERE key = ? AND client_request_id = ? AND seed_hash_hex = ?" },

    // directory
    "protocol.readDirectoryMeta": { kind: "read", sql: "SELECT revision, sequence FROM protocol_directory_meta WHERE key = 'current'" },
    "protocol.casDirectoryMeta": { kind: "write", sql: "INSERT INTO protocol_directory_meta(key, revision, sequence) VALUES('current', ?, ?) ON CONFLICT(key) DO UPDATE SET revision = excluded.revision, sequence = excluded.sequence WHERE protocol_directory_meta.revision = ?" },
    "protocol.listDirectoryApps": { kind: "read", sql: "SELECT app_public_key_hex, app_version, name, description, icon, source_id, selected_url, selected_indexseedhashhex FROM protocol_directory_apps ORDER BY app_public_key_hex" },
    "protocol.upsertDirectoryApp": { kind: "write", sql: "INSERT INTO protocol_directory_apps(app_public_key_hex, app_version, name, description, icon, source_id, selected_url, selected_indexseedhashhex) VALUES(?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(app_public_key_hex) DO UPDATE SET app_version = excluded.app_version, name = excluded.name, description = excluded.description, icon = excluded.icon, source_id = excluded.source_id, selected_url = excluded.selected_url, selected_indexseedhashhex = excluded.selected_indexseedhashhex" },
    "protocol.deleteDirectoryApp": { kind: "write", sql: "DELETE FROM protocol_directory_apps WHERE app_public_key_hex = ?" },
    "protocol.listDirectoryAppUrls": { kind: "read", sql: "SELECT app_public_key_hex, ord, url, origin, display_name, display_description, display_icon, verified_at FROM protocol_directory_app_urls ORDER BY app_public_key_hex, ord" },
    "protocol.insertDirectoryAppUrl": { kind: "write", sql: "INSERT INTO protocol_directory_app_urls(app_public_key_hex, ord, url, origin, display_name, display_description, display_icon, verified_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)" },
    "protocol.deleteDirectoryAppUrls": { kind: "write", sql: "DELETE FROM protocol_directory_app_urls WHERE app_public_key_hex = ?" },
    "protocol.listDirectoryAppFiles": { kind: "read", sql: "SELECT app_public_key_hex, ord, indexseedhashhex, display_name, display_description, display_icon, verified_at FROM protocol_directory_app_files ORDER BY app_public_key_hex, ord" },
    "protocol.insertDirectoryAppFile": { kind: "write", sql: "INSERT INTO protocol_directory_app_files(app_public_key_hex, ord, indexseedhashhex, display_name, display_description, display_icon, verified_at) VALUES(?, ?, ?, ?, ?, ?, ?)" },
    "protocol.deleteDirectoryAppFiles": { kind: "write", sql: "DELETE FROM protocol_directory_app_files WHERE app_public_key_hex = ?" },
    "protocol.listDirectorySources": { kind: "read", sql: "SELECT app_public_key_hex, source_id, app_version, name, description, icon, sequence FROM protocol_publications ORDER BY app_public_key_hex, source_id" },
    "protocol.upsertDirectorySource": { kind: "write", sql: "INSERT INTO protocol_publications(app_public_key_hex, source_id, app_version, name, description, icon, sequence) VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(app_public_key_hex, source_id) DO UPDATE SET app_version = excluded.app_version, name = excluded.name, description = excluded.description, icon = excluded.icon, sequence = excluded.sequence" },
    "protocol.deleteDirectorySource": { kind: "write", sql: "DELETE FROM protocol_publications WHERE app_public_key_hex = ? AND source_id = ?" },
    "protocol.listPublicationUrls": { kind: "read", sql: "SELECT app_public_key_hex, source_id, ord, url, origin, display_name, display_description, display_icon, verified_at FROM protocol_publication_urls ORDER BY app_public_key_hex, source_id, ord" },
    "protocol.insertPublicationUrl": { kind: "write", sql: "INSERT INTO protocol_publication_urls(app_public_key_hex, source_id, ord, url, origin, display_name, display_description, display_icon, verified_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)" },
    "protocol.deletePublicationUrls": { kind: "write", sql: "DELETE FROM protocol_publication_urls WHERE app_public_key_hex = ? AND source_id = ?" },
    "protocol.listPublicationFiles": { kind: "read", sql: "SELECT app_public_key_hex, source_id, ord, indexseedhashhex, display_name, display_description, display_icon, verified_at FROM protocol_publication_files ORDER BY app_public_key_hex, source_id, ord" },
    "protocol.insertPublicationFile": { kind: "write", sql: "INSERT INTO protocol_publication_files(app_public_key_hex, source_id, ord, indexseedhashhex, display_name, display_description, display_icon, verified_at) VALUES(?, ?, ?, ?, ?, ?, ?)" },
    "protocol.deletePublicationFiles": { kind: "write", sql: "DELETE FROM protocol_publication_files WHERE app_public_key_hex = ? AND source_id = ?" },
    "protocol.listDirectoryDeleted": { kind: "read", sql: "SELECT app_public_key_hex FROM protocol_directory_deleted ORDER BY app_public_key_hex" },
    "protocol.insertDirectoryDeleted": { kind: "write", sql: "INSERT OR IGNORE INTO protocol_directory_deleted(app_public_key_hex) VALUES(?)" },
    "protocol.deleteDirectoryDeleted": { kind: "write", sql: "DELETE FROM protocol_directory_deleted WHERE app_public_key_hex = ?" },
    "protocol.listDirectoryFavorites": { kind: "read", sql: "SELECT app_public_key_hex FROM protocol_directory_favorites ORDER BY app_public_key_hex" },
    "protocol.insertDirectoryFavorite": { kind: "write", sql: "INSERT OR IGNORE INTO protocol_directory_favorites(app_public_key_hex) VALUES(?)" },
    "protocol.deleteDirectoryFavorite": { kind: "write", sql: "DELETE FROM protocol_directory_favorites WHERE app_public_key_hex = ?" },

    // domain services
    "protocol.listDomainServices": { kind: "read", sql: "SELECT record_json FROM protocol_domain_services ORDER BY id" },
    "protocol.upsertDomainService": { kind: "write", sql: "INSERT INTO protocol_domain_services(id, record_json) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET record_json = excluded.record_json" },
    "protocol.deleteDomainService": { kind: "write", sql: "DELETE FROM protocol_domain_services WHERE id = ?" },
  },
};
