import { resourcePorts } from "./resources.js";
import { views } from "./views.js";
import { definePluginContract } from "webloom-framework";
import {
  APPLICATION_AI_TOOLS_CAPABILITY,
  BUSINESS_REGISTRY_CAPABILITY,
  CONNECT_APP_DIRECTORY_CAPABILITY,
  I18N_SERVICE_CAPABILITY,
  MSFILE_SERVICE_CAPABILITY,
  OWNED_RESOURCE_ACCESS_CAPABILITY,
  PAGE_MESSAGE_CAPABILITY,
  PAGE_UI_REGISTRY_CAPABILITY,
  PAGE_UI_RENDERER_CAPABILITY,
  RESOURCE_REGISTRY_CAPABILITY,
  VAULT_WALLET_STATE_CAPABILITY,
} from "@keymaster/contracts";

export default definePluginContract({
  id: "protocol",
  unitId: "protocol.window",
  runtime: "window-main",
  connect: { providerMethods: [
    "connect.login",
    "connect.logout",
    "connect.launch",
  ] },
  scopeKind: "storage",
  resources: Object.values(resourcePorts),
  views: Object.values(views),
  provides: [APPLICATION_AI_TOOLS_CAPABILITY, CONNECT_APP_DIRECTORY_CAPABILITY],
  dependencies: [
    { capability: PAGE_UI_REGISTRY_CAPABILITY, reason: "注册 Connect 与应用连接中心" },
    { capability: PAGE_MESSAGE_CAPABILITY, reason: "全局消息弹窗" },
    { capability: PAGE_UI_RENDERER_CAPABILITY, reason: "钱包内的跨源应用工作区" },
    { capability: BUSINESS_REGISTRY_CAPABILITY, reason: "应用连接管理入口" },
    { capability: OWNED_RESOURCE_ACCESS_CAPABILITY, reason: "Connect 自有资源" },
    { capability: I18N_SERVICE_CAPABILITY, sourceRuntime: "window-main", reason: "本单元的 setup 或 UI 使用" },
    { capability: VAULT_WALLET_STATE_CAPABILITY, reason: "连接需要 owner key 状态" },
    { capability: RESOURCE_REGISTRY_CAPABILITY, reason: "注册 connect 资源" },
    { capability: MSFILE_SERVICE_CAPABILITY, optional: true, reason: "可选 MSFile 方法" },
  ],
});
