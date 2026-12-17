import { definePluginContract } from "webloom-framework";
import {
  COORDINATOR_CRYPTO_RPC_CAPABILITY,
  VAULT_WALLET_STATE_CAPABILITY,
  VAULT_WORKER_CRYPTO_CAPABILITY,
  VAULT_WORKER_WALLET_CONTROL_CAPABILITY,
} from "@keymaster/contracts";

export default definePluginContract({
  id: "vault",
  unitId: "vault.coordinator-worker",
  runtime: "shared-worker",
  scopeKind: "root",
  provides: [
    COORDINATOR_CRYPTO_RPC_CAPABILITY,
    VAULT_WALLET_STATE_CAPABILITY,
    VAULT_WORKER_CRYPTO_CAPABILITY,
    VAULT_WORKER_WALLET_CONTROL_CAPABILITY,
  ],
  dependencies: [],
});
