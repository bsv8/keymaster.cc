import type { BorrowedModuleFileStore } from "@keymaster/contracts";
import { sha256Bytes } from "bitcoin-libp2p/identity";
import { Digest } from "masterseed";
import { createBitfsPurchaseTasks } from "./purchaseTasks.js";

// 报价可能直接触发采购。发布需求时先固定发起方身份（钱包 system 或应用公钥），
// 续传、仲裁与入库时按原任务读取并据此记录购买方；共享系统仓内不再决定读写位置。
export function purchaseDestinations(journal: BorrowedModuleFileStore) {
  function path(seed: string, demand: string) {
    if (!/^[a-f0-9]{64}$/.test(seed) || !demand) throw new Error("无效的采购需求");
    const id = Digest.fromBytes(sha256Bytes(new TextEncoder().encode(demand))).toHex();
    return `purchase-destinations/${seed}/${id}`;
  }
  async function read(seed: string, demand: string) {
    const row = await journal.get(path(seed, demand));
    const destination = row && new TextDecoder().decode(row.bytes);
    if (destination === "system") return undefined;
    if (!destination || !/^0[23][a-f0-9]{64}$/.test(destination)) throw new Error("采购文件区记录缺失或无效");
    return destination;
  }
  return {
    read,
    async bind(seed: string, demand: string, app?: string) {
      if (app !== undefined && !/^0[23][a-f0-9]{64}$/.test(app)) throw new Error("无效的应用公钥");
      try {
        await journal.put(path(seed, demand), new TextEncoder().encode(app ?? "system"), { ifNoneMatch: true });
      } catch (error) {
        if ((error as { code?: string }).code !== "storage_conflict" || await read(seed, demand) !== app) throw error;
      }
    },
    async forTask(owner: string, seed: string, id: string) {
      const rows = await createBitfsPurchaseTasks(journal, owner, seed).list();
      const task = rows.find(row => row.taskId === id || row.sessionIds.includes(id));
      if (!task) throw new Error("采购任务不存在");
      return read(seed, task.demandId);
    },
  };
}
