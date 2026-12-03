import type { WindowP2pExecutorBridge } from "@keymaster/contracts/window-p2p";
import {
  defineBuiltinWorkerPlugin, SAT_SUBSCRIPTION_SERVICE_CAPABILITY,
  STORAGE_FILE_CLIENTS_CAPABILITY,
  type BorrowedModuleFileStore,
  type SatSubscriptionAdminService,
} from "@keymaster/contracts";

export function createSatSubscriptionWorkerPlugin(ports: {
  bridge: WindowP2pExecutorBridge;
  bindBridge(bridge: () => WindowP2pExecutorBridge | undefined): () => void;
  start(instanceId: string, storage: BorrowedModuleFileStore, assertActive: () => void): Promise<{
    admin: SatSubscriptionAdminService;
    revoke(): void; dispose(): Promise<void>;
  }>;
}) {
  return defineBuiltinWorkerPlugin("sat-subscription", [SAT_SUBSCRIPTION_SERVICE_CAPABILITY], async context => {
    const offBridge = ports.bindBridge(() => { context.scope.assertActive(); return ports.bridge; });
    context.scope.onRevoke(offBridge);
    const runtime = await ports.start(context.instanceId, context.capability(STORAGE_FILE_CLIENTS_CAPABILITY).bind(context.consumer, context.scope, ""), () => context.scope.assertActive());
    // Host 等待真正的退出 Promise；清理失败进入生命周期错误状态。
    context.scope.onRevoke(runtime.revoke);
    context.onDispose(runtime.dispose);
    context.scope.assertActive();
    context.provide(SAT_SUBSCRIPTION_SERVICE_CAPABILITY, runtime.admin);
  });
}

export { createSatWorkerLifecycle, type SatWorkerRuntimeState, type SatCleanupPhase } from "./workerLifecycle.js";

export { createChannelWorkerRuntime } from "./workerChannel.js";
