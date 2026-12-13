import { resourcePorts } from "./resources.js";
import { views } from "./views.js";
import { definePluginContract } from "webloom-framework";
import {
  BACKGROUND_COORDINATOR_CLIENT_BINDING_CAPABILITY,
  BACKGROUND_COORDINATOR_CONTROL_CAPABILITY,
  BACKGROUND_REGISTRY_CAPABILITY,
  BACKGROUND_SERVICE_CAPABILITY,
  BREADCRUMB_REGISTRY_CAPABILITY,
  BUSINESS_REGISTRY_CAPABILITY,
  CHAIN_FEE_READER_CAPABILITY,
  CHAIN_HEIGHT_READER_CAPABILITY,
  I18N_SERVICE_CAPABILITY,
  OWNED_RESOURCE_ACCESS_CAPABILITY,
  PAGE_UI_REGISTRY_CAPABILITY,
  RESOURCE_REGISTRY_CAPABILITY,
  VAULT_WALLET_STATE_CAPABILITY,
} from "@keymaster/contracts";

export default definePluginContract({
  id: "background",
  unitId: "background.window",
  runtime: "window-main",
  scopeKind: "owner-session",
  resources: Object.values(resourcePorts),
  views: Object.values(views),
  provides: [
    BACKGROUND_REGISTRY_CAPABILITY,
    BACKGROUND_SERVICE_CAPABILITY,
    BACKGROUND_COORDINATOR_CONTROL_CAPABILITY,
  ],
  dependencies: [
    { capability: BACKGROUND_COORDINATOR_CLIENT_BINDING_CAPABILITY, sourceRuntime: "window-main", reason: "声明本插件的受限 Coordinator 连接" },
    { capability: VAULT_WALLET_STATE_CAPABILITY, sourceRuntime: "window-main", reason: "按当前钱包网络查询同步间隔缺省值" },
    { capability: RESOURCE_REGISTRY_CAPABILITY, sourceRuntime: "window-main", reason: "本单元的 setup 或 UI 使用" },
    { capability: I18N_SERVICE_CAPABILITY, sourceRuntime: "window-main", reason: "本单元的 setup 或 UI 使用" },
    { capability: OWNED_RESOURCE_ACCESS_CAPABILITY, reason: "读取本实例资源" },
    { capability: CHAIN_FEE_READER_CAPABILITY, optional: true, reason: "只读公共费率投影" },
    { capability: CHAIN_HEIGHT_READER_CAPABILITY, optional: true, reason: "只读链高度投影" },
    { capability: BUSINESS_REGISTRY_CAPABILITY, sourceRuntime: "window-main", reason: "注册智能调度设置入口" },
    { capability: BREADCRUMB_REGISTRY_CAPABILITY, sourceRuntime: "window-main", reason: "注册智能调度设置面包屑" },
    { capability: PAGE_UI_REGISTRY_CAPABILITY, sourceRuntime: "window-main", reason: "注册智能调度设置路由" },
  ],
});
