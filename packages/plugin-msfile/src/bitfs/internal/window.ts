import { ownSqliteDatabase } from "@keymaster/runtime/storage";
import { resourcePorts } from "../public/resources.js";
import { views } from "../public/views.js";
import { runtimeUnit } from "@keymaster/contracts";
import windowContract from "../public/window.js";
import workerContract from "../public/worker.js";
import { createElement } from "react";
import { installWindowP2pExecutor } from "@keymaster/window-network/window";
import { BITFS_COORDINATOR_CLIENT_BINDING_CAPABILITY, BREADCRUMB_REGISTRY_CAPABILITY, BUSINESS_REGISTRY_CAPABILITY, MSFILE_SERVICE_CAPABILITY, OWNED_RESOURCE_ACCESS_CAPABILITY, PAGE_UI_REGISTRY_CAPABILITY, P2PKH_PROTOCOL_SPEND_CAPABILITY, VAULT_WALLET_STATE_CAPABILITY, type PluginManifest, type PluginSetup, type SqliteDomainClient } from "@keymaster/contracts";
import { MSFILE_CONTENT_CAPABILITY } from "../../msfileContent.js";
import { MsFileResourceProvider } from "../../MsFileResourceContext.js";
import { BitfsBuyPage } from "../../MsFileHomeFileWidget.js";
import { MsFileDemandsPage } from "../../MsFileDemandsPage.js";
import { MsFilePurchasesPage } from "../../MsFilePurchasesPage.js";
import { BitfsSettings } from "./BitfsSettings.js";
import { BitfsP2pLane } from "../../bitfsLane.js";
import { createBitfsBuyerWindowRuntime } from "../buyerWindowRuntime.js";
import { createStreamSeedBuyerWindowRuntime } from "../streamSeedBuyerWindowRuntime.js";
import { configureBitfsDebug } from "../debug.js";
import { createWindowWebRtcInterconnect } from "../webrtcInterconnect.js";
import { BITFS_MANAGEMENT_CAPABILITY, createBitfsManagementService } from "../managementService.js";
import { BITFS_WINDOW_CAPABILITY, createBitfsWindowService, createBitfsWindowSettings } from "../windowService.js";
import { registerFileResources } from "../../registerFileResources.js";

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
  units: [runtimeUnit(windowContract), runtimeUnit(workerContract)],
  setup(ctx) {
    const diagnosticsMode = (import.meta as ImportMeta & { readonly env?: { readonly MODE?: string } }).env?.MODE;
    const diagnosticsEnabled = diagnosticsMode === "dev" || diagnosticsMode === "development";
    configureBitfsDebug(diagnosticsEnabled);
    ctx.onDispose(() => configureBitfsDebug(false));
    const coordinator = ctx.capability(BITFS_COORDINATOR_CLIENT_BINDING_CAPABILITY).bind(ctx.consumer, ctx.scope);
    const walletState = ctx.capability(VAULT_WALLET_STATE_CAPABILITY).bind(ctx.consumer, ctx.scope);
    let boundDatabase: Promise<SqliteDomainClient> | undefined;
    let resolvedDatabase: SqliteDomainClient | undefined;
    const getDatabase = async (): Promise<SqliteDomainClient> =>
      resolvedDatabase ??= await (boundDatabase ??= ownSqliteDatabase(ctx.consumer, ctx.scope));
    const database: SqliteDomainClient = {
      query: (domain, statementId, params) => getDatabase().then((client) => client.query(domain, statementId, params)),
      execute: (domain, statementId, params) => getDatabase().then((client) => client.execute(domain, statementId, params)),
      transact: (domain, steps) => getDatabase().then((client) => client.transact(domain, steps)),
      ensureReady: () => getDatabase().then((client) => client.ensureReady()),
      ensureForPublicKey: (generation) => getDatabase().then((client) => client.ensureForPublicKey(generation)),
      deleteForPublicKey: (generation) => getDatabase().then((client) => client.deleteForPublicKey(generation)),
      close: () => resolvedDatabase?.close(),
    };
    const publicKeyHex = () => walletState.snapshot().activePublicKeyHex;
    const content = ctx.capability(MSFILE_CONTENT_CAPABILITY);
    const fileService = ctx.capability(MSFILE_SERVICE_CAPABILITY);
    const service = createBitfsWindowSettings(coordinator, ctx.scope.signal);
    ctx.extension.registerSettingsReset?.(async () => {
      await service.resetSellerSettings();
      await service.resetBitfsBuyerSettings();
    });
    const lane = new BitfsP2pLane(() => ctx.optionalCapability(P2PKH_PROTOCOL_SPEND_CAPABILITY));
    const buyer = createBitfsBuyerWindowRuntime({
      coordinator, service, content, database, publicKeyHex, lifecycle: ctx.scope.signal,
      lane: (operation, signal) => lane.handle(operation, signal),
    });
    lane.buyer = buyer;
    const streamSeedBuyer = createStreamSeedBuyerWindowRuntime({
      coordinator, service, content, database, publicKeyHex, lifecycle: ctx.scope.signal,
      lane: (operation, signal) => lane.handle(operation, signal),
      programStreamId: seed => streamSeedBuyer.programStreamId(seed),
    });
    lane.streamSeedBuyer = streamSeedBuyer;
    const stopNetwork = installWindowP2pExecutor(coordinator, "bitfs", lane, createWindowWebRtcInterconnect);
    void streamSeedBuyer.resumeFollows().catch(() => undefined);
    ctx.onDispose(stopNetwork);
    ctx.provide(BITFS_WINDOW_CAPABILITY, createBitfsWindowService(service, buyer, ctx.scope.signal));
    ctx.provide(BITFS_MANAGEMENT_CAPABILITY, createBitfsManagementService({ coordinator, buyer }));
    registerFileResources(ctx, fileService, resourcePorts);

    const reader = ctx.capability(OWNED_RESOURCE_ACCESS_CAPABILITY).bind(ctx.consumer, ctx.scope);
    const pages = ctx.capability(PAGE_UI_REGISTRY_CAPABILITY).bind(ctx.consumer, ctx.scope);
    const business = ctx.capability(BUSINESS_REGISTRY_CAPABILITY);
    pages.view.register({
      ...views.bitfsBuy, label: { key: "bitfs.buy.title", fallback: "Buy a file" },
      render: () => createElement(MsFileResourceProvider, { reader, mediaResourceId: "bitfs.media.session", children: createElement(BitfsBuyPage) }),
    });
    business.registerFeature("bitfs", "home", {
      id: "home.bitfs-buy", label: { key: "bitfs.buy.title", fallback: "Buy a file" }, order: 611, icon: "FileSearch",
      entry: { path: "/bitfs/buy", routeId: "bitfs.buy", visibleWhen: ({ unlocked }) => unlocked },
    });
    pages.view.register({ ...views.bitfsDemands,
      label: { key: "msfile.demands.title", fallback: "File demands" },
      render: () => createElement(MsFileResourceProvider, { reader, mediaResourceId: "bitfs.media.session", children: createElement(MsFileDemandsPage) }),
    });
    pages.view.register({
      ...views.bitfsPurchases,
      label: { key: "msfile.purchases.title", fallback: "Purchase history" },
      render: () => createElement(MsFileResourceProvider, { reader, mediaResourceId: "bitfs.media.session", children: createElement(MsFilePurchasesPage) }),
    });
    pages.view.register({
      ...views.bitfsPurchaseDetail,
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
      ...views.bitfsSettings, label: "BitFS",
      render: () => createElement(MsFileResourceProvider, { reader, mediaResourceId: "bitfs.media.session", children: createElement(BitfsSettings) }),
    });
    business.registerFeature("bitfs", "advanced", {
      id: "settings.bitfs", label: "BitFS", order: 31, icon: "Receipt",
      entry: { path: "/settings/bitfs", routeId: "bitfs.settings", visibleWhen: ({ unlocked, advanced }) => unlocked && advanced },
    });
    ctx.capability(BREADCRUMB_REGISTRY_CAPABILITY).register({
      id: "bitfs.settings.crumbs", order: 31, match: path => path === "/settings/bitfs",
      resolve: () => [{ label: { key: "msfile.settings.crumb.settings", fallback: "Advanced settings" } }, { label: "BitFS" }],
    });
  },
} satisfies PluginManifest & { setup: PluginSetup };

const { setup: bitfsSetup, ...bitfsPlugin } = bitfs;

export default function windowPlugin() {
  return { manifest: bitfsPlugin, setup: bitfsSetup };
}
