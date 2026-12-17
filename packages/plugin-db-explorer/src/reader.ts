import { BOOTSTRAP_DATABASE_NAME, pluginDatabaseName } from "@keymaster/contracts";

function belongsTo(name: string, generation: string) {
  if (name === BOOTSTRAP_DATABASE_NAME) return true;
  const id = name.match(/^keymaster\.cc\.plugin\.[^.]+\.([a-z0-9][a-z0-9._-]{0,62})$/i)?.[1];
  return !!id && name === pluginDatabaseName(generation, id);
}

export async function databases(generation: string) {
  if (!indexedDB.databases) throw Error("IndexedDB.databases() unavailable");
  return (await indexedDB.databases()).flatMap(({name}) =>
    name && belongsTo(name, generation) ? [name] : []).sort();
}

// Never create a missing database, including a deletion racing enumeration.
async function inspect<T>(generation: string, name: string, read: (db: IDBDatabase) => Promise<T>) {
  if (!belongsTo(name, generation)) throw Error("Wallet changed");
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

export function schema(generation: string, name: string) {
  return inspect(generation, name, async db => ({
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
export function page(generation: string, name: string, table: string, index: string, query: string, after?: Row) {
  return inspect(generation, name, async db => {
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

export function detail(generation: string, name: string, table: string, primary: IDBValidKey) {
  return inspect(generation, name, async db =>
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
