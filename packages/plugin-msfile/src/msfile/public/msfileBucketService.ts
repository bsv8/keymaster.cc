import { defineCapability } from "webloom-framework";
import type { MsFileFileEntry, MsFileSearchInput, MsFileSearchPage, MsFileSourceOption } from "@keymaster/contracts";
import type { MsFileSeedSource, MsFileSeedStoreProgress, MsFileSeedReadResult, MsFileSeedVerifyResult } from "./types.js";

export interface MsFileBucketOperationOptions {
  signal?: AbortSignal;
  onProgress?(progress: MsFileSeedStoreProgress): void;
}

export interface MsFileBucketUploadResult {
  file: MsFileFileEntry;
  seedHashHex: string;
}

/**
 * 共享系统仓文件服务（钱包与应用同一仓）。
 * 平铺列表：search 以空 query 浏览全仓；过滤在分页前组合；
 * 改名、注释、删除均按 Seed Hash。
 */
export interface MsFileBucketService {
  search(input: MsFileSearchInput): Promise<MsFileSearchPage>;
  listMediaTypes(options?: { signal?: AbortSignal }): Promise<string[]>;
  /** 出现过的来源（导入/购买 × 主体公钥），供来源筛选选项去重。 */
  listSources(options?: { signal?: AbortSignal }): Promise<MsFileSourceOption[]>;
  getFile(seedHashHex: string): Promise<MsFileFileEntry | undefined>;
  upload(source: MsFileSeedSource, options?: MsFileBucketOperationOptions & { fileName?: string; description?: string }): Promise<MsFileBucketUploadResult>;
  read(seedHashHex: string, options?: MsFileBucketOperationOptions): Promise<MsFileSeedReadResult>;
  verify(seedHashHex: string, options?: MsFileBucketOperationOptions): Promise<MsFileSeedVerifyResult>;
  remove(seedHashHex: string, options?: { signal?: AbortSignal }): Promise<void>;
  rename(seedHashHex: string, fileName: string, options?: { signal?: AbortSignal }): Promise<MsFileFileEntry>;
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
}

export const MSFILE_BUCKET_SERVICE_CAPABILITY = defineCapability<MsFileBucketService>({
  kind: "local",
  id: "msfile.bucket.service",
  version: "1",
});
