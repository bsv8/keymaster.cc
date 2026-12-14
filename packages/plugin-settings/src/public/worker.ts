import { definePluginContract } from "webloom-framework";
import { SETTINGS_SERVICE_CAPABILITY, STORAGE_FILE_CLIENTS_CAPABILITY, VAULT_WALLET_STATE_CAPABILITY } from "@keymaster/contracts";
import { SETTINGS_STORAGE_DECLARATIONS } from "./settingsStorageDeclarations.js";

export default definePluginContract({
  id: "settings",
  unitId: "settings.coordinator-worker",
  runtime: "shared-worker",
  scopeKind: "storage",
  provides: [SETTINGS_SERVICE_CAPABILITY],
  storages: [SETTINGS_STORAGE_DECLARATIONS.files],
  dependencies: [
    { capability: VAULT_WALLET_STATE_CAPABILITY, sourceRuntime: "shared-worker", reason: "按当前解锁身份网络查询设置缺省值" },
    { capability: STORAGE_FILE_CLIENTS_CAPABILITY, sourceRuntime: "shared-worker", reason: "Settings 普通覆盖集中存储" },
  ],
});
