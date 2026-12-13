import { defineCapability } from "webloom-framework";
import type { MsFileSeedMeta, MsFileSeedEntry, MsFileSeedSource, MsFileSeedStoreProgress, MsFileSeedUploadResult, MsFileSeedReadResult, MsFileSeedVerifyResult } from "./types.js";

export interface MsFileBucketOperationOptions {
  signal?: AbortSignal;
  onProgress?(progress: MsFileSeedStoreProgress): void;
}

export interface MsFileBucketService {
  list(options?: { signal?: AbortSignal }): Promise<MsFileSeedEntry[]>;
  upload(source: MsFileSeedSource, options?: MsFileBucketOperationOptions): Promise<MsFileSeedUploadResult>;
  read(seedHashHex: string, options?: MsFileBucketOperationOptions): Promise<MsFileSeedReadResult>;
  verify(seedHashHex: string, options?: MsFileBucketOperationOptions): Promise<MsFileSeedVerifyResult>;
  remove(seedHashHex: string, options?: { signal?: AbortSignal }): Promise<void>;
  /** 重命名自有文件并通知采集队列；购买/下载所得不经此入口。 */
  rename?(seedHashHex: string, fileName: string, options?: { signal?: AbortSignal }): Promise<MsFileSeedMeta>;
  /** 设置文件介绍（采集自有存储，不改动原始内容）并通知采集队列。 */
  updateDescription?(seedHashHex: string, description: string): Promise<void>;
}

export const MSFILE_BUCKET_SERVICE_CAPABILITY = defineCapability<MsFileBucketService>({
  kind: "local",
  id: "msfile.bucket.service",
  version: "1",
});
