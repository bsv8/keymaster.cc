// P2PKH 数据库仓储：只经 SqliteDomainClient 按已注册语句访问本域。
//
// 事务契约：每次操作是一个短事务，网络/签名/计算都在事务外；写操作先读到
// 目标行校验预期 revision 或缺失条件，再以单事务提交主表、关系与原文表，
// 等待事务完成才算成功。本仓储不关闭连接（连接归装配调度），dispose 只
// 释放本仓储的观察版本缓存。广播前必须已 await 本仓储落盘（调用方责任）。
import type { SqliteDomainClient, SqliteRow, SqliteStep, SqliteValue } from "@keymaster/contracts";
import { assertCursorQuery, decodePluginCursor, encodePluginCursor } from "@keymaster/runtime/storage";
import type {
  P2pkhKeyResource,
  P2pkhLocalInputClaim,
  P2pkhLocalTransaction,
  P2pkhProtocolSubmission,
  P2pkhTransactionSyncState,
} from "../p2pkhContracts.js";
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

const DOMAIN = "p2pkh";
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

function parseRecord<T>(json: unknown): T { return JSON.parse(String(json)) as T; }

function historyMetaFromRow(row: SqliteRow): HistoryMetaRow {
  return {
    txid: String(row.txid),
    height: Number(row.height),
    ...(row.fee_sat === null || row.fee_sat === undefined ? {} : { feeSat: Number(row.fee_sat) }),
    firstSeenAtMs: Number(row.first_seen_at_ms),
  };
}

function historyPageRow(entry: HistoryMetaRow): P2pkhHistoryPageRow {
  return {
    txid: entry.txid,
    height: entry.height,
    ...(entry.feeSat === undefined ? {} : { fee: entry.feeSat }),
    firstSeenAtMs: entry.firstSeenAtMs,
  };
}

function signedRowFromSql(row: SqliteRow): SignedPaymentRow {
  return {
    paymentId: String(row.payment_id),
    txid: String(row.txid),
    allocationId: String(row.allocation_id),
    status: String(row.status) as SignedPaymentRow["status"],
    ownerPublicKeyHex: String(row.owner_public_key_hex),
    network: String(row.network) as SignedPaymentRow["network"],
    revision: Number(row.revision),
    record: parseRecord<P2pkhSignedRecord>(row.record_json),
  };
}

function localRowFromSql(row: SqliteRow): LocalSubmissionRow {
  return {
    submissionId: String(row.submission_id),
    resourceId: String(row.resource_id),
    txid: String(row.txid),
    localState: String(row.local_state) as LocalSubmissionRow["localState"],
    revision: Number(row.revision),
    record: parseRecord<P2pkhLocalRecord>(row.record_json),
  };
}

function protocolRowFromSql(row: SqliteRow): ProtocolSubmissionRow {
  return {
    id: String(row.id),
    resourceId: String(row.resource_id),
    status: String(row.status) as ProtocolSubmissionRow["status"],
    canonicalTxid: String(row.canonical_txid),
    revision: Number(row.revision),
    record: parseRecord<P2pkhProtocolSubmission>(row.record_json),
  };
}

function claimRowFromSql(row: SqliteRow): LocalClaimRow {
  return {
    claimId: String(row.claim_id),
    submissionId: String(row.submission_id),
    resourceId: String(row.resource_id),
    state: String(row.state) as LocalClaimRow["state"],
    record: parseRecord<P2pkhLocalInputClaim>(row.record_json),
  };
}

function claimParams(row: LocalClaimRow): SqliteValue[] {
  return [row.claimId, row.submissionId, row.resourceId, row.state, JSON.stringify(row.record), row.record.network];
}

function localParams(row: LocalSubmissionRow): SqliteValue[] {
  return [
    row.submissionId, row.resourceId, (row.record.txid ?? row.txid ?? "").toLowerCase(),
    row.localState, row.record.chainResolution, row.revision, JSON.stringify(row.record), row.record.network,
  ];
}

function inputSteps(ownerKey: string, network: "main" | "test", inputs: ReadonlyArray<{ txid: string; vout: number }>): SqliteStep[] {
  return [
    { statementId: "p2pkh.deleteInputsByOwner", params: [ownerKey] },
    ...inputs.map((input, seq) => ({
      statementId: "p2pkh.insertInput",
      params: [ownerKey, seq, input.txid.toLowerCase(), input.vout, network],
    })),
  ];
}

/** resourceId 恒为 `p2pkh:<network>`；据此派生该资源的网络作用域。 */
function networkOfResourceId(resourceId: string): "main" | "test" {
  if (resourceId === "p2pkh:main") return "main";
  if (resourceId === "p2pkh:test") return "test";
  throw new Error(`P2PKH resourceId has no network scope: ${resourceId}`);
}

export function createP2pkhDatabaseRepository(client: SqliteDomainClient) {
  // 本仓储实例观察到的行版本；读时记录、写时比对（显式 CAS 只约束同一实例的往返）。
  const observedSigned = new Map<string, number>();
  const observedProtocol = new Map<string, number>();
  const observedLocal = new Map<string, number>();

  function observeSigned(row: SignedPaymentRow): void { observedSigned.set(row.paymentId, row.revision); }
  function observeProtocol(row: ProtocolSubmissionRow): void { observedProtocol.set(row.id, row.revision); }
  function observeLocal(row: LocalSubmissionRow): void { observedLocal.set(row.submissionId, row.revision); }

  async function getRawTx(network: "main" | "test", txid: string): Promise<string | undefined> {
    const rows = await client.query(DOMAIN, "p2pkh.getRawTx", [network, txid]);
    return rows[0] ? String(rows[0].raw_hex) : undefined;
  }

  async function localRecord(row: LocalSubmissionRow, rawHex?: string): Promise<P2pkhLocalTransaction> {
    return { ...clone(row.record), rawTxHex: rawHex ?? (await getRawTx(row.record.network, row.record.txid)) ?? "" };
  }

  // ------------------------------------------------------------------ history
  async function readHistoryEntries(resourceId: string): Promise<P2pkhHistoryPageRow[]> {
    const rows = await client.query(DOMAIN, "p2pkh.listHistoryJoined", [networkOfResourceId(resourceId), resourceId]);
    return rows.map((row) => historyPageRow(historyMetaFromRow(row)));
  }

  async function replaceHistory(resourceId: string, entries: readonly P2pkhHistoryEntryV1[]): Promise<void> {
    const normalized = entries.map((entry) => ({
      txid: entry.txid.toLowerCase(), height: entry.height,
      ...(entry.fee === undefined ? {} : { fee: entry.fee }),
    }));
    const nextTxids = new Set(normalized.map((entry) => entry.txid));
    const network = networkOfResourceId(resourceId);
    const refRows = await client.query(DOMAIN, "p2pkh.listRefsByResource", [network, resourceId]);
    const existingTxids = new Set(refRows.map((row) => String(row.txid)));
    const union = [...new Set([...existingTxids, ...nextTxids])];
    const metaResults = union.length
      ? await client.transact(DOMAIN, union.map((txid) => ({ statementId: "p2pkh.getHistoryMeta", params: [network, txid] })))
      : [];
    const metaByTxid = new Map<string, HistoryMetaRow>();
    union.forEach((txid, index) => {
      const row = metaResults[index]?.rows[0];
      if (row) metaByTxid.set(txid, historyMetaFromRow(row));
    });
    // 消失引用的剩余计数在写入前读定（同事务内删除后以此判定 meta 可删）。
    const removedTxids = [...existingTxids].filter((txid) => !nextTxids.has(txid));
    const countResults = removedTxids.length
      ? await client.transact(DOMAIN, removedTxids.map((txid) => ({ statementId: "p2pkh.countRefsByTxid", params: [network, txid] })))
      : [];
    const remainingByTxid = new Map(removedTxids.map((txid, index) => [txid, Number(countResults[index]?.rows[0]?.n ?? 0)] as const));

    const nowMs = Date.now();
    const steps: SqliteStep[] = [];
    for (const entry of normalized) {
      const firstSeenAtMs = metaByTxid.get(entry.txid)?.firstSeenAtMs ?? nowMs;
      steps.push({
        statementId: "p2pkh.upsertHistoryMeta",
        params: [network, entry.txid, entry.height, entry.fee ?? null, firstSeenAtMs],
      });
      if (!existingTxids.has(entry.txid)) {
        steps.push({ statementId: "p2pkh.insertHistoryRef", params: [network, resourceId, entry.txid] });
      }
    }
    for (const txid of removedTxids) {
      steps.push({ statementId: "p2pkh.deleteHistoryRef", params: [network, resourceId, txid] });
      if ((remainingByTxid.get(txid) ?? 0) - 1 <= 0) {
        steps.push({ statementId: "p2pkh.deleteHistoryMeta", params: [network, txid] });
      }
    }
    if (steps.length) await client.transact(DOMAIN, steps);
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
    if (input.txid !== undefined) {
      const txid = input.txid.toLowerCase();
      if (payload && payload.lastTxid >= txid) return { items: [] };
      const refs = await client.query(DOMAIN, "p2pkh.getHistoryRef", [networkOfResourceId(input.resourceId), input.resourceId, txid]);
      if (!refs[0]) return { items: [] };
      const metas = await client.query(DOMAIN, "p2pkh.getHistoryMeta", [networkOfResourceId(input.resourceId), txid]);
      if (!metas[0]) return { items: [] };
      return { items: [historyPageRow(historyMetaFromRow(metas[0]))] };
    }
    const keys = await client.query(DOMAIN, "p2pkh.listRefTxidsAfter", [
      networkOfResourceId(input.resourceId), input.resourceId,
      payload?.lastTxid ?? "",
      input.limit + 1,
    ]);
    const pageTxids = keys.map((row) => String(row.txid));
    const hasMore = pageTxids.length > input.limit;
    const metaResults = pageTxids.slice(0, input.limit).length
      ? await client.transact(DOMAIN, pageTxids.slice(0, input.limit).map((txid) => ({ statementId: "p2pkh.getHistoryMeta", params: [networkOfResourceId(input.resourceId), txid] })))
      : [];
    const rows: P2pkhHistoryPageRow[] = [];
    metaResults.forEach((result) => {
      const row = result.rows[0];
      if (row) rows.push(historyPageRow(historyMetaFromRow(row)));
    });
    if (!hasMore || pageTxids.length === 0) return { items: rows };
    const lastTxid = pageTxids[Math.min(input.limit, pageTxids.length) - 1]!;
    return { items: rows, nextCursor: encodePluginCursor({ q: HISTORY_QUERY, resourceId: input.resourceId, lastTxid }) };
  }

  // ---------------------------------------------------------- resources/sync
  async function listResources(): Promise<P2pkhKeyResource[]> {
    const rows = await client.query(DOMAIN, "p2pkh.listResources");
    return rows.map((row) => parseRecord<P2pkhKeyResource>(row.record_json));
  }

  async function getResource(resourceId: string): Promise<P2pkhKeyResource | undefined> {
    const rows = await client.query(DOMAIN, "p2pkh.getResource", [networkOfResourceId(resourceId), resourceId]);
    return rows[0] ? parseRecord<P2pkhKeyResource>(rows[0].record_json) : undefined;
  }

  async function putResource(resource: P2pkhKeyResource): Promise<void> {
    await client.execute(DOMAIN, "p2pkh.upsertResource", [resource.network, resource.resourceId, JSON.stringify(resource)]);
  }

  async function listSyncStates(): Promise<P2pkhTransactionSyncState[]> {
    const rows = await client.query(DOMAIN, "p2pkh.listSyncStates");
    return rows.map((row) => parseRecord<P2pkhTransactionSyncState>(row.record_json));
  }

  async function getSyncState(resourceId: string): Promise<P2pkhTransactionSyncState | undefined> {
    const rows = await client.query(DOMAIN, "p2pkh.getSyncState", [networkOfResourceId(resourceId), resourceId]);
    return rows[0] ? parseRecord<P2pkhTransactionSyncState>(rows[0].record_json) : undefined;
  }

  async function putSyncState(state: P2pkhTransactionSyncState): Promise<void> {
    const record = { ...clone(state), id: state.resourceId };
    await client.execute(DOMAIN, "p2pkh.upsertSyncState", [networkOfResourceId(state.resourceId), state.resourceId, JSON.stringify(record)]);
  }

  async function removeResourceData(resourceId: string): Promise<void> {
    const network = networkOfResourceId(resourceId);
    const refRows = await client.query(DOMAIN, "p2pkh.listRefsByResource", [network, resourceId]);
    const txids = refRows.map((row) => String(row.txid));
    const countResults = txids.length
      ? await client.transact(DOMAIN, txids.map((txid) => ({ statementId: "p2pkh.countRefsByTxid", params: [network, txid] })))
      : [];
    const localRows = await client.query(DOMAIN, "p2pkh.listLocalJoinedByResource", [resourceId]);
    const steps: SqliteStep[] = [
      { statementId: "p2pkh.deleteResource", params: [network, resourceId] },
      { statementId: "p2pkh.deleteSyncState", params: [network, resourceId] },
      { statementId: "p2pkh.deleteHistoryRefsByResource", params: [network, resourceId] },
    ];
    txids.forEach((txid, index) => {
      if (Number(countResults[index]?.rows[0]?.n ?? 0) - 1 <= 0) {
        steps.push({ statementId: "p2pkh.deleteHistoryMeta", params: [network, txid] });
      }
    });
    for (const row of localRows) {
      steps.push({ statementId: "p2pkh.deleteLocalSubmission", params: [String(row.submission_id)] });
      observedLocal.delete(String(row.submission_id));
    }
    steps.push({ statementId: "p2pkh.deleteClaimsByResource", params: [resourceId] });
    await client.transact(DOMAIN, steps);
  }

  // ---------------------------------------------------------------- raw txs
  async function putRawTx(network: "main" | "test", txid: string, rawHex: string): Promise<void> {
    await client.execute(DOMAIN, "p2pkh.insertRawTx", [network, txid, rawHex]);
  }

  async function putResponsibilityInputs(ownerKey: string, network: "main" | "test", inputs: ReadonlyArray<{ txid: string; vout: number }>): Promise<void> {
    await client.transact(DOMAIN, inputSteps(ownerKey, network, inputs));
  }

  async function responsibilityInputsFor(ownerKey: string): Promise<ResponsibilityInputRow[]> {
    const rows = await client.query(DOMAIN, "p2pkh.listInputsByOwner", [ownerKey]);
    return rows.map((row) => ({
      ownerKey: String(row.owner_key),
      seq: Number(row.seq),
      prevTxid: String(row.prev_txid),
      vout: Number(row.vout),
    }));
  }

  // ------------------------------------------------------- signed payments
  async function loadSignedRow(paymentId: string): Promise<SignedPaymentRow | undefined> {
    const rows = await client.query(DOMAIN, "p2pkh.getSignedPayment", [paymentId]);
    return rows[0] ? signedRowFromSql(rows[0]) : undefined;
  }

  async function putSignedPayment(record: P2pkhSignedRecord, rawHex: string): Promise<SignedPaymentRow> {
    const existing = await loadSignedRow(record.plan.paymentId);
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
    await client.transact(DOMAIN, [
      {
        statementId: "p2pkh.insertSignedPayment",
        params: [row.paymentId, row.txid, row.allocationId, row.status, row.ownerPublicKeyHex, row.network, JSON.stringify(row.record)],
      },
      { statementId: "p2pkh.insertRawTx", params: [record.plan.network, record.txid, rawHex] },
      ...inputSteps(record.plan.paymentId, record.plan.network, record.plan.inputs.map((input) => ({ txid: input.txid, vout: input.vout }))),
    ]);
    observeSigned(row);
    return clone(row);
  }

  async function getSignedPayment(paymentId: string): Promise<SignedPaymentRow | undefined> {
    const row = await loadSignedRow(paymentId);
    if (row) observeSigned(row);
    return row ? clone(row) : undefined;
  }

  async function resolveSignedPayment(paymentId: string, status: Exclude<SignedPaymentExact["status"], "unknown">): Promise<void> {
    const row = await loadSignedRow(paymentId);
    if (!row || row.status !== "unknown") return;
    const observed = observedSigned.get(paymentId);
    if (observed !== undefined && observed !== row.revision) {
      throw conflict(`Signed payment ${paymentId} revision conflict: expected ${observed}, actual ${row.revision}`);
    }
    try {
      await client.transact(DOMAIN, [{
        statementId: "p2pkh.updateSignedPayment",
        params: [status, JSON.stringify({ ...row.record, status }), paymentId, row.revision],
        expectChanges: 1,
      }]);
    } catch (error) {
      if ((error as { code?: string })?.code === "storage_conflict") {
        throw conflict(`Signed payment ${paymentId} revision conflict: expected ${observed}, actual ${row.revision}`);
      }
      throw error;
    }
    observeSigned({ ...row, status, revision: row.revision + 1 });
  }

  async function listSignedPaymentsByOwner(ownerPublicKeyHex: string, network: "main" | "test"): Promise<SignedPaymentRow[]> {
    const rows = await client.query(DOMAIN, "p2pkh.listSignedByOwner", [network, ownerPublicKeyHex]);
    const out = rows.map(signedRowFromSql);
    for (const row of out) observeSigned(row);
    return clone(out);
  }

  /** 已签 Connect 付款恢复时仍受保护的输入（status != failed）。 */
  async function restoredSignedProtectedInputs(scope: P2pkhFundingScope): Promise<Set<string>> {
    const restored = new Set<string>();
    const rows = (await listSignedPaymentsByOwner(scope.ownerPublicKeyHex, scope.network))
      .filter((row) => row.status !== "failed");
    if (rows.length === 0) return restored;
    const results = await client.transact(DOMAIN, rows.map((row) => ({
      statementId: "p2pkh.listInputsByOwner",
      params: [row.paymentId],
    })));
    rows.forEach((row, index) => {
      const inputs = results[index]?.rows ?? [];
      if (inputs.length > 0) {
        for (const input of inputs) restored.add(`${String(input.prev_txid)}:${Number(input.vout)}`);
      } else {
        for (const input of row.record.plan.inputs) restored.add(`${input.txid.toLowerCase()}:${input.vout}`);
      }
    });
    return restored;
  }

  /** 普通本地提交未链上收敛前仍受保护的输入（重启恢复用）。 */
  async function restoredLocalProtectedInputs(scope: P2pkhFundingScope): Promise<Set<string>> {
    const restored = new Set<string>();
    const candidates: LocalSubmissionRow[] = [];
    for (const state of ["prepared", "submitting", "local-confirmed", "isolated"] as const) {
      const rows = await client.query(DOMAIN, "p2pkh.listLocalRowsByState", [scope.network, state]);
      for (const row of rows) {
        const local = localRowFromSql(row);
        if (local.record.chainResolution === "chain-confirmed") continue;
        if (local.record.publicKeyHex.toLowerCase() !== scope.ownerPublicKeyHex.toLowerCase() || local.record.network !== scope.network) continue;
        candidates.push(local);
      }
    }
    if (candidates.length === 0) return restored;
    const results = await client.transact(DOMAIN, candidates.map((row) => ({
      statementId: "p2pkh.listInputsByOwner",
      params: [row.submissionId],
    })));
    candidates.forEach((row, index) => {
      const inputs = results[index]?.rows ?? [];
      if (inputs.length > 0) {
        for (const input of inputs) restored.add(`${String(input.prev_txid)}:${Number(input.vout)}`);
      } else {
        for (const key of row.record.inputOutpointKeys) restored.add(key);
      }
    });
    return restored;
  }

  // -------------------------------------------------------- local submissions
  async function loadLocalRow(submissionId: string): Promise<LocalSubmissionRow | undefined> {
    const rows = await client.query(DOMAIN, "p2pkh.getLocalSubmissionRow", [submissionId]);
    return rows[0] ? localRowFromSql(rows[0]) : undefined;
  }

  async function loadClaimRow(claimId: string): Promise<LocalClaimRow | undefined> {
    const rows = await client.query(DOMAIN, "p2pkh.getClaim", [claimId]);
    return rows[0] ? claimRowFromSql(rows[0]) : undefined;
  }

  async function prepareLocalSubmission(input: PrepareLocalInput): Promise<void> {
    const now = new Date().toISOString();
    const rawHex = input.rawHex ?? (input.submission.rawTxHex || undefined);
    const responsibilityKey = input.responsibilityKey ?? input.submission.id;
    const record: P2pkhLocalRecord = {
      ...clone(input.submission), localState: "submitting", chainResolution: "unresolved",
    };
    delete (record as { rawTxHex?: string }).rawTxHex;
    const prepared: LocalClaimRow[] = [];
    for (const claim of input.claims ?? []) {
      const claimId = claim.id || `${claim.resourceId}:${claim.txid}:${claim.vout}`;
      const existing = await loadClaimRow(claimId);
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
    const existingLocal = await loadLocalRow(record.id);
    if (existingLocal && existingLocal.record.txid.toLowerCase() !== record.txid.toLowerCase()) {
      throw conflict(`Local submission ${record.id} already exists with different txid`);
    }
    const steps: SqliteStep[] = prepared.map((row) => ({ statementId: "p2pkh.upsertClaim", params: claimParams(row) }));
    const row: LocalSubmissionRow = {
      submissionId: record.id, resourceId: record.resourceId, txid: record.txid.toLowerCase(),
      localState: record.localState, revision: (existingLocal?.revision ?? 0) + 1, record,
    };
    steps.push({ statementId: "p2pkh.upsertLocalSubmission", params: localParams(row) });
    if (rawHex) steps.push({ statementId: "p2pkh.insertRawTx", params: [record.network, record.txid, rawHex] });
    const inputs = record.inputOutpointKeys.map(parseOutpointKey).filter((r): r is { txid: string; vout: number } => r !== undefined);
    if (inputs.length > 0 || record.inputOutpointKeys.length === 0) {
      steps.push(...inputSteps(responsibilityKey, record.network, inputs));
    }
    await client.transact(DOMAIN, steps);
    observeLocal(row);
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
    const row = await loadLocalRow(input.submissionId);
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
    const steps: SqliteStep[] = [{ statementId: "p2pkh.upsertLocalSubmission", params: localParams(next) }];
    if (input.localState && record.chainResolution !== "chain-confirmed") {
      const claimRows = await client.query(DOMAIN, "p2pkh.listClaimRowsBySubmission", [input.submissionId]);
      for (const claimRow of claimRows.map(claimRowFromSql)) {
        const claim: P2pkhLocalInputClaim = {
          ...claimRow.record,
          state: record.localState === "isolated" ? "isolated" : "active",
          updatedAt: now,
        };
        steps.push({ statementId: "p2pkh.upsertClaim", params: claimParams({ ...claimRow, state: claim.state, record: claim }) });
      }
    }
    await client.transact(DOMAIN, steps);
    observeLocal(next);
  }

  /** 整体替换一条本地提交记录（保留调用方给出的生命周期字段，原文单独存）。 */
  async function replaceLocalTransaction(row: P2pkhLocalTransaction): Promise<void> {
    const { rawTxHex, ...record } = row;
    const existing = await loadLocalRow(row.id);
    const next: LocalSubmissionRow = {
      submissionId: row.id, resourceId: row.resourceId, txid: row.txid.toLowerCase(),
      localState: row.localState, revision: (existing?.revision ?? 0) + 1, record: clone(record),
    };
    const steps: SqliteStep[] = [{ statementId: "p2pkh.upsertLocalSubmission", params: localParams(next) }];
    if (rawTxHex) steps.push({ statementId: "p2pkh.insertRawTx", params: [row.network, row.txid, rawTxHex] });
    const inputs = row.inputOutpointKeys.map(parseOutpointKey).filter((v): v is { txid: string; vout: number } => v !== undefined);
    steps.push(...inputSteps(row.id, row.network, inputs));
    await client.transact(DOMAIN, steps);
    observeLocal(next);
  }

  async function getLocalSubmission(submissionId: string): Promise<P2pkhLocalTransaction | undefined> {
    const row = await loadLocalRow(submissionId);
    if (!row) return undefined;
    observeLocal(row);
    return localRecord(row);
  }

  function joinedLocalRecord(row: SqliteRow): P2pkhLocalTransaction {
    const local = localRowFromSql(row);
    observeLocal(local);
    return {
      ...clone(local.record),
      rawTxHex: row.raw_hex_or_null === null || row.raw_hex_or_null === undefined ? "" : String(row.raw_hex_or_null),
    };
  }

  async function listLocalTransactions(resourceId?: string, limit?: number): Promise<P2pkhLocalTransaction[]> {
    const rows = resourceId
      ? await client.query(DOMAIN, "p2pkh.listLocalJoinedByResource", [resourceId])
      : await client.query(DOMAIN, "p2pkh.listLocalJoined");
    const sliced = limit ? rows.slice(0, limit) : rows;
    return sliced.map(joinedLocalRecord);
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
    const lastSubmissionId = payload?.lastSubmissionId ?? "";
    const rows = txid !== undefined
      ? await client.query(DOMAIN, input.includeResolved ? "p2pkh.listLocalPageResolvedByTxid" : "p2pkh.listLocalPageByTxid", [
          input.resourceId, lastSubmissionId, txid, input.limit + 1,
        ])
      : await client.query(DOMAIN, input.includeResolved ? "p2pkh.listLocalPageResolved" : "p2pkh.listLocalPage", [
          input.resourceId, lastSubmissionId, input.limit + 1,
        ]);
    const collected = rows.map(joinedLocalRecord);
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
    const row = await loadLocalRow(input.submissionId);
    if (!row) return;
    const { record } = row;
    const attempts = Array.isArray(record.attempts) ? record.attempts : [];
    if (record.chainResolution !== "unresolved" || attempts.length > 0 || (record.localState !== "prepared" && record.localState !== "submitting")) return;
    const claimRows = await client.query(DOMAIN, "p2pkh.listClaimRowsBySubmission", [input.submissionId]);
    const steps: SqliteStep[] = [{ statementId: "p2pkh.deleteLocalSubmission", params: [input.submissionId] }];
    for (const claimRow of claimRows.map(claimRowFromSql)) {
      if (claimRow.resourceId === record.resourceId) {
        steps.push({ statementId: "p2pkh.deleteClaim", params: [claimRow.claimId] });
      }
    }
    steps.push({ statementId: "p2pkh.deleteInputsByOwner", params: [input.submissionId] });
    await client.transact(DOMAIN, steps);
    observedLocal.delete(input.submissionId);
  }

  async function reconcileHistoryConfirmed(resourceId: string, confirmedTxids: ReadonlySet<string>): Promise<void> {
    const now = new Date().toISOString();
    const rows = await client.query(DOMAIN, "p2pkh.listLocalJoinedByResource", [resourceId]);
    const steps: SqliteStep[] = [];
    for (const sqlRow of rows) {
      const row = localRowFromSql(sqlRow);
      const record = clone(row.record);
      if (record.chainResolution === "chain-confirmed") continue;
      if (!confirmedTxids.has(record.txid.toLowerCase())) continue;
      record.chainResolution = "chain-confirmed";
      record.confirmedHistoryId = `${resourceId}:${record.txid.toLowerCase()}`;
      record.resolvedAt = now;
      record.updatedAt = now;
      const next: LocalSubmissionRow = { ...row, revision: row.revision + 1, record };
      steps.push({ statementId: "p2pkh.upsertLocalSubmission", params: localParams(next) });
      observeLocal(next);
      const claimRows = await client.query(DOMAIN, "p2pkh.listClaimRowsBySubmission", [record.id]);
      for (const claimRow of claimRows.map(claimRowFromSql)) {
        const claim: P2pkhLocalInputClaim = { ...claimRow.record, state: "confirmed", updatedAt: now };
        steps.push({ statementId: "p2pkh.upsertClaim", params: claimParams({ ...claimRow, state: "confirmed", record: claim }) });
      }
    }
    if (steps.length) await client.transact(DOMAIN, steps);
  }

  // ------------------------------------------------------------------- claims
  function claimRowOf(record: P2pkhLocalInputClaim): LocalClaimRow {
    return { claimId: record.id, submissionId: record.submissionId, resourceId: record.resourceId, state: record.state, record: clone(record) };
  }

  async function listClaims(input?: { resourceId?: string; limit?: number }): Promise<P2pkhLocalInputClaim[]> {
    const rows = input?.resourceId
      ? await client.query(DOMAIN, "p2pkh.listClaimsByResource", [input.resourceId])
      : await client.query(DOMAIN, "p2pkh.listClaimsAll");
    const sliced = input?.limit ? rows.slice(0, input.limit) : rows;
    return sliced.map((row) => parseRecord<P2pkhLocalInputClaim>(row.record_json));
  }

  async function listClaimsByState(network: "main" | "test", states: readonly P2pkhLocalInputClaim["state"][]): Promise<P2pkhLocalInputClaim[]> {
    const out: P2pkhLocalInputClaim[] = [];
    for (const state of states) {
      const rows = await client.query(DOMAIN, "p2pkh.listClaimsByState", [network, state]);
      for (const row of rows) out.push(parseRecord<P2pkhLocalInputClaim>(row.record_json));
    }
    return out;
  }

  async function listClaimsPage(input: { resourceId: string; cursor?: string; limit: number }): Promise<CursorPage<P2pkhLocalInputClaim>> {
    const payload = input.cursor === undefined
      ? undefined
      : decodePluginCursor<{ q: string; resourceId: string; lastClaimId: string }>(input.cursor);
    if (payload) {
      assertCursorQuery(payload, CLAIM_QUERY);
      if (payload.resourceId !== input.resourceId) throw new Error("P2PKH query cursor is no longer valid");
    }
    const rows = await client.query(DOMAIN, "p2pkh.listClaimRowsPage", [
      input.resourceId,
      payload?.lastClaimId ?? "",
      input.limit + 1,
    ]);
    const page = rows.slice(0, input.limit).map(claimRowFromSql);
    const items = page.map((row) => clone(row.record));
    if (rows.length <= input.limit) return { items };
    return { items, nextCursor: encodePluginCursor({ q: CLAIM_QUERY, resourceId: input.resourceId, lastClaimId: page[page.length - 1]!.claimId }) };
  }

  async function claimsForSubmission(submissionId: string): Promise<P2pkhLocalInputClaim[]> {
    const rows = await client.query(DOMAIN, "p2pkh.listClaimRowsBySubmission", [submissionId]);
    return rows.map((row) => parseRecord<P2pkhLocalInputClaim>(row.record_json));
  }

  async function tryClaimInputs(input: TryClaimInput): Promise<{ claimIds: string[] }> {
    const now = new Date().toISOString();
    const prepared: LocalClaimRow[] = [];
    const ids: string[] = [];
    for (const value of input.inputs) {
      const id = `${input.resourceId}:${value.txid}:${value.vout}`;
      const existing = await loadClaimRow(id);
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
    if (prepared.length) {
      await client.transact(DOMAIN, prepared.map((row) => ({ statementId: "p2pkh.upsertClaim", params: claimParams(row) })));
    }
    return { claimIds: ids };
  }

  async function releaseLocalInputClaims(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    const now = new Date().toISOString();
    const steps: SqliteStep[] = [];
    for (const id of ids) {
      const row = await loadClaimRow(id);
      if (!row) continue;
      const record: P2pkhLocalInputClaim = { ...row.record, state: "released", updatedAt: now };
      steps.push({ statementId: "p2pkh.upsertClaim", params: claimParams({ ...row, state: "released", record }) });
    }
    if (steps.length) await client.transact(DOMAIN, steps);
  }

  // ---------------------------------------------------------------- protocol
  async function loadProtocolRow(id: string): Promise<ProtocolSubmissionRow | undefined> {
    const rows = await client.query(DOMAIN, "p2pkh.getProtocolRow", [id]);
    return rows[0] ? protocolRowFromSql(rows[0]) : undefined;
  }

  async function getProtocolSubmission(id: string): Promise<P2pkhProtocolSubmission | undefined> {
    const row = await loadProtocolRow(id);
    if (!row) return undefined;
    observeProtocol(row);
    return clone(row.record);
  }

  async function listProtocolSubmissions(): Promise<P2pkhProtocolSubmission[]> {
    const rows = await client.query(DOMAIN, "p2pkh.listProtocolAll");
    const out = rows.map(protocolRowFromSql);
    for (const row of out) observeProtocol(row);
    return out.map((row) => clone(row.record));
  }

  async function listProtocolSubmissionsByResource(resourceId: string): Promise<P2pkhProtocolSubmission[]> {
    const rows = await client.query(DOMAIN, "p2pkh.listProtocolByResource", [resourceId]);
    const out = rows.map(protocolRowFromSql);
    for (const row of out) observeProtocol(row);
    return out.map((row) => clone(row.record));
  }

  async function putProtocolSubmission(recordIn: P2pkhProtocolSubmission, rawHex?: string): Promise<void> {
    const record = clone(recordIn);
    const existing = await loadProtocolRow(record.id);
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
    if (rawHex !== undefined) {
      const raw = await getRawTx(record.network, record.canonicalTxid);
      if (raw !== undefined && raw !== rawHex) {
        throw conflict(`Raw transaction for ${record.canonicalTxid} already stored with different bytes`);
      }
    }
    const row: ProtocolSubmissionRow = {
      id: record.id, resourceId: record.resourceId, status: record.status,
      canonicalTxid: record.canonicalTxid, revision: (existing?.revision ?? 0) + 1, record,
    };
    const steps: SqliteStep[] = [{
      statementId: "p2pkh.upsertProtocolSubmission",
      params: [row.id, row.resourceId, row.status, row.canonicalTxid, row.revision, JSON.stringify(row.record), record.network],
    }];
    // 旧实现在此快照 claim 行（delete+put 同行，净效果为不变）；SQL 侧 claim 行
    // 已是该 submission 的当前快照，无需重写。
    if (rawHex !== undefined) steps.push({ statementId: "p2pkh.insertRawTx", params: [record.network, record.canonicalTxid, rawHex] });
    await client.transact(DOMAIN, steps);
    observeProtocol(row);
  }

  async function removeProtocolSubmission(id: string): Promise<void> {
    await client.transact(DOMAIN, [
      { statementId: "p2pkh.deleteProtocolSubmission", params: [id] },
      { statementId: "p2pkh.deleteClaimsBySubmission", params: [id] },
      { statementId: "p2pkh.deleteInputsByOwner", params: [id] },
    ]);
    observedProtocol.delete(id);
  }

  /** 一次性退役清理用的全表协议行（论坛清理在单事务内复核引用后批量删除）。 */
  async function purgeProtocolSubmissions(ids: readonly string[]): Promise<{ deletedClaimIds: string[]; deletedRawTxids: string[]; kept: number }> {
    if (ids.length === 0) {
      const kept = (await listProtocolSubmissions()).length;
      return { deletedClaimIds: [], deletedRawTxids: [], kept };
    }
    const wanted = new Set(ids);
    const allRows = await client.query(DOMAIN, "p2pkh.listProtocolAll");
    const all = allRows.map(protocolRowFromSql);
    const hits = all.filter((row) => wanted.has(row.id));
    const candidateKeys = new Set(hits.map((row) => `${row.record.network}:${row.canonicalTxid.toLowerCase()}`));
    const deletedClaimIds: string[] = [];
    const steps: SqliteStep[] = [];
    for (const row of hits) {
      const claimRows = await client.query(DOMAIN, "p2pkh.listClaimRowsBySubmission", [row.id]);
      deletedClaimIds.push(...claimRows.map((r) => String(r.claim_id)));
      steps.push(
        { statementId: "p2pkh.deleteClaimsBySubmission", params: [row.id] },
        { statementId: "p2pkh.deleteInputsByOwner", params: [row.id] },
        { statementId: "p2pkh.deleteProtocolSubmission", params: [row.id] },
      );
      observedProtocol.delete(row.id);
    }
    const referenced = new Set<string>();
    for (const row of all) if (!wanted.has(row.id)) referenced.add(`${row.record.network}:${row.canonicalTxid.toLowerCase()}`);
    for (const row of await client.query(DOMAIN, "p2pkh.listSignedTxids")) referenced.add(`${String(row.network)}:${String(row.txid).toLowerCase()}`);
    for (const row of await client.query(DOMAIN, "p2pkh.listLocalTxids")) referenced.add(`${String(row.network)}:${String(row.txid).toLowerCase()}`);
    const deletedRawTxids: string[] = [];
    for (const key of candidateKeys) {
      if (referenced.has(key)) continue;
      const at = key.indexOf(":");
      const network = key.slice(0, at) as "main" | "test";
      const txid = key.slice(at + 1);
      steps.push({ statementId: "p2pkh.deleteRawTx", params: [network, txid] });
      deletedRawTxids.push(txid);
    }
    if (steps.length) await client.transact(DOMAIN, steps);
    return { deletedClaimIds, deletedRawTxids, kept: all.length - hits.length };
  }

  async function clearAll(network: "main" | "test"): Promise<void> {
    observedSigned.clear(); observedProtocol.clear(); observedLocal.clear();
    await client.transact(DOMAIN, [
      { statementId: "p2pkh.clearHistoryMeta", params: [network] },
      { statementId: "p2pkh.clearHistoryRefs", params: [network] },
      { statementId: "p2pkh.clearSyncState", params: [network] },
      { statementId: "p2pkh.clearResources", params: [network] },
      { statementId: "p2pkh.clearSignedPayments", params: [network] },
      { statementId: "p2pkh.clearRawTxs", params: [network] },
      { statementId: "p2pkh.clearResponsibilityInputs", params: [network] },
      { statementId: "p2pkh.clearLocalSubmissions", params: [network] },
      { statementId: "p2pkh.clearProtocolSubmissions", params: [network] },
      { statementId: "p2pkh.clearLocalClaims", params: [network] },
    ]);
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
