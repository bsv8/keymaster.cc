// MSFile 私有 IndexedDB 运行时封装：Block 反向索引与桶句柄。
//
// 数据库按规范公钥命名（keymaster.cc.msfile.v2.<publicKeyHex>），仅本模块允许
// open/delete；业务仓储只经下列受限函数存取，不接触 IDBDatabase。
// 二进制 Hash 直接作键（Uint8Array），展示层自行转十六进制。
import { validateStoragePublicKeyHex } from "@keymaster/contracts";
import { StorageRuntimeError } from "@keymaster/contracts/storage-internal";
import { idbRequest, transactionDone } from "./pluginDatabase.js";

const BLOCK_INDEX_STORE = "block_index";
const BUCKET_HANDLES_STORE = "bucket_handles";

function fail(message: string, code: "storage_unavailable" | "storage_provider_error" = "storage_unavailable"): StorageRuntimeError {
  return new StorageRuntimeError(code, message);
}

function storageKey(publicKeyHex: string): string {
  try {
    return validateStoragePublicKeyHex(publicKeyHex);
  } catch {
    throw fail("Invalid storage public key for MSFile KV naming");
  }
}

export function msFileKvDatabaseName(publicKeyHex: string): string {
  return `keymaster.cc.msfile.v2.${storageKey(publicKeyHex)}`;
}

/** OPFS 中本公钥 Seed 文件根目录名（与 SQLite 池目录同级、独立 v2 命名空间）。 */
export function msFileSeedsDirectoryName(publicKeyHex: string): string {
  return `msfile-seeds-v2-${storageKey(publicKeyHex)}`;
}

export interface BlockIndexEntry {
  readonly blockHash: Uint8Array;
  readonly blockIndex: number;
}

export interface MsFileBlockKv {
  getBlockIndex(seedHash: Uint8Array, blockHash: Uint8Array): Promise<number | undefined>;
  /** 批量写入同一 Seed 的块索引（单事务，调用方分批控制规模）。 */
  putBlockIndexes(seedHash: Uint8Array, entries: readonly BlockIndexEntry[]): Promise<void>;
  deleteBlocksBySeed(seedHash: Uint8Array): Promise<void>;
  getBucketHandle(bucketKey: string): Promise<FileSystemDirectoryHandle | undefined>;
  putBucketHandle(bucketKey: string, handle: FileSystemDirectoryHandle): Promise<void>;
  deleteBucketHandle(bucketKey: string): Promise<void>;
  close(): void;
}

export interface OpenMsFileKvHooks {
  onBlocked?: () => void;
}

interface BlockIndexRow { seedHash: Uint8Array; blockHash: Uint8Array; blockIndex: number }
interface BucketHandleRow { bucketKey: string; handle: FileSystemDirectoryHandle }

class MsFileBlockKvImpl implements MsFileBlockKv {
  private closed = false;
  constructor(
    private readonly name: string,
    private readonly database: IDBDatabase,
  ) {
    database.onversionchange = () => {
      this.closed = true;
      try { database.close(); } catch { /* already closing */ }
    };
  }

  private assertOpen(): void {
    if (this.closed || this.database.name !== this.name) throw fail(`MSFile KV database ${this.name} is closed`);
  }

  async getBlockIndex(seedHash: Uint8Array, blockHash: Uint8Array): Promise<number | undefined> {
    this.assertOpen();
    const row = await idbRequest(this.database.transaction(BLOCK_INDEX_STORE, "readonly").objectStore(BLOCK_INDEX_STORE).get([seedHash, blockHash] as unknown as IDBValidKey) as IDBRequest<BlockIndexRow | undefined>);
    return row?.blockIndex;
  }

  async putBlockIndexes(seedHash: Uint8Array, entries: readonly BlockIndexEntry[]): Promise<void> {
    if (entries.length === 0) return;
    this.assertOpen();
    const tx = this.database.transaction(BLOCK_INDEX_STORE, "readwrite");
    const store = tx.objectStore(BLOCK_INDEX_STORE);
    const done = transactionDone(tx);
    done.catch(() => undefined);
    try {
      for (const entry of entries) {
        store.put({ seedHash: seedHash.slice(), blockHash: entry.blockHash.slice(), blockIndex: entry.blockIndex });
      }
    } catch (error) {
      try { tx.abort(); } catch { /* already finished */ }
      await done.catch(() => undefined);
      throw error;
    }
    await done;
  }

  async deleteBlocksBySeed(seedHash: Uint8Array): Promise<void> {
    this.assertOpen();
    const min = new Uint8Array(0);
    const max = new Uint8Array(32).fill(0xff);
    const tx = this.database.transaction(BLOCK_INDEX_STORE, "readwrite");
    const store = tx.objectStore(BLOCK_INDEX_STORE);
    const done = transactionDone(tx);
    done.catch(() => undefined);
    try {
      await idbRequest(store.delete(IDBKeyRange.bound([seedHash, min] as unknown as IDBValidKey, [seedHash, max] as unknown as IDBValidKey)));
    } catch (error) {
      try { tx.abort(); } catch { /* already finished */ }
      await done.catch(() => undefined);
      throw error;
    }
    await done;
  }

  async getBucketHandle(bucketKey: string): Promise<FileSystemDirectoryHandle | undefined> {
    this.assertOpen();
    const row = await idbRequest(this.database.transaction(BUCKET_HANDLES_STORE, "readonly").objectStore(BUCKET_HANDLES_STORE).get(bucketKey) as IDBRequest<BucketHandleRow | undefined>);
    return row?.handle;
  }

  async putBucketHandle(bucketKey: string, handle: FileSystemDirectoryHandle): Promise<void> {
    this.assertOpen();
    const tx = this.database.transaction(BUCKET_HANDLES_STORE, "readwrite");
    const done = transactionDone(tx);
    done.catch(() => undefined);
    try {
      tx.objectStore(BUCKET_HANDLES_STORE).put({ bucketKey, handle });
    } catch (error) {
      try { tx.abort(); } catch { /* already finished */ }
      await done.catch(() => undefined);
      throw error;
    }
    await done;
  }

  async deleteBucketHandle(bucketKey: string): Promise<void> {
    this.assertOpen();
    const tx = this.database.transaction(BUCKET_HANDLES_STORE, "readwrite");
    const done = transactionDone(tx);
    done.catch(() => undefined);
    try {
      tx.objectStore(BUCKET_HANDLES_STORE).delete(bucketKey);
    } catch (error) {
      try { tx.abort(); } catch { /* already finished */ }
      await done.catch(() => undefined);
      throw error;
    }
    await done;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.database.close(); } catch { /* ignore */ }
  }
}

export function openMsFileKv(publicKeyHex: string, hooks: OpenMsFileKvHooks = {}): Promise<MsFileBlockKv> {
  const name = msFileKvDatabaseName(publicKeyHex);
  if (typeof indexedDB === "undefined") return Promise.reject(fail("IndexedDB is unavailable"));
  return new Promise<MsFileBlockKv>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onblocked = () => { hooks.onBlocked?.(); };
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(BLOCK_INDEX_STORE)) {
        db.createObjectStore(BLOCK_INDEX_STORE, { keyPath: ["seedHash", "blockHash"] });
      }
      if (!db.objectStoreNames.contains(BUCKET_HANDLES_STORE)) {
        db.createObjectStore(BUCKET_HANDLES_STORE, { keyPath: "bucketKey" });
      }
    };
    request.onerror = () => reject(request.error ?? fail("Failed to open MSFile KV database", "storage_provider_error"));
    request.onsuccess = () => resolve(new MsFileBlockKvImpl(name, request.result));
  });
}

/** 确保本公钥 MSFile KV 数据库存在（创建钱包时与 SQLite 一同就绪；既有库续用）。 */
export async function ensureMsFileKvDatabase(publicKeyHex: string): Promise<void> {
  const kv = await openMsFileKv(publicKeyHex);
  kv.close();
}

/** 精确删除本公钥 MSFile KV 数据库；不存在视为已完成（幂等）。 */
export function deleteMsFileKvDatabase(publicKeyHex: string, hooks: OpenMsFileKvHooks = {}): Promise<void> {
  const name = msFileKvDatabaseName(publicKeyHex);
  if (typeof indexedDB === "undefined") return Promise.reject(fail("IndexedDB is unavailable"));
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onblocked = () => { hooks.onBlocked?.(); };
    request.onerror = () => reject(request.error ?? fail("Failed to delete MSFile KV database", "storage_provider_error"));
    request.onsuccess = () => resolve();
  });
}

/** 删除本公钥 OPFS Seed 根目录并核对结果（调用前须先关持有句柄的 Worker）。 */
export async function deleteMsFileSeedsForPublicKey(publicKeyHex: string): Promise<void> {
  const storage = (globalThis as { navigator?: Navigator }).navigator?.storage;
  if (!storage?.getDirectory) throw fail("OPFS is unavailable in this context");
  const root = await storage.getDirectory();
  for (const extra of [`msfile-staging-v2-${storageKey(publicKeyHex)}`]) {
    try {
      await root.removeEntry(extra, { recursive: true });
    } catch { /* 不存在视为已清理 */ }
  }
  const name = msFileSeedsDirectoryName(publicKeyHex);
  let exists = true;
  try {
    await root.getDirectoryHandle(name);
  } catch {
    exists = false;
  }
  if (!exists) return;
  await root.removeEntry(name, { recursive: true });
  let stillExists = true;
  try {
    await root.getDirectoryHandle(name);
  } catch {
    stillExists = false;
  }
  if (stillExists) throw fail(`MSFile seeds directory for public key ${publicKeyHex} still exists after deletion`, "storage_provider_error");
}
