import type { CommitContent } from "./msfile/public/types.js";
export * from "./msfile/public/msfileContent.js";
import type { BorrowedModuleFileStore } from "@keymaster/contracts";
import { commitPurchasedMsFileContent, listMsFileSeeds, readMsFileSeed } from "./storage/msfileSeedStore.js";
import { createMsFileLocalContentSource } from "./bitfs/localContentSource.js";

export function createMsFileContent(store: BorrowedModuleFileStore, lifetime?: AbortSignal) {
  const source = createMsFileLocalContentSource(store);
  const bind = (signal?: AbortSignal) => lifetime && signal ? AbortSignal.any([lifetime, signal]) : lifetime ?? signal;
  return Object.freeze({
    stat: (hash: string, signal?: AbortSignal) => source.stat(hash, bind(signal)),
    list: (signal?: AbortSignal) => listMsFileSeeds({ store, signal: bind(signal) }),
    read: (hash: string, signal?: AbortSignal) => readMsFileSeed({ store, seedHashHex: hash, signal: bind(signal) }),
    commit: (input: CommitContent) => commitPurchasedMsFileContent({ ...input, store, signal: bind(input.signal) }),
  });
}
