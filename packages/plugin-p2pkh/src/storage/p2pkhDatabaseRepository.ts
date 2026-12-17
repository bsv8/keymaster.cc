// P2PKH 数据库仓储：只经 PluginDatabaseConnection.run / idbRequest 访问本库。
//
// 事务契约：每次操作是一个短事务，网络/签名/计算都在事务外；写事务内先在
// 事务内读到的行上校验预期 revision 或缺失条件，再更新主表、关系与原文表，
// 等待 transaction complete（connection.run 保证）才算成功。本仓储不关闭
// 连接（连接归装配调度），dispose 只释放本仓储的观察版本缓存。
import type { PluginDatabaseConnection } from "@keymaster/contracts";
import { assertCursorQuery, decodePluginCursor, encodePluginCursor, idbRequest } from "@keymaster/runtime/storage";
import type {
  P2pkhKeyResource,
  P2pkhLocalInputClaim,
  P2pkhLocalTransaction,
  P2pkhProtocolSubmission,
  P2pkhTransactionSyncState,
} from "../p2pkhContracts.js";
import {
  P2PKH_HISTORY_META_STORE,
  P2PKH_HISTORY_REFS_STORE,
  P2PKH_LOCAL_CLAIMS_STORE,
  P2PKH_LOCAL_SUBMISSIONS_STORE,
  P2PKH_PROTOCOL_SUBMISSIONS_STORE,
  P2PKH_RAW_TXS_STORE,
  P2PKH_RESOURCES_STORE,
  P2PKH_RESPONSIBILITY_INPUTS_STORE,
  P2PKH_SIGNED_PAYMENTS_STORE,
  P2PKH_SYNC_STATE_STORE,
} from "../database.js";
import type { SignedPaymentExact } from "../signedPaymentOutbox.js";

/** 历史同步条目（与旧历史文件的持久化字段一致）。 */
export interface P2pkhHistoryEntryV1 {
  txid: string;
  height: number;
  fee?: number;
}

export interface CursorPage<T> { items: T[]; nextCursor?: string; }

export interface P2pkhHistoryPageRow {
  txid: string;
  height: number;
  fee?: number;
  firstSeenAtMs: number;
}

export type P2pkhLocalRecord = Omit<P2pkhLocalTransaction, "rawTxHex">;
export type P2pkhSignedRecord = Omit<SignedPaymentExact, "rawTxHex">;

export interface P2pkhFundingScope { ownerPublicKeyHex: string; network: "main" | "test" }

export interface PrepareLocalInput {
  submission: P2pkhLocalTransaction;
  claims?: readonly P2pkhLocalInputClaim[];
  rawHex?: string;
  responsibilityKey?: string;
}

export interface TryClaimInput {
  submissionId: string; resourceId: string; publicKeyHex: string; network: "main" | "test";
  inputs: ReadonlyArray<{ txid: string; vout: number; value?: number }>;
}

interface HistoryMetaRow { txid: string; height: number; feeSat?: number; firstSeenAtMs: number }
interface HistoryRefRow { resourceId: string; txid: string }
interface RawTxRow { txid: string; rawHex: string }
export interface ResponsibilityInputRow { ownerKey: string; seq: number; prevTxid: string; vout: number }
export interface SignedPaymentRow {
  paymentId: string; txid: string; allocationId: string;
  status: SignedPaymentExact["status"]; ownerPublicKeyHex: string; network: "main" | "test";
  revision: number; record: P2pkhSignedRecord;
}
export interface LocalSubmissionRow {
  submissionId: string; resourceId: string; txid?: string;
  localState: P2pkhLocalTransaction["localState"]; revision: number; record: P2pkhLocalRecord;
}
export interface ProtocolSubmissionRow {
  id: string; resourceId: string; status: P2pkhProtocolSubmission["status"];
  canonicalTxid: string; revision: number; record: P2pkhProtocolSubmission;
}
export interface LocalClaimRow {
  claimId: string; submissionId: string; resourceId: string;
  state: P2pkhLocalInputClaim["state"]; record: P2pkhLocalInputClaim;
}

const HISTORY_QUERY = "p2pkh-history-v1";
const LOCAL_QUERY = "p2pkh-local-v1";
const CLAIM_QUERY = "p2pkh-claims-v1";

function conflict(message: string): Error {
  const error = new Error(message);
  (error as { code?: string }).code = "storage_conflict";
  return error;
}

function parseOutpointKey(key: string): { txid: string; vout: number } | undefined {
  const at = key.lastIndexOf(":");
  if (at < 0) return undefined;
  const txid = key.slice(0, at).toLowerCase();
  const vout = Number(key.slice(at + 1));
  if (!/^[0-9a-f]{64}$/u.test(txid) || !Number.isSafeInteger(vout) || vout < 0) return undefined;
  return { txid, vout };
}

function clone<T>(value: T): T { return structuredClone(value); }

const CURSOR_STOP = Symbol("cursor-stop");

/** 在单个事务内用游标收集至多 max 条匹配行（map 返回 undefined 表示跳过、CURSOR_STOP 表示越过范围立即停）。 */
function collectCursor<T>(
  request: IDBRequest<IDBCursorWithValue | null>,
  max: number,
  map: (cursor: IDBCursorWithValue) => T | undefined | typeof CURSOR_STOP,
): Promise<T[]> {
  return new Promise<T[]>((resolve, reject) => {
    const out: T[] = [];
    request.onerror = () => reject(request.error ?? new Error("IndexedDB cursor failed"));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) { resolve(out); return; }
      try {
        const value = map(cursor);
        if (value === CURSOR_STOP) { resolve(out); return; }
        if (value !== undefined) out.push(value);
      } catch (error) { reject(error instanceof Error ? error : new Error(String(error))); return; }
      if (out.length >= max) { resolve(out); return; }
      cursor.continue();
    };
  });
}

async function writeResponsibilityInputs(
  store: IDBObjectStore,
  ownerKey: string,
  inputs: ReadonlyArray<{ txid: string; vout: number }>,
): Promise<void> {
  const existing = await idbRequest(store.getAllKeys(IDBKeyRange.bound([ownerKey, -1], [ownerKey, Number.MAX_SAFE_INTEGER])) as IDBRequest<IDBValidKey[]>);
  for (const key of existing) await idbRequest(store.delete(key) as IDBRequest<undefined>);
  for (const [seq, input] of inputs.entries()) {
    await idbRequest(store.put({ ownerKey, seq, prevTxid: input.txid.toLowerCase(), vout: input.vout }) as IDBRequest<IDBValidKey>);
  }
}

async function readResponsibilityInputs(store: IDBObjectStore, ownerKey: string): Promise<ResponsibilityInputRow[]> {
  const rows = await idbRequest(store.getAll(IDBKeyRange.bound([ownerKey, -1], [ownerKey, Number.MAX_SAFE_INTEGER])) as IDBRequest<ResponsibilityInputRow[]>);
  return rows.sort((left, right) => left.seq - right.seq);
}

export function createP2pkhDatabaseRepository(connection: PluginDatabaseConnection) {
  // 本仓储实例观察到的行版本；读时记录、写时比对（显式 CAS 只约束同一实例的往返）。
  const observedSigned = new Map<string, number>();
  const observedProtocol = new Map<string, number>();
  const observedLocal = new Map<string, number>();

  function observeSigned(row: SignedPaymentRow): void { observedSigned.set(row.paymentId, row.revision); }
  function observeProtocol(row: ProtocolSubmissionRow): void { observedProtocol.set(row.id, row.revision); }
  function observeLocal(row: LocalSubmissionRow): void { observedLocal.set(row.submissionId, row.revision); }

  async function localRecord(row: LocalSubmissionRow, rawStore?: IDBObjectStore): Promise<P2pkhLocalTransaction> {
    const rawHex = rawStore
      ? (await idbRequest(rawStore.get(row.record.txid) as IDBRequest<RawTxRow | undefined>))?.rawHex
      : await getRawTx(row.record.txid);
    return { ...clone(row.record), rawTxHex: rawHex ?? "" };
  }

  // ------------------------------------------------------------------ history
  async function readHistoryEntries(resourceId: string): Promise<P2pkhHistoryPageRow[]> {
    return connection.run([P2PKH_HISTORY_REFS_STORE, P2PKH_HISTORY_META_STORE], "readonly", async (tx) => {
      const refs = tx.objectStore(P2PKH_HISTORY_REFS_STORE);
      const meta = tx.objectStore(P2PKH_HISTORY_META_STORE);
      const rows = await idbRequest(refs.getAll(IDBKeyRange.bound([resourceId, ""], [resourceId, "\uffff"])) as IDBRequest<HistoryRefRow[]>);
      const out: P2pkhHistoryPageRow[] = [];
      for (const ref of rows) {
        const entry = await idbRequest(meta.get(ref.txid) as IDBRequest<HistoryMetaRow | undefined>);
        if (!entry) continue;
        out.push({ txid: entry.txid, height: entry.height, ...(entry.feeSat === undefined ? {} : { fee: entry.feeSat }), firstSeenAtMs: entry.firstSeenAtMs });
      }
      return out.sort((left, right) => left.txid.localeCompare(right.txid));
    });
  }

  async function replaceHistory(resourceId: string, entries: readonly P2pkhHistoryEntryV1[]): Promise<void> {
    const normalized = entries.map((entry) => ({
      txid: entry.txid.toLowerCase(), height: entry.height,
      ...(entry.fee === undefined ? {} : { fee: entry.fee }),
    }));
    const nextTxids = new Set(normalized.map((entry) => entry.txid));
    await connection.run([P2PKH_HISTORY_REFS_STORE, P2PKH_HISTORY_META_STORE], "readwrite", async (tx) => {
      const refs = tx.objectStore(P2PKH_HISTORY_REFS_STORE);
      const meta = tx.objectStore(P2PKH_HISTORY_META_STORE);
      const existingRefs = await idbRequest(refs.getAll(IDBKeyRange.bound([resourceId, ""], [resourceId, "\uffff"])) as IDBRequest<HistoryRefRow[]>);
      const existingTxids = new Set(existingRefs.map((row) => row.txid));
      const union = new Set([...existingTxids, ...nextTxids]);
      const metaByTxid = new Map<string, HistoryMetaRow>();
      for (const txid of union) {
        const row = await idbRequest(meta.get(txid) as IDBRequest<HistoryMetaRow | undefined>);
        if (row) metaByTxid.set(txid, row);
      }
      const nowMs = Date.now();
      for (const entry of normalized) {
        const firstSeenAtMs = metaByTxid.get(entry.txid)?.firstSeenAtMs ?? nowMs;
        await idbRequest(meta.put({
          txid: entry.txid, height: entry.height,
          ...(entry.fee === undefined ? {} : { feeSat: entry.fee }),
          firstSeenAtMs,
        }) as IDBRequest<string>);
        if (!existingTxids.has(entry.txid)) {
          await idbRequest(refs.put({ resourceId, txid: entry.txid }) as IDBRequest<IDBValidKey>);
        }
      }
      for (const txid of existingTxids) {
        if (nextTxids.has(txid)) continue;
        await idbRequest(refs.delete([resourceId, txid]) as IDBRequest<undefined>);
        const remaining = await idbRequest(refs.index("byTxid").getAllKeys(IDBKeyRange.bound([txid, ""], [txid, "\uffff"])) as IDBRequest<IDBValidKey[]>);
        if (remaining.length === 0) await idbRequest(meta.delete(txid) as IDBRequest<undefined>);
      }
    });
  }

  async function listHistoryPage(input: {
    resourceId: string; txid?: string; cursor?: string; limit: number;
  }): Promise<CursorPage<P2pkhHistoryPageRow>> {
    const payload = input.cursor === undefined
      ? undefined
      : decodePluginCursor<{ q: string; resourceId: string; lastTxid: string }>(input.cursor);
    if (payload) {
      assertCursorQuery(payload, HISTORY_QUERY);
      if (payload.resourceId !== input.resourceId) throw new Error("P2PKH query cursor is no longer valid");
    }
    return connection.run([P2PKH_HISTORY_REFS_STORE, P2PKH_HISTORY_META_STORE], "readonly", async (tx) => {
      const refs = tx.objectStore(P2PKH_HISTORY_REFS_STORE);
      const meta = tx.objectStore(P2PKH_HISTORY_META_STORE);
      if (input.txid !== undefined) {
        const txid = input.txid.toLowerCase();
        if (payload && payload.lastTxid >= txid) return { items: [] };
        const ref = await idbRequest(refs.get([input.resourceId, txid]) as IDBRequest<HistoryRefRow | undefined>);
        if (!ref) return { items: [] };
        const entry = await idbRequest(meta.get(txid) as IDBRequest<HistoryMetaRow | undefined>);
        if (!entry) return { items: [] };
        return { items: [{ txid: entry.txid, height: entry.height, ...(entry.feeSat === undefined ? {} : { fee: entry.feeSat }), firstSeenAtMs: entry.firstSeenAtMs }] };
      }
      const range = payload
        ? IDBKeyRange.lowerBound([input.resourceId, payload.lastTxid], true)
        : IDBKeyRange.lowerBound([input.resourceId, ""]);
      const keys = await idbRequest(refs.getAllKeys(range, input.limit + 1) as IDBRequest<IDBValidKey[]>);
      const pageKeys = keys.filter((key) => Array.isArray(key) && key[0] === input.resourceId).slice(0, input.limit + 1);
      const hasMore = pageKeys.length > input.limit;
      const rows: P2pkhHistoryPageRow[] = [];
      for (const key of pageKeys.slice(0, input.limit)) {
        const txid = (key as [string, string])[1]!;
        const entry = await idbRequest(meta.get(txid) as IDBRequest<HistoryMetaRow | undefined>);
        if (!entry) continue;
        rows.push({ txid: entry.txid, height: entry.height, ...(entry.feeSat === undefined ? {} : { fee: entry.feeSat }), firstSeenAtMs: entry.firstSeenAtMs });
      }
      const lastKey = pageKeys[Math.min(input.limit, pageKeys.length) - 1];
      if (!hasMore || lastKey === undefined) return { items: rows };
      return { items: rows, nextCursor: encodePluginCursor({ q: HISTORY_QUERY, resourceId: input.resourceId, lastTxid: (lastKey as [string, string])[1] }) };
    });
  }

  // ---------------------------------------------------------- resources/sync
  async function listResources(): Promise<P2pkhKeyResource[]> {
    return connection.run([P2PKH_RESOURCES_STORE], "readonly", async (tx) =>
      (await idbRequest(tx.objectStore(P2PKH_RESOURCES_STORE).getAll() as IDBRequest<Array<{ resourceId: string; record: P2pkhKeyResource }>>))
        .map((row) => clone(row.record)));
  }

  async function getResource(resourceId: string): Promise<P2pkhKeyResource | undefined> {
    return connection.run([P2PKH_RESOURCES_STORE], "readonly", async (tx) => {
      const row = await idbRequest(tx.objectStore(P2PKH_RESOURCES_STORE).get(resourceId) as IDBRequest<{ resourceId: string; record: P2pkhKeyResource } | undefined>);
      return row ? clone(row.record) : undefined;
    });
  }

  async function putResource(resource: P2pkhKeyResource): Promise<void> {
    await connection.run([P2PKH_RESOURCES_STORE], "readwrite", async (tx) => {
      await idbRequest(tx.objectStore(P2PKH_RESOURCES_STORE).put({ resourceId: resource.resourceId, record: clone(resource) }) as IDBRequest<string>);
    });
  }

  async function listSyncStates(): Promise<P2pkhTransactionSyncState[]> {
    return connection.run([P2PKH_SYNC_STATE_STORE], "readonly", async (tx) =>
      (await idbRequest(tx.objectStore(P2PKH_SYNC_STATE_STORE).getAll() as IDBRequest<Array<{ resourceId: string; record: P2pkhTransactionSyncState }>>))
        .map((row) => clone(row.record)));
  }

  async function getSyncState(resourceId: string): Promise<P2pkhTransactionSyncState | undefined> {
    return connection.run([P2PKH_SYNC_STATE_STORE], "readonly", async (tx) => {
      const row = await idbRequest(tx.objectStore(P2PKH_SYNC_STATE_STORE).get(resourceId) as IDBRequest<{ resourceId: string; record: P2pkhTransactionSyncState } | undefined>);
      return row ? clone(row.record) : undefined;
    });
  }

  async function putSyncState(state: P2pkhTransactionSyncState): Promise<void> {
    const record = { ...clone(state), id: state.resourceId };
    await connection.run([P2PKH_SYNC_STATE_STORE], "readwrite", async (tx) => {
      await idbRequest(tx.objectStore(P2PKH_SYNC_STATE_STORE).put({ resourceId: state.resourceId, record }) as IDBRequest<string>);
    });
  }

  async function removeResourceData(resourceId: string): Promise<void> {
    await connection.run(
      [P2PKH_RESOURCES_STORE, P2PKH_SYNC_STATE_STORE, P2PKH_HISTORY_REFS_STORE, P2PKH_HISTORY_META_STORE, P2PKH_LOCAL_SUBMISSIONS_STORE, P2PKH_LOCAL_CLAIMS_STORE],
      "readwrite",
      async (tx) => {
        await idbRequest(tx.objectStore(P2PKH_RESOURCES_STORE).delete(resourceId) as IDBRequest<undefined>);
        await idbRequest(tx.objectStore(P2PKH_SYNC_STATE_STORE).delete(resourceId) as IDBRequest<undefined>);
        const refs = tx.objectStore(P2PKH_HISTORY_REFS_STORE);
        const refRows = await idbRequest(refs.getAll(IDBKeyRange.bound([resourceId, ""], [resourceId, "\uffff"])) as IDBRequest<HistoryRefRow[]>);
        for (const ref of refRows) {
          await idbRequest(refs.delete([resourceId, ref.txid]) as IDBRequest<undefined>);
          const remaining = await idbRequest(refs.index("byTxid").getAllKeys(IDBKeyRange.bound([ref.txid, ""], [ref.txid, "\uffff"])) as IDBRequest<IDBValidKey[]>);
          if (remaining.length === 0) await idbRequest(tx.objectStore(P2PKH_HISTORY_META_STORE).delete(ref.txid) as IDBRequest<undefined>);
        }
        const locals = tx.objectStore(P2PKH_LOCAL_SUBMISSIONS_STORE);
        const localRows = await idbRequest(locals.index("byResource").getAll(IDBKeyRange.bound([resourceId, ""], [resourceId, "\uffff"])) as IDBRequest<LocalSubmissionRow[]>);
        for (const row of localRows) await idbRequest(locals.delete(row.submissionId) as IDBRequest<undefined>);
        const claims = tx.objectStore(P2PKH_LOCAL_CLAIMS_STORE);
        const claimRows = await idbRequest(claims.index("byResource").getAll(IDBKeyRange.bound([resourceId, ""], [resourceId, "\uffff"])) as IDBRequest<LocalClaimRow[]>);
        for (const row of claimRows) await idbRequest(claims.delete(row.claimId) as IDBRequest<undefined>);
      },
    );
  }

  // ---------------------------------------------------------------- raw txs
  async function putRawTx(txid: string, rawHex: string): Promise<void> {
    await connection.run([P2PKH_RAW_TXS_STORE], "readwrite", async (tx) => {
      const store = tx.objectStore(P2PKH_RAW_TXS_STORE);
      const existing = await idbRequest(store.get(txid) as IDBRequest<RawTxRow | undefined>);
      if (!existing) await idbRequest(store.add({ txid, rawHex }) as IDBRequest<string>);
    });
  }

  async function getRawTx(txid: string): Promise<string | undefined> {
    return connection.run([P2PKH_RAW_TXS_STORE], "readonly", async (tx) => {
      const row = await idbRequest(tx.objectStore(P2PKH_RAW_TXS_STORE).get(txid) as IDBRequest<RawTxRow | undefined>);
      return row?.rawHex;
    });
  }

  async function putResponsibilityInputs(ownerKey: string, inputs: ReadonlyArray<{ txid: string; vout: number }>): Promise<void> {
    await connection.run([P2PKH_RESPONSIBILITY_INPUTS_STORE], "readwrite", async (tx) => {
      await writeResponsibilityInputs(tx.objectStore(P2PKH_RESPONSIBILITY_INPUTS_STORE), ownerKey, inputs);
    });
  }

  async function responsibilityInputsFor(ownerKey: string): Promise<ResponsibilityInputRow[]> {
    return connection.run([P2PKH_RESPONSIBILITY_INPUTS_STORE], "readonly", async (tx) =>
      readResponsibilityInputs(tx.objectStore(P2PKH_RESPONSIBILITY_INPUTS_STORE), ownerKey));
  }

  // ------------------------------------------------------- signed payments
  async function putSignedPayment(record: P2pkhSignedRecord, rawHex: string): Promise<SignedPaymentRow> {
    const result = await connection.run(
      [P2PKH_SIGNED_PAYMENTS_STORE, P2PKH_RAW_TXS_STORE, P2PKH_RESPONSIBILITY_INPUTS_STORE],
      "readwrite",
      async (tx) => {
        const signed = tx.objectStore(P2PKH_SIGNED_PAYMENTS_STORE);
        const existing = await idbRequest(signed.get(record.plan.paymentId) as IDBRequest<SignedPaymentRow | undefined>);
        if (existing) {
          if (existing.txid !== record.txid || existing.allocationId !== record.plan.allocationId) {
            throw conflict(`Signed payment ${record.plan.paymentId} already exists with different txid/allocation`);
          }
          observeSigned(existing);
          return clone(existing);
        }
        const row: SignedPaymentRow = {
          paymentId: record.plan.paymentId, txid: record.txid, allocationId: record.plan.allocationId!,
          status: record.status, ownerPublicKeyHex: record.plan.ownerPublicKeyHex, network: record.plan.network,
          revision: 1, record: clone(record),
        };
        await idbRequest(signed.add(row) as IDBRequest<string>);
        const rawStore = tx.objectStore(P2PKH_RAW_TXS_STORE);
        const raw = await idbRequest(rawStore.get(record.txid) as IDBRequest<RawTxRow | undefined>);
        if (!raw) await idbRequest(rawStore.add({ txid: record.txid, rawHex }) as IDBRequest<string>);
        await writeResponsibilityInputs(
          tx.objectStore(P2PKH_RESPONSIBILITY_INPUTS_STORE),
          record.plan.paymentId,
          record.plan.inputs.map((input) => ({ txid: input.txid, vout: input.vout })),
        );
        observeSigned(row);
        return clone(row);
      },
    );
    return result;
  }

  async function getSignedPayment(paymentId: string): Promise<SignedPaymentRow | undefined> {
    return connection.run([P2PKH_SIGNED_PAYMENTS_STORE], "readonly", async (tx) => {
      const row = await idbRequest(tx.objectStore(P2PKH_SIGNED_PAYMENTS_STORE).get(paymentId) as IDBRequest<SignedPaymentRow | undefined>);
      if (row) observeSigned(row);
      return row ? clone(row) : undefined;
    });
  }

  async function resolveSignedPayment(paymentId: string, status: Exclude<SignedPaymentExact["status"], "unknown">): Promise<void> {
    await connection.run([P2PKH_SIGNED_PAYMENTS_STORE], "readwrite", async (tx) => {
      const store = tx.objectStore(P2PKH_SIGNED_PAYMENTS_STORE);
      const row = await idbRequest(store.get(paymentId) as IDBRequest<SignedPaymentRow | undefined>);
      if (!row || row.status !== "unknown") return;
      const observed = observedSigned.get(paymentId);
      if (observed !== undefined && observed !== row.revision) {
        throw conflict(`Signed payment ${paymentId} revision conflict: expected ${observed}, actual ${row.revision}`);
      }
      const next: SignedPaymentRow = { ...row, status, revision: row.revision + 1, record: { ...row.record, status } };
      await idbRequest(store.put(next) as IDBRequest<string>);
      observeSigned(next);
    });
  }

  async function listSignedPaymentsByOwner(ownerPublicKeyHex: string): Promise<SignedPaymentRow[]> {
    return connection.run([P2PKH_SIGNED_PAYMENTS_STORE], "readonly", async (tx) => {
      const rows = await idbRequest(
        tx.objectStore(P2PKH_SIGNED_PAYMENTS_STORE).index("byOwner")
          .getAll(IDBKeyRange.bound([ownerPublicKeyHex, ""], [ownerPublicKeyHex, "\uffff"])) as IDBRequest<SignedPaymentRow[]>,
      );
      for (const row of rows) observeSigned(row);
      return clone(rows);
    });
  }

  /** 已签 Connect 付款恢复时仍受保护的输入（status != failed）。 */
  async function restoredSignedProtectedInputs(scope: P2pkhFundingScope): Promise<Set<string>> {
    const restored = new Set<string>();
    const rows = (await listSignedPaymentsByOwner(scope.ownerPublicKeyHex))
      .filter((row) => row.network === scope.network && row.status !== "failed");
    if (rows.length === 0) return restored;
    await connection.run([P2PKH_RESPONSIBILITY_INPUTS_STORE], "readonly", async (tx) => {
      const store = tx.objectStore(P2PKH_RESPONSIBILITY_INPUTS_STORE);
      for (const row of rows) {
        const inputs = await readResponsibilityInputs(store, row.paymentId);
        if (inputs.length > 0) {
          for (const input of inputs) restored.add(`${input.prevTxid}:${input.vout}`);
        } else {
          for (const input of row.record.plan.inputs) restored.add(`${input.txid.toLowerCase()}:${input.vout}`);
        }
      }
    });
    return restored;
  }

  /** 普通本地提交未链上收敛前仍受保护的输入（重启恢复用）。 */
  async function restoredLocalProtectedInputs(scope: P2pkhFundingScope): Promise<Set<string>> {
    const restored = new Set<string>();
    await connection.run(
      [P2PKH_LOCAL_SUBMISSIONS_STORE, P2PKH_RESPONSIBILITY_INPUTS_STORE],
      "readonly",
      async (tx) => {
        const locals = tx.objectStore(P2PKH_LOCAL_SUBMISSIONS_STORE).index("byState");
        const resp = tx.objectStore(P2PKH_RESPONSIBILITY_INPUTS_STORE);
        for (const state of ["prepared", "submitting", "local-confirmed", "isolated"] as const) {
          const rows = await idbRequest(locals.getAll(IDBKeyRange.bound([state, ""], [state, "\uffff"])) as IDBRequest<LocalSubmissionRow[]>);
          for (const row of rows) {
            if (row.record.chainResolution === "chain-confirmed") continue;
            if (row.record.publicKeyHex.toLowerCase() !== scope.ownerPublicKeyHex.toLowerCase() || row.record.network !== scope.network) continue;
            const inputs = await readResponsibilityInputs(resp, row.submissionId);
            if (inputs.length > 0) {
              for (const input of inputs) restored.add(`${input.prevTxid}:${input.vout}`);
            } else {
              for (const key of row.record.inputOutpointKeys) restored.add(key);
            }
          }
        }
      },
    );
    return restored;
  }

  // -------------------------------------------------------- local submissions
  async function prepareLocalSubmission(input: PrepareLocalInput): Promise<void> {
    const now = new Date().toISOString();
    const rawHex = input.rawHex ?? (input.submission.rawTxHex || undefined);
    const responsibilityKey = input.responsibilityKey ?? input.submission.id;
    const record: P2pkhLocalRecord = {
      ...clone(input.submission), localState: "submitting", chainResolution: "unresolved",
    };
    delete (record as { rawTxHex?: string }).rawTxHex;
    await connection.run(
      [P2PKH_LOCAL_SUBMISSIONS_STORE, P2PKH_LOCAL_CLAIMS_STORE, P2PKH_RAW_TXS_STORE, P2PKH_RESPONSIBILITY_INPUTS_STORE],
      "readwrite",
      async (tx) => {
        const claimsStore = tx.objectStore(P2PKH_LOCAL_CLAIMS_STORE);
        const prepared: LocalClaimRow[] = [];
        for (const claim of input.claims ?? []) {
          const claimId = claim.id || `${claim.resourceId}:${claim.txid}:${claim.vout}`;
          const existing = await idbRequest(claimsStore.get(claimId) as IDBRequest<LocalClaimRow | undefined>);
          if (existing && existing.record.submissionId !== claim.submissionId && !["released", "confirmed"].includes(existing.state)) {
            throw new Error(`P2PKH input already claimed: ${claim.txid}:${claim.vout}`);
          }
          const next: P2pkhLocalInputClaim = {
            ...clone(claim), id: claimId, state: "active",
            outpointKey: `${claim.txid}:${claim.vout}`,
            createdAt: existing?.record.createdAt ?? claim.createdAt, updatedAt: now,
          };
          prepared.push({ claimId, submissionId: next.submissionId, resourceId: next.resourceId, state: next.state, record: next });
        }
        const locals = tx.objectStore(P2PKH_LOCAL_SUBMISSIONS_STORE);
        const existingLocal = await idbRequest(locals.get(record.id) as IDBRequest<LocalSubmissionRow | undefined>);
        if (existingLocal && existingLocal.record.txid.toLowerCase() !== record.txid.toLowerCase()) {
          throw conflict(`Local submission ${record.id} already exists with different txid`);
        }
        for (const row of prepared) await idbRequest(claimsStore.put(row) as IDBRequest<string>);
        const row: LocalSubmissionRow = {
          submissionId: record.id, resourceId: record.resourceId, txid: record.txid.toLowerCase(),
          localState: record.localState, revision: (existingLocal?.revision ?? 0) + 1, record,
        };
        await idbRequest(locals.put(row) as IDBRequest<string>);
        observeLocal(row);
        if (rawHex) {
          const rawStore = tx.objectStore(P2PKH_RAW_TXS_STORE);
          const raw = await idbRequest(rawStore.get(record.txid) as IDBRequest<RawTxRow | undefined>);
          if (!raw) await idbRequest(rawStore.add({ txid: record.txid, rawHex }) as IDBRequest<string>);
        }
        const inputs = record.inputOutpointKeys.map(parseOutpointKey).filter((row): row is { txid: string; vout: number } => row !== undefined);
        if (inputs.length > 0 || record.inputOutpointKeys.length === 0) {
          await writeResponsibilityInputs(tx.objectStore(P2PKH_RESPONSIBILITY_INPUTS_STORE), responsibilityKey, inputs);
        }
      },
    );
  }

  /** 持久化普通转账责任行（签名后、广播前的一次写入）。 */
  async function persistLocalSubmission(
    record: P2pkhLocalRecord & { rawTxHex?: string },
    rawHex?: string,
    responsibilityKey?: string,
  ): Promise<void> {
    await prepareLocalSubmission({
      submission: { ...record, rawTxHex: rawHex ?? record.rawTxHex ?? "" },
      rawHex, responsibilityKey,
    });
  }

  async function updateLocalSubmission(input: {
    submissionId: string;
    localState?: "local-confirmed" | "isolated";
    reason?: string;
    attempt?: unknown;
  }): Promise<void> {
    const now = new Date().toISOString();
    await connection.run(
      [P2PKH_LOCAL_SUBMISSIONS_STORE, P2PKH_LOCAL_CLAIMS_STORE],
      "readwrite",
      async (tx) => {
        const locals = tx.objectStore(P2PKH_LOCAL_SUBMISSIONS_STORE);
        const row = await idbRequest(locals.get(input.submissionId) as IDBRequest<LocalSubmissionRow | undefined>);
        if (!row) throw new Error("Local submission not found");
        const observed = observedLocal.get(input.submissionId);
        if (observed !== undefined && observed !== row.revision) {
          throw conflict(`Local submission ${input.submissionId} revision conflict: expected ${observed}, actual ${row.revision}`);
        }
        const record = clone(row.record);
        if (record.chainResolution === "chain-confirmed") {
          if (input.attempt) {
            record.attempts = [...record.attempts, input.attempt as P2pkhLocalTransaction["attempts"][number]];
            record.updatedAt = now;
          }
        } else if (input.localState) {
          record.localState = input.localState;
          record.updatedAt = now;
          record.isolationReason = input.localState === "local-confirmed" ? undefined : input.reason ?? record.isolationReason;
          if (input.attempt) record.attempts = [...record.attempts, input.attempt as P2pkhLocalTransaction["attempts"][number]];
        } else {
          return;
        }
        const next: LocalSubmissionRow = { ...row, localState: record.localState, revision: row.revision + 1, record };
        await idbRequest(locals.put(next) as IDBRequest<string>);
        observeLocal(next);
        if (input.localState && record.chainResolution !== "chain-confirmed") {
          const claims = tx.objectStore(P2PKH_LOCAL_CLAIMS_STORE);
          const rows = await idbRequest(
            claims.index("bySubmission").getAll(IDBKeyRange.bound([input.submissionId, ""], [input.submissionId, "\uffff"])) as IDBRequest<LocalClaimRow[]>,
          );
          for (const claimRow of rows) {
            const claim: P2pkhLocalInputClaim = {
              ...claimRow.record,
              state: record.localState === "isolated" ? "isolated" : "active",
              updatedAt: now,
            };
            await idbRequest(claims.put({ ...claimRow, state: claim.state, record: claim }) as IDBRequest<string>);
          }
        }
      },
    );
  }

  /** 整体替换一条本地提交记录（保留调用方给出的生命周期字段，原文单独存）。 */
  async function replaceLocalTransaction(row: P2pkhLocalTransaction): Promise<void> {
    const { rawTxHex, ...record } = row;
    await connection.run(
      [P2PKH_LOCAL_SUBMISSIONS_STORE, P2PKH_RAW_TXS_STORE, P2PKH_RESPONSIBILITY_INPUTS_STORE],
      "readwrite",
      async (tx) => {
        const locals = tx.objectStore(P2PKH_LOCAL_SUBMISSIONS_STORE);
        const existing = await idbRequest(locals.get(row.id) as IDBRequest<LocalSubmissionRow | undefined>);
        const next: LocalSubmissionRow = {
          submissionId: row.id, resourceId: row.resourceId, txid: row.txid.toLowerCase(),
          localState: row.localState, revision: (existing?.revision ?? 0) + 1, record: clone(record),
        };
        await idbRequest(locals.put(next) as IDBRequest<string>);
        observeLocal(next);
        if (rawTxHex) {
          const rawStore = tx.objectStore(P2PKH_RAW_TXS_STORE);
          const raw = await idbRequest(rawStore.get(row.txid) as IDBRequest<RawTxRow | undefined>);
          if (!raw) await idbRequest(rawStore.add({ txid: row.txid, rawHex: rawTxHex }) as IDBRequest<string>);
        }
        const inputs = row.inputOutpointKeys.map(parseOutpointKey).filter((v): v is { txid: string; vout: number } => v !== undefined);
        await writeResponsibilityInputs(tx.objectStore(P2PKH_RESPONSIBILITY_INPUTS_STORE), row.id, inputs);
      },
    );
  }

  async function getLocalSubmission(submissionId: string): Promise<P2pkhLocalTransaction | undefined> {
    return connection.run(
      [P2PKH_LOCAL_SUBMISSIONS_STORE, P2PKH_RAW_TXS_STORE],
      "readonly",
      async (tx) => {
        const row = await idbRequest(tx.objectStore(P2PKH_LOCAL_SUBMISSIONS_STORE).get(submissionId) as IDBRequest<LocalSubmissionRow | undefined>);
        if (!row) return undefined;
        observeLocal(row);
        return localRecord(row, tx.objectStore(P2PKH_RAW_TXS_STORE));
      },
    );
  }

  async function listLocalTransactions(resourceId?: string, limit?: number): Promise<P2pkhLocalTransaction[]> {
    return connection.run(
      [P2PKH_LOCAL_SUBMISSIONS_STORE, P2PKH_RAW_TXS_STORE],
      "readonly",
      async (tx) => {
        const store = tx.objectStore(P2PKH_LOCAL_SUBMISSIONS_STORE);
        const rows = resourceId
          ? await idbRequest(store.index("byResource").getAll(IDBKeyRange.bound([resourceId, ""], [resourceId, "\uffff"])) as IDBRequest<LocalSubmissionRow[]>)
          : await idbRequest(store.getAll() as IDBRequest<LocalSubmissionRow[]>);
        const sliced = limit ? rows.slice(0, limit) : rows;
        const out: P2pkhLocalTransaction[] = [];
        for (const row of sliced) { observeLocal(row); out.push(await localRecord(row, tx.objectStore(P2PKH_RAW_TXS_STORE))); }
        return out;
      },
    );
  }

  async function listLocalTransactionsPage(input: {
    resourceId: string; cursor?: string; limit: number;
    txid?: string; submissionId?: string; includeResolved?: boolean;
  }): Promise<CursorPage<P2pkhLocalTransaction>> {
    const payload = input.cursor === undefined
      ? undefined
      : decodePluginCursor<{ q: string; resourceId: string; lastSubmissionId: string; includeResolved?: boolean }>(input.cursor);
    if (payload) {
      assertCursorQuery(payload, LOCAL_QUERY);
      if (payload.resourceId !== input.resourceId) throw new Error("P2PKH query cursor is no longer valid");
    }
    if (input.submissionId !== undefined) {
      const row = await getLocalSubmission(input.submissionId);
      if (!row || row.resourceId !== input.resourceId) return { items: [] };
      if (input.txid && row.txid !== input.txid.toLowerCase()) return { items: [] };
      if (!input.includeResolved && row.chainResolution === "chain-confirmed") return { items: [] };
      return { items: [row] };
    }
    const txid = input.txid?.toLowerCase();
    const collected = await connection.run(
      [P2PKH_LOCAL_SUBMISSIONS_STORE, P2PKH_RAW_TXS_STORE],
      "readonly",
      async (tx) => {
        const index = tx.objectStore(P2PKH_LOCAL_SUBMISSIONS_STORE).index("byResource");
        const range = payload
          ? IDBKeyRange.lowerBound([input.resourceId, payload.lastSubmissionId], true)
          : IDBKeyRange.lowerBound([input.resourceId, ""]);
        const rows = await collectCursor<LocalSubmissionRow>(index.openCursor(range), input.limit + 1, (cursor) => {
          const row = cursor.value as LocalSubmissionRow;
          if (!cursor.key || (cursor.key as [string, string])[0] !== input.resourceId) return CURSOR_STOP;
          if (!input.includeResolved && row.record.chainResolution === "chain-confirmed") return undefined;
          if (txid && row.record.txid.toLowerCase() !== txid) return undefined;
          return row;
        });
        const out: P2pkhLocalTransaction[] = [];
        for (const row of rows) { observeLocal(row); out.push(await localRecord(row, tx.objectStore(P2PKH_RAW_TXS_STORE))); }
        return out;
      },
    );
    if (collected.length <= input.limit) return { items: collected };
    const page = collected.slice(0, input.limit);
    const last = page[page.length - 1]!;
    return {
      items: page,
      nextCursor: encodePluginCursor({
        q: LOCAL_QUERY, resourceId: input.resourceId, lastSubmissionId: last.id,
        includeResolved: input.includeResolved === true,
      }),
    };
  }

  async function abortUnattemptedLocalSubmission(input: { submissionId: string; reason?: string }): Promise<void> {
    await connection.run(
      [P2PKH_LOCAL_SUBMISSIONS_STORE, P2PKH_LOCAL_CLAIMS_STORE, P2PKH_RESPONSIBILITY_INPUTS_STORE],
      "readwrite",
      async (tx) => {
        const locals = tx.objectStore(P2PKH_LOCAL_SUBMISSIONS_STORE);
        const row = await idbRequest(locals.get(input.submissionId) as IDBRequest<LocalSubmissionRow | undefined>);
        if (!row) return;
        const { record } = row;
        const attempts = Array.isArray(record.attempts) ? record.attempts : [];
        if (record.chainResolution !== "unresolved" || attempts.length > 0 || (record.localState !== "prepared" && record.localState !== "submitting")) return;
        await idbRequest(locals.delete(input.submissionId) as IDBRequest<undefined>);
        observedLocal.delete(input.submissionId);
        const claims = tx.objectStore(P2PKH_LOCAL_CLAIMS_STORE);
        const claimRows = await idbRequest(
          claims.index("bySubmission").getAll(IDBKeyRange.bound([input.submissionId, ""], [input.submissionId, "\uffff"])) as IDBRequest<LocalClaimRow[]>,
        );
        for (const claimRow of claimRows) {
          if (claimRow.resourceId === record.resourceId) await idbRequest(claims.delete(claimRow.claimId) as IDBRequest<undefined>);
        }
        const resp = tx.objectStore(P2PKH_RESPONSIBILITY_INPUTS_STORE);
        const respKeys = await idbRequest(resp.getAllKeys(IDBKeyRange.bound([input.submissionId, -1], [input.submissionId, Number.MAX_SAFE_INTEGER])) as IDBRequest<IDBValidKey[]>);
        for (const key of respKeys) await idbRequest(resp.delete(key) as IDBRequest<undefined>);
      },
    );
  }

  async function reconcileHistoryConfirmed(resourceId: string, confirmedTxids: ReadonlySet<string>): Promise<void> {
    const now = new Date().toISOString();
    await connection.run(
      [P2PKH_LOCAL_SUBMISSIONS_STORE, P2PKH_LOCAL_CLAIMS_STORE],
      "readwrite",
      async (tx) => {
        const locals = tx.objectStore(P2PKH_LOCAL_SUBMISSIONS_STORE);
        const rows = await idbRequest(
          locals.index("byResource").getAll(IDBKeyRange.bound([resourceId, ""], [resourceId, "\uffff"])) as IDBRequest<LocalSubmissionRow[]>,
        );
        const claims = tx.objectStore(P2PKH_LOCAL_CLAIMS_STORE);
        for (const row of rows) {
          const record = clone(row.record);
          if (record.chainResolution === "chain-confirmed") continue;
          if (!confirmedTxids.has(record.txid.toLowerCase())) continue;
          record.chainResolution = "chain-confirmed";
          record.confirmedHistoryId = `${resourceId}:${record.txid.toLowerCase()}`;
          record.resolvedAt = now;
          record.updatedAt = now;
          const next: LocalSubmissionRow = { ...row, revision: row.revision + 1, record };
          await idbRequest(locals.put(next) as IDBRequest<string>);
          observeLocal(next);
          const claimRows = await idbRequest(
            claims.index("bySubmission").getAll(IDBKeyRange.bound([record.id, ""], [record.id, "\uffff"])) as IDBRequest<LocalClaimRow[]>,
          );
          for (const claimRow of claimRows) {
            const claim: P2pkhLocalInputClaim = { ...claimRow.record, state: "confirmed", updatedAt: now };
            await idbRequest(claims.put({ ...claimRow, state: "confirmed", record: claim }) as IDBRequest<string>);
          }
        }
      },
    );
  }

  // ------------------------------------------------------------------- claims
  function claimRowOf(record: P2pkhLocalInputClaim): LocalClaimRow {
    return { claimId: record.id, submissionId: record.submissionId, resourceId: record.resourceId, state: record.state, record: clone(record) };
  }

  async function listClaims(input?: { resourceId?: string; limit?: number }): Promise<P2pkhLocalInputClaim[]> {
    return connection.run([P2PKH_LOCAL_CLAIMS_STORE], "readonly", async (tx) => {
      const store = tx.objectStore(P2PKH_LOCAL_CLAIMS_STORE);
      const rows = input?.resourceId
        ? await idbRequest(store.index("byResource").getAll(IDBKeyRange.bound([input.resourceId, ""], [input.resourceId, "\uffff"])) as IDBRequest<LocalClaimRow[]>)
        : await idbRequest(store.getAll() as IDBRequest<LocalClaimRow[]>);
      const sliced = input?.limit ? rows.slice(0, input.limit) : rows;
      return sliced.map((row) => clone(row.record));
    });
  }

  async function listClaimsByState(states: readonly P2pkhLocalInputClaim["state"][]): Promise<P2pkhLocalInputClaim[]> {
    return connection.run([P2PKH_LOCAL_CLAIMS_STORE], "readonly", async (tx) => {
      const index = tx.objectStore(P2PKH_LOCAL_CLAIMS_STORE).index("byState");
      const out: P2pkhLocalInputClaim[] = [];
      for (const state of states) {
        const rows = await idbRequest(index.getAll(IDBKeyRange.bound([state, ""], [state, "\uffff"])) as IDBRequest<LocalClaimRow[]>);
        for (const row of rows) out.push(clone(row.record));
      }
      return out;
    });
  }

  async function listClaimsPage(input: { resourceId: string; cursor?: string; limit: number }): Promise<CursorPage<P2pkhLocalInputClaim>> {
    const payload = input.cursor === undefined
      ? undefined
      : decodePluginCursor<{ q: string; resourceId: string; lastClaimId: string }>(input.cursor);
    if (payload) {
      assertCursorQuery(payload, CLAIM_QUERY);
      if (payload.resourceId !== input.resourceId) throw new Error("P2PKH query cursor is no longer valid");
    }
    return connection.run([P2PKH_LOCAL_CLAIMS_STORE], "readonly", async (tx) => {
      const index = tx.objectStore(P2PKH_LOCAL_CLAIMS_STORE).index("byResource");
      const range = payload
        ? IDBKeyRange.lowerBound([input.resourceId, payload.lastClaimId], true)
        : IDBKeyRange.lowerBound([input.resourceId, ""]);
      const rows = await collectCursor<LocalClaimRow>(index.openCursor(range), input.limit + 1, (cursor) => {
        if (!cursor.key || (cursor.key as [string, string])[0] !== input.resourceId) return CURSOR_STOP;
        return cursor.value as LocalClaimRow;
      });
      const page = rows.slice(0, input.limit);
      const items = page.map((row) => clone(row.record));
      if (rows.length <= input.limit) return { items };
      return { items, nextCursor: encodePluginCursor({ q: CLAIM_QUERY, resourceId: input.resourceId, lastClaimId: page[page.length - 1]!.claimId }) };
    });
  }

  async function claimsForSubmission(submissionId: string): Promise<P2pkhLocalInputClaim[]> {
    return connection.run([P2PKH_LOCAL_CLAIMS_STORE], "readonly", async (tx) => {
      const rows = await idbRequest(
        tx.objectStore(P2PKH_LOCAL_CLAIMS_STORE).index("bySubmission")
          .getAll(IDBKeyRange.bound([submissionId, ""], [submissionId, "\uffff"])) as IDBRequest<LocalClaimRow[]>,
      );
      return rows.map((row) => clone(row.record));
    });
  }

  async function tryClaimInputs(input: TryClaimInput): Promise<{ claimIds: string[] }> {
    const now = new Date().toISOString();
    return connection.run([P2PKH_LOCAL_CLAIMS_STORE], "readwrite", async (tx) => {
      const store = tx.objectStore(P2PKH_LOCAL_CLAIMS_STORE);
      const prepared: LocalClaimRow[] = [];
      const ids: string[] = [];
      for (const value of input.inputs) {
        const id = `${input.resourceId}:${value.txid}:${value.vout}`;
        const existing = await idbRequest(store.get(id) as IDBRequest<LocalClaimRow | undefined>);
        if (existing && existing.record.submissionId !== input.submissionId && !["released", "confirmed"].includes(existing.state)) {
          throw new Error(`P2PKH input already claimed: ${value.txid}:${value.vout}`);
        }
        ids.push(id);
        prepared.push(claimRowOf({
          id,
          submissionId: input.submissionId,
          resourceId: input.resourceId,
          publicKeyHex: input.publicKeyHex,
          network: input.network,
          txid: value.txid,
          vout: value.vout,
          ...(Number.isSafeInteger(value.value) && (value.value as number) >= 0 ? { value: value.value as number } : {}),
          state: "active",
          createdAt: existing?.record.createdAt ?? now,
          updatedAt: now,
          outpointKey: `${value.txid}:${value.vout}`,
        }));
      }
      for (const row of prepared) await idbRequest(store.put(row) as IDBRequest<string>);
      return { claimIds: ids };
    });
  }

  async function releaseLocalInputClaims(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    const now = new Date().toISOString();
    await connection.run([P2PKH_LOCAL_CLAIMS_STORE], "readwrite", async (tx) => {
      const store = tx.objectStore(P2PKH_LOCAL_CLAIMS_STORE);
      for (const id of ids) {
        const row = await idbRequest(store.get(id) as IDBRequest<LocalClaimRow | undefined>);
        if (!row) continue;
        const record: P2pkhLocalInputClaim = { ...row.record, state: "released", updatedAt: now };
        await idbRequest(store.put({ ...row, state: "released", record }) as IDBRequest<string>);
      }
    });
  }

  // ---------------------------------------------------------------- protocol
  async function getProtocolSubmission(id: string): Promise<P2pkhProtocolSubmission | undefined> {
    return connection.run([P2PKH_PROTOCOL_SUBMISSIONS_STORE], "readonly", async (tx) => {
      const row = await idbRequest(tx.objectStore(P2PKH_PROTOCOL_SUBMISSIONS_STORE).get(id) as IDBRequest<ProtocolSubmissionRow | undefined>);
      if (!row) return undefined;
      observeProtocol(row);
      return clone(row.record);
    });
  }

  async function listProtocolSubmissions(): Promise<P2pkhProtocolSubmission[]> {
    return connection.run([P2PKH_PROTOCOL_SUBMISSIONS_STORE], "readonly", async (tx) => {
      const rows = await idbRequest(tx.objectStore(P2PKH_PROTOCOL_SUBMISSIONS_STORE).getAll() as IDBRequest<ProtocolSubmissionRow[]>);
      for (const row of rows) observeProtocol(row);
      return rows.map((row) => clone(row.record));
    });
  }

  async function listProtocolSubmissionsByResource(resourceId: string): Promise<P2pkhProtocolSubmission[]> {
    return connection.run([P2PKH_PROTOCOL_SUBMISSIONS_STORE], "readonly", async (tx) => {
      const rows = await idbRequest(
        tx.objectStore(P2PKH_PROTOCOL_SUBMISSIONS_STORE).index("byResource")
          .getAll(IDBKeyRange.bound([resourceId, ""], [resourceId, "\uffff"])) as IDBRequest<ProtocolSubmissionRow[]>,
      );
      for (const row of rows) observeProtocol(row);
      return rows.map((row) => clone(row.record));
    });
  }

  async function putProtocolSubmission(recordIn: P2pkhProtocolSubmission, rawHex?: string): Promise<void> {
    const record = clone(recordIn);
    await connection.run(
      [P2PKH_PROTOCOL_SUBMISSIONS_STORE, P2PKH_LOCAL_CLAIMS_STORE, P2PKH_RAW_TXS_STORE],
      "readwrite",
      async (tx) => {
        const store = tx.objectStore(P2PKH_PROTOCOL_SUBMISSIONS_STORE);
        const existing = await idbRequest(store.get(record.id) as IDBRequest<ProtocolSubmissionRow | undefined>);
        if (existing) {
          if (existing.record.canonicalTxid !== record.canonicalTxid
            || existing.record.publicKeyHex !== record.publicKeyHex
            || existing.record.network !== record.network) {
            throw new Error("Protocol evidence identity changed");
          }
          const observed = observedProtocol.get(record.id);
          if (observed !== undefined && observed !== existing.revision) {
            throw conflict(`Protocol evidence revision conflict: expected ${observed}, actual ${existing.revision}`);
          }
        }
        const claims = tx.objectStore(P2PKH_LOCAL_CLAIMS_STORE);
        const claimRows = await idbRequest(
          claims.index("bySubmission").getAll(IDBKeyRange.bound([record.id, ""], [record.id, "\uffff"])) as IDBRequest<LocalClaimRow[]>,
        );
        const row: ProtocolSubmissionRow = {
          id: record.id, resourceId: record.resourceId, status: record.status,
          canonicalTxid: record.canonicalTxid, revision: (existing?.revision ?? 0) + 1, record,
        };
        await idbRequest(store.put(row) as IDBRequest<string>);
        observeProtocol(row);
        for (const claimRow of claimRows) await idbRequest(claims.delete(claimRow.claimId) as IDBRequest<undefined>);
        for (const claimRow of claimRows) await idbRequest(claims.put(claimRow) as IDBRequest<string>);
        if (rawHex !== undefined) {
          const rawStore = tx.objectStore(P2PKH_RAW_TXS_STORE);
          const raw = await idbRequest(rawStore.get(record.canonicalTxid) as IDBRequest<RawTxRow | undefined>);
          if (!raw) await idbRequest(rawStore.add({ txid: record.canonicalTxid, rawHex }) as IDBRequest<string>);
          else if (raw.rawHex !== rawHex) throw conflict(`Raw transaction for ${record.canonicalTxid} already stored with different bytes`);
        }
      },
    );
  }

  async function removeProtocolSubmission(id: string): Promise<void> {
    await connection.run(
      [P2PKH_PROTOCOL_SUBMISSIONS_STORE, P2PKH_LOCAL_CLAIMS_STORE, P2PKH_RESPONSIBILITY_INPUTS_STORE],
      "readwrite",
      async (tx) => {
        await idbRequest(tx.objectStore(P2PKH_PROTOCOL_SUBMISSIONS_STORE).delete(id) as IDBRequest<undefined>);
        observedProtocol.delete(id);
        const claims = tx.objectStore(P2PKH_LOCAL_CLAIMS_STORE);
        const claimRows = await idbRequest(
          claims.index("bySubmission").getAll(IDBKeyRange.bound([id, ""], [id, "\uffff"])) as IDBRequest<LocalClaimRow[]>,
        );
        for (const claimRow of claimRows) await idbRequest(claims.delete(claimRow.claimId) as IDBRequest<undefined>);
        const resp = tx.objectStore(P2PKH_RESPONSIBILITY_INPUTS_STORE);
        const respKeys = await idbRequest(resp.getAllKeys(IDBKeyRange.bound([id, -1], [id, Number.MAX_SAFE_INTEGER])) as IDBRequest<IDBValidKey[]>);
        for (const key of respKeys) await idbRequest(resp.delete(key) as IDBRequest<undefined>);
      },
    );
  }

  /** 一次性退役清理用的全表协议行（论坛清理在单事务内复核引用后批量删除）。 */
  async function purgeProtocolSubmissions(ids: readonly string[]): Promise<{ deletedClaimIds: string[]; deletedRawTxids: string[]; kept: number }> {
    if (ids.length === 0) {
      const kept = (await listProtocolSubmissions()).length;
      return { deletedClaimIds: [], deletedRawTxids: [], kept };
    }
    const wanted = new Set(ids);
    return connection.run(
      [P2PKH_PROTOCOL_SUBMISSIONS_STORE, P2PKH_LOCAL_CLAIMS_STORE, P2PKH_RESPONSIBILITY_INPUTS_STORE, P2PKH_RAW_TXS_STORE, P2PKH_SIGNED_PAYMENTS_STORE, P2PKH_LOCAL_SUBMISSIONS_STORE],
      "readwrite",
      async (tx) => {
        const protocol = tx.objectStore(P2PKH_PROTOCOL_SUBMISSIONS_STORE);
        const all = await idbRequest(protocol.getAll() as IDBRequest<ProtocolSubmissionRow[]>);
        const hits = all.filter((row) => wanted.has(row.id));
        const candidateTxids = new Set(hits.map((row) => row.canonicalTxid.toLowerCase()));
        const claims = tx.objectStore(P2PKH_LOCAL_CLAIMS_STORE);
        const deletedClaimIds: string[] = [];
        for (const row of hits) {
          const claimRows = await idbRequest(
            claims.index("bySubmission").getAll(IDBKeyRange.bound([row.id, ""], [row.id, "\uffff"])) as IDBRequest<LocalClaimRow[]>,
          );
          for (const claimRow of claimRows) {
            await idbRequest(claims.delete(claimRow.claimId) as IDBRequest<undefined>);
            deletedClaimIds.push(claimRow.claimId);
          }
          const resp = tx.objectStore(P2PKH_RESPONSIBILITY_INPUTS_STORE);
          const respKeys = await idbRequest(resp.getAllKeys(IDBKeyRange.bound([row.id, -1], [row.id, Number.MAX_SAFE_INTEGER])) as IDBRequest<IDBValidKey[]>);
          for (const key of respKeys) await idbRequest(resp.delete(key) as IDBRequest<undefined>);
          await idbRequest(protocol.delete(row.id) as IDBRequest<undefined>);
          observedProtocol.delete(row.id);
        }
        const referenced = new Set<string>();
        for (const row of all) if (!wanted.has(row.id)) referenced.add(row.canonicalTxid.toLowerCase());
        const signedRows = await idbRequest(tx.objectStore(P2PKH_SIGNED_PAYMENTS_STORE).getAll() as IDBRequest<SignedPaymentRow[]>);
        for (const row of signedRows) referenced.add(row.txid.toLowerCase());
        const localRows = await idbRequest(tx.objectStore(P2PKH_LOCAL_SUBMISSIONS_STORE).getAll() as IDBRequest<LocalSubmissionRow[]>);
        for (const row of localRows) if (row.txid) referenced.add(row.txid.toLowerCase());
        const deletedRawTxids: string[] = [];
        const rawStore = tx.objectStore(P2PKH_RAW_TXS_STORE);
        for (const txid of candidateTxids) {
          if (referenced.has(txid)) continue;
          await idbRequest(rawStore.delete(txid) as IDBRequest<undefined>);
          deletedRawTxids.push(txid);
        }
        return { deletedClaimIds, deletedRawTxids, kept: all.length - hits.length };
      },
    );
  }

  async function clearAll(): Promise<void> {
    observedSigned.clear(); observedProtocol.clear(); observedLocal.clear();
    await connection.run(
      [P2PKH_HISTORY_META_STORE, P2PKH_HISTORY_REFS_STORE, P2PKH_SYNC_STATE_STORE, P2PKH_RESOURCES_STORE,
        P2PKH_SIGNED_PAYMENTS_STORE, P2PKH_RAW_TXS_STORE, P2PKH_RESPONSIBILITY_INPUTS_STORE,
        P2PKH_LOCAL_SUBMISSIONS_STORE, P2PKH_PROTOCOL_SUBMISSIONS_STORE, P2PKH_LOCAL_CLAIMS_STORE],
      "readwrite",
      async (tx) => {
        for (const name of [
          P2PKH_HISTORY_META_STORE, P2PKH_HISTORY_REFS_STORE, P2PKH_SYNC_STATE_STORE, P2PKH_RESOURCES_STORE,
          P2PKH_SIGNED_PAYMENTS_STORE, P2PKH_RAW_TXS_STORE, P2PKH_RESPONSIBILITY_INPUTS_STORE,
          P2PKH_LOCAL_SUBMISSIONS_STORE, P2PKH_PROTOCOL_SUBMISSIONS_STORE, P2PKH_LOCAL_CLAIMS_STORE,
        ]) {
          await idbRequest(tx.objectStore(name).clear() as IDBRequest<undefined>);
        }
      },
    );
  }

  return {
    readHistoryEntries,
    replaceHistory,
    listHistoryPage,
    listResources,
    getResource,
    putResource,
    listSyncStates,
    getSyncState,
    putSyncState,
    removeResourceData,
    putRawTx,
    getRawTx,
    putResponsibilityInputs,
    responsibilityInputsFor,
    putSignedPayment,
    getSignedPayment,
    resolveSignedPayment,
    listSignedPaymentsByOwner,
    restoredSignedProtectedInputs,
    restoredLocalProtectedInputs,
    prepareLocalSubmission,
    persistLocalSubmission,
    updateLocalSubmission,
    replaceLocalTransaction,
    getLocalSubmission,
    listLocalTransactions,
    listLocalTransactionsPage,
    abortUnattemptedLocalSubmission,
    reconcileHistoryConfirmed,
    listClaims,
    listClaimsByState,
    listClaimsPage,
    claimsForSubmission,
    tryClaimInputs,
    releaseLocalInputClaims,
    getProtocolSubmission,
    listProtocolSubmissions,
    listProtocolSubmissionsByResource,
    putProtocolSubmission,
    removeProtocolSubmission,
    purgeProtocolSubmissions,
    clearAll,
  };
}

export type P2pkhDatabaseRepository = ReturnType<typeof createP2pkhDatabaseRepository>;
