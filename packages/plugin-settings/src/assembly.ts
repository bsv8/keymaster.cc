import { CENTRAL_STORAGE_DECLARATIONS, type BsvNetwork, type PlatformRootStore } from "@keymaster/contracts";
import { openSettingsRepository } from "./settingsRepository.js";
import { createSettingsServiceCore } from "./settingsServiceCore.js";
export * from "./settingsWorkerContract.js";

// 自动锁屏和外观在插件启动前就需要读取。每个存储根只创建一个 Settings 实例，
// 启动阶段和正式 Worker 能力共用同一提交队列、缓存和订阅。
export async function openWalletSettings(root: PlatformRootStore, network: () => BsvNetwork) {
  const files = await root.openModuleFileStore({ declaration: CENTRAL_STORAGE_DECLARATIONS.settingsFiles });
  let closed = false;
  const listeners = new Set<() => void>();
  const core = createSettingsServiceCore({
    network, repository: openSettingsRepository(files),
    assertActive() { if (closed) throw new Error("Settings storage closed"); },
    emitStream() { for (const notify of listeners) notify(); },
  });
  return {
    ...core, listeners,
    close() {
      if (closed) return;
      closed = true;
      listeners.clear();
      core.revoke();
      files.close();
    },
  };
}
export type WalletSettings = Awaited<ReturnType<typeof openWalletSettings>>;
