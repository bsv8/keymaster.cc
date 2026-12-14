import { BITFS_FILE_SETTINGS } from "../public/bitfs.js";
import type { createMsFileWorkerLifecycle } from "../../workerLifecycle.js";
import { assemblePlugin, bindApi } from "webloom-framework";
import contract from "../public/worker.js";
import type { WindowP2pExecutorBridge } from "@keymaster/contracts/window-p2p";
import {
  STORAGE_FILE_CLIENTS_CAPABILITY, VAULT_WALLET_STATE_CAPABILITY,
  MSFILE_CONNECT_FILES_CAPABILITY, MSFILE_SERVICE_CAPABILITY, SETTINGS_SERVICE_CAPABILITY, type BorrowedModuleFileStore,
} from "@keymaster/contracts";
import { createMsFileConnectFiles } from "../../connectContent.js";
import { createPublicMsFileService } from "../../publicMsFileService.js";
import type { MsFileServiceImpl } from "../../msfileService.js";

export default function createMsfileWorkerPlugin(ports: {
  bridge: WindowP2pExecutorBridge;
  lifecycle: Pick<ReturnType<typeof createMsFileWorkerLifecycle>, "bindBridge" | "volumes" | "service" | "startSeller" | "disposeInstance">;
  release(reason: string): void;
  clearNetworks(): void;
  start(instanceId: string, stores: { ownerPublicKeyHex: string; settings: BorrowedModuleFileStore; appSettings: BorrowedModuleFileStore; settingsService: () => import("@keymaster/contracts").SettingsService },
    assertActive: () => void): Promise<MsFileServiceImpl>;
}) {
  return assemblePlugin(contract, "shared-worker", async context => {
    const offBridge = ports.lifecycle.bindBridge(() => { context.scope.assertActive(); return ports.bridge; });
    context.scope.onRevoke(offBridge);
    const files = context.capability(STORAGE_FILE_CLIENTS_CAPABILITY);
    const wallet = context.capability(VAULT_WALLET_STATE_CAPABILITY).bind(context.consumer, context.scope);
    // Settings 服务按需解析：setup 时可能尚无解锁身份，首次实际读写（已解锁后）再解析，
    // 避免启动期因作用域未就绪而阻塞整个共享 Worker。
    const getSettingsService = (): import("@keymaster/contracts").SettingsService => {
      context.scope.assertActive();
      return context.capability(SETTINGS_SERVICE_CAPABILITY);
    };
    const ownerPublicKeyHex = wallet.snapshot().activePublicKeyHex;
    if (!ownerPublicKeyHex) throw new Error("MSFile requires an active owner");
    const settings = files.bind(context.consumer, context.scope, "");
    const appSettings = files.bind(context.consumer, context.scope, "app-settings");
    const service = await ports.start(context.instanceId, { ownerPublicKeyHex, settings, appSettings, settingsService: getSettingsService }, () => context.scope.assertActive());
    context.scope.onRevoke(() => {
      if (ports.lifecycle.service() !== service) return;
      ports.release("unit-revoked");
      ports.clearNetworks();
    });
    context.onDispose(() => ports.lifecycle.disposeInstance(service));
    return [
      bindApi(BITFS_FILE_SETTINGS, {
        getBuyerSettings: () => service.getBitfsBuyerSettings(),
        sellerReady() {
          const status = service.describeState().sellerRuntimeStatus;
          return status === "ready" || status === "selling";
        },
        startSeller: signal => ports.lifecycle.startSeller(service, ownerPublicKeyHex, AbortSignal.any([signal, context.scope.signal])),
      }),
      bindApi(MSFILE_SERVICE_CAPABILITY, createPublicMsFileService(service, () => context.scope.assertActive())),
      bindApi(MSFILE_CONNECT_FILES_CAPABILITY, { forApp: (key: string) => createMsFileConnectFiles(ports.lifecycle.volumes().app(key), context.scope.signal) }),
    ];
  });
}
