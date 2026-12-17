import { ownDatabase } from "@keymaster/runtime/storage";
import type { SatWorkerRuntimeState } from "../workerLifecycle.js";
import { assemblePlugin, bindApi } from "webloom-framework";
import contract from "../public/worker.js";
import { CONNECT_CHANNEL, type ConnectChannelRuntime } from "../public/api.js";
import type { WindowP2pExecutorBridge } from "@keymaster/contracts/window-p2p";
import {
  SAT_SUBSCRIPTION_SERVICE_CAPABILITY,
  type PluginDatabaseConnection,
} from "@keymaster/contracts";

export default function createSatSubscriptionWorkerPlugin(ports: {
  channel: ConnectChannelRuntime;
  network: {
    readonly windowP2pExecutorLease?: { transportReady?: boolean };
    requestWindowP2pExecutorOperation: WindowP2pExecutorBridge["request"];
    clearWindowP2pExecutorLeaseLocked(): void;
  };
  current(): SatWorkerRuntimeState | undefined;
  release(reason: string): Promise<void>;
  bindBridge(bridge: () => WindowP2pExecutorBridge | undefined): () => void;
  start(instanceId: string, database: PluginDatabaseConnection, assertActive: () => void): Promise<SatWorkerRuntimeState>;
}) {
  return assemblePlugin(contract, "shared-worker", async context => {
    const bridge = {
      get available() { return ports.network.windowP2pExecutorLease?.transportReady === true; },
      request: ports.network.requestWindowP2pExecutorOperation,
    };
    const offBridge = ports.bindBridge(() => { context.scope.assertActive(); return bridge; });
    context.scope.onRevoke(offBridge);
    const database = await ownDatabase(context.consumer, context.scope);
    const runtime = await ports.start(context.instanceId, database, () => context.scope.assertActive());
    // Host 等待真正的退出 Promise；清理失败进入生命周期错误状态。
    let cleanup: Promise<void> | undefined;
    function revoke() {
      if (cleanup || ports.current() !== runtime) return;
      cleanup = ports.release("unit-revoked");
      ports.network.clearWindowP2pExecutorLeaseLocked();
      void cleanup.catch(() => undefined);
    }
    context.scope.onRevoke(revoke);
    context.onDispose(async () => { revoke(); await cleanup; });
    context.scope.assertActive();
    return [
      bindApi(SAT_SUBSCRIPTION_SERVICE_CAPABILITY, runtime.admin),
      bindApi(CONNECT_CHANNEL, {
        ...ports.channel,
        subscribe(listener) {
          const off = ports.channel.subscribe(listener);
          const detach = context.scope.onRevoke(off);
          return () => { detach(); off(); };
        },
      }),
    ];
  });
}
