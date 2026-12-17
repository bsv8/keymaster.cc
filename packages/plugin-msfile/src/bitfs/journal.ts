// BitFS checkpoint / exact outbox 持久化。
//
// 该存储必须绑定独立 `bitfs-journal` purpose。协议字节逐文件原样保存，不放入
// MSFile 内容、设置或 App 用量文件；发送方只能发送 `prepareOutbound` 返回的副本。

import { idbRequest } from "@keymaster/runtime/storage";
import { BITFS_JOURNAL_CHECKPOINTS_STORE, BITFS_JOURNAL_OUTBOX_STORE, BITFS_JOURNAL_RECORDS_STORE } from "./database.js";
import { resolveConnection, type ConnectionProvider } from "../storage/rowStore.js";
import { parse, type Artifact, type WireKind } from "bitfs-protocol";

interface JournalRecordRow {
  idHex: string;
  role: "buyer" | "seller";
  checkpointPresent: boolean;
  outboxKind?: WireKind;
  outboxState?: BitfsJournalRecord["outboxState"];
  updatedAtMs: number;
  record: BitfsJournalRecord;
}
interface JournalBytesRow { idHex: string; bytes: Uint8Array }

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

export function createBitfsJournal(connectionProvider: ConnectionProvider): BitfsJournal {
  const readRowAt = async (tx: IDBTransaction, idHex: string): Promise<BitfsJournalRecord | undefined> => {
    const row = await idbRequest(tx.objectStore(BITFS_JOURNAL_RECORDS_STORE).get(assertId(idHex)) as IDBRequest<JournalRecordRow | undefined>);
    return row === undefined ? undefined : rowToRecord(row);
  };
  const writeRecordAt = async (tx: IDBTransaction, record: BitfsJournalRecord): Promise<void> => {
    await idbRequest(tx.objectStore(BITFS_JOURNAL_RECORDS_STORE).put(recordToRow(record)) as IDBRequest<IDBValidKey>);
  };
  return {
    async putCheckpoint(idHex, role, bytes, nowMs) {
      assertNonempty(bytes, "checkpoint");
      const connection = await resolveConnection(connectionProvider);
      await connection.run([BITFS_JOURNAL_RECORDS_STORE, BITFS_JOURNAL_CHECKPOINTS_STORE], "readwrite", async (tx) => {
        const existing = await readRowAt(tx, idHex);
        await idbRequest(tx.objectStore(BITFS_JOURNAL_CHECKPOINTS_STORE).put({ idHex: assertId(idHex), bytes: bytes.slice() } satisfies JournalBytesRow) as IDBRequest<IDBValidKey>);
        await writeRecordAt(tx, {
          idHex: assertId(idHex), role,
          checkpointPresent: true,
          ...(existing?.outboxKind === undefined ? {} : { outboxKind: existing.outboxKind }),
          ...(existing?.outboxState === undefined ? {} : { outboxState: existing.outboxState }),
          updatedAt: iso(nowMs),
        });
      });
    },
    async getCheckpoint(idHex) {
      const connection = await resolveConnection(connectionProvider);
      const row = await connection.run([BITFS_JOURNAL_CHECKPOINTS_STORE], "readonly", (tx) =>
        idbRequest(tx.objectStore(BITFS_JOURNAL_CHECKPOINTS_STORE).get(assertId(idHex)) as IDBRequest<JournalBytesRow | undefined>));
      return row?.bytes.slice();
    },
    async prepareOutbound(idHex, role, artifact, nowMs) {
      const exact = artifact.bytes();
      const validated = parse(exact);
      const connection = await resolveConnection(connectionProvider);
      return connection.run([BITFS_JOURNAL_RECORDS_STORE, BITFS_JOURNAL_OUTBOX_STORE], "readwrite", async (tx) => {
        const existing = await readRowAt(tx, idHex);
        const outboxStore = tx.objectStore(BITFS_JOURNAL_OUTBOX_STORE);
        const prior = await idbRequest(outboxStore.get(assertId(idHex)) as IDBRequest<JournalBytesRow | undefined>);
        if (prior && !equal(prior.bytes, exact)) throw new Error("BitFS outbox ID 已绑定不同 exact bytes");
        if (!prior) await idbRequest(outboxStore.put({ idHex: assertId(idHex), bytes: exact.slice() } satisfies JournalBytesRow) as IDBRequest<IDBValidKey>);
        await writeRecordAt(tx, {
          idHex: assertId(idHex), role,
          checkpointPresent: existing?.checkpointPresent ?? false,
          outboxKind: validated.kind,
          outboxState: existing?.outboxState ?? "prepared",
          updatedAt: iso(nowMs),
        });
        return exact.slice();
      });
    },
    async markOutbound(idHex, state, nowMs) {
      const connection = await resolveConnection(connectionProvider);
      await connection.run([BITFS_JOURNAL_RECORDS_STORE], "readwrite", async (tx) => {
        const record = await readRowAt(tx, idHex);
        if (!record?.outboxKind) throw new Error("BitFS outbox 尚未准备");
        await writeRecordAt(tx, { ...record, outboxState: state, updatedAt: iso(nowMs) });
      });
    },
    async restoreOutbound(idHex) {
      const connection = await resolveConnection(connectionProvider);
      const row = await connection.run([BITFS_JOURNAL_OUTBOX_STORE], "readonly", (tx) =>
        idbRequest(tx.objectStore(BITFS_JOURNAL_OUTBOX_STORE).get(assertId(idHex)) as IDBRequest<JournalBytesRow | undefined>));
      return row ? parse(row.bytes) : undefined;
    },
    async getRecord(idHex) {
      const connection = await resolveConnection(connectionProvider);
      return connection.run([BITFS_JOURNAL_RECORDS_STORE], "readonly", (tx) => readRowAt(tx, idHex));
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
