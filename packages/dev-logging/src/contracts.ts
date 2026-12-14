/**
 * Contract event catalogue.
 *
 * Diagnostic events may change with implementation details. Contract events
 * are the long-lived observation surface used by E2E and AI investigations:
 * names and semantics must stay stable, and every change needs a migration
 * decision. Keep this file small and grow it only with events that have real
 * consumers.
 */

import type { LogLevel } from "./protocol.ts";

export interface ContractEventDefinition<Details> {
  readonly source: string;
  readonly event: string;
  readonly level: LogLevel;
  readonly description: string;
  /** Type-only marker; never read at runtime. */
  readonly __details?: Details;
}

function define<Details>(
  source: string,
  event: string,
  level: LogLevel,
  description: string,
): ContractEventDefinition<Details> {
  return { source, event, level, description };
}

export interface WalletSessionDetails {
  readonly previous?: string;
  readonly current?: string;
  readonly reason?: string;
  readonly walletGeneration?: string;
  readonly sessionEpoch?: string;
  readonly ownerPublicKeyHex?: string;
}

export interface PluginRuntimeDetails {
  readonly pluginId: string;
  readonly unitId?: string;
  readonly instanceId?: string;
  readonly runtime?: string;
  readonly error?: unknown;
}

export interface UtxoSelectionDetails {
  /** Business amount requested by the caller. Omitted for request-all. */
  readonly requiredAmount?: number | string;
  /** Actual sum of selected UTXO inputs (not the payment amount). */
  readonly selectedAmount?: number | string;
  /** Spendable balance immediately before selection. */
  readonly availableAmountBefore?: number | string;
  /** Spendable balance immediately after selection. */
  readonly availableAmountAfter?: number | string;
  /** Kernel-calculated fee for a fixed-amount request. */
  readonly feeSats?: number | string;
  /** Kernel-calculated change for a fixed-amount request. */
  readonly changeSats?: number | string;
  readonly selectedCount?: number;
  readonly candidateCount?: number;
  readonly filteredCount?: number;
  readonly reason?: string;
}

export interface P2pkhTransferDetails {
  readonly transferId?: string;
  readonly allocationId?: string;
  readonly submissionId?: string;
  readonly txid?: string;
  readonly amount?: number | string;
  readonly fee?: number | string;
  readonly change?: number | string;
  readonly network?: string;
  readonly status?: string;
  readonly error?: unknown;
}

export interface P2pkhBroadcastDetails {
  readonly txid?: string;
  readonly submissionId?: string;
  readonly providerId?: string;
  readonly status?: string;
  readonly statusText?: string;
  readonly code?: string;
  readonly error?: unknown;
}

export interface WocRequestDetails {
  readonly network?: string;
  readonly path?: string;
  readonly method?: string;
  readonly status?: number;
  readonly durationMs?: number;
  readonly attempt?: number;
  readonly error?: unknown;
}

export interface BitfsPurchaseDetails {
  readonly purchaseId?: string;
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly seedHashHex?: string;
  readonly poolId?: string;
  readonly amount?: number | string;
  readonly blockCount?: number;
  readonly paymentRounds?: number;
  readonly fileSizeBytes?: number;
  readonly error?: unknown;
}

export interface MsFileStoreDetails {
  readonly seedHashHex?: string;
  readonly fileName?: string;
  readonly byteLength?: number;
  readonly status?: string;
  readonly error?: unknown;
}

export interface SchedulerTaskDetails {
  readonly seedHash?: string;
  readonly taskId?: string;
  readonly eventId?: string;
  readonly commandId?: string;
  readonly revision?: number;
  readonly state?: string;
  readonly pendingCommandIds?: readonly string[];
}

export interface ConnectRequestDetails {
  readonly applicationKey?: string;
  readonly connectionId?: string;
  readonly requestId?: string;
  readonly decision?: string;
  readonly method?: string;
  readonly error?: unknown;
}

export interface SatConnectionDetails {
  readonly supplierId?: string;
  readonly attempt?: number;
  readonly error?: unknown;
}

/**
 * Wire identity is `source` + `event`. The catalogue key includes both so a
 * collision across modules is impossible.
 */
export const CONTRACT_EVENTS = {
  "keymaster.wallet:session.opened": define<WalletSessionDetails>(
    "keymaster.wallet", "session.opened", "info",
    "A wallet observer session became active.",
  ),
  "keymaster.wallet:session.locked": define<WalletSessionDetails>(
    "keymaster.wallet", "session.locked", "info",
    "The active wallet session was locked or revoked.",
  ),
  "keymaster.wallet:session.unlocked": define<WalletSessionDetails>(
    "keymaster.wallet", "session.unlocked", "info",
    "A wallet session was unlocked and is ready for business operations.",
  ),
  "runtime.plugins:unit.ready": define<PluginRuntimeDetails>(
    "runtime.plugins", "unit.ready", "info",
    "A plugin runtime unit reached the ready state.",
  ),
  "runtime.plugins:unit.failed": define<PluginRuntimeDetails>(
    "runtime.plugins", "unit.failed", "error",
    "A plugin runtime unit failed to start or became unavailable.",
  ),
  "keymaster.utxo:selection.started": define<UtxoSelectionDetails>(
    "keymaster.utxo", "selection.started", "info",
    "UTXO selection started for a funding operation.",
  ),
  "keymaster.utxo:selection.completed": define<UtxoSelectionDetails>(
    "keymaster.utxo", "selection.completed", "info",
    "UTXO selection completed with the chosen amount and inputs.",
  ),
  "keymaster.utxo:selection.failed": define<UtxoSelectionDetails>(
    "keymaster.utxo", "selection.failed", "error",
    "UTXO selection could not satisfy the requested amount.",
  ),
  "keymaster.p2pkh:transfer.completed": define<P2pkhTransferDetails>(
    "keymaster.p2pkh", "transfer.completed", "info",
    "A P2PKH transfer completed and produced a broadcast result.",
  ),
  "keymaster.p2pkh:transfer.failed": define<P2pkhTransferDetails>(
    "keymaster.p2pkh", "transfer.failed", "error",
    "A P2PKH transfer failed before a successful broadcast result.",
  ),
  "keymaster.p2pkh.broadcast:provider.completed": define<P2pkhBroadcastDetails>(
    "keymaster.p2pkh.broadcast", "provider.completed", "info",
    "A broadcast provider returned a successful result.",
  ),
  "keymaster.p2pkh.broadcast:provider.failed": define<P2pkhBroadcastDetails>(
    "keymaster.p2pkh.broadcast", "provider.failed", "error",
    "A broadcast provider failed or returned an unknown dispatch result.",
  ),
  "keymaster.woc:http.completed": define<WocRequestDetails>(
    "keymaster.woc", "http.completed", "debug",
    "A WoC HTTP request completed.",
  ),
  "keymaster.woc:http.failed": define<WocRequestDetails>(
    "keymaster.woc", "http.failed", "warn",
    "A WoC HTTP request failed before a usable response.",
  ),
  "keymaster.bitfs:buyer.purchase.completed": define<BitfsPurchaseDetails>(
    "keymaster.bitfs", "buyer.purchase.completed", "info",
    "A BitFS buyer purchase completed and the file is available locally.",
  ),
  "keymaster.bitfs:buyer.purchase.failed": define<BitfsPurchaseDetails>(
    "keymaster.bitfs", "buyer.purchase.failed", "error",
    "A BitFS buyer purchase failed or ended without a usable file.",
  ),
  "keymaster.bitfs:seller.sale.completed": define<BitfsPurchaseDetails>(
    "keymaster.bitfs", "seller.sale.completed", "info",
    "A BitFS seller sale completed settlement.",
  ),
  "keymaster.bitfs:seller.sale.failed": define<BitfsPurchaseDetails>(
    "keymaster.bitfs", "seller.sale.failed", "error",
    "A BitFS seller sale failed or ended in an unresolved settlement.",
  ),
  "keymaster.msfile:file.stored": define<MsFileStoreDetails>(
    "keymaster.msfile", "file.stored", "info",
    "A file was committed to local MSFile storage.",
  ),
  "keymaster.scheduler:task.started": define<SchedulerTaskDetails>(
    "keymaster.scheduler", "task.started", "debug",
    "The trade scheduler accepted a task event.",
  ),
  "keymaster.scheduler:task.completed": define<SchedulerTaskDetails>(
    "keymaster.scheduler", "task.completed", "debug",
    "The trade scheduler committed a task event.",
  ),
  "connect:request.approved": define<ConnectRequestDetails>(
    "connect", "request.approved", "info",
    "A Connect request was approved.",
  ),
  "connect:request.denied": define<ConnectRequestDetails>(
    "connect", "request.denied", "info",
    "A Connect request was denied.",
  ),
  "keymaster.sat:connection.ready": define<SatConnectionDetails>(
    "keymaster.sat", "connection.ready", "info",
    "A SatSubscription supplier connection became ready.",
  ),
  "keymaster.sat:connection.failed": define<SatConnectionDetails>(
    "keymaster.sat", "connection.failed", "warn",
    "A SatSubscription supplier connection failed or paused.",
  ),
} as const;

export type ContractEventKey = keyof typeof CONTRACT_EVENTS;
export type ContractEventDetails<K extends ContractEventKey> =
  (typeof CONTRACT_EVENTS)[K] extends ContractEventDefinition<infer Details> ? Details : never;

/**
 * Definitions above are the intended long-lived observation surface. Only
 * events in this set currently have a product emission point; consumers must
 * not assume every catalog entry is observable yet.
 */
export const EMITTED_CONTRACT_EVENTS = new Set<ContractEventKey>([
  "keymaster.utxo:selection.started",
  "keymaster.utxo:selection.completed",
  "keymaster.utxo:selection.failed",
  "keymaster.p2pkh:transfer.completed",
  "keymaster.p2pkh:transfer.failed",
  "keymaster.p2pkh.broadcast:provider.completed",
  "keymaster.p2pkh.broadcast:provider.failed",
  "keymaster.bitfs:buyer.purchase.completed",
  "keymaster.bitfs:buyer.purchase.failed",
]);

export function isContractEventEmitted(key: ContractEventKey): boolean {
  return EMITTED_CONTRACT_EVENTS.has(key);
}

export function isContractEventKey(value: string): value is ContractEventKey {
  return Object.prototype.hasOwnProperty.call(CONTRACT_EVENTS, value);
}
