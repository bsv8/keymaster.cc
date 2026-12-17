// 采购删除边界与恢复保留：删除记录按 Seed 单行存于 bitfs_deleted_history。
// 内容写入与删除共用按 Seed 串行锁；恢复内容行见 windowContent 的栅栏句柄。
import type { SqliteDomainClient } from "@keymaster/contracts";
import type { BitfsSessionRecord } from "./sessionJournal.js";
import type { BitfsFundingAccount } from "./funding.js";

const DOMAIN = "bitfs";

interface DeletedHistoryRecord {
  version: 1;
  seedHashHex: string;
  sessionIds: string[];
  hiddenSessionIds?: string[];
  erasableSessionIds?: string[];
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
export function bitfsContentLockKey(owner: string, seed: string): string {
  return `bitfs-content:${owner}:${seed}`;
}

const SESSION_ID = /^[0-9a-z][0-9a-z._-]{0,127}$/u;

function validateHistory(value: DeletedHistoryRecord, seed: string): { deleted: Set<string>; hidden: Set<string>; erasable: Set<string> } {
  if (value.version !== 1 || value.seedHashHex !== seed || !Array.isArray(value.sessionIds)
    || value.sessionIds.some(id => !SESSION_ID.test(id))) throw new Error("采购删除记录损坏");
  const deleted = new Set(value.sessionIds);
  if (value.hiddenSessionIds !== undefined && (!Array.isArray(value.hiddenSessionIds) || value.hiddenSessionIds.some(id => !deleted.has(id)))) throw new Error("采购隐藏记录损坏");
  if (value.erasableSessionIds !== undefined && (!Array.isArray(value.erasableSessionIds) || value.erasableSessionIds.some(id => !deleted.has(id)))) throw new Error("采购清理提交记录损坏");
  return { deleted, hidden: new Set(value.hiddenSessionIds ?? []), erasable: new Set(value.erasableSessionIds ?? []) };
}

async function readHistory(client: SqliteDomainClient, seed: string): Promise<{ deleted: Set<string>; hidden: Set<string>; erasable: Set<string> }> {
  if (!/^[0-9a-f]{64}$/.test(seed)) throw new Error("删除记录 Seed Hash 无效");
  const empty = { deleted: new Set<string>(), hidden: new Set<string>(), erasable: new Set<string>() };
  const rows = await client.query(DOMAIN, "bitfs.getDeletedHistory", [seed]);
  if (!rows[0]) return empty;
  const sessionRows = await client.query(DOMAIN, "bitfs.listDeletedHistorySessions", [seed]);
  return validateHistory({
    version: 1,
    seedHashHex: seed,
    sessionIds: sessionRows.filter((r) => String(r.kind) === "deleted").map((r) => String(r.session_id)),
    hiddenSessionIds: sessionRows.filter((r) => String(r.kind) === "hidden").map((r) => String(r.session_id)),
    erasableSessionIds: sessionRows.filter((r) => String(r.kind) === "erasable").map((r) => String(r.session_id)),
  }, seed);
}

export async function readBitfsDeletedHistory(client: SqliteDomainClient, seed: string): Promise<Set<string>> {
  return (await readHistory(client, seed)).deleted;
}
/** 只有清理成功才从普通历史隐藏，失败仍可看到原记录并重试。 */
export async function readBitfsHiddenHistory(client: SqliteDomainClient, seed: string): Promise<Set<string>> {
  return (await readHistory(client, seed)).hidden;
}
export async function readBitfsErasableHistory(client: SqliteDomainClient, seed: string): Promise<Set<string>> {
  return (await readHistory(client, seed)).erasable;
}

async function writeHistory(client: SqliteDomainClient, seed: string, mutate: (history: { deleted: Set<string>; hidden: Set<string>; erasable: Set<string> }) => void): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(seed)) throw new Error("删除记录 Seed Hash 无效");
  const history = await readHistory(client, seed);
  mutate(history);
  await client.transact(DOMAIN, [
    { statementId: "bitfs.upsertDeletedHistory", params: [seed] },
    { statementId: "bitfs.deleteDeletedHistorySessions", params: [seed] },
    ...[...history.deleted].map((sessionId) => ({ statementId: "bitfs.insertDeletedHistorySession", params: [seed, sessionId, "deleted"] })),
    ...[...history.hidden].map((sessionId) => ({ statementId: "bitfs.insertDeletedHistorySession", params: [seed, sessionId, "hidden"] })),
    ...[...history.erasable].map((sessionId) => ({ statementId: "bitfs.insertDeletedHistorySession", params: [seed, sessionId, "erasable"] })),
  ]);
}

export async function completeBitfsHistoryDeletion(client: SqliteDomainClient, seed: string, ids: readonly string[]): Promise<void> {
  await writeHistory(client, seed, (history) => {
    for (const id of ids) history.hidden.add(id);
  });
}
export async function markBitfsDeletedHistory(client: SqliteDomainClient, seed: string, ids: readonly string[], safeIds: readonly string[] = []): Promise<void> {
  await writeHistory(client, seed, (history) => {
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
