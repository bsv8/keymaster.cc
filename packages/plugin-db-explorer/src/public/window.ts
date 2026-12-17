import { definePluginContract } from "webloom-framework";
import { BUSINESS_REGISTRY_CAPABILITY, I18N_SERVICE_CAPABILITY, PAGE_UI_REGISTRY_CAPABILITY, VAULT_WALLET_STATE_CAPABILITY } from "@keymaster/contracts";
import { views } from "./views.js";

export default definePluginContract({
  id: "db-explorer",
  unitId: "db-explorer.window",
  runtime: "window-main",
  scopeKind: "root",
  views: Object.values(views),
  provides: [],
  dependencies: [
    { capability: I18N_SERVICE_CAPABILITY, reason: "界面翻译" },
    { capability: PAGE_UI_REGISTRY_CAPABILITY, reason: "注册只读浏览页面" },
    { capability: BUSINESS_REGISTRY_CAPABILITY, reason: "高级设置入口" },
    { capability: VAULT_WALLET_STATE_CAPABILITY, reason: "限定当前已解锁的钱包代次" },
  ],
});
