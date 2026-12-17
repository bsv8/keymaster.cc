// BitFS checkpoint / exact outbox 持久化。
//
// 该存储必须绑定独立 `bitfs-journal` purpose。协议字节逐文件原样保存，不放入
// MSFile 内容、设置或 App 用量文件；发送方只能发送 `prepareOutbound` 返回的副本。

import type { SqliteDomainClient, SqliteStep } from "@keymaster/contracts";
import { parse, type Artifact, type WireKind } from "bitfs-protocol";

const DOMAIN = "bitfs";

interface JournalRecordRow {
  idHex: string;
  role: "buyer" | "seller";
  checkpointPresent: boolean;
  outboxKind?: WireKind;
  outboxState?: BitfsJournalRecord["outboxState"];
  updatedAtMs: number;
  record: BitfsJournalRecord;
}

function recordToRow(record: BitfsJournalRecord): JournalRecordRow {
  return {
    idHex: record.idHex,
    role: record.role,
    checkpointPresent: record.checkpointPresent,
    ...(record.outboxKind === undefined ? {} : { outboxKind: record.outboxKind }),
    ...(record.outboxState === undefined ? {} : { outboxState: record.outboxState }),
    updatedAtMs: Date.parse(record.updatedAt),
    record,
  };
}
function rowToRecord(row: JournalRecordRow): BitfsJournalRecord {
  return parseRecordRow(row.record, row.idHex);
}
const ID_PATTERN = /^[0-9a-f]{64}$/u;

/** 不含敏感协议字节的恢复索引。 */
export interface BitfsJournalRecord {
  /** RefundTemplateTxID 或 PaymentAuthorizationID 的小写 hex。 */
  idHex: string;
  /** 当前角色。 */
  role: "buyer" | "seller";
  /** 调用方定义、版本化的不透明 checkpoint 字节文件是否已写入。 */
  checkpointPresent: boolean;
  /** 已持久化的出站 Artifact Kind。 */
  outboxKind?: WireKind;
  /** 出站状态；unknown 必须通过业务 ID 对账，不能重新签名。 */
  outboxState?: "prepared" | "sent" | "result-unknown" | "confirmed";
  /** 最后更新时间，UTC ISO-8601。 */
  updatedAt: string;
}

export interface BitfsJournal {
  /** 保存 opaque checkpoint；调用方负责版本与语义，存储层不解析。 */
  putCheckpoint(idHex: string, role: "buyer" | "seller", bytes: Uint8Array, nowMs: number): Promise<void>;
  /** 读取 checkpoint 的防御性副本。 */
  getCheckpoint(idHex: string): Promise<Uint8Array | undefined>;
  /** 先保存并严格回读 exact Artifact，再允许网络发送。 */
  prepareOutbound(idHex: string, role: "buyer" | "seller", artifact: Artifact, nowMs: number): Promise<Uint8Array>;
  /** 更新已保存 outbox 状态；不会覆盖 exact bytes。 */
  markOutbound(idHex: string, state: "sent" | "result-unknown" | "confirmed", nowMs: number): Promise<void>;
  /** 恢复并再次严格解析 exact Artifact。 */
  restoreOutbound(idHex: string): Promise<Artifact | undefined>;
  /** 读取恢复索引。 */
  getRecord(idHex: string): Promise<BitfsJournalRecord | undefined>;
}

export function createBitfsJournal(client: SqliteDomainClient): BitfsJournal {
  const readRecord = async (idHex: string): Promise<BitfsJournalRecord | undefined> => {
    const rows = await client.query(DOMAIN, "bitfs.getJournalRecord", [assertId(idHex)]);
    if (!rows[0]) return undefined;
    const row = rows[0];
    return parseRecordRow({
      idHex: String(row.id_hex),
      role: String(row.role) as BitfsJournalRecord["role"],
      checkpointPresent: Number(row.checkpoint_present) !== 0,
      ...(row.outbox_kind === null || row.outbox_kind === undefined ? {} : { outboxKind: Number(row.outbox_kind) as BitfsJournalRecord["outboxKind"] }),
      ...(row.outbox_state === null || row.outbox_state === undefined ? {} : { outboxState: String(row.outbox_state) as BitfsJournalRecord["outboxState"] }),
      updatedAt: new Date(Number(row.updated_at_ms)).toISOString(),
    }, assertId(idHex));
  };
  const writeRecord = async (record: BitfsJournalRecord): Promise<void> => {
    const row = recordToRow(record);
    await client.execute(DOMAIN, "bitfs.upsertJournalRecord", [
      row.idHex, row.role, row.checkpointPresent ? 1 : 0,
      row.outboxKind === undefined ? null : Number(row.outboxKind),
      row.outboxState ?? null, row.updatedAtMs,
    ]);
  };
  const readBytes = async (statementId: "bitfs.getJournalCheckpoint" | "bitfs.getJournalOutbox", idHex: string): Promise<Uint8Array | undefined> => {
    const rows = await client.query(DOMAIN, statementId, [assertId(idHex)]);
    const bytes = rows[0]?.bytes;
    return bytes instanceof Uint8Array ? bytes.slice() : undefined;
  };
  return {
    async putCheckpoint(idHex, role, bytes, nowMs) {
      assertNonempty(bytes, "checkpoint");
      const existing = await readRecord(idHex);
      await client.transact(DOMAIN, [
        { statementId: "bitfs.upsertJournalCheckpoint", params: [assertId(idHex), bytes.slice()] },
        // 索引行同事务写入（步骤在同一 transact 内原子提交）。
        { statementId: "bitfs.upsertJournalRecord", params: [
          assertId(idHex), role, 1,
          existing?.outboxKind === undefined ? null : Number(existing.outboxKind),
          existing?.outboxState ?? null, nowMs,
        ] },
      ]);
    },
    async getCheckpoint(idHex) {
      return readBytes("bitfs.getJournalCheckpoint", idHex);
    },
    async prepareOutbound(idHex, role, artifact, nowMs) {
      const exact = artifact.bytes();
      const validated = parse(exact);
      const existing = await readRecord(idHex);
      const prior = await readBytes("bitfs.getJournalOutbox", idHex);
      if (prior && !equal(prior, exact)) throw new Error("BitFS outbox ID 已绑定不同 exact bytes");
      const steps: SqliteStep[] = [];
      if (!prior) steps.push({ statementId: "bitfs.insertJournalOutbox", params: [assertId(idHex), exact.slice()] });
      steps.push({ statementId: "bitfs.upsertJournalRecord", params: [
        assertId(idHex), role, existing?.checkpointPresent ? 1 : 0,
        Number(validated.kind), existing?.outboxState ?? "prepared", nowMs,
      ] });
      try {
        await client.transact(DOMAIN, steps);
      } catch (error) {
        // 并发首写竞争：约束失败后以再读核对 exact bytes 一致性。
        const raced = await readBytes("bitfs.getJournalOutbox", idHex).catch(() => undefined);
        if (!raced || !equal(raced, exact)) throw error;
        await writeRecord({
          idHex: assertId(idHex), role,
          checkpointPresent: existing?.checkpointPresent ?? false,
          outboxKind: validated.kind,
          outboxState: existing?.outboxState ?? "prepared",
          updatedAt: iso(nowMs),
        });
      }
      return exact.slice();
    },
    async markOutbound(idHex, state, nowMs) {
      const record = await readRecord(idHex);
      if (!record?.outboxKind) throw new Error("BitFS outbox 尚未准备");
      await writeRecord({ ...record, outboxState: state, updatedAt: iso(nowMs) });
    },
    async restoreOutbound(idHex) {
      const bytes = await readBytes("bitfs.getJournalOutbox", idHex);
      return bytes ? parse(bytes) : undefined;
    },
    async getRecord(idHex) {
      return readRecord(idHex);
    },
  };
}

function parseRecordRow(record: BitfsJournalRecord, expectedId: string): BitfsJournalRecord {
  if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("BitFS journal 索引格式错误");
  if (record.idHex !== assertId(expectedId)) throw new Error("BitFS journal 索引格式错误");
  if ((record.role !== "buyer" && record.role !== "seller") || typeof record.checkpointPresent !== "boolean") throw new Error("BitFS journal 索引字段错误");
  const outboxKind = record.outboxKind === undefined ? undefined : Number(record.outboxKind);
  if (outboxKind !== undefined && (!Number.isInteger(outboxKind) || outboxKind < 1 || outboxKind > 11)) throw new Error("BitFS journal Kind 错误");
  const states = ["prepared", "sent", "result-unknown", "confirmed"];
  if (record.outboxState !== undefined && !states.includes(String(record.outboxState))) throw new Error("BitFS journal 状态错误");
  const updatedAt = String(record.updatedAt);
  if (!Number.isFinite(Date.parse(updatedAt)) || new Date(Date.parse(updatedAt)).toISOString() !== updatedAt) throw new Error("BitFS journal 时间错误");
  return {
    idHex: expectedId,
    role: record.role,
    checkpointPresent: record.checkpointPresent,
    ...(outboxKind === undefined ? {} : { outboxKind: outboxKind as WireKind }),
    ...(record.outboxState === undefined ? {} : { outboxState: record.outboxState }),
    updatedAt,
  };
}

function assertId(value: string): string { if (!ID_PATTERN.test(value)) throw new TypeError("BitFS journal ID 必须是 32 字节小写 hex"); return value; }
function assertNonempty(value: Uint8Array, field: string): void { if (!(value instanceof Uint8Array) || value.byteLength === 0) throw new TypeError(`BitFS ${field} 不能为空`); }
function iso(nowMs: number): string { if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new TypeError("BitFS journal 时间不合法"); return new Date(nowMs).toISOString(); }
function equal(left: Uint8Array, right: Uint8Array): boolean { return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]); }
