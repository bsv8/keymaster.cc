// BitFS 插件数据库定义（细则 §一.1、§三 MSFile 与 BitFS）。
// 与 msfile 库分开：会话/证据、资金账本、交易外发、采购任务与下载计划、
// 调度快照、协议日志、暂存内容、StreamSeed 状态同属 bitfs 库。
// 新库从版本零建全结构；后续升级逐版执行，禁止删库修复。
import type { PluginDatabaseDefinition } from "@keymaster/contracts";

export const BITFS_SESSIONS_STORE = "sessions";
export const BITFS_EVIDENCE_STORE = "evidence";
export const BITFS_FUNDING_ACCOUNTS_STORE = "funding_accounts";
export const BITFS_FUNDING_POOLS_STORE = "funding_pools";
export const BITFS_FUNDING_TRANSACTIONS_STORE = "funding_transactions";
export const BITFS_TX_OUTBOX_STORE = "tx_outbox";
export const BITFS_TX_RAW_STORE = "tx_raw";
export const BITFS_PURCHASE_TASKS_STORE = "purchase_tasks";
export const BITFS_PURCHASE_DESTINATIONS_STORE = "purchase_destinations";
export const BITFS_DOWNLOAD_PLANS_STORE = "download_plans";
export const BITFS_PLAN_POOLS_STORE = "plan_pools";
export const BITFS_PLAN_BLOCKS_STORE = "plan_blocks";
export const BITFS_SCHEDULER_TASKS_STORE = "scheduler_tasks";
export const BITFS_SCHEDULER_OUTBOX_STORE = "scheduler_outbox";
export const BITFS_JOURNAL_RECORDS_STORE = "journal_records";
export const BITFS_JOURNAL_CHECKPOINTS_STORE = "journal_checkpoints";
export const BITFS_JOURNAL_OUTBOX_STORE = "journal_outbox";
export const BITFS_STAGING_SEEDS_STORE = "staging_seeds";
export const BITFS_STAGING_BLOCKS_STORE = "staging_blocks";
export const BITFS_RECOVERY_CONTENT_STORE = "recovery_content";
export const BITFS_ARBITRATION_RECORDS_STORE = "arbitration_records";
export const BITFS_DELETED_HISTORY_STORE = "deleted_history";
export const BITFS_DOWNLOAD_INTENTS_STORE = "download_intents";
export const BITFS_DOWNLOAD_DELETIONS_STORE = "download_deletions";
export const STREAM_PROGRAMS_STORE = "stream_programs";
export const STREAM_NODES_STORE = "stream_nodes";
export const STREAM_CONFLICTS_STORE = "stream_conflicts";
export const STREAM_FOLLOWS_STORE = "stream_follows";
export const STREAM_STREAMS_STORE = "stream_streams";
export const STREAM_NOTIFICATIONS_STORE = "stream_notifications";
export const STREAM_OUTBOX_STORE = "stream_outbox";
export const STREAM_INBOX_STORE = "stream_inbox";
export const STREAM_PROGRAM_QUOTES_STORE = "stream_program_quotes";

function create(db: IDBDatabase, name: string, keyPath: string | string[], indexes: ReadonlyArray<readonly [string, string | string[], IDBIndexParameters?]> = []): void {
  if (db.objectStoreNames.contains(name)) return;
  const store = db.createObjectStore(name, { keyPath });
  for (const [indexName, keyPathOfIndex, options] of indexes) store.createIndex(indexName, keyPathOfIndex, options);
}

export const bitfsDatabaseDefinition: PluginDatabaseDefinition = {
  pluginId: "bitfs",
  version: 1,
  upgrade(db) {
    create(db, BITFS_SESSIONS_STORE, "sessionId", [
      ["byRolePhase", ["role", "phase", "updatedAtMs", "sessionId"]],
      ["bySeed", ["seedHashHex", "sessionId"]],
      ["byPhase", ["phase", "updatedAtMs", "sessionId"]],
    ]);
    create(db, BITFS_EVIDENCE_STORE, ["sessionId", "name"]);
    create(db, BITFS_FUNDING_ACCOUNTS_STORE, ["network", "seedHashHex"]);
    create(db, BITFS_FUNDING_POOLS_STORE, "poolId", [
      ["byAccount", ["network", "seedHashHex", "poolId"]],
    ]);
    create(db, BITFS_FUNDING_TRANSACTIONS_STORE, "txid", [
      ["byAccount", ["network", "seedHashHex", "txid"]],
      ["byState", ["state", "txid"]],
    ]);
    create(db, BITFS_TX_OUTBOX_STORE, "txid", [
      ["byState", ["state", "updatedAtMs", "txid"]],
    ]);
    create(db, BITFS_TX_RAW_STORE, "txid");
    create(db, BITFS_PURCHASE_TASKS_STORE, "taskId", [
      ["bySeedState", ["seedHashHex", "state", "taskId"]],
    ]);
    create(db, BITFS_PURCHASE_DESTINATIONS_STORE, ["seedHashHex", "demandKey"]);
    create(db, BITFS_DOWNLOAD_PLANS_STORE, "taskKey");
    create(db, BITFS_PLAN_POOLS_STORE, ["taskKey", "sessionId"]);
    create(db, BITFS_PLAN_BLOCKS_STORE, ["taskKey", "blockHashHex"]);
    create(db, BITFS_SCHEDULER_TASKS_STORE, "taskId", [
      ["bySeedState", ["seedHashHex", "state", "taskId"]],
    ]);
    create(db, BITFS_SCHEDULER_OUTBOX_STORE, ["taskId", "commandId"]);
    create(db, BITFS_JOURNAL_RECORDS_STORE, "idHex");
    create(db, BITFS_JOURNAL_CHECKPOINTS_STORE, "idHex");
    create(db, BITFS_JOURNAL_OUTBOX_STORE, "idHex");
    create(db, BITFS_STAGING_SEEDS_STORE, "seedHashHex");
    create(db, BITFS_STAGING_BLOCKS_STORE, ["seedHashHex", "blockHashHex"]);
    create(db, BITFS_RECOVERY_CONTENT_STORE, ["sessionId", "contentKey"]);
    create(db, BITFS_ARBITRATION_RECORDS_STORE, "id");
    create(db, BITFS_DELETED_HISTORY_STORE, "seedHashHex");
    create(db, BITFS_DOWNLOAD_INTENTS_STORE, "seedHashHex");
    create(db, BITFS_DOWNLOAD_DELETIONS_STORE, "seedHashHex");
    create(db, STREAM_PROGRAMS_STORE, "streamId");
    create(db, STREAM_NODES_STORE, ["streamId", "nodeId"], [
      ["bySeed", ["seedHashHex", "streamId", "nodeId"]],
    ]);
    create(db, STREAM_CONFLICTS_STORE, ["streamId", "nodeId", "seedHashHex"]);
    create(db, STREAM_FOLLOWS_STORE, ["streamId", "follower"]);
    create(db, STREAM_STREAMS_STORE, "streamId");
    create(db, STREAM_NOTIFICATIONS_STORE, "seedHashHex");
    create(db, STREAM_OUTBOX_STORE, "hash");
    create(db, STREAM_INBOX_STORE, "requestId");
    create(db, STREAM_PROGRAM_QUOTES_STORE, ["streamId", "sellerPublicKeyHex", "quoteDigestHex"]);
  },
};
