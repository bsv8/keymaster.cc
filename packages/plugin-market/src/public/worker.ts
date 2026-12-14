import { definePluginContract } from "webloom-framework";
import { VAULT_WALLET_STATE_CAPABILITY, CONNECT_APP_SOURCE_BATCH_CAPABILITY, SETTINGS_SERVICE_CAPABILITY, STORAGE_FILE_CLIENTS_CAPABILITY } from "@keymaster/contracts";
import { MARKET_STORAGE_DECLARATIONS } from "./marketStorageDeclarations.js";

export default definePluginContract({
  id: "apps",
  unitId: "apps.coordinator-worker",
  runtime: "shared-worker",
  scopeKind: "storage",
  provides: [],
  storages: [MARKET_STORAGE_DECLARATIONS.files],
  dependencies: [
    { capability: SETTINGS_SERVICE_CAPABILITY, sourceRuntime: "shared-worker", reason: "钱包用户偏好" },
    { capability: VAULT_WALLET_STATE_CAPABILITY, sourceRuntime: "shared-worker", reason: "按当前解锁身份读取市场目录缺省值" },
    { capability: STORAGE_FILE_CLIENTS_CAPABILITY, sourceRuntime: "shared-worker", reason: "Market 自有存储" },
    { capability: CONNECT_APP_SOURCE_BATCH_CAPABILITY, sourceRuntime: "shared-worker", optional: true, reason: "提交已验证发布与来源失效；缺席时只记录同步失败，不阻止 Market 加载" },
  ],
});
