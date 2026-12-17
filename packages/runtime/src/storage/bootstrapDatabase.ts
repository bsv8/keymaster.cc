// 启动库（细则 §一.3、§二）：只保存 key.json / network.json 两个文件记录与
// 分开存放的 meta 记录（实例归属、已创建插件 ID、清理意图）。
//
// 双文件同事务提交，KeyHold 与 network.json 的字节格式不变；
// meta 记录不是第三个文件，不参与“已初始化”判定。
import type { PluginDatabaseCleanupIntent, PluginDatabaseInstanceRecord } from "@keymaster/contracts";
import { BOOTSTRAP_DATABASE_NAME } from "@keymaster/contracts";
import { StorageRuntimeError } from "@keymaster/contracts/storage-internal";
import { idbRequest, openPluginDatabase, transactionDone, type PluginDatabaseConnection } from "./pluginDatabase.js";

export { BOOTSTRAP_DATABASE_NAME } from "@keymaster/contracts";
export type { PluginDatabaseCleanupIntent, PluginDatabaseInstanceRecord } from "@keymaster/contracts";

export const BOOTSTRAP_FILES_STORE = "files";
export const BOOTSTRAP_META_STORE = "meta";
export const BOOTSTRAP_KEY_PATH = "key.json";
export const BOOTSTRAP_NETWORK_PATH = "network.json";
export const BOOTSTRAP_META_INSTANCE = "instance";
export const BOOTSTRAP_META_CLEANUP = "cleanup";

export interface BootstrapFileRecord {
  path: string;
  bytes: Uint8Array;
  revision: number;
  contentType?: string;
  updatedAt: number;
}

export interface BootstrapFileCondition {
  ifNoneMatch?: boolean;
  ifRevision?: number;
}

interface MetaRecord<T = unknown> {
  key: string;
  value: T;
  revision: number;
  updatedAt: number;
}

function fail(message: string, code: "storage_unavailable" | "storage_conflict" | "storage_provider_error" = "storage_unavailable") {
  return new StorageRuntimeError(code, message);
}

function checkCondition(current: { revision: number } | undefined, condition: BootstrapFileCondition, label: string): void {
  if (condition.ifNoneMatch && current) throw fail(`${label} already exists`, "storage_conflict");
  if (condition.ifRevision !== undefined && condition.ifRevision !== (current?.revision ?? 0)) {
    throw fail(`${label} revision conflict`, "storage_conflict");
  }
}

export interface BootstrapDatabase {
  readonly connection: PluginDatabaseConnection;
  isClosed(): boolean;
  /** 同一只读事务取得双文件。 */
  readFiles(): Promise<{ key?: BootstrapFileRecord; network?: BootstrapFileRecord }>;
  /** 双文件同一写事务提交；全部条件先核对，再写入，等待 complete。 */
  commitFiles(
    files: { key: Uint8Array; network: Uint8Array },
    conditions: { key: BootstrapFileCondition; network: BootstrapFileCondition },
  ): Promise<{ keyRevision: number; networkRevision: number }>;
  getMeta<T>(key: string): Promise<{ value: T; revision: number } | undefined>;
  putMeta<T>(key: string, value: T, condition?: BootstrapFileCondition): Promise<number>;
  deleteMeta(key: string): Promise<void>;
  getInstance(): Promise<PluginDatabaseInstanceRecord | undefined>;
  putInstance(record: PluginDatabaseInstanceRecord): Promise<void>;
  getCleanupIntent(): Promise<PluginDatabaseCleanupIntent | undefined>;
  /** 清理意图持久化失败时不得开始删库——调用方必须 await 本方法成功后才删除。 */
  putCleanupIntent(intent: PluginDatabaseCleanupIntent): Promise<void>;
  clearCleanupIntent(): Promise<void>;
  close(): void;
}

const definition = {
  pluginId: "bootstrap",
  version: 1,
  upgrade(db: IDBDatabase) {
    if (!db.objectStoreNames.contains(BOOTSTRAP_FILES_STORE)) {
      db.createObjectStore(BOOTSTRAP_FILES_STORE, { keyPath: "path" });
    }
    if (!db.objectStoreNames.contains(BOOTSTRAP_META_STORE)) {
      db.createObjectStore(BOOTSTRAP_META_STORE, { keyPath: "key" });
    }
  },
};

export async function openBootstrapDatabase(hooks: { onBlocked?: () => void; onVersionChange?: () => void } = {}): Promise<BootstrapDatabase> {
  const connection = await openPluginDatabase(BOOTSTRAP_DATABASE_NAME, definition, hooks);

  async function readFiles() {
    return connection.run([BOOTSTRAP_FILES_STORE], "readonly", async (tx) => {
      const store = tx.objectStore(BOOTSTRAP_FILES_STORE);
      const [key, network] = await Promise.all([
        idbRequest(store.get(BOOTSTRAP_KEY_PATH) as IDBRequest<BootstrapFileRecord | undefined>),
        idbRequest(store.get(BOOTSTRAP_NETWORK_PATH) as IDBRequest<BootstrapFileRecord | undefined>),
      ]);
      return { key, network };
    });
  }

  async function commitFiles(
    files: { key: Uint8Array; network: Uint8Array },
    conditions: { key: BootstrapFileCondition; network: BootstrapFileCondition },
  ) {
    let keyRevision = 0;
    let networkRevision = 0;
    await connection.run([BOOTSTRAP_FILES_STORE], "readwrite", async (tx) => {
      const store = tx.objectStore(BOOTSTRAP_FILES_STORE);
      const currentKey = await idbRequest(store.get(BOOTSTRAP_KEY_PATH) as IDBRequest<BootstrapFileRecord | undefined>);
      const currentNetwork = await idbRequest(store.get(BOOTSTRAP_NETWORK_PATH) as IDBRequest<BootstrapFileRecord | undefined>);
      checkCondition(currentKey, conditions.key, BOOTSTRAP_KEY_PATH);
      checkCondition(currentNetwork, conditions.network, BOOTSTRAP_NETWORK_PATH);
      keyRevision = (currentKey?.revision ?? 0) + 1;
      networkRevision = (currentNetwork?.revision ?? 0) + 1;
      const updatedAt = Date.now();
      store.put({ path: BOOTSTRAP_KEY_PATH, bytes: files.key, revision: keyRevision, contentType: "application/json", updatedAt });
      store.put({ path: BOOTSTRAP_NETWORK_PATH, bytes: files.network, revision: networkRevision, contentType: "application/json", updatedAt });
      await transactionDone(tx);
    });
    return { keyRevision, networkRevision };
  }

  async function getMeta<T>(key: string) {
    return connection.run([BOOTSTRAP_META_STORE], "readonly", async (tx) => {
      const record = await idbRequest(tx.objectStore(BOOTSTRAP_META_STORE).get(key) as IDBRequest<MetaRecord<T> | undefined>);
      return record ? { value: record.value, revision: record.revision } : undefined;
    });
  }

  async function putMeta<T>(key: string, value: T, condition: BootstrapFileCondition = {}) {
    let revision = 0;
    await connection.run([BOOTSTRAP_META_STORE], "readwrite", async (tx) => {
      const store = tx.objectStore(BOOTSTRAP_META_STORE);
      const current = await idbRequest(store.get(key) as IDBRequest<MetaRecord<T> | undefined>);
      checkCondition(current, condition, `meta:${key}`);
      revision = (current?.revision ?? 0) + 1;
      store.put({ key, value, revision, updatedAt: Date.now() });
      await transactionDone(tx);
    });
    return revision;
  }

  async function deleteMeta(key: string) {
    await connection.run([BOOTSTRAP_META_STORE], "readwrite", async (tx) => {
      tx.objectStore(BOOTSTRAP_META_STORE).delete(key);
      await transactionDone(tx);
    });
  }

  return {
    connection,
    isClosed: () => connection.isClosed(),
    readFiles,
    commitFiles,
    getMeta,
    putMeta,
    deleteMeta,
    async getInstance() { return (await getMeta<PluginDatabaseInstanceRecord>(BOOTSTRAP_META_INSTANCE))?.value; },
    async putInstance(record) { await putMeta(BOOTSTRAP_META_INSTANCE, record); },
    async getCleanupIntent() { return (await getMeta<PluginDatabaseCleanupIntent>(BOOTSTRAP_META_CLEANUP))?.value; },
    async putCleanupIntent(intent) { await putMeta(BOOTSTRAP_META_CLEANUP, intent); },
    async clearCleanupIntent() { await deleteMeta(BOOTSTRAP_META_CLEANUP); },
    close: () => connection.close(),
  };
}
