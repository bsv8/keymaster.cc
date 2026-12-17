// Vault 插件数据库定义（细则 §三 vault 行）：签名请求记录。
// 只保存经钱包核心挑选的元数据，不保存原始签名材料（报文、摘要字节、签名值）。
import type { PluginDatabaseDefinition } from "@keymaster/contracts";

export const VAULT_SIGNATURE_RECORDS_STORE = "signature_records";
export const VAULT_SIGNATURE_RECORD_LIMIT = 500;

export const vaultDatabaseDefinition: PluginDatabaseDefinition = {
  pluginId: "vault",
  version: 1,
  upgrade(db) {
    if (!db.objectStoreNames.contains(VAULT_SIGNATURE_RECORDS_STORE)) {
      const store = db.createObjectStore(VAULT_SIGNATURE_RECORDS_STORE, { keyPath: "requestId" });
      store.createIndex("byRequested", ["requestedAtMs", "requestId"]);
      store.createIndex("byAuthorization", ["authorizationKind", "requestedAtMs", "requestId"]);
      store.createIndex("byOutcome", ["outcome", "requestedAtMs", "requestId"]);
    }
  },
};
