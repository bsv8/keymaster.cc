// Worker 进程内的文件仓变更总线：Worker 内提交（Connect 导入、买方入库等）
// 经 Runtime volumes 工厂的 onChange 直达卖方索引维护器；Window 内提交由
// Window 装配经 Coordinator 控制面转发 bitfs.volume.changed 后汇入同一维护器。
import type { MsFileVolumeChange } from "@keymaster/contracts";

type VolumeChangeHandler = (change: MsFileVolumeChange) => void;

const handlers = new Set<VolumeChangeHandler>();

export function emitMsFileVolumeChange(change: MsFileVolumeChange): void {
  for (const handler of handlers) {
    try { handler(change); } catch (cause) {
      console.error("MSFile volume change handler failed", cause);
    }
  }
}

export function subscribeMsFileVolumeChanges(handler: VolumeChangeHandler): () => void {
  handlers.add(handler);
  return () => { handlers.delete(handler); };
}
