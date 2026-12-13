import { views } from "./views.js";
import { definePluginContract } from "webloom-framework";
import {
  APPLICATION_AI_TOOLS_CAPABILITY,
  BITFS_WINDOW_CAPABILITY,
  BREADCRUMB_REGISTRY_CAPABILITY,
  BUSINESS_REGISTRY_CAPABILITY,
  CENTRAL_STORAGE_DECLARATIONS,
  I18N_SERVICE_CAPABILITY,
  MSFILE_SERVICE_CAPABILITY,
  PAGE_UI_REGISTRY_CAPABILITY,
  PAGE_UI_RENDERER_CAPABILITY,
  STORAGE_FILE_CLIENTS_CAPABILITY,
  VAULT_LOCAL_SECRET_CAPABILITY,
  VAULT_WALLET_STATE_CAPABILITY,
} from "@keymaster/contracts";
import { P2PKH_CAPABILITY } from "@keymaster/plugin-p2pkh/public/api";

export default definePluginContract({
  id: "ai",
  unitId: "ai.window",
  runtime: "window-main",
  scopeKind: "owner-session",
  views: Object.values(views),
  provides: [],
  storages: [CENTRAL_STORAGE_DECLARATIONS.aiState],
  dependencies: [
    { capability: STORAGE_FILE_CLIENTS_CAPABILITY, reason: "AI 本地加密数据" },
    { capability: VAULT_LOCAL_SECRET_CAPABILITY, reason: "按钱包身份封装密钥与会话" },
    { capability: VAULT_WALLET_STATE_CAPABILITY, reason: "绑定当前身份及运行世代" },
    { capability: PAGE_UI_REGISTRY_CAPABILITY, reason: "设置、会话和首启配置" },
    { capability: PAGE_UI_RENDERER_CAPABILITY, reason: "AI 结果工作区" },
    { capability: BUSINESS_REGISTRY_CAPABILITY, reason: "AI 设置入口" },
    { capability: BREADCRUMB_REGISTRY_CAPABILITY, reason: "AI 设置导航" },
    { capability: I18N_SERVICE_CAPABILITY, reason: "AI 页面语言上下文" },
    { capability: P2PKH_CAPABILITY, optional: true, reason: "钱包只读工具" },
    { capability: MSFILE_SERVICE_CAPABILITY, optional: true, reason: "MSFile 来源查询" },
    { capability: BITFS_WINDOW_CAPABILITY, optional: true, reason: "BitFS 设置与报价查询" },
    { capability: APPLICATION_AI_TOOLS_CAPABILITY, reason: "有效 Connect App 的动态工具" },
  ],
});
