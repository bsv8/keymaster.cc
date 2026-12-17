// 通用插件数据库连接与事务工具（细则 §一事务与连接契约）。
//
// 本文件是产品中唯二允许直接调用 indexedDB.open 的模块之一（另一处为启动库），
// 插件仓储只经 PluginDatabaseConnection.run / idbRequest 使用数据库，
// 不自行 open、deleteDatabase 或探测旧库。
import type {
  PluginDatabaseConnection,
  PluginDatabaseDefinition,
} from "@keymaster/contracts";
import { PLUGIN_ID_PATTERN } from "@keymaster/contracts";
import { StorageRuntimeError } from "@keymaster/contracts/storage-internal";

export type { PluginDatabaseConnection, PluginDatabaseDefinition } from "@keymaster/contracts";
export { BOOTSTRAP_DATABASE_NAME, pluginDatabaseName } from "@keymaster/contracts";

function fail(message: string, code: "storage_unavailable" | "storage_provider_error" | "storage_conflict" = "storage_unavailable"): StorageRuntimeError {
  return new StorageRuntimeError(code, message);
}

export function validatePluginDatabaseDefinition(definition: PluginDatabaseDefinition): void {
  if (!PLUGIN_ID_PATTERN.test(definition.pluginId)) {
    throw fail(`Invalid plugin database pluginId: ${definition.pluginId}`, "storage_provider_error");
  }
  if (!Number.isSafeInteger(definition.version) || definition.version < 1) {
    throw fail(`Invalid plugin database version for ${definition.pluginId}`, "storage_provider_error");
  }
  if (typeof definition.upgrade !== "function") {
    throw fail(`Plugin database definition ${definition.pluginId} has no upgrade`, "storage_provider_error");
  }
}

/** 等待一次 IndexedDB request 的结果；不吞错误。 */
export function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? fail("IndexedDB request failed", "storage_provider_error"));
  });
}

const transactionDoneCache = new WeakMap<IDBTransaction, Promise<void>>();

/** 等待事务 complete；error/abort 均拒绝，成功以 complete 为准。同一事务多次调用返回同一 Promise。 */
export function transactionDone(transaction: IDBTransaction): Promise<void> {
  const existing = transactionDoneCache.get(transaction);
  if (existing) return existing;
  const promise = new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? fail("IndexedDB transaction failed", "storage_provider_error"));
    transaction.onabort = () => reject(transaction.error ?? fail("IndexedDB transaction aborted", "storage_provider_error"));
  });
  transactionDoneCache.set(transaction, promise);
  return promise;
}

export interface OpenPluginDatabaseHooks {
  /** 打开或删除遇到 blocked 时通知占用方释放并等待实际结果（不拒绝）。 */
  onBlocked?: () => void;
  /** 连接接到 versionchange 后停止接单并关闭，随后通知。 */
  onVersionChange?: () => void;
  onClose?: (reason: "closed" | "versionchange" | "close-event") => void;
}

class PluginDatabaseConnectionImpl implements PluginDatabaseConnection {
  readonly database: IDBDatabase;
  private closedFlag = false;
  private closeNotified = false;

  constructor(
    readonly name: string,
    readonly definition: PluginDatabaseDefinition,
    database: IDBDatabase,
    private readonly hooks: OpenPluginDatabaseHooks,
  ) {
    this.database = database;
    database.onversionchange = () => {
      // versionchange 后停止接单并关闭（细则 §一事务契约）。
      this.markClosed("versionchange");
      try { database.close(); } catch { /* already closing */ }
      this.hooks.onVersionChange?.();
    };
    database.onclose = () => this.markClosed("close-event");
  }

  private markClosed(reason: "closed" | "versionchange" | "close-event"): void {
    this.closedFlag = true;
    if (this.closeNotified) return;
    this.closeNotified = true;
    try { this.definition.onClose?.(); } catch { /* 资源释放失败不掩盖关闭结果 */ }
    this.hooks.onClose?.(reason);
  }

  isClosed(): boolean { return this.closedFlag || this.database.name !== this.name; }

  close(): void {
    if (this.closedFlag) return;
    this.markClosed("closed");
    try { this.database.close(); } catch { /* ignore */ }
  }

  async run<T>(storeNames: readonly string[], mode: IDBTransactionMode, work: (transaction: IDBTransaction) => T | Promise<T>): Promise<T> {
    if (this.closedFlag) throw fail(`Plugin database ${this.name} is closed`);
    const transaction = this.database.transaction(storeNames as string[], mode);
    const done = transactionDone(transaction);
    // 防止 work 抛错后 done 的拒绝无人处理。
    done.catch(() => undefined);
    let result: T;
    try {
      result = await work(transaction);
    } catch (error) {
      try { transaction.abort(); } catch { /* already finished */ }
      await done.catch(() => undefined);
      throw error;
    }
    await done;
    if (this.closedFlag) throw fail(`Plugin database ${this.name} is closed`);
    return result;
  }
}

/**
 * 打开（或按声明升级）插件数据库。新库从版本零由 upgrade 建全结构；
 * 后续逐版升级只在升级事务内进行。blocked 时通知占用方并等待实际结果。
 */
export function openPluginDatabase(
  name: string,
  definition: PluginDatabaseDefinition,
  hooks: OpenPluginDatabaseHooks = {},
): Promise<PluginDatabaseConnection> {
  validatePluginDatabaseDefinition(definition);
  if (typeof indexedDB === "undefined") {
    return Promise.reject(fail("IndexedDB is unavailable"));
  }
  return new Promise<PluginDatabaseConnection>((resolve, reject) => {
    const request = indexedDB.open(name, definition.version);
    request.onblocked = () => { hooks.onBlocked?.(); };
    request.onupgradeneeded = (event) => {
      const db = request.result;
      try {
        definition.upgrade(db, (event.target as IDBOpenDBRequest).transaction!, event.oldVersion, event.newVersion ?? definition.version);
      } catch (error) {
        reject(error instanceof Error ? error : fail("Plugin database upgrade failed", "storage_provider_error"));
      }
    };
    request.onerror = () => reject(request.error ?? fail(`Failed to open plugin database ${name}`, "storage_provider_error"));
    request.onsuccess = () => resolve(new PluginDatabaseConnectionImpl(name, definition, request.result, hooks));
  });
}

/** 精确删库：等待 blocked 的实际结果；目标不存在视为已完成（幂等）。 */
export function deletePluginDatabase(name: string, hooks: Pick<OpenPluginDatabaseHooks, "onBlocked"> = {}): Promise<void> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(fail("IndexedDB is unavailable"));
  }
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onblocked = () => { hooks.onBlocked?.(); };
    request.onerror = () => reject(request.error ?? fail(`Failed to delete plugin database ${name}`, "storage_provider_error"));
    request.onsuccess = () => resolve();
  });
}

// ---------------------------------------------------------------------------
// 稳定游标（细则：游标携带查询条件标识、索引键与主键；下一页排除已消费位置）
// ---------------------------------------------------------------------------

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function base64UrlToBytes(text: string): Uint8Array {
  const base64 = text.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
}

export function encodePluginCursor(payload: unknown): string {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
}

export function decodePluginCursor<T>(cursor: string): T {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(base64UrlToBytes(cursor))) as T;
  } catch {
    throw fail("Plugin database cursor is invalid", "storage_provider_error");
  }
}

/** 校验游标是否属于当前查询（条件标识不一致视为换筛选，调用方应废弃旧游标）。 */
export function assertCursorQuery<T extends { q: string }>(cursor: T, queryId: string): void {
  if (cursor.q !== queryId) {
    throw fail("Plugin database cursor does not belong to this query", "storage_provider_error");
  }
}

// Window 和 Worker 各持有本运行环境的连接注册表。业务入口仅接受实际 consumer。
type OpenOwnedDatabase = (pluginId: string) => Promise<PluginDatabaseConnection>;
let openOwned: OpenOwnedDatabase | undefined;
export function configureDatabaseRuntime(open: OpenOwnedDatabase): () => void {
  openOwned = open;
  return () => { if (openOwned === open) openOwned = undefined; };
}

export async function ownDatabase(
  consumer: { readonly pluginId: string; readonly status: string },
  scope: { assertActive(): void },
): Promise<PluginDatabaseConnection> {
  const open = openOwned;
  scope.assertActive();
  if (!open || consumer.status !== "active") throw fail("Database runtime unavailable");
  const connection = await open(consumer.pluginId);
  scope.assertActive();
  if (open !== openOwned || consumer.status !== "active" || connection.isClosed()) throw fail("Database binding expired");
  return connection;
}
