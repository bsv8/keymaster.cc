import { idbRequest } from "@keymaster/runtime/storage";
import { createBitfsSessionJournal } from "./sessionJournal.js";
import { createBitfsPurchaseTasks } from "./purchaseTasks.js";
import { deleteBitfsBuyerDownloadPlan } from "./buyerDownloadPlan.js";
import { deleteSchedulerTask } from "./schedulerHost/store.js";
import type { BitfsFundingAccount, BitfsFundingLedger } from "./funding.js";
import {
  BITFS_ARBITRATION_RECORDS_STORE,
  BITFS_EVIDENCE_STORE,
  BITFS_FUNDING_ACCOUNTS_STORE,
  BITFS_RECOVERY_CONTENT_STORE,
  BITFS_SESSIONS_STORE,
  BITFS_TX_OUTBOX_STORE,
  BITFS_TX_RAW_STORE,
} from "./database.js";
import { resolveConnection, type ConnectionProvider } from "../storage/rowStore.js";
import type { BitfsStagingContent } from "./windowContent.js";
import { bitfsSessionNeedsFundingRecovery, bitfsContentLockKey, withBitfsContentLock, markBitfsDeletedHistory, completeBitfsHistoryDeletion, readBitfsErasableHistory, readBitfsHiddenHistory } from "./purchaseRetention.js";

/** 清理用户明确选定的文件/采购历史。未结池仍是执行时原有账本记录，绝不在此创建池。 */
export async function deleteBitfsPurchaseData(input: {
  database: ConnectionProvider; staging: BitfsStagingContent; ledger: BitfsFundingLedger;
  owner: string; seed: string; sessionId?: string; assertActive(): void;
}) {
  const { database, staging, ledger, owner, seed } = input;
  if (!/^(02|03)[0-9a-f]{64}$/.test(owner) || !/^[0-9a-f]{64}$/.test(seed)) throw new Error("采购删除身份无效");
  const connection = await resolveConnection(database);
  return withBitfsContentLock(bitfsContentLockKey(database, owner, seed), async () => {
    input.assertActive();
    const sessions = createBitfsSessionJournal(database);
    const all: Awaited<ReturnType<typeof sessions.list>> = [];
    let pageCursor: string | undefined;
    do {
      const page = await sessions.listPage({ seedHashHex: seed, role: "buyer", limit: 200, ...(pageCursor === undefined ? {} : { cursor: pageCursor }) });
      all.push(...page.sessions);
      pageCursor = page.nextCursor;
    } while (pageCursor !== undefined);
    const tasks = createBitfsPurchaseTasks(database, owner, seed);
    const taskRows = await tasks.list();
    const targetTask = input.sessionId ? taskRows.find(t => t.sessionIds.includes(input.sessionId!)) : undefined;
    const targetIds = input.sessionId ? new Set(targetTask?.sessionIds ?? [input.sessionId]) : undefined;
    const selected = all.filter(s => s.ownerPublicKeyHex === owner && (!targetIds || targetIds.has(s.sessionId)));
    const accounts: BitfsFundingAccount[] = [];
    for (const network of ["main", "test"] as const) {
      const exists = await connection.run([BITFS_FUNDING_ACCOUNTS_STORE], "readonly", (tx) =>
        idbRequest(tx.objectStore(BITFS_FUNDING_ACCOUNTS_STORE).get([network, seed]) as IDBRequest<unknown>));
      if (exists !== undefined) accounts.push(await ledger.getAccount({ ownerPublicKeyHex: owner, seedHashHex: seed, network, nowMs: Date.now() }));
    }
    const previouslyErasable = await readBitfsErasableHistory(database, seed);
    const retained = selected.filter(s => {
      const pending = bitfsSessionNeedsFundingRecovery(s, accounts);
      // 上次已经验证结清但清理中断：账本可能已剪除，不能把旧签名误判成新责任。
      const hasLiveLedger = accounts.some(a => a.pools.some(p => p.poolId === s.sessionId && p.state !== "closed" && p.state !== "funding-failed")
        || a.transactions.some(t => t.poolId === s.sessionId && t.state !== "failed" && t.state !== "observed"));
      return pending && (!previouslyErasable.has(s.sessionId) || hasLiveLedger);
    });
    const removed = selected.filter(s => !retained.includes(s));
    const removedIds = new Set([...removed.map(s => s.sessionId), ...[...previouslyErasable].filter(id => (!targetIds || targetIds.has(id)) && !all.some(s => s.sessionId === id))]);
    // 先持久化边界。后续失败可重试，迟到内容只能写恢复隔离区。
    await markBitfsDeletedHistory(database, seed, selected.map(s => s.sessionId), [...removedIds]);
    input.assertActive();
    const alreadyHidden = await readBitfsHiddenHistory(database, seed);
    const selectedIds = new Set(selected.map(s => s.sessionId));
    if (taskRows.every(task => task.sessionIds.every(id => selectedIds.has(id) || alreadyHidden.has(id)))) {
      await staging.deleteStaged(seed);
    }
    // 已关闭池由账本自身串行、条件写清理。未终态交易和其它池不受影响。
    for (const account of accounts) await ledger.forgetClosedPools({ ownerPublicKeyHex: owner, seedHashHex: seed, network: account.network, poolIds: [...removedIds], nowMs: Date.now() });
    const beforeTxids = new Set(accounts.flatMap(a => a.transactions.map(t => t.txid)));
    const referencedTxids = new Set<string>();
    const accountRows = await connection.run([BITFS_FUNDING_ACCOUNTS_STORE], "readonly", (tx) =>
      idbRequest(tx.objectStore(BITFS_FUNDING_ACCOUNTS_STORE).getAll() as IDBRequest<Array<{ network: "main" | "test"; seedHashHex: string; record: { ownerPublicKeyHex: string } }>>));
    for (const row of accountRows) {
      const account = await ledger.getAccount({ ownerPublicKeyHex: row.record.ownerPublicKeyHex, seedHashHex: row.seedHashHex, network: row.network, nowMs: Date.now() });
      for (const pool of account.pools) { referencedTxids.add(pool.fundingTxid); if (pool.recoveryTxid) referencedTxids.add(pool.recoveryTxid); }
      for (const tx of account.transactions) { referencedTxids.add(tx.txid); for (const outpoint of tx.inputOutpoints) referencedTxids.add(outpoint.split(":")[0]!); }
    }
    for (const record of all.filter(s => !removedIds.has(s.sessionId))) if (record.pendingTxid) referencedTxids.add(record.pendingTxid);
    for (const txid of beforeTxids) if (!referencedTxids.has(txid)) {
      await connection.run([BITFS_TX_OUTBOX_STORE, BITFS_TX_RAW_STORE], "readwrite", async (tx) => {
        await idbRequest(tx.objectStore(BITFS_TX_OUTBOX_STORE).delete(txid) as IDBRequest<undefined>);
        await idbRequest(tx.objectStore(BITFS_TX_RAW_STORE).delete(txid) as IDBRequest<undefined>);
      });
    }
    for (const sessionId of removedIds) {
      input.assertActive();
      await connection.run([BITFS_EVIDENCE_STORE, BITFS_ARBITRATION_RECORDS_STORE, BITFS_SESSIONS_STORE, BITFS_RECOVERY_CONTENT_STORE], "readwrite", async (tx) => {
        const evidence = tx.objectStore(BITFS_EVIDENCE_STORE);
        const evidenceKeys = await idbRequest(evidence.getAllKeys(IDBKeyRange.bound([sessionId, ""], [sessionId, "\uffff"])) as IDBRequest<IDBValidKey[]>);
        for (const key of evidenceKeys) await idbRequest(evidence.delete(key) as IDBRequest<undefined>);
        await idbRequest(tx.objectStore(BITFS_ARBITRATION_RECORDS_STORE).delete(sessionId) as IDBRequest<undefined>);
        await idbRequest(tx.objectStore(BITFS_SESSIONS_STORE).delete(sessionId) as IDBRequest<undefined>);
        const recovery = tx.objectStore(BITFS_RECOVERY_CONTENT_STORE);
        const recoveryKeys = await idbRequest(recovery.getAllKeys(IDBKeyRange.bound([sessionId, ""], [sessionId, "\uffff"])) as IDBRequest<IDBValidKey[]>);
        for (const key of recoveryKeys) await idbRequest(recovery.delete(key) as IDBRequest<undefined>);
      });
    }
    for (const task of taskRows) {
      if (!task.sessionIds.some(id => removedIds.has(id) || selected.some(s => s.sessionId === id))) continue;
      if (task.state === "active") await tasks.end(task.taskId, "cancelled", Date.now());
      if (task.sessionIds.every(id => removedIds.has(id))) {
        if (!task.legacyPlan) await deleteBitfsBuyerDownloadPlan(database, seed, task.taskId);
        // 已无未结成员的任务可清理调度快照；否则失败读模型会把已删历史复活。
        await deleteSchedulerTask(database, task.taskId);
      }
    }
    await tasks.forgetSessions([...removedIds]);
    if (!(await tasks.list()).some(t => t.legacyPlan)) await deleteBitfsBuyerDownloadPlan(database, seed);
    input.assertActive();
    await completeBitfsHistoryDeletion(database, seed, [...selected.map(s => s.sessionId), ...removedIds]);
    return { deletedSessions: removed.length, retainedSessions: retained.length };
  });
}
