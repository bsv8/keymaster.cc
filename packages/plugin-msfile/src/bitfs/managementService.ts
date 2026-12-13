import type { BitfsManagementService } from "./public/managementService.js";
export * from "./public/managementService.js";
import type { MsFileBitfsTaskSnapshot, MsFileCoordinatorControl } from "@keymaster/contracts";
import { MsFileSeedStoreError } from "../storage/msfileSeedStore.js";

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
