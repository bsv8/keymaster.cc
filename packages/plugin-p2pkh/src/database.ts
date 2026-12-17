// P2PKH 插件数据库定义（细则 §一.1、§三「P2PKH 和资金责任」）。
//
// 一插件一库、两端复用同一定义：历史元数据按 txid 一行 + [resourceId, txid]
// 关联；已签付款以 paymentId 查责任，原文按 txid 单独保存，输入关系按
// [责任键, 输入序号] 保存并可按输出点反查。广播前原文、输入关系与责任记录
// 在同一事务提交；未知结果只能按相同字节查询或重发，不能重签。
import type { PluginDatabaseDefinition } from "@keymaster/contracts";

export const P2PKH_HISTORY_META_STORE = "history_meta";
export const P2PKH_HISTORY_REFS_STORE = "history_refs";
export const P2PKH_SYNC_STATE_STORE = "sync_state";
export const P2PKH_RESOURCES_STORE = "resources";
export const P2PKH_SIGNED_PAYMENTS_STORE = "signed_payments";
export const P2PKH_RAW_TXS_STORE = "raw_txs";
export const P2PKH_RESPONSIBILITY_INPUTS_STORE = "responsibility_inputs";
export const P2PKH_LOCAL_SUBMISSIONS_STORE = "local_submissions";
export const P2PKH_PROTOCOL_SUBMISSIONS_STORE = "protocol_submissions";
export const P2PKH_LOCAL_CLAIMS_STORE = "local_claims";

function createStore(
  db: IDBDatabase,
  name: string,
  keyPath: string | string[],
  indexes: ReadonlyArray<readonly [string, string | string[]]> = [],
): void {
  if (db.objectStoreNames.contains(name)) return;
  const store = db.createObjectStore(name, { keyPath });
  for (const [indexName, indexKeyPath] of indexes) {
    store.createIndex(indexName, indexKeyPath);
  }
}

export const p2pkhDatabaseDefinition: PluginDatabaseDefinition = {
  pluginId: "p2pkh",
  version: 1,
  upgrade(db) {
    createStore(db, P2PKH_HISTORY_META_STORE, "txid");
    createStore(db, P2PKH_HISTORY_REFS_STORE, ["resourceId", "txid"], [
      ["byTxid", ["txid", "resourceId"]],
    ]);
    createStore(db, P2PKH_SYNC_STATE_STORE, "resourceId");
    createStore(db, P2PKH_RESOURCES_STORE, "resourceId");
    createStore(db, P2PKH_SIGNED_PAYMENTS_STORE, "paymentId", [
      ["byStatus", ["status", "paymentId"]],
      ["byOwner", ["ownerPublicKeyHex", "paymentId"]],
    ]);
    createStore(db, P2PKH_RAW_TXS_STORE, "txid");
    createStore(db, P2PKH_RESPONSIBILITY_INPUTS_STORE, ["ownerKey", "seq"], [
      ["byOutpoint", ["prevTxid", "vout", "ownerKey"]],
    ]);
    createStore(db, P2PKH_LOCAL_SUBMISSIONS_STORE, "submissionId", [
      ["byState", ["localState", "submissionId"]],
      ["byResource", ["resourceId", "submissionId"]],
    ]);
    createStore(db, P2PKH_PROTOCOL_SUBMISSIONS_STORE, "id", [
      ["byResource", ["resourceId", "id"]],
      ["byStatus", ["status", "id"]],
    ]);
    createStore(db, P2PKH_LOCAL_CLAIMS_STORE, "claimId", [
      ["bySubmission", ["submissionId", "claimId"]],
      ["byResource", ["resourceId", "claimId"]],
      ["byState", ["state", "claimId"]],
    ]);
  },
};
