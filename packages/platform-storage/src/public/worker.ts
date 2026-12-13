import { definePluginContract } from "webloom-framework";
import { COORDINATOR_OWNER_STORAGE_RPC_CAPABILITY, STORAGE_FILE_CLIENTS_CAPABILITY } from "@keymaster/contracts";

export default definePluginContract({
  id: "storage",
  unitId: "storage.coordinator-worker",
  runtime: "shared-worker" as const,
  scopeKind: "storage" as const,
  provides: [
    COORDINATOR_OWNER_STORAGE_RPC_CAPABILITY,
    STORAGE_FILE_CLIENTS_CAPABILITY,
  ],
  dependencies: [],
});
