// P2PKH 插件 SQLite 数据域（共享业务库，sahpool 后端）。
//
// 网络归属显式：同公钥两网共库，链数据一律以 `main` / `test` 作用域分行——
// 历史元数据与原文按 (network, txid) 唯一（仅 txid 不足以跨网络复用高度/
// 费用），引用、资源、同步状态按 (network, resourceId)，本地/协议提交与
// claim、责任输入落 network 列供清理与恢复过滤；已签付款保留原付款幂等键。
// 广播前原文、输入关系与责任记录在同一事务提交，未知结果只能按相同字节
// 查询或重发，不能重签。UTXO 可花费集合仍由 UTXO manager 独占运行期，
// 本域不建第二份余额真值。
// 硬切换：旧 per-plugin IndexedDB 自本域切换起不再读写，不迁移、不双写。
import type { SqliteDomainDefinition } from "@keymaster/contracts";

export const p2pkhSqliteDomain: SqliteDomainDefinition = {
  pluginId: "p2pkh",
  version: 1,
  views: [
    {
      // 每笔已知历史交易一行（按网络）：txid 与所在区块高度（0 表示未确认）；不授予选币/签名。
      name: "public_p2pkh_tx_status_v1",
      sql: "CREATE VIEW public_p2pkh_tx_status_v1 AS SELECT network, txid, height FROM p2pkh_history_meta",
    },
  ],
  tables: [
    "p2pkh_history_meta",
    "p2pkh_history_refs",
    "p2pkh_sync_state",
    "p2pkh_resources",
    "p2pkh_signed_payments",
    "p2pkh_raw_txs",
    "p2pkh_responsibility_inputs",
    "p2pkh_local_submissions",
    "p2pkh_protocol_submissions",
    "p2pkh_local_claims",
  ],
  migrations: {
    1: [
      "CREATE TABLE IF NOT EXISTS p2pkh_history_meta(network TEXT NOT NULL, txid TEXT NOT NULL, height INTEGER NOT NULL, fee_sat INTEGER, first_seen_at_ms INTEGER NOT NULL, PRIMARY KEY(network, txid))",
      "CREATE TABLE IF NOT EXISTS p2pkh_history_refs(network TEXT NOT NULL, resource_id TEXT NOT NULL, txid TEXT NOT NULL, PRIMARY KEY(network, resource_id, txid))",
      "CREATE INDEX IF NOT EXISTS idx_p2pkh_history_refs_txid ON p2pkh_history_refs(network, txid, resource_id)",
      "CREATE TABLE IF NOT EXISTS p2pkh_sync_state(network TEXT NOT NULL, resource_id TEXT NOT NULL, record_json TEXT NOT NULL, PRIMARY KEY(network, resource_id))",
      "CREATE TABLE IF NOT EXISTS p2pkh_resources(network TEXT NOT NULL, resource_id TEXT NOT NULL, record_json TEXT NOT NULL, PRIMARY KEY(network, resource_id))",
      "CREATE TABLE IF NOT EXISTS p2pkh_signed_payments(payment_id TEXT PRIMARY KEY, txid TEXT NOT NULL, allocation_id TEXT NOT NULL, status TEXT NOT NULL, owner_public_key_hex TEXT NOT NULL, network TEXT NOT NULL, revision INTEGER NOT NULL, record_json TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_p2pkh_signed_status ON p2pkh_signed_payments(status, payment_id)",
      "CREATE INDEX IF NOT EXISTS idx_p2pkh_signed_owner ON p2pkh_signed_payments(network, owner_public_key_hex, payment_id)",
      "CREATE TABLE IF NOT EXISTS p2pkh_raw_txs(network TEXT NOT NULL, txid TEXT NOT NULL, raw_hex TEXT NOT NULL, PRIMARY KEY(network, txid))",
      "CREATE TABLE IF NOT EXISTS p2pkh_responsibility_inputs(owner_key TEXT NOT NULL, seq INTEGER NOT NULL, prev_txid TEXT NOT NULL, vout INTEGER NOT NULL, network TEXT NOT NULL, PRIMARY KEY(owner_key, seq))",
      "CREATE INDEX IF NOT EXISTS idx_p2pkh_resp_outpoint ON p2pkh_responsibility_inputs(network, prev_txid, vout, owner_key)",
      "CREATE TABLE IF NOT EXISTS p2pkh_local_submissions(submission_id TEXT PRIMARY KEY, resource_id TEXT NOT NULL, txid TEXT NOT NULL, local_state TEXT NOT NULL, chain_resolution TEXT NOT NULL, revision INTEGER NOT NULL, record_json TEXT NOT NULL, network TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_p2pkh_local_resource ON p2pkh_local_submissions(resource_id, submission_id)",
      "CREATE INDEX IF NOT EXISTS idx_p2pkh_local_state ON p2pkh_local_submissions(network, local_state, submission_id)",
      "CREATE TABLE IF NOT EXISTS p2pkh_protocol_submissions(id TEXT PRIMARY KEY, resource_id TEXT NOT NULL, status TEXT NOT NULL, canonical_txid TEXT NOT NULL, revision INTEGER NOT NULL, record_json TEXT NOT NULL, network TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_p2pkh_protocol_resource ON p2pkh_protocol_submissions(resource_id, id)",
      "CREATE INDEX IF NOT EXISTS idx_p2pkh_protocol_status ON p2pkh_protocol_submissions(network, status, id)",
      "CREATE TABLE IF NOT EXISTS p2pkh_local_claims(claim_id TEXT PRIMARY KEY, submission_id TEXT NOT NULL, resource_id TEXT NOT NULL, state TEXT NOT NULL, record_json TEXT NOT NULL, network TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_p2pkh_claims_submission ON p2pkh_local_claims(submission_id, claim_id)",
      "CREATE INDEX IF NOT EXISTS idx_p2pkh_claims_resource ON p2pkh_local_claims(resource_id, claim_id)",
      "CREATE INDEX IF NOT EXISTS idx_p2pkh_claims_state ON p2pkh_local_claims(network, state, claim_id)",
    ],
  },
  statements: {
    // history
    "p2pkh.listHistoryJoined": { kind: "read", sql: "SELECT m.txid AS txid, m.height AS height, m.fee_sat AS fee_sat, m.first_seen_at_ms AS first_seen_at_ms FROM p2pkh_history_refs r JOIN p2pkh_history_meta m ON m.network = r.network AND m.txid = r.txid WHERE r.network = ? AND r.resource_id = ? ORDER BY m.txid" },
    "p2pkh.listRefsByResource": { kind: "read", sql: "SELECT txid FROM p2pkh_history_refs WHERE network = ? AND resource_id = ? ORDER BY txid" },
    "p2pkh.listRefTxidsAfter": { kind: "read", sql: "SELECT txid FROM p2pkh_history_refs WHERE network = ? AND resource_id = ? AND txid > ? ORDER BY txid LIMIT ?" },
    "p2pkh.getHistoryRef": { kind: "read", sql: "SELECT txid FROM p2pkh_history_refs WHERE network = ? AND resource_id = ? AND txid = ?" },
    "p2pkh.countRefsByTxid": { kind: "read", sql: "SELECT COUNT(*) AS n FROM p2pkh_history_refs WHERE network = ? AND txid = ?" },
    "p2pkh.getHistoryMeta": { kind: "read", sql: "SELECT txid, height, fee_sat, first_seen_at_ms FROM p2pkh_history_meta WHERE network = ? AND txid = ?" },
    "p2pkh.upsertHistoryMeta": { kind: "write", sql: "INSERT INTO p2pkh_history_meta(network, txid, height, fee_sat, first_seen_at_ms) VALUES(?, ?, ?, ?, ?) ON CONFLICT(network, txid) DO UPDATE SET height = excluded.height, fee_sat = excluded.fee_sat, first_seen_at_ms = excluded.first_seen_at_ms" },
    "p2pkh.deleteHistoryMeta": { kind: "write", sql: "DELETE FROM p2pkh_history_meta WHERE network = ? AND txid = ?" },
    "p2pkh.insertHistoryRef": { kind: "write", sql: "INSERT OR IGNORE INTO p2pkh_history_refs(network, resource_id, txid) VALUES(?, ?, ?)" },
    "p2pkh.deleteHistoryRef": { kind: "write", sql: "DELETE FROM p2pkh_history_refs WHERE network = ? AND resource_id = ? AND txid = ?" },
    "p2pkh.deleteHistoryRefsByResource": { kind: "write", sql: "DELETE FROM p2pkh_history_refs WHERE network = ? AND resource_id = ?" },

    // resources & sync state
    "p2pkh.listResources": { kind: "read", sql: "SELECT record_json FROM p2pkh_resources ORDER BY resource_id" },
    "p2pkh.getResource": { kind: "read", sql: "SELECT record_json FROM p2pkh_resources WHERE network = ? AND resource_id = ?" },
    "p2pkh.upsertResource": { kind: "write", sql: "INSERT INTO p2pkh_resources(network, resource_id, record_json) VALUES(?, ?, ?) ON CONFLICT(network, resource_id) DO UPDATE SET record_json = excluded.record_json" },
    "p2pkh.deleteResource": { kind: "write", sql: "DELETE FROM p2pkh_resources WHERE network = ? AND resource_id = ?" },
    "p2pkh.listSyncStates": { kind: "read", sql: "SELECT record_json FROM p2pkh_sync_state ORDER BY resource_id" },
    "p2pkh.getSyncState": { kind: "read", sql: "SELECT record_json FROM p2pkh_sync_state WHERE network = ? AND resource_id = ?" },
    "p2pkh.upsertSyncState": { kind: "write", sql: "INSERT INTO p2pkh_sync_state(network, resource_id, record_json) VALUES(?, ?, ?) ON CONFLICT(network, resource_id) DO UPDATE SET record_json = excluded.record_json" },
    "p2pkh.deleteSyncState": { kind: "write", sql: "DELETE FROM p2pkh_sync_state WHERE network = ? AND resource_id = ?" },

    // raw txs & responsibility inputs
    "p2pkh.getRawTx": { kind: "read", sql: "SELECT raw_hex FROM p2pkh_raw_txs WHERE network = ? AND txid = ?" },
    "p2pkh.insertRawTx": { kind: "write", sql: "INSERT OR IGNORE INTO p2pkh_raw_txs(network, txid, raw_hex) VALUES(?, ?, ?)" },
    "p2pkh.deleteRawTx": { kind: "write", sql: "DELETE FROM p2pkh_raw_txs WHERE network = ? AND txid = ?" },
    "p2pkh.listInputsByOwner": { kind: "read", sql: "SELECT owner_key, seq, prev_txid, vout FROM p2pkh_responsibility_inputs WHERE owner_key = ? ORDER BY seq" },
    "p2pkh.deleteInputsByOwner": { kind: "write", sql: "DELETE FROM p2pkh_responsibility_inputs WHERE owner_key = ?" },
    "p2pkh.insertInput": { kind: "write", sql: "INSERT INTO p2pkh_responsibility_inputs(owner_key, seq, prev_txid, vout, network) VALUES(?, ?, ?, ?, ?)" },

    // signed payments
    "p2pkh.getSignedPayment": { kind: "read", sql: "SELECT payment_id, txid, allocation_id, status, owner_public_key_hex, network, revision, record_json FROM p2pkh_signed_payments WHERE payment_id = ?" },
    "p2pkh.insertSignedPayment": { kind: "write", sql: "INSERT INTO p2pkh_signed_payments(payment_id, txid, allocation_id, status, owner_public_key_hex, network, revision, record_json) VALUES(?, ?, ?, ?, ?, ?, 1, ?)" },
    "p2pkh.updateSignedPayment": { kind: "write", sql: "UPDATE p2pkh_signed_payments SET status = ?, revision = revision + 1, record_json = ? WHERE payment_id = ? AND revision = ?" },
    "p2pkh.listSignedByOwner": { kind: "read", sql: "SELECT payment_id, txid, allocation_id, status, owner_public_key_hex, network, revision, record_json FROM p2pkh_signed_payments WHERE network = ? AND owner_public_key_hex = ? ORDER BY payment_id" },
    "p2pkh.listSignedTxids": { kind: "read", sql: "SELECT network, txid FROM p2pkh_signed_payments" },

    // local submissions
    "p2pkh.getLocalSubmissionRow": { kind: "read", sql: "SELECT submission_id, resource_id, txid, local_state, chain_resolution, revision, record_json, network FROM p2pkh_local_submissions WHERE submission_id = ?" },
    "p2pkh.upsertLocalSubmission": { kind: "write", sql: "INSERT INTO p2pkh_local_submissions(submission_id, resource_id, txid, local_state, chain_resolution, revision, record_json, network) VALUES(?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(submission_id) DO UPDATE SET resource_id = excluded.resource_id, txid = excluded.txid, local_state = excluded.local_state, chain_resolution = excluded.chain_resolution, revision = excluded.revision, record_json = excluded.record_json, network = excluded.network" },
    "p2pkh.deleteLocalSubmission": { kind: "write", sql: "DELETE FROM p2pkh_local_submissions WHERE submission_id = ?" },
    "p2pkh.listLocalJoined": { kind: "read", sql: "SELECT l.submission_id, l.resource_id, l.txid, l.local_state, l.chain_resolution, l.revision, l.record_json, l.network, r.raw_hex AS raw_hex_or_null FROM p2pkh_local_submissions l LEFT JOIN p2pkh_raw_txs r ON r.network = l.network AND r.txid = l.txid ORDER BY l.submission_id" },
    "p2pkh.listLocalJoinedByResource": { kind: "read", sql: "SELECT l.submission_id, l.resource_id, l.txid, l.local_state, l.chain_resolution, l.revision, l.record_json, l.network, r.raw_hex AS raw_hex_or_null FROM p2pkh_local_submissions l LEFT JOIN p2pkh_raw_txs r ON r.network = l.network AND r.txid = l.txid WHERE l.resource_id = ? ORDER BY l.submission_id" },
    "p2pkh.listLocalPage": { kind: "read", sql: "SELECT l.submission_id, l.resource_id, l.txid, l.local_state, l.chain_resolution, l.revision, l.record_json, l.network, r.raw_hex AS raw_hex_or_null FROM p2pkh_local_submissions l LEFT JOIN p2pkh_raw_txs r ON r.network = l.network AND r.txid = l.txid WHERE l.resource_id = ? AND l.submission_id > ? AND l.chain_resolution <> 'chain-confirmed' ORDER BY l.submission_id LIMIT ?" },
    "p2pkh.listLocalPageResolved": { kind: "read", sql: "SELECT l.submission_id, l.resource_id, l.txid, l.local_state, l.chain_resolution, l.revision, l.record_json, l.network, r.raw_hex AS raw_hex_or_null FROM p2pkh_local_submissions l LEFT JOIN p2pkh_raw_txs r ON r.network = l.network AND r.txid = l.txid WHERE l.resource_id = ? AND l.submission_id > ? ORDER BY l.submission_id LIMIT ?" },
    "p2pkh.listLocalPageByTxid": { kind: "read", sql: "SELECT l.submission_id, l.resource_id, l.txid, l.local_state, l.chain_resolution, l.revision, l.record_json, l.network, r.raw_hex AS raw_hex_or_null FROM p2pkh_local_submissions l LEFT JOIN p2pkh_raw_txs r ON r.network = l.network AND r.txid = l.txid WHERE l.resource_id = ? AND l.submission_id > ? AND l.chain_resolution <> 'chain-confirmed' AND l.txid = ? ORDER BY l.submission_id LIMIT ?" },
    "p2pkh.listLocalPageResolvedByTxid": { kind: "read", sql: "SELECT l.submission_id, l.resource_id, l.txid, l.local_state, l.chain_resolution, l.revision, l.record_json, l.network, r.raw_hex AS raw_hex_or_null FROM p2pkh_local_submissions l LEFT JOIN p2pkh_raw_txs r ON r.network = l.network AND r.txid = l.txid WHERE l.resource_id = ? AND l.submission_id > ? AND l.txid = ? ORDER BY l.submission_id LIMIT ?" },
    "p2pkh.listLocalRowsByState": { kind: "read", sql: "SELECT submission_id, resource_id, txid, local_state, chain_resolution, revision, record_json, network FROM p2pkh_local_submissions WHERE network = ? AND local_state = ? ORDER BY submission_id" },
    "p2pkh.listLocalTxids": { kind: "read", sql: "SELECT network, txid FROM p2pkh_local_submissions" },

    // protocol submissions
    "p2pkh.getProtocolRow": { kind: "read", sql: "SELECT id, resource_id, status, canonical_txid, revision, record_json, network FROM p2pkh_protocol_submissions WHERE id = ?" },
    "p2pkh.upsertProtocolSubmission": { kind: "write", sql: "INSERT INTO p2pkh_protocol_submissions(id, resource_id, status, canonical_txid, revision, record_json, network) VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET resource_id = excluded.resource_id, status = excluded.status, canonical_txid = excluded.canonical_txid, revision = excluded.revision, record_json = excluded.record_json, network = excluded.network" },
    "p2pkh.deleteProtocolSubmission": { kind: "write", sql: "DELETE FROM p2pkh_protocol_submissions WHERE id = ?" },
    "p2pkh.listProtocolAll": { kind: "read", sql: "SELECT id, resource_id, status, canonical_txid, revision, record_json, network FROM p2pkh_protocol_submissions ORDER BY id" },
    "p2pkh.listProtocolByResource": { kind: "read", sql: "SELECT id, resource_id, status, canonical_txid, revision, record_json, network FROM p2pkh_protocol_submissions WHERE resource_id = ? ORDER BY id" },

    // local claims
    "p2pkh.getClaim": { kind: "read", sql: "SELECT claim_id, submission_id, resource_id, state, record_json, network FROM p2pkh_local_claims WHERE claim_id = ?" },
    "p2pkh.upsertClaim": { kind: "write", sql: "INSERT INTO p2pkh_local_claims(claim_id, submission_id, resource_id, state, record_json, network) VALUES(?, ?, ?, ?, ?, ?) ON CONFLICT(claim_id) DO UPDATE SET submission_id = excluded.submission_id, resource_id = excluded.resource_id, state = excluded.state, record_json = excluded.record_json, network = excluded.network" },
    "p2pkh.deleteClaim": { kind: "write", sql: "DELETE FROM p2pkh_local_claims WHERE claim_id = ?" },
    "p2pkh.listClaimsAll": { kind: "read", sql: "SELECT record_json FROM p2pkh_local_claims ORDER BY claim_id" },
    "p2pkh.listClaimsByResource": { kind: "read", sql: "SELECT record_json FROM p2pkh_local_claims WHERE resource_id = ? ORDER BY claim_id" },
    "p2pkh.listClaimsByState": { kind: "read", sql: "SELECT record_json FROM p2pkh_local_claims WHERE network = ? AND state = ? ORDER BY claim_id" },
    "p2pkh.listClaimRowsBySubmission": { kind: "read", sql: "SELECT claim_id, submission_id, resource_id, state, record_json, network FROM p2pkh_local_claims WHERE submission_id = ? ORDER BY claim_id" },
    "p2pkh.listClaimRowsPage": { kind: "read", sql: "SELECT claim_id, submission_id, resource_id, state, record_json, network FROM p2pkh_local_claims WHERE resource_id = ? AND claim_id > ? ORDER BY claim_id LIMIT ?" },
    "p2pkh.deleteClaimsBySubmission": { kind: "write", sql: "DELETE FROM p2pkh_local_claims WHERE submission_id = ?" },
    "p2pkh.deleteClaimsByResource": { kind: "write", sql: "DELETE FROM p2pkh_local_claims WHERE resource_id = ?" },

    // clearForNetwork（单网清理；整钱包重置由装配删库，不走本域整表清理）
    "p2pkh.clearHistoryMeta": { kind: "write", sql: "DELETE FROM p2pkh_history_meta WHERE network = ?" },
    "p2pkh.clearHistoryRefs": { kind: "write", sql: "DELETE FROM p2pkh_history_refs WHERE network = ?" },
    "p2pkh.clearSyncState": { kind: "write", sql: "DELETE FROM p2pkh_sync_state WHERE network = ?" },
    "p2pkh.clearResources": { kind: "write", sql: "DELETE FROM p2pkh_resources WHERE network = ?" },
    "p2pkh.clearSignedPayments": { kind: "write", sql: "DELETE FROM p2pkh_signed_payments WHERE network = ?" },
    "p2pkh.clearRawTxs": { kind: "write", sql: "DELETE FROM p2pkh_raw_txs WHERE network = ?" },
    "p2pkh.clearResponsibilityInputs": { kind: "write", sql: "DELETE FROM p2pkh_responsibility_inputs WHERE network = ?" },
    "p2pkh.clearLocalSubmissions": { kind: "write", sql: "DELETE FROM p2pkh_local_submissions WHERE network = ?" },
    "p2pkh.clearProtocolSubmissions": { kind: "write", sql: "DELETE FROM p2pkh_protocol_submissions WHERE network = ?" },
    "p2pkh.clearLocalClaims": { kind: "write", sql: "DELETE FROM p2pkh_local_claims WHERE network = ?" },
  },
};
