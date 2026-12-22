// packages/contracts/src/index.ts
// 统一导出所有契约类型。
// 设计缘由：每个能力域单独一个文件，便于 plugin 只 import 自己关心的部分。
// 这一层只放类型和协议，不放任何实现（实现都在 plugin-* 中）。
//
// 注意：P2PKH 专属类型已从全局 contracts 迁出到 packages/plugin-p2pkh/src/p2pkhContracts.ts。
// 资产平台协议在 assets.ts，P2PKH 只是众多 AssetProvider 之一。

export * from "./devDiagnostics.js";
export * from "./plugin.js";
export { capabilityDescriptor } from "webloom-framework";
export * from "./vault.js";
export * from "./networkIdentity.js";
export * from "./runtimeNetwork.js";
export * from "./keyImport.js";
export * from "./p2pkhAddress.js";
export * from "./navigation.js";
export * from "./business.js";
export * from "./settings.js";
export * from "./home.js";
export * from "./balanceTypes.js";
export * from "./balance.js";
export * from "./runtimeCapabilities.js";
export * from "./registries.js";
export * from "./topbar.js";
export * from "./notice.js";
export * from "./message.js";
export * from "./background.js";
export * from "./chainHeight.js";
export * from "./chainFees.js";
export * from "./autolock.js";
export * from "./activeKeyCrypto.js";
export * from "./woc.js";
export * from "./wocTokens.js";
export * from "./spendProtection.js";
export * from "./protocolSpend.js";
export * from "./protocolSpendRpc.js";
export * from "./i18n.js";
export * from "./keyDisplay.js";
export * from "./p2pkhConnectPayment.js";
export * from "./p2pkhPaymentLookup.js";
export * from "./protocol.js";
export * from "./applicationConnections.js";
export * from "./aiTools.js";
export * from "./satSubscription.js";
export * from "./appIdentity.js";
export * from "./cipherSiteKey.js";
export * from "./storage/index.js";
export * from "./cbor.js";
export * from "./signingEnvelope.js";
export * from "./vaultSession.js";
export * from "./sessionCoordinator.js";
export * from "./sessionCoordinatorRuntime.js";
export * from "./windowP2pExecutor.js";
export * from "./bsvP2pkhProviders.js";
export * from "./broadcast.js";
export * from "./resource.js";
export * from "./channel.js";
export * from "./msfile.js";
export * from "./msfileVolume.js";
export * from "./applicationBootstrap.js";
export * from "./keymasterLifecycle.js";
export * from "./pluginProducts.js";
export * from "./webloom.js";

export * from "./page.js";
export * from "./runtimeDiagnostics.js";

export * from "./scopedClients.js";

export { BUILTIN_PLUGIN_DEFINITIONS } from "./generated/pluginDefinitions.js";
export {
  PUBLIC_FUNCTION_CATALOG,
  type PublicFunctionCallSite,
  type PublicFunctionCatalogEntry,
  type PublicFunctionConsumer,
  type PublicFunctionParameter,
} from "./generated/publicFunctionCatalog.js";


export * from "./workerTransfer.js";
export * from "./workerPlugin.js";
export * from "./uriAction.js";
export * from "./publicKeyUri.js";

export {validateAppDisplay,type AppDisplay} from "./appDisplay.js";
export { APPLICATION_OPERATION_LABELS, applicationCommandTerminal, applicationCommandStatus, type ApplicationActivityRecord, type ApplicationActivitySessionRecord, type ApplicationActivitySessionSummary, type ApplicationActivityOperationRecord, type ActivityPage } from "./applicationActivity.js";

export * from "./appSources.js";

export * from "./serviceCatalog.js";
export * from "./settingsDefaults.js";
export * from "./settingsPlugin.js";
