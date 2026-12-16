import type { MsFileVolume, MsFileVolumeChange } from "@keymaster/contracts";

/** 采集上报记录：只含协议字段，不带来源公钥/类型、价格或交易信息。 */
export interface CollectorVolumeRecord {
  seedHashHex: string;
  fileName: string;
  description: string;
  mediaType: string;
  fileSizeBytes: string;
}

/**
 * 全仓采集的统一通知处理：对本次新增与元数据变更的 Hash，从仓内读取最新
 * 已提交文件并显式选取上报字段后交给通知方（Window 经协调器、Worker 直达
 * 采集服务）。wallet 与 APP 的导入、购买入库、改名与改备注（含清空）同一路径；
 * 删除只清价/索引，不上报。失败独立记日志，不回滚已提交文件。
 */
export async function syncVolumeCollector(
  volume: MsFileVolume, change: MsFileVolumeChange,
  notify: (record: CollectorVolumeRecord) => Promise<void>,
): Promise<void> {
  const hashes = [...change.addedSeedHashes, ...change.updatedSeedHashes];
  for (const seedHashHex of hashes) {
    try {
      const stat = await volume.statSeed(seedHashHex);
      if (!stat) continue;
      await notify({
        seedHashHex: stat.seedHashHex,
        fileName: stat.fileName,
        description: stat.description,
        mediaType: stat.mediaType,
        fileSizeBytes: stat.fileSizeBytes,
      });
    } catch (cause) {
      console.error("MSFile collector volume sync failed", cause);
    }
  }
}
