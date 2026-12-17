import type { PluginDatabaseConnection, CoordinatorResponse, P2pkhUtxoSnapshotResult, AssetDataChangedEvent } from "@keymaster/contracts";
import { createP2pkhStateRepository, openP2pkhStateRepository } from "./storage/p2pkhStateRepository.js";
import type { P2pkhUtxoSnapshotStore } from "./p2pkhUtxoSnapshot.js";

type SnapshotInput = { ownerPublicKeyHex: string; network: "main" | "test" };
export async function readWorkerP2pkhResource(connection: PluginDatabaseConnection, input: SnapshotInput) {
  const repository = createP2pkhStateRepository(await openP2pkhStateRepository(connection));
  return repository.getResource(`p2pkh:${input.network}`);
}
interface SnapshotPorts {
  database: PluginDatabaseConnection;
  snapshots?: P2pkhUtxoSnapshotStore;
  assertFresh(): void;
  epoch(): string;
  publish(event: Omit<AssetDataChangedEvent, "topic" | "assetDataRevision" | "sessionEpoch">): void;
}
/** P2PKH owns snapshot lookup and refresh; each await remains tied to one store/session. */
export async function executeWorkerP2pkhSnapshot(requestId: string, input: SnapshotInput, refresh: boolean, ports: SnapshotPorts): Promise<CoordinatorResponse> {
  ports.assertFresh();
  const resource = await readWorkerP2pkhResource(ports.database, input);
  ports.assertFresh();
  const snapshots = ports.snapshots;
  if (!resource || !snapshots) return { requestId, sessionEpoch: ports.epoch(), ack: { status: "ok" }, operationResult: { hasResult: false, funds: null, seq: null, syncedAt: null } satisfies P2pkhUtxoSnapshotResult };
  try {
    const snapshot = refresh ? await snapshots.refresh(resource) : await snapshots.get(resource);
    ports.assertFresh();
    // Projection has already passed the manager's occupation/protection rules.
    const result = snapshot;
    ports.assertFresh();
    if (refresh) ports.publish({ type: "asset.data-changed", providerId: "p2pkh", publicKeyHex: input.ownerPublicKeyHex, kinds: ["utxo", "balance"], ...(result.hasResult ? { utxoSeqs: { [input.network]: result.seq } } : {}) });
    return { requestId, sessionEpoch: ports.epoch(), ack: { status: "ok" }, operationResult: result };
  } catch (error) {
    // Refresh failure does not replace prior manager facts or clear signed responsibilities.
    const message = error instanceof Error ? error.message : String(error);
    return { requestId, sessionEpoch: ports.epoch(), ack: { status: "error", message: `P2PKH UTXO snapshot ${refresh ? "refresh" : "read"} failed: ${message}` } };
  }
}
