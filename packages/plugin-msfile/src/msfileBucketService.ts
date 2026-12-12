// MSFile 桶存储服务：Window 单元使用 Host 预绑定的 owner 文件句柄，对本桶
// `msfiles/` 下的 seeds、storage、meta 执行上传、列表、读回校验与删除。
//
// 服务不接触 Provider、凭据或浏览器持久化；所有远程 I/O 都由 Worker 侧的
// ModuleFileStore 完成。MasterSeed 算法全部来自 `masterseed` 官方 SDK。

import { defineCapability } from "webloom-framework";
import type { MsFileCoordinatorControl, BorrowedModuleFileStore } from "@keymaster/contracts";
import {
  MsFileSeedStoreError,
  deleteMsFileSeed,
  listMsFileSeeds,
  readMsFileSeed,
  storeMsFileSeed,
  updateMsFileSeedFileName,
  verifyMsFileSeed,
  type MsFileSeedEntry,
  type MsFileSeedMeta,
  type MsFileSeedReadResult,
  type MsFileSeedSource,
  type MsFileSeedStoreProgress,
  type MsFileSeedUploadResult,
  type MsFileSeedVerifyResult,
} from "./storage/msfileSeedStore.js";

/** 单次上传/读取的浏览器分片大小。 */
export const MSFILE_BUCKET_READ_CHUNK_BYTES = 1024 * 1024;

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

/**
 * 浏览器 `File` -> 上传源。`File` 只在当前窗口内存中使用；`stream()` 供
 * 种子生成使用，`read()` 供逐块写入使用，两次都直接读本地文件。
 */
export function createBrowserMsFileSeedSource(file: File): MsFileSeedSource {
  if (!file || typeof file.slice !== "function") throw new Error("a browser File is required");
  const size = BigInt(file.size);
  if (size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("file is too large for this browser");
  const chunkBytes = BigInt(MSFILE_BUCKET_READ_CHUNK_BYTES);
  return {
    name: typeof file.name === "string" ? file.name : "",
    mediaType: typeof file.type === "string" ? file.type : "",
    size,
    async *stream({ signal } = {}) {
      for (let offset = 0n; offset < size; offset += chunkBytes) {
        if (signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
        const end = offset + chunkBytes < size ? offset + chunkBytes : size;
        yield new Uint8Array(await file.slice(Number(offset), Number(end)).arrayBuffer());
      }
    },
    async read(offset, length, { signal } = {}) {
      if (signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
      const end = offset + BigInt(length);
      const buffer = await file.slice(Number(offset), Number(end)).arrayBuffer();
      return new Uint8Array(buffer);
    },
  };
}

export interface MsFileBucketServiceDeps {
  /** Host 预绑定的 owner 文件根句柄（`<owner>/msfiles/`）。 */
  store: BorrowedModuleFileStore;
  /** 钱包控制和只读资金视图。 */
  coordinator: MsFileCoordinatorControl;
  now?(): number;
  /**
   * 自有文件完整入库后的通知（上传成功、重命名成功时调用）。
   * 购买/下载经 commitPurchasedMsFileContent 入库的不经过此回调。
   * 失败只影响本次通知时机，每小时调度会补齐。
   */
  onStored?(meta: MsFileSeedMeta): void;
}

/** 用 Host 预绑定的文件句柄构造服务；句柄生命周期由 Host 拥有。 */
export function createMsFileBucketService(deps: MsFileBucketServiceDeps): MsFileBucketService {
  const { store, coordinator } = deps;
  if (!store || typeof store.put !== "function" || typeof store.list !== "function") {
    throw new Error("MSFile bucket file storage handle is required");
  }
  const now = deps.now;
  const withSignal = (signal: AbortSignal | undefined): { signal?: AbortSignal } =>
    signal === undefined ? {} : { signal };
  return {
    list: (listOptions = {}) => listMsFileSeeds({ store, ...withSignal(listOptions.signal) }),
    upload: (source, uploadOptions = {}) => storeMsFileSeed({
      store,
      source,
      ...withSignal(uploadOptions.signal),
      ...(uploadOptions.onProgress === undefined ? {} : { onProgress: uploadOptions.onProgress }),
      ...(now === undefined ? {} : { now }),
    }).then((result) => {
      // 只有自有导入走此路径：完整入库后通知采集队列。
      // 购买/下载经 commitPurchasedMsFileContent 入库，不触发。
      try {
        deps.onStored?.(result.meta);
      } catch {
        // 通知失败只影响本次时机，每小时调度会补齐，不污染上传结果。
      }
      return result;
    }),
    read: (seedHashHex, readOptions = {}) => readMsFileSeed({
      store,
      seedHashHex,
      ...withSignal(readOptions.signal),
      ...(readOptions.onProgress === undefined ? {} : { onProgress: readOptions.onProgress }),
    }),
    verify: (seedHashHex, verifyOptions = {}) => verifyMsFileSeed({
      store,
      seedHashHex,
      ...withSignal(verifyOptions.signal),
      ...(verifyOptions.onProgress === undefined ? {} : { onProgress: verifyOptions.onProgress }),
    }),
    remove: async (seedHashHex, removeOptions = {}) => {
      if (removeOptions.signal?.aborted) throw new MsFileSeedStoreError("cancelled", "删除已取消");
      await deleteMsFileSeed({ store, seedHashHex, ...withSignal(removeOptions.signal) });
    },
    rename: async (seedHashHex, fileName, renameOptions = {}) => {
      const meta = await updateMsFileSeedFileName({ store, seedHashHex, fileName, ...withSignal(renameOptions.signal) });
      try {
        deps.onStored?.(meta);
      } catch {
        // 同上传：通知失败不污染重命名结果。
      }
      return meta;
    },
    updateDescription: async (seedHashHex, description) => {
      const result = await coordinator.msfileControl({ type: "collector.description.set", seedHashHex, description });
      if (result.status !== "ok") throw new MsFileSeedStoreError("storage", "message" in result ? String(result.message) : "介绍保存失败");
    },
  };
}
