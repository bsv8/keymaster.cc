import { definePluginContract } from "webloom-framework";
import { CONNECT_CHANNEL } from "./api.js";
import {
  CENTRAL_STORAGE_DECLARATIONS,
  SAT_SUBSCRIPTION_SERVICE_CAPABILITY,
  STORAGE_FILE_CLIENTS_CAPABILITY,
  VAULT_WALLET_STATE_CAPABILITY,
} from "@keymaster/contracts";

export default definePluginContract({
  id: "sat-subscription",
  unitId: "sat-subscription.coordinator-worker",
  runtime: "shared-worker",
  scopeKind: "owner-session",
  storage: CENTRAL_STORAGE_DECLARATIONS.satSubscriptionFiles,
  provides: [SAT_SUBSCRIPTION_SERVICE_CAPABILITY, CONNECT_CHANNEL],
  dependencies: [
    { capability: STORAGE_FILE_CLIENTS_CAPABILITY, sourceRuntime: "shared-worker", reason: "供应商状态的受限文件客户端" },
    { capability: VAULT_WALLET_STATE_CAPABILITY, sourceRuntime: "shared-worker", reason: "供应商会话所属身份" },
  ],
});
