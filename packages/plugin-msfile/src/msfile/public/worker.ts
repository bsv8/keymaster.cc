import { BITFS_FILE_SETTINGS } from "./bitfs.js";
import { definePluginContract } from "webloom-framework";
import {
  CENTRAL_STORAGE_DECLARATIONS,
  MSFILE_CONNECT_FILES_CAPABILITY,
  MSFILE_SERVICE_CAPABILITY,
  SETTINGS_SERVICE_CAPABILITY,
  STORAGE_FILE_CLIENTS_CAPABILITY,
  VAULT_WALLET_STATE_CAPABILITY,
} from "@keymaster/contracts";

export default definePluginContract({
  id: "msfile",
  unitId: "msfile.coordinator-worker",
  runtime: "shared-worker",
  scopeKind: "owner-session",
  // 文件设置与协议证据归 MSFile；App 管理设置使用既有平台 purpose。
  storages: [
    CENTRAL_STORAGE_DECLARATIONS.msfilesFiles,
    CENTRAL_STORAGE_DECLARATIONS.appSettingsFiles,
  ],
  provides: [BITFS_FILE_SETTINGS, MSFILE_SERVICE_CAPABILITY, MSFILE_CONNECT_FILES_CAPABILITY],
  dependencies: [
    { capability: STORAGE_FILE_CLIENTS_CAPABILITY, sourceRuntime: "shared-worker", reason: "文件设置、协议证据与 App 管理设置的受限句柄" },
    { capability: VAULT_WALLET_STATE_CAPABILITY, sourceRuntime: "shared-worker", reason: "文件服务所属钱包身份" },
    { capability: SETTINGS_SERVICE_CAPABILITY, sourceRuntime: "shared-worker", reason: "MSFile 价格限制经 Settings 统一读写" },
  ],
});
