import { PAGE_ADVANCED_SETTINGS, VAULT_ENTRY_CAPABILITY } from "@keymaster/contracts";
import { resourcePorts } from "./resources.js";
import { views } from "./views.js";
import {
  AUTOLOCK_SERVICE_CAPABILITY,
  BREADCRUMB_REGISTRY_CAPABILITY,
  BUSINESS_REGISTRY_CAPABILITY,
  I18N_SERVICE_CAPABILITY,
  OWNED_RESOURCE_ACCESS_CAPABILITY,
  PAGE_UI_REGISTRY_CAPABILITY,
  PAGE_UI_RENDERER_CAPABILITY,
  RESOURCE_REGISTRY_CAPABILITY,
  VAULT_COORDINATOR_CLIENT_BINDING_CAPABILITY,
  VAULT_LOCAL_SECRET_CAPABILITY,
  VAULT_SERVICE_CAPABILITY as VAULT_CAPABILITY,
  VAULT_WALLET_STATE_CAPABILITY,
} from "@keymaster/contracts";
import { apiDependency, definePluginContract } from "webloom-framework";

export default definePluginContract({
  id: "vault",
  unitId: "vault.window",
  runtime: "window-main",
  connect: { providerMethods: [
    "identity.get",
    "intent.sign",
    "cipher.encrypt",
    "cipher.decrypt",
  ] },
  scopeKind: "root",
  resources: Object.values(resourcePorts),
  views: Object.values(views),
  provides: [
    VAULT_ENTRY_CAPABILITY,
    VAULT_CAPABILITY,
    VAULT_WALLET_STATE_CAPABILITY,
    VAULT_LOCAL_SECRET_CAPABILITY,
    AUTOLOCK_SERVICE_CAPABILITY,
  ],
  dependencies: [
    { capability: VAULT_COORDINATOR_CLIENT_BINDING_CAPABILITY, sourceRuntime: "window-main", reason: "声明本插件的受限 Coordinator 连接" },
    { capability: PAGE_UI_RENDERER_CAPABILITY, optional: true, sourceRuntime: "window-main", reason: "解锁后渲染遮罩状态" },
    { capability: RESOURCE_REGISTRY_CAPABILITY, sourceRuntime: "window-main", reason: "vault key resource" },
    { capability: PAGE_UI_REGISTRY_CAPABILITY, optional: true, sourceRuntime: "window-main", reason: "vault routes" },
    { capability: OWNED_RESOURCE_ACCESS_CAPABILITY, sourceRuntime: "window-main", reason: "Vault 私有 UI 资源" },
    { capability: I18N_SERVICE_CAPABILITY, sourceRuntime: "window-main", reason: "Vault UI 文案" },
    { capability: BUSINESS_REGISTRY_CAPABILITY, optional: true, sourceRuntime: "window-main", reason: "vault settings navigation" },
    { capability: BREADCRUMB_REGISTRY_CAPABILITY, optional: true, sourceRuntime: "window-main", reason: "vault breadcrumbs" },
    { ...apiDependency(PAGE_ADVANCED_SETTINGS, "subscribe", "visible", "setVisible"), optional: true, sourceRuntime: "window-main", reason: "通用页高级设置开关" },
  ],
});
