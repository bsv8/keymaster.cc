import { resourcePorts } from "./resources.js";
import { views } from "./views.js";
import { definePluginContract } from "webloom-framework";
import {
  BREADCRUMB_REGISTRY_CAPABILITY,
  BUSINESS_REGISTRY_CAPABILITY,
  CENTRAL_STORAGE_DECLARATIONS,
  I18N_SERVICE_CAPABILITY,
  MSFILE_COORDINATOR_CLIENT_BINDING_CAPABILITY,
  MSFILE_COORDINATOR_CONTROL_CAPABILITY,
  MSFILE_SERVICE_CAPABILITY,
  OWNED_RESOURCE_ACCESS_CAPABILITY,
  PAGE_UI_REGISTRY_CAPABILITY,
  RESOURCE_REGISTRY_CAPABILITY,
  STORAGE_FILE_CLIENTS_CAPABILITY,
  URI_ACTION_REGISTRY_CAPABILITY,
  VAULT_WALLET_STATE_CAPABILITY,
} from "@keymaster/contracts";
import { MSFILE_BUCKET_SERVICE_CAPABILITY } from "./msfileBucketService.js";
import { MSFILE_CONTENT_CAPABILITY } from "./msfileContent.js";

export default definePluginContract({
  id: "msfile",
  unitId: "msfile.window",
  runtime: "window-main",
  connect: { providerMethods: [
    "msfile.stat",
    "msfile.seed.read",
    "msfile.block.read",
    "msfile.import",
    "msfile.content.read",
  ] },
  scopeKind: "owner-session",
  resources: Object.values(resourcePorts),
  views: Object.values(views),
  provides: [
    MSFILE_SERVICE_CAPABILITY,
    MSFILE_COORDINATOR_CONTROL_CAPABILITY,
    MSFILE_BUCKET_SERVICE_CAPABILITY,
    MSFILE_CONTENT_CAPABILITY,
  ],
  // 桶存储页面直接读写 `<owner>/msfiles/` 文件根（seeds/storage/meta）；
  // 句柄由 Host 绑定，页面通过 Storage 直接读写当前钱包的 IndexedDB。
  storages: [CENTRAL_STORAGE_DECLARATIONS.msfilesFiles],
  dependencies: [
    { capability: STORAGE_FILE_CLIENTS_CAPABILITY, sourceRuntime: "window-main", reason: "声明存储客户端及用途授权" },
    { capability: MSFILE_COORDINATOR_CLIENT_BINDING_CAPABILITY, sourceRuntime: "window-main", reason: "声明本插件的受限 Coordinator 连接" },
    { capability: I18N_SERVICE_CAPABILITY, sourceRuntime: "window-main", reason: "本单元的 setup 或 UI 使用" },
    { capability: BREADCRUMB_REGISTRY_CAPABILITY, reason: "注册本地文件设置页面包屑" },
    { capability: BUSINESS_REGISTRY_CAPABILITY, reason: "注册首页文件获取投影和本地文件设置入口" },
    { capability: VAULT_WALLET_STATE_CAPABILITY, reason: "active key 变化时取消首页文件任务" },
    { capability: OWNED_RESOURCE_ACCESS_CAPABILITY, reason: "UI 读取所属实例资源" },
    { capability: RESOURCE_REGISTRY_CAPABILITY, reason: "注册 MSFile resources" },
    { capability: URI_ACTION_REGISTRY_CAPABILITY, optional: true, reason: "注册 MSFile Seed URI 内部文件 UI" },
    { capability: PAGE_UI_REGISTRY_CAPABILITY, reason: "注册 MSFile 文件入口" },
  ],
});
