import { defineCapability } from "webloom-framework";
import type { MsFileSourceStat } from "@keymaster/contracts";
import type { CommitContent, MsFileSeedEntry, MsFileSeedReadResult, MsFileSeedUploadResult } from "./types.js";

export interface MsFileContent {
  stat(hash: string, signal?: AbortSignal, appPublicKeyHex?: string): Promise<Extract<MsFileSourceStat, { sourceKind: "local-bitfs"; status: "available" }> | null>;
  list(signal?: AbortSignal): Promise<MsFileSeedEntry[]>;
  read(hash: string, signal?: AbortSignal): Promise<MsFileSeedReadResult>;
  commit(input: CommitContent, appPublicKeyHex?: string): Promise<MsFileSeedUploadResult>;
}
export const MSFILE_CONTENT_CAPABILITY = defineCapability<MsFileContent>({ kind: "local", id: "msfile.content", version: "1" });
