import { BITFS_FUNDING } from "@keymaster/plugin-p2pkh/public/funding";
import { BITFS_FILE_SETTINGS } from "../../msfile/public/bitfs.js";
import { apiDependency, definePluginContract } from "webloom-framework";
import {
  BITFS_CONNECT_SERVICE_CAPABILITY,
  CENTRAL_STORAGE_DECLARATIONS,
  CHAIN_HEIGHT_READER_CAPABILITY,
  MSFILE_CONNECT_FILES_CAPABILITY,
  SAT_SUBSCRIPTION_SERVICE_CAPABILITY,
  STORAGE_FILE_CLIENTS_CAPABILITY,
  VAULT_WALLET_STATE_CAPABILITY,
  WOC_CAPABILITY,
  WOC_WORKER_BROADCAST_CAPABILITY,
} from "@keymaster/contracts";

export default definePluginContract({
  id: "bitfs",
  unitId: "bitfs.coordinator-worker",
  runtime: "shared-worker",
  scopeKind: "owner-session",
  provides: [BITFS_CONNECT_SERVICE_CAPABILITY],
  storages: [CENTRAL_STORAGE_DECLARATIONS.bitfsFiles, CENTRAL_STORAGE_DECLARATIONS.bitfsJournalFiles],
  dependencies: [
    { ...apiDependency(BITFS_FUNDING, "presign", "releasePrepared", "releasePreparedSubmission", "planFunding", "releaseFundingPlan", "submitWalletExact", "observeBusinessReceipt"), sourceRuntime: "shared-worker", optional: true, reason: "按需使用当前钱包的资金计划、预签、派发和回执" },
    { ...apiDependency(BITFS_FILE_SETTINGS, "getBuyerSettings", "sellerReady", "startSeller"), sourceRuntime: "shared-worker", reason: "读取买方偏好，按当前身份启动和观察卖方" },
    { capability: STORAGE_FILE_CLIENTS_CAPABILITY, sourceRuntime: "shared-worker", reason: "交易暂存与协议证据" },
    { capability: VAULT_WALLET_STATE_CAPABILITY, sourceRuntime: "shared-worker", reason: "交易身份" },
    { capability: MSFILE_CONNECT_FILES_CAPABILITY, sourceRuntime: "shared-worker", reason: "观察正式文件入库" },
    { capability: SAT_SUBSCRIPTION_SERVICE_CAPABILITY, sourceRuntime: "shared-worker", optional: true, reason: "文件需求发现与信令" },
    { capability: CHAIN_HEIGHT_READER_CAPABILITY, sourceRuntime: "shared-worker", optional: true, reason: "读取当前钱包网络同步的区块高度" },
    { capability: WOC_CAPABILITY, sourceRuntime: "shared-worker", optional: true, reason: "查询链上交易" },
    { capability: WOC_WORKER_BROADCAST_CAPABILITY, sourceRuntime: "shared-worker", optional: true, reason: "派发已签名交易" },
  ],
});
