// 采购删除边界与恢复保留：删除记录按 Seed 单行存于 deleted_history。
// 内容写入与删除共用按 Seed 串行锁；恢复内容行见 windowContent 的栅栏句柄。
import type { PluginDatabaseConnection } from "@keymaster/contracts";
import { idbRequest } from "@keymaster/runtime/storage";
import { BITFS_DELETED_HISTORY_STORE } from "./database.js";
import { resolveConnection, type ConnectionProvider } from "../storage/rowStore.js";
import type { BitfsSessionRecord } from "./sessionJournal.js";
import type { BitfsFundingAccount } from "./funding.js";

interface DeletedHistoryRow {
  seedHashHex: string;
  record: {
    version: 1;
    seedHashHex: string;
    sessionIds: string[];
    hiddenSessionIds?: string[];
    erasableSessionIds?: string[];
  };
}

const queues = new Map<string, Promise<void>>();
/** 与内容写入共用的删除栅栏；不涉及签名、广播或资金操作。 */
export async function withBitfsContentLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const prior = queues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  queues.set(key, gate);
  await prior;
  try { return await run(); } finally { release(); if (queues.get(key) === gate) queues.delete(key); }
}
export function bitfsContentLockKey(database: ConnectionProvider, owner: string, seed: string): string {
  const name = typeof database === "object" && database !== null && "name" in database ? (database as PluginDatabaseConnection).name : "bitfs";
  return `${name}:${owner}:${seed}`;
}

const SESSION_ID = /^[0-9a-z][0-9a-z._-]{0,127}$/u;

function validateHistory(row: DeletedHistoryRow, seed: string): { deleted: Set<string>; hidden: Set<string>; erasable: Set<string> } {
  const value = row.record;
  if (value.version !== 1 || value.seedHashHex !== seed || !Array.isArray(value.sessionIds)
    || value.sessionIds.some(id => !SESSION_ID.test(id))) throw new Error("采购删除记录损坏");
  const deleted = new Set(value.sessionIds);
  if (value.hiddenSessionIds !== undefined && (!Array.isArray(value.hiddenSessionIds) || value.hiddenSessionIds.some(id => !deleted.has(id)))) throw new Error("采购隐藏记录损坏");
  if (value.erasableSessionIds !== undefined && (!Array.isArray(value.erasableSessionIds) || value.erasableSessionIds.some(id => !deleted.has(id)))) throw new Error("采购清理提交记录损坏");
  return { deleted, hidden: new Set(value.hiddenSessionIds ?? []), erasable: new Set(value.erasableSessionIds ?? []) };
}

async function readHistory(database: ConnectionProvider, seed: string): Promise<{ deleted: Set<string>; hidden: Set<string>; erasable: Set<string> }> {
  if (!/^[0-9a-f]{64}$/.test(seed)) throw new Error("删除记录 Seed Hash 无效");
  const connection = await resolveConnection(database);
  const empty = { deleted: new Set<string>(), hidden: new Set<string>(), erasable: new Set<string>() };
  const row = await connection.run([BITFS_DELETED_HISTORY_STORE], "readonly", (tx) =>
    idbRequest(tx.objectStore(BITFS_DELETED_HISTORY_STORE).get(seed) as IDBRequest<DeletedHistoryRow | undefined>));
  return row === undefined ? empty : validateHistory(row, seed);
}

export async function readBitfsDeletedHistory(database: ConnectionProvider, seed: string): Promise<Set<string>> {
  return (await readHistory(database, seed)).deleted;
}
/** 只有清理成功才从普通历史隐藏，失败仍可看到原记录并重试。 */
export async function readBitfsHiddenHistory(database: ConnectionProvider, seed: string): Promise<Set<string>> {
  return (await readHistory(database, seed)).hidden;
}
export async function readBitfsErasableHistory(database: ConnectionProvider, seed: string): Promise<Set<string>> {
  return (await readHistory(database, seed)).erasable;
}

async function writeHistory(database: ConnectionProvider, seed: string, mutate: (history: { deleted: Set<string>; hidden: Set<string>; erasable: Set<string> }) => void): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(seed)) throw new Error("删除记录 Seed Hash 无效");
  const connection = await resolveConnection(database);
  await connection.run([BITFS_DELETED_HISTORY_STORE], "readwrite", async (tx) => {
    const store = tx.objectStore(BITFS_DELETED_HISTORY_STORE);
    const row = await idbRequest(store.get(seed) as IDBRequest<DeletedHistoryRow | undefined>);
    const history = row === undefined
      ? { deleted: new Set<string>(), hidden: new Set<string>(), erasable: new Set<string>() }
      : validateHistory(row, seed);
    mutate(history);
    await idbRequest(store.put({
      seedHashHex: seed,
      record: {
        version: 1, seedHashHex: seed,
        sessionIds: [...history.deleted],
        hiddenSessionIds: [...history.hidden],
        erasableSessionIds: [...history.erasable],
      },
    } satisfies DeletedHistoryRow) as IDBRequest<IDBValidKey>);
  });
}

export async function completeBitfsHistoryDeletion(database: ConnectionProvider, seed: string, ids: readonly string[]): Promise<void> {
  await writeHistory(database, seed, (history) => {
    for (const id of ids) history.hidden.add(id);
  });
}
export async function markBitfsDeletedHistory(database: ConnectionProvider, seed: string, ids: readonly string[], safeIds: readonly string[] = []): Promise<void> {
  await writeHistory(database, seed, (history) => {
    for (const id of ids) history.deleted.add(id);
    for (const id of safeIds) history.erasable.add(id);
  });
}
/** 直接依据执行期间已维护的资金账本分类，不在删除时创建费用池记录。 */
export function bitfsSessionNeedsFundingRecovery(session: BitfsSessionRecord, accounts: readonly BitfsFundingAccount[]): boolean {
  const pools = accounts.flatMap(a => a.pools).filter(p => p.poolId === session.sessionId);
  const transactions = accounts.flatMap(a => a.transactions).filter(t => t.poolId === session.sessionId);
  if (transactions.some(t => t.state !== "failed" && t.state !== "observed")) return true;
  if (pools.length) return pools.some(p => p.state !== "closed" && !(p.state === "funding-failed" && session.phase === "cancelled" && transactions.every(t => t.state === "failed") && !session.pendingAuthorizationId && !session.pendingTxid));
  // 没有账本池不能据此认定未派发；先保留预签、交易和付款责任。
  if (session.pendingTxid || session.pendingAuthorizationId) return true;
  if (session.phase === "cancelled" && transactions.length && transactions.every(t => t.state === "failed")) return false;
  return session.evidence.some(name => ["kind2-opening-request", "kind3-opening-response", "funding-transaction", "opening-configuration"].includes(name)
    || name.startsWith("kind7-"));
}
