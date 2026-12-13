import { defineCapability } from "webloom-framework";
import type { MsFileBitfsTaskSnapshot } from "@keymaster/contracts";

export interface BitfsManagementService {
  /** 读取 Worker 持久化的买方任务摘要；报价、交易和签名原文不会返回页面。 */
  readDemandMonitor?(): Promise<import("@keymaster/contracts").MsFileDemandMonitorSnapshot>;
  listBitfsTasks?(): Promise<MsFileBitfsTaskSnapshot[]>;
  listBitfsFundingPools?(): Promise<import("@keymaster/contracts").MsFileBitfsFundingPoolSnapshot[]>;
  deleteBitfsDownload?(seedHashHex: string): Promise<{ recoveryPending: boolean }>;
  deleteBitfsHistory?(seedHashHex: string, sessionId: string): Promise<void>;
  /** 对仍有在线卖方会话的任务发起取消；Worker 负责写日志与关池。 */
  cancelBitfsTask?(seedHashHex: string, sessionId: string): Promise<void>;
  /** 用户主动核对旧费用池资金。 */
  reconcileBitfsTask?(seedHashHex: string, sessionId: string): Promise<void>;
  /** 从任务页选择报价并开始购买；单块最高价按当前文件单独固定。 */
  startBitfsTask?(seedHashHex: string, sessionId: string, maxFullBlockPriceSatoshis: string): Promise<void>;
  /** 停止当前 Seed 继续接收报价；已开始购买的资金恢复责任保留。 */
  cancelBitfsDemand?(seedHashHex: string): Promise<void>;
}

export const BITFS_MANAGEMENT_CAPABILITY = defineCapability<BitfsManagementService>({
  kind: "local", id: "bitfs.management", version: "1",
});
