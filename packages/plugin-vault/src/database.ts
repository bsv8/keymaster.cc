// Vault 插件 SQLite 数据域（共享业务库，sahpool 后端）：签名请求记录。
// 只保存经钱包核心挑选的元数据，不保存原始签名材料（报文、摘要字节、签名值）。
// 硬切换：旧 per-plugin IndexedDB 自本域切换起不再读写，不迁移、不双写。
import type { SqliteDomainDefinition } from "@keymaster/contracts";

export const VAULT_SIGNATURE_RECORD_LIMIT = 500;

const COLUMNS = "request_id, requested_at_ms, finished_at_ms, source, purpose, backend, amount_satoshis, authorization_kind, outcome, error_category";
const ORDER = "ORDER BY requested_at_ms DESC, request_id DESC";

export const vaultSqliteDomain: SqliteDomainDefinition = {
  pluginId: "vault",
  version: 1,
  tables: ["vault_signature_records"],
  migrations: {
    1: [
      "CREATE TABLE IF NOT EXISTS vault_signature_records(request_id TEXT PRIMARY KEY, requested_at_ms INTEGER NOT NULL, finished_at_ms INTEGER, source TEXT NOT NULL, purpose TEXT NOT NULL, backend TEXT NOT NULL, amount_satoshis TEXT, authorization_kind TEXT NOT NULL, outcome TEXT NOT NULL, error_category TEXT)",
      "CREATE INDEX IF NOT EXISTS idx_vault_sig_requested ON vault_signature_records(requested_at_ms, request_id)",
      "CREATE INDEX IF NOT EXISTS idx_vault_sig_authorization ON vault_signature_records(authorization_kind, requested_at_ms, request_id)",
      "CREATE INDEX IF NOT EXISTS idx_vault_sig_outcome ON vault_signature_records(outcome, requested_at_ms, request_id)",
    ],
  },
  statements: {
    "vault.insertRecord": {
      kind: "write",
      sql: "INSERT INTO vault_signature_records(request_id, requested_at_ms, finished_at_ms, source, purpose, backend, amount_satoshis, authorization_kind, outcome, error_category) VALUES(?, ?, NULL, ?, ?, ?, ?, ?, 'pending', NULL)",
    },
    // 保留最近 500 条：按请求时间与 ID 升序删除超出部分，与插入同事务完成。
    "vault.trimRecords": {
      kind: "write",
      sql: `DELETE FROM vault_signature_records WHERE request_id IN (SELECT request_id FROM vault_signature_records ORDER BY requested_at_ms ASC, request_id ASC LIMIT -1 OFFSET ${VAULT_SIGNATURE_RECORD_LIMIT})`,
    },
    "vault.finishRecord": {
      kind: "write",
      sql: "UPDATE vault_signature_records SET outcome = ?, finished_at_ms = ?, error_category = COALESCE(?, error_category) WHERE request_id = ?",
    },
    "vault.getRecord": {
      kind: "read",
      sql: `SELECT ${COLUMNS} FROM vault_signature_records WHERE request_id = ?`,
    },
    "vault.listAll": {
      kind: "read",
      sql: `SELECT ${COLUMNS} FROM vault_signature_records ${ORDER} LIMIT ?`,
    },
    "vault.listAllAfter": {
      kind: "read",
      sql: `SELECT ${COLUMNS} FROM vault_signature_records WHERE (requested_at_ms, request_id) < (?, ?) ${ORDER} LIMIT ?`,
    },
    "vault.listByAuthorization": {
      kind: "read",
      sql: `SELECT ${COLUMNS} FROM vault_signature_records WHERE authorization_kind = ? ${ORDER} LIMIT ?`,
    },
    "vault.listByAuthorizationAfter": {
      kind: "read",
      sql: `SELECT ${COLUMNS} FROM vault_signature_records WHERE authorization_kind = ? AND (requested_at_ms, request_id) < (?, ?) ${ORDER} LIMIT ?`,
    },
    "vault.listAbnormal": {
      kind: "read",
      sql: `SELECT ${COLUMNS} FROM vault_signature_records WHERE outcome NOT IN ('completed', 'pending') ${ORDER} LIMIT ?`,
    },
    "vault.listAbnormalAfter": {
      kind: "read",
      sql: `SELECT ${COLUMNS} FROM vault_signature_records WHERE outcome NOT IN ('completed', 'pending') AND (requested_at_ms, request_id) < (?, ?) ${ORDER} LIMIT ?`,
    },
  },
};
