import { BITFS_FUNDING } from "./funding.js";
import { definePluginContract } from "webloom-framework";
import {
  CENTRAL_STORAGE_DECLARATIONS,
  P2PKH_WORKER_TRANSFER_CAPABILITY,
  STORAGE_FILE_CLIENTS_CAPABILITY,
  VAULT_WALLET_STATE_CAPABILITY,
  VAULT_WORKER_CRYPTO_CAPABILITY,
  WOC_CAPABILITY,
  WOC_WORKER_BROADCAST_CAPABILITY,
} from "@keymaster/contracts";

export default definePluginContract({
  id: "p2pkh",
  unitId: "p2pkh.coordinator-worker",
  runtime: "shared-worker",
  provides: [P2PKH_WORKER_TRANSFER_CAPABILITY, BITFS_FUNDING],
  scopeKind: "owner-session",
  dependencies: [
    { capability: STORAGE_FILE_CLIENTS_CAPABILITY, reason: "使用本 Worker 单元声明的 Storage purpose" },
    { capability: WOC_CAPABILITY, reason: "同步链上交易与 UTXO" },
    { capability: VAULT_WORKER_CRYPTO_CAPABILITY, reason: "当前 Worker 身份的受控签名视图" },
    { capability: WOC_WORKER_BROADCAST_CAPABILITY, reason: "Worker 广播 Provider；查询能力不含派发方法" },
    { capability: VAULT_WALLET_STATE_CAPABILITY, reason: "读取本 Worker 当前 Vault 身份" },
  ],
  storage: CENTRAL_STORAGE_DECLARATIONS.p2pkhFiles,
});
