import { resourcePorts } from "./resources.js";
import { views } from "./views.js";
import { definePluginContract } from "webloom-framework";
import {
  CHAIN_FEE_POLICY_WRITER_CAPABILITY,
  CHAIN_FEE_READER_CAPABILITY,
  CHAIN_HEIGHT_READER_CAPABILITY,
  I18N_SERVICE_CAPABILITY,
  OWNED_RESOURCE_ACCESS_CAPABILITY,
  PAGE_UI_REGISTRY_CAPABILITY,
  RESOURCE_REGISTRY_CAPABILITY,
  RUNTIME_MESSAGE_BUS,
  VAULT_WALLET_STATE_CAPABILITY,
  WOC_CAPABILITY,
  WOC_COORDINATOR_CLIENT_BINDING_CAPABILITY,
  WOC_COORDINATOR_CONTROL_CAPABILITY,
} from "@keymaster/contracts";

export default definePluginContract({
  id: "woc",
  unitId: "woc.window",
  runtime: "window-main",
  scopeKind: "owner-session",
  resources: Object.values(resourcePorts),
  views: Object.values(views),
  provides: [CHAIN_FEE_READER_CAPABILITY, CHAIN_FEE_POLICY_WRITER_CAPABILITY,
  WOC_CAPABILITY,
  WOC_COORDINATOR_CONTROL_CAPABILITY,
  CHAIN_HEIGHT_READER_CAPABILITY,
  ],
  dependencies: [
    { capability: VAULT_WALLET_STATE_CAPABILITY, reason: "链查询绑定当前钱包权威身份和运行代际" },
    { capability: WOC_COORDINATOR_CLIENT_BINDING_CAPABILITY, sourceRuntime: "window-main", reason: "声明本插件的受限 Coordinator 连接" },
    { capability: PAGE_UI_REGISTRY_CAPABILITY }, { capability: OWNED_RESOURCE_ACCESS_CAPABILITY },
    { capability: I18N_SERVICE_CAPABILITY, sourceRuntime: "window-main", reason: "本单元的 setup 或 UI 使用" },
    { capability: RUNTIME_MESSAGE_BUS, sourceRuntime: "window-main", reason: "注册 WOC actor handlers（target=woc）" },
    { capability: RESOURCE_REGISTRY_CAPABILITY, sourceRuntime: "window-main", reason: "注册链高度资源（跨标签同步）" },
  ],
});
