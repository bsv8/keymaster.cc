import { sha256Bytes } from "bitcoin-libp2p/identity";
import { Digest } from "masterseed";
import { idbRequest } from "@keymaster/runtime/storage";
import { BITFS_PURCHASE_DESTINATIONS_STORE } from "./database.js";
import { dbConflict, resolveConnection, type ConnectionProvider } from "../storage/rowStore.js";
import { createBitfsPurchaseTasks } from "./purchaseTasks.js";

// 报价可能直接触发采购。发布需求时先固定发起方身份（钱包 system 或应用公钥），
// 续传、仲裁与入库时按原任务读取并据此记录购买方；共享系统仓内不再决定读写位置。
export function purchaseDestinations(database: ConnectionProvider) {
  function demandKey(seed: string, demand: string) {
    if (!/^[a-f0-9]{64}$/.test(seed) || !demand) throw new Error("无效的采购需求");
    return { seedHashHex: seed, demandKey: Digest.fromBytes(sha256Bytes(new TextEncoder().encode(demand))).toHex() };
  }
  async function read(seed: string, demand: string) {
    const key = demandKey(seed, demand);
    const connection = await resolveConnection(database);
    const row = await connection.run([BITFS_PURCHASE_DESTINATIONS_STORE], "readonly", (tx) =>
      idbRequest(tx.objectStore(BITFS_PURCHASE_DESTINATIONS_STORE).get([key.seedHashHex, key.demandKey]) as IDBRequest<{ seedHashHex: string; demandKey: string; record: string } | undefined>));
    const destination = row?.record;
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
      const connection = await resolveConnection(database);
      await connection.run([BITFS_PURCHASE_DESTINATIONS_STORE], "readwrite", async (tx) => {
        const store = tx.objectStore(BITFS_PURCHASE_DESTINATIONS_STORE);
        const existing = await idbRequest(store.get([key.seedHashHex, key.demandKey]) as IDBRequest<{ seedHashHex: string; demandKey: string; record: string } | undefined>);
        if (existing) {
          if (existing.record !== value) throw dbConflict("采购文件区记录已绑定其他发起方");
          return;
        }
        await idbRequest(store.add({ ...key, record: value }) as IDBRequest<IDBValidKey>);
      });
    },
    async forTask(owner: string, seed: string, id: string) {
      const rows = await createBitfsPurchaseTasks(database, owner, seed).list();
      const task = rows.find(row => row.taskId === id || row.sessionIds.includes(id));
      if (!task) throw new Error("采购任务不存在");
      return read(seed, task.demandId);
    },
  };
}
