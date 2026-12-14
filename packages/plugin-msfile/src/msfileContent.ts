import type { CommitContent } from "./msfile/public/types.js";
export * from "./msfile/public/msfileContent.js";
import type { BorrowedModuleFileStore } from "@keymaster/contracts";
import { commitPurchasedMsFileContent, listMsFileSeeds, readMsFileSeed } from "./storage/msfileSeedStore.js";
import { createMsFileLocalContentSource } from "./bitfs/localContentSource.js";

export function createMsFileContent(store: BorrowedModuleFileStore, lifetime?: AbortSignal, app?: (key: string) => BorrowedModuleFileStore) {
  function destination(key?: string) {
    if (key === undefined) return store;
    if (!app) throw new Error("MSFile 应用文件区不可用");
    return app(key);
  }
  const bind = (signal?: AbortSignal) => lifetime && signal ? AbortSignal.any([lifetime, signal]) : lifetime ?? signal;
  return Object.freeze({
    stat: (hash: string, signal?: AbortSignal, key?: string) => createMsFileLocalContentSource(destination(key)).stat(hash, bind(signal)),
    list: (signal?: AbortSignal) => listMsFileSeeds({ store, signal: bind(signal) }),
    read: (hash: string, signal?: AbortSignal) => readMsFileSeed({ store, seedHashHex: hash, signal: bind(signal) }),
    commit: (input: CommitContent, key?: string) => commitPurchasedMsFileContent({ ...input, store: destination(key), signal: bind(input.signal) }),
  });
}
