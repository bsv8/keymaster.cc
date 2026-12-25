// Protocol（Connect）插件 SQLite 数据域（共享业务库，sahpool 后端）。
//
// 每张表一行一个业务实体：主键与实际查询索引为类型化列，记录载荷为
// record_json（与现行 IDB 行内 record 等价的行级粒度，不存整份文档）。
// 例外为可独立变化的明细：许可按 [应用, 方法] 分行。
// 硬切换：旧 per-plugin IndexedDB 自本域切换起不再读写，不迁移、不双写。
// 本域只在新池命名空间（sqlite-v4-<公钥>）建库，旧命名空间数据原样保留
// 不读不删。v7 迁移保留有效启动记录并删除已废弃的目录/发布/应用缓存表；v8 移除待删除状态表（删除不持久化进度）。
// 网络归属：付款以 networkKey（network:owner）、授权设置以 settingsKey
// （network+wallet+app）、会话以 networkIdentity+owner、费用池以 poolKey
// （含 owner 与资产网络后缀）天然分网；事件/命令/活动会话/操作/费用池
// 交付另落 network 列，写入盖当前运行网络章、读取按当前网络过滤。
import type { SqliteDomainDefinition } from "@keymaster/contracts";

export const protocolSqliteDomain: SqliteDomainDefinition = {
  pluginId: "protocol",
  version: 8,
  tables: [
    "protocol_launch_records",
    "protocol_launch_manifests",
    "protocol_events",
    "protocol_origins",
    "protocol_fee_pools",
    "protocol_fee_pool_deliveries",
    "protocol_payments",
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
      "CREATE TABLE IF NOT EXISTS protocol_launch_records(record_key TEXT PRIMARY KEY, app_public_key_hex TEXT NOT NULL, network TEXT NOT NULL, record_json TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_protocol_launch_records_app ON protocol_launch_records(network, app_public_key_hex)",
      "CREATE TABLE IF NOT EXISTS protocol_launch_manifests(record_key TEXT PRIMARY KEY, app_public_key_hex TEXT NOT NULL, manifest BLOB NOT NULL)",
    ],
    7: [
      // 一张 App 表：有效启动记录保留迁移（旧 removed 行丢弃），目录/发布/
      // 应用缓存表删除；新写入补齐 App 归属列供完整删除定位，旧无归属行保留。
      "ALTER TABLE protocol_msfile_reads ADD COLUMN app_public_key_hex TEXT",
      "ALTER TABLE protocol_msfile_reads ADD COLUMN network TEXT",
      "CREATE INDEX IF NOT EXISTS idx_protocol_msfile_reads_app ON protocol_msfile_reads(app_public_key_hex, network)",
      "ALTER TABLE protocol_commands ADD COLUMN app_public_key_hex TEXT",
      "CREATE INDEX IF NOT EXISTS idx_protocol_commands_app ON protocol_commands(app_public_key_hex, network)",
      "ALTER TABLE protocol_sessions ADD COLUMN app_public_key_hex TEXT",
      "ALTER TABLE protocol_sessions ADD COLUMN network TEXT",
      "CREATE INDEX IF NOT EXISTS idx_protocol_sessions_app ON protocol_sessions(app_public_key_hex, owner_public_key_hex, network)",
      // 旧行中可从可信字段准确提取的归属回填（严格校验 66 位小写压缩公钥 hex）；无法归属的保留 NULL。
      "UPDATE protocol_commands SET app_public_key_hex = lower(json_extract(record_json, '$.applicationKey')) WHERE app_public_key_hex IS NULL AND length(json_extract(record_json, '$.applicationKey')) = 66 AND lower(json_extract(record_json, '$.applicationKey')) NOT GLOB '*[^0-9a-f]*' AND substr(lower(json_extract(record_json, '$.applicationKey')), 1, 2) IN ('02', '03')",
      "UPDATE protocol_sessions SET app_public_key_hex = lower(json_extract(record_json, '$.appPublicKeyHex')), network = json_extract(record_json, '$.networkIdentity.bsvNetwork') WHERE app_public_key_hex IS NULL AND length(json_extract(record_json, '$.appPublicKeyHex')) = 66 AND lower(json_extract(record_json, '$.appPublicKeyHex')) NOT GLOB '*[^0-9a-f]*' AND substr(lower(json_extract(record_json, '$.appPublicKeyHex')), 1, 2) IN ('02', '03') AND json_extract(record_json, '$.networkIdentity.bsvNetwork') IN ('main', 'test')",
      "UPDATE protocol_activity_sessions SET app_key = lower(json_extract(record_json, '$.appPublicKeyHex')) WHERE app_key IS NULL AND length(json_extract(record_json, '$.appPublicKeyHex')) = 66 AND lower(json_extract(record_json, '$.appPublicKeyHex')) NOT GLOB '*[^0-9a-f]*' AND substr(lower(json_extract(record_json, '$.appPublicKeyHex')), 1, 2) IN ('02', '03')",
      "CREATE TABLE IF NOT EXISTS protocol_pending_deletions(network TEXT NOT NULL, wallet_public_key_hex TEXT NOT NULL, record_id TEXT NOT NULL, app_public_key_hex TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(network, wallet_public_key_hex, record_id))",
      "UPDATE protocol_launch_manifests SET record_key = (SELECT 'v2|' || lr.network || '|' || json_extract(lr.record_json, '$.walletPublicKeyHex') || '|app:' || lr.app_public_key_hex FROM protocol_launch_records lr WHERE lr.record_key = protocol_launch_manifests.record_key) WHERE EXISTS (SELECT 1 FROM protocol_launch_records lr WHERE lr.record_key = protocol_launch_manifests.record_key)",
      "CREATE TABLE protocol_launch_records_v7(record_key TEXT PRIMARY KEY, record_id TEXT NOT NULL, app_type TEXT NOT NULL, builtin_id TEXT, wallet_public_key_hex TEXT NOT NULL, app_public_key_hex TEXT, network TEXT NOT NULL, record_json TEXT NOT NULL)",
      "INSERT INTO protocol_launch_records_v7(record_key, record_id, app_type, builtin_id, wallet_public_key_hex, app_public_key_hex, network, record_json) SELECT 'v2|' || network || '|' || json_extract(record_json, '$.walletPublicKeyHex') || '|app:' || app_public_key_hex, 'app:' || app_public_key_hex, 'used', NULL, json_extract(record_json, '$.walletPublicKeyHex'), app_public_key_hex, network, json_set(json_remove(record_json, '$.removed'), '$.id', 'app:' || app_public_key_hex, '$.type', 'used') FROM protocol_launch_records WHERE COALESCE(json_extract(record_json, '$.removed'), 0) = 0",
      "DROP TABLE protocol_launch_records",
      "ALTER TABLE protocol_launch_records_v7 RENAME TO protocol_launch_records",
      "CREATE INDEX idx_protocol_launch_records_app ON protocol_launch_records(network, wallet_public_key_hex, app_public_key_hex)",
      "CREATE UNIQUE INDEX idx_protocol_launch_records_id ON protocol_launch_records(network, wallet_public_key_hex, record_id)",
      "CREATE UNIQUE INDEX idx_protocol_launch_records_builtin ON protocol_launch_records(network, wallet_public_key_hex, builtin_id) WHERE builtin_id IS NOT NULL",
      "CREATE UNIQUE INDEX idx_protocol_launch_records_pubkey ON protocol_launch_records(network, wallet_public_key_hex, app_public_key_hex) WHERE app_public_key_hex IS NOT NULL",
      "DROP TABLE IF EXISTS protocol_directory_app_urls",
      "DROP TABLE IF EXISTS protocol_directory_app_files",
      "DROP TABLE IF EXISTS protocol_publication_urls",
      "DROP TABLE IF EXISTS protocol_publication_files",
      "DROP TABLE IF EXISTS protocol_publications",
      "DROP TABLE IF EXISTS protocol_directory_apps",
      "DROP TABLE IF EXISTS protocol_directory_meta",
      "DROP TABLE IF EXISTS protocol_directory_deleted",
      "DROP TABLE IF EXISTS protocol_directory_favorites",
      "DROP TABLE IF EXISTS protocol_applications",
    ],
    8: [
      // 删除不持久化进度：移除待删除状态表（v7 已建库升级至此删除，不自动续清）。
      "DROP TABLE IF EXISTS protocol_pending_deletions",
    ],
  },
  statements: {
    // origins
    "protocol.getOrigin": { kind: "read", sql: "SELECT record_json FROM protocol_origins WHERE origin = ?" },
    "protocol.upsertOrigin": { kind: "write", sql: "INSERT INTO protocol_origins(origin, record_json) VALUES(?, ?) ON CONFLICT(origin) DO UPDATE SET record_json = excluded.record_json" },
    "protocol.listOrigins": { kind: "read", sql: "SELECT record_json FROM protocol_origins ORDER BY origin" },

    // permissions

    // application authorization settings（双额度/累计/永久签名，CAS 修订）
    "protocol.getApplicationSettings": { kind: "read", sql: "SELECT record_json, revision FROM protocol_application_settings WHERE settings_key = ?" },
    "protocol.insertApplicationSettings": { kind: "write", sql: "INSERT INTO protocol_application_settings(settings_key, app_public_key_hex, revision, record_json) SELECT ?, ?, 1, ? WHERE NOT EXISTS (SELECT 1 FROM protocol_application_settings WHERE settings_key = ?)" },
    "protocol.updateApplicationSettingsIfRevision": { kind: "write", sql: "UPDATE protocol_application_settings SET revision = revision + 1, record_json = ? WHERE settings_key = ? AND revision = ?" },
    "protocol.deleteApplicationSettingsByApp": { kind: "write", sql: "DELETE FROM protocol_application_settings WHERE app_public_key_hex = ?" },
    "protocol.deleteApplicationSettingsByKey": { kind: "write", sql: "DELETE FROM protocol_application_settings WHERE settings_key = ?" },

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
    "protocol.upsertSession": { kind: "write", sql: "INSERT INTO protocol_sessions(session_id, origin, network_identity_json, owner_public_key_hex, authorization_id, revoked_at, record_json, app_public_key_hex, network) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET origin = excluded.origin, network_identity_json = excluded.network_identity_json, owner_public_key_hex = excluded.owner_public_key_hex, authorization_id = excluded.authorization_id, revoked_at = excluded.revoked_at, record_json = excluded.record_json, app_public_key_hex = excluded.app_public_key_hex, network = excluded.network" },
    "protocol.listSessionsByOrigin": { kind: "read", sql: "SELECT record_json FROM protocol_sessions WHERE origin = ? ORDER BY session_id" },
    "protocol.listSessions": { kind: "read", sql: "SELECT record_json FROM protocol_sessions ORDER BY session_id" },

    // commands
    "protocol.listCommands": { kind: "read", sql: "SELECT record_json FROM protocol_commands WHERE network = ? ORDER BY updated_at DESC, id DESC" },
    "protocol.upsertCommand": { kind: "write", sql: "INSERT INTO protocol_commands(id, origin, created_at, updated_at, record_json, network, app_public_key_hex) VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET origin = excluded.origin, created_at = excluded.created_at, updated_at = excluded.updated_at, record_json = excluded.record_json, network = excluded.network, app_public_key_hex = excluded.app_public_key_hex" },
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
    "protocol.insertConnectRead": { kind: "write", sql: "INSERT OR IGNORE INTO protocol_msfile_reads(key, origin, client_request_id, seed_hash_hex, record_json, app_public_key_hex, network) VALUES(?, ?, ?, ?, ?, ?, ?)" },
    "protocol.updateConnectRead": { kind: "write", sql: "UPDATE protocol_msfile_reads SET record_json = ? WHERE key = ? AND client_request_id = ? AND seed_hash_hex = ?" },

    // launch records（App 表、版本下限与应用单原文索引；完整删除状态与按 App 清理）
    "protocol.getLaunchRecord": { kind: "read", sql: "SELECT record_json FROM protocol_launch_records WHERE record_key = ?" },
    "protocol.getLaunchRecordById": { kind: "read", sql: "SELECT record_json FROM protocol_launch_records WHERE network = ? AND wallet_public_key_hex = ? AND record_id = ?" },
    "protocol.getLaunchRecordByPubkey": { kind: "read", sql: "SELECT record_json FROM protocol_launch_records WHERE network = ? AND wallet_public_key_hex = ? AND app_public_key_hex = ?" },
    "protocol.listLaunchRecords": { kind: "read", sql: "SELECT record_json FROM protocol_launch_records WHERE network = ? AND wallet_public_key_hex = ? ORDER BY record_id" },
    "protocol.upsertLaunchRecord": { kind: "write", sql: "INSERT INTO protocol_launch_records(record_key, record_id, app_type, builtin_id, wallet_public_key_hex, app_public_key_hex, network, record_json) VALUES(?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(record_key) DO UPDATE SET record_id = excluded.record_id, app_type = excluded.app_type, builtin_id = excluded.builtin_id, wallet_public_key_hex = excluded.wallet_public_key_hex, app_public_key_hex = excluded.app_public_key_hex, network = excluded.network, record_json = excluded.record_json" },
    "protocol.deleteLaunchRecord": { kind: "write", sql: "DELETE FROM protocol_launch_records WHERE record_key = ?" },
    "protocol.getLaunchManifest": { kind: "read", sql: "SELECT manifest FROM protocol_launch_manifests WHERE record_key = ?" },
    "protocol.upsertLaunchManifest": { kind: "write", sql: "INSERT INTO protocol_launch_manifests(record_key, app_public_key_hex, manifest) VALUES(?, ?, ?) ON CONFLICT(record_key) DO UPDATE SET app_public_key_hex = excluded.app_public_key_hex, manifest = excluded.manifest" },
    "protocol.deleteLaunchManifest": { kind: "write", sql: "DELETE FROM protocol_launch_manifests WHERE record_key = ?" },
    "protocol.deletePaymentsByApp": { kind: "write", sql: "DELETE FROM protocol_payments WHERE app_public_key_hex = ? AND network_key = ?" },
    "protocol.deleteActivityOperationsByApp": { kind: "write", sql: "DELETE FROM protocol_activity_operations WHERE session_id IN (SELECT id FROM protocol_activity_sessions WHERE app_key = ? AND network = ?)" },
    "protocol.deleteActivitySessionsByApp": { kind: "write", sql: "DELETE FROM protocol_activity_sessions WHERE app_key = ? AND network = ?" },
    "protocol.deleteEventsByApp": { kind: "write", sql: "DELETE FROM protocol_events WHERE application_key = ? AND network = ?" },
    "protocol.deleteCommandsByApp": { kind: "write", sql: "DELETE FROM protocol_commands WHERE app_public_key_hex = ? AND network = ?" },
    "protocol.deleteConnectReadsByApp": { kind: "write", sql: "DELETE FROM protocol_msfile_reads WHERE app_public_key_hex = ? AND network = ?" },
    "protocol.deleteSessionsByApp": { kind: "write", sql: "DELETE FROM protocol_sessions WHERE app_public_key_hex = ? AND owner_public_key_hex = ? AND network = ?" },

    // domain services
    "protocol.listDomainServices": { kind: "read", sql: "SELECT record_json FROM protocol_domain_services ORDER BY id" },
    "protocol.upsertDomainService": { kind: "write", sql: "INSERT INTO protocol_domain_services(id, record_json) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET record_json = excluded.record_json" },
    "protocol.deleteDomainService": { kind: "write", sql: "DELETE FROM protocol_domain_services WHERE id = ?" },
  },
};
