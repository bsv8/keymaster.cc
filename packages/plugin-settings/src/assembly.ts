import type { BsvNetwork, PluginDatabaseConnection } from "@keymaster/contracts";
import { openSettingsRepository } from "./settingsRepository.js";
import { createSettingsServiceCore } from "./settingsServiceCore.js";
export * from "./settingsWorkerContract.js";

// 自动锁屏在业务插件启动前就需要读取。每个钱包实例只创建一个 Settings 实例，
// 启动阶段和正式 Worker 能力共用同一提交队列、缓存和订阅。连接由钱包装配
// 按当前代次统一调度，本装配不关闭共享连接。
export async function openWalletSettings(connection: PluginDatabaseConnection, network: () => BsvNetwork) {
  let closed = false;
  const listeners = new Set<() => void>();
  const core = createSettingsServiceCore({
    network, repository: openSettingsRepository(connection),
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
    },
  };
}
export type WalletSettings = Awaited<ReturnType<typeof openWalletSettings>>;
