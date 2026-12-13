import { definePluginContract } from "webloom-framework";
import {
  CHAIN_HEIGHT_READER_CAPABILITY,
  VAULT_WALLET_STATE_CAPABILITY,
  WOC_CAPABILITY,
  WOC_WORKER_BROADCAST_CAPABILITY,
} from "@keymaster/contracts";

export default definePluginContract({
  id: "woc",
  unitId: "woc.coordinator-worker",
  runtime: "shared-worker",
  scopeKind: "owner-session",
  provides: [CHAIN_HEIGHT_READER_CAPABILITY, WOC_CAPABILITY, WOC_WORKER_BROADCAST_CAPABILITY],
  dependencies: [
    { capability: VAULT_WALLET_STATE_CAPABILITY, sourceRuntime: "shared-worker", reason: "链高度任务绑定当前钱包网络身份" },
  ],
});
