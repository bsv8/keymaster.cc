import { createElement } from "react";
import { I18N_SERVICE_CAPABILITY, CONNECT_APP_SOURCE_BATCH_CAPABILITY, STORAGE_FILE_CLIENTS_CAPABILITY, PAGE_UI_REGISTRY_CAPABILITY, BUSINESS_REGISTRY_CAPABILITY, defineRuntimeUnitDependencies, type PluginContext, type PluginManifest, type PluginSetup } from "@keymaster/contracts";
import { MARKET_PRIVATE_COMMAND, MARKET_PRIVATE_EVENTS } from "./marketWorkerContract.js";
import { MARKET_STORAGE_DECLARATIONS } from "./storage/marketStorageDeclarations.js";
import { createWindowMarket } from "./windowMarket.js";
import { MarketSettingsPage } from "./MarketSettingsPage.js";
const definition = {
  id: "apps", name: "Market", description: "同步市场来源与手工来源；主数据和审批归 Connect Worker。",
  i18n: { namespace: "market", resources: {
    en: {
      "market.source.registerFailed": "Could not register the market. Check the directory URL.",
      "market.source.addFailed": "Could not add the source. Check your input and try again.",
      "market.source.retryFailed": "Retry failed.",
      "market.source.discardFailed": "Could not remove the source.",
      "market.source.neverSynced": "Never synced",
      "market.source.lastSuccess": "Last successful sync: {{time}}",
      "market.source.lastError": "Latest error: {{error}}",
      "market.source.applied": "Applied market entries",
      "market.source.rejected": "Some entries were rejected during this sync:",
      "market.source.syncError": "Sync failed: {{value1}}",

      "market.source.builtin": "(built in)",
      "market.source.refresh": "Refresh this market",
      "market.source.removeMarket": "Remove market",
      "market.source.syncFailed": "Sync failed. Try again shortly.",
      "market.source.removeFailed": "Could not remove the source. Try again shortly.",
      "market.source.title": "Market sources",
      "market.source.description": "Manage market sync and manual sources. Connect updates the app directory by source.",
      "market.source.directory": "Market directory",
      "market.source.syncing": "Syncing all markets…",
      "market.source.syncAll": "Sync all",
      "market.source.addMarket": "Add third-party market",
      "market.source.marketName": "Market name",
      "market.source.catalogUrl": "Full directory URL",
      "market.source.catalogHint": "https://example.com/v1/apps or a static JSON file",
      "market.source.catalogRule": "Third-party markets can use any path or a statically hosted JSON directory. Each directory URL can be registered once.",
      "market.source.register": "Register market",
      "market.source.manual": "Manual sources",
      "market.source.appUrl": "App URL",
      "market.source.manualRule": "Manual sources require a URL. Use the CLI to verify local deployments for Files apps.",
      "market.source.addPending": "Add for verification",
      "market.source.noManual": "No manual sources or items awaiting verification.",
      "market.source.verified": "Verified manual sources",
      "market.source.verifiedApp": "Verified app",
      "market.source.synced": "Synced",
      "market.source.older": "Verified. The directory already has a newer version.",
      "market.source.pendingSync": "Pending sync",
      "market.source.retrySync": "Retry sync",
      "market.source.remove": "Remove",
      "market.source.pendingVerification": "Items awaiting verification",
      "market.source.verifyFailed": "Verification failed",
      "market.source.verifying": "Verifying",
      "market.source.retryVerification": "Retry verification",
    },
    "zh-CN": {
      "market.source.registerFailed": "登记失败，请检查目录地址。",
      "market.source.addFailed": "添加失败，请检查输入后重试。",
      "market.source.retryFailed": "重试失败。",
      "market.source.discardFailed": "移除失败。",
      "market.source.neverSynced": "尚未成功同步",
      "market.source.lastSuccess": "上次成功：{{time}}",
      "market.source.lastError": "最近错误：{{error}}",
      "market.source.applied": "已应用市场条目",
      "market.source.rejected": "本轮部分拒绝：",
      "market.source.syncError": "同步失败：{{value1}}",

      "market.source.builtin": "（内置）",
      "market.source.refresh": "刷新此市场",
      "market.source.removeMarket": "移除市场",
      "market.source.syncFailed": "同步失败，请稍后重试。",
      "market.source.removeFailed": "移除失败，请稍后重试。",
      "market.source.title": "市场来源",
      "market.source.description": "管理市场同步与手工来源。应用目录只由 Connect 按来源写入。",
      "market.source.directory": "市场目录",
      "market.source.syncing": "全部同步中…",
      "market.source.syncAll": "全部同步",
      "market.source.addMarket": "添加第三方市场",
      "market.source.marketName": "市场名称",
      "market.source.catalogUrl": "完整目录 URL",
      "market.source.catalogHint": "https://example.com/v1/apps 或静态 JSON",
      "market.source.catalogRule": "第三方市场可使用任何路径或静态托管的 JSON 目录；同一目录地址只登记一次。",
      "market.source.register": "登记市场",
      "market.source.manual": "手工来源",
      "market.source.appUrl": "应用网址（URL）",
      "market.source.manualRule": "仅支持 URL 手工来源；Files 应用请使用 CLI 完成本地部署验证。",
      "market.source.addPending": "添加待验证项",
      "market.source.noManual": "暂无手工来源或待验证项。",
      "market.source.verified": "已验证手工来源",
      "market.source.verifiedApp": "已验证应用",
      "market.source.synced": "已同步",
      "market.source.older": "已验证，版本较低，未更新目录",
      "market.source.pendingSync": "待同步",
      "market.source.retrySync": "重试同步",
      "market.source.remove": "移除",
      "market.source.pendingVerification": "待验证项",
      "market.source.verifyFailed": "验证失败",
      "market.source.verifying": "验证中",
      "market.source.retryVerification": "重试验证",
    },
  } },
  units: [{
    id: "apps.window", runtime: "window-main", scopeKind: "root",
    provides: [],
    dependencies: defineRuntimeUnitDependencies([
      { capability: I18N_SERVICE_CAPABILITY, reason: "Market settings translations" },
      { capability: PAGE_UI_REGISTRY_CAPABILITY, reason: "注册 Market 设置页" },
      { capability: BUSINESS_REGISTRY_CAPABILITY, reason: "设置区入口" },
    ]),
  }, {
    id: "apps.coordinator-worker", runtime: "shared-worker", scopeKind: "storage",
    provides: [], privateProvides: [MARKET_PRIVATE_COMMAND, MARKET_PRIVATE_EVENTS],
    storages: [MARKET_STORAGE_DECLARATIONS.files],
    dependencies: defineRuntimeUnitDependencies([
      { capability: STORAGE_FILE_CLIENTS_CAPABILITY, sourceRuntime: "shared-worker", reason: "Market 自有存储" },
      { capability: CONNECT_APP_SOURCE_BATCH_CAPABILITY, sourceRuntime: "shared-worker", optional: true, reason: "提交已验证发布与来源失效；缺席时只记录同步失败，不阻止 Market 加载" },
    ]),
  }],
  async setup(ctx: PluginContext) {
    const market = createWindowMarket(ctx);
    ctx.extension.registerSettingsReset?.(() => market.resetMarkets());
    const pages = ctx.capability(PAGE_UI_REGISTRY_CAPABILITY).bind(ctx.consumer, ctx.scope).view;
    pages.register({ kind: "page", path: "/settings/market", id: "market.settings", label: { key: "market.source.title", fallback: "Market sources" }, render: () => createElement(MarketSettingsPage, { market }) });
    ctx.capability(BUSINESS_REGISTRY_CAPABILITY).registerFeature("apps", "settings", {
      id: "settings.market", label: { key: "market.source.title", fallback: "Market sources" }, order: 40, icon: "Store", entry: { path: "/settings/market", routeId: "market.settings" },
    });
    return () => market.dispose();
  },
} satisfies PluginManifest & { setup: PluginSetup };
const { setup: marketSetup, ...marketPlugin } = definition;
export { marketPlugin, marketSetup };
