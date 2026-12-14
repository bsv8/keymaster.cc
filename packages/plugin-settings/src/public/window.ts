import { DISPLAY_SETTINGS } from "@keymaster/contracts";
import { definePluginContract } from "webloom-framework";

export const views = {} as const;
export const resourcePorts = {} as const;

export default definePluginContract({
  id: "settings",
  unitId: "settings.window",
  runtime: "window-main",
  scopeKind: "root",
  resources: Object.values(resourcePorts),
  views: Object.values(views),
  provides: [DISPLAY_SETTINGS],
  dependencies: [],
});
