import {
  DEFAULT_MARKET_SOURCE_ID,
  getMarketDefaults,
  MANUAL_SOURCE_ID,
  type AppSourceChange,
  type AppSourceChangeResult,
  type AppSourceEntry,
  type BsvNetwork,
  type PluginDatabaseConnection,
} from "@keymaster/contracts";
import { idbRequest } from "@keymaster/runtime/storage";
import type { MarketConfig, MarketJournal, MarketPendingItem, MarketRepository, MarketStateDocument, MarketSyncRecord } from "./marketTypes.js";
import {
  MARKET_APPLIED_STORE,
  MARKET_INFLIGHT_CHANGES_STORE,
  MARKET_INFLIGHT_KEY,
  MARKET_INFLIGHT_STORE,
  MARKET_MARKETS_STORE,
  MARKET_META_STORE,
  MARKET_PENDING_STORE,
  MARKET_REVISION_KEY,
  MARKET_SYNC_STORE,
} from "./database.js";

interface MarketRow {
  marketId: string;
  name: string;
  directoryUrl: string;
  builtIn: boolean;
  createdAtMs: number;
  ord: number;
}
interface AppliedRow {
  marketId: string;
  appPublicKeyHex: string;
  publication: AppSourceEntry;
}
type PendingRow = MarketPendingItem & { verifiedPubkeyHex?: string };
interface SyncRow {
  marketId: string;
  lastSuccessAt: number | null;
  lastError: string | null;
  lastRejected: MarketSyncRecord["lastRejected"];
}
interface InflightRow {
  key: string;
  marketId: string;
  pendingId?: string;
  revision?: number;
}
interface InflightChangeRow {
  seq: number;
  kind: "submit" | "invalidate";
  sourceId: string;
  appPublicKeyHex: string;
  appVersion?: string;
  publication?: AppSourceEntry;
}
interface MetaRow {
  key: string;
  value: number;
}

const ALL_STORES = [
  MARKET_MARKETS_STORE,
  MARKET_APPLIED_STORE,
  MARKET_PENDING_STORE,
  MARKET_SYNC_STORE,
  MARKET_INFLIGHT_STORE,
  MARKET_INFLIGHT_CHANGES_STORE,
  MARKET_META_STORE,
] as const;

function conflict(): Error {
  return Object.assign(new Error("Market document revision conflict"), { code: "storage_conflict" });
}

function clean<T extends object>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) if (v !== undefined) out[key] = v;
  return out as T;
}

function builtinMarkets(network: BsvNetwork): MarketConfig[] {
  return getMarketDefaults(network).defaultMarkets.map(m => ({ id: m.id, name: m.name, directoryUrl: m.directoryUrl, builtIn: m.builtIn }));
}

function pendingRow(item: MarketPendingItem): PendingRow {
  return clean({
    pendingId: item.pendingId,
    revision: item.revision,
    kind: item.kind,
    url: item.url,
    validation: item.validation,
    validationError: item.validationError,
    verifiedPublication: item.verifiedPublication ? structuredClone(item.verifiedPublication) : undefined,
    verifiedPubkeyHex: item.verifiedPublication?.appPublicKeyHex,
    verifiedAt: item.verifiedAt,
    syncStatus: item.syncStatus,
    syncError: item.syncError,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  }) as PendingRow;
}

function pendingItem(row: PendingRow): MarketPendingItem {
  const { verifiedPubkeyHex: _drop, ...item } = structuredClone(row);
  void _drop;
  return clean(item) as MarketPendingItem;
}

function syncRow(marketId: string, record: MarketSyncRecord): SyncRow {
  return {
    marketId,
    lastSuccessAt: record.lastSuccessAt ?? null,
    lastError: record.lastError ?? null,
    lastRejected: structuredClone(record.lastRejected ?? []),
  };
}

function syncRecord(row: SyncRow | undefined): MarketSyncRecord {
  return {
    lastSuccessAt: row?.lastSuccessAt ?? null,
    lastError: row?.lastError ?? null,
    lastRejected: structuredClone(row?.lastRejected ?? []),
  };
}

/**
 * Market 自有数据库仓储（细则 §三 apps 行）：全部写操作按业务动作定位
 * 目标行（市场/应用/待验证项/同步行/在途批次），单事务内先核对 meta
 * revision 再写受影响行并推进 revision。read 只在首次装配时整份装配；
 * 运行期单项修改不读取无关市场、应用或同步记录。连接由装配统一调度。
 */
export function openMarketRepository(connection: PluginDatabaseConnection, network: () => BsvNetwork): MarketRepository {
  let writeTail: Promise<void> = Promise.resolve();
  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const run = writeTail.then(operation as () => Promise<T>);
    writeTail = run.then(() => undefined, () => undefined);
    return run;
  };

  async function checkedRevision(tx: IDBTransaction, ifRevision: number | undefined): Promise<number> {
    const meta = await idbRequest(tx.objectStore(MARKET_META_STORE).get(MARKET_REVISION_KEY) as IDBRequest<MetaRow | undefined>);
    const current = meta?.value ?? 0;
    if (ifRevision !== undefined && ifRevision !== current) throw conflict();
    return current;
  }

  async function bumpRevision(tx: IDBTransaction, current: number): Promise<number> {
    const revision = current + 1;
    await idbRequest(tx.objectStore(MARKET_META_STORE).put({ key: MARKET_REVISION_KEY, value: revision }) as IDBRequest<IDBValidKey>);
    return revision;
  }

  async function clearJournal(tx: IDBTransaction): Promise<void> {
    await idbRequest(tx.objectStore(MARKET_INFLIGHT_STORE).delete(MARKET_INFLIGHT_KEY) as IDBRequest<undefined>);
    await idbRequest(tx.objectStore(MARKET_INFLIGHT_CHANGES_STORE).clear() as IDBRequest<undefined>);
  }

  async function read(): Promise<{ document: MarketStateDocument; revision: number } | null> {
    const loaded = await connection.run(ALL_STORES, "readonly", async tx => {
      const [meta, marketRows, appliedRows, pendingRows, syncRows, inflight, changeRows] = await Promise.all([
        idbRequest(tx.objectStore(MARKET_META_STORE).get(MARKET_REVISION_KEY) as IDBRequest<MetaRow | undefined>),
        idbRequest(tx.objectStore(MARKET_MARKETS_STORE).getAll() as IDBRequest<MarketRow[]>),
        idbRequest(tx.objectStore(MARKET_APPLIED_STORE).getAll() as IDBRequest<AppliedRow[]>),
        idbRequest(tx.objectStore(MARKET_PENDING_STORE).getAll() as IDBRequest<PendingRow[]>),
        idbRequest(tx.objectStore(MARKET_SYNC_STORE).getAll() as IDBRequest<SyncRow[]>),
        idbRequest(tx.objectStore(MARKET_INFLIGHT_STORE).get(MARKET_INFLIGHT_KEY) as IDBRequest<InflightRow | undefined>),
        idbRequest(tx.objectStore(MARKET_INFLIGHT_CHANGES_STORE).getAll() as IDBRequest<InflightChangeRow[]>),
      ]);
      return { meta, marketRows, appliedRows, pendingRows, syncRows, inflight, changeRows };
    });
    const { meta, marketRows, appliedRows, pendingRows, syncRows, inflight, changeRows } = loaded;
    if (!meta || !Number.isSafeInteger(meta.value) || meta.value < 1) return null;
    const custom = [...marketRows]
      .sort((a, b) => a.ord - b.ord || (a.marketId < b.marketId ? -1 : a.marketId > b.marketId ? 1 : 0))
      .map(row => ({ id: row.marketId, name: row.name, directoryUrl: row.directoryUrl, builtIn: false }));
    const applied: MarketStateDocument["applied"] = {};
    for (const row of appliedRows) {
      (applied[row.marketId] ??= {})[row.appPublicKeyHex] = structuredClone(row.publication);
    }
    const pending: MarketStateDocument["pending"] = {};
    for (const row of pendingRows) pending[row.pendingId] = pendingItem(row);
    const sync: MarketStateDocument["sync"] = {};
    for (const row of syncRows) sync[row.marketId] = syncRecord(row);
    const journal: MarketStateDocument["journal"] = inflight
      ? {
          marketId: inflight.marketId,
          ...(inflight.pendingId !== undefined ? { pendingId: inflight.pendingId } : {}),
          ...(inflight.revision !== undefined ? { revision: inflight.revision } : {}),
          changes: [...changeRows]
            .sort((a, b) => a.seq - b.seq)
            .map(row => clean({
              kind: row.kind,
              sourceId: row.sourceId,
              appPublicKeyHex: row.appPublicKeyHex,
              appVersion: row.appVersion,
              publication: row.publication ? structuredClone(row.publication) : undefined,
            })),
        } as MarketStateDocument["journal"]
      : null;
    return {
      document: {
        version: 1,
        markets: [...builtinMarkets(network()), ...custom],
        applied,
        pending,
        sync,
        journal,
      },
      revision: meta.value,
    };
  }

  function putPending(item: MarketPendingItem, ifRevision?: number): Promise<number> {
    return enqueue(() => connection.run([MARKET_PENDING_STORE, MARKET_META_STORE], "readwrite", async tx => {
      const current = await checkedRevision(tx, ifRevision);
      await idbRequest(tx.objectStore(MARKET_PENDING_STORE).put(pendingRow(item)) as IDBRequest<IDBValidKey>);
      return bumpRevision(tx, current);
    }));
  }

  function deletePending(pendingId: string, ifRevision?: number): Promise<number> {
    return enqueue(() => connection.run([MARKET_PENDING_STORE, MARKET_META_STORE], "readwrite", async tx => {
      const current = await checkedRevision(tx, ifRevision);
      await idbRequest(tx.objectStore(MARKET_PENDING_STORE).delete(pendingId) as IDBRequest<undefined>);
      return bumpRevision(tx, current);
    }));
  }

  function putSync(marketId: string, record: MarketSyncRecord, ifRevision?: number): Promise<number> {
    return enqueue(() => connection.run([MARKET_SYNC_STORE, MARKET_META_STORE], "readwrite", async tx => {
      const current = await checkedRevision(tx, ifRevision);
      await idbRequest(tx.objectStore(MARKET_SYNC_STORE).put(syncRow(marketId, record)) as IDBRequest<IDBValidKey>);
      return bumpRevision(tx, current);
    }));
  }

  function addMarket(market: MarketConfig, ifRevision?: number): Promise<number> {
    return enqueue(() => connection.run(
      [MARKET_MARKETS_STORE, MARKET_SYNC_STORE, MARKET_META_STORE],
      "readwrite",
      async tx => {
        const current = await checkedRevision(tx, ifRevision);
        const markets = tx.objectStore(MARKET_MARKETS_STORE);
        const ord = await idbRequest(markets.count() as IDBRequest<number>);
        await idbRequest(markets.put({
          marketId: market.id,
          name: market.name,
          directoryUrl: market.directoryUrl,
          builtIn: false,
          createdAtMs: Date.now(),
          ord,
        } satisfies MarketRow) as IDBRequest<IDBValidKey>);
        await idbRequest(tx.objectStore(MARKET_SYNC_STORE).put({
          marketId: market.id, lastSuccessAt: null, lastError: null, lastRejected: [],
        } satisfies SyncRow) as IDBRequest<IDBValidKey>);
        return bumpRevision(tx, current);
      },
    ));
  }

  function deleteMarket(marketId: string, ifRevision?: number): Promise<number> {
    return enqueue(() => connection.run(
      [MARKET_MARKETS_STORE, MARKET_APPLIED_STORE, MARKET_SYNC_STORE, MARKET_INFLIGHT_STORE, MARKET_INFLIGHT_CHANGES_STORE, MARKET_META_STORE],
      "readwrite",
      async tx => {
        const current = await checkedRevision(tx, ifRevision);
        await idbRequest(tx.objectStore(MARKET_MARKETS_STORE).delete(marketId) as IDBRequest<undefined>);
        await idbRequest(tx.objectStore(MARKET_SYNC_STORE).delete(marketId) as IDBRequest<undefined>);
        const applied = tx.objectStore(MARKET_APPLIED_STORE);
        const keys = await idbRequest(
          applied.getAllKeys(IDBKeyRange.bound([marketId, ""], [marketId, "\uffff"])) as IDBRequest<IDBValidKey[]>);
        for (const key of keys) await idbRequest(applied.delete(key) as IDBRequest<undefined>);
        const header = await idbRequest(
          tx.objectStore(MARKET_INFLIGHT_STORE).get(MARKET_INFLIGHT_KEY) as IDBRequest<InflightRow | undefined>);
        if (header?.marketId === marketId) await clearJournal(tx);
        return bumpRevision(tx, current);
      },
    ));
  }

  function setJournal(journal: MarketJournal | null, ifRevision?: number): Promise<number> {
    return enqueue(() => connection.run(
      [MARKET_INFLIGHT_STORE, MARKET_INFLIGHT_CHANGES_STORE, MARKET_META_STORE],
      "readwrite",
      async tx => {
        const current = await checkedRevision(tx, ifRevision);
        await clearJournal(tx);
        if (journal) {
          await idbRequest(tx.objectStore(MARKET_INFLIGHT_STORE).put(clean({
            key: MARKET_INFLIGHT_KEY,
            marketId: journal.marketId,
            pendingId: journal.pendingId,
            revision: journal.revision,
          }) as InflightRow) as IDBRequest<IDBValidKey>);
          const changes = tx.objectStore(MARKET_INFLIGHT_CHANGES_STORE);
          for (const change of journal.changes) {
            await idbRequest(changes.add(clean({
              kind: change.kind,
              sourceId: change.sourceId,
              appPublicKeyHex: change.appPublicKeyHex,
              appVersion: change.kind === "submit" ? change.appVersion : undefined,
              publication: change.kind === "submit" ? structuredClone(change.publication) : undefined,
            })) as IDBRequest<IDBValidKey>);
          }
        }
        return bumpRevision(tx, current);
      },
    ));
  }

  /**
   * 市场批次记账（单事务）：按结果更新本市场已应用行（范围读写）、同步行与
   * 在途头清除。successAt/error 为 undefined 表示保留现有时间戳/错误。
   */
  function applySyncOutcome(input: {
    marketId: string;
    changes: readonly AppSourceChange[];
    results: readonly AppSourceChangeResult[];
    successAt?: number | null;
    error?: string | null;
  }, ifRevision?: number): Promise<number> {
    return enqueue(() => connection.run(
      [MARKET_APPLIED_STORE, MARKET_SYNC_STORE, MARKET_INFLIGHT_STORE, MARKET_INFLIGHT_CHANGES_STORE, MARKET_META_STORE],
      "readwrite",
      async tx => {
        const current = await checkedRevision(tx, ifRevision);
        const applied = tx.objectStore(MARKET_APPLIED_STORE);
        const rejected: MarketSyncRecord["lastRejected"] = [];
        for (const [index, change] of input.changes.entries()) {
          const result = input.results[index];
          if (!result) continue;
          if (result.status === "applied" || result.status === "unchanged") {
            if (change.kind === "submit") {
              await idbRequest(applied.put({
                marketId: input.marketId,
                appPublicKeyHex: change.appPublicKeyHex,
                publication: structuredClone(change.publication as AppSourceEntry),
              } satisfies AppliedRow) as IDBRequest<IDBValidKey>);
            } else {
              await idbRequest(applied.delete([input.marketId, change.appPublicKeyHex]) as IDBRequest<undefined>);
            }
          } else {
            rejected.push({ sourceId: result.sourceId, appPublicKeyHex: result.appPublicKeyHex, status: result.status, ...(result.reason ? { reason: result.reason } : {}) });
          }
        }
        const syncStore = tx.objectStore(MARKET_SYNC_STORE);
        const existingSync = syncRecord(
          await idbRequest(syncStore.get(input.marketId) as IDBRequest<SyncRow | undefined>));
        const nextSync: MarketSyncRecord = {
          lastSuccessAt: input.successAt !== undefined ? input.successAt : existingSync.lastSuccessAt,
          lastError: input.error !== undefined ? input.error : existingSync.lastError,
          lastRejected: rejected,
        };
        await idbRequest(syncStore.put(syncRow(input.marketId, nextSync)) as IDBRequest<IDBValidKey>);
        const header = await idbRequest(
          tx.objectStore(MARKET_INFLIGHT_STORE).get(MARKET_INFLIGHT_KEY) as IDBRequest<InflightRow | undefined>);
        if (header?.marketId === input.marketId) await clearJournal(tx);
        return bumpRevision(tx, current);
      },
    ));
  }

  /**
   * 手工批次记账（单事务）：更新目标待验证项，按结果归并同公钥旧验证项，
   * 清除在途批次。头行与期望不一致时不写入并返回当前 revision。
   */
  function settleManual(input: { pendingId: string; result: AppSourceChangeResult }, ifRevision?: number): Promise<number> {
    return enqueue(() => connection.run(
      [MARKET_PENDING_STORE, MARKET_INFLIGHT_STORE, MARKET_INFLIGHT_CHANGES_STORE, MARKET_META_STORE],
      "readwrite",
      async tx => {
        const current = await checkedRevision(tx, ifRevision);
        const header = await idbRequest(
          tx.objectStore(MARKET_INFLIGHT_STORE).get(MARKET_INFLIGHT_KEY) as IDBRequest<InflightRow | undefined>);
        if (!header || header.marketId !== MANUAL_SOURCE_ID || header.pendingId !== input.pendingId) return current;
        const pending = tx.objectStore(MARKET_PENDING_STORE);
        const row = await idbRequest(pending.get(input.pendingId) as IDBRequest<PendingRow | undefined>);
        if (!row) return current;
        const item = pendingItem(row);
        item.updatedAt = Date.now();
        if (input.result.status === "applied" || input.result.status === "unchanged") {
          item.syncStatus = "synced";
          delete item.syncError;
          const pubkey = item.verifiedPublication!.appPublicKeyHex;
          const peers = await idbRequest(
            pending.index("byVerifiedPubkey").getAll(pubkey) as IDBRequest<PendingRow[]>);
          for (const peer of peers) {
            if (peer.pendingId !== input.pendingId && peer.validation === "verified") {
              await idbRequest(pending.delete(peer.pendingId) as IDBRequest<undefined>);
            }
          }
        } else if (input.result.status === "lower-version-rejected") {
          item.syncStatus = "lower-version";
          item.syncError = "已验证，版本较低，未更新目录";
        } else {
          item.syncStatus = "sync-failed";
          item.syncError = input.result.reason ?? "同步失败";
        }
        await idbRequest(pending.put(pendingRow(item)) as IDBRequest<IDBValidKey>);
        await clearJournal(tx);
        return bumpRevision(tx, current);
      },
    ));
  }

  return { read, putPending, deletePending, putSync, addMarket, deleteMarket, setJournal, applySyncOutcome, settleManual };
}
