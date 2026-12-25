// Vault 插件 SQLite 数据域（共享业务库，sahpool 后端）：签名请求记录。
// 只保存经钱包核心挑选的元数据，不保存原始签名材料（报文、摘要字节、签名值）。
// 记录按 (network, requestId) 归属：列表、游标与 500 条裁剪都只作用于当前
// 网络，另一网络的记录原样保留。requestId 为随机 UUID，网络列保证归属显式。
// 硬切换：旧 per-plugin IndexedDB 自本域切换起不再读写，不迁移、不双写。
import type { SqliteDomainDefinition } from "@keymaster/contracts";

export const VAULT_SIGNATURE_RECORD_LIMIT = 500;

const COLUMNS = "request_id, requested_at_ms, finished_at_ms, source, purpose, backend, amount_satoshis, authorization_kind, outcome, error_category, app_public_key_hex";
const ORDER = "ORDER BY requested_at_ms DESC, request_id DESC";

export const vaultSqliteDomain: SqliteDomainDefinition = {
  pluginId: "vault",
  version: 2,
  tables: ["vault_signature_records"],
  migrations: {
    2: [
      // App 归属列：完整删除按此列定位；旧行无归属保留不删。
      "ALTER TABLE vault_signature_records ADD COLUMN app_public_key_hex TEXT",
      "CREATE INDEX IF NOT EXISTS idx_vault_sig_app ON vault_signature_records(network, app_public_key_hex, requested_at_ms, request_id)",
    ],
    1: [
      "CREATE TABLE IF NOT EXISTS vault_signature_records(network TEXT NOT NULL, request_id TEXT NOT NULL, requested_at_ms INTEGER NOT NULL, finished_at_ms INTEGER, source TEXT NOT NULL, purpose TEXT NOT NULL, backend TEXT NOT NULL, amount_satoshis TEXT, authorization_kind TEXT NOT NULL, outcome TEXT NOT NULL, error_category TEXT, PRIMARY KEY(network, request_id))",
      "CREATE INDEX IF NOT EXISTS idx_vault_sig_requested ON vault_signature_records(network, requested_at_ms, request_id)",
      "CREATE INDEX IF NOT EXISTS idx_vault_sig_authorization ON vault_signature_records(network, authorization_kind, requested_at_ms, request_id)",
      "CREATE INDEX IF NOT EXISTS idx_vault_sig_outcome ON vault_signature_records(network, outcome, requested_at_ms, request_id)",
    ],
  },
  statements: {
    "vault.insertRecord": {
      kind: "write",
      sql: "INSERT INTO vault_signature_records(network, request_id, requested_at_ms, finished_at_ms, source, purpose, backend, amount_satoshis, authorization_kind, outcome, error_category, app_public_key_hex) VALUES(?, ?, ?, NULL, ?, ?, ?, ?, ?, 'pending', NULL, ?)",
    },
    "vault.deleteRecordsByApp": {
      kind: "write",
      sql: "DELETE FROM vault_signature_records WHERE network = ? AND app_public_key_hex = ?",
    },
    // 保留当前网络最近 500 条：按请求时间与 ID 降序跳过最新 500 条，只删
    // 本网络更旧的超出部分，与插入同事务完成；另一网络记录不裁剪。
    "vault.trimRecords": {
      kind: "write",
      sql: `DELETE FROM vault_signature_records WHERE (network, request_id) IN (SELECT network, request_id FROM vault_signature_records WHERE network = ? ORDER BY requested_at_ms DESC, request_id DESC LIMIT -1 OFFSET ${VAULT_SIGNATURE_RECORD_LIMIT})`,
    },
    "vault.finishRecord": {
      kind: "write",
      sql: "UPDATE vault_signature_records SET outcome = ?, finished_at_ms = ?, error_category = COALESCE(?, error_category) WHERE network = ? AND request_id = ?",
    },
    "vault.getRecord": {
      kind: "read",
      sql: `SELECT ${COLUMNS} FROM vault_signature_records WHERE network = ? AND request_id = ?`,
    },
    "vault.listAll": {
      kind: "read",
      sql: `SELECT ${COLUMNS} FROM vault_signature_records WHERE network = ? ${ORDER} LIMIT ?`,
    },
    "vault.listAllAfter": {
      kind: "read",
      sql: `SELECT ${COLUMNS} FROM vault_signature_records WHERE network = ? AND (requested_at_ms, request_id) < (?, ?) ${ORDER} LIMIT ?`,
    },
    "vault.listByAuthorization": {
      kind: "read",
      sql: `SELECT ${COLUMNS} FROM vault_signature_records WHERE network = ? AND authorization_kind = ? ${ORDER} LIMIT ?`,
    },
    "vault.listByAuthorizationAfter": {
      kind: "read",
      sql: `SELECT ${COLUMNS} FROM vault_signature_records WHERE network = ? AND authorization_kind = ? AND (requested_at_ms, request_id) < (?, ?) ${ORDER} LIMIT ?`,
    },
    "vault.listAbnormal": {
      kind: "read",
      sql: `SELECT ${COLUMNS} FROM vault_signature_records WHERE network = ? AND outcome NOT IN ('completed', 'pending') ${ORDER} LIMIT ?`,
    },
    "vault.listAbnormalAfter": {
      kind: "read",
      sql: `SELECT ${COLUMNS} FROM vault_signature_records WHERE network = ? AND outcome NOT IN ('completed', 'pending') AND (requested_at_ms, request_id) < (?, ?) ${ORDER} LIMIT ?`,
    },
  },
};
