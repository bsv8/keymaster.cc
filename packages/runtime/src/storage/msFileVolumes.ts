import type { BorrowedModuleFileStore } from "@keymaster/contracts";
import { bindFiles } from "./boundFiles.js";
import { openMsFileVolume, listMsFileVolumes } from "./indexedDbWalletStore.js";

/** 文件区的物理身份与钱包无关。借出的句柄随当前插件实例失效。 */
export function createMsFileVolumes(signal: AbortSignal, instanceId: string) {
  const opened = new Map<string, { files: BorrowedModuleFileStore; close(): void }>();
  function open(id: string) {
    signal.throwIfAborted();
    const existing = opened.get(id);
    if (existing) return existing.files;
    const store = openMsFileVolume("keymaster.msfile." + id);
    const handle = bindFiles({ store, root: "files/", walletGeneration: id, runGeneration: instanceId,
      isCurrent: () => !signal.aborted });
    const { close, ...files } = handle;
    opened.set(id, { files, close() { close(); store.close(); } });
    return files;
  }
  signal.addEventListener("abort", () => {
    for (const volume of opened.values()) volume.close();
    opened.clear();
  }, { once: true });
  return {
    system: open("system"),
    app: (key: string) => open("app." + key.toLowerCase()),
    listApps: () => listMsFileVolumes(),
  };
}
