import type { WindowP2pExecutorBridge } from "@keymaster/contracts/window-p2p";
import {
  defineBuiltinWorkerPlugin, STORAGE_FILE_CLIENTS_CAPABILITY, VAULT_WALLET_STATE_CAPABILITY,
  MSFILE_CONNECT_FILES_CAPABILITY, MSFILE_SERVICE_CAPABILITY, type BorrowedModuleFileStore,
} from "@keymaster/contracts";
import { createMsFileConnectFiles } from "./connectContent.js";
import { createPublicMsFileService } from "./publicMsFileService.js";
import type { MsFileServiceImpl } from "./msfileService.js";

export function createMsfileWorkerPlugin(ports: {
  bridge: WindowP2pExecutorBridge;
  bindBridge(bridge: () => WindowP2pExecutorBridge | undefined): () => void;
  start(instanceId: string, stores: { ownerPublicKeyHex: string; settings: BorrowedModuleFileStore; appSettings: BorrowedModuleFileStore },
    assertActive: () => void): Promise<{ service: MsFileServiceImpl; revoke(): void; dispose(): Promise<void> }>;
}) {
  return defineBuiltinWorkerPlugin("msfile", [MSFILE_SERVICE_CAPABILITY, MSFILE_CONNECT_FILES_CAPABILITY], async context => {
    const offBridge = ports.bindBridge(() => { context.scope.assertActive(); return ports.bridge; });
    context.scope.onRevoke(offBridge);
    const files = context.capability(STORAGE_FILE_CLIENTS_CAPABILITY);
    const wallet = context.capability(VAULT_WALLET_STATE_CAPABILITY).bind(context.consumer, context.scope);
    const ownerPublicKeyHex = wallet.snapshot().activePublicKeyHex;
    if (!ownerPublicKeyHex) throw new Error("MSFile requires an active owner");
    const settings = files.bind(context.consumer, context.scope, "");
    const appSettings = files.bind(context.consumer, context.scope, "app-settings");
    const runtime = await ports.start(context.instanceId, { ownerPublicKeyHex, settings, appSettings }, () => context.scope.assertActive());
    context.scope.onRevoke(runtime.revoke);
    context.onDispose(runtime.dispose);
    context.provide(MSFILE_SERVICE_CAPABILITY, createPublicMsFileService(runtime.service, () => context.scope.assertActive()));
    context.provide(MSFILE_CONNECT_FILES_CAPABILITY, createMsFileConnectFiles(settings, context.scope.signal));
  });
}

export { createBitfsWorkerPlugin } from "./bitfs/workerPlugin.js";
export { productArbitrationServices } from "./builtinArbitration.js";

export { createMsFileWorkerLifecycle, type MsFileWorkerStores } from "./workerLifecycle.js";

export { createMsFileWorkerRequests } from "./workerRequests.js";

export { createMsFileWorkerProjection } from "./workerProjection.js";

export { createMsfileControl, isMsfileMutationControl } from "./msfileControl.js";
