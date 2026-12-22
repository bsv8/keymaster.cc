// P2PKH 状态仓储门面（数据库真值版）。
//
// 真值边界：
//   - 历史元数据、本地提交、协议提交、claim、同步状态、资源 = 本插件数据库；
//   - UTXO = 只存在于 Coordinator Worker 内存快照（本仓储不保存、不派生）；
//   - 内存 bundle 只缓存资源与同步状态的热读投影（可由数据库重新装载），
//     历史/本地/claim/协议一律走数据库事务，不在内存里重建第二份真值。
//
// 资金责任写入（已签付款、普通转账签名后落盘、协议证据、claim 状态迁移）
// 由各异步调用方 await 到事务 complete 后才广播；本门面不关闭连接。

import type { SqliteDomainClient } from "@keymaster/contracts";
import type {
  P2pkhHistoryRecord,
  P2pkhKeyResource,
  P2pkhLocalInputClaim,
  P2pkhLocalTransaction,
  P2pkhProtocolSubmission,
  P2pkhTransactionSyncState,
} from "../p2pkhContracts.js";
import { makeResourceId } from "../p2pkhContracts.js";
import {
  createP2pkhDatabaseRepository,
  type CursorPage,
  type P2pkhDatabaseRepository,
  type P2pkhHistoryEntryV1,
  type P2pkhHistoryPageRow,
} from "./p2pkhDatabaseRepository.js";

export type { CursorPage, P2pkhHistoryEntryV1 };

const openHandles = new Set<P2pkhStateRepositoryBundle>();
/**
 * 同一数据库连接必须共享同一份内存热读投影（资源/同步状态）；
 * 否则 service 与 Coordinator task 各自 open 会得到互不可见的空投影。
 * 数据库行本身是真值，投影缺失时从数据库装载。
 */
const bundlesByConnection = new WeakMap<object, P2pkhStateRepositoryBundle>();

/** 共享内存热读投影；bundle 缓存保证跨实例可见。 */
export interface P2pkhStateMemory {
  resources: Map<string, P2pkhKeyResource>;
  syncStates: Map<string, P2pkhTransactionSyncState>;
}

export interface P2pkhStateRepositoryBundle {
  close(): void;
  readonly connection: SqliteDomainClient;
  readonly database: P2pkhDatabaseRepository;
  /** 共享内存热读投影（资源/同步状态）。 */
  readonly memory: P2pkhStateMemory;
}

export interface P2pkhInputOutpoint {
  txid: string;
  vout: number;
  /** 已验证的输入金额（聪）；协议 claim 必须带上，余额才能立即扣除。 */
  value?: number;
}

function boundedLimit(value: number | undefined): number | undefined {
  if (!Number.isFinite(value) || value === undefined) return undefined;
  return Math.max(1, Math.min(1_000, Math.floor(value)));
}

function claimId(resourceId: string, txid: string, vout: number): string { return `${resourceId}:${txid}:${vout}`; }

export async function openP2pkhStateRepository(connection: SqliteDomainClient): Promise<P2pkhStateRepositoryBundle> {
  const cached = bundlesByConnection.get(connection);
  if (cached) return cached;
  const bundle: P2pkhStateRepositoryBundle = {
    connection,
    database: createP2pkhDatabaseRepository(connection),
    memory: {
      resources: new Map(),
      syncStates: new Map(),
    },
    close: () => {
      // 只释放内存投影；已绑定连接归装配调度，绝不在此关闭。
      if (openHandles.has(bundle)) {
        openHandles.delete(bundle);
        bundlesByConnection.delete(connection);
      }
    },
  };
  openHandles.add(bundle);
  bundlesByConnection.set(connection, bundle);
  return bundle;
}

export function disposeP2pkhStateRepository(): void { for (const bundle of [...openHandles.values()]) bundle.close(); openHandles.clear(); }

function historyRecord(resource: P2pkhKeyResource, entry: P2pkhHistoryPageRow): P2pkhHistoryRecord {
  return {
    id: `${resource.resourceId}:${entry.txid}`,
    resourceId: resource.resourceId,
    publicKeyHex: resource.publicKeyHex,
    network: resource.network,
    address: resource.address,
    txid: entry.txid,
    height: entry.height,
    ...(entry.fee === undefined ? {} : { fee: entry.fee }),
    firstSeenAt: new Date(entry.firstSeenAtMs).toISOString(),
  };
}

export function createP2pkhStateRepository(handle: P2pkhStateRepositoryBundle) {
  const repository = handle.database;
  const { resources, syncStates } = handle.memory;
  let resourcesLoaded: Promise<void> | undefined;
  let syncLoaded: Promise<void> | undefined;

  function ensureResources(): Promise<void> {
    resourcesLoaded ??= repository.listResources().then((rows) => {
      for (const row of rows) resources.set(row.resourceId, row);
    }).catch((error: unknown) => { resourcesLoaded = undefined; throw error; });
    return resourcesLoaded;
  }

  function ensureSyncStates(): Promise<void> {
    syncLoaded ??= repository.listSyncStates().then((rows) => {
      for (const row of rows) syncStates.set(row.resourceId, row);
    }).catch((error: unknown) => { syncLoaded = undefined; throw error; });
    return syncLoaded;
  }

  return {
    close: () => handle.close(),
    replaceLocalTransaction: async (row: P2pkhLocalTransaction) => repository.replaceLocalTransaction(row),
    putAddress: async (row: P2pkhKeyResource) => {
      resources.set(row.resourceId, structuredClone(row));
      resourcesLoaded ??= Promise.resolve();
      // 资源可由身份重新派生，但仍写穿数据库，避免重启/另一 realm 读不到。
      try { await repository.putResource(row); } catch (error) { console.warn("P2PKH resource persistence failed", error); }
    },
    removeResource: async (id: string) => {
      resources.delete(id);
      syncStates.delete(id);
      await repository.removeResourceData(id);
    },
    listAddresses: async () => {
      await ensureResources();
      return [...resources.values()].map((row) => structuredClone(row));
    },
    getResource: async (id: string) => {
      await ensureResources();
      const row = resources.get(id);
      return row ? structuredClone(row) : undefined;
    },

    /** 完整分页成功后在一个事务内差量替换该资源的历史元数据。 */
    async replaceHistory(resource: P2pkhKeyResource, entries: readonly P2pkhHistoryEntryV1[]): Promise<void> {
      await repository.replaceHistory(resource.resourceId, entries);
    },

    reconcileHistoryConfirmed: async (resourceId: string, confirmedTxids: ReadonlySet<string>) =>
      repository.reconcileHistoryConfirmed(resourceId, new Set([...confirmedTxids].map((txid) => txid.toLowerCase()))),

    async listHistoryPage(filter?: { resourceId?: string; network?: P2pkhKeyResource["network"]; txid?: string; cursor?: string; limit?: number }): Promise<CursorPage<P2pkhHistoryRecord>> {
      if (!filter?.resourceId) return { items: [], nextCursor: undefined };
      await ensureResources();
      const resource = resources.get(filter.resourceId);
      if (!resource || (filter.network && resource.network !== filter.network)) return { items: [], nextCursor: undefined };
      const page = await repository.listHistoryPage({
        resourceId: filter.resourceId,
        ...(filter.txid === undefined ? {} : { txid: filter.txid }),
        ...(filter.cursor === undefined ? {} : { cursor: filter.cursor }),
        limit: boundedLimit(filter.limit) ?? 200,
      });
      return {
        items: page.items.map((row) => historyRecord(resource, row)),
        ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      };
    },

    listTransactionSyncStates: async () => {
      await ensureSyncStates();
      return [...syncStates.values()].map((row) => structuredClone(row));
    },
    getTransactionSyncState: async (id: string) => {
      await ensureSyncStates();
      const row = syncStates.get(id);
      return row ? structuredClone(row) : undefined;
    },
    putTransactionSyncState: async (state: P2pkhTransactionSyncState) => {
      const record = { ...structuredClone(state), id: state.resourceId };
      syncStates.set(state.resourceId, record);
      syncLoaded ??= Promise.resolve();
      await repository.putSyncState(record);
    },

    listLocalTransactions: async (resourceId?: string, limit?: number) =>
      repository.listLocalTransactions(resourceId, boundedLimit(limit)),
    getLocalTransaction: async (submissionId: string) => repository.getLocalSubmission(submissionId),
    listLocalTransactionsPage: async (filter?: { resourceId?: string; cursor?: string; limit?: number; txid?: string; submissionId?: string; includeResolved?: boolean }) => {
      if (!filter?.resourceId) return { items: [], nextCursor: undefined };
      return repository.listLocalTransactionsPage({
        resourceId: filter.resourceId,
        ...(filter.cursor === undefined ? {} : { cursor: filter.cursor }),
        limit: boundedLimit(filter.limit) ?? 500,
        ...(filter.txid === undefined ? {} : { txid: filter.txid }),
        ...(filter.submissionId === undefined ? {} : { submissionId: filter.submissionId }),
        includeResolved: filter.includeResolved === true,
      });
    },
    listLocalInputClaimsPage: async (filter?: { resourceId?: string; cursor?: string; limit?: number }) => {
      if (!filter?.resourceId) return { items: [], nextCursor: undefined };
      return repository.listClaimsPage({
        resourceId: filter.resourceId,
        ...(filter.cursor === undefined ? {} : { cursor: filter.cursor }),
        limit: boundedLimit(filter.limit) ?? 500,
      });
    },
    listLocalInputClaims: async (limit?: number) => repository.listClaims({ limit: boundedLimit(limit) }),
    listLocalInputClaimsByResource: async (id: string, limit?: number) =>
      repository.listClaims({ resourceId: id, limit: boundedLimit(limit) }),

    /**
     * 写入本地提交审计记录（签名后、广播前；责任行与原文同一事务提交）。
     *
     * 普通 P2PKH 转账不再传入 claims；并发唯一由 Coordinator 的 UTXO 快照
     * seq 门禁负责。`claims` 仅作为旧数据/协议兼容入口保留，不能作为普通
     * P2PKH 选币或余额计算的依据。`responsibilityKey` 缺省为 submissionId；
     * Connect 付款由调用方传 paymentId，使受保护输入只按付款责任键恢复。
     */
    async prepareLocalSubmission(input: {
      submission: P2pkhLocalTransaction; claims?: readonly P2pkhLocalInputClaim[]; responsibilityKey?: string;
    }): Promise<void> {
      await repository.prepareLocalSubmission(input);
    },

    /** 签名后先落盘的普通转账责任（record 不含原文，原文单独存 raw_txs）。 */
    async persistLocalSubmission(input: {
      submission: P2pkhLocalTransaction; rawHex?: string; responsibilityKey?: string;
    }): Promise<void> {
      await repository.persistLocalSubmission(input.submission, input.rawHex, input.responsibilityKey);
    },

    async finishLocalSubmission(input: { submissionId: string; localState: "local-confirmed" | "isolated"; reason?: string; attempt?: unknown }): Promise<void> {
      await repository.updateLocalSubmission(input);
    },

    async updateLocalSubmission(input: { submissionId: string; localState?: "local-confirmed" | "isolated"; reason?: string; attempt?: unknown }): Promise<void> {
      await repository.updateLocalSubmission(input);
    },

    async abortUnattemptedLocalSubmission(input: { submissionId: string; reason?: string }): Promise<void> {
      await repository.abortUnattemptedLocalSubmission(input);
    },

    putProtocolSubmission: async (row: P2pkhProtocolSubmission, rawHex?: string) => repository.putProtocolSubmission(row, rawHex),
    getProtocolSubmission: async (id: string) => repository.getProtocolSubmission(id),
    listProtocolSubmissions: async () => repository.listProtocolSubmissions(),
    listProtocolSubmissionsByResource: async (id: string) => repository.listProtocolSubmissionsByResource(id),
    removeProtocolSubmission: async (id: string) => repository.removeProtocolSubmission(id),

    async tryClaimInputs(input: {
      submissionId: string; resourceId: string; publicKeyHex: string; network: P2pkhKeyResource["network"];
      inputs: P2pkhInputOutpoint[]; expectedCanonicalTxid?: string; observation?: "unconfirmed" | "confirmed";
    }): Promise<{ claimIds: string[] }> {
      return repository.tryClaimInputs(input);
    },
    releaseLocalInputClaims: async (ids: string[]) => repository.releaseLocalInputClaims(ids),

    clearAll: async (network: "main" | "test") => {
      // 只清理当前网络作用域（内存投影按资源网络过滤后同步清除）；另一网络
      // 数据保留，切回继续可用。整钱包重置由装配删除整库，不走本入口。
      for (const [resourceId, resource] of [...resources]) {
        if (resource.network === network) resources.delete(resourceId);
      }
      for (const [resourceId, state] of [...syncStates]) {
        if (resourceId === makeResourceId(network)) syncStates.delete(resourceId);
      }
      resourcesLoaded = Promise.resolve();
      syncLoaded = Promise.resolve();
      await repository.clearAll(network);
    },
  };
}

export type P2pkhStateRepositoryHandle = ReturnType<typeof createP2pkhStateRepository>;
export function resourceIdFor(network: P2pkhKeyResource["network"]): string { return makeResourceId(network); }
export function localInputClaimIdFor(resourceId: string, txid: string, vout: number): string { return claimId(resourceId, txid, vout); }
