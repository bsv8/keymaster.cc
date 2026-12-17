import { sha256Bytes } from "bitcoin-libp2p/identity";
import { Digest } from "masterseed";
import type { SqliteDomainClient } from "@keymaster/contracts";
import { dbConflict } from "../storage/rowStore.js";
import { createBitfsPurchaseTasks } from "./purchaseTasks.js";

const DOMAIN = "bitfs";

// 报价可能直接触发采购。发布需求时先固定发起方身份（钱包 system 或应用公钥），
// 续传、仲裁与入库时按原任务读取并据此记录购买方；共享系统仓内不再决定读写位置。
export function purchaseDestinations(client: SqliteDomainClient) {
  function demandKey(seed: string, demand: string) {
    if (!/^[a-f0-9]{64}$/.test(seed) || !demand) throw new Error("无效的采购需求");
    return { seedHashHex: seed, demandKey: Digest.fromBytes(sha256Bytes(new TextEncoder().encode(demand))).toHex() };
  }
  async function readRecord(seedHashHex: string, demandKeyHex: string): Promise<string | undefined> {
    const rows = await client.query(DOMAIN, "bitfs.getPurchaseDestination", [seedHashHex, demandKeyHex]);
    return rows[0] ? String(rows[0].destination) : undefined;
  }
  async function read(seed: string, demand: string) {
    const key = demandKey(seed, demand);
    const destination = await readRecord(key.seedHashHex, key.demandKey);
    if (destination === "system") return undefined;
    if (!destination || !/^0[23][a-f0-9]{64}$/.test(destination)) throw new Error("采购文件区记录缺失或无效");
    return destination;
  }
  return {
    read,
    async bind(seed: string, demand: string, app?: string) {
      if (app !== undefined && !/^0[23][a-f0-9]{64}$/.test(app)) throw new Error("无效的应用公钥");
      const key = demandKey(seed, demand);
      const value = app ?? "system";
      const existing = await readRecord(key.seedHashHex, key.demandKey);
      if (existing !== undefined) {
        if (existing !== value) throw dbConflict("采购文件区记录已绑定其他发起方");
        return;
      }
      try {
        await client.transact(DOMAIN, [{
          statementId: "bitfs.insertPurchaseDestination",
          params: [key.seedHashHex, key.demandKey, value],
          expectChanges: 1,
        }]);
      } catch (error) {
        // 跨标签页并发绑定：插入约束错误不分类为冲突，一律以再读结果判定。
        const raced = await readRecord(key.seedHashHex, key.demandKey).catch(() => undefined);
        if (raced === value) return;
        if (raced !== undefined) throw dbConflict("采购文件区记录已绑定其他发起方");
        throw error;
      }
    },
    async forTask(owner: string, seed: string, id: string) {
      const rows = await createBitfsPurchaseTasks(client, owner, seed).list();
      const task = rows.find(row => row.taskId === id || row.sessionIds.includes(id));
      if (!task) throw new Error("采购任务不存在");
      return read(seed, task.demandId);
    },
  };
}
