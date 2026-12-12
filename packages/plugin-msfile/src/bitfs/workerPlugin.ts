import type { WindowP2pExecutorBridge } from "@keymaster/contracts/window-p2p";
import {
  BITFS_CONNECT_SERVICE_CAPABILITY, MSFILE_CONNECT_FILES_CAPABILITY, STORAGE_FILE_CLIENTS_CAPABILITY,
  VAULT_WALLET_STATE_CAPABILITY, WOC_CAPABILITY, WOC_WORKER_BROADCAST_CAPABILITY, defineBuiltinWorkerPlugin,
  type BorrowedModuleFileStore, type CoordinatorMsFileControl, type MsFileStreamSeedProgramSnapshot,
  type MsFileStreamSeedReadResult, type WocWorkerChainPort,
} from "@keymaster/contracts";
import { createBitfsConnectOperations } from "../connectContent.js";

export function createBitfsWorkerPlugin(ports: {
  bridge: WindowP2pExecutorBridge;
  bindChain(access: () => WocWorkerChainPort | undefined): () => void;
  bindStores(settings: BorrowedModuleFileStore, journal: BorrowedModuleFileStore): () => void;
  sellerReady(): boolean;
  contentStored(hash: string, signal: AbortSignal): Promise<void>;
  getBuyerSettings(): Promise<import("@keymaster/contracts").MsFileBitfsBuyerSettings>;
  start(owner: string, signal: AbortSignal): Promise<void>;
  stop(): void;
  control(control: Extract<CoordinatorMsFileControl, { type: "streamseed.node.read" }>,
    identity: { instanceId: string; sessionEpoch: string }, signal: AbortSignal): Promise<unknown>;
}) {
  return defineBuiltinWorkerPlugin("bitfs", [BITFS_CONNECT_SERVICE_CAPABILITY], async context => {
    const files = context.capability(STORAGE_FILE_CLIENTS_CAPABILITY);
    const wallet = context.capability(VAULT_WALLET_STATE_CAPABILITY).bind(context.consumer, context.scope).snapshot();
    if (!wallet.activePublicKeyHex) throw new Error("BitFS requires an active owner");
    const releaseFiles = ports.bindStores(files.bind(context.consumer, context.scope, ""), files.bind(context.consumer, context.scope, "journal"));
    const releaseChain = ports.bindChain(() => {
      context.scope.assertActive();
      const query = context.optionalCapability(WOC_CAPABILITY);
      const broadcast = context.optionalCapability(WOC_WORKER_BROADCAST_CAPABILITY);
      return query && broadcast ? { ...query, broadcast: broadcast.broadcast.bind(broadcast) } : undefined;
    });
    context.scope.onRevoke(() => {
      ports.stop();
      releaseChain();
      releaseFiles();
    });
    const offStored = context.capability(MSFILE_CONNECT_FILES_CAPABILITY).subscribeStored(hash => {
      if (ports.sellerReady()) void ports.contentStored(hash, context.scope.signal).catch(error => {
        if (!context.scope.signal.aborted) console.warn("[bitfs] index update failed", error);
      });
    });
    context.scope.onRevoke(offStored);
    await ports.start(wallet.activePublicKeyHex, context.scope.signal);
    context.scope.assertActive();
    const connect = createBitfsConnectOperations(ports.bridge, ports.sellerReady, context.scope.signal);
    context.provide(BITFS_CONNECT_SERVICE_CAPABILITY, Object.freeze({
      ...connect,
      getBuyerSettings: async () => {
        const settings = await ports.getBuyerSettings();
        context.scope.assertActive();
        return settings;
      },
      stream: Object.freeze({
        async follow(streamIdHex: string, enabled: boolean) {
          const result = await ports.bridge.request({ type: "lane", laneId: "bitfs",
            operation: { type: "streamseed-connect-follow", streamIdHex, enabled },
          }, context.scope.signal) as MsFileStreamSeedProgramSnapshot;
          context.scope.assertActive();
          return result;
        },
        async read(streamIdHex: string, nodeId: string, offset: number, length: number, signal?: AbortSignal) {
          const result = await ports.control({ type: "streamseed.node.read", streamIdHex, nodeId, offset, length },
            { instanceId: context.instanceId, sessionEpoch: wallet.sessionEpoch },
            signal ? AbortSignal.any([signal, context.scope.signal]) : context.scope.signal) as MsFileStreamSeedReadResult;
          context.scope.assertActive();
          return result;
        },
      }),
    }));
  });
}
