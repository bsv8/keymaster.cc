import { definePluginContract } from "webloom-framework";
import { VAULT_WALLET_STATE_CAPABILITY, CONNECT_APP_SOURCE_BATCH_CAPABILITY } from "@keymaster/contracts";

export default definePluginContract({
  id: "apps",
  unitId: "apps.coordinator-worker",
  runtime: "shared-worker",
  scopeKind: "storage",
  provides: [],
  dependencies: [
    { capability: VAULT_WALLET_STATE_CAPABILITY, sourceRuntime: "shared-worker", reason: "按当前解锁身份读取市场目录缺省值" },
    { capability: CONNECT_APP_SOURCE_BATCH_CAPABILITY, sourceRuntime: "shared-worker", optional: true, reason: "提交已验证发布与来源失效；缺席时只记录同步失败，不阻止 Market 加载" },
  ],
});
