// Trusted Worker assembly contract; never published as a plugin capability.
//
// 旧 StorageBindingAuthority / owner 文件 RPC 已删除（细则 §四）：
// 插件改为在自身源码声明数据库定义、经 Runtime 取得
// 本库连接（见 pluginDatabase.ts），不再有按库名/表名任意读写的通用 RPC。
export type { WalletObject, WalletObjectMeta, WalletWriteCondition, WalletPutResult, WalletBatchResult } from "./walletStoreInternal.js";
export { StorageRuntimeError, storageErrorCode, type StorageDiagnostic } from "./runtimeError.js";
export { type VaultFileTransaction, type WalletVaultFiles, type WalletVaultKeyStore, type WalletVaultLifecycleStore } from "./walletStoreInternal.js";
