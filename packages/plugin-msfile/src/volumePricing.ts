import type { MsFileVolumeChange } from "@keymaster/contracts";

/** 删除通知持有同 Hash 写锁。清价失败只记录错误，不能延迟重试误删新售价。 */
export async function syncVolumePricing(
  change: MsFileVolumeChange, signal: AbortSignal, reset: (hash: string) => Promise<void>,
): Promise<void> {
  for (const hash of change.unreferencedSeedHashes) {
    if (signal.aborted) return;
    try {
      await reset(hash);
    } catch (cause) {
      console.error("MSFile pricing maintenance failed", cause);
    }
  }
}
