import type { WalletColdStartSnapshot, WalletInitializePlan, WalletInitializeResult, WalletLifecycleEvent, WalletLifecycleService } from "@keymaster/contracts";
import { createVaultBootstrapStorage } from "./vaultBootstrapStorage.js";
import { StorageRuntimeError, type VaultFileTransaction, type WalletVaultLifecycleStore } from "@keymaster/contracts/storage-internal";
import {
  createWalletKeyRepository, type WalletKeyRepository, createWalletLifecycleService,
} from "./coordinator.js";
export interface VaultWalletWorkerPorts {
  session(): { runGeneration: string; storagePublicKeyHex: string };
  commit(patch: { runGeneration?: string; storagePublicKeyHex?: string }): void;
  /** 本次运行网络（装配边界统一解析，Vault 不从文件或草稿读取网络）。 */
  network(): import("@keymaster/contracts").BsvNetwork;
  files: VaultFileTransaction;
  lifecycle: Omit<WalletVaultLifecycleStore, "initializeKey">;
  unavailable(message: string): Error;
  transitions: Pick<Parameters<typeof createWalletLifecycleService>[0], "revokeGrants" | "establishSession" | "adoptUnlockedKey">;
  binding: { openDatabases(): Promise<void>; loadSettings(): Promise<void>; ensureTasks(): Promise<void>; complete(cause: "initialize"): Promise<void>; lock(reason: string): Promise<void> };
}
/** 唯一 Key 仓储、钱包生命周期与冷启动事实归 Vault；公共层只编排会话提交。 */
export function createVaultWalletWorker(ports: VaultWalletWorkerPorts) {
  const vaultStorage = createVaultBootstrapStorage(ports.files, ports.lifecycle);
  let walletKeys: WalletKeyRepository | undefined;

  let walletLifecycle: ReturnType<typeof createWalletLifecycleService> | undefined;

  let storageColdStartState: WalletColdStartSnapshot | undefined;

  function requireWalletLifecycle(): WalletLifecycleService {
    if (!walletLifecycle) throw ports.unavailable("Wallet lifecycle is unavailable");
    return walletLifecycle;
  }

  function publishWalletLifecycleEvent(event: WalletLifecycleEvent): void {
    switch (event.type) {
      case "initialized":
        storageColdStartState = undefined;
        break;
      case "unlocked":
        // adoptUnlockedKey 已经写好会话状态；这里只补广播所需的冷启动结论。
        storageColdStartState = undefined;
        break;
      case "locked":
        storageColdStartState = storageColdStartState?.state === "ready"
          ? { ...storageColdStartState }
          : storageColdStartState;
        break;
      case "exited":
        // 退出提交后回到未初始化：清掉存储公钥与冷启动结论，业务库按公钥保留。
        ports.commit({ storagePublicKeyHex: "" });
        storageColdStartState = undefined;
        break;
      case "reset":
        // 重置后回到未初始化：清掉冷启动结论，下一次判断重新读本地真值。
        ports.commit({ storagePublicKeyHex: "" });
        storageColdStartState = undefined;
        break;
      case "renamed":
        break;
      case "password-changed":
        break;
      default:
        break;
    }
  }

  async function bootstrapWalletStorage(): Promise<void> {
    walletKeys ??= createWalletKeyRepository(vaultStorage.keys);
    walletLifecycle = createWalletLifecycleService({
      store: vaultStorage.lifecycle,
      keys: walletKeys,
      network: ports.network,
      // `address` 只是兼容展示字段，不是身份真值；本 Worker 不在存储层派生
      // 地址，摘要会退回公钥 hex，业务插件需要时从 P2PKH resource 自行派生。
      deriveAddress: () => undefined,
      revokeGrants: ports.transitions.revokeGrants,
      establishSession: ports.transitions.establishSession,
      adoptUnlockedKey: ports.transitions.adoptUnlockedKey,
      publish: publishWalletLifecycleEvent,
      runGeneration: () => ports.session().runGeneration,
      currentRunGeneration: () => ports.session().runGeneration,
    });
    // 冷启动只读固定的标准 KeyHold 与实例绑定；这里不恢复任何运行态授权。
    storageColdStartState = await walletLifecycle.coldStart();
    if (storageColdStartState.state === "ready") {
      ports.commit({ storagePublicKeyHex: storageColdStartState.key?.publicKeyHex ?? ports.session().storagePublicKeyHex });
      await ports.binding.openDatabases();
      return;
    }
    if (storageColdStartState.state === "corrupt" || storageColdStartState.state === "unsupported") {
      // 数据不可用时不装配可写 Root，避免任何路径覆盖仍可能可恢复的数据。
      throw new StorageRuntimeError(
        storageColdStartState.state === "corrupt" ? "storage_wallet_corrupt" : "storage_wallet_unsupported",
        storageColdStartState.reason ?? "Local wallet data is unusable",
      );
    }
    // uninitialized：没有 Root，也没有任何本地业务数据；等待创建或导入。
  }

  async function initializeWallet(plan: WalletInitializePlan): Promise<WalletInitializeResult> {
    const lifecycle = requireWalletLifecycle();
    // 提交前必须确认本地确实还没有钱包；并发初始化由 lifecycle 的条件创建
    // 拒绝，这里只提前给出可行动的失败。
    const before = await lifecycle.coldStart();
    if (before.state !== "uninitialized") {
      if (before.state === "unsupported") {
        throw new StorageRuntimeError("storage_wallet_unsupported", "Local wallet schema is newer than this build");
      }
      if (before.state === "corrupt") {
        throw new StorageRuntimeError("storage_wallet_corrupt", "Wallet data is incomplete or damaged");
      }
      throw new StorageRuntimeError("storage_conflict", "This wallet already has a key");
    }

    const result = await lifecycle.initialize(plan);
    if (!result.ok) return result;

    // adoptUnlockedKey 已经写入运行代次、存储公钥与私钥副本。
    try {
      ports.commit({ storagePublicKeyHex: result.key.publicKeyHex });
      storageColdStartState = undefined;
      await ports.binding.openDatabases();
      await ports.binding.loadSettings();
      await ports.binding.ensureTasks();
      await ports.binding.complete("initialize");
    } catch (error) {
      // 装配失败不回滚已提交的 Key（那是事务真相），但会话必须 fail closed
      // 回 locked：页面看到的是「需要重新解锁」，而不是半装配的可用状态。
      await ports.binding.lock("initialize-binding-failed").catch(() => undefined);
      throw error;
    }
    return result;
  }
  return {
    get walletKeys() { return walletKeys; }, set walletKeys(value: typeof walletKeys) { walletKeys = value; },
    get walletLifecycle() { return walletLifecycle; }, set walletLifecycle(value: typeof walletLifecycle) { walletLifecycle = value; },
    get storageColdStartState() { return storageColdStartState; }, set storageColdStartState(value: typeof storageColdStartState) { storageColdStartState = value; },
    requireWalletLifecycle,
    publishWalletLifecycleEvent,
    bootstrapWalletStorage,
    initializeWallet,
  };
}
