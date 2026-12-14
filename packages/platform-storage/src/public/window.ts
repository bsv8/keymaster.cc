import { STORAGE_GUARD_CAPABILITY } from "@keymaster/contracts";
import { resourcePorts } from "./resources.js";
import { views } from "./views.js";
import { definePluginContract } from "webloom-framework";
import {
  BREADCRUMB_REGISTRY_CAPABILITY,
  BUSINESS_REGISTRY_CAPABILITY,
  I18N_SERVICE_CAPABILITY,
  PAGE_UI_REGISTRY_CAPABILITY,
  RESOURCE_REGISTRY_CAPABILITY,
  STORAGE_COORDINATOR_CLIENT_BINDING_CAPABILITY,
  STORAGE_RUNTIME_CONTROLLER_CAPABILITY,
} from "@keymaster/contracts";

export default definePluginContract({
  id: "storage",
  unitId: "storage.window",
  runtime: "window-main" as const,
  scopeKind: "storage" as const,
  resources: Object.values(resourcePorts),
  views: Object.values(views),
  provides: [
    STORAGE_GUARD_CAPABILITY,
    STORAGE_RUNTIME_CONTROLLER_CAPABILITY,
  ],
  dependencies: [
    { capability: STORAGE_COORDINATOR_CLIENT_BINDING_CAPABILITY, sourceRuntime: "window-main", reason: "声明本插件的受限 Coordinator 连接" },
    { capability: RESOURCE_REGISTRY_CAPABILITY, sourceRuntime: "window-main", reason: "本单元的 setup 或 UI 使用" },
    { capability: I18N_SERVICE_CAPABILITY, sourceRuntime: "window-main", reason: "本单元的 setup 或 UI 使用" },
    { capability: BUSINESS_REGISTRY_CAPABILITY, optional: true, sourceRuntime: "window-main", reason: "本单元的 setup 或 UI 使用" },
    { capability: PAGE_UI_REGISTRY_CAPABILITY, optional: true, sourceRuntime: "window-main", reason: "本单元的 setup 或 UI 使用" },
    { capability: BREADCRUMB_REGISTRY_CAPABILITY, optional: true, reason: "为 /settings/storage 提供面包屑" },
  ],
});
