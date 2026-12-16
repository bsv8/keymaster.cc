import type { MsFileVolume, MsFileVolumeChange } from "@keymaster/contracts";
import { createMsFileVolumeDatabase, MSFILE_SHARED_DATABASE_NAME } from "./indexedDbWalletStore.js";

/** 跨窗口、Worker 按 Hash 串行提交、删除清价和用户调价。写块阶段不占此锁。 */
export async function withMsFileMutationLock<T>(hash: string, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  return await navigator.locks.request(`keymaster.msfile.mutation.${hash.toLowerCase()}`, signal ? { signal } : {}, run);
}

/**
 * 每个运行实例持有一个共享系统仓句柄（固定库 `keymaster.msfile.shared`）。
 * 库名只在此处与引擎构造，插件不能传入任意库名；无应用仓、无选仓。
 *
 * onChange 在事务成功提交后统一发出：新增（commitImport added）、
 * 元数据变更（renameFile / updateFileDescription）与删除（removeFile）。
 * 通知失败只记日志、不回滚已完成的业务；未传 onChange 时句柄保持原样。
 */
export function createMsFileVolumes(
  signal: AbortSignal,
  instanceId: string,
  onChange?: (change: MsFileVolumeChange) => void | Promise<void>,
) {
  void instanceId;
  signal.throwIfAborted();
  const volume = createMsFileVolumeDatabase({
    databaseName: MSFILE_SHARED_DATABASE_NAME,
  });
  const emit = async (change: MsFileVolumeChange) => {
    try {
      await onChange?.(change);
    } catch (cause) {
      console.error("MSFile volume change notification failed", cause);
    }
  };
  const wrapped: MsFileVolume = onChange ? {
    ...volume,
    async commitImport(input) {
      const result = await withMsFileMutationLock(input.seedHashHex, signal, () => volume.commitImport(input));
      if (result.status === "added") {
        await emit({ addedSeedHashes: [result.file.seedHashHex], updatedSeedHashes: [], unreferencedSeedHashes: [] });
      }
      return result;
    },
    async renameFile(seedHashHex, fileName) {
      const entry = await volume.renameFile(seedHashHex, fileName);
      await emit({ addedSeedHashes: [], updatedSeedHashes: [entry.seedHashHex], unreferencedSeedHashes: [] });
      return entry;
    },
    async updateFileDescription(seedHashHex, description) {
      const entry = await volume.updateFileDescription(seedHashHex, description);
      await emit({ addedSeedHashes: [], updatedSeedHashes: [entry.seedHashHex], unreferencedSeedHashes: [] });
      return entry;
    },
    async removeFile(seedHashHex) {
      return withMsFileMutationLock(seedHashHex, signal, async () => {
        const result = await volume.removeFile(seedHashHex);
        // 清掉旧售价后才允许新文件提交；在途候选只影响内容回收。
        await emit({ addedSeedHashes: [], updatedSeedHashes: [], unreferencedSeedHashes: [...result.unreferencedSeedHashes] });
        return result;
      });
    },
  } : volume;
  signal.addEventListener("abort", () => {
    wrapped.close();
  }, { once: true });
  return { volume: wrapped };
}
