import { views } from "./views.js";
import { definePluginContract } from "webloom-framework";
import {
  I18N_SERVICE_CAPABILITY,
  PAGE_UI_REGISTRY_CAPABILITY,
  SCAN_UI_CAPABILITY,
  URI_ACTION_REGISTRY_CAPABILITY,
  URI_ACTION_RESOLVER_CAPABILITY,
} from "@keymaster/contracts";

export default definePluginContract({
  id: "scan",
  unitId: "scan.window",
  runtime: "window-main",
  scopeKind: "root",
  views: Object.values(views),
  provides: [
    URI_ACTION_REGISTRY_CAPABILITY,
    URI_ACTION_RESOLVER_CAPABILITY,
    SCAN_UI_CAPABILITY,
  ],
  dependencies: [
    { capability: PAGE_UI_REGISTRY_CAPABILITY },
    { capability: I18N_SERVICE_CAPABILITY }
  ],
});
