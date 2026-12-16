import type { WalletObjectMeta, WalletObject, WalletWriteCondition, WalletPutResult, WalletBatchOperation, WalletBatchCondition, WalletBatchInput, WalletBatchResult, WalletStore } from "@keymaster/contracts/storage-internal";
export type { WalletObjectMeta, WalletObject, WalletWriteCondition, WalletPutResult, WalletBatchOperation, WalletBatchCondition, WalletBatchInput, WalletBatchResult, WalletStore } from "@keymaster/contracts/storage-internal";
// 单 Key 钱包的正式本地介质。
//
// 这是本仓库唯一允许直接操作 IndexedDB 的生产文件（同时含 MSFile 文件仓五表引擎）:插件、页面和上层模块都
// 只能通过受限句柄使用它,不能自报路径、module 或 purpose。
//
// 与旧桶 Provider 的关键差异:
//   - 数据库独立为 keymaster.wallet,与旧 keymaster.local 完全分离,新版本
//     不读取、不迁移旧数据;
//   - 对象主键就是规范化的相对 path,没有桶身份与钱包 Owner 前缀;
//   - 条件创建、版本比较、写入、批量提交和重置都在同一个事务内完成,
//     成功依据是事务完成事件而不是单个 request;
//   - 字节与元数据分两个仓库,分页列举只读元数据,不会为翻页搬全部字节。

import {
  isPlatformReservedPath,
  WALLET_CURRENT_SCHEMA_VERSION,
  WALLET_KEYHOLD_PATH,
  WALLET_NETWORK_PATH,
  WALLET_META_FORMAT,
  WALLET_META_PATH,
  normalizeRelativeStoragePath,
} from "@keymaster/contracts";
import type { StorageErrorCode } from "@keymaster/contracts";
import { StorageRuntimeError, storageErrorCode } from "@keymaster/contracts/storage-internal";
import type {
  MsFileCommitInput,
  MsFileCommitResult,
  MsFileFileEntry,
  MsFileMutationResult,
  MsFileImportRegistration,
  MsFileSearchInput,
  MsFileSearchPage,
  MsFileSeedHashPage,
  MsFileSeedHashPageInput,
  MsFileSeedPage,
  MsFileSeedPageInput,
  MsFileSeedStat,
  MsFileSeedSummary,
  MsFileSeedVerifyResult,
  MsFileSourceOption,
  MsFileSourceType,
  MsFileStagingImport,
  MsFileVolume,
} from "@keymaster/contracts";
import {
  MSFILE_VOLUME_PAGE_LIMIT,
  MSFILE_VOLUME_PAGE_LIMIT_MAX,
  MsFileVolumeError,
  assertCanonicalUint64Decimal,
  assertMsFileDescription,
  assertMsFileFileName,
  isValidMsFileSourcePublicKeyHex,
  makeMsFileSearchName,
  makeMsFileSearchTokens,
  makeMsFileSizeKey,
  normalizeMsFileSearchQuery,
} from "@keymaster/contracts";

/** 生产数据库名;与旧桶数据库刻意分开,避免误读旧复合主键。 */
export const WALLET_DATABASE_NAME = "keymaster.wallet";
/** 字节仓库名。 */
export const WALLET_OBJECT_STORE = "objects";
/** 元数据仓库名;与字节同事务写入,供分页列举使用。 */
export const WALLET_INDEX_STORE = "objectIndex";
/** IndexedDB schema 版本。 */
export const WALLET_SCHEMA_VERSION = 1;
/** list 一页的默认与硬上限。 */
export const WALLET_LIST_DEFAULT_LIMIT = 200;
export const WALLET_LIST_MAX_LIMIT = 1000;

export interface IndexedDbWalletStoreOptions {
  /** 测试/宿主可注入的 IndexedDB 实现;缺省取当前全局。 */
  indexedDB?: IDBFactory;
  /** 测试可覆盖数据库名;生产固定使用 WALLET_DATABASE_NAME。 */
  databaseName?: string;
  /** 测试可覆盖字节仓库名。 */
  storeName?: string;
  /** 测试可覆盖元数据仓库名。 */
  indexStoreName?: string;
  /** 测试可注入时钟。 */
  now?: () => number;
}

/** 字节仓库的物理形状:内嵌元数据,单仓库即可完成读取。 */
interface StoredObjectBytes {
  bytes: Uint8Array;
  meta: WalletObjectMeta;
}

function fail(code: StorageErrorCode, message: string): StorageRuntimeError {
  return new StorageRuntimeError(code, message);
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

/**
 * 事务完成才是提交成功的依据。
 *
 * 单个 request 成功只说明操作进入事务;崩溃或 abort 仍会丢弃它。只有
 * oncomplete 才代表这一批写入已经持久提交。
 */
function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction was aborted"));
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
  });
}

function mapIndexedDbError(caught: unknown): StorageRuntimeError {
  if (caught instanceof StorageRuntimeError) return caught;
  // 跨 realm 传输后的领域错误可能丢原型,但保留 code。
  const transported = storageErrorCode(caught);
  if (transported) return fail(transported, "IndexedDB wallet operation failed");
  const name = caught && typeof caught === "object" ? (caught as { name?: unknown }).name : undefined;
  if (name === "QuotaExceededError") return fail("storage_limit_exceeded", "IndexedDB quota was exceeded");
  if (name === "AbortError") return fail("storage_unavailable", "Storage operation was cancelled");
  if (name === "SecurityError" || name === "InvalidStateError") throw fail("storage_unavailable", "IndexedDB storage is unavailable");
  if (name === "VersionError") throw fail("storage_wallet_unsupported", "IndexedDB schema version is not supported");
  if (name === "NotFoundError") throw fail("storage_not_found", "Storage object was not found");
  const detail = caught instanceof Error ? caught.name + ": " + caught.message : String(caught);
  return fail("storage_provider_error", "IndexedDB wallet operation failed: " + detail);
}

function openDatabase(
  factory: IDBFactory,
  databaseName: string,
  storeName: string,
  indexStoreName: string,
  invalidate: (error: StorageRuntimeError) => void,
): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(databaseName, WALLET_SCHEMA_VERSION);
    } catch (caught) {
      reject(mapIndexedDbError(caught));
      return;
    }
    request.onupgradeneeded = () => {
      const database = request.result;
      // 主键在 createObjectStore 时就固定为 path 本身:「对象主键不含 bucketId
      // 与钱包 Owner 前缀」是结构约束,不是一个可绕过的约定字段。
      if (!database.objectStoreNames.contains(storeName)) database.createObjectStore(storeName);
      if (!database.objectStoreNames.contains(indexStoreName)) database.createObjectStore(indexStoreName);
    };
    request.onsuccess = () => {
      const database = request.result;
      // 版本变化(升级或另一个标签页删除数据库)时立即让出连接,
      // 不把旧连接当成仍然可写。
      database.onversionchange = (event) => {
        // 不能自动重开：删除/升级可能已更换钱包真值，旧会话不得继续写入。
        invalidate(event.newVersion === null
          ? fail("storage_unavailable", "钱包数据库已被删除，请刷新页面重新加载钱包。")
          : fail("storage_wallet_unsupported", "钱包数据库版本已变更，请刷新页面加载对应版本。"));
        database.close();
      };
      database.onclose = () => invalidate(fail("storage_unavailable", "钱包数据库连接已关闭，请刷新页面重新加载钱包。"));
      resolve(database);
    };
    request.onerror = () => reject(mapIndexedDbError(request.error ?? new Error("IndexedDB open failed")));
    request.onblocked = () => reject(fail("storage_unavailable", "IndexedDB upgrade is blocked by another connection"));
  });
}

/**
 * 游标编码的是「上一页最后一个主键」,而不是偏移量。
 *
 * 因此并发写入不会让游标跳项或失效:下一页从该主键之后开始,与分页期间新增的
 * 对象无关。
 */
function encodeCursor(path: string): string {
  // 业务路径允许非 ASCII(例如「联系人01.json」),所以游标必须按 UTF-8 编码:
  // btoa 只接受 Latin-1,直接编码中文路径会抛 InvalidCharacterError。
  const json = JSON.stringify({ version: 1, path });
  const utf8 = new TextEncoder().encode(json);
  let binary = "";
  for (const byte of utf8) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeCursor(cursor: string | undefined): string | undefined {
  if (!cursor) return undefined;
  try {
    const binary = atob(cursor);
    const utf8 = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const value = JSON.parse(new TextDecoder().decode(utf8)) as { version?: number; path?: unknown };
    if (value.version !== 1 || typeof value.path !== "string" || value.path.length === 0) throw new Error("bad cursor");
    return value.path;
  } catch {
    throw fail("storage_invalid_path", "Storage cursor is invalid");
  }
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined) return WALLET_LIST_DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1) throw fail("storage_invalid_path", "Storage list limit is invalid");
  return Math.min(limit, WALLET_LIST_MAX_LIMIT);
}

/** 前缀一律规范化为以 / 结尾,让「目录前缀」与「文件名前缀」行为一致。 */
function normalizePrefix(prefix: string | undefined): string {
  if (prefix === undefined || prefix === "") return "";
  if (prefix.endsWith("/")) return normalizeRelativeStoragePath(prefix.slice(0, -1)) + "/";
  return normalizeRelativeStoragePath(prefix) + "/";
}

function assertPath(path: string): string {
  try {
    return normalizeRelativeStoragePath(path);
  } catch {
    // 路径被拒绝是调用方的输入问题,不是介质故障:必须落成可区分的
    // storage_invalid_path,而不是笼统的 provider 错误。
    throw fail("storage_invalid_path", "Storage path is invalid");
  }
}

/**
 * 主键范围。
 *
 * 前缀列举直接用前缀构造上下界,而不是先取全库再过滤:大目录翻页不该把整个
 * 索引读进内存。字符串上界用 prefix + U+FFFF 覆盖该前缀下所有 path。
 */
function keyRangeFor(prefix: string, after: string | undefined): IDBKeyRange | undefined {
  if (prefix !== "") {
    return after === undefined
      ? IDBKeyRange.bound(prefix, prefix + "\uffff")
      : IDBKeyRange.bound(after, prefix + "\uffff", true);
  }
  return after === undefined ? undefined : IDBKeyRange.lowerBound(after, true);
}

/**
 * 在同一事务内写入一个对象:字节与元数据两个仓库一起写。
 *
 * revision 单调递增且与内容无关:条件写依赖它,所以「用相同内容重写一次」
 * 仍然是一次新世代,不会被误判为无变化。
 */
async function writeObject(
  stores: { objects: IDBObjectStore; index: IDBObjectStore },
  path: string,
  bytes: Uint8Array,
  current: WalletObjectMeta | undefined,
  contentType: string | undefined,
  timestamp: string,
  volume: boolean,
): Promise<WalletObjectMeta> {
  // Startup files are the only root writes; every business object has an identity and plugin.
  if (volume) {
    if (!path.startsWith("files/")) throw fail("storage_invalid_path", "Invalid MSFile path");
  } else if (path !== WALLET_KEYHOLD_PATH && path !== WALLET_NETWORK_PATH
    && (!/^(main|test)\/(02|03)[0-9a-f]{64}\/[a-z0-9][a-z0-9._-]{0,62}\/.+$/u.test(path)
      || path.split("/").includes(".keymaster"))) {
    throw fail("storage_invalid_path", "Wallet writes require an identity and plugin directory");
  }
  const meta: WalletObjectMeta = {
    path,
    size: bytes.byteLength,
    lastModified: timestamp,
    revision: (current?.revision ?? 0) + 1,
    ...(contentType === undefined ? {} : { contentType }),
  };
  const stored: StoredObjectBytes = { bytes: bytes.slice(), meta };
  await Promise.all([
    requestToPromise(stores.objects.put(stored, path)),
    requestToPromise(stores.index.put(meta, path)),
  ]);
  return meta;
}

async function removeObject(
  stores: { objects: IDBObjectStore; index: IDBObjectStore },
  path: string,
): Promise<void> {
  await Promise.all([
    requestToPromise(stores.objects.delete(path)),
    requestToPromise(stores.index.delete(path)),
  ]);
}

/**
 * 创建绑定本 Origin 钱包数据库的对象引擎。
 *
 * 引擎本身不识别任何业务模块:它只按规范化相对路径存取字节,并把条件写、批量
 * 提交和重置的原子性交给 IndexedDB 事务。
 */
export function createIndexedDbWalletStore(options: IndexedDbWalletStoreOptions = {}): WalletStore {
  return openObjectStore(options, false);
}

function openObjectStore(options: IndexedDbWalletStoreOptions, volume: boolean): WalletStore {
  const factory = options.indexedDB ?? (globalThis as typeof globalThis & { indexedDB?: IDBFactory }).indexedDB;
  if (!factory) throw fail("storage_unavailable", "IndexedDB is unavailable");
  const databaseName = options.databaseName ?? WALLET_DATABASE_NAME;
  const storeName = options.storeName ?? WALLET_OBJECT_STORE;
  const indexStoreName = options.indexStoreName ?? WALLET_INDEX_STORE;
  const now = options.now ?? (() => Date.now());
  let closed = false;
  let retired = false;
  let connectionError: StorageRuntimeError | undefined;
  let databasePromise: Promise<IDBDatabase> | undefined;

  function assertOpen(): void {
    if (closed) throw fail("storage_unavailable", "IndexedDB wallet store is closed");
    if (retired) throw fail("storage_unavailable", "IndexedDB wallet store was retired by reset");
    if (connectionError) throw connectionError;
  }

  /** 校验路径并确认引擎仍然打开;所有按路径的入口都先过这一关。 */
  function openPath(path: string): string {
    assertOpen();
    return assertPath(path);
  }

  function database(): Promise<IDBDatabase> {
    assertOpen();
    databasePromise ??= openDatabase(factory!, databaseName, storeName, indexStoreName, (error) => {
      connectionError = error;
      databasePromise = undefined;
    }).catch((caught) => {
      // 打开失败不能缓存成永远失败的 Promise:下一次操作重新尝试,不因一次失败
      // 把数据库标记为不可恢复,也不自动清空数据。
      databasePromise = undefined;
      throw mapIndexedDbError(caught);
    });
    return databasePromise;
  }

  /** 等待连接后再次过生命周期栅栏；事务创建失败也必须转换成存储领域错误。 */
  async function beginTransaction(stores: string | string[], mode: IDBTransactionMode): Promise<IDBTransaction> {
    const opened = await database();
    assertOpen();
    try {
      return opened.transaction(stores, mode);
    } catch (caught) {
      throw mapIndexedDbError(caught);
    }
  }

  /** 打开覆盖两个仓库的事务;两仓库总是同事务写入,不会互相读脏。 */
  async function withStores(
    mode: IDBTransactionMode,
    body: (stores: { objects: IDBObjectStore; index: IDBObjectStore }) => Promise<void>,
  ): Promise<void> {
    const transaction = await beginTransaction([storeName, indexStoreName], mode);
    try {
      await body({ objects: transaction.objectStore(storeName), index: transaction.objectStore(indexStoreName) });
      await transactionDone(transaction);
    } catch (caught) {
      try {
        transaction.abort();
      } catch {
        /* transaction already finished */
      }
      throw mapIndexedDbError(caught);
    }
  }

  async function readMetaOnly(store: IDBObjectStore, path: string): Promise<WalletObjectMeta | undefined> {
    return await requestToPromise<WalletObjectMeta | undefined>(store.get(path));
  }

  async function readBytes(store: IDBObjectStore, path: string): Promise<StoredObjectBytes | undefined> {
    return await requestToPromise<StoredObjectBytes | undefined>(store.get(path));
  }

  async function readObject(store: IDBObjectStore, path: string): Promise<WalletObject | undefined> {
    const stored = await readBytes(store, path);
    if (!stored) return undefined;
    const bytes = stored.bytes instanceof Uint8Array ? stored.bytes : new Uint8Array(stored.bytes as ArrayBufferLike);
    return { ...stored.meta, bytes };
  }

  async function readMeta(): Promise<WalletObject | undefined> {
    assertOpen();
    const transaction = await beginTransaction(storeName, "readonly");
    const record = await readObject(transaction.objectStore(storeName), WALLET_META_PATH);
    await transactionDone(transaction);
    return record;
  }

  async function readBootstrapFiles(): Promise<{ key?: WalletObject; network?: WalletObject }> {
    assertOpen();
    const transaction = await beginTransaction(storeName, "readonly");
    const objects = transaction.objectStore(storeName);
    const [key, network] = await Promise.all([readObject(objects, WALLET_KEYHOLD_PATH), readObject(objects, WALLET_NETWORK_PATH)]);
    await transactionDone(transaction);
    return { key, network };
  }

  async function get(path: string, input: { ifRevision?: number; signal?: AbortSignal } = {}): Promise<WalletObject | undefined> {
    const normalized = openPath(path);
    if (input.signal?.aborted) throw fail("storage_unavailable", "Storage operation was cancelled");
    const transaction = await beginTransaction(storeName, "readonly");
    const record = await readObject(transaction.objectStore(storeName), normalized);
    await transactionDone(transaction);
    if (record && input.ifRevision !== undefined && record.revision !== input.ifRevision) {
      throw fail("storage_conflict", "Storage object changed");
    }
    return record;
  }

  async function getRange(
    path: string,
    range: { offset: number; length: number },
    options: { ifRevision?: number } = {},
  ): Promise<WalletObject | undefined> {
    const normalized = openPath(path);
    if (!Number.isSafeInteger(range.offset) || range.offset < 0
      || !Number.isSafeInteger(range.length) || range.length < 0) {
      throw fail("storage_invalid_path", "Storage range is invalid");
    }
    const transaction = await beginTransaction(storeName, "readonly");
    const record = await readObject(transaction.objectStore(storeName), normalized);
    await transactionDone(transaction);
    if (!record) return undefined;
    if (options.ifRevision !== undefined && record.revision !== options.ifRevision) {
      throw fail("storage_conflict", "Storage object changed");
    }
    const end = Math.min(record.bytes.byteLength, range.offset + range.length);
    // size 仍是完整对象大小,bytes 只含请求区间;调用方据此判断是否还有后续。
    return { ...record, bytes: record.bytes.slice(range.offset, Math.max(range.offset, end)) };
  }

  async function list(input: { prefix?: string; cursor?: string; limit?: number; signal?: AbortSignal } = {}): Promise<{
    objects: WalletObjectMeta[];
    nextCursor?: string;
  }> {
    assertOpen();
    if (input.signal?.aborted) throw fail("storage_unavailable", "Storage operation was cancelled");
    const prefix = normalizePrefix(input.prefix);
    const limit = normalizeLimit(input.limit);
    const after = decodeCursor(input.cursor);
    const transaction = await beginTransaction(indexStoreName, "readonly");
    // 只读元数据仓库:分页列举不接触任何对象字节。
    // 多取一条判断是否还有下一页,避免为 hasMore 再开一次事务。
    const records = await requestToPromise<WalletObjectMeta[]>(
      transaction.objectStore(indexStoreName).getAll(keyRangeFor(prefix, after), limit + 1)
    );
    await transactionDone(transaction);
    const page = records.slice(0, limit);
    const last = page[page.length - 1];
    return { objects: page, ...(records.length > limit && last ? { nextCursor: encodeCursor(last.path) } : {}) };
  }

  async function put(
    path: string,
    bytes: Uint8Array,
    input: WalletWriteCondition & { contentType?: string; signal?: AbortSignal } = {},
  ): Promise<WalletPutResult> {
    const normalized = openPath(path);
    if (!(bytes instanceof Uint8Array)) throw fail("storage_provider_error", "Storage value must be bytes");
    if (input.signal?.aborted) throw fail("storage_unavailable", "Storage operation was cancelled");
    let written: WalletObjectMeta | undefined;
    await withStores("readwrite", async (stores) => {
      const current = await readMetaOnly(stores.index, normalized);
      // 条件判定与写入在同一事务内:不存在「先读后写」的竞态窗口。
      if (input.ifNoneMatch === true && current) throw fail("storage_conflict", "Storage object already exists");
      if (input.ifRevision !== undefined && (current?.revision ?? 0) !== input.ifRevision) {
        throw fail("storage_conflict", "Storage object changed");
      }
      written = await writeObject(stores, normalized, bytes, current, input.contentType, new Date(now()).toISOString(), volume);
    });
    return written!;
  }

  async function remove(path: string, input: { ifRevision?: number; signal?: AbortSignal } = {}): Promise<void> {
    const normalized = openPath(path);
    if (input.signal?.aborted) throw fail("storage_unavailable", "Storage operation was cancelled");
    await withStores("readwrite", async (stores) => {
      const current = await readMetaOnly(stores.index, normalized);
      if (!current) return;
      if (input.ifRevision !== undefined && current.revision !== input.ifRevision) {
        throw fail("storage_conflict", "Storage object changed");
      }
      await removeObject(stores, normalized);
    });
  }

  /**
   * 同一事务内提交一批 put/delete。
   *
   * 这是 snapshot、文件批量和钱包初始化的共同原子边界:先在同一事务里读判
   * 全部前置 revision,再全部写入,任何一条不满足就整体 abort。因此不会出现
   * 「值已写但 head 未更新」的中间态,也不会留下崩溃后的内部孤儿。
   */
  async function batch(input: WalletBatchInput, options: { signal?: AbortSignal } = {}): Promise<WalletBatchResult> {
    assertOpen();
    if (options.signal?.aborted) throw fail("storage_unavailable", "Storage operation was cancelled");
    if (!Array.isArray(input.operations) || input.operations.length === 0) {
      throw fail("storage_invalid_path", "Storage batch requires at least one operation");
    }
    const timestamp = new Date(now()).toISOString();
    const paths: string[] = [];
    await withStores("readwrite", async (stores) => {
      for (const condition of input.conditions ?? []) {
        const path = assertPath(condition.path);
        const current = await readMetaOnly(stores.index, path);
        if (condition.ifNoneMatch === true && current) throw fail("storage_conflict", "Storage object already exists");
        if (condition.ifRevision !== undefined && (current?.revision ?? 0) !== condition.ifRevision) {
          throw fail("storage_conflict", "Storage object changed");
        }
      }
      // 同一路径在一个 batch 内可能被多次操作:用本地缓存保持 revision 单调,
      // 不为每次操作回读 IndexedDB。元数据足够判断存在性与世代。
      const staged = new Map<string, WalletObjectMeta | undefined>();
      const currentMeta = async (path: string): Promise<WalletObjectMeta | undefined> =>
        staged.has(path) ? staged.get(path) : readMetaOnly(stores.index, path);
      for (const operation of input.operations) {
        const path = assertPath(operation.path);
        paths.push(path);
        if (operation.type === "delete") {
          if (await currentMeta(path)) {
            await removeObject(stores, path);
            staged.set(path, undefined);
          }
          continue;
        }
        if (!(operation.bytes instanceof Uint8Array)) throw fail("storage_provider_error", "Storage value must be bytes");
        const meta = await writeObject(
          stores,
          path,
          operation.bytes,
          await currentMeta(path),
          operation.contentType,
          timestamp, volume,
        );
        staged.set(path, meta);
      }
    });
    return { paths, committedAt: timestamp };
  }

  /** 永久封闭旧实例的事务入口，再清空两个仓库。已创建的事务排在清空之前；
   * 尚在等待数据库连接的旧调用会被 beginTransaction 的二次检查拒绝。
   * 成功或失败均不复用此实例，新运行必须创建自己的引擎。
   */
  async function resetWallet(options: { signal?: AbortSignal; keepWallet?: boolean } = {}): Promise<{ walletGeneration: string; clearedAt: string }> {
    assertOpen();
    if (options.signal?.aborted) throw fail("storage_unavailable", "Storage operation was cancelled");
    const connection = database();
    retired = true;
    const clearedAt = new Date(now()).toISOString();
    try {
      const opened = await connection;
      const transaction = opened.transaction([storeName, indexStoreName], "readwrite");
      const completed = transactionDone(transaction);
      const stores = [transaction.objectStore(storeName), transaction.objectStore(indexStoreName)];
      const clear = async (store: IDBObjectStore) => {
        const paths = options.keepWallet ? [WALLET_KEYHOLD_PATH, WALLET_NETWORK_PATH] : [];
        const preserved = await Promise.all(paths.map(path => requestToPromise(store.get(path))));
        await requestToPromise(store.clear());
        await Promise.all(paths.map((path, index) =>
          preserved[index] === undefined ? undefined : requestToPromise(store.put(preserved[index], path))));
      };
      await Promise.all([completed, ...stores.map(clear)]);
      return { walletGeneration: "", clearedAt };
    } catch (caught) {
      throw mapIndexedDbError(caught);
    } finally {
      close();
    }
  }

  async function cleanupLegacyMarkers(): Promise<void> {
    await withStores("readwrite", async stores => {
      for (const path of [".keymaster/meta", ".keymaster/system/wallet/initialization/current", ".keymaster/system/wallet/migration/current"]) {
        await Promise.all([requestToPromise(stores.objects.delete(path)), requestToPromise(stores.index.delete(path))]);
      }
    });
  }

  async function persistence(): Promise<{ persisted: boolean; usageBytes?: number; quotaBytes?: number }> {
    try {
      const estimate = await navigator.storage?.estimate?.();
      const persisted = (await navigator.storage?.persisted?.()) ?? false;
      return {
        persisted,
        ...(estimate?.usage === undefined ? {} : { usageBytes: estimate.usage }),
        ...(estimate?.quota === undefined ? {} : { quotaBytes: estimate.quota }),
      };
    } catch {
      // 宿主不支持持久化查询时按未授权报告;不因此改变数据可用性。
      return { persisted: false };
    }
  }

  function close(): void {
    closed = true;
    const pending = databasePromise;
    databasePromise = undefined;
    if (pending) void pending.then((open) => open.close()).catch(() => undefined);
  }

  return {
    readMeta,
    cleanupLegacyMarkers,
    readBootstrapFiles,
    get,
    getRange,
    list,
    put,
    delete: remove,
    batch,
    resetWallet,
    persistence,
    close,
  };
}

/** 该路径是否由平台专属权限守卫;句柄层用它拒绝普通插件访问保留区。 */
export function isReservedWalletPath(path: string): boolean {
  return isPlatformReservedPath(path);
}

// ---------- MSFile 共享系统仓引擎（专用仓，见 contracts MsFileVolume） ----------
//
// 硬切换新库 `keymaster.msfile.shared`：旧系统仓与应用仓不读取、不枚举、
// 不删除。四表：files（主键 Seed Hash，含唯一来源）、seeds、blocks、imports。

/** 共享系统仓数据库名；Runtime 固定，插件不能自报库名。 */
export const MSFILE_SHARED_DATABASE_NAME = "keymaster.msfile.shared";
/** 系统仓 schema 版本（新库从 1 起）。 */
export const MSFILE_VOLUME_SCHEMA_VERSION = 1;
export const MSFILE_FILES_STORE = "files";
export const MSFILE_SEEDS_STORE = "seeds";
export const MSFILE_BLOCKS_STORE = "blocks";
export const MSFILE_IMPORTS_STORE = "imports";

const BLOCK_SIZE = 256 * 1024;
const HASH_PATTERN = /^[0-9a-f]{64}$/u;
const DELETE_BLOCK_BATCH = 512;

export interface MsFileVolumeDatabaseOptions {
  indexedDB?: IDBFactory;
  /** 缺省固定共享系统仓名；仅测试注入时覆盖。 */
  databaseName?: string;
  now?: () => number;
}

interface FileRow {
  seedHashHex: string;
  fileName: string;
  description: string;
  mediaType: string;
  fileSizeBytes: string;
  sizeKey: string;
  searchName: string;
  // [词, seedHashHex] 复合词键：multiEntry 索引可按词范围游标续扫。
  searchTokenKeys: Array<[string, string]>;
  blockCount: number;
  seedSizeBytes: string;
  sourceType: MsFileSourceType;
  sourcePublicKeyHex: string;
  createdAt: string;
  updatedAt: string;
}

interface SeedRow {
  seedHashHex: string;
  seedBytes: Uint8Array;
  fileSizeBytes: string;
  blockCount: number;
  seedSizeBytes: string;
  createdAt: string;
  updatedAt: string;
}

interface BlockRow {
  seedHashHex: string;
  blockHashHex: string;
  bytes: Uint8Array;
}

interface ImportRow {
  importId: string;
  candidateSeedHashHex?: string;
  createdAt: string;
  updatedAt: string;
}

function volumeFail(code: MsFileVolumeErrorCode, message: string): MsFileVolumeError {
  return new MsFileVolumeError(code, message);
}
type MsFileVolumeErrorCode = ConstructorParameters<typeof MsFileVolumeError>[0];

function mapVolumeError(cause: unknown): MsFileVolumeError {
  if (cause instanceof MsFileVolumeError) return cause;
  const name = cause && typeof cause === "object" ? (cause as { name?: unknown }).name : undefined;
  if (name === "QuotaExceededError") return volumeFail("storage", "本地存储空间不足");
  if (name === "AbortError") return volumeFail("cancelled", "操作已取消");
  const detail = cause instanceof Error ? cause.message : String(cause);
  return volumeFail("storage", `文件仓操作失败：${detail}`);
}

function encodeVolumeCursor(payload: unknown): string {
  const utf8 = new TextEncoder().encode(JSON.stringify(payload));
  let binary = "";
  for (const byte of utf8) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function decodeVolumeCursor<T>(cursor: string): T {
  try {
    const standard = cursor.replaceAll("-", "+").replaceAll("_", "/");
    const padded = standard + "=".repeat((4 - (standard.length % 4)) % 4);
    const binary = atob(padded);
    const utf8 = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(utf8)) as T;
  } catch {
    throw volumeFail("storage", "分页游标无效");
  }
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return MSFILE_VOLUME_PAGE_LIMIT;
  return Math.min(MSFILE_VOLUME_PAGE_LIMIT_MAX, Math.max(1, Math.floor(limit)));
}

function assertHashHex(value: string, label: string): string {
  if (typeof value !== "string" || !HASH_PATTERN.test(value)) throw volumeFail("invalid-hash", `${label}必须是 64 位小写十六进制`);
  return value;
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw volumeFail("cancelled", "操作已取消");
}

function assertSourceType(value: unknown): MsFileSourceType {
  if (value !== "import" && value !== "purchase") throw volumeFail("invalid-source", "来源类型不合法");
  return value;
}

function assertSourcePublicKeyHex(value: unknown): string {
  if (!isValidMsFileSourcePublicKeyHex(value)) throw volumeFail("invalid-source", "来源公钥不合法");
  return value;
}

function normalizeCreatedAt(value: unknown): string {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(time)) throw volumeFail("invalid-import", "存入时间不合法");
  return new Date(time).toISOString();
}

function hashBytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/** 从 Seed 字节按位置取块哈希（十进制位置 → 十六进制哈希）。 */
function seedBlockHashes(seedBytes: Uint8Array): string[] {
  const hashes: string[] = [];
  for (let offset = 0; offset + 32 <= seedBytes.byteLength; offset += 32) {
    hashes.push(hashBytesToHex(seedBytes.subarray(offset, offset + 32)));
  }
  return hashes;
}

interface TxStores {
  files: IDBObjectStore;
  seeds: IDBObjectStore;
  blocks: IDBObjectStore;
  imports: IDBObjectStore;
}

export function createMsFileVolumeDatabase(options: MsFileVolumeDatabaseOptions = {}): MsFileVolume {
  const factory = options.indexedDB ?? (globalThis as typeof globalThis & { indexedDB?: IDBFactory }).indexedDB;
  if (!factory) throw volumeFail("storage", "IndexedDB 不可用");
  const databaseName = options.databaseName ?? MSFILE_SHARED_DATABASE_NAME;
  const now = options.now ?? Date.now;
  const isoNow = () => new Date(now()).toISOString();
  let closed = false;
  let connectionError: MsFileVolumeError | undefined;
  let databasePromise: Promise<IDBDatabase> | undefined;
  // 导入所有权：每登记一把跨实例 Web Lock（无 locks 能力的环境不做所有权恢复）。
  const importLockHolds = new Map<string, () => void>();
  const hasImportLocks = typeof navigator !== "undefined" && !!navigator.locks;
  const importLockName = (importId: string) => `msfile-import-${databaseName}-${importId}`;

  function releaseImportLock(importId: string): void {
    const release = importLockHolds.get(importId);
    if (release) {
      importLockHolds.delete(importId);
      release();
    }
  }

  async function acquireImportLock(importId: string): Promise<void> {
    if (!hasImportLocks) throw volumeFail("storage", "当前浏览器不支持导入所有权锁，导入已终止");
    let grant!: () => void;
    let failGrant!: (cause: unknown) => void;
    const granted = new Promise<void>((resolve, reject) => { grant = resolve; failGrant = reject; });
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    importLockHolds.set(importId, releaseGate);
    void navigator.locks.request(importLockName(importId), { mode: "exclusive" }, async () => {
      grant();
      await gate;
    }).catch((cause) => { failGrant(cause); });
    try {
      await granted;
    } catch (cause) {
      importLockHolds.delete(importId);
      throw volumeFail("storage", `导入所有权锁获取失败：${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  function newImportId(): string {
    const cryptoObj = globalThis.crypto as Crypto | undefined;
    if (cryptoObj && typeof cryptoObj.randomUUID === "function") return cryptoObj.randomUUID();
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }

  function assertOpen(): void {
    if (closed) throw volumeFail("storage", "文件仓句柄已关闭");
    if (connectionError) throw connectionError;
  }

  function database(): Promise<IDBDatabase> {
    assertOpen();
    databasePromise ??= new Promise<IDBDatabase>((resolve, reject) => {
      let request: IDBOpenDBRequest;
      try {
        request = factory!.open(databaseName, MSFILE_VOLUME_SCHEMA_VERSION);
      } catch (cause) {
        reject(mapVolumeError(cause));
        return;
      }
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(MSFILE_FILES_STORE)) {
          const store = db.createObjectStore(MSFILE_FILES_STORE, { keyPath: "seedHashHex" });
          store.createIndex("bySearchName", ["searchName", "seedHashHex"]);
          store.createIndex("bySearchTokens", "searchTokenKeys", { multiEntry: true });
          store.createIndex("byMediaType", ["mediaType", "seedHashHex"]);
          store.createIndex("bySizeKey", ["sizeKey", "seedHashHex"]);
          store.createIndex("bySource", ["sourceType", "sourcePublicKeyHex", "seedHashHex"]);
          store.createIndex("bySourcePublicKey", ["sourcePublicKeyHex", "seedHashHex"]);
        }
        if (!db.objectStoreNames.contains(MSFILE_SEEDS_STORE)) {
          db.createObjectStore(MSFILE_SEEDS_STORE, { keyPath: "seedHashHex" });
        }
        if (!db.objectStoreNames.contains(MSFILE_BLOCKS_STORE)) {
          db.createObjectStore(MSFILE_BLOCKS_STORE, { keyPath: ["seedHashHex", "blockHashHex"] });
        }
        if (!db.objectStoreNames.contains(MSFILE_IMPORTS_STORE)) {
          const store = db.createObjectStore(MSFILE_IMPORTS_STORE, { keyPath: "importId" });
          store.createIndex("byCandidate", "candidateSeedHashHex");
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = (event) => {
          connectionError = volumeFail("storage", event.newVersion === null
            ? "文件仓数据库已被删除，请刷新页面重新加载。"
            : "文件仓数据库版本已变更，请刷新页面加载对应版本。");
          databasePromise = undefined;
          db.close();
        };
        db.onclose = () => {
          connectionError ??= volumeFail("storage", "文件仓数据库连接已关闭，请刷新页面重新加载。");
          databasePromise = undefined;
        };
        resolve(db);
      };
      request.onerror = () => reject(mapVolumeError(request.error ?? new Error("IndexedDB open failed")));
      request.onblocked = () => reject(volumeFail("storage", "文件仓数据库升级被另一连接阻塞，请关闭其他页面后刷新"));
    }).catch((cause) => {
      databasePromise = undefined;
      throw mapVolumeError(cause);
    });
    return databasePromise;
  }

  async function begin(stores: string[], mode: IDBTransactionMode): Promise<IDBTransaction> {
    const db = await database();
    assertOpen();
    try {
      return db.transaction(stores, mode);
    } catch (cause) {
      throw mapVolumeError(cause);
    }
  }

  function storesOf(transaction: IDBTransaction): TxStores {
    // 只按需访问事务范围内的仓库：范围外的 objectStore() 访问会抛 NotFound。
    return {
      get files() { return transaction.objectStore(MSFILE_FILES_STORE); },
      get seeds() { return transaction.objectStore(MSFILE_SEEDS_STORE); },
      get blocks() { return transaction.objectStore(MSFILE_BLOCKS_STORE); },
      get imports() { return transaction.objectStore(MSFILE_IMPORTS_STORE); },
    };
  }

  async function withTx<T>(stores: string[], mode: IDBTransactionMode, body: (stores: TxStores) => Promise<T>): Promise<T> {
    assertOpen();
    const transaction = await begin(stores, mode);
    try {
      const result = await body(storesOf(transaction));
      await transactionDone(transaction);
      return result;
    } catch (cause) {
      try { transaction.abort(); } catch { /* 已结束 */ }
      throw mapVolumeError(cause);
    }
  }

  const ALL_STORES = [MSFILE_FILES_STORE, MSFILE_SEEDS_STORE, MSFILE_BLOCKS_STORE, MSFILE_IMPORTS_STORE];

  async function writable<T>(stores: string[], body: (stores: TxStores) => Promise<T>): Promise<T> {
    return withTx(stores, "readwrite", body);
  }

  async function readable<T>(stores: string[], body: (stores: TxStores) => Promise<T>): Promise<T> {
    return withTx(stores, "readonly", body);
  }

  function fileEntry(row: FileRow): MsFileFileEntry {
    return {
      seedHashHex: row.seedHashHex,
      fileName: row.fileName,
      description: row.description,
      mediaType: row.mediaType,
      fileSizeBytes: row.fileSizeBytes,
      blockCount: row.blockCount,
      seedSizeBytes: row.seedSizeBytes,
      sourceType: row.sourceType,
      sourcePublicKeyHex: row.sourcePublicKeyHex,
      createdAt: row.createdAt,
      storedAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  /** 游标逐项访问；visit 返回 false 提前停止。 */
  async function eachCursor(
    source: IDBObjectStore | IDBIndex,
    range: IDBKeyRange | null,
    visit: (cursor: IDBCursorWithValue) => Promise<boolean | void>,
  ): Promise<void> {
    const request = source.openCursor(range);
    await new Promise<void>((resolve, reject) => {
      request.onerror = () => reject(request.error ?? new Error("IndexedDB cursor failed"));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          resolve();
          return;
        }
        void visit(cursor).then((cont) => {
          if (cont === false) resolve();
          else cursor.continue();
        }, reject);
      };
    });
  }

  async function hasStagingCandidate(stores: TxStores, seedHashHex: string): Promise<boolean> {
    const rows = await requestToPromise<ImportRow[]>(stores.imports.index("byCandidate").getAll(seedHashHex));
    return rows.length > 0;
  }

  async function requireCommittedFile(stores: TxStores, seedHashHex: string): Promise<FileRow> {
    const row = await requestToPromise<FileRow | undefined>(stores.files.get(seedHashHex));
    if (!row) throw volumeFail("storage", "已提交文件不存在");
    return row;
  }

  // ---------- 块与 Seed 回收 ----------

  /** 删除某哈希全部块（分批、幂等）；每批复核无已提交文件且无在途候选。 */
  async function deleteBlocksForSeed(seedHashHex: string): Promise<void> {
    for (;;) {
      const deleted = await writable([MSFILE_FILES_STORE, MSFILE_BLOCKS_STORE, MSFILE_IMPORTS_STORE], async (stores) => {
        if (await requestToPromise<FileRow | undefined>(stores.files.get(seedHashHex))) return -1;
        if (await hasStagingCandidate(stores, seedHashHex)) return -1;
        let count = 0;
        await eachCursor(stores.blocks, IDBKeyRange.bound([seedHashHex, ""], [seedHashHex, "\uffff\uffff"]), async (cursor) => {
          await requestToPromise(cursor.delete());
          count += 1;
          return count < DELETE_BLOCK_BATCH;
        });
        return count;
      });
      if (deleted < DELETE_BLOCK_BATCH) return;
    }
  }

  /** 文件删除后停对外提供并清理无引用 Seed/Block；可重复执行。 */
  async function collectSeed(seedHashHex: string): Promise<void> {
    await writable([MSFILE_FILES_STORE, MSFILE_SEEDS_STORE, MSFILE_IMPORTS_STORE], async (stores) => {
      if (await requestToPromise<FileRow | undefined>(stores.files.get(seedHashHex))) return;
      if (await hasStagingCandidate(stores, seedHashHex)) return;
      await requestToPromise(stores.seeds.delete(seedHashHex));
    });
    await deleteBlocksForSeed(seedHashHex);
  }

  // ---------- 导入登记与提交 ----------

  async function beginImport(): Promise<MsFileImportRegistration> {
    const importId = newImportId();
    await acquireImportLock(importId);
    try {
      const stamp = isoNow();
      await writable([MSFILE_IMPORTS_STORE], async (stores) => {
        await requestToPromise(stores.imports.add({
          importId,
          createdAt: stamp,
          updatedAt: stamp,
        } satisfies ImportRow));
      });
      return { importId };
    } catch (cause) {
      releaseImportLock(importId);
      throw cause;
    }
  }

  /** 登记候选哈希：须在检查/复用已有块之前调用，回收才知在途引用。 */
  async function declareImportCandidate(importId: string, seedHashHex: string): Promise<void> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    await writable([MSFILE_IMPORTS_STORE], async (stores) => {
      const row = await getStagingImport(stores, importId);
      if (row.candidateSeedHashHex !== hash) {
        row.candidateSeedHashHex = hash;
        row.updatedAt = isoNow();
        await requestToPromise(stores.imports.put(row));
      }
    });
  }

  /**
   * 中断恢复：只清理所有者锁可获取的登记（所有者已退出）。
   * 锁被其他实例持有表示任务仍在正常执行，跳过不杀。
   */
  async function recoverStaleImports(): Promise<void> {
    assertOpen();
    if (!hasImportLocks) {
      console.error("MSFile import recovery skipped: Web Locks unavailable");
      return;
    }
    const staging = await listStagingImports();
    for (const item of staging) {
      try {
        await navigator.locks.request(importLockName(item.importId), { mode: "exclusive", ifAvailable: true }, async (lock) => {
          if (!lock) return;
          await abortImport(item.importId, item.candidateSeedHashHex);
        });
      } catch (cause) {
        console.error("MSFile stale import recovery failed", cause);
      }
    }
  }

  async function getStagingImport(stores: TxStores, importId: string): Promise<ImportRow> {
    const row = await requestToPromise<ImportRow | undefined>(stores.imports.get(importId));
    if (!row) throw volumeFail("import-not-found", "导入登记不存在");
    return row;
  }

  async function commitImport(input: MsFileCommitInput): Promise<MsFileCommitResult> {
    const seedHashHex = assertHashHex(input.seedHashHex, "Seed Hash");
    const fileSizeBytes = assertCanonicalUint64Decimal(input.fileSizeBytes, "文件大小");
    if (!Number.isSafeInteger(input.blockCount) || input.blockCount < 0) throw volumeFail("invalid-import", "块数无效");
    if (!(input.seedBytes instanceof Uint8Array)) throw volumeFail("invalid-import", "Seed 字节无效");
    if (input.seedBytes.byteLength !== input.blockCount * 32) throw volumeFail("invalid-import", "Seed 字节与块数不一致");
    if ((input.blockCount === 0) !== (fileSizeBytes === "0")) throw volumeFail("invalid-import", "文件大小与块数不一致");
    const description = assertMsFileDescription(input.description ?? "");
    const mediaType = input.mediaType && input.mediaType.length > 0 ? input.mediaType : "application/octet-stream";
    const fileName = assertMsFileFileName(input.fileName);
    const sourceType = assertSourceType(input.sourceType);
    const sourcePublicKeyHex = assertSourcePublicKeyHex(input.sourcePublicKeyHex);
    const createdAt = normalizeCreatedAt(input.createdAt);
    try {
      return await writable(ALL_STORES, async (stores) =>
        commitInTransaction({ stores, seedHashHex, fileSizeBytes, description, mediaType, fileName, sourceType, sourcePublicKeyHex, createdAt, input }));
    } finally {
      releaseImportLock(input.importId);
    }
  }

  async function commitInTransaction(args: {
    stores: TxStores;
    seedHashHex: string;
    fileSizeBytes: string;
    description: string;
    mediaType: string;
    fileName: string;
    sourceType: MsFileSourceType;
    sourcePublicKeyHex: string;
    createdAt: string;
    input: MsFileCommitInput;
  }): Promise<MsFileCommitResult> {
    const { stores, seedHashHex, fileSizeBytes, description, mediaType, fileName, sourceType, sourcePublicKeyHex, createdAt, input } = args;
    const row = await requestToPromise<ImportRow | undefined>(stores.imports.get(input.importId));
    if (!row) throw volumeFail("import-not-found", "导入登记不存在");
    if (row.candidateSeedHashHex !== undefined && row.candidateSeedHashHex !== seedHashHex) {
      throw volumeFail("invalid-import", "候选哈希与导入登记不一致");
    }
    // 提交完整性：候选块必须齐备，任何缺块都不得生成已提交文件行。
    for (const blockHash of new Set(seedBlockHashes(input.seedBytes))) {
      const block = await requestToPromise<BlockRow | undefined>(stores.blocks.get([seedHashHex, blockHash]));
      if (!block) throw volumeFail("invalid-import", "候选文件块不完整，提交已终止");
    }
    const existing = await requestToPromise<FileRow | undefined>(stores.files.get(seedHashHex));
    if (existing) {
      const seedRow = await requestToPromise<SeedRow | undefined>(stores.seeds.get(seedHashHex));
      if (seedRow && (seedRow.fileSizeBytes !== fileSizeBytes || seedRow.blockCount !== input.blockCount)) {
        throw volumeFail("invalid-import", "相同 Seed Hash 的内容固有属性不一致");
      }
      // 只结束本任务；原文件、来源与元数据不变，其他在途任务不受影响。
      await requestToPromise(stores.imports.delete(input.importId));
      return { status: "existing", file: fileEntry(existing) };
    }
    let seedRow = await requestToPromise<SeedRow | undefined>(stores.seeds.get(seedHashHex));
    if (seedRow) {
      if (seedRow.fileSizeBytes !== fileSizeBytes || seedRow.blockCount !== input.blockCount) {
        throw volumeFail("invalid-import", "相同 Seed Hash 的内容固有属性不一致");
      }
    } else {
      seedRow = {
        seedHashHex,
        seedBytes: input.seedBytes.slice(),
        fileSizeBytes,
        blockCount: input.blockCount,
        seedSizeBytes: String(input.seedBytes.byteLength),
        createdAt,
        updatedAt: createdAt,
      };
      await requestToPromise(stores.seeds.put(seedRow));
    }
    const searchName = makeMsFileSearchName(fileName);
    const fileRow: FileRow = {
      seedHashHex,
      fileName,
      description,
      mediaType,
      fileSizeBytes,
      sizeKey: makeMsFileSizeKey(fileSizeBytes),
      searchName,
      searchTokenKeys: makeMsFileSearchTokens(searchName).map((token) => [token, seedHashHex] as [string, string]),
      blockCount: input.blockCount,
      seedSizeBytes: String(input.seedBytes.byteLength),
      sourceType,
      sourcePublicKeyHex,
      createdAt,
      updatedAt: createdAt,
    };
    // 主键即唯一性：add 保证不覆盖；查重与新增在同一事务内完成。
    await requestToPromise(stores.files.add(fileRow));
    await requestToPromise(stores.imports.delete(input.importId));
    return { status: "added", file: fileEntry(fileRow) };
  }

  async function putImportBlocks(
    importId: string,
    seedHashHex: string,
    blocks: readonly { blockHashHex: string; bytes: Uint8Array }[],
    signal?: AbortSignal,
  ): Promise<void> {
    assertNotAborted(signal);
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    if (blocks.length > 64) throw volumeFail("invalid-import", "单批块数超出上限");
    await writable([MSFILE_BLOCKS_STORE, MSFILE_IMPORTS_STORE], async (stores) => {
      const row = await getStagingImport(stores, importId);
      for (const block of blocks) {
        assertNotAborted(signal);
        const blockHash = assertHashHex(block.blockHashHex, "Block Hash");
        if (!(block.bytes instanceof Uint8Array) || block.bytes.byteLength > BLOCK_SIZE) {
          throw volumeFail("invalid-import", "候选块字节无效");
        }
        const existing = await requestToPromise<BlockRow | undefined>(stores.blocks.get([hash, blockHash]));
        if (!existing) {
          await requestToPromise(stores.blocks.put({ seedHashHex: hash, blockHashHex: blockHash, bytes: block.bytes.slice() }));
        }
      }
      if (row.candidateSeedHashHex !== hash) {
        row.candidateSeedHashHex = hash;
        row.updatedAt = isoNow();
        await requestToPromise(stores.imports.put(row));
      }
    });
  }

  async function hasBlocks(seedHashHex: string, blockHashHexes: readonly string[]): Promise<Set<string>> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    return readable([MSFILE_BLOCKS_STORE], async (stores) => {
      const present = new Set<string>();
      for (const blockHashHex of blockHashHexes) {
        const blockHash = assertHashHex(blockHashHex, "Block Hash");
        const row = await requestToPromise<BlockRow | undefined>(stores.blocks.get([hash, blockHash]));
        if (row) present.add(blockHash);
      }
      return present;
    });
  }

  async function abortImport(importId: string, candidateSeedHashHex?: string): Promise<void> {
    const candidate = candidateSeedHashHex === undefined ? undefined : assertHashHex(candidateSeedHashHex, "Seed Hash");
    const fromRow = await writable([MSFILE_IMPORTS_STORE], async (stores) => {
      const row = await requestToPromise<ImportRow | undefined>(stores.imports.get(importId));
      if (!row) return undefined;
      await requestToPromise(stores.imports.delete(importId));
      return row.candidateSeedHashHex;
    });
    const hash = candidate ?? fromRow;
    releaseImportLock(importId);
    if (hash) await cleanupCandidate(hash);
  }

  async function cleanupCandidate(seedHashHex: string): Promise<void> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    const file = await readable([MSFILE_FILES_STORE], async (stores) =>
      requestToPromise<FileRow | undefined>(stores.files.get(hash)));
    if (file) return;
    await deleteBlocksForSeed(hash);
  }

  async function listStagingImports(): Promise<MsFileStagingImport[]> {
    return readable([MSFILE_IMPORTS_STORE], async (stores) => {
      const rows = await requestToPromise<ImportRow[]>(stores.imports.getAll());
      return rows.map((row) => ({
        importId: row.importId,
        ...(row.candidateSeedHashHex === undefined ? {} : { candidateSeedHashHex: row.candidateSeedHashHex }),
        createdAt: row.createdAt,
      }));
    });
  }

  // ---------- 平铺列表与搜索 ----------

  interface SearchCursorPayload {
    v: 2;
    mode: "token" | "media" | "source" | "sourceKey" | "size" | "name" | "hash";
    token?: string;
    mediaType?: string;
    sourceType?: MsFileSourceType;
    sourcePublicKeyHex?: string;
    minKey?: string;
    maxKey?: string;
    pricing?: "priced" | "uniform";
    q: string;
    last: string;
    lastKey?: string;
    /** 来源模式下最后返回行的完整排序键分量（仅按类型筛选时公钥不固定，必须携带）。 */
    lastSourcePublicKeyHex?: string;
  }

  async function search(input: MsFileSearchInput): Promise<MsFileSearchPage> {
    assertNotAborted(input.signal);
    const limit = clampLimit(input.limit);
    const q = normalizeMsFileSearchQuery(input.query ?? "");
    const minKey = input.minSizeBytes === undefined ? undefined : makeMsFileSizeKey(assertCanonicalUint64Decimal(input.minSizeBytes, "下界"));
    const maxKey = input.maxSizeBytes === undefined ? undefined : makeMsFileSizeKey(assertCanonicalUint64Decimal(input.maxSizeBytes, "上界"));
    const sourceType = input.sourceType === undefined ? undefined : assertSourceType(input.sourceType);
    const sourcePublicKeyHex = input.sourcePublicKeyHex === undefined ? undefined : assertSourcePublicKeyHex(input.sourcePublicKeyHex);
    const priced = input.pricing === undefined ? undefined : input.pricing === "priced";
    const pricedSeedHashes = input.pricedSeedHashes ?? new Set<string>();
    // 完整 Seed Hash 直接按键定位（不建全文索引、不走询价）；其余文本走文件名搜索。
    const hashQuery = HASH_PATTERN.test(q) ? q : undefined;
    return readable([MSFILE_FILES_STORE], async (stores) => {
      const filesIndex = (name: string) => stores.files.index(name);
      const matches = (row: FileRow): boolean => {
        if (input.mediaType !== undefined && row.mediaType !== input.mediaType) return false;
        if (sourceType !== undefined && row.sourceType !== sourceType) return false;
        if (sourcePublicKeyHex !== undefined && row.sourcePublicKeyHex !== sourcePublicKeyHex) return false;
        if (priced !== undefined && pricedSeedHashes.has(row.seedHashHex) !== priced) return false;
        if (input.minSizeBytes !== undefined && BigInt(row.fileSizeBytes) < BigInt(input.minSizeBytes)) return false;
        if (input.maxSizeBytes !== undefined && BigInt(row.fileSizeBytes) >= BigInt(input.maxSizeBytes)) return false;
        if (hashQuery !== undefined) return row.seedHashHex === hashQuery;
        if (q !== "" && !row.searchName.includes(q)) return false;
        return true;
      };

      let payload: SearchCursorPayload | undefined;
      if (input.cursor !== undefined) {
        payload = decodeVolumeCursor<SearchCursorPayload>(input.cursor);
        if (payload.v !== 2 || payload.q !== q || payload.mediaType !== (input.mediaType ?? undefined)
          || payload.minKey !== minKey || payload.maxKey !== maxKey
          || payload.pricing !== input.pricing
          || payload.sourceType !== sourceType || payload.sourcePublicKeyHex !== sourcePublicKeyHex) {
          throw volumeFail("storage", "搜索游标与本次查询不一致");
        }
      }

      // 选择驱动：按候选池大小取最小者（count 只数索引项，不加载记录）。
      type Driver = { mode: SearchCursorPayload["mode"]; count: number; token?: string };
      let driver: Driver;
      if (payload) {
        driver = { mode: payload.mode, count: 0, token: payload.token };
      } else if (hashQuery !== undefined) {
        driver = { mode: "hash", count: 1 };
      } else {
        const options: Driver[] = [];
        const points = Array.from(q);
        if (points.length >= 2) {
          const bigrams = new Set<string>();
          for (let index = 0; index + 1 < points.length; index += 1) bigrams.add(points[index]! + points[index + 1]!);
          let best: Driver | undefined;
          for (const token of bigrams) {
            const count = await requestToPromise<number>(filesIndex("bySearchTokens").count(IDBKeyRange.bound([token, ""], [token, "\uffff\uffff"])));
            if (!best || count < best.count) best = { mode: "token", count, token };
          }
          if (best) options.push(best);
        } else if (points.length === 1) {
          const count = await requestToPromise<number>(filesIndex("bySearchTokens").count(IDBKeyRange.bound([points[0]!, ""], [points[0]!, "\uffff\uffff"])));
          options.push({ mode: "token", count, token: points[0] });
        }
        if (sourceType !== undefined && sourcePublicKeyHex !== undefined) {
          const range = IDBKeyRange.bound([sourceType, sourcePublicKeyHex, ""], [sourceType, sourcePublicKeyHex, "\uffff\uffff"]);
          options.push({ mode: "source", count: await requestToPromise<number>(filesIndex("bySource").count(range)) });
        } else if (sourcePublicKeyHex !== undefined) {
          const range = IDBKeyRange.bound([sourcePublicKeyHex, ""], [sourcePublicKeyHex, "\uffff\uffff"]);
          options.push({ mode: "sourceKey", count: await requestToPromise<number>(filesIndex("bySourcePublicKey").count(range)) });
        } else if (sourceType !== undefined) {
          const range = IDBKeyRange.bound([sourceType, "", ""], [sourceType, "\uffff\uffff", "\uffff\uffff"]);
          options.push({ mode: "source", count: await requestToPromise<number>(filesIndex("bySource").count(range)) });
        }
        if (input.mediaType !== undefined) {
          const range = IDBKeyRange.bound([input.mediaType, ""], [input.mediaType, "\uffff\uffff"]);
          options.push({ mode: "media", count: await requestToPromise<number>(filesIndex("byMediaType").count(range)) });
        }
        if (minKey !== undefined || maxKey !== undefined) {
          const range = IDBKeyRange.bound(
            [minKey ?? "", ""],
            [maxKey ?? "\uffff\uffff", "\uffff\uffff"],
            false,
            maxKey === undefined,
          );
          options.push({ mode: "size", count: await requestToPromise<number>(filesIndex("bySizeKey").count(range)) });
        }
        options.push({ mode: "name", count: await requestToPromise<number>(stores.files.count()) });
        const priority: Record<Driver["mode"], number> = { token: 0, source: 1, sourceKey: 1, media: 2, size: 3, name: 4, hash: 0 };
        options.sort((a, b) => a.count - b.count || priority[a.mode] - priority[b.mode]);
        driver = options[0]!;
      }

      const collected: FileRow[] = [];
      let lastScanned = payload?.last ?? "";
      let lastScannedKey = payload?.lastKey ?? "";
      let hasMore = false;
      let scanned = 0;

      const consider = async (hash: string): Promise<boolean> => {
        lastScanned = hash;
        const row = await requestToPromise<FileRow | undefined>(stores.files.get(hash));
        if (!row) return true;
        if (matches(row)) {
          collected.push(row);
          if (collected.length > limit) {
            hasMore = true;
            return false;
          }
        }
        scanned += 1;
        if (scanned % 256 === 0) assertNotAborted(input.signal);
        return true;
      };

      if (driver.mode === "hash") {
        // Hash 定位只访问主键单行；续页游标从不以此模式签发（单行即结果集）。
        if (payload === undefined && hashQuery !== undefined) await consider(hashQuery);
      } else if (driver.mode === "token") {
        const token = driver.token!;
        const range = payload === undefined
          ? IDBKeyRange.bound([token, ""], [token, "\uffff\uffff"])
          : IDBKeyRange.bound([token, payload.last], [token, "\uffff\uffff"], true, true);
        await eachCursor(filesIndex("bySearchTokens"), range, async (cursor) => consider(cursor.primaryKey as string));
      } else if (driver.mode === "media") {
        const mediaType = input.mediaType!;
        const range = payload === undefined
          ? IDBKeyRange.bound([mediaType, ""], [mediaType, "\uffff\uffff"])
          : IDBKeyRange.bound([mediaType, payload.last], [mediaType, "\uffff\uffff"], true, true);
        await eachCursor(filesIndex("byMediaType"), range, async (cursor) => consider(cursor.primaryKey as string));
      } else if (driver.mode === "source" && sourceType !== undefined && sourcePublicKeyHex !== undefined) {
        const range = payload === undefined
          ? IDBKeyRange.bound([sourceType, sourcePublicKeyHex, ""], [sourceType, sourcePublicKeyHex, "\uffff\uffff"])
          : IDBKeyRange.bound([sourceType, sourcePublicKeyHex, payload.last], [sourceType, sourcePublicKeyHex, "\uffff\uffff"], true, true);
        await eachCursor(filesIndex("bySource"), range, async (cursor) => consider(cursor.primaryKey as string));
      } else if (driver.mode === "source" && sourceType !== undefined) {
        // 仅类型筛选时公钥不固定：续页下界必须用最后返回行的完整键 [类型, 公钥, Hash]。
        const range = payload === undefined
          ? IDBKeyRange.bound([sourceType, "", ""], [sourceType, "\uffff\uffff", "\uffff\uffff"])
          : IDBKeyRange.bound([sourceType, payload.lastSourcePublicKeyHex ?? "", payload.last], [sourceType, "\uffff\uffff", "\uffff\uffff"], true, true);
        await eachCursor(filesIndex("bySource"), range, async (cursor) => consider(cursor.primaryKey as string));
      } else if (driver.mode === "sourceKey" && sourcePublicKeyHex !== undefined) {
        const range = payload === undefined
          ? IDBKeyRange.bound([sourcePublicKeyHex, ""], [sourcePublicKeyHex, "\uffff\uffff"])
          : IDBKeyRange.bound([sourcePublicKeyHex, payload.last], [sourcePublicKeyHex, "\uffff\uffff"], true, true);
        await eachCursor(filesIndex("bySourcePublicKey"), range, async (cursor) => consider(cursor.primaryKey as string));
      } else if (driver.mode === "size") {
        const lower: IDBValidKey[] = payload === undefined
          ? [minKey ?? "", ""]
          : [payload.lastKey ?? "", payload.last];
        const range = IDBKeyRange.bound(
          lower,
          [maxKey ?? "\uffff\uffff", "\uffff\uffff"],
          payload !== undefined,
          maxKey === undefined,
        );
        await eachCursor(filesIndex("bySizeKey"), range, async (cursor) => {
          const key = cursor.key as [string, string];
          lastScannedKey = key[0];
          return consider(cursor.primaryKey as string);
        });
      } else {
        const range = payload === undefined
          ? null
          : IDBKeyRange.lowerBound([payload.lastKey ?? "", payload.last], true);
        await eachCursor(filesIndex("bySearchName"), range, async (cursor) => {
          const key = cursor.key as [string, string];
          lastScannedKey = key[0];
          return consider(cursor.primaryKey as string);
        });
      }

      const pageRows = collected.slice(0, limit);
      const entries: MsFileFileEntry[] = pageRows.map((row) => fileEntry(row));
      // nextCursor 指向已扫描到的最后一项（含被 lookahead 命中但未返回的那项之前）。
      // lookahead 命中后立即停止，该行未计入本页；以其 hash 为游标上界会跳过它，
      // 故游标回退到本页最后一行（无行时回退到上次游标位置）。
      const resumeAfter = pageRows[pageRows.length - 1];
      const next: SearchCursorPayload | undefined = hasMore ? {
        v: 2,
        mode: driver.mode,
        token: driver.token,
        mediaType: input.mediaType,
        sourceType,
        sourcePublicKeyHex,
        pricing: input.pricing,
        minKey,
        maxKey,
        q,
        last: resumeAfter ? resumeAfter.seedHashHex : lastScanned,
        lastKey: driver.mode === "size" ? (resumeAfter?.sizeKey ?? lastScannedKey)
          : driver.mode === "name" ? (resumeAfter?.searchName ?? lastScannedKey)
          : undefined,
        lastSourcePublicKeyHex: driver.mode === "source" || driver.mode === "sourceKey"
          ? resumeAfter?.sourcePublicKeyHex
          : undefined,
      } : undefined;
      return { files: entries, ...(next ? { nextCursor: encodeVolumeCursor(next) } : {}) };
    });
  }

  async function listMediaTypes(signal?: AbortSignal): Promise<string[]> {
    assertNotAborted(signal);
    return readable([MSFILE_FILES_STORE], async (stores) => {
      // 复合索引 [mediaType, seedHash] 的 nextunique 按全键去重无效；只读索引键去重收集，
      // 不加载文件行数据（cursor.value 不访问）。
      const seen = new Set<string>();
      const types: string[] = [];
      await eachCursor(stores.files.index("byMediaType"), null, async (cursor) => {
        const mediaType = (cursor.key as [string, string])[0];
        if (!seen.has(mediaType)) {
          seen.add(mediaType);
          types.push(mediaType);
        }
      });
      return types;
    });
  }

  async function listSources(signal?: AbortSignal): Promise<MsFileSourceOption[]> {
    assertNotAborted(signal);
    return readable([MSFILE_FILES_STORE], async (stores) => {
      const sources: MsFileSourceOption[] = [];
      let lastType = "";
      let lastKey = "";
      const request = stores.files.index("bySource").openKeyCursor();
      await new Promise<void>((resolve, reject) => {
        request.onerror = () => reject(request.error ?? new Error("IndexedDB cursor failed"));
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) { resolve(); return; }
          const [sourceType, sourcePublicKeyHex] = cursor.key as [string, string, string];
          if (sourceType !== lastType || sourcePublicKeyHex !== lastKey) {
            lastType = sourceType;
            lastKey = sourcePublicKeyHex;
            sources.push({ sourceType: sourceType as MsFileSourceType, sourcePublicKeyHex });
          }
          cursor.continue();
        };
      });
      return sources;
    });
  }

  async function getFile(seedHashHex: string): Promise<MsFileFileEntry | undefined> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    return readable([MSFILE_FILES_STORE], async (stores) => {
      const row = await requestToPromise<FileRow | undefined>(stores.files.get(hash));
      return row ? fileEntry(row) : undefined;
    });
  }

  async function renameFile(seedHashHex: string, fileName: string): Promise<MsFileFileEntry> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    const name = assertMsFileFileName(fileName);
    return writable([MSFILE_FILES_STORE], async (stores) => {
      const row = await requestToPromise<FileRow | undefined>(stores.files.get(hash));
      if (!row) throw volumeFail("not-found", "文件不存在");
      const searchName = makeMsFileSearchName(name);
      row.fileName = name;
      row.searchName = searchName;
      row.searchTokenKeys = makeMsFileSearchTokens(searchName).map((token) => [token, hash] as [string, string]);
      row.updatedAt = isoNow();
      await requestToPromise(stores.files.put(row));
      return fileEntry(row);
    });
  }

  async function removeFile(seedHashHex: string): Promise<MsFileMutationResult> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    await writable([MSFILE_FILES_STORE], async (stores) => {
      const row = await requestToPromise<FileRow | undefined>(stores.files.get(hash));
      if (!row) throw volumeFail("not-found", "文件不存在");
      await requestToPromise(stores.files.delete(hash));
    });
    await collectSeed(hash);
    return { unreferencedSeedHashes: [hash] };
  }

  async function updateFileDescription(seedHashHex: string, description: string): Promise<MsFileFileEntry> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    const text = assertMsFileDescription(description);
    return writable([MSFILE_FILES_STORE], async (stores) => {
      const row = await requestToPromise<FileRow | undefined>(stores.files.get(hash));
      if (!row) throw volumeFail("not-found", "文件不存在");
      row.description = text;
      row.updatedAt = isoNow();
      await requestToPromise(stores.files.put(row));
      return fileEntry(row);
    });
  }

  // ---------- 按哈希读 ----------

  async function statSeed(seedHashHex: string): Promise<MsFileSeedStat | null> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    return readable([MSFILE_FILES_STORE], async (stores) => {
      const row = await requestToPromise<FileRow | undefined>(stores.files.get(hash));
      if (!row) return null;
      return {
        seedHashHex: hash,
        fileName: row.fileName,
        description: row.description,
        mediaType: row.mediaType,
        fileSizeBytes: row.fileSizeBytes,
        blockCount: row.blockCount,
        seedSizeBytes: row.seedSizeBytes,
        sourceType: row.sourceType,
        sourcePublicKeyHex: row.sourcePublicKeyHex,
        createdAt: row.createdAt,
        storedAt: row.createdAt,
      };
    });
  }

  async function listSeeds(input: MsFileSeedPageInput = {}): Promise<MsFileSeedPage> {
    assertNotAborted(input.signal);
    const limit = clampLimit(input.limit);
    return readable([MSFILE_FILES_STORE], async (stores) => {
      const after = input.cursor === undefined ? undefined : decodeVolumeCursor<{ lastHash: string }>(input.cursor).lastHash;
      const range = after === undefined ? null : IDBKeyRange.lowerBound(after, true);
      const rows = await requestToPromise<FileRow[]>(stores.files.getAll(range, limit + 1));
      const pageRows = rows.slice(0, limit);
      const seeds: MsFileSeedSummary[] = pageRows.map((row) => ({
        seedHashHex: row.seedHashHex,
        fileName: row.fileName,
        mediaType: row.mediaType,
        fileSizeBytes: row.fileSizeBytes,
        blockCount: row.blockCount,
        seedSizeBytes: row.seedSizeBytes,
      }));
      const last = pageRows[pageRows.length - 1];
      return {
        seeds,
        ...(rows.length > limit && last ? { nextCursor: encodeVolumeCursor({ lastHash: last.seedHashHex }) } : {}),
      };
    });
  }

  // 只读取主键即可枚举已提交 Hash：不打开文件行、不触碰 Seed/Block 字节。
  async function listCommittedSeedHashes(input: MsFileSeedHashPageInput = {}): Promise<MsFileSeedHashPage> {
    assertNotAborted(input.signal);
    const limit = clampLimit(input.limit);
    return readable([MSFILE_FILES_STORE], async (stores) => {
      const after = input.cursor === undefined ? undefined : decodeVolumeCursor<{ lastHash: string }>(input.cursor).lastHash;
      const range = after === undefined ? null : IDBKeyRange.lowerBound(after, true);
      const hashes: string[] = [];
      let hasMore = false;
      const request = stores.files.openKeyCursor(range);
      await new Promise<void>((resolve, reject) => {
        request.onerror = () => reject(request.error ?? new Error("IndexedDB cursor failed"));
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) { resolve(); return; }
          if (hashes.length >= limit) { hasMore = true; resolve(); return; }
          hashes.push(cursor.key as string);
          cursor.continue();
        };
      });
      const last = hashes[hashes.length - 1];
      return {
        seedHashHexes: hashes,
        ...(hasMore && last ? { nextCursor: encodeVolumeCursor({ lastHash: last }) } : {}),
      };
    });
  }

  async function getSeedRowOrThrow(stores: TxStores, seedHashHex: string): Promise<SeedRow> {
    await requireCommittedFile(stores, seedHashHex);
    const seed = await requestToPromise<SeedRow | undefined>(stores.seeds.get(seedHashHex));
    if (!seed) throw volumeFail("storage", "local Seed 不存在");
    return seed;
  }

  async function getSeedBytes(seedHashHex: string): Promise<Uint8Array> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    const seed = await readable([MSFILE_FILES_STORE, MSFILE_SEEDS_STORE], async (stores) => getSeedRowOrThrow(stores, hash));
    return seed.seedBytes.slice();
  }

  async function getBlock(seedHashHex: string, blockHashHex: string): Promise<Uint8Array> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    const blockHash = assertHashHex(blockHashHex, "Block Hash");
    return readable([MSFILE_FILES_STORE, MSFILE_SEEDS_STORE, MSFILE_BLOCKS_STORE], async (stores) => {
      // 未提交（无正式文件行）的候选块不可对外读取。
      await getSeedRowOrThrow(stores, hash);
      const row = await requestToPromise<BlockRow | undefined>(stores.blocks.get([hash, blockHash]));
      if (!row) throw volumeFail("storage", "local Block 不存在");
      return row.bytes.slice();
    });
  }

  async function getBlocks(seedHashHex: string, blockHashHexes: readonly string[]): Promise<Map<string, Uint8Array>> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    return readable([MSFILE_FILES_STORE, MSFILE_SEEDS_STORE, MSFILE_BLOCKS_STORE], async (stores) => {
      await getSeedRowOrThrow(stores, hash);
      const blocks = new Map<string, Uint8Array>();
      for (const blockHashHex of blockHashHexes) {
        const blockHash = assertHashHex(blockHashHex, "Block Hash");
        if (blocks.has(blockHash)) continue;
        const row = await requestToPromise<BlockRow | undefined>(stores.blocks.get([hash, blockHash]));
        if (!row) throw volumeFail("storage", "local Block 不存在");
        blocks.set(blockHash, row.bytes.slice());
      }
      return blocks;
    });
  }

  async function readRange(
    seedHashHex: string,
    offset: number,
    length: number,
    signal?: AbortSignal,
  ): Promise<{ fileSizeBytes: number; mediaType: string; bytes?: Uint8Array } | undefined> {
    assertNotAborted(signal);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
      throw volumeFail("storage", "读取范围无效");
    }
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    return readable([MSFILE_FILES_STORE, MSFILE_SEEDS_STORE, MSFILE_BLOCKS_STORE], async (stores) => {
      const file = await requestToPromise<FileRow | undefined>(stores.files.get(hash));
      if (!file) return undefined;
      const seed = await requestToPromise<SeedRow | undefined>(stores.seeds.get(hash));
      if (!seed) throw volumeFail("storage", "local Seed 不存在");
      const fileSizeBytes = Number(file.fileSizeBytes);
      if (!Number.isSafeInteger(fileSizeBytes)) throw volumeFail("storage", "文件大小超出范围");
      const end = Math.min(offset + length, fileSizeBytes);
      if (offset >= end) return { fileSizeBytes, mediaType: file.mediaType };
      const first = Math.floor(offset / BLOCK_SIZE);
      const last = Math.floor((end - 1) / BLOCK_SIZE);
      const hashes = seedBlockHashes(seed.seedBytes);
      const bytes = new Uint8Array(end - offset);
      let written = 0;
      for (let index = first; index <= last; index += 1) {
        const blockHash = hashes[index];
        if (!blockHash) throw volumeFail("storage", "local Block 不存在");
        const row = await requestToPromise<BlockRow | undefined>(stores.blocks.get([hash, blockHash]));
        if (!row) throw volumeFail("storage", "local Block 不存在");
        const base = index * BLOCK_SIZE;
        const part = row.bytes.subarray(Math.max(0, offset - base), Math.min(row.bytes.byteLength, end - base));
        bytes.set(part, written);
        written += part.length;
      }
      assertNotAborted(signal);
      return { fileSizeBytes, mediaType: file.mediaType, bytes: bytes.subarray(0, written) };
    });
  }

  async function verifySeed(seedHashHex: string): Promise<MsFileSeedVerifyResult> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    return readable([MSFILE_FILES_STORE, MSFILE_SEEDS_STORE, MSFILE_BLOCKS_STORE], async (stores) => {
      const file = await requestToPromise<FileRow | undefined>(stores.files.get(hash));
      const seed = await requestToPromise<SeedRow | undefined>(stores.seeds.get(hash));
      if (!seed) {
        return { metaAvailable: false, seedPresent: false, seedValid: false, metaConsistent: false, blockCount: "0", missingBlocks: 0, complete: false };
      }
      const seedValid = seed.seedBytes.byteLength % 32 === 0 && seed.seedBytes.byteLength / 32 === seed.blockCount;
      const metaConsistent = Boolean(file)
        && seed.seedSizeBytes === String(seed.seedBytes.byteLength)
        && file!.blockCount === seed.blockCount
        && file!.fileSizeBytes === seed.fileSizeBytes;
      let missingBlocks = 0;
      if (seedValid) {
        const distinct = new Set(seedBlockHashes(seed.seedBytes));
        for (const blockHash of distinct) {
          const row = await requestToPromise<BlockRow | undefined>(stores.blocks.get([hash, blockHash]));
          if (!row) missingBlocks += 1;
        }
      }
      return {
        metaAvailable: Boolean(file),
        seedPresent: true,
        seedValid,
        metaConsistent,
        blockCount: String(seed.blockCount),
        missingBlocks,
        complete: metaConsistent && missingBlocks === 0,
      };
    });
  }

  function close(): void {
    closed = true;
    for (const importId of [...importLockHolds.keys()]) releaseImportLock(importId);
    const pending = databasePromise;
    databasePromise = undefined;
    if (pending) {
      void pending.then((db) => db.close()).catch(() => undefined);
    }
  }

  const volume: MsFileVolume = {
    beginImport,
    declareImportCandidate,
    recoverStaleImports,
    putImportBlocks,
    hasBlocks,
    commitImport,
    abortImport,
    cleanupCandidate,
    listStagingImports,
    search,
    listMediaTypes,
    listSources,
    getFile,
    renameFile,
    removeFile,
    updateFileDescription,
    statSeed,
    listSeeds,
    listCommittedSeedHashes,
    getSeedBytes,
    getBlock,
    getBlocks,
    readRange,
    verifySeed,
    close,
  };
  return volume;
}
