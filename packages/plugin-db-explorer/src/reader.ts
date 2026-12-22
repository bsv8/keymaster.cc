import { BOOTSTRAP_DATABASE_NAME, pluginDatabaseName } from "@keymaster/contracts";
import { SQLITE_DIAG_CHANNEL, SQLITE_DIAG_VIEW_MAX_OFFSET, msFileKvDatabaseName, msFileSeedsDirectoryName, type SqliteDiagRequest } from "@keymaster/runtime/storage";

export { SQLITE_DIAG_VIEW_MAX_OFFSET };

function belongsTo(name: string, publicKeyHex: string) {
  if (name === BOOTSTRAP_DATABASE_NAME) return true;
  if (name === msFileKvDatabaseName(publicKeyHex)) return true;
  const segments = name.match(/^keymaster\.cc\.plugin\.v2\.([0-9a-f]{66})\.(.+)$/iu);
  return !!segments && segments[1]!.toLowerCase() === publicKeyHex.toLowerCase()
    && name === pluginDatabaseName(publicKeyHex, segments[2]!);
}

export async function databases(publicKeyHex: string) {
  if (!indexedDB.databases) throw Error("IndexedDB.databases() unavailable");
  return (await indexedDB.databases()).flatMap(({name}) =>
    name && belongsTo(name, publicKeyHex) ? [name] : []).sort();
}

// Never create a missing database, including a deletion racing enumeration.
async function inspect<T>(publicKeyHex: string, name: string, read: (db: IDBDatabase) => Promise<T>) {
  if (!belongsTo(name, publicKeyHex)) throw Error("Wallet changed");
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name);
    let blocked = false;
    request.onupgradeneeded = () => request.transaction?.abort();
    request.onblocked = () => { blocked = true; reject(Error("Database busy")); };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => blocked ? request.result.close() : resolve(request.result);
  });
  db.onversionchange = () => db.close();
  try { return await read(db); } finally { db.close(); }
}

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

export function schema(publicKeyHex: string, name: string) {
  return inspect(publicKeyHex, name, async db => ({
    version: db.version,
    tables: Array.from(db.objectStoreNames, table => {
      const store = db.transaction(table, "readonly").objectStore(table);
      return { table, key: store.keyPath, indexes: Array.from(store.indexNames, id => {
        const index = store.index(id);
        return { id, key: index.keyPath, unique: index.unique, multi: index.multiEntry };
      }) };
    }),
  }));
}

export type Row = { key: IDBValidKey; primary: IDBValidKey };
export function page(publicKeyHex: string, name: string, table: string, index: string, query: string, after?: Row) {
  return inspect(publicKeyHex, name, async db => {
    let key: IDBValidKey | undefined;
    if (query.trim()) {
      try { key = JSON.parse(query); } catch { key = query; }
    }
    const range = key !== undefined ? IDBKeyRange.only(key)
      : after ? IDBKeyRange.lowerBound(after.key, !index) : undefined;
    const store = db.transaction(table, "readonly").objectStore(table);
    const source = index ? store.index(index) : store;
    const count = result(source.count(key === undefined ? undefined : IDBKeyRange.only(key)));
    const rows = new Promise<Row[]>((resolve, reject) => {
      const request = source.openKeyCursor(range);
      const items: Row[] = [];
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return resolve(items);
        if (after && indexedDB.cmp(cursor.key, after.key) === 0) {
          const diff = indexedDB.cmp(cursor.primaryKey, after.primary);
          if (diff < 0) return cursor.continuePrimaryKey(after.key, after.primary);
          if (!diff) return cursor.continue();
        }
        items.push({ key: cursor.key, primary: cursor.primaryKey });
        if (items.length > 50) return resolve(items);
        cursor.continue();
      };
    });
    const [total, items] = await Promise.all([count, rows]);
    return { total, items: items.slice(0, 50), more: items.length > 50 };
  });
}

export function detail(publicKeyHex: string, name: string, table: string, primary: IDBValidKey) {
  return inspect(publicKeyHex, name, async db =>
    result(db.transaction(table, "readonly").objectStore(table).get(primary) as IDBRequest<unknown>));
}

export function format(value: unknown, full = false): string {
  return JSON.stringify(value, (_, item) => {
    if (typeof item === "bigint") return String(item);
    if (item instanceof ArrayBuffer || ArrayBuffer.isView(item)) {
      const bytes = item instanceof ArrayBuffer ? new Uint8Array(item) : new Uint8Array(item.buffer, item.byteOffset, item.byteLength);
      const part = full ? bytes : bytes.subarray(0, 256);
      let hex = "";
      for (const byte of part) hex += byte.toString(16).padStart(2, "0");
      return { bytes: bytes.length, hex: hex + (part.length < bytes.length ? "…" : "") };
    }
    return item;
  }, 2) ?? "undefined";
}

// ---- 共享 SQLite 只读诊断（经 Leader 宿主转发到 DB Worker 的 diagnose 通道） ----

export interface SqliteDiagObject { type: string; name: string; tbl_name: string }

function diagRequest<T>(publicKeyHex: string, runGeneration: string, request: Omit<SqliteDiagRequest, "kind" | "requestId" | "publicKeyHex" | "runGeneration">): Promise<T> {
  return new Promise((resolve, reject) => {
    const channel = new BroadcastChannel(SQLITE_DIAG_CHANNEL);
    const requestId = `diag-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const timer = setTimeout(() => { channel.close(); reject(new Error("SQLite 诊断超时（Leader 未就绪）")); }, 15_000);
    channel.onmessage = (event: MessageEvent) => {
      const msg = event.data as { kind?: string; requestId?: string; ok?: boolean; results?: Array<{ rows: Record<string, unknown>[] }>; error?: string };
      if (!msg || msg.requestId !== requestId) return;
      clearTimeout(timer);
      channel.close();
      if (msg.ok) resolve(msg.results as T);
      else reject(new Error(msg.error ?? "SQLite 诊断失败"));
    };
    channel.postMessage({ kind: "diag", requestId, publicKeyHex, runGeneration, ...request });
  });
}

export async function sqliteObjects(publicKeyHex: string, runGeneration: string): Promise<SqliteDiagObject[]> {
  const results = await diagRequest<Array<{ rows: SqliteDiagObject[] }>>(publicKeyHex, runGeneration, { action: "objects" });
  return results[0]?.rows ?? [];
}

export interface SqliteColumnInfo {
  cid: number;
  name: string;
  type: string;
  /** 0=非主键，>0 为主键内顺序（联合主键按此序号排序）。 */
  pk: number;
  notnull: number;
  dflt_value: unknown;
}

export interface SqliteForeignKeyInfo {
  id: number;
  seq: number;
  table: string;
  from: string;
  /** null 表示引用目标表的主键（未显式声明列）。 */
  to: string | null;
  on_update: string | null;
  on_delete: string | null;
  match: string | null;
}

export interface SqliteIndexColumnInfo {
  seqno: number;
  cid: number;
  /** null 表示表达式索引列（index_info 不给出列名）。 */
  name: string | null;
}

export interface SqliteIndexInfo {
  name: string;
  unique: boolean;
  /** SQLite index_list.origin：'c'=普通索引、'pk'=主键、'u'=唯一约束。 */
  origin: string;
  partial: boolean;
  kind: "PRIMARY" | "UNIQUE" | "INDEX";
  columns: SqliteIndexColumnInfo[];
}

export interface SqliteTableInfo {
  columns: SqliteColumnInfo[];
  foreignKeys: SqliteForeignKeyInfo[];
  indexes: SqliteIndexInfo[];
}

function diagNumber(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function diagText(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function diagNullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function diagFlag(value: unknown): boolean {
  return value === true || value === 1 || value === 1n || value === "1";
}

/** 按 SQLite `cid` 顺序规范列定义；不以数据行的键序推断结构。 */
export function normalizeSqliteColumns(rows: ReadonlyArray<Record<string, unknown>>): SqliteColumnInfo[] {
  return rows
    .map(row => ({
      cid: diagNumber(row.cid),
      name: diagText(row.name),
      type: diagText(row.type),
      pk: diagNumber(row.pk),
      notnull: diagNumber(row.notnull),
      dflt_value: row.dflt_value ?? null,
    }))
    .sort((a, b) => a.cid - b.cid);
}

export function normalizeSqliteForeignKeys(rows: ReadonlyArray<Record<string, unknown>>): SqliteForeignKeyInfo[] {
  return rows
    .map(row => ({
      id: diagNumber(row.id),
      seq: diagNumber(row.seq),
      table: diagText(row.table),
      from: diagText(row.from),
      to: diagNullableText(row.to),
      on_update: diagNullableText(row.on_update),
      on_delete: diagNullableText(row.on_delete),
      match: diagNullableText(row.match),
    }))
    .sort((a, b) => a.id - b.id || a.seq - b.seq);
}

/**
 * 把诊断通道的扁平索引行按索引名聚合：同一联合索引一行，
 * 字段按 `seqno`（索引内顺序）排列；保留原名与唯一/主键/普通区分。
 */
export function groupSqliteIndexes(rows: ReadonlyArray<Record<string, unknown>>): SqliteIndexInfo[] {
  const grouped = new Map<string, SqliteIndexInfo & { seen: Set<number> }>();
  const order: string[] = [];
  for (const row of rows) {
    const name = diagText(row.index_name);
    if (!name) continue;
    let info = grouped.get(name);
    if (!info) {
      info = { name, unique: false, origin: "", partial: false, kind: "INDEX", columns: [], seen: new Set() };
      grouped.set(name, info);
      order.push(name);
    }
    if (diagFlag(row.unique)) info.unique = true;
    if (diagFlag(row.partial)) info.partial = true;
    const origin = diagText(row.origin);
    if (origin && !info.origin) info.origin = origin;
    const seqno = diagNumber(row.seqno);
    if (!info.seen.has(seqno)) {
      info.seen.add(seqno);
      info.columns.push({ seqno, cid: diagNumber(row.cid), name: row.name === null || row.name === undefined ? null : String(row.name) });
    }
  }
  return order.map(name => {
    const info = grouped.get(name)!;
    info.columns.sort((a, b) => a.seqno - b.seqno);
    info.kind = info.origin === "pk" ? "PRIMARY" : info.unique ? "UNIQUE" : "INDEX";
    const { seen: _seen, ...rest } = info;
    return rest;
  });
}

/** 主键徽章：单列主键为 `PK`，联合主键按 `pk` 序号为 `PK1`、`PK2`… */
export function sqlitePkBadge(column: Pick<SqliteColumnInfo, "pk">, pkCount: number): string {
  if (column.pk <= 0) return "";
  return pkCount > 1 ? `PK${column.pk}` : "PK";
}

/**
 * 按真实元数据计算每列徽章（顺序 PK、FK、UQ、IDX）：
 * FK 来自外键定义，UQ 来自唯一索引/约束，IDX 来自普通索引；不按列名猜测。
 */
export function sqliteColumnBadges(info: Pick<SqliteTableInfo, "columns" | "foreignKeys" | "indexes">): Map<string, string[]> {
  const pkCount = info.columns.filter(c => c.pk > 0).length;
  const fkColumns = new Set(info.foreignKeys.map(fk => fk.from));
  const uniqueColumns = new Set<string>();
  const indexedColumns = new Set<string>();
  for (const index of info.indexes) {
    for (const column of index.columns) {
      if (column.name === null) continue;
      if (index.kind === "UNIQUE") uniqueColumns.add(column.name);
      else if (index.kind === "INDEX") indexedColumns.add(column.name);
    }
  }
  const badges = new Map<string, string[]>();
  for (const column of info.columns) {
    const list: string[] = [];
    const pk = sqlitePkBadge(column, pkCount);
    if (pk) list.push(pk);
    if (fkColumns.has(column.name)) list.push("FK");
    if (uniqueColumns.has(column.name)) list.push("UQ");
    if (indexedColumns.has(column.name)) list.push("IDX");
    badges.set(column.name, list);
  }
  return badges;
}

/** 对象导航分组键（仅展示分组，不改变权限或归属）。 */
export type SqliteObjectGroupKey =
  | "msfile" | "bitfs" | "apps" | "p2pkh" | "settings" | "protocol" | "ai" | "sat" | "vault"
  | "publicViews" | "views" | "system" | "other";

export const SQLITE_OBJECT_GROUP_ORDER: readonly SqliteObjectGroupKey[] = [
  "msfile", "bitfs", "apps", "p2pkh", "settings", "protocol", "ai", "sat", "vault",
  "publicViews", "views", "system", "other",
];

const SQLITE_TABLE_PREFIX_GROUPS: ReadonlyArray<readonly [string, SqliteObjectGroupKey]> = [
  ["msfile_", "msfile"],
  ["bitfs_", "bitfs"],
  ["apps_", "apps"],
  ["p2pkh_", "p2pkh"],
  ["settings_", "settings"],
  ["protocol_", "protocol"],
  ["ai_", "ai"],
  ["sat_", "sat"],
  ["vault_", "vault"],
];

export function sqliteObjectGroupKey(object: Pick<SqliteDiagObject, "type" | "name">): SqliteObjectGroupKey {
  if (object.type === "view") return object.name.startsWith("public_") ? "publicViews" : "views";
  if (object.name === "schema_versions") return "system";
  for (const [prefix, key] of SQLITE_TABLE_PREFIX_GROUPS) {
    if (object.name.startsWith(prefix)) return key;
  }
  return "other";
}

export async function sqliteInfo(publicKeyHex: string, runGeneration: string, table: string): Promise<SqliteTableInfo> {
  const results = await diagRequest<Array<{ rows: Array<Record<string, unknown>> }>>(publicKeyHex, runGeneration, { action: "info", table });
  return {
    columns: normalizeSqliteColumns(results[0]?.rows ?? []),
    foreignKeys: normalizeSqliteForeignKeys(results[1]?.rows ?? []),
    indexes: groupSqliteIndexes(results[2]?.rows ?? []),
  };
}

export interface SqlitePage {
  rows: Array<Record<string, unknown>>;
  nextAfterRowid?: number;
  hasMore: boolean;
}

export async function sqlitePage(
  publicKeyHex: string,
  runGeneration: string,
  table: string,
  input: { afterRowid?: number; offset?: number; isView: boolean },
): Promise<SqlitePage> {
  const results = await diagRequest<Array<{ rows: Array<Record<string, unknown>> }>>(publicKeyHex, runGeneration, {
    action: "page",
    table,
    limit: 51,
    ...(input.isView ? { offset: input.offset ?? 0 } : { afterRowid: input.afterRowid ?? -1 }),
  });
  const rows = results[0]?.rows ?? [];
  const pageRows = rows.slice(0, 50);
  const last = pageRows[pageRows.length - 1];
  return {
    rows: pageRows,
    hasMore: rows.length > 50,
    ...(last && typeof last.__diag_rowid === "number" ? { nextAfterRowid: last.__diag_rowid as number } : {}),
  };
}

// ---- OPFS Seed 只读浏览（msfile-seeds-<publicKeyHex>） ----

async function seedsGenerationDir(publicKeyHex: string, create: false): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(msFileSeedsDirectoryName(publicKeyHex), { create });
}

export async function seedPrefixes(publicKeyHex: string): Promise<string[]> {
  try {
    const dir = await seedsGenerationDir(publicKeyHex, false);
    const names: string[] = [];
    const iterable = dir as FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> };
    for await (const entry of iterable.values()) {
      if (entry.kind === "directory") names.push(entry.name);
    }
    return names.sort();
  } catch {
    return [];
  }
}

export interface SeedEntryInfo { hashHex: string; size: number }

export async function seedsInPrefix(publicKeyHex: string, prefix: string): Promise<SeedEntryInfo[]> {
  const root = await seedsGenerationDir(publicKeyHex, false);
  const dir = await root.getDirectoryHandle(prefix, { create: false });
  const out: SeedEntryInfo[] = [];
  const iterable = dir as FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> };
  for await (const entry of iterable.values()) {
    if (entry.kind !== "file" || !entry.name.endsWith(".seed")) continue;
    const file = await (entry as FileSystemFileHandle).getFile();
    out.push({ hashHex: entry.name.slice(0, -".seed".length), size: file.size });
  }
  return out.sort((a, b) => a.hashHex.localeCompare(b.hashHex));
}

export async function readSeedBlockHash(publicKeyHex: string, hashHex: string, blockIndex: number): Promise<string> {
  if (!/^[0-9a-f]{64}$/u.test(hashHex)) throw new Error("Seed Hash 无效");
  if (!Number.isSafeInteger(blockIndex) || blockIndex < 0) throw new Error("Block 序号无效");
  const root = await seedsGenerationDir(publicKeyHex, false);
  const dir = await root.getDirectoryHandle(hashHex.slice(0, 2), { create: false });
  const handle = await dir.getFileHandle(`${hashHex}.seed`, { create: false });
  const file = await handle.getFile();
  const offset = blockIndex * 32;
  if (offset + 32 > file.size) throw new Error("Block 序号超出 Seed 范围");
  const bytes = new Uint8Array(await file.slice(offset, offset + 32).arrayBuffer());
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
