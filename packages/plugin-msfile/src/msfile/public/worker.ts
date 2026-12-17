import { BITFS_FILE_SETTINGS } from "./bitfs.js";
import { definePluginContract } from "webloom-framework";
import {
  MSFILE_CONNECT_FILES_CAPABILITY,
  MSFILE_SERVICE_CAPABILITY,
  SETTINGS_SERVICE_CAPABILITY,
  VAULT_WALLET_STATE_CAPABILITY,
} from "@keymaster/contracts";

export default definePluginContract({
  id: "msfile",
  unitId: "msfile.coordinator-worker",
  runtime: "shared-worker",
  scopeKind: "owner-session",
  provides: [BITFS_FILE_SETTINGS, MSFILE_SERVICE_CAPABILITY, MSFILE_CONNECT_FILES_CAPABILITY],
  dependencies: [
    { capability: VAULT_WALLET_STATE_CAPABILITY, sourceRuntime: "shared-worker", reason: "文件服务所属钱包身份" },
    { capability: SETTINGS_SERVICE_CAPABILITY, sourceRuntime: "shared-worker", reason: "MSFile 价格限制经 Settings 统一读写" },
  ],
});
