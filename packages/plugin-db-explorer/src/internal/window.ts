import { createElement } from "react";
import { BUSINESS_REGISTRY_CAPABILITY, PAGE_UI_REGISTRY_CAPABILITY, VAULT_WALLET_STATE_CAPABILITY, runtimeUnit, type PluginContext, type PluginManifest } from "@keymaster/contracts";
import contract from "../public/window.js";
import { views } from "../public/views.js";
import { Explorer } from "../Explorer.js";

export default function windowPlugin() {
  const manifest: PluginManifest = {
    id: "db-explorer", name: "DB Explorer", description: "只读查看当前钱包的数据库、表与索引",
    units: [runtimeUnit(contract)],
    i18n: { namespace: "explorer", resources: {
      en: { "explorer.title": "DB Explorer" },
      "zh-CN": { "explorer.title": "数据库浏览器" },
    } },
  };
  return { manifest, setup(ctx: PluginContext) {
    const wallet = ctx.capability(VAULT_WALLET_STATE_CAPABILITY).bind(ctx.consumer, ctx.scope);
    const label = { key: "explorer.title", fallback: "DB Explorer" };
    ctx.capability(PAGE_UI_REGISTRY_CAPABILITY).bind(ctx.consumer, ctx.scope).view.register({
      ...views.explorer, label, render: () => createElement(Explorer, { wallet }),
    });
    ctx.capability(BUSINESS_REGISTRY_CAPABILITY).registerFeature("db-explorer", "advanced", {
      id: "settings.db-explorer", order: 55, label, icon: "Database",
      entry: { path: "/settings/db-explorer", routeId: "db-explorer.browser", visibleWhen: ({ advanced, unlocked }) => advanced && unlocked },
    });
  } };
}
