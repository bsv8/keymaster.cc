import type { MsFileVolume } from "@keymaster/contracts";
export * from "./msfile/public/msfileContent.js";
import { commitVerifiedToVolume, readVolumeSeed, recoverVolumeImports } from "./storage/msfileSeedStore.js";
import { createMsFileLocalContentSource } from "./bitfs/localContentSource.js";

/** 共享系统仓内容端口：所有完整文件读写都走同一系统仓，按哈希定位。 */
export function createMsFileContent(system: MsFileVolume, lifetime?: AbortSignal) {
  const bind = (signal?: AbortSignal) => lifetime && signal ? AbortSignal.any([lifetime, signal]) : lifetime ?? signal;
  return Object.freeze({
    stat: (hash: string, signal?: AbortSignal) => createMsFileLocalContentSource(system).stat(hash, bind(signal)),
    listSeedHashes: async (input: { cursor?: string; limit?: number; signal?: AbortSignal } = {}) => {
      await recoverVolumeImports(system);
      const page = await system.listSeeds({
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        signal: bind(input.signal),
      });
      return { hashes: page.seeds.map((seed) => seed.seedHashHex), ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
    },
    read: (hash: string, signal?: AbortSignal) => readVolumeSeed({ volume: system, seedHashHex: hash, signal: bind(signal) }),
    commit: (input: import("./msfile/public/types.js").CommitContent) => commitVerifiedToVolume({ ...input, volume: system, signal: bind(input.signal) }),
  });
}
