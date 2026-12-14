// Coordinator Worker 内的 local MSFile 内容来源。
//
// 本模块只持有 MSFile 绑定的当前文件区 文件句柄，不接触 Provider、
// React 或 libp2p。local 读取永远不编码 `/msfile/1.0.0` Frame。

import type { BorrowedModuleFileStore, MsFileSourceStat } from "@keymaster/contracts";
import { MSFILE_LOCAL_SOURCE_ID } from "@keymaster/contracts";
import {
  inspectLocalMsFileSeed,
  readLocalMsFileBlock,
  readLocalMsFileBlocks,
  readLocalMsFileSeed,
} from "../storage/msfileSeedStore.js";

/** Worker-safe 的本地内容读取端口。 */
export interface MsFileLocalContentSource {
  /** 查询元数据提交标记。 */
  stat(seedHashHex: string, signal?: AbortSignal): Promise<Extract<MsFileSourceStat, { sourceKind: "local-bitfs"; status: "available" }> | null>;
  /** 读取原始 Seed 字节。 */
  readSeed(seedHashHex: string, signal?: AbortSignal): Promise<Uint8Array>;
  /** 在指定 Seed 路径下读取 Block。 */
  readBlock(seedHashHex: string, blockHashHex: string, signal?: AbortSignal): Promise<Uint8Array>;
  /** 一次读取多个同属一个 Seed 的 Block。 */
  readBlocks(seedHashHex: string, blockHashHexes: readonly string[], signal?: AbortSignal): Promise<Map<string, Uint8Array>>;
}

/** 按当前文件区直接读取。 */
export function createMsFileLocalContentSource(store: BorrowedModuleFileStore): MsFileLocalContentSource {
  return {
    async stat(seedHashHex, signal) {
      const descriptor = await inspectLocalMsFileSeed({
        store,
        seedHashHex,
        ...(signal === undefined ? {} : { signal }),
      });
      if (!descriptor) return null;
      return {
        sourceId: MSFILE_LOCAL_SOURCE_ID,
        sourceKind: "local-bitfs",
        status: "available",
        recommendedFilename: descriptor.meta.fileName,
        fileSizeBytes: descriptor.meta.fileSizeBytes,
        mediaType: descriptor.meta.mediaType,
      };
    },
    readSeed: (seedHashHex, signal) => readLocalMsFileSeed({ store, seedHashHex, signal }),
    readBlock: (seedHashHex, blockHashHex, signal) => readLocalMsFileBlock({ store, seedHashHex, blockHashHex, signal }),
    readBlocks: (seedHashHex, blockHashHexes, signal) => readLocalMsFileBlocks({ store, seedHashHex, blockHashHexes, signal }),
  };
}
