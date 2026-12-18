import { defineCapability } from "webloom-framework";
import type { MsFileFileEntry, MsFileLocationEntry, MsFileSearchInput, MsFileSearchPage, MsFileSourceOption, MsFileVolumeChange } from "@keymaster/contracts";
export type { MsFileLocationEntry } from "@keymaster/contracts";
import type { MsFileSeedStoreProgress, MsFileSeedReadResult, MsFileSeedVerifyResult } from "./types.js";

export interface MsFileBucketOperationOptions {
  signal?: AbortSignal;
  onProgress?(progress: MsFileSeedStoreProgress): void;
}

/** 用户授权物理目录（桶）的展示信息；桶只是物理位置，不是身份/价格域。 */
export interface MsFileBucketInfo {
  bucketKey: string;
  name: string;
  /** 仓内可用状态（online/permission-lost/offline），由扫描维护。 */
  status: string;
  /** 当前浏览器对原目录句柄的实时权限查询结果；无权限 API 的句柄为 undefined。浏览器保存实际授权，钱包不以此字段认定永久授权。 */
  readPermission?: PermissionState;
  writePermission?: PermissionState;
  lastScanAt: number | null;
  fileCount: number;
}

export interface MsFileBucketScanResult {
  bucketKey: string;
  status: string;
  scannedFiles: number;
  reused: number;
  generated: number;
  removed: number;
  errors: number;
  skipped?: boolean;
}

/**
 * 共享系统仓文件服务（钱包与应用同一仓）。
 * 平铺列表：search 以空 query 浏览全仓；过滤在分页前组合；
 * 注释按 Seed Hash。正式文件的改名/删除由用户在操作系统完成，
 * 本服务只提供位置查看与扫描对账，不提供删除/改名入口；本地文件经授权目录扫描入库，本服务不提供直接上传。
 */
export interface MsFileBucketService {
  search(input: MsFileSearchInput): Promise<MsFileSearchPage>;
  listMediaTypes(options?: { signal?: AbortSignal }): Promise<string[]>;
  /** 出现过的来源（导入/购买 × 主体公钥），供来源筛选选项去重。 */
  listSources(options?: { signal?: AbortSignal }): Promise<MsFileSourceOption[]>;
  getFile(seedHashHex: string): Promise<MsFileFileEntry | undefined>;
  read(seedHashHex: string, options?: MsFileBucketOperationOptions): Promise<MsFileSeedReadResult>;
  verify(seedHashHex: string, options?: MsFileBucketOperationOptions): Promise<MsFileSeedVerifyResult>;
  /** 列出该文件在全部授权桶中的物理位置（桶名 + 相对路径，只读查看）。 */
  listLocations(seedHashHex: string, options?: { signal?: AbortSignal }): Promise<MsFileLocationEntry[]>;
  updateDescription(seedHashHex: string, description: string): Promise<MsFileFileEntry>;
  /** 读取系统仓统一售价；未设置时返回 null。 */
  getSellerSystemPrices(options?: { signal?: AbortSignal }): Promise<{ seedPriceSatoshis: string; fullBlockPriceSatoshis: string } | null>;
  /** 保存系统仓统一售价。 */
  updateSellerSystemPrices(price: { seedPriceSatoshis: string; fullBlockPriceSatoshis: string }, options?: { signal?: AbortSignal }): Promise<void>;
  /** 删除系统仓统一售价，改用真全局售价。 */
  resetSellerSystemPrices(options?: { signal?: AbortSignal }): Promise<void>;
  /** 读取真全局售价（聪）。 */
  getGlobalSellerPrices(options?: { signal?: AbortSignal }): Promise<{ seedPriceSatoshis: string; fullBlockPriceSatoshis: string }>;
  /** 读取系统仓内全部逐文件独立售价（按 Seed Hash）。 */
  getSellerFilePrices(options?: { signal?: AbortSignal }): Promise<Record<string, { seedPriceSatoshis: string; fullBlockPriceSatoshis: string }>>;
  /** 保存单个文件的独立售价。 */
  updateSellerFilePrice(seedHashHex: string, price: { seedPriceSatoshis: string; fullBlockPriceSatoshis: string }, options?: { signal?: AbortSignal }): Promise<void>;
  /** 删除单个文件的独立售价，改用系统统一价/全局价。 */
  resetSellerFilePrice(seedHashHex: string, options?: { signal?: AbortSignal }): Promise<void>;
  /** 已授权物理目录（桶）列表与状态。 */
  listBuckets?(options?: { signal?: AbortSignal }): Promise<MsFileBucketInfo[]>;
  /** 授权新目录为桶并立即首扫（句柄由页面在用户手势中取得）。 */
  authorizeBucket?(handle: FileSystemDirectoryHandle, options?: { signal?: AbortSignal }): Promise<MsFileBucketInfo>;
  /** 针对已有桶重新授权：以原 bucketKey 替换句柄并补扫，保留位置与记录关联。 */
  reauthorizeBucket?(bucketKey: string, handle: FileSystemDirectoryHandle, options?: { signal?: AbortSignal }): Promise<MsFileBucketInfo>;
  /**
   * 用已保存的原始目录句柄恢复读写权限（须在窗口用户手势中调用，浏览器据此提供长期授权选项）；
   * 成功后补扫并保留原桶身份、位置与记录。原句柄不可用或浏览器未授予时拒绝，由页面回退重新选择目录。
   */
  restoreBucketPermission?(bucketKey: string, options?: { signal?: AbortSignal }): Promise<MsFileBucketInfo>;
  /** 移除桶：删句柄与位置索引，保留用户磁盘原始文件。 */
  removeBucket?(bucketKey: string, options?: { signal?: AbortSignal }): Promise<void>;
  /** 手动刷新单个桶的扫描（与后台轮询同一套匹配语义）。 */
  refreshBucket?(bucketKey: string, options?: { signal?: AbortSignal }): Promise<MsFileBucketScanResult>;
  /**
   * 订阅系统仓文件变更：桶扫描可用性翻转（新增/改名/最后位置消失）与卷提交
   * 共用窗口装配的统一通知链，提交后发出，并广播到同钱包世代的其他窗口
   * （接收方同样只重查列表，不重复采集/卖方通知）。页面据此按当前筛选重新查询列表，
   * 无需轮询重查或重新扫描磁盘；未提供订阅的实现不保证自动刷新。
   */
  subscribeFilesChanged?(listener: (change: MsFileVolumeChange) => void): () => void;
}

export const MSFILE_BUCKET_SERVICE_CAPABILITY = defineCapability<MsFileBucketService>({
  kind: "local",
  id: "msfile.bucket.service",
  version: "1",
});
