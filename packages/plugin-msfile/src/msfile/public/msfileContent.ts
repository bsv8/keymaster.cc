import { defineCapability } from "webloom-framework";
import type { MsFileSourceStat } from "@keymaster/contracts";
import type { CommitContent, MsFileSeedReadResult, MsFileSeedUploadResult } from "./types.js";

export interface MsFileContent {
  stat(hash: string, signal?: AbortSignal): Promise<Extract<MsFileSourceStat, { sourceKind: "local-bitfs"; status: "available" }> | null>;
  listSeedHashes(input?: { cursor?: string; limit?: number; signal?: AbortSignal }): Promise<{ hashes: string[]; nextCursor?: string }>;
  read(hash: string, signal?: AbortSignal): Promise<MsFileSeedReadResult>;
  commit(input: CommitContent): Promise<MsFileSeedUploadResult>;
}
export const MSFILE_CONTENT_CAPABILITY = defineCapability<MsFileContent>({ kind: "local", id: "msfile.content", version: "1" });
