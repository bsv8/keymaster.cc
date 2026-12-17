// SharedWorker 只使用 SatSubscription 的运行时模块，不导入 manifest/React。
export { createSatSubscriptionRepository, emptySatSubscriptionSnapshot, SatSubscriptionRepository } from "./storage/satRepository.js";
export { satSubscriptionDatabaseDefinition } from "./database.js";
export { createSatSubscriptionState } from "./satState.js";
export {
  applyDefaultSatSupplier,
  createDefaultSatSupplierConfig,
  satDefaultSupplierId,
  satDefaultSupplierName,
  isDefaultSatSupplierId,
  SAT_DEFAULT_SUPPLIER_MULTIADDRS,
  SAT_DEFAULT_SUPPLIER_PUBLIC_KEY_HEX,
  isBuiltInDefaultSupplierConfig
} from "./defaults.js";
export type { SatDefaultNetwork } from "./defaults.js";
export type { SatSubscriptionStateStore, SatSubscriptionStateSnapshot, SatSubscriptionStatePersistence } from "./satState.js";
export { createSatSubscriptionProvider, SatSubscriptionProvider, SatSubscriptionError, SatTransportError } from "./satProvider.js";
export type { SatSubscriptionProviderConfig, SatSubscriptionTransport, SatSupplierConnection } from "./satProvider.js";
export { SatSubscriptionHandle } from "./satProvider.js";
export { createSatWorkerServices } from "./satWorkerServices.js";
export { createChannelProtocolRelations } from "./channelProtocolRelations.js";
export { ChannelSubscriptionMux, validateExactChannel } from "./channelSubscriptionMux.js";
export { createChannelCallerPolicy, privateProtocol, privateBodyForPublish, privateHistoryContent, validatePrivateProtocolCaller } from "./channelProtocolPolicy.js";
export type { ChannelPrivateProtocol, ChannelCaller, ChannelOperationCaller } from "./channelProtocolPolicy.js";
export { executeSatOperation } from "./satOperationExecutor.js";
export { createOwnerChannelMux } from "./ownerChannelMux.js";
export { createChannelPublications, publicMessageTimes } from "./channelPublications.js";
export { createChannelOperationExecutor } from "./channelOperationExecutor.js";
export { createChannelInbound, isUnknownChannelPublishFailure } from "./channelInbound.js";
export { createSatWorkerTransport } from "./workerTransport.js";
