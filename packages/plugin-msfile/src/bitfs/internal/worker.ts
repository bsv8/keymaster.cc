import { BITFS_FUNDING } from "@keymaster/plugin-p2pkh/public/funding";
import { BITFS_FILE_SETTINGS } from "../../msfile/public/bitfs.js";
import type { createBitfsBindings } from "./bindings.js";
import type { createBitfsWorkerRuntime } from "../workerRuntime.js";
import { assemblePlugin, bindApi } from "webloom-framework";
import contract from "../public/worker.js";
import type { WindowP2pExecutorBridge } from "@keymaster/contracts/window-p2p";
import {
  CHAIN_HEIGHT_READER_CAPABILITY, BITFS_CONNECT_SERVICE_CAPABILITY, MSFILE_CONNECT_FILES_CAPABILITY, STORAGE_FILE_CLIENTS_CAPABILITY,
  VAULT_WALLET_STATE_CAPABILITY, WOC_CAPABILITY, WOC_WORKER_BROADCAST_CAPABILITY,
  type MsFileStreamSeedProgramSnapshot,
  type MsFileStreamSeedReadResult, type CoordinatorResponse,
} from "@keymaster/contracts";
import { createBitfsConnectOperations } from "../../connectContent.js";

export default function createBitfsWorkerPlugin(ports: {
  bridge: WindowP2pExecutorBridge;
  bind: ReturnType<typeof createBitfsBindings>["bind"];
  runtime: Pick<ReturnType<typeof createBitfsWorkerRuntime>, "refreshSellerIndex" | "stopMsfileSellerRuntime" | "revoke" | "executeBitfsControl" | "isBitfsMutationControl">;
  clearNetworks(): void;
  runControl(operation: "read" | "write", signal: AbortSignal, execute: (signal: AbortSignal) => Promise<CoordinatorResponse>): Promise<CoordinatorResponse>;
}) {
  return assemblePlugin(contract, "shared-worker", async context => {
    const files = context.capability(STORAGE_FILE_CLIENTS_CAPABILITY);
    const wallet = context.capability(VAULT_WALLET_STATE_CAPABILITY).bind(context.consumer, context.scope).snapshot();
    if (!wallet.activePublicKeyHex) throw new Error("BitFS requires an active owner");
    const settings = context.capability(BITFS_FILE_SETTINGS);
    const release = ports.bind({
      settings: files.bind(context.consumer, context.scope, ""),
      journal: files.bind(context.consumer, context.scope, "journal"),
      funding() {
        context.scope.assertActive();
        const funding = context.optionalCapability(BITFS_FUNDING);
        if (!funding) throw new Error("P2PKH Worker instance is unavailable");
        return funding;
      },
      height() {
        context.scope.assertActive();
        return context.optionalCapability(CHAIN_HEIGHT_READER_CAPABILITY)?.get();
      },
      chain() {
        context.scope.assertActive();
        const query = context.optionalCapability(WOC_CAPABILITY);
        const broadcast = context.optionalCapability(WOC_WORKER_BROADCAST_CAPABILITY);
        return query && broadcast ? { ...query, broadcast: broadcast.broadcast.bind(broadcast) } : undefined;
      },
    });
    context.scope.onRevoke(() => {
      ports.runtime.stopMsfileSellerRuntime();
      ports.runtime.revoke();
      ports.clearNetworks();
      release();
    });
    const offStored = context.capability(MSFILE_CONNECT_FILES_CAPABILITY).subscribeStored(hash => {
      if (settings.sellerReady()) void ports.runtime.refreshSellerIndex(hash, context.scope.signal).catch(error => {
        if (!context.scope.signal.aborted) console.warn("[bitfs] index update failed", error);
      });
    });
    context.scope.onRevoke(offStored);
    await settings.startSeller(context.scope.signal);
    context.scope.assertActive();
    const connect = createBitfsConnectOperations(ports.bridge, () => settings.sellerReady(), context.scope.signal);
    return [
      bindApi(BITFS_CONNECT_SERVICE_CAPABILITY, Object.freeze({
        ...connect,
        getBuyerSettings: async () => {
          const buyer = await settings.getBuyerSettings();
          context.scope.assertActive();
          return buyer;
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
            const control = { type: "streamseed.node.read" as const, streamIdHex, nodeId, offset, length };
            const operation = ports.runtime.isBitfsMutationControl(control) ? "write" : "read";
            const scope = signal ? AbortSignal.any([signal, context.scope.signal]) : context.scope.signal;
            const response = await ports.runControl(operation, scope, active => ports.runtime.executeBitfsControl({
              kind: "msfile.control", clientId: context.instanceId, requestId: crypto.randomUUID(),
              expectedSessionEpoch: wallet.sessionEpoch, control,
            }, active));
            if (response.ack.status !== "ok") {
              throw Object.assign(new Error("MSFile BitFS control failed: " + response.ack.status), { code: "msfile_unavailable" });
            }
            context.scope.assertActive();
            return response.operationResult as MsFileStreamSeedReadResult;
          },
        }),
      })),
    ];
  });
}
