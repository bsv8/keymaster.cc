import { apiDependency, definePluginContract } from "webloom-framework";
import { CONNECT_CHANNEL } from "@keymaster/plugin-sat-subscription/public/api";
import {
  CHAIN_HEIGHT_READER_CAPABILITY,
  BITFS_CONNECT_SERVICE_CAPABILITY,
  CONNECT_APP_SOURCE_BATCH_CAPABILITY,
  MSFILE_CONNECT_FILES_CAPABILITY,
  MSFILE_SERVICE_CAPABILITY,
  P2PKH_WORKER_TRANSFER_CAPABILITY,
  SETTINGS_SERVICE_CAPABILITY, STORAGE_FILE_CLIENTS_CAPABILITY,
  VAULT_WALLET_STATE_CAPABILITY,
  VAULT_WORKER_CRYPTO_CAPABILITY,
  WOC_CAPABILITY,
  WOC_WORKER_BROADCAST_CAPABILITY,
} from "@keymaster/contracts";
import { CONNECT_STORAGE_DECLARATIONS } from "./protocolStorageDeclarations.js";

export default definePluginContract({
  id: "protocol",
  unitId: "protocol.coordinator-worker",
  runtime: "shared-worker",
  scopeKind: "storage",
  connect: { providerMethods: [
    "domain.profiles",
    "domain.get_public_key",
    "chain.get_height",
    "chain.list_script_history",
    "chain.get_transaction",
    "chain.get_transactions",
    "chain.list_script_unspent",
    "chain.broadcast",
    "application.key",
    "application.sign_message",
    "application.sign_payment",
  ] },
  provides: [CONNECT_APP_SOURCE_BATCH_CAPABILITY],
  storages: [CONNECT_STORAGE_DECLARATIONS.files],
  dependencies: [
    { capability: SETTINGS_SERVICE_CAPABILITY, sourceRuntime: "shared-worker", reason: "钱包用户偏好" },
    { capability: STORAGE_FILE_CLIENTS_CAPABILITY, sourceRuntime: "shared-worker", reason: "Connect 唯一业务仓储" },
    { capability: VAULT_WALLET_STATE_CAPABILITY, sourceRuntime: "shared-worker", reason: "Worker 钱包身份与运行世代" },
    { capability: P2PKH_WORKER_TRANSFER_CAPABILITY, sourceRuntime: "shared-worker", optional: true, reason: "通过已绑定的 Worker 转账能力执行付款" },
    { capability: VAULT_WORKER_CRYPTO_CAPABILITY, sourceRuntime: "shared-worker", reason: "Vault 独占的受控密码学句柄" },
    { capability: CHAIN_HEIGHT_READER_CAPABILITY, sourceRuntime: "shared-worker", optional: true, reason: "订阅当前 WOC 实例的同步高度并响应链高度查询" },
    { capability: WOC_CAPABILITY, sourceRuntime: "shared-worker", optional: true, reason: "Connect chain queries" },
    { capability: WOC_WORKER_BROADCAST_CAPABILITY, sourceRuntime: "shared-worker", optional: true, reason: "Connect chain broadcasts" },
    { capability: MSFILE_SERVICE_CAPABILITY, sourceRuntime: "shared-worker", optional: true, reason: "MSFile 来源读取" },
    { capability: MSFILE_CONNECT_FILES_CAPABILITY, sourceRuntime: "shared-worker", optional: true, reason: "文件导入与已存文件读取" },
    { ...apiDependency(CONNECT_CHANNEL, "publish", "subscriptionSet", "release", "subscribe"), sourceRuntime: "shared-worker", optional: true, reason: "解锁后使用 Connect 会话收发公开频道消息" },
    { capability: BITFS_CONNECT_SERVICE_CAPABILITY, sourceRuntime: "shared-worker", optional: true, reason: "文件采购和 StreamSeed 交易" },
  ],
});
