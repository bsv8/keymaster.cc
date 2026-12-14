import { definePluginContract } from "webloom-framework";
import { CONNECT_CHANNEL } from "./api.js";
import {
  SAT_SUBSCRIPTION_SERVICE_CAPABILITY,
  SETTINGS_SERVICE_CAPABILITY,
  VAULT_WALLET_STATE_CAPABILITY,
} from "@keymaster/contracts";

export default definePluginContract({
  id: "sat-subscription",
  unitId: "sat-subscription.coordinator-worker",
  runtime: "shared-worker",
  scopeKind: "owner-session",
  provides: [SAT_SUBSCRIPTION_SERVICE_CAPABILITY, CONNECT_CHANNEL],
  dependencies: [
    { capability: SETTINGS_SERVICE_CAPABILITY, sourceRuntime: "shared-worker", reason: "供应商配置与收发选择" },
    { capability: VAULT_WALLET_STATE_CAPABILITY, sourceRuntime: "shared-worker", reason: "供应商会话所属身份" },
  ],
});
