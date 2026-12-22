// BitFS 买卖会话的 Keymaster 自有状态机存储。
//
// 与 BitFSProtocol 的边界：SDK 只返回普通 evidence 和 exact bytes；本文件
// 记录应用进度、恢复 fence 和证据引用，不序列化 SDK 实例。

import { traceBitfs } from "./debug.js";
import { encodePluginCursor, decodePluginCursor } from "@keymaster/runtime/storage";
import type { SqliteDomainClient, SqliteStep, SqliteValue } from "@keymaster/contracts";
import { dbConflict, isDbConflict } from "../storage/rowStore.js";

const DOMAIN = "bitfs";

const SESSION_ID = /^[0-9a-z][0-9a-z._-]{0,127}$/u;
const HASH_HEX = /^[0-9a-f]{64}$/u;
const PUBLIC_KEY_HEX = /^(02|03)[0-9a-f]{64}$/u;
const RUNTIME_INSTANCE_ID = /^[0-9A-Za-z._-]{1,128}$/u;

/** 可持久化的买方阶段。 */
export type BitfsBuyerPhase =
  | "discovering"
  | "quote-selected"
  | "opening-presign"
  | "funding-prepared"
  | "funding-unknown"
  | "funded"
  | "request-prepared"
  | "delivery-verified"
  | "content-committing"
  | "payment-unknown"
  | "close-required"
  | "close-requested"
  | "close-unknown"
  /** 开池尚未由卖方 Kind 3 完成；取消流程正在释放未派发的资金预留。 */
  | "cancel-opening"
  /** 买方已持久化取消意图，正在发送或等待 Kind 13。 */
  | "cancel-closing-pool"
  /** 取消关池结果暂时未知；恢复时只能重用原关池交易。 */
  | "cancel-close-unknown"
  /** 费用池已关闭且余款已由账本确认回收。 */
  | "cancelled"
  /** 已按到期锁验证并固定买方退款交易。 */
  | "refund-ready"
  /** 到期退款交易的广播或链上观察结果尚未确定。 */
  | "refund-unknown"
  /** 到期退款已被观察，余款已由专款账本确认回收。 */
  | "refunded"
  | "completed"
  | "arbitration-retrieval"
  | "failed";

/** 可持久化的卖方阶段。 */
export type BitfsSellerPhase =
  | "quoted"
  | "opening-presigned"
  | "funded"
  | "delivery-prepared"
  | "payment-signing"
  | "payment-unknown"
  | "paid"
  | "close-unknown"
  | "closed"
  | "arbitration-prepared"
  | "arbitration-payment-unknown"
  | "failed";

/** 独立保存的 exact 报文/交易/证据字节的稳定名称。 */
type BitfsFixedEvidenceName =
  | "arbitration-endpoint" | "arbitration-sign-digest" | "arbitration-signature"
  | "kind1-quote"
  | "kind2-opening-request"
  | "kind3-opening-response"
  | "kind4-funding-delivery"
  | "kind5-content-request"
  | "kind6-content-delivery"
  | "kind7-payment-update"
  | "kind8-arbitration-request"
  | "kind9-arbitration-response"
  | "kind10-retrieval-request"
  | "kind11-retrieval-response"
  | "kind12-close-request"
  | "kind13-close-response"
  /** Kind 12 关池交易的签名摘要；存在摘要但缺签名时恢复路径禁止重签。 */
  | "kind12-close-sign-digest"
  /** Kind 12 关池交易已返回的卖方签名。 */
  | "kind12-close-signature"
  /** Kind 12 使用的最新本地 Kind 5/7 序号和累计金额绑定。 */
  | "kind12-close-binding"
  | "funding-transaction"
  /** 开池前固定金额、仲裁方与退款规则，恢复时禁止改绑。 */
  | "opening-configuration"
  | "replacement-configuration"
  /** ChannelProtocol 中需求的真实 message_id，用于恢复报价关联。 */
  | "hash-request-message-id"
  /** 从已验签 Kind 1 导出的静态报价摘要，供旧任务视图显示。 */
  | "quote-summary"
  /** 旧版本误加的采购上限；只保留历史读取兼容，不参与新采购或调度。 */
  | "pool-content-limit"
  /** 用户启动购买时固定的本文件完整 Block 价格上限（聪）。 */
  | "file-price-limit"
  | "latest-payment-transaction"
  /** 报价验签后固定的入库元信息；Worker 重启后不依赖已过期报价恢复提交。 */
  | "purchase-manifest"
  /** 同 Seed 多卖家下载计划的固定池预算与调度优先级。 */
  | "download-plan"
  | "close-transaction"
  | "refund-transaction"
  | "arbitrated-payment-transaction"
  | "opening-evidence"
  | "pool-evidence"
  | "delivery-evidence";

/** 多批交付按 PaymentAuthorizationID 建立独立 exact 证据，不会覆盖上一轮。 */
export type BitfsEvidenceName = BitfsFixedEvidenceName
  | `kind2-sign-digest-${string}`
  | `kind2-signature-${string}`
  | `kind5-sign-digest-${string}`
  | `kind5-signature-${string}`
  | `kind12-close-sign-digest-${string}`
  | `kind12-close-signature-${string}`
  | `kind1-request-quote-${string}`
  | `kind5-content-request-${string}`
  | `delivery-verified-at-${string}`
  | `kind6-content-delivery-${string}`
  | `kind7-payment-update-${string}`
  | `kind7-payment-sign-digest-${string}`
  | `kind7-payment-signature-${string}`
  | `latest-payment-transaction-${string}`
  /** 按付款授权 ID 保存已付款 Block 的传输速度样本。 */
  | `seller-speed-sample-${string}`
  | `kind10-retrieval-request-${string}` | `kind11-retrieval-response-${string}`;

export interface BitfsSessionRecord {
  /** 应用会话编号，不是 SDK 对象 ID。 */
  sessionId: string;
  /** 本会话的协议角色。 */
  role: "buyer" | "seller";
  /** 当前 Key 的压缩公钥。 */
  ownerPublicKeyHex: string;
  /** 对端压缩公钥。 */
  counterpartyPublicKeyHex: string;
  /** 本次买卖绑定的 Seed Hash。 */
  seedHashHex: string;
  /** 创建会话时的 Worker generation 记录；本次异步请求另由 Coordinator 当前 generation 拦截迟到结果。 */
  generation: number;
  /** 卖方运行实例标识；旧实例不得在重启后继续写入已接管会话。 */
  runtimeInstanceId?: string;
  /** 买方或卖方阶段。 */
  phase: BitfsBuyerPhase | BitfsSellerPhase;
  /** 已可靠写入的证据文件名。 */
  evidence: BitfsEvidenceName[];
  /** 当前需对账的 canonical txid。 */
  pendingTxid?: string;
  /** 当前唯一等待交付/付款处理的 PaymentAuthorizationID。 */
  pendingAuthorizationId?: string;
  /** 下一个时间截止点，UTC Unix 秒字符串。 */
  deadlineUnixSeconds?: string;
  /** 退款模板高度锁或时间锁数值。 */
  refundLockTime?: number;
  /** 记录修订号；每次 CAS 更新加一。 */
  revision: number;
  /** 首次创建时间；历史记录未知时不伪造。 */
  createdAt?: string;
  /** 最后更新时间，UTC ISO-8601。 */
  updatedAt: string;
  /** 稳定失败分类；不包含协议字节。 */
  failureCode?: string;
  /** 失败时可向用户展示的具体原因，保留在该次购买详情中。 */
  failureMessage?: string;
  /** 被新采购接替后仅允许旧资金恢复，不能继续请求内容。 */
  replacedBySessionId?: string;
  /** 会话所属网络（创建时盖章；恢复只续用当前网络的会话）。 */
  network?: "main" | "test";
}

export interface BitfsSessionJournal {
  /** 仅当会话不存在时创建。 */
  create(record: Omit<BitfsSessionRecord, "revision" | "updatedAt" | "evidence"> & { evidence?: BitfsEvidenceName[] }, nowMs: number): Promise<BitfsSessionRecord>;
  /** 读取会话记录。 */
  get(sessionId: string): Promise<BitfsSessionRecord | undefined>;
  /** 按 revision + Provider ETag 原子推进阶段。 */
  update(sessionId: string, expectedRevision: number, patch: Partial<Pick<BitfsSessionRecord, "phase" | "pendingTxid" | "pendingAuthorizationId" | "deadlineUnixSeconds" | "refundLockTime" | "failureCode" | "failureMessage" | "replacedBySessionId" | "generation" | "runtimeInstanceId">>, nowMs: number): Promise<BitfsSessionRecord>;
  /** 先以 create-only 保存 exact bytes，回读一致后再把引用加入会话。 */
  putEvidence(sessionId: string, expectedRevision: number, name: BitfsEvidenceName, bytes: Uint8Array, nowMs: number): Promise<BitfsSessionRecord>;
  /** 读取 exact evidence 防御性副本。 */
  getEvidence(sessionId: string, name: BitfsEvidenceName): Promise<Uint8Array | undefined>;
  /** 分页扫描恢复记录。 */
  list(): Promise<BitfsSessionRecord[]>;
  /** 按角色/阶段/Seed 索引分页扫描恢复记录（不读证据字节）。 */
  listPage(input: BitfsSessionListPageInput): Promise<BitfsSessionListPage>;
}

export interface BitfsSessionListPageInput {
  role?: "buyer" | "seller";
  phase?: string;
  seedHashHex?: string;
  cursor?: string;
  limit?: number;
}

export interface BitfsSessionListPage {
  sessions: BitfsSessionRecord[];
  nextCursor?: string;
}

type SessionRow = Record<string, unknown>;

function recordFromRow(row: SessionRow, evidence: readonly string[]): BitfsSessionRecord {
  const opt = (key: string): string | undefined => row[key] === null || row[key] === undefined ? undefined : String(row[key]);
  return cleanSessionRecord({
    sessionId: String(row.session_id),
    role: String(row.role) as BitfsSessionRecord["role"],
    ownerPublicKeyHex: String(row.owner_public_key_hex),
    counterpartyPublicKeyHex: String(row.counterparty_public_key_hex),
    seedHashHex: String(row.seed_hash),
    generation: Number(row.generation),
    runtimeInstanceId: opt("runtime_instance_id"),
    phase: String(row.phase) as BitfsSessionRecord["phase"],
    evidence: [...evidence] as BitfsEvidenceName[],
    pendingTxid: opt("pending_txid"),
    pendingAuthorizationId: opt("pending_authorization_id"),
    deadlineUnixSeconds: opt("deadline_unix_seconds"),
    refundLockTime: row.refund_lock_time === null || row.refund_lock_time === undefined ? undefined : Number(row.refund_lock_time),
    revision: Number(row.revision),
    createdAt: opt("created_at"),
    updatedAt: new Date(Number(row.updated_at_ms)).toISOString(),
    failureCode: opt("failure_code"),
    failureMessage: opt("failure_message"),
    replacedBySessionId: opt("replaced_by_session_id"),
    network: opt("network") as BitfsSessionRecord["network"],
  });
}

function cleanSessionRecord(record: BitfsSessionRecord): BitfsSessionRecord {
  const out: Record<string, unknown> = { ...(record as unknown as Record<string, unknown>) };
  for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
  return out as unknown as BitfsSessionRecord;
}

export function createBitfsSessionJournal(client: SqliteDomainClient, network?: () => "main" | "test"): BitfsSessionJournal {
  const stampNetwork = (preferred?: "main" | "test"): "main" | "test" => {
    const stamped = preferred ?? network?.();
    if (stamped !== "main" && stamped !== "test") throw new Error("BitFS 会话网络不可用，拒绝落库");
    return stamped;
  };
  const listNetwork = (): "main" | "test" | null => network?.() ?? null;
  const rowParams = (record: BitfsSessionRecord): SqliteValue[] => [
    record.sessionId, record.role, record.phase, Date.parse(record.updatedAt),
    record.seedHashHex, record.ownerPublicKeyHex, record.counterpartyPublicKeyHex,
    record.generation, record.runtimeInstanceId ?? null, record.pendingTxid ?? null,
    record.pendingAuthorizationId ?? null, record.deadlineUnixSeconds ?? null,
    record.refundLockTime ?? null, record.revision, record.createdAt ?? null,
    record.failureCode ?? null, record.failureMessage ?? null, record.replacedBySessionId ?? null,
    stampNetwork(record.network),
  ];
  const evidenceSteps = (record: BitfsSessionRecord): SqliteStep[] => [
    { statementId: "bitfs.deleteSessionEvidenceNames", params: [record.sessionId] },
    ...record.evidence.map((name, ord) => ({
      statementId: "bitfs.insertSessionEvidenceName",
      params: [record.sessionId, ord, name] as SqliteValue[],
    })),
  ];
  const readRecord = async (id: string): Promise<BitfsSessionRecord | undefined> => {
    const rows = await client.query(DOMAIN, "bitfs.getSession", [id]);
    if (rows[0] === undefined) return undefined;
    const evidenceRows = await client.query(DOMAIN, "bitfs.listSessionEvidenceNames", [id]);
    return parseRecoveredFields(recordFromRow(rows[0], evidenceRows.map((row) => String(row.name))));
  };
  const readRecords = async (rows: readonly SessionRow[]): Promise<BitfsSessionRecord[]> => {
    if (!rows.length) return [];
    const evidenceRows = await client.query(DOMAIN, "bitfs.listSessionEvidenceNamesAll");
    const bySession = new Map<string, string[]>();
    for (const row of evidenceRows) {
      const id = String(row.session_id);
      (bySession.get(id) ?? bySession.set(id, []).get(id)!).push(String(row.name));
    }
    return rows.map((row) => parseRecoveredFields(recordFromRow(row, bySession.get(String(row.session_id)) ?? [])));
  };
  const conflictError = () => new Error("BitFS 会话修订冲突");

  return {
    async create(input, nowMs) {
      const record = { ...input, network: stampNetwork(input.network), evidence: uniqueEvidence(input.evidence ?? []), revision: 1, createdAt: iso(nowMs), updatedAt: iso(nowMs) };
      if (await readRecord(record.sessionId) !== undefined) throw dbConflict("BitFS 会话已存在");
      try {
        await client.transact(DOMAIN, [
          { statementId: "bitfs.insertSession", params: rowParams(record), expectChanges: 1 },
          ...evidenceSteps(record),
        ]);
      } catch (error) {
        if (await readRecord(record.sessionId).catch(() => undefined) !== undefined) throw dbConflict("BitFS 会话已存在");
        throw error;
      }
      const created = parseRecoveredFields(record);
      traceBitfs("journal.session.committed", () => ({ record: created }));
      return created;
    },
    async get(sessionId) {
      return readRecord(sessionId);
    },
    async update(sessionId, expectedRevision, patch, nowMs) {
      try {
        const current = await readRecord(sessionId);
        if (!current || current.revision !== expectedRevision) throw conflictError();
        const next: BitfsSessionRecord = { ...current, ...patch, revision: nextRevision(current.revision), updatedAt: iso(nowMs) };
        try {
          await client.transact(DOMAIN, [{
            statementId: "bitfs.upsertSessionCas",
            params: [...rowParams(next), expectedRevision],
            expectChanges: 1,
          }, ...evidenceSteps(next)]);
        } catch (error) {
          if (isDbConflict(error)) throw conflictError();
          throw error;
        }
        traceBitfs("journal.session.committed", () => ({ record: next }));
        return parseRecoveredFields(next);
      } catch (error) {
        traceBitfs("journal.session.failed", () => ({ sessionId, revision: expectedRevision, error }));
        throw error;
      }
    },
    async putEvidence(sessionId, expectedRevision, name, bytes, nowMs) {
      if (bytes.byteLength === 0) throw new TypeError("BitFS 证据字节不能为空");
      const current = await readRecord(sessionId);
      if (!current || current.revision !== expectedRevision) throw conflictError();
      const priorRows = await client.query(DOMAIN, "bitfs.getEvidence", [sessionId, name]);
      const prior = priorRows[0]?.bytes instanceof Uint8Array ? (priorRows[0].bytes as Uint8Array) : undefined;
      if (prior && !equal(prior, bytes)) throw new Error("BitFS 证据名已绑定不同 exact bytes");
      const next: BitfsSessionRecord = {
        ...current,
        evidence: uniqueEvidence([...current.evidence, name]),
        revision: nextRevision(current.revision),
        updatedAt: iso(nowMs),
      };
      const steps: SqliteStep[] = [];
      if (!prior) steps.push({ statementId: "bitfs.upsertEvidence", params: [sessionId, name, bytes.slice()] });
      steps.push({
        statementId: "bitfs.upsertSessionCas",
        params: [...rowParams(next), expectedRevision],
        expectChanges: 1,
      }, ...evidenceSteps(next));
      try {
        await client.transact(DOMAIN, steps);
      } catch (error) {
        if (isDbConflict(error)) throw conflictError();
        throw error;
      }
      traceBitfs("journal.evidence.committed", () => ({ sessionId, name, revision: expectedRevision, byteLength: bytes.byteLength, reused: Boolean(prior) }));
      return parseRecoveredFields(next);
    },
    async getEvidence(sessionId, name) {
      const rows = await client.query(DOMAIN, "bitfs.getEvidence", [sessionId, name]);
      const bytes = rows[0]?.bytes;
      return bytes instanceof Uint8Array ? bytes.slice() : undefined;
    },
    async list() {
      const net = listNetwork();
      const rows = await client.query(DOMAIN, "bitfs.listSessionsAll", [net, net]);
      const records = await readRecords(rows);
      return records.sort((left, right) => left.sessionId.localeCompare(right.sessionId));
    },
    async listPage(input) {
      const limit = input.limit === undefined ? 200 : Math.min(1000, Math.max(1, Math.floor(input.limit)));
      const queryId = JSON.stringify([input.role ?? null, input.phase ?? null, input.seedHashHex ?? null]);
      let afterKey: unknown[] | undefined;
      if (input.cursor !== undefined) {
        const cursor = decodePluginCursor<{ q: string; k: unknown[] }>(input.cursor);
        if (cursor.q !== queryId || !Array.isArray(cursor.k)) throw new Error("BitFS 会话分页游标与本次查询不一致");
        afterKey = cursor.k;
      }
      type SessionSqlRow = { session_id: string; role: string; phase: string; updated_at_ms: unknown; seed_hash: string } & Record<string, unknown>;
      let rows: SessionSqlRow[];
      let keyOf: (row: SessionSqlRow) => unknown[];
      if (input.seedHashHex !== undefined) {
        rows = await client.query(DOMAIN, "bitfs.listSessionsBySeed", [
          listNetwork(), listNetwork(), input.seedHashHex, afterKey === undefined ? "" : String(afterKey[1] ?? ""), limit + 1,
        ]) as SessionSqlRow[];
        keyOf = (row) => [row.seed_hash, row.session_id];
      } else if (input.role !== undefined && input.phase !== undefined) {
        rows = await client.query(DOMAIN, "bitfs.listSessionsByRolePhase", [
          listNetwork(), listNetwork(), input.role, input.phase,
          afterKey === undefined ? input.phase : String(afterKey[1] ?? input.phase),
          afterKey === undefined ? -1 : Number(afterKey[2] ?? -1),
          afterKey === undefined ? "" : String(afterKey[3] ?? ""),
          limit + 1,
        ]) as SessionSqlRow[];
        keyOf = (row) => [row.role, row.phase, Number(row.updated_at_ms), row.session_id];
      } else if (input.role !== undefined) {
        rows = await client.query(DOMAIN, "bitfs.listSessionsByRole", [
          listNetwork(), listNetwork(), input.role,
          afterKey === undefined ? "" : String(afterKey[1] ?? ""),
          afterKey === undefined ? -1 : Number(afterKey[2] ?? -1),
          afterKey === undefined ? "" : String(afterKey[3] ?? ""),
          limit + 1,
        ]) as SessionSqlRow[];
        keyOf = (row) => [row.role, row.phase, Number(row.updated_at_ms), row.session_id];
      } else if (input.phase !== undefined) {
        rows = await client.query(DOMAIN, "bitfs.listSessionsByPhase", [
          listNetwork(), listNetwork(), input.phase,
          afterKey === undefined ? -1 : Number(afterKey[1] ?? -1),
          afterKey === undefined ? "" : String(afterKey[2] ?? ""),
          limit + 1,
        ]) as SessionSqlRow[];
        keyOf = (row) => [row.phase, Number(row.updated_at_ms), row.session_id];
      } else {
        const net = listNetwork();
        const all = await client.query(DOMAIN, "bitfs.listSessionsAll", [net, net]) as SessionSqlRow[];
        const afterId = afterKey === undefined ? undefined : String(afterKey[0] ?? "");
        rows = (afterId === undefined ? all : all.filter((row) => row.session_id > afterId)).slice(0, limit + 1);
        keyOf = (row) => [row.session_id];
      }
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const sessions = await readRecords(pageRows);
      const last = pageRows[pageRows.length - 1];
      return { sessions, ...(hasMore && last ? { nextCursor: encodePluginCursor({ q: queryId, k: keyOf(last) }) } : {}) };
    },
  };
}

/** Disk ingress only; internal updates use the typed record directly. */
function parseRecoveredFields(record: BitfsSessionRecord): BitfsSessionRecord {
  assertSessionId(record.sessionId);
  if (record.role !== "buyer" && record.role !== "seller") throw new Error("BitFS 会话角色错误");
  if (!PUBLIC_KEY_HEX.test(record.ownerPublicKeyHex) || !PUBLIC_KEY_HEX.test(record.counterpartyPublicKeyHex)) throw new Error("BitFS 会话公钥错误");
  if (!HASH_HEX.test(record.seedHashHex)) throw new Error("BitFS 会话 Seed Hash 错误");
  if (!Number.isSafeInteger(record.generation) || record.generation < 0) throw new Error("BitFS 会话 generation 错误");
  if (record.runtimeInstanceId !== undefined && !RUNTIME_INSTANCE_ID.test(record.runtimeInstanceId)) throw new Error("BitFS 会话运行实例标识错误");
  if (!allPhases.has(record.phase)) throw new Error("BitFS 会话阶段错误");
  if (!Number.isSafeInteger(record.revision) || record.revision < 1) throw new Error("BitFS 会话修订号错误");
  if (!Number.isFinite(Date.parse(record.updatedAt)) || new Date(Date.parse(record.updatedAt)).toISOString() !== record.updatedAt) throw new Error("BitFS 会话时间错误");
  if (record.createdAt !== undefined && (!Number.isFinite(Date.parse(record.createdAt)) || new Date(Date.parse(record.createdAt)).toISOString() !== record.createdAt)) throw new Error("BitFS 会话创建时间错误");
  if (record.pendingTxid !== undefined && !HASH_HEX.test(record.pendingTxid)) throw new Error("BitFS 会话 txid 错误");
  if (record.pendingAuthorizationId !== undefined && !HASH_HEX.test(record.pendingAuthorizationId)) throw new Error("BitFS 待处理付款授权编号错误");
  if (record.deadlineUnixSeconds !== undefined && !/^[1-9][0-9]*$/u.test(record.deadlineUnixSeconds)) throw new Error("BitFS 会话截止时间错误");
  if (record.refundLockTime !== undefined && (!Number.isSafeInteger(record.refundLockTime) || record.refundLockTime < 0 || record.refundLockTime > 0xffffffff)) throw new Error("BitFS 会话退款锁错误");
  if (record.replacedBySessionId !== undefined && !SESSION_ID.test(record.replacedBySessionId)) throw new Error("BitFS 替换任务编号无效");
  if (record.network !== undefined && record.network !== "main" && record.network !== "test") throw new Error("BitFS 会话网络错误");
  if (record.failureMessage !== undefined && (typeof record.failureMessage !== "string" || record.failureMessage.length > 2048)) throw new Error("BitFS 会话失败原因错误");
  if (record.failureCode !== undefined && !/^[a-z0-9._-]{1,64}$/u.test(record.failureCode)) throw new Error("BitFS 会话失败码错误");
  return {
    ...record,
    evidence: uniqueEvidence(record.evidence.map(assertEvidenceName)),
  };
}

const allPhases = new Set<BitfsBuyerPhase | BitfsSellerPhase>([
  "discovering", "quote-selected", "opening-presign", "funding-prepared", "funding-unknown", "funded",
  "request-prepared", "delivery-verified", "content-committing", "payment-unknown", "close-required", "completed",
  "close-requested", "close-unknown", "cancel-opening", "cancel-closing-pool", "cancel-close-unknown", "cancelled", "refund-ready", "refund-unknown", "refunded", "arbitration-retrieval", "quoted", "opening-presigned", "delivery-prepared", "payment-signing", "paid",
  "close-unknown", "closed", "arbitration-prepared", "arbitration-payment-unknown", "failed",
]);

const evidenceNames = new Set<BitfsFixedEvidenceName>([
  "arbitration-endpoint", "arbitration-sign-digest", "arbitration-signature",
  "kind1-quote", "kind2-opening-request", "kind3-opening-response", "kind4-funding-delivery",
  "kind5-content-request", "kind6-content-delivery", "kind7-payment-update", "kind8-arbitration-request",
  "kind9-arbitration-response", "kind10-retrieval-request", "kind11-retrieval-response", "kind12-close-request",
  "kind13-close-response", "funding-transaction",
  "kind12-close-sign-digest", "kind12-close-signature", "kind12-close-binding",
  "opening-configuration", "hash-request-message-id", "quote-summary", "pool-content-limit", "file-price-limit", "latest-payment-transaction", "close-transaction",
  "refund-transaction", "arbitrated-payment-transaction",
  "purchase-manifest",
  "download-plan",
  "opening-evidence", "pool-evidence", "delivery-evidence",
]);

function assertSessionId(value: string): string { if (!SESSION_ID.test(value)) throw new TypeError("BitFS 会话 ID 不合法"); return value; }
function assertEvidenceName(value: BitfsEvidenceName): BitfsEvidenceName {
  if (evidenceNames.has(value as BitfsFixedEvidenceName)
    || /^(kind2-sign-digest|kind2-signature|kind5-sign-digest|kind5-signature|kind1-request-quote|kind5-content-request|delivery-verified-at|kind6-content-delivery|kind7-payment-update|kind7-payment-sign-digest|kind7-payment-signature|kind12-close-sign-digest|kind12-close-signature|latest-payment-transaction|seller-speed-sample|kind10-retrieval-request|kind11-retrieval-response)-[0-9a-f]{64}$/u.test(value)) return value;
  throw new TypeError("BitFS 证据名不合法");
}
function uniqueEvidence(values: readonly BitfsEvidenceName[]): BitfsEvidenceName[] { return [...new Set(values)].sort(); }
function nextRevision(current: number): number {
  const next = current + 1;
  if (!Number.isSafeInteger(next)) throw new Error("BitFS 会话修订号耗尽");
  return next;
}
function iso(nowMs: number): string { return new Date(nowMs).toISOString(); }
function equal(left: Uint8Array, right: Uint8Array): boolean { return left.byteLength === right.byteLength && left.every((value, index) => value === right[index]); }
