import { resourcePorts } from "./resources.js";
import { views } from "./views.js";
import { definePluginContract } from "webloom-framework";
import {
  CHANNEL_RUNTIME_CAPABILITY,
  I18N_SERVICE_CAPABILITY,
  OWNED_RESOURCE_ACCESS_CAPABILITY,
  PAGE_UI_REGISTRY_CAPABILITY,
  RESOURCE_REGISTRY_CAPABILITY,
  SAT_COORDINATOR_CLIENT_BINDING_CAPABILITY,
  SAT_COORDINATOR_CONTROL_CAPABILITY,
  SAT_SUBSCRIPTION_SERVICE_CAPABILITY,
} from "@keymaster/contracts";

export default definePluginContract({
  id: "sat-subscription",
  unitId: "sat-subscription.window",
  runtime: "window-main",
  connect: { providerMethods: [
    "channel.publish",
    "channel.subscription_set",
  ] },
  scopeKind: "owner-session",
  resources: Object.values(resourcePorts),
  views: Object.values(views),
  provides: [
    SAT_SUBSCRIPTION_SERVICE_CAPABILITY,
    CHANNEL_RUNTIME_CAPABILITY,
    SAT_COORDINATOR_CONTROL_CAPABILITY
  ],
  dependencies: [
    { capability: SAT_COORDINATOR_CLIENT_BINDING_CAPABILITY, sourceRuntime: "window-main", reason: "声明本插件的受限 Coordinator 连接" },
    { capability: I18N_SERVICE_CAPABILITY, sourceRuntime: "window-main", reason: "本单元的 setup 或 UI 使用" },
    { capability: OWNED_RESOURCE_ACCESS_CAPABILITY, reason: "UI 仅消费本实例的网关资源" },
    { capability: RESOURCE_REGISTRY_CAPABILITY, reason: "广播网关业务读取统一经过 Resource Store" },
    { capability: PAGE_UI_REGISTRY_CAPABILITY, reason: "注册 SatSubscription 广播网关" },
  ],
});
