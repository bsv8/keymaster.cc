// 外部 keymaster-bitfs 包的 BitfsStore 端口实现：把其路径式 get/put/delete/list
// 映射到本插件 bitfs 库的同一批表（会话/证据、采购任务、下载计划、资金账本、
// 交易外发、调度快照与暂存内容），与 Worker 侧本地仓储共享真值，不另建文档库。
// 条件写冲突统一以 storage_conflict 分类抛出，保证外部包 CAS 重试循环识别。
import { idbRequest } from "@keymaster/runtime/storage";
import {
  BITFS_DOWNLOAD_DELETIONS_STORE,
  BITFS_DOWNLOAD_INTENTS_STORE,
  BITFS_DOWNLOAD_PLANS_STORE,
  BITFS_EVIDENCE_STORE,
  BITFS_FUNDING_ACCOUNTS_STORE,
  BITFS_FUNDING_POOLS_STORE,
  BITFS_FUNDING_TRANSACTIONS_STORE,
  BITFS_PLAN_BLOCKS_STORE,
  BITFS_PLAN_POOLS_STORE,
  BITFS_PURCHASE_TASKS_STORE,
  BITFS_SCHEDULER_OUTBOX_STORE,
  BITFS_SCHEDULER_TASKS_STORE,
  BITFS_SESSIONS_STORE,
  BITFS_STAGING_BLOCKS_STORE,
  BITFS_STAGING_SEEDS_STORE,
  BITFS_TX_OUTBOX_STORE,
  BITFS_TX_RAW_STORE,
} from "./database.js";
import { dbConflict, resolveConnection, sameJson, type ConnectionProvider } from "../storage/rowStore.js";

export interface BitfsStorePortObject {
  bytes: Uint8Array;
  revision: string;
}

const enc = (value: unknown): Uint8Array => new TextEncoder().encode(`${JSON.stringify(value)}\n`);
const dec = (bytes: Uint8Array): Record<string, unknown> => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record<string, unknown>;

type JsonRecord = Record<string, unknown>;

function unsupported(path: string): never {
  throw new Error(`BitFS store port path is unsupported: ${path}`);
}

export function createBitfsStorePort(connectionProvider: ConnectionProvider) {
  const conn = async () => resolveConnection(connectionProvider);

  // ---- sessions / evidence ----
  const sessionGet = async (id: string): Promise<BitfsStorePortObject | undefined> => {
    const connection = await conn();
    const row = await connection.run([BITFS_SESSIONS_STORE], "readonly", (tx) =>
      idbRequest(tx.objectStore(BITFS_SESSIONS_STORE).get(id) as IDBRequest<{ revision: number; record: JsonRecord } | undefined>));
    if (!row) return undefined;
    return { bytes: enc({ format: "keymaster.bitfs-session", version: 1, ...row.record }), revision: String(row.revision) };
  };
  const sessionPut = async (id: string, bytes: Uint8Array, options?: { ifRevision?: string; ifNoneMatch?: true }): Promise<{ revision: string }> => {
    const value = dec(bytes);
    const { format: _f, version: _v, ...record } = value;
    void _f; void _v;
    const connection = await conn();
    return connection.run([BITFS_SESSIONS_STORE], "readwrite", async (tx) => {
      const store = tx.objectStore(BITFS_SESSIONS_STORE);
      const existing = await idbRequest(store.get(id) as IDBRequest<{ revision: number } | undefined>);
      if (options?.ifNoneMatch === true && existing) throw dbConflict("BitFS session already exists");
      if (options?.ifRevision !== undefined && String(existing?.revision) !== options.ifRevision) throw dbConflict("BitFS session revision changed");
      const revision = typeof record.revision === "number" ? record.revision : (existing?.revision ?? 0) + 1;
      await idbRequest(store.put({
        sessionId: id, role: record.role, phase: record.phase,
        updatedAtMs: typeof record.updatedAt === "string" ? Date.parse(record.updatedAt) : 0,
        seedHashHex: record.seedHashHex, ownerPublicKeyHex: record.ownerPublicKeyHex,
        revision, record,
      }) as IDBRequest<IDBValidKey>);
      return { revision: String(revision) };
    });
  };

  // ---- purchase tasks aggregate ----
  interface TaskRow { taskId: string; seedHashHex: string; state: string; createdAtMs: number; revision: number; seq: number; record: JsonRecord }
  const loadTaskRowsAt = async (tx: IDBTransaction, seed: string): Promise<TaskRow[]> => {
    const rows = await idbRequest(tx.objectStore(BITFS_PURCHASE_TASKS_STORE).index("bySeedState").getAll(IDBKeyRange.bound([seed, "", ""], [seed, "\uffff", "\uffff"])) as IDBRequest<TaskRow[]>);
    rows.sort((a, b) => a.seq - b.seq);
    return rows;
  };
  const taskAggregateRevision = (rows: TaskRow[]): number => rows.reduce((max, row) => Math.max(max, row.revision), 0);
  const purchaseTasksGet = async (seed: string): Promise<BitfsStorePortObject | undefined> => {
    const connection = await conn();
    const rows = await connection.run([BITFS_PURCHASE_TASKS_STORE], "readonly", (tx) => loadTaskRowsAt(tx, seed));
    if (rows.length === 0) return undefined;
    return { bytes: enc({ version: 1, seedHashHex: seed, revision: taskAggregateRevision(rows), tasks: rows.map((row) => row.record) }), revision: String(taskAggregateRevision(rows)) };
  };
  const purchaseTasksPut = async (seed: string, bytes: Uint8Array, options?: { ifRevision?: string; ifNoneMatch?: true }): Promise<{ revision: string }> => {
    const value = dec(bytes);
    const tasks = (value.tasks as JsonRecord[] | undefined) ?? [];
    const connection = await conn();
    return connection.run([BITFS_PURCHASE_TASKS_STORE], "readwrite", async (tx) => {
      const rows = await loadTaskRowsAt(tx, seed);
      if (options?.ifNoneMatch === true && rows.length > 0) throw dbConflict("BitFS purchase tasks already exist");
      if (options?.ifRevision !== undefined && String(taskAggregateRevision(rows)) !== options.ifRevision) throw dbConflict("BitFS purchase tasks revision changed");
      const store = tx.objectStore(BITFS_PURCHASE_TASKS_STORE);
      const before = new Map(rows.map((row) => [row.taskId, row]));
      const afterIds = new Set<string>();
      let maxSeq = rows.length ? Math.max(...rows.map((row) => row.seq)) : -1;
      for (const task of tasks) {
        const taskId = String(task.taskId);
        afterIds.add(taskId);
        const prior = before.get(taskId);
        if (prior && sameJson(prior.record, task)) continue;
        await idbRequest(store.put({
          taskId, seedHashHex: seed, state: String(task.state),
          createdAtMs: typeof task.createdAt === "string" ? Date.parse(task.createdAt) : 0,
          revision: (prior?.revision ?? 0) + 1, seq: prior?.seq ?? ++maxSeq, record: task,
        } satisfies TaskRow) as IDBRequest<IDBValidKey>);
      }
      for (const row of rows) if (!afterIds.has(row.taskId)) await idbRequest(store.delete(row.taskId) as IDBRequest<undefined>);
      const next = taskAggregateRevision([...before.values()].map((row) => ({ ...row, revision: afterIds.has(row.taskId) ? row.revision + 1 : row.revision }) as TaskRow));
      return { revision: String(Math.max(next, ...tasks.map((task) => (before.get(String(task.taskId))?.revision ?? 0) + 1), 0)) };
    });
  };

  // ---- download plan aggregate ----
  interface PlanMetaRow { taskKey: string; revision: number; meta: JsonRecord }
  const loadPlanAt = async (tx: IDBTransaction, taskKey: string): Promise<JsonRecord | undefined> => {
    const metaRow = await idbRequest(tx.objectStore(BITFS_DOWNLOAD_PLANS_STORE).get(taskKey) as IDBRequest<PlanMetaRow | undefined>);
    if (!metaRow) return undefined;
    const range = IDBKeyRange.bound([taskKey, ""], [taskKey, "\uffff"]);
    const [poolRows, blockRows] = await Promise.all([
      idbRequest(tx.objectStore(BITFS_PLAN_POOLS_STORE).getAll(range) as IDBRequest<Array<{ sessionId: string; pool: JsonRecord }>>),
      idbRequest(tx.objectStore(BITFS_PLAN_BLOCKS_STORE).getAll(range) as IDBRequest<Array<{ blockHashHex: string; block: JsonRecord }>>),
    ]);
    poolRows.sort((a, b) => ((a as { ord?: number }).ord ?? 0) - ((b as { ord?: number }).ord ?? 0));
    blockRows.sort((a, b) => ((a as { ord?: number }).ord ?? 0) - ((b as { ord?: number }).ord ?? 0));
    const pools: JsonRecord = {};
    for (const row of poolRows) pools[row.sessionId] = row.pool;
    const blocks: JsonRecord = {};
    for (const row of blockRows) blocks[row.blockHashHex] = row.block;
    const meta = metaRow.meta;
    return {
      format: "keymaster.bitfs-buyer-download-plan", version: 2,
      ownerPublicKeyHex: meta.ownerPublicKeyHex, seedHashHex: meta.seedHashHex,
      fileSizeBytes: meta.fileSizeBytes, recommendedFilename: meta.recommendedFilename,
      ...(meta.seedOwnerSessionId === undefined ? {} : { seedOwnerSessionId: meta.seedOwnerSessionId }),
      seedCompleted: meta.seedCompleted,
      ...(meta.blockHashesHex === undefined ? {} : { blockHashesHex: meta.blockHashesHex }),
      ...(meta.blockedHashes === undefined ? {} : { blockedHashes: meta.blockedHashes }),
      blocks, fileComplete: meta.fileComplete, stopRequested: meta.stopRequested,
      revision: metaRow.revision, priority: meta.priority, pools,
    };
  };
  const planTaskKeyOf = (seed: string, taskId: string | undefined): string => taskId === undefined ? seed : `${seed}/${taskId}`;
  const downloadPlanGet = async (seed: string, taskId: string | undefined): Promise<BitfsStorePortObject | undefined> => {
    const connection = await conn();
    const taskKey = planTaskKeyOf(seed, taskId);
    const plan = await connection.run([BITFS_DOWNLOAD_PLANS_STORE, BITFS_PLAN_POOLS_STORE, BITFS_PLAN_BLOCKS_STORE], "readonly", (tx) => loadPlanAt(tx, taskKey));
    return plan === undefined ? undefined : { bytes: enc(plan), revision: String(plan.revision) };
  };
  const downloadPlanPut = async (seed: string, taskId: string | undefined, bytes: Uint8Array, options?: { ifRevision?: string; ifNoneMatch?: true }): Promise<{ revision: string }> => {
    const value = dec(bytes);
    const { format: _f, version: _v, ...plan } = value;
    void _f; void _v;
    const taskKey = planTaskKeyOf(seed, taskId);
    const connection = await conn();
    return connection.run([BITFS_DOWNLOAD_PLANS_STORE, BITFS_PLAN_POOLS_STORE, BITFS_PLAN_BLOCKS_STORE], "readwrite", async (tx) => {
      const current = await loadPlanAt(tx, taskKey);
      if (options?.ifNoneMatch === true && current) throw dbConflict("BitFS download plan already exists");
      if (options?.ifRevision !== undefined && String(current?.revision) !== options.ifRevision) throw dbConflict("BitFS download plan revision changed");
      const revision = typeof plan.revision === "number" ? plan.revision : Number(current?.revision ?? 0) + 1;
      const { blocks: _b, pools: _p, revision: _r, ...metaSource } = plan;
      void _b; void _p; void _r;
      await idbRequest(tx.objectStore(BITFS_DOWNLOAD_PLANS_STORE).put({ taskKey, revision, meta: metaSource } satisfies PlanMetaRow) as IDBRequest<IDBValidKey>);
      const poolsValue = (plan.pools ?? {}) as JsonRecord;
      const beforePools = (current?.pools ?? {}) as JsonRecord;
      const poolsStore = tx.objectStore(BITFS_PLAN_POOLS_STORE);
      const priorPoolRows = await idbRequest(poolsStore.getAll(IDBKeyRange.bound([taskKey, ""], [taskKey, "\uffff"])) as IDBRequest<Array<{ sessionId: string; ord?: number }>>);
      const priorPoolOrds = new Map(priorPoolRows.map((row) => [row.sessionId, row.ord ?? 0]));
      let maxPoolOrd = priorPoolRows.length ? Math.max(...priorPoolRows.map((row) => row.ord ?? 0)) : -1;
      for (const [sessionId, pool] of Object.entries(poolsValue)) {
        if (!sameJson(beforePools[sessionId], pool)) {
          const ord = priorPoolOrds.get(sessionId) ?? ++maxPoolOrd;
          await idbRequest(poolsStore.put({ taskKey, sessionId, ord, pool }) as IDBRequest<IDBValidKey>);
        }
      }
      for (const sessionId of Object.keys(beforePools)) {
        if (!(sessionId in poolsValue)) await idbRequest(poolsStore.delete([taskKey, sessionId]) as IDBRequest<undefined>);
      }
      const blocksValue = (plan.blocks ?? {}) as JsonRecord;
      const beforeBlocks = (current?.blocks ?? {}) as JsonRecord;
      const blocksStore = tx.objectStore(BITFS_PLAN_BLOCKS_STORE);
      const priorBlockRows = await idbRequest(blocksStore.getAll(IDBKeyRange.bound([taskKey, ""], [taskKey, "\uffff"])) as IDBRequest<Array<{ blockHashHex: string; ord?: number }>>);
      const priorBlockOrds = new Map(priorBlockRows.map((row) => [row.blockHashHex, row.ord ?? 0]));
      let maxBlockOrd = priorBlockRows.length ? Math.max(...priorBlockRows.map((row) => row.ord ?? 0)) : -1;
      for (const [blockHashHex, block] of Object.entries(blocksValue)) {
        if (!sameJson(beforeBlocks[blockHashHex], block)) {
          const ord = priorBlockOrds.get(blockHashHex) ?? ++maxBlockOrd;
          await idbRequest(blocksStore.put({ taskKey, blockHashHex, ord, block }) as IDBRequest<IDBValidKey>);
        }
      }
      for (const blockHashHex of Object.keys(beforeBlocks)) {
        if (!(blockHashHex in blocksValue)) await idbRequest(blocksStore.delete([taskKey, blockHashHex]) as IDBRequest<undefined>);
      }
      return { revision: String(revision) };
    });
  };

  // ---- funding account aggregate ----
  const fundingGet = async (network: string, seed: string): Promise<BitfsStorePortObject | undefined> => {
    const connection = await conn();
    return connection.run([BITFS_FUNDING_ACCOUNTS_STORE, BITFS_FUNDING_POOLS_STORE, BITFS_FUNDING_TRANSACTIONS_STORE], "readonly", async (tx) => {
      const row = await idbRequest(tx.objectStore(BITFS_FUNDING_ACCOUNTS_STORE).get([network, seed]) as IDBRequest<{ revision: number; record: JsonRecord } | undefined>);
      if (!row) return undefined;
      const range = IDBKeyRange.bound([network, seed, ""], [network, seed, "\uffff"]);
      const [pools, txs] = await Promise.all([
        idbRequest(tx.objectStore(BITFS_FUNDING_POOLS_STORE).index("byAccount").getAll(range) as IDBRequest<Array<{ record: JsonRecord }>>),
        idbRequest(tx.objectStore(BITFS_FUNDING_TRANSACTIONS_STORE).index("byAccount").getAll(range) as IDBRequest<Array<{ record: JsonRecord }>>),
      ]);
      pools.sort((a, b) => ((a as { ord?: number }).ord ?? 0) - ((b as { ord?: number }).ord ?? 0));
      txs.sort((a, b) => ((a as { ord?: number }).ord ?? 0) - ((b as { ord?: number }).ord ?? 0));
      const account = { format: "keymaster.bitfs-funding-account", ...row.record, seedHashHex: seed, network, version: 1, revision: row.revision, pools: pools.map((p) => p.record), transactions: txs.map((t) => t.record) };
      return { bytes: enc(account), revision: String(row.revision) };
    });
  };
  const fundingPut = async (network: string, seed: string, bytes: Uint8Array, options?: { ifRevision?: string; ifNoneMatch?: true }): Promise<{ revision: string }> => {
    const value = dec(bytes);
    const { format: _f, pools: poolsValue, transactions: txsValue, revision: _r, ...metaSource } = value;
    void _f; void _r;
    const pools = (poolsValue ?? []) as JsonRecord[];
    const txs = (txsValue ?? []) as JsonRecord[];
    const connection = await conn();
    return connection.run([BITFS_FUNDING_ACCOUNTS_STORE, BITFS_FUNDING_POOLS_STORE, BITFS_FUNDING_TRANSACTIONS_STORE], "readwrite", async (tx) => {
      const existing = await idbRequest(tx.objectStore(BITFS_FUNDING_ACCOUNTS_STORE).get([network, seed]) as IDBRequest<{ revision: number } | undefined>);
      if (options?.ifNoneMatch === true && existing) throw dbConflict("BitFS funding account already exists");
      if (options?.ifRevision !== undefined && String(existing?.revision) !== options.ifRevision) throw dbConflict("BitFS funding account revision changed");
      const revision = typeof value.revision === "number" ? value.revision : (existing?.revision ?? 0) + 1;
      const { utxos, ownerPublicKeyHex, updatedAt } = value;
      await idbRequest(tx.objectStore(BITFS_FUNDING_ACCOUNTS_STORE).put({
        network, seedHashHex: seed, revision,
        record: { ownerPublicKeyHex, updatedAt, utxos },
      }) as IDBRequest<IDBValidKey>);
      void metaSource;
      const range = IDBKeyRange.bound([network, seed, ""], [network, seed, "\uffff"]);
      const [beforePools, beforeTxs] = await Promise.all([
        idbRequest(tx.objectStore(BITFS_FUNDING_POOLS_STORE).index("byAccount").getAll(range) as IDBRequest<Array<{ poolId: string; record: JsonRecord }>>),
        idbRequest(tx.objectStore(BITFS_FUNDING_TRANSACTIONS_STORE).index("byAccount").getAll(range) as IDBRequest<Array<{ txid: string; record: JsonRecord }>>),
      ]);
      const poolsStore = tx.objectStore(BITFS_FUNDING_POOLS_STORE);
      const beforePoolById = new Map(beforePools.map((row) => [row.poolId, row.record]));
      const poolIds = new Set<string>();
      const priorPoolOrds = new Map(beforePools.map((row) => [row.poolId, (row as { ord?: number }).ord ?? 0]));
      let maxPoolOrd = beforePools.length ? Math.max(...beforePools.map((row) => (row as { ord?: number }).ord ?? 0)) : -1;
      for (const pool of pools) {
        const poolId = String(pool.poolId);
        poolIds.add(poolId);
        if (!sameJson(beforePoolById.get(poolId), pool)) {
          const ord = priorPoolOrds.get(poolId) ?? ++maxPoolOrd;
          await idbRequest(poolsStore.put({ poolId, network, seedHashHex: seed, ord, record: pool }) as IDBRequest<IDBValidKey>);
        }
      }
      for (const row of beforePools) if (!poolIds.has(row.poolId)) await idbRequest(poolsStore.delete(row.poolId) as IDBRequest<undefined>);
      const txStore = tx.objectStore(BITFS_FUNDING_TRANSACTIONS_STORE);
      const beforeTxById = new Map(beforeTxs.map((row) => [row.txid, row.record]));
      const txIds = new Set<string>();
      const priorTxOrds = new Map(beforeTxs.map((row) => [row.txid, (row as { ord?: number }).ord ?? 0]));
      let maxTxOrd = beforeTxs.length ? Math.max(...beforeTxs.map((row) => (row as { ord?: number }).ord ?? 0)) : -1;
      for (const tx of txs) {
        const txid = String(tx.txid);
        txIds.add(txid);
        if (!sameJson(beforeTxById.get(txid), tx)) {
          const ord = priorTxOrds.get(txid) ?? ++maxTxOrd;
          await idbRequest(txStore.put({ txid, network, seedHashHex: seed, state: tx.state, ord, record: tx }) as IDBRequest<IDBValidKey>);
        }
      }
      for (const row of beforeTxs) if (!txIds.has(row.txid)) await idbRequest(txStore.delete(row.txid) as IDBRequest<undefined>);
      return { revision: String(revision) };
    });
  };

  // ---- scheduler task aggregate ----
  const schedulerGet = async (taskId: string): Promise<BitfsStorePortObject | undefined> => {
    const connection = await conn();
    return connection.run([BITFS_SCHEDULER_TASKS_STORE, BITFS_SCHEDULER_OUTBOX_STORE], "readonly", async (tx) => {
      const row = await idbRequest(tx.objectStore(BITFS_SCHEDULER_TASKS_STORE).get(taskId) as IDBRequest<{ revision: number; snapshot: JsonRecord } | undefined>);
      if (!row) return undefined;
      const outbox = await idbRequest(tx.objectStore(BITFS_SCHEDULER_OUTBOX_STORE).getAll(IDBKeyRange.bound([taskId, ""], [taskId, "\uffff"])) as IDBRequest<Array<{ ord: number; command: JsonRecord }>>);
      return { bytes: enc({ ...row.snapshot, outbox: outbox.sort((a, b) => a.ord - b.ord).map((entry) => entry.command) }), revision: String(row.revision) };
    });
  };
  const schedulerPut = async (taskId: string, bytes: Uint8Array, options?: { ifRevision?: string; ifNoneMatch?: true }): Promise<{ revision: string }> => {
    const value = dec(bytes);
    const { outbox: outboxValue, ...snapshot } = value;
    const outbox = (outboxValue ?? []) as JsonRecord[];
    const connection = await conn();
    return connection.run([BITFS_SCHEDULER_TASKS_STORE, BITFS_SCHEDULER_OUTBOX_STORE], "readwrite", async (tx) => {
      const existing = await idbRequest(tx.objectStore(BITFS_SCHEDULER_TASKS_STORE).get(taskId) as IDBRequest<{ revision: number } | undefined>);
      if (options?.ifNoneMatch === true && existing) throw dbConflict("BitFS scheduler task already exists");
      if (options?.ifRevision !== undefined && String(existing?.revision) !== options.ifRevision) throw dbConflict("BitFS scheduler task revision changed");
      const revision = typeof value.revision === "number" ? value.revision : (existing?.revision ?? 0) + 1;
      await idbRequest(tx.objectStore(BITFS_SCHEDULER_TASKS_STORE).put({
        taskId, seedHashHex: snapshot.seedHashHex, state: snapshot.state && typeof snapshot.state === "object" ? String((snapshot.state as JsonRecord).intent ?? "") : "",
        ownerPublicKeyHex: snapshot.ownerPublicKeyHex, network: snapshot.network, revision, snapshot,
      }) as IDBRequest<IDBValidKey>);
      const outboxStore = tx.objectStore(BITFS_SCHEDULER_OUTBOX_STORE);
      const before = await idbRequest(outboxStore.getAll(IDBKeyRange.bound([taskId, ""], [taskId, "\uffff"])) as IDBRequest<Array<{ commandId: string; command: JsonRecord }>>);
      const beforeById = new Map(before.map((row) => [row.commandId, row.command]));
      const afterIds = new Set<string>();
      for (let ord = 0; ord < outbox.length; ord += 1) {
        const entry = outbox[ord]!;
        const commandId = String(entry.commandId);
        afterIds.add(commandId);
        if (!sameJson(beforeById.get(commandId), entry)) await idbRequest(outboxStore.put({ taskId, commandId, ord, command: entry }) as IDBRequest<IDBValidKey>);
      }
      for (const row of before) if (!afterIds.has(row.commandId)) await idbRequest(outboxStore.delete([taskId, row.commandId]) as IDBRequest<undefined>);
      return { revision: String(revision) };
    });
  };

  // ---- tx outbox / raw ----
  const txRecordGet = async (txid: string): Promise<BitfsStorePortObject | undefined> => {
    const connection = await conn();
    const row = await connection.run([BITFS_TX_OUTBOX_STORE], "readonly", (tx) =>
      idbRequest(tx.objectStore(BITFS_TX_OUTBOX_STORE).get(txid) as IDBRequest<JsonRecord | undefined>));
    if (!row) return undefined;
    const { updatedAtMs, ...rest } = row;
    return { bytes: enc({ format: "keymaster.bitfs-tx", version: 1, ...rest, updatedAt: new Date(Number(updatedAtMs)).toISOString() }), revision: String(updatedAtMs) };
  };
  const txRecordPut = async (txid: string, bytes: Uint8Array, options?: { ifRevision?: string; ifNoneMatch?: true }): Promise<{ revision: string }> => {
    const value = dec(bytes);
    const { format: _f, version: _v, updatedAt, ...rest } = value;
    void _f; void _v;
    const connection = await conn();
    return connection.run([BITFS_TX_OUTBOX_STORE], "readwrite", async (tx) => {
      const store = tx.objectStore(BITFS_TX_OUTBOX_STORE);
      const existing = await idbRequest(store.get(txid) as IDBRequest<JsonRecord | undefined>);
      if (options?.ifNoneMatch === true && existing) throw dbConflict("BitFS transaction record already exists");
      if (options?.ifRevision !== undefined && String(existing?.updatedAtMs) !== options.ifRevision) throw dbConflict("BitFS transaction record revision changed");
      const updatedAtMs = typeof updatedAt === "string" ? Date.parse(updatedAt) : Date.now();
      await idbRequest(store.put({ ...rest, txid, updatedAtMs }) as IDBRequest<IDBValidKey>);
      return { revision: String(updatedAtMs) };
    });
  };

  const bytesRowGet = async (store: string, key: IDBValidKey): Promise<BitfsStorePortObject | undefined> => {
    const connection = await conn();
    const row = await connection.run([store], "readonly", (tx) =>
      idbRequest(tx.objectStore(store).get(key) as IDBRequest<{ bytes: Uint8Array; rev?: number } | undefined>));
    return row === undefined ? undefined : { bytes: row.bytes.slice(), revision: String(row.rev ?? 1) };
  };
  const bytesRowPut = async (store: string, key: IDBValidKey, fields: JsonRecord, bytes: Uint8Array, options?: { ifRevision?: string; ifNoneMatch?: true }): Promise<{ revision: string }> => {
    const connection = await conn();
    return connection.run([store], "readwrite", async (tx) => {
      const objectStore = tx.objectStore(store);
      const existing = await idbRequest(objectStore.get(key) as IDBRequest<{ rev?: number } | undefined>);
      if (options?.ifNoneMatch === true && existing) throw dbConflict("BitFS bytes row already exists");
      if (options?.ifRevision !== undefined && String(existing?.rev ?? 1) !== options.ifRevision) throw dbConflict("BitFS bytes row revision changed");
      const rev = (existing?.rev ?? 0) + 1;
      await idbRequest(objectStore.put({ ...fields, bytes: bytes.slice(), rev }) as IDBRequest<IDBValidKey>);
      return { revision: String(rev) };
    });
  };

  async function get(path: string): Promise<BitfsStorePortObject | undefined> {
    let m: RegExpExecArray | null;
    if ((m = /^sessions\/([0-9a-z][0-9a-z._-]{0,127})\.json$/u.exec(path))) return sessionGet(m![1]!);
    if ((m = /^evidence\/([^/]+)\/(.+)\.bin$/u.exec(path))) {
      const connection = await conn();
      const row = await connection.run([BITFS_EVIDENCE_STORE], "readonly", (tx) =>
        idbRequest(tx.objectStore(BITFS_EVIDENCE_STORE).get([m![1]!, m![2]!]) as IDBRequest<{ bytes: Uint8Array } | undefined>));
      return row === undefined ? undefined : { bytes: row.bytes.slice(), revision: "1" };
    }
    if ((m = /^purchase-tasks\/([0-9a-f]{64})\.json$/u.exec(path))) return purchaseTasksGet(m![1]!);
    if ((m = /^download-plans\/([0-9a-f]{64})(?:\/([0-9a-z][0-9a-z._-]{0,127}))?\.json$/u.exec(path))) return downloadPlanGet(m![1]!, m![2]);
    if ((m = /^download-intents\/([0-9a-f]{64})\.json$/u.exec(path))) return bytesRowGet(BITFS_DOWNLOAD_INTENTS_STORE, m![1]!);
    if ((m = /^download-deletions\/([0-9a-f]{64})\.json$/u.exec(path))) return bytesRowGet(BITFS_DOWNLOAD_DELETIONS_STORE, m![1]!);
    if ((m = /^funding\/accounts\/(main|test)\/([0-9a-f]{64})\.json$/u.exec(path))) return fundingGet(m![1]!, m![2]!);
    if ((m = /^scheduler\/tasks\/([0-9a-z][0-9a-z._-]{0,127})\.json$/u.exec(path))) return schedulerGet(m![1]!);
    if ((m = /^transactions\/([0-9a-f]{64})\.json$/u.exec(path))) return txRecordGet(m![1]!);
    if ((m = /^transactions\/([0-9a-f]{64})\.bin$/u.exec(path))) return bytesRowGet(BITFS_TX_RAW_STORE, m![1]!);
    if ((m = /^bitfs-staging\/by-seed\/([0-9a-f]{64})\/seed\.bin$/u.exec(path))) return bytesRowGet(BITFS_STAGING_SEEDS_STORE, m![1]!);
    if ((m = /^bitfs-staging\/by-seed\/([0-9a-f]{64})\/blocks\/([0-9a-f]{64})\.bin$/u.exec(path))) return bytesRowGet(BITFS_STAGING_BLOCKS_STORE, [m![1]!, m![2]!]);
    return unsupported(path);
  }

  async function put(path: string, bytes: Uint8Array, options?: { ifRevision?: string; ifNoneMatch?: true }): Promise<{ revision: string }> {
    let m: RegExpExecArray | null;
    if ((m = /^sessions\/([0-9a-z][0-9a-z._-]{0,127})\.json$/u.exec(path))) return sessionPut(m![1]!, bytes, options);
    if ((m = /^evidence\/([^/]+)\/(.+)\.bin$/u.exec(path))) {
      const connection = await conn();
      return connection.run([BITFS_EVIDENCE_STORE], "readwrite", async (tx) => {
        const store = tx.objectStore(BITFS_EVIDENCE_STORE);
        const existing = await idbRequest(store.get([m![1]!, m![2]!]) as IDBRequest<unknown>);
        if (options?.ifNoneMatch === true && existing !== undefined) throw dbConflict("BitFS evidence already exists");
        await idbRequest(store.put({ sessionId: m![1]!, name: m![2]!, bytes: bytes.slice() }) as IDBRequest<IDBValidKey>);
        return { revision: "1" };
      });
    }
    if ((m = /^purchase-tasks\/([0-9a-f]{64})\.json$/u.exec(path))) return purchaseTasksPut(m![1]!, bytes, options);
    if ((m = /^download-plans\/([0-9a-f]{64})(?:\/([0-9a-z][0-9a-z._-]{0,127}))?\.json$/u.exec(path))) return downloadPlanPut(m![1]!, m![2], bytes, options);
    if ((m = /^download-intents\/([0-9a-f]{64})\.json$/u.exec(path))) return bytesRowPut(BITFS_DOWNLOAD_INTENTS_STORE, m![1]!, { seedHashHex: m![1]! }, bytes, options);
    if ((m = /^download-deletions\/([0-9a-f]{64})\.json$/u.exec(path))) return bytesRowPut(BITFS_DOWNLOAD_DELETIONS_STORE, m![1]!, { seedHashHex: m![1]! }, bytes, options);
    if ((m = /^funding\/accounts\/(main|test)\/([0-9a-f]{64})\.json$/u.exec(path))) return fundingPut(m![1]!, m![2]!, bytes, options);
    if ((m = /^scheduler\/tasks\/([0-9a-z][0-9a-z._-]{0,127})\.json$/u.exec(path))) return schedulerPut(m![1]!, bytes, options);
    if ((m = /^transactions\/([0-9a-f]{64})\.json$/u.exec(path))) return txRecordPut(m![1]!, bytes, options);
    if ((m = /^transactions\/([0-9a-f]{64})\.bin$/u.exec(path))) return bytesRowPut(BITFS_TX_RAW_STORE, m![1]!, { txid: m![1]! }, bytes, options);
    if ((m = /^bitfs-staging\/by-seed\/([0-9a-f]{64})\/seed\.bin$/u.exec(path))) return bytesRowPut(BITFS_STAGING_SEEDS_STORE, m![1]!, { seedHashHex: m![1]! }, bytes, options);
    if ((m = /^bitfs-staging\/by-seed\/([0-9a-f]{64})\/blocks\/([0-9a-f]{64})\.bin$/u.exec(path))) return bytesRowPut(BITFS_STAGING_BLOCKS_STORE, [m![1]!, m![2]!], { seedHashHex: m![1]!, blockHashHex: m![2]! }, bytes, options);
    return unsupported(path);
  }

  async function remove(path: string): Promise<void> {
    const connection = await conn();
    let m: RegExpExecArray | null;
    const drop = async (store: string, key: IDBValidKey): Promise<void> => {
      await connection.run([store], "readwrite", (tx) => idbRequest(tx.objectStore(store).delete(key) as IDBRequest<undefined>));
    };
    if ((m = /^sessions\/([0-9a-z][0-9a-z._-]{0,127})\.json$/u.exec(path))) return drop(BITFS_SESSIONS_STORE, m![1]!);
    if ((m = /^evidence\/([^/]+)\/(.+)\.bin$/u.exec(path))) return drop(BITFS_EVIDENCE_STORE, [m![1]!, m![2]!]);
    if ((m = /^download-intents\/([0-9a-f]{64})\.json$/u.exec(path))) return drop(BITFS_DOWNLOAD_INTENTS_STORE, m![1]!);
    if ((m = /^download-deletions\/([0-9a-f]{64})\.json$/u.exec(path))) return drop(BITFS_DOWNLOAD_DELETIONS_STORE, m![1]!);
    if ((m = /^transactions\/([0-9a-f]{64})\.json$/u.exec(path))) return drop(BITFS_TX_OUTBOX_STORE, m![1]!);
    if ((m = /^transactions\/([0-9a-f]{64})\.bin$/u.exec(path))) return drop(BITFS_TX_RAW_STORE, m![1]!);
    if ((m = /^bitfs-staging\/by-seed\/([0-9a-f]{64})\/seed\.bin$/u.exec(path))) return drop(BITFS_STAGING_SEEDS_STORE, m![1]!);
    if ((m = /^bitfs-staging\/by-seed\/([0-9a-f]{64})\/blocks\/([0-9a-f]{64})\.bin$/u.exec(path))) return drop(BITFS_STAGING_BLOCKS_STORE, [m![1]!, m![2]!]);
    if ((m = /^download-plans\/([0-9a-f]{64})(?:\/([0-9a-z][0-9a-z._-]{0,127}))?\.json$/u.exec(path))) {
      const taskKey = planTaskKeyOf(m![1]!, m![2]);
      await connection.run([BITFS_DOWNLOAD_PLANS_STORE, BITFS_PLAN_POOLS_STORE, BITFS_PLAN_BLOCKS_STORE], "readwrite", async (tx) => {
        await idbRequest(tx.objectStore(BITFS_DOWNLOAD_PLANS_STORE).delete(taskKey) as IDBRequest<undefined>);
        const range = IDBKeyRange.bound([taskKey, ""], [taskKey, "\uffff"]);
        for (const storeName of [BITFS_PLAN_POOLS_STORE, BITFS_PLAN_BLOCKS_STORE]) {
          const store = tx.objectStore(storeName);
          const keys = await idbRequest(store.getAllKeys(range) as IDBRequest<IDBValidKey[]>);
          for (const key of keys) await idbRequest(store.delete(key) as IDBRequest<undefined>);
        }
      });
      return;
    }
    if ((m = /^scheduler\/tasks\/([0-9a-z][0-9a-z._-]{0,127})\.json$/u.exec(path))) {
      await connection.run([BITFS_SCHEDULER_TASKS_STORE, BITFS_SCHEDULER_OUTBOX_STORE], "readwrite", async (tx) => {
        await idbRequest(tx.objectStore(BITFS_SCHEDULER_TASKS_STORE).delete(m![1]!) as IDBRequest<undefined>);
        const store = tx.objectStore(BITFS_SCHEDULER_OUTBOX_STORE);
        const keys = await idbRequest(store.getAllKeys(IDBKeyRange.bound([m![1]!, ""], [m![1]!, "\uffff"])) as IDBRequest<IDBValidKey[]>);
        for (const key of keys) await idbRequest(store.delete(key) as IDBRequest<undefined>);
      });
      return;
    }
    if ((m = /^funding\/accounts\/(main|test)\/([0-9a-f]{64})\.json$/u.exec(path))) {
      await connection.run([BITFS_FUNDING_ACCOUNTS_STORE, BITFS_FUNDING_POOLS_STORE, BITFS_FUNDING_TRANSACTIONS_STORE], "readwrite", async (tx) => {
        await idbRequest(tx.objectStore(BITFS_FUNDING_ACCOUNTS_STORE).delete([m![1]!, m![2]!]) as IDBRequest<undefined>);
        const range = IDBKeyRange.bound([m![1]!, m![2]!, ""], [m![1]!, m![2]!, "\uffff"]);
        for (const storeName of [BITFS_FUNDING_POOLS_STORE, BITFS_FUNDING_TRANSACTIONS_STORE]) {
          const store = tx.objectStore(storeName);
          const keys = await idbRequest(store.index("byAccount").getAllKeys(range) as IDBRequest<IDBValidKey[]>);
          for (const key of keys) await idbRequest(store.delete(key) as IDBRequest<undefined>);
        }
      });
      return;
    }
    if ((m = /^purchase-tasks\/([0-9a-f]{64})\.json$/u.exec(path))) {
      await connection.run([BITFS_PURCHASE_TASKS_STORE], "readwrite", async (tx) => {
        const store = tx.objectStore(BITFS_PURCHASE_TASKS_STORE);
        const keys = await idbRequest(store.index("bySeedState").getAllKeys(IDBKeyRange.bound([m![1]!, "", ""], [m![1]!, "\uffff", "\uffff"])) as IDBRequest<IDBValidKey[]>);
        for (const key of keys) await idbRequest(store.delete(key) as IDBRequest<undefined>);
      });
      return;
    }
    return unsupported(path);
  }

  async function list(input: { prefix: string; limit: number; cursor?: string }): Promise<{ files: Array<{ path: string }>; nextCursor?: string }> {
    const limit = Math.max(1, input.limit);
    const after = input.cursor;
    const pageOf = (paths: string[]): { files: Array<{ path: string }>; nextCursor?: string } => {
      const rest = after === undefined ? paths : paths.filter((path) => path > after);
      const page = rest.slice(0, limit);
      const last = page[page.length - 1];
      return { files: page.map((path) => ({ path })), ...(rest.length > limit && last ? { nextCursor: last } : {}) };
    };
    const connection = await conn();
    let m: RegExpExecArray | null;
    if (input.prefix === "sessions/") {
      const keys = await connection.run([BITFS_SESSIONS_STORE], "readonly", (tx) =>
        idbRequest(tx.objectStore(BITFS_SESSIONS_STORE).getAllKeys() as IDBRequest<IDBValidKey[]>));
      return pageOf(keys.map((key) => `sessions/${String(key)}.json`));
    }
    if ((m = /^evidence\/([^/]+)\/$/u.exec(input.prefix))) {
      const keys = await connection.run([BITFS_EVIDENCE_STORE], "readonly", (tx) =>
        idbRequest(tx.objectStore(BITFS_EVIDENCE_STORE).getAllKeys(IDBKeyRange.bound([m![1]!, ""], [m![1]!, "\uffff"])) as IDBRequest<IDBValidKey[]>));
      return pageOf(keys.map((key) => `evidence/${m![1]!}/${(key as [string, string])[1]}.bin`));
    }
    if (input.prefix === "transactions/") {
      const keys = await connection.run([BITFS_TX_OUTBOX_STORE], "readonly", (tx) =>
        idbRequest(tx.objectStore(BITFS_TX_OUTBOX_STORE).getAllKeys() as IDBRequest<IDBValidKey[]>));
      return pageOf(keys.map((key) => `transactions/${String(key)}.json`));
    }
    if ((m = /^bitfs-staging\/by-seed\/([0-9a-f]{64})\/blocks\/$/u.exec(input.prefix))) {
      const keys = await connection.run([BITFS_STAGING_BLOCKS_STORE], "readonly", (tx) =>
        idbRequest(tx.objectStore(BITFS_STAGING_BLOCKS_STORE).getAllKeys(IDBKeyRange.bound([m![1]!, ""], [m![1]!, "\uffff"])) as IDBRequest<IDBValidKey[]>));
      return pageOf(keys.map((key) => `bitfs-staging/by-seed/${m![1]!}/blocks/${(key as [string, string])[1]}.bin`));
    }
    if ((m = /^bitfs-staging\/by-seed\/([0-9a-f]{64})\/$/u.exec(input.prefix))) {
      const seed = m![1]!;
      const [seedRow, blockKeys] = await connection.run([BITFS_STAGING_SEEDS_STORE, BITFS_STAGING_BLOCKS_STORE], "readonly", async (tx) => [
        await idbRequest(tx.objectStore(BITFS_STAGING_SEEDS_STORE).get(seed) as IDBRequest<unknown>),
        await idbRequest(tx.objectStore(BITFS_STAGING_BLOCKS_STORE).getAllKeys(IDBKeyRange.bound([seed, ""], [seed, "\uffff"])) as IDBRequest<IDBValidKey[]>),
      ] as const);
      const paths = [
        ...(seedRow === undefined ? [] : [`bitfs-staging/by-seed/${seed}/seed.bin`]),
        ...blockKeys.map((key) => `bitfs-staging/by-seed/${seed}/blocks/${(key as [string, string])[1]}.bin`),
      ].sort();
      return pageOf(paths);
    }
    if (input.prefix === "scheduler/tasks/") {
      const keys = await connection.run([BITFS_SCHEDULER_TASKS_STORE], "readonly", (tx) =>
        idbRequest(tx.objectStore(BITFS_SCHEDULER_TASKS_STORE).getAllKeys() as IDBRequest<IDBValidKey[]>));
      return pageOf(keys.map((key) => `scheduler/tasks/${String(key)}.json`));
    }
    if (input.prefix === "funding/accounts/") {
      const keys = await connection.run([BITFS_FUNDING_ACCOUNTS_STORE], "readonly", (tx) =>
        idbRequest(tx.objectStore(BITFS_FUNDING_ACCOUNTS_STORE).getAllKeys() as IDBRequest<IDBValidKey[]>));
      return pageOf(keys.map((key) => { const [network, seed] = key as [string, string]; return `funding/accounts/${network}/${seed}.json`; }));
    }
    return { files: [] };
  }

  return { get, put, delete: remove, list };
}
