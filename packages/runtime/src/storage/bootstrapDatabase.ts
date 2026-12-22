// 启动库（v2 硬切命名空间）：文件区只保存标准 KeyHold `key.json` 一条记录，
// meta 区保存实例绑定（公钥、后端、prepared/committed、已创建插件 ID）与
// 清理意图。Key 与 committed 实例绑定在同一事务中条件提交；prepared 记录
// 单独存在不表示已初始化。旧库 `keymaster.cc.bootstrap` 不读、不写、不删。
import type { PluginDatabaseCleanupIntent, PluginDatabaseInstanceRecord } from "@keymaster/contracts";
import { BOOTSTRAP_DATABASE_NAME, validateStoragePublicKeyHex } from "@keymaster/contracts";
import { StorageRuntimeError } from "@keymaster/contracts/storage-internal";
import { idbRequest, openPluginDatabase, transactionDone, type PluginDatabaseConnection } from "./pluginDatabase.js";

export { BOOTSTRAP_DATABASE_NAME } from "@keymaster/contracts";
export type { PluginDatabaseCleanupIntent, PluginDatabaseInstanceRecord } from "@keymaster/contracts";

export const BOOTSTRAP_FILES_STORE = "files";
export const BOOTSTRAP_META_STORE = "meta";
export const BOOTSTRAP_KEY_PATH = "key.json";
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

function fail(message: string, code: "storage_unavailable" | "storage_conflict" | "storage_provider_error" | "storage_wallet_corrupt" | "storage_not_found" = "storage_unavailable") {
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
  /** 同一只读事务取得 Key 文件。 */
  readFiles(): Promise<{ key?: BootstrapFileRecord }>;
  /** 同一只读事务取得 Key 文件与实例绑定。 */
  readKeyAndInstance(): Promise<{ key?: BootstrapFileRecord; instance?: { record: PluginDatabaseInstanceRecord; revision: number } }>;
  /**
   * 单事务条件提交 Key 与实例绑定：全部条件先核对，再写入，等待 complete。
   * 非创建写入应回写既有 committed 绑定（同值、同 revision 条件），使公钥
   * 绑定在同一事务内被复核后才替换 Key。
   */
  commitKey(input: {
    bytes: Uint8Array;
    keyCondition: BootstrapFileCondition;
    instance: PluginDatabaseInstanceRecord;
    instanceCondition?: BootstrapFileCondition;
  }): Promise<{ keyRevision: number }>;
  /** 单事务条件删除 Key 与其实例绑定（退出当前钱包）；revision/公钥不符拒绝。 */
  deleteKeyAndInstance(input: { revision: number; publicKeyHex: string }): Promise<void>;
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
      const key = await idbRequest(store.get(BOOTSTRAP_KEY_PATH) as IDBRequest<BootstrapFileRecord | undefined>);
      return { key };
    });
  }

  async function readKeyAndInstance() {
    return connection.run([BOOTSTRAP_FILES_STORE, BOOTSTRAP_META_STORE], "readonly", async (tx) => {
      const [key, instance] = await Promise.all([
        idbRequest(tx.objectStore(BOOTSTRAP_FILES_STORE).get(BOOTSTRAP_KEY_PATH) as IDBRequest<BootstrapFileRecord | undefined>),
        idbRequest(tx.objectStore(BOOTSTRAP_META_STORE).get(BOOTSTRAP_META_INSTANCE) as IDBRequest<MetaRecord<PluginDatabaseInstanceRecord> | undefined>),
      ]);
      return { key, instance: instance ? { record: instance.value, revision: instance.revision } : undefined };
    });
  }

  async function commitKey(input: {
    bytes: Uint8Array;
    keyCondition: BootstrapFileCondition;
    instance: PluginDatabaseInstanceRecord;
    instanceCondition?: BootstrapFileCondition;
  }) {
    validateStoragePublicKeyHex(input.instance.publicKeyHex);
    let keyRevision = 0;
    await connection.run([BOOTSTRAP_FILES_STORE, BOOTSTRAP_META_STORE], "readwrite", async (tx) => {
      const files = tx.objectStore(BOOTSTRAP_FILES_STORE);
      const meta = tx.objectStore(BOOTSTRAP_META_STORE);
      const currentKey = await idbRequest(files.get(BOOTSTRAP_KEY_PATH) as IDBRequest<BootstrapFileRecord | undefined>);
      const currentInstance = await idbRequest(meta.get(BOOTSTRAP_META_INSTANCE) as IDBRequest<MetaRecord<PluginDatabaseInstanceRecord> | undefined>);
      checkCondition(currentKey, input.keyCondition, BOOTSTRAP_KEY_PATH);
      checkCondition(currentInstance, input.instanceCondition ?? {}, `meta:${BOOTSTRAP_META_INSTANCE}`);
      // 创建路径只允许覆盖 prepared 准备记录或无记录；committed 绑定存在时
      // 必须先退出/重置，不能由条件创建静默替换另一把 Key 的绑定。
      if (input.keyCondition.ifNoneMatch && currentInstance?.value.state === "committed") {
        throw fail("Wallet instance binding already exists", "storage_conflict");
      }
      const updatedAt = Date.now();
      keyRevision = (currentKey?.revision ?? 0) + 1;
      files.put({ path: BOOTSTRAP_KEY_PATH, bytes: input.bytes, revision: keyRevision, contentType: "application/json", updatedAt });
      meta.put({ key: BOOTSTRAP_META_INSTANCE, value: input.instance, revision: (currentInstance?.revision ?? 0) + 1, updatedAt });
      await transactionDone(tx);
    });
    return { keyRevision };
  }

  async function deleteKeyAndInstance(input: { revision: number; publicKeyHex: string }) {
    const publicKeyHex = validateStoragePublicKeyHex(input.publicKeyHex).toLowerCase();
    await connection.run([BOOTSTRAP_FILES_STORE, BOOTSTRAP_META_STORE], "readwrite", async (tx) => {
      const files = tx.objectStore(BOOTSTRAP_FILES_STORE);
      const meta = tx.objectStore(BOOTSTRAP_META_STORE);
      const currentKey = await idbRequest(files.get(BOOTSTRAP_KEY_PATH) as IDBRequest<BootstrapFileRecord | undefined>);
      const currentInstance = await idbRequest(meta.get(BOOTSTRAP_META_INSTANCE) as IDBRequest<MetaRecord<PluginDatabaseInstanceRecord> | undefined>);
      if (!currentKey) throw fail("Wallet Key does not exist", "storage_not_found");
      if (currentKey.revision !== input.revision) {
        throw fail(`${BOOTSTRAP_KEY_PATH} revision conflict`, "storage_conflict");
      }
      // 迟到的退出请求不能删除后来导入的 Key：绑定公钥必须与请求一致，
      // 且绑定须为 committed，否则拒绝整笔事务。
      if (!currentInstance || currentInstance.value.state !== "committed"
        || validateStoragePublicKeyHex(currentInstance.value.publicKeyHex).toLowerCase() !== publicKeyHex) {
        throw fail("Wallet instance binding does not match the exit request", "storage_conflict");
      }
      files.delete(BOOTSTRAP_KEY_PATH);
      meta.delete(BOOTSTRAP_META_INSTANCE);
      await transactionDone(tx);
    });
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
    readKeyAndInstance,
    commitKey,
    deleteKeyAndInstance,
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
