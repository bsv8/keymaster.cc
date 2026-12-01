import type { WindowP2pExecutorBridge } from "@keymaster/contracts/window-p2p";
import {
  defineBuiltinWorkerPlugin, WOC_CAPABILITY, WOC_WORKER_BROADCAST_CAPABILITY,
  STORAGE_FILE_CLIENTS_CAPABILITY, VAULT_WALLET_STATE_CAPABILITY, MSFILE_SERVICE_CAPABILITY,
  type BorrowedModuleFileStore, type WocWorkerChainPort, type MsFileStreamSeedProgramSnapshot, type MsFileStreamSeedReadResult,
} from "@keymaster/contracts";
import { createMsFileWorkerBitfsService } from "./msfileWorkerBitfsService.js";
import { createConnectContent } from "./connectContent.js";
import type { MsFileServiceImpl } from "./msfileService.js";
import type { MsFileP2pLaneOperation } from "./executorTransport.js";

export function createMsfileWorkerPlugin(ports: {
  bridge: WindowP2pExecutorBridge;
  refreshSellerIndex(hash: string, signal?: AbortSignal): Promise<void>;
  bindBridge(bridge: () => WindowP2pExecutorBridge | undefined): () => void;
  bindChain(access: () => WocWorkerChainPort | undefined): () => void;
  start(instanceId: string, stores: { ownerPublicKeyHex: string; settings: BorrowedModuleFileStore; appSettings: BorrowedModuleFileStore }, assertActive: () => void): Promise<{ service: MsFileServiceImpl; revoke(): void; dispose(): Promise<void> }>;
  control(control: Extract<import("@keymaster/contracts").CoordinatorMsFileControl, { type: "bitfs.demand.snapshot" | "streamseed.node.read" }>,
    identity: { instanceId: string; sessionEpoch: string }, signal: AbortSignal): Promise<unknown>;
}) {
  return defineBuiltinWorkerPlugin("msfile", [MSFILE_SERVICE_CAPABILITY], async context => {
    const offBridge = ports.bindBridge(() => { context.scope.assertActive(); return ports.bridge; });
    context.scope.onRevoke(offBridge);
    const unbind = ports.bindChain(() => {
      context.scope.assertActive();
      const query = context.optionalCapability(WOC_CAPABILITY);
      const broadcast = context.optionalCapability(WOC_WORKER_BROADCAST_CAPABILITY);
      return query && broadcast ? { ...query, broadcast: broadcast.broadcast.bind(broadcast) } : undefined;
    });
    context.scope.onRevoke(unbind);
    const files = context.capability(STORAGE_FILE_CLIENTS_CAPABILITY);
    const wallet = context.capability(VAULT_WALLET_STATE_CAPABILITY).bind(context.consumer, context.scope);
    const identity = wallet.snapshot();
    const ownerPublicKeyHex = identity.activePublicKeyHex;
    if (!ownerPublicKeyHex) throw new Error("MSFile requires an active owner");
    const runtime = await ports.start(context.instanceId, { ownerPublicKeyHex, settings: files.bind(context.consumer, context.scope, ""), appSettings: files.bind(context.consumer, context.scope, "app-settings") }, () => context.scope.assertActive());
    context.scope.onRevoke(runtime.revoke);
    context.onDispose(runtime.dispose);
    const assertOwner = () => {
      context.scope.assertActive();
      const current = wallet.snapshot();
      if (current.status !== "unlocked" || current.activePublicKeyHex !== ownerPublicKeyHex || current.sessionEpoch !== identity.sessionEpoch) throw new Error("MSFile owner session revoked");
    };
    const store = files.bind(context.consumer, context.scope, "");
    const connectContent = createConnectContent(store, ports.bridge, () => {
      const state = runtime.service.describeState();
      return state.sellerRuntimeStatus === "ready" || state.sellerRuntimeStatus === "selling";
    }, ports.refreshSellerIndex);
    const service = createMsFileWorkerBitfsService(runtime.service, async control => {
      assertOwner();
      const result = await ports.control(control, { instanceId: context.instanceId, sessionEpoch: identity.sessionEpoch }, context.scope.signal);
      assertOwner();
      return result as import("@keymaster/contracts").MsFileBitfsDemandSnapshot | undefined;
    }, assertOwner, connectContent, {
      async follow(streamIdHex, enabled) {
        assertOwner();
        const result = await ports.bridge.request({ type: "lane", laneId: "msfile",
          operation: { type: "streamseed-connect-follow", streamIdHex, enabled } satisfies MsFileP2pLaneOperation,
        }, context.scope.signal) as MsFileStreamSeedProgramSnapshot;
        assertOwner();
        return result;
      },
      async read(streamIdHex, nodeId, offset, length, signal) {
        assertOwner();
        const result = await ports.control({ type: "streamseed.node.read", streamIdHex, nodeId, offset, length },
          { instanceId: context.instanceId, sessionEpoch: identity.sessionEpoch },
          signal ? AbortSignal.any([signal, context.scope.signal]) : context.scope.signal) as MsFileStreamSeedReadResult;
        assertOwner();
        return result;
      },
    });
    context.provide(MSFILE_SERVICE_CAPABILITY, service);
  });
}

export { productArbitrationServices } from "./builtinArbitration.js";

export { createMsFileWorkerLifecycle, type MsFileWorkerStores } from "./workerLifecycle.js";

export { createMsFileWorkerRequests } from "./workerRequests.js";

export { createMsFileWorkerProjection } from "./workerProjection.js";
