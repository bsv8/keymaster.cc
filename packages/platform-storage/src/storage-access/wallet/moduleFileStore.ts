import { buildStorageNamespaceRoot, type ModuleFileStore, type StorageNamespaceBinding } from "@keymaster/contracts";
import type { WalletStore } from "@keymaster/contracts/storage-internal";
import { bindFiles } from "@keymaster/runtime/storage";

export interface ModuleFileStoreOptions {
  /** 正式本地介质;业务调用方不能替换。 */
  store: WalletStore;
  /** Coordinator 已完成中央声明校验与世代预绑定的不可变绑定。 */
  binding: StorageNamespaceBinding;
  /** Coordinator 提供的世代栅栏;返回 false 表示句柄已失效。 */
  isCurrent?: () => boolean;
}

export function createModuleFileStore(options: ModuleFileStoreOptions): ModuleFileStore {
  const { walletGeneration, runGeneration } = options.binding;
  return bindFiles({ store: options.store, isCurrent: options.isCurrent,
    root: buildStorageNamespaceRoot(options.binding), walletGeneration, runGeneration });
}
