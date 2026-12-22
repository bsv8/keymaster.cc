// Trusted Worker assembly contract; never published as a plugin capability.
//
// 仅保留 Vault 单文件（标准 KeyHold `key.json`）所需的窄端口。旧通用
// WalletStore 对象引擎、批量文件操作与单库重置已随插件数据库硬切换删除
// （细则 §一、§四），双文件网络外壳随本次硬切删除。

import type { PluginDatabaseInstanceRecord } from "./pluginDatabase.js";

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
export interface WalletVaultFiles { key: Uint8Array }
export interface VaultFileTransaction {
  readBootstrapFiles(): Promise<{ key?: WalletObject; instance?: PluginDatabaseInstanceRecord }>;
  commit(files: WalletVaultFiles, key: WalletWriteCondition): Promise<WalletBatchResult>;
}
export interface WalletVaultKeyStore {
  readBootstrapFiles(): Promise<{ key?: WalletObject; instance?: PluginDatabaseInstanceRecord }>;
  writeKey(files: WalletVaultFiles, condition: WalletWriteCondition): Promise<WalletPutResult>;
}
/**
 * 初始化、退出与重置端口；实现位于钱包装配：初始化先按归属登记建插件库再
 * 原子提交 Key 与实例元数据，退出条件删除 Key 与绑定，重置按持久化清理
 * 意图逐库删除（细则 §二）。
 */
export interface WalletVaultLifecycleStore {
  initializeKey(files: WalletVaultFiles): Promise<void>;
  /** 条件删除当前 Key 与 committed 实例绑定；revision 或公钥不符时拒绝，不动后来导入的 Key。 */
  exitWallet(input: { publicKeyHex: string; revision: number }): Promise<void>;
  resetWallet(options?: { keepWallet?: boolean }): Promise<{ clearedAt: string }>;
}
