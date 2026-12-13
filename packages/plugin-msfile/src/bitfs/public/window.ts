import { resourcePorts } from "./resources.js";
import { views } from "./views.js";
import { definePluginContract } from "webloom-framework";
import {
  BITFS_COORDINATOR_CLIENT_BINDING_CAPABILITY,
  BITFS_WINDOW_CAPABILITY,
  BREADCRUMB_REGISTRY_CAPABILITY,
  BUSINESS_REGISTRY_CAPABILITY,
  CENTRAL_STORAGE_DECLARATIONS,
  I18N_SERVICE_CAPABILITY,
  MSFILE_SERVICE_CAPABILITY,
  OWNED_RESOURCE_ACCESS_CAPABILITY,
  P2PKH_PROTOCOL_SPEND_CAPABILITY,
  PAGE_UI_REGISTRY_CAPABILITY,
  RESOURCE_REGISTRY_CAPABILITY,
  STORAGE_FILE_CLIENTS_CAPABILITY,
  VAULT_WALLET_STATE_CAPABILITY,
} from "@keymaster/contracts";
import { MSFILE_CONTENT_CAPABILITY } from "../../msfile/public/msfileContent.js";
import { BITFS_MANAGEMENT_CAPABILITY } from "./managementService.js";

export default definePluginContract({
  id: "bitfs",
  unitId: "bitfs.window",
  runtime: "window-main",
  connect: { providerMethods: [
    "bitfs.seller.status",
    "bitfs.purchase",
    "bitfs.purchase.open",
    "bitfs.purchase.status",
    "bitfs.purchase.price",
    "bitfs.purchase.range",
    "bitfs.streamseed.follow",
    "bitfs.streamseed.read",
  ] },
  scopeKind: "owner-session",
  resources: Object.values(resourcePorts),
  views: Object.values(views),
  provides: [BITFS_WINDOW_CAPABILITY, BITFS_MANAGEMENT_CAPABILITY],
  storages: [CENTRAL_STORAGE_DECLARATIONS.bitfsFiles, CENTRAL_STORAGE_DECLARATIONS.bitfsJournalFiles],
  dependencies: [
    { capability: BITFS_COORDINATOR_CLIENT_BINDING_CAPABILITY, sourceRuntime: "window-main", reason: "买方与 Worker 通信" },
    { capability: STORAGE_FILE_CLIENTS_CAPABILITY, sourceRuntime: "window-main", reason: "采购暂存和协议证据" },
    { capability: MSFILE_CONTENT_CAPABILITY, sourceRuntime: "window-main", reason: "读取本地文件及提交验收内容" },
    { capability: MSFILE_SERVICE_CAPABILITY, sourceRuntime: "window-main", reason: "预览已入库内容" },
    { capability: P2PKH_PROTOCOL_SPEND_CAPABILITY, optional: true, reason: "采购出资" },
    { capability: I18N_SERVICE_CAPABILITY, reason: "交易页面翻译" },
    { capability: VAULT_WALLET_STATE_CAPABILITY, reason: "跟踪钱包作用域" },
    { capability: BREADCRUMB_REGISTRY_CAPABILITY, reason: "设置页导航" },
    { capability: BUSINESS_REGISTRY_CAPABILITY, reason: "交易入口" },
    { capability: PAGE_UI_REGISTRY_CAPABILITY, reason: "交易页面" },
    { capability: OWNED_RESOURCE_ACCESS_CAPABILITY, reason: "交易页面读取本实例资源" },
    { capability: RESOURCE_REGISTRY_CAPABILITY, reason: "登记交易和会话资源" },
  ],
});
