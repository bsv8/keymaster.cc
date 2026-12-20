// Coordinator Worker 内的 local MSFile 内容来源。
//
// 本模块只持有 Runtime 绑定仓句柄，不接触 Provider、React 或 libp2p。
// local 读取永远不编码 `/msfile/2.0.0` Frame；对外文件名只用末级名。

import type { MsFileSourceStat, MsFileVolume } from "@keymaster/contracts";
import { MSFILE_LOCAL_SOURCE_ID } from "@keymaster/contracts";

/** Worker-safe 的本地内容读取端口。 */
export interface MsFileLocalContentSource {
  /** 查询已提交内容描述（不读 Seed/Block 字节）。 */
  stat(seedHashHex: string, signal?: AbortSignal): Promise<Extract<MsFileSourceStat, { sourceKind: "local-bitfs"; status: "available" }> | null>;
  /** 读取原始 Seed 字节。 */
  readSeed(seedHashHex: string, signal?: AbortSignal): Promise<Uint8Array>;
  /** 在指定 Seed 路径下读取 Block。 */
  readBlock(seedHashHex: string, blockHashHex: string, signal?: AbortSignal): Promise<Uint8Array>;
  /** 一次读取多个同属一个 Seed 的 Block。 */
  readBlocks(seedHashHex: string, blockHashHexes: readonly string[], signal?: AbortSignal): Promise<Map<string, Uint8Array>>;
}

/** 按当前文件区直接读取。 */
export function createMsFileLocalContentSource(volume: MsFileVolume): MsFileLocalContentSource {
  return {
    async stat(seedHashHex, signal) {
      signal?.throwIfAborted();
      const stat = await volume.statSeed(seedHashHex);
      if (!stat) return null;
      return {
        sourceId: MSFILE_LOCAL_SOURCE_ID,
        sourceKind: "local-bitfs",
        status: "available",
        recommendedFilename: stat.fileName,
        fileSizeBytes: stat.fileSizeBytes,
        mediaType: stat.mediaType,
        description: stat.description ?? "",
      };
    },
    readSeed: (seedHashHex, signal) => {
      signal?.throwIfAborted();
      return volume.getSeedBytes(seedHashHex);
    },
    readBlock: (seedHashHex, blockHashHex, signal) => {
      signal?.throwIfAborted();
      return volume.getBlock(seedHashHex, blockHashHex);
    },
    readBlocks: (seedHashHex, blockHashHexes, signal) => {
      signal?.throwIfAborted();
      if (blockHashHexes.length > 64) throw new Error("a local block batch cannot exceed 64 hashes");
      if (new Set(blockHashHexes).size !== blockHashHexes.length) throw new Error("a local block batch cannot contain duplicate hashes");
      return volume.getBlocks(seedHashHex, blockHashHexes);
    },
  };
}
