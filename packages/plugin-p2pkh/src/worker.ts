import { ownDatabase } from "@keymaster/runtime/storage";
import { BITFS_FUNDING } from "./public/funding.js";
import { createBitfsFunding } from "./internal/funding.js";
import { assemblePlugin, bindApi } from "webloom-framework";
import contract from "./public/worker.js";
import {
  VAULT_WALLET_STATE_CAPABILITY,
  VAULT_WORKER_CRYPTO_CAPABILITY, WOC_CAPABILITY, WOC_WORKER_BROADCAST_CAPABILITY,
  P2PKH_WORKER_TRANSFER_CAPABILITY,
  requireUnlockedWalletIdentity,
  type PluginDatabaseConnection, type VaultWalletState, type VaultWorkerCrypto, type WocService,
  type WocWorkerBroadcastService, type P2pkhProviderRegistry, type WorkerTaskRegistrar,
} from "@keymaster/contracts";
import { createP2pkhProviderRegistry, createP2pkhUtxoSnapshotStore, type P2pkhUtxoSnapshotStore } from "./coordinator.js";
import { createWorkerTransferRuntime, type WorkerTransferDependencies } from "./workerTransferRuntime.js";
import { createP2pkhWorkerTaskDefinitions } from "./p2pkhWorkerTasks.js";
import { createP2pkhUtxoManager } from "./p2pkhUtxoManager.js";
import { createP2pkhSubmissionRuntime } from "./p2pkhSubmissionRuntime.js";
import { purgeRetiredForumProtocolData } from "./retiredForumCleanup.js";

interface InstanceBinding {
  database: PluginDatabaseConnection;
  walletState: VaultWalletState;
  crypto: VaultWorkerCrypto;
  assertActive(): void;
}

export interface P2pkhWorkerPorts {
  transfer: WorkerTransferDependencies;
  tasks: WorkerTaskRegistrar;
  registerProviders(registry: P2pkhProviderRegistry, broadcast: WocWorkerBroadcastService): void;
  snapshotSource(query: WocService): WocService;
  resetSettings(): void;
  refresh(signal: AbortSignal, database: PluginDatabaseConnection, assertActive: () => void): Promise<{ main?: number; test?: number }>;
  emit(kinds: import("@keymaster/contracts").AssetDataChangedEvent["kinds"], utxoSeqs?: { main?: number; test?: number }): void;
}

/** Provider、snapshot 和 borrowed handles 归 P2PKH，不由 Host 保存。 */
interface WorkerUtxoSeqEvent {
  /** 序号归属 owner（压缩公钥 hex，小写）。 */
  ownerPublicKeyHex: string;
  /** 网络：main=主网，test=测试网。 */
  network: "main" | "test";
  /** 最新快照序号。 */
  seq: number;
}
export function createP2pkhWorkerRuntime(ports: P2pkhWorkerPorts) {
  const workerUtxoSeqListeners = new Set<(event: WorkerUtxoSeqEvent) => void>();
  function subscribeWorkerUtxoSeq(listener: (event: WorkerUtxoSeqEvent) => void): () => void {
    workerUtxoSeqListeners.add(listener);
    return () => workerUtxoSeqListeners.delete(listener);
  }
  function publishWorkerUtxoSeq(event: WorkerUtxoSeqEvent): void {
    for (const listener of [...workerUtxoSeqListeners]) {
      try {
        listener(event);
      } catch {
        // 观察者失败不能影响快照提交。
      }
    }
  }
  let registry: P2pkhProviderRegistry | undefined;
  let snapshots: P2pkhUtxoSnapshotStore | undefined;
  let binding: InstanceBinding | undefined;
  let query: WocService | undefined;
  const transfer = createWorkerTransferRuntime(ports.transfer);
  async function initialize(source: WocService, broadcast: WocWorkerBroadcastService) {
    registry = createP2pkhProviderRegistry();
    ports.registerProviders(registry, broadcast);
    const own = binding;
    if (!own) throw new Error("Manager projection requires an active P2PKH binding");
    const assertActive = () => { own.assertActive(); if (binding !== own) throw new Error("P2PKH manager projection revoked"); };
    const manager = createP2pkhUtxoManager({ connection: own.database });
    // 退役论坛统一清理：数据库行+manager 同一次受控清理，普通转账/协议业务激活前完成；失败抛错阻断，不静默。
    await purgeRetiredForumProtocolData(own.database);
    snapshots = createP2pkhUtxoSnapshotStore({ woc: ports.snapshotSource(source), manager, assertActive });
  }
  const plugin = assemblePlugin(contract, "shared-worker", async context => {
    const own: InstanceBinding = {
      // 连接归装配调度：本单元只持有绑定结果，dispose 时不关闭连接。
      database: await ownDatabase(context.consumer, context.scope),
      walletState: context.capability(VAULT_WALLET_STATE_CAPABILITY).bind(context.consumer, context.scope),
      crypto: context.capability(VAULT_WORKER_CRYPTO_CAPABILITY), assertActive: () => context.scope.assertActive(),
    };
    binding = own;
    query = context.capability(WOC_CAPABILITY);
    await initialize(query, context.capability(WOC_WORKER_BROADCAST_CAPABILITY));
    const ownedRegistry = registry;
    const ownedSnapshots = snapshots;
    const ownedSubmissions = createP2pkhSubmissionRuntime(own.database);
    let released: ReturnType<typeof transfer.release> | undefined;
    context.scope.onRevoke(() => {
      if (binding !== own) return;
      binding = undefined;
      released = transfer.release();
      ownedSubmissions.dispose();
      if (registry === ownedRegistry) registry = undefined;
      if (snapshots === ownedSnapshots) { snapshots?.clearAll(); snapshots = undefined; }
      query = undefined;
      ports.resetSettings();
    });
    context.onDispose(async () => { await Promise.allSettled([released?.starting, released?.protocolStarting]); });
    const transferBinding = bindApi(P2PKH_WORKER_TRANSFER_CAPABILITY, Object.freeze({
      async getService() {
        context.scope.assertActive();
        const service = await transfer.ensure();
        context.scope.assertActive();
        const identity = Object.freeze({ ...requireUnlockedWalletIdentity(own.walletState.snapshot()) });
        return Object.freeze({
          identity,
          async transfer(input: Parameters<typeof service.transfer>[0]) { context.scope.assertActive(); const result = await service.transfer(input); context.scope.assertActive(); return result; },
          async getPaymentStatus(input: Parameters<typeof service.getPaymentStatus>[0]) { context.scope.assertActive(); const result = await service.getPaymentStatus(input); context.scope.assertActive(); return result; },
          async prepareTransfer(input: Parameters<typeof service.prepareTransfer>[0]) { context.scope.assertActive(); const result = await service.prepareTransfer(input); context.scope.assertActive(); return result; },
          async cancelTransfer(previewId: string) { context.scope.assertActive(); return service.cancelTransfer!(previewId); },
          async commitPayment(...args: Parameters<NonNullable<typeof service.commitPayment>>) {
            context.scope.assertActive();
            return service.commitPayment!(...args);
          },
          async retryPayment(paymentId: string) {
            context.scope.assertActive();
            return service.retryPayment!(paymentId);
          },
          async submitTransfer(preview: unknown) { context.scope.assertActive(); const result = await service.submitTransfer(preview as Parameters<typeof service.submitTransfer>[0]); context.scope.assertActive(); return result; },
        });
      },
    }));
    const network = () => {
      const identity = own.walletState.snapshot().activeKeyIdentity;
      if (!identity) throw new Error("P2PKH network identity unavailable");
      return identity.bsvNetwork;
    };
    const definitions = createP2pkhWorkerTaskDefinitions({
      walletState: own.walletState, woc: query, database: own.database,
      isNetworkEnabled: candidate => candidate === network(), loadSettings: ports.transfer.loadSettings,
      refreshUtxos: signal => ports.refresh(signal, own.database, own.assertActive), emitDataChanged: ports.emit,
    });
    for (const task of definitions) {
      const registration = await ports.tasks.register(task, own.assertActive);
      context.scope.onRevoke(registration.revoke);
      context.onDispose(registration.dispose);
    }
    return [transferBinding, bindApi(BITFS_FUNDING, createBitfsFunding(transfer, () => context.scope.assertActive()))];
  });
  return {
    subscribeUtxoSeq: subscribeWorkerUtxoSeq, publishUtxoSeq: publishWorkerUtxoSeq, plugin, transfer, initialize, registry: () => registry, snapshots: () => snapshots, binding: () => binding, query: () => query,
    reset() { if (binding) createP2pkhSubmissionRuntime(binding.database).dispose(); transfer.release(); registry = undefined; snapshots?.clearAll(); snapshots = undefined; binding = undefined; query = undefined; },
  };
}

export { createBitfsFunding };
export { createP2pkhWorkerOperations } from "./workerOperations.js";
