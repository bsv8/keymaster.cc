import { defineCapability } from "webloom-framework";
import type { MsFileBitfsTaskSnapshot, MsFileCoordinatorControl } from "@keymaster/contracts";
import { MsFileSeedStoreError } from "../storage/msfileSeedStore.js";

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

export function createBitfsManagementService(deps: {
  coordinator: MsFileCoordinatorControl;
  buyer?: Pick<import("./buyerWindowRuntime.js").BitfsBuyerWindowRuntime, "startBitfsPurchase" | "cancelBitfsPurchase" | "cancelBitfsDemand" | "deleteBitfsDownload">;
 }): BitfsManagementService {
  const { coordinator } = deps;
  return {
    async readDemandMonitor() {
      const result = await coordinator.msfileControl({ type: "bitfs.demands.monitor" });
      if (result.status !== "ok") throw new Error("message" in result ? result.message : "文件需求观察当前不可用");
      return result.value as import("@keymaster/contracts").MsFileDemandMonitorSnapshot;
    },
    async listBitfsTasks() {
      const result = await coordinator.msfileControl({ type: "bitfs.purchase.tasks.list" });
      if (result.status !== "ok") throw new MsFileSeedStoreError("storage", "无法读取 BitFS 购买任务摘要");
      if (!Array.isArray(result.value)) throw new MsFileSeedStoreError("storage", "BitFS 购买任务摘要格式无效");
      return result.value as MsFileBitfsTaskSnapshot[];
    },
    async listBitfsFundingPools() {
      const result = await coordinator.msfileControl({ type: "bitfs.funding.pools.list" });
      if (result.status !== "ok") throw new MsFileSeedStoreError("storage", "无法读取费用池账本");
      return result.value as import("@keymaster/contracts").MsFileBitfsFundingPoolSnapshot[];
    },
    async deleteBitfsDownload(seedHashHex) {
      if (!deps.buyer) throw new MsFileSeedStoreError("storage", "下载页面不可用");
      return deps.buyer.deleteBitfsDownload(seedHashHex);
    },
    async deleteBitfsHistory(seedHashHex, sessionId) {
      const result = await coordinator.msfileControl({ type: "bitfs.purchase.history.delete", seedHashHex, sessionId });
      if (result.status !== "ok") throw new MsFileSeedStoreError("storage", "message" in result ? String(result.message) : "采购历史删除失败");
    },
    async cancelBitfsTask(seedHashHex) {
      if (!deps.buyer) throw new MsFileSeedStoreError("storage", "下载页面不可用");
      await deps.buyer.cancelBitfsPurchase(seedHashHex);
    },
    async reconcileBitfsTask(seedHashHex, sessionId) {
      const result = await coordinator.msfileControl({ type: "bitfs.purchase.reconcile", seedHashHex, sessionId });
      if (result.status !== "ok") throw new MsFileSeedStoreError("storage", "message" in result ? String(result.message) : "核对资金状态失败");
    },
    async startBitfsTask(seedHashHex, sessionId, maxFullBlockPriceSatoshis) {
      if (!deps.buyer) throw new MsFileSeedStoreError("storage", "下载页面不可用");
      await deps.buyer.startBitfsPurchase(seedHashHex, sessionId, maxFullBlockPriceSatoshis);
    },
    async cancelBitfsDemand(seedHashHex) {
      await deps.buyer?.cancelBitfsDemand(seedHashHex);
    },
  };
}
