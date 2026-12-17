import { definePluginContract } from "webloom-framework";
import { SETTINGS_SERVICE_CAPABILITY, VAULT_WALLET_STATE_CAPABILITY } from "@keymaster/contracts";

export default definePluginContract({
  id: "settings",
  unitId: "settings.coordinator-worker",
  runtime: "shared-worker",
  scopeKind: "storage",
  provides: [SETTINGS_SERVICE_CAPABILITY],
  dependencies: [
    { capability: VAULT_WALLET_STATE_CAPABILITY, sourceRuntime: "shared-worker", reason: "按当前解锁身份网络查询设置缺省值" },
  ],
});
