// 全局存储运行状态与平台运行时契约。
//
// 钱包内部介质为本 Origin IndexedDB。
import { defineCapability } from "webloom-framework";
{}
/** 稳定、脱敏的存储错误分类。 */
export type StorageErrorCode =
  | "storage_not_configured"
  | "storage_unavailable"
  | "storage_invalid_path"
  | "storage_not_found"
  | "storage_conflict"
  | "storage_forbidden"
  | "storage_limit_exceeded"
  | "storage_persistence_unavailable"
  | "storage_provider_error"
  | "storage_identity_required"
  /** 本地格式损坏；不能退回创建空钱包覆盖。 */
  | "storage_wallet_corrupt"
  /** 本地 schema 版本高于当前实现。 */
  | "storage_wallet_unsupported";

/**
 * Storage 控制器对外状态。
 *
 * 没有 `unconfigured`：本地介质永远配置正确，可失败的原因只有
 * uninitialized（还没有 Key）、locked（需要密码）、corrupt 和 unavailable。
 */
export type StorageRuntimeControllerStatus =
  | "uninitialized"
  | "locked"
  | "ready"
  | "degraded"
  | "corrupt"
  | "unsupported";

/** 浏览器持久存储授权状态。
 *
 * 授权成功不等于备份或跨设备同步：数据仍然只在本浏览器本 Origin 内。
 */
export interface StoragePersistenceView {
  /** 是否已获得持久化授权。 */
  persisted: boolean;
  /** 配额使用量（字节）；宿主不支持时省略。 */
  usageBytes?: number;
  /** 配额上限（字节）；宿主不支持时省略。 */
  quotaBytes?: number;
}

/** 设置页与 Vault 可读的非敏感本地存储摘要。 */
export interface StorageRuntimeSummary {
  status: StorageRuntimeControllerStatus;
  /** 固定介质名；不是业务 API，仅用于界面说明。 */
  medium: "indexeddb";
  /** 唯一 Key 的压缩公钥；未初始化时省略。 */
  publicKeyHex?: string;
  /** 唯一 Key 的显示标签；未初始化时省略。 */
  label?: string;
  /** 当前钱包身份世代。 */
  walletGeneration?: string;
  /** 浏览器持久化授权状态。 */
  persistence: StoragePersistenceView;
}

export const VAULT_LOCAL_SECRET_CAPABILITY = defineCapability<import("../vault.js").VaultLocalSecretService>({
  kind: "local",
  id: "vault.local-secret",
  version: "1",
});
