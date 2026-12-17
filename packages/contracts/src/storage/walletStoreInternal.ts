// Trusted Worker assembly contract; never published as a plugin capability.
//
// 仅保留 Vault 双文件所需的窄端口。旧通用 WalletStore 对象引擎、批量文件
// 操作与单库重置已随插件数据库硬切换删除（细则 §一、§四）。

/** 元数据记录;不含字节。 */
export interface WalletObjectMeta {
  path: string;
  size: number;
  lastModified: string;
  /** 单调 revision;条件写 CAS 基于它。 */
  revision: number;
  contentType?: string;
}

export interface WalletObject extends WalletObjectMeta {
  bytes: Uint8Array;
}

/** 单次写入的条件。 */
export interface WalletWriteCondition {
  /** 仅当当前 revision 等于该值时替换。 */
  ifRevision?: number;
  /** 仅当目标不存在时创建。 */
  ifNoneMatch?: true;
}

export type WalletPutResult = WalletObjectMeta;

export interface WalletBatchResult {
  /** 本次事务涉及的路径,按操作顺序。 */
  paths: string[];
  /** 事务提交时间(ISO-8601)。 */
  committedAt: string;
}

/** Vault 冷启动前的私有端口；不授予列举、Range、删除或连接管理能力。 */
export interface WalletVaultFiles { key: Uint8Array; network: Uint8Array }
export interface VaultFileTransaction {
  readBootstrapFiles(): Promise<{ key?: WalletObject; network?: WalletObject }>;
  commit(files: WalletVaultFiles, key: WalletWriteCondition, network: WalletWriteCondition): Promise<WalletBatchResult>;
}
export interface WalletVaultKeyStore {
  readBootstrapFiles(): Promise<{ key?: WalletObject; network?: WalletObject }>;
  writeKey(files: WalletVaultFiles, condition: WalletWriteCondition): Promise<WalletPutResult>;
}
/**
 * 初始化与重置端口；实现位于钱包装配：初始化先按归属登记建插件库再原子
 * 提交双文件，重置按持久化清理意图逐库删除（细则 §二）。
 */
export interface WalletVaultLifecycleStore {
  initializeKey(files: WalletVaultFiles): Promise<void>;
  resetWallet(options?: { keepWallet?: boolean }): Promise<{ walletGeneration: string; clearedAt: string }>;
}
