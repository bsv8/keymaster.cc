// 共享系统仓文件服务：Window 单元使用 Runtime 预绑定的系统仓句柄，
// 对已存文件执行平铺分页列表/搜索、上传、读取、改名、注释与删除（均按哈希）。
//
// 服务不接触 Provider、凭据或浏览器持久化；所有 I/O 由仓句柄在短事务内完成。

import type { MsFileBucketService, MsFileBucketOperationOptions, MsFileBucketUploadResult } from "./msfile/public/msfileBucketService.js";
export * from "./msfile/public/msfileBucketService.js";
import type { MsFileCoordinatorControl, MsFileVolume } from "@keymaster/contracts";
import { withMsFileMutationLock } from "@keymaster/runtime/msfile-volumes";
import { MsFileVolumeError } from "@keymaster/contracts";
import {
  MsFileSeedStoreError,
  readVolumeSeed,
  recoverVolumeImports,
  uploadToVolume,
  verifyVolumeSeed,
} from "./storage/msfileSeedStore.js";

/** 单次上传/读取的浏览器分片大小。 */
export const MSFILE_BUCKET_READ_CHUNK_BYTES = 1024 * 1024;

/**
 * 浏览器 `File` -> 上传源。`File` 只在当前窗口内存中使用；`stream()` 供
 * 种子生成使用，`read()` 供逐块写入使用，两次都直接读本地文件。
 */
export function createBrowserMsFileSeedSource(file: File): import("./msfile/public/types.js").MsFileSeedSource {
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
  /** 共享系统仓句柄（生命周期由 Runtime 工厂拥有）。 */
  volume: MsFileVolume;
  /** 钱包控制和只读资金视图。 */
  coordinator: MsFileCoordinatorControl;
  now?(): number;
  /** 当前钱包公钥解析器：钱包导入的来源主体。 */
  ownerPublicKeyHex(): string | undefined;
}

function toBucketError(cause: unknown): MsFileSeedStoreError {
  if (cause instanceof MsFileSeedStoreError) return cause;
  if (cause instanceof MsFileVolumeError) {
    switch (cause.code) {
      case "invalid-name": return new MsFileSeedStoreError("invalid-name", cause.message);
      case "already-exists": return new MsFileSeedStoreError("already-exists", cause.message);
      case "stale-import": return new MsFileSeedStoreError("stale-import", cause.message);
      case "not-found": return new MsFileSeedStoreError("not-found", cause.message);
      case "invalid-hash": return new MsFileSeedStoreError("invalid-hash", cause.message);
      case "cancelled": return new MsFileSeedStoreError("cancelled", cause.message);
      case "invalid-source": return new MsFileSeedStoreError("invalid-source", cause.message);
      default: return new MsFileSeedStoreError("storage", cause.message);
    }
  }
  return new MsFileSeedStoreError("storage", cause instanceof Error ? cause.message : String(cause));
}

/** 用系统仓句柄构造服务；句柄生命周期由 Runtime 工厂拥有。 */
export function createMsFileBucketService(deps: MsFileBucketServiceDeps): MsFileBucketService {
  const { volume, coordinator } = deps;
  if (!volume || typeof volume.search !== "function") {
    throw new Error("MSFile volume handle is required");
  }
  const mapError = (cause: unknown): never => {
    throw cause instanceof MsFileSeedStoreError ? cause : toBucketError(cause);
  };
  const ownerPublicKeyHex = (): string => {
    const key = deps.ownerPublicKeyHex()?.trim().toLowerCase();
    if (!key) throw new MsFileSeedStoreError("invalid-source", "当前钱包身份不可用，无法导入文件");
    return key;
  };

  return {
    search: async (input) => {
      try {
        await recoverVolumeImports(volume);
        if (input.pricing === undefined) return await volume.search(input);
        // 独立售价集合来自定价服务（Worker 缓存），整表一次取回后在仓内扫描凑满一页。
        const result = await coordinator.msfileControl({ type: "settings.sellerFilePrices.get" }, input.signal);
        if (result.status !== "ok") throw new Error("message" in result ? result.message : "BitFS seller file prices are unavailable");
        const prices = (result.value ?? {}) as Record<string, unknown>;
        return await volume.search({ ...input, pricedSeedHashes: new Set(Object.keys(prices)) });
      } catch (cause) { return mapError(cause); }
    },
    listMediaTypes: async (options = {}) => {
      try {
        return await volume.listMediaTypes(options.signal);
      } catch (cause) { return mapError(cause); }
    },
    listSources: async (options = {}) => {
      try {
        return await volume.listSources(options.signal);
      } catch (cause) { return mapError(cause); }
    },
    getFile: async (seedHashHex) => {
      try {
        return await volume.getFile(seedHashHex);
      } catch (cause) { return mapError(cause); }
    },
    upload: async (source, uploadOptions: MsFileBucketOperationOptions & { fileName?: string; description?: string } = {}) => {
      try {
        const { file, seedHashHex } = await uploadToVolume({
          volume,
          source,
          sourceType: "import",
          sourcePublicKeyHex: ownerPublicKeyHex(),
          ...(deps.now === undefined ? {} : { createdAt: new Date(deps.now()).toISOString() }),
          ...(uploadOptions.fileName === undefined ? {} : { fileName: uploadOptions.fileName }),
          ...(uploadOptions.description === undefined ? {} : { description: uploadOptions.description }),
          ...(uploadOptions.signal === undefined ? {} : { signal: uploadOptions.signal }),
          ...(uploadOptions.onProgress === undefined ? {} : { onProgress: uploadOptions.onProgress }),
        });
        const result: MsFileBucketUploadResult = { file, seedHashHex };
        return result;
      } catch (cause) { return mapError(cause); }
    },
    read: (seedHashHex, readOptions = {}) => readVolumeSeed({
      volume,
      seedHashHex,
      ...(readOptions.signal === undefined ? {} : { signal: readOptions.signal }),
      ...(readOptions.onProgress === undefined ? {} : { onProgress: readOptions.onProgress }),
    }).catch((cause) => mapError(cause)),
    verify: (seedHashHex, verifyOptions = {}) => verifyVolumeSeed({
      volume,
      seedHashHex,
      ...(verifyOptions.signal === undefined ? {} : { signal: verifyOptions.signal }),
    }).catch((cause) => mapError(cause)),
    remove: async (seedHashHex, removeOptions: { signal?: AbortSignal } = {}) => {
      if (removeOptions.signal?.aborted) throw new MsFileSeedStoreError("cancelled", "删除已取消");
      try {
        await volume.removeFile(seedHashHex);
      } catch (cause) { return mapError(cause); }
    },
    rename: async (seedHashHex, fileName, renameOptions = {}) => {
      if (renameOptions.signal?.aborted) throw new MsFileSeedStoreError("cancelled", "操作已取消");
      try {
        return await volume.renameFile(seedHashHex, fileName);
      } catch (cause) { return mapError(cause); }
    },
    // 备注保存只写仓；采集重新上报由仓变更通知统一驱动（见 syncVolumeCollector）。
    updateDescription: async (seedHashHex, description) => {
      try {
        return await volume.updateFileDescription(seedHashHex, description);
      } catch (cause) { return mapError(cause); }
    },
    getSellerSystemPrices: async (options = {}) => {
      const result = await coordinator.msfileControl({ type: "settings.sellerSystemPrices.get" }, options.signal);
      if (result.status !== "ok") throw new Error("message" in result ? result.message : "BitFS seller system prices are unavailable");
      const prices = result.value as { seedPriceSatoshis?: unknown; fullBlockPriceSatoshis?: unknown } | null | undefined;
      if (prices === null || prices === undefined) return null;
      if (typeof prices.seedPriceSatoshis !== "string" || typeof prices.fullBlockPriceSatoshis !== "string") {
        throw new Error("BitFS seller system prices are unavailable");
      }
      return { seedPriceSatoshis: prices.seedPriceSatoshis, fullBlockPriceSatoshis: prices.fullBlockPriceSatoshis };
    },
    updateSellerSystemPrices: async (price, options = {}) => {
      const result = await coordinator.msfileControl({ type: "settings.sellerSystemPrices.update", input: price }, options.signal);
      if (result.status !== "ok") throw new Error("message" in result ? result.message : "BitFS seller system price update failed");
    },
    resetSellerSystemPrices: async (options = {}) => {
      const result = await coordinator.msfileControl({ type: "settings.sellerSystemPrices.reset" }, options.signal);
      if (result.status !== "ok") throw new Error("message" in result ? result.message : "BitFS seller system price reset failed");
    },
    getGlobalSellerPrices: async (options = {}) => {
      const result = await coordinator.msfileControl({ type: "settings.get" }, options.signal);
      if (result.status !== "ok") throw new Error("message" in result ? result.message : "BitFS seller prices are unavailable");
      const sellerSettings = (result.value as { sellerSettings?: { seedPriceSatoshis?: unknown; fullBlockPriceSatoshis?: unknown } } | undefined)?.sellerSettings;
      if (typeof sellerSettings?.seedPriceSatoshis !== "string" || typeof sellerSettings.fullBlockPriceSatoshis !== "string") {
        throw new Error("BitFS seller prices are unavailable");
      }
      return { seedPriceSatoshis: sellerSettings.seedPriceSatoshis, fullBlockPriceSatoshis: sellerSettings.fullBlockPriceSatoshis };
    },
    getSellerFilePrices: async (options = {}) => {
      const result = await coordinator.msfileControl({ type: "settings.sellerFilePrices.get" }, options.signal);
      if (result.status !== "ok") throw new Error("message" in result ? result.message : "BitFS seller file prices are unavailable");
      return (result.value ?? {}) as Record<string, { seedPriceSatoshis: string; fullBlockPriceSatoshis: string }>;
    },
    updateSellerFilePrice: (seedHashHex, price, options = {}) =>
      withMsFileMutationLock(seedHashHex, options.signal, async () => {
        if (!await volume.statSeed(seedHashHex)) throw new MsFileSeedStoreError("not-found", "文件不存在");
        const result = await coordinator.msfileControl({ type: "settings.sellerFilePrices.update", seedHashHex, input: price }, options.signal);
        if (result.status !== "ok") throw new Error("message" in result ? result.message : "BitFS seller file price update failed");
      }),
    resetSellerFilePrice: (seedHashHex, options = {}) =>
      withMsFileMutationLock(seedHashHex, options.signal, async () => {
        const result = await coordinator.msfileControl({ type: "settings.sellerFilePrices.reset", seedHashHex }, options.signal);
        if (result.status !== "ok") throw new Error("message" in result ? result.message : "BitFS seller file price reset failed");
      }),
  };
}
