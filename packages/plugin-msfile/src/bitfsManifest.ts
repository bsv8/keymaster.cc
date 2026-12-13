import { createElement } from "react";
import { installWindowP2pExecutor } from "@keymaster/window-network/window";
import {
  BITFS_CONNECT_SERVICE_CAPABILITY, MSFILE_CONNECT_FILES_CAPABILITY, SAT_SUBSCRIPTION_SERVICE_CAPABILITY, WOC_CAPABILITY, WOC_WORKER_BROADCAST_CAPABILITY,
  BITFS_COORDINATOR_CLIENT_BINDING_CAPABILITY, BREADCRUMB_REGISTRY_CAPABILITY, BUSINESS_REGISTRY_CAPABILITY,
  CENTRAL_STORAGE_DECLARATIONS, I18N_SERVICE_CAPABILITY, MSFILE_SERVICE_CAPABILITY,
  OWNED_RESOURCE_ACCESS_CAPABILITY, PAGE_UI_REGISTRY_CAPABILITY, P2PKH_PROTOCOL_SPEND_CAPABILITY,
  RESOURCE_REGISTRY_CAPABILITY, STORAGE_FILE_CLIENTS_CAPABILITY, VAULT_WALLET_STATE_CAPABILITY,
  defineRuntimeUnitDependencies, type PluginManifest, type PluginSetup,
} from "@keymaster/contracts";
import { MSFILE_CONTENT_CAPABILITY } from "./msfileContent.js";
import { MsFileResourceProvider } from "./MsFileResourceContext.js";
import { BitfsBuyPage } from "./MsFileHomeFileWidget.js";
import { MsFileDemandsPage } from "./MsFileDemandsPage.js";
import { MsFilePurchasesPage } from "./MsFilePurchasesPage.js";
import { BitfsSettings } from "./BitfsSettings.js";
import { BitfsP2pLane } from "./bitfsLane.js";
import { createBitfsBuyerWindowRuntime } from "./bitfs/buyerWindowRuntime.js";
import { createStreamSeedBuyerWindowRuntime } from "./bitfs/streamSeedBuyerWindowRuntime.js";
import { configureBitfsDebug } from "./bitfs/debug.js";
import { createWindowWebRtcInterconnect } from "./bitfs/webrtcInterconnect.js";
import { BITFS_MANAGEMENT_CAPABILITY, createBitfsManagementService } from "./bitfs/managementService.js";
import { BITFS_WINDOW_CAPABILITY, createBitfsWindowService, createBitfsWindowSettings } from "./bitfs/windowService.js";
import { registerFileResources } from "./registerFileResources.js";

const bitfs = {
  id: "bitfs",
  name: "BitFS",
  description: "文件买卖、下载任务与资金结算。",
  i18n: { namespace: "common", resources: {
    en: {
      "bitfs.settings.unavailable": "BitFS settings are temporarily unavailable.",
      "bitfs.buy.title": "Buy a file", "bitfs.buy.description": "Find sellers by Seed hash and compare signed quotes.", "bitfs.settings.title": "BitFS" },
    "zh-CN": {
      "bitfs.settings.unavailable": "BitFS 设置暂不可用。",
      "bitfs.buy.title": "购买文件", "bitfs.buy.description": "按 Seed Hash 发现卖家并比较签名报价。", "bitfs.settings.title": "BitFS" },
  } },
  units: [{
    id: "bitfs.window",
    runtime: "window-main",
    connect: { providerMethods: ["bitfs.seller.status", "bitfs.purchase", "bitfs.purchase.open", "bitfs.purchase.status", "bitfs.purchase.price", "bitfs.purchase.range", "bitfs.streamseed.follow", "bitfs.streamseed.read"] },
    scopeKind: "owner-session",
    provides: [BITFS_WINDOW_CAPABILITY, BITFS_MANAGEMENT_CAPABILITY],
    storages: [CENTRAL_STORAGE_DECLARATIONS.bitfsFiles, CENTRAL_STORAGE_DECLARATIONS.bitfsJournalFiles],
    dependencies: defineRuntimeUnitDependencies([
      { capability: BITFS_COORDINATOR_CLIENT_BINDING_CAPABILITY, sourceRuntime: "window-main", reason: "买方与 Worker 通信" },
      { capability: STORAGE_FILE_CLIENTS_CAPABILITY, sourceRuntime: "window-main", reason: "采购暂存和协议证据" },
      { capability: MSFILE_CONTENT_CAPABILITY, sourceRuntime: "window-main", reason: "读取本地文件及提交验收内容" },
      { capability: MSFILE_SERVICE_CAPABILITY, sourceRuntime: "window-main", reason: "预览已入库内容" },
      { capability: P2PKH_PROTOCOL_SPEND_CAPABILITY, optional: true, reason: "采购出资" },
      { capability: I18N_SERVICE_CAPABILITY, reason: "交易页面翻译" },
      { capability: VAULT_WALLET_STATE_CAPABILITY, reason: "跟踪钱包作用域" },
      { capability: BREADCRUMB_REGISTRY_CAPABILITY, reason: "设置页导航" },
      { capability: BUSINESS_REGISTRY_CAPABILITY, reason: "交易入口" },
      { capability: PAGE_UI_REGISTRY_CAPABILITY, reason: "交易页面" },
      { capability: OWNED_RESOURCE_ACCESS_CAPABILITY, reason: "交易页面读取本实例资源" },
      { capability: RESOURCE_REGISTRY_CAPABILITY, reason: "登记交易和会话资源" },
    ]),
  }, {
    id: "bitfs.coordinator-worker",
    runtime: "shared-worker",
    scopeKind: "owner-session",
    provides: [BITFS_CONNECT_SERVICE_CAPABILITY],
    storages: [CENTRAL_STORAGE_DECLARATIONS.bitfsFiles, CENTRAL_STORAGE_DECLARATIONS.bitfsJournalFiles],
    dependencies: defineRuntimeUnitDependencies([
      { capability: STORAGE_FILE_CLIENTS_CAPABILITY, sourceRuntime: "shared-worker", reason: "交易暂存与协议证据" },
      { capability: VAULT_WALLET_STATE_CAPABILITY, sourceRuntime: "shared-worker", reason: "交易身份" },
      { capability: MSFILE_CONNECT_FILES_CAPABILITY, sourceRuntime: "shared-worker", reason: "观察正式文件入库" },
      { capability: SAT_SUBSCRIPTION_SERVICE_CAPABILITY, sourceRuntime: "shared-worker", optional: true, reason: "文件需求发现与信令" },
      { capability: WOC_CAPABILITY, sourceRuntime: "shared-worker", optional: true, reason: "查询链上交易" },
      { capability: WOC_WORKER_BROADCAST_CAPABILITY, sourceRuntime: "shared-worker", optional: true, reason: "派发已签名交易" },
    ]),
  }],
  setup(ctx) {
    const diagnosticsMode = (import.meta as ImportMeta & { readonly env?: { readonly MODE?: string } }).env?.MODE;
    const diagnosticsEnabled = diagnosticsMode === "dev" || diagnosticsMode === "development";
    configureBitfsDebug(diagnosticsEnabled);
    ctx.onDispose(() => configureBitfsDebug(false));
    const coordinator = ctx.capability(BITFS_COORDINATOR_CLIENT_BINDING_CAPABILITY).bind(ctx.consumer, ctx.scope);
    const files = ctx.capability(STORAGE_FILE_CLIENTS_CAPABILITY);
    const staging = files.bind(ctx.consumer, ctx.scope, "");
    const journal = files.bind(ctx.consumer, ctx.scope, "journal");
    const content = ctx.capability(MSFILE_CONTENT_CAPABILITY);
    const fileService = ctx.capability(MSFILE_SERVICE_CAPABILITY);
    const service = createBitfsWindowSettings(coordinator, ctx.scope.signal);
    ctx.extension.registerSettingsReset?.(async () => {
      await service.resetSellerSettings();
      await service.resetBitfsBuyerSettings();
    });
    const lane = new BitfsP2pLane(() => ctx.optionalCapability(P2PKH_PROTOCOL_SPEND_CAPABILITY));
    const buyer = createBitfsBuyerWindowRuntime({
      coordinator, service, content, staging, journal, lifecycle: ctx.scope.signal,
      lane: (operation, signal) => lane.handle(operation, signal),
    });
    lane.buyer = buyer;
    const streamSeedBuyer = createStreamSeedBuyerWindowRuntime({
      coordinator, service, content, staging, journal, lifecycle: ctx.scope.signal,
      lane: (operation, signal) => lane.handle(operation, signal),
      programStreamId: seed => streamSeedBuyer.programStreamId(seed),
    });
    lane.streamSeedBuyer = streamSeedBuyer;
    const stopNetwork = installWindowP2pExecutor(coordinator, "bitfs", lane, createWindowWebRtcInterconnect);
    void streamSeedBuyer.resumeFollows().catch(() => undefined);
    ctx.onDispose(stopNetwork);
    ctx.provide(BITFS_WINDOW_CAPABILITY, createBitfsWindowService(service, buyer, ctx.scope.signal));
    ctx.provide(BITFS_MANAGEMENT_CAPABILITY, createBitfsManagementService({ coordinator, buyer }));
    registerFileResources(ctx, fileService, "bitfs");

    const reader = ctx.capability(OWNED_RESOURCE_ACCESS_CAPABILITY).bind(ctx.consumer, ctx.scope);
    const pages = ctx.capability(PAGE_UI_REGISTRY_CAPABILITY).bind(ctx.consumer, ctx.scope);
    const business = ctx.capability(BUSINESS_REGISTRY_CAPABILITY);
    pages.view.register({
      id: "bitfs.buy", path: "/bitfs/buy", kind: "page", label: { key: "bitfs.buy.title", fallback: "Buy a file" },
      render: () => createElement(MsFileResourceProvider, { reader, mediaResourceId: "bitfs.media.session", children: createElement(BitfsBuyPage) }),
    });
    business.registerFeature("bitfs", "home", {
      id: "home.bitfs-buy", label: { key: "bitfs.buy.title", fallback: "Buy a file" }, order: 611, icon: "FileSearch",
      entry: { path: "/bitfs/buy", routeId: "bitfs.buy", visibleWhen: ({ unlocked }) => unlocked },
    });
    pages.view.register({ id: "bitfs.demands", path: "/bitfs/demands", kind: "page",
      label: { key: "msfile.demands.title", fallback: "File demands" },
      render: () => createElement(MsFileResourceProvider, { reader, mediaResourceId: "bitfs.media.session", children: createElement(MsFileDemandsPage) }),
    });
    pages.view.register({
      id: "bitfs.purchases", path: "/bitfs/purchases", kind: "page",
      label: { key: "msfile.purchases.title", fallback: "Purchase history" },
      render: () => createElement(MsFileResourceProvider, { reader, mediaResourceId: "bitfs.media.session", children: createElement(MsFilePurchasesPage) }),
    });
    pages.view.register({
      id: "bitfs.purchase.detail", path: "/bitfs/purchases/:sessionId", kind: "page",
      label: { key: "msfile.purchases.detailTitle", fallback: "Purchase details" },
      render: location => createElement(MsFileResourceProvider, { reader, mediaResourceId: "bitfs.media.session", children: createElement(MsFilePurchasesPage, { sessionId: location.params.sessionId }) }),
    });
    business.registerFeature("bitfs", "home", {
      id: "home.msfile-purchases", label: { key: "msfile.purchases.title", fallback: "Purchase history" }, order: 615,
      icon: "Receipt",
      entry: { path: "/bitfs/purchases", routeId: "bitfs.purchases", visibleWhen: ({ unlocked }) => unlocked,
        activeWhen: path => path.startsWith("/bitfs/purchases/") },
    });
    business.registerFeature("bitfs", "home", { id: "home.msfile-demands", order: 612,
      label: { key: "msfile.demands.title", fallback: "File demands" },
      icon: "Inbox",
      entry: { path: "/bitfs/demands", routeId: "bitfs.demands", visibleWhen: ({ unlocked }) => unlocked },
    });
    pages.view.register({
      id: "bitfs.settings", path: "/settings/bitfs", kind: "page", label: "BitFS",
      render: () => createElement(MsFileResourceProvider, { reader, mediaResourceId: "bitfs.media.session", children: createElement(BitfsSettings) }),
    });
    business.registerFeature("bitfs", "settings", {
      id: "settings.bitfs", label: "BitFS", order: 31, icon: "Receipt",
      entry: { path: "/settings/bitfs", routeId: "bitfs.settings", visibleWhen: ({ unlocked }) => unlocked },
    });
    ctx.capability(BREADCRUMB_REGISTRY_CAPABILITY).register({
      id: "bitfs.settings.crumbs", order: 31, match: path => path === "/settings/bitfs",
      resolve: () => [{ label: { key: "msfile.settings.crumb.settings", fallback: "Settings" } }, { label: "BitFS" }],
    });
  },
} satisfies PluginManifest & { setup: PluginSetup };

export const { setup: bitfsSetup, ...bitfsPlugin } = bitfs;
