import { resourcePorts } from "./resources.js";
import { views } from "./views.js";
import { DISPLAY_SETTINGS, PAGE_ADVANCED_SETTINGS } from "@keymaster/contracts";
import { apiDependency, definePluginContract } from "webloom-framework";
import {
  CENTRAL_STORAGE_DECLARATIONS,
  BREADCRUMB_REGISTRY_CAPABILITY,
  BUSINESS_REGISTRY_CAPABILITY,
  I18N_SERVICE_CAPABILITY,
  NOTICE_REGISTRY_CAPABILITY,
  OWNED_RESOURCE_ACCESS_CAPABILITY,
  PAGE_UI_REGISTRY_CAPABILITY,
  PAGE_UI_RENDERER_CAPABILITY,
  RESOURCE_REGISTRY_CAPABILITY,
  RUNTIME_DIAGNOSTICS_CAPABILITY,
} from "@keymaster/contracts";

export default definePluginContract({
  id: "page",
  unitId: "page.window",
  runtime: "window-main",
  scopeKind: "owner-session",
  storage: CENTRAL_STORAGE_DECLARATIONS.pageFiles,
  resources: Object.values(resourcePorts),
  views: Object.values(views),
  provides: [
    BREADCRUMB_REGISTRY_CAPABILITY,
    BUSINESS_REGISTRY_CAPABILITY,
    NOTICE_REGISTRY_CAPABILITY,
    PAGE_UI_REGISTRY_CAPABILITY,
    PAGE_UI_RENDERER_CAPABILITY,
    PAGE_ADVANCED_SETTINGS,
  ],
  dependencies: [
    { ...apiDependency(DISPLAY_SETTINGS, "read", "patch", "readAdvanced", "patchAdvanced"), sourceRuntime: "window-main", reason: "解锁后加载和保存外观设置" },
    ...[OWNED_RESOURCE_ACCESS_CAPABILITY, RESOURCE_REGISTRY_CAPABILITY].map(capability => ({ capability, sourceRuntime: "window-main" as const })),
    { capability: RUNTIME_DIAGNOSTICS_CAPABILITY, sourceRuntime: "window-main", reason: "Page 内部插件依赖图与实例恢复" },
    { capability: I18N_SERVICE_CAPABILITY, sourceRuntime: "window-main", reason: "布局语言" },
  ],
});
