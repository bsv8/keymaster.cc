import { defineCapability } from "webloom-framework";
import type { BorrowedModuleFileStore } from "@keymaster/contracts";
import { commitPurchasedMsFileContent, listMsFileSeeds, readMsFileSeed } from "./storage/msfileSeedStore.js";
import { createMsFileLocalContentSource } from "./bitfs/localContentSource.js";

type CommitInput = Parameters<typeof commitPurchasedMsFileContent>[0];
type CommitContent<T> = T extends CommitInput ? Omit<T, "store"> : never;

export function createMsFileContent(store: BorrowedModuleFileStore, lifetime?: AbortSignal) {
  const source = createMsFileLocalContentSource(store);
  const bind = (signal?: AbortSignal) => lifetime && signal ? AbortSignal.any([lifetime, signal]) : lifetime ?? signal;
  return Object.freeze({
    stat: (hash: string, signal?: AbortSignal) => source.stat(hash, bind(signal)),
    list: (signal?: AbortSignal) => listMsFileSeeds({ store, signal: bind(signal) }),
    read: (hash: string, signal?: AbortSignal) => readMsFileSeed({ store, seedHashHex: hash, signal: bind(signal) }),
    commit: (input: CommitContent<CommitInput>) => commitPurchasedMsFileContent({ ...input, store, signal: bind(input.signal) }),
  });
}
export type MsFileContent = ReturnType<typeof createMsFileContent>;
export const MSFILE_CONTENT_CAPABILITY = defineCapability<MsFileContent>({ kind: "local", id: "msfile.content", version: "1" });
