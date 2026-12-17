import { defineCapability } from "webloom-framework";
import type { MsFileSourceStat } from "@keymaster/contracts";
import type { CommitContent, MsFileSeedReadResult, MsFileSeedUploadResult } from "./types.js";

export interface MsFileContent {
  stat(hash: string, signal?: AbortSignal): Promise<Extract<MsFileSourceStat, { sourceKind: "local-bitfs"; status: "available" }> | null>;
  listSeedHashes(input?: { cursor?: string; limit?: number; signal?: AbortSignal }): Promise<{ hashes: string[]; nextCursor?: string }>;
  read(hash: string, signal?: AbortSignal): Promise<MsFileSeedReadResult>;
  commit(input: CommitContent): Promise<MsFileSeedUploadResult>;
  /** 磁盘暂存（可选能力）：已验块直落授权磁盘；未实现时调用方回退浏览器暂存。 */
  beginDiskStaging?(input: { seedHashHex: string; sourcePublicKeyHex: string; directorySegments?: readonly string[] }): Promise<{ stagingId: string }>;
  writeDiskStagedBlock?(input: { stagingId: string; blockIndex: number; blockHashHex: string; bytes: Uint8Array }): Promise<void>;
  writeDiskStagedBlocks?(inputs: readonly { stagingId: string; blockIndex: number; blockHashHex: string; bytes: Uint8Array }[]): Promise<void>;
  listDiskStagedBlocks?(stagingId: string): Promise<Array<{ blockIndex: number; blockHashHex: string }>>;
  diskStagingIdForSeed?(seedHashHex: string): Promise<string | undefined>;
  getDiskStagedBlock?(stagingId: string, blockIndex: number): Promise<Uint8Array | undefined>;
  deleteDiskStagedBlock?(stagingId: string, blockIndex: number): Promise<void>;
  abortDiskStaging?(stagingId: string): Promise<void>;
}
export const MSFILE_CONTENT_CAPABILITY = defineCapability<MsFileContent>({ kind: "local", id: "msfile.content", version: "1" });
