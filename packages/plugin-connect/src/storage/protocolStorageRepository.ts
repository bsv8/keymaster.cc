import { DomainSettingsError, validateDomainDirectory, type DomainDirectory, type DomainService } from "../domain.js";
import type { AppDirectoryDocument, AppDirectoryRepository } from "../appDirectoryTypes.js";
import { sameNetworkIdentity, type PluginDatabaseConnection, type SettingsService } from "@keymaster/contracts";
import { idbRequest } from "@keymaster/runtime/storage";
import type {
  ConnectSessionRecord, ProtocolCommandRecord, ProtocolFeePoolDeliveryRecord,
  ProtocolFeePoolRecord, ProtocolConnectPaymentRecord, ProtocolOriginSettingsRecord, ConnectStorageRepository,
  ApplicationConnectionEvent, ConnectedApplication, ProtocolMethod, ConnectMsFileReadRecord,
} from "@keymaster/contracts";
import {
  PROTOCOL_APPLICATIONS_STORE,
  PROTOCOL_COMMANDS_BY_ORIGIN_UPDATED_INDEX,
  PROTOCOL_COMMANDS_STORE,
  PROTOCOL_DIRECTORY_APPS_STORE,
  PROTOCOL_DIRECTORY_DELETED_STORE,
  PROTOCOL_DIRECTORY_FAVORITES_STORE,
  PROTOCOL_DIRECTORY_META_KEY,
  PROTOCOL_DIRECTORY_META_STORE,
  PROTOCOL_DIRECTORY_SOURCES_STORE,
  PROTOCOL_DOMAIN_SERVICES_STORE,
  PROTOCOL_EVENTS_STORE,
  PROTOCOL_FEE_POOLS_BY_ORIGIN_INDEX,
  PROTOCOL_FEE_POOLS_STORE,
  PROTOCOL_FEE_POOL_DELIVERIES_BY_ORIGIN_INDEX,
  PROTOCOL_FEE_POOL_DELIVERIES_STORE,
  PROTOCOL_MSFILEREADS_STORE,
  PROTOCOL_ORIGINS_STORE,
  PROTOCOL_PAYMENTS_BY_APP_STATUS_INDEX,
  PROTOCOL_PAYMENTS_BY_ORIGIN_INDEX,
  PROTOCOL_PAYMENTS_STORE,
  PROTOCOL_PERMISSION_METHODS_STORE,
  PROTOCOL_SESSIONS_BY_ORIGIN_INDEX,
  PROTOCOL_SESSIONS_STORE,
} from "../database.js";

export const CONNECT_STORAGE_VERSION = 1;

interface ApplicationRow { appPublicKeyHex: string; record: ConnectedApplication }
interface PermissionRow { appPublicKeyHex: string; method: ProtocolMethod; updatedAt: number }
type EventRow = ApplicationConnectionEvent;
interface OriginRow { origin: string; record: ProtocolOriginSettingsRecord }
interface FeePoolRow { poolKey: string; origin: string; record: ProtocolFeePoolRecord }
interface FeePoolDeliveryRow { id: string; origin: string; record: ProtocolFeePoolDeliveryRecord }
interface PaymentRow {
  paymentKey: string;
  appPublicKeyHex: string;
  clientRequestId: string;
  origin: string;
  networkIdentityJson?: string;
  status: string;
  revision: number;
  record: ProtocolConnectPaymentRecord;
}
interface DirectoryMetaRow { key: string; revision: number; sequence: number }
interface DirectoryAppRow { appPublicKeyHex: string; entry: AppDirectoryDocument["apps"][string] }
interface DirectorySourceRow { appPublicKeyHex: string; sourceId: string; publication: AppDirectoryDocument["sources"][string][string]["publication"]; sequence: number }
interface DirectoryKeyRow { appPublicKeyHex: string }
interface SessionRow {
  sessionId: string;
  origin: string;
  networkIdentityJson: string;
  ownerPublicKeyHex: string;
  authorizationId?: string;
  revokedAt: number | null;
  record: ConnectSessionRecord;
}
interface CommandRow { id: string; origin: string; createdAt: number; updatedAt: number; record: ProtocolCommandRecord }
interface MsfileReadRow { key: string; origin: string; clientRequestId: string; seedHashHex: string; record: ConnectMsFileReadRecord }

function conflict(): Error { return Object.assign(new Error("Connect document revision conflict"), { code: "storage_conflict" }); }

/** 键序无关的稳定比较（目录行级差异判断用），undefined 字段视为缺失。 */
function stable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
}

/** 联合索引/主键的前缀范围：[prefix...] 到 [prefix..., 最大字符串]。 */
function prefixRange(parts: IDBValidKey[]): IDBKeyRange {
  return IDBKeyRange.bound(parts as IDBValidKey, [...parts, "\uffff"] as IDBValidKey);
}

/** 沿索引游标收集行（方向由请求决定）；只等待本事务内的请求。 */
function collectCursor<T>(request: IDBRequest<IDBCursorWithValue | null>): Promise<T[]> {
  return new Promise<T[]>((resolve, reject) => {
    const rows: T[] = [];
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) { resolve(rows); return; }
      rows.push(cursor.value as T);
      cursor.continue();
    };
    request.onerror = () => reject(request.error ?? new Error("IndexedDB cursor failed"));
  });
}

function paymentRow(record: ProtocolConnectPaymentRecord, revision: number): PaymentRow {
  return {
    paymentKey: record.key,
    appPublicKeyHex: record.appPublicKeyHex,
    clientRequestId: record.clientRequestId,
    origin: record.origin,
    networkIdentityJson: JSON.stringify(record.networkIdentity),
    status: record.status,
    revision,
    record: structuredClone(record),
  };
}

function sameStoredNetwork(row: PaymentRow, identity: ProtocolConnectPaymentRecord["networkIdentity"]): boolean {
  if (!row.networkIdentityJson) return false;
  try { return sameNetworkIdentity(JSON.parse(row.networkIdentityJson), identity); } catch { return false; }
}

function assertReadKey(key: string): void {
  if (!/^[0-9a-f]{64}$/u.test(key)) throw new Error("Invalid file operation key");
}

/**
 * Connect 自有数据库仓储（细则 §三 protocol 行）：应用、许可、事件、来源、费用池、
 * 交付、付款、目录、会话、命令、文件读取与域名服务各一行一事务，索引只覆盖
 * 实际查询路径。目录整份文档只在仓储装配层组装，写入按行差异替换并在同一
 * 事务内完成 forgetKey 级联。连接由装配统一调度，本仓储不关闭连接。
 * 应用打开方式是标量设置，仍走 Settings 服务（由调用方注入）；未注入时该组
 * 方法明确失败，不猜测缺省。
 */
export function openConnectApplicationRepository(connection: PluginDatabaseConnection, settings?: SettingsService): { repository: ConnectStorageRepository; appDirectory: AppDirectoryRepository } {
  const repository: ConnectStorageRepository = {
    async getApplicationOpenMode() {
      if (!settings) throw new Error("Application open mode settings unavailable");
      return settings.get("connect.applicationOpenMode");
    },
    async setApplicationOpenMode(mode) {
      if (!settings) throw new Error("Application open mode settings unavailable");
      await settings.set("connect.applicationOpenMode", mode);
    },
    async resetApplicationOpenMode() {
      if (!settings) throw new Error("Application open mode settings unavailable");
      await settings.clear(["connect.applicationOpenMode"]);
    },
    listApplicationEvents: async () => {
      const rows = await connection.run([PROTOCOL_EVENTS_STORE], "readonly", tx =>
        idbRequest(tx.objectStore(PROTOCOL_EVENTS_STORE).getAll() as IDBRequest<EventRow[]>));
      return rows
        .map(row => structuredClone(row))
        .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    },
    async putApplicationEvent(event) {
      await connection.run([PROTOCOL_EVENTS_STORE], "readwrite", async tx => {
        await idbRequest(tx.objectStore(PROTOCOL_EVENTS_STORE).put(structuredClone(event)) as IDBRequest<IDBValidKey>);
      });
    },
    listApplications: async () => {
      const rows = await connection.run([PROTOCOL_APPLICATIONS_STORE], "readonly", tx =>
        idbRequest(tx.objectStore(PROTOCOL_APPLICATIONS_STORE).getAll() as IDBRequest<ApplicationRow[]>));
      return rows.map(row => structuredClone(row.record));
    },
    async putApplication(application) {
      await connection.run([PROTOCOL_APPLICATIONS_STORE], "readwrite", async tx => {
        await idbRequest(tx.objectStore(PROTOCOL_APPLICATIONS_STORE).put({ appPublicKeyHex: application.key, record: structuredClone(application) }) as IDBRequest<IDBValidKey>);
      });
    },
    getApplicationPermissions: async key => connection.run([PROTOCOL_PERMISSION_METHODS_STORE], "readonly", async tx => {
      const rows = await idbRequest(tx.objectStore(PROTOCOL_PERMISSION_METHODS_STORE).getAll(prefixRange([key])) as IDBRequest<PermissionRow[]>);
      if (!rows.length) return null;
      return { key, methods: rows.map(row => row.method), updatedAt: Math.max(...rows.map(row => row.updatedAt)) };
    }),
    async setApplicationPermission(key, method, enabled) {
      await connection.run([PROTOCOL_PERMISSION_METHODS_STORE, PROTOCOL_EVENTS_STORE], "readwrite", async tx => {
        const at = Date.now();
        const permissions = tx.objectStore(PROTOCOL_PERMISSION_METHODS_STORE);
        const writes: Promise<unknown>[] = [];
        if (enabled) writes.push(idbRequest(permissions.put({ appPublicKeyHex: key, method, updatedAt: at }) as IDBRequest<IDBValidKey>));
        else writes.push(idbRequest(permissions.delete([key, method]) as IDBRequest<undefined>));
        writes.push(idbRequest(tx.objectStore(PROTOCOL_EVENTS_STORE).put({
          id: crypto.randomUUID(), applicationKey: key, at,
          kind: enabled ? "permission-granted" : "permission-revoked", method,
        }) as IDBRequest<IDBValidKey>));
        await Promise.all(writes);
      });
    },
    listCommands: async () => {
      const rows = await connection.run([PROTOCOL_COMMANDS_STORE], "readonly", tx =>
        idbRequest(tx.objectStore(PROTOCOL_COMMANDS_STORE).getAll() as IDBRequest<CommandRow[]>));
      return rows
        .map(row => row.record)
        .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    },
    async putCommand(record) {
      await connection.run([PROTOCOL_COMMANDS_STORE], "readwrite", async tx => {
        await idbRequest(tx.objectStore(PROTOCOL_COMMANDS_STORE).put({
          id: record.id, origin: record.origin, createdAt: record.createdAt, updatedAt: record.updatedAt,
          record: structuredClone(record),
        }) as IDBRequest<IDBValidKey>);
      });
    },
    getCommand: async id => connection.run([PROTOCOL_COMMANDS_STORE], "readonly", async tx => {
      const row = await idbRequest(tx.objectStore(PROTOCOL_COMMANDS_STORE).get(id) as IDBRequest<CommandRow | undefined>);
      return row ? structuredClone(row.record) : null;
    }),
    listCommandsByOrigin: async origin => connection.run([PROTOCOL_COMMANDS_STORE], "readonly", async tx => {
      const index = tx.objectStore(PROTOCOL_COMMANDS_STORE).index(PROTOCOL_COMMANDS_BY_ORIGIN_UPDATED_INDEX);
      const rows = await collectCursor<CommandRow>(index.openCursor(prefixRange([origin]), "prev") as IDBRequest<IDBCursorWithValue | null>);
      return rows.map(row => structuredClone(row.record));
    }),
    getOrigin: async origin => connection.run([PROTOCOL_ORIGINS_STORE], "readonly", async tx => {
      const row = await idbRequest(tx.objectStore(PROTOCOL_ORIGINS_STORE).get(origin) as IDBRequest<OriginRow | undefined>);
      return row ? structuredClone(row.record) : null;
    }),
    async putOrigin(record) {
      await connection.run([PROTOCOL_ORIGINS_STORE], "readwrite", async tx => {
        await idbRequest(tx.objectStore(PROTOCOL_ORIGINS_STORE).put({ origin: record.origin, record: structuredClone(record) }) as IDBRequest<IDBValidKey>);
      });
    },
    listOrigins: async () => {
      const rows = await connection.run([PROTOCOL_ORIGINS_STORE], "readonly", tx =>
        idbRequest(tx.objectStore(PROTOCOL_ORIGINS_STORE).getAll() as IDBRequest<OriginRow[]>));
      return rows.map(row => structuredClone(row.record));
    },
    getFeePool: async key => connection.run([PROTOCOL_FEE_POOLS_STORE], "readonly", async tx => {
      const row = await idbRequest(tx.objectStore(PROTOCOL_FEE_POOLS_STORE).get(key) as IDBRequest<FeePoolRow | undefined>);
      return row ? structuredClone(row.record) : null;
    }),
    async putFeePool(record) {
      await connection.run([PROTOCOL_FEE_POOLS_STORE], "readwrite", async tx => {
        await idbRequest(tx.objectStore(PROTOCOL_FEE_POOLS_STORE).put({ poolKey: record.poolKey, origin: record.origin, record: structuredClone(record) }) as IDBRequest<IDBValidKey>);
      });
    },
    async deleteFeePool(key) {
      await connection.run([PROTOCOL_FEE_POOLS_STORE], "readwrite", async tx => {
        await idbRequest(tx.objectStore(PROTOCOL_FEE_POOLS_STORE).delete(key) as IDBRequest<undefined>);
      });
    },
    listFeePoolsByOrigin: async origin => connection.run([PROTOCOL_FEE_POOLS_STORE], "readonly", async tx => {
      const rows = await idbRequest(tx.objectStore(PROTOCOL_FEE_POOLS_STORE).index(PROTOCOL_FEE_POOLS_BY_ORIGIN_INDEX).getAll(prefixRange([origin])) as IDBRequest<FeePoolRow[]>);
      return rows.map(row => structuredClone(row.record));
    }),
    async putFeePoolDelivery(record) {
      await connection.run([PROTOCOL_FEE_POOL_DELIVERIES_STORE], "readwrite", async tx => {
        await idbRequest(tx.objectStore(PROTOCOL_FEE_POOL_DELIVERIES_STORE).put({ id: record.id, origin: record.origin, record: structuredClone(record) }) as IDBRequest<IDBValidKey>);
      });
    },
    getFeePoolDelivery: async id => connection.run([PROTOCOL_FEE_POOL_DELIVERIES_STORE], "readonly", async tx => {
      const row = await idbRequest(tx.objectStore(PROTOCOL_FEE_POOL_DELIVERIES_STORE).get(id) as IDBRequest<FeePoolDeliveryRow | undefined>);
      return row ? structuredClone(row.record) : null;
    }),
    listFeePoolDeliveriesByOrigin: async origin => connection.run([PROTOCOL_FEE_POOL_DELIVERIES_STORE], "readonly", async tx => {
      const rows = await idbRequest(tx.objectStore(PROTOCOL_FEE_POOL_DELIVERIES_STORE).index(PROTOCOL_FEE_POOL_DELIVERIES_BY_ORIGIN_INDEX).getAll(prefixRange([origin])) as IDBRequest<FeePoolDeliveryRow[]>);
      return rows.map(row => structuredClone(row.record));
    }),
    async settleFeePoolDelivery(id, settledTxid, settledAt) {
      await connection.run([PROTOCOL_FEE_POOL_DELIVERIES_STORE], "readwrite", async tx => {
        const store = tx.objectStore(PROTOCOL_FEE_POOL_DELIVERIES_STORE);
        const row = await idbRequest(store.get(id) as IDBRequest<FeePoolDeliveryRow | undefined>);
        if (!row) throw new Error(`Protocol fee pool delivery not found: ${id}`);
        await idbRequest(store.put({ ...row, record: { ...row.record, settledTxid, settledAt } }) as IDBRequest<IDBValidKey>);
      });
    },
    getConnectPayment: async key => connection.run([PROTOCOL_PAYMENTS_STORE], "readonly", async tx => {
      const row = await idbRequest(tx.objectStore(PROTOCOL_PAYMENTS_STORE).get(key) as IDBRequest<PaymentRow | undefined>);
      return row ? structuredClone(row.record) : null;
    }),
    async getConnectPaymentEntry(key) {
      return connection.run([PROTOCOL_PAYMENTS_STORE], "readonly", async tx => {
        const row = await idbRequest(tx.objectStore(PROTOCOL_PAYMENTS_STORE).get(key) as IDBRequest<PaymentRow | undefined>);
        return row ? { record: structuredClone(row.record), revision: row.revision } : null;
      });
    },
    async claimConnectPayment(record, options = {}) {
      return connection.run([PROTOCOL_PAYMENTS_STORE], "readwrite", async tx => {
        const store = tx.objectStore(PROTOCOL_PAYMENTS_STORE);
        const existing = await idbRequest(store.get(record.key) as IDBRequest<PaymentRow | undefined>);
        if (existing) return { created: false, record: structuredClone(existing.record) };
        if (options.maxPending !== undefined) {
          const pending = await idbRequest(store.index(PROTOCOL_PAYMENTS_BY_APP_STATUS_INDEX).getAll(prefixRange([record.appPublicKeyHex, "pending"])) as IDBRequest<PaymentRow[]>);
          const count = pending.filter(row => sameStoredNetwork(row, record.networkIdentity)).length;
          if (count >= options.maxPending) throw new Error("payment-pending-limit");
        }
        await idbRequest(store.add(paymentRow(record, 1)) as IDBRequest<IDBValidKey>);
        return { created: true, record: structuredClone(record) };
      });
    },
    async putConnectPayment(record) {
      await connection.run([PROTOCOL_PAYMENTS_STORE], "readwrite", async tx => {
        const store = tx.objectStore(PROTOCOL_PAYMENTS_STORE);
        const existing = await idbRequest(store.get(record.key) as IDBRequest<PaymentRow | undefined>);
        await idbRequest(store.put(paymentRow(record, (existing?.revision ?? 0) + 1)) as IDBRequest<IDBValidKey>);
      });
    },
    async putConnectPaymentIfRevision(record, revision) {
      await connection.run([PROTOCOL_PAYMENTS_STORE], "readwrite", async tx => {
        const store = tx.objectStore(PROTOCOL_PAYMENTS_STORE);
        const existing = await idbRequest(store.get(record.key) as IDBRequest<PaymentRow | undefined>);
        if (!existing || existing.revision !== revision) throw conflict();
        await idbRequest(store.put(paymentRow(record, revision + 1)) as IDBRequest<IDBValidKey>);
      });
    },
    listConnectPaymentsByOrigin: async origin => connection.run([PROTOCOL_PAYMENTS_STORE], "readonly", async tx => {
      const rows = await idbRequest(tx.objectStore(PROTOCOL_PAYMENTS_STORE).index(PROTOCOL_PAYMENTS_BY_ORIGIN_INDEX).getAll(prefixRange([origin])) as IDBRequest<PaymentRow[]>);
      return rows.map(row => structuredClone(row.record));
    }),
    async claimConnectRead(key, status) {
      assertReadKey(key);
      return connection.run([PROTOCOL_MSFILEREADS_STORE], "readwrite", async tx => {
        const store = tx.objectStore(PROTOCOL_MSFILEREADS_STORE);
        const existing = await idbRequest(store.get(key) as IDBRequest<MsfileReadRow | undefined>);
        if (existing) return structuredClone(existing.record);
        await idbRequest(store.add({
          key, origin: "", clientRequestId: status.clientRequestId, seedHashHex: status.seedHashHex,
          record: structuredClone(status),
        }) as IDBRequest<IDBValidKey>);
        return undefined;
      });
    },
    async getConnectRead(key) {
      assertReadKey(key);
      return connection.run([PROTOCOL_MSFILEREADS_STORE], "readonly", async tx => {
        const row = await idbRequest(tx.objectStore(PROTOCOL_MSFILEREADS_STORE).get(key) as IDBRequest<MsfileReadRow | undefined>);
        return row ? structuredClone(row.record) : undefined;
      });
    },
    async putConnectRead(key, status) {
      assertReadKey(key);
      await connection.run([PROTOCOL_MSFILEREADS_STORE], "readwrite", async tx => {
        const store = tx.objectStore(PROTOCOL_MSFILEREADS_STORE);
        const existing = await idbRequest(store.get(key) as IDBRequest<MsfileReadRow | undefined>);
        if (!existing || existing.clientRequestId !== status.clientRequestId || existing.seedHashHex !== status.seedHashHex) {
          throw new Error("Unknown file operation");
        }
        await idbRequest(store.put({ ...existing, record: structuredClone(status) }) as IDBRequest<IDBValidKey>);
      });
    },
    async putConnectSession(record) {
      if (!record.appPublicKeyHex || !record.authorizationId) throw new Error("Verified App identity required");
      await connection.run([PROTOCOL_SESSIONS_STORE], "readwrite", async tx => {
        await idbRequest(tx.objectStore(PROTOCOL_SESSIONS_STORE).put({
          sessionId: record.sessionId,
          origin: record.origin,
          networkIdentityJson: JSON.stringify(record.networkIdentity),
          ownerPublicKeyHex: record.ownerPublicKeyHex,
          authorizationId: record.authorizationId,
          revokedAt: record.revokedAt,
          record: structuredClone(record),
        }) as IDBRequest<IDBValidKey>);
      });
    },
    async getConnectSession(identity, origin, authorizationId) {
      const rows = await connection.run([PROTOCOL_SESSIONS_STORE], "readonly", tx =>
        idbRequest(tx.objectStore(PROTOCOL_SESSIONS_STORE).index(PROTOCOL_SESSIONS_BY_ORIGIN_INDEX).getAll(prefixRange([origin])) as IDBRequest<SessionRow[]>));
      const matches = rows
        .map(row => row.record)
        .filter(record => record.networkIdentity && sameNetworkIdentity(record.networkIdentity, identity) && record.ownerPublicKeyHex.toLowerCase() === identity.publicKeyHex.toLowerCase() && record.origin === origin && (!authorizationId || record.authorizationId === authorizationId));
      return matches.length === 1 ? matches[0]! : null;
    },
    listConnectSessions: async () => {
      const rows = await connection.run([PROTOCOL_SESSIONS_STORE], "readonly", tx =>
        idbRequest(tx.objectStore(PROTOCOL_SESSIONS_STORE).getAll() as IDBRequest<SessionRow[]>));
      return rows.map(row => structuredClone(row.record));
    },
    listConnectSessionsByOrigin: async origin => connection.run([PROTOCOL_SESSIONS_STORE], "readonly", async tx => {
      const rows = await idbRequest(tx.objectStore(PROTOCOL_SESSIONS_STORE).index(PROTOCOL_SESSIONS_BY_ORIGIN_INDEX).getAll(prefixRange([origin])) as IDBRequest<SessionRow[]>);
      return rows.map(row => structuredClone(row.record));
    }),
  };

  const directoryStores = [
    PROTOCOL_DIRECTORY_META_STORE,
    PROTOCOL_DIRECTORY_APPS_STORE,
    PROTOCOL_DIRECTORY_SOURCES_STORE,
    PROTOCOL_DIRECTORY_DELETED_STORE,
    PROTOCOL_DIRECTORY_FAVORITES_STORE,
  ] as const;

  const appDirectory: AppDirectoryRepository = {
    async read() {
      const { meta, appRows, sourceRows, deletedRows, favoriteRows } = await connection.run(directoryStores, "readonly", async tx => {
        const [meta, appRows, sourceRows, deletedRows, favoriteRows] = await Promise.all([
          idbRequest(tx.objectStore(PROTOCOL_DIRECTORY_META_STORE).get(PROTOCOL_DIRECTORY_META_KEY) as IDBRequest<DirectoryMetaRow | undefined>),
          idbRequest(tx.objectStore(PROTOCOL_DIRECTORY_APPS_STORE).getAll() as IDBRequest<DirectoryAppRow[]>),
          idbRequest(tx.objectStore(PROTOCOL_DIRECTORY_SOURCES_STORE).getAll() as IDBRequest<DirectorySourceRow[]>),
          idbRequest(tx.objectStore(PROTOCOL_DIRECTORY_DELETED_STORE).getAll() as IDBRequest<DirectoryKeyRow[]>),
          idbRequest(tx.objectStore(PROTOCOL_DIRECTORY_FAVORITES_STORE).getAll() as IDBRequest<DirectoryKeyRow[]>),
        ]);
        return { meta, appRows, sourceRows, deletedRows, favoriteRows };
      });
      if (!meta) return null;
      if (!Number.isSafeInteger(meta.revision) || meta.revision < 1) throw new Error("Invalid directory revision");
      const favorites = favoriteRows.map(row => row.appPublicKeyHex);
      const favoriteSet = new Set(favorites);
      const apps: AppDirectoryDocument["apps"] = {};
      for (const row of appRows) {
        apps[row.appPublicKeyHex] = { ...structuredClone(row.entry), favorite: favoriteSet.has(row.appPublicKeyHex) };
      }
      const sources: AppDirectoryDocument["sources"] = {};
      for (const row of sourceRows) {
        (sources[row.appPublicKeyHex] ??= {})[row.sourceId] = {
          sourceId: row.sourceId,
          publication: structuredClone(row.publication),
          sequence: row.sequence,
        };
      }
      return {
        revision: meta.revision,
        document: {
          version: 1,
          apps,
          sources,
          favorites,
          deletedKeys: deletedRows.map(row => row.appPublicKeyHex),
          sequence: meta.sequence ?? 0,
        },
      };
    },
    async write(doc, { ifRevision, forgetKey }) {
      return connection.run(
        [...directoryStores, PROTOCOL_APPLICATIONS_STORE, PROTOCOL_PERMISSION_METHODS_STORE],
        "readwrite",
        async tx => {
          const metaStore = tx.objectStore(PROTOCOL_DIRECTORY_META_STORE);
          const appsStore = tx.objectStore(PROTOCOL_DIRECTORY_APPS_STORE);
          const sourcesStore = tx.objectStore(PROTOCOL_DIRECTORY_SOURCES_STORE);
          const deletedStore = tx.objectStore(PROTOCOL_DIRECTORY_DELETED_STORE);
          const favoritesStore = tx.objectStore(PROTOCOL_DIRECTORY_FAVORITES_STORE);
          const [meta, appRows, sourceRows, deletedRows, favoriteRows] = await Promise.all([
            idbRequest(metaStore.get(PROTOCOL_DIRECTORY_META_KEY) as IDBRequest<DirectoryMetaRow | undefined>),
            idbRequest(appsStore.getAll() as IDBRequest<DirectoryAppRow[]>),
            idbRequest(sourcesStore.getAll() as IDBRequest<DirectorySourceRow[]>),
            idbRequest(deletedStore.getAll() as IDBRequest<DirectoryKeyRow[]>),
            idbRequest(favoritesStore.getAll() as IDBRequest<DirectoryKeyRow[]>),
          ]);
          if ((meta?.revision ?? undefined) !== ifRevision) throw conflict();
          if (forgetKey && (!doc.deletedKeys.includes(forgetKey) || doc.apps[forgetKey])) throw new Error("Invalid application deletion");
          const revision = (meta?.revision ?? 0) + 1;
          const writes: Promise<unknown>[] = [];

          const favoriteSet = new Set(doc.favorites);
          const currentApps = new Map(appRows.map(row => [row.appPublicKeyHex, row] as const));
          for (const [key, app] of Object.entries(doc.apps)) {
            const entry = { ...structuredClone(app), favorite: favoriteSet.has(key) };
            const existing = currentApps.get(key);
            if (!existing || stable(existing.entry) !== stable(entry)) {
              writes.push(idbRequest(appsStore.put({ appPublicKeyHex: key, entry }) as IDBRequest<IDBValidKey>));
            }
          }
          for (const row of appRows) {
            if (!(row.appPublicKeyHex in doc.apps)) writes.push(idbRequest(appsStore.delete(row.appPublicKeyHex) as IDBRequest<undefined>));
          }

          const sourceKey = (app: string, sourceId: string) => `${app}\u0000${sourceId}`;
          const currentSources = new Map(sourceRows.map(row => [sourceKey(row.appPublicKeyHex, row.sourceId), row] as const));
          const nextSourceKeys = new Set<string>();
          for (const [appKey, perSource] of Object.entries(doc.sources)) {
            for (const [sourceId, accepted] of Object.entries(perSource ?? {})) {
              const key = sourceKey(appKey, sourceId);
              nextSourceKeys.add(key);
              const existing = currentSources.get(key);
              const value = { publication: accepted.publication, sequence: accepted.sequence };
              if (!existing || stable({ publication: existing.publication, sequence: existing.sequence }) !== stable(value)) {
                writes.push(idbRequest(sourcesStore.put({
                  appPublicKeyHex: appKey, sourceId, publication: structuredClone(accepted.publication), sequence: accepted.sequence,
                }) as IDBRequest<IDBValidKey>));
              }
            }
          }
          for (const row of sourceRows) {
            if (!nextSourceKeys.has(sourceKey(row.appPublicKeyHex, row.sourceId))) {
              writes.push(idbRequest(sourcesStore.delete([row.appPublicKeyHex, row.sourceId]) as IDBRequest<undefined>));
            }
          }

          const currentDeleted = new Set(deletedRows.map(row => row.appPublicKeyHex));
          for (const key of doc.deletedKeys) {
            if (!currentDeleted.has(key)) writes.push(idbRequest(deletedStore.put({ appPublicKeyHex: key }) as IDBRequest<IDBValidKey>));
          }
          for (const key of currentDeleted) {
            if (!doc.deletedKeys.includes(key)) writes.push(idbRequest(deletedStore.delete(key) as IDBRequest<undefined>));
          }

          const currentFavorites = new Set(favoriteRows.map(row => row.appPublicKeyHex));
          for (const key of favoriteSet) {
            if (!currentFavorites.has(key)) writes.push(idbRequest(favoritesStore.put({ appPublicKeyHex: key }) as IDBRequest<IDBValidKey>));
          }
          for (const key of currentFavorites) {
            if (!favoriteSet.has(key)) writes.push(idbRequest(favoritesStore.delete(key) as IDBRequest<undefined>));
          }

          writes.push(idbRequest(metaStore.put({ key: PROTOCOL_DIRECTORY_META_KEY, revision, sequence: doc.sequence }) as IDBRequest<IDBValidKey>));

          if (forgetKey) {
            writes.push(idbRequest(tx.objectStore(PROTOCOL_APPLICATIONS_STORE).delete(forgetKey) as IDBRequest<undefined>));
            const permissionKeys = await idbRequest(tx.objectStore(PROTOCOL_PERMISSION_METHODS_STORE).getAllKeys(prefixRange([forgetKey])) as unknown as IDBRequest<IDBValidKey[]>);
            const permissions = tx.objectStore(PROTOCOL_PERMISSION_METHODS_STORE);
            for (const key of permissionKeys) writes.push(idbRequest(permissions.delete(key) as IDBRequest<undefined>));
          }

          await Promise.all(writes);
          return revision;
        },
      );
    },
  };

  return { repository, appDirectory };
}

export function openConnectStorageRepository(connection: PluginDatabaseConnection, settings?: SettingsService): ConnectStorageRepository {
  return openConnectApplicationRepository(connection, settings).repository;
}

/**
 * 第三方域名服务目录（细则 §三 protocol 行 + §47）：自定义服务按成员分行存于本插件
 * 数据库；内置 BSV8 服务不落盘，仍由查询路径按当前网络合成，校验时由
 * validateDomainDirectory 预置内置后缀与 ID，删除内置服务是无操作。
 */
export function openDomainDirectory(connection: PluginDatabaseConnection): DomainDirectory {
  async function listRows(): Promise<DomainService[]> {
    const rows = await connection.run([PROTOCOL_DOMAIN_SERVICES_STORE], "readonly", tx =>
      idbRequest(tx.objectStore(PROTOCOL_DOMAIN_SERVICES_STORE).getAll() as IDBRequest<DomainService[]>));
    return rows.map(row => structuredClone(row));
  }
  return {
    list: () => listRows(),
    async save(service, editing) {
      await connection.run([PROTOCOL_DOMAIN_SERVICES_STORE], "readwrite", async tx => {
        const store = tx.objectStore(PROTOCOL_DOMAIN_SERVICES_STORE);
        const rows = await idbRequest(store.getAll() as IDBRequest<DomainService[]>);
        if (rows.some(item => item.id === service.id) !== editing) {
          throw new DomainSettingsError("域名服务设置已变更，请刷新后重试");
        }
        const next = rows.filter(item => item.id !== service.id);
        next.push(structuredClone(service));
        validateDomainDirectory(next);
        await idbRequest(store.put(structuredClone(service)) as IDBRequest<IDBValidKey>);
      });
    },
    async remove(id) {
      await connection.run([PROTOCOL_DOMAIN_SERVICES_STORE], "readwrite", async tx => {
        await idbRequest(tx.objectStore(PROTOCOL_DOMAIN_SERVICES_STORE).delete(id) as IDBRequest<undefined>);
      });
    },
  };
}
