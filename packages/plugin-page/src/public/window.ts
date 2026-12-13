import { resourcePorts } from "./resources.js";
import { views } from "./views.js";
import { APPEARANCE_SETTINGS } from "@keymaster/platform-storage/public/appearance";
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
  scopeKind: "root",
  storage: CENTRAL_STORAGE_DECLARATIONS.pageFiles,
  resources: Object.values(resourcePorts),
  views: Object.values(views),
  provides: [
    BREADCRUMB_REGISTRY_CAPABILITY,
    BUSINESS_REGISTRY_CAPABILITY,
    NOTICE_REGISTRY_CAPABILITY,
    PAGE_UI_REGISTRY_CAPABILITY,
    PAGE_UI_RENDERER_CAPABILITY,
  ],
  dependencies: [
    { ...apiDependency(APPEARANCE_SETTINGS, "read", "save", "reset"), sourceRuntime: "window-main", optional: true, reason: "首帧使用默认主题，Storage 就绪后恢复外观" },
    ...[OWNED_RESOURCE_ACCESS_CAPABILITY, RESOURCE_REGISTRY_CAPABILITY].map(capability => ({ capability, sourceRuntime: "window-main" as const })),
    { capability: RUNTIME_DIAGNOSTICS_CAPABILITY, sourceRuntime: "window-main", reason: "Page 内部插件依赖图与实例恢复" },
    { capability: I18N_SERVICE_CAPABILITY, sourceRuntime: "window-main", reason: "布局语言" },
  ],
});
