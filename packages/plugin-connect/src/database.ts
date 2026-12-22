// Protocol（Connect）插件 SQLite 数据域（共享业务库，sahpool 后端）。
//
// 每张表一行一个业务实体：主键与实际查询索引为类型化列，记录载荷为
// record_json（与现行 IDB 行内 record 等价的行级粒度，不存整份文档）。
// 例外为可独立变化的明细：许可按 [应用, 方法] 分行、目录应用/来源/删除/
// 收藏按成员分行、目录 meta 单行带 revision 与 sequence。
// 硬切换：旧 per-plugin IndexedDB 自本域切换起不再读写，不迁移、不双写。
// 本域只在新池命名空间（sqlite-v4-<公钥>）建库，旧命名空间数据原样保留
// 不读不删；域内迁移禁止 DROP 重建。
// 网络归属：付款以 networkKey（network:owner）、授权设置以 settingsKey
// （network+wallet+app）、会话以 networkIdentity+owner、费用池以 poolKey
// （含 owner 与资产网络后缀）天然分网；事件/命令/活动会话/操作/费用池
// 交付另落 network 列，写入盖当前运行网络章、读取按当前网络过滤。
import type { SqliteDomainDefinition } from "@keymaster/contracts";

export const PROTOCOL_DIRECTORY_META_KEY = "current";

export const protocolSqliteDomain: SqliteDomainDefinition = {
  pluginId: "protocol",
  version: 6,
  tables: [
    "protocol_launch_records",
    "protocol_launch_manifests",
    "protocol_applications",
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
    "protocol_application_settings",
    "protocol_commands",
    "protocol_msfile_reads",
    "protocol_domain_services",
    "protocol_activity_sessions",
    "protocol_activity_operations",
  ],
  migrations: {
    1: [
      "CREATE TABLE IF NOT EXISTS protocol_applications(app_public_key_hex TEXT PRIMARY KEY, record_json TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS protocol_events(id TEXT PRIMARY KEY, application_key TEXT NOT NULL, at_ms INTEGER NOT NULL, kind TEXT, method TEXT, record_json TEXT NOT NULL, network TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_events_application ON protocol_events(network, application_key, at_ms, id)",
      "CREATE TABLE IF NOT EXISTS protocol_origins(origin TEXT PRIMARY KEY, record_json TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS protocol_fee_pools(pool_key TEXT PRIMARY KEY, origin TEXT NOT NULL, record_json TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_fee_pools_origin ON protocol_fee_pools(origin, pool_key)",
      "CREATE TABLE IF NOT EXISTS protocol_fee_pool_deliveries(id TEXT PRIMARY KEY, origin TEXT NOT NULL, record_json TEXT NOT NULL, network TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_deliveries_origin ON protocol_fee_pool_deliveries(network, origin, id)",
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
      "CREATE TABLE IF NOT EXISTS protocol_commands(id TEXT PRIMARY KEY, origin TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, record_json TEXT NOT NULL, network TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_commands_origin_updated ON protocol_commands(network, origin, updated_at, id)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_commands_origin_created ON protocol_commands(network, origin, created_at, id)",
      "CREATE TABLE IF NOT EXISTS protocol_msfile_reads(key TEXT PRIMARY KEY, origin TEXT NOT NULL, client_request_id TEXT NOT NULL, seed_hash_hex TEXT NOT NULL, record_json TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS protocol_domain_services(id TEXT PRIMARY KEY, record_json TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS protocol_directory_apps(app_public_key_hex TEXT PRIMARY KEY, app_version TEXT NOT NULL, name TEXT, description TEXT, icon TEXT, source_id TEXT, selected_url TEXT, selected_indexseedhashhex TEXT)",
      "CREATE TABLE IF NOT EXISTS protocol_directory_app_urls(app_public_key_hex TEXT NOT NULL REFERENCES protocol_directory_apps(app_public_key_hex) ON DELETE CASCADE, ord INTEGER NOT NULL, url TEXT NOT NULL, origin TEXT NOT NULL, display_name TEXT NOT NULL, display_description TEXT NOT NULL, display_icon TEXT NOT NULL, verified_at INTEGER, PRIMARY KEY(app_public_key_hex, ord), UNIQUE(app_public_key_hex, url))",
      "CREATE TABLE IF NOT EXISTS protocol_directory_app_files(app_public_key_hex TEXT NOT NULL REFERENCES protocol_directory_apps(app_public_key_hex) ON DELETE CASCADE, ord INTEGER NOT NULL, indexseedhashhex TEXT NOT NULL, display_name TEXT NOT NULL, display_description TEXT NOT NULL, display_icon TEXT NOT NULL, verified_at INTEGER, PRIMARY KEY(app_public_key_hex, ord), UNIQUE(app_public_key_hex, indexseedhashhex))",
      "CREATE TABLE IF NOT EXISTS protocol_publications(app_public_key_hex TEXT NOT NULL, source_id TEXT NOT NULL, app_version TEXT NOT NULL, name TEXT, description TEXT, icon TEXT, sequence INTEGER NOT NULL, PRIMARY KEY(app_public_key_hex, source_id))",
      "CREATE TABLE IF NOT EXISTS protocol_publication_urls(app_public_key_hex TEXT NOT NULL, source_id TEXT NOT NULL, ord INTEGER NOT NULL, url TEXT NOT NULL, origin TEXT NOT NULL, display_name TEXT NOT NULL, display_description TEXT NOT NULL, display_icon TEXT NOT NULL, verified_at INTEGER, PRIMARY KEY(app_public_key_hex, source_id, ord), UNIQUE(app_public_key_hex, source_id, url), FOREIGN KEY(app_public_key_hex, source_id) REFERENCES protocol_publications(app_public_key_hex, source_id) ON DELETE CASCADE)",
      "CREATE TABLE IF NOT EXISTS protocol_publication_files(app_public_key_hex TEXT NOT NULL, source_id TEXT NOT NULL, ord INTEGER NOT NULL, indexseedhashhex TEXT NOT NULL, display_name TEXT NOT NULL, display_description TEXT NOT NULL, display_icon TEXT NOT NULL, verified_at INTEGER, PRIMARY KEY(app_public_key_hex, source_id, ord), UNIQUE(app_public_key_hex, source_id, indexseedhashhex), FOREIGN KEY(app_public_key_hex, source_id) REFERENCES protocol_publications(app_public_key_hex, source_id) ON DELETE CASCADE)",
    ],
    3: [
      // 应用活动永久记录：行存完整记录 JSON；恢复/查询按 App 与会话分页，不全量加载。
      "CREATE TABLE IF NOT EXISTS protocol_activity(id TEXT PRIMARY KEY, app_key TEXT NOT NULL, origin TEXT NOT NULL, session_key TEXT NOT NULL, request_id TEXT NOT NULL, method TEXT NOT NULL, kind TEXT NOT NULL, at_ms INTEGER NOT NULL, record_json TEXT NOT NULL, network TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_activity_app ON protocol_activity(network, app_key, at_ms, id)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_activity_session ON protocol_activity(session_key, at_ms, id)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_activity_origin ON protocol_activity(network, origin, at_ms, id)",
    ],
    2: [
      // 版本化授权设置按网络+钱包+App 公钥归属；旧开关表保留，不再参与决策。
      "CREATE TABLE IF NOT EXISTS protocol_application_settings(settings_key TEXT PRIMARY KEY, app_public_key_hex TEXT NOT NULL, revision INTEGER NOT NULL, record_json TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_application_settings_app ON protocol_application_settings(app_public_key_hex, settings_key)",
    ],
    4: [
      // 永久活动记录硬切换：会话主表 → 操作子表。旧 protocol_activity 扁平表
      // 不迁移、不导入，本版本起不再读写；新表从零记录（见迁移说明）。
      "CREATE TABLE IF NOT EXISTS protocol_activity_sessions(id TEXT PRIMARY KEY, app_key TEXT, origin TEXT NOT NULL, binding_id TEXT, started_at INTEGER NOT NULL, ended_at INTEGER, status TEXT NOT NULL, record_json TEXT NOT NULL, network TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_activity_sessions_app ON protocol_activity_sessions(network, app_key, started_at, id)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_activity_sessions_binding ON protocol_activity_sessions(binding_id, started_at, id)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_activity_sessions_status ON protocol_activity_sessions(network, status, started_at, id)",
      "CREATE TABLE IF NOT EXISTS protocol_activity_operations(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES protocol_activity_sessions(id), request_id TEXT, method TEXT, kind TEXT NOT NULL, received_at INTEGER NOT NULL, finished_at INTEGER, spend_sats INTEGER NOT NULL DEFAULT 0, record_json TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_activity_operations_session ON protocol_activity_operations(session_id, received_at, id)",
    ],
    5: [
      // 操作子表拆分列硬切换：摘要列（summary_json）与报文列分开，
      // 第二层列表只读摘要，第三层详情才读报文。旧行不迁移。
      "DROP TABLE IF EXISTS protocol_activity_operations",
      "CREATE TABLE IF NOT EXISTS protocol_activity_operations(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES protocol_activity_sessions(id), request_id TEXT, method TEXT, kind TEXT NOT NULL, received_at INTEGER NOT NULL, finished_at INTEGER, spend_sats INTEGER NOT NULL DEFAULT 0, pending_sats INTEGER NOT NULL DEFAULT 0, signature_count INTEGER NOT NULL DEFAULT 0, summary_json TEXT NOT NULL, request_message TEXT, result_message TEXT, event_message TEXT, network TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_activity_operations_session ON protocol_activity_operations(session_id, received_at, id)",
    ],
    6: [
      // 启动器记录与已验签应用单原文（钱包保存完整 CBOR；历史只引用原文）。
      // 网络/钱包/App 公钥归属由 record_key 编码；版本下限与频次同行保存，
      // 删除卡片只删记录行并保留下限行（见仓储层实现）。
      "CREATE TABLE IF NOT EXISTS protocol_launch_records(record_key TEXT PRIMARY KEY, app_public_key_hex TEXT NOT NULL, network TEXT NOT NULL, record_json TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_launch_records_app ON protocol_launch_records(network, app_public_key_hex)",
      "CREATE TABLE IF NOT EXISTS protocol_launch_manifests(record_key TEXT PRIMARY KEY, app_public_key_hex TEXT NOT NULL, manifest BLOB NOT NULL)",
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

    // application authorization settings（双额度/累计/永久签名，CAS 修订）
    "protocol.getApplicationSettings": { kind: "read", sql: "SELECT record_json, revision FROM protocol_application_settings WHERE settings_key = ?" },
    "protocol.insertApplicationSettings": { kind: "write", sql: "INSERT INTO protocol_application_settings(settings_key, app_public_key_hex, revision, record_json) SELECT ?, ?, 1, ? WHERE NOT EXISTS (SELECT 1 FROM protocol_application_settings WHERE settings_key = ?)" },
    "protocol.updateApplicationSettingsIfRevision": { kind: "write", sql: "UPDATE protocol_application_settings SET revision = revision + 1, record_json = ? WHERE settings_key = ? AND revision = ?" },
    "protocol.deleteApplicationSettingsByApp": { kind: "write", sql: "DELETE FROM protocol_application_settings WHERE app_public_key_hex = ?" },

    // events
    "protocol.listEvents": { kind: "read", sql: "SELECT record_json FROM protocol_events WHERE network = ? ORDER BY at_ms, id" },
    "protocol.insertEvent": { kind: "write", sql: "INSERT INTO protocol_events(id, application_key, at_ms, kind, method, record_json, network) VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET application_key = excluded.application_key, at_ms = excluded.at_ms, kind = excluded.kind, method = excluded.method, record_json = excluded.record_json, network = excluded.network" },

    // fee pools & deliveries
    "protocol.getFeePool": { kind: "read", sql: "SELECT record_json FROM protocol_fee_pools WHERE pool_key = ?" },
    "protocol.upsertFeePool": { kind: "write", sql: "INSERT INTO protocol_fee_pools(pool_key, origin, record_json) VALUES(?, ?, ?) ON CONFLICT(pool_key) DO UPDATE SET origin = excluded.origin, record_json = excluded.record_json" },
    "protocol.deleteFeePool": { kind: "write", sql: "DELETE FROM protocol_fee_pools WHERE pool_key = ?" },
    "protocol.listFeePoolsByOrigin": { kind: "read", sql: "SELECT record_json FROM protocol_fee_pools WHERE origin = ? ORDER BY pool_key" },
    "protocol.upsertFeePoolDelivery": { kind: "write", sql: "INSERT INTO protocol_fee_pool_deliveries(id, origin, record_json, network) VALUES(?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET origin = excluded.origin, record_json = excluded.record_json, network = excluded.network" },
    "protocol.getFeePoolDelivery": { kind: "read", sql: "SELECT record_json FROM protocol_fee_pool_deliveries WHERE id = ?" },
    "protocol.listFeePoolDeliveriesByOrigin": { kind: "read", sql: "SELECT record_json FROM protocol_fee_pool_deliveries WHERE network = ? AND origin = ? ORDER BY id" },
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
    "protocol.listPaymentsByOrigin": { kind: "read", sql: "SELECT record_json FROM protocol_payments WHERE origin = ? AND (? IS NULL OR network_key = ?) ORDER BY payment_key" },

    // sessions
    "protocol.upsertSession": { kind: "write", sql: "INSERT INTO protocol_sessions(session_id, origin, network_identity_json, owner_public_key_hex, authorization_id, revoked_at, record_json) VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET origin = excluded.origin, network_identity_json = excluded.network_identity_json, owner_public_key_hex = excluded.owner_public_key_hex, authorization_id = excluded.authorization_id, revoked_at = excluded.revoked_at, record_json = excluded.record_json" },
    "protocol.listSessionsByOrigin": { kind: "read", sql: "SELECT record_json FROM protocol_sessions WHERE origin = ? ORDER BY session_id" },
    "protocol.listSessions": { kind: "read", sql: "SELECT record_json FROM protocol_sessions ORDER BY session_id" },

    // commands
    "protocol.listCommands": { kind: "read", sql: "SELECT record_json FROM protocol_commands WHERE network = ? ORDER BY updated_at DESC, id DESC" },
    "protocol.upsertCommand": { kind: "write", sql: "INSERT INTO protocol_commands(id, origin, created_at, updated_at, record_json, network) VALUES(?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET origin = excluded.origin, created_at = excluded.created_at, updated_at = excluded.updated_at, record_json = excluded.record_json, network = excluded.network" },
    "protocol.getCommand": { kind: "read", sql: "SELECT record_json FROM protocol_commands WHERE id = ?" },
    "protocol.listCommandsByOrigin": { kind: "read", sql: "SELECT record_json FROM protocol_commands WHERE network = ? AND origin = ? ORDER BY updated_at DESC, id DESC" },

    // application activity（永久记录；payload 正文不入库；会话主表 → 操作子表）
    "protocol.upsertActivitySession": { kind: "write", sql: "INSERT INTO protocol_activity_sessions(id, app_key, origin, binding_id, started_at, ended_at, status, record_json, network) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET app_key = excluded.app_key, origin = excluded.origin, binding_id = excluded.binding_id, started_at = excluded.started_at, ended_at = excluded.ended_at, status = excluded.status, record_json = excluded.record_json, network = excluded.network" },
    "protocol.getActivitySession": { kind: "read", sql: "SELECT record_json, network FROM protocol_activity_sessions WHERE id = ?" },
    "protocol.getActivitySessionByBinding": { kind: "read", sql: "SELECT record_json FROM protocol_activity_sessions WHERE binding_id = ? ORDER BY CASE WHEN status IN ('establishing', 'connected') THEN 0 ELSE 1 END, started_at DESC, id DESC LIMIT 1" },
    "protocol.listOpenActivitySessions": { kind: "read", sql: "SELECT record_json FROM protocol_activity_sessions WHERE network = ? AND status IN ('establishing', 'connected') ORDER BY started_at, id" },
    "protocol.listActivitySessionsByApp": { kind: "read", sql: "SELECT record_json FROM protocol_activity_sessions WHERE network = ? AND app_key = ? AND (? IS NULL OR started_at < ? OR (started_at = ? AND id < ?)) ORDER BY started_at DESC, id DESC LIMIT ?" },
    "protocol.upsertActivityOperation": { kind: "write", sql: "INSERT INTO protocol_activity_operations(id, session_id, request_id, method, kind, received_at, finished_at, spend_sats, pending_sats, signature_count, summary_json, request_message, result_message, event_message, network) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id, request_id = excluded.request_id, method = excluded.method, kind = excluded.kind, received_at = excluded.received_at, finished_at = excluded.finished_at, spend_sats = excluded.spend_sats, pending_sats = excluded.pending_sats, signature_count = excluded.signature_count, summary_json = excluded.summary_json, request_message = excluded.request_message, result_message = excluded.result_message, event_message = excluded.event_message, network = excluded.network" },
    "protocol.getActivityOperation": { kind: "read", sql: "SELECT session_id, request_id, method, kind, received_at, finished_at, summary_json, request_message, result_message, event_message, network FROM protocol_activity_operations WHERE id = ?" },
    "protocol.listActivityOperationsBySession": { kind: "read", sql: "SELECT session_id, request_id, method, kind, received_at, finished_at, summary_json FROM protocol_activity_operations WHERE session_id = ? AND (? IS NULL OR received_at > ? OR (received_at = ? AND id > ?)) ORDER BY received_at ASC, id ASC LIMIT ?" },
    "protocol.activityOperationStats": { kind: "read", sql: "SELECT COUNT(*) AS n, COALESCE(SUM(signature_count), 0) AS signs, COALESCE(SUM(spend_sats), 0) AS spend, COALESCE(SUM(pending_sats), 0) AS pending FROM protocol_activity_operations WHERE session_id = ?" },
    "protocol.listActivityLinkedPayments": { kind: "read", sql: "SELECT record_json FROM protocol_payments WHERE network_key = ? AND record_json LIKE '%\"activityOperationId\"%' ORDER BY payment_key" },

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

    // launch records（启动器卡片、版本下限与应用单原文索引）
    "protocol.getLaunchRecord": { kind: "read", sql: "SELECT record_json FROM protocol_launch_records WHERE record_key = ?" },
    "protocol.listLaunchRecords": { kind: "read", sql: "SELECT record_json FROM protocol_launch_records WHERE network = ? ORDER BY app_public_key_hex" },
    "protocol.upsertLaunchRecord": { kind: "write", sql: "INSERT INTO protocol_launch_records(record_key, app_public_key_hex, network, record_json) VALUES(?, ?, ?, ?) ON CONFLICT(record_key) DO UPDATE SET app_public_key_hex = excluded.app_public_key_hex, network = excluded.network, record_json = excluded.record_json" },
    "protocol.deleteLaunchRecord": { kind: "write", sql: "DELETE FROM protocol_launch_records WHERE record_key = ?" },
    "protocol.getLaunchManifest": { kind: "read", sql: "SELECT manifest FROM protocol_launch_manifests WHERE record_key = ?" },
    "protocol.upsertLaunchManifest": { kind: "write", sql: "INSERT INTO protocol_launch_manifests(record_key, app_public_key_hex, manifest) VALUES(?, ?, ?) ON CONFLICT(record_key) DO UPDATE SET app_public_key_hex = excluded.app_public_key_hex, manifest = excluded.manifest" },
    "protocol.deleteLaunchManifest": { kind: "write", sql: "DELETE FROM protocol_launch_manifests WHERE record_key = ?" },

    // domain services
    "protocol.listDomainServices": { kind: "read", sql: "SELECT record_json FROM protocol_domain_services ORDER BY id" },
    "protocol.upsertDomainService": { kind: "write", sql: "INSERT INTO protocol_domain_services(id, record_json) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET record_json = excluded.record_json" },
    "protocol.deleteDomainService": { kind: "write", sql: "DELETE FROM protocol_domain_services WHERE id = ?" },
  },
};
