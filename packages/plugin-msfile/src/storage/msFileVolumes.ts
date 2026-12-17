// MSFile 唯一系统仓句柄装配：每个运行实例一个句柄，连接由插件库绑定签发。
// onChange 在事务成功提交后统一发出：新增可用（commitImport added 与
// completeDiskStaging 磁盘购买完成 added）与元数据变更
// （updateFileDescription）。正式文件的改名/删除由用户在操作系统完成，
// 桶扫描的可用性变化（含消失与外部改名）经桶服务通知链发出。
// 独立售价不随位置消失清除，本层不再做清价维护。
// 通知失败只记日志、不回滚已完成的业务；未传 onChange 时句柄保持原样。
import type { MsFileVolume, MsFileVolumeChange } from "@keymaster/contracts";
import { sha256 } from "../sha256.js";
import { createMsFileVolumeDatabase, type MsFileVolumeDeps } from "./msfileVolumeDatabase.js";

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/** 跨窗口、Worker 按 Hash 串行提交、删除清价和用户调价。写块阶段不占此锁。 */
export async function withMsFileMutationLock<T>(hash: string, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  return await navigator.locks.request(`keymaster.msfile.mutation.${hash.toLowerCase()}`, signal ? { signal } : {}, run);
}

export function createMsFileVolumes(
  signal: AbortSignal,
  instanceId: string,
  deps: MsFileVolumeDeps,
  onChange?: (change: MsFileVolumeChange) => void | Promise<void>,
) {
  void instanceId;
  signal.throwIfAborted();
  const volume = createMsFileVolumeDatabase(deps);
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
    async completeDiskStaging(input) {
      // 磁盘直接购买完成与普通导入共用新增通知链；锁键按 Seed 内容哈希，
      // 与导入/删除的按哈希串行域一致（种子的哈希计算量远小于文件本身）。
      const seedHashHex = bytesToHex(await sha256(input.seedBytes instanceof Uint8Array ? input.seedBytes : new Uint8Array()));
      return await withMsFileMutationLock(seedHashHex, signal, async () => {
        const result = await volume.completeDiskStaging(input);
        if (result.status === "added") {
          await emit({ addedSeedHashes: [result.file.seedHashHex], updatedSeedHashes: [], unreferencedSeedHashes: [] });
        }
        return result;
      });
    },
    async updateFileDescription(seedHashHex, description) {
      const entry = await volume.updateFileDescription(seedHashHex, description);
      await emit({ addedSeedHashes: [], updatedSeedHashes: [entry.seedHashHex], unreferencedSeedHashes: [] });
      return entry;
    },
  } : volume;
  signal.addEventListener("abort", () => {
    wrapped.close();
  }, { once: true });
  return { volume: wrapped };
}
