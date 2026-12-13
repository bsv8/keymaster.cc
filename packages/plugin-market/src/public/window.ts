import { views } from "./views.js";
import { definePluginContract } from "webloom-framework";
import {
  BUSINESS_REGISTRY_CAPABILITY,
  I18N_SERVICE_CAPABILITY,
  PAGE_UI_REGISTRY_CAPABILITY,
} from "@keymaster/contracts";

export default definePluginContract({
  id: "apps",
  unitId: "apps.window",
  runtime: "window-main",
  scopeKind: "root",
  views: Object.values(views),
  provides: [],
  dependencies: [
    { capability: I18N_SERVICE_CAPABILITY, reason: "Market settings translations" },
    { capability: PAGE_UI_REGISTRY_CAPABILITY, reason: "注册 Market 设置页" },
    { capability: BUSINESS_REGISTRY_CAPABILITY, reason: "设置区入口" },
  ],
});
