// 插件库行级访问基元：所有仓储经 PluginDatabaseConnection.run 在固定表集上
// 执行短事务，只等待本事务内的请求。连接由装配按插件归属签发，本层不关闭连接。
import type { PluginDatabaseConnection } from "@keymaster/contracts";
import { idbRequest } from "@keymaster/runtime/storage";

/** 已打开的连接，或按需解析连接的提供函数（窗口装配的惰性绑定）。 */
export type ConnectionProvider =
  | PluginDatabaseConnection
  | (() => Promise<PluginDatabaseConnection> | PluginDatabaseConnection);

export async function resolveConnection(provider: ConnectionProvider): Promise<PluginDatabaseConnection> {
  return typeof provider === "function"
    ? await (provider as () => Promise<PluginDatabaseConnection> | PluginDatabaseConnection)()
    : provider;
}

/** 条件写冲突错误：保留 storage_conflict 分类，供各仓储的 CAS 重试循环识别。 */
export function dbConflict(message: string): Error {
  const error = new Error(message);
  (error as { code?: string }).code = "storage_conflict";
  return error;
}

export function isDbConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  const name = (error as { name?: unknown }).name;
  return code === "storage_conflict" || name === "ConstraintError";
}

/** 在已有事务内按键点读一行。 */
export async function getRowAt<T>(tx: IDBTransaction, store: string, key: IDBValidKey): Promise<T | undefined> {
  return idbRequest(tx.objectStore(store).get(key) as IDBRequest<T | undefined>);
}

/** 在已有事务内写入一行（keyPath 在行内）。 */
export async function putRowAt<T>(tx: IDBTransaction, store: string, row: T): Promise<void> {
  await idbRequest(tx.objectStore(store).put(row) as IDBRequest<IDBValidKey>);
}

/** 在已有事务内删除一行。 */
export async function deleteRowAt(tx: IDBTransaction, store: string, key: IDBValidKey): Promise<void> {
  await idbRequest(tx.objectStore(store).delete(key) as IDBRequest<undefined>);
}

/** 一次只读/写短事务点读一行。 */
export async function getRow<T>(provider: ConnectionProvider, store: string, key: IDBValidKey): Promise<T | undefined> {
  const connection = await resolveConnection(provider);
  return connection.run([store], "readonly", (tx) => getRowAt<T>(tx, store, key));
}

/** 一次写事务写入一行。 */
export async function putRow<T>(provider: ConnectionProvider, store: string, row: T): Promise<void> {
  const connection = await resolveConnection(provider);
  await connection.run([store], "readwrite", (tx) => putRowAt(tx, store, row));
}

/** 一次写事务删除一行。 */
export async function deleteRow(provider: ConnectionProvider, store: string, key: IDBValidKey): Promise<void> {
  const connection = await resolveConnection(provider);
  await connection.run([store], "readwrite", (tx) => deleteRowAt(tx, store, key));
}

/**
 * 带 rev 字段的行 CAS 写入：expectedRev 为 undefined 表示仅新增；
 * 否则要求现有行 rev 与期望相等。成功后 rev 加一并返回。
 */
export async function putRowCas<T extends { rev: number }>(
  provider: ConnectionProvider,
  store: string,
  key: IDBValidKey,
  row: Omit<T, "rev">,
  expectedRev: number | undefined,
  conflictMessage: string,
): Promise<number> {
  const connection = await resolveConnection(provider);
  return connection.run([store], "readwrite", async (tx) => {
    const objectStore = tx.objectStore(store);
    const existing = await idbRequest(objectStore.get(key) as IDBRequest<T | undefined>);
    if (expectedRev === undefined) {
      if (existing) throw dbConflict(conflictMessage);
    } else if (!existing || existing.rev !== expectedRev) {
      throw dbConflict(conflictMessage);
    }
    const nextRev = (existing?.rev ?? 0) + 1;
    await idbRequest(objectStore.put({ ...row, rev: nextRev } as T) as IDBRequest<IDBValidKey>);
    return nextRev;
  });
}

export interface RowRangeOptions {
  index?: string;
  range?: IDBKeyRange | null;
}

/** 在已有事务内按主键或索引范围读取全部行（调用方控制范围，不做全表扫描的伪装）。 */
export async function listRowsAt<T>(tx: IDBTransaction, store: string, options: RowRangeOptions = {}): Promise<T[]> {
  const source = options.index === undefined ? tx.objectStore(store) : tx.objectStore(store).index(options.index);
  return idbRequest(source.getAll(options.range ?? undefined) as IDBRequest<T[]>);
}

/** 一次只读事务按范围列行。 */
export async function listRows<T>(provider: ConnectionProvider, store: string, options: RowRangeOptions = {}): Promise<T[]> {
  const connection = await resolveConnection(provider);
  return connection.run([store], "readonly", (tx) => listRowsAt<T>(tx, store, options));
}

/** 一次只读事务计数（可带索引范围）。 */
export async function countRows(provider: ConnectionProvider, store: string, options: RowRangeOptions = {}): Promise<number> {
  const connection = await resolveConnection(provider);
  return connection.run([store], "readonly", async (tx) => {
    const source = options.index === undefined ? tx.objectStore(store) : tx.objectStore(store).index(options.index);
    return idbRequest(source.count(options.range ?? undefined) as IDBRequest<number>);
  });
}

/** 在已有事务内按键范围删除全部行，返回删除数。 */
export async function deleteRowsAt(tx: IDBTransaction, store: string, keyRange: IDBKeyRange): Promise<number> {
  const objectStore = tx.objectStore(store);
  const keys = await idbRequest(objectStore.getAllKeys(keyRange) as IDBRequest<IDBValidKey[]>);
  for (const key of keys) await idbRequest(objectStore.delete(key) as IDBRequest<undefined>);
  return keys.length;
}

/** 需要按集合做 JSON 深比较的差异计算（按业务键逐行）。 */
export function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
