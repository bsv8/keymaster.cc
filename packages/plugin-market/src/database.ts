// Market（apps）插件 SQLite 数据域（共享业务库，sahpool 后端）。
//
// 关系化：已应用清单只存摘要（版本 + 整份内容比较键），完整发布归
// Protocol 已验证目录；待验证项的已验证发布与在途批次恢复明细按
// 发布子表分行（发布头 + URL 子表 + 文件渠道子表），禁止整份 publication JSON。
// meta revision CAS 守门全部写操作。
//
// 网络归属：市场、已应用摘要、同步状态/拒绝明细、待验证项与在途批次
// （头行 key 即 network，明细 seq 按 (network, seq)）全部按当前运行网络
// 分行；重启不跨网接续在途批次，另一网络的同步与应用记录原样保留。
// 硬切换：本域只在新池命名空间（sqlite-v4-<公钥>）建库，旧命名空间数据
// 不读、不删、不搬运；域内迁移禁止 DROP 重建，形状变更经新命名空间隔离。
import type { SqliteDomainDefinition } from "@keymaster/contracts";

export const MARKET_INFLIGHT_KEY = "current";
export const MARKET_REVISION_KEY = "revision";

export const appsSqliteDomain: SqliteDomainDefinition = {
  pluginId: "apps",
  version: 1,
  tables: [
    "apps_markets",
    "apps_applied",
    "apps_pending",
    "apps_pending_publications",
    "apps_pending_publication_urls",
    "apps_pending_publication_files",
    "apps_sync_state",
    "apps_sync_rejected",
    "apps_inflight",
    "apps_inflight_changes",
    "apps_inflight_publications",
    "apps_inflight_publication_urls",
    "apps_inflight_publication_files",
    "apps_meta",
  ],
  migrations: {
    1: [
      "CREATE TABLE IF NOT EXISTS apps_markets(network TEXT NOT NULL, market_id TEXT NOT NULL, name TEXT NOT NULL, directory_url TEXT NOT NULL, built_in INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, ord INTEGER NOT NULL, PRIMARY KEY(network, market_id))",
      "CREATE TABLE IF NOT EXISTS apps_inflight(key TEXT PRIMARY KEY, market_id TEXT NOT NULL, pending_id TEXT, revision INTEGER)",
      "CREATE TABLE IF NOT EXISTS apps_meta(key TEXT PRIMARY KEY, value INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS apps_applied(network TEXT NOT NULL, market_id TEXT NOT NULL, app_public_key_hex TEXT NOT NULL, app_version TEXT NOT NULL, content_key TEXT NOT NULL, PRIMARY KEY(network, market_id, app_public_key_hex))",
      "CREATE INDEX IF NOT EXISTS idx_apps_applied_app ON apps_applied(network, app_public_key_hex, market_id)",
      "CREATE TABLE IF NOT EXISTS apps_pending(pending_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, kind TEXT NOT NULL, url TEXT, validation TEXT NOT NULL, validation_error TEXT, verified_pubkey_hex TEXT, verified_at INTEGER, sync_status TEXT NOT NULL, sync_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, network TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_apps_pending_verified_pubkey ON apps_pending(network, verified_pubkey_hex)",
      "CREATE TABLE IF NOT EXISTS apps_pending_publications(pending_id TEXT PRIMARY KEY REFERENCES apps_pending(pending_id) ON DELETE CASCADE, app_version TEXT NOT NULL, name TEXT, description TEXT, icon TEXT)",
      "CREATE TABLE IF NOT EXISTS apps_pending_publication_urls(pending_id TEXT NOT NULL REFERENCES apps_pending_publications(pending_id) ON DELETE CASCADE, ord INTEGER NOT NULL, url TEXT NOT NULL, origin TEXT NOT NULL, display_name TEXT NOT NULL, display_description TEXT NOT NULL, display_icon TEXT NOT NULL, verified_at INTEGER, PRIMARY KEY(pending_id, ord), UNIQUE(pending_id, url))",
      "CREATE TABLE IF NOT EXISTS apps_pending_publication_files(pending_id TEXT NOT NULL REFERENCES apps_pending_publications(pending_id) ON DELETE CASCADE, ord INTEGER NOT NULL, indexseedhashhex TEXT NOT NULL, display_name TEXT NOT NULL, display_description TEXT NOT NULL, display_icon TEXT NOT NULL, verified_at INTEGER, PRIMARY KEY(pending_id, ord), UNIQUE(pending_id, indexseedhashhex))",
      "CREATE TABLE IF NOT EXISTS apps_sync_state(network TEXT NOT NULL, market_id TEXT NOT NULL, last_success_at INTEGER, last_error TEXT, PRIMARY KEY(network, market_id))",
      "CREATE TABLE IF NOT EXISTS apps_sync_rejected(network TEXT NOT NULL, market_id TEXT NOT NULL, ord INTEGER NOT NULL, source_id TEXT NOT NULL, app_public_key_hex TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, PRIMARY KEY(network, market_id, ord), FOREIGN KEY(network, market_id) REFERENCES apps_sync_state(network, market_id) ON DELETE CASCADE)",
      "CREATE TABLE IF NOT EXISTS apps_inflight_changes(network TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, source_id TEXT NOT NULL, app_public_key_hex TEXT NOT NULL, app_version TEXT, PRIMARY KEY(network, seq))",
      "CREATE TABLE IF NOT EXISTS apps_inflight_publications(network TEXT NOT NULL, seq INTEGER NOT NULL, name TEXT, description TEXT, icon TEXT, PRIMARY KEY(network, seq), FOREIGN KEY(network, seq) REFERENCES apps_inflight_changes(network, seq) ON DELETE CASCADE)",
      "CREATE TABLE IF NOT EXISTS apps_inflight_publication_urls(network TEXT NOT NULL, seq INTEGER NOT NULL, ord INTEGER NOT NULL, url TEXT NOT NULL, origin TEXT NOT NULL, display_name TEXT NOT NULL, display_description TEXT NOT NULL, display_icon TEXT NOT NULL, verified_at INTEGER, PRIMARY KEY(network, seq, ord), UNIQUE(network, seq, url), FOREIGN KEY(network, seq) REFERENCES apps_inflight_publications(network, seq) ON DELETE CASCADE)",
      "CREATE TABLE IF NOT EXISTS apps_inflight_publication_files(network TEXT NOT NULL, seq INTEGER NOT NULL, ord INTEGER NOT NULL, indexseedhashhex TEXT NOT NULL, display_name TEXT NOT NULL, display_description TEXT NOT NULL, display_icon TEXT NOT NULL, verified_at INTEGER, PRIMARY KEY(network, seq, ord), UNIQUE(network, seq, indexseedhashhex), FOREIGN KEY(network, seq) REFERENCES apps_inflight_publications(network, seq) ON DELETE CASCADE)",
    ],
  },
  statements: {
    "apps.readMeta": { kind: "read", sql: "SELECT value FROM apps_meta WHERE key = 'revision'" },
    "apps.casMeta": { kind: "write", sql: "INSERT INTO apps_meta(key, value) VALUES('revision', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE apps_meta.value = ?" },

    "apps.listMarkets": { kind: "read", sql: "SELECT market_id, name, directory_url, built_in, created_at_ms, ord FROM apps_markets WHERE network = ? ORDER BY ord, market_id" },
    "apps.countMarkets": { kind: "read", sql: "SELECT COUNT(*) AS n FROM apps_markets WHERE network = ?" },
    "apps.upsertMarket": { kind: "write", sql: "INSERT INTO apps_markets(network, market_id, name, directory_url, built_in, created_at_ms, ord) VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(network, market_id) DO UPDATE SET name = excluded.name, directory_url = excluded.directory_url, built_in = excluded.built_in, created_at_ms = excluded.created_at_ms, ord = excluded.ord" },
    "apps.deleteMarket": { kind: "write", sql: "DELETE FROM apps_markets WHERE network = ? AND market_id = ?" },

    "apps.listApplied": { kind: "read", sql: "SELECT market_id, app_public_key_hex, app_version, content_key FROM apps_applied WHERE network = ? ORDER BY market_id, app_public_key_hex" },
    "apps.upsertApplied": { kind: "write", sql: "INSERT INTO apps_applied(network, market_id, app_public_key_hex, app_version, content_key) VALUES(?, ?, ?, ?, ?) ON CONFLICT(network, market_id, app_public_key_hex) DO UPDATE SET app_version = excluded.app_version, content_key = excluded.content_key" },
    "apps.deleteApplied": { kind: "write", sql: "DELETE FROM apps_applied WHERE network = ? AND market_id = ? AND app_public_key_hex = ?" },
    "apps.deleteAppliedByMarket": { kind: "write", sql: "DELETE FROM apps_applied WHERE network = ? AND market_id = ?" },

    "apps.listPending": { kind: "read", sql: "SELECT pending_id, revision, kind, url, validation, validation_error, verified_pubkey_hex, verified_at, sync_status, sync_error, created_at, updated_at FROM apps_pending WHERE network = ? ORDER BY pending_id" },
    "apps.getPending": { kind: "read", sql: "SELECT pending_id, revision, kind, url, validation, validation_error, verified_pubkey_hex, verified_at, sync_status, sync_error, created_at, updated_at FROM apps_pending WHERE pending_id = ?" },
    "apps.listPendingByVerifiedPubkey": { kind: "read", sql: "SELECT pending_id, revision, kind, url, validation, validation_error, verified_pubkey_hex, verified_at, sync_status, sync_error, created_at, updated_at FROM apps_pending WHERE network = ? AND verified_pubkey_hex = ? ORDER BY pending_id" },
    "apps.upsertPending": { kind: "write", sql: "INSERT INTO apps_pending(pending_id, revision, kind, url, validation, validation_error, verified_pubkey_hex, verified_at, sync_status, sync_error, created_at, updated_at, network) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(pending_id) DO UPDATE SET revision = excluded.revision, kind = excluded.kind, url = excluded.url, validation = excluded.validation, validation_error = excluded.validation_error, verified_pubkey_hex = excluded.verified_pubkey_hex, verified_at = excluded.verified_at, sync_status = excluded.sync_status, sync_error = excluded.sync_error, created_at = excluded.created_at, updated_at = excluded.updated_at, network = excluded.network" },
    "apps.deletePending": { kind: "write", sql: "DELETE FROM apps_pending WHERE pending_id = ?" },

    "apps.listPendingPublications": { kind: "read", sql: "SELECT pending_id, app_version, name, description, icon FROM apps_pending_publications ORDER BY pending_id" },
    "apps.getPendingPublication": { kind: "read", sql: "SELECT pending_id, app_version, name, description, icon FROM apps_pending_publications WHERE pending_id = ?" },
    "apps.upsertPendingPublication": { kind: "write", sql: "INSERT INTO apps_pending_publications(pending_id, app_version, name, description, icon) VALUES(?, ?, ?, ?, ?) ON CONFLICT(pending_id) DO UPDATE SET app_version = excluded.app_version, name = excluded.name, description = excluded.description, icon = excluded.icon" },
    "apps.deletePendingPublication": { kind: "write", sql: "DELETE FROM apps_pending_publications WHERE pending_id = ?" },
    "apps.listPendingPublicationUrls": { kind: "read", sql: "SELECT pending_id, ord, url, origin, display_name, display_description, display_icon, verified_at FROM apps_pending_publication_urls ORDER BY pending_id, ord" },
    "apps.insertPendingPublicationUrl": { kind: "write", sql: "INSERT INTO apps_pending_publication_urls(pending_id, ord, url, origin, display_name, display_description, display_icon, verified_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)" },
    "apps.deletePendingPublicationUrls": { kind: "write", sql: "DELETE FROM apps_pending_publication_urls WHERE pending_id = ?" },
    "apps.listPendingPublicationFiles": { kind: "read", sql: "SELECT pending_id, ord, indexseedhashhex, display_name, display_description, display_icon, verified_at FROM apps_pending_publication_files ORDER BY pending_id, ord" },
    "apps.insertPendingPublicationFile": { kind: "write", sql: "INSERT INTO apps_pending_publication_files(pending_id, ord, indexseedhashhex, display_name, display_description, display_icon, verified_at) VALUES(?, ?, ?, ?, ?, ?, ?)" },
    "apps.deletePendingPublicationFiles": { kind: "write", sql: "DELETE FROM apps_pending_publication_files WHERE pending_id = ?" },

    "apps.listSync": { kind: "read", sql: "SELECT market_id, last_success_at, last_error FROM apps_sync_state WHERE network = ? ORDER BY market_id" },
    "apps.getSync": { kind: "read", sql: "SELECT market_id, last_success_at, last_error FROM apps_sync_state WHERE network = ? AND market_id = ?" },
    "apps.upsertSync": { kind: "write", sql: "INSERT INTO apps_sync_state(network, market_id, last_success_at, last_error) VALUES(?, ?, ?, ?) ON CONFLICT(network, market_id) DO UPDATE SET last_success_at = excluded.last_success_at, last_error = excluded.last_error" },
    "apps.deleteSync": { kind: "write", sql: "DELETE FROM apps_sync_state WHERE network = ? AND market_id = ?" },
    "apps.listSyncRejected": { kind: "read", sql: "SELECT market_id, ord, source_id, app_public_key_hex, status, reason FROM apps_sync_rejected WHERE network = ? ORDER BY market_id, ord" },
    "apps.listSyncRejectedByMarket": { kind: "read", sql: "SELECT market_id, ord, source_id, app_public_key_hex, status, reason FROM apps_sync_rejected WHERE network = ? AND market_id = ? ORDER BY ord" },
    "apps.insertSyncRejected": { kind: "write", sql: "INSERT INTO apps_sync_rejected(network, market_id, ord, source_id, app_public_key_hex, status, reason) VALUES(?, ?, ?, ?, ?, ?, ?)" },
    "apps.deleteSyncRejected": { kind: "write", sql: "DELETE FROM apps_sync_rejected WHERE network = ? AND market_id = ?" },

    "apps.readInflight": { kind: "read", sql: "SELECT market_id, pending_id, revision FROM apps_inflight WHERE key = ?" },
    "apps.upsertInflight": { kind: "write", sql: "INSERT INTO apps_inflight(key, market_id, pending_id, revision) VALUES(?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET market_id = excluded.market_id, pending_id = excluded.pending_id, revision = excluded.revision" },
    "apps.deleteInflight": { kind: "write", sql: "DELETE FROM apps_inflight WHERE key = ?" },
    "apps.listInflightChanges": { kind: "read", sql: "SELECT seq, kind, source_id, app_public_key_hex, app_version FROM apps_inflight_changes WHERE network = ? ORDER BY seq" },
    "apps.insertInflightChange": { kind: "write", sql: "INSERT INTO apps_inflight_changes(network, seq, kind, source_id, app_public_key_hex, app_version) VALUES(?, ?, ?, ?, ?, ?)" },
    "apps.clearInflightChanges": { kind: "write", sql: "DELETE FROM apps_inflight_changes WHERE network = ?" },
    "apps.listInflightPublications": { kind: "read", sql: "SELECT seq, name, description, icon FROM apps_inflight_publications WHERE network = ? ORDER BY seq" },
    "apps.upsertInflightPublication": { kind: "write", sql: "INSERT INTO apps_inflight_publications(network, seq, name, description, icon) VALUES(?, ?, ?, ?, ?) ON CONFLICT(network, seq) DO UPDATE SET name = excluded.name, description = excluded.description, icon = excluded.icon" },
    "apps.listInflightPublicationUrls": { kind: "read", sql: "SELECT seq, ord, url, origin, display_name, display_description, display_icon, verified_at FROM apps_inflight_publication_urls WHERE network = ? ORDER BY seq, ord" },
    "apps.insertInflightPublicationUrl": { kind: "write", sql: "INSERT INTO apps_inflight_publication_urls(network, seq, ord, url, origin, display_name, display_description, display_icon, verified_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)" },
    "apps.listInflightPublicationFiles": { kind: "read", sql: "SELECT seq, ord, indexseedhashhex, display_name, display_description, display_icon, verified_at FROM apps_inflight_publication_files WHERE network = ? ORDER BY seq, ord" },
    "apps.insertInflightPublicationFile": { kind: "write", sql: "INSERT INTO apps_inflight_publication_files(network, seq, ord, indexseedhashhex, display_name, display_description, display_icon, verified_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)" },
  },
};
