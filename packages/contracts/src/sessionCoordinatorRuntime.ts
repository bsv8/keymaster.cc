// Trusted Window/Worker DTOs. WebLoom requires parser hooks; here they project
// transport/public data only. Domain validation belongs to external ingress,
// persistence recovery and the operation's business implementation.
import { defineCapability } from "webloom-framework";
import type {
  CoordinatorClientRequest, CoordinatorCommandAck, CoordinatorCryptoOperation, CoordinatorCryptoResult,
  CoordinatorResponse, CoordinatorTopic, CoordinatorTopicEvent, CoordinatorSessionOpenResult,
  CoordinatorVaultOperation, CoordinatorStorageControl,
  CoordinatorMsFileControl, CoordinatorMsFileData, CoordinatorChannelOperation,
  P2pkhProviderConfig, SessionEpoch, WindowP2pExecutorLease, WindowP2pIdentitySignResult,
} from "./sessionCoordinator.js";
import type { ChannelPublishResult, ChannelSubscriptionSetResult, OpenedPrivateEnvelope } from "./channel.js";
import type { KeyRef, VaultSealedSecret } from "./vault.js";
import type { CoordinatorOwnerStorageData } from "./storage/internal.js";
import type { StorageRuntimeControllerStatus, StorageRuntimeSummary } from "./storage/runtime.js";
import type { WalletColdStartSnapshot, WalletInitializeResult } from "./storage/wallet.js";
import type {
  MsFileCollectorConfig,
  MsFileCollectorHealthResult,
  MsFileCollectorStatus,
  MsFileSettingsSnapshot, MsFileBitfsBuyerSettings, MsFileReadConcurrencySettings, MsFileBitfsDemandSnapshot,
  MsFileArbitrationConnectionStatus, MsFileArbitrationTask, MsFileDemandMonitorSnapshot, MsFileBitfsTaskSnapshot, MsFileBitfsFundingPoolSnapshot,
  MsFileSupplierProbeResult, MsFileAppAuthorizationView, MsFileServiceStatus, MsFileStatResult, MsFileReadResult,
  MsFileStreamSeedProgramSnapshot, MsFileStreamSeedReadResult,
} from "./msfile.js";
import type { CoordinatorMsFileStateEvent } from "./sessionCoordinator.js";
import type { CoordinatorSatOperation, SatSubscriptionSettingsSnapshot } from "./satSubscription.js";
import type { P2pkhBroadcastResult, P2pkhUtxoSnapshotResult, P2pkhTransferPreviewPayload, P2pkhTransferResultPayload } from "./bsvP2pkhProviders.js";
import { projectP2pkhPaymentLookupResult, type P2pkhPaymentLookupResult } from "./p2pkhPaymentLookup.js";
import type { P2pkhProtocolCommandResult } from "./protocolSpendRpc.js";

export interface CoordinatorSessionOpenRequest { kind: "session.open"; leaseId: string; diagnostic?: CoordinatorDiagnosticContext; }
export interface CoordinatorSessionCloseRequest { kind: "session.close"; peerGeneration: number; sessionEpoch: string; leaseId: string; diagnostic?: CoordinatorDiagnosticContext; }
export interface CoordinatorSessionActivityRequest { kind: "session.activity"; diagnostic?: CoordinatorDiagnosticContext; }
export interface CoordinatorDiagnosticContext {
  readonly traceId?: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly sessionId?: string;
  readonly refs?: Readonly<Record<string, string>>;
}
export type CoordinatorClientCommandRequest = Exclude<CoordinatorClientRequest, { kind: "hello" | "subscribe" | "activity" | "disconnect" }> & { diagnostic?: CoordinatorDiagnosticContext };
export type CoordinatorRpcRequestFromClient<R extends CoordinatorClientCommandRequest> = R extends CoordinatorClientCommandRequest ? Omit<R, "clientId" | "requestId"> : never;
export type CoordinatorRpcRequest = CoordinatorSessionOpenRequest | CoordinatorSessionCloseRequest | CoordinatorSessionActivityRequest | CoordinatorRpcRequestFromClient<CoordinatorClientCommandRequest>;
export type CoordinatorRpcCommandRequest = Exclude<CoordinatorRpcRequest, { kind: "session.open" | "session.close" | "session.activity" }>;
export type CoordinatorRpcRequestKind = CoordinatorRpcRequest["kind"];
export type CoordinatorRpcRequestFor<K extends CoordinatorRpcRequestKind> = Extract<CoordinatorRpcRequest, { kind: K }>;
export type CoordinatorRpcResponse = Omit<CoordinatorResponse, "requestId">;
export interface CoordinatorTopicSubscription { topics: CoordinatorTopic[]; }

/** Public key metadata, never private material or a persisted key document. */
export type CoordinatorVaultKeyView = Pick<KeyRef, "bsvNetwork" | "publicKeyHex" | "label" | "capabilities" | "createdAt"> & { address?: string; format: string; source?: string };
export type CoordinatorVaultOperationResultFor<O extends CoordinatorVaultOperation> =
  O extends { type: "getCurrentKey" } ? CoordinatorVaultKeyView | undefined :
  O extends { type: "verifyPassword" | "changePassword" | "renameKey" } ? true :
  O extends { type: "exportKeyHold" | "openLocalSecret" } ? Uint8Array :
  O extends { type: "sealLocalSecret" } ? VaultSealedSecret : never;
export type CoordinatorVaultOperationResult = boolean | string | Uint8Array | undefined | VaultSealedSecret | CoordinatorVaultKeyView | CoordinatorVaultKeyView[] | { intentId: string; publicKeyHex: string };
export type CoordinatorStorageControlResultFor<C extends CoordinatorStorageControl> =
  C extends { type: "status" } ? StorageRuntimeControllerStatus : C extends { type: "summary" } ? StorageRuntimeSummary | null :
  C extends { type: "cold-start" } ? WalletColdStartSnapshot : C extends { type: "initialize" } ? WalletInitializeResult :
  C extends { type: "rename-key" | "export-key-hold" } ? true :
  C extends { type: "reset-wallet" } ? { walletGeneration: string; clearedAt: string } : never;
export type CoordinatorStorageControlResult = CoordinatorStorageControlResultFor<CoordinatorStorageControl> | null | undefined;

export type CoordinatorMsFileControlResultFor<C extends CoordinatorMsFileControl> =
  C extends { type: "settings.get" } ? MsFileSettingsSnapshot : C extends { type: "bitfs.settings.get" } ? import("./msfile.js").BitfsSettingsSnapshot : C extends { type: "bitfs.settings.buyer.get" } ? MsFileBitfsBuyerSettings :
  C extends { type: "streamseed.program.follow" } ? MsFileStreamSeedProgramSnapshot :
  C extends { type: "streamseed.node.read" } ? MsFileStreamSeedReadResult :
  C extends { type: "streamseed.control.sign" } ? ArrayBuffer :
  C extends { type: "settings.readConcurrency.get" } ? MsFileReadConcurrencySettings :
  C extends { type: "bitfs.demand.publish" | "bitfs.demand.snapshot" } ? MsFileBitfsDemandSnapshot :
  C extends { type: "bitfs.arbitration.test" } ? MsFileArbitrationConnectionStatus :
  C extends { type: "bitfs.arbitration.list" } ? MsFileArbitrationTask[] : C extends { type: "bitfs.demands.monitor" } ? MsFileDemandMonitorSnapshot :
  C extends { type: "bitfs.purchase.tasks.list" } ? MsFileBitfsTaskSnapshot[] : C extends { type: "bitfs.funding.pools.list" } ? MsFileBitfsFundingPoolSnapshot[] :
  C extends { type: "supplier.probe" } ? MsFileSupplierProbeResult : C extends { type: "app-authorizations.list" } ? MsFileAppAuthorizationView[] :
  C extends { type: "approvals.pending" } ? CoordinatorMsFileStateEvent["pendingApprovals"] :
  C extends { type: "collector.config.get" } ? MsFileCollectorConfig : C extends { type: "collector.status" } ? MsFileCollectorStatus : C extends { type: "collector.health" } ? MsFileCollectorHealthResult : null;
  // 采集上报控制面结果：查询返回快照，变更返回 null。
  // Collector control results: queries return snapshots, mutations return null.
export type CoordinatorMsFileCollectorResultFor<C extends CoordinatorMsFileControl> =
  C extends { type: "collector.config.get" } ? MsFileCollectorConfig :
  C extends { type: "collector.status" } ? MsFileCollectorStatus :
  C extends { type: "collector.health" } ? MsFileCollectorHealthResult : null;
export type CoordinatorMsFileControlResult = MsFileServiceStatus | CoordinatorMsFileControlResultFor<CoordinatorMsFileControl> | undefined;
export type CoordinatorMsFileDataResultFor<D extends CoordinatorMsFileData> = D extends { type: "stat" } ? MsFileStatResult : D extends { type: "read-seed" | "read-block" } ? MsFileReadResult : never;
export type CoordinatorMsFileDataResult = CoordinatorMsFileDataResultFor<CoordinatorMsFileData> | undefined;
export type CoordinatorSatPublishResult = { requestIdHex: string };
export type CoordinatorSatRefreshSubscriptionsResult = { channels: string[] };
export type CoordinatorSatOperationResultFor<O extends CoordinatorSatOperation> =
  O extends { type: "admin.getSettings" } ? SatSubscriptionSettingsSnapshot : O extends { type: "admin.refreshSubscriptions" } ? CoordinatorSatRefreshSubscriptionsResult :
  O extends { type: "service.publish" } ? CoordinatorSatPublishResult : null;
export type CoordinatorSatOperationResult = CoordinatorSatOperationResultFor<CoordinatorSatOperation>;
export type CoordinatorChannelOperationResultFor<O extends CoordinatorChannelOperation> =
  O extends { type: "publish" | "hash-request-publish" | "private-publish" } ? ChannelPublishResult :
  O extends { type: "open-private-envelope" } ? OpenedPrivateEnvelope : O extends { type: "subscription-set" } ? ChannelSubscriptionSetResult : null;
export type CoordinatorChannelOperationResult = CoordinatorChannelOperationResultFor<CoordinatorChannelOperation>;
export type CoordinatorOwnerStorageResultFor<D extends CoordinatorOwnerStorageData> =
  D extends { type: "owner.file-delete" } ? undefined :
  D extends { type: "owner.file-list" } ? import("./storage/files.js").ModuleFileListPage :
  D extends { type: "owner.file-get" | "owner.file-range" } ? import("./storage/files.js").ModuleFileObject | undefined :
  D extends { type: "owner.file-put" } ? { revision: string; lastModified: string } : D extends { type: "owner.file-batch" } ? { paths: string[]; committedAt: string } : never;
export type CoordinatorOwnerStorageResult = CoordinatorOwnerStorageResultFor<CoordinatorOwnerStorageData>;
export type CoordinatorCryptoResultFor<O extends CoordinatorCryptoOperation> = Extract<CoordinatorCryptoResult, { type: O["type"] }>;
export type CoordinatorP2pkhBroadcastResult = P2pkhBroadcastResult |
  { status: "not-dispatched"; reason: "cancelled" | "stale-provider-generation" | "broadcast-provider-unavailable" | "coordinator-not-dispatched" | "stale-session-epoch" | "snapshot-stale" | "snapshot-consumed" | "snapshot-binding-required" | "snapshot-input-invalid"; currentSeq?: number } |
  { status: "isolated"; txid: string; reason: string; providerCode?: string; canonicalTxid?: string; providerReturnedTxidRaw?: string; providerReturnedTxidNormalized?: string; txidIntegrity?: "exact" | "reversed" | "mismatch" | "missing"; providerId?: string } |
  { status: "local-confirmed" | "already-known"; txid: string; canonicalTxid?: string; providerReturnedTxidRaw?: string; providerReturnedTxidNormalized?: string; txidIntegrity?: "exact" | "reversed" | "mismatch" | "missing"; providerId?: string; providerReference?: string; providerCode?: string; providerMessage?: string };
export type CoordinatorRpcResultForRequest<R extends CoordinatorRpcRequest> =
  R extends { kind: "session.open" } ? CoordinatorSessionOpenResult :
  R extends { kind: "vault.operation"; operation: infer O extends CoordinatorVaultOperation } ? CoordinatorVaultOperationResultFor<O> :
  R extends { kind: "storage.control"; control: infer C extends CoordinatorStorageControl } ? CoordinatorStorageControlResultFor<C> :
  R extends { kind: "storage.owner.data"; data: infer D extends CoordinatorOwnerStorageData } ? CoordinatorOwnerStorageResultFor<D> :
  R extends { kind: "msfile.grant" } ? string :
  R extends { kind: "storage.clear.root" } ? true :
  R extends { kind: "msfile.control"; control: infer C extends CoordinatorMsFileControl } ? CoordinatorMsFileControlResultFor<C> :
  R extends { kind: "msfile.data"; data: infer D extends CoordinatorMsFileData } ? CoordinatorMsFileDataResultFor<D> :
  R extends { kind: "window-p2p.executor.acquire" } ? WindowP2pExecutorLease :
  R extends { kind: "window-p2p.executor.identity.sign-noise" | "window-p2p.executor.identity.sign-peer-record" } ? WindowP2pIdentitySignResult :
  R extends { kind: "sat.operation"; operation: infer O extends CoordinatorSatOperation } ? CoordinatorSatOperationResultFor<O> :
  R extends { kind: "channel.operation"; operation: infer O extends CoordinatorChannelOperation } ? CoordinatorChannelOperationResultFor<O> :
  R extends { kind: "p2pkh.utxos.get" | "p2pkh.utxos.refresh" } ? P2pkhUtxoSnapshotResult : R extends { kind: "p2pkh.provider-config.get" } ? P2pkhProviderConfig :
  R extends { kind: "p2pkh.broadcast" } ? CoordinatorP2pkhBroadcastResult : R extends { kind: "p2pkh.payment.status" } ? P2pkhPaymentLookupResult :
  R extends { kind: "p2pkh.transfer.execute" } ? import("./workerTransfer.js").P2pkhDirectTransferResult :
  R extends { kind: "p2pkh.transfer.prepare" } ? P2pkhTransferPreviewPayload :
  R extends { kind: "p2pkh.transfer.submit" } ? P2pkhTransferResultPayload :
  R extends { kind: "p2pkh.protocol.command" } ? P2pkhProtocolCommandResult : undefined;
export type CoordinatorRpcResultFor<K extends CoordinatorRpcRequestKind> = CoordinatorRpcResultForRequest<CoordinatorRpcRequestFor<K>>;
type ResponseBase = Omit<CoordinatorRpcResponse, "operationResult" | "cryptoResult">;
type NonOkResponse = ResponseBase & { ack: Exclude<CoordinatorCommandAck, { status: "ok" }>; operationResult?: never; cryptoResult?: never };
type VoidRequest = Extract<CoordinatorRpcRequest, { kind: "session.close" | "session.activity" | "unlock" | "lock" | "background.run-now" | "background.trigger" | "background.cancel" | "background.cancel-by-key" | "background.settings.update" | "autolock.settings.update" | "storage.cancel" | "storage.session.abort" | "msfile.cancel" | "msfile.session.abort" | "window-p2p.executor.release" | "channel.cancel" | "chain.fee-policy.update" | "p2pkh.provider-config.update" }> |
  (Extract<CoordinatorRpcRequest, { kind: "storage.owner.data" }> & { data: Extract<CoordinatorOwnerStorageData, { type: "owner.file-delete" }> });
export type CoordinatorRpcResponseForRequest<R extends CoordinatorRpcRequest> =
  R extends { kind: "crypto"; operation: infer O extends CoordinatorCryptoOperation } ? (ResponseBase & { ack: { status: "ok" }; cryptoResult: CoordinatorCryptoResultFor<O>; operationResult?: never }) | NonOkResponse :
  R extends VoidRequest ? (ResponseBase & { ack: { status: "ok" }; operationResult?: never; cryptoResult?: never }) | NonOkResponse :
  (ResponseBase & { ack: { status: "ok" }; operationResult: CoordinatorRpcResultForRequest<R>; cryptoResult?: never }) | NonOkResponse;
export type CoordinatorRpcResponseFor<K extends CoordinatorRpcRequestKind> = CoordinatorRpcResponseForRequest<CoordinatorRpcRequestFor<K>>;

/** Transport owns headers; nested business facts are already trusted. */
export function toCoordinatorRpcRequest<R extends CoordinatorClientCommandRequest>(request: R): CoordinatorRpcRequestFromClient<R> {
  const { clientId: _clientId, requestId: _requestId, ...body } = request;
  return body as CoordinatorRpcRequestFromClient<R>;
}
export function coordinatorClientRequestFromRpc<K extends CoordinatorRpcCommandRequest["kind"]>(request: Extract<CoordinatorRpcCommandRequest, { kind: K }>, clientId: string, requestId: string): Extract<CoordinatorClientCommandRequest, { kind: K }> {
  return { ...request, clientId, requestId } as Extract<CoordinatorClientCommandRequest, { kind: K }>;
}

// Explicit field selection is about visibility, not distrust. Only arbitrary
// business payloads (JSON content/config/K-V values) pass through as payloads.
type Row = Record<string, unknown>;
type Projection = (value: unknown) => unknown;
function fields(value: unknown, names: string, nested: Record<string, Projection> = {}): Row {
  const source = value as Row;
  const result: Row = {};
  for (const name of names.split(" ")) if (name && source[name] !== undefined) result[name] = source[name];
  for (const [name, project] of Object.entries(nested)) if (source[name] !== undefined) result[name] = source[name] === null ? null : project(source[name]);
  return result;
}
const each = (project: Projection): Projection => value => (value as unknown[]).map(project);
const copy = (value: unknown) => structuredClone(value);
const keyIdentity = (value: unknown) => fields(value, "bsvNetwork publicKeyHex label capabilities createdAt backend", { capabilities: copy });
const publicKey = (value: unknown) => fields(value, "bsvNetwork publicKeyHex label createdAt address format source", { capabilities: copy });
const sealedSecret = (value: unknown) => fields(value, "version keySource saltHex nonceHex ciphertextHex");
const i18n = (value: unknown): unknown => typeof value === "string" ? value : fields(value, "key fallback", { values: copy });
function ack(value: unknown): CoordinatorCommandAck {
  const status = (value as CoordinatorCommandAck).status;
  return (status === "blocked" ? fields(value, "status", { reason: i18n }) :
    status === "error" ? fields(value, "status message code") :
    status === "validation-error" ? fields(value, "status message") : fields(value, "status")) as unknown as CoordinatorCommandAck;
}
const recovery = (value: unknown) => fields(value, "status reason authorityBuildId activeIoLeaseCount handoverGeneration", { activeIoOperations: value => fields(value, "read write") });
const storageOwner = (value: unknown) => fields(value, "peerId handoffRevision", { binding: value => fields(value, "runtimeInstanceId connectionId") });
const task = (value: unknown) => fields(value, "id pluginId unitId instanceId label state lastStartedAt lastCompletedAt lastAttemptAt nextRunAt error", {
  progress: value => fields(value, "ratio count", { label: i18n }), blockedReason: i18n,
  keyScope: value => fields(value, "bsvNetwork publicKeyHex label"),
});
const workerUnit = (value: unknown) => fields(value, "productId unitId runtime scopeKind instanceId state snapshotRevision ownerPublicKeyHex sessionEpoch error", {
  dependsOn: copy, serviceIds: copy, taskIds: copy,
  reasons: each(value => fields(value, "code dependencyId", { text: i18n })),
});
const schedule = (value: unknown) => fields(value, "", { taskIntervals: copy });
const bootstrap = (value: unknown) => fields(value, "authorityInstanceId runGeneration buildId sessionEpoch vaultStatus screenMasked screenMaskTotalMs screenMaskStartedAtMs activePublicKeyHex coordinatorWorkerUnitSnapshotRevision autoLockTimeoutMs walletGeneration", {
  activeKeyIdentity: keyIdentity, authorityRecovery: recovery, coordinatorWorkerUnits: each(workerUnit), taskSnapshots: each(task), scheduleSettings: schedule, storageIoOwnerPeer: storageOwner,
  sessionBinding: value => fields(value, "peerGeneration sessionEpoch leaseId"),
});
const persistence = (value: unknown) => fields(value, "persisted usageBytes quotaBytes");
const storageSummary = (value: unknown) => fields(value, "status medium publicKeyHex label walletGeneration", { persistence });
const binary = (value: unknown) => fields(value, "$type bytes mime");
const fileEntry = (value: unknown) => fields(value, "path size revision lastModified");
const fileObject = (value: unknown) => fields(value, "path revision lastModified", { bytes: copy });
const batchResult = (value: unknown) => fields(value, "committedAt", { paths: copy });
const walletError = (value: unknown) => fields(value, "title summary action code incidentId diagnostic phase");
function storageControlResult(control: CoordinatorStorageControl, value: unknown): unknown {
  if (value === null || value === undefined) return value;
  switch (control.type) {
    case "status": return value;
    case "summary": return storageSummary(value);
    case "cold-start": return fields(value, "state walletGeneration reason", { key: value => fields(value, "bsvNetwork publicKeyHex label backend") });
    case "initialize": return fields(value, "ok walletGeneration", { key: publicKey, error: walletError });
    case "reset-wallet": return fields(value, "walletGeneration clearedAt");
    case "export-key-hold": return copy(value);
    default: return value;
  }
}
function ownerResult(data: CoordinatorOwnerStorageData, value: unknown): unknown {
  if (value === undefined || value === null) return value;
  switch (data.type) {
    case "owner.file-list": return fields(value, "nextCursor", { files: each(fileEntry) });
    case "owner.file-get": case "owner.file-range": return fileObject(value);
    case "owner.file-put": return fields(value, "revision lastModified");
    case "owner.file-batch": return batchResult(value);
    default: return undefined;
  }
}
function ownerDataResponse(value: unknown): unknown { return copy(value); }
const concurrencyFields = "mediaBlockReadConcurrency globalSeedReadConcurrency globalBlockReadConcurrency globalStatConcurrency";
const price = (value: unknown) => fields(value, "seedMaxPriceSatoshis blockMaxPriceSatoshis");
const sellerSettings = (value: unknown) => fields(value, "seedPriceSatoshis fullBlockPriceSatoshis maxBlocksPerBatch streamSeedMaxBlocksPerBatch quoteLifetimeSeconds paymentTimeoutSeconds maxConcurrentSales minRefundDelayBlocks", { supportedArbiterPublicKeys: copy });
const buyerSettings = (value: unknown) => fields(value, "buyerAutoPurchaseEnabled maxFullBlockPriceSatoshis maxConcurrentDownloads refundDelayBlocks poolBlocks streamSeedPoolBlocks schedulerTotalSeats schedulerSeatsPerSeller schedulerFloatingSeats schedulerRequestTimeoutMs schedulerMode");
const supplier = (value: unknown) => fields(value, "name supplierPublicKeyHex enabled builtin", { addresses: copy });
const appKey = (value: unknown) => fields(value, "ownerPublicKeyHex publisherPublicKeyHex appId");
const appPolicy = (value: unknown) => fields(value, "updatedAt", { key: appKey, override: price });
const appAuthorization = (value: unknown) => fields(value, "appName firstSeenAt lastSeenAt", { key: appKey, policy: appPolicy });
const pendingApproval = (value: unknown) => fields(value, "approvalId createdAt appName appId publisherHint supplierHint contentHashHint kind effectiveMaxPriceSatoshis");
const msSettings = (value: unknown) => fields(value, `${concurrencyFields} supplierGeneration sellerRuntimeStatus`, {
  globalSettings: price, suppliers: each(supplier), sellerSettings,
  arbitrationServices: each(value => fields(value, "name publicKeyHex address")),
});
const probe = (value: unknown) => fields(value, "supplierPublicKeyHex peerId connected startedAt durationMs", { addresses: each(value => fields(value, "address ok errorCode")) });
const quote = (value: unknown) => fields(value, "sessionId seedHashHex fileSizeBytes sellerPublicKeyHex seedPriceSatoshis fullBlockPriceSatoshis tailPriceSatoshis maxBlocksPerBatch quoteExpiresAtUnixSeconds recommendedFilename mediaType recentBytesPerSecond", { supportedArbiterPublicKeys: copy });
const purchaseFields = "sessionId phase openingAmountSatoshis currentMaxFullBlockPriceSatoshis verifiedBlockCount verifiedBytes totalBlockCount message";
const purchase = (value: unknown) => fields(value, purchaseFields);
const purchaseTask = (value: unknown) => ({ ...fields(value, `${purchaseFields} historyDeleted taskId taskState taskEndReason createdAt updatedAt fundingState fundingTxid poolOutpoint refundLockTime seedHashHex sellerPublicKeyHex recommendedFilename fileSizeBytes fullBlockPriceSatoshis paidSatoshis minerFeeSatoshis lockedSatoshis pendingReturnSatoshis discoveryOnly canCancel downloadReadOnly`, { schedulerState: copy }),
  verifiedBytes: (value as Row).verifiedBytes ?? null, availableQuotes: ((value as Row).availableQuotes as unknown[] | undefined)?.map(quote) ?? [],
});
const demand = (value: unknown) => fields(value, "seedHashHex requestMessageId expiresAtMs existingPurchaseSessionId currentMaxFullBlockPriceSatoshis downloadReadOnly interrupted", { quotes: each(quote), purchase });
const fundingPool = (value: unknown) => fields(value, "poolId seedHashHex network state fundingTxid openingOutpoint recoveryTxid sellerPublicKeyHex recommendedFilename poolAmountSatoshis lockedSatoshis pendingReturnSatoshis needsRecovery historyDeleted canManage");
const arbitrationTask = (value: unknown) => fields(value, "sessionId seedHashHex role state message txid action");
const demandMonitor = (value: unknown) => fields(value, "lastReceivedAtMs", {
  demands: each(value => fields(value, "requestMessageId requesterPublicKeyHex seedHashHex receivedAtMs expiresAtMs availability quoteStatus quotedAtMs quoteMessage")),
  network: value => fields(value, "channel subscriptionPhase error", { suppliers: each(value => fields(value, "supplierId name connectionState receiving subscribed error")) }),
});
function msControlResult(control: CoordinatorMsFileControl, value: unknown): unknown {
  switch (control.type) {
    case "collector.config.get": return fields(value, "defaultEndpoint enabled", { endpoints: copy });
    case "collector.status": return fields(value, "enabled pendingCount inflight lastSuccessAt lastError", { endpoints: copy });
    case "collector.health": return fields(value, "ok httpStatus status error");
    case "settings.get": return msSettings(value);
    case "bitfs.settings.get": return fields(value, "sellerRuntimeStatus", { sellerSettings, arbitrationServices: each(endpoint => fields(endpoint, "name publicKeyHex address")) });
    case "bitfs.settings.buyer.get": return buyerSettings(value);
    case "settings.readConcurrency.get": return fields(value, concurrencyFields);
    case "streamseed.program.follow": return fields(value, "streamIdHex followed requestMessageId demandIdHex demandDigestHex expiresAtMs");
    case "streamseed.node.read": return fields(value, "status nodeId blockLengths content");
    case "streamseed.control.sign": return value;
    case "streamseed.control.connect": return null;
    case "streamseed.node.stored": return null;
    case "bitfs.demand.publish": case "bitfs.demand.snapshot": return demand(value);
    case "bitfs.buyer.wallet": return value;
    case "bitfs.arbitration.test": return fields(value, "connected");
    case "bitfs.arbitration.list": return (value as unknown[]).map(arbitrationTask);
    case "bitfs.demands.monitor": return demandMonitor(value);
    case "bitfs.funding.pools.list": return (value as unknown[]).map(fundingPool);
    case "bitfs.purchase.tasks.list": return (value as unknown[]).map(purchaseTask);
    case "supplier.probe": return probe(value);
    case "app-authorizations.list": return (value as unknown[]).map(appAuthorization);
    case "approvals.pending": return (value as unknown[]).map(pendingApproval);
    default: return null;
  }
}
function msStatSource(value: unknown): unknown {
  const source = value as Row;
  const base = fields(source, "sourceId sourceKind supplierPublicKeyHex status");
  if (source.status === "absent" || source.status === "network-error") return base;
  if (source.status === "discovering") return { ...base, retryAfterMs: source.retryAfterMs };
  return { ...base, ...fields(source, "recommendedFilename fileSizeBytes mediaType minSeedPriceSatoshis maxSeedPriceSatoshis minFullBlockPriceSatoshis maxFullBlockPriceSatoshis") };
}
const satSupplier = (value: unknown) => fields(value, "supplierId name supplierPublicKeyHex enabled", { multiaddrs: copy });
const satOwner = (value: unknown) => fields(value, "ownerPublicKeyHex defaultPublishSupplierId", { receiveSupplierIds: copy });
const satSupplierView = (value: unknown) => fields(value, "supplierId name supplierPublicKeyHex connectionState inboxChannel lastErrorCode", { desiredChannels: copy, observedChannels: copy });
const satSettings = (value: unknown) => fields(value, "ownerPublicKeyHex supplierGeneration", { suppliers: each(satSupplier), ownerSettings: satOwner, supplierViews: each(satSupplierView) });
function satResult(operation: CoordinatorSatOperation, value: unknown): unknown {
  switch (operation.type) {
    case "admin.getSettings": return satSettings(value);
    case "admin.refreshSubscriptions": return fields(value, "", { channels: copy });
    case "service.publish": return fields(value, "requestIdHex");
    default: return null;
  }
}
const subscriptionStatus = (value: unknown) => fields(value, "channel phase errorCode errorMessage updatedAtMs");
const channelMessage = (value: unknown) => fields(value, "channel publisherPublicKeyHex messageId issuedAtMs expiresAtMs digestHex", { content: copy, rawMessage: copy, rawEnvelope: copy });
const privateChannelMessage = (value: unknown) => fields(value, "channel publisherPublicKeyHex messageId protocol issuedAtMs expiresAtMs digestHex", { content: copy, rawEnvelope: copy });
function channelResult(operation: CoordinatorChannelOperation, value: unknown): unknown {
  switch (operation.type) {
    case "publish": case "hash-request-publish": case "private-publish": return fields(value, "messageId", { signedMessage: copy });
    case "open-private-envelope": return fields(value, "channel protocol messageId publisherPublicKeyHex issuedAtMs expiresAtMs", { content: copy });
    case "subscription-set": return fields(value, "", { channels: copy, statuses: each(subscriptionStatus) });
    case "release": return null;
  }
}
const paymentPreview = (value: unknown) => fields(value, "paymentId clientRequestId planDigest appId appName origin publisherPublicKeyHex businessTotalSats changeAmountSats feeSats changeScriptHex", {
  outputs: each(value => fields(value, "vout scriptHex valueSats role")),
});
const transferPreview = (value: unknown) => fields(value, "previewId assetId network ownerPublicKeyHex recipientAddress amountSatoshis sendAll feeRateSatoshisPerKb estimatedFeeSatoshis serializedSizeBytes changeAddress rawTxHex txid managerAllocationId", {
  outputs: each(value => fields(value, "address scriptHex value role")), payment: paymentPreview,
  utxoBinding: value => fields(value, "resourceId seq"), paymentContext: value => fields(value, "channelId sessionId"),
  allocation: value => fields(value, "requestedSatoshis feeReserveSatoshis totalInputSatoshis changeSatoshis", { selected: each(value => fields(value, "txid vout value")) }),
});
const transferResult = (value: unknown) => fields(value, "status txid rawTxHex error submissionId attempts reason", { localInputClaimIds: copy });
const utxos = (value: unknown) => fields(value, "hasResult seq syncedAt", { funds: value => fields(value, "availableSats version") });
const broadcast = (value: unknown) => fields(value, "status reason currentSeq txid canonicalTxid providerReturnedTxidRaw providerReturnedTxidNormalized txidIntegrity providerId providerReference providerCode providerMessage");
function cryptoResult(value: unknown): CoordinatorCryptoResult {
  const source = value as CoordinatorCryptoResult;
  if (source.type === "deriveP2pkhAddress") return fields(source, "type address") as unknown as CoordinatorCryptoResult;
  if (source.type === "deriveCipherSiteKey") return fields(source, "type siteKeyHex") as unknown as CoordinatorCryptoResult;
  return fields(source, "type signatureHex format") as unknown as CoordinatorCryptoResult;
}
function resultFor(request: CoordinatorRpcRequest, value: unknown): unknown {
  switch (request.kind) {
    case "session.open": return bootstrap(value);
    case "vault.operation":
      switch (request.operation.type) {
        case "getCurrentKey": return value === undefined ? undefined : publicKey(value);
        case "sealLocalSecret": return sealedSecret(value);
        case "exportKeyHold": case "openLocalSecret": return copy(value);
        default: return value;
      }
    case "storage.control": return storageControlResult(request.control, value);
    case "storage.owner.data": return ownerResult(request.data, value);
    case "msfile.grant": case "storage.clear.root": return value;
    case "msfile.control": return msControlResult(request.control, value);
    case "msfile.data": return request.data.type === "stat" ? fields(value, "seedHashHex", { sources: each(msStatSource) }) : fields(value, "contentHashHex", { content: binary });
    case "window-p2p.executor.acquire": return fields(value, "leaseId sessionEpoch activePublicKeyHex");
    case "window-p2p.executor.identity.sign-noise": case "window-p2p.executor.identity.sign-peer-record": return fields(value, "signatureDer");
    case "sat.operation": return satResult(request.operation, value);
    case "channel.operation": return channelResult(request.operation, value);
    case "p2pkh.utxos.get": case "p2pkh.utxos.refresh": return utxos(value);
    case "p2pkh.provider-config.get": return copy(value);
    case "p2pkh.broadcast": return broadcast(value);
    case "p2pkh.payment.status": return projectP2pkhPaymentLookupResult(value as P2pkhPaymentLookupResult);
    case "p2pkh.transfer.execute": return fields(value, "status txid error submissionId localInputClaimIds attempts reason amountSatoshis feeSatoshis changeSatoshis serializedSizeBytes");
    case "p2pkh.transfer.prepare": return transferPreview(value);
    case "p2pkh.transfer.submit": return transferResult(value);
    case "p2pkh.protocol.command": return copy(value);
    default: return undefined;
  }
}
/** Publish the request's public view once, not a schema check of trusted results. */
export function projectCoordinatorResponse<R extends CoordinatorRpcRequest>(request: R, value: CoordinatorRpcResponse): CoordinatorRpcResponseForRequest<R> {
  const result: CoordinatorRpcResponse = { sessionEpoch: value.sessionEpoch, ack: ack(value.ack) };
  if (value.ack.status === "ok") {
    if (request.kind === "crypto") result.cryptoResult = cryptoResult(value.cryptoResult);
    else {
      const operationResult = resultFor(request, value.operationResult);
      if (Object.prototype.hasOwnProperty.call(value, "operationResult") || operationResult !== undefined) result.operationResult = operationResult;
    }
  }
  return result as CoordinatorRpcResponseForRequest<R>;
}
function responseEnvelope(value: unknown): CoordinatorRpcResponse {
  const source = value as CoordinatorRpcResponse;
  return { sessionEpoch: source.sessionEpoch, ack: ack(source.ack),
    ...(Object.prototype.hasOwnProperty.call(source, "operationResult") ? { operationResult: source.operationResult } : {}),
    ...(source.cryptoResult === undefined ? {} : { cryptoResult: cryptoResult(source.cryptoResult) }),
  };
}
function diagnosticContext(value: unknown): CoordinatorDiagnosticContext | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const refs: Record<string, string> = {};
  if (source.refs !== null && typeof source.refs === "object" && !Array.isArray(source.refs)) {
    for (const [key, item] of Object.entries(source.refs as Record<string, unknown>)) {
      if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u.test(key)) continue;
      if (typeof item === "string" && item.length <= 512) refs[key] = item;
    }
  }
  const result: CoordinatorDiagnosticContext = {
    ...(typeof source.traceId === "string" && source.traceId.length <= 128 ? { traceId: source.traceId } : {}),
    ...(typeof source.spanId === "string" && source.spanId.length <= 128 ? { spanId: source.spanId } : {}),
    ...(typeof source.parentSpanId === "string" && source.parentSpanId.length <= 128 ? { parentSpanId: source.parentSpanId } : {}),
    ...(typeof source.sessionId === "string" && source.sessionId.length <= 128 ? { sessionId: source.sessionId } : {}),
    ...(Object.keys(refs).length > 0 ? { refs } : {}),
  };
  return Object.keys(result).length > 0 ? result : undefined;
}
function rpcRequest(value: unknown): CoordinatorRpcRequest {
  const source = value as CoordinatorRpcRequest & { clientId?: string; requestId?: string; operationId?: string; callId?: string; peerId?: string };
  const { clientId: _client, requestId: _request, operationId: _operation, callId: _call, peerId, diagnostic: _diagnostic, ...body } = source;
  const diagnostic = diagnosticContext(_diagnostic);
  // The signed peer record's peerId is business content, not transport authority.
  return (source.kind === "window-p2p.executor.identity.sign-peer-record"
    ? { ...body, ...(diagnostic ? { diagnostic } : {}), peerId }
    : { ...body, ...(diagnostic ? { diagnostic } : {}) }) as CoordinatorRpcRequest;
}
const feePolicy = (value: unknown) => fields(value, "mode satoshisPerKb");
const feeRecommendation = (value: unknown) => fields(value, "fee_unit fee mempool_min_fee");
const feeSnapshot = (value: unknown) => fields(value, "network source effectiveSatoshisPerKb updatedAtMs lastAttemptAtMs error", { policy: feePolicy, recommendation: feeRecommendation });
function topicEvent(value: unknown): CoordinatorTopicEvent {
  const source = value as CoordinatorTopicEvent;
  const common = fields(source, "topic type sessionEpoch", { networkIdentity: value => fields(value, "bsvNetwork publicKeyHex") });
  let payload: Row;
  switch (source.topic) {
    case "session.state": payload = fields(source, "sessionRevision runGeneration walletGeneration cause vaultStatus screenMasked screenMaskTotalMs screenMaskStartedAtMs activePublicKeyHex autoLockTimeoutMs", {
      activeKeyIdentity: keyIdentity, authorityRecovery: recovery, storageIoOwnerPeer: storageOwner,
    }); break;
    case "background.snapshot": payload = fields(source, "backgroundSnapshotRevision", { snapshots: each(task), scheduleSettings: schedule }); break;
    case "worker.units": payload = fields(source, "authorityInstanceId workerUnitRevision", { units: each(workerUnit) }); break;
    case "asset.data-changed": payload = fields(source, "providerId publicKeyHex assetDataRevision", { kinds: copy, utxoSeqs: value => fields(value, "main test") }); break;
    case "storage.state": payload = fields(source, "storageRevision status walletGeneration", { authorityRecovery: recovery, summary: storageSummary, activity: value => fields(value, "reads writes") }); break;
    case "msfile.state": payload = fields(source, `msfileRevision status supplierGeneration sellerRuntimeStatus buyerMaxFullBlockPriceSatoshis ${concurrencyFields}`, { globalSettings: price, sellerSettings, pendingApprovals: each(pendingApproval) }); break;
    case "sat.events": payload = fields(source, "satRevision", { event: value => fields(value, "type", { event: value => fields(value, "deliveryId ingressSupplierId channel requestIdHex receivedAtMs", { contentJson: copy }) }) }); break;
    case "channel.events": payload = fields(source, "channelRevision", { publicMessage: channelMessage, privateMessage: privateChannelMessage, subscriptionStatus, subscriptionStatuses: each(subscriptionStatus) }); break;
    case "chain.height": payload = fields(source, "chainHeightRevision", { chainHeight: value => fields(value, "height blockHash network available updatedAtMs revision") }); break;
    case "chain.fees": payload = fields(source, "chainFeeRevision", { chainFees: value => fields(value, "", { main: feeSnapshot, test: feeSnapshot }) }); break;
  }
  return { ...common, ...payload } as unknown as CoordinatorTopicEvent;
}
function transfers(value: unknown): readonly Transferable[] {
  const output: Transferable[] = [];
  const seen = new Set<object>();
  const visit = (item: unknown): void => {
    if (item === null || typeof item !== "object" || seen.has(item)) return;
    seen.add(item);
    if (item instanceof ArrayBuffer) { output.push(item); return; }
    if (ArrayBuffer.isView(item)) { if (item.buffer instanceof ArrayBuffer) visit(item.buffer); return; }
    if (typeof MessagePort !== "undefined" && item instanceof MessagePort) { output.push(item); return; }
    for (const child of Object.values(item)) visit(child);
  };
  visit(value);
  return output;
}
export const COORDINATOR_RPC_CAPABILITY = defineCapability<CoordinatorRpcRequest, CoordinatorRpcResponse>({
  kind: "rpc", id: "keymaster.coordinator.rpc", version: "1",
  request: { parse: rpcRequest }, response: { parse: responseEnvelope }, transfer: { request: transfers, response: transfers },
});
export const COORDINATOR_TOPIC_STREAM_CAPABILITY = defineCapability<CoordinatorTopicSubscription, CoordinatorTopicEvent>({
  kind: "stream", id: "keymaster.coordinator.events", version: "1",
  request: { parse(value: unknown) { return { topics: [...new Set((value as CoordinatorTopicSubscription).topics)] }; } },
  item: { parse: topicEvent }, transfer: { request: transfers, item: transfers },
});
export const COORDINATOR_OWNER_STORAGE_RPC_CAPABILITY = defineCapability<CoordinatorOwnerStorageData, CoordinatorOwnerStorageResult>({
  kind: "rpc", id: "coordinator.owner-storage", version: "1.0.0",
  request: { parse: value => copy(value) as CoordinatorOwnerStorageData }, response: { parse: value => ownerDataResponse(value) as CoordinatorOwnerStorageResult },
  transfer: { request: transfers, response: transfers },
});
export const COORDINATOR_CRYPTO_RPC_CAPABILITY = defineCapability<CoordinatorCryptoOperation, CoordinatorCryptoResult>({
  kind: "rpc", id: "coordinator.crypto", version: "1.0.0",
  request: { parse: value => copy(value) as CoordinatorCryptoOperation }, response: { parse: cryptoResult },
});
export const COORDINATOR_RUNTIME_CAPABILITIES = Object.freeze([
  COORDINATOR_RPC_CAPABILITY, COORDINATOR_TOPIC_STREAM_CAPABILITY, COORDINATOR_OWNER_STORAGE_RPC_CAPABILITY,
  COORDINATOR_CRYPTO_RPC_CAPABILITY,
] as const);
